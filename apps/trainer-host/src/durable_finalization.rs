use super::*;
use crate::{
    broker::durable::{BrokerCleanup, CleanupKind},
    runtime_owner::RuntimeCleanup,
    windows_lua_job::{LuaCleanup, LuaRecovery, LuaRecoveryProof},
};
use std::time::Instant;

const SEAL_PLAIN_LIMIT: usize = 1024 * 1024 + 16 * 1024;
const SEAL_CIPHER_LIMIT: usize = SEAL_PLAIN_LIMIT + 64 * 1024;
const SEAL_ENTROPY: &[u8] = b"Tweakloom/runtime-completion/v1/current-user";

pub(crate) enum LuaCompletion<'a> {
    Live(&'a LuaCleanup),
    Recovered(&'a LuaRecoveryProof),
}
#[derive(Clone, Copy, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
enum Outcome {
    Released,
    TargetRetired,
    CancelledGrant,
}
#[derive(Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
struct Seal {
    schema_version: u32,
    kind: String,
    family_sha256: String,
    envelope_sha256: String,
    sealer: ProcessIdentity,
    outcome: Outcome,
    header: Header,
    envelope: Envelope,
}

fn terminal(checkpoint: &Checkpoint, outcome: Outcome) -> Result<(), CustodyError> {
    checkpoint.validate().map_err(unavailable)?;
    require(checkpoint.cleanup)?;
    match outcome {
        Outcome::TargetRetired => Ok(()),
        Outcome::Released => require(
            checkpoint.pending.is_none()
                && checkpoint.pending_handoff.is_none()
                && checkpoint.released.is_some()
                && checkpoint.obligations.is_empty(),
        ),
        Outcome::CancelledGrant => require(
            matches!(
                checkpoint.grant_outcome,
                GrantOutcome::CancelledNeverGranted {}
            ) && checkpoint.pending.is_none()
                && checkpoint.pending_handoff.is_none()
                && checkpoint.obligations.is_empty()
                && checkpoint.originals.is_empty()
                && checkpoint.released.is_none(),
        ),
    }
}
impl Seal {
    fn validate(&self, profile: Identity) -> Result<(), CustodyError> {
        require(self.schema_version == 1 && self.kind == "completion")?;
        self.header.validate(profile)?;
        self.sealer.validate().map_err(unavailable)?;
        require(
            self.family_sha256 == sha(&encoded(&self.header)?)
                && self.envelope_sha256 == sha(&encoded(&self.envelope)?)
                && self.envelope.schema_version == 4
                && self.envelope.family_sha256 == self.family_sha256
                && self.envelope.physical_sequence > 0
                && self.envelope.checkpoint.binding == self.header.initial.binding
                && self.envelope.checkpoint.schemas == self.header.initial.schemas
                && self.envelope.checkpoint.grant_sha256 == self.header.initial.grant_sha256
                && crate::profile_custodian::valid_hex(&self.envelope.predecessor_sha256, 64),
        )?;
        if self.envelope.physical_sequence == 1 {
            require(self.envelope.predecessor_sha256 == self.family_sha256)?;
        }
        if let Some(birth) = &self.envelope.lua_birth {
            birth.validate().map_err(unavailable)?;
        }
        terminal(&self.envelope.checkpoint, self.outcome)
    }
    fn lua_identity(&self) -> AuthenticatedLuaRecovery {
        AuthenticatedLuaRecovery {
            containment: self.header.origin.containment.clone(),
            birth: self.envelope.lua_birth.clone(),
            custodian: LuaBirth {
                pid: self.header.origin.custodian.pid,
                created: self.header.origin.custodian.created,
            },
        }
    }
}

pub(crate) enum CompletionDiscovery {
    NoRecord,
    Found(Box<Completion>),
}

/// Once created, this owner has only a deletion capability. It has no target,
/// execution authority, Lua source or way to manufacture a BrokerCleanup.
pub(crate) struct Completion {
    pub(super) gate: Arc<Gate>,
    seal: Option<JournalActive>,
    header_file: Option<JournalActive>,
    slots: [Option<JournalActive>; 2],
    record: Seal,
    seal_sha256: String,
    recovery: Option<LuaRecovery>,
    lua_confirmed: bool,
    seal_delete_started: bool,
    finished: bool,
}

impl DurableJournal {
    pub(super) fn begin_finalization(
        &mut self,
        broker: &BrokerCleanup,
        lua: LuaCompletion<'_>,
        io: &RuntimeCleanup,
    ) -> Result<Completion, CustodyError> {
        let authenticated = self.authenticated_checkpoint()?;
        require(
            broker.session_id() == authenticated.checkpoint().binding.session_id
                && broker.family_sha256() == self.family_sha256
                && broker.target_birth() == &self.header.origin.target_birth
                && io.matches_family(broker.session_id(), &self.family_sha256),
        )?;
        let envelope = self.current.as_ref().ok_or(CustodyError::Unresolved)?;
        match lua {
            LuaCompletion::Live(proof) => require(proof.matches_containment(
                &self.header.origin.containment,
                envelope.lua_birth.as_ref(),
            ))?,
            LuaCompletion::Recovered(proof) => {
                require(proof.matches(&self.authenticated_lua_recovery()?))?
            }
        }
        let outcome = match broker.kind() {
            CleanupKind::Released => Outcome::Released,
            CleanupKind::TargetRetired => Outcome::TargetRetired,
            CleanupKind::CancelledGrant => Outcome::CancelledGrant,
        };
        terminal(authenticated.checkpoint(), outcome)?;
        let current = LuaBirth::current().map_err(unavailable)?;
        let record = Seal {
            schema_version: 1,
            kind: "completion".into(),
            family_sha256: self.family_sha256.clone(),
            envelope_sha256: self
                .current_sha256
                .clone()
                .ok_or(CustodyError::Unresolved)?,
            sealer: ProcessIdentity {
                pid: current.pid,
                created: current.created,
            },
            outcome,
            header: self.header.clone(),
            envelope: envelope.clone(),
        };
        record.validate(self.gate.profile_identity()?)?;
        let plain = serde_json::to_vec(&record).map_err(unavailable)?;
        require(plain.len() <= SEAL_PLAIN_LIMIT)?;
        let cipher = protect_bounded(
            &plain,
            true,
            SEAL_ENTROPY,
            SEAL_PLAIN_LIMIT,
            SEAL_CIPHER_LIMIT,
        )?;
        self.faulted = true;
        let seal = self.gate.publish_journal(JournalSlot::Completion, cipher)?;
        Ok(Completion {
            gate: self.gate.clone(),
            seal: Some(seal),
            header_file: self.header_file.take(),
            slots: std::mem::take(&mut self.slots),
            record,
            seal_sha256: sha(&plain),
            recovery: None,
            lua_confirmed: true,
            seal_delete_started: false,
            finished: false,
        })
    }
}

fn no_legacy(gate: &Gate) -> Result<(), CustodyError> {
    require(
        gate.load_storage(ACTIVE)?.is_none()
            && gate.load_storage(PENDING)?.is_none()
            && gate.load_storage(RUNTIME_PENDING)?.is_none()
            && gate.load_journal(JournalSlot::Pending)?.is_none()
            && gate.load_journal(JournalSlot::CompletionPending)?.is_none(),
    )
}

impl Completion {
    pub(crate) fn cleanup_kind(&self) -> &'static str {
        match self.record.outcome {
            Outcome::Released => "released",
            Outcome::TargetRetired => "target_retired",
            Outcome::CancelledGrant => "cancelled_grant",
        }
    }
    pub(crate) fn session_id(&self) -> &str {
        &self.record.envelope.checkpoint.binding.session_id
    }
    pub(crate) fn family_sha256(&self) -> &str {
        &self.record.family_sha256
    }

    pub(crate) fn discover(gate: Arc<Gate>) -> Result<CompletionDiscovery, CustodyError> {
        no_legacy(&gate)?;
        let Some(seal) = gate.load_journal(JournalSlot::Completion)? else {
            for slot in JournalSlot::ALL {
                require(gate.load_journal(slot)?.is_none())?;
            }
            return Ok(CompletionDiscovery::NoRecord);
        };
        gate.verify_journal(&seal)?;
        let plain = protect_bounded(
            gate.journal_bytes(&seal),
            false,
            SEAL_ENTROPY,
            SEAL_PLAIN_LIMIT,
            SEAL_CIPHER_LIMIT,
        )?;
        let record: Seal = serde_json::from_slice(&plain).map_err(unavailable)?;
        record.validate(gate.profile_identity()?)?;
        for owner in [&record.header.origin.custodian, &record.sealer] {
            if !retired(&OwnerIdentity {
                pid: owner.pid,
                created: owner.created,
            })? {
                return Err(CustodyError::Busy);
            }
        }
        let recovery = LuaRecovery::open(&record.lua_identity()).map_err(unavailable)?;
        let mut completion = Self {
            gate,
            seal: Some(seal),
            header_file: None,
            slots: [None, None],
            record,
            seal_sha256: sha(&plain),
            recovery: Some(recovery),
            lua_confirmed: false,
            seal_delete_started: false,
            finished: false,
        };
        completion.refresh()?;
        Ok(CompletionDiscovery::Found(Box::new(completion)))
    }

    fn refresh(&mut self) -> Result<(), CustodyError> {
        self.gate.verify()?;
        no_legacy(&self.gate)?;
        if self.seal.is_none() && !self.seal_delete_started {
            self.seal = self.gate.load_journal(JournalSlot::Completion)?;
        }
        if let Some(seal) = &self.seal {
            self.gate.verify_journal(seal)?;
            let plain = protect_bounded(
                self.gate.journal_bytes(seal),
                false,
                SEAL_ENTROPY,
                SEAL_PLAIN_LIMIT,
                SEAL_CIPHER_LIMIT,
            )?;
            require(sha(&plain) == self.seal_sha256)?;
        } else {
            require(self.seal_delete_started)?;
        }
        if self.header_file.is_none() {
            self.header_file = self.gate.load_journal(JournalSlot::Header)?;
        }
        if let Some(header) = &self.header_file {
            require(sha(&decrypt(&self.gate, header)?) == self.record.family_sha256)?;
        }
        for position in 0..2 {
            if self.slots[position].is_none() {
                self.slots[position] = self.gate.load_journal(if position == 0 {
                    JournalSlot::Checkpoint0
                } else {
                    JournalSlot::Checkpoint1
                })?;
            }
            if let Some(held) = &self.slots[position] {
                let bytes = decrypt(&self.gate, held)?;
                let parsed: Envelope = serde_json::from_slice(&bytes).map_err(unavailable)?;
                require(
                    parsed.family_sha256 == self.record.family_sha256
                        && index(parsed.physical_sequence) == position,
                )?;
                if position == index(self.record.envelope.physical_sequence) {
                    require(sha(&bytes) == self.record.envelope_sha256)?;
                } else {
                    require(
                        parsed.physical_sequence.checked_add(1)
                            == Some(self.record.envelope.physical_sequence)
                            && sha(&bytes) == self.record.envelope.predecessor_sha256,
                    )?;
                }
            }
        }
        if self.seal.is_none() {
            require(self.header_file.is_none() && self.slots.iter().all(Option::is_none))?;
        }
        Ok(())
    }

    /// Prove recovered Lua retirement before management I/O retires. No files
    /// are deleted here; final removal still requires the actual I/O proof.
    pub(crate) fn prepare_cleanup(&mut self, deadline: Instant) -> Result<(), CustodyError> {
        self.refresh()?;
        if !self.lua_confirmed {
            let proof = self
                .recovery
                .as_mut()
                .ok_or(CustodyError::Unresolved)?
                .cleanup_until(deadline)
                .ok_or(CustodyError::Unresolved)?;
            require(proof.matches(&self.record.lua_identity()))?;
            self.lua_confirmed = true;
        }
        Ok(())
    }

    pub(crate) fn advance(
        &mut self,
        io: &RuntimeCleanup,
        deadline: Instant,
    ) -> Result<bool, CustodyError> {
        require(io.matches_family(self.session_id(), self.family_sha256()))?;
        if self.finished {
            return Ok(true);
        }
        require(Instant::now() < deadline)?;
        self.prepare_cleanup(deadline)?;
        require(Instant::now() < deadline)?;
        for position in [
            1 - index(self.record.envelope.physical_sequence),
            index(self.record.envelope.physical_sequence),
        ] {
            if self.slots[position].is_some() {
                self.gate.remove_journal(&mut self.slots[position])?;
                return Ok(false);
            }
        }
        if self.header_file.is_some() {
            self.gate.remove_journal(&mut self.header_file)?;
            return Ok(false);
        }
        self.seal_delete_started = true;
        if self.seal.is_some() {
            self.gate.remove_journal(&mut self.seal)?;
        }
        for slot in JournalSlot::ALL {
            require(self.gate.load_journal(slot)?.is_none())?;
        }
        self.finished = true;
        Ok(true)
    }

    pub(crate) fn finish(
        &mut self,
        io: &RuntimeCleanup,
        deadline: Instant,
    ) -> Result<(), CustodyError> {
        while !self.advance(io, deadline)? {}
        Ok(())
    }
}
