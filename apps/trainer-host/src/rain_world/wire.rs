use crate::{broker::TargetIdentity, durable_model::*};
use serde::de::{self, DeserializeSeed, MapAccess, SeqAccess, Visitor};
use serde::{Deserialize, Serialize};
use std::{collections::BTreeSet, fmt, io};

pub const FRAME_LIMIT: usize = 65536;

/// Validate every JSON node before typed deserialization. Typed serde enums can
/// buffer fields; this independent pass rejects duplicate keys at any depth.
pub fn decode<T: de::DeserializeOwned>(bytes: &[u8]) -> io::Result<T> {
    let invalid = || io::Error::from(io::ErrorKind::InvalidData);
    if bytes.is_empty() || bytes.len() > FRAME_LIMIT {
        return Err(invalid());
    }
    let mut decoder = serde_json::Deserializer::from_slice(bytes);
    Bounded(0)
        .deserialize(&mut decoder)
        .map_err(|_| invalid())?;
    decoder.end().map_err(|_| invalid())?;
    serde_json::from_slice(bytes).map_err(|_| invalid())
}
struct Bounded(usize);
impl<'de> DeserializeSeed<'de> for Bounded {
    type Value = ();
    fn deserialize<D: de::Deserializer<'de>>(self, decoder: D) -> Result<(), D::Error> {
        if self.0 > 12 {
            return Err(de::Error::custom("wire depth"));
        }
        decoder.deserialize_any(self)
    }
}
impl<'de> Visitor<'de> for Bounded {
    type Value = ();
    fn expecting(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.write_str("bounded JSON")
    }
    fn visit_bool<E: de::Error>(self, _: bool) -> Result<(), E> {
        Ok(())
    }
    fn visit_u64<E: de::Error>(self, _: u64) -> Result<(), E> {
        Ok(())
    }
    fn visit_i64<E: de::Error>(self, _: i64) -> Result<(), E> {
        Ok(())
    }
    fn visit_f64<E: de::Error>(self, _: f64) -> Result<(), E> {
        Ok(())
    }
    fn visit_unit<E: de::Error>(self) -> Result<(), E> {
        Ok(())
    }
    fn visit_str<E: de::Error>(self, value: &str) -> Result<(), E> {
        if value.chars().count() > 4096 {
            Err(E::custom("wire string"))
        } else {
            Ok(())
        }
    }
    fn visit_seq<A: SeqAccess<'de>>(self, mut sequence: A) -> Result<(), A::Error> {
        while sequence.next_element_seed(Bounded(self.0 + 1))?.is_some() {}
        Ok(())
    }
    fn visit_map<A: MapAccess<'de>>(self, mut map: A) -> Result<(), A::Error> {
        let mut keys = BTreeSet::new();
        while let Some(key) = map.next_key::<String>()? {
            if key.chars().count() > 4096 || !keys.insert(key) {
                return Err(de::Error::custom("wire key"));
            }
            map.next_value_seed(Bounded(self.0 + 1))?;
        }
        Ok(())
    }
}
pub const PIPE_PREFIX: &str = r"\\.\pipe\Tweakloom-RainWorld-v1-";
#[cfg(feature = "owned-fixture")]
pub const FIXTURE_PREFIX: &str = r"\\.\pipe\Tweakloom-RainWorld-Fixture-v1-";

#[derive(Clone, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct Identity {
    pub process_id: u32,
    pub created: u64,
    pub instance_id: String,
    pub game_id: String,
    pub game_build: String,
    pub mode: String,
    pub adapter_id: String,
}
impl Identity {
    pub fn target(&self) -> TargetIdentity {
        TargetIdentity {
            process_id: self.process_id,
            instance_id: self.instance_id.clone(),
            game_id: self.game_id.clone(),
            game_build: self.game_build.clone(),
            mode: self.mode.clone(),
            adapter_id: self.adapter_id.clone(),
        }
    }
}
#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
pub struct Challenge {
    pub protocol: u32,
    pub nonce: String,
    pub process: ProcessIdentity,
}
#[derive(Serialize)]
pub struct Hello<'a> {
    pub protocol: u32,
    pub nonce: &'a str,
    pub client_nonce: &'a str,
    pub role: &'a str,
    pub expected_instance: Option<&'a str>,
    pub peer_sha256: &'a str,
    pub deployment_id: &'a str,
}
#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
pub struct Connected {
    pub protocol: u32,
    pub status: String,
    pub client_nonce: String,
    pub connection_token: String,
    pub epoch: u64,
    pub identity: Identity,
}
#[derive(Clone, Serialize, Deserialize)]
#[serde(tag = "op", rename_all = "snake_case", deny_unknown_fields)]
pub enum Operation {
    State {},
    BudgetChallenge {},
    Budget {
        nonce: String,
        valid_for_ms: u64,
    },
    Reserve {
        session_id: String,
        owner: ProcessIdentity,
        schemas: Vec<BindingSchema>,
    },
    Grant {
        intent: GrantIntent,
    },
    ResolveOrCancelGrant {
        intent: GrantIntent,
    },
    Observe {
        session: SessionBinding,
        binding: String,
    },
    Apply {
        session: SessionBinding,
        intent: MutationIntent,
    },
    ResolveOrCancel {
        session: SessionBinding,
        intent: MutationIntent,
    },
    BeginCleanup {
        session: SessionBinding,
    },
    Restore {
        session: SessionBinding,
        intent: MutationIntent,
    },
    Inventory {
        session: SessionBinding,
    },
    Handoff {
        session: SessionBinding,
        intent: HandoffIntent,
    },
    QueryHandoff {
        session: SessionBinding,
        intent: HandoffIntent,
    },
    Release {
        session: SessionBinding,
        intent: ReleaseIntent,
    },
    QueryRelease {
        session: SessionBinding,
        intent: ReleaseIntent,
    },
}
impl Operation {
    pub fn executes(&self) -> bool {
        matches!(
            self,
            Self::Reserve { .. } | Self::Grant { .. } | Self::Observe { .. } | Self::Apply { .. }
        )
    }
}
#[derive(Serialize)]
pub struct Request<'a> {
    pub protocol: u32,
    pub request_id: u64,
    pub connection_token: &'a str,
    pub epoch: u64,
    pub operation: &'a Operation,
}
#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
pub struct Response {
    pub protocol: u32,
    pub request_id: u64,
    pub connection_token: String,
    pub epoch: u64,
    pub reply: Reply,
}
#[derive(Clone, Deserialize, Serialize)]
#[serde(tag = "kind", rename_all = "snake_case", deny_unknown_fields)]
pub enum Reply {
    State { mode_supported: bool, cleanup: bool },
    BudgetChallenge { nonce: String },
    Clean {},
    Reserved { intent: GrantIntent },
    Grant { receipt: GrantReceipt },
    Observation { value: Observation },
    Mutation { receipt: MutationReceipt },
    Inventory { value: Inventory },
    Handoff { receipt: HandoffReceipt },
    HandoffQuery { receipt: Option<HandoffReceipt> },
    Release { receipt: ReleaseReceipt },
    ReleaseQuery { receipt: Option<ReleaseReceipt> },
    Error {},
}
impl Reply {
    pub fn terminal(&self) -> bool {
        matches!(
            self,
            Self::Release { .. }
                | Self::ReleaseQuery { receipt: Some(_) }
                | Self::Grant {
                    receipt: GrantReceipt {
                        outcome: GrantOutcome::CancelledNeverGranted {},
                        ..
                    }
                }
        )
    }
}
