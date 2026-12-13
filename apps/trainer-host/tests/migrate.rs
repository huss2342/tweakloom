//! Form-made own projects to code-first Lua (multi-mod phase F): the migrated
//! file must describe exactly the controls document and locations it came
//! from, and the engine must run it with the same effects. Fictional projects.

use serde_json::{Value, json};
use sha2::{Digest, Sha256};
use tweakloom_trainer_host::{
    declare::describe,
    engine::Engine,
    migrate::{migrate, normalized_locations},
    model::{Action, BindingValue, Document, Program, Scalar},
};

/// What the authoring forms write: a toggle, a number and a slider with
/// their own bindings, and a locations file with every location shape and the
/// hex spellings owners paste.
fn form_document() -> Value {
    json!({"schema_version": 1, "controls": [
        {"id": "gold", "label": "Gold", "description": "", "required_benefits": [], "bindings": ["gold"],
         "value": {"kind": "number", "default": 0, "min": 0, "max": 9999, "step": 1}},
        {"id": "health", "label": "Health", "description": "Hit points", "required_benefits": [], "bindings": ["health"],
         "value": {"kind": "slider", "default": 100, "min": 0, "max": 100, "step": 0.5}},
        {"id": "god-mode", "label": "God mode", "description": "", "required_benefits": [], "bindings": ["god"],
         "value": {"kind": "toggle", "default": false}}],
     "bindings": [
        {"id": "gold", "value": {"kind": "number", "default": 0, "min": 0, "max": 9999, "step": 1}},
        {"id": "health", "value": {"kind": "slider", "default": 100, "min": 0, "max": 100, "step": 0.5}},
        {"id": "god", "value": {"kind": "toggle", "default": false}}]})
}

fn form_locations() -> String {
    json!({"schema_version": 1, "game_id": "example-game", "builds": {
        "555": {"bindings": {
            "gold": {"kind": "value", "type": "i32", "module": "Game.exe", "offset": "0x0010", "pointers": []},
            "health": {"kind": "value", "type": "f32", "module": "Game.exe", "offset": "200",
                       "pointers": ["+0x8", "-0X18"]},
            "god": {"kind": "patch", "module": "Game.exe", "offset": "0x40", "pattern": null,
                    "original": "48 8B 05", "patched": "90 90 90"}}},
        "Steam 1.0.2": {"bindings": {
            "gold": {"kind": "value", "type": "i32", "module": "Game.exe", "pattern": "8B 0D ?? ?? ?? ?? 89 41",
                     "offset": "-0x4"}}},
        "any": {"bindings": {
            "god": {"kind": "patch", "module": "Game.exe", "pattern": "48 8B 05 ?? ?? ?? ?? 89",
                    "original": "48 8B 05", "patched": "90 90 90"}}}}})
    .to_string()
}

fn ok(reply: &Value) -> &str {
    assert_eq!(reply["ok"], true, "{reply}");
    reply["lua"].as_str().unwrap()
}

fn codes(reply: &Value) -> Vec<String> {
    assert_eq!(reply["ok"], false, "{reply}");
    reply["problems"]
        .as_array()
        .unwrap()
        .iter()
        .map(|p| p["code"].as_str().unwrap().to_owned())
        .collect()
}

fn program(source: &str, document: &Value) -> Program {
    serde_json::from_value(json!({
        "abi": "tweakloom-lua54-v1", "release_id": "c".repeat(32),
        "source_sha256": format!("{:x}", Sha256::digest(source.as_bytes())),
        "source": source, "document": document,
    }))
    .unwrap()
}

fn set(engine: &mut Engine, control: &str, value: Scalar, state: Value) -> Value {
    let all: Vec<BindingValue> = serde_json::from_value(
        json!([{"binding": "gold", "value": 1}, {"binding": "health", "value": 100}, {"binding": "god", "value": false}]),
    )
    .unwrap();
    engine.execute(Action::Start, all, vec![]).unwrap();
    // A set sees exactly the bindings its control lists.
    let state: Vec<BindingValue> = serde_json::from_value(state).unwrap();
    let effects = engine
        .execute(
            Action::Set {
                control_id: control.into(),
                value,
            },
            state,
            vec![],
        )
        .unwrap();
    serde_json::to_value(effects).unwrap()
}

/// The round trip: describe(migrated) == the original controls and locations.
fn assert_round_trip(lua: &str, document: &Value, locations: Option<&str>) {
    let described = describe(lua);
    assert_eq!(described["ok"], true, "{described}");
    let declared: Document = serde_json::from_value(described["document"].clone()).unwrap();
    assert!(
        declared == serde_json::from_value::<Document>(document.clone()).unwrap(),
        "{lua}"
    );
    match locations {
        Some(original) => assert_eq!(
            normalized_locations(described["locations"].as_str().unwrap()),
            normalized_locations(original)
        ),
        None => assert!(described["locations"].is_null()),
    }
}

#[test]
fn a_form_made_project_round_trips_through_its_lua() {
    let document = form_document();
    let locations = form_locations();
    let reply = migrate(
        &json!({"document": document, "locations": locations, "source": null,
                                "name": "Field Kit", "game": "example-game"}),
    );
    let lua = ok(&reply);
    assert_round_trip(lua, &document, Some(&locations));
    assert_eq!(
        (
            reply["controls"].clone(),
            reply["bindings"].clone(),
            reply["locations"].clone()
        ),
        (json!(3), json!(false), json!(5))
    );
    // Readable declarations, the defaults left out.
    for line in [
        r#"local mod = tweakloom.mod { name = "Field Kit", game = "example-game" }"#,
        r#"mod.number("gold", { label = "Gold", min = 0, max = 9999 })"#,
        r#"mod.slider("health", { label = "Health", description = "Hit points", min = 0, max = 100, step = 0.5, default = 100 })"#,
        r#"mod.toggle("god-mode", { label = "God mode", bindings = { "god" } })"#,
        r#"mod.location("health", { build = "555", type = "f32", module = "Game.exe", offset = 0x200, pointers = { 0x8, -0x18 } })"#,
        r#"mod.location("gold", { build = "Steam 1.0.2", type = "i32", module = "Game.exe", pattern = "8B 0D ?? ?? ?? ?? 89 41", offset = -0x4 })"#,
        "return mod.program()",
    ] {
        assert!(lua.contains(line), "missing {line}\n{lua}");
    }
}

#[test]
fn without_its_own_program_the_migrated_mod_writes_each_binding_as_before() {
    let document = form_document();
    let lua = migrate(&json!({"document": document, "locations": form_locations()}))["lua"]
        .as_str()
        .unwrap()
        .to_owned();
    let mut engine = Engine::new(program(&lua, &document)).unwrap();
    // The desktop's generated program wrote a control's value to every binding it lists.
    assert_eq!(
        set(
            &mut engine,
            "god-mode",
            Scalar::Bool(true),
            json!([{"binding": "god", "value": false}])
        ),
        json!([{"binding": "god", "value": true}])
    );
}

#[test]
fn the_owner_program_is_kept_unchanged_below_the_declarations() {
    let document = form_document();
    let source = "-- Doubles gold.\nlocal factor = 2\nreturn {\n  on_set = function(id, value)\n    if id == \"gold\" then return { { binding = \"gold\", value = value * factor } } end\n    return {}\n  end,\n}";
    let lua = ok(&migrate(
        &json!({"document": document, "locations": form_locations(), "source": source}),
    ))
    .to_owned();
    assert!(
        lua.ends_with(&format!("{source}\n")),
        "the program is kept verbatim"
    );
    assert_round_trip(&lua, &document, Some(&form_locations()));
    let mut engine = Engine::new(program(&lua, &document)).unwrap();
    assert_eq!(
        set(
            &mut engine,
            "gold",
            Scalar::Number(21.0),
            json!([{"binding": "gold", "value": 1}])
        ),
        json!([{"binding": "gold", "value": 42.0}])
    );
}

#[test]
fn every_value_kind_benefit_and_binding_shape_round_trips() {
    // Select and text controls, member benefits, a draft control with no
    // bindings yet, a binding whose value differs from its control's, one no
    // control lists, and text that needs escaping.
    let document = json!({"schema_version": 1, "controls": [
        {"id": "speed", "label": "Speed \"x\"", "description": "C:\\path ünïcödé ✓", "required_benefits": ["supporter", "early"],
         "bindings": ["speed", "speed-mirror"],
         "value": {"kind": "slider", "default": 1.25, "min": 0.25, "max": 4, "step": 0.25}},
        {"id": "weather", "label": "Weather", "description": "", "required_benefits": [], "bindings": ["weather"],
         "value": {"kind": "select", "default": "rain", "options": [
            {"value": "clear", "label": "Clear"}, {"value": "rain", "label": "Rain"}]}},
        {"id": "nickname", "label": "Nickname", "description": "", "required_benefits": [], "bindings": [],
         "value": {"kind": "text", "default": "  spaced  ", "max_length": 24}},
        {"id": "fine", "label": "Fine", "description": "", "required_benefits": [], "bindings": ["fine"],
         "value": {"kind": "number", "default": 0.1, "min": -0.3, "max": 0.7, "step": 0.000001}},
        {"id": "flag", "label": "Flag", "description": "", "required_benefits": [], "bindings": ["flag"],
         "value": {"kind": "toggle", "default": true}}],
     "bindings": [
        {"id": "weather", "value": {"kind": "select", "default": "rain", "options": [
            {"value": "clear", "label": "Clear"}, {"value": "rain", "label": "Rain"}]}},
        {"id": "speed", "value": {"kind": "number", "default": 1, "min": 0, "max": 10, "step": 0.5}},
        {"id": "speed-mirror", "value": {"kind": "slider", "default": 1.25, "min": 0.25, "max": 4, "step": 0.25}},
        {"id": "unused", "value": {"kind": "text", "default": "", "max_length": 256}},
        {"id": "fine", "value": {"kind": "number", "default": 0.1, "min": -0.3, "max": 0.7, "step": 0.000001}},
        {"id": "flag", "value": {"kind": "toggle", "default": true}}]});
    let reply = migrate(&json!({"document": document, "game": "example-game"}));
    let lua = ok(&reply);
    assert_eq!(
        reply["bindings"], true,
        "bindings are declared when they differ from the controls'"
    );
    assert!(
        lua.contains(r#"label = "Speed \"x\"", description = "C:\\path ünïcödé ✓""#),
        "{lua}"
    );
    assert!(lua.contains(r#"mod.text("nickname", { label = "Nickname", bindings = {}, max_length = 24, default = "  spaced  " })"#), "{lua}");
    assert_round_trip(lua, &document, None);
    // In the form's binding order, not the controls'.
    let described = describe(lua);
    let order: Vec<&str> = described["document"]["bindings"]
        .as_array()
        .unwrap()
        .iter()
        .map(|binding| binding["id"].as_str().unwrap())
        .collect();
    assert_eq!(
        order,
        ["weather", "speed", "speed-mirror", "unused", "fine", "flag"]
    );
}

#[test]
fn what_cannot_be_declared_exactly_is_refused_not_approximated() {
    let document = form_document();
    // A module offset below zero without a pattern: the file parses, but a
    // declaration cannot hold it, so the round trip fails and nothing is written.
    let negative =
        json!({"schema_version": 1, "game_id": "example-game", "builds": {"555": {"bindings": {
        "gold": {"kind": "value", "type": "i32", "module": "Game.exe", "offset": "-0x10"}}}}})
        .to_string();
    assert_eq!(
        codes(&migrate(
            &json!({"document": document, "locations": negative})
        ))[0],
        "not_lossless"
    );
    // Already code-first, invalid inputs, and a file over 64 KiB.
    let code_first = "local mod = tweakloom.mod {}\nreturn mod.program()\n";
    assert_eq!(
        codes(&migrate(
            &json!({"document": document, "source": code_first})
        )),
        ["source_code_first"]
    );
    assert_eq!(
        codes(&migrate(&json!({"document": {"schema_version": 2}}))),
        ["controls_invalid"]
    );
    assert_eq!(
        codes(&migrate(&json!({"document": document, "locations": "{}"}))),
        ["locations_invalid"]
    );
    assert_eq!(
        codes(&migrate(
            &json!({"document": document, "source": "return {}\0"})
        )),
        ["source_invalid"]
    );
    assert_eq!(codes(&migrate(&json!([]))), ["input_invalid"]);
    let padding = format!("{}\nreturn {{}}\n", "-- padding\n".repeat(5950));
    assert_eq!(
        codes(&migrate(&json!({"document": document, "source": padding}))),
        ["too_large"]
    );
    // A program that fails is reported with the file's own problems.
    let broken = codes(&migrate(
        &json!({"document": document, "source": "return {\n"}),
    ));
    assert_eq!(
        broken[..2],
        ["not_lossless".to_owned(), "script_failed".to_owned()]
    );
}

#[test]
fn the_host_migrates_a_frame_on_stdin() {
    use std::io::Write;
    use std::process::{Command, Stdio};
    let run = |input: &[u8]| {
        let mut child = Command::new(env!("CARGO_BIN_EXE_tweakloom-own-host"))
            .arg("--migrate")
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
    let frame =
        json!({"document": form_document(), "locations": form_locations(), "game": "example-game"});
    let (status, out) = run(frame.to_string().as_bytes());
    assert_eq!(status, Some(0));
    assert_eq!(out.lines().count(), 1, "one JSON line");
    let reply: Value = serde_json::from_str(out.trim_end()).unwrap();
    assert_round_trip(ok(&reply), &form_document(), Some(&form_locations()));
    assert_eq!(run(b"not json").0, Some(2));
}
