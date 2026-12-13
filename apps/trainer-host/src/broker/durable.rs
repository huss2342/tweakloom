//! Internal persistence boundary consumed by the same Broker and storage owner.

use std::fmt;

use crate::durable_model::Checkpoint;

#[cfg(windows)]
use super::{BrokerError, CleanupReport, CleanupStatus};
#[cfg(windows)]
use crate::durable_model::{
    ExactScalar, GrantIntent, GrantOutcome, HandoffIntent, HandoffPayload, MutationId,
    MutationIntent, MutationPayload, MutationReceipt, MutationResult, Observation, OwnedReceipt,
    PendingIntent, ProcessIdentity, ReleaseIntent, ReleasePayload, ReleaseReceipt, Released,
    VersionedValue, originals_sha256,
};
#[cfg(windows)]
use std::time::Instant;

/// Minted only by this Broker after actual target evidence and a successful
/// authenticated journal flush. It is neither serialized nor caller-built.
#[cfg(windows)]
pub(crate) struct BrokerCleanup {
    session_id: String,
    target_birth: ProcessIdentity,
    family_sha256: String,
    kind: CleanupKind,
}
#[cfg(windows)]
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(crate) enum CleanupKind {
    Released,
    TargetRetired,
    CancelledGrant,
}
#[cfg(windows)]
impl BrokerCleanup {
    pub(crate) fn session_id(&self) -> &str {
        &self.session_id
    }
    pub(crate) fn target_birth(&self) -> &ProcessIdentity {
        &self.target_birth
    }
    pub(crate) fn family_sha256(&self) -> &str {
        &self.family_sha256
    }
    pub(crate) fn kind(&self) -> CleanupKind {
        self.kind
    }
}
#[cfg(windows)]
impl fmt::Debug for BrokerCleanup {
    fn fmt(&self, output: &mut fmt::Formatter<'_>) -> fmt::Result {
        output.write_str("BrokerCleanup { .. }")
    }
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(crate) enum JournalError {
    // In-memory fault fixtures distinguish an unavailable writer. Production
    // storage conservatively reports every failed publication as unresolved.
    #[cfg(test)]
    Unavailable,
    Unresolved,
}

impl fmt::Display for JournalError {
    fn fmt(&self, output: &mut fmt::Formatter<'_>) -> fmt::Result {
        output.write_str(match self {
            #[cfg(test)]
            Self::Unavailable => "journal_unavailable",
            Self::Unresolved => "journal_unresolved",
        })
    }
}
impl std::error::Error for JournalError {}

/// The implementation owns authenticated publication and flushing. Returning
/// success is a trusted Rust storage obligation, never caller-supplied proof.
pub(crate) trait Journal: Send {
    fn persist(&mut self, checkpoint: &Checkpoint) -> Result<(), JournalError>;
}

#[cfg(windows)]
pub(super) struct State {
    pub(super) checkpoint: Checkpoint,
    pub(super) ready: bool,
    pub(super) storage_failed: bool,
    pub(super) target_birth: crate::durable_model::ProcessIdentity,
    pub(super) recovery_owner: Option<crate::durable_model::ProcessIdentity>,
    grant_intent: GrantIntent,
    family_sha256: String,
    handoff_bound: bool,
    proof: Option<BrokerCleanup>,
    journal: Box<dyn Journal>,
}
#[cfg(windows)]
impl State {
    pub(super) fn new(
        authenticated: crate::storage_custody::windows::durable::AuthenticatedCheckpoint,
        journal: Box<dyn Journal>,
    ) -> Result<Self, super::BrokerError> {
        authenticated
            .checkpoint()
            .validate()
            .map_err(|_| super::BrokerError::InvalidContext)?;
        Ok(Self {
            checkpoint: authenticated.checkpoint().clone(),
            ready: false,
            storage_failed: false,
            target_birth: authenticated.target_birth().clone(),
            recovery_owner: None,
            grant_intent: authenticated.grant_intent().clone(),
            family_sha256: authenticated.family_sha256().into(),
            handoff_bound: false,
            proof: None,
            journal,
        })
    }
    pub(super) fn persist(&mut self, next: Checkpoint) -> Result<(), super::BrokerError> {
        if self.storage_failed {
            return Err(super::BrokerError::TargetUnavailable);
        }
        next.validate()
            .map_err(|_| super::BrokerError::InvalidContext)?;
        if self.checkpoint.checkpoint_sequence.checked_add(1) != Some(next.checkpoint_sequence) {
            return Err(super::BrokerError::InvalidState);
        }
        if self.journal.persist(&next).is_err() {
            self.storage_failed = true;
            return Err(super::BrokerError::TargetUnavailable);
        }
        self.checkpoint = next;
        Ok(())
    }
    fn next(&self) -> Result<Checkpoint, BrokerError> {
        let mut next = self.checkpoint.clone();
        next.checkpoint_sequence = next
            .checkpoint_sequence
            .checked_add(1)
            .ok_or(BrokerError::InvalidState)?;
        Ok(next)
    }
    fn prove(&mut self, kind: CleanupKind) {
        self.ready = false;
        self.proof = Some(BrokerCleanup {
            session_id: self.checkpoint.binding.session_id.clone(),
            target_birth: self.target_birth.clone(),
            family_sha256: self.family_sha256.clone(),
            kind,
        });
    }
    fn settle_grant(
        &mut self,
        receipt: crate::durable_model::GrantReceipt,
    ) -> Result<(), BrokerError> {
        receipt
            .validate_for(&self.grant_intent)
            .map_err(|_| BrokerError::TargetUnavailable)?;
        if matches!(receipt.outcome, GrantOutcome::Unknown {}) {
            return Err(BrokerError::TargetUnavailable);
        }
        let mut next = self.next()?;
        next.grant_outcome = receipt.outcome;
        next.originals = receipt.originals;
        next.pending = None;
        if matches!(next.grant_outcome, GrantOutcome::CancelledNeverGranted {}) {
            next.cleanup = true;
        }
        self.persist(next)
    }
    fn settle_mutation(
        &mut self,
        intent: &MutationIntent,
        receipt: MutationReceipt,
    ) -> Result<bool, BrokerError> {
        receipt
            .validate_for(intent)
            .map_err(|_| BrokerError::TargetUnavailable)?;
        if !matches!(&self.checkpoint.pending,Some(PendingIntent::Mutation {intent:pending}) if pending==intent)
        {
            return Err(BrokerError::InvalidState);
        }
        let mut next = self.next()?;
        let index = next
            .obligations
            .iter()
            .position(|entry| entry.binding == intent.payload.binding)
            .ok_or(BrokerError::InvalidState)?;
        let applied = matches!(receipt.result, MutationResult::Applied { .. });
        match intent.payload.id {
            MutationId::Apply { sequence } => {
                next.apply_frontier = sequence;
                match &receipt.result {
                    MutationResult::Applied { generation, value } => {
                        next.obligations[index].last_owned = Some(OwnedReceipt {
                            apply_sequence: sequence,
                            payload_sha256: intent.payload_sha256.clone(),
                            generation: *generation,
                            value: value.clone(),
                        });
                    }
                    MutationResult::NotApplied {}
                        if next.obligations[index].last_owned.is_none() =>
                    {
                        let entry = next.obligations.remove(index);
                        next.originals.push(Observation {
                            binding: entry.binding,
                            generation: entry.baseline.generation,
                            value: entry.baseline.value,
                        });
                    }
                    MutationResult::NotApplied {} => {}
                }
            }
            MutationId::Restore { .. } => {
                if next.restore_receipts.iter().any(|old| old.id == receipt.id) {
                    return Err(BrokerError::InvalidState);
                }
                if let MutationResult::Applied { generation, value } = &receipt.result {
                    let entry = next.obligations.remove(index);
                    next.originals.push(Observation {
                        binding: entry.binding,
                        generation: *generation,
                        value: value.clone(),
                    });
                }
                next.restore_receipts.push(receipt);
            }
        }
        next.pending = None;
        self.persist(next)?;
        Ok(applied)
    }
}

#[cfg(windows)]
impl<T: super::Target> super::Broker<T> {
    pub(crate) fn activate_durable_authorized(
        &mut self,
        authority: &super::AuthoritySnapshot,
    ) -> Result<(), super::BrokerError> {
        self.renew(authority)?;
        self.activate_durable_inner(Some(authority))
    }

    // Pure private Broker fault fixtures do not establish runtime authority.
    // The production Session can only use the authorized entry above.
    #[cfg(test)]
    pub(crate) fn activate_durable(&mut self) -> Result<(), super::BrokerError> {
        self.activate_durable_inner(None)
    }

    /// Complete the already durably published, effect-free reservation. An
    /// uncertain grant or publication keeps this same broker and its intent.
    fn activate_durable_inner(
        &mut self,
        authority: Option<&super::AuthoritySnapshot>,
    ) -> Result<(), super::BrokerError> {
        use super::BrokerError;
        use crate::durable_model::{GrantOutcome, PendingIntent};

        self.execution()?;
        let state = self.durable.as_ref().ok_or(BrokerError::InvalidState)?;
        if state.ready
            || state.storage_failed
            || state.checkpoint.cleanup
            || state.recovery_owner.is_some()
            || state.checkpoint.released.is_some()
        {
            return Err(BrokerError::InvalidState);
        }
        if let Some(PendingIntent::Grant { intent }) = state.checkpoint.pending.clone() {
            if let Some(authority) = authority {
                self.authority(authority)?;
            }
            let receipt = self
                .target
                .durable()
                .ok_or(BrokerError::InvalidContext)?
                .grant(&self.identity, &intent)
                .map_err(|_| BrokerError::TargetUnavailable)?;
            receipt
                .validate_for(&intent)
                .map_err(|_| BrokerError::TargetUnavailable)?;
            if matches!(receipt.outcome, GrantOutcome::Unknown {}) {
                return Err(BrokerError::TargetUnavailable);
            }
            let state = self.durable.as_mut().ok_or(BrokerError::InvalidState)?;
            let mut next = state.checkpoint.clone();
            next.checkpoint_sequence = next
                .checkpoint_sequence
                .checked_add(1)
                .ok_or(BrokerError::InvalidState)?;
            next.grant_outcome = receipt.outcome;
            next.originals = receipt.originals;
            next.pending = None;
            if matches!(next.grant_outcome, GrantOutcome::CancelledNeverGranted {}) {
                next.cleanup = true;
            }
            state.persist(next)?;
        }
        let state = self.durable.as_ref().ok_or(BrokerError::InvalidState)?;
        if state.checkpoint.pending.is_some()
            || state.checkpoint.pending_handoff.is_some()
            || state.checkpoint.cleanup
            || !matches!(state.checkpoint.grant_outcome, GrantOutcome::Granted { .. })
        {
            return Err(BrokerError::InvalidState);
        }
        if let Some(authority) = authority {
            self.authority(authority)?;
        }
        let state = self.durable.as_ref().ok_or(BrokerError::InvalidState)?;
        let inventory = self
            .target
            .durable()
            .ok_or(BrokerError::InvalidContext)?
            .inventory(&self.identity, &state.checkpoint.binding)
            .map_err(|_| BrokerError::TargetUnavailable)?;
        state
            .checkpoint
            .compare_frontiers(&inventory)
            .map_err(|_| BrokerError::TargetUnavailable)?;
        if let Some(authority) = authority {
            self.authority(authority)?;
        }
        self.execution()?;
        self.durable
            .as_mut()
            .ok_or(BrokerError::InvalidState)?
            .ready = true;
        Ok(())
    }
}

#[cfg(windows)]
impl<T: super::Target> super::Broker<T> {
    pub(crate) fn recover_durable(
        program: crate::model::Program,
        context: super::SessionContext,
        identity: super::TargetIdentity,
        target: T,
        authenticated: crate::storage_custody::windows::durable::AuthenticatedCheckpoint,
        journal: Box<dyn Journal>,
    ) -> Result<Self, BrokerError> {
        if !authenticated
            .original_owner_retired()
            .map_err(|_| BrokerError::TargetUnavailable)?
        {
            return Err(BrokerError::InvalidState);
        }
        let birth = crate::windows_lua_job::LuaBirth::current()
            .map_err(|_| BrokerError::TargetUnavailable)?;
        let fence = super::ExecutionFence::new();
        fence.revoke();
        let mut broker = Self::attach_durable(
            program,
            context,
            identity,
            target,
            fence,
            authenticated,
            journal,
        )?;
        broker.lifecycle = super::Lifecycle::Closed;
        broker
            .durable
            .as_mut()
            .ok_or(BrokerError::InvalidState)?
            .recovery_owner = Some(ProcessIdentity {
            pid: birth.pid,
            created: birth.created,
        });
        Ok(broker)
    }
    pub(crate) fn durable_cleanup(&self) -> Option<&BrokerCleanup> {
        self.durable.as_ref().and_then(|state| state.proof.as_ref())
    }
    fn durable_state(&self) -> Result<&State, BrokerError> {
        self.durable.as_ref().ok_or(BrokerError::InvalidState)
    }
    fn durable_state_mut(&mut self) -> Result<&mut State, BrokerError> {
        self.durable.as_mut().ok_or(BrokerError::InvalidState)
    }
    pub(super) fn observe_durable(&mut self, id: &str) -> Result<Observation, BrokerError> {
        let state = self.durable_state()?;
        if !state.ready
            || state.storage_failed
            || state.checkpoint.pending.is_some()
            || state.checkpoint.pending_handoff.is_some()
            || state.checkpoint.cleanup
        {
            return Err(BrokerError::InvalidState);
        }
        let session = state.checkpoint.binding.clone();
        let observation = self
            .target
            .durable()
            .ok_or(BrokerError::InvalidContext)?
            .observe(&self.identity, &session, id)
            .map_err(|_| BrokerError::TargetUnavailable)?;
        observation
            .validate()
            .map_err(|_| BrokerError::TargetUnavailable)?;
        let checkpoint = &self.durable_state()?.checkpoint;
        let known = checkpoint
            .originals
            .iter()
            .find(|entry| entry.binding == id)
            .map(|entry| (entry.generation, &entry.value))
            .or_else(|| {
                checkpoint
                    .obligations
                    .iter()
                    .find(|entry| entry.binding == id)
                    .and_then(|entry| entry.last_owned.as_ref())
                    .map(|owned| (owned.generation, &owned.value))
            });
        if observation.binding != id
            || !known.is_some_and(|(generation, value)| {
                generation == observation.generation && value == &observation.value
            })
        {
            return Err(BrokerError::TargetUnavailable);
        }
        Ok(observation)
    }
    pub(super) fn commit_durable(
        &mut self,
        ticket: &super::PreparedAction,
        effects: Vec<crate::model::Effect>,
        authority: &super::AuthoritySnapshot,
    ) -> Result<(), BrokerError> {
        let snapshot = ticket
            .durable_snapshot
            .as_ref()
            .ok_or(BrokerError::InvalidState)?;
        for effect in effects {
            self.guard(authority)?;
            let observed = snapshot
                .iter()
                .find(|entry| entry.binding == effect.binding)
                .ok_or(BrokerError::InvalidEffects)?;
            let checkpoint = &self.durable_state()?.checkpoint;
            let intent = MutationIntent::new(MutationPayload {
                session_id: checkpoint.binding.session_id.clone(),
                target_instance: checkpoint.binding.target_instance.clone(),
                id: MutationId::Apply {
                    sequence: checkpoint
                        .apply_frontier
                        .checked_add(1)
                        .ok_or(BrokerError::InvalidState)?,
                },
                binding: effect.binding,
                expected: VersionedValue {
                    generation: observed.generation,
                    value: observed.value.clone(),
                },
                desired: ExactScalar::from_scalar(&effect.value)
                    .map_err(|_| BrokerError::InvalidEffects)?,
            })
            .map_err(|_| BrokerError::InvalidEffects)?;
            let next = checkpoint
                .admit_apply(intent.clone())
                .map_err(|_| BrokerError::InvalidState)?;
            self.durable_state_mut()?.persist(next)?;
            // Publication can block. Charge its full elapsed time and revocation
            // before dispatching the one new execution mutation.
            self.guard(authority)?;
            self.authority(authority)?;
            self.execution()?;
            let session = self.durable_state()?.checkpoint.binding.clone();
            let receipt = self
                .target
                .durable()
                .ok_or(BrokerError::InvalidContext)?
                .apply(&self.identity, &session, &intent)
                .map_err(|_| BrokerError::TargetUnavailable)?;
            let applied = self
                .durable_state_mut()?
                .settle_mutation(&intent, receipt)?;
            // A returned receipt is settled even when the call consumed the
            // authority deadline or the fence was revoked while it ran.
            self.execution()?;
            if !applied {
                return Err(BrokerError::Conflict);
            }
            self.authority(authority)?;
        }
        self.authority(authority)?;
        Ok(())
    }
    fn cleanup_budget(deadline: Instant) -> Result<(), BrokerError> {
        if Instant::now() >= deadline {
            Err(BrokerError::TargetUnavailable)
        } else {
            Ok(())
        }
    }
    fn publish_cleanup(&mut self, deadline: Instant) -> Result<(), BrokerError> {
        if !self.durable_state()?.checkpoint.cleanup {
            Self::cleanup_budget(deadline)?;
            let mut next = self.durable_state()?.next()?;
            next.cleanup = true;
            self.durable_state_mut()?.persist(next)?;
        }
        Ok(())
    }
    fn cleanup_inventory(&mut self, deadline: Instant) -> Result<(), BrokerError> {
        Self::cleanup_budget(deadline)?;
        let session = self.durable_state()?.checkpoint.binding.clone();
        let inventory = self
            .target
            .durable()
            .ok_or(BrokerError::InvalidContext)?
            .inventory(&self.identity, &session)
            .map_err(|_| BrokerError::TargetUnavailable)?;
        self.durable_state()?
            .checkpoint
            .compare_frontiers(&inventory)
            .map_err(|_| BrokerError::TargetUnavailable)
    }
    fn settle_release(
        &mut self,
        intent: ReleaseIntent,
        receipt: ReleaseReceipt,
    ) -> Result<(), BrokerError> {
        receipt
            .validate_for(&intent)
            .map_err(|_| BrokerError::TargetUnavailable)?;
        // A retained predecessor release may predate a recovery handoff, but
        // an unexplained newer frontier cannot serve as cleanup evidence.
        if receipt.handoff_frontier > self.durable_state()?.checkpoint.handoff_frontier {
            return Err(BrokerError::TargetUnavailable);
        }
        let mut next = self.durable_state()?.next()?;
        next.pending = None;
        next.pending_handoff = None;
        next.released = Some(Released { intent, receipt });
        self.durable_state_mut()?.persist(next)?;
        self.durable_state_mut()?.prove(CleanupKind::Released);
        Ok(())
    }
    fn deliver_handoff(
        &mut self,
        intent: HandoffIntent,
        deadline: Instant,
    ) -> Result<(), BrokerError> {
        Self::cleanup_budget(deadline)?;
        let session = self.durable_state()?.checkpoint.binding.clone();
        let receipt = self
            .target
            .durable()
            .ok_or(BrokerError::InvalidContext)?
            .handoff(&self.identity, &session, &intent)
            .map_err(|_| BrokerError::TargetUnavailable)?;
        receipt
            .validate_for(&intent)
            .map_err(|_| BrokerError::TargetUnavailable)?;
        let mut next = self.durable_state()?.next()?;
        next.epoch = receipt.to_epoch;
        next.handoff_frontier = receipt.sequence;
        next.pending_handoff = None;
        self.durable_state_mut()?.persist(next)?;
        Ok(())
    }
    fn bind_recovery(&mut self, deadline: Instant) -> Result<(), BrokerError> {
        let state = self.durable_state()?;
        let Some(owner) = state.recovery_owner.clone() else {
            return Ok(());
        };
        if state.handoff_bound {
            return Ok(());
        }
        if let Some(intent) = state.checkpoint.pending_handoff.clone() {
            let current = intent.payload.new_owner == owner;
            self.deliver_handoff(intent, deadline)?;
            if current {
                self.durable_state_mut()?.handoff_bound = true;
                return Ok(());
            }
        }
        Self::cleanup_budget(deadline)?;
        let mut nonce = [0u8; 32];
        use windows_sys::Win32::Security::Cryptography::{
            BCRYPT_USE_SYSTEM_PREFERRED_RNG, BCryptGenRandom,
        };
        if unsafe {
            BCryptGenRandom(
                std::ptr::null_mut(),
                nonce.as_mut_ptr(),
                32,
                BCRYPT_USE_SYSTEM_PREFERRED_RNG,
            )
        } < 0
        {
            return Err(BrokerError::TargetUnavailable);
        }
        let checkpoint = &self.durable_state()?.checkpoint;
        let intent = HandoffIntent::new(HandoffPayload {
            session_id: checkpoint.binding.session_id.clone(),
            target_instance: checkpoint.binding.target_instance.clone(),
            sequence: checkpoint
                .handoff_frontier
                .checked_add(1)
                .ok_or(BrokerError::InvalidState)?,
            from_epoch: checkpoint.epoch,
            new_owner: owner,
            nonce: nonce.iter().map(|byte| format!("{byte:02x}")).collect(),
        })
        .map_err(|_| BrokerError::InvalidState)?;
        let mut next = self.durable_state()?.next()?;
        next.pending_handoff = Some(intent.clone());
        Self::cleanup_budget(deadline)?;
        self.durable_state_mut()?.persist(next)?;
        self.deliver_handoff(intent, deadline)?;
        self.durable_state_mut()?.handoff_bound = true;
        Ok(())
    }
    fn restore_one(
        &mut self,
        intent: MutationIntent,
        deadline: Instant,
    ) -> Result<bool, BrokerError> {
        Self::cleanup_budget(deadline)?;
        let session = self.durable_state()?.checkpoint.binding.clone();
        let receipt = match intent.payload.id {
            MutationId::Apply { .. } => self
                .target
                .durable()
                .ok_or(BrokerError::InvalidContext)?
                .resolve_or_cancel(&self.identity, &session, &intent),
            MutationId::Restore { .. } => self
                .target
                .durable()
                .ok_or(BrokerError::InvalidContext)?
                .restore(&self.identity, &session, &intent),
        }
        .map_err(|_| BrokerError::TargetUnavailable)?;
        self.durable_state_mut()?.settle_mutation(&intent, receipt)
    }
    fn cleanup_durable(
        &mut self,
        deadline: Instant,
        restored: &mut usize,
    ) -> Result<(), BrokerError> {
        Self::cleanup_budget(deadline)?;
        if self.durable_state()?.storage_failed {
            return Err(BrokerError::TargetUnavailable);
        }
        let state = self
            .target
            .state(&self.identity)
            .map_err(|_| BrokerError::TargetUnavailable)?;
        self.publish_cleanup(deadline)?;
        if state == super::TargetState::Retired {
            self.durable_state_mut()?.prove(CleanupKind::TargetRetired);
            return Ok(());
        }
        if state != super::TargetState::Bound {
            return Err(BrokerError::TargetUnavailable);
        }
        if matches!(
            self.durable_state()?.checkpoint.pending,
            Some(PendingIntent::Grant { .. })
        ) || matches!(
            self.durable_state()?.checkpoint.grant_outcome,
            GrantOutcome::CancelledNeverGranted {}
        ) {
            Self::cleanup_budget(deadline)?;
            let intent = self.durable_state()?.grant_intent.clone();
            let receipt = self
                .target
                .durable()
                .ok_or(BrokerError::InvalidContext)?
                .resolve_or_cancel_grant(&self.identity, &intent)
                .map_err(|_| BrokerError::TargetUnavailable)?;
            receipt
                .validate_for(&intent)
                .map_err(|_| BrokerError::TargetUnavailable)?;
            if matches!(
                self.durable_state()?.checkpoint.pending,
                Some(PendingIntent::Grant { .. })
            ) {
                self.durable_state_mut()?.settle_grant(receipt)?;
            } else if !matches!(receipt.outcome, GrantOutcome::CancelledNeverGranted {}) {
                return Err(BrokerError::TargetUnavailable);
            }
            if matches!(
                self.durable_state()?.checkpoint.grant_outcome,
                GrantOutcome::CancelledNeverGranted {}
            ) {
                self.durable_state_mut()?.prove(CleanupKind::CancelledGrant);
                return Ok(());
            }
        }
        // Release can already have removed active custody. Resolve its retained
        // tombstone before issuing a handoff which requires active custody.
        let release = match &self.durable_state()?.checkpoint.pending {
            Some(PendingIntent::Release { intent }) => Some(intent.clone()),
            _ => self
                .durable_state()?
                .checkpoint
                .released
                .as_ref()
                .map(|released| released.intent.clone()),
        };
        if let Some(intent) = release {
            Self::cleanup_budget(deadline)?;
            let session = self.durable_state()?.checkpoint.binding.clone();
            let receipt = self
                .target
                .durable()
                .ok_or(BrokerError::InvalidContext)?
                .query_release(&self.identity, &session, &intent)
                .map_err(|_| BrokerError::TargetUnavailable)?;
            if let Some(receipt) = receipt {
                return self.settle_release(intent, receipt);
            }
            if self.durable_state()?.checkpoint.released.is_some() {
                return Err(BrokerError::TargetUnavailable);
            }
        }
        self.bind_recovery(deadline)?;
        Self::cleanup_budget(deadline)?;
        let session = self.durable_state()?.checkpoint.binding.clone();
        self.target
            .durable()
            .ok_or(BrokerError::InvalidContext)?
            .begin_cleanup(&self.identity, &session)
            .map_err(|_| BrokerError::TargetUnavailable)?;
        self.cleanup_inventory(deadline)?;
        if let Some(PendingIntent::Mutation { intent }) =
            self.durable_state()?.checkpoint.pending.clone()
        {
            let is_restore = matches!(intent.payload.id, MutationId::Restore { .. });
            if self.restore_one(intent, deadline)? && is_restore {
                *restored += 1;
            }
            self.cleanup_inventory(deadline)?;
        }
        let obligations = self.durable_state()?.checkpoint.obligations.clone();
        for entry in obligations.into_iter().rev() {
            Self::cleanup_budget(deadline)?;
            if self.durable_state()?.checkpoint.restore_receipts.iter().any(|receipt|
                matches!(&receipt.id,MutationId::Restore {binding,..} if binding==&entry.binding))
            { continue; }
            let owned = entry.last_owned.ok_or(BrokerError::InvalidState)?;
            let intent = MutationIntent::new(MutationPayload {
                session_id: session.session_id.clone(),
                target_instance: session.target_instance.clone(),
                id: MutationId::Restore {
                    binding: entry.binding.clone(),
                    last_owned_apply_seq: owned.apply_sequence,
                },
                binding: entry.binding,
                expected: VersionedValue {
                    generation: owned.generation,
                    value: owned.value,
                },
                desired: entry.baseline.value,
            })
            .map_err(|_| BrokerError::InvalidState)?;
            let mut next = self.durable_state()?.next()?;
            next.pending = Some(PendingIntent::Mutation {
                intent: intent.clone(),
            });
            self.durable_state_mut()?.persist(next)?;
            if self.restore_one(intent, deadline)? {
                *restored += 1;
            }
        }
        if !self.durable_state()?.checkpoint.obligations.is_empty() {
            return Err(BrokerError::Conflict);
        }
        self.cleanup_inventory(deadline)?;
        let intent = if let Some(PendingIntent::Release { intent }) =
            &self.durable_state()?.checkpoint.pending
        {
            intent.clone()
        } else {
            let checkpoint = &self.durable_state()?.checkpoint;
            let intent = ReleaseIntent::new(ReleasePayload {
                session_id: session.session_id.clone(),
                target_instance: session.target_instance.clone(),
                apply_frontier: checkpoint.apply_frontier,
                originals_sha256: originals_sha256(&checkpoint.originals)
                    .map_err(|_| BrokerError::InvalidState)?,
            })
            .map_err(|_| BrokerError::InvalidState)?;
            Self::cleanup_budget(deadline)?;
            let mut next = self.durable_state()?.next()?;
            next.pending = Some(PendingIntent::Release {
                intent: intent.clone(),
            });
            self.durable_state_mut()?.persist(next)?;
            intent
        };
        Self::cleanup_budget(deadline)?;
        let receipt = self
            .target
            .durable()
            .ok_or(BrokerError::InvalidContext)?
            .release(&self.identity, &session, &intent)
            .map_err(|_| BrokerError::TargetUnavailable)?;
        self.settle_release(intent, receipt)
    }
    pub(super) fn close_durable_until(&mut self, deadline: Instant) -> CleanupReport {
        self.fence.revoke();
        if let Some(state) = self.durable.as_mut() {
            state.ready = false;
        }
        let mut restored = 0;
        if self.durable_cleanup().is_none() {
            let _ = self.cleanup_durable(deadline, &mut restored);
        }
        let Some(state) = self.durable.as_ref() else {
            return CleanupReport {
                status: CleanupStatus::Incomplete,
                remaining: 1,
                restored,
                conflicts: 0,
            };
        };
        CleanupReport {
            status: match state.proof.as_ref().map(|proof| proof.kind) {
                Some(CleanupKind::TargetRetired) => CleanupStatus::TargetRetired,
                Some(_) => CleanupStatus::Restored,
                None => CleanupStatus::Incomplete,
            },
            remaining: if state.proof.is_some() {
                0
            } else {
                state.checkpoint.obligations.len().max(1)
            },
            restored,
            conflicts: state
                .checkpoint
                .restore_receipts
                .iter()
                .filter(|receipt| matches!(receipt.result, MutationResult::NotApplied {}))
                .count(),
        }
    }
}

#[cfg(all(test, windows))]
#[path = "durable-broker-tests.rs"]
pub(crate) mod tests;
