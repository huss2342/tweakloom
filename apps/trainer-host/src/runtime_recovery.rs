//! Cleanup-only owner. All target selectors come from the same authenticated
//! journal under the same retained Gate; no Lua worker or execution authority.
use super::*;
use crate::{
    broker::durable::CleanupKind,
    durable_model::ProcessIdentity,
    profile_custody::{
        CustodyError,
        windows::{Gate, JournalSlot},
    },
    storage_custody::windows::durable::{
        AuthenticatedCheckpoint, Completion, CompletionDiscovery, DurableJournal, LuaCompletion,
        RecoverySelection, SharedJournal,
    },
    windows_lua_job::{LuaRecovery, LuaRecoveryProof},
};
use std::sync::Arc;

#[path = "recovery_target.rs"]
mod target;
use target::RecoveryTarget;

struct JournalOwner<T: Target> {
    journal: SharedJournal,
    authenticated: Option<AuthenticatedCheckpoint>,
    selection: RecoverySelection,
    lua: LuaRecovery,
    lua_proof: Option<LuaRecoveryProof>,
    session: Option<Session<RecoveryTarget<T>>>,
    completion: Option<Completion>,
    remaining: usize,
}
enum State<T: Target> {
    NoRecord,
    Completion(Box<Completion>),
    Journal(Box<JournalOwner<T>>),
}
impl<T: Target> State<T> {
    fn discover(gate: Arc<Gate>) -> Result<Self, CustodyError> {
        // Classify fixed names once, without treating any authentication failure
        // as permission to fall back to a different record kind.
        for name in [
            "runtime-custody.active",
            "runtime-custody.storage-pending",
            "runtime-custody.runtime-pending",
        ] {
            if gate.load_storage(name)?.is_some() {
                return Err(CustodyError::Unresolved);
            }
        }
        for slot in [JournalSlot::Pending, JournalSlot::CompletionPending] {
            if gate.load_journal(slot)?.is_some() {
                return Err(CustodyError::Unresolved);
            }
        }
        if gate.load_journal(JournalSlot::Completion)?.is_some() {
            return match Completion::discover(gate)? {
                CompletionDiscovery::Found(completion) => Ok(Self::Completion(completion)),
                CompletionDiscovery::NoRecord => Err(CustodyError::Unresolved),
            };
        }
        if gate.load_journal(JournalSlot::Header)?.is_some() {
            let journal = SharedJournal::new(DurableJournal::load(gate)?);
            let authenticated = journal.authenticated_checkpoint()?;
            let selection = authenticated.recovery_selection()?;
            let lua = LuaRecovery::open(&journal.authenticated_lua_recovery()?)
                .map_err(|_| CustodyError::Unresolved)?;
            return Ok(Self::Journal(Box::new(JournalOwner {
                journal,
                authenticated: Some(authenticated),
                selection,
                lua,
                lua_proof: None,
                session: None,
                completion: None,
                remaining: 0,
            })));
        }
        match Completion::discover(gate)? {
            CompletionDiscovery::NoRecord => Ok(Self::NoRecord),
            CompletionDiscovery::Found(_) => Err(CustodyError::Unresolved),
        }
    }
    fn descriptor(&self, session: &str) -> Value {
        match self {
            Self::NoRecord => json!({"schema_version":2,"session_id":session,"status":"no-record"}),
            Self::Completion(_) => {
                json!({"schema_version":2,"session_id":session,"status":"recovery-reserved","kind":"completion"})
            }
            Self::Journal(owner) => {
                json!({"schema_version":2,"session_id":session,"status":"recovery-reserved","kind":"journal",
                "release_id":owner.selection.release_id(),"source_sha256":owner.selection.source_sha256(),
                "program_sha256":owner.selection.program_sha256(),"worker_sha256":owner.selection.worker_sha256()})
            }
        }
    }
    fn attach<R>(&mut self, program: Program, reconnect: &mut Option<R>) -> Result<(), &'static str>
    where
        R: FnOnce(
            &Program,
            &SessionContext,
            &TargetIdentity,
            &ProcessIdentity,
        ) -> Result<T, TargetError>,
    {
        let Self::Journal(owner) = self else {
            return Err("invalid_state");
        };
        if owner.session.is_some() || !owner.selection.matches_program(&program) {
            return Err("invalid_program");
        }
        let authenticated = owner.authenticated.as_ref().ok_or("invalid_state")?;
        if !authenticated
            .original_owner_retired()
            .map_err(|_| "runtime_unavailable")?
        {
            return Err("runtime_unavailable");
        }
        let context = owner.selection.context();
        let identity = owner.selection.target();
        let target =
            RecoveryTarget::attach(&program, &context, &identity, authenticated, reconnect)?;
        // The management fence must stay usable while Session permanently
        // revokes its distinct execution fence during initialize_recovery.
        let mut session = Session::new(target, identity, ExecutionFence::new());
        let result = session.initialize_recovery(
            program,
            context,
            owner.authenticated.take().ok_or("invalid_state")?,
            Box::new(owner.journal.clone()),
        );
        owner.session = Some(session);
        result.map_err(|_| "runtime_unavailable")
    }
    fn cleanup(&mut self) -> bool {
        match self {
            Self::NoRecord => true,
            Self::Completion(completion) => completion
                .prepare_cleanup(Instant::now() + Duration::from_millis(2200))
                .is_ok(),
            Self::Journal(owner) => {
                if owner.lua_proof.is_none() {
                    owner.lua_proof = owner
                        .lua
                        .cleanup_until(Instant::now() + Duration::from_millis(2200));
                }
                let Some(session) = &mut owner.session else {
                    return false;
                };
                let report = session.cleanup_until(Instant::now() + Duration::from_secs(3));
                owner.remaining = report.remaining;
                owner.lua_proof.is_some()
                    && confirmed(report)
                    && session.durable_cleanup().is_some()
            }
        }
    }
    fn remaining(&self) -> usize {
        match self {
            Self::Journal(owner) => owner.remaining,
            _ => 0,
        }
    }
    fn complete(
        &mut self,
        io: &transport::Transport,
    ) -> Result<Option<&'static str>, CustodyError> {
        if !io.retirement_confirmed() {
            return Err(CustodyError::Unresolved);
        }
        match self {
            Self::NoRecord => Ok(None),
            Self::Completion(completion) => {
                let proof =
                    strict_runtime_cleanup(io, completion.session_id(), completion.family_sha256())
                        .ok_or(CustodyError::Unresolved)?;
                completion.finish(&proof, Instant::now() + Duration::from_secs(3))?;
                Ok(Some(completion.cleanup_kind()))
            }
            Self::Journal(owner) => {
                let broker = owner
                    .session
                    .as_ref()
                    .and_then(Session::durable_cleanup)
                    .ok_or(CustodyError::Unresolved)?;
                let kind = match broker.kind() {
                    CleanupKind::Released => "released",
                    CleanupKind::TargetRetired => "target_retired",
                    CleanupKind::CancelledGrant => "cancelled_grant",
                };
                if owner.completion.is_none() {
                    let auth = owner.journal.authenticated_checkpoint()?;
                    let proof = strict_runtime_cleanup(
                        io,
                        &auth.checkpoint().binding.session_id,
                        auth.family_sha256(),
                    )
                    .ok_or(CustodyError::Unresolved)?;
                    owner.completion = Some(owner.journal.begin_finalization(
                        broker,
                        LuaCompletion::Recovered(
                            owner.lua_proof.as_ref().ok_or(CustodyError::Unresolved)?,
                        ),
                        &proof,
                    )?);
                }
                let completion = owner.completion.as_mut().ok_or(CustodyError::Unresolved)?;
                let proof =
                    strict_runtime_cleanup(io, completion.session_id(), completion.family_sha256())
                        .ok_or(CustodyError::Unresolved)?;
                completion.finish(&proof, Instant::now() + Duration::from_secs(3))?;
                Ok(Some(kind))
            }
        }
    }
}

fn retire_failed(io: &mut transport::Transport) -> i32 {
    loop {
        let _ = io.retire(Instant::now() + Duration::from_secs(3));
        if io.handles_closed() {
            return 2;
        }
        thread::sleep(Duration::from_secs(1));
    }
}
pub(super) fn serve<T, R>(
    bootstrap: RecoveryBootstrap,
    owner: Owner,
    mut io: transport::Transport,
    fence: ExecutionFence,
    receipt: File,
    reconnect: R,
) -> i32
where
    T: Target,
    R: FnOnce(
        &Program,
        &SessionContext,
        &TargetIdentity,
        &ProcessIdentity,
    ) -> Result<T, TargetError>,
{
    let setup = (|| -> Result<(Arc<Gate>, State<T>), CustodyError> {
        let nonce = challenge().map_err(|_| CustodyError::Unavailable)?;
        io.settled(false);
        if !io.send(json!({"schema_version":2,"session_id":bootstrap.session_id,"status":"challenge","challenge":nonce}), true) {
            return Err(CustodyError::Unavailable);
        }
        let Some(Message::Begin(begin)) = await_message(&io, &fence) else {
            return Err(CustodyError::Unavailable);
        };
        if begin.challenge != nonce {
            return Err(CustodyError::Unresolved);
        }
        owner.live()?;
        let gate = Arc::new(Gate::acquire_journal(Path::new(&bootstrap.profile))?);
        owner.live()?;
        let state = State::discover(gate.clone())?;
        Ok((gate, state))
    })();
    let (_gate, mut state) = match setup {
        Ok(held) => held,
        Err(error) => {
            let (status, code) = match error {
                CustodyError::Busy => ("busy", 3),
                CustodyError::Unresolved => ("unresolved", 4),
                CustodyError::Unavailable => ("unavailable", 2),
            };
            io.settled(false);
            let sent = io.send(
                json!({"schema_version":2,"session_id":bootstrap.session_id,"status":status}),
                true,
            );
            let retired = io.retire(Instant::now() + Duration::from_secs(3));
            return if sent && retired {
                code
            } else {
                retire_failed(&mut io)
            };
        }
    };
    io.settled(false);
    let sent = io.send(state.descriptor(&bootstrap.session_id), true);
    let no_record = matches!(state, State::NoRecord);
    let mut closing = !sent || no_record;
    let mut close_id = None;
    let mut next_cleanup = Instant::now();
    let mut reconnect = Some(reconnect);
    loop {
        closing |= fence.is_revoked();
        if closing && Instant::now() >= next_cleanup {
            if state.cleanup() && io.retire(Instant::now() + Duration::from_secs(3)) {
                let Ok(kind) = state.complete(&io) else {
                    return 2;
                };
                // A no-record result never claims target, Lua or profile cleanup.
                let value = match kind {
                    Some(kind) => {
                        json!({"schema_version":2,"session_id":bootstrap.session_id,"status":"closed",
                        "cleanup_kind":kind,"lua_closed":true,"broker_closed":true,"io_closed":true,"profile_closed":true})
                    }
                    None => {
                        json!({"schema_version":2,"session_id":bootstrap.session_id,"status":"no-record","io_closed":true})
                    }
                };
                let Ok(mut bytes) = serde_json::to_vec(&value) else {
                    return 2;
                };
                bytes.push(b'\n');
                return if transport::receipt(receipt, bytes) && io.end() != transport::FAULT {
                    0
                } else {
                    2
                };
            }
            if io.end() != 0 || io.handles_closed() {
                return retire_failed(&mut io);
            }
            if let Some(id) = close_id.take() {
                io.settled(true);
                let _ = io.send(json!({"session_id":bootstrap.session_id,"request_id":id,"status":"cleanup-required","remaining":state.remaining()}),true);
            }
            next_cleanup = Instant::now() + Duration::from_secs(1);
        }
        if let Some(message) = io.receive() {
            let Message::Request(request) = message else {
                io.fail();
                continue;
            };
            let id = request.correlation().1;
            if request.closes() {
                closing = true;
                close_id = Some(id);
                next_cleanup = Instant::now();
            } else {
                let result = match *request {
                    Request::Recover { program, .. } if !closing => {
                        state.attach(*program, &mut reconnect)
                    }
                    _ => Err("invalid_state"),
                };
                let reply = match result {
                    Ok(()) => {
                        json!({"session_id":bootstrap.session_id,"request_id":id,"status":"attached"})
                    }
                    Err(code) => {
                        closing = true;
                        json!({"session_id":bootstrap.session_id,"request_id":id,"status":"error","code":code})
                    }
                };
                io.settled(false);
                let _ = io.send(reply, false);
            }
        } else {
            thread::sleep(Duration::from_millis(2));
        }
    }
}
