//! Cooperative fixture state, never a game adapter or authenticated transport.
//!
//! One serialized target owner calls these methods. Its transport must mint the
//! random capability/nonce, verify the peer and persist Grant/Handoff intents
//! before dispatch. A DTO or this fixture is not proof of any of those steps.

use std::{
    collections::{BTreeMap, BTreeSet},
    fmt,
    sync::Arc,
};
use tweakloom_trainer_host::durable_model::*;

/// Includes reservations, cancellations and terminal receipts; no eviction.
pub const MAX_SESSION_RECORDS: usize = 16;

#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub enum StateError {
    Invalid,
    Unauthorized,
    Conflict,
    Capacity,
    Cleanup,
}
impl fmt::Display for StateError {
    fn fmt(&self, output: &mut fmt::Formatter<'_>) -> fmt::Result {
        output.write_str("target_unavailable")
    }
}
impl std::error::Error for StateError {}
impl From<ModelError> for StateError {
    fn from(_: ModelError) -> Self {
        Self::Invalid
    }
}

/// A target-minted transport identity. It is not serialized or caller-created.
#[derive(Clone)]
pub struct Connection {
    brand: Arc<()>,
    identity: Arc<()>,
    predecessor: Option<Arc<()>>,
    peer: ProcessIdentity,
}
impl fmt::Debug for Connection {
    fn fmt(&self, output: &mut fmt::Formatter<'_>) -> fmt::Result {
        output.write_str("Connection { .. }")
    }
}

struct GrantRecord {
    intent: GrantIntent,
    outcome: GrantOutcome,
    release: Option<ReleaseReceipt>,
    originals: Vec<Observation>,
}
impl GrantRecord {
    fn receipt(&self) -> GrantReceipt {
        GrantReceipt {
            session_id: self.intent.payload.binding.session_id.clone(),
            target_instance: self.intent.payload.binding.target_instance.clone(),
            payload_sha256: self.intent.payload_sha256.clone(),
            outcome: self.outcome.clone(),
            originals: self.originals.clone(),
        }
    }
}

struct Active {
    session_id: String,
    connection: Arc<()>,
    epoch: u64,
    handoff: Option<HandoffReceipt>,
    cleanup: bool,
    applies: Vec<MutationReceipt>,
    restores: BTreeMap<String, MutationReceipt>,
    originals: BTreeMap<String, VersionedValue>,
    owned: BTreeMap<String, OwnedReceipt>,
    reserved: BTreeSet<String>,
}

pub struct State {
    brand: Arc<()>,
    instance: String,
    schemas: Vec<BindingSchema>,
    values: BTreeMap<String, VersionedValue>,
    records: BTreeMap<String, GrantRecord>,
    active: Option<Active>,
}
impl fmt::Debug for State {
    fn fmt(&self, output: &mut fmt::Formatter<'_>) -> fmt::Result {
        output.write_str("State { .. }")
    }
}

impl State {
    pub fn new(
        instance: &str,
        mut schemas: Vec<BindingSchema>,
        values: Vec<Observation>,
    ) -> Result<Self, StateError> {
        schemas_sha256(&schemas)?;
        SessionBinding {
            session_id: "0".repeat(32),
            target_instance: instance.into(),
            capability: "0".repeat(64),
        }
        .validate()?;
        schemas.sort_by(|left, right| left.id.cmp(&right.id));
        if values.len() != schemas.len() {
            return Err(StateError::Invalid);
        }
        let mut current = BTreeMap::new();
        for entry in values {
            entry.validate()?;
            let schema = schemas
                .iter()
                .find(|schema| schema.id == entry.binding)
                .ok_or(StateError::Invalid)?;
            if !schema.value.accepts(&entry.value)? || current.contains_key(&entry.binding) {
                return Err(StateError::Invalid);
            }
            current.insert(
                entry.binding,
                VersionedValue {
                    generation: entry.generation,
                    value: entry.value,
                },
            );
        }
        Ok(Self {
            brand: Arc::new(()),
            instance: instance.into(),
            schemas,
            values: current,
            records: BTreeMap::new(),
            active: None,
        })
    }

    pub fn schemas(&self) -> &[BindingSchema] {
        &self.schemas
    }

    pub fn connect(&mut self, peer: ProcessIdentity) -> Result<Connection, StateError> {
        peer.validate()?;
        Ok(Connection {
            brand: self.brand.clone(),
            identity: Arc::new(()),
            predecessor: self.active.as_ref().map(|active| active.connection.clone()),
            peer,
        })
    }

    #[cfg(test)]
    pub fn set_epoch_for_test(&mut self, epoch: u64) {
        assert!(epoch > 0);
        let active = self.active.as_mut().expect("active fixture");
        let grant = &self
            .records
            .get(&active.session_id)
            .expect("grant fixture")
            .intent;
        active.epoch = epoch;
        active.handoff = if epoch == 1 {
            None
        } else {
            let intent = HandoffIntent::new(HandoffPayload {
                session_id: active.session_id.clone(),
                target_instance: self.instance.clone(),
                sequence: epoch - 1,
                from_epoch: epoch - 1,
                new_owner: grant.payload.owner.clone(),
                nonce: "e".repeat(64),
            })
            .unwrap();
            Some(HandoffReceipt {
                session_id: active.session_id.clone(),
                target_instance: self.instance.clone(),
                sequence: epoch - 1,
                payload_sha256: intent.payload_sha256,
                from_epoch: epoch - 1,
                to_epoch: epoch,
                new_owner: grant.payload.owner.clone(),
            })
        };
    }

    fn connection(&self, connection: &Connection) -> Result<(), StateError> {
        if Arc::ptr_eq(&self.brand, &connection.brand) {
            Ok(())
        } else {
            Err(StateError::Unauthorized)
        }
    }

    fn valid_grant(&self, intent: &GrantIntent) -> Result<(), StateError> {
        intent.validate()?;
        let wanted: BTreeSet<_> = self
            .schemas
            .iter()
            .map(|schema| schema.id.as_str())
            .collect();
        let supplied: BTreeSet<_> = intent.payload.bindings.iter().map(String::as_str).collect();
        if intent.payload.binding.target_instance != self.instance
            || wanted != supplied
            || intent.payload.schemas_sha256 != schemas_sha256(&self.schemas)?
        {
            return Err(StateError::Invalid);
        }
        Ok(())
    }

    fn existing_grant(&self, intent: &GrantIntent) -> Result<Option<&GrantRecord>, StateError> {
        self.valid_grant(intent)?;
        match self.records.get(&intent.payload.binding.session_id) {
            Some(record) if record.intent == *intent => Ok(Some(record)),
            Some(_) => Err(StateError::Invalid),
            None => Ok(None),
        }
    }

    pub fn reserve(&mut self, intent: &GrantIntent) -> Result<(), StateError> {
        if let Some(record) = self.existing_grant(intent)? {
            return if matches!(record.outcome, GrantOutcome::Unknown {}) {
                Ok(())
            } else {
                Err(StateError::Conflict)
            };
        }
        if self.records.len() >= MAX_SESSION_RECORDS {
            return Err(StateError::Capacity);
        }
        self.records.insert(
            intent.payload.binding.session_id.clone(),
            GrantRecord {
                intent: intent.clone(),
                outcome: GrantOutcome::Unknown {},
                release: None,
                originals: Vec::new(),
            },
        );
        Ok(())
    }

    /// Called only by the trusted fixture server after it mints fresh random
    /// capability/nonce and captures the actual peer. No custody is granted.
    pub fn setup(
        &mut self,
        session_id: &str,
        peer: &ProcessIdentity,
        capability: String,
        nonce: String,
    ) -> Result<GrantIntent, StateError> {
        let candidate = GrantIntent::new(GrantPayload {
            binding: SessionBinding {
                session_id: session_id.into(),
                target_instance: self.instance.clone(),
                capability,
            },
            bindings: self
                .schemas
                .iter()
                .map(|schema| schema.id.clone())
                .collect(),
            schemas_sha256: schemas_sha256(&self.schemas)?,
            owner: peer.clone(),
            reservation_nonce: nonce,
        })?;
        if let Some(record) = self.records.get(session_id) {
            return if record.intent.payload.owner == *peer
                && matches!(record.outcome, GrantOutcome::Unknown {})
            {
                Ok(record.intent.clone())
            } else {
                Err(StateError::Conflict)
            };
        }
        self.reserve(&candidate)?;
        Ok(candidate)
    }

    pub fn query_grant(&self, intent: &GrantIntent) -> Result<GrantReceipt, StateError> {
        Ok(match self.existing_grant(intent)? {
            Some(record) => record.receipt(),
            None => GrantRecord {
                intent: intent.clone(),
                outcome: GrantOutcome::Unknown {},
                release: None,
                originals: Vec::new(),
            }
            .receipt(),
        })
    }

    pub fn cancel_grant(&mut self, intent: &GrantIntent) -> Result<GrantReceipt, StateError> {
        if self.existing_grant(intent)?.is_none() {
            self.reserve(intent)?;
        }
        let record = self
            .records
            .get_mut(&intent.payload.binding.session_id)
            .ok_or(StateError::Invalid)?;
        if matches!(record.outcome, GrantOutcome::Unknown {}) {
            record.outcome = GrantOutcome::CancelledNeverGranted {};
        }
        Ok(record.receipt())
    }

    pub fn grant(
        &mut self,
        connection: &Connection,
        intent: &GrantIntent,
    ) -> Result<GrantReceipt, StateError> {
        self.connection(connection)?;
        if connection.peer != intent.payload.owner {
            return Err(StateError::Unauthorized);
        }
        let record = self.existing_grant(intent)?.ok_or(StateError::Invalid)?;
        match record.outcome {
            GrantOutcome::Granted { .. } => return Ok(record.receipt()), // NEVER rebind a duplicate Grant.
            GrantOutcome::CancelledNeverGranted {} => return Err(StateError::Conflict),
            GrantOutcome::Unknown {} => {}
        }
        if self.active.is_some() || connection.predecessor.is_some() {
            return Err(StateError::Conflict);
        }
        let active = Active {
            session_id: intent.payload.binding.session_id.clone(),
            connection: connection.identity.clone(),
            epoch: 1,
            handoff: None,
            cleanup: false,
            applies: Vec::new(),
            restores: BTreeMap::new(),
            originals: self.values.clone(),
            owned: BTreeMap::new(),
            reserved: BTreeSet::new(),
        };
        let record = self
            .records
            .get_mut(&intent.payload.binding.session_id)
            .ok_or(StateError::Invalid)?;
        record.outcome = GrantOutcome::Granted { epoch: 1 };
        record.originals = self
            .values
            .iter()
            .map(|(binding, value)| Observation {
                binding: binding.clone(),
                generation: value.generation,
                value: value.value.clone(),
            })
            .collect();
        let receipt = record.receipt();
        self.active = Some(active);
        Ok(receipt)
    }

    fn credential(&self, binding: &SessionBinding) -> Result<&GrantRecord, StateError> {
        binding.validate()?;
        let record = self
            .records
            .get(&binding.session_id)
            .ok_or(StateError::Unauthorized)?;
        if record.intent.payload.binding != *binding
            || !matches!(record.outcome, GrantOutcome::Granted { .. })
        {
            return Err(StateError::Unauthorized);
        }
        Ok(record)
    }

    fn authenticated(
        &self,
        connection: &Connection,
        binding: &SessionBinding,
    ) -> Result<&Active, StateError> {
        self.connection(connection)?;
        self.credential(binding)?;
        let active = self.active.as_ref().ok_or(StateError::Unauthorized)?;
        if active.session_id != binding.session_id
            || !Arc::ptr_eq(&active.connection, &connection.identity)
        {
            return Err(StateError::Unauthorized);
        }
        Ok(active)
    }

    pub fn inspect(&self, binding: &str) -> Result<Observation, StateError> {
        let current = self.values.get(binding).ok_or(StateError::Invalid)?;
        Ok(Observation {
            binding: binding.into(),
            generation: current.generation,
            value: current.value.clone(),
        })
    }

    pub fn observe(
        &self,
        connection: &Connection,
        session: &SessionBinding,
        binding: &str,
    ) -> Result<Observation, StateError> {
        self.authenticated(connection, session)?;
        self.inspect(binding)
    }

    /// Separate fixture control, never part of the session channel or adapter.
    pub fn external_write(
        &mut self,
        binding: &str,
        value: ExactScalar,
    ) -> Result<Observation, StateError> {
        let schema = self
            .schemas
            .iter()
            .find(|schema| schema.id == binding)
            .ok_or(StateError::Invalid)?;
        if !schema.value.accepts(&value)? {
            return Err(StateError::Invalid);
        }
        let current = self.values.get_mut(binding).ok_or(StateError::Invalid)?;
        let generation = current
            .generation
            .checked_add(1)
            .ok_or(StateError::Capacity)?;
        *current = VersionedValue { generation, value };
        self.inspect(binding)
    }

    fn valid_mutation(
        &self,
        connection: &Connection,
        binding: &SessionBinding,
        intent: &MutationIntent,
    ) -> Result<&Active, StateError> {
        let active = self.authenticated(connection, binding)?;
        intent.validate()?;
        if intent.payload.session_id != binding.session_id
            || intent.payload.target_instance != binding.target_instance
        {
            return Err(StateError::Unauthorized);
        }
        let schema = self
            .schemas
            .iter()
            .find(|schema| schema.id == intent.payload.binding)
            .ok_or(StateError::Invalid)?;
        if !schema.value.accepts(&intent.payload.expected.value)?
            || !schema.value.accepts(&intent.payload.desired)?
        {
            return Err(StateError::Invalid);
        }
        Ok(active)
    }

    pub fn apply(
        &mut self,
        connection: &Connection,
        binding: &SessionBinding,
        intent: &MutationIntent,
    ) -> Result<MutationReceipt, StateError> {
        self.apply_or_cancel(connection, binding, intent, false)
    }

    pub fn resolve_or_cancel(
        &mut self,
        connection: &Connection,
        binding: &SessionBinding,
        intent: &MutationIntent,
    ) -> Result<MutationReceipt, StateError> {
        self.apply_or_cancel(connection, binding, intent, true)
    }

    fn apply_or_cancel(
        &mut self,
        connection: &Connection,
        binding: &SessionBinding,
        intent: &MutationIntent,
        cancel: bool,
    ) -> Result<MutationReceipt, StateError> {
        let active = self.valid_mutation(connection, binding, intent)?;
        let MutationId::Apply { sequence } = intent.payload.id else {
            return Err(StateError::Invalid);
        };
        if active.cleanup && !cancel {
            return Err(StateError::Cleanup);
        }
        if !cancel && active.epoch == u64::MAX {
            return Err(StateError::Capacity);
        }
        if sequence <= active.applies.len() as u64 {
            let previous = &active.applies[sequence as usize - 1];
            return if previous.payload_sha256 == intent.payload_sha256 {
                Ok(previous.clone())
            } else {
                Err(StateError::Invalid)
            };
        }
        if sequence != active.applies.len() as u64 + 1 || sequence > MAX_APPLY_OPERATIONS {
            return Err(StateError::Capacity);
        }
        let expected = active
            .owned
            .get(&intent.payload.binding)
            .map(|owned| VersionedValue {
                generation: owned.generation,
                value: owned.value.clone(),
            })
            .or_else(|| active.originals.get(&intent.payload.binding).cloned())
            .ok_or(StateError::Invalid)?;
        if expected != intent.payload.expected {
            return Err(StateError::Conflict);
        }
        let capacity = Capacity {
            apply_frontier: active.applies.len() as u64,
            cleanup: false,
            reserved_restore_bindings: active.reserved.iter().cloned().collect(),
        };
        capacity.can_apply(&intent.payload.binding, expected.generation)?;
        let applied = !cancel && self.values.get(&intent.payload.binding) == Some(&expected);
        let next = VersionedValue {
            generation: expected
                .generation
                .checked_add(1)
                .ok_or(StateError::Capacity)?,
            value: intent.payload.desired.clone(),
        };
        let receipt = mutation_receipt(
            intent,
            if applied {
                MutationResult::Applied {
                    generation: next.generation,
                    value: next.value.clone(),
                }
            } else {
                MutationResult::NotApplied {}
            },
        );
        let owned = OwnedReceipt {
            apply_sequence: sequence,
            payload_sha256: intent.payload_sha256.clone(),
            generation: next.generation,
            value: next.value.clone(),
        };
        let active = self.active.as_mut().ok_or(StateError::Unauthorized)?;
        active.applies.push(receipt.clone());
        active.reserved.insert(intent.payload.binding.clone());
        if applied {
            active.owned.insert(intent.payload.binding.clone(), owned);
            *self
                .values
                .get_mut(&intent.payload.binding)
                .ok_or(StateError::Invalid)? = next;
        }
        Ok(receipt)
    }

    pub fn begin_cleanup(
        &mut self,
        connection: &Connection,
        binding: &SessionBinding,
    ) -> Result<(), StateError> {
        self.authenticated(connection, binding)?;
        self.active
            .as_mut()
            .ok_or(StateError::Unauthorized)?
            .cleanup = true;
        Ok(())
    }

    pub fn restore(
        &mut self,
        connection: &Connection,
        binding: &SessionBinding,
        intent: &MutationIntent,
    ) -> Result<MutationReceipt, StateError> {
        let active = self.valid_mutation(connection, binding, intent)?;
        let MutationId::Restore {
            binding: id_binding,
            last_owned_apply_seq,
        } = &intent.payload.id
        else {
            return Err(StateError::Invalid);
        };
        if !active.cleanup {
            return Err(StateError::Cleanup);
        }
        if let Some(previous) = active.restores.get(id_binding) {
            return if previous.id == intent.payload.id
                && previous.payload_sha256 == intent.payload_sha256
            {
                Ok(previous.clone())
            } else {
                Err(StateError::Invalid)
            };
        }
        let owned = active.owned.get(id_binding).ok_or(StateError::Invalid)?;
        let original = active
            .originals
            .get(id_binding)
            .ok_or(StateError::Invalid)?;
        if *last_owned_apply_seq != owned.apply_sequence
            || intent.payload.expected.generation != owned.generation
            || intent.payload.expected.value != owned.value
            || intent.payload.desired != original.value
        {
            return Err(StateError::Invalid);
        }
        Capacity {
            apply_frontier: active.applies.len() as u64,
            cleanup: true,
            reserved_restore_bindings: active.reserved.iter().cloned().collect(),
        }
        .can_restore(id_binding, owned.generation)?;
        let applied = self.values.get(id_binding) == Some(&intent.payload.expected);
        let next = VersionedValue {
            generation: owned
                .generation
                .checked_add(1)
                .ok_or(StateError::Capacity)?,
            value: original.value.clone(),
        };
        let receipt = mutation_receipt(
            intent,
            if applied {
                MutationResult::Applied {
                    generation: next.generation,
                    value: next.value.clone(),
                }
            } else {
                MutationResult::NotApplied {}
            },
        );
        self.active
            .as_mut()
            .ok_or(StateError::Unauthorized)?
            .restores
            .insert(id_binding.clone(), receipt.clone());
        if applied {
            *self.values.get_mut(id_binding).ok_or(StateError::Invalid)? = next;
        }
        Ok(receipt)
    }

    pub fn handoff(
        &mut self,
        connection: &Connection,
        binding: &SessionBinding,
        intent: &HandoffIntent,
    ) -> Result<HandoffReceipt, StateError> {
        self.connection(connection)?;
        self.credential(binding)?;
        intent.validate()?;
        if intent.payload.session_id != binding.session_id
            || intent.payload.target_instance != binding.target_instance
        {
            return Err(StateError::Unauthorized);
        }
        let active = self.active.as_mut().ok_or(StateError::Unauthorized)?;
        if active.session_id != binding.session_id {
            return Err(StateError::Unauthorized);
        }
        // A candidate is relative to the exact active transport at its birth.
        // No finite issuance counter can consume a reserved recovery chance.
        if !Arc::ptr_eq(&connection.identity, &active.connection)
            && !connection
                .predecessor
                .as_ref()
                .is_some_and(|previous| Arc::ptr_eq(previous, &active.connection))
        {
            return Err(StateError::Unauthorized);
        }
        if let Some(previous) = &active.handoff
            && previous.sequence == intent.payload.sequence
        {
            previous.validate_for(intent)?;
            // Rebinding even an existing semantic receipt fences its old socket.
            active.connection = connection.identity.clone();
            active.cleanup = true;
            return Ok(previous.clone());
        }
        let frontier = active
            .handoff
            .as_ref()
            .map_or(0, |receipt| receipt.sequence);
        if frontier.checked_add(1) != Some(intent.payload.sequence)
            || intent.payload.from_epoch != active.epoch
        {
            return Err(StateError::Conflict);
        }
        let receipt = HandoffReceipt {
            session_id: binding.session_id.clone(),
            target_instance: binding.target_instance.clone(),
            sequence: intent.payload.sequence,
            payload_sha256: intent.payload_sha256.clone(),
            from_epoch: active.epoch,
            to_epoch: active.epoch.checked_add(1).ok_or(StateError::Capacity)?,
            new_owner: intent.payload.new_owner.clone(),
        };
        receipt.validate_for(intent)?;
        active.epoch = receipt.to_epoch;
        active.handoff = Some(receipt.clone());
        active.connection = connection.identity.clone();
        active.cleanup = true;
        Ok(receipt)
    }

    pub fn query_handoff(
        &self,
        binding: &SessionBinding,
        intent: &HandoffIntent,
    ) -> Result<Option<HandoffReceipt>, StateError> {
        self.credential(binding)?;
        intent.validate()?;
        if intent.payload.session_id != binding.session_id
            || intent.payload.target_instance != binding.target_instance
        {
            return Err(StateError::Unauthorized);
        }
        let active = self
            .active
            .as_ref()
            .filter(|active| active.session_id == binding.session_id)
            .ok_or(StateError::Unauthorized)?;
        if let Some(previous) = &active.handoff
            && previous.sequence == intent.payload.sequence
        {
            previous.validate_for(intent)?;
            return Ok(Some(previous.clone()));
        }
        let frontier = active
            .handoff
            .as_ref()
            .map_or(0, |receipt| receipt.sequence);
        if frontier.checked_add(1) == Some(intent.payload.sequence)
            && intent.payload.from_epoch == active.epoch
        {
            Ok(None)
        } else {
            Err(StateError::Conflict)
        }
    }

    pub fn inventory(
        &self,
        connection: &Connection,
        binding: &SessionBinding,
    ) -> Result<Inventory, StateError> {
        let active = self.authenticated(connection, binding)?;
        let result = Inventory {
            session_id: binding.session_id.clone(),
            target_instance: binding.target_instance.clone(),
            epoch: active.epoch,
            handoff_frontier: active
                .handoff
                .as_ref()
                .map_or(0, |receipt| receipt.sequence),
            apply_frontier: active.applies.len() as u64,
            cleanup: active.cleanup,
            grant_sha256: self.credential(binding)?.intent.payload_sha256.clone(),
            bindings: self
                .values
                .iter()
                .map(|(binding, current)| Observation {
                    binding: binding.clone(),
                    generation: current.generation,
                    value: current.value.clone(),
                })
                .collect(),
            restore_receipts: active.restores.values().cloned().collect(),
            handoff: active.handoff.clone(),
            released: None,
        };
        result.validate().map_err(|_| StateError::Conflict)?;
        Ok(result)
    }

    pub fn release(
        &mut self,
        connection: &Connection,
        binding: &SessionBinding,
        intent: &ReleaseIntent,
    ) -> Result<ReleaseReceipt, StateError> {
        let active = self.authenticated(connection, binding)?;
        intent.validate()?;
        if !active.cleanup
            || intent.payload.session_id != binding.session_id
            || intent.payload.target_instance != binding.target_instance
            || intent.payload.apply_frontier != active.applies.len() as u64
        {
            return Err(StateError::Invalid);
        }
        for (id, baseline) in &active.originals {
            let current = self.values.get(id).ok_or(StateError::Invalid)?;
            if active.owned.contains_key(id) {
                let receipt = active.restores.get(id).ok_or(StateError::Conflict)?;
                if !matches!(&receipt.result, MutationResult::Applied { generation, value } if *generation == current.generation && *value == current.value && *value == baseline.value)
                {
                    return Err(StateError::Conflict);
                }
            } else if current != baseline {
                return Err(StateError::Conflict);
            }
        }
        let inventory = self.inventory(connection, binding)?;
        if intent.payload.originals_sha256 != originals_sha256(&inventory.bindings)? {
            return Err(StateError::Conflict);
        }
        let receipt = ReleaseReceipt {
            session_id: binding.session_id.clone(),
            target_instance: binding.target_instance.clone(),
            apply_frontier: intent.payload.apply_frontier,
            originals_sha256: intent.payload.originals_sha256.clone(),
            payload_sha256: intent.payload_sha256.clone(),
            handoff_frontier: inventory.handoff_frontier,
        };
        receipt.validate_for(intent)?;
        self.records
            .get_mut(&binding.session_id)
            .ok_or(StateError::Unauthorized)?
            .release = Some(receipt.clone());
        self.active = None;
        Ok(receipt)
    }

    pub fn query_release(
        &self,
        binding: &SessionBinding,
        intent: &ReleaseIntent,
    ) -> Result<Option<ReleaseReceipt>, StateError> {
        let record = self.credential(binding)?;
        intent.validate()?;
        if intent.payload.session_id != binding.session_id
            || intent.payload.target_instance != binding.target_instance
        {
            return Err(StateError::Unauthorized);
        }
        match &record.release {
            Some(receipt) => {
                receipt.validate_for(intent)?;
                Ok(Some(receipt.clone()))
            }
            None => Ok(None),
        }
    }
}

fn mutation_receipt(intent: &MutationIntent, result: MutationResult) -> MutationReceipt {
    MutationReceipt {
        session_id: intent.payload.session_id.clone(),
        target_instance: intent.payload.target_instance.clone(),
        id: intent.payload.id.clone(),
        payload_sha256: intent.payload_sha256.clone(),
        result,
    }
}
