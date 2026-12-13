//! Owner-local session host behind `tweakloom-own-host`.
//!
//! Lua mods run against one held process on the owner's own machine. Each
//! mod has its own Lua engine and broker: Lua proposes typed effects, the
//! broker journals and writes them through `windows-owner-v1`, and `restore`
//! puts that mod's journaled values back independently of Lua. Several mods
//! share the one held process (`attach`, then `load` per mod); `init` is the
//! single-mod form and loads its program as the mod `main`.
//!
//! Two mods may write the same memory. A write over another mod's change
//! that is still in effect is refused with `claimed` and the holder, unless
//! the caller resends it with `share` (the owner chose "run both anyway").
//! The claims ledger (`crate::claims`) then keeps undo honest: stopping any
//! mod, in any order, restores only that mod's change, and whoever restores
//! last puts back the true original. A `start` never refuses on a claim; it
//! reports what it shared.
//!
//! The authority is local and fixed. It names no account and no deployment,
//! it is not an entitlement, and nothing here touches release, QA or
//! readiness state. The caller decides which programs run (the desktop asks
//! the owner before running a mod someone else wrote); every program runs in
//! the same sandbox with no I/O and writes only through its declared
//! locations.
//!
//! Wire: private stdin/stdout NDJSON. Request IDs are positive, at most
//! 2^53-1 and strictly increasing; `init` or `attach` comes first and once.
//! Replies carry fixed codes; a location problem also names the mod's own
//! binding ID. No source, value, address, module name or OS diagnostic is
//! ever written to stdout or stderr. See docs/owner-host-contract.md.
//!
//! Holds ("freeze") re-apply one control's value on a bounded interval
//! between requests: a reader thread hands frames to this thread, which owns
//! every Lua engine and broker and runs due holds while it waits for input.
//! A hold whose memory another mod's later write covers pauses until that
//! write is undone.

use std::cell::RefCell;
use std::collections::{BTreeMap, BTreeSet};
use std::io::{self, BufRead, Write};
use std::rc::Rc;
use std::sync::mpsc::{self, Receiver, RecvTimeoutError};
use std::thread;
use std::time::{Duration, Instant};

use serde::Deserialize;
use serde_json::{Value, json};

use crate::broker::{
    AuthoritySnapshot, Broker, BrokerError, CleanupStatus, Origin, Reading, SessionContext, Target,
    TargetIdentity, TargetState, validate_context,
};
use crate::claims::{Claim, Ledger, Range, Rebase};
use crate::engine::Engine;
use crate::locations::{self, Location, LocationKind};
use crate::model::{Action, Effect, Program, Scalar};
use crate::owner_target::{ADAPTER_ID, AttachFailure, OwnerTarget, SharedTarget};

/// Fixed local subject: ASCII "owner-local", zero padded. Not an account.
pub const OWNER_SUBJECT: &str = "6f776e65722d6c6f63616c0000000000";
/// Fixed local deployment: the same marker. Not a deployment.
pub const OWNER_DEPLOYMENT: &str =
    "6f776e65722d6c6f63616c000000000000000000000000000000000000000000";
const FRAME_LIMIT: usize = 1024 * 1024;
const REPLY_LIMIT: usize = 192 * 1024;
const COMMAND_LIMIT: u64 = 10_000_000;
const MAX_REQUEST: u64 = (1_u64 << 53) - 1;
const AUTHORITY: Duration = Duration::from_secs(30);
const MAX_GRANTS: usize = 128;
/// Hold interval bounds and default, in milliseconds.
pub const HOLD_MIN_MS: u64 = 100;
pub const HOLD_MAX_MS: u64 = 5000;
pub const HOLD_DEFAULT_MS: u64 = 250;
const MAX_HOLDS: usize = 128;
/// Mods one host runs against one game process.
pub const MAX_MODS: usize = 32;
/// The mod `init` loads, and the mod a request without `mod` addresses.
pub const MAIN_MOD: &str = "main";
/// A write that met a value the game changed in the same instant is tried
/// again this many times before the request reports it.
const CONFLICT_ATTEMPTS: usize = 3;
const IDLE_WAIT: Duration = Duration::from_secs(3600);
/// Exit status after EOF when restoration could not be confirmed.
pub const EXIT_UNCERTAIN: i32 = 3;

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct TargetWire {
    process_id: u32,
    /// The process creation FILETIME as a decimal string, as discovery reports it.
    creation_time: String,
    game_id: String,
    game_build: String,
    mode: String,
    permitted_modes: Vec<String>,
}

#[derive(Deserialize)]
#[serde(tag = "op", rename_all = "snake_case", deny_unknown_fields)]
enum Request {
    /// The single-mod form: `attach` plus `load` of the mod `main`.
    Init {
        request_id: u64,
        target: Box<TargetWire>,
        program: Box<Program>,
        /// The locations file text exactly as read, so duplicate keys stay visible.
        locations: String,
    },
    Attach {
        request_id: u64,
        target: Box<TargetWire>,
    },
    Load {
        request_id: u64,
        #[serde(rename = "mod")]
        owner: String,
        program: Box<Program>,
        locations: String,
    },
    Start {
        request_id: u64,
        #[serde(default, rename = "mod")]
        owner: Option<String>,
    },
    Set {
        request_id: u64,
        #[serde(default, rename = "mod")]
        owner: Option<String>,
        control_id: String,
        value: Scalar,
        /// The owner chose to write over another mod's change anyway.
        #[serde(default)]
        share: bool,
    },
    Hold {
        request_id: u64,
        #[serde(default, rename = "mod")]
        owner: Option<String>,
        control_id: String,
        value: Scalar,
        #[serde(default)]
        interval_ms: Option<u64>,
        #[serde(default)]
        share: bool,
    },
    Release {
        request_id: u64,
        #[serde(default, rename = "mod")]
        owner: Option<String>,
        control_id: String,
    },
    Observe {
        request_id: u64,
        #[serde(default, rename = "mod")]
        owner: Option<String>,
    },
    /// With `mod`, that mod only; without, every mod.
    Restore {
        request_id: u64,
        #[serde(default, rename = "mod")]
        owner: Option<String>,
    },
    Shutdown {
        request_id: u64,
    },
}

impl Request {
    fn id(&self) -> u64 {
        match self {
            Self::Init { request_id, .. }
            | Self::Attach { request_id, .. }
            | Self::Load { request_id, .. }
            | Self::Start { request_id, .. }
            | Self::Set { request_id, .. }
            | Self::Hold { request_id, .. }
            | Self::Release { request_id, .. }
            | Self::Observe { request_id, .. }
            | Self::Restore { request_id, .. }
            | Self::Shutdown { request_id } => *request_id,
        }
    }
}

#[derive(Clone, Copy, Eq, Ord, PartialEq, PartialOrd)]
enum Outcome {
    /// Every journaled value is back, or the process exited.
    Clean,
    /// Values the game itself changed since, or whose location no longer
    /// exists, were left as they are. Owner policy; nothing is uncertain.
    Left,
    /// A value or patch could not be checked or put back.
    Uncertain,
}

impl Outcome {
    const fn code(self) -> &'static str {
        match self {
            Self::Clean => "clean",
            Self::Left => "left",
            Self::Uncertain => "uncertain",
        }
    }
}

/// One held control: its value is applied again on every due tick.
struct Hold {
    value: Scalar,
    interval: Duration,
    next: Instant,
    /// What the last application did: applied, unchanged, unresolved, or
    /// paused (another mod's later write covers it).
    last: &'static str,
}

/// Another mod whose write is in effect where this one would write.
#[derive(Clone)]
struct Holder {
    owner: String,
    binding: String,
    control: Option<String>,
}

impl Holder {
    fn json(&self) -> Value {
        json!({"mod": self.owner, "binding": self.binding, "control_id": self.control})
    }
}

/// A refused round trip, as a fixed code and possibly the mod's binding and
/// the mod holding it.
struct Refusal {
    code: String,
    binding: Option<String>,
    holder: Option<Holder>,
}

impl Refusal {
    fn plain(code: &str) -> Self {
        Self {
            code: code.to_owned(),
            binding: None,
            holder: None,
        }
    }
}

/// What a completed round trip did.
struct Ran {
    unavailable: Vec<String>,
    wrote: bool,
    /// Bindings written over another mod's change, with that mod.
    shared: Vec<(String, Holder)>,
}

/// One loaded mod: its own Lua engine, broker journal and holds.
struct ModSession {
    engine: Engine,
    broker: Broker<SharedTarget>,
    locations: BTreeMap<String, Location>,
    unlocated: Vec<String>,
    release_id: String,
    grants: Vec<String>,
    faulted: bool,
    poisoned: bool,
    restored: Option<Outcome>,
    holds: BTreeMap<String, Hold>,
}

/// A mod's program and locations, checked before anything is attached.
struct Checked {
    program: Program,
    grants: Vec<String>,
    selected: locations::Selected,
}

/// Every mod running against the one held process.
struct Host {
    target: Rc<RefCell<OwnerTarget>>,
    identity: TargetIdentity,
    context: SessionContext,
    mods: BTreeMap<String, ModSession>,
    /// Load order; restore-all runs it backwards.
    order: Vec<String>,
    ledger: Ledger,
}

/// Error replies for well-framed requests that leave the process running.
fn error(id: u64, code: &str) -> Value {
    json!({"request_id": id, "status": "error", "code": code})
}

fn frame<R: BufRead>(input: &mut R) -> io::Result<Option<Vec<u8>>> {
    let mut value = Vec::new();
    loop {
        let available = input.fill_buf()?;
        if available.is_empty() {
            return if value.is_empty() {
                Ok(None)
            } else {
                Err(io::ErrorKind::InvalidData.into())
            };
        }
        let newline = available.iter().position(|byte| *byte == b'\n');
        let count = newline.map_or(available.len(), |index| index + 1);
        if value.len().saturating_add(count) > FRAME_LIMIT {
            return Err(io::ErrorKind::InvalidData.into());
        }
        value.extend_from_slice(&available[..count]);
        input.consume(count);
        if newline.is_some() {
            value.pop();
            return Ok(Some(value));
        }
    }
}

fn send<W: Write>(output: &mut W, reply: &Value) -> io::Result<()> {
    let encoded = serde_json::to_vec(reply)?;
    if encoded.len() + 1 > REPLY_LIMIT {
        return Err(io::ErrorKind::InvalidData.into());
    }
    output.write_all(&encoded)?;
    output.write_all(b"\n")?;
    output.flush()
}

fn creation_time(text: &str) -> Option<u64> {
    let digits = text.as_bytes();
    if digits.is_empty()
        || digits.len() > 20
        || digits[0] == b'0'
        || !digits.iter().all(u8::is_ascii_digit)
    {
        return None;
    }
    text.parse().ok()
}

/// A mod name: lowercase words joined by single hyphens, at most 48 bytes.
fn mod_id(text: &str) -> bool {
    !text.is_empty()
        && text.len() <= 48
        && text.split('-').all(|word| {
            !word.is_empty()
                && word
                    .bytes()
                    .all(|byte| byte.is_ascii_lowercase() || byte.is_ascii_digit())
        })
}

/// The local owner holds every benefit the owner's own program names.
fn owner_grants(program: &Program) -> Option<Vec<String>> {
    let grants: BTreeSet<&String> = program
        .document
        .controls
        .iter()
        .flat_map(|control| control.required_benefits.iter())
        .collect();
    (grants.len() <= MAX_GRANTS).then(|| grants.into_iter().cloned().collect())
}

fn identity_json(identity: &TargetIdentity) -> Value {
    json!({
        "process_id": identity.process_id,
        "instance_id": identity.instance_id,
        "adapter_id": identity.adapter_id,
        "game_id": identity.game_id,
        "game_build": identity.game_build,
        "mode": identity.mode,
    })
}

fn same(left: &Scalar, right: &Scalar) -> bool {
    match (left, right) {
        (Scalar::Number(a), Scalar::Number(b)) => a.to_bits() == b.to_bits(),
        (Scalar::Bool(a), Scalar::Bool(b)) => a == b,
        (Scalar::String(a), Scalar::String(b)) => a == b,
        _ => false,
    }
}

fn attach_reply(id: u64, failure: AttachFailure) -> Value {
    let mut reply = error(id, failure.error.code());
    if let Some(binding) = failure.binding {
        reply["binding"] = json!(binding);
    }
    reply
}

/// The target description as a broker context, checked before any handle
/// is opened.
fn described(id: u64, target: &TargetWire) -> Result<(u64, SessionContext), Value> {
    let created =
        creation_time(&target.creation_time).ok_or_else(|| error(id, "invalid_target"))?;
    let context = SessionContext {
        game_id: target.game_id.clone(),
        game_build: target.game_build.clone(),
        permitted_modes: target.permitted_modes.clone(),
        subject_id: OWNER_SUBJECT.to_owned(),
        deployment_id: OWNER_DEPLOYMENT.to_owned(),
    };
    let provisional = TargetIdentity {
        process_id: target.process_id,
        instance_id: "0".repeat(64),
        game_id: target.game_id.clone(),
        game_build: target.game_build.clone(),
        mode: target.mode.clone(),
        adapter_id: ADAPTER_ID.to_owned(),
    };
    if validate_context(&context, &provisional).is_err() {
        return Err(error(
            id,
            if target.permitted_modes.contains(&target.mode) {
                "invalid_target"
            } else {
                "mode_not_permitted"
            },
        ));
    }
    Ok((created, context))
}

/// A mod's program and locations, checked without the target.
fn checked(
    id: u64,
    context: &SessionContext,
    program: Program,
    text: &str,
) -> Result<Checked, Value> {
    program
        .validate()
        .map_err(|_| error(id, "invalid_program"))?;
    let grants = owner_grants(&program).ok_or_else(|| error(id, "invalid_program"))?;
    let located = |problem: locations::LocationsError| {
        let mut reply = error(id, problem.code);
        if let Some(binding) = problem.binding {
            reply["binding"] = json!(binding);
        }
        reply
    };
    let file = locations::parse(text).map_err(located)?;
    let selected = locations::select(
        file,
        &context.game_id,
        &context.game_build,
        &program.document,
    )
    .map_err(located)?;
    Ok(Checked {
        program,
        grants,
        selected,
    })
}

/// Broker errors that leave the broker usable: preflight refusals, an
/// adapter-proven absent location and a write that met the game's own write.
fn soft(error: BrokerError) -> bool {
    matches!(
        error,
        BrokerError::InvalidAction
            | BrokerError::InvalidState
            | BrokerError::AccessDenied
            | BrokerError::Unresolved
            | BrokerError::Conflict
    )
}

const fn origin(origin: Origin) -> &'static str {
    match origin {
        Origin::Untouched => "untouched",
        Origin::Original => "original",
        Origin::Owned => "owned",
        Origin::External => "external",
        Origin::Unknown => "unknown",
    }
}

impl ModSession {
    fn authority(&self) -> AuthoritySnapshot {
        let now = Instant::now();
        AuthoritySnapshot {
            release_id: self.release_id.clone(),
            subject_id: OWNER_SUBJECT.to_owned(),
            deployment_id: OWNER_DEPLOYMENT.to_owned(),
            revision: 1,
            grants: self.grants.clone(),
            issued_at: now,
            valid_until: now + AUTHORITY,
        }
    }

    fn usable(&self) -> bool {
        !self.faulted && !self.poisoned && self.restored.is_none()
    }

    fn settled(&self) -> bool {
        matches!(self.restored, Some(Outcome::Clean | Outcome::Left))
    }

    /// A fault, a failed script or a restore ends every hold.
    fn settle_holds(&mut self) {
        if !self.usable() {
            self.holds.clear();
        }
    }
}

impl Host {
    fn attach(id: u64, target: &TargetWire) -> Result<Self, Value> {
        let (created, context) = described(id, target)?;
        Self::open(id, target, created, context)
    }

    fn open(
        id: u64,
        target: &TargetWire,
        created: u64,
        context: SessionContext,
    ) -> Result<Self, Value> {
        let held = OwnerTarget::open(
            target.process_id,
            created,
            &target.game_id,
            &target.game_build,
            &target.mode,
        )
        .map_err(|failure| attach_reply(id, failure))?;
        let identity = held.identity().clone();
        validate_context(&context, &identity).map_err(|_| error(id, "invalid_target"))?;
        Ok(Self {
            target: Rc::new(RefCell::new(held)),
            identity,
            context,
            mods: BTreeMap::new(),
            order: Vec::new(),
            ledger: Ledger::new(),
        })
    }

    /// The single-mod form, with its original refusal order: the program and
    /// locations are checked before the process is opened.
    fn init(
        id: u64,
        target: &TargetWire,
        program: Program,
        text: &str,
    ) -> Result<(Self, Value), Value> {
        let (created, context) = described(id, target)?;
        let ready = checked(id, &context, program, text)?;
        let mut host = Self::open(id, target, created, context)?;
        let (build_key, unlocated) = host.install(id, MAIN_MOD, ready)?;
        let reply = json!({
            "request_id": id,
            "status": "ready",
            "authority": "owner-local",
            "identity": identity_json(&host.identity),
            "build_key": build_key,
            "unlocated": unlocated,
        });
        Ok((host, reply))
    }

    fn load(&mut self, id: u64, owner: &str, program: Program, text: &str) -> Value {
        if !mod_id(owner) {
            return error(id, "invalid_mod");
        }
        match self.mods.get(owner) {
            Some(existing) if !existing.settled() => return error(id, "invalid_state"),
            None if self.mods.len() >= MAX_MODS => return error(id, "too_many_mods"),
            _ => {}
        }
        let ready = match checked(id, &self.context, program, text) {
            Ok(ready) => ready,
            Err(reply) => return reply,
        };
        match self.install(id, owner, ready) {
            Ok((build_key, unlocated)) => json!({
                "request_id": id,
                "status": "ready",
                "mod": owner,
                "build_key": build_key,
                "unlocated": unlocated,
            }),
            Err(reply) => reply,
        }
    }

    /// Binds a checked mod's locations to the held process and starts its own
    /// engine and broker. A settled mod of the same name is replaced.
    fn install(
        &mut self,
        id: u64,
        owner: &str,
        ready: Checked,
    ) -> Result<(String, Vec<String>), Value> {
        let Checked {
            program,
            grants,
            selected,
        } = ready;
        self.target.borrow_mut().remove(owner);
        self.target
            .borrow_mut()
            .add(owner, &selected.bindings)
            .map_err(|failure| attach_reply(id, failure))?;
        let (engine, broker, release_id) = match self.parts(owner, program) {
            Ok(parts) => parts,
            Err(code) => {
                self.target.borrow_mut().remove(owner);
                return Err(error(id, code));
            }
        };
        let session = ModSession {
            engine,
            broker,
            locations: selected.bindings,
            unlocated: selected.unlocated.clone(),
            release_id,
            grants,
            faulted: false,
            poisoned: false,
            restored: None,
            holds: BTreeMap::new(),
        };
        self.mods.insert(owner.to_owned(), session);
        if !self.order.iter().any(|known| known == owner) {
            self.order.push(owner.to_owned());
        }
        Ok((selected.build_key, selected.unlocated))
    }

    /// A mod's own engine and broker over its view of the held process.
    fn parts(
        &self,
        owner: &str,
        program: Program,
    ) -> Result<(Engine, Broker<SharedTarget>, String), &'static str> {
        let engine = Engine::new(program.clone()).map_err(|error| error.code())?;
        let release_id = program.release_id.clone();
        let shared = SharedTarget::new(Rc::clone(&self.target), owner);
        let mut broker = Broker::new(program, self.context.clone(), self.identity.clone(), shared)
            .map_err(|_| "invalid_target")?;
        broker
            .enable_partial_start()
            .and_then(|()| broker.enable_retryable_conflicts())
            .map_err(|_| "invalid_target")?;
        Ok((engine, broker, release_id))
    }

    fn settled(&self) -> bool {
        self.mods.values().all(ModSession::settled)
    }

    fn refused(&self, id: u64, owner: &str, code: &str) -> Value {
        let mut reply = error(id, code);
        if let Some(session) = self.mods.get(owner) {
            reply["usable"] = json!(session.usable());
        }
        reply
    }

    fn refusal_json(&self, id: u64, owner: &str, refusal: Refusal) -> Value {
        let mut reply = self.refused(id, owner, &refusal.code);
        if let Some(binding) = refusal.binding {
            reply["binding"] = json!(binding);
        }
        if let Some(holder) = refusal.holder {
            reply["holder"] = holder.json();
        }
        reply
    }

    fn original(&self, me: &str, mine: &ModSession, claim: &Claim) -> Option<Scalar> {
        if claim.owner == me {
            mine.broker.original(&claim.binding).cloned()
        } else {
            self.mods
                .get(&claim.owner)
                .and_then(|other| other.broker.original(&claim.binding).cloned())
        }
    }

    /// The other mod whose write is in effect where `range` lies. Walking a
    /// stack from the top, an entry whose memory still equals its original
    /// shows the value below it; the first entry that differs is in effect.
    fn holder(&self, me: &str, mine: &ModSession, range: &Range) -> Option<Holder> {
        for overlap in self.ledger.overlapping(range) {
            for (claim, control) in overlap.entries {
                let Some(original) = self.original(me, mine, &claim) else {
                    continue;
                };
                let key = format!("{}/{}", claim.owner, claim.binding);
                let current = self.target.borrow_mut().read(&self.identity, &key);
                // An unreadable value might still be that mod's change.
                let in_effect = current.map_or(true, |value| !same(&value, &original));
                if in_effect {
                    if claim.owner == me {
                        break;
                    }
                    return Some(Holder {
                        owner: claim.owner,
                        binding: claim.binding,
                        control,
                    });
                }
            }
        }
        None
    }

    fn inherit(&mut self, me: &str, mine: &mut ModSession, heir: &Claim, original: Scalar) {
        if heir.owner == me {
            mine.broker.inherit(&heir.binding, original);
        } else if let Some(other) = self.mods.get_mut(&heir.owner) {
            other.broker.inherit(&heir.binding, original);
        }
    }

    fn rebase(
        &mut self,
        me: &str,
        mine: &mut ModSession,
        rebase: Rebase,
        covered: Option<&Scalar>,
    ) {
        match rebase {
            Rebase::Inherit { heir, from } => {
                if let Some(original) = self.original(me, mine, &from) {
                    self.inherit(me, mine, &heir, original);
                }
            }
            Rebase::Reset { claim } => {
                if let Some(value) = covered {
                    self.inherit(me, mine, &claim, value.clone());
                }
            }
        }
    }

    /// prepare -> Lua -> commit for one mod, retried when the game wrote the
    /// same value in the same instant. `quiet` skips the write when Lua
    /// proposes exactly what memory already holds (a hold tick with nothing
    /// to do).
    fn run(
        &mut self,
        owner: &str,
        action: Action,
        quiet: bool,
        share: bool,
    ) -> Result<Ran, Refusal> {
        let Some(mut session) = self.mods.remove(owner) else {
            return Err(Refusal::plain("unknown_mod"));
        };
        let mut attempts = 0;
        let result = loop {
            attempts += 1;
            match self.round_trip(owner, &mut session, action.clone(), quiet, share) {
                Err(refusal) if refusal.code == "conflict" && attempts < CONFLICT_ATTEMPTS => {}
                result => break result,
            }
        };
        self.mods.insert(owner.to_owned(), session);
        result
    }

    fn round_trip(
        &mut self,
        owner: &str,
        session: &mut ModSession,
        action: Action,
        quiet: bool,
        share: bool,
    ) -> Result<Ran, Refusal> {
        if session.restored.is_some() {
            return Err(Refusal::plain("invalid_state"));
        }
        let authority = session.authority();
        let ticket = match session.broker.prepare(action, &authority) {
            Ok(ticket) => ticket,
            Err(failure) => {
                session.faulted |= !soft(failure);
                return Err(Refusal::plain(&failure.to_string()));
            }
        };
        let unavailable = ticket.unavailable().to_vec();
        let start = matches!(ticket.action(), Action::Start);
        let control = match ticket.action() {
            Action::Set { control_id, .. } => Some(control_id.clone()),
            _ => None,
        };
        let proposed = match ticket.action() {
            Action::Start => session.engine.execute_start_available(
                ticket.snapshot().to_vec(),
                ticket.grants().to_vec(),
                &unavailable,
            ),
            action => session.engine.execute(
                action.clone(),
                ticket.snapshot().to_vec(),
                ticket.grants().to_vec(),
            ),
        };
        let effects: Vec<Effect> = match proposed {
            Ok(effects) => effects,
            Err(failure) => {
                session.broker.cancel_pending();
                session.poisoned = true;
                return Err(Refusal::plain(failure.code()));
            }
        };
        // A value the cell cannot hold exactly is refused before any write.
        if let Some(effect) = effects.iter().find(|effect| {
            !session
                .locations
                .get(&effect.binding)
                .is_some_and(|place| place.holds(&effect.value))
        }) {
            let binding = effect.binding.clone();
            // Lua has already started; a broker that never committed Start
            // could not follow it, so a refused start ends execution.
            if start {
                session.poisoned = true;
            }
            session.broker.cancel_pending();
            return Err(Refusal {
                code: "value_unrepresentable".to_owned(),
                binding: Some(binding),
                holder: None,
            });
        }
        if quiet
            && effects.iter().all(|effect| {
                ticket
                    .snapshot()
                    .iter()
                    .any(|held| held.binding == effect.binding && same(&held.value, &effect.value))
            })
        {
            session.broker.cancel_pending();
            return Ok(Ran {
                unavailable,
                wrote: false,
                shared: Vec::new(),
            });
        }
        // Where each write lands, and whose change is in effect there now.
        let mut places = Vec::new();
        let mut shared = Vec::new();
        for effect in &effects {
            let key = format!("{owner}/{}", effect.binding);
            let Ok(range) = self.target.borrow().range(&self.identity, &key) else {
                continue;
            };
            if let Some(holder) = self.holder(owner, session, &range) {
                shared.push((effect.binding.clone(), holder));
            }
            places.push((effect.binding.clone(), range));
        }
        // A start never refuses on a claim: it reports what it shared.
        if !shared.is_empty() && !share && !start {
            session.broker.cancel_pending();
            let (binding, holder) = shared.swap_remove(0);
            return Err(Refusal {
                code: "claimed".to_owned(),
                binding: Some(binding),
                holder: Some(holder),
            });
        }
        let covered: BTreeMap<String, Scalar> = ticket
            .snapshot()
            .iter()
            .map(|held| (held.binding.clone(), held.value.clone()))
            .collect();
        let committed = session.broker.commit(ticket, effects.clone(), &authority);
        // Record every write that applied, whatever the batch reported after it.
        for (binding, range) in places {
            let Some(effect) = effects.iter().find(|effect| effect.binding == binding) else {
                continue;
            };
            if !session.broker.owns(&binding, &effect.value) {
                continue;
            }
            let claim = Claim::new(owner, &binding);
            for rebase in self.ledger.applied(&claim, &range, control.as_deref()) {
                self.rebase(owner, session, rebase, covered.get(&binding));
            }
        }
        match committed {
            Ok(()) => Ok(Ran {
                unavailable,
                wrote: true,
                shared,
            }),
            Err(failure) => {
                session.faulted |= !soft(failure);
                Err(Refusal::plain(&failure.to_string()))
            }
        }
    }

    fn settle(&mut self, owner: &str) {
        if let Some(session) = self.mods.get_mut(owner) {
            session.settle_holds();
        }
    }

    fn apply(&mut self, id: u64, owner: &str, action: Action, share: bool) -> Value {
        let held = match &action {
            Action::Set { control_id, value } => Some((control_id.clone(), value.clone())),
            _ => None,
        };
        let result = self.run(owner, action, false, share);
        self.settle(owner);
        match result {
            Ok(ran) => {
                // Setting a held control changes what it is held at.
                if let Some((control, value)) = held
                    && let Some(hold) = self
                        .mods
                        .get_mut(owner)
                        .and_then(|session| session.holds.get_mut(&control))
                {
                    hold.value = value;
                    hold.last = "applied";
                }
                let mut reply =
                    json!({"request_id": id, "status": "ok", "unavailable": ran.unavailable});
                if !ran.shared.is_empty() {
                    reply["shared"] = Value::Array(
                        ran.shared
                            .iter()
                            .map(|(binding, holder)| json!({"binding": binding, "holder": holder.json()}))
                            .collect(),
                    );
                }
                reply
            }
            Err(refusal) => self.refusal_json(id, owner, refusal),
        }
    }

    /// Applies the value now, then keeps applying it every interval until
    /// released or restored. An absent location is held too: the value is
    /// applied once the game object exists.
    fn hold(
        &mut self,
        id: u64,
        owner: &str,
        control_id: String,
        value: Scalar,
        interval_ms: Option<u64>,
        share: bool,
    ) -> Value {
        let interval = interval_ms.unwrap_or(HOLD_DEFAULT_MS);
        let full = self.mods.get(owner).is_some_and(|session| {
            session.holds.len() >= MAX_HOLDS && !session.holds.contains_key(&control_id)
        });
        if !(HOLD_MIN_MS..=HOLD_MAX_MS).contains(&interval) || full {
            return self.refused(id, owner, "invalid_hold");
        }
        let last = match self.run(
            owner,
            Action::Set {
                control_id: control_id.clone(),
                value: value.clone(),
            },
            false,
            share,
        ) {
            Ok(_) => "applied",
            Err(refusal) if refusal.code == "unresolved" => "unresolved",
            Err(refusal) => {
                self.settle(owner);
                return self.refusal_json(id, owner, refusal);
            }
        };
        let interval = Duration::from_millis(interval);
        if let Some(session) = self.mods.get_mut(owner) {
            session.holds.insert(
                control_id,
                Hold {
                    value,
                    interval,
                    next: Instant::now() + interval,
                    last,
                },
            );
        }
        json!({"request_id": id, "status": "ok", "held": true, "applied": last == "applied"})
    }

    fn release(&mut self, id: u64, owner: &str, control_id: &str) -> Value {
        let held = self
            .mods
            .get_mut(owner)
            .is_some_and(|session| session.holds.remove(control_id).is_some());
        json!({"request_id": id, "status": "ok", "held": false, "released": held})
    }

    fn next_due(&self) -> Option<Instant> {
        self.mods
            .values()
            .flat_map(|session| session.holds.values().map(|hold| hold.next))
            .min()
    }

    fn tick(&mut self, owner: &str, control_id: &str) {
        let Some(value) = self
            .mods
            .get(owner)
            .and_then(|session| session.holds.get(control_id))
            .map(|hold| hold.value.clone())
        else {
            return;
        };
        let outcome = match self.run(
            owner,
            Action::Set {
                control_id: control_id.to_owned(),
                value,
            },
            true,
            false,
        ) {
            Ok(ran) if ran.wrote => "applied",
            Ok(_) => "unchanged",
            // Another mod's later write covers this memory: wait for it.
            Err(refusal) if refusal.code == "claimed" => "paused",
            Err(refusal) if refusal.code == "unresolved" || refusal.code == "conflict" => {
                "unresolved"
            }
            Err(_) => "failed",
        };
        let Some(session) = self.mods.get_mut(owner) else {
            return;
        };
        session.settle_holds();
        if outcome == "failed" {
            session.holds.remove(control_id);
        } else if let Some(hold) = session.holds.get_mut(control_id) {
            hold.last = outcome;
            hold.next = Instant::now() + hold.interval;
        }
    }

    fn tick_due(&mut self) {
        for owner in self.order.clone() {
            self.settle(&owner);
            let now = Instant::now();
            let due: Vec<String> = self
                .mods
                .get(&owner)
                .map(|session| {
                    session
                        .holds
                        .iter()
                        .filter(|(_, hold)| hold.next <= now)
                        .map(|(id, _)| id.clone())
                        .collect()
                })
                .unwrap_or_default();
            for control_id in due {
                self.tick(&owner, &control_id);
            }
        }
    }

    fn observe(&mut self, id: u64, owner: &str) -> Value {
        let Some(mut session) = self.mods.remove(owner) else {
            return error(id, "unknown_mod");
        };
        let observed = session.broker.observe();
        let state = match observed.state {
            Some(TargetState::Bound) => "bound",
            Some(TargetState::Retired) => "retired",
            Some(TargetState::Changed) => "changed",
            None => "unknown",
        };
        let bindings: Vec<Value> = observed
            .bindings
            .iter()
            .map(|entry| {
                let (reading, value) = match &entry.reading {
                    Reading::Value(value) => ("value", json!(value)),
                    Reading::Unresolved => ("unresolved", Value::Null),
                    Reading::Unavailable => ("unavailable", Value::Null),
                };
                let kind = match session
                    .locations
                    .get(&entry.binding)
                    .map(|place| &place.kind)
                {
                    Some(LocationKind::Patch { .. }) => "patch",
                    _ => "value",
                };
                let mut row = json!({
                    "binding": entry.binding,
                    "kind": kind,
                    "located": !session.unlocated.contains(&entry.binding),
                    "reading": reading,
                    "value": value,
                    "origin": origin(entry.origin),
                    "obligated": entry.obligated,
                });
                // Another mod's write is in effect here now.
                let key = format!("{owner}/{}", entry.binding);
                let range = self.target.borrow().range(&self.identity, &key);
                if let Ok(range) = range
                    && let Some(holder) = self.holder(owner, &session, &range)
                {
                    row["holder"] = holder.json();
                }
                row
            })
            .collect();
        let holds: Vec<Value> = session
            .holds
            .iter()
            .map(|(control, hold)| {
                json!({
                    "control_id": control,
                    "value": hold.value,
                    "interval_ms": hold.interval.as_millis() as u64,
                    "last": hold.last,
                })
            })
            .collect();
        let usable = session.usable();
        self.mods.insert(owner.to_owned(), session);
        json!({"request_id": id, "status": "ok", "target": state, "usable": usable,
               "bindings": bindings, "holds": holds})
    }

    /// Restores one mod through its journal alone, then the owner policy for
    /// what could not be put back. Held values are applied one last time
    /// first, so a value the game moved between ticks is ours again and
    /// restores. Where another mod's write sits on top of this mod's, nothing
    /// is written: that mod inherits this mod's original instead.
    fn restore_mod(&mut self, owner: &str) -> Option<(Outcome, Value)> {
        let held: Vec<String> = self.mods.get(owner)?.holds.keys().cloned().collect();
        for control_id in held {
            self.tick(owner, &control_id);
        }
        let mut session = self.mods.remove(owner)?;
        if let Some(outcome) = session.restored {
            let reply =
                json!({"mod": owner, "outcome": outcome.code(), "left": [], "uncertain": []});
            self.mods.insert(owner.to_owned(), session);
            return Some((outcome, reply));
        }
        session.holds.clear();
        for handover in self.ledger.release(owner) {
            if handover.from.owner != owner {
                continue;
            }
            if let Some(original) = session.broker.hand_over(&handover.from.binding) {
                self.inherit(owner, &mut session, &handover.heir, original);
            }
        }
        let report = session.broker.close();
        let mut left = Vec::new();
        let mut uncertain = Vec::new();
        let outcome = match report.status {
            CleanupStatus::Restored | CleanupStatus::TargetRetired => Outcome::Clean,
            CleanupStatus::Incomplete => {
                let observed = session.broker.observe();
                if observed.state != Some(TargetState::Bound) {
                    Outcome::Uncertain
                } else {
                    for entry in observed.bindings.iter().filter(|entry| entry.obligated) {
                        let patch = matches!(
                            session
                                .locations
                                .get(&entry.binding)
                                .map(|place| &place.kind),
                            Some(LocationKind::Patch { .. })
                        );
                        let gone = matches!(
                            (&entry.reading, entry.origin),
                            (Reading::Value(_), Origin::External) | (Reading::Unresolved, _)
                        );
                        if gone && !patch {
                            left.push(entry.binding.clone());
                        } else {
                            uncertain.push(entry.binding.clone());
                        }
                    }
                    if !uncertain.is_empty() || left.len() != report.remaining {
                        Outcome::Uncertain
                    } else if left.is_empty() {
                        Outcome::Clean
                    } else {
                        Outcome::Left
                    }
                }
            }
        };
        session.restored = Some(outcome);
        self.mods.insert(owner.to_owned(), session);
        let status = match report.status {
            CleanupStatus::Restored => "restored",
            CleanupStatus::TargetRetired => "target_retired",
            CleanupStatus::Incomplete => "incomplete",
        };
        Some((
            outcome,
            json!({
                "mod": owner,
                "cleanup": {
                    "status": status,
                    "remaining": report.remaining,
                    "restored": report.restored,
                    "conflicts": report.conflicts,
                },
                "outcome": outcome.code(),
                "left": left,
                "uncertain": uncertain,
            }),
        ))
    }

    fn restore(&mut self, id: u64, owner: &str) -> Value {
        match self.restore_mod(owner) {
            Some((_, mut reply)) => {
                reply["request_id"] = json!(id);
                reply["status"] = json!("ok");
                reply
            }
            None => error(id, "unknown_mod"),
        }
    }

    /// Every mod, last loaded first. With one mod the reply is that mod's.
    fn restore_all(&mut self, id: u64) -> Value {
        let mut worst = Outcome::Clean;
        let mut replies = Vec::new();
        for owner in self.order.clone().iter().rev() {
            if let Some((outcome, reply)) = self.restore_mod(owner) {
                worst = worst.max(outcome);
                replies.push(reply);
            }
        }
        let mut reply = if replies.len() == 1 {
            replies[0].clone()
        } else {
            json!({"outcome": worst.code()})
        };
        reply["request_id"] = json!(id);
        reply["status"] = json!("ok");
        reply["mods"] = Value::Array(replies);
        reply
    }
}

/// Best-effort restoration when the caller vanished or broke the protocol.
fn abandon(host: &mut Option<Host>) -> i32 {
    match host {
        Some(host) if !host.settled() => {
            let _ = host.restore_all(0);
            if host.settled() { 0 } else { EXIT_UNCERTAIN }
        }
        _ => 0,
    }
}

enum Incoming {
    Frame(Vec<u8>),
    End,
    Broken,
}

/// Reads frames on a separate thread so holds can tick while input is idle.
/// The channel is bounded: a caller cannot queue unbounded work.
fn spawn_reader<R: BufRead + Send + 'static>(mut input: R) -> Receiver<Incoming> {
    let (sender, receiver) = mpsc::sync_channel(4);
    thread::spawn(move || {
        loop {
            let next = match frame(&mut input) {
                Ok(Some(bytes)) => Incoming::Frame(bytes),
                Ok(None) => Incoming::End,
                Err(_) => Incoming::Broken,
            };
            let last = !matches!(next, Incoming::Frame(_));
            if sender.send(next).is_err() || last {
                return;
            }
        }
    });
    receiver
}

pub fn serve<R: BufRead + Send + 'static, W: Write>(input: R, output: &mut W) -> io::Result<i32> {
    let incoming = spawn_reader(input);
    let mut host: Option<Host> = None;
    let mut previous = 0;
    let mut count = 0_u64;
    loop {
        let wait = host
            .as_ref()
            .and_then(Host::next_due)
            .map_or(IDLE_WAIT, |due| {
                due.saturating_duration_since(Instant::now())
            });
        let bytes = match incoming.recv_timeout(wait) {
            Ok(Incoming::Frame(bytes)) => Some(bytes),
            Ok(Incoming::Broken) => None,
            Ok(Incoming::End) | Err(RecvTimeoutError::Disconnected) => {
                return Ok(abandon(&mut host));
            }
            Err(RecvTimeoutError::Timeout) => {
                if let Some(active) = host.as_mut() {
                    active.tick_due();
                }
                continue;
            }
        };
        let Some(request) = bytes.and_then(|bytes| serde_json::from_slice::<Request>(&bytes).ok())
        else {
            let _ = send(
                output,
                &json!({"request_id": null, "status": "error", "code": "invalid_frame"}),
            );
            let status = abandon(&mut host);
            return Ok(if status == 0 { 2 } else { status });
        };
        let id = request.id();
        count += 1;
        let first = matches!(request, Request::Init { .. } | Request::Attach { .. });
        if id == 0
            || id > MAX_REQUEST
            || id <= previous
            || count > COMMAND_LIMIT
            || first == host.is_some()
        {
            let correlation = (id > 0 && id <= MAX_REQUEST).then_some(id);
            let _ = send(
                output,
                &json!({"request_id": correlation, "status": "error", "code": "invalid_request"}),
            );
            let status = abandon(&mut host);
            return Ok(if status == 0 { 2 } else { status });
        }
        previous = id;
        match request {
            Request::Init {
                target,
                program,
                locations,
                ..
            } => match Host::init(id, &target, *program, &locations) {
                Ok((ready, reply)) => {
                    host = Some(ready);
                    send(output, &reply)?;
                    continue;
                }
                Err(reply) => {
                    send(output, &reply)?;
                    return Ok(2);
                }
            },
            Request::Attach { target, .. } => match Host::attach(id, &target) {
                Ok(ready) => {
                    let reply = json!({
                        "request_id": id,
                        "status": "attached",
                        "authority": "owner-local",
                        "identity": identity_json(&ready.identity),
                    });
                    host = Some(ready);
                    send(output, &reply)?;
                    continue;
                }
                Err(reply) => {
                    send(output, &reply)?;
                    return Ok(2);
                }
            },
            _ => {}
        }
        let Some(active) = host.as_mut() else {
            return Ok(2);
        };
        let known = |owner: &Option<String>| owner.clone().unwrap_or_else(|| MAIN_MOD.to_owned());
        let reply = match request {
            Request::Init { .. } | Request::Attach { .. } => return Ok(2),
            Request::Load {
                owner,
                program,
                locations,
                ..
            } => active.load(id, &owner, *program, &locations),
            Request::Start { owner, .. } => {
                let owner = known(&owner);
                if active.mods.contains_key(&owner) {
                    active.apply(id, &owner, Action::Start, false)
                } else {
                    error(id, "unknown_mod")
                }
            }
            Request::Set {
                owner,
                control_id,
                value,
                share,
                ..
            } => {
                let owner = known(&owner);
                if active.mods.contains_key(&owner) {
                    active.apply(id, &owner, Action::Set { control_id, value }, share)
                } else {
                    error(id, "unknown_mod")
                }
            }
            Request::Hold {
                owner,
                control_id,
                value,
                interval_ms,
                share,
                ..
            } => {
                let owner = known(&owner);
                if active.mods.contains_key(&owner) {
                    active.hold(id, &owner, control_id, value, interval_ms, share)
                } else {
                    error(id, "unknown_mod")
                }
            }
            Request::Release {
                owner, control_id, ..
            } => active.release(id, &known(&owner), &control_id),
            Request::Observe { owner, .. } => active.observe(id, &known(&owner)),
            Request::Restore {
                owner: Some(owner), ..
            } => active.restore(id, &owner),
            Request::Restore { owner: None, .. } => active.restore_all(id),
            Request::Shutdown { .. } if active.settled() => {
                send(output, &json!({"request_id": id, "status": "ok"}))?;
                return Ok(0);
            }
            Request::Shutdown { .. } => {
                let mut reply = error(id, "invalid_state");
                reply["usable"] = json!(active.mods.values().any(ModSession::usable));
                reply
            }
        };
        if send(output, &reply).is_err() {
            return Ok(abandon(&mut host).max(2));
        }
        if let Some(active) = host.as_mut() {
            active.tick_due();
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn run(lines: &[&str]) -> (i32, Vec<Value>) {
        let input = lines
            .iter()
            .map(|line| format!("{line}\n"))
            .collect::<String>();
        let mut output = Vec::new();
        let status = serve(io::Cursor::new(input.into_bytes()), &mut output).unwrap();
        let replies = String::from_utf8(output)
            .unwrap()
            .lines()
            .map(|line| serde_json::from_str(line).unwrap())
            .collect();
        (status, replies)
    }

    #[test]
    fn nothing_but_init_may_come_first() {
        let (status, replies) = run(&[r#"{"op":"start","request_id":1}"#]);
        assert_eq!(status, 2);
        assert_eq!(replies[0]["code"], "invalid_request");
        assert_eq!(replies[0]["request_id"], 1);
        let (status, replies) =
            run(&[r#"{"op":"hold","request_id":1,"control_id":"x","value":true}"#]);
        assert_eq!(status, 2);
        assert_eq!(replies[0]["code"], "invalid_request");
    }

    #[test]
    fn a_malformed_frame_ends_the_host_without_echoing_it() {
        let (status, replies) = run(&[r#"{"op":"start","request_id":1,"extra":true}"#]);
        assert_eq!(status, 2);
        assert_eq!(
            replies[0],
            json!({"request_id": null, "status": "error", "code": "invalid_frame"})
        );
        let (status, replies) = run(&["not json"]);
        assert_eq!(status, 2);
        assert_eq!(replies[0]["code"], "invalid_frame");
        let (status, replies) = run(&[r#"{"op":"release","request_id":1}"#]);
        assert_eq!(status, 2);
        assert_eq!(
            replies[0]["code"], "invalid_frame",
            "release names its control"
        );
    }

    #[test]
    fn empty_input_is_a_clean_exit() {
        assert_eq!(run(&[]), (0, vec![]));
    }

    #[test]
    fn local_identifiers_are_valid_broker_ids_and_say_what_they_are() {
        assert_eq!(OWNER_SUBJECT.len(), 32);
        assert_eq!(OWNER_DEPLOYMENT.len(), 64);
        assert!(
            OWNER_SUBJECT
                .bytes()
                .all(|byte| byte.is_ascii_digit() || (b'a'..=b'f').contains(&byte))
        );
        assert!(OWNER_DEPLOYMENT.starts_with(OWNER_SUBJECT.trim_end_matches('0')));
    }

    #[test]
    fn creation_times_are_canonical_decimal() {
        assert_eq!(
            creation_time("133000000000000000"),
            Some(133000000000000000)
        );
        for bad in ["", "0", "012", "1e9", "-5", "18446744073709551616", "１"] {
            assert_eq!(creation_time(bad), None, "{bad}");
        }
    }

    #[test]
    fn mod_names_are_lowercase_words() {
        for good in ["main", "field-kit", "a", "mod-2", &"x".repeat(48)] {
            assert!(mod_id(good), "{good}");
        }
        for bad in [
            "",
            "Main",
            "field_kit",
            "-a",
            "a-",
            "a--b",
            "a/b",
            &"x".repeat(49),
        ] {
            assert!(!mod_id(bad), "{bad}");
        }
    }

    #[test]
    fn a_mod_can_only_be_loaded_after_attach() {
        let (status, replies) =
            run(&[r#"{"op":"load","request_id":1,"mod":"a","program":{},"locations":""}"#]);
        assert_eq!(status, 2);
        assert_eq!(
            replies[0]["code"], "invalid_frame",
            "an empty program is not a program"
        );
        let (status, replies) = run(&[
            r#"{"op":"attach","request_id":1,"target":{"process_id":1,"creation_time":"0","game_id":"g","game_build":"1","mode":"owner-local","permitted_modes":["owner-local"]}}"#,
        ]);
        assert_eq!(status, 2);
        assert_eq!(replies[0]["code"], "invalid_target");
    }

    #[test]
    fn the_mod_field_is_optional_but_share_is_a_boolean() {
        let (status, replies) = run(&[r#"{"op":"start","request_id":1,"mod":"a"}"#]);
        assert_eq!(status, 2);
        assert_eq!(replies[0]["code"], "invalid_request");
        let (status, replies) =
            run(&[r#"{"op":"set","request_id":1,"control_id":"x","value":1,"share":"yes"}"#]);
        assert_eq!(status, 2);
        assert_eq!(replies[0]["code"], "invalid_frame");
    }
}
