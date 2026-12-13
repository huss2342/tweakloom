//! Form-made projects to code-first Lua (multi-mod phase F).
//!
//! Since 2026-12-09 the app no longer calls `--migrate`: the owner projects
//! it served (`Labs/`) were removed. The mode and its tests are kept.
//!
//! `migrate` writes a project's `controls.json` and `locations.json` as
//! `tweakloom.mod` declarations at the top of its Lua file and keeps the
//! program below them unchanged (a project without its own program gets
//! `return mod.program()`, which does what the generated program did). The
//! result is accepted only when `declare::describe` of the new file gives back
//! exactly the same controls document and the same locations (offsets compared
//! as numbers, so `"0x0010"` and `0x10` are one location). Anything that cannot
//! be expressed losslessly is a problem, never an approximation.
use std::collections::BTreeMap;

use serde_json::{Map, Value as Json, json};

use crate::declare::{MARKER, describe};
use crate::locations;
use crate::model::{Binding, Control, Document, ValueSpec, text, valid_id};

/// Upper bound for the input frame (document, locations and program).
pub const MAX_INPUT_BYTES: usize = 1024 * 1024;
const MAX_SOURCE: usize = 65536;
const MAX_PROBLEMS: usize = 64;

fn problem(code: &str, message: impl Into<String>) -> Json {
    let mut message: String = message.into();
    message.retain(|c| !c.is_control());
    message.truncate(200);
    json!({"line": null, "code": code, "message": message})
}

fn refused(problems: Vec<Json>) -> Json {
    json!({"ok": false, "problems": problems.into_iter().take(MAX_PROBLEMS).collect::<Vec<_>>()})
}

/// A Lua string literal. Text in a valid document has no control characters;
/// any that reach here are escaped anyway.
fn string(value: &str) -> String {
    let mut out = String::with_capacity(value.len() + 2);
    out.push('"');
    for c in value.chars() {
        match c {
            '\\' => out.push_str("\\\\"),
            '"' => out.push_str("\\\""),
            c if (c as u32) < 0x20 || c == '\u{7f}' => out.push_str(&format!("\\{:03}", c as u32)),
            c => out.push(c),
        }
    }
    out.push('"');
    out
}

/// A Lua number that reads back as exactly this `f64` (whole numbers as
/// integers; others in Rust's shortest round-trip form).
fn number(value: f64) -> String {
    if value.fract() == 0.0 && value.abs() < 1e15 {
        format!("{}", value as i64)
    } else {
        format!("{value}")
    }
}

/// A Lua integer in hex, as locations are usually written.
fn integer(value: i64) -> String {
    if value == i64::MIN {
        "(-0x7fffffffffffffff - 1)".into()
    } else if value < 0 {
        format!("-0x{:x}", value.unsigned_abs())
    } else {
        format!("0x{value:x}")
    }
}

fn list(items: impl IntoIterator<Item = String>) -> String {
    let items: Vec<String> = items.into_iter().collect();
    if items.is_empty() {
        "{}".into()
    } else {
        format!("{{ {} }}", items.join(", "))
    }
}

fn kind(value: &ValueSpec) -> &'static str {
    match value {
        ValueSpec::Toggle { .. } => "toggle",
        ValueSpec::Number { .. } => "number",
        ValueSpec::Slider { .. } => "slider",
        ValueSpec::Select { .. } => "select",
        ValueSpec::Text { .. } => "text",
    }
}

/// The declaration fields of a value, leaving out what `declare` assumes.
fn value_fields(value: &ValueSpec) -> Vec<String> {
    let mut fields = Vec::new();
    match value {
        ValueSpec::Toggle { default } => {
            if *default {
                fields.push("default = true".into());
            }
        }
        ValueSpec::Number {
            default,
            min,
            max,
            step,
        }
        | ValueSpec::Slider {
            default,
            min,
            max,
            step,
        } => {
            fields.push(format!("min = {}", number(*min)));
            fields.push(format!("max = {}", number(*max)));
            if *step != 1.0 {
                fields.push(format!("step = {}", number(*step)));
            }
            if default != min {
                fields.push(format!("default = {}", number(*default)));
            }
        }
        ValueSpec::Select { default, options } => {
            fields.push(format!(
                "options = {}",
                list(options.iter().map(|choice| format!(
                    "{{ value = {}, label = {} }}",
                    string(&choice.value),
                    string(&choice.label)
                )))
            ));
            if options
                .first()
                .is_none_or(|choice| &choice.value != default)
            {
                fields.push(format!("default = {}", string(default)));
            }
        }
        ValueSpec::Text {
            default,
            max_length,
        } => {
            if *max_length != 256 {
                fields.push(format!("max_length = {max_length}"));
            }
            if !default.is_empty() {
                fields.push(format!("default = {}", string(default)));
            }
        }
    }
    fields
}

fn control_line(control: &Control) -> String {
    let mut fields = vec![format!("label = {}", string(&control.label))];
    if !control.description.is_empty() {
        fields.push(format!("description = {}", string(&control.description)));
    }
    if control.bindings != [control.id.clone()] {
        fields.push(format!(
            "bindings = {}",
            list(control.bindings.iter().map(|id| string(id)))
        ));
    }
    if !control.required_benefits.is_empty() {
        fields.push(format!(
            "required_benefits = {}",
            list(control.required_benefits.iter().map(|id| string(id)))
        ));
    }
    fields.extend(value_fields(&control.value));
    format!(
        "mod.{}({}, {{ {} }})",
        kind(&control.value),
        string(&control.id),
        fields.join(", ")
    )
}

/// The bindings `describe` derives when no `mod.binding` is declared.
fn derived(controls: &[Control]) -> Vec<Binding> {
    let mut bindings: Vec<Binding> = Vec::new();
    for control in controls {
        for id in &control.bindings {
            if !bindings.iter().any(|binding| &binding.id == id) {
                bindings.push(Binding {
                    id: id.clone(),
                    value: control.value.clone(),
                });
            }
        }
    }
    bindings
}

fn text_field<'a>(location: &'a Map<String, Json>, key: &str) -> Option<&'a str> {
    location.get(key).and_then(Json::as_str)
}

/// One location as a declaration, or `None` when it has a shape `declare` cannot take.
fn location_line(build: &str, binding: &str, location: &Map<String, Json>) -> Option<String> {
    let patch = match text_field(location, "kind")? {
        "value" => false,
        "patch" => true,
        _ => return None,
    };
    let mut fields = vec![format!("build = {}", string(build))];
    if !patch {
        fields.push(format!("type = {}", string(text_field(location, "type")?)));
    }
    fields.push(format!(
        "module = {}",
        string(text_field(location, "module")?)
    ));
    if let Some(pattern) = text_field(location, "pattern") {
        fields.push(format!("pattern = {}", string(pattern)));
    }
    if let Some(offset) = text_field(location, "offset") {
        fields.push(format!(
            "offset = {}",
            integer(locations::signed_hex(offset)?)
        ));
    }
    if patch {
        fields.push(format!(
            "original = {}",
            string(text_field(location, "original")?)
        ));
        fields.push(format!(
            "patched = {}",
            string(text_field(location, "patched")?)
        ));
    } else if let Some(pointers) = location.get("pointers").and_then(Json::as_array)
        && !pointers.is_empty()
    {
        let pointers = pointers
            .iter()
            .map(|pointer| {
                pointer
                    .as_str()
                    .and_then(locations::signed_hex)
                    .map(integer)
            })
            .collect::<Option<Vec<_>>>()?;
        fields.push(format!("pointers = {}", list(pointers)));
    }
    Some(format!(
        "mod.{}({}, {{ {} }})",
        if patch { "patch" } else { "location" },
        string(binding),
        fields.join(", ")
    ))
}

/// Locations compared by meaning: offsets and pointers as numbers, an absent
/// or `null` offset or pattern alike, no pointers alike.
pub fn normalized_locations(text: &str) -> Option<Json> {
    locations::parse(text).ok()?;
    let file: Json = serde_json::from_str(text).ok()?;
    let mut builds = BTreeMap::new();
    for (build, entry) in file.get("builds")?.as_object()? {
        let mut bindings = BTreeMap::new();
        for (binding, location) in entry.get("bindings")?.as_object()? {
            let location = location.as_object()?;
            let mut out = Map::new();
            for (key, value) in location {
                match (key.as_str(), value) {
                    (_, Json::Null) => {}
                    ("offset", Json::String(offset)) => {
                        out.insert(key.clone(), json!(locations::signed_hex(offset)?));
                    }
                    ("pointers", Json::Array(pointers)) => {
                        let pointers = pointers
                            .iter()
                            .map(|pointer| pointer.as_str().and_then(locations::signed_hex))
                            .collect::<Option<Vec<_>>>()?;
                        if !pointers.is_empty() {
                            out.insert(key.clone(), json!(pointers));
                        }
                    }
                    _ => {
                        out.insert(key.clone(), value.clone());
                    }
                }
            }
            bindings.insert(binding.clone(), Json::Object(out));
        }
        builds.insert(build.clone(), json!(bindings));
    }
    Some(
        json!({"schema_version": file.get("schema_version")?, "game_id": file.get("game_id")?, "builds": builds}),
    )
}

/// Migrates one project. The input frame is
/// `{document, locations: text|null, source: text|null, name: text|null, game: id|null}`;
/// the reply is `{ok: true, lua, controls, bindings, locations}` or
/// `{ok: false, problems: [{line, code, message}]}`.
pub fn migrate(input: &Json) -> Json {
    let Some(input) = input.as_object() else {
        return refused(vec![problem(
            "input_invalid",
            "the input must be one JSON object",
        )]);
    };
    let document: Option<Document> = input
        .get("document")
        .cloned()
        .and_then(|value| serde_json::from_value(value).ok());
    let Some(document) = document.filter(Document::valid) else {
        return refused(vec![problem(
            "controls_invalid",
            "controls.json is not a valid controls document",
        )]);
    };
    let locations_text = match input.get("locations") {
        None | Some(Json::Null) => None,
        Some(Json::String(text)) if locations::parse(text).is_ok() => Some(text.as_str()),
        _ => {
            return refused(vec![problem(
                "locations_invalid",
                "locations.json is not a valid locations file",
            )]);
        }
    };
    let source = match input.get("source") {
        None | Some(Json::Null) => None,
        Some(Json::String(source))
            if !source.is_empty() && source.len() <= MAX_SOURCE && !source.contains('\0') =>
        {
            Some(source.as_str())
        }
        _ => {
            return refused(vec![problem(
                "source_invalid",
                "the Lua file must be text of at most 64 KiB",
            )]);
        }
    };
    if source.is_some_and(|source| source.contains(MARKER)) {
        return refused(vec![problem(
            "source_code_first",
            "the Lua file already calls tweakloom.mod; move its declarations by hand or remove controls.json",
        )]);
    }
    let name = match input.get("name") {
        None | Some(Json::Null) => None,
        Some(Json::String(name)) if text(name, 1, 80, true) => Some(name.as_str()),
        _ => {
            return refused(vec![problem(
                "input_invalid",
                "name must be 1-80 characters",
            )]);
        }
    };
    let located: Option<Json> = locations_text.and_then(|text| serde_json::from_str(text).ok());
    let game = match located
        .as_ref()
        .and_then(|file| file.get("game_id"))
        .and_then(Json::as_str)
    {
        Some(game) => Some(game),
        None => match input.get("game") {
            None | Some(Json::Null) => None,
            Some(Json::String(game)) => Some(game.as_str()),
            _ => None,
        },
    };
    if game.is_some_and(|game| !valid_id(game)) {
        return refused(vec![problem(
            "game_invalid",
            "the game ID must be lowercase words joined by hyphens",
        )]);
    }

    let mut lua = String::from(
        "-- This mod declares its controls and memory locations here (code-first).\n\
         -- Moved from controls.json and locations.json; the originals are in the migration backup.\n",
    );
    let mut meta = Vec::new();
    if let Some(name) = name {
        meta.push(format!("name = {}", string(name)));
    }
    if let Some(game) = game {
        meta.push(format!("game = {}", string(game)));
    }
    lua.push_str(&format!(
        "local mod = tweakloom.mod {}\n\n-- Controls\n",
        list(meta)
    ));
    for control in &document.controls {
        lua.push_str(&control_line(control));
        lua.push('\n');
    }
    let explicit = derived(&document.controls) != document.bindings;
    if explicit {
        lua.push_str("\n-- Bindings\n");
        for binding in &document.bindings {
            let mut fields = vec![format!("kind = {}", string(kind(&binding.value)))];
            fields.extend(value_fields(&binding.value));
            lua.push_str(&format!(
                "mod.binding({}, {{ {} }})\n",
                string(&binding.id),
                fields.join(", ")
            ));
        }
    }
    let mut count = 0;
    if let Some(file) = &located {
        let builds = file.get("builds").and_then(Json::as_object);
        for (build, entry) in builds.into_iter().flatten() {
            lua.push_str(&format!("\n-- Locations for build {}\n", string(build)));
            let entries = entry.get("bindings").and_then(Json::as_object);
            for (binding, location) in entries.into_iter().flatten() {
                let Some(line) = location
                    .as_object()
                    .and_then(|location| location_line(build, binding, location))
                else {
                    return refused(vec![problem(
                        "not_lossless",
                        format!(
                            "the location of {binding} for build {build} cannot be declared in Lua"
                        ),
                    )]);
                };
                lua.push_str(&line);
                lua.push('\n');
                count += 1;
            }
        }
    }
    match source {
        None => lua.push_str("\nreturn mod.program()\n"),
        Some(source) => {
            lua.push_str("\n-- The program, unchanged.\n");
            lua.push_str(source);
            if !source.ends_with('\n') {
                lua.push('\n');
            }
        }
    }
    if lua.len() > MAX_SOURCE {
        return refused(vec![problem(
            "too_large",
            format!(
                "the Lua file would be {} bytes; one file holds at most 64 KiB",
                lua.len()
            ),
        )]);
    }

    // Accepted only when the new file describes exactly what the files held.
    let described = describe(&lua);
    if described.get("ok") != Some(&Json::Bool(true)) {
        let mut problems = vec![problem(
            "not_lossless",
            "the migrated Lua file does not describe cleanly",
        )];
        problems.extend(
            described
                .get("problems")
                .and_then(Json::as_array)
                .cloned()
                .unwrap_or_default(),
        );
        return refused(problems);
    }
    let same_document = described
        .get("document")
        .cloned()
        .and_then(|value| serde_json::from_value::<Document>(value).ok())
        .is_some_and(|declared| declared == document);
    let same_locations = match (
        locations_text,
        described.get("locations").and_then(Json::as_str),
    ) {
        (None, None) => true,
        (Some(original), Some(declared)) => {
            let original = normalized_locations(original);
            original.is_some() && original == normalized_locations(declared)
        }
        _ => false,
    };
    if !same_document || !same_locations {
        return refused(vec![problem(
            "not_lossless",
            if same_document {
                "the declared locations differ from locations.json"
            } else {
                "the declared controls differ from controls.json"
            },
        )]);
    }
    json!({"ok": true, "lua": lua, "controls": document.controls.len(), "bindings": explicit, "locations": count})
}
