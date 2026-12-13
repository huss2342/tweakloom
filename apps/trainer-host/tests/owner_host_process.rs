#![cfg(windows)]

//! `tweakloom-own-host` end to end: a real host process, the owned memory
//! fixture as a second real process, typed writes through `windows-owner-v1`
//! and the journal putting values back. The fixture reports what it holds
//! from inside its own address space, which is the only evidence that a
//! write crossed the process boundary. No game is involved.

use std::io::{BufRead, BufReader, Write};
use std::process::{Child, ChildStdin, ChildStdout, Command, Stdio};

use serde_json::{Value, json};
use sha2::{Digest, Sha256};
use tweakloom_trainer_host::windows_target::process_birth;
use windows_sys::Win32::Foundation::CloseHandle;
use windows_sys::Win32::System::Memory::{MEMORY_BASIC_INFORMATION, PAGE_READONLY, VirtualQueryEx};
use windows_sys::Win32::System::Threading::{OpenProcess, PROCESS_QUERY_INFORMATION};

const GAME: &str = "fixture-game";
const BUILD: &str = "1.0.0";
const MODE: &str = "single-player-offline";
const IDENTITY: &str = "return {on_set=function(id,value) if id=='boom' then error('owner-lua-failure') end; return {{binding=id,value=value}} end}";
const MARKER: &str = "D7 3A 91 5E 0C B4 62 F8";

struct Pipe {
    child: Child,
    input: Option<ChildStdin>,
    output: BufReader<ChildStdout>,
}

impl Pipe {
    fn spawn(executable: &str) -> Self {
        let mut child = Command::new(executable)
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .stderr(Stdio::null())
            .spawn()
            .expect("the process starts");
        let input = child.stdin.take();
        let output = BufReader::new(child.stdout.take().expect("piped stdout"));
        Self {
            child,
            input,
            output,
        }
    }

    fn send_line(&mut self, line: &str) {
        let input = self.input.as_mut().expect("stdin is open");
        writeln!(input, "{line}").expect("the line reaches the child");
        input.flush().unwrap();
    }

    fn line(&mut self) -> Option<Value> {
        let mut line = String::new();
        (self.output.read_line(&mut line).expect("a readable reply") > 0)
            .then(|| serde_json::from_str(line.trim_end()).expect("a JSON reply"))
    }
}

impl Drop for Pipe {
    fn drop(&mut self) {
        let _ = self.child.kill();
        let _ = self.child.wait();
    }
}

struct Fixture {
    pipe: Pipe,
    pid: u32,
    layout: Value,
}

impl Fixture {
    fn start() -> Self {
        let mut fixture = Self {
            pipe: Pipe::spawn(env!("CARGO_BIN_EXE_tweakloom-owned-memory-target")),
            pid: 0,
            layout: Value::Null,
        };
        fixture.pid = fixture.call(json!({"op": "hello"}))["pid"]
            .as_u64()
            .unwrap() as u32;
        fixture.layout = fixture.call(json!({"op": "layout"}));
        assert_eq!(
            fixture.layout["status"], "ok",
            "the fixture reports its layout"
        );
        fixture
    }

    fn call(&mut self, mut request: Value) -> Value {
        request["id"] = json!(1);
        self.pipe.send_line(&request.to_string());
        self.pipe.line().expect("the fixture replied")
    }

    fn bytes(&mut self, cell: &str) -> String {
        let reply = self.call(json!({"op": "peek", "binding": cell}));
        assert_eq!(reply["status"], "ok");
        reply["bytes"].as_str().unwrap().to_owned()
    }

    fn long(&mut self) -> i32 {
        let text = self.bytes("long");
        i32::from_le_bytes(hex(&text).try_into().unwrap())
    }

    fn float(&mut self) -> f32 {
        let text = self.bytes("float");
        f32::from_le_bytes(hex(&text).try_into().unwrap())
    }

    fn health(&mut self) -> Option<i64> {
        self.call(json!({"op": "chain-peek"}))["health"].as_i64()
    }

    fn patch(&mut self) -> String {
        self.call(json!({"op": "patch-peek"}))["bytes"]
            .as_str()
            .unwrap()
            .to_owned()
    }

    fn module(&self) -> String {
        self.layout["module"].as_str().unwrap().to_owned()
    }

    fn at(&self, cell: &str, kind: &str) -> Value {
        json!({"kind": "value", "type": kind, "module": self.module(), "offset": self.layout[cell]})
    }

    fn address(&self, key: &str) -> u64 {
        let base = u64::from_str_radix(self.layout["base"].as_str().unwrap(), 16).unwrap();
        base + u64::from_str_radix(self.layout[key].as_str().unwrap(), 16).unwrap()
    }

    fn target(&self, creation: String, permitted: &[&str]) -> Value {
        json!({
            "process_id": self.pid,
            "creation_time": creation,
            "game_id": GAME,
            "game_build": BUILD,
            "mode": MODE,
            "permitted_modes": permitted,
        })
    }

    fn creation(&self) -> String {
        process_birth(self.pid)
            .expect("the fixture is alive")
            .created
            .to_string()
    }
}

fn hex(text: &str) -> Vec<u8> {
    (0..text.len())
        .step_by(2)
        .map(|index| u8::from_str_radix(&text[index..index + 2], 16).unwrap())
        .collect()
}

struct Host {
    pipe: Pipe,
    next: u64,
}

impl Host {
    fn start() -> Self {
        Self {
            pipe: Pipe::spawn(env!("CARGO_BIN_EXE_tweakloom-own-host")),
            next: 0,
        }
    }

    fn request(&mut self, mut body: Value) -> Value {
        self.next += 1;
        body["request_id"] = json!(self.next);
        self.pipe.send_line(&body.to_string());
        let reply = self.pipe.line().expect("the host replied");
        assert_eq!(
            reply["request_id"],
            json!(self.next),
            "replies are correlated"
        );
        reply
    }

    fn init_with(&mut self, target: Value, program: &Value, locations: &Value) -> Value {
        self.request(json!({
            "op": "init",
            "target": target,
            "program": program,
            "locations": locations.to_string(),
        }))
    }

    fn init(&mut self, fixture: &Fixture, program: &Value, locations: &Value) -> Value {
        self.init_with(
            fixture.target(fixture.creation(), &[MODE]),
            program,
            locations,
        )
    }

    fn set(&mut self, control: &str, value: Value) -> Value {
        self.request(json!({"op": "set", "control_id": control, "value": value}))
    }

    fn binding(&mut self, binding: &str) -> Value {
        let observed = self.request(json!({"op": "observe"}));
        assert_eq!(observed["target"], "bound");
        observed["bindings"]
            .as_array()
            .unwrap()
            .iter()
            .find(|entry| entry["binding"] == binding)
            .cloned()
            .expect("the binding is observed")
    }

    /// Closes stdin and returns the exit status.
    fn finish(mut self) -> i32 {
        self.pipe.input = None;
        self.pipe
            .child
            .wait()
            .expect("the host exits")
            .code()
            .unwrap_or(-1)
    }
}

fn toggle() -> Value {
    json!({"kind": "toggle", "default": false})
}

fn whole(default: f64) -> Value {
    json!({"kind": "number", "default": default, "min": 0, "max": 100000, "step": 1})
}

/// Each control drives the binding of the same ID; extra `(control, binding)`
/// pairs add controls that share a binding.
fn program_with(bindings: &[(&str, Value)], extra: &[(&str, &str)], source: &str) -> Value {
    let mut controls: Vec<Value> = bindings
        .iter()
        .map(|(id, spec)| {
            json!({"id": id, "label": id, "description": "", "required_benefits": [],
                   "bindings": [id], "value": spec})
        })
        .collect();
    for (control, binding) in extra {
        let spec = &bindings.iter().find(|(id, _)| id == binding).unwrap().1;
        controls.push(
            json!({"id": control, "label": control, "description": "", "required_benefits": [],
                             "bindings": [binding], "value": spec}),
        );
    }
    json!({
        "abi": "tweakloom-lua54-v1",
        "release_id": "c".repeat(32),
        "source_sha256": format!("{:x}", Sha256::digest(source.as_bytes())),
        "source": source,
        "document": {
            "schema_version": 1,
            "controls": controls,
            "bindings": bindings.iter().map(|(id, spec)| json!({"id": id, "value": spec})).collect::<Vec<_>>(),
        }
    })
}

fn program(bindings: &[(&str, Value)]) -> Value {
    program_with(bindings, &[], IDENTITY)
}

fn locations(build: &str, bindings: Value) -> Value {
    json!({"schema_version": 1, "game_id": GAME, "builds": {build: {"bindings": bindings}}})
}

fn protection(pid: u32, address: u64) -> u32 {
    unsafe {
        let process = OpenProcess(PROCESS_QUERY_INFORMATION, 0, pid);
        assert!(!process.is_null(), "the test can query its own fixture");
        let mut info: MEMORY_BASIC_INFORMATION = std::mem::zeroed();
        let size = VirtualQueryEx(
            process,
            address as *const std::ffi::c_void,
            &mut info,
            size_of::<MEMORY_BASIC_INFORMATION>(),
        );
        CloseHandle(process);
        assert_eq!(size, size_of::<MEMORY_BASIC_INFORMATION>());
        info.Protect
    }
}

#[test]
fn module_statics_round_trip_and_cleanup_leaves_what_the_game_changed() {
    let mut fixture = Fixture::start();
    let mut host = Host::start();
    let program = program(&[("flag", toggle()), ("gold", whole(7.0))]);
    let places = locations(
        BUILD,
        json!({"flag": fixture.at("byte", "bool"), "gold": fixture.at("long", "i32")}),
    );
    let ready = host.init(&fixture, &program, &places);
    assert_eq!(ready["status"], "ready", "{ready}");
    assert_eq!(ready["authority"], "owner-local");
    assert_eq!(ready["build_key"], BUILD);
    assert_eq!(ready["identity"]["adapter_id"], "windows-owner-v1");
    assert_eq!(ready["identity"]["process_id"], fixture.pid);

    let started = host.request(json!({"op": "start"}));
    assert_eq!(
        started,
        json!({"request_id": 2, "status": "ok", "unavailable": []})
    );
    assert_eq!(host.set("flag", json!(true))["status"], "ok");
    assert_eq!(fixture.bytes("byte"), "01", "the fixture sees the toggle");
    let flag = host.binding("flag");
    assert_eq!(
        (flag["value"].clone(), flag["origin"].clone()),
        (json!(true), json!("owned"))
    );
    let gold = host.binding("gold");
    assert_eq!(
        (gold["value"].clone(), gold["origin"].clone()),
        (json!(7.0), json!("untouched"))
    );

    assert_eq!(host.set("gold", json!(500))["status"], "ok");
    assert_eq!(fixture.long(), 500);
    // The game spends some of it.
    assert_eq!(
        fixture.call(json!({"op": "poke", "binding": "long", "bytes": "c2010000"}))["status"],
        "ok"
    );
    assert_eq!(host.binding("gold")["origin"], "external");

    let restored = host.request(json!({"op": "restore"}));
    assert_eq!(restored["outcome"], "left", "{restored}");
    assert_eq!(restored["left"], json!(["gold"]));
    assert_eq!(restored["uncertain"], json!([]));
    assert_eq!(restored["cleanup"]["status"], "incomplete");
    assert_eq!(restored["cleanup"]["restored"], 1);
    assert_eq!(fixture.bytes("byte"), "00", "the toggle was put back");
    assert_eq!(fixture.long(), 450, "the game's own value was left alone");
    assert_eq!(
        host.set("flag", json!(true))["code"],
        "invalid_state",
        "restore ends execution"
    );
    assert_eq!(host.request(json!({"op": "shutdown"}))["status"], "ok");
    assert_eq!(host.finish(), 0);
}

#[test]
fn another_instance_or_mode_is_refused_before_anything_is_opened_for_writing() {
    let mut fixture = Fixture::start();
    let program = program(&[("flag", toggle()), ("gold", whole(7.0))]);
    let places = locations(
        BUILD,
        json!({"flag": fixture.at("byte", "bool"), "gold": fixture.at("long", "i32")}),
    );
    let wrong = (fixture.creation().parse::<u64>().unwrap() + 1).to_string();
    let mut host = Host::start();
    let reply = host.init_with(fixture.target(wrong, &[MODE]), &program, &places);
    assert_eq!(reply["code"], "target_changed");
    assert_eq!(host.finish(), 2);
    let mut host = Host::start();
    let reply = host.init_with(
        fixture.target(fixture.creation(), &["other-mode"]),
        &program,
        &places,
    );
    assert_eq!(reply["code"], "mode_not_permitted");
    assert_eq!(host.finish(), 2);
    assert_eq!(
        (fixture.bytes("byte"), fixture.long()),
        ("00".to_owned(), 7)
    );
}

#[test]
fn location_problems_name_the_owner_binding() {
    let fixture = Fixture::start();
    let program = program(&[("flag", toggle()), ("gold", whole(7.0))]);
    let module = fixture.module();
    let cases = [
        (
            json!({"flag": fixture.at("byte", "bool"),
                   "gold": {"kind": "value", "type": "i32", "module": "absent-module.dll", "offset": "10"}}),
            "module_missing",
            "gold",
        ),
        (
            json!({"flag": fixture.at("patch", "bool"), "gold": fixture.at("long", "i32")}),
            "location_not_writable",
            "flag",
        ),
        (
            json!({"flag": fixture.at("byte", "bool"),
                   "gold": {"kind": "value", "type": "i32", "module": module, "offset": "7fffffff"}}),
            "location_outside_module",
            "gold",
        ),
        (
            json!({"flag": fixture.at("byte", "bool"), "gold": fixture.at("long", "u8")}),
            "location_type_mismatch",
            "gold",
        ),
    ];
    for (bindings, code, binding) in cases {
        let mut host = Host::start();
        let reply = host.init(&fixture, &program, &locations(BUILD, bindings));
        assert_eq!(
            (reply["code"].clone(), reply["binding"].clone()),
            (json!(code), json!(binding)),
            "{reply}"
        );
        assert_eq!(host.finish(), 2);
    }
    let mut host = Host::start();
    let unlisted = locations(
        "9.9.9",
        json!({"flag": fixture.at("byte", "bool"), "gold": fixture.at("long", "i32")}),
    );
    assert_eq!(
        host.init(&fixture, &program, &unlisted)["code"],
        "build_unlisted"
    );
}

#[test]
fn a_value_the_cell_cannot_hold_is_refused_without_a_write() {
    let mut fixture = Fixture::start();
    let mut host = Host::start();
    let speed = json!({"kind": "number", "default": 1.5, "min": 0, "max": 8, "step": 0.1});
    let program = program(&[("speed", speed)]);
    let ready = host.init(
        &fixture,
        &program,
        &locations(BUILD, json!({"speed": fixture.at("float", "f32")})),
    );
    assert_eq!(ready["status"], "ready", "{ready}");
    host.request(json!({"op": "start"}));
    let refused = host.set("speed", json!(0.1));
    assert_eq!(
        (
            refused["code"].clone(),
            refused["binding"].clone(),
            refused["usable"].clone()
        ),
        (json!("value_unrepresentable"), json!("speed"), json!(true))
    );
    assert_eq!(fixture.float(), 1.5, "nothing was written");
    assert_eq!(host.set("speed", json!(0.5))["status"], "ok");
    assert_eq!(fixture.float(), 0.5);
    assert_eq!(host.request(json!({"op": "restore"}))["outcome"], "clean");
    assert_eq!(fixture.float(), 1.5);
}

#[test]
fn losing_the_caller_still_restores_and_a_script_failure_keeps_restoration() {
    let mut fixture = Fixture::start();
    let places = locations(BUILD, json!({"flag": fixture.at("byte", "bool")}));
    let mut host = Host::start();
    host.init(&fixture, &program(&[("flag", toggle())]), &places);
    host.request(json!({"op": "start"}));
    host.set("flag", json!(true));
    assert_eq!(fixture.bytes("byte"), "01");
    assert_eq!(host.finish(), 0, "EOF restores and exits cleanly");
    assert_eq!(fixture.bytes("byte"), "00");

    let mut host = Host::start();
    host.init(
        &fixture,
        &program_with(&[("flag", toggle())], &[("boom", "flag")], IDENTITY),
        &places,
    );
    host.request(json!({"op": "start"}));
    host.set("flag", json!(true));
    let failed = host.set("boom", json!(false));
    assert_eq!(
        (failed["code"].clone(), failed["usable"].clone()),
        (json!("script_failed"), json!(false))
    );
    assert_eq!(
        fixture.bytes("byte"),
        "01",
        "the failed proposal wrote nothing"
    );
    assert_eq!(host.request(json!({"op": "restore"}))["outcome"], "clean");
    assert_eq!(fixture.bytes("byte"), "00");

    let mut host = Host::start();
    host.init(&fixture, &program(&[("flag", toggle())]), &places);
    host.request(json!({"op": "start"}));
    host.set("flag", json!(true));
    host.pipe.send_line("{not json");
    assert_eq!(host.pipe.line().unwrap()["code"], "invalid_frame");
    assert_eq!(host.finish(), 2);
    assert_eq!(
        fixture.bytes("byte"),
        "00",
        "a broken caller still gets restoration"
    );
}

#[test]
fn pointer_links_find_the_object_where_it_is_now() {
    let mut fixture = Fixture::start();
    let mut host = Host::start();
    let health = json!({"kind": "value", "type": "i32", "module": fixture.module(),
                        "offset": fixture.layout["root"], "pointers": ["8", "10"]});
    let program = program(&[("flag", toggle()), ("health", whole(100.0))]);
    let ready = host.init(
        &fixture,
        &program,
        &locations(
            BUILD,
            json!({"flag": fixture.at("byte", "bool"), "health": health}),
        ),
    );
    assert_eq!(
        ready["status"], "ready",
        "an absent object does not refuse the attach: {ready}"
    );
    assert_eq!(
        host.request(json!({"op": "start"}))["unavailable"],
        json!(["health"])
    );
    let absent = host.set("health", json!(999));
    assert_eq!(
        (absent["code"].clone(), absent["usable"].clone()),
        (json!("unresolved"), json!(true))
    );
    assert_eq!(
        host.set("flag", json!(true))["status"],
        "ok",
        "the session stayed usable"
    );
    assert_eq!(host.binding("health")["reading"], "unresolved");

    assert_eq!(
        fixture.call(json!({"op": "chain-make", "health": 100}))["status"],
        "ok"
    );
    assert_eq!(host.set("health", json!(999))["status"], "ok");
    assert_eq!(fixture.health(), Some(999));
    // The game replaces the object; the links now lead somewhere else.
    fixture.call(json!({"op": "chain-make", "health": 100}));
    let moved = host.binding("health");
    assert_eq!(
        (moved["value"].clone(), moved["origin"].clone()),
        (json!(100.0), json!("original"))
    );
    assert_eq!(host.set("health", json!(555))["status"], "ok");
    assert_eq!(fixture.health(), Some(555));
    let restored = host.request(json!({"op": "restore"}));
    assert_eq!(restored["outcome"], "clean", "{restored}");
    assert_eq!(fixture.health(), Some(100));
    assert_eq!(fixture.bytes("byte"), "00");

    let mut host = Host::start();
    let health = json!({"kind": "value", "type": "i32", "module": fixture.module(),
                        "offset": fixture.layout["root"], "pointers": ["8", "10"]});
    host.init(
        &fixture,
        &program,
        &locations(
            BUILD,
            json!({"flag": fixture.at("byte", "bool"), "health": health}),
        ),
    );
    host.request(json!({"op": "start"}));
    assert_eq!(host.set("health", json!(42))["status"], "ok");
    fixture.call(json!({"op": "chain-drop"}));
    let restored = host.request(json!({"op": "restore"}));
    assert_eq!(
        (restored["outcome"].clone(), restored["left"].clone()),
        (json!("left"), json!(["health"])),
        "a value whose object is gone is left, not guessed at: {restored}"
    );
}

#[test]
fn a_patch_found_by_pattern_toggles_image_bytes_and_restores_protection() {
    let mut fixture = Fixture::start();
    let mut host = Host::start();
    let original = fixture.patch();
    assert!(original.ends_with("894110c3"), "{original}");
    let site = fixture.address("patch") + 8;
    assert_eq!(protection(fixture.pid, site), PAGE_READONLY);
    let god = json!({"kind": "patch", "module": fixture.module(), "pattern": format!("{MARKER} 89 ?? 10"),
                     "offset": "8", "original": "89 41 10", "patched": "90 90 90"});
    let program = program(&[("god", toggle())]);
    let ready = host.init(&fixture, &program, &locations("any", json!({"god": god})));
    assert_eq!(ready["status"], "ready", "{ready}");
    assert_eq!(
        ready["build_key"], "any",
        "a pattern-only entry serves any build"
    );
    host.request(json!({"op": "start"}));
    assert_eq!(host.set("god", json!(true))["status"], "ok");
    assert!(fixture.patch().ends_with("909090c3"));
    assert_eq!(
        protection(fixture.pid, site),
        PAGE_READONLY,
        "the protection change was put back"
    );
    let observed = host.binding("god");
    assert_eq!(
        (observed["kind"].clone(), observed["value"].clone()),
        (json!("patch"), json!(true))
    );
    assert_eq!(host.set("god", json!(false))["status"], "ok");
    assert_eq!(fixture.patch(), original);
    assert_eq!(host.set("god", json!(true))["status"], "ok");
    assert_eq!(host.request(json!({"op": "restore"}))["outcome"], "clean");
    assert_eq!(fixture.patch(), original);
    assert_eq!(protection(fixture.pid, site), PAGE_READONLY);
}

#[test]
fn a_pattern_must_match_exactly_once_and_hold_a_known_byte_run() {
    let fixture = Fixture::start();
    let program = program(&[("god", toggle())]);
    let patch = |pattern: &str, original: &str| {
        json!({"god": {"kind": "patch", "module": fixture.module(), "pattern": pattern,
                       "offset": "8", "original": original, "patched": "90 90 90"}})
    };
    let cases = [
        (
            patch("00 00 00 00 00 00 00 00", "89 41 10"),
            "pattern_ambiguous",
        ),
        (
            patch(&format!("{MARKER} 89 41 11"), "89 41 10"),
            "pattern_not_found",
        ),
        (
            patch(&format!("{MARKER} 89 ?? 10"), "89 41 11"),
            "patch_mismatch",
        ),
    ];
    for (bindings, code) in cases {
        let mut host = Host::start();
        let reply = host.init(&fixture, &program, &locations(BUILD, bindings));
        assert_eq!(
            (reply["code"].clone(), reply["binding"].clone()),
            (json!(code), json!("god")),
            "{reply}"
        );
        assert_eq!(host.finish(), 2);
    }
}

fn wait_for(mut check: impl FnMut() -> bool) -> bool {
    let deadline = std::time::Instant::now() + std::time::Duration::from_secs(5);
    while std::time::Instant::now() < deadline {
        if check() {
            return true;
        }
        std::thread::sleep(std::time::Duration::from_millis(40));
    }
    false
}

#[test]
fn a_control_without_a_location_is_unavailable_while_the_rest_runs() {
    let mut fixture = Fixture::start();
    let mut host = Host::start();
    let program = program(&[("flag", toggle()), ("gold", whole(7.0))]);
    let ready = host.init(
        &fixture,
        &program,
        &locations(BUILD, json!({"flag": fixture.at("byte", "bool")})),
    );
    assert_eq!(ready["status"], "ready", "{ready}");
    assert_eq!(ready["unlocated"], json!(["gold"]));
    assert_eq!(
        host.request(json!({"op": "start"}))["unavailable"],
        json!(["gold"])
    );
    let refused = host.set("gold", json!(9));
    assert_eq!(
        (refused["code"].clone(), refused["usable"].clone()),
        (json!("unresolved"), json!(true))
    );
    assert_eq!(host.set("flag", json!(true))["status"], "ok");
    assert_eq!(fixture.bytes("byte"), "01");
    let gold = host.binding("gold");
    assert_eq!(
        (gold["located"].clone(), gold["reading"].clone()),
        (json!(false), json!("unresolved"))
    );
    assert_eq!(host.binding("flag")["located"], true);
    assert_eq!(host.request(json!({"op": "restore"}))["outcome"], "clean");
    assert_eq!(fixture.bytes("byte"), "00");
}

#[test]
fn a_held_value_comes_back_after_the_game_changes_it_and_stop_restores_the_original() {
    let mut fixture = Fixture::start();
    let mut host = Host::start();
    let program = program(&[("flag", toggle()), ("gold", whole(7.0))]);
    let places = locations(
        BUILD,
        json!({"flag": fixture.at("byte", "bool"), "gold": fixture.at("long", "i32")}),
    );
    assert_eq!(host.init(&fixture, &program, &places)["status"], "ready");
    host.request(json!({"op": "start"}));
    let held =
        host.request(json!({"op": "hold", "control_id": "gold", "value": 500, "interval_ms": 100}));
    assert_eq!(
        (held["held"].clone(), held["applied"].clone()),
        (json!(true), json!(true)),
        "{held}"
    );
    assert_eq!(fixture.long(), 500);
    // The game spends gold; the hold puts it back on its own.
    fixture.call(json!({"op": "poke", "binding": "long", "bytes": "c2010000"}));
    assert!(
        wait_for(|| fixture.long() == 500),
        "the hold re-applied the value"
    );
    // Setting a held control changes what it is held at.
    assert_eq!(host.set("gold", json!(600))["status"], "ok");
    fixture.call(json!({"op": "poke", "binding": "long", "bytes": "c2010000"}));
    assert!(wait_for(|| fixture.long() == 600));
    let observed = host.request(json!({"op": "observe"}));
    assert_eq!(observed["holds"][0]["control_id"], "gold");
    assert_eq!(observed["holds"][0]["value"].as_f64(), Some(600.0));
    assert_eq!(observed["holds"][0]["interval_ms"], 100);
    // A held toggle stays on even when the game turns it off.
    assert_eq!(
        host.request(
            json!({"op": "hold", "control_id": "flag", "value": true, "interval_ms": 100})
        )["held"],
        true
    );
    fixture.call(json!({"op": "poke", "binding": "byte", "bytes": "00"}));
    assert!(wait_for(|| fixture.bytes("byte") == "01"));
    // The game moves gold just before stop: the last tick makes it ours again,
    // so restore still finds our value and puts the original back.
    fixture.call(json!({"op": "poke", "binding": "long", "bytes": "c2010000"}));
    let restored = host.request(json!({"op": "restore"}));
    assert_eq!(restored["outcome"], "clean", "{restored}");
    assert_eq!(
        (fixture.long(), fixture.bytes("byte")),
        (7, "00".to_owned())
    );
    assert_eq!(
        host.request(json!({"op": "observe"}))["holds"],
        json!([]),
        "restore ends every hold"
    );
}

#[test]
fn a_released_hold_stops_and_hold_requests_are_bounded() {
    let mut fixture = Fixture::start();
    let mut host = Host::start();
    let program = program(&[("gold", whole(7.0))]);
    assert_eq!(
        host.init(
            &fixture,
            &program,
            &locations(BUILD, json!({"gold": fixture.at("long", "i32")}))
        )["status"],
        "ready"
    );
    host.request(json!({"op": "start"}));
    for interval in [50, 6000] {
        let refused = host.request(
            json!({"op": "hold", "control_id": "gold", "value": 1, "interval_ms": interval}),
        );
        assert_eq!(
            (refused["code"].clone(), refused["usable"].clone()),
            (json!("invalid_hold"), json!(true))
        );
    }
    let unknown = host.request(json!({"op": "hold", "control_id": "nope", "value": 1}));
    assert_eq!(
        (unknown["code"].clone(), unknown["usable"].clone()),
        (json!("invalid_action"), json!(true))
    );
    assert_eq!(fixture.long(), 7, "refused holds wrote nothing");
    host.request(json!({"op": "hold", "control_id": "gold", "value": 300, "interval_ms": 100}));
    let released = host.request(json!({"op": "release", "control_id": "gold"}));
    assert_eq!(
        (released["held"].clone(), released["released"].clone()),
        (json!(false), json!(true))
    );
    fixture.call(json!({"op": "poke", "binding": "long", "bytes": "c2010000"}));
    std::thread::sleep(std::time::Duration::from_millis(400));
    assert_eq!(fixture.long(), 450, "a released value is left to the game");
}

#[test]
fn a_hold_on_an_absent_object_applies_once_it_exists() {
    let mut fixture = Fixture::start();
    let mut host = Host::start();
    let health = json!({"kind": "value", "type": "i32", "module": fixture.module(),
                        "offset": fixture.layout["root"], "pointers": ["8", "10"]});
    let program = program(&[("health", whole(100.0))]);
    assert_eq!(
        host.init(
            &fixture,
            &program,
            &locations(BUILD, json!({"health": health}))
        )["status"],
        "ready"
    );
    host.request(json!({"op": "start"}));
    let held = host
        .request(json!({"op": "hold", "control_id": "health", "value": 999, "interval_ms": 100}));
    assert_eq!(
        (held["held"].clone(), held["applied"].clone()),
        (json!(true), json!(false))
    );
    fixture.call(json!({"op": "chain-make", "health": 100}));
    assert!(
        wait_for(|| fixture.health() == Some(999)),
        "the hold applied once the object existed"
    );
    assert_eq!(host.request(json!({"op": "restore"}))["outcome"], "clean");
    assert_eq!(fixture.health(), Some(100));
}

// Several mods on one game process. Each mod has its own Lua engine and
// journal; the claims ledger keeps per-mod undo exact where two mods write
// the same memory.

impl Host {
    fn attach(&mut self, fixture: &Fixture) -> Value {
        self.request(json!({"op": "attach", "target": fixture.target(fixture.creation(), &[MODE])}))
    }

    fn load(&mut self, owner: &str, program: &Value, locations: &Value) -> Value {
        self.request(json!({
            "op": "load", "mod": owner, "program": program, "locations": locations.to_string(),
        }))
    }

    fn on(&mut self, owner: &str, mut body: Value) -> Value {
        body["mod"] = json!(owner);
        self.request(body)
    }

    fn set_in(&mut self, owner: &str, control: &str, value: Value) -> Value {
        self.on(
            owner,
            json!({"op": "set", "control_id": control, "value": value}),
        )
    }

    fn share_in(&mut self, owner: &str, control: &str, value: Value) -> Value {
        self.on(
            owner,
            json!({"op": "set", "control_id": control, "value": value, "share": true}),
        )
    }
}

/// Two mods that both write the fixture's `long` cell as their `gold`.
fn rivals(fixture: &mut Fixture, host: &mut Host) {
    assert_eq!(host.attach(fixture)["status"], "attached");
    let gold = program(&[("gold", whole(7.0))]);
    let places = locations(BUILD, json!({"gold": fixture.at("long", "i32")}));
    for owner in ["a", "b"] {
        let ready = host.load(owner, &gold, &places);
        assert_eq!(
            (ready["status"].clone(), ready["mod"].clone()),
            (json!("ready"), json!(owner)),
            "{ready}"
        );
        assert_eq!(host.on(owner, json!({"op": "start"}))["status"], "ok");
    }
    assert_eq!(fixture.long(), 7);
}

#[test]
fn two_mods_share_one_process_and_each_restore_undoes_only_its_own() {
    let mut fixture = Fixture::start();
    let mut host = Host::start();
    assert_eq!(
        host.attach(&fixture)["identity"]["adapter_id"],
        "windows-owner-v1"
    );
    let flag = program(&[("flag", toggle())]);
    let gold = program(&[("gold", whole(7.0))]);
    let flag_at = locations(BUILD, json!({"flag": fixture.at("byte", "bool")}));
    let gold_at = locations(BUILD, json!({"gold": fixture.at("long", "i32")}));
    assert_eq!(host.load("flags", &flag, &flag_at)["status"], "ready");
    assert_eq!(host.load("money", &gold, &gold_at)["status"], "ready");
    for owner in ["flags", "money"] {
        assert_eq!(host.on(owner, json!({"op": "start"}))["status"], "ok");
    }
    assert_eq!(host.set_in("flags", "flag", json!(true))["status"], "ok");
    assert_eq!(host.set_in("money", "gold", json!(500))["status"], "ok");
    assert_eq!(
        (fixture.bytes("byte"), fixture.long()),
        ("01".to_owned(), 500)
    );
    assert_eq!(
        host.set_in("money", "flag", json!(false))["code"],
        "invalid_action",
        "a mod drives only its own controls"
    );

    let restored = host.on("money", json!({"op": "restore"}));
    assert_eq!(
        (restored["mod"].clone(), restored["outcome"].clone()),
        (json!("money"), json!("clean")),
        "{restored}"
    );
    assert_eq!(
        (fixture.bytes("byte"), fixture.long()),
        ("01".to_owned(), 7),
        "only that mod's change was undone"
    );
    assert_eq!(
        host.set_in("money", "gold", json!(9))["code"],
        "invalid_state"
    );
    assert_eq!(
        host.set_in("flags", "flag", json!(false))["status"],
        "ok",
        "the other mod keeps running"
    );
    assert_eq!(host.set_in("flags", "flag", json!(true))["status"], "ok");
    assert_eq!(
        host.request(json!({"op": "shutdown"}))["code"],
        "invalid_state",
        "a mod is still running"
    );

    // A stopped mod can be loaded again under its name.
    assert_eq!(host.load("money", &gold, &gold_at)["status"], "ready");
    assert_eq!(host.on("money", json!({"op": "start"}))["status"], "ok");
    assert_eq!(host.set_in("money", "gold", json!(42))["status"], "ok");
    let all = host.request(json!({"op": "restore"}));
    assert_eq!(all["outcome"], "clean", "{all}");
    assert_eq!(all["mods"].as_array().unwrap().len(), 2);
    assert_eq!(
        (fixture.bytes("byte"), fixture.long()),
        ("00".to_owned(), 7)
    );
    assert_eq!(host.request(json!({"op": "shutdown"}))["status"], "ok");
    assert_eq!(host.finish(), 0);
}

#[test]
fn a_write_over_another_mods_change_asks_first_and_undo_is_exact_in_either_order() {
    for lower_first in [true, false] {
        let mut fixture = Fixture::start();
        let mut host = Host::start();
        rivals(&mut fixture, &mut host);
        assert_eq!(host.set_in("a", "gold", json!(999))["status"], "ok");
        let asked = host.set_in("b", "gold", json!(5));
        assert_eq!(asked["code"], "claimed", "{asked}");
        assert_eq!(asked["usable"], true);
        assert_eq!(asked["binding"], "gold");
        assert_eq!(
            asked["holder"],
            json!({"mod": "a", "binding": "gold", "control_id": "gold"})
        );
        assert_eq!(fixture.long(), 999, "nothing was written");
        let shared = host.share_in("b", "gold", json!(5));
        assert_eq!(shared["status"], "ok", "{shared}");
        assert_eq!(shared["shared"][0]["holder"]["mod"], "a");
        assert_eq!(fixture.long(), 5);
        let observed = host.on("a", json!({"op": "observe"}));
        assert_eq!(
            observed["bindings"][0]["holder"]["mod"], "b",
            "a's change is covered by b's"
        );
        if lower_first {
            // The covered mod stops first: nothing is written, and b now owes
            // the true original.
            assert_eq!(host.on("a", json!({"op": "restore"}))["outcome"], "clean");
            assert_eq!(fixture.long(), 5, "b's change stays while b runs");
            assert_eq!(host.on("b", json!({"op": "restore"}))["outcome"], "clean");
        } else {
            assert_eq!(host.on("b", json!({"op": "restore"}))["outcome"], "clean");
            assert_eq!(fixture.long(), 999, "a's change is back while a runs");
            assert_eq!(host.on("a", json!({"op": "restore"}))["outcome"], "clean");
        }
        assert_eq!(fixture.long(), 7, "the true original is back");
        assert_eq!(host.request(json!({"op": "shutdown"}))["status"], "ok");
        assert_eq!(host.finish(), 0);
    }
}

#[test]
fn a_covered_mod_that_writes_again_moves_on_top_and_undo_stays_exact() {
    let mut fixture = Fixture::start();
    let mut host = Host::start();
    rivals(&mut fixture, &mut host);
    host.set_in("a", "gold", json!(999));
    host.share_in("b", "gold", json!(5));
    assert_eq!(
        host.set_in("a", "gold", json!(77))["code"],
        "claimed",
        "b's change is in effect now"
    );
    assert_eq!(host.share_in("a", "gold", json!(77))["status"], "ok");
    assert_eq!(fixture.long(), 77);
    assert_eq!(host.on("b", json!({"op": "restore"}))["outcome"], "clean");
    assert_eq!(fixture.long(), 77, "a is on top, so b writes nothing");
    assert_eq!(host.on("a", json!({"op": "restore"}))["outcome"], "clean");
    assert_eq!(fixture.long(), 7);
}

#[test]
fn turning_the_other_off_first_needs_no_sharing() {
    let mut fixture = Fixture::start();
    let mut host = Host::start();
    assert_eq!(host.attach(&fixture)["status"], "attached");
    let flag = program(&[("flag", toggle())]);
    let places = locations(BUILD, json!({"flag": fixture.at("byte", "bool")}));
    for owner in ["a", "b"] {
        assert_eq!(host.load(owner, &flag, &places)["status"], "ready");
        assert_eq!(host.on(owner, json!({"op": "start"}))["status"], "ok");
    }
    assert_eq!(host.set_in("a", "flag", json!(true))["status"], "ok");
    assert_eq!(host.set_in("b", "flag", json!(true))["code"], "claimed");
    // "Turn that off and use this": the other toggle goes back first.
    assert_eq!(host.set_in("a", "flag", json!(false))["status"], "ok");
    assert_eq!(
        host.set_in("b", "flag", json!(true))["status"],
        "ok",
        "a's change is no longer in effect"
    );
    assert_eq!(fixture.bytes("byte"), "01");
    assert_eq!(
        host.set_in("a", "flag", json!(true))["code"],
        "claimed",
        "now b holds it"
    );
    let all = host.request(json!({"op": "restore"}));
    assert_eq!(all["outcome"], "clean", "{all}");
    assert_eq!(fixture.bytes("byte"), "00");
}

#[test]
fn a_covered_hold_pauses_and_resumes_when_the_covering_mod_stops() {
    let mut fixture = Fixture::start();
    let mut host = Host::start();
    rivals(&mut fixture, &mut host);
    let held = host.on(
        "a",
        json!({"op": "hold", "control_id": "gold", "value": 600, "interval_ms": 100}),
    );
    assert_eq!(held["applied"], true, "{held}");
    let refused = host.on(
        "b",
        json!({"op": "hold", "control_id": "gold", "value": 5, "interval_ms": 100}),
    );
    assert_eq!(refused["code"], "claimed", "a hold asks first too");
    assert_eq!(host.share_in("b", "gold", json!(5))["status"], "ok");
    std::thread::sleep(std::time::Duration::from_millis(450));
    assert_eq!(
        fixture.long(),
        5,
        "the covered hold does not fight the later write"
    );
    assert!(wait_for(|| host.on("a", json!({"op": "observe"}))["holds"]
        [0]["last"]
        == "paused"));
    assert_eq!(host.on("b", json!({"op": "restore"}))["outcome"], "clean");
    assert_eq!(fixture.long(), 600, "b put a's value back");
    // The game spends gold: a's hold is active again and re-applies it.
    fixture.call(json!({"op": "poke", "binding": "long", "bytes": "c2010000"}));
    assert!(wait_for(|| fixture.long() == 600), "the hold resumed");
    assert_eq!(host.on("a", json!({"op": "restore"}))["outcome"], "clean");
    assert_eq!(fixture.long(), 7);
}

#[test]
fn a_partial_overlap_asks_first_and_reports_what_it_cannot_undo() {
    let mut fixture = Fixture::start();
    let mut host = Host::start();
    assert_eq!(host.attach(&fixture)["status"], "attached");
    let gold = program(&[("gold", whole(7.0))]);
    let low = program(&[(
        "low",
        json!({"kind": "number", "default": 7, "min": 0, "max": 255, "step": 1}),
    )]);
    let gold_at = locations(BUILD, json!({"gold": fixture.at("long", "i32")}));
    let low_at = locations(BUILD, json!({"low": fixture.at("long", "u8")}));
    assert_eq!(host.load("a", &gold, &gold_at)["status"], "ready");
    assert_eq!(host.load("b", &low, &low_at)["status"], "ready");
    for owner in ["a", "b"] {
        assert_eq!(host.on(owner, json!({"op": "start"}))["status"], "ok");
    }
    assert_eq!(host.set_in("a", "gold", json!(999))["status"], "ok");
    assert_eq!(
        host.set_in("b", "low", json!(1))["code"],
        "claimed",
        "a wider write covers this byte"
    );
    assert_eq!(host.share_in("b", "low", json!(1))["status"], "ok");
    assert_eq!(fixture.long(), 0x301);
    // Not stacked: undo is compare-and-swap per mod, and says so honestly.
    let first = host.on("a", json!({"op": "restore"}));
    assert_eq!(
        (first["outcome"].clone(), first["left"].clone()),
        (json!("left"), json!(["gold"])),
        "{first}"
    );
    assert_eq!(host.on("b", json!({"op": "restore"}))["outcome"], "clean");
    assert_eq!(
        fixture.long(),
        999,
        "a's value stays: restart the game to fully undo"
    );
}

#[test]
fn losing_the_caller_restores_every_mod() {
    let mut fixture = Fixture::start();
    let mut host = Host::start();
    rivals(&mut fixture, &mut host);
    host.set_in("a", "gold", json!(999));
    host.share_in("b", "gold", json!(5));
    assert_eq!(host.finish(), 0);
    assert_eq!(fixture.long(), 7);
}

#[test]
fn mod_names_states_and_builds_are_checked() {
    let fixture = Fixture::start();
    let mut host = Host::start();
    assert_eq!(host.attach(&fixture)["status"], "attached");
    let gold = program(&[("gold", whole(7.0))]);
    let places = locations(BUILD, json!({"gold": fixture.at("long", "i32")}));
    assert_eq!(host.load("Bad_Name", &gold, &places)["code"], "invalid_mod");
    assert_eq!(host.load("a", &gold, &places)["status"], "ready");
    assert_eq!(
        host.load("a", &gold, &places)["code"],
        "invalid_state",
        "a running mod is not replaced"
    );
    let elsewhere = locations("2.0.0", json!({"gold": fixture.at("long", "i32")}));
    assert_eq!(
        host.load("other-build", &gold, &elsewhere)["code"],
        "build_unlisted"
    );
    assert_eq!(
        host.on("missing", json!({"op": "start"}))["code"],
        "unknown_mod"
    );
    assert_eq!(
        host.on("missing", json!({"op": "observe"}))["code"],
        "unknown_mod"
    );
}
