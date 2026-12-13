//! Typed, bounded host inputs. Validation establishes no game or access authority.
use std::collections::HashSet;
use std::fmt;

use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};

use crate::HostError;

pub const ABI: &str = "tweakloom-lua54-v1";

#[derive(Clone, PartialEq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct Program {
    pub abi: String,
    pub release_id: String,
    pub source_sha256: String,
    pub source: String,
    pub document: Document,
}

#[derive(Clone, PartialEq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct Document {
    pub schema_version: u32,
    pub controls: Vec<Control>,
    pub bindings: Vec<Binding>,
}

#[derive(Clone, PartialEq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct Control {
    pub id: String,
    pub label: String,
    pub description: String,
    pub required_benefits: Vec<String>,
    pub bindings: Vec<String>,
    pub value: ValueSpec,
}

#[derive(Clone, PartialEq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct Binding {
    pub id: String,
    pub value: ValueSpec,
}

#[derive(Clone, PartialEq, Serialize, Deserialize)]
#[serde(tag = "kind", rename_all = "snake_case", deny_unknown_fields)]
pub enum ValueSpec {
    Toggle {
        default: bool,
    },
    Number {
        default: f64,
        min: f64,
        max: f64,
        step: f64,
    },
    Slider {
        default: f64,
        min: f64,
        max: f64,
        step: f64,
    },
    Select {
        default: String,
        options: Vec<Choice>,
    },
    Text {
        default: String,
        max_length: usize,
    },
}

#[derive(Clone, PartialEq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct Choice {
    pub value: String,
    pub label: String,
}

#[derive(Clone, PartialEq, Serialize, Deserialize)]
#[serde(untagged)]
pub enum Scalar {
    Bool(bool),
    Number(f64),
    String(String),
}

#[derive(Clone, PartialEq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct BindingValue {
    pub binding: String,
    pub value: Scalar,
}

pub type Effect = BindingValue;

#[derive(Clone, PartialEq, Serialize)]
#[serde(tag = "kind", rename_all = "snake_case")]
pub enum Action {
    Start,
    Set { control_id: String, value: Scalar },
    Stop,
}

// Internally tagged unit variants otherwise discard unexpected fields, even
// with deny_unknown_fields. Empty struct wire variants enforce the exact shape.
#[derive(Deserialize)]
#[serde(tag = "kind", rename_all = "snake_case", deny_unknown_fields)]
enum ActionWire {
    Start {},
    Set { control_id: String, value: Scalar },
    Stop {},
}

impl<'de> Deserialize<'de> for Action {
    fn deserialize<D: serde::Deserializer<'de>>(deserializer: D) -> Result<Self, D::Error> {
        Ok(match ActionWire::deserialize(deserializer)? {
            ActionWire::Start {} => Self::Start,
            ActionWire::Set { control_id, value } => Self::Set { control_id, value },
            ActionWire::Stop {} => Self::Stop,
        })
    }
}

// Diagnostics must never accidentally print source, control text or values.
macro_rules! redacted_debug {
    ($($model:ty),+ $(,)?) => {
        $(impl fmt::Debug for $model {
            fn fmt(&self, formatter: &mut fmt::Formatter<'_>) -> fmt::Result {
                formatter.write_str(concat!(stringify!($model), " { .. }"))
            }
        })+
    };
}
redacted_debug!(
    Program,
    Document,
    Control,
    Binding,
    ValueSpec,
    Choice,
    Scalar,
    BindingValue,
    Action
);

pub(crate) fn valid_id(value: &str) -> bool {
    !value.is_empty()
        && value.len() <= 64
        && value.split('-').all(|part| {
            !part.is_empty()
                && part
                    .bytes()
                    .all(|byte| byte.is_ascii_lowercase() || byte.is_ascii_digit())
        })
}

fn hex(value: &str, length: usize) -> bool {
    value.len() == length
        && value
            .bytes()
            .all(|byte| byte.is_ascii_digit() || (b'a'..=b'f').contains(&byte))
}

pub(crate) fn text(value: &str, minimum: usize, maximum: usize, trimmed: bool) -> bool {
    let length = value.chars().take(maximum + 1).count();
    minimum <= length
        && length <= maximum
        && (!trimmed || value.trim() == value)
        && !value.chars().any(char::is_control)
}

fn unique_ids(values: &[String], maximum: usize) -> bool {
    let mut seen = HashSet::new();
    values.len() <= maximum
        && values
            .iter()
            .all(|value| valid_id(value) && seen.insert(value.as_str()))
}

fn number_accepts(value: f64, min: f64, max: f64, step: f64) -> bool {
    if !value.is_finite() || value < min || value > max {
        return false;
    }
    let delta = value - min;
    let nearest = (delta / step).round();
    let tolerance = 1e-10_f64.max(step * 1e-9);
    (delta - nearest * step).abs() <= tolerance
}

impl ValueSpec {
    pub(crate) fn valid(&self) -> bool {
        match self {
            Self::Toggle { .. } => true,
            Self::Number {
                default,
                min,
                max,
                step,
            }
            | Self::Slider {
                default,
                min,
                max,
                step,
            } => {
                [default, min, max, step]
                    .iter()
                    .all(|value| value.is_finite())
                    && -1e6 <= *min
                    && *min <= *max
                    && *max <= 1e6
                    && 1e-6 <= *step
                    && *step <= 2e6
                    && number_accepts(*default, *min, *max, *step)
            }
            Self::Select { default, options } => {
                let mut choices = HashSet::new();
                !options.is_empty()
                    && options.len() <= 64
                    && options.iter().all(|choice| {
                        valid_id(&choice.value)
                            && text(&choice.label, 1, 80, true)
                            && choices.insert(choice.value.as_str())
                    })
                    && options.iter().any(|choice| choice.value == *default)
            }
            Self::Text {
                default,
                max_length,
            } => (1..=256).contains(max_length) && text(default, 0, *max_length, false),
        }
    }

    /// Check exact scalar type and bounds, including validity of this specification.
    pub fn accepts(&self, value: &Scalar) -> bool {
        if !self.valid() {
            return false;
        }
        match (self, value) {
            (Self::Toggle { .. }, Scalar::Bool(_)) => true,
            (
                Self::Number { min, max, step, .. } | Self::Slider { min, max, step, .. },
                Scalar::Number(value),
            ) => number_accepts(*value, *min, *max, *step),
            (Self::Select { options, .. }, Scalar::String(value)) => {
                options.iter().any(|choice| choice.value == *value)
            }
            (Self::Text { max_length, .. }, Scalar::String(value)) => {
                text(value, 0, *max_length, false)
            }
            _ => false,
        }
    }

    pub fn default_value(&self) -> Scalar {
        match self {
            Self::Toggle { default } => Scalar::Bool(*default),
            Self::Number { default, .. } | Self::Slider { default, .. } => Scalar::Number(*default),
            Self::Select { default, .. } | Self::Text { default, .. } => {
                Scalar::String(default.clone())
            }
        }
    }
}

impl Document {
    pub(crate) fn valid(&self) -> bool {
        if self.schema_version != 1
            || self.controls.is_empty()
            || self.controls.len() > 128
            || self.bindings.len() > 128
        {
            return false;
        }
        let mut binding_ids = HashSet::new();
        if !self.bindings.iter().all(|binding| {
            valid_id(&binding.id)
                && binding_ids.insert(binding.id.as_str())
                && binding.value.valid()
        }) {
            return false;
        }
        let mut control_ids = HashSet::new();
        if !self.controls.iter().all(|control| {
            valid_id(&control.id)
                && control_ids.insert(control.id.as_str())
                && text(&control.label, 1, 80, true)
                && text(&control.description, 0, 240, true)
                && unique_ids(&control.required_benefits, 16)
                && unique_ids(&control.bindings, 64)
                && control
                    .bindings
                    .iter()
                    .all(|id| binding_ids.contains(id.as_str()))
                && control.value.valid()
        }) {
            return false;
        }
        serde_json::to_vec(self).is_ok_and(|bytes| bytes.len() <= 128 * 1024)
    }
}

impl Program {
    pub fn validate(&self) -> Result<(), HostError> {
        if self.abi != ABI
            || !hex(&self.release_id, 32)
            || !hex(&self.source_sha256, 64)
            || self.source.is_empty()
            || self.source.len() > 65536
            || !self.document.valid()
            || format!("{:x}", Sha256::digest(self.source.as_bytes())) != self.source_sha256
            || !serde_json::to_vec(self).is_ok_and(|bytes| bytes.len() <= 240 * 1024)
        {
            return Err(HostError::InvalidProgram);
        }
        // Lua syntax, NUL and binary-chunk rejection belong to engine text loading.
        Ok(())
    }
}
