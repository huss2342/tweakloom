//! Original cooperative Rain World target. No arbitrary memory access.
mod client;
mod windows;
pub mod wire;

use crate::{
    broker::{SessionContext, TargetError, TargetIdentity},
    durable_model::*,
    model::Program,
    runtime_owner::AdapterExecutionWindow,
};
use client::PeerSpec;
pub use client::RainWorldTarget;
use serde::Deserialize;

#[derive(Clone, Deserialize)]
#[serde(deny_unknown_fields, rename_all = "camelCase")]
pub struct RainWorldPolicy {
    protocol: u32,
    peer_sha256: String,
    game_build: String,
    game_exe_sha256: String,
    game_assembly_sha256: String,
    unity_core_sha256: String,
    unity_facade_sha256: String,
    bep_in_ex_sha256: String,
    runtime_detour_sha256: String,
    deployment_id: String,
}
pub(crate) fn hex(value: &str, length: usize) -> bool {
    value.len() == length
        && value
            .bytes()
            .all(|b| b.is_ascii_digit() || (b'a'..=b'f').contains(&b))
}
fn unavailable<T>() -> Result<T, TargetError> {
    Err(TargetError::Unavailable)
}
impl RainWorldPolicy {
    pub fn parse(bytes: &[u8]) -> Result<Self, TargetError> {
        if bytes.len() > 4096 {
            return unavailable();
        }
        let policy: Self = wire::decode(bytes).map_err(|_| TargetError::Unavailable)?;
        policy.validate()?;
        Ok(policy)
    }
    pub(crate) fn validate(&self) -> Result<(), TargetError> {
        if self.protocol != 1
            || self.game_build.is_empty()
            || self.game_build.len() > 20
            || !self.game_build.bytes().all(|b| b.is_ascii_digit())
            || [
                &self.peer_sha256,
                &self.game_exe_sha256,
                &self.game_assembly_sha256,
                &self.unity_core_sha256,
                &self.unity_facade_sha256,
                &self.bep_in_ex_sha256,
                &self.runtime_detour_sha256,
                &self.deployment_id,
            ]
            .iter()
            .any(|h| !hex(h, 64))
        {
            return unavailable();
        }
        Ok(())
    }
}
fn schemas(program: &Program) -> Result<Vec<BindingSchema>, TargetError> {
    program.validate().map_err(|_| TargetError::Unavailable)?;
    let got = program
        .document
        .bindings
        .iter()
        .map(BindingSchema::from_binding)
        .collect::<Result<Vec<_>, _>>()
        .map_err(|_| TargetError::Unavailable)?;
    let expected = ["unlimited-jump", "unlimited-lung"]
        .iter()
        .map(|id| BindingSchema {
            id: (*id).into(),
            value: ExactValueSpec::Toggle { default: false },
        })
        .collect::<Vec<_>>();
    if schemas_sha256(&got).ok() != schemas_sha256(&expected).ok() {
        return unavailable();
    }
    Ok(got)
}
pub fn bind(
    program: &Program,
    context: &SessionContext,
    policy: &RainWorldPolicy,
    window: AdapterExecutionWindow,
) -> Result<(RainWorldTarget, TargetIdentity), TargetError> {
    policy.validate()?;
    schemas(program)?;
    if context.game_id != "rain-world"
        || context.game_build != policy.game_build
        || context.deployment_id != policy.deployment_id
        || !context
            .permitted_modes
            .iter()
            .any(|m| m == "single-player-offline")
        || window.remaining().is_none()
    {
        return unavailable();
    }
    let held = windows::discover(policy)?;
    let target = RainWorldTarget::connect(
        held,
        PeerSpec {
            peer_hash: &policy.peer_sha256,
            deployment: &policy.deployment_id,
            game: "rain-world",
            build: &policy.game_build,
            fixture: false,
        },
        Some(window),
        None,
    )?;
    let identity = target.identity().clone();
    Ok((target, identity))
}
pub fn reconnect_cleanup(
    program: &Program,
    context: &SessionContext,
    expected: &TargetIdentity,
    birth: &ProcessIdentity,
    policy: &RainWorldPolicy,
) -> Result<RainWorldTarget, TargetError> {
    policy.validate()?;
    schemas(program)?;
    if expected.game_id != "rain-world"
        || expected.game_build != policy.game_build
        || expected.adapter_id != policy.peer_sha256
        || expected.process_id != birth.pid
        || context.game_id != expected.game_id
        || context.game_build != expected.game_build
        || expected.mode != "single-player-offline"
        || !context.permitted_modes.contains(&expected.mode)
        || context.deployment_id != policy.deployment_id
    {
        return unavailable();
    }
    let held = windows::hold_exact(birth, policy)?;
    let target = RainWorldTarget::connect(
        held,
        PeerSpec {
            peer_hash: &policy.peer_sha256,
            deployment: &policy.deployment_id,
            game: "rain-world",
            build: &policy.game_build,
            fixture: false,
        },
        None,
        Some(&expected.instance_id),
    )?;
    if target.identity() != expected {
        return unavailable();
    }
    Ok(target)
}

#[cfg(feature = "owned-fixture")]
pub fn connect_fixture(
    birth: &ProcessIdentity,
    executable_sha256: &str,
    peer_sha256: &str,
    deployment: &str,
    expected_instance: Option<&str>,
) -> Result<RainWorldTarget, TargetError> {
    let held = windows::hold_fixture(birth, executable_sha256)?;
    RainWorldTarget::connect(
        held,
        PeerSpec {
            peer_hash: peer_sha256,
            deployment,
            game: "fixture-rain-world",
            build: "fixture-build-42",
            fixture: true,
        },
        None,
        expected_instance,
    )
}

#[cfg(feature = "owned-fixture")]
pub fn connect_fixture_with_window(
    birth: &ProcessIdentity,
    executable_sha256: &str,
    peer_sha256: &str,
    deployment: &str,
    window: AdapterExecutionWindow,
) -> Result<RainWorldTarget, TargetError> {
    let held = windows::hold_fixture(birth, executable_sha256)?;
    RainWorldTarget::connect(
        held,
        PeerSpec {
            peer_hash: peer_sha256,
            deployment,
            game: "fixture-rain-world",
            build: "fixture-build-42",
            fixture: true,
        },
        Some(window),
        None,
    )
}

#[cfg(feature = "owned-fixture")]
pub fn fixture_owner_birth() -> Result<ProcessIdentity, TargetError> {
    windows::current_birth().map_err(|_| TargetError::Unavailable)
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn policy_requires_exact_shape_and_revalidates_deserialized_values() {
        let policy = serde_json::json!({"protocol":1,"peerSha256":"a".repeat(64),"gameBuild":"22785462",
            "gameExeSha256":"b".repeat(64),"gameAssemblySha256":"c".repeat(64),"unityCoreSha256":"d".repeat(64),
            "unityFacadeSha256":"e".repeat(64),"bepInExSha256":"f".repeat(64),"runtimeDetourSha256":"1".repeat(64),"deploymentId":"2".repeat(64)});
        let mut parsed = RainWorldPolicy::parse(&serde_json::to_vec(&policy).unwrap()).unwrap();
        parsed.protocol = 2;
        assert!(parsed.validate().is_err());
        let mut bad = policy.clone();
        bad["path"] = serde_json::json!("arbitrary");
        assert!(RainWorldPolicy::parse(&serde_json::to_vec(&bad).unwrap()).is_err());
        let mut bad = policy;
        bad["peerSha256"] = serde_json::json!("A".repeat(64));
        let unchecked: RainWorldPolicy = serde_json::from_value(bad).unwrap();
        assert!(unchecked.validate().is_err());
    }
}
