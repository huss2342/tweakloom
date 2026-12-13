#![cfg(windows)]
//! Real native owner/Lua/journal composition; managed target survives owner death.
use serde_json::{Value, json};
use sha2::{Digest, Sha256};
use std::{
    fs,
    io::{Read, Write},
    os::windows::io::AsRawHandle,
    path::{Path, PathBuf},
    process::{Child, ChildStdin, ChildStdout, Command, Stdio},
    thread,
    time::{Duration, Instant, SystemTime, UNIX_EPOCH},
};
use tweakloom_trainer_host::rain_world::wire;
use windows_sys::Win32::System::Pipes::PeekNamedPipe;
struct Owned {
    child: Child,
    input: Option<ChildStdin>,
    output: ChildStdout,
    bytes: Vec<u8>,
}
impl Owned {
    fn spawn(mut command: Command) -> Self {
        let mut child = command
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .stderr(Stdio::null())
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
    fn send(&mut self, value: &Value) {
        let input = self.input.as_mut().unwrap();
        serde_json::to_writer(&mut *input, value).unwrap();
        input.write_all(b"\n").unwrap();
        input.flush().unwrap();
    }
    fn advance(&mut self) {
        self.input
            .as_mut()
            .unwrap()
            .write_all(b"continue\n")
            .unwrap();
    }
    fn event(&mut self) -> Value {
        let until = Instant::now() + Duration::from_secs(25);
        loop {
            if let Some(end) = self.bytes.iter().position(|b| *b == b'\n') {
                let bytes: Vec<_> = self.bytes.drain(..=end).collect();
                return wire::decode(&bytes).unwrap();
            }
            assert!(Instant::now() < until, "owned runtime event deadline");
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
            if count > 0 {
                let mut bytes = vec![0; count.min(8192) as usize];
                let read = self.output.read(&mut bytes).unwrap();
                assert!(read > 0);
                self.bytes.extend_from_slice(&bytes[..read]);
                assert!(self.bytes.len() <= wire::FRAME_LIMIT);
            } else {
                assert!(
                    ok != 0 && self.child.try_wait().unwrap().is_none(),
                    "owned runtime exited before event"
                );
                thread::sleep(Duration::from_millis(2));
            }
        }
    }
    fn expect(&mut self, event: &str) {
        let actual = self.event();
        assert_eq!(
            actual["event"], event,
            "owned driver phase {} code {}",
            actual["phase"], actual["code"]
        );
    }
    fn finish(&mut self) {
        self.input.take();
        let until = Instant::now() + Duration::from_secs(8);
        loop {
            if let Some(code) = self.child.try_wait().unwrap() {
                assert!(code.success());
                return;
            }
            assert!(Instant::now() < until, "owned runtime exit deadline");
            thread::sleep(Duration::from_millis(2));
        }
    }
}
impl Drop for Owned {
    fn drop(&mut self) {
        if self.child.try_wait().ok().flatten().is_none() {
            let _ = self.child.kill();
        }
        let _ = self.child.wait();
    }
}
fn snapshot(host: &mut Owned, id: &mut u64) -> Value {
    *id += 1;
    host.send(&json!({"op":"inspect","request_id":*id}));
    let value = host.event();
    assert_eq!(value["request_id"], *id);
    assert!(host.child.try_wait().unwrap().is_none());
    value
}
fn effects(host: &mut Owned, id: &mut u64, active: bool) {
    let before = snapshot(host, id);
    thread::sleep(Duration::from_millis(45));
    let after = snapshot(host, id);
    assert!(after["ticks"].as_u64() > before["ticks"].as_u64());
    assert_eq!(after["can_jump"], 0);
    if active {
        assert_eq!(after["lung_normal"], before["lung_normal"]);
        assert!(after["jump_boost"].as_u64() > before["jump_boost"].as_u64());
    } else {
        assert!(after["lung_normal"].as_u64() > before["lung_normal"].as_u64());
        assert_eq!(after["jump_boost"], before["jump_boost"]);
    }
}
fn owned_flags(host: &mut Owned, id: &mut u64, generation: u64, value: bool, frontier: u64) {
    let snapshot = snapshot(host, id);
    let bindings = snapshot["bindings"]
        .as_array()
        .expect("actual managed inventory observer required");
    assert_eq!(bindings.len(), 2);
    for binding in bindings {
        assert_eq!(binding["generation"], generation);
        assert_eq!(binding["value"], json!({"kind":"bool","value":value}));
    }
    assert_eq!(snapshot["apply_frontier"], frontier);
}
fn arm_drop(host: &mut Owned, id: &mut u64, operation: &str) {
    *id += 1;
    host.send(&json!({"op":"drop_reply","request_id":*id,"operation":operation}));
    let response = host.event();
    assert_eq!(response["request_id"], *id);
    assert_eq!(response["dropped_count"], 0);
}
fn wait_drop(host: &mut Owned, id: &mut u64, operation: &str) -> Value {
    let until = Instant::now() + Duration::from_secs(8);
    loop {
        let observed = snapshot(host, id);
        if observed["dropped_count"] == 1 {
            assert_eq!(observed["dropped_operation"], operation);
            return observed;
        }
        assert!(
            Instant::now() < until,
            "exact shared operation must commit before owner crash"
        );
        thread::sleep(Duration::from_millis(10));
    }
}
fn exercise(scenario: &str) {
    let root =
        fs::canonicalize(Path::new(env!("CARGO_MANIFEST_DIR")).join("../../.workbench")).unwrap();
    let directory = root.join(format!(
        "rust-peer-runtime-{}-{}",
        std::process::id(),
        SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .unwrap()
            .as_nanos()
    ));
    fs::create_dir(&directory).unwrap();
    fs::create_dir(directory.join("profile")).unwrap();
    let runtime = PathBuf::from(
        std::env::var_os("TWEAKLOOM_RAIN_WORLD_TEST_RUNTIME_EXE")
            .expect("frozen runtime fixture required"),
    );
    let host = PathBuf::from(
        std::env::var_os("TWEAKLOOM_RAIN_WORLD_TEST_RUNTIME_PEER_EXE")
            .expect("managed fixture pinned to exact runtime fixture required"),
    );
    let target = runtime.parent().unwrap();
    for (from, name) in [
        (runtime.clone(), "tweakloom-rain-world-runtime-fixture.exe"),
        (host, "peer.exe"),
        (
            target.join("tweakloom-trainer-host.exe"),
            "tweakloom-trainer-host.exe",
        ),
        (
            target.join("tweakloom-lua-guardian.exe"),
            "tweakloom-lua-guardian.exe",
        ),
        (
            target.join("tweakloom-profile-custodian.exe"),
            "tweakloom-profile-custodian.exe",
        ),
    ] {
        fs::copy(from, directory.join(name)).unwrap();
    }
    let mut host = Owned::spawn(Command::new(directory.join("peer.exe")));
    let ready = host.event();
    assert_eq!(ready["kind"], "ready");
    assert_eq!(ready["birth"]["pid"], host.child.id());
    assert_eq!(
        ready["peer_sha256"],
        format!(
            "{:x}",
            Sha256::digest(fs::read(directory.join("peer.exe")).unwrap())
        )
    );
    let endpoint = json!({"birth":ready["birth"],"executable_sha256":ready["peer_sha256"],"peer_sha256":ready["peer_sha256"]});
    fs::write(
        directory.join("rain-world-fixture.json"),
        serde_json::to_vec(&endpoint).unwrap(),
    )
    .unwrap();
    let script =
        Path::new(env!("CARGO_MANIFEST_DIR")).join("tests/fixtures/rain-world-native-client.cjs");
    let node = std::env::var_os("TWEAKLOOM_DURABLE_TEST_NODE_EXE")
        .unwrap_or_else(|| "C:/Program Files/nodejs/node.exe".into());
    let mut command = Command::new(node);
    command
        .arg(script)
        .arg(
            directory
                .to_str()
                .unwrap()
                .strip_prefix(r"\\?\")
                .unwrap_or(directory.to_str().unwrap()),
        )
        .arg(scenario);
    let mut driver = Owned::spawn(command);
    let mut control_id = 0;
    if scenario == "apply-loss" {
        driver.expect("before-apply-loss");
        arm_drop(&mut host, &mut control_id, "apply");
        driver.advance();
        driver.expect("apply-ack-lost");
        wait_drop(&mut host, &mut control_id, "apply");
        effects(&mut host, &mut control_id, false);
    } else {
        driver.expect("applied");
        effects(&mut host, &mut control_id, true);
    }
    owned_flags(&mut host, &mut control_id, 1, true, 2);
    driver.advance();
    if scenario == "lifecycle" {
        driver.expect("renewed");
        effects(&mut host, &mut control_id, true);
        owned_flags(&mut host, &mut control_id, 1, true, 2);
        driver.advance();
        driver.expect("closed");
    } else if scenario == "signed-admission" {
        driver.expect("closed");
    } else {
        driver.expect("owner-retired");
        effects(&mut host, &mut control_id, false);
        driver.advance();
        if scenario == "wrong-program" || scenario == "damaged-journal" {
            driver.expect(if scenario == "wrong-program" {
                "wrong-program-retained"
            } else {
                "damaged-journal-retained"
            });
            owned_flags(&mut host, &mut control_id, 1, true, 2);
            assert_eq!(snapshot(&mut host, &mut control_id)["epoch"], 1);
            driver.advance();
        }
        driver.expect("recovery-attached");
        if scenario == "foreign-generation" {
            control_id += 1;
            host.send(&json!({"op":"foreign_write","request_id":control_id,"binding":"unlimited-lung","value":true}));
            let observed = host.event();
            assert_eq!(observed["request_id"], control_id);
            let lung = observed["bindings"]
                .as_array()
                .unwrap()
                .iter()
                .find(|v| v["binding"] == "unlimited-lung")
                .unwrap();
            assert_eq!(lung["generation"], 2);
            assert_eq!(lung["value"], json!({"kind":"bool","value":true}));
            driver.advance();
            driver.expect("foreign-generation-retained");
            let retained = snapshot(&mut host, &mut control_id);
            let lung = retained["bindings"]
                .as_array()
                .unwrap()
                .iter()
                .find(|v| v["binding"] == "unlimited-lung")
                .unwrap();
            assert_eq!(lung["generation"], 2);
            assert_eq!(lung["value"], json!({"kind":"bool","value":true}));
            assert!(
                directory
                    .join("profile/runtime-custody.journal-header")
                    .is_file()
            );
            assert!(
                !directory
                    .join("profile/runtime-custody.completion")
                    .exists()
            );
            effects(&mut host, &mut control_id, false);
            driver.advance();
            driver.expect("ordinary-unresolved");
            driver.finish();
            control_id += 1;
            host.send(&json!({"op":"retire","request_id":control_id}));
            host.event();
            host.finish();
            return;
        }
        let fault = scenario
            .strip_prefix("recovery-")
            .and_then(|s| s.strip_suffix("-loss"));
        if let Some(operation) = fault {
            arm_drop(&mut host, &mut control_id, operation);
        }
        driver.advance();
        if let Some(operation) = fault {
            driver.expect("recovery-closing");
            let committed = wait_drop(&mut host, &mut control_id, operation);
            assert_eq!(committed["epoch"], 2);
            assert_eq!(committed["apply_frontier"], 2);
            if operation == "restore" {
                let entries = committed["bindings"].as_array().unwrap();
                assert_eq!(
                    entries
                        .iter()
                        .map(|v| v["generation"].as_u64().unwrap())
                        .sum::<u64>(),
                    3
                );
            } else {
                owned_flags(
                    &mut host,
                    &mut control_id,
                    if operation == "release" { 2 } else { 1 },
                    operation != "release",
                    2,
                );
            }
            driver.advance();
            driver.expect("recovery-owner-retired");
            snapshot(&mut host, &mut control_id);
            driver.advance();
            driver.expect("recovery-reattached");
            driver.advance();
        }
        driver.expect("recovery-closed");
    }
    effects(&mut host, &mut control_id, false);
    owned_flags(&mut host, &mut control_id, 2, false, 2);
    driver.advance();
    driver.expect("ordinary-free");
    driver.finish();
    effects(&mut host, &mut control_id, false);
    control_id += 1;
    host.send(&json!({"op":"retire","request_id":control_id}));
    host.event();
    host.finish();
}
#[test]
fn real_window_idle_renewal_and_joint_native_stop_restore_live_managed_target() {
    exercise("lifecycle");
}
#[test]
fn actual_original_owner_retirement_journal_lua_and_cleanup_only_reconnect_release_live_target() {
    exercise("restart-recovery");
}
#[test]
fn actual_apply_ack_loss_recovers_original_journal_without_replay() {
    exercise("apply-loss");
}
#[test]
fn actual_historical_handoff_ack_loss_settles_dead_r1_then_current_r2() {
    exercise("recovery-handoff-loss");
}
#[test]
fn actual_restore_ack_loss_recovers_without_second_generation_write() {
    exercise("recovery-restore-loss");
}
#[test]
fn actual_release_ack_loss_queries_terminal_receipt_before_new_handoff() {
    exercise("recovery-release-loss");
}
#[test]
fn actual_signed_installation_branded_native_account_and_authority_restore_shared_peer() {
    exercise("signed-admission");
}
#[test]
fn wrong_original_program_retains_journal_and_profile_until_exact_retry() {
    exercise("wrong-program");
}
#[test]
fn damaged_authenticated_journal_refuses_live_reconnect_and_retains_profile() {
    exercise("damaged-journal");
}
#[test]
fn same_value_foreign_generation_refuses_restore_and_retains_profile_uncertainty() {
    exercise("foreign-generation");
}
