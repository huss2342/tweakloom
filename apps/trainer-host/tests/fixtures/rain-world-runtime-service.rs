//! Feature-only discovery wrapper around the actual runtime and normal adapter.
#[cfg(all(windows, feature = "owned-fixture"))]
mod fixture {
    use serde::Deserialize;
    use std::{
        fs::File,
        io::{self, Read},
        os::windows::io::AsHandle,
    };
    use tweakloom_trainer_host::{
        broker::TargetError,
        durable_model::ProcessIdentity,
        rain_world::{self, wire},
        runtime_owner::serve_runtime_with_adapter,
    };
    #[derive(Clone, Deserialize)]
    #[serde(deny_unknown_fields)]
    struct Endpoint {
        birth: ProcessIdentity,
        executable_sha256: String,
        peer_sha256: String,
    }
    pub fn run() -> io::Result<i32> {
        if std::env::args_os().len() != 1 {
            return Err(io::ErrorKind::InvalidInput.into());
        }
        // This test-only sibling config is never consulted by normal bind.
        // Open once and retain exact bytes; the adapter independently pins the
        // actual process image and pipe server before receiving any challenge.
        let path = std::env::current_exe()?
            .parent()
            .ok_or(io::ErrorKind::InvalidData)?
            .join("rain-world-fixture.json");
        let mut bytes = Vec::new();
        File::open(path)?.take(4097).read_to_end(&mut bytes)?;
        if bytes.len() > 4096 {
            return Err(io::ErrorKind::InvalidData.into());
        }
        let endpoint: Endpoint = wire::decode(&bytes)?;
        let recovery = endpoint.clone();
        let input: File = io::stdin().as_handle().try_clone_to_owned()?.into();
        let output: File = io::stdout().as_handle().try_clone_to_owned()?.into();
        let receipt: File = io::stderr().as_handle().try_clone_to_owned()?.into();
        Ok(serve_runtime_with_adapter(
            input,
            output,
            receipt,
            move |program, context, window| {
                if context.game_id != "fixture-rain-world"
                    || context.game_build != "fixture-build-42"
                    || context.deployment_id != "d".repeat(64)
                    || !context
                        .permitted_modes
                        .iter()
                        .any(|m| m == "single-player-offline")
                    || program.document.bindings.len() != 2
                {
                    return Err(TargetError::Unavailable);
                }
                let target = rain_world::connect_fixture_with_window(
                    &endpoint.birth,
                    &endpoint.executable_sha256,
                    &endpoint.peer_sha256,
                    &context.deployment_id,
                    window,
                )?;
                let identity = target.identity().clone();
                Ok((target, identity))
            },
            move |program, context, expected, birth| {
                if context.game_id != "fixture-rain-world"
                    || context.game_build != "fixture-build-42"
                    || context.deployment_id != "d".repeat(64)
                    || *birth != recovery.birth
                    || program.document.bindings.len() != 2
                {
                    return Err(TargetError::Unavailable);
                }
                let target = rain_world::connect_fixture(
                    birth,
                    &recovery.executable_sha256,
                    &recovery.peer_sha256,
                    &context.deployment_id,
                    Some(&expected.instance_id),
                )?;
                if target.identity() != expected {
                    return Err(TargetError::Unavailable);
                }
                Ok(target)
            },
        ))
    }
}
fn main() {
    std::panic::set_hook(Box::new(|_| {}));
    #[cfg(all(windows, feature = "owned-fixture"))]
    let code = match std::panic::catch_unwind(fixture::run) {
        Ok(Ok(code)) => code,
        _ => 2,
    };
    #[cfg(not(all(windows, feature = "owned-fixture")))]
    let code = 2;
    std::process::exit(code);
}
