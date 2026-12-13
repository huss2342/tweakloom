//! Independently surviving, cooperative fictional target. Feature binary only.
//! Session EOF never releases custody or restores values. Only the outer test
//! control can retire this process; retirement is never a value-cleanup claim.

#[path = "recoverable-adapter.rs"]
pub mod adapter;
#[path = "recoverable-target-state.rs"]
pub mod state;

#[cfg(windows)]
mod service {
    use super::{
        adapter::{windows::*, wire::*},
        state::{Connection, State, StateError},
    };
    use std::{
        io,
        os::windows::io::{AsRawHandle, OwnedHandle},
        sync::{
            Arc, Condvar, Mutex,
            atomic::{AtomicBool, Ordering},
        },
        thread::{self, JoinHandle},
        time::{Duration, Instant},
    };
    use tweakloom_trainer_host::durable_model::*;
    use windows_sys::Win32::{
        Foundation::*,
        System::{Console::*, Threading::*},
    };

    struct Pause {
        point: Option<PausePoint>,
        reached: bool,
    }
    struct Shared {
        state: Mutex<State>,
        pause: Mutex<Pause>,
        wake: Condvar,
        stop: AtomicBool,
        unreadable: AtomicBool,
    }
    impl Shared {
        fn after(&self, point: Option<PausePoint>) -> io::Result<()> {
            let mut pause = self.pause.lock().map_err(|_| invalid())?;
            if point.is_none() || pause.point != point {
                return Ok(());
            }
            pause.reached = true;
            self.wake.notify_all();
            let deadline = Instant::now() + Duration::from_secs(10);
            while pause.point == point && !self.stop.load(Ordering::SeqCst) {
                let remaining = deadline.saturating_duration_since(Instant::now());
                if remaining.is_zero() {
                    return Err(io::ErrorKind::TimedOut.into());
                }
                pause = self
                    .wake
                    .wait_timeout(pause, remaining)
                    .map_err(|_| invalid())?
                    .0;
            }
            Ok(())
        }
    }

    fn std_pipe(which: u32) -> io::Result<Pipe> {
        Pipe::new(unsafe { duplicate(GetStdHandle(which)) }?)
    }

    fn dispatch(
        shared: &Shared,
        connection: &Connection,
        peer: &ProcessIdentity,
        operation: Operation,
    ) -> Result<(Reply, Option<PausePoint>), StateError> {
        let mut state = shared.state.lock().map_err(|_| StateError::Conflict)?;
        if shared.unreadable.load(Ordering::SeqCst)
            && matches!(
                &operation,
                Operation::Observe { .. }
                    | Operation::Inventory { .. }
                    | Operation::Apply { .. }
                    | Operation::Restore { .. }
            )
        {
            return Err(StateError::Conflict);
        }
        Ok(match operation {
            Operation::Reserve {
                session_id,
                owner,
                schemas,
            } => {
                if owner != *peer || schemas_sha256(&schemas)? != schemas_sha256(state.schemas())? {
                    return Err(StateError::Unauthorized);
                }
                let intent = state.setup(
                    &session_id,
                    peer,
                    random_hex().map_err(|_| StateError::Conflict)?,
                    random_hex().map_err(|_| StateError::Conflict)?,
                )?;
                (Reply::Reserved { intent }, None)
            }
            Operation::Grant { intent } => (
                Reply::Grant {
                    receipt: state.grant(connection, &intent)?,
                },
                Some(PausePoint::Grant),
            ),
            Operation::ResolveOrCancelGrant { intent } => (
                Reply::Grant {
                    receipt: state.cancel_grant(&intent)?,
                },
                None,
            ),
            Operation::Observe { session, binding } => (
                Reply::Observation {
                    value: state.observe(connection, &session, &binding)?,
                },
                None,
            ),
            Operation::Inventory { session } => (
                Reply::Inventory {
                    value: state.inventory(connection, &session)?,
                },
                None,
            ),
            Operation::Apply { session, intent } => (
                Reply::Mutation {
                    receipt: state.apply(connection, &session, &intent)?,
                },
                Some(PausePoint::Apply),
            ),
            Operation::ResolveOrCancel { session, intent } => (
                Reply::Mutation {
                    receipt: state.resolve_or_cancel(connection, &session, &intent)?,
                },
                None,
            ),
            Operation::BeginCleanup { session } => {
                state.begin_cleanup(connection, &session)?;
                (Reply::Clean {}, None)
            }
            Operation::Restore { session, intent } => (
                Reply::Mutation {
                    receipt: state.restore(connection, &session, &intent)?,
                },
                Some(PausePoint::Restore),
            ),
            Operation::Handoff { session, intent } => (
                Reply::Handoff {
                    receipt: state.handoff(connection, &session, &intent)?,
                },
                Some(PausePoint::Handoff),
            ),
            Operation::QueryHandoff { session, intent } => (
                Reply::HandoffQuery {
                    receipt: state.query_handoff(&session, &intent)?,
                },
                None,
            ),
            Operation::Release { session, intent } => (
                Reply::Release {
                    receipt: state.release(connection, &session, &intent)?,
                },
                Some(PausePoint::Release),
            ),
            Operation::QueryRelease { session, intent } => (
                Reply::ReleaseQuery {
                    receipt: state.query_release(&session, &intent)?,
                },
                None,
            ),
        })
    }

    fn connection(
        mut pipe: Pipe,
        endpoint: Endpoint,
        held_peer: OwnedHandle,
        peer: ProcessIdentity,
        shared: Arc<Shared>,
    ) -> io::Result<()> {
        let nonce = random_hex()?;
        pipe.write(
            &Challenge {
                nonce: nonce.clone(),
                endpoint: endpoint.clone(),
            },
            &shared.stop,
        )?;
        let hello: Hello =
            serde_json::from_slice(&pipe.read_frame(&shared.stop)?).map_err(|_| invalid())?;
        if hello.nonce != nonce || hello.expected != endpoint.identity {
            return Err(invalid());
        }
        let token = shared
            .state
            .lock()
            .map_err(|_| invalid())?
            .connect(peer.clone())
            .map_err(|_| invalid())?;
        let mut sequence = 0;
        while !shared.stop.load(Ordering::SeqCst) && sequence < 25_000 {
            if unsafe { WaitForSingleObject(held_peer.as_raw_handle(), 0) } != WAIT_TIMEOUT {
                return Err(invalid());
            }
            // An idle connection stays live. Only a partial frame has a 3s
            // deadline, allowing a bounded request after a long idle session.
            let mut partial = None;
            let frame = loop {
                if shared.stop.load(Ordering::SeqCst) {
                    return Ok(());
                }
                if let Some(frame) = pipe.poll_frame()? {
                    break frame;
                }
                if pipe.has_partial_frame() {
                    let deadline =
                        partial.get_or_insert_with(|| Instant::now() + Duration::from_secs(3));
                    if Instant::now() >= *deadline {
                        return Err(io::ErrorKind::TimedOut.into());
                    }
                }
                thread::sleep(Duration::from_millis(2));
            };
            let request: Request = serde_json::from_slice(&frame).map_err(|_| invalid())?;
            if request.request_id != sequence + 1 {
                return Err(invalid());
            }
            sequence = request.request_id;
            let (reply, pause) = dispatch(&shared, &token, &peer, request.operation)
                .unwrap_or((Reply::Error {}, None));
            shared.after(pause)?;
            pipe.write(
                &Response {
                    request_id: sequence,
                    reply,
                },
                &shared.stop,
            )?;
        }
        Ok(())
    }

    fn listener(endpoint: Endpoint, first: Pipe, shared: Arc<Shared>) -> io::Result<()> {
        let mut pending = Some(first);
        let mut workers: Vec<JoinHandle<io::Result<()>>> = Vec::new();
        let result = (|| -> io::Result<()> {
            while !shared.stop.load(Ordering::SeqCst) {
                let mut index = 0;
                while index < workers.len() {
                    if workers[index].is_finished() {
                        let handle = workers.remove(index);
                        let _ = handle.join().map_err(|_| invalid())?;
                    } else {
                        index += 1;
                    }
                }
                if pending.is_none() && workers.len() < 4 {
                    pending = Some(Pipe::server(&endpoint.pipe_name, false)?);
                }
                let accepted = match pending.as_ref().map(Pipe::accept).transpose() {
                    Ok(value) => value.unwrap_or(false),
                    Err(error) if error.kind() == io::ErrorKind::UnexpectedEof => {
                        pending.take();
                        continue;
                    }
                    Err(error) => return Err(error),
                };
                if accepted {
                    let pipe = pending.take().ok_or_else(invalid)?;
                    // Capture and hold actual peer birth BEFORE starting a reader.
                    let Ok((held_peer, peer)) = peer(&pipe.held, true) else {
                        // A client may close before peer capture. It never
                        // acquired a State token and cannot retire the target.
                        continue;
                    };
                    let endpoint = endpoint.clone();
                    let shared = shared.clone();
                    workers.push(
                        thread::Builder::new()
                            .name("fictional-target-session".into())
                            .spawn(move || connection(pipe, endpoint, held_peer, peer, shared))?,
                    );
                }
                thread::sleep(Duration::from_millis(2));
            }
            Ok(())
        })();
        shared.stop.store(true, Ordering::SeqCst);
        shared.wake.notify_all();
        pending.take();
        let deadline = Instant::now() + Duration::from_secs(3);
        for worker in &workers {
            while !worker.is_finished() {
                if Instant::now() >= deadline {
                    return Err(io::ErrorKind::TimedOut.into());
                }
                thread::sleep(Duration::from_millis(2));
            }
        }
        for worker in workers {
            let _ = worker.join().map_err(|_| invalid())?;
        }
        result
    }

    fn control(shared: &Shared, operation: Control) -> io::Result<(ControlReply, bool)> {
        match operation {
            Control::Inspect { binding } => Ok((
                ControlReply::Value {
                    value: shared
                        .state
                        .lock()
                        .map_err(|_| invalid())?
                        .inspect(&binding)
                        .map_err(|_| invalid())?,
                },
                false,
            )),
            Control::ExternalWrite { binding, value } => Ok((
                ControlReply::Value {
                    value: shared
                        .state
                        .lock()
                        .map_err(|_| invalid())?
                        .external_write(&binding, value)
                        .map_err(|_| invalid())?,
                },
                false,
            )),
            Control::Unreadable { enabled } => {
                shared.unreadable.store(enabled, Ordering::SeqCst);
                Ok((ControlReply::Ok {}, false))
            }
            Control::Pause { point } => {
                let mut pause = shared.pause.lock().map_err(|_| invalid())?;
                pause.point = point;
                pause.reached = false;
                shared.wake.notify_all();
                Ok((ControlReply::Ok {}, false))
            }
            Control::Snapshot {} => {
                let paused = shared.pause.lock().map_err(|_| invalid())?.reached;
                let state = shared.state.lock().map_err(|_| invalid())?;
                let values = state
                    .schemas()
                    .iter()
                    .map(|schema| state.inspect(&schema.id))
                    .collect::<Result<Vec<_>, _>>()
                    .map_err(|_| invalid())?;
                Ok((ControlReply::Snapshot { paused, values }, false))
            }
            Control::Retire {} => Ok((ControlReply::Ok {}, true)),
        }
    }

    pub fn run() -> io::Result<()> {
        let mut input = std_pipe(STD_INPUT_HANDLE)?;
        let output = std_pipe(STD_OUTPUT_HANDLE)?;
        let initial_stop = AtomicBool::new(false);
        let bootstrap: Bootstrap =
            serde_json::from_slice(&input.read_frame(&initial_stop)?).map_err(|_| invalid())?;
        if bootstrap.schema_version != 1 {
            return Err(invalid());
        }
        let birth = current_owner()?;
        let endpoint = Endpoint {
            pipe_name: format!("{PIPE_PREFIX}{}", random_hex()?),
            identity: Identity {
                process_id: birth.pid,
                created: birth.created,
                instance_id: random_hex()?,
                game_id: "fixture-broker".into(),
                game_build: "fixture-build-42".into(),
                mode: "single-player-offline".into(),
                adapter_id: "recoverable-owned-v1".into(),
            },
        };
        let state = State::new(
            &endpoint.identity.instance_id,
            bootstrap.schemas,
            bootstrap.values,
        )
        .map_err(|_| invalid())?;
        let shared = Arc::new(Shared {
            state: Mutex::new(state),
            pause: Mutex::new(Pause {
                point: None,
                reached: false,
            }),
            wake: Condvar::new(),
            stop: AtomicBool::new(false),
            unreadable: AtomicBool::new(false),
        });
        let first = Pipe::server(&endpoint.pipe_name, true)?;
        let endpoint_copy = endpoint.clone();
        let listener_shared = shared.clone();
        let listener = thread::Builder::new()
            .name("fictional-target-listener".into())
            .spawn(move || listener(endpoint_copy, first, listener_shared))?;
        let result = (|| -> io::Result<()> {
            output.write(
                &ControlResponse {
                    request_id: 0,
                    reply: ControlReply::Ready { endpoint },
                },
                &shared.stop,
            )?;
            let deadline = Instant::now() + Duration::from_secs(120);
            let mut control_open = true;
            let mut sequence = 0;
            loop {
                if Instant::now() >= deadline {
                    return Err(io::ErrorKind::TimedOut.into());
                }
                if listener.is_finished() {
                    return Err(invalid());
                }
                if control_open {
                    match input.poll_frame() {
                        Ok(Some(frame)) => {
                            let request: ControlRequest =
                                serde_json::from_slice(&frame).map_err(|_| invalid())?;
                            if request.request_id != sequence + 1 || request.request_id > 25_000 {
                                return Err(invalid());
                            }
                            sequence = request.request_id;
                            let (reply, retire) = control(&shared, request.operation)
                                .unwrap_or((ControlReply::Error {}, false));
                            output.write(
                                &ControlResponse {
                                    request_id: sequence,
                                    reply,
                                },
                                &shared.stop,
                            )?;
                            if retire {
                                return Ok(());
                            }
                        }
                        Ok(None) => {}
                        Err(_) => {
                            control_open = false;
                        }
                    }
                }
                thread::sleep(Duration::from_millis(2));
            }
        })();
        shared.stop.store(true, Ordering::SeqCst);
        shared.wake.notify_all();
        let until = Instant::now() + Duration::from_secs(3);
        while !listener.is_finished() {
            if Instant::now() >= until {
                return Err(io::ErrorKind::TimedOut.into());
            }
            thread::sleep(Duration::from_millis(2));
        }
        let joined = listener.join().map_err(|_| invalid())?;
        result?;
        joined
    }
}

#[cfg(windows)]
fn main() {
    if service::run().is_err() {
        std::process::exit(2)
    }
}
#[cfg(not(windows))]
fn main() {
    std::process::exit(2)
}
