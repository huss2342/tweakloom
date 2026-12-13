//! Trusted typed target writes and independent, conservative restoration.
//! This core verifies caller assertions, not tokens, OS custody or entitlements.

use std::{
    collections::BTreeSet,
    fmt,
    sync::{
        Arc,
        atomic::{AtomicBool, Ordering},
    },
    time::{Duration, Instant},
};

use crate::durable_model::{
    BindingSchema, GrantIntent, GrantReceipt, HandoffIntent, HandoffReceipt, Inventory,
    MutationIntent, MutationReceipt, Observation, ProcessIdentity, ReleaseIntent, ReleaseReceipt,
    SessionBinding,
};
use crate::model::{Action, BindingValue, Document, Effect, Program, Scalar, valid_id};

#[cfg(windows)]
pub(crate) mod durable;

/// A shared, one-way stop signal. Restoration never depends on this fence.
#[derive(Clone, Default)]
pub struct ExecutionFence(Arc<AtomicBool>);

impl ExecutionFence {
    pub fn new() -> Self {
        Self::default()
    }

    pub fn revoke(&self) {
        self.0.store(true, Ordering::SeqCst);
    }

    pub fn is_revoked(&self) -> bool {
        self.0.load(Ordering::SeqCst)
    }
}

#[derive(Clone, Eq, PartialEq)]
pub struct TargetIdentity {
    pub process_id: u32,
    pub instance_id: String,
    pub game_id: String,
    pub game_build: String,
    pub mode: String,
    pub adapter_id: String,
}

#[derive(Clone, Eq, PartialEq)]
pub struct SessionContext {
    pub game_id: String,
    pub game_build: String,
    pub permitted_modes: Vec<String>,
    pub subject_id: String,
    pub deployment_id: String,
}

#[derive(Clone)]
pub struct AuthoritySnapshot {
    pub release_id: String,
    pub subject_id: String,
    pub deployment_id: String,
    pub revision: u64,
    pub grants: Vec<String>,
    pub issued_at: Instant,
    pub valid_until: Instant,
}

#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub enum TargetState {
    Bound,
    Retired,
    Changed,
}

#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub enum TargetError {
    Unavailable,
    /// Positive proof that no write was attempted: the held instance was
    /// confirmed, but this binding's location is absent right now (a null
    /// pointer link, an unmapped page) or its bytes do not match the
    /// binding's declared shape. Only adapters that can prove both halves may
    /// return it; every other failure is `Unavailable`.
    Unresolved,
}

#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub enum Exchange {
    Applied,
    Conflict,
}

/// The adapter checks the held instance/build/mode/adapter inside every method.
/// Errors can be ambiguous; only Conflict guarantees that no write occurred.
pub trait Target {
    /// Strict managed execution has no value-only fallback. The returned
    /// adapter retains its authenticated connection token internally.
    fn durable(&mut self) -> Option<&mut dyn DurableTarget> {
        None
    }
    fn state(&mut self, expected: &TargetIdentity) -> Result<TargetState, TargetError>;
    fn read(&mut self, expected: &TargetIdentity, binding: &str) -> Result<Scalar, TargetError>;
    fn compare_exchange(
        &mut self,
        expected: &TargetIdentity,
        binding: &str,
        old: &Scalar,
        new: &Scalar,
    ) -> Result<Exchange, TargetError>;
}

/// Trusted compiled adapter boundary. DTO validation alone is not target
/// authenticity: each method checks the exact held target and authenticated
/// connection. Unknown results return Unavailable, never a synthetic receipt.
pub trait DurableTarget {
    /// Exact birth from the adapter's retained process handle, never a caller
    /// PID lookup or transport-supplied assertion. Legacy adapters fail closed.
    fn birth(&mut self, _expected: &TargetIdentity) -> Result<ProcessIdentity, TargetError> {
        Err(TargetError::Unavailable)
    }
    fn reserve(
        &mut self,
        expected: &TargetIdentity,
        session_id: &str,
        owner: &ProcessIdentity,
        schemas: &[BindingSchema],
    ) -> Result<GrantIntent, TargetError>;
    fn grant(
        &mut self,
        expected: &TargetIdentity,
        intent: &GrantIntent,
    ) -> Result<GrantReceipt, TargetError>;
    fn resolve_or_cancel_grant(
        &mut self,
        expected: &TargetIdentity,
        intent: &GrantIntent,
    ) -> Result<GrantReceipt, TargetError>;
    fn observe(
        &mut self,
        expected: &TargetIdentity,
        binding: &SessionBinding,
        id: &str,
    ) -> Result<Observation, TargetError>;
    fn apply(
        &mut self,
        expected: &TargetIdentity,
        binding: &SessionBinding,
        intent: &MutationIntent,
    ) -> Result<MutationReceipt, TargetError>;
    fn resolve_or_cancel(
        &mut self,
        expected: &TargetIdentity,
        binding: &SessionBinding,
        intent: &MutationIntent,
    ) -> Result<MutationReceipt, TargetError>;
    fn begin_cleanup(
        &mut self,
        expected: &TargetIdentity,
        binding: &SessionBinding,
    ) -> Result<(), TargetError>;
    fn restore(
        &mut self,
        expected: &TargetIdentity,
        binding: &SessionBinding,
        intent: &MutationIntent,
    ) -> Result<MutationReceipt, TargetError>;
    fn inventory(
        &mut self,
        expected: &TargetIdentity,
        binding: &SessionBinding,
    ) -> Result<Inventory, TargetError>;
    /// Even a retained semantic receipt must bind/fence the current transport.
    fn handoff(
        &mut self,
        expected: &TargetIdentity,
        binding: &SessionBinding,
        intent: &HandoffIntent,
    ) -> Result<HandoffReceipt, TargetError>;
    /// A query is not a transport fence and cannot authorize later operations.
    fn query_handoff(
        &mut self,
        expected: &TargetIdentity,
        binding: &SessionBinding,
        intent: &HandoffIntent,
    ) -> Result<Option<HandoffReceipt>, TargetError>;
    fn release(
        &mut self,
        expected: &TargetIdentity,
        binding: &SessionBinding,
        intent: &ReleaseIntent,
    ) -> Result<ReleaseReceipt, TargetError>;
    fn query_release(
        &mut self,
        expected: &TargetIdentity,
        binding: &SessionBinding,
        intent: &ReleaseIntent,
    ) -> Result<Option<ReleaseReceipt>, TargetError>;
}

#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub enum BrokerError {
    InvalidContext,
    InvalidState,
    InvalidAction,
    AccessDenied,
    InvalidAuthority,
    TargetUnavailable,
    InvalidEffects,
    Conflict,
    /// A binding location is absent right now. It never poisons the broker:
    /// the adapter proved that no write was attempted for that binding.
    Unresolved,
}

impl fmt::Display for BrokerError {
    fn fmt(&self, formatter: &mut fmt::Formatter<'_>) -> fmt::Result {
        formatter.write_str(match self {
            Self::InvalidContext => "invalid_context",
            Self::InvalidState => "invalid_state",
            Self::InvalidAction => "invalid_action",
            Self::AccessDenied => "access_denied",
            Self::InvalidAuthority => "invalid_authority",
            Self::TargetUnavailable => "target_unavailable",
            Self::InvalidEffects => "invalid_effects",
            Self::Conflict => "conflict",
            Self::Unresolved => "unresolved",
        })
    }
}
impl std::error::Error for BrokerError {}

#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub enum CleanupStatus {
    Restored,
    TargetRetired,
    Incomplete,
}

#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub struct CleanupReport {
    pub status: CleanupStatus,
    pub remaining: usize,
    pub restored: usize,
    pub conflicts: usize,
}

/// What one read-only observation found at a binding.
#[derive(Clone, Debug, PartialEq)]
pub enum Reading {
    Value(Scalar),
    /// The adapter proved the location absent right now.
    Unresolved,
    /// The read failed; nothing is known about the value.
    Unavailable,
}

/// How an observed value relates to this broker's own journal.
#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub enum Origin {
    /// No obligation is journaled for the binding.
    Untouched,
    /// The journaled original value is present.
    Original,
    /// A value this broker wrote is present.
    Owned,
    /// A value that is neither the original nor one this broker wrote.
    External,
    /// The reading carried no value to compare.
    Unknown,
}

#[derive(Clone, Debug, PartialEq)]
pub struct ObservedBinding {
    pub binding: String,
    pub reading: Reading,
    pub origin: Origin,
    /// A restoration obligation is still journaled for this binding.
    pub obligated: bool,
}

/// Read-only report. `state` is `None` when the state query itself failed.
#[derive(Clone, Debug, PartialEq)]
pub struct Observed {
    pub state: Option<TargetState>,
    pub bindings: Vec<ObservedBinding>,
}

/// Non-clone proposal capability; only this broker's current serial may commit.
pub struct PreparedAction {
    owner: Arc<()>,
    serial: u64,
    action: Action,
    snapshot: Vec<BindingValue>,
    grants: Vec<String>,
    unavailable: Vec<String>,
    #[cfg(windows)]
    durable_snapshot: Option<Vec<Observation>>,
}
impl PreparedAction {
    pub fn action(&self) -> &Action {
        &self.action
    }
    pub fn snapshot(&self) -> &[BindingValue] {
        &self.snapshot
    }
    pub fn grants(&self) -> &[String] {
        &self.grants
    }
    /// Bindings a partial start left out because their location was absent.
    /// Always empty for Set and for a broker without partial start.
    pub fn unavailable(&self) -> &[String] {
        &self.unavailable
    }
}

macro_rules! redacted_debug {
    ($($kind:ty),+ $(,)?) => { $(impl fmt::Debug for $kind {
        fn fmt(&self, formatter: &mut fmt::Formatter<'_>) -> fmt::Result {
            formatter.write_str(concat!(stringify!($kind), " { .. }"))
        }
    })+ };
}
redacted_debug!(
    ExecutionFence,
    TargetIdentity,
    SessionContext,
    AuthoritySnapshot,
    PreparedAction
);

#[derive(Clone, Copy, Eq, PartialEq)]
enum Lifecycle {
    Ready,
    Started,
    Faulted,
    Closed,
}

#[derive(Clone)]
struct Obligation {
    binding: String,
    original: Scalar,
    owned: Vec<Scalar>,
}

pub struct Broker<T: Target> {
    document: Document,
    release_id: String,
    context: SessionContext,
    identity: TargetIdentity,
    target: T,
    lifecycle: Lifecycle,
    owner: Arc<()>,
    serial: u64,
    pending: Option<u64>,
    accepted: Option<(u64, Vec<String>)>,
    journal: Vec<Obligation>,
    fence: ExecutionFence,
    partial_start: bool,
    retryable_conflicts: bool,
    #[cfg(windows)]
    durable: Option<durable::State>,
}
impl<T: Target> fmt::Debug for Broker<T> {
    fn fmt(&self, formatter: &mut fmt::Formatter<'_>) -> fmt::Result {
        formatter.write_str("Broker { .. }")
    }
}

fn hex(value: &str, length: usize) -> bool {
    value.len() == length
        && value
            .bytes()
            .all(|byte| byte.is_ascii_digit() || (b'a'..=b'f').contains(&byte))
}
fn game_id(value: &str) -> bool {
    (2..=63).contains(&value.len())
        && value.as_bytes()[0].is_ascii_lowercase()
        && value
            .bytes()
            .all(|byte| byte.is_ascii_lowercase() || byte.is_ascii_digit() || byte == b'-')
}
fn build(value: &str) -> bool {
    (1..=128).contains(&value.chars().take(129).count())
        && value.trim() == value
        && !value.chars().any(char::is_control)
}
fn ids(values: &[String], maximum: usize) -> bool {
    let mut seen = BTreeSet::new();
    values.len() <= maximum
        && values
            .iter()
            .all(|value| valid_id(value) && seen.insert(value))
}
fn same(left: &Scalar, right: &Scalar) -> bool {
    match (left, right) {
        (Scalar::Number(a), Scalar::Number(b)) => a.to_bits() == b.to_bits(),
        (Scalar::Bool(a), Scalar::Bool(b)) => a == b,
        (Scalar::String(a), Scalar::String(b)) => a == b,
        _ => false,
    }
}

/// Shared metadata bounds; no target discovery, filesystem work or authority.
pub(crate) fn validate_context(
    context: &SessionContext,
    identity: &TargetIdentity,
) -> Result<(), BrokerError> {
    if !game_id(&context.game_id)
        || !build(&context.game_build)
        || context.permitted_modes.is_empty()
        || !ids(&context.permitted_modes, 16)
        || !hex(&context.subject_id, 32)
        || !hex(&context.deployment_id, 64)
        || identity.process_id == 0
        || !hex(&identity.instance_id, 64)
        || identity.game_id != context.game_id
        || identity.game_build != context.game_build
        || !valid_id(&identity.mode)
        || !context.permitted_modes.contains(&identity.mode)
        || !valid_id(&identity.adapter_id)
    {
        Err(BrokerError::InvalidContext)
    } else {
        Ok(())
    }
}

impl<T: Target> Broker<T> {
    /// Metadata-only construction. No adapter or Lua work occurs here.
    pub fn new(
        program: Program,
        context: SessionContext,
        identity: TargetIdentity,
        target: T,
    ) -> Result<Self, BrokerError> {
        Self::with_fence(program, context, identity, target, ExecutionFence::new())
    }

    /// Metadata-only construction with the caller's exact shared stop signal.
    pub fn with_fence(
        program: Program,
        context: SessionContext,
        identity: TargetIdentity,
        target: T,
        fence: ExecutionFence,
    ) -> Result<Self, BrokerError> {
        if program.validate().is_err() {
            return Err(BrokerError::InvalidContext);
        }
        validate_context(&context, &identity)?;
        Ok(Self {
            document: program.document,
            release_id: program.release_id,
            context,
            identity,
            target,
            lifecycle: Lifecycle::Ready,
            owner: Arc::new(()),
            serial: 0,
            pending: None,
            accepted: None,
            journal: vec![],
            fence,
            partial_start: false,
            retryable_conflicts: false,
            #[cfg(windows)]
            durable: None,
        })
    }

    /// Lets Start proceed when some binding locations are absent: controls
    /// touching an unresolved binding are left out of that start and stay
    /// settable once their location resolves. Only before the first prepare,
    /// and never for durable custody, whose snapshots must be complete.
    pub fn enable_partial_start(&mut self) -> Result<(), BrokerError> {
        #[cfg(windows)]
        if self.durable.is_some() {
            return Err(BrokerError::InvalidState);
        }
        if self.lifecycle != Lifecycle::Ready || self.serial != 0 {
            return Err(BrokerError::InvalidState);
        }
        self.partial_start = true;
        Ok(())
    }

    /// Lets a commit that met an external value (`Conflict`) leave the broker
    /// started instead of faulted. Conflict proves no write for that binding
    /// and every earlier write of the batch is journaled, so the caller may
    /// simply prepare again. For an owner session holding a value the game
    /// also writes; never for durable custody. Only before the first prepare.
    pub fn enable_retryable_conflicts(&mut self) -> Result<(), BrokerError> {
        #[cfg(windows)]
        if self.durable.is_some() {
            return Err(BrokerError::InvalidState);
        }
        if self.lifecycle != Lifecycle::Ready || self.serial != 0 {
            return Err(BrokerError::InvalidState);
        }
        self.retryable_conflicts = true;
        Ok(())
    }

    #[cfg(windows)]
    pub(crate) fn with_durable(
        program: Program,
        context: SessionContext,
        identity: TargetIdentity,
        target: T,
        fence: ExecutionFence,
        authenticated: crate::storage_custody::windows::durable::AuthenticatedCheckpoint,
        journal: Box<dyn durable::Journal>,
    ) -> Result<Self, BrokerError> {
        if !authenticated
            .current_owner()
            .map_err(|_| BrokerError::TargetUnavailable)?
            || !matches!(
                authenticated.checkpoint().grant_outcome,
                crate::durable_model::GrantOutcome::Unknown {}
            )
            || !matches!(
                authenticated.checkpoint().pending,
                Some(crate::durable_model::PendingIntent::Grant { .. })
            )
            || authenticated.checkpoint().cleanup
        {
            return Err(BrokerError::InvalidState);
        }
        Self::attach_durable(
            program,
            context,
            identity,
            target,
            fence,
            authenticated,
            journal,
        )
    }

    #[cfg(windows)]
    fn attach_durable(
        program: Program,
        context: SessionContext,
        identity: TargetIdentity,
        mut target: T,
        fence: ExecutionFence,
        authenticated: crate::storage_custody::windows::durable::AuthenticatedCheckpoint,
        journal: Box<dyn durable::Journal>,
    ) -> Result<Self, BrokerError> {
        if !authenticated.matches(&program, &context, &identity) || target.durable().is_none() {
            return Err(BrokerError::InvalidContext);
        }
        let schemas = program
            .document
            .bindings
            .iter()
            .map(BindingSchema::from_binding)
            .collect::<Result<Vec<_>, _>>()
            .map_err(|_| BrokerError::InvalidContext)?;
        if crate::durable_model::schemas_sha256(&schemas)
            .map_err(|_| BrokerError::InvalidContext)?
            != crate::durable_model::schemas_sha256(&authenticated.checkpoint().schemas)
                .map_err(|_| BrokerError::InvalidContext)?
        {
            return Err(BrokerError::InvalidContext);
        }
        let state = durable::State::new(authenticated, journal)?;
        let mut broker = Self::with_fence(program, context, identity, target, fence)?;
        broker.durable = Some(state);
        Ok(broker)
    }

    fn action_valid(&self, action: &Action) -> Result<(), BrokerError> {
        #[cfg(windows)]
        if self.durable.as_ref().is_some_and(|state| !state.ready) {
            return Err(BrokerError::InvalidState);
        }
        self.execution()?;
        if !matches!(self.lifecycle, Lifecycle::Ready | Lifecycle::Started) {
            return Err(BrokerError::InvalidState);
        }
        match action {
            Action::Start if self.lifecycle != Lifecycle::Ready => Err(BrokerError::InvalidState),
            Action::Start => Ok(()),
            Action::Stop => Err(BrokerError::InvalidAction),
            Action::Set { control_id, value } => {
                if self.lifecycle != Lifecycle::Started {
                    return Err(BrokerError::InvalidState);
                }
                let control = self
                    .document
                    .controls
                    .iter()
                    .find(|control| &control.id == control_id)
                    .ok_or(BrokerError::InvalidAction)?;
                if !control.value.accepts(value) {
                    return Err(BrokerError::InvalidAction);
                }
                Ok(())
            }
        }
    }

    fn capabilities(&self, action: &Action, grants: &[String]) -> Result<Vec<String>, BrokerError> {
        self.action_valid(action)?;
        let mut result = BTreeSet::new();
        for control in &self.document.controls {
            let selected = match action {
                Action::Start => true,
                Action::Set { control_id, .. } => &control.id == control_id,
                Action::Stop => false,
            };
            if !selected {
                continue;
            }
            if control
                .required_benefits
                .iter()
                .all(|benefit| grants.binary_search(benefit).is_ok())
            {
                result.extend(control.bindings.iter().cloned());
            } else if matches!(action, Action::Set { .. }) {
                return Err(BrokerError::AccessDenied);
            }
        }
        Ok(result.into_iter().collect())
    }

    fn authority(&mut self, authority: &AuthoritySnapshot) -> Result<Vec<String>, BrokerError> {
        self.execution()?;
        let now = Instant::now();
        if authority.release_id != self.release_id
            || authority.subject_id != self.context.subject_id
            || authority.deployment_id != self.context.deployment_id
            || authority.revision == 0
            || authority.issued_at > now
            || now >= authority.valid_until
            || !authority
                .valid_until
                .checked_duration_since(authority.issued_at)
                .is_some_and(|duration| duration <= Duration::from_secs(60))
            || !ids(&authority.grants, 128)
        {
            return Err(BrokerError::InvalidAuthority);
        }
        let mut grants = authority.grants.clone();
        grants.sort_unstable();
        if self.accepted.as_ref().is_some_and(|(revision, previous)| {
            authority.revision < *revision
                || (authority.revision == *revision && &grants != previous)
        }) {
            return Err(BrokerError::InvalidAuthority);
        }
        // Accept monotonic authority before invoking any target operation.
        self.accepted = Some((authority.revision, grants.clone()));
        Ok(grants)
    }

    fn execution(&self) -> Result<(), BrokerError> {
        if self.fence.is_revoked() {
            Err(BrokerError::InvalidState)
        } else {
            Ok(())
        }
    }

    /// Accept an idle lease without invoking the target. A runtime must close
    /// after any rejected renewal; removing an established grant is revocation.
    pub fn renew(&mut self, authority: &AuthoritySnapshot) -> Result<(), BrokerError> {
        if !matches!(self.lifecycle, Lifecycle::Ready | Lifecycle::Started) {
            return Err(BrokerError::InvalidState);
        }
        let previous = self.accepted.clone();
        let grants = self.authority(authority)?;
        if previous.as_ref().is_some_and(|(_, previous)| {
            previous
                .iter()
                .any(|grant| grants.binary_search(grant).is_err())
        }) {
            self.accepted = previous;
            return Err(BrokerError::InvalidAuthority);
        }
        Ok(())
    }

    fn guard(&mut self, authority: &AuthoritySnapshot) -> Result<(), BrokerError> {
        self.authority(authority)?;
        self.execution()?;
        let state = self.target.state(&self.identity);
        self.execution()?;
        if state.map_err(|_| BrokerError::TargetUnavailable)? != TargetState::Bound {
            return Err(BrokerError::TargetUnavailable);
        }
        // A cooperative state/read call can consume the authority's deadline.
        self.authority(authority)?;
        Ok(())
    }

    pub fn prepare(
        &mut self,
        action: Action,
        authority: &AuthoritySnapshot,
    ) -> Result<PreparedAction, BrokerError> {
        self.action_valid(&action)?;
        if self.pending.is_some() {
            return Err(BrokerError::InvalidState);
        }
        let grants = match self.authority(authority) {
            Ok(grants) => grants,
            Err(error) => {
                self.lifecycle = Lifecycle::Faulted;
                return Err(error);
            }
        };
        // Access denial is preflight and does not poison an otherwise valid broker.
        let capabilities = self.capabilities(&action, &grants)?;
        let partial = self.partial_start && matches!(action, Action::Start);
        let result = (|| {
            self.guard(authority)?;
            let mut snapshot = Vec::with_capacity(capabilities.len());
            let mut unavailable = Vec::new();
            #[cfg(windows)]
            let mut durable_snapshot = self.durable.as_ref().map(|_| Vec::new());
            for binding in capabilities {
                self.guard(authority)?;
                self.execution()?;
                #[cfg(windows)]
                let value = if self.durable.is_some() {
                    let observation = self.observe_durable(&binding)?;
                    let value = observation
                        .value
                        .to_scalar()
                        .map_err(|_| BrokerError::TargetUnavailable)?;
                    durable_snapshot
                        .as_mut()
                        .ok_or(BrokerError::InvalidState)?
                        .push(observation);
                    Ok(value)
                } else {
                    self.target.read(&self.identity, &binding)
                };
                #[cfg(not(windows))]
                let value = self.target.read(&self.identity, &binding);
                self.execution()?;
                let value = match value {
                    Ok(value) => value,
                    // A read writes nothing, and the guard just confirmed the
                    // held instance: an absent location is not a fault.
                    Err(TargetError::Unresolved) if partial => {
                        unavailable.push(binding);
                        self.authority(authority)?;
                        continue;
                    }
                    Err(TargetError::Unresolved) => return Err(BrokerError::Unresolved),
                    Err(TargetError::Unavailable) => return Err(BrokerError::TargetUnavailable),
                };
                self.authority(authority)?;
                if !self
                    .document
                    .bindings
                    .iter()
                    .any(|entry| entry.id == binding && entry.value.accepts(&value))
                {
                    return Err(BrokerError::TargetUnavailable);
                }
                snapshot.push(BindingValue { binding, value });
            }
            if !unavailable.is_empty() {
                // Leave out every control that touches an absent binding. A
                // binding shared with a fully resolved control stays in.
                let kept = self.start_bindings(&grants, &unavailable);
                snapshot.retain(|value| kept.binary_search(&value.binding).is_ok());
            }
            self.authority(authority)?;
            let serial = self
                .serial
                .checked_add(1)
                .ok_or(BrokerError::InvalidState)?;
            self.serial = serial;
            self.pending = Some(serial);
            Ok(PreparedAction {
                owner: Arc::clone(&self.owner),
                serial,
                action,
                snapshot,
                grants,
                unavailable,
                #[cfg(windows)]
                durable_snapshot,
            })
        })();
        // Only an adapter-proven absent location is soft: no write was
        // attempted and the held instance was confirmed just before the read.
        if result
            .as_ref()
            .is_err_and(|error| *error != BrokerError::Unresolved)
        {
            self.lifecycle = Lifecycle::Faulted;
        }
        result
    }

    /// The bindings of accessible controls none of whose bindings is absent.
    /// `Engine::execute_start_available` computes the same set.
    fn start_bindings(&self, grants: &[String], unavailable: &[String]) -> Vec<String> {
        let mut result = BTreeSet::new();
        for control in &self.document.controls {
            if control
                .required_benefits
                .iter()
                .all(|benefit| grants.binary_search(benefit).is_ok())
                && !control
                    .bindings
                    .iter()
                    .any(|binding| unavailable.contains(binding))
            {
                result.extend(control.bindings.iter().cloned());
            }
        }
        result.into_iter().collect()
    }

    /// Read-only: reads every declared binding and relates it to the journal.
    /// No write, no lifecycle change, no authority use, no fault. A durable
    /// session observes through its own custody path and reports nothing here.
    pub fn observe(&mut self) -> Observed {
        #[cfg(windows)]
        if self.durable.is_some() {
            return Observed {
                state: None,
                bindings: vec![],
            };
        }
        let state = self.target.state(&self.identity).ok();
        if state != Some(TargetState::Bound) {
            return Observed {
                state,
                bindings: vec![],
            };
        }
        let ids: Vec<String> = self
            .document
            .bindings
            .iter()
            .map(|binding| binding.id.clone())
            .collect();
        let mut bindings = Vec::with_capacity(ids.len());
        for binding in ids {
            let reading = match self.target.read(&self.identity, &binding) {
                Ok(value) => Reading::Value(value),
                Err(TargetError::Unresolved) => Reading::Unresolved,
                Err(TargetError::Unavailable) => Reading::Unavailable,
            };
            let entry = self.journal.iter().find(|entry| entry.binding == binding);
            let origin = match (&reading, entry) {
                (_, None) => Origin::Untouched,
                (Reading::Value(value), Some(entry)) if same(value, &entry.original) => {
                    Origin::Original
                }
                (Reading::Value(value), Some(entry))
                    if entry.owned.iter().any(|owned| same(owned, value)) =>
                {
                    Origin::Owned
                }
                (Reading::Value(_), Some(_)) => Origin::External,
                (_, Some(_)) => Origin::Unknown,
            };
            bindings.push(ObservedBinding {
                obligated: entry.is_some(),
                binding,
                reading,
                origin,
            });
        }
        Observed {
            state: Some(TargetState::Bound),
            bindings,
        }
    }

    pub fn cancel_pending(&mut self) {
        self.pending = None;
    }

    /// The journaled original of an obligated binding: the value restore puts
    /// back. Never for a durable broker, whose journal lives elsewhere.
    pub fn original(&self, binding: &str) -> Option<&Scalar> {
        if self.durable_journal() {
            return None;
        }
        self.journal
            .iter()
            .find(|entry| entry.binding == binding)
            .map(|entry| &entry.original)
    }

    /// Whether the binding's last applied write left exactly `value` owned.
    pub fn owns(&self, binding: &str, value: &Scalar) -> bool {
        !self.durable_journal()
            && self.journal.iter().any(|entry| {
                entry.binding == binding && entry.owned.len() == 1 && same(&entry.owned[0], value)
            })
    }

    /// Owner-local ledger handover. Another session's write sits on top of
    /// this binding's write, so this session must not restore it: the
    /// obligation leaves this journal without any write, and its original is
    /// returned for the session above to restore in its place.
    pub fn hand_over(&mut self, binding: &str) -> Option<Scalar> {
        if self.handover_refused() {
            return None;
        }
        let index = self
            .journal
            .iter()
            .position(|entry| entry.binding == binding)?;
        Some(self.journal.remove(index).original)
    }

    /// Owner-local ledger handover, the receiving side: restore will put back
    /// `original` instead of the value this session first replaced. Only an
    /// existing obligation changes; nothing is written.
    pub fn inherit(&mut self, binding: &str, original: Scalar) -> bool {
        if self.handover_refused() {
            return false;
        }
        match self
            .journal
            .iter_mut()
            .find(|entry| entry.binding == binding)
        {
            Some(entry) => {
                entry.original = original;
                true
            }
            None => false,
        }
    }

    /// Handover never applies to durable journals or inside a pending action.
    fn handover_refused(&self) -> bool {
        self.durable_journal() || self.pending.is_some()
    }

    fn durable_journal(&self) -> bool {
        #[cfg(windows)]
        if self.durable.is_some() {
            return true;
        }
        false
    }

    fn effects_valid(
        &self,
        ticket: &PreparedAction,
        effects: &[Effect],
    ) -> Result<(), BrokerError> {
        if effects.len() > 64 {
            return Err(BrokerError::InvalidEffects);
        }
        let mut seen = BTreeSet::new();
        for effect in effects {
            if !seen.insert(&effect.binding)
                || !ticket
                    .snapshot
                    .iter()
                    .any(|value| value.binding == effect.binding)
                || !self.document.bindings.iter().any(|binding| {
                    binding.id == effect.binding && binding.value.accepts(&effect.value)
                })
            {
                return Err(BrokerError::InvalidEffects);
            }
        }
        if !serde_json::to_vec(effects).is_ok_and(|bytes| bytes.len() <= 24 * 1024) {
            return Err(BrokerError::InvalidEffects);
        }
        Ok(())
    }

    fn unattempted(&mut self, index: usize, previous: Vec<Scalar>) {
        if previous.is_empty() {
            self.journal.remove(index);
        } else {
            self.journal[index].owned = previous;
        }
    }

    fn commit_owned(
        &mut self,
        ticket: PreparedAction,
        effects: Vec<Effect>,
        authority: &AuthoritySnapshot,
    ) -> Result<(), BrokerError> {
        self.effects_valid(&ticket, &effects)?;
        let grants = self.authority(authority)?;
        let current = self.capabilities(&ticket.action, &grants)?;
        if effects
            .iter()
            .any(|effect| current.binary_search(&effect.binding).is_err())
        {
            return Err(BrokerError::AccessDenied);
        }
        #[cfg(windows)]
        if self.durable.is_some() {
            return self.commit_durable(&ticket, effects, authority);
        }
        for effect in effects {
            self.guard(authority)?;
            let old = &ticket
                .snapshot
                .iter()
                .find(|value| value.binding == effect.binding)
                .ok_or(BrokerError::InvalidEffects)?
                .value;
            let index = if let Some(index) = self
                .journal
                .iter()
                .position(|entry| entry.binding == effect.binding)
            {
                index
            } else {
                self.journal.push(Obligation {
                    binding: effect.binding.clone(),
                    original: old.clone(),
                    owned: vec![],
                });
                self.journal.len() - 1
            };
            let previous = self.journal[index].owned.clone();
            if !self.journal[index]
                .owned
                .iter()
                .any(|candidate| same(candidate, &effect.value))
            {
                self.journal[index].owned.push(effect.value.clone());
            }
            // Journal before dispatch. The synchronous adapter must itself be
            // bounded; revocation cannot interrupt an already executing CAS.
            if let Err(error) = self.authority(authority).and_then(|_| self.execution()) {
                self.unattempted(index, previous);
                return Err(error);
            }
            let result =
                self.target
                    .compare_exchange(&self.identity, &effect.binding, old, &effect.value);
            // Settle this dispatched write before considering cancellation. An
            // error can have written the candidate; Conflict alone proves no write.
            match result {
                Ok(Exchange::Applied) => self.journal[index].owned = vec![effect.value],
                // Both prove that no write occurred, so neither creates ownership.
                Ok(Exchange::Conflict) | Err(TargetError::Unresolved) => {
                    self.unattempted(index, previous);
                }
                Err(TargetError::Unavailable) => {}
            }
            self.execution()?;
            match result {
                Ok(Exchange::Applied) => {}
                Ok(Exchange::Conflict) => return Err(BrokerError::Conflict),
                Err(TargetError::Unresolved) => return Err(BrokerError::Unresolved),
                Err(TargetError::Unavailable) => return Err(BrokerError::TargetUnavailable),
            }
            self.authority(authority)?;
        }
        self.authority(authority)?;
        Ok(())
    }

    pub fn commit(
        &mut self,
        ticket: PreparedAction,
        effects: Vec<Effect>,
        authority: &AuthoritySnapshot,
    ) -> Result<(), BrokerError> {
        self.execution()?;
        if !Arc::ptr_eq(&ticket.owner, &self.owner) || self.pending != Some(ticket.serial) {
            return Err(BrokerError::InvalidState);
        }
        self.pending = None;
        let result = self.commit_owned(ticket, effects, authority);
        // An absent location proves no write for that binding; every earlier
        // write of the batch is journaled, so the session stays usable.
        self.lifecycle = match result {
            Ok(()) | Err(BrokerError::Unresolved) => Lifecycle::Started,
            Err(BrokerError::Conflict) if self.retryable_conflicts => Lifecycle::Started,
            Err(_) => Lifecycle::Faulted,
        };
        result
    }

    fn retired(&mut self, mut report: CleanupReport) -> CleanupReport {
        self.journal.clear();
        report.status = CleanupStatus::TargetRetired;
        report.remaining = 0;
        report
    }

    /// Independent of Lua and authority. Uncertain obligations remain retryable.
    pub fn close(&mut self) -> CleanupReport {
        self.close_until(Instant::now() + Duration::from_secs(3))
    }

    /// Absolute dispatch budget; an already dispatched adapter call must settle.
    pub fn close_until(&mut self, deadline: Instant) -> CleanupReport {
        self.pending = None;
        self.lifecycle = Lifecycle::Closed;
        #[cfg(windows)]
        if self.durable.is_some() {
            return self.close_durable_until(deadline);
        }
        let mut report = CleanupReport {
            status: CleanupStatus::Restored,
            remaining: 0,
            restored: 0,
            conflicts: 0,
        };
        for index in (0..self.journal.len()).rev() {
            let entry = self.journal[index].clone();
            if Instant::now() >= deadline {
                break;
            }
            match self.target.state(&self.identity) {
                Ok(TargetState::Retired) => return self.retired(report),
                Ok(TargetState::Bound) => {}
                _ => continue,
            }
            if Instant::now() >= deadline {
                break;
            }
            let Ok(current) = self.target.read(&self.identity, &entry.binding) else {
                continue;
            };
            if same(&current, &entry.original) {
                self.journal.remove(index);
                report.restored += 1;
                continue;
            }
            if !entry.owned.iter().any(|owned| same(owned, &current)) {
                report.conflicts += 1;
                continue;
            }
            if Instant::now() >= deadline {
                break;
            }
            match self.target.state(&self.identity) {
                Ok(TargetState::Retired) => return self.retired(report),
                Ok(TargetState::Bound) => {}
                _ => continue,
            }
            if Instant::now() >= deadline {
                break;
            }
            match self.target.compare_exchange(
                &self.identity,
                &entry.binding,
                &current,
                &entry.original,
            ) {
                Ok(Exchange::Conflict) => {
                    report.conflicts += 1;
                    continue;
                }
                Err(_) => continue,
                Ok(Exchange::Applied) => {}
            }
            if Instant::now() >= deadline {
                break;
            }
            match self.target.state(&self.identity) {
                Ok(TargetState::Retired) => return self.retired(report),
                Ok(TargetState::Bound) => {}
                _ => continue,
            }
            if Instant::now() >= deadline {
                break;
            }
            match self.target.read(&self.identity, &entry.binding) {
                Ok(value) if same(&value, &entry.original) => {
                    self.journal.remove(index);
                    report.restored += 1;
                }
                Ok(_) => report.conflicts += 1,
                Err(_) => {}
            }
        }
        report.remaining = self.journal.len();
        if report.remaining != 0 {
            report.status = CleanupStatus::Incomplete;
        }
        report
    }
}
