//! The retained runtime's profile/journal owner; never caller completion claims.
use super::*;
use crate::{
    broker::durable::BrokerCleanup,
    durable_model::{BindingSchema, Checkpoint, GrantOutcome, PendingIntent, ProcessIdentity},
    profile_custody::{
        CustodyError,
        windows::{Gate, JournalSlot},
    },
    storage_custody::windows::durable::{
        AuthenticatedCheckpoint, Completion, DurableJournal, LuaCompletion, Origin, SharedJournal,
    },
    windows_lua_job::LuaContainment,
};
use std::sync::Arc;

pub(super) enum Custody {
    Legacy(Box<RuntimeLease>),
    Durable(Box<DurableCustody>),
}
pub(super) struct DurableCustody {
    gate: Arc<Gate>,
    session_id: String,
    release_id: String,
    coordinator: ProcessIdentity,
    containment: LuaContainment,
    attempted: bool,
    journal: Option<SharedJournal>,
    completion: Option<Completion>,
}

impl Custody {
    pub(super) fn is_durable(&self) -> bool {
        matches!(self, Self::Durable(_))
    }

    pub(super) fn reserve(
        profile: &Path,
        session_id: &str,
        release_id: &str,
        owner: &Owner,
        legacy_fixture: bool,
    ) -> Result<(Self, LuaLifetime), CustodyError> {
        if legacy_fixture {
            return Ok((
                Self::Legacy(Box::new(RuntimeLease::reserve(
                    profile, session_id, release_id, owner,
                )?)),
                LuaLifetime::new(),
            ));
        }
        if !hex(session_id, 32) || !hex(release_id, 32) {
            return Err(CustodyError::Unresolved);
        }
        let (gate, coordinator) =
            crate::storage_custody::windows::reserve_runtime_gate(profile, owner)?;
        let lua = LuaLifetime::reserve_recoverable().map_err(|_| CustodyError::Unavailable)?;
        let containment = lua.containment().ok_or(CustodyError::Unresolved)?.clone();
        Ok((
            Self::Durable(Box::new(DurableCustody {
                gate,
                session_id: session_id.into(),
                release_id: release_id.into(),
                coordinator,
                containment,
                attempted: false,
                journal: None,
                completion: None,
            })),
            lua,
        ))
    }

    pub(super) fn prepare<T: Target>(
        &mut self,
        target: &mut T,
        identity: &TargetIdentity,
        program: &Program,
        context: &SessionContext,
        worker_sha256: &str,
    ) -> Result<Option<(AuthenticatedCheckpoint, SharedJournal)>, String> {
        let Self::Durable(owner) = self else {
            return Ok(None);
        };
        if owner.attempted || program.release_id != owner.release_id {
            return Err("invalid_state".into());
        }
        owner.attempted = true;
        program.validate().map_err(|_| "invalid_program")?;
        crate::broker::validate_context(context, identity).map_err(|_| "invalid_context")?;
        let schemas = program
            .document
            .bindings
            .iter()
            .map(BindingSchema::from_binding)
            .collect::<Result<Vec<_>, _>>()
            .map_err(|_| "invalid_context")?;
        let current =
            crate::windows_lua_job::LuaBirth::current().map_err(|_| "runtime_unavailable")?;
        let custodian = ProcessIdentity {
            pid: current.pid,
            created: current.created,
        };
        let adapter = target.durable().ok_or("target_unavailable")?;
        let birth = adapter.birth(identity).map_err(|_| "target_unavailable")?;
        // reserve is a trusted adapter's nonexclusive, effect-free operation.
        // Exclusive Grant is forbidden until both header and initial CP exist.
        let intent = adapter
            .reserve(identity, &owner.session_id, &custodian, &schemas)
            .map_err(|_| "target_unavailable")?;
        intent.validate().map_err(|_| "target_unavailable")?;
        if intent.payload.binding.session_id != owner.session_id
            || intent.payload.binding.target_instance != identity.instance_id
            || intent.payload.owner != custodian
        {
            return Err("target_unavailable".into());
        }
        let initial = Checkpoint {
            schema_version: 1,
            binding: intent.payload.binding.clone(),
            checkpoint_sequence: 1,
            epoch: 1,
            handoff_frontier: 0,
            apply_frontier: 0,
            cleanup: false,
            grant_outcome: GrantOutcome::Unknown {},
            grant_sha256: intent.payload_sha256.clone(),
            schemas,
            reserved_restore_bindings: vec![],
            obligations: vec![],
            originals: vec![],
            restore_receipts: vec![],
            pending: Some(PendingIntent::Grant { intent }),
            pending_handoff: None,
            released: None,
        };
        initial.validate().map_err(|_| "target_unavailable")?;
        let origin = Origin::new(
            program,
            context,
            identity,
            birth,
            owner.coordinator.clone(),
            owner.containment.clone(),
            worker_sha256,
        )
        .map_err(|_| "runtime_unavailable")?;
        let journal = DurableJournal::create(owner.gate.clone(), origin, initial)
            .map_err(|_| "runtime_unavailable")?;
        let shared = SharedJournal::new(journal);
        owner.journal = Some(shared.clone());
        let authenticated = shared
            .authenticated_checkpoint()
            .map_err(|_| "runtime_unavailable")?;
        Ok(Some((authenticated, shared)))
    }

    pub(super) fn activate_legacy(&mut self, binding: RuntimeActivation) -> Result<(), String> {
        if let Self::Legacy(lease) = self {
            lease.activate(binding).map_err(|_| "runtime_unavailable")?;
        }
        Ok(())
    }

    pub(super) fn start_lua(&mut self, lua: &mut LuaLifetime, worker: &str) -> Result<(), String> {
        match self {
            Self::Legacy(_) => lua.start(worker),
            Self::Durable(owner) => {
                let journal = owner.journal.as_mut().ok_or("invalid_state")?;
                lua.start_recoverable(worker, journal)
            }
        }
        .map_err(|_| "runtime_unavailable".into())
    }

    pub(super) fn complete(
        &mut self,
        broker: Option<&BrokerCleanup>,
        lua: &LuaCleanup,
        io: &transport::Transport,
        wire_session: &str,
    ) -> Result<(), CustodyError> {
        if !io.retirement_confirmed() {
            return Err(CustodyError::Unresolved);
        }
        match self {
            Self::Legacy(lease) => lease.complete(&RuntimeCleanup {
                session_id: wire_session.into(),
                family_sha256: None,
            }),
            Self::Durable(owner) => {
                if owner.session_id != wire_session {
                    return Err(CustodyError::Unresolved);
                }
                if owner.completion.is_none() {
                    if let Some(journal) = &owner.journal {
                        let authenticated = journal.authenticated_checkpoint()?;
                        // These labels come exclusively from this owner's same
                        // retained journal, after this runtime's actual I/O retires.
                        let proof = strict_runtime_cleanup(
                            io,
                            &authenticated.checkpoint().binding.session_id,
                            authenticated.family_sha256(),
                        )
                        .ok_or(CustodyError::Unresolved)?;
                        let broker = broker.ok_or(CustodyError::Unresolved)?;
                        owner.completion = Some(journal.begin_finalization(
                            broker,
                            LuaCompletion::Live(lua),
                            &proof,
                        )?);
                    } else {
                        if broker.is_some() || !lua.matches_containment(&owner.containment, None) {
                            return Err(CustodyError::Unresolved);
                        }
                        owner.gate.verify()?;
                        for name in [
                            "runtime-custody.active",
                            "runtime-custody.storage-pending",
                            "runtime-custody.runtime-pending",
                        ] {
                            if owner.gate.load_storage(name)?.is_some() {
                                return Err(CustodyError::Unresolved);
                            }
                        }
                        for slot in JournalSlot::ALL {
                            if owner.gate.load_journal(slot)?.is_some() {
                                return Err(CustodyError::Unresolved);
                            }
                        }
                        return Ok(());
                    }
                }
                let completion = owner.completion.as_mut().ok_or(CustodyError::Unresolved)?;
                let proof =
                    strict_runtime_cleanup(io, completion.session_id(), completion.family_sha256())
                        .ok_or(CustodyError::Unresolved)?;
                completion.finish(&proof, Instant::now() + Duration::from_secs(3))
            }
        }
    }
}
