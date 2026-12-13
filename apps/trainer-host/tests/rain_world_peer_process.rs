#![cfg(windows)]
//! Outer test owns target independently. Observations precede target teardown.
use serde_json::{Value, json};
use std::{
    fs,
    io::{Read, Write},
    os::windows::io::AsRawHandle,
    path::{Path, PathBuf},
    process::{Child, ChildStdin, ChildStdout, Command, Stdio},
    thread,
    time::{Duration, Instant},
};
use tweakloom_trainer_host::{
    durable_model::*,
    rain_world::wire::{self, Operation, Reply},
};
use windows_sys::Win32::System::Pipes::PeekNamedPipe;

struct Process {
    child: Child,
    input: Option<ChildStdin>,
    output: ChildStdout,
    bytes: Vec<u8>,
}
impl Process {
    fn spawn(path: &Path) -> Self {
        let stderr = fs::OpenOptions::new()
            .write(true)
            .create_new(true)
            .open(path.with_extension(format!("stderr-{}.log", nonce())))
            .unwrap();
        let mut child = Command::new(path)
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .stderr(Stdio::from(stderr))
            .spawn()
            .unwrap();
        let input = child.stdin.take();
        let output = child.stdout.take().unwrap();
        Self {
            child,
            input,
            output,
            bytes: Vec::new(),
        }
    }
    fn send(&mut self, value: &impl serde::Serialize) {
        let output = self.input.as_mut().unwrap();
        serde_json::to_writer(&mut *output, value).unwrap();
        output.write_all(b"\n").unwrap();
        output.flush().unwrap();
    }
    fn event(&mut self) -> Value {
        let until = Instant::now() + Duration::from_secs(10);
        loop {
            if let Some(end) = self.bytes.iter().position(|b| *b == b'\n') {
                let bytes: Vec<_> = self.bytes.drain(..=end).collect();
                return wire::decode(&bytes).unwrap();
            }
            assert!(Instant::now() < until, "owned process event deadline");
            let mut count = 0;
            let ok = unsafe {
                PeekNamedPipe(
                    self.output.as_raw_handle(),
                    std::ptr::null_mut(),
                    0,
                    std::ptr::null_mut(),
                    &mut count,
                    std::ptr::null_mut(),
                )
            };
            if count != 0 {
                let mut bytes = vec![0; count.min(8192) as usize];
                let read = self.output.read(&mut bytes).unwrap();
                assert!(read != 0);
                self.bytes.extend_from_slice(&bytes[..read]);
                assert!(self.bytes.len() <= wire::FRAME_LIMIT + 1);
            } else {
                assert!(
                    ok != 0 && self.child.try_wait().unwrap().is_none(),
                    "owned process exited before event"
                );
                thread::sleep(Duration::from_millis(2));
            }
        }
    }
    fn call(&mut self, op: Operation) -> Reply {
        self.send(&op);
        wire::decode(&serde_json::to_vec(&self.event()).unwrap()).unwrap()
    }
    fn finish(&mut self) {
        self.input.take();
        let until = Instant::now() + Duration::from_secs(8);
        loop {
            if let Some(code) = self.child.try_wait().unwrap() {
                assert!(code.success(), "owned process failed");
                return;
            }
            assert!(Instant::now() < until, "owned process retirement deadline");
            thread::sleep(Duration::from_millis(2));
        }
    }
    fn refused(&mut self) {
        self.input.take();
        let until = Instant::now() + Duration::from_secs(8);
        loop {
            if let Some(code) = self.child.try_wait().unwrap() {
                assert_eq!(code.code(), Some(2));
                return;
            }
            assert!(Instant::now() < until, "refusal retirement deadline");
            thread::sleep(Duration::from_millis(2));
        }
    }
}
impl Drop for Process {
    fn drop(&mut self) {
        if self.child.try_wait().ok().flatten().is_none() {
            let _ = self.child.kill();
        }
        let _ = self.child.wait();
    }
}
struct Rig {
    directory: PathBuf,
    host: Process,
    ready: Value,
    client_path: PathBuf,
    control_id: u64,
}
impl Rig {
    fn new() -> Self {
        let host = PathBuf::from(
            std::env::var_os("TWEAKLOOM_RAIN_WORLD_TEST_PEER_EXE")
                .expect("exact authored managed fixture EXE required"),
        );
        let client = std::env::var_os("TWEAKLOOM_RAIN_WORLD_TEST_CLIENT_EXE")
            .map(PathBuf::from)
            .unwrap_or_else(|| {
                PathBuf::from(env!("CARGO_BIN_EXE_tweakloom-rain-world-peer-client"))
            });
        let root = fs::canonicalize(Path::new(env!("CARGO_MANIFEST_DIR")).join("../../.workbench"))
            .unwrap();
        let directory = root.join(format!(
            "rust-peer-process-{}-{}",
            std::process::id(),
            nonce()
        ));
        fs::create_dir(&directory).unwrap();
        let client_path = directory.join("client.exe");
        fs::copy(client, &client_path).unwrap();
        let host_path = directory.join("peer.exe");
        fs::copy(host, &host_path).unwrap();
        let mut host = Process::spawn(&host_path);
        let ready = host.event();
        assert_eq!(ready["kind"], "ready");
        Self {
            directory,
            host,
            ready,
            client_path,
            control_id: 0,
        }
    }
    fn client(&self, instance: Option<&str>) -> Process {
        let mut client = Process::spawn(&self.client_path);
        client.send(&json!({"birth":self.ready["birth"],"executable_sha256":self.ready["peer_sha256"],
            "peer_sha256":self.ready["peer_sha256"],"deployment":"d".repeat(64),"expected_instance":instance}));
        client
    }
    fn inspect(&mut self) -> Value {
        self.control_id += 1;
        self.host
            .send(&json!({"op":"inspect","request_id":self.control_id}));
        let result = self.host.event();
        assert_eq!(result["request_id"], self.control_id);
        assert!(self.host.child.try_wait().unwrap().is_none());
        result
    }
    fn mode(&mut self, supported: bool) {
        self.control_id += 1;
        self.host
            .send(&json!({"op":"mode","request_id":self.control_id,"supported":supported}));
        self.host.event();
    }
    fn stall(&mut self, milliseconds: u64) {
        self.control_id += 1;
        self.host
            .send(&json!({"op":"stall","request_id":self.control_id,"milliseconds":milliseconds}));
        assert_eq!(self.host.event()["request_id"], self.control_id);
    }
    fn wire_fault(&mut self, field: &str) {
        self.control_id += 1;
        self.host
            .send(&json!({"op":"wire_fault","request_id":self.control_id,"field":field}));
        let observed = self.host.event();
        assert_eq!(observed["request_id"], self.control_id);
        assert_eq!(observed["wire_fault_count"], 0);
    }
    fn retire(&mut self) {
        self.control_id += 1;
        self.host
            .send(&json!({"op":"retire","request_id":self.control_id}));
        self.host.event();
        self.host.finish();
    }
}
impl Drop for Rig {
    fn drop(&mut self) { /* Preserve owned evidence directory on failure. */
    }
}
fn nonce() -> u128 {
    std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .unwrap()
        .as_nanos()
}
fn schemas() -> Vec<BindingSchema> {
    ["unlimited-jump", "unlimited-lung"]
        .iter()
        .map(|id| BindingSchema {
            id: (*id).into(),
            value: ExactValueSpec::Toggle { default: false },
        })
        .collect()
}
fn reserve(client: &mut Process, ready: &Value, id: char) -> GrantIntent {
    let owner: ProcessIdentity = serde_json::from_value(ready["owner"].clone()).unwrap();
    let Reply::Reserved { intent } = client.call(Operation::Reserve {
        session_id: id.to_string().repeat(32),
        owner,
        schemas: schemas(),
    }) else {
        panic!("actual reserve failed")
    };
    intent
}
fn apply(
    client: &mut Process,
    session: &SessionBinding,
    binding: &str,
    sequence: u64,
    expected: Observation,
) -> MutationIntent {
    let intent = MutationIntent::new(MutationPayload {
        session_id: session.session_id.clone(),
        target_instance: session.target_instance.clone(),
        id: MutationId::Apply { sequence },
        binding: binding.into(),
        expected: VersionedValue {
            generation: expected.generation,
            value: expected.value,
        },
        desired: ExactScalar::Bool { value: true },
    })
    .unwrap();
    let Reply::Mutation { receipt } = client.call(Operation::Apply {
        session: session.clone(),
        intent: intent.clone(),
    }) else {
        panic!("actual Apply failed")
    };
    receipt.validate_for(&intent).unwrap();
    assert!(matches!(receipt.result, MutationResult::Applied { .. }));
    intent
}
fn restore_release(
    client: &mut Process,
    session: &SessionBinding,
    applied: &[MutationIntent],
    frontier: u64,
) -> ReleaseIntent {
    let reply = client.call(Operation::BeginCleanup {
        session: session.clone(),
    });
    assert!(
        matches!(reply, Reply::Clean {}),
        "BeginCleanup reply: {}",
        serde_json::to_string(&reply).unwrap()
    );
    let Reply::Inventory { value } = client.call(Operation::Inventory {
        session: session.clone(),
    }) else {
        panic!("actual inventory failed")
    };
    value.validate().unwrap();
    for intent in applied {
        let observation = value
            .bindings
            .iter()
            .find(|v| v.binding == intent.payload.binding)
            .unwrap();
        let MutationId::Apply { sequence } = intent.payload.id else {
            unreachable!()
        };
        let restore = MutationIntent::new(MutationPayload {
            session_id: session.session_id.clone(),
            target_instance: session.target_instance.clone(),
            id: MutationId::Restore {
                binding: observation.binding.clone(),
                last_owned_apply_seq: sequence,
            },
            binding: observation.binding.clone(),
            expected: VersionedValue {
                generation: observation.generation,
                value: observation.value.clone(),
            },
            desired: ExactScalar::Bool { value: false },
        })
        .unwrap();
        let Reply::Mutation { receipt } = client.call(Operation::Restore {
            session: session.clone(),
            intent: restore.clone(),
        }) else {
            panic!("actual restore failed")
        };
        receipt.validate_for(&restore).unwrap();
        assert!(matches!(receipt.result, MutationResult::Applied { .. }));
    }
    let Reply::Inventory { value } = client.call(Operation::Inventory {
        session: session.clone(),
    }) else {
        panic!("restored inventory failed")
    };
    assert!(
        value
            .bindings
            .iter()
            .all(|v| v.value == ExactScalar::Bool { value: false })
    );
    let release = ReleaseIntent::new(ReleasePayload {
        session_id: session.session_id.clone(),
        target_instance: session.target_instance.clone(),
        apply_frontier: frontier,
        originals_sha256: originals_sha256(&value.bindings).unwrap(),
    })
    .unwrap();
    let Reply::Release { receipt } = client.call(Operation::Release {
        session: session.clone(),
        intent: release.clone(),
    }) else {
        panic!("actual Release failed")
    };
    receipt.validate_for(&release).unwrap();
    release
}
#[test]
fn actual_shared_callbacks_restore_while_target_survives_and_history_remains_queryable() {
    let mut rig = Rig::new();
    let mut client = rig.client(None);
    let ready = client.event();
    assert_eq!(ready["kind"], "ready");
    let grant = reserve(&mut client, &ready, 'a');
    let session = grant.payload.binding.clone();
    let Reply::Grant { receipt } = client.call(Operation::Grant {
        intent: grant.clone(),
    }) else {
        panic!("actual Grant failed")
    };
    receipt.validate_for(&grant).unwrap();
    let mut applied = Vec::new();
    for (index, original) in receipt.originals.into_iter().enumerate() {
        let binding = original.binding.clone();
        applied.push(apply(
            &mut client,
            &session,
            &binding,
            index as u64 + 1,
            original,
        ));
    }
    let before = rig.inspect();
    let until = Instant::now() + Duration::from_secs(1);
    let after = loop {
        thread::sleep(Duration::from_millis(20));
        let after = rig.inspect();
        if after["ticks"].as_u64().unwrap() >= before["ticks"].as_u64().unwrap() + 4 {
            break after;
        }
        assert!(
            Instant::now() < until,
            "independent shared callbacks must progress"
        );
    };
    assert_eq!(after["lung_normal"], before["lung_normal"]);
    assert!(after["jump_boost"].as_u64() > before["jump_boost"].as_u64());
    assert_eq!(after["can_jump"], 0);
    let release = restore_release(&mut client, &session, &applied, 2);
    let before = rig.inspect();
    thread::sleep(Duration::from_millis(40));
    let after = rig.inspect();
    assert!(after["lung_normal"].as_u64() > before["lung_normal"].as_u64());
    assert_eq!(after["jump_boost"], before["jump_boost"]);
    assert_eq!(after["can_jump"], 0);
    assert!(matches!(
        client.call(Operation::QueryRelease {
            session: session.clone(),
            intent: release.clone()
        }),
        Reply::ReleaseQuery { receipt: Some(_) }
    ));
    client.finish();
    let mut fresh = rig.client(None);
    let fresh_ready = fresh.event();
    assert_ne!(
        fresh_ready["identity"]["instance_id"],
        session.target_instance
    );
    let fresh_grant = reserve(&mut fresh, &fresh_ready, 'b');
    assert!(matches!(
        fresh.call(Operation::ResolveOrCancelGrant {
            intent: fresh_grant
        }),
        Reply::Grant {
            receipt: GrantReceipt {
                outcome: GrantOutcome::CancelledNeverGranted {},
                ..
            }
        }
    ));
    fresh.finish();
    let mut history = rig.client(Some(&session.target_instance));
    assert_eq!(history.event()["kind"], "ready");
    assert!(matches!(
        history.call(Operation::QueryRelease {
            session,
            intent: release
        }),
        Reply::ReleaseQuery { receipt: Some(_) }
    ));
    history.finish();
    rig.retire();
    assert!(rig.directory.is_dir());
}

#[test]
fn expired_execution_cannot_revive_and_cleanup_restores_owned_flags_outside_mode() {
    let mut rig = Rig::new();
    let mut client = rig.client(None);
    let ready = client.event();
    let grant = reserve(&mut client, &ready, 'c');
    let session = grant.payload.binding.clone();
    let Reply::Grant { receipt } = client.call(Operation::Grant { intent: grant }) else {
        panic!("Grant failed")
    };
    let original = receipt
        .originals
        .into_iter()
        .find(|v| v.binding == "unlimited-lung")
        .unwrap();
    let applied = apply(&mut client, &session, "unlimited-lung", 1, original);
    thread::sleep(Duration::from_millis(5200));
    rig.mode(false);
    let before = rig.inspect();
    thread::sleep(Duration::from_millis(30));
    let after = rig.inspect();
    assert!(after["lung_normal"].as_u64() > before["lung_normal"].as_u64());
    assert!(matches!(
        client.call(Operation::Apply {
            session: session.clone(),
            intent: applied.clone()
        }),
        Reply::Error {}
    ));
    restore_release(&mut client, &session, &[applied], 1);
    client.finish();
    rig.inspect();
    rig.retire();
}

#[test]
fn exact_birth_artifact_deployment_and_instance_refuse_without_effects() {
    let mut rig = Rig::new();
    let before = rig.inspect();
    for field in [
        "birth",
        "executable_sha256",
        "peer_sha256",
        "deployment",
        "expected_instance",
    ] {
        let mut config = json!({"birth":rig.ready["birth"],"executable_sha256":rig.ready["peer_sha256"],
            "peer_sha256":rig.ready["peer_sha256"],"deployment":"d".repeat(64),"expected_instance":null});
        if field == "birth" {
            config["birth"]["created"] = json!(config["birth"]["created"].as_u64().unwrap() + 1);
        } else {
            config[field] = json!("0".repeat(64));
        }
        let mut client = Process::spawn(&rig.client_path);
        client.send(&config);
        client.refused();
    }
    let after = rig.inspect();
    assert_eq!(after["jump_boost"], before["jump_boost"]);
    assert_eq!(after["can_jump"], 0);
    assert!(after["lung_normal"].as_u64() > before["lung_normal"].as_u64());
    rig.retire();
}

#[test]
fn retired_owner_handoff_is_cleanup_only_and_unseen_apply_is_cancelled_without_replay() {
    let mut rig = Rig::new();
    let mut original = rig.client(None);
    let ready = original.event();
    let grant = reserve(&mut original, &ready, 'd');
    let session = grant.payload.binding.clone();
    let Reply::Grant { receipt } = original.call(Operation::Grant { intent: grant }) else {
        panic!("Grant failed")
    };
    let lung = receipt
        .originals
        .iter()
        .find(|v| v.binding == "unlimited-lung")
        .unwrap()
        .clone();
    let jump = receipt
        .originals
        .iter()
        .find(|v| v.binding == "unlimited-jump")
        .unwrap()
        .clone();
    let applied = apply(&mut original, &session, "unlimited-lung", 1, lung);
    // Exact child exits; target remains alive and retains the granted component.
    original.finish();
    rig.inspect();
    let mut cleanup = rig.client(Some(&session.target_instance));
    let ready = cleanup.event();
    let owner: ProcessIdentity = serde_json::from_value(ready["owner"].clone()).unwrap();
    assert!(matches!(
        cleanup.call(Operation::Reserve {
            session_id: "e".repeat(32),
            owner: owner.clone(),
            schemas: schemas()
        }),
        Reply::Error {}
    ));
    let handoff = HandoffIntent::new(HandoffPayload {
        session_id: session.session_id.clone(),
        target_instance: session.target_instance.clone(),
        sequence: 1,
        from_epoch: 1,
        new_owner: owner,
        nonce: "f".repeat(64),
    })
    .unwrap();
    assert!(matches!(
        cleanup.call(Operation::QueryHandoff {
            session: session.clone(),
            intent: handoff.clone()
        }),
        Reply::HandoffQuery { receipt: None }
    ));
    let Reply::Handoff { receipt } = cleanup.call(Operation::Handoff {
        session: session.clone(),
        intent: handoff.clone(),
    }) else {
        panic!("Handoff failed")
    };
    receipt.validate_for(&handoff).unwrap();
    assert_eq!(receipt.to_epoch, 2);
    assert!(matches!(
        cleanup.call(Operation::QueryHandoff {
            session: session.clone(),
            intent: handoff
        }),
        Reply::HandoffQuery { receipt: Some(_) }
    ));
    assert!(matches!(
        cleanup.call(Operation::Observe {
            session: session.clone(),
            binding: "unlimited-lung".into()
        }),
        Reply::Error {}
    ));
    let unseen = MutationIntent::new(MutationPayload {
        session_id: session.session_id.clone(),
        target_instance: session.target_instance.clone(),
        id: MutationId::Apply { sequence: 2 },
        binding: jump.binding,
        expected: VersionedValue {
            generation: jump.generation,
            value: jump.value,
        },
        desired: ExactScalar::Bool { value: true },
    })
    .unwrap();
    let Reply::Mutation { receipt } = cleanup.call(Operation::ResolveOrCancel {
        session: session.clone(),
        intent: unseen.clone(),
    }) else {
        panic!("Cancellation failed")
    };
    receipt.validate_for(&unseen).unwrap();
    assert!(matches!(receipt.result, MutationResult::NotApplied {}));
    restore_release(&mut cleanup, &session, &[applied], 2);
    cleanup.finish();
    let after = rig.inspect();
    assert_eq!(after["jump_boost"], 0);
    rig.retire();
}

#[test]
fn stalled_queue_expires_and_delayed_apply_never_revives_before_cleanup_reconnect() {
    let mut rig = Rig::new();
    let mut original = rig.client(None);
    let ready = original.event();
    let grant = reserve(&mut original, &ready, 'e');
    let session = grant.payload.binding.clone();
    let Reply::Grant { receipt } = original.call(Operation::Grant { intent: grant }) else {
        panic!("Grant failed")
    };
    let lung = receipt
        .originals
        .iter()
        .find(|v| v.binding == "unlimited-lung")
        .unwrap()
        .clone();
    let jump = receipt
        .originals
        .iter()
        .find(|v| v.binding == "unlimited-jump")
        .unwrap()
        .clone();
    let applied = apply(&mut original, &session, "unlimited-lung", 1, lung);
    rig.stall(6000);
    let delayed = MutationIntent::new(MutationPayload {
        session_id: session.session_id.clone(),
        target_instance: session.target_instance.clone(),
        id: MutationId::Apply { sequence: 2 },
        binding: jump.binding,
        expected: VersionedValue {
            generation: jump.generation,
            value: jump.value,
        },
        desired: ExactScalar::Bool { value: true },
    })
    .unwrap();
    assert!(matches!(
        original.call(Operation::Apply {
            session: session.clone(),
            intent: delayed.clone()
        }),
        Reply::Error {}
    ));
    let before = rig.inspect();
    thread::sleep(Duration::from_millis(3300));
    let after = rig.inspect();
    assert!(after["lung_normal"].as_u64() > before["lung_normal"].as_u64());
    assert_eq!(after["jump_boost"], 0);
    assert_eq!(after["apply_frontier"], 1);
    let jump = after["bindings"]
        .as_array()
        .unwrap()
        .iter()
        .find(|v| v["binding"] == "unlimited-jump")
        .unwrap();
    assert_eq!(jump["generation"], 0);
    assert_eq!(jump["value"], json!({"kind":"bool","value":false}));
    original.finish();
    let mut cleanup = rig.client(Some(&session.target_instance));
    let ready = cleanup.event();
    let handoff = HandoffIntent::new(HandoffPayload {
        session_id: session.session_id.clone(),
        target_instance: session.target_instance.clone(),
        sequence: 1,
        from_epoch: 1,
        new_owner: serde_json::from_value(ready["owner"].clone()).unwrap(),
        nonce: "a".repeat(64),
    })
    .unwrap();
    assert!(matches!(
        cleanup.call(Operation::Handoff {
            session: session.clone(),
            intent: handoff
        }),
        Reply::Handoff { .. }
    ));
    let Reply::Mutation { receipt } = cleanup.call(Operation::ResolveOrCancel {
        session: session.clone(),
        intent: delayed.clone(),
    }) else {
        panic!("Cancel delayed Apply failed")
    };
    receipt.validate_for(&delayed).unwrap();
    assert!(matches!(receipt.result, MutationResult::NotApplied {}));
    restore_release(&mut cleanup, &session, &[applied], 2);
    cleanup.finish();
    let after = rig.inspect();
    assert_eq!(after["jump_boost"], 0);
    rig.retire();
}

#[test]
fn component_cap_refuses_before_effects_without_evicting_old_terminal_history() {
    let mut rig = Rig::new();
    let mut instances = std::collections::BTreeSet::new();
    let mut oldest = None;
    for id in "0123456789abcdef".chars() {
        let mut client = rig.client(None);
        let ready = client.event();
        let instance = ready["identity"]["instance_id"]
            .as_str()
            .unwrap()
            .to_owned();
        assert!(instances.insert(instance.clone()));
        let grant = reserve(&mut client, &ready, id);
        assert!(matches!(
            client.call(Operation::ResolveOrCancelGrant {
                intent: grant.clone()
            }),
            Reply::Grant {
                receipt: GrantReceipt {
                    outcome: GrantOutcome::CancelledNeverGranted {},
                    ..
                }
            }
        ));
        client.finish();
        if oldest.is_none() {
            oldest = Some((instance, grant));
        }
    }
    let mut exhausted = rig.client(None);
    exhausted.refused();
    let (instance, grant) = oldest.unwrap();
    let mut history = rig.client(Some(&instance));
    assert_eq!(history.event()["kind"], "ready");
    let Reply::Grant { receipt } = history.call(Operation::ResolveOrCancelGrant {
        intent: grant.clone(),
    }) else {
        panic!("Old cancellation history evicted")
    };
    receipt.validate_for(&grant).unwrap();
    assert!(matches!(
        receipt.outcome,
        GrantOutcome::CancelledNeverGranted {}
    ));
    history.finish();
    let observed = rig.inspect();
    assert_eq!(observed["jump_boost"], 0);
    assert_eq!(observed["apply_frontier"], 0);
    rig.retire();
}

#[test]
fn exact_nonce_echo_and_response_correlation_faults_refuse_without_effects() {
    for field in ["challenge_nonce", "client_nonce", "response_correlation"] {
        let mut rig = Rig::new();
        rig.wire_fault(field);
        let mut client = rig.client(None);
        if field == "response_correlation" {
            let ready = client.event();
            assert_eq!(ready["kind"], "ready");
            assert!(matches!(
                client.call(Operation::Reserve {
                    session_id: "a".repeat(32),
                    owner: serde_json::from_value(ready["owner"].clone()).unwrap(),
                    schemas: schemas()
                }),
                Reply::Error {}
            ));
            client.finish();
        } else {
            client.refused();
        }
        let observed = rig.inspect();
        assert_eq!(observed["wire_fault_count"], 1);
        assert_eq!(observed["last_wire_fault"], field);
        assert_eq!(observed["apply_frontier"], 0);
        assert_eq!(observed["jump_boost"], 0);
        for binding in observed["bindings"].as_array().unwrap() {
            assert_eq!(binding["generation"], 0);
            assert_eq!(binding["value"], json!({"kind":"bool","value":false}));
        }
        rig.retire();
    }
}
