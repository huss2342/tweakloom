//! Binding locations of a Lua trainer: its `locations.json` (older project
//! layout) or the locations its code-first Lua file declares.
//!
//! Locations are trusted adapter input, never Lua input. Lua still receives
//! only typed binding values and proposes typed effects; the owner adapter
//! resolves where each binding lives. The file is keyed by the exact game
//! build Tweakloom observed. The reserved key `any` is used only when the
//! exact build has no entry, and only for locations found by byte pattern
//! without pointer links, because fixed offsets and object layouts are
//! build-specific.
//!
//! Errors name a fixed stage and, for a location problem, the owner's own
//! binding ID so the owner can fix that entry. Values, offsets, patterns and
//! module names never appear in an error.

use std::collections::{BTreeMap, BTreeSet};
use std::fmt;
use std::marker::PhantomData;

use serde::Deserialize;
use serde::de::{self, Deserializer, MapAccess, Visitor};

use crate::model::{Document, Scalar, ValueSpec, valid_id};

pub const SCHEMA_VERSION: u32 = 1;
pub const ANY_BUILD: &str = "any";
const MAX_BUILDS: usize = 256;
const MAX_POINTERS: usize = 16;
const MAX_PATTERN: usize = 128;
const MIN_PATTERN_BYTES: usize = 4;
const MAX_PATCH: usize = 64;
const MAX_MODULE: usize = 255;
const MAX_HEX_DIGITS: usize = 16;

/// One binding's memory representation.
#[derive(Clone, Copy, Debug, Eq, PartialEq, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum ValueType {
    /// One byte that is exactly 0 or 1.
    Bool,
    I8,
    U8,
    I16,
    U16,
    I32,
    U32,
    F32,
    F64,
}

impl ValueType {
    pub const fn width(self) -> usize {
        match self {
            Self::Bool | Self::I8 | Self::U8 => 1,
            Self::I16 | Self::U16 => 2,
            Self::I32 | Self::U32 | Self::F32 => 4,
            Self::F64 => 8,
        }
    }

    const fn integer_range(self) -> Option<(f64, f64)> {
        Some(match self {
            Self::I8 => (i8::MIN as f64, i8::MAX as f64),
            Self::U8 => (0.0, u8::MAX as f64),
            Self::I16 => (i16::MIN as f64, i16::MAX as f64),
            Self::U16 => (0.0, u16::MAX as f64),
            Self::I32 => (i32::MIN as f64, i32::MAX as f64),
            Self::U32 => (0.0, u32::MAX as f64),
            _ => return None,
        })
    }

    /// Decodes exactly `width()` little-endian bytes. A bool byte other than
    /// 0 or 1 does not decode: it is not this binding's shape.
    pub fn decode(self, bytes: &[u8]) -> Option<Scalar> {
        if bytes.len() != self.width() {
            return None;
        }
        Some(match self {
            Self::Bool => match bytes[0] {
                0 => Scalar::Bool(false),
                1 => Scalar::Bool(true),
                _ => return None,
            },
            Self::I8 => Scalar::Number(bytes[0] as i8 as f64),
            Self::U8 => Scalar::Number(bytes[0] as f64),
            Self::I16 => Scalar::Number(i16::from_le_bytes(bytes.try_into().ok()?) as f64),
            Self::U16 => Scalar::Number(u16::from_le_bytes(bytes.try_into().ok()?) as f64),
            Self::I32 => Scalar::Number(i32::from_le_bytes(bytes.try_into().ok()?) as f64),
            Self::U32 => Scalar::Number(u32::from_le_bytes(bytes.try_into().ok()?) as f64),
            Self::F32 => Scalar::Number(f32::from_le_bytes(bytes.try_into().ok()?) as f64),
            Self::F64 => Scalar::Number(f64::from_le_bytes(bytes.try_into().ok()?)),
        })
    }

    /// Encodes a value only when this type holds it exactly.
    pub fn encode(self, value: &Scalar) -> Option<Vec<u8>> {
        match (self, value) {
            (Self::Bool, Scalar::Bool(value)) => Some(vec![u8::from(*value)]),
            (Self::F64, Scalar::Number(value)) => Some(value.to_le_bytes().to_vec()),
            (Self::F32, Scalar::Number(value)) => {
                let narrow = *value as f32;
                // Signed zero and every finite value must survive exactly.
                (narrow as f64)
                    .to_bits()
                    .eq(&value.to_bits())
                    .then(|| narrow.to_le_bytes().to_vec())
            }
            (kind, Scalar::Number(value)) => {
                let (low, high) = kind.integer_range()?;
                if !value.is_finite() || value.fract() != 0.0 || *value < low || *value > high {
                    return None;
                }
                let whole = *value as i64;
                Some(match kind {
                    Self::I8 => (whole as i8).to_le_bytes().to_vec(),
                    Self::U8 => (whole as u8).to_le_bytes().to_vec(),
                    Self::I16 => (whole as i16).to_le_bytes().to_vec(),
                    Self::U16 => (whole as u16).to_le_bytes().to_vec(),
                    Self::I32 => (whole as i32).to_le_bytes().to_vec(),
                    Self::U32 => (whole as u32).to_le_bytes().to_vec(),
                    _ => return None,
                })
            }
            _ => None,
        }
    }
}

/// Where a binding's address starts.
#[derive(Clone, Debug, PartialEq)]
pub enum Anchor {
    /// Module base plus a fixed non-negative offset.
    Offset(u64),
    /// The single match of a byte pattern inside the module image, plus a
    /// signed offset. `None` bytes are wildcards.
    Pattern { bytes: Vec<Option<u8>>, offset: i64 },
}

#[derive(Clone, Debug, PartialEq)]
pub struct Place {
    /// Module file name, compared without regard to case.
    pub module: String,
    pub anchor: Anchor,
    /// Each link reads a pointer at the current address and adds the offset.
    pub pointers: Vec<i64>,
}

#[derive(Clone, Debug, PartialEq)]
pub enum LocationKind {
    Value(ValueType),
    /// Equal-length byte runs; the toggle is on when `patched` is present.
    Patch {
        original: Vec<u8>,
        patched: Vec<u8>,
    },
}

#[derive(Clone, Debug, PartialEq)]
pub struct Location {
    pub place: Place,
    pub kind: LocationKind,
}

impl Location {
    /// Whether this location can hold the value exactly.
    pub fn holds(&self, value: &Scalar) -> bool {
        match &self.kind {
            LocationKind::Value(kind) => kind.encode(value).is_some(),
            LocationKind::Patch { .. } => matches!(value, Scalar::Bool(_)),
        }
    }

    /// The number of bytes at the resolved address.
    pub fn width(&self) -> usize {
        match &self.kind {
            LocationKind::Value(kind) => kind.width(),
            LocationKind::Patch { original, .. } => original.len(),
        }
    }
}

/// The entry chosen for one session.
#[derive(Clone, Debug, PartialEq)]
pub struct Selected {
    /// The exact build key, or `any`.
    pub build_key: String,
    pub bindings: BTreeMap<String, Location>,
    /// Declared bindings with no location for this build.
    pub unlocated: Vec<String>,
}

#[derive(Clone, Debug, Eq, PartialEq)]
pub struct LocationsError {
    pub code: &'static str,
    /// The owner's binding ID when one entry is at fault.
    pub binding: Option<String>,
}

impl LocationsError {
    fn file() -> Self {
        Self {
            code: "locations_invalid",
            binding: None,
        }
    }

    fn at(code: &'static str, binding: &str) -> Self {
        Self {
            code,
            binding: Some(binding.to_owned()),
        }
    }
}

impl fmt::Display for LocationsError {
    fn fmt(&self, formatter: &mut fmt::Formatter<'_>) -> fmt::Result {
        formatter.write_str(self.code)
    }
}

impl std::error::Error for LocationsError {}

/// A JSON object whose keys must be unique. serde's map types keep the last
/// duplicate silently, which would let a second entry hide the first.
struct Unique<V>(BTreeMap<String, V>);

impl<'de, V: Deserialize<'de>> Deserialize<'de> for Unique<V> {
    fn deserialize<D: Deserializer<'de>>(deserializer: D) -> Result<Self, D::Error> {
        struct Keys<V>(PhantomData<V>);
        impl<'de, V: Deserialize<'de>> Visitor<'de> for Keys<V> {
            type Value = Unique<V>;
            fn expecting(&self, formatter: &mut fmt::Formatter<'_>) -> fmt::Result {
                formatter.write_str("an object with unique keys")
            }
            fn visit_map<A: MapAccess<'de>>(self, mut access: A) -> Result<Self::Value, A::Error> {
                let mut map = BTreeMap::new();
                while let Some((key, value)) = access.next_entry::<String, V>()? {
                    if map.insert(key, value).is_some() {
                        return Err(de::Error::custom("duplicate key"));
                    }
                }
                Ok(Unique(map))
            }
        }
        deserializer.deserialize_map(Keys(PhantomData))
    }
}

/// A whole locations file as received. Deserialize it straight from the raw
/// JSON text or frame: a `serde_json::Value` would already have collapsed a
/// duplicate key, which is why `select` does not accept one.
#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
pub struct LocationsFile {
    schema_version: u32,
    game_id: String,
    builds: Unique<BuildWire>,
}

impl fmt::Debug for LocationsFile {
    fn fmt(&self, formatter: &mut fmt::Formatter<'_>) -> fmt::Result {
        formatter.write_str("LocationsFile { .. }")
    }
}

/// Upper bound for one locations file's text.
pub const MAX_FILE_BYTES: usize = 512 * 1024;

/// Parses locations file text exactly: bounded, no byte-order mark, unique
/// keys, no unknown fields. Shape problems are one fixed code.
pub fn parse(text: &str) -> Result<LocationsFile, LocationsError> {
    if text.is_empty() || text.len() > MAX_FILE_BYTES || text.starts_with('\u{feff}') {
        return Err(LocationsError::file());
    }
    serde_json::from_str(text).map_err(|_| LocationsError::file())
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct BuildWire {
    bindings: Unique<LocationWire>,
}

#[derive(Deserialize)]
#[serde(tag = "kind", rename_all = "snake_case", deny_unknown_fields)]
enum LocationWire {
    Value {
        #[serde(rename = "type")]
        value_type: ValueType,
        module: String,
        #[serde(default)]
        offset: Option<String>,
        #[serde(default)]
        pattern: Option<String>,
        #[serde(default)]
        pointers: Vec<String>,
    },
    Patch {
        module: String,
        #[serde(default)]
        offset: Option<String>,
        #[serde(default)]
        pattern: Option<String>,
        original: String,
        patched: String,
    },
}

/// Hex with an optional sign and optional `0x`, case-insensitive, at most 16
/// digits. Owners copy these from tools that print either case.
pub(crate) fn signed_hex(text: &str) -> Option<i64> {
    let (negative, digits) = match text.as_bytes().first()? {
        b'-' => (true, &text[1..]),
        b'+' => (false, &text[1..]),
        _ => (false, text),
    };
    let digits = digits
        .strip_prefix("0x")
        .or_else(|| digits.strip_prefix("0X"))
        .unwrap_or(digits);
    if digits.is_empty()
        || digits.len() > MAX_HEX_DIGITS
        || !digits.bytes().all(|byte| byte.is_ascii_hexdigit())
    {
        return None;
    }
    let magnitude = u64::from_str_radix(digits, 16).ok()?;
    if negative {
        0_i64.checked_sub_unsigned(magnitude)
    } else {
        i64::try_from(magnitude).ok()
    }
}

fn byte_token(token: &str) -> Option<u8> {
    (token.len() == 2 && token.bytes().all(|byte| byte.is_ascii_hexdigit()))
        .then(|| u8::from_str_radix(token, 16).ok())
        .flatten()
}

fn pattern(text: &str) -> Option<Vec<Option<u8>>> {
    let tokens: Vec<&str> = text.split(' ').filter(|token| !token.is_empty()).collect();
    if tokens.is_empty() || tokens.len() > MAX_PATTERN {
        return None;
    }
    let bytes = tokens
        .iter()
        .map(|token| match *token {
            "?" | "??" => Some(None),
            token => byte_token(token).map(Some),
        })
        .collect::<Option<Vec<Option<u8>>>>()?;
    let concrete = bytes.iter().filter(|byte| byte.is_some()).count();
    (concrete >= MIN_PATTERN_BYTES && bytes[0].is_some() && bytes[bytes.len() - 1].is_some())
        .then_some(bytes)
}

fn bytes(text: &str) -> Option<Vec<u8>> {
    let values = text
        .split(' ')
        .filter(|token| !token.is_empty())
        .map(byte_token)
        .collect::<Option<Vec<u8>>>()?;
    (!values.is_empty() && values.len() <= MAX_PATCH).then_some(values)
}

fn module(text: &str) -> bool {
    !text.is_empty()
        && text.chars().count() <= MAX_MODULE
        && text.trim() == text
        && text.contains('.')
        && !text
            .chars()
            .any(|value| value.is_control() || matches!(value, '/' | '\\' | ':'))
}

pub(crate) fn build_key(text: &str) -> bool {
    (1..=128).contains(&text.chars().take(129).count())
        && text.trim() == text
        && !text.chars().any(char::is_control)
}

fn place(
    module_name: String,
    offset: Option<String>,
    pattern_text: Option<String>,
    pointer_texts: Vec<String>,
) -> Option<Place> {
    if !module(&module_name) || pointer_texts.len() > MAX_POINTERS {
        return None;
    }
    let anchor = match (pattern_text, offset) {
        (Some(text), offset) => Anchor::Pattern {
            bytes: pattern(&text)?,
            offset: offset.as_deref().map_or(Some(0), signed_hex)?,
        },
        (None, Some(offset)) => Anchor::Offset(u64::try_from(signed_hex(&offset)?).ok()?),
        (None, None) => return None,
    };
    let pointers = pointer_texts
        .iter()
        .map(|text| signed_hex(text))
        .collect::<Option<Vec<i64>>>()?;
    Some(Place {
        module: module_name,
        anchor,
        pointers,
    })
}

fn location(wire: LocationWire) -> Option<Location> {
    Some(match wire {
        LocationWire::Value {
            value_type,
            module,
            offset,
            pattern,
            pointers,
        } => Location {
            place: place(module, offset, pattern, pointers)?,
            kind: LocationKind::Value(value_type),
        },
        LocationWire::Patch {
            module,
            offset,
            pattern,
            original,
            patched,
        } => {
            let original = bytes(&original)?;
            let patched = bytes(&patched)?;
            if original.len() != patched.len() || original == patched {
                return None;
            }
            Location {
                place: place(module, offset, pattern, vec![])?,
                kind: LocationKind::Patch { original, patched },
            }
        }
    })
}

fn representable(kind: ValueType, value: f64) -> bool {
    kind.encode(&Scalar::Number(value)).is_some()
}

/// Whether the declared value specification fits this location.
fn fits(location: &Location, spec: &ValueSpec) -> bool {
    match (&location.kind, spec) {
        (LocationKind::Patch { .. }, ValueSpec::Toggle { .. })
        | (LocationKind::Value(ValueType::Bool), ValueSpec::Toggle { .. }) => true,
        (
            LocationKind::Value(kind),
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
            },
        ) if *kind != ValueType::Bool => {
            let grid = match kind.integer_range() {
                // Integer cells need an integer grid anchored at an integer.
                Some(_) => step.fract() == 0.0,
                None => true,
            };
            grid && [*default, *min, *max]
                .iter()
                .all(|value| representable(*kind, *value))
        }
        _ => false,
    }
}

/// Parses a whole locations file and selects the entry for one session.
///
/// Each location must be well formed and fit its binding's value
/// specification; select and text bindings have no memory representation in
/// this adapter. A declared binding without a location for this build is
/// returned as *unlocated*: its controls are unavailable, the rest still run,
/// so the owner can add locations one control at a time. A location for a
/// binding the document no longer declares is ignored, so editing controls
/// never breaks a start.
pub fn select(
    wire: LocationsFile,
    game_id: &str,
    game_build: &str,
    document: &Document,
) -> Result<Selected, LocationsError> {
    if wire.schema_version != SCHEMA_VERSION
        || wire.game_id != game_id
        || wire.builds.0.is_empty()
        || wire.builds.0.len() > MAX_BUILDS
        || !wire.builds.0.keys().all(|key| build_key(key))
    {
        return Err(LocationsError::file());
    }
    let mut builds = wire.builds.0;
    let (build_key, entry) = match builds.remove(game_build) {
        Some(entry) if game_build != ANY_BUILD => (game_build.to_owned(), entry),
        _ => match builds.remove(ANY_BUILD) {
            Some(entry) => (ANY_BUILD.to_owned(), entry),
            None => {
                return Err(LocationsError {
                    code: "build_unlisted",
                    binding: None,
                });
            }
        },
    };
    let declared: BTreeSet<&str> = document
        .bindings
        .iter()
        .map(|binding| binding.id.as_str())
        .collect();
    let mut bindings = BTreeMap::new();
    for (id, wire) in entry.bindings.0 {
        if !valid_id(&id) {
            return Err(LocationsError::at("location_invalid", &id));
        }
        let location = location(wire).ok_or_else(|| LocationsError::at("location_invalid", &id))?;
        if build_key == ANY_BUILD
            && (!matches!(location.place.anchor, Anchor::Pattern { .. })
                || !location.place.pointers.is_empty())
        {
            return Err(LocationsError::at("location_build_specific", &id));
        }
        if declared.contains(id.as_str()) {
            bindings.insert(id, location);
        }
    }
    let mut unlocated = Vec::new();
    for binding in &document.bindings {
        match bindings.get(&binding.id) {
            None => unlocated.push(binding.id.clone()),
            Some(location) if !fits(location, &binding.value) => {
                return Err(LocationsError::at("location_type_mismatch", &binding.id));
            }
            Some(_) => {}
        }
    }
    Ok(Selected {
        unlocated,
        build_key,
        bindings,
    })
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::{Value, json};

    fn document() -> Document {
        serde_json::from_value(json!({
            "schema_version": 1,
            "controls": [
                {"id":"gold","label":"Gold","description":"","required_benefits":[],
                 "bindings":["gold"],"value":{"kind":"number","default":0,"min":0,"max":100000,"step":1}},
                {"id":"god","label":"God","description":"","required_benefits":[],
                 "bindings":["god"],"value":{"kind":"toggle","default":false}}
            ],
            "bindings": [
                {"id":"gold","value":{"kind":"number","default":0,"min":0,"max":100000,"step":1}},
                {"id":"god","value":{"kind":"toggle","default":false}}
            ]
        }))
        .unwrap()
    }

    fn file(build: &str, gold: Value, god: Value) -> Value {
        json!({"schema_version":1,"game_id":"example-game","builds":{build:{"bindings":{"gold":gold,"god":god}}}})
    }

    fn run(file: &Value, build: &str) -> Result<Selected, LocationsError> {
        select(
            parse(&file.to_string())?,
            "example-game",
            build,
            &document(),
        )
    }

    fn gold() -> Value {
        json!({"kind":"value","type":"i32","module":"Game.exe","offset":"1A2B0","pointers":["10","-8"]})
    }

    fn god() -> Value {
        json!({"kind":"patch","module":"GameAssembly.dll","pattern":"89 41 ?? 48 8B","offset":"+0",
               "original":"89 41 10","patched":"90 90 90"})
    }

    #[test]
    fn an_exact_build_entry_selects_typed_locations() {
        let selected = run(&file("1690000000", gold(), god()), "1690000000")
            .expect("a well-formed file selects");
        assert_eq!(selected.build_key, "1690000000");
        let gold = &selected.bindings["gold"];
        assert_eq!(gold.place.anchor, Anchor::Offset(0x1a2b0));
        assert_eq!(gold.place.pointers, vec![0x10, -8]);
        assert_eq!(gold.kind, LocationKind::Value(ValueType::I32));
        let god = &selected.bindings["god"];
        assert_eq!(
            god.place.anchor,
            Anchor::Pattern {
                bytes: vec![Some(0x89), Some(0x41), None, Some(0x48), Some(0x8b)],
                offset: 0
            }
        );
        assert!(god.holds(&Scalar::Bool(true)));
        assert!(!god.holds(&Scalar::Number(1.0)));
        assert_eq!(god.width(), 3);
    }

    #[test]
    fn another_build_falls_back_only_to_pattern_only_any() {
        assert_eq!(
            run(&file("111", gold(), god()), "222").unwrap_err().code,
            "build_unlisted"
        );
        assert_eq!(
            run(&file(ANY_BUILD, gold(), god()), "222").unwrap_err(),
            LocationsError::at("location_build_specific", "gold")
        );
        let patterned = json!({"kind":"value","type":"i32","module":"Game.exe","pattern":"01 02 03 04","offset":"8"});
        let selected = run(&file(ANY_BUILD, patterned.clone(), god()), "222").unwrap();
        assert_eq!(selected.build_key, ANY_BUILD);
        let mut pointed = patterned;
        pointed["pointers"] = json!(["8"]);
        assert_eq!(
            run(&file(ANY_BUILD, pointed, god()), "222").unwrap_err(),
            LocationsError::at("location_build_specific", "gold"),
            "object layouts are build-specific too"
        );
        assert_eq!(
            run(&file("111", gold(), god()), ANY_BUILD)
                .unwrap_err()
                .code,
            "build_unlisted",
            "a build literally named any never selects a specific entry"
        );
    }

    #[test]
    fn unlocated_bindings_are_listed_and_stale_ones_ignored_but_types_must_fit() {
        let mut missing = file("7", gold(), god());
        missing["builds"]["7"]["bindings"]
            .as_object_mut()
            .unwrap()
            .remove("god");
        let selected = run(&missing, "7").expect("a missing location does not refuse the file");
        assert_eq!(selected.unlocated, vec!["god".to_owned()]);
        assert!(!selected.bindings.contains_key("god"));
        let mut extra = file("7", gold(), god());
        extra["builds"]["7"]["bindings"]["ghost"] = gold();
        let selected = run(&extra, "7").expect("a location for an undeclared binding is ignored");
        assert!(!selected.bindings.contains_key("ghost") && selected.unlocated.is_empty());
        let mut broken = file("7", gold(), god());
        broken["builds"]["7"]["bindings"]["ghost"] =
            json!({"kind":"value","type":"i32","module":"Game.exe"});
        assert_eq!(
            run(&broken, "7").unwrap_err(),
            LocationsError::at("location_invalid", "ghost"),
            "an ignored entry must still be well formed"
        );
        let narrow = json!({"kind":"value","type":"u8","module":"Game.exe","offset":"10"});
        assert_eq!(
            run(&file("7", narrow, god()), "7").unwrap_err(),
            LocationsError::at("location_type_mismatch", "gold"),
            "a u8 cannot hold the declared 100000 maximum"
        );
        assert_eq!(
            run(&file("7", god(), gold()), "7").unwrap_err().code,
            "location_type_mismatch"
        );
    }

    #[test]
    fn malformed_entries_are_refused_by_binding() {
        for bad in [
            json!({"kind":"value","type":"i32","module":"Game.exe"}),
            json!({"kind":"value","type":"i32","module":"C:\\Game.exe","offset":"10"}),
            json!({"kind":"value","type":"i32","module":"Game.exe","offset":"-10"}),
            json!({"kind":"value","type":"i32","module":"Game.exe","offset":"12345678901234567"}),
            json!({"kind":"value","type":"i32","module":"Game.exe","pattern":"?? 01 02 03 04"}),
            json!({"kind":"value","type":"i32","module":"Game.exe","pattern":"01 02 03"}),
            json!({"kind":"value","type":"i32","module":"Game.exe","offset":"10","pointers":["zz"]}),
        ] {
            assert_eq!(
                run(&file("7", bad.clone(), god()), "7").unwrap_err(),
                LocationsError::at("location_invalid", "gold"),
                "{bad}"
            );
        }
        for bad in [
            json!({"kind":"patch","module":"Game.exe","offset":"10","original":"89 41","patched":"90"}),
            json!({"kind":"patch","module":"Game.exe","offset":"10","original":"90 90","patched":"90 90"}),
        ] {
            assert_eq!(
                run(&file("7", gold(), bad.clone()), "7").unwrap_err(),
                LocationsError::at("location_invalid", "god"),
                "{bad}"
            );
        }
        let pointed = json!({"kind":"patch","module":"Game.exe","offset":"10","original":"89","patched":"90","pointers":["8"]});
        assert_eq!(
            run(&file("7", gold(), pointed), "7").unwrap_err().code,
            "locations_invalid",
            "a patch has no pointer links, so the field is unknown"
        );
    }

    #[test]
    fn the_file_text_and_shape_are_exact() {
        let mut version = file("7", gold(), god());
        version["schema_version"] = json!(2);
        assert_eq!(run(&version, "7").unwrap_err().code, "locations_invalid");
        let text = file("7", gold(), god()).to_string();
        assert_eq!(
            select(parse(&text).unwrap(), "other-game", "7", &document())
                .unwrap_err()
                .code,
            "locations_invalid"
        );
        let duplicate = r#"{"schema_version":1,"game_id":"example-game","builds":{"7":{"bindings":{}},"7":{"bindings":{}}}}"#;
        assert_eq!(parse(duplicate).unwrap_err().code, "locations_invalid");
        let shadowed = text.replacen(r#""gold":"#, r#""gold":{"kind":"value"},"gold":"#, 1);
        assert_eq!(
            parse(&shadowed).unwrap_err().code,
            "locations_invalid",
            "a binding key cannot repeat"
        );
        assert_eq!(
            parse(&format!("\u{feff}{text}")).unwrap_err().code,
            "locations_invalid"
        );
        assert_eq!(parse("").unwrap_err().code, "locations_invalid");
    }

    #[test]
    fn value_types_round_trip_only_exact_values() {
        assert_eq!(ValueType::Bool.decode(&[2]), None, "a bool byte is 0 or 1");
        assert_eq!(ValueType::U8.encode(&Scalar::Number(256.0)), None);
        assert_eq!(
            ValueType::I16.encode(&Scalar::Number(-2.0)),
            Some(vec![0xfe, 0xff])
        );
        assert_eq!(ValueType::I32.encode(&Scalar::Number(1.5)), None);
        assert_eq!(
            ValueType::F32.encode(&Scalar::Number(0.1)),
            None,
            "0.1 has no exact f32"
        );
        assert_eq!(
            ValueType::F32.encode(&Scalar::Number(0.5)),
            Some(0.5f32.to_le_bytes().to_vec())
        );
        let zero = ValueType::F32.decode(&(-0.0f32).to_le_bytes());
        assert!(
            matches!(zero, Some(Scalar::Number(value)) if value.to_bits() == (-0.0f64).to_bits())
        );
        assert_eq!(
            ValueType::U32.decode(&u32::MAX.to_le_bytes()),
            Some(Scalar::Number(u32::MAX as f64))
        );
        assert_eq!(ValueType::Bool.encode(&Scalar::Number(1.0)), None);
    }

    /// The same cases drive `tests/test_own_locations.py`, so the in-app
    /// editor's Python checks and this parser cannot drift apart.
    #[test]
    fn shared_location_cases_match_the_python_editor() {
        let cases: Vec<Value> =
            serde_json::from_str(include_str!("../tests/fixtures/location-cases.json")).unwrap();
        assert!(cases.len() >= 30);
        for case in cases {
            let spec = case["spec"].clone();
            let document: Document = serde_json::from_value(json!({
                "schema_version": 1,
                "controls": [{"id":"c","label":"C","description":"","required_benefits":[],
                              "bindings":["b"],"value":spec}],
                "bindings": [{"id":"b","value":spec}]
            }))
            .unwrap_or_else(|_| panic!("{} has a valid spec", case["name"]));
            let file = json!({"schema_version":1,"game_id":"g","builds":{"7":{"bindings":{"b":case["location"]}}}});
            let result =
                parse(&file.to_string()).and_then(|file| select(file, "g", "7", &document));
            let actual = match result {
                Ok(_) => "valid",
                Err(error) if error.code == "location_type_mismatch" => "mismatch",
                Err(_) => "invalid",
            };
            assert_eq!(actual, case["result"], "{}", case["name"]);
        }
    }
}
