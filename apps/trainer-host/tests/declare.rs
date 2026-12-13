//! Code-first Lua mods (multi-mod E5/D): `describe` reports what a mod's own
//! file declares, with line numbers for every problem, without any game; the
//! engine then runs the same file unchanged. Fictional mods only.

use serde_json::{Value, json};
use sha2::{Digest, Sha256};
use tweakloom_trainer_host::{
    declare::describe,
    engine::Engine,
    locations,
    model::{Action, BindingValue, Program, Scalar},
};

const MOD: &str = r#"local mod = tweakloom.mod { name = "Field Kit", game = "example-game" }

mod.location("gold", { build = "555", type = "i32", module = "Game.exe", offset = 0x10 })
mod.location("health", { build = "555", type = "f32", module = "Game.exe", offset = 0x200, pointers = { 0x8, -0x18 } })
mod.patch("god", { build = "any", module = "Game.exe", pattern = "48 8B 05 ?? ?? ?? ?? 89",
  original = "48 8B 05", patched = "90 90 90" })

mod.number("gold", { label = "Gold", min = 0, max = 9999, step = 1 })
mod.slider("health", { label = "Health", min = 0, max = 100, step = 0.5, default = 100 })
mod.toggle("god-mode", { label = "God mode", description = "Nothing hurts", bindings = { "god" } })

return mod.program()
"#;

fn problems(reply: &Value) -> Vec<(Option<u64>, String)> {
    assert_eq!(reply["ok"], false, "{reply}");
    reply["problems"]
        .as_array()
        .unwrap()
        .iter()
        .map(|p| (p["line"].as_u64(), p["code"].as_str().unwrap().to_owned()))
        .collect()
}

fn program(source: &str, document: &Value) -> Program {
    serde_json::from_value(json!({
        "abi": "tweakloom-lua54-v1", "release_id": "b".repeat(32),
        "source_sha256": format!("{:x}", Sha256::digest(source.as_bytes())),
        "source": source, "document": document,
    }))
    .unwrap()
}

fn snapshot(values: Value) -> Vec<BindingValue> {
    serde_json::from_value(values).unwrap()
}

#[test]
fn a_code_first_file_describes_its_controls_bindings_and_locations() {
    let reply = describe(MOD);
    assert_eq!(reply["ok"], true, "{reply}");
    assert_eq!(
        (reply["name"].clone(), reply["game"].clone()),
        (json!("Field Kit"), json!("example-game"))
    );
    let document = &reply["document"];
    assert_eq!(
        document["controls"],
        json!([
            {"id": "gold", "label": "Gold", "description": "", "required_benefits": [], "bindings": ["gold"],
             "value": {"kind": "number", "default": 0.0, "min": 0.0, "max": 9999.0, "step": 1.0}},
            {"id": "health", "label": "Health", "description": "", "required_benefits": [], "bindings": ["health"],
             "value": {"kind": "slider", "default": 100.0, "min": 0.0, "max": 100.0, "step": 0.5}},
            {"id": "god-mode", "label": "God mode", "description": "Nothing hurts", "required_benefits": [],
             "bindings": ["god"], "value": {"kind": "toggle", "default": false}},
        ])
    );
    assert_eq!(
        document["bindings"]
            .as_array()
            .unwrap()
            .iter()
            .map(|b| b["id"].as_str().unwrap())
            .collect::<Vec<_>>(),
        ["gold", "health", "god"]
    );
    assert_eq!(
        reply["lines"],
        json!([{"control": "gold", "line": 8}, {"control": "health", "line": 9},
        {"control": "god-mode", "line": 10}])
    );
    let text = reply["locations"].as_str().unwrap();
    let file: Value = serde_json::from_str(text).unwrap();
    assert_eq!(
        file["builds"]["555"]["bindings"]["health"],
        json!({"kind": "value", "type": "f32", "module": "Game.exe", "offset": "0x200", "pointers": ["0x8", "-0x18"]})
    );
    assert_eq!(
        file["builds"]["any"]["bindings"]["god"]["pattern"],
        "48 8B 05 ?? ?? ?? ?? 89"
    );
    // The host's own rules accept it for the declared build.
    let program = program(MOD, document);
    assert!(
        locations::select(
            locations::parse(text).unwrap(),
            "example-game",
            "555",
            &program.document
        )
        .is_ok()
    );
}

#[test]
fn the_engine_runs_the_same_file_and_the_default_writes_each_binding() {
    let reply = describe(MOD);
    let mut engine =
        Engine::new(program(MOD, &reply["document"])).expect("the described file runs");
    let start = snapshot(
        json!([{"binding": "gold", "value": 7}, {"binding": "health", "value": 100}, {"binding": "god", "value": false}]),
    );
    assert!(
        engine
            .execute(Action::Start, start, vec![])
            .unwrap()
            .is_empty()
    );
    // A set sees exactly the bindings its control lists.
    let god = snapshot(json!([{"binding": "god", "value": false}]));
    let effects = engine
        .execute(
            Action::Set {
                control_id: "god-mode".into(),
                value: Scalar::Bool(true),
            },
            god,
            vec![],
        )
        .unwrap();
    assert_eq!(
        serde_json::to_value(effects).unwrap(),
        json!([{"binding": "god", "value": true}])
    );
}

#[test]
fn a_custom_on_set_replaces_the_default() {
    let source = r#"local mod = tweakloom.mod { name = "Doubler" }
mod.number("gold", { label = "Gold", min = 0, max = 100, step = 1 })
function mod.on_set(id, value) return { { binding = "gold", value = value * 2 } } end
return mod.program()
"#;
    let reply = describe(source);
    assert_eq!(reply["ok"], true, "{reply}");
    assert!(
        reply["locations"].is_null(),
        "locations can live in locations.json instead"
    );
    let mut engine = Engine::new(program(source, &reply["document"])).unwrap();
    let state = snapshot(json!([{"binding": "gold", "value": 1}]));
    engine
        .execute(Action::Start, state.clone(), vec![])
        .unwrap();
    let effects = engine
        .execute(
            Action::Set {
                control_id: "gold".into(),
                value: Scalar::Number(21.0),
            },
            state,
            vec![],
        )
        .unwrap();
    assert_eq!(
        serde_json::to_value(effects).unwrap(),
        json!([{"binding": "gold", "value": 42.0}])
    );
}

#[test]
fn syntax_and_runtime_errors_name_their_line() {
    assert_eq!(
        problems(&describe(
            "local mod = tweakloom.mod {}\nmod.toggle(\"a\"\nreturn mod.program()\n"
        )),
        [(Some(3), "script_failed".to_owned())]
    );
    let reply =
        describe("local mod = tweakloom.mod {}\n\nmissing_function()\nreturn mod.program()\n");
    assert_eq!(problems(&reply), [(Some(3), "script_failed".to_owned())]);
    assert!(
        reply["problems"][0]["message"]
            .as_str()
            .unwrap()
            .contains("missing_function")
    );
}

#[test]
fn declaration_problems_are_all_reported_with_their_lines() {
    let source = r#"local mod = tweakloom.mod { name = "Broken", game = "example-game" }
mod.toggle("Bad Id")
mod.number("gold", { label = "Gold" })
mod.toggle("fly")
mod.toggle("fly")
mod.location("fly", { build = "555", type = "bool" })
mod.slider("speed", { min = 0, max = 10, step = 0, default = 1 })
return mod.program()
"#;
    assert_eq!(
        problems(&describe(source)),
        [
            (Some(2), "control_invalid".to_owned()),
            (Some(3), "control_invalid".to_owned()),
            (Some(5), "control_duplicate".to_owned()),
            (Some(6), "location_invalid".to_owned()),
            (Some(7), "control_invalid".to_owned()),
        ]
    );
}

#[test]
fn select_text_and_binding_declarations_report_their_lines() {
    let source = r#"local mod = tweakloom.mod { name = "Kinds" }
mod.select("weather", { label = "Weather", options = { { value = "clear" } }, default = "snow" })
mod.text("nickname", { label = "Nickname", max_length = 0 })
mod.binding("speed", { kind = "dial" })
mod.binding("speed", { kind = "toggle" })
mod.binding("speed", { kind = "toggle" })
mod.toggle("fly", { required_benefits = { "Bad" } })
return mod.program()
"#;
    assert_eq!(
        problems(&describe(source)),
        [
            (Some(2), "control_invalid".to_owned()),
            (Some(3), "control_invalid".to_owned()),
            (Some(4), "binding_invalid".to_owned()),
            (Some(6), "binding_duplicate".to_owned()),
            (Some(7), "control_invalid".to_owned()),
        ]
    );
    // The same kinds, declared well; options default to their first value.
    let fixed = r#"local mod = tweakloom.mod { name = "Kinds" }
mod.select("weather", { label = "Weather", options = { { value = "clear", label = "Clear" }, { value = "rain" } } })
mod.text("nickname", { label = "Nickname", bindings = {} })
mod.binding("weather", { kind = "select", options = { { value = "clear", label = "Clear" } } })
return mod.program()
"#;
    let reply = describe(fixed);
    assert_eq!(reply["ok"], true, "{reply}");
    assert_eq!(
        reply["document"]["controls"][0]["value"],
        json!({"kind": "select", "default": "clear", "options": [
            {"value": "clear", "label": "Clear"}, {"value": "rain", "label": "rain"}]})
    );
    assert_eq!(
        reply["document"]["controls"][1]["value"],
        json!({"kind": "text", "default": "", "max_length": 256})
    );
    assert_eq!(
        reply["document"]["bindings"],
        json!([{"id": "weather", "value": {"kind": "select", "default": "clear",
            "options": [{"value": "clear", "label": "Clear"}]}}]),
        "a declared binding keeps its own value; a control without bindings adds none"
    );
}

#[test]
fn a_location_the_host_would_refuse_is_reported_at_its_declaration() {
    let source = r#"local mod = tweakloom.mod { name = "Kit", game = "example-game" }
mod.number("speed", { label = "Speed", min = 0, max = 10, step = 0.5 })

mod.location("speed", { build = "555", type = "u8", module = "Game.exe", offset = 4 })
return mod.program()
"#;
    let reply = describe(source);
    assert_eq!(problems(&reply), [(Some(4), "location_invalid".to_owned())]);
    assert!(
        reply["problems"][0]["message"]
            .as_str()
            .unwrap()
            .contains("location_type_mismatch")
    );
}

#[test]
fn the_file_must_start_a_mod_declare_a_control_and_return_the_program() {
    assert_eq!(
        problems(&describe("return {}\n")),
        [(None, "mod_missing".to_owned())]
    );
    assert_eq!(
        problems(&describe(
            "local mod = tweakloom.mod {}\nmod.toggle(\"a\")\n"
        )),
        [(None, "program_missing".to_owned())]
    );
    assert_eq!(
        problems(&describe(
            "local mod = tweakloom.mod {}\nreturn mod.program()\n"
        )),
        [(None, "controls_missing".to_owned())]
    );
    assert_eq!(
        problems(&describe(
            "local mod = tweakloom.mod {}\nmod.toggle(\"a\")\nmod.location(\"a\", { build = \"1\", type = \"bool\", module = \"G.exe\", offset = 1 })\nreturn mod.program()\n"
        )),
        [(None, "mod_invalid".to_owned())],
        "locations need the game ID"
    );
}

#[test]
fn describe_has_the_engine_sandbox_and_budget() {
    let reply =
        describe("local mod = tweakloom.mod {}\nlocal f = io.open('x')\nreturn mod.program()\n");
    assert_eq!(
        problems(&reply),
        [(Some(2), "script_failed".to_owned())],
        "no io"
    );
    assert_eq!(
        problems(&describe("while true do end\n")),
        [(None, "budget_exceeded".to_owned())]
    );
    assert_eq!(
        problems(&describe("")),
        [(None, "source_invalid".to_owned())]
    );
    assert_eq!(
        problems(&describe(&"-".repeat(70000))),
        [(None, "source_invalid".to_owned())]
    );
}

#[test]
fn a_plain_program_without_declarations_still_runs() {
    // Programs from controls.json files never call tweakloom; the API is inert for them.
    let source = "return { on_set = function() return {} end }";
    let document = json!({"schema_version": 1, "controls": [{"id": "a", "label": "A", "description": "",
        "required_benefits": [], "bindings": ["a"], "value": {"kind": "toggle", "default": false}}],
        "bindings": [{"id": "a", "value": {"kind": "toggle", "default": false}}]});
    assert!(Engine::new(program(source, &document)).is_ok());
}

#[cfg(windows)]
#[test]
fn the_host_describes_a_file_on_stdin_without_any_game() {
    use std::io::Write;
    use std::process::{Command, Stdio};
    let run = |input: &[u8]| {
        let mut child = Command::new(env!("CARGO_BIN_EXE_tweakloom-own-host"))
            .arg("--describe")
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .stderr(Stdio::null())
            .spawn()
            .unwrap();
        child.stdin.take().unwrap().write_all(input).unwrap();
        let output = child.wait_with_output().unwrap();
        (
            output.status.code(),
            String::from_utf8(output.stdout).unwrap(),
        )
    };
    let (status, out) = run(MOD.as_bytes());
    assert_eq!(status, Some(0));
    let reply: Value = serde_json::from_str(out.trim_end()).unwrap();
    assert_eq!(
        (reply["ok"].clone(), reply["name"].clone()),
        (json!(true), json!("Field Kit"))
    );
    assert_eq!(out.lines().count(), 1, "one JSON line");
    let (status, out) = run(b"local mod = tweakloom.mod {}\nmod.toggle(\n");
    assert_eq!(status, Some(0));
    assert_eq!(
        serde_json::from_str::<Value>(out.trim_end()).unwrap()["ok"],
        false
    );
    assert_eq!(run(&[0xff, 0xfe]).0, Some(2), "not UTF-8");
    assert_eq!(
        run(&vec![b'-'; 70000]).0,
        Some(0),
        "too large is a reported problem, not a crash"
    );
}
