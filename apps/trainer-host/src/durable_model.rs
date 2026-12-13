//! Bounded durable-journal data, not filesystem or target-authentication proof.
//!
//! `validate` checks shape and internal consistency only. A parsed receipt is
//! never evidence that a target sent it. The authenticated adapter and journal
//! loader remain responsible for origin, freshness and custody checks.
//!
//! The internal `broker::durable::Journal` backend is consumed by the actual
//! Broker. Its persist operation must finish authenticated publication/flush
//! before success; uncertainty faults execution and leaves the exact unresolved
//! intent. This data module supplies no proof constructor or filesystem backend.

use std::{collections::BTreeSet, fmt};

use serde::{Deserialize, Serialize, de::DeserializeOwned};
use sha2::{Digest, Sha256};

use crate::model::{Binding, Choice, Scalar, ValueSpec, valid_id};

pub const MAX_BINDINGS: usize = 128;
pub const MAX_APPLY_OPERATIONS: u64 = 10_000;
pub const MAX_INTENT_BYTES: usize = 8 * 1024;
pub const MAX_GRANT_BYTES: usize = 32 * 1024;
pub const MAX_CHECKPOINT_BYTES: usize = 512 * 1024;
pub const ENVELOPE_RESERVE: usize = 4096;
pub const APPLY_CHECKPOINT_HEADROOM: u64 = 2 * MAX_BINDINGS as u64 + 8;

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum ModelError {
    Invalid,
    Bounds,
    Mismatch,
}
impl fmt::Display for ModelError {
    fn fmt(&self, output: &mut fmt::Formatter<'_>) -> fmt::Result {
        output.write_str(match self {
            Self::Invalid => "durable_invalid",
            Self::Bounds => "durable_bounds",
            Self::Mismatch => "durable_mismatch",
        })
    }
}
impl std::error::Error for ModelError {}

fn require(condition: bool) -> Result<(), ModelError> {
    if condition {
        Ok(())
    } else {
        Err(ModelError::Invalid)
    }
}
fn equal(condition: bool) -> Result<(), ModelError> {
    if condition {
        Ok(())
    } else {
        Err(ModelError::Mismatch)
    }
}
fn hex(value: &str, length: usize) -> bool {
    value.len() == length
        && value
            .bytes()
            .all(|byte| byte.is_ascii_digit() || (b'a'..=b'f').contains(&byte))
}
fn sequence(value: u64) -> bool {
    (1..=MAX_APPLY_OPERATIONS).contains(&value)
}
fn parse<T: DeserializeOwned>(bytes: &[u8], maximum: usize) -> Result<T, ModelError> {
    if bytes.len() > maximum {
        return Err(ModelError::Bounds);
    }
    serde_json::from_slice(bytes).map_err(|_| ModelError::Invalid)
}
fn digest(domain: &[u8], value: &impl Serialize) -> Result<String, ModelError> {
    let bytes = serde_json::to_vec(value).map_err(|_| ModelError::Invalid)?;
    let mut hash = Sha256::new();
    hash.update(domain);
    hash.update(bytes);
    Ok(format!("{:x}", hash.finalize()))
}
fn bounded(value: &impl Serialize, maximum: usize) -> Result<(), ModelError> {
    if serde_json::to_vec(value)
        .map_err(|_| ModelError::Invalid)?
        .len()
        <= maximum
    {
        Ok(())
    } else {
        Err(ModelError::Bounds)
    }
}

/// Numeric bytes are the exact big-endian `f64::to_bits` hexadecimal value.
#[derive(Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(tag = "kind", rename_all = "snake_case", deny_unknown_fields)]
pub enum ExactScalar {
    Number { bits: String },
    Bool { value: bool },
    String { value: String },
}
impl ExactScalar {
    pub fn validate(&self) -> Result<(), ModelError> {
        match self {
            Self::Number { bits } => {
                number(bits, 1e6)?;
                Ok(())
            }
            Self::Bool { .. } => Ok(()),
            Self::String { value } => require(
                value.len() <= 1024
                    && value.chars().take(257).count() <= 256
                    && !value.chars().any(char::is_control),
            ),
        }
    }
    pub fn from_scalar(value: &Scalar) -> Result<Self, ModelError> {
        let exact = match value {
            Scalar::Number(value) => Self::Number {
                bits: format!("{:016x}", value.to_bits()),
            },
            Scalar::Bool(value) => Self::Bool { value: *value },
            Scalar::String(value) => Self::String {
                value: value.clone(),
            },
        };
        exact.validate()?;
        Ok(exact)
    }
    pub fn to_scalar(&self) -> Result<Scalar, ModelError> {
        self.validate()?;
        Ok(match self {
            Self::Number { bits } => Scalar::Number(number(bits, 1e6)?),
            Self::Bool { value } => Scalar::Bool(*value),
            Self::String { value } => Scalar::String(value.clone()),
        })
    }
}
fn number(bits: &str, maximum: f64) -> Result<f64, ModelError> {
    require(hex(bits, 16))?;
    let value = f64::from_bits(u64::from_str_radix(bits, 16).map_err(|_| ModelError::Invalid)?);
    require(value.is_finite() && value.abs() <= maximum)?;
    Ok(value)
}

#[derive(Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct SessionBinding {
    pub session_id: String,
    pub target_instance: String,
    pub capability: String,
}
impl SessionBinding {
    pub fn validate(&self) -> Result<(), ModelError> {
        require(
            hex(&self.session_id, 32)
                && hex(&self.target_instance, 64)
                && hex(&self.capability, 64),
        )
    }
}

#[derive(Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct VersionedValue {
    pub generation: u64,
    pub value: ExactScalar,
}
impl VersionedValue {
    pub fn validate(&self) -> Result<(), ModelError> {
        self.value.validate()
    }
}

#[derive(Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct Observation {
    pub binding: String,
    pub generation: u64,
    pub value: ExactScalar,
}
impl Observation {
    pub fn validate(&self) -> Result<(), ModelError> {
        require(valid_id(&self.binding))?;
        self.value.validate()
    }
}

/// Restore never consumes the Apply frontier or allocates another retry slot.
#[derive(Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(tag = "kind", rename_all = "snake_case", deny_unknown_fields)]
pub enum MutationId {
    Apply {
        sequence: u64,
    },
    Restore {
        binding: String,
        last_owned_apply_seq: u64,
    },
}
impl MutationId {
    pub fn validate(&self) -> Result<(), ModelError> {
        require(match self {
            Self::Apply { sequence: value } => sequence(*value),
            Self::Restore {
                binding,
                last_owned_apply_seq,
            } => valid_id(binding) && sequence(*last_owned_apply_seq),
        })
    }
    pub fn apply_sequence(&self) -> Option<u64> {
        match self {
            Self::Apply { sequence } => Some(*sequence),
            Self::Restore { .. } => None,
        }
    }
}

/// Epoch intentionally belongs to the transport envelope, not this digest.
/// An identical Restore payload remains identical after authenticated handoff.
#[derive(Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct MutationPayload {
    pub session_id: String,
    pub target_instance: String,
    pub id: MutationId,
    pub binding: String,
    pub expected: VersionedValue,
    pub desired: ExactScalar,
}
impl MutationPayload {
    pub fn validate(&self) -> Result<(), ModelError> {
        require(
            hex(&self.session_id, 32) && hex(&self.target_instance, 64) && valid_id(&self.binding),
        )?;
        self.id.validate()?;
        self.expected.validate()?;
        self.desired.validate()?;
        match &self.id {
            MutationId::Apply { .. } => require(self.expected.generation <= u64::MAX - 2),
            MutationId::Restore { binding, .. } => {
                require(binding == &self.binding && self.expected.generation < u64::MAX)
            }
        }
    }
}

#[derive(Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct MutationIntent {
    pub payload: MutationPayload,
    pub payload_sha256: String,
}
impl MutationIntent {
    pub fn new(payload: MutationPayload) -> Result<Self, ModelError> {
        payload.validate()?;
        let payload_sha256 = digest(b"Tweakloom/durable/mutation/v1\0", &payload)?;
        let result = Self {
            payload,
            payload_sha256,
        };
        bounded(&result, MAX_INTENT_BYTES)?;
        Ok(result)
    }
    pub fn validate(&self) -> Result<(), ModelError> {
        self.payload.validate()?;
        require(hex(&self.payload_sha256, 64))?;
        equal(self.payload_sha256 == digest(b"Tweakloom/durable/mutation/v1\0", &self.payload)?)?;
        bounded(self, MAX_INTENT_BYTES)
    }
    pub fn parse_json(bytes: &[u8]) -> Result<Self, ModelError> {
        let value: Self = parse(bytes, MAX_INTENT_BYTES)?;
        value.validate()?;
        Ok(value)
    }
}

#[derive(Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(tag = "status", rename_all = "snake_case", deny_unknown_fields)]
pub enum MutationResult {
    Applied { generation: u64, value: ExactScalar },
    NotApplied {},
}

/// Untrusted receipt data. Structural validation does not authenticate a target.
#[derive(Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct MutationReceipt {
    pub session_id: String,
    pub target_instance: String,
    pub id: MutationId,
    pub payload_sha256: String,
    pub result: MutationResult,
}
impl MutationReceipt {
    pub fn validate(&self) -> Result<(), ModelError> {
        require(
            hex(&self.session_id, 32)
                && hex(&self.target_instance, 64)
                && hex(&self.payload_sha256, 64),
        )?;
        self.id.validate()?;
        if let MutationResult::Applied { generation, value } = &self.result {
            require(*generation > 0)?;
            value.validate()?;
        }
        bounded(self, MAX_INTENT_BYTES)
    }
    pub fn validate_for(&self, intent: &MutationIntent) -> Result<(), ModelError> {
        self.validate()?;
        intent.validate()?;
        equal(
            self.session_id == intent.payload.session_id
                && self.target_instance == intent.payload.target_instance
                && self.id == intent.payload.id
                && self.payload_sha256 == intent.payload_sha256,
        )?;
        if let MutationResult::Applied { generation, value } = &self.result {
            equal(
                Some(*generation) == intent.payload.expected.generation.checked_add(1)
                    && value == &intent.payload.desired,
            )?;
        }
        Ok(())
    }
    pub fn parse_json(bytes: &[u8]) -> Result<Self, ModelError> {
        let value: Self = parse(bytes, MAX_INTENT_BYTES)?;
        value.validate()?;
        Ok(value)
    }
}

/// Resource admission checks only; the target atomically reserves the real slot.
#[derive(Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct Capacity {
    pub apply_frontier: u64,
    pub cleanup: bool,
    pub reserved_restore_bindings: Vec<String>,
}
impl Capacity {
    pub fn validate(&self) -> Result<(), ModelError> {
        let mut seen = BTreeSet::new();
        require(
            self.apply_frontier <= MAX_APPLY_OPERATIONS
                && self.reserved_restore_bindings.len() <= MAX_BINDINGS
                && self
                    .reserved_restore_bindings
                    .iter()
                    .all(|binding| valid_id(binding) && seen.insert(binding)),
        )
    }
    pub fn can_apply(&self, binding: &str, generation: u64) -> Result<(), ModelError> {
        self.validate()?;
        require(
            !self.cleanup
                && self.apply_frontier < MAX_APPLY_OPERATIONS
                && valid_id(binding)
                && generation <= u64::MAX - 2
                && (self
                    .reserved_restore_bindings
                    .iter()
                    .any(|reserved| reserved == binding)
                    || self.reserved_restore_bindings.len() < MAX_BINDINGS),
        )
    }
    pub fn can_restore(&self, binding: &str, generation: u64) -> Result<(), ModelError> {
        self.validate()?;
        require(
            self.cleanup
                && generation < u64::MAX
                && self
                    .reserved_restore_bindings
                    .iter()
                    .any(|reserved| reserved == binding),
        )
    }
}

#[derive(Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct ProcessIdentity {
    pub pid: u32,
    pub created: u64,
}
impl ProcessIdentity {
    pub fn validate(&self) -> Result<(), ModelError> {
        require(self.pid > 0 && self.created > 0)
    }
}

#[derive(Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct HandoffPayload {
    pub session_id: String,
    pub target_instance: String,
    pub sequence: u64,
    pub from_epoch: u64,
    pub new_owner: ProcessIdentity,
    pub nonce: String,
}
impl HandoffPayload {
    pub fn validate(&self) -> Result<(), ModelError> {
        require(
            hex(&self.session_id, 32)
                && hex(&self.target_instance, 64)
                && self.sequence > 0
                && self.from_epoch > 0
                && self.from_epoch < u64::MAX
                && hex(&self.nonce, 64),
        )?;
        self.new_owner.validate()
    }
}
#[derive(Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct HandoffIntent {
    pub payload: HandoffPayload,
    pub payload_sha256: String,
}
impl HandoffIntent {
    pub fn new(payload: HandoffPayload) -> Result<Self, ModelError> {
        payload.validate()?;
        Ok(Self {
            payload_sha256: digest(b"Tweakloom/durable/handoff/v1\0", &payload)?,
            payload,
        })
    }
    pub fn validate(&self) -> Result<(), ModelError> {
        self.payload.validate()?;
        equal(self.payload_sha256 == digest(b"Tweakloom/durable/handoff/v1\0", &self.payload)?)?;
        bounded(self, MAX_INTENT_BYTES)
    }
    pub fn parse_json(bytes: &[u8]) -> Result<Self, ModelError> {
        let result: Self = parse(bytes, MAX_INTENT_BYTES)?;
        result.validate()?;
        Ok(result)
    }
}
#[derive(Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct HandoffReceipt {
    pub session_id: String,
    pub target_instance: String,
    pub sequence: u64,
    pub payload_sha256: String,
    pub from_epoch: u64,
    pub to_epoch: u64,
    pub new_owner: ProcessIdentity,
}
impl HandoffReceipt {
    pub fn validate(&self) -> Result<(), ModelError> {
        require(
            hex(&self.session_id, 32)
                && hex(&self.target_instance, 64)
                && self.sequence > 0
                && hex(&self.payload_sha256, 64)
                && self.from_epoch > 0
                && self.from_epoch.checked_add(1) == Some(self.to_epoch),
        )?;
        self.new_owner.validate()
    }
    pub fn validate_for(&self, intent: &HandoffIntent) -> Result<(), ModelError> {
        self.validate()?;
        intent.validate()?;
        equal(
            self.session_id == intent.payload.session_id
                && self.target_instance == intent.payload.target_instance
                && self.sequence == intent.payload.sequence
                && self.payload_sha256 == intent.payload_sha256
                && self.from_epoch == intent.payload.from_epoch
                && self.new_owner == intent.payload.new_owner,
        )
    }
}

/// The reservation is nonexclusive and effect-free. Only the authenticated
/// target may finalize this exact, already-persisted intent into a custody grant.
#[derive(Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct GrantPayload {
    pub binding: SessionBinding,
    pub bindings: Vec<String>,
    pub schemas_sha256: String,
    pub owner: ProcessIdentity,
    pub reservation_nonce: String,
}
impl GrantPayload {
    pub fn validate(&self) -> Result<(), ModelError> {
        self.binding.validate()?;
        self.owner.validate()?;
        require(hex(&self.reservation_nonce, 64) && hex(&self.schemas_sha256, 64))?;
        unique(&self.bindings, false)
    }
}
#[derive(Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct GrantIntent {
    pub payload: GrantPayload,
    pub payload_sha256: String,
}
impl GrantIntent {
    pub fn new(payload: GrantPayload) -> Result<Self, ModelError> {
        payload.validate()?;
        let result = Self {
            payload_sha256: digest(b"Tweakloom/durable/grant/v1\0", &payload)?,
            payload,
        };
        bounded(&result, MAX_GRANT_BYTES)?;
        Ok(result)
    }
    pub fn validate(&self) -> Result<(), ModelError> {
        self.payload.validate()?;
        equal(self.payload_sha256 == digest(b"Tweakloom/durable/grant/v1\0", &self.payload)?)?;
        bounded(self, MAX_GRANT_BYTES)
    }
    pub fn parse_json(bytes: &[u8]) -> Result<Self, ModelError> {
        let result: Self = parse(bytes, MAX_GRANT_BYTES)?;
        result.validate()?;
        Ok(result)
    }
}

#[derive(Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(tag = "status", rename_all = "snake_case", deny_unknown_fields)]
pub enum GrantOutcome {
    Granted { epoch: u64 },
    CancelledNeverGranted {},
    Unknown {},
}
#[derive(Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct GrantReceipt {
    pub session_id: String,
    pub target_instance: String,
    pub payload_sha256: String,
    pub outcome: GrantOutcome,
    pub originals: Vec<Observation>,
}
impl GrantReceipt {
    pub fn validate_for(&self, intent: &GrantIntent) -> Result<(), ModelError> {
        intent.validate()?;
        equal(
            self.session_id == intent.payload.binding.session_id
                && self.target_instance == intent.payload.binding.target_instance
                && self.payload_sha256 == intent.payload_sha256,
        )?;
        if let GrantOutcome::Granted { epoch } = self.outcome {
            require(epoch == 1 && self.originals.len() == intent.payload.bindings.len())?;
            let mut seen = BTreeSet::new();
            for original in &self.originals {
                original.validate()?;
                require(
                    seen.insert(original.binding.as_str())
                        && intent.payload.bindings.contains(&original.binding),
                )?;
            }
        } else {
            require(self.originals.is_empty())?;
        }
        bounded(self, MAX_CHECKPOINT_BYTES)
    }
}

fn unique(bindings: &[String], allow_empty: bool) -> Result<(), ModelError> {
    let mut seen = BTreeSet::new();
    require(
        (allow_empty || !bindings.is_empty())
            && bindings.len() <= MAX_BINDINGS
            && bindings
                .iter()
                .all(|binding| valid_id(binding) && seen.insert(binding)),
    )
}

/// Cleanup-only schema: display labels are not required to validate a baseline.
/// All schema numbers also use exact bits, including defaults and slider steps.
#[derive(Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(tag = "kind", rename_all = "snake_case", deny_unknown_fields)]
pub enum ExactValueSpec {
    Toggle {
        default: bool,
    },
    Number {
        default_bits: String,
        min_bits: String,
        max_bits: String,
        step_bits: String,
    },
    Slider {
        default_bits: String,
        min_bits: String,
        max_bits: String,
        step_bits: String,
    },
    Select {
        default: String,
        options: Vec<String>,
    },
    Text {
        default: String,
        max_length: usize,
    },
}
impl ExactValueSpec {
    fn spec(&self) -> Result<ValueSpec, ModelError> {
        let values = match self {
            Self::Toggle { default } => ValueSpec::Toggle { default: *default },
            Self::Number {
                default_bits,
                min_bits,
                max_bits,
                step_bits,
            } => ValueSpec::Number {
                default: number(default_bits, 1e6)?,
                min: number(min_bits, 1e6)?,
                max: number(max_bits, 1e6)?,
                step: number(step_bits, 2e6)?,
            },
            Self::Slider {
                default_bits,
                min_bits,
                max_bits,
                step_bits,
            } => ValueSpec::Slider {
                default: number(default_bits, 1e6)?,
                min: number(min_bits, 1e6)?,
                max: number(max_bits, 1e6)?,
                step: number(step_bits, 2e6)?,
            },
            Self::Select { default, options } => {
                require(options.len() <= 64)?;
                ValueSpec::Select {
                    default: default.clone(),
                    options: options
                        .iter()
                        .map(|value| Choice {
                            value: value.clone(),
                            label: value.clone(),
                        })
                        .collect(),
                }
            }
            Self::Text {
                default,
                max_length,
            } => {
                require(default.len() <= 1024)?;
                ValueSpec::Text {
                    default: default.clone(),
                    max_length: *max_length,
                }
            }
        };
        require(values.accepts(&values.default_value()))?;
        Ok(values)
    }
    pub fn validate(&self) -> Result<(), ModelError> {
        self.spec().map(|_| ())
    }
    pub fn accepts(&self, value: &ExactScalar) -> Result<bool, ModelError> {
        Ok(self.spec()?.accepts(&value.to_scalar()?))
    }
}
#[derive(Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct BindingSchema {
    pub id: String,
    pub value: ExactValueSpec,
}
impl BindingSchema {
    pub fn validate(&self) -> Result<(), ModelError> {
        require(valid_id(&self.id))?;
        self.value.validate()
    }
    pub fn from_binding(binding: &Binding) -> Result<Self, ModelError> {
        require(valid_id(&binding.id) && binding.value.accepts(&binding.value.default_value()))?;
        let bits = |value: f64| format!("{:016x}", value.to_bits());
        let value = match &binding.value {
            ValueSpec::Toggle { default } => ExactValueSpec::Toggle { default: *default },
            ValueSpec::Number {
                default,
                min,
                max,
                step,
            } => ExactValueSpec::Number {
                default_bits: bits(*default),
                min_bits: bits(*min),
                max_bits: bits(*max),
                step_bits: bits(*step),
            },
            ValueSpec::Slider {
                default,
                min,
                max,
                step,
            } => ExactValueSpec::Slider {
                default_bits: bits(*default),
                min_bits: bits(*min),
                max_bits: bits(*max),
                step_bits: bits(*step),
            },
            ValueSpec::Select { default, options } => ExactValueSpec::Select {
                default: default.clone(),
                options: options.iter().map(|choice| choice.value.clone()).collect(),
            },
            ValueSpec::Text {
                default,
                max_length,
            } => ExactValueSpec::Text {
                default: default.clone(),
                max_length: *max_length,
            },
        };
        let result = Self {
            id: binding.id.clone(),
            value,
        };
        result.validate()?;
        Ok(result)
    }
}

pub fn schemas_sha256(schemas: &[BindingSchema]) -> Result<String, ModelError> {
    require(!schemas.is_empty() && schemas.len() <= MAX_BINDINGS)?;
    let mut seen = BTreeSet::new();
    for schema in schemas {
        schema.validate()?;
        require(seen.insert(schema.id.as_str()))?;
    }
    // Binding order has no custody meaning; canonicalize it before hashing.
    let mut ordered: Vec<&BindingSchema> = schemas.iter().collect();
    ordered.sort_by(|left, right| left.id.cmp(&right.id));
    digest(b"Tweakloom/durable/schemas/v1\0", &ordered)
}

/// Compact settled Apply data. The full authenticated receipt is checked before
/// its fields enter a journal; a DTO with these fields is not an authority proof.
#[derive(Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct OwnedReceipt {
    pub apply_sequence: u64,
    pub payload_sha256: String,
    pub generation: u64,
    pub value: ExactScalar,
}
impl OwnedReceipt {
    pub fn validate(&self) -> Result<(), ModelError> {
        require(
            sequence(self.apply_sequence)
                && hex(&self.payload_sha256, 64)
                && self.generation > 0
                && self.generation < u64::MAX,
        )?;
        self.value.validate()
    }
}
#[derive(Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct Obligation {
    pub binding: String,
    pub baseline: VersionedValue,
    pub last_owned: Option<OwnedReceipt>,
}

#[derive(Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(tag = "kind", rename_all = "snake_case", deny_unknown_fields)]
pub enum PendingIntent {
    Grant { intent: GrantIntent },
    Mutation { intent: MutationIntent },
    Release { intent: ReleaseIntent },
}

#[derive(Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct ReleasePayload {
    pub session_id: String,
    pub target_instance: String,
    pub apply_frontier: u64,
    pub originals_sha256: String,
}
impl ReleasePayload {
    pub fn validate(&self) -> Result<(), ModelError> {
        require(
            hex(&self.session_id, 32)
                && hex(&self.target_instance, 64)
                && self.apply_frontier <= MAX_APPLY_OPERATIONS
                && hex(&self.originals_sha256, 64),
        )
    }
}
#[derive(Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct ReleaseIntent {
    pub payload: ReleasePayload,
    pub payload_sha256: String,
}
impl ReleaseIntent {
    pub fn new(payload: ReleasePayload) -> Result<Self, ModelError> {
        payload.validate()?;
        Ok(Self {
            payload_sha256: digest(b"Tweakloom/durable/release/v1\0", &payload)?,
            payload,
        })
    }
    pub fn validate(&self) -> Result<(), ModelError> {
        self.payload.validate()?;
        equal(self.payload_sha256 == digest(b"Tweakloom/durable/release/v1\0", &self.payload)?)
    }
}
#[derive(Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct ReleaseReceipt {
    pub session_id: String,
    pub target_instance: String,
    pub apply_frontier: u64,
    pub originals_sha256: String,
    pub payload_sha256: String,
    pub handoff_frontier: u64,
}
impl ReleaseReceipt {
    pub fn validate_for(&self, intent: &ReleaseIntent) -> Result<(), ModelError> {
        intent.validate()?;
        equal(
            self.session_id == intent.payload.session_id
                && self.target_instance == intent.payload.target_instance
                && self.apply_frontier == intent.payload.apply_frontier
                && self.originals_sha256 == intent.payload.originals_sha256
                && self.payload_sha256 == intent.payload_sha256,
        )?;
        require(self.handoff_frontier < u64::MAX)
    }
}
#[derive(Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct Released {
    pub intent: ReleaseIntent,
    pub receipt: ReleaseReceipt,
}

pub fn originals_sha256(originals: &[Observation]) -> Result<String, ModelError> {
    require(!originals.is_empty() && originals.len() <= MAX_BINDINGS)?;
    let mut seen = BTreeSet::new();
    for entry in originals {
        entry.validate()?;
        require(seen.insert(entry.binding.as_str()))?;
    }
    let mut ordered: Vec<&Observation> = originals.iter().collect();
    ordered.sort_by(|left, right| left.binding.cmp(&right.binding));
    digest(b"Tweakloom/durable/originals/v1\0", &ordered)
}

/// Exact metadata stays inside the authenticated record. It is deliberately not
/// a recovered Broker or a cleanup proof and cannot resume execution itself.
#[derive(Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct Checkpoint {
    pub schema_version: u32,
    pub binding: SessionBinding,
    pub checkpoint_sequence: u64,
    pub epoch: u64,
    pub handoff_frontier: u64,
    pub apply_frontier: u64,
    pub cleanup: bool,
    pub grant_outcome: GrantOutcome,
    pub grant_sha256: String,
    pub schemas: Vec<BindingSchema>,
    pub reserved_restore_bindings: Vec<String>,
    pub obligations: Vec<Obligation>,
    pub originals: Vec<Observation>,
    pub restore_receipts: Vec<MutationReceipt>,
    pub pending: Option<PendingIntent>,
    pub pending_handoff: Option<HandoffIntent>,
    pub released: Option<Released>,
}
impl Checkpoint {
    pub fn validate(&self) -> Result<(), ModelError> {
        require(
            self.schema_version == 1
                && self.checkpoint_sequence > 0
                && self.epoch > 0
                && self.handoff_frontier.checked_add(1) == Some(self.epoch)
                && hex(&self.grant_sha256, 64)
                && !self.schemas.is_empty()
                && self.schemas.len() <= MAX_BINDINGS
                && self.obligations.len() + self.originals.len() <= MAX_BINDINGS
                && self.restore_receipts.len() <= MAX_BINDINGS,
        )?;
        self.binding.validate()?;
        let capacity = Capacity {
            apply_frontier: self.apply_frontier,
            cleanup: self.cleanup,
            reserved_restore_bindings: self.reserved_restore_bindings.clone(),
        };
        capacity.validate()?;
        let mut schema_ids = BTreeSet::new();
        for schema in &self.schemas {
            schema.validate()?;
            require(schema_ids.insert(schema.id.as_str()))?;
        }
        require(
            self.reserved_restore_bindings
                .iter()
                .all(|id| schema_ids.contains(id.as_str())),
        )?;
        let mut seen = BTreeSet::new();
        let mut apply_ids = BTreeSet::new();
        for obligation in &self.obligations {
            require(
                seen.insert(obligation.binding.as_str())
                    && self.reserved_restore_bindings.contains(&obligation.binding),
            )?;
            let schema = self
                .schemas
                .iter()
                .find(|schema| schema.id == obligation.binding)
                .ok_or(ModelError::Invalid)?;
            obligation.baseline.validate()?;
            require(schema.value.accepts(&obligation.baseline.value)?)?;
            if let Some(owned) = &obligation.last_owned {
                owned.validate()?;
                require(
                    owned.apply_sequence <= self.apply_frontier
                        && owned.generation > obligation.baseline.generation
                        && apply_ids.insert(owned.apply_sequence)
                        && schema.value.accepts(&owned.value)?,
                )?;
            }
        }
        for original in &self.originals {
            original.validate()?;
            require(seen.insert(original.binding.as_str()))?;
            let schema = self
                .schemas
                .iter()
                .find(|schema| schema.id == original.binding)
                .ok_or(ModelError::Invalid)?;
            require(schema.value.accepts(&original.value)?)?;
        }
        if matches!(self.grant_outcome, GrantOutcome::Granted { epoch: 1 }) {
            require(seen == schema_ids)?;
        }
        let mut restore_bindings = BTreeSet::new();
        for receipt in &self.restore_receipts {
            receipt.validate()?;
            let MutationId::Restore {
                binding,
                last_owned_apply_seq,
            } = &receipt.id
            else {
                return Err(ModelError::Invalid);
            };
            require(
                self.cleanup
                    && restore_bindings.insert(binding.as_str())
                    && *last_owned_apply_seq <= self.apply_frontier
                    && receipt.session_id == self.binding.session_id
                    && receipt.target_instance == self.binding.target_instance,
            )?;
            match &receipt.result {
                MutationResult::Applied { generation, value } => {
                    let original = self
                        .originals
                        .iter()
                        .find(|entry| &entry.binding == binding)
                        .ok_or(ModelError::Invalid)?;
                    require(
                        *generation == original.generation
                            && value == &original.value
                            && apply_ids.insert(*last_owned_apply_seq),
                    )?;
                }
                MutationResult::NotApplied {} => {
                    let obligation = self
                        .obligations
                        .iter()
                        .find(|entry| &entry.binding == binding)
                        .ok_or(ModelError::Invalid)?;
                    let request = restore_intent(&self.binding, obligation)?;
                    receipt.validate_for(&request)?;
                }
            }
        }
        match &self.pending {
            Some(PendingIntent::Grant { intent }) => {
                intent.validate()?;
                require(
                    matches!(self.grant_outcome, GrantOutcome::Unknown {})
                        && self.apply_frontier == 0
                        && self.handoff_frontier == 0
                        && self.epoch == 1
                        && self.obligations.is_empty()
                        && self.originals.is_empty()
                        && self.restore_receipts.is_empty()
                        && intent.payload.binding == self.binding
                        && intent.payload_sha256 == self.grant_sha256
                        && intent.payload.schemas_sha256 == schemas_sha256(&self.schemas)?
                        && intent
                            .payload
                            .bindings
                            .iter()
                            .map(String::as_str)
                            .collect::<BTreeSet<_>>()
                            == schema_ids,
                )?;
            }
            Some(PendingIntent::Mutation { intent }) => self.validate_mutation(intent)?,
            Some(PendingIntent::Release { intent }) => self.validate_release(intent)?,
            None => match self.grant_outcome {
                GrantOutcome::Granted { epoch: 1 } => {}
                GrantOutcome::CancelledNeverGranted {} => require(
                    self.cleanup
                        && self.apply_frontier == 0
                        && self.handoff_frontier == 0
                        && self.obligations.is_empty()
                        && self.originals.is_empty()
                        && self.restore_receipts.is_empty()
                        && self.reserved_restore_bindings.is_empty(),
                )?,
                _ => return Err(ModelError::Invalid),
            },
        }
        if let Some(intent) = &self.pending_handoff {
            intent.validate()?;
            require(
                matches!(self.grant_outcome, GrantOutcome::Granted { epoch: 1 })
                    && self.cleanup
                    && intent.payload.session_id == self.binding.session_id
                    && intent.payload.target_instance == self.binding.target_instance
                    && intent.payload.from_epoch == self.epoch
                    && self.handoff_frontier.checked_add(1) == Some(intent.payload.sequence),
            )?;
        }
        for obligation in &self.obligations {
            if obligation.last_owned.is_none() {
                require(
                    matches!(&self.pending,Some(PendingIntent::Mutation {intent})
                    if intent.payload.binding == obligation.binding && matches!(intent.payload.id,MutationId::Apply {..})),
                )?;
            }
        }
        if let Some(released) = &self.released {
            require(self.pending.is_none() && self.pending_handoff.is_none())?;
            self.validate_release(&released.intent)?;
            released.receipt.validate_for(&released.intent)?;
            require(released.receipt.handoff_frontier <= self.handoff_frontier)?;
        }
        bounded(self, MAX_CHECKPOINT_BYTES)
    }
    fn validate_release(&self, intent: &ReleaseIntent) -> Result<(), ModelError> {
        intent.validate()?;
        require(
            matches!(self.grant_outcome, GrantOutcome::Granted { epoch: 1 })
                && self.cleanup
                && self.obligations.is_empty()
                && intent.payload.session_id == self.binding.session_id
                && intent.payload.target_instance == self.binding.target_instance
                && intent.payload.apply_frontier == self.apply_frontier
                && intent.payload.originals_sha256 == originals_sha256(&self.originals)?,
        )
    }
    fn validate_mutation(&self, intent: &MutationIntent) -> Result<(), ModelError> {
        intent.validate()?;
        require(
            matches!(self.grant_outcome, GrantOutcome::Granted { epoch: 1 })
                && intent.payload.session_id == self.binding.session_id
                && intent.payload.target_instance == self.binding.target_instance,
        )?;
        let obligation = self
            .obligations
            .iter()
            .find(|entry| entry.binding == intent.payload.binding)
            .ok_or(ModelError::Invalid)?;
        let schema = self
            .schemas
            .iter()
            .find(|entry| entry.id == intent.payload.binding)
            .ok_or(ModelError::Invalid)?;
        require(
            schema.value.accepts(&intent.payload.expected.value)?
                && schema.value.accepts(&intent.payload.desired)?,
        )?;
        match &intent.payload.id {
            MutationId::Apply { sequence } => {
                require(self.apply_frontier.checked_add(1) == Some(*sequence))?;
                let expected = obligation
                    .last_owned
                    .as_ref()
                    .map_or(&obligation.baseline.value, |owned| &owned.value);
                let generation = obligation
                    .last_owned
                    .as_ref()
                    .map_or(obligation.baseline.generation, |owned| owned.generation);
                require(
                    expected == &intent.payload.expected.value
                        && generation == intent.payload.expected.generation,
                )
            }
            MutationId::Restore {
                last_owned_apply_seq,
                ..
            } => {
                let owned = obligation.last_owned.as_ref().ok_or(ModelError::Invalid)?;
                require(
                    self.cleanup
                        && *last_owned_apply_seq == owned.apply_sequence
                        && intent.payload.expected.generation == owned.generation
                        && intent.payload.expected.value == owned.value
                        && intent.payload.desired == obligation.baseline.value,
                )
            }
        }
    }
    pub fn parse_json(bytes: &[u8]) -> Result<Self, ModelError> {
        let result: Self = parse(bytes, MAX_CHECKPOINT_BYTES)?;
        result.validate()?;
        Ok(result)
    }
    pub fn canonical_sha256(&self) -> Result<String, ModelError> {
        self.validate()?;
        digest(b"Tweakloom/durable/checkpoint/v1\0", self)
    }
    /// Return only an intent checkpoint after checking the larger possible
    /// settlement/cleanup encodings. This reserves bytes, not target authority,
    /// disk space, a target operation, or a successful receipt.
    pub fn admit_apply(&self, intent: MutationIntent) -> Result<Self, ModelError> {
        self.validate()?;
        intent.validate()?;
        require(
            self.pending.is_none() && self.pending_handoff.is_none() && self.released.is_none(),
        )?;
        if self
            .checkpoint_sequence
            .checked_add(APPLY_CHECKPOINT_HEADROOM)
            .is_none()
            || self.epoch == u64::MAX
        {
            return Err(ModelError::Bounds);
        }
        let apply_sequence = intent
            .payload
            .id
            .apply_sequence()
            .ok_or(ModelError::Invalid)?;
        require(self.apply_frontier.checked_add(1) == Some(apply_sequence))?;
        let capacity = Capacity {
            apply_frontier: self.apply_frontier,
            cleanup: self.cleanup,
            reserved_restore_bindings: self.reserved_restore_bindings.clone(),
        };
        capacity.can_apply(&intent.payload.binding, intent.payload.expected.generation)?;
        let mut pending = self.clone();
        pending.checkpoint_sequence = pending
            .checkpoint_sequence
            .checked_add(1)
            .ok_or(ModelError::Bounds)?;
        if !pending
            .obligations
            .iter()
            .any(|entry| entry.binding == intent.payload.binding)
        {
            let index = pending
                .originals
                .iter()
                .position(|entry| entry.binding == intent.payload.binding)
                .ok_or(ModelError::Invalid)?;
            let original = pending.originals.remove(index);
            pending.obligations.push(Obligation {
                binding: original.binding,
                baseline: VersionedValue {
                    generation: original.generation,
                    value: original.value,
                },
                last_owned: None,
            });
        }
        if !pending
            .reserved_restore_bindings
            .contains(&intent.payload.binding)
        {
            pending
                .reserved_restore_bindings
                .push(intent.payload.binding.clone());
        }
        pending.pending = Some(PendingIntent::Mutation {
            intent: intent.clone(),
        });
        pending.validate()?;
        pending.validate_admission_capacity()?;
        Ok(pending)
    }
    /// Storage repeats this check for an execution PendingApply before any
    /// publication. Preserved Apply intents in cleanup are not re-admitted.
    pub fn validate_admission_capacity(&self) -> Result<(), ModelError> {
        self.validate()?;
        require(!self.cleanup && self.pending_handoff.is_none() && self.released.is_none())?;
        let Some(PendingIntent::Mutation { intent }) = &self.pending else {
            return Err(ModelError::Invalid);
        };
        let intent = intent.clone();
        let apply_sequence = intent
            .payload
            .id
            .apply_sequence()
            .ok_or(ModelError::Invalid)?;
        if self
            .checkpoint_sequence
            .checked_add(APPLY_CHECKPOINT_HEADROOM - 1)
            .is_none()
            || self.epoch == u64::MAX
        {
            return Err(ModelError::Bounds);
        }
        let pending = self;
        bounded(&pending, MAX_CHECKPOINT_BYTES - ENVELOPE_RESERVE)?;
        let mut recovering = pending.clone();
        recovering.cleanup = true;
        recovering.checkpoint_sequence = u64::MAX;
        recovering.epoch = u64::MAX - 1;
        recovering.handoff_frontier = u64::MAX - 2;
        recovering.pending_handoff = Some(capacity_handoff(&recovering)?);
        recovering.validate()?;
        bounded(&recovering, MAX_CHECKPOINT_BYTES - ENVELOPE_RESERVE)?;
        // These are upper-bound encoding previews, never target receipts or a
        // returned settled state. A real adapter result is still indispensable.
        let mut settled = pending.clone();
        settled.pending = None;
        settled.apply_frontier = apply_sequence;
        let entry = settled
            .obligations
            .iter_mut()
            .find(|entry| entry.binding == intent.payload.binding)
            .ok_or(ModelError::Invalid)?;
        entry.last_owned = Some(OwnedReceipt {
            apply_sequence,
            payload_sha256: intent.payload_sha256,
            generation: intent
                .payload
                .expected
                .generation
                .checked_add(1)
                .ok_or(ModelError::Bounds)?,
            value: intent.payload.desired,
        });
        settled.validate()?;
        settled.cleanup_capacity()?;
        Ok(())
    }
    fn cleanup_capacity(&self) -> Result<(), ModelError> {
        let mut closing = self.clone();
        closing.cleanup = true;
        closing.checkpoint_sequence = u64::MAX;
        closing.epoch = u64::MAX - 1;
        closing.handoff_frontier = u64::MAX - 2;
        closing.pending_handoff = Some(capacity_handoff(&closing)?);
        closing.validate()?;
        bounded(&closing, MAX_CHECKPOINT_BYTES - ENVELOPE_RESERVE)?;
        let mut largest_restore = None;
        let mut largest_bytes = 0;
        for entry in &closing.obligations {
            let restore = restore_intent(&closing.binding, entry)?;
            let size = serde_json::to_vec(&restore)
                .map_err(|_| ModelError::Invalid)?
                .len();
            if size > largest_bytes {
                largest_bytes = size;
                largest_restore = Some(restore);
            }
        }
        if let Some(intent) = largest_restore {
            let mut preview = closing.clone();
            preview.pending = Some(PendingIntent::Mutation { intent });
            preview.validate()?;
            bounded(&preview, MAX_CHECKPOINT_BYTES - ENVELOPE_RESERVE)?;
        }
        for entry in closing.obligations.drain(..) {
            let request = restore_intent(&closing.binding, &entry)?;
            let generation = request
                .payload
                .expected
                .generation
                .checked_add(1)
                .ok_or(ModelError::Bounds)?;
            closing.restore_receipts.push(MutationReceipt {
                session_id: closing.binding.session_id.clone(),
                target_instance: closing.binding.target_instance.clone(),
                id: request.payload.id,
                payload_sha256: request.payload_sha256,
                result: MutationResult::Applied {
                    generation,
                    value: entry.baseline.value.clone(),
                },
            });
            closing.originals.push(Observation {
                binding: entry.binding,
                generation,
                value: entry.baseline.value,
            });
        }
        let intent = ReleaseIntent::new(ReleasePayload {
            session_id: closing.binding.session_id.clone(),
            target_instance: closing.binding.target_instance.clone(),
            apply_frontier: closing.apply_frontier,
            originals_sha256: originals_sha256(&closing.originals)?,
        })?;
        closing.pending = Some(PendingIntent::Release {
            intent: intent.clone(),
        });
        closing.validate()?;
        bounded(&closing, MAX_CHECKPOINT_BYTES - ENVELOPE_RESERVE)?;
        closing.pending = None;
        closing.pending_handoff = None;
        closing.released = Some(Released {
            receipt: ReleaseReceipt {
                session_id: intent.payload.session_id.clone(),
                target_instance: intent.payload.target_instance.clone(),
                apply_frontier: intent.payload.apply_frontier,
                originals_sha256: intent.payload.originals_sha256.clone(),
                payload_sha256: intent.payload_sha256.clone(),
                handoff_frontier: closing.handoff_frontier,
            },
            intent,
        });
        closing.validate()?;
        bounded(&closing, MAX_CHECKPOINT_BYTES - ENVELOPE_RESERVE)
    }
}

fn capacity_handoff(checkpoint: &Checkpoint) -> Result<HandoffIntent, ModelError> {
    HandoffIntent::new(HandoffPayload {
        session_id: checkpoint.binding.session_id.clone(),
        target_instance: checkpoint.binding.target_instance.clone(),
        sequence: checkpoint.handoff_frontier + 1,
        from_epoch: checkpoint.epoch,
        new_owner: ProcessIdentity {
            pid: u32::MAX,
            created: u64::MAX,
        },
        nonce: "f".repeat(64),
    })
}

fn restore_intent(
    binding: &SessionBinding,
    entry: &Obligation,
) -> Result<MutationIntent, ModelError> {
    let owned = entry.last_owned.as_ref().ok_or(ModelError::Invalid)?;
    MutationIntent::new(MutationPayload {
        session_id: binding.session_id.clone(),
        target_instance: binding.target_instance.clone(),
        id: MutationId::Restore {
            binding: entry.binding.clone(),
            last_owned_apply_seq: owned.apply_sequence,
        },
        binding: entry.binding.clone(),
        expected: VersionedValue {
            generation: owned.generation,
            value: owned.value.clone(),
        },
        desired: entry.baseline.value.clone(),
    })
}

#[derive(Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct Inventory {
    pub session_id: String,
    pub target_instance: String,
    pub epoch: u64,
    pub handoff_frontier: u64,
    pub apply_frontier: u64,
    pub cleanup: bool,
    pub grant_sha256: String,
    pub bindings: Vec<Observation>,
    pub restore_receipts: Vec<MutationReceipt>,
    pub handoff: Option<HandoffReceipt>,
    pub released: Option<ReleaseReceipt>,
}
impl Inventory {
    pub fn validate(&self) -> Result<(), ModelError> {
        require(
            hex(&self.session_id, 32)
                && hex(&self.target_instance, 64)
                && self.epoch > 0
                && self.handoff_frontier.checked_add(1) == Some(self.epoch)
                && self.apply_frontier <= MAX_APPLY_OPERATIONS
                && !self.bindings.is_empty()
                && self.bindings.len() <= MAX_BINDINGS
                && hex(&self.grant_sha256, 64)
                && self.restore_receipts.len() <= MAX_BINDINGS,
        )?;
        let mut seen = BTreeSet::new();
        for entry in &self.bindings {
            entry.validate()?;
            require(seen.insert(entry.binding.as_str()))?;
        }
        let mut restored = BTreeSet::new();
        for receipt in &self.restore_receipts {
            receipt.validate()?;
            let MutationId::Restore {
                binding,
                last_owned_apply_seq,
            } = &receipt.id
            else {
                return Err(ModelError::Invalid);
            };
            require(
                self.cleanup
                    && *last_owned_apply_seq <= self.apply_frontier
                    && restored.insert(binding.as_str())
                    && seen.contains(binding.as_str())
                    && receipt.session_id == self.session_id
                    && receipt.target_instance == self.target_instance,
            )?;
            if let MutationResult::Applied { generation, value } = &receipt.result {
                require(self.bindings.iter().any(|entry| {
                    &entry.binding == binding
                        && entry.generation == *generation
                        && &entry.value == value
                }))?;
            }
        }
        match &self.handoff {
            Some(receipt) => {
                receipt.validate()?;
                require(
                    receipt.session_id == self.session_id
                        && receipt.target_instance == self.target_instance
                        && receipt.sequence == self.handoff_frontier
                        && receipt.to_epoch == self.epoch,
                )?;
            }
            None => require(self.handoff_frontier == 0)?,
        }
        if let Some(released) = &self.released {
            require(
                self.cleanup
                    && released.session_id == self.session_id
                    && released.target_instance == self.target_instance
                    && released.apply_frontier == self.apply_frontier
                    && hex(&released.payload_sha256, 64)
                    && released.originals_sha256 == originals_sha256(&self.bindings)?
                    && released.handoff_frontier <= self.handoff_frontier,
            )?;
        }
        bounded(self, MAX_CHECKPOINT_BYTES)
    }
    pub fn parse_json(bytes: &[u8]) -> Result<Self, ModelError> {
        let result: Self = parse(bytes, MAX_CHECKPOINT_BYTES)?;
        result.validate()?;
        Ok(result)
    }
}
impl Checkpoint {
    /// Compares only structural frontiers after external authentication. This
    /// does not validate custody/receipts or authorize an operation/cleanup.
    pub fn compare_frontiers(&self, inventory: &Inventory) -> Result<(), ModelError> {
        self.validate()?;
        inventory.validate()?;
        equal(
            self.binding.session_id == inventory.session_id
                && self.binding.target_instance == inventory.target_instance
                && self.grant_sha256 == inventory.grant_sha256
                && self.cleanup == inventory.cleanup,
        )?;
        let expected: BTreeSet<_> = self
            .schemas
            .iter()
            .map(|schema| schema.id.as_str())
            .collect();
        equal(
            expected
                == inventory
                    .bindings
                    .iter()
                    .map(|entry| entry.binding.as_str())
                    .collect(),
        )?;
        for entry in &inventory.bindings {
            let schema = self
                .schemas
                .iter()
                .find(|schema| schema.id == entry.binding)
                .ok_or(ModelError::Mismatch)?;
            require(schema.value.accepts(&entry.value)?)?;
            let expected = self
                .originals
                .iter()
                .find(|original| original.binding == entry.binding)
                .map(|original| (original.generation, &original.value))
                .or_else(|| {
                    self.obligations
                        .iter()
                        .find(|obligation| obligation.binding == entry.binding)
                        .map(|obligation| {
                            obligation.last_owned.as_ref().map_or(
                                (obligation.baseline.generation, &obligation.baseline.value),
                                |owned| (owned.generation, &owned.value),
                            )
                        })
                });
            let mut represented = expected.is_some_and(|(generation, value)| {
                generation == entry.generation && value == &entry.value
            });
            if let Some(PendingIntent::Mutation { intent }) = &self.pending
                && intent.payload.binding == entry.binding
            {
                represented |= entry.generation == intent.payload.expected.generation
                    && entry.value == intent.payload.expected.value;
                represented |= intent.payload.expected.generation.checked_add(1)
                    == Some(entry.generation)
                    && entry.value == intent.payload.desired;
            }
            equal(represented)?;
        }
        for receipt in &self.restore_receipts {
            equal(inventory.restore_receipts.contains(receipt))?;
        }
        for receipt in &inventory.restore_receipts {
            if !self.restore_receipts.contains(receipt) {
                let Some(PendingIntent::Mutation { intent }) = &self.pending else {
                    return Err(ModelError::Mismatch);
                };
                require(matches!(intent.payload.id, MutationId::Restore { .. }))?;
                receipt.validate_for(intent)?;
            }
        }
        if let Some(receipt) = &inventory.released {
            let intent = match &self.pending {
                Some(PendingIntent::Release { intent }) => intent,
                _ => &self.released.as_ref().ok_or(ModelError::Mismatch)?.intent,
            };
            receipt.validate_for(intent)?;
            return equal(inventory.apply_frontier == self.apply_frontier);
        }
        if self.released.is_some() {
            return Err(ModelError::Mismatch);
        }
        if let Some(intent) = &self.pending_handoff {
            if inventory.epoch != self.epoch || inventory.handoff_frontier != self.handoff_frontier
            {
                let receipt = inventory.handoff.as_ref().ok_or(ModelError::Mismatch)?;
                receipt.validate_for(intent)?;
                equal(
                    inventory.epoch == receipt.to_epoch
                        && inventory.handoff_frontier == intent.payload.sequence,
                )?;
            }
        } else {
            equal(
                inventory.epoch == self.epoch
                    && inventory.handoff_frontier == self.handoff_frontier,
            )?;
        }
        match &self.pending {
            Some(PendingIntent::Grant { .. }) => Err(ModelError::Mismatch),
            pending => {
                if let Some(PendingIntent::Mutation { intent }) = pending
                    && let MutationId::Apply { sequence } = intent.payload.id
                {
                    return equal(
                        inventory.apply_frontier == self.apply_frontier
                            || inventory.apply_frontier == sequence,
                    );
                }
                equal(inventory.apply_frontier == self.apply_frontier)
            }
        }
    }
}

macro_rules! redacted_debug {
    ($($kind:ty),+ $(,)?) => { $(impl fmt::Debug for $kind {
        fn fmt(&self, output: &mut fmt::Formatter<'_>) -> fmt::Result {
            output.write_str(concat!(stringify!($kind), " { .. }"))
        }
    })+ };
}
redacted_debug!(
    ExactScalar,
    SessionBinding,
    VersionedValue,
    Observation,
    MutationId,
    MutationPayload,
    MutationIntent,
    MutationResult,
    MutationReceipt,
    Capacity,
    ProcessIdentity,
    HandoffPayload,
    HandoffIntent,
    HandoffReceipt,
    GrantPayload,
    GrantIntent,
    GrantOutcome,
    GrantReceipt,
    ExactValueSpec,
    BindingSchema,
    OwnedReceipt,
    Obligation,
    PendingIntent,
    Checkpoint,
    Inventory
);
redacted_debug!(ReleasePayload, ReleaseIntent, ReleaseReceipt, Released);
