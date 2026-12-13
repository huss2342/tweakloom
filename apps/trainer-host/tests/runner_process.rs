#![cfg(windows)]

//! The runner end to end: a control file, a second real process, memory
//! written through the OS adapter, and the in-memory journal putting it back.

use std::collections::BTreeMap;
use std::io::{BufRead, BufReader, Write};
use std::path::PathBuf;
use std::process::{Child, ChildStdin, ChildStdout, Command, Stdio};

use serde_json::{Value, json};
use sha2::{Digest, Sha256};
use tweakloom_trainer_host::broker::{CleanupStatus, Target};
use tweakloom_trainer_host::model::{Action, Scalar};
use tweakloom_trainer_host::runner::{self, ControlFile, RunnerError};
use tweakloom_trainer_host::windows_target::{BindingAddress, Encoding, WindowsTarget};

const GAME: &str = "fixture-game";
const BUILD: &str = "1.0.0";
const MODE: &str = "single-player-offline";
const SOURCE: &str = "return {on_set=function(id,value) if id=='boom' then error('runner-lua-failure') end; return {{binding=id,value=value}} end}";

struct Fixture {
    child: Child,
    input: ChildStdin,
    output: BufReader<ChildStdout>,
    pid: u32,
    cells: BTreeMap<String, (u64, Encoding)>,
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
            cells: BTreeMap::new(),
        };
        let hello = fixture.call(json!({"op": "hello"}));
        fixture.pid = hello["pid"].as_u64().expect("a child pid") as u32;
        for cell in hello["cells"].as_array().expect("the cell table").iter() {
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
            fixture.cells.insert(name, (address, encoding));
        }
        assert_eq!(fixture.cells.len(), 4, "the fixture owns four encodings");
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

    /// What the child itself sees, which is the only evidence that the runner
    /// reached across the boundary rather than only claiming it did.
    fn bytes(&mut self, binding: &str) -> Vec<u8> {
        let reply = self.call(json!({"op": "peek", "binding": binding}));
        assert_eq!(reply["status"], "ok");
        let text = reply["bytes"].as_str().expect("the child's bytes");
        (0..text.len())
            .step_by(2)
            .map(|index| u8::from_str_radix(&text[index..index + 2], 16).unwrap())
            .collect()
    }

    fn number(&mut self, binding: &str) -> f64 {
        let bytes = self.bytes(binding);
        match (binding, bytes.as_slice()) {
            ("long", bytes) => i32::from_le_bytes(bytes.try_into().unwrap()) as f64,
            ("float", bytes) => f32::from_le_bytes(bytes.try_into().unwrap()) as f64,
            ("double", bytes) => f64::from_le_bytes(bytes.try_into().unwrap()),
            _ => panic!("no numeric cell named {binding}"),
        }
    }

    fn address(&self, cell: &str) -> String {
        format!("{:x}", self.cells[cell].0)
    }

    fn table(&self) -> Vec<(String, BindingAddress)> {
        self.cells
            .iter()
            .map(|(name, (address, encoding))| {
                (
                    name.clone(),
                    BindingAddress {
                        address: *address,
                        encoding: *encoding,
                    },
                )
            })
            .collect()
    }
}

impl Drop for Fixture {
    fn drop(&mut self) {
        let _ = self.child.kill();
        let _ = self.child.wait();
    }
}

fn spec(binding: &str) -> Value {
    match binding {
        "byte" => json!({"kind":"toggle","default":false}),
        "long" => json!({"kind":"number","default":7,"min":-1024,"max":1024,"step":1}),
        "float" => json!({"kind":"number","default":1.5,"min":-8,"max":8,"step":0.5}),
        "double" => json!({"kind":"number","default":2.25,"min":-8,"max":8,"step":0.25}),
        "note" => json!({"kind":"text","default":"held","max_length":16}),
        _ => panic!("no fixture specification for {binding}"),
    }
}

fn control(id: &str, binding: &str, benefits: &[&str]) -> Value {
    json!({
        "id": id,
        "label": id,
        "description": "",
        "required_benefits": benefits,
        "bindings": [binding],
        "value": spec(binding)
    })
}

fn encoding_name(encoding: Encoding) -> &'static str {
    match encoding {
        Encoding::Byte => "byte",
        Encoding::Long => "long",
        Encoding::Float => "float",
        Encoding::Double => "double",
    }
}

/// The developer-local input the runner reads: session, program, and the
/// address table RE produced. The addresses come from the live child.
fn document(fixture: &Fixture) -> Value {
    let controls = vec![
        control("byte", "byte", &[]),
        control("long", "long", &["basic-tools"]),
        control("float", "float", &["basic-tools"]),
        control("double", "double", &["pro-tier"]),
        control("boom", "long", &["basic-tools"]),
    ];
    let bindings: Vec<Value> = ["byte", "long", "float", "double"]
        .iter()
        .map(|name| json!({"id": name, "value": spec(name)}))
        .collect();
    let addresses: Vec<Value> = fixture
        .cells
        .iter()
        .map(|(name, (address, encoding))| {
            json!({
                "binding": name,
                "address": format!("{address:x}"),
                "encoding": encoding_name(*encoding)
            })
        })
        .collect();
    json!({
        "schema_version": 1,
        "session": {
            "process_id": fixture.pid,
            "game_id": GAME,
            "game_build": BUILD,
            "mode": MODE,
            "permitted_modes": [MODE],
            "subject_id": "1".repeat(32),
            "deployment_id": "2".repeat(64),
            "grants": ["basic-tools"]
        },
        "program": {
            "abi": "tweakloom-lua54-v1",
            "release_id": "a".repeat(32),
            "source_sha256": format!("{:x}", Sha256::digest(SOURCE.as_bytes())),
            "source": SOURCE,
            "document": {"schema_version": 1, "controls": controls, "bindings": bindings}
        },
        "bindings": addresses
    })
}

/// Declares one more binding, addressed at a cell it does not really fit.
fn address_text_as_note(fixture: &Fixture, mut text: Value) -> Value {
    text["program"]["document"]["controls"]
        .as_array_mut()
        .unwrap()
        .push(control("note", "note", &[]));
    text["program"]["document"]["bindings"]
        .as_array_mut()
        .unwrap()
        .push(json!({"id": "note", "value": spec("note")}));
    text["bindings"]
        .as_array_mut()
        .unwrap()
        .push(json!({"binding": "note", "address": fixture.address("byte"), "encoding": "byte"}));
    text
}

fn plan_of(text: &str) -> Result<runner::Plan, RunnerError> {
    ControlFile::parse(text)?.plan()
}

fn set(control_id: &str, value: Scalar) -> Action {
    Action::Set {
        control_id: control_id.into(),
        value,
    }
}

fn temp(name: &str) -> PathBuf {
    std::env::temp_dir().join(format!(
        "tweakloom-runner-{}-{name}.json",
        std::process::id()
    ))
}

#[test]
fn one_control_writes_through_the_runner_and_the_journal_puts_it_back() {
    let mut fixture = Fixture::start();
    let before = fixture.bytes("long");
    let plan = plan_of(&document(&fixture).to_string()).expect("the file is well formed");
    assert!(plan.file().is_none(), "a parsed file has no path to report");
    let mut run = plan.attach().expect("the runner attaches the live child");

    run.apply(Action::Start)
        .expect("start snapshots every addressed binding");
    run.apply(set("long", Scalar::Number(8.0)))
        .expect("the control commits");
    assert_eq!(
        fixture.bytes("long"),
        8i32.to_le_bytes(),
        "the child's own memory holds the value the runner wrote"
    );

    let report = run.close();
    assert_eq!(report.status, CleanupStatus::Restored);
    assert_eq!(report.remaining, 0);
    assert_eq!(
        report.restored, 1,
        "only the written binding was an obligation"
    );
    assert_eq!(fixture.bytes("long"), before, "the journal restored it");
}

#[test]
fn restoration_survives_the_script_that_poisoned_lua() {
    let mut fixture = Fixture::start();
    let plan = plan_of(&document(&fixture).to_string()).expect("the file is well formed");
    let mut run = plan.attach().expect("the runner attaches the live child");
    run.apply(Action::Start).unwrap();
    run.apply(set("float", Scalar::Number(2.0))).unwrap();
    assert_eq!(fixture.number("float"), 2.0);
    assert_eq!(
        run.apply(set("boom", Scalar::Number(9.0))).err(),
        Some(RunnerError::Script),
        "a Lua error is the script stage, not a target failure"
    );

    let report = run.close();
    assert_eq!(report.status, CleanupStatus::Restored);
    assert_eq!(report.remaining, 0);
    assert_eq!(
        fixture.number("float"),
        1.5,
        "restoration ran despite the poisoned script"
    );
}

#[test]
fn an_ungranted_or_unknown_control_writes_nothing() {
    let mut fixture = Fixture::start();
    let before = fixture.bytes("double");
    let plan = plan_of(&document(&fixture).to_string()).expect("the file is well formed");
    let mut run = plan.attach().expect("the runner attaches the live child");
    run.apply(Action::Start).unwrap();
    assert_eq!(
        run.apply(set("double", Scalar::Number(4.0))).err(),
        Some(RunnerError::Broker),
        "the asserted grants gate the write, and nothing reaches the child"
    );
    assert_eq!(
        run.apply(set("absent", Scalar::Number(4.0))).err(),
        Some(RunnerError::Broker),
        "a control the document never declared is not an action"
    );
    assert_eq!(fixture.bytes("double"), before);
    let report = run.close();
    assert_eq!(report.status, CleanupStatus::Restored);
    assert_eq!(report.restored, 0, "start alone leaves no obligation");
}

#[test]
fn a_binding_the_declared_width_cannot_hold_refuses_the_run_before_writing() {
    let mut fixture = Fixture::start();
    let before = fixture.bytes("byte");
    let text = address_text_as_note(&fixture, document(&fixture));
    let plan = plan_of(&text.to_string()).expect("a text binding may still be addressed");
    let mut run = plan
        .attach()
        .expect("the writable-region proof passes for it too");
    assert_eq!(
        run.apply(Action::Start).err(),
        Some(RunnerError::Broker),
        "the byte cell decodes to a bool, which a text binding cannot accept"
    );
    assert_eq!(
        fixture.bytes("byte"),
        before,
        "the refused read wrote nothing"
    );
}

#[test]
fn an_address_outside_the_child_refuses_the_run_and_leaves_the_child_intact() {
    let mut fixture = Fixture::start();
    let before = fixture.bytes("long");
    let mut text = document(&fixture);
    text["bindings"][1]["address"] = json!("10000");
    let plan = plan_of(&text.to_string()).expect("the table is still well formed");
    assert_eq!(
        plan.attach().err(),
        Some(RunnerError::InvalidBinding),
        "the writable-region proof runs before any binding is accepted"
    );
    assert_eq!(fixture.bytes("long"), before);
}

#[test]
fn a_process_that_is_not_there_refuses_the_run() {
    let fixture = Fixture::start();
    let mut text = document(&fixture);
    text["session"]["process_id"] = json!(16_777_215);
    let plan = plan_of(&text.to_string()).expect("bounds do not need a live process");
    assert_eq!(
        plan.attach().err(),
        Some(RunnerError::Attach),
        "nothing is built for a PID the OS will not open"
    );
}

#[test]
fn the_adapter_under_the_runner_offers_no_durable_custody() {
    let fixture = Fixture::start();
    let mut probe = WindowsTarget::attach(fixture.pid, GAME, BUILD, MODE, fixture.table())
        .expect("the same table attaches on its own");
    assert!(
        probe.durable().is_none(),
        "value compare-and-swap cannot prove binding custody, so the runner only ever restores from its journal"
    );
}

#[test]
fn a_control_file_on_disk_names_its_path_and_plans_the_same_run() {
    let mut fixture = Fixture::start();
    let path = temp("disk");
    std::fs::write(&path, document(&fixture).to_string()).expect("the file is written");
    let plan = runner::load_plan(&path).expect("the file loads");
    assert_eq!(plan.file(), Some(path.as_path()));

    let mut run = plan.attach().expect("the loaded plan attaches");
    run.apply(Action::Start).unwrap();
    run.apply(set("long", Scalar::Number(-7.0))).unwrap();
    assert_eq!(fixture.number("long"), -7.0);
    let report = run.close();
    assert_eq!(report.status, CleanupStatus::Restored);
    assert_eq!(report.remaining, 0);
    assert_eq!(fixture.number("long"), 7.0);
    let _ = std::fs::remove_file(&path);
}

#[test]
fn a_control_file_that_claims_another_schema_is_not_parsed_further() {
    let fixture = Fixture::start();
    let path = temp("version");
    let mut text = document(&fixture);
    text["schema_version"] = json!(0);
    std::fs::write(&path, text.to_string()).expect("the file is written");
    assert_eq!(
        ControlFile::load(&path).err(),
        Some(RunnerError::InvalidFile)
    );
    let _ = std::fs::remove_file(&path);
}
