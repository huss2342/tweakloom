//! Code-first Lua mods (multi-mod E5/D).
//!
//! A mod declares its controls and memory locations in its own Lua file:
//!
//! ```lua
//! local mod = tweakloom.mod { name = "Field Kit", game = "example-game" }
//! mod.location("gold", { build = "555", type = "i32", module = "Game.exe", offset = 0x10 })
//! mod.patch("god", { build = "any", module = "Game.exe", pattern = "48 8B 05 ?? ?? ?? ?? 89",
//!   original = "48 8B 05", patched = "90 90 90" })
//! mod.number("gold", { label = "Gold", min = 0, max = 9999, step = 1 })
//! mod.toggle("god-mode", { label = "God mode", bindings = { "god" } })
//! return mod.program()
//! ```
//!
//! `describe` runs the file once in the same sandbox as the engine (no I/O,
//! same instruction and memory budget) with **no game attached and no write
//! path**, and reports the document, the locations file and every problem
//! with its line number. The engine installs the same API when the mod runs,
//! so the file runs unchanged: declarations are then recorded and ignored, and
//! `mod.program()` returns the callbacks. A mod that defines no `on_set` gets
//! the default: each control writes its value to every binding it lists.

use std::cell::RefCell;
use std::collections::{BTreeMap, BTreeSet};
use std::rc::Rc;

use mlua::{Function, Lua, MultiValue, Table, Value, chunk::ChunkMode};
use serde_json::{Map, Value as Json, json};

use crate::engine::sandbox;
use crate::locations;
use crate::model::{Binding, Choice, Control, Document, ValueSpec, text, valid_id};

const MAX_PROBLEMS: usize = 64;
/// The call that makes a Lua file code-first.
pub const MARKER: &str = "tweakloom.mod";
const MAX_MESSAGE: usize = 200;
const MAX_LOCATIONS: usize = 512;

/// One problem the owner can fix, with the line that caused it when known.
#[derive(Clone, Debug, PartialEq)]
pub struct Problem {
    pub line: Option<usize>,
    pub code: &'static str,
    pub message: String,
}

#[derive(Default)]
pub struct Declared {
    started: bool,
    name: Option<String>,
    game: Option<String>,
    controls: Vec<(Control, usize)>,
    /// Bindings declared with `mod.binding`, in order.
    bindings: Vec<(Binding, usize)>,
    /// build -> binding -> (location JSON, line)
    locations: BTreeMap<String, BTreeMap<String, (Json, usize)>>,
    problems: Vec<Problem>,
}

impl Declared {
    fn problem(&mut self, line: Option<usize>, code: &'static str, message: impl Into<String>) {
        if self.problems.len() < MAX_PROBLEMS {
            let mut message: String = message.into();
            message.retain(|c| !c.is_control());
            message.truncate(MAX_MESSAGE);
            self.problems.push(Problem {
                line,
                code,
                message,
            });
        }
    }

    fn bindings_of(&self, control: &str) -> Vec<String> {
        self.controls
            .iter()
            .find(|(declared, _)| declared.id == control)
            .map(|(declared, _)| declared.bindings.clone())
            .unwrap_or_default()
    }
}

type State = Rc<RefCell<Declared>>;

/// The calling Lua line of a declaration function.
fn caller_line(lua: &Lua) -> Option<usize> {
    lua.inspect_stack(1, |debug| debug.current_line()).flatten()
}

fn string_field(table: &Table, key: &str) -> Result<Option<String>, &'static str> {
    match table.raw_get::<Value>(key) {
        Ok(Value::Nil) => Ok(None),
        Ok(Value::String(text)) => text
            .to_str()
            .map(|text| Some(text.to_owned()))
            .map_err(|_| "is not text"),
        _ => Err("is not text"),
    }
}

fn number_field(table: &Table, key: &str) -> Result<Option<f64>, &'static str> {
    match table.raw_get::<Value>(key) {
        Ok(Value::Nil) => Ok(None),
        Ok(Value::Integer(value)) => Ok(Some(value as f64)),
        Ok(Value::Number(value)) if value.is_finite() => Ok(Some(value)),
        _ => Err("is not a number"),
    }
}

fn integer_field(table: &Table, key: &str) -> Result<Option<i64>, &'static str> {
    match table.raw_get::<Value>(key) {
        Ok(Value::Nil) => Ok(None),
        Ok(Value::Integer(value)) => Ok(Some(value)),
        Ok(Value::Number(value)) if value.fract() == 0.0 && value.abs() < 9.0e15 => {
            Ok(Some(value as i64))
        }
        _ => Err("is not a whole number"),
    }
}

fn list_field<T>(
    table: &Table,
    key: &str,
    item: impl Fn(Value) -> Option<T>,
) -> Result<Option<Vec<T>>, &'static str> {
    match table.raw_get::<Value>(key) {
        Ok(Value::Nil) => Ok(None),
        Ok(Value::Table(list)) => {
            let mut values = Vec::new();
            for index in 1..=list.raw_len() {
                values.push(
                    item(list.raw_get(index).map_err(|_| "is not a list")?)
                        .ok_or("has an invalid item")?,
                );
            }
            Ok(Some(values))
        }
        _ => Err("is not a list"),
    }
}

fn hex(value: i64) -> String {
    if value < 0 {
        format!("-0x{:x}", value.unsigned_abs())
    } else {
        format!("0x{value:x}")
    }
}

/// A value specification from a declaration table. Controls and `mod.binding`
/// share these fields; a missing `default` is the first allowed value.
fn value_spec(spec: &Table, kind: &str) -> Result<ValueSpec, String> {
    match kind {
        "toggle" => match spec.raw_get::<Value>("default") {
            Ok(Value::Nil) => Ok(ValueSpec::Toggle { default: false }),
            Ok(Value::Boolean(default)) => Ok(ValueSpec::Toggle { default }),
            _ => Err("default must be true or false".into()),
        },
        "number" | "slider" => {
            let read = |key: &str| number_field(spec, key);
            let (min, max, step, default) =
                match (read("min"), read("max"), read("step"), read("default")) {
                    (Ok(Some(min)), Ok(Some(max)), Ok(step), Ok(default)) => {
                        (min, max, step.unwrap_or(1.0), default.unwrap_or(min))
                    }
                    _ => {
                        return Err(
                            "min and max are required numbers; step and default are numbers".into(),
                        );
                    }
                };
            let value = if kind == "slider" {
                ValueSpec::Slider {
                    default,
                    min,
                    max,
                    step,
                }
            } else {
                ValueSpec::Number {
                    default,
                    min,
                    max,
                    step,
                }
            };
            if value.valid() {
                Ok(value)
            } else {
                Err("needs min <= default <= max within -1000000..1000000, a step above 0, and default on a step".into())
            }
        }
        "select" => {
            let options = list_field(spec, "options", |value| match value {
                Value::Table(option) => match (
                    string_field(&option, "value"),
                    string_field(&option, "label"),
                ) {
                    (Ok(Some(value)), Ok(label)) => Some(Choice {
                        label: label.unwrap_or_else(|| value.clone()),
                        value,
                    }),
                    _ => None,
                },
                _ => None,
            })
            .map_err(|problem| {
                format!("options {problem}; give {{ value = \"id\", label = \"Label\" }} tables")
            })?
            .unwrap_or_default();
            let default = string_field(spec, "default")
                .map_err(|problem| format!("default {problem}"))?
                .or_else(|| options.first().map(|choice| choice.value.clone()))
                .unwrap_or_default();
            let value = ValueSpec::Select { default, options };
            if value.valid() {
                Ok(value)
            } else {
                Err("options need 1-64 distinct IDs with labels of 1-80 characters, and default must be one of them".into())
            }
        }
        "text" => {
            let default = string_field(spec, "default")
                .map_err(|problem| format!("default {problem}"))?
                .unwrap_or_default();
            let max_length = match integer_field(spec, "max_length") {
                Ok(None) => 256,
                Ok(Some(length)) if (1..=256).contains(&length) => length as usize,
                _ => return Err("max_length must be a whole number from 1 to 256".into()),
            };
            let value = ValueSpec::Text {
                default,
                max_length,
            };
            if value.valid() {
                Ok(value)
            } else {
                Err("default must be text of at most max_length characters, without control characters".into())
            }
        }
        _ => Err("kind must be toggle, number, slider, select or text".into()),
    }
}

/// A list of distinct IDs (`bindings`, `required_benefits`).
fn id_list(spec: &Table, key: &str, maximum: usize) -> Result<Option<Vec<String>>, String> {
    let list = list_field(spec, key, |value| match value {
        Value::String(text) => text.to_str().ok().map(|text| text.to_owned()),
        _ => None,
    })
    .map_err(|problem| format!("{key} {problem}"))?;
    if let Some(ids) = &list {
        let unique: BTreeSet<&String> = ids.iter().collect();
        if ids.len() > maximum || unique.len() != ids.len() || !ids.iter().all(|id| valid_id(id)) {
            return Err(format!("{key} must be at most {maximum} distinct IDs"));
        }
    }
    Ok(list)
}

fn control_function(lua: &Lua, state: &State, kind: &'static str) -> mlua::Result<Function> {
    let state = Rc::clone(state);
    lua.create_function(move |lua, (id, spec): (Value, Option<Table>)| {
        let line = caller_line(lua);
        let mut declared = state.borrow_mut();
        let Value::String(id) = id else {
            declared.problem(
                line,
                "control_invalid",
                format!("mod.{kind}: the first argument must be the control's ID"),
            );
            return Ok(());
        };
        let id = id.to_str().map(|id| id.to_owned()).unwrap_or_default();
        if !valid_id(&id) {
            declared.problem(
                line,
                "control_invalid",
                format!("mod.{kind}(\"{id}\"): IDs are lowercase words joined by hyphens"),
            );
            return Ok(());
        }
        if declared
            .controls
            .iter()
            .any(|(control, _)| control.id == id)
        {
            declared.problem(
                line,
                "control_duplicate",
                format!("mod.{kind}(\"{id}\"): already declared"),
            );
            return Ok(());
        }
        let spec = match spec {
            Some(spec) => spec,
            None => lua.create_table()?,
        };
        let field = |problem: &str| format!("mod.{kind}(\"{id}\"): {problem}");
        let label = match string_field(&spec, "label") {
            Ok(label) => label.unwrap_or_else(|| id.clone()),
            Err(problem) => {
                declared.problem(line, "control_invalid", field(&format!("label {problem}")));
                return Ok(());
            }
        };
        let description = match string_field(&spec, "description") {
            Ok(description) => description.unwrap_or_default(),
            Err(problem) => {
                declared.problem(
                    line,
                    "control_invalid",
                    field(&format!("description {problem}")),
                );
                return Ok(());
            }
        };
        if !text(&label, 1, 80, true) || !text(&description, 0, 240, true) {
            declared.problem(
                line,
                "control_invalid",
                field("label must be 1-80 characters, description up to 240"),
            );
            return Ok(());
        }
        let value = match value_spec(&spec, kind) {
            Ok(value) => value,
            Err(problem) => {
                declared.problem(line, "control_invalid", field(&problem));
                return Ok(());
            }
        };
        // No list means the control's own binding; an empty list declares none yet.
        let bindings = match id_list(&spec, "bindings", 64) {
            Ok(bindings) => bindings.unwrap_or_else(|| vec![id.clone()]),
            Err(problem) => {
                declared.problem(line, "control_invalid", field(&problem));
                return Ok(());
            }
        };
        let required_benefits = match id_list(&spec, "required_benefits", 16) {
            Ok(benefits) => benefits.unwrap_or_default(),
            Err(problem) => {
                declared.problem(line, "control_invalid", field(&problem));
                return Ok(());
            }
        };
        declared.controls.push((
            Control {
                id,
                label,
                description,
                required_benefits,
                bindings,
                value,
            },
            line.unwrap_or(0),
        ));
        Ok(())
    })
}

/// `mod.binding(id, { kind = ..., ... })`: a binding whose value differs from
/// its first control's, or one no control lists yet.
fn binding_function(lua: &Lua, state: &State) -> mlua::Result<Function> {
    let state = Rc::clone(state);
    lua.create_function(move |lua, (id, spec): (Value, Option<Table>)| {
        let line = caller_line(lua);
        let mut declared = state.borrow_mut();
        let (Value::String(id), Some(spec)) = (id, spec) else {
            declared.problem(
                line,
                "binding_invalid",
                "mod.binding: give a binding ID and a table with kind",
            );
            return Ok(());
        };
        let id = id.to_str().map(|id| id.to_owned()).unwrap_or_default();
        let field = |problem: &str| format!("mod.binding(\"{id}\"): {problem}");
        if !valid_id(&id) {
            declared.problem(
                line,
                "binding_invalid",
                field("IDs are lowercase words joined by hyphens"),
            );
            return Ok(());
        }
        if declared
            .bindings
            .iter()
            .any(|(binding, _)| binding.id == id)
        {
            declared.problem(line, "binding_duplicate", field("already declared"));
            return Ok(());
        }
        let value = match string_field(&spec, "kind") {
            Ok(Some(kind)) => value_spec(&spec, &kind),
            _ => Err("kind must be toggle, number, slider, select or text".into()),
        };
        match value {
            Ok(value) => declared
                .bindings
                .push((Binding { id, value }, line.unwrap_or(0))),
            Err(problem) => declared.problem(line, "binding_invalid", field(&problem)),
        }
        Ok(())
    })
}

fn location_function(lua: &Lua, state: &State, patch: bool) -> mlua::Result<Function> {
    let state = Rc::clone(state);
    let name = if patch { "patch" } else { "location" };
    lua.create_function(move |lua, (binding, spec): (Value, Option<Table>)| {
        let line = caller_line(lua);
        let mut declared = state.borrow_mut();
        let (Value::String(binding), Some(spec)) = (binding, spec) else {
            declared.problem(
                line,
                "location_invalid",
                format!("mod.{name}: give a binding ID and a table"),
            );
            return Ok(());
        };
        let binding = binding.to_str().map(|b| b.to_owned()).unwrap_or_default();
        let field = |problem: &str| format!("mod.{name}(\"{binding}\"): {problem}");
        if !valid_id(&binding) {
            declared.problem(
                line,
                "location_invalid",
                field("binding IDs are lowercase words joined by hyphens"),
            );
            return Ok(());
        }
        let build = match string_field(&spec, "build") {
            Ok(Some(build)) if locations::build_key(&build) => build,
            _ => {
                declared.problem(
                    line,
                    "location_invalid",
                    field("build must be the game build as text (up to 128 characters) or \"any\""),
                );
                return Ok(());
            }
        };
        let module = match string_field(&spec, "module") {
            Ok(Some(module)) => module,
            _ => {
                declared.problem(
                    line,
                    "location_invalid",
                    field("module is required, e.g. \"Game.exe\""),
                );
                return Ok(());
            }
        };
        let mut location = Map::new();
        location.insert("kind".into(), json!(if patch { "patch" } else { "value" }));
        if !patch {
            match string_field(&spec, "type") {
                Ok(Some(kind)) => {
                    location.insert("type".into(), json!(kind));
                }
                _ => {
                    declared.problem(
                        line,
                        "location_invalid",
                        field("type is required (bool, i8, u8, i16, u16, i32, u32, f32, f64)"),
                    );
                    return Ok(());
                }
            }
        }
        location.insert("module".into(), json!(module));
        match (
            string_field(&spec, "pattern"),
            integer_field(&spec, "offset"),
        ) {
            (Ok(Some(pattern)), Ok(offset)) => {
                location.insert("pattern".into(), json!(pattern));
                if let Some(offset) = offset {
                    location.insert("offset".into(), json!(hex(offset)));
                }
            }
            (Ok(None), Ok(Some(offset))) if offset >= 0 => {
                location.insert("offset".into(), json!(hex(offset)));
            }
            _ => {
                declared.problem(
                    line,
                    "location_invalid",
                    field("give offset (a whole number from the module start) or pattern"),
                );
                return Ok(());
            }
        }
        if patch {
            for key in ["original", "patched"] {
                match string_field(&spec, key) {
                    Ok(Some(bytes)) => {
                        location.insert(key.into(), json!(bytes));
                    }
                    _ => {
                        declared.problem(
                            line,
                            "location_invalid",
                            field(&format!("{key} bytes are required, e.g. \"48 8B 05\"")),
                        );
                        return Ok(());
                    }
                }
            }
        } else {
            match list_field(&spec, "pointers", |value| match value {
                Value::Integer(value) => Some(value),
                Value::Number(value) if value.fract() == 0.0 => Some(value as i64),
                _ => None,
            }) {
                Ok(Some(pointers)) => {
                    location.insert(
                        "pointers".into(),
                        json!(pointers.into_iter().map(hex).collect::<Vec<_>>()),
                    );
                }
                Ok(None) => {}
                Err(problem) => {
                    declared.problem(
                        line,
                        "location_invalid",
                        field(&format!("pointers {problem}")),
                    );
                    return Ok(());
                }
            }
        }
        let count: usize = declared.locations.values().map(BTreeMap::len).sum();
        let duplicate = declared
            .locations
            .get(&build)
            .is_some_and(|entries| entries.contains_key(&binding));
        if duplicate {
            declared.problem(
                line,
                "location_duplicate",
                field(&format!("already located for build {build}")),
            );
        } else if count >= MAX_LOCATIONS {
            declared.problem(line, "location_invalid", field("too many locations"));
        } else {
            declared
                .locations
                .entry(build)
                .or_default()
                .insert(binding, (Json::Object(location), line.unwrap_or(0)));
        }
        Ok(())
    })
}

/// The default `on_set`: the control's value to every binding it lists.
fn default_set(lua: &Lua, state: &State) -> mlua::Result<Function> {
    let state = Rc::clone(state);
    lua.create_function(move |lua, (id, value): (String, Value)| {
        let effects = lua.create_table()?;
        for (index, binding) in state.borrow().bindings_of(&id).into_iter().enumerate() {
            let effect = lua.create_table()?;
            effect.raw_set("binding", binding)?;
            effect.raw_set("value", value.clone())?;
            effects.raw_set(index + 1, effect)?;
        }
        Ok(effects)
    })
}

fn make_mod(lua: &Lua, state: &State, meta: Option<Table>) -> mlua::Result<Table> {
    let line = caller_line(lua);
    {
        let mut declared = state.borrow_mut();
        if declared.started {
            declared.problem(
                line,
                "mod_duplicate",
                "tweakloom.mod is called once per file",
            );
        }
        declared.started = true;
        if let Some(meta) = &meta {
            match string_field(meta, "name") {
                Ok(Some(name)) if text(&name, 1, 80, true) => declared.name = Some(name),
                Ok(None) => {}
                _ => declared.problem(line, "mod_invalid", "name must be 1-80 characters"),
            }
            match string_field(meta, "game") {
                Ok(Some(game)) if valid_id(&game) => declared.game = Some(game),
                Ok(None) => {}
                _ => declared.problem(
                    line,
                    "mod_invalid",
                    "game must be the game's ID, e.g. \"example-game\"",
                ),
            }
        }
    }
    let table = lua.create_table()?;
    table.raw_set("toggle", control_function(lua, state, "toggle")?)?;
    table.raw_set("number", control_function(lua, state, "number")?)?;
    table.raw_set("slider", control_function(lua, state, "slider")?)?;
    table.raw_set("select", control_function(lua, state, "select")?)?;
    table.raw_set("text", control_function(lua, state, "text")?)?;
    table.raw_set("binding", binding_function(lua, state)?)?;
    table.raw_set("location", location_function(lua, state, false)?)?;
    table.raw_set("patch", location_function(lua, state, true)?)?;
    let fallback = default_set(lua, state)?;
    let own = table.clone();
    table.raw_set(
        "program",
        lua.create_function(move |lua, ()| {
            // Exactly the callback table the engine expects.
            let callbacks = lua.create_table()?;
            for name in ["on_start", "on_stop"] {
                if let Value::Function(function) = own.raw_get::<Value>(name)? {
                    callbacks.raw_set(name, function)?;
                }
            }
            match own.raw_get::<Value>("on_set")? {
                Value::Function(function) => callbacks.raw_set("on_set", function)?,
                _ => callbacks.raw_set("on_set", fallback.clone())?,
            }
            Ok(callbacks)
        })?,
    )?;
    Ok(table)
}

/// Installs `tweakloom.mod` into a sandboxed state.
pub fn install(lua: &Lua, state: &State) -> mlua::Result<()> {
    let api = lua.create_table()?;
    let state = Rc::clone(state);
    api.raw_set(
        "mod",
        lua.create_function(move |lua, meta: Option<Table>| make_mod(lua, &state, meta))?,
    )?;
    lua.globals().raw_set("tweakloom", api)
}

pub fn new_state() -> State {
    Rc::new(RefCell::new(Declared::default()))
}

/// `[string "mod"]:12: message` -> (Some(12), "message").
fn lua_problem(error: &mlua::Error) -> (Option<usize>, String) {
    let text = match error {
        mlua::Error::SyntaxError { message, .. } => message.clone(),
        mlua::Error::RuntimeError(message) => message.clone(),
        mlua::Error::CallbackError { cause, .. } => return lua_problem(cause),
        _ => "the file could not run".to_owned(),
    };
    let first = text.lines().next().unwrap_or_default();
    if let Some(rest) = first.strip_prefix("[string \"mod\"]:")
        && let Some((line, message)) = rest.split_once(':')
        && let Ok(line) = line.parse::<usize>()
    {
        return (Some(line), message.trim().to_owned());
    }
    (None, first.trim().to_owned())
}

/// Runs a code-first mod once, with no game, and reports what it declares.
pub fn describe(source: &str) -> Json {
    let fail = |problems: &[Problem]| {
        json!({"ok": false, "problems": problems.iter().map(|p| json!({
        "line": p.line, "code": p.code, "message": p.message})).collect::<Vec<_>>()})
    };
    if source.is_empty() || source.len() > 65536 || source.contains('\0') {
        return fail(&[Problem {
            line: None,
            code: "source_invalid",
            message: "the file must be text of at most 64 KiB".into(),
        }]);
    }
    let Ok((lua, budget)) = sandbox() else {
        return fail(&[Problem {
            line: None,
            code: "sandbox_failed",
            message: "the Lua sandbox could not start".into(),
        }]);
    };
    let state = new_state();
    if install(&lua, &state).is_err() || budget.begin().is_err() {
        return fail(&[Problem {
            line: None,
            code: "sandbox_failed",
            message: "the Lua sandbox could not start".into(),
        }]);
    }
    let result = lua
        .load(source.as_bytes())
        .set_name("mod")
        .set_mode(ChunkMode::Text)
        .eval::<MultiValue>();
    let finished = budget.finish_raw(result);
    let mut declared = state.borrow_mut();
    let returned = match finished {
        Ok(values) => values,
        Err(Some(error)) => {
            let (line, message) = lua_problem(&error);
            declared.problem(line, "script_failed", message);
            MultiValue::new()
        }
        Err(None) => {
            declared.problem(
                None,
                "budget_exceeded",
                "the file ran too long or used too much memory",
            );
            MultiValue::new()
        }
    };
    if !declared.started && declared.problems.is_empty() {
        declared.problem(
            None,
            "mod_missing",
            "start with: local mod = tweakloom.mod { name = \"...\" }",
        );
    } else if declared.started
        && declared.problems.is_empty()
        && !matches!(returned.front(), Some(Value::Table(_)))
    {
        declared.problem(
            None,
            "program_missing",
            "end the file with: return mod.program()",
        );
    }
    if declared.controls.is_empty() && declared.problems.is_empty() {
        declared.problem(
            None,
            "controls_missing",
            "declare at least one control, e.g. mod.toggle(\"god-mode\", { label = \"God mode\" })",
        );
    }
    // Declared bindings first, in order; every other binding takes the value
    // kind of the first control that lists it.
    let mut bindings: Vec<Binding> = declared
        .bindings
        .iter()
        .map(|(binding, _)| binding.clone())
        .collect();
    for (control, _) in &declared.controls {
        for id in &control.bindings {
            if !bindings.iter().any(|binding| &binding.id == id) {
                bindings.push(Binding {
                    id: id.clone(),
                    value: control.value.clone(),
                });
            }
        }
    }
    let document = Document {
        schema_version: 1,
        controls: declared
            .controls
            .iter()
            .map(|(control, _)| control.clone())
            .collect(),
        bindings,
    };
    if declared.problems.is_empty() && !document.valid() {
        declared.problem(
            None,
            "controls_invalid",
            "the declared controls are not a valid mod (at most 128 controls and bindings)",
        );
    }
    let locations = if declared.locations.is_empty() {
        None
    } else if let Some(game) = declared.game.clone() {
        let builds: Map<String, Json> = declared.locations.iter().map(|(build, entries)| {
            (build.clone(), json!({"bindings": entries.iter().map(|(binding, (location, _))| (binding.clone(), location.clone()))
                .collect::<Map<String, Json>>()}))
        }).collect();
        let text =
            serde_json::to_string(&json!({"schema_version": 1, "game_id": game, "builds": builds}))
                .unwrap_or_default();
        // The host's own location rules, with each problem at its declaration.
        let line_of = |binding: &Option<String>| {
            binding.as_ref().and_then(|binding| {
                declared
                    .locations
                    .values()
                    .find_map(|entries| entries.get(binding).map(|(_, line)| *line))
            })
        };
        let mut problems = Vec::new();
        match locations::parse(&text) {
            Err(error) => problems.push((line_of(&error.binding), error.code)),
            Ok(_) if declared.problems.is_empty() => {
                for build in declared
                    .locations
                    .keys()
                    .filter(|build| build.as_str() != "any")
                {
                    if let Ok(file) = locations::parse(&text)
                        && let Err(error) = locations::select(file, &game, build, &document)
                    {
                        problems.push((line_of(&error.binding), error.code));
                    }
                }
            }
            Ok(_) => {}
        }
        for (line, code) in problems {
            declared.problem(
                line,
                "location_invalid",
                format!("location rejected: {code}"),
            );
        }
        Some(text)
    } else {
        declared.problem(
            None,
            "mod_invalid",
            "add game = \"<game id>\" to tweakloom.mod when the file declares locations",
        );
        None
    };
    if !declared.problems.is_empty() {
        return fail(&declared.problems);
    }
    json!({
        "ok": true,
        "name": declared.name,
        "game": declared.game,
        "document": serde_json::to_value(&document).unwrap_or(Json::Null),
        "locations": locations,
        "lines": declared.controls.iter().map(|(control, line)| json!({"control": control.id, "line": line})).collect::<Vec<_>>(),
    })
}
