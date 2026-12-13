// Authenticated physical journal. Parsing alone never establishes target custody.
use super::*;
use crate::{
    broker::{
        SessionContext, TargetIdentity,
        durable::{Journal, JournalError},
    },
    durable_model::{Checkpoint, GrantIntent, GrantOutcome, PendingIntent, ProcessIdentity},
    model::Program,
    profile_custody::windows::{JournalActive, JournalSlot},
    windows_lua_job::{LuaBirth, LuaContainment},
};
use sha2::{Digest, Sha256};
use std::sync::{Arc, Mutex};

const PLAIN_LIMIT: usize = 512 * 1024;
const CIPHER_LIMIT: usize = PLAIN_LIMIT + 64 * 1024;
const ENTROPY: &[u8] = b"Tweakloom/durable-runtime-journal/v4/current-user";
const CLEANUP_RESERVE: u64 = 264;

fn sha(bytes: &[u8]) -> String {
    format!("{:x}", Sha256::digest(bytes))
}
fn encoded(value: &impl Serialize) -> Result<Vec<u8>, CustodyError> {
    let bytes = serde_json::to_vec(value).map_err(unavailable)?;
    require(bytes.len() <= PLAIN_LIMIT)?;
    Ok(bytes)
}
fn metadata(
    program: &Program,
    context: &SessionContext,
    target: &TargetIdentity,
) -> Result<String, CustodyError> {
    let bytes = encoded(&serde_json::json!({
        "program":program,"context":{"game_id":context.game_id,"game_build":context.game_build,
        "permitted_modes":context.permitted_modes,"subject_id":context.subject_id,"deployment_id":context.deployment_id},
        "target":{"process_id":target.process_id,"instance_id":target.instance_id,"game_id":target.game_id,
        "game_build":target.game_build,"mode":target.mode,"adapter_id":target.adapter_id}
    }))?;
    Ok(sha(&bytes))
}

include!("durable_selection.rs");

#[derive(Clone, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub(crate) struct Origin {
    metadata_sha256: String,
    selection: SelectionRecord,
    target_birth: ProcessIdentity,
    custodian: ProcessIdentity,
    coordinator: ProcessIdentity,
    containment: LuaContainment,
}
impl Origin {
    pub(crate) fn new(
        program: &Program,
        context: &SessionContext,
        target: &TargetIdentity,
        target_birth: ProcessIdentity,
        coordinator: ProcessIdentity,
        containment: LuaContainment,
        worker_sha256: &str,
    ) -> Result<Self, CustodyError> {
        program.validate().map_err(unavailable)?;
        require(target.process_id == target_birth.pid)?;
        let current = LuaBirth::current().map_err(unavailable)?;
        let result = Self {
            metadata_sha256: metadata(program, context, target)?,
            selection: SelectionRecord::new(program, context, target, worker_sha256)?,
            target_birth,
            custodian: ProcessIdentity {
                pid: current.pid,
                created: current.created,
            },
            coordinator,
            containment,
        };
        result.validate()?;
        Ok(result)
    }
    fn validate(&self) -> Result<(), CustodyError> {
        self.selection.validate()?;
        require(self.selection.target.process_id == self.target_birth.pid)?;
        require(crate::profile_custodian::valid_hex(
            &self.metadata_sha256,
            64,
        ))?;
        self.target_birth.validate().map_err(unavailable)?;
        self.custodian.validate().map_err(unavailable)?;
        self.coordinator.validate().map_err(unavailable)?;
        self.containment.validate().map_err(unavailable)
    }
}

#[derive(Clone, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
struct Header {
    schema_version: u32,
    kind: String,
    profile: Identity,
    origin: Origin,
    initial: Checkpoint,
}
impl Header {
    fn validate(&self, profile: Identity) -> Result<(), CustodyError> {
        require(
            self.schema_version == 4 && self.kind == "durable-runtime" && self.profile == profile,
        )?;
        self.origin.validate()?;
        self.initial.validate().map_err(unavailable)?;
        require(self.origin.selection.matches_checkpoint(&self.initial))?;
        require(
            self.initial.checkpoint_sequence == 1
                && self.initial.pending_handoff.is_none()
                && matches!(self.initial.grant_outcome, GrantOutcome::Unknown {}),
        )?;
        let Some(PendingIntent::Grant { intent }) = &self.initial.pending else {
            return Err(CustodyError::Unresolved);
        };
        require(intent.payload.owner == self.origin.custodian)
    }
}

#[derive(Clone, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
struct Envelope {
    schema_version: u32,
    family_sha256: String,
    physical_sequence: u64,
    predecessor_sha256: String,
    lua_birth: Option<LuaBirth>,
    checkpoint: Checkpoint,
}

pub(crate) struct AuthenticatedCheckpoint {
    checkpoint: Checkpoint,
    metadata_sha256: String,
    target_birth: ProcessIdentity,
    custodian: ProcessIdentity,
    family_sha256: String,
    grant_intent: GrantIntent,
    selection: SelectionRecord,
}
impl AuthenticatedCheckpoint {
    #[cfg(test)]
    pub(crate) fn for_test(
        program: &Program,
        context: &SessionContext,
        target: &TargetIdentity,
        target_birth: ProcessIdentity,
        checkpoint: Checkpoint,
    ) -> Result<Self, CustodyError> {
        // Trusted private Broker fault-injection fixture only. This does not
        // exercise or establish filesystem authentication.
        checkpoint.validate().map_err(unavailable)?;
        let Some(PendingIntent::Grant { intent }) = &checkpoint.pending else {
            return Err(CustodyError::Unresolved);
        };
        let grant_intent = intent.clone();
        let result = Self {
            checkpoint,
            metadata_sha256: metadata(program, context, target)?,
            selection: SelectionRecord::new(program, context, target, &"0".repeat(64))?,
            target_birth,
            custodian: {
                let current = LuaBirth::current().map_err(unavailable)?;
                ProcessIdentity {
                    pid: current.pid,
                    created: current.created,
                }
            },
            family_sha256: "1".repeat(64),
            grant_intent,
        };
        require(result.matches(program, context, target))?;
        Ok(result)
    }
    pub(crate) fn checkpoint(&self) -> &Checkpoint {
        &self.checkpoint
    }
    pub(crate) fn recovery_selection(&self) -> Result<RecoverySelection, CustodyError> {
        if !self.original_owner_retired()? {
            return Err(CustodyError::Busy);
        }
        self.selection.validate()?;
        require(self.selection.matches_checkpoint(&self.checkpoint))?;
        Ok(RecoverySelection {
            record: self.selection.clone(),
            metadata_sha256: self.metadata_sha256.clone(),
        })
    }
    pub(crate) fn family_sha256(&self) -> &str {
        &self.family_sha256
    }
    pub(crate) fn grant_intent(&self) -> &GrantIntent {
        &self.grant_intent
    }
    #[cfg(test)]
    pub(crate) fn for_test_checkpoint(
        mut self,
        checkpoint: Checkpoint,
    ) -> Result<Self, CustodyError> {
        checkpoint.validate().map_err(unavailable)?;
        require(
            checkpoint.binding == self.checkpoint.binding
                && checkpoint.schemas == self.checkpoint.schemas
                && checkpoint.grant_sha256 == self.checkpoint.grant_sha256,
        )?;
        self.checkpoint = checkpoint;
        Ok(self)
    }
    pub(crate) fn target_birth(&self) -> &ProcessIdentity {
        &self.target_birth
    }
    pub(crate) fn original_owner_retired(&self) -> Result<bool, CustodyError> {
        retired(&OwnerIdentity {
            pid: self.custodian.pid,
            created: self.custodian.created,
        })
    }
    /// Classify only the exact sealed original after authenticating its complete
    /// Program/context/identity and original runtime retirement. An inaccessible
    /// PID which still appears in a snapshot is uncertainty, not a live adapter
    /// binding and not evidence of retirement.
    pub(crate) fn original_target_retired(
        &self,
        program: &Program,
        context: &SessionContext,
        target: &TargetIdentity,
    ) -> Result<bool, CustodyError> {
        require(self.matches(program, context, target))?;
        require(self.original_owner_retired()?)?;
        let original = OwnerIdentity {
            pid: self.target_birth.pid,
            created: self.target_birth.created,
        };
        if retired(&original)? {
            return Ok(true);
        }
        // retired() also returns false when OpenProcess failed but a complete
        // snapshot still contains the PID. Only a held exact, nonsignaled birth
        // can select ordinary compiled reconnection. A race is conservative.
        let held = open_process(original.pid).ok_or(CustodyError::Unresolved)?;
        require(creation(&held)? == original.created)?;
        require(unsafe { WaitForSingleObject(held.as_raw_handle(), 0) } == WAIT_TIMEOUT)?;
        Ok(false)
    }
    pub(crate) fn current_owner(&self) -> Result<bool, CustodyError> {
        let current = LuaBirth::current().map_err(unavailable)?;
        Ok(current.pid == self.custodian.pid && current.created == self.custodian.created)
    }
    #[cfg(test)]
    pub(crate) fn for_test_owner(mut self, owner: ProcessIdentity) -> Self {
        self.custodian = owner;
        self
    }
    pub(crate) fn matches(
        &self,
        program: &Program,
        context: &SessionContext,
        target: &TargetIdentity,
    ) -> bool {
        program.validate().is_ok()
            && self.selection.matches_program(program)
            && self.selection.context == *context
            && self.selection.target == *target
            && self.selection.matches_checkpoint(&self.checkpoint)
            && target.process_id == self.target_birth.pid
            && target.instance_id == self.checkpoint.binding.target_instance
            && metadata(program, context, target).is_ok_and(|hash| hash == self.metadata_sha256)
    }
}

// Held snapshots are dropped before the same actual Gate and its namespace pins.
pub(crate) struct DurableJournal {
    header_file: Option<JournalActive>,
    slots: [Option<JournalActive>; 2],
    header: Header,
    current: Option<Envelope>,
    current_sha256: Option<String>,
    family_sha256: String,
    gate: Arc<Gate>,
    faulted: bool,
}

/// The broker, Lua birth sink and runtime retain this same journal/Gate. Lock
/// poisoning is unresolved custody, never permission to bypass the journal.
#[derive(Clone)]
pub(crate) struct SharedJournal {
    inner: Arc<Mutex<DurableJournal>>,
}
impl SharedJournal {
    pub(crate) fn new(journal: DurableJournal) -> Self {
        Self {
            inner: Arc::new(Mutex::new(journal)),
        }
    }
    pub(crate) fn authenticated_checkpoint(&self) -> Result<AuthenticatedCheckpoint, CustodyError> {
        self.inner
            .lock()
            .map_err(|_| CustodyError::Unresolved)?
            .authenticated_checkpoint()
    }
    pub(crate) fn authenticated_lua_recovery(
        &self,
    ) -> Result<AuthenticatedLuaRecovery, CustodyError> {
        self.inner
            .lock()
            .map_err(|_| CustodyError::Unresolved)?
            .authenticated_lua_recovery()
    }
    pub(crate) fn begin_finalization(
        &self,
        broker: &crate::broker::durable::BrokerCleanup,
        lua: LuaCompletion<'_>,
        io: &crate::runtime_owner::RuntimeCleanup,
    ) -> Result<Completion, CustodyError> {
        self.inner
            .lock()
            .map_err(|_| CustodyError::Unresolved)?
            .begin_finalization(broker, lua, io)
    }
}
impl Journal for SharedJournal {
    fn persist(&mut self, checkpoint: &Checkpoint) -> Result<(), JournalError> {
        self.inner
            .lock()
            .map_err(|_| JournalError::Unresolved)?
            .persist(checkpoint)
    }
}
impl crate::windows_lua_job::LuaBirthSink for SharedJournal {
    fn checkpoint_birth(&mut self, birth: &LuaBirth) -> std::io::Result<()> {
        crate::windows_lua_job::LuaBirthSink::checkpoint_birth(
            &mut *self
                .inner
                .lock()
                .map_err(|_| std::io::Error::other("shared journal unavailable"))?,
            birth,
        )
    }
}

fn slot(sequence: u64) -> JournalSlot {
    if sequence.is_multiple_of(2) {
        JournalSlot::Checkpoint0
    } else {
        JournalSlot::Checkpoint1
    }
}
fn index(sequence: u64) -> usize {
    (sequence % 2) as usize
}
fn decrypt(gate: &Gate, held: &JournalActive) -> Result<Vec<u8>, CustodyError> {
    gate.verify_journal(held)?;
    protect_bounded(
        gate.journal_bytes(held),
        false,
        ENTROPY,
        PLAIN_LIMIT,
        CIPHER_LIMIT,
    )
}

impl DurableJournal {
    pub(crate) fn authenticated_lua_recovery(
        &self,
    ) -> Result<AuthenticatedLuaRecovery, CustodyError> {
        let _checkpoint = self.authenticated_checkpoint()?;
        let owner = &self.header.origin.custodian;
        if !retired(&OwnerIdentity {
            pid: owner.pid,
            created: owner.created,
        })? {
            return Err(CustodyError::Busy);
        }
        let current = self.current.as_ref().ok_or(CustodyError::Unresolved)?;
        Ok(AuthenticatedLuaRecovery {
            containment: self.header.origin.containment.clone(),
            birth: current.lua_birth.clone(),
            custodian: LuaBirth {
                pid: owner.pid,
                created: owner.created,
            },
        })
    }
    pub(crate) fn create(
        gate: Arc<Gate>,
        origin: Origin,
        initial: Checkpoint,
    ) -> Result<Self, CustodyError> {
        require(
            gate.load_storage(ACTIVE)?.is_none()
                && gate.load_storage(PENDING)?.is_none()
                && gate.load_storage(RUNTIME_PENDING)?.is_none(),
        )?;
        for name in JournalSlot::ALL {
            require(gate.load_journal(name)?.is_none())?;
        }
        let header = Header {
            schema_version: 4,
            kind: "durable-runtime".into(),
            profile: gate.profile_identity()?,
            origin,
            initial,
        };
        header.validate(gate.profile_identity()?)?;
        let plain = encoded(&header)?;
        let family_sha256 = sha(&plain);
        let cipher = protect_bounded(&plain, true, ENTROPY, PLAIN_LIMIT, CIPHER_LIMIT)?;
        let header_file = gate.publish_journal(JournalSlot::Header, cipher)?;
        let initial = header.initial.clone();
        let mut result = Self {
            header_file: Some(header_file),
            slots: [None, None],
            header,
            current: None,
            current_sha256: None,
            family_sha256,
            gate,
            faulted: false,
        };
        result.publish(&initial, None)?;
        Ok(result)
    }

    pub(crate) fn load(gate: Arc<Gate>) -> Result<Self, CustodyError> {
        // Legacy runtime/storage and unknown pending publications never migrate.
        require(
            gate.load_storage(ACTIVE)?.is_none()
                && gate.load_storage(PENDING)?.is_none()
                && gate.load_storage(RUNTIME_PENDING)?.is_none()
                && gate.load_journal(JournalSlot::Pending)?.is_none(),
        )?;
        require(
            gate.load_journal(JournalSlot::Completion)?.is_none()
                && gate.load_journal(JournalSlot::CompletionPending)?.is_none(),
        )?;
        let header_file = gate
            .load_journal(JournalSlot::Header)?
            .ok_or(CustodyError::Unresolved)?;
        let plain = decrypt(&gate, &header_file)?;
        let header: Header = serde_json::from_slice(&plain).map_err(unavailable)?;
        header.validate(gate.profile_identity()?)?;
        let family_sha256 = sha(&plain);
        if !retired(&OwnerIdentity {
            pid: header.origin.custodian.pid,
            created: header.origin.custodian.created,
        })? {
            return Err(CustodyError::Busy);
        }
        let mut slots = [
            gate.load_journal(JournalSlot::Checkpoint0)?,
            gate.load_journal(JournalSlot::Checkpoint1)?,
        ];
        let mut snapshots = Vec::new();
        for (position, held) in slots.iter().enumerate() {
            if let Some(held) = held {
                let bytes = decrypt(&gate, held)?;
                let envelope: Envelope = serde_json::from_slice(&bytes).map_err(unavailable)?;
                envelope.checkpoint.validate().map_err(unavailable)?;
                if let Some(birth) = &envelope.lua_birth {
                    birth.validate().map_err(unavailable)?;
                }
                require(
                    envelope.schema_version == 4
                        && envelope.family_sha256 == family_sha256
                        && envelope.physical_sequence > 0
                        && index(envelope.physical_sequence) == position
                        && envelope.checkpoint.binding == header.initial.binding
                        && envelope.checkpoint.schemas == header.initial.schemas
                        && envelope.checkpoint.grant_sha256 == header.initial.grant_sha256
                        && crate::profile_custodian::valid_hex(&envelope.predecessor_sha256, 64),
                )?;
                if envelope.physical_sequence == 1 {
                    require(envelope.predecessor_sha256 == family_sha256)?;
                }
                snapshots.push((envelope, sha(&bytes)));
            }
        }
        snapshots.sort_by_key(|item| item.0.physical_sequence);
        if snapshots.len() == 2 {
            require(
                snapshots[0].0.physical_sequence.checked_add(1)
                    == Some(snapshots[1].0.physical_sequence)
                    && snapshots[1].0.predecessor_sha256 == snapshots[0].1
                    && snapshots[0].0.checkpoint.checkpoint_sequence
                        <= snapshots[1].0.checkpoint.checkpoint_sequence,
            )?;
        }
        let current = snapshots.pop();
        let (current, current_sha256) = match current {
            Some((value, hash)) => (Some(value), Some(hash)),
            None => (None, None),
        };
        let mut result = Self {
            header_file: Some(header_file),
            slots: std::mem::take(&mut slots),
            header,
            current,
            current_sha256,
            family_sha256,
            gate,
            faulted: false,
        };
        // A header-only interruption precedes exclusive Grant. Re-publish that
        // exact initial intent before a consumer can query/cancel the target.
        if result.current.is_none() {
            let initial = result.header.initial.clone();
            result.publish(&initial, None)?;
        }
        Ok(result)
    }

    pub(crate) fn authenticated_checkpoint(&self) -> Result<AuthenticatedCheckpoint, CustodyError> {
        require(!self.faulted)?;
        self.gate
            .verify_journal(self.header_file.as_ref().ok_or(CustodyError::Unresolved)?)?;
        let current = self.current.as_ref().ok_or(CustodyError::Unresolved)?;
        self.gate.verify_journal(
            self.slots[index(current.physical_sequence)]
                .as_ref()
                .ok_or(CustodyError::Unresolved)?,
        )?;
        Ok(AuthenticatedCheckpoint {
            checkpoint: current.checkpoint.clone(),
            metadata_sha256: self.header.origin.metadata_sha256.clone(),
            selection: self.header.origin.selection.clone(),
            target_birth: self.header.origin.target_birth.clone(),
            custodian: self.header.origin.custodian.clone(),
            family_sha256: self.family_sha256.clone(),
            grant_intent: match &self.header.initial.pending {
                Some(PendingIntent::Grant { intent }) => intent.clone(),
                _ => return Err(CustodyError::Unresolved),
            },
        })
    }

    fn publish(
        &mut self,
        checkpoint: &Checkpoint,
        birth: Option<LuaBirth>,
    ) -> Result<(), CustodyError> {
        require(!self.faulted)?;
        checkpoint.validate().map_err(unavailable)?;
        if !checkpoint.cleanup
            && matches!(checkpoint.pending,
            Some(PendingIntent::Mutation { ref intent }) if intent.payload.id.apply_sequence().is_some())
        {
            checkpoint
                .validate_admission_capacity()
                .map_err(unavailable)?;
        }
        require(
            checkpoint.binding == self.header.initial.binding
                && checkpoint.schemas == self.header.initial.schemas
                && checkpoint.grant_sha256 == self.header.initial.grant_sha256,
        )?;
        self.gate
            .verify_journal(self.header_file.as_ref().ok_or(CustodyError::Unresolved)?)?;
        let next = match &self.current {
            Some(current) => {
                self.gate.verify_journal(
                    self.slots[index(current.physical_sequence)]
                        .as_ref()
                        .ok_or(CustodyError::Unresolved)?,
                )?;
                require(checkpoint.checkpoint_sequence >= current.checkpoint.checkpoint_sequence)?;
                current
                    .physical_sequence
                    .checked_add(1)
                    .ok_or(CustodyError::Unresolved)?
            }
            None => 1,
        };
        // Optional effects/birth publications cannot spend the cleanup reserve.
        if !checkpoint.cleanup {
            require(next.checked_add(CLEANUP_RESERVE).is_some())?;
        }
        if checkpoint.pending_handoff.is_some() {
            let mandatory = (checkpoint.obligations.len() as u64)
                .checked_mul(2)
                .and_then(|count| count.checked_add(4))
                .ok_or(CustodyError::Unresolved)?;
            require(next.checked_add(mandatory).is_some())?;
        }
        let envelope = Envelope {
            schema_version: 4,
            family_sha256: self.family_sha256.clone(),
            physical_sequence: next,
            predecessor_sha256: self
                .current_sha256
                .clone()
                .unwrap_or_else(|| self.family_sha256.clone()),
            lua_birth: birth.or_else(|| {
                self.current
                    .as_ref()
                    .and_then(|value| value.lua_birth.clone())
            }),
            checkpoint: checkpoint.clone(),
        };
        let plain = encoded(&envelope)?;
        let cipher = protect_bounded(&plain, true, ENTROPY, PLAIN_LIMIT, CIPHER_LIMIT)?;
        // From here any uncertainty is sticky. Only the authenticated fresh
        // loader may reconcile committed slots; this object cannot retry blind.
        self.faulted = true;
        if let Some(older) = self.slots[index(next)].take() {
            self.gate.delete_journal(older)?;
        }
        let held = self.gate.publish_journal(slot(next), cipher)?;
        self.slots[index(next)] = Some(held);
        self.current = Some(envelope);
        self.current_sha256 = Some(sha(&plain));
        self.faulted = false;
        Ok(())
    }
}

impl Journal for DurableJournal {
    fn persist(&mut self, checkpoint: &Checkpoint) -> Result<(), JournalError> {
        self.publish(checkpoint, None)
            .map_err(|_| JournalError::Unresolved)
    }
}

impl crate::windows_lua_job::LuaBirthSink for DurableJournal {
    fn checkpoint_birth(&mut self, birth: &LuaBirth) -> std::io::Result<()> {
        let update = (|| {
            birth.validate().map_err(unavailable)?;
            let current = self.current.as_ref().ok_or(CustodyError::Unresolved)?;
            if let Some(existing) = &current.lua_birth {
                return require(existing == birth);
            }
            require(!current.checkpoint.cleanup && birth.pid != self.header.origin.custodian.pid)?;
            let checkpoint = current.checkpoint.clone();
            self.publish(&checkpoint, Some(birth.clone()))
        })();
        update.map_err(|_| std::io::Error::other("durable Lua birth checkpoint unavailable"))
    }
}

#[cfg(test)]
mod tests {
    include!("../tests/fixtures/durable-storage-tests.rs");
}

mod finalization {
    include!("durable_finalization.rs");
}
pub(crate) use finalization::{Completion, CompletionDiscovery, LuaCompletion};
