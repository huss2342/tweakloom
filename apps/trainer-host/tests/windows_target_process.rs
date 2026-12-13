#![cfg(windows)]

//! Contract evidence for the real cross-process adapter. The child owns its
//! values; only this parent reaches across the boundary.

use std::collections::BTreeMap;
use std::io::{BufRead, BufReader, Write};
use std::process::{Child, ChildStdin, ChildStdout, Command, Stdio};

use serde_json::{Value, json};
use tweakloom_trainer_host::broker::{Exchange, Target, TargetError, TargetIdentity, TargetState};
use tweakloom_trainer_host::model::Scalar;
use tweakloom_trainer_host::windows_target::{
    ADAPTER_ID, AttachError, BindingAddress, Encoding, WindowsTarget, process_birth,
};

const GAME: &str = "fixture-game";
const BUILD: &str = "1.0.0";
const MODE: &str = "single-player-offline";

struct Fixture {
    child: Child,
    input: ChildStdin,
    output: BufReader<ChildStdout>,
    pid: u32,
    cells: Vec<(String, BindingAddress)>,
}

impl Fixture {
    fn start() -> Self {
        let mut child = Command::new(env!("CARGO_BIN_EXE_tweakloom-owned-memory-target"))
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .spawn()
            .expect("the owned memory target starts");
        let input = child.stdin.take().expect("piped stdin");
        let output = BufReader::new(child.stdout.take().expect("piped stdout"));
        let mut fixture = Self {
            child,
            input,
            output,
            pid: 0,
            cells: Vec::new(),
        };
        let hello = fixture.call(json!({"op": "hello"}));
        fixture.pid = hello["pid"].as_u64().expect("a child pid") as u32;
        let cells = hello["cells"].as_array().expect("the cell table").clone();
        assert_eq!(cells.len(), 4, "the fixture owns four encodings");
        fixture.cells = cells
            .iter()
            .map(|cell| {
                let name = cell["binding"].as_str().expect("a binding name").to_owned();
                let encoding = match cell["encoding"].as_str() {
                    Some("byte") => Encoding::Byte,
                    Some("long") => Encoding::Long,
                    Some("float") => Encoding::Float,
                    Some("double") => Encoding::Double,
                    other => panic!("unknown encoding {other:?}"),
                };
                let address =
                    u64::from_str_radix(cell["address"].as_str().expect("an address"), 16).unwrap();
                (name, BindingAddress { address, encoding })
            })
            .collect();
        fixture
    }

    fn call(&mut self, mut request: Value) -> Value {
        request["id"] = json!(1);
        writeln!(self.input, "{request}").expect("the request reaches the child");
        self.input.flush().unwrap();
        let mut line = String::new();
        assert!(
            self.output.read_line(&mut line).expect("a child reply") > 0,
            "the child closed its reply stream"
        );
        serde_json::from_str(line.trim_end()).expect("a JSON reply")
    }

    fn bytes(&mut self, binding: &str) -> Vec<u8> {
        let reply = self.call(json!({"op": "peek", "binding": binding}));
        assert_eq!(reply["status"], "ok");
        unhex(reply["bytes"].as_str().expect("the child's bytes"))
    }

    fn set(&mut self, binding: &str, bytes: &[u8]) {
        let reply = self.call(json!({
            "op": "poke", "binding": binding, "bytes": hex_bytes(bytes),
        }));
        assert_eq!(reply["status"], "ok", "the child rejected its own write");
    }

    fn table(&self) -> Vec<(String, BindingAddress)> {
        self.cells.clone()
    }

    fn attach(&mut self) -> WindowsTarget {
        let addresses: BTreeMap<String, BindingAddress> = self.table().into_iter().collect();
        WindowsTarget::attach(self.pid, GAME, BUILD, MODE, addresses)
            .expect("attach to the owned child")
    }

    fn exit(&mut self) {
        assert_eq!(self.call(json!({"op": "exit"}))["status"], "bye");
        self.child.wait().expect("the child is reaped");
    }
}

impl Drop for Fixture {
    fn drop(&mut self) {
        let _ = self.child.kill();
        let _ = self.child.wait();
    }
}

fn hex_bytes(bytes: &[u8]) -> String {
    bytes.iter().map(|byte| format!("{byte:02x}")).collect()
}

fn unhex(value: &str) -> Vec<u8> {
    (0..value.len())
        .step_by(2)
        .map(|index| u8::from_str_radix(&value[index..index + 2], 16).unwrap())
        .collect()
}

fn identity(target: &WindowsTarget) -> TargetIdentity {
    target.identity().clone()
}

#[test]
fn attach_derives_the_instance_identity_the_broker_must_present() {
    let mut fixture = Fixture::start();
    let mut target = fixture.attach();
    let expected = process_birth(fixture.pid)
        .expect("the child is alive")
        .instance_id();
    let held = identity(&target);
    assert_eq!(held.adapter_id, ADAPTER_ID);
    assert_eq!(held.process_id, fixture.pid);
    assert_eq!(held.game_id, GAME);
    assert_eq!(
        held.instance_id, expected,
        "identity comes from the OS, not the caller"
    );
    assert_eq!(held.instance_id.len(), 64);
    assert!(
        held.instance_id
            .bytes()
            .all(|byte| byte.is_ascii_digit() || (b'a'..=b'f').contains(&byte)),
        "instance_id must be lowercase hex"
    );
    assert_eq!(target.state(&held), Ok(TargetState::Bound));
    fn assert_send<T: Send>() {}
    assert_send::<WindowsTarget>();
}

#[test]
fn every_encoding_reads_the_childs_own_memory() {
    let mut fixture = Fixture::start();
    let mut target = fixture.attach();
    let held = identity(&target);
    assert_eq!(target.read(&held, "byte").unwrap(), Scalar::Bool(false));
    assert_eq!(target.read(&held, "long").unwrap(), Scalar::Number(7.0));
    assert_eq!(target.read(&held, "float").unwrap(), Scalar::Number(1.5));
    assert_eq!(target.read(&held, "double").unwrap(), Scalar::Number(2.25));
    assert_eq!(fixture.bytes("double"), 2.25f64.to_bits().to_le_bytes());
    assert_eq!(
        target.read(&held, "unaddressed"),
        Err(TargetError::Unavailable),
        "a binding the table never addressed cannot be read"
    );
}

#[test]
fn an_applied_exchange_is_visible_inside_the_child() {
    let mut fixture = Fixture::start();
    let mut target = fixture.attach();
    let held = identity(&target);
    assert_eq!(
        target
            .compare_exchange(&held, "byte", &Scalar::Bool(false), &Scalar::Bool(true))
            .unwrap(),
        Exchange::Applied
    );
    assert_eq!(fixture.bytes("byte"), [1]);
    assert_eq!(target.read(&held, "byte").unwrap(), Scalar::Bool(true));
    assert_eq!(
        target
            .compare_exchange(
                &held,
                "double",
                &Scalar::Number(2.25),
                &Scalar::Number(-0.0)
            )
            .unwrap(),
        Exchange::Applied,
        "signed zero is distinct from the value already there"
    );
    assert_eq!(fixture.bytes("double"), (-0.0f64).to_bits().to_le_bytes());
    assert_eq!(
        target
            .compare_exchange(&held, "long", &Scalar::Number(7.0), &Scalar::Number(7.0))
            .unwrap(),
        Exchange::Applied,
        "an empty write is still an applied exchange"
    );
}

#[test]
fn a_conflict_never_writes_and_an_external_value_stays_untouched() {
    let mut fixture = Fixture::start();
    let mut target = fixture.attach();
    let held = identity(&target);
    fixture.set("long", &42i32.to_le_bytes());
    assert_eq!(
        target.compare_exchange(&held, "long", &Scalar::Number(7.0), &Scalar::Number(99.0),),
        Ok(Exchange::Conflict),
        "the child moved the value away from the snapshot"
    );
    assert_eq!(fixture.bytes("long"), 42i32.to_le_bytes());
    assert_eq!(
        target.read(&held, "long").unwrap(),
        Scalar::Number(42.0),
        "a conflict reports the external value on the next read, and nothing overwrote it"
    );
}

#[test]
fn a_stale_or_forged_identity_cannot_reach_the_child() {
    let mut fixture = Fixture::start();
    let mut target = fixture.attach();
    let held = identity(&target);
    let mut forged = held.clone();
    forged.instance_id = "0".repeat(64);
    assert_eq!(target.state(&forged), Ok(TargetState::Changed));
    assert_eq!(target.read(&forged, "byte"), Err(TargetError::Unavailable));
    assert_eq!(
        target.compare_exchange(&forged, "byte", &Scalar::Bool(false), &Scalar::Bool(true)),
        Err(TargetError::Unavailable)
    );
    let mut other_field = held.clone();
    other_field.mode = "unreviewed-mode".into();
    assert_eq!(target.state(&other_field), Ok(TargetState::Changed));
    assert_eq!(
        target.compare_exchange(
            &other_field,
            "byte",
            &Scalar::Bool(false),
            &Scalar::Bool(true)
        ),
        Err(TargetError::Unavailable)
    );
    assert_eq!(fixture.bytes("byte"), [0], "nothing was written");
}

#[test]
fn retirement_is_proved_by_the_handle_the_adapter_still_holds() {
    let mut fixture = Fixture::start();
    let mut target = fixture.attach();
    let held = identity(&target);
    assert_eq!(target.state(&held), Ok(TargetState::Bound));
    fixture.exit();
    assert_eq!(
        target.state(&held),
        Ok(TargetState::Retired),
        "the held instance signalled, which is positive exit proof"
    );
    assert_eq!(target.read(&held, "byte"), Err(TargetError::Unavailable));
    assert_eq!(
        target.compare_exchange(&held, "byte", &Scalar::Bool(false), &Scalar::Bool(true)),
        Err(TargetError::Unavailable)
    );
}

#[test]
fn an_unrepresentable_value_never_reaches_memory() {
    let mut fixture = Fixture::start();
    let mut target = fixture.attach();
    let held = identity(&target);
    let lossy = 1.0f64 + 2f64.powi(-40);
    assert_eq!(
        target.compare_exchange(&held, "float", &Scalar::Number(1.5), &Scalar::Number(lossy)),
        Err(TargetError::Unavailable)
    );
    assert_eq!(fixture.bytes("float"), 1.5f32.to_bits().to_le_bytes());
    assert_eq!(
        target.compare_exchange(&held, "long", &Scalar::Number(7.0), &Scalar::Number(1.5)),
        Err(TargetError::Unavailable)
    );
    assert_eq!(fixture.bytes("long"), 7i32.to_le_bytes());
    assert_eq!(
        target.compare_exchange(&held, "byte", &Scalar::Number(1.0), &Scalar::Bool(true)),
        Err(TargetError::Unavailable),
        "a byte binding holds bools only"
    );
    assert_eq!(fixture.bytes("byte"), [0]);
}

#[test]
fn an_address_outside_a_committed_writable_region_refuses_the_attach() {
    let fixture = Fixture::start();
    let mut table = fixture.table();
    let pid = fixture.pid;
    for bad in [0_u64, 0x1_0000, 0x7fff_ffff_fff0] {
        table[0].1.address = bad;
        assert_eq!(
            WindowsTarget::attach(pid, GAME, BUILD, MODE, table.clone()).err(),
            Some(AttachError::Address),
            "address {bad:#x} is not inside one committed writable region"
        );
    }
    // The child owns its cells; the region proof must hold for the real table.
    assert_eq!(
        WindowsTarget::attach(0, GAME, BUILD, MODE, fixture.table()).err(),
        Some(AttachError::Inaccessible)
    );
    assert_eq!(
        WindowsTarget::attach(pid, "", BUILD, MODE, fixture.table()).err(),
        Some(AttachError::Description)
    );
    assert_eq!(
        WindowsTarget::attach(pid, GAME, BUILD, MODE, Vec::new()).err(),
        Some(AttachError::Empty)
    );
    assert_eq!(
        WindowsTarget::attach(pid, GAME, BUILD, MODE, fixture.table()).err(),
        None,
        "the untouched table belongs to the live child"
    );
}

#[test]
fn the_adapter_never_offers_durable_custody() {
    let mut fixture = Fixture::start();
    let mut target = fixture.attach();
    assert!(
        target.durable().is_none(),
        "value compare-and-swap cannot prove binding custody, so no journal is offered"
    );
}
