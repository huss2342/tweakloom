//! Authored silent process harness. Actual normal adapter; fictional discovery only.
#[cfg(all(windows, feature = "owned-fixture"))]
mod fixture {
    use serde::Deserialize;
    use std::io::{self, BufRead, Read, Write};
    use tweakloom_trainer_host::{
        broker::{DurableTarget, Target, TargetError, TargetState},
        durable_model::ProcessIdentity,
        rain_world::{
            self, RainWorldTarget,
            wire::{self, Operation, Reply},
        },
    };

    #[derive(Deserialize)]
    #[serde(deny_unknown_fields)]
    struct Config {
        birth: ProcessIdentity,
        executable_sha256: String,
        peer_sha256: String,
        deployment: String,
        expected_instance: Option<String>,
    }
    fn emit(value: &impl serde::Serialize) -> io::Result<()> {
        let mut output = io::stdout().lock();
        serde_json::to_writer(&mut output, value)?;
        output.write_all(b"\n")?;
        output.flush()
    }
    fn dispatch(target: &mut RainWorldTarget, operation: Operation) -> Result<Reply, TargetError> {
        let e = target.identity().clone();
        Ok(match operation {
            Operation::State {} => Reply::State {
                mode_supported: target.state(&e)? == TargetState::Bound,
                cleanup: false,
            },
            Operation::Reserve {
                session_id,
                owner,
                schemas,
            } => Reply::Reserved {
                intent: target.reserve(&e, &session_id, &owner, &schemas)?,
            },
            Operation::Grant { intent } => Reply::Grant {
                receipt: target.grant(&e, &intent)?,
            },
            Operation::ResolveOrCancelGrant { intent } => Reply::Grant {
                receipt: target.resolve_or_cancel_grant(&e, &intent)?,
            },
            Operation::Observe { session, binding } => Reply::Observation {
                value: target.observe(&e, &session, &binding)?,
            },
            Operation::Apply { session, intent } => Reply::Mutation {
                receipt: target.apply(&e, &session, &intent)?,
            },
            Operation::ResolveOrCancel { session, intent } => Reply::Mutation {
                receipt: target.resolve_or_cancel(&e, &session, &intent)?,
            },
            Operation::BeginCleanup { session } => {
                target.begin_cleanup(&e, &session)?;
                Reply::Clean {}
            }
            Operation::Restore { session, intent } => Reply::Mutation {
                receipt: target.restore(&e, &session, &intent)?,
            },
            Operation::Inventory { session } => Reply::Inventory {
                value: target.inventory(&e, &session)?,
            },
            Operation::Handoff { session, intent } => Reply::Handoff {
                receipt: target.handoff(&e, &session, &intent)?,
            },
            Operation::QueryHandoff { session, intent } => Reply::HandoffQuery {
                receipt: target.query_handoff(&e, &session, &intent)?,
            },
            Operation::Release { session, intent } => Reply::Release {
                receipt: target.release(&e, &session, &intent)?,
            },
            Operation::QueryRelease { session, intent } => Reply::ReleaseQuery {
                receipt: target.query_release(&e, &session, &intent)?,
            },
            Operation::Budget { .. } | Operation::BudgetChallenge {} => {
                return Err(TargetError::Unavailable);
            }
        })
    }
    pub fn run() -> io::Result<()> {
        if std::env::args_os().len() != 1 {
            return Err(io::ErrorKind::InvalidInput.into());
        }
        let mut input = io::BufReader::new(io::stdin());
        let mut line = String::new();
        if input.by_ref().take(8193).read_line(&mut line)? == 0 || line.len() > 8192 {
            return Err(io::ErrorKind::InvalidData.into());
        }
        let config: Config = wire::decode(line.as_bytes())?;
        let mut target = rain_world::connect_fixture(
            &config.birth,
            &config.executable_sha256,
            &config.peer_sha256,
            &config.deployment,
            config.expected_instance.as_deref(),
        )
        .map_err(|_| io::ErrorKind::PermissionDenied)?;
        let e = target.identity();
        emit(
            &serde_json::json!({"kind":"ready","owner":rain_world::fixture_owner_birth().map_err(|_| io::ErrorKind::Other)?,
            "identity":{"process_id":e.process_id,"instance_id":e.instance_id,"game_id":e.game_id,"game_build":e.game_build,
                "mode":e.mode,"adapter_id":e.adapter_id}}),
        )?;
        loop {
            line.clear();
            if input.by_ref().take(65538).read_line(&mut line)? == 0 {
                break;
            }
            if line.len() > wire::FRAME_LIMIT + 1 {
                return Err(io::ErrorKind::InvalidData.into());
            }
            let reply = wire::decode(&line.as_bytes()[..line.len()])
                .ok()
                .and_then(|op| dispatch(&mut target, op).ok())
                .unwrap_or(Reply::Error {});
            emit(&reply)?;
        }
        drop(target);
        Ok(())
    }
}
fn main() {
    std::panic::set_hook(Box::new(|_| {}));
    #[cfg(all(windows, feature = "owned-fixture"))]
    let code = if matches!(std::panic::catch_unwind(fixture::run), Ok(Ok(()))) {
        0
    } else {
        2
    };
    #[cfg(not(all(windows, feature = "owned-fixture")))]
    let code = 2;
    std::process::exit(code);
}
