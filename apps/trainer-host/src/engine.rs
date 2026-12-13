//! Bounded Lua proposals only: no target I/O, entitlement verification or restoration.

use std::{
    cell::Cell,
    collections::BTreeSet,
    rc::Rc,
    time::{Duration, Instant},
};

use mlua::{
    Function, HookTriggers, Lua, LuaOptions, MultiValue, StdLib, Table, Value, VmState,
    chunk::ChunkMode,
};

use crate::{
    HostError,
    model::{Action, BindingValue, Document, Effect, Program, Scalar, valid_id},
};

const MEMORY_BYTES: usize = 16 * 1024 * 1024;
const INSTRUCTIONS: u32 = 200_000;
const HOOK_INTERVAL: u32 = 1_000;
const DEADLINE: Duration = Duration::from_millis(100);
const MAX_EFFECTS: usize = 64;
const MAX_EFFECT_BYTES: usize = 24 * 1024;

#[derive(Clone, Copy, Eq, PartialEq)]
enum Lifecycle {
    Created,
    Started,
    Stopped,
    Poisoned,
}

pub(crate) struct Budget {
    instructions: Cell<u32>,
    started: Cell<Option<Instant>>,
    fatal: Cell<bool>,
}

impl Budget {
    fn new() -> Self {
        Self {
            instructions: Cell::new(0),
            started: Cell::new(None),
            fatal: Cell::new(false),
        }
    }

    pub(crate) fn begin(&self) -> Result<(), HostError> {
        self.check()?;
        self.instructions.set(0);
        self.started.set(Some(Instant::now()));
        self.check()
    }

    fn check(&self) -> Result<(), HostError> {
        if self.fatal.get()
            || self
                .started
                .get()
                .is_some_and(|start| start.elapsed() >= DEADLINE)
        {
            self.fatal.set(true);
            return Err(HostError::BudgetExceeded);
        }
        Ok(())
    }

    fn hook(&self) -> mlua::Result<VmState> {
        let count = self.instructions.get().saturating_add(HOOK_INTERVAL);
        self.instructions.set(count);
        if count >= INSTRUCTIONS || self.check().is_err() {
            self.fatal.set(true);
            // Never include source, stack, callback values or interpreter diagnostics.
            return Err(mlua::Error::RuntimeError("budget_exceeded".into()));
        }
        Ok(VmState::Continue)
    }

    /// Like `finish`, keeping a script error for the owner (code-first
    /// describe only); `Err(None)` is the budget or memory limit.
    pub(crate) fn finish_raw<T>(&self, result: mlua::Result<T>) -> Result<T, Option<mlua::Error>> {
        let deadline = self.check();
        self.started.set(None);
        if deadline.is_err() {
            return Err(None);
        }
        result.map_err(|error| {
            if memory_error(&error) || self.fatal.get() {
                self.fatal.set(true);
                None
            } else {
                Some(error)
            }
        })
    }

    fn finish<T>(&self, result: mlua::Result<T>) -> Result<T, HostError> {
        // C-library calls and short callbacks may not reach an instruction hook.
        let deadline = self.check();
        self.started.set(None);
        deadline?;
        result.map_err(|error| {
            if memory_error(&error) {
                self.fatal.set(true);
                HostError::BudgetExceeded
            } else {
                HostError::ScriptFailed
            }
        })
    }
}

fn memory_error(error: &mlua::Error) -> bool {
    // No Display/Debug conversion: mlua errors can contain private script data.
    match error {
        mlua::Error::MemoryError(_) => true,
        mlua::Error::CallbackError { cause, .. }
        | mlua::Error::BadArgument { cause, .. }
        | mlua::Error::WithContext { cause, .. } => memory_error(cause),
        _ => false,
    }
}

struct Callbacks {
    start: Option<Function>,
    set: Function,
    stop: Option<Function>,
}

/// One isolated VM and its terminal lifecycle. Lua values are never public results.
pub struct Engine {
    lua: Lua,
    document: Document,
    callbacks: Callbacks,
    lifecycle: Lifecycle,
    budget: Rc<Budget>,
}

impl std::fmt::Debug for Engine {
    fn fmt(&self, formatter: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        formatter.write_str("Engine { .. }")
    }
}

/// The restricted Lua state every program and every code-first describe runs
/// in: table, string, math and utf8 only, no loading, I/O, debug or
/// metatables, a memory limit and an instruction/time budget.
pub(crate) fn sandbox() -> Result<(Lua, Rc<Budget>), HostError> {
    let lua = Lua::new_with(
        StdLib::TABLE | StdLib::STRING | StdLib::MATH | StdLib::UTF8,
        LuaOptions::default(),
    )
    .map_err(|_| HostError::ScriptFailed)?;
    lua.set_memory_limit(MEMORY_BYTES)
        .map_err(|_| HostError::BudgetExceeded)?;
    let globals = lua.globals();
    for name in [
        "io",
        "os",
        "package",
        "debug",
        "coroutine",
        "load",
        "loadfile",
        "dofile",
        "require",
        "print",
        "warn",
        "collectgarbage",
        "pcall",
        "xpcall",
        "setmetatable",
        "getmetatable",
    ] {
        globals
            .raw_set(name, Value::Nil)
            .map_err(|_| HostError::ScriptFailed)?;
    }
    let string: Table = globals
        .raw_get("string")
        .map_err(|_| HostError::ScriptFailed)?;
    string
        .raw_set("dump", Value::Nil)
        .map_err(|_| HostError::ScriptFailed)?;
    let budget = Rc::new(Budget::new());
    let hook_budget = Rc::clone(&budget);
    lua.set_hook(
        HookTriggers::new().every_nth_instruction(HOOK_INTERVAL),
        move |_, _| hook_budget.hook(),
    )
    .map_err(|_| HostError::ScriptFailed)?;
    Ok((lua, budget))
}

impl Engine {
    pub fn new(program: Program) -> Result<Self, HostError> {
        program.validate()?;
        let (lua, budget) = sandbox()?;
        // Code-first mods run unchanged: their declarations are recorded and
        // ignored here (the document came from their describe pass).
        crate::declare::install(&lua, &crate::declare::new_state())
            .map_err(|_| HostError::ScriptFailed)?;
        budget.begin()?;
        let values = budget.finish(
            lua.load(program.source.as_bytes())
                .set_name("trainer")
                .set_mode(ChunkMode::Text)
                .eval::<MultiValue>(),
        )?;
        let callbacks = callbacks(one_table(values)?)?;
        Ok(Self {
            lua,
            document: program.document,
            callbacks,
            lifecycle: Lifecycle::Created,
            budget,
        })
    }

    /// Exact snapshot capabilities, computed without running Lua or mutating lifecycle.
    pub fn required_bindings(
        &self,
        action: &Action,
        grants: &[String],
    ) -> Result<Vec<String>, HostError> {
        if matches!(self.lifecycle, Lifecycle::Poisoned | Lifecycle::Stopped) {
            return Err(HostError::InvalidState);
        }
        let grants = valid_grants(grants)?;
        let mut bindings = BTreeSet::new();
        match action {
            Action::Start => {
                if self.lifecycle != Lifecycle::Created {
                    return Err(HostError::InvalidState);
                }
                for control in &self.document.controls {
                    if control
                        .required_benefits
                        .iter()
                        .all(|benefit| grants.contains(benefit.as_str()))
                    {
                        bindings.extend(control.bindings.iter().cloned());
                    }
                }
            }
            Action::Set { control_id, value } => {
                if self.lifecycle != Lifecycle::Started {
                    return Err(HostError::InvalidState);
                }
                let control = self
                    .document
                    .controls
                    .iter()
                    .find(|control| &control.id == control_id)
                    .ok_or(HostError::InvalidControl)?;
                if !control.value.accepts(value) {
                    return Err(HostError::InvalidControl);
                }
                if !control
                    .required_benefits
                    .iter()
                    .all(|benefit| grants.contains(benefit.as_str()))
                {
                    return Err(HostError::AccessDenied);
                }
                bindings.extend(control.bindings.iter().cloned());
            }
            Action::Stop => {
                if self.lifecycle != Lifecycle::Started {
                    return Err(HostError::InvalidState);
                }
                // Cleanup belongs to the future trusted broker, never expired Lua grants.
            }
        }
        Ok(bindings.into_iter().collect())
    }

    pub fn execute(
        &mut self,
        action: Action,
        snapshot: Vec<BindingValue>,
        grants: Vec<String>,
    ) -> Result<Vec<Effect>, HostError> {
        let capabilities = self.required_bindings(&action, &grants)?;
        self.validate_snapshot(&snapshot, &capabilities)?;
        let result = self.invoke(&action, &snapshot, &capabilities);
        match result {
            Ok(effects) => {
                self.lifecycle = match action {
                    Action::Stop => Lifecycle::Stopped,
                    _ => Lifecycle::Started,
                };
                Ok(effects)
            }
            Err(error) => {
                self.lifecycle = Lifecycle::Poisoned;
                Err(error)
            }
        }
    }

    /// Start while some binding locations are absent (a broker partial start).
    /// The capability set is the union of the bindings of accessible controls
    /// none of whose bindings is listed in `unavailable`; the snapshot must
    /// equal that set exactly and `on_start` may only propose effects inside
    /// it. An empty `unavailable` is exactly `execute(Action::Start, ..)`.
    pub fn execute_start_available(
        &mut self,
        snapshot: Vec<BindingValue>,
        grants: Vec<String>,
        unavailable: &[String],
    ) -> Result<Vec<Effect>, HostError> {
        if self.lifecycle != Lifecycle::Created {
            return Err(HostError::InvalidState);
        }
        let granted = valid_grants(&grants)?;
        if unavailable.len() > self.document.bindings.len() {
            return Err(HostError::InvalidState);
        }
        let mut missing = BTreeSet::new();
        for binding in unavailable {
            if !self
                .document
                .bindings
                .iter()
                .any(|declared| &declared.id == binding)
                || !missing.insert(binding.as_str())
            {
                return Err(HostError::InvalidState);
            }
        }
        let mut capabilities = BTreeSet::new();
        for control in &self.document.controls {
            if control
                .required_benefits
                .iter()
                .all(|benefit| granted.contains(benefit.as_str()))
                && !control
                    .bindings
                    .iter()
                    .any(|binding| missing.contains(binding.as_str()))
            {
                capabilities.extend(control.bindings.iter().cloned());
            }
        }
        let capabilities: Vec<String> = capabilities.into_iter().collect();
        self.validate_snapshot(&snapshot, &capabilities)?;
        match self.invoke(&Action::Start, &snapshot, &capabilities) {
            Ok(effects) => {
                self.lifecycle = Lifecycle::Started;
                Ok(effects)
            }
            Err(error) => {
                self.lifecycle = Lifecycle::Poisoned;
                Err(error)
            }
        }
    }

    fn validate_snapshot(
        &self,
        snapshot: &[BindingValue],
        capabilities: &[String],
    ) -> Result<(), HostError> {
        if snapshot.len() != capabilities.len() {
            return Err(HostError::InvalidState);
        }
        let mut seen = BTreeSet::new();
        for item in snapshot {
            let binding = self
                .document
                .bindings
                .iter()
                .find(|binding| binding.id == item.binding)
                .ok_or(HostError::InvalidState)?;
            if !seen.insert(item.binding.as_str())
                || capabilities.binary_search(&item.binding).is_err()
                || !binding.value.accepts(&item.value)
            {
                return Err(HostError::InvalidState);
            }
        }
        Ok(())
    }

    fn invoke(
        &self,
        action: &Action,
        snapshot: &[BindingValue],
        capabilities: &[String],
    ) -> Result<Vec<Effect>, HostError> {
        let callback = match action {
            Action::Start => self.callbacks.start.as_ref(),
            Action::Set { .. } => Some(&self.callbacks.set),
            Action::Stop => self.callbacks.stop.as_ref(),
        };
        let Some(callback) = callback else {
            return Ok(Vec::new());
        };
        self.budget.begin()?;
        let result = (|| -> mlua::Result<MultiValue> {
            let table = self.lua.create_table_with_capacity(0, snapshot.len())?;
            for item in snapshot {
                table.raw_set(item.binding.as_str(), self.lua_value(&item.value)?)?;
            }
            match action {
                Action::Set { control_id, value } => {
                    callback.call((control_id.as_str(), self.lua_value(value)?, table))
                }
                _ => callback.call(table),
            }
        })();
        let values = self.budget.finish(result)?;
        let effects = self.effects(one_table(values)?, capabilities)?;
        // Rust-side output validation is bounded too; no result escapes a late fatal budget.
        if serde_json::to_vec(&effects)
            .map_err(|_| HostError::ScriptFailed)?
            .len()
            > MAX_EFFECT_BYTES
        {
            return Err(HostError::BudgetExceeded);
        }
        Ok(effects)
    }

    fn lua_value(&self, scalar: &Scalar) -> mlua::Result<Value> {
        Ok(match scalar {
            Scalar::Bool(value) => Value::Boolean(*value),
            Scalar::Number(value) => Value::Number(*value),
            Scalar::String(value) => Value::String(self.lua.create_string(value.as_bytes())?),
        })
    }

    fn effects(&self, table: Table, capabilities: &[String]) -> Result<Vec<Effect>, HostError> {
        plain_table(&table)?;
        if table.raw_len() > MAX_EFFECTS {
            return Err(HostError::BudgetExceeded);
        }
        let mut indexed = Vec::new();
        for pair in table.pairs::<Value, Value>() {
            if indexed.len() == MAX_EFFECTS {
                return Err(HostError::BudgetExceeded);
            }
            let (key, value) = pair.map_err(|_| HostError::ScriptFailed)?;
            let Value::Integer(index) = key else {
                return Err(HostError::ScriptFailed);
            };
            if index < 1 || index > MAX_EFFECTS as i64 {
                return Err(HostError::ScriptFailed);
            }
            let Value::Table(record) = value else {
                return Err(HostError::ScriptFailed);
            };
            indexed.push((index, record));
        }
        indexed.sort_unstable_by_key(|(index, _)| *index);
        let mut seen = BTreeSet::new();
        let mut effects = Vec::with_capacity(indexed.len());
        for (offset, (index, record)) in indexed.into_iter().enumerate() {
            if index != offset as i64 + 1 {
                return Err(HostError::ScriptFailed);
            }
            exact_keys(&record, &["binding", "value"])?;
            let binding = lua_string(
                record
                    .raw_get::<Value>("binding")
                    .map_err(|_| HostError::ScriptFailed)?,
            )?;
            if capabilities.binary_search(&binding).is_err() || !seen.insert(binding.clone()) {
                return Err(HostError::ScriptFailed);
            }
            let value = scalar(
                record
                    .raw_get::<Value>("value")
                    .map_err(|_| HostError::ScriptFailed)?,
            )?;
            let specification = self
                .document
                .bindings
                .iter()
                .find(|candidate| candidate.id == binding)
                .ok_or(HostError::ScriptFailed)?;
            if !specification.value.accepts(&value) {
                return Err(HostError::ScriptFailed);
            }
            effects.push(Effect { binding, value });
        }
        Ok(effects)
    }
}

fn valid_grants(grants: &[String]) -> Result<BTreeSet<&str>, HostError> {
    if grants.len() > 128 {
        return Err(HostError::InvalidState);
    }
    let mut unique = BTreeSet::new();
    for grant in grants {
        if !valid_id(grant) || !unique.insert(grant.as_str()) {
            return Err(HostError::InvalidState);
        }
    }
    Ok(unique)
}

fn plain_table(table: &Table) -> Result<(), HostError> {
    if table.metatable().is_some() {
        return Err(HostError::ScriptFailed);
    }
    Ok(())
}

fn exact_keys(table: &Table, expected: &[&str]) -> Result<(), HostError> {
    plain_table(table)?;
    let mut count = 0;
    for pair in table.pairs::<Value, Value>() {
        count += 1;
        if count > expected.len() {
            return Err(HostError::ScriptFailed);
        }
        let (key, _) = pair.map_err(|_| HostError::ScriptFailed)?;
        if !expected.contains(&lua_string(key)?.as_str()) {
            return Err(HostError::ScriptFailed);
        }
    }
    if count != expected.len() {
        return Err(HostError::ScriptFailed);
    }
    Ok(())
}

fn one_table(mut values: MultiValue) -> Result<Table, HostError> {
    if values.len() != 1 {
        return Err(HostError::ScriptFailed);
    }
    match values.pop_front() {
        Some(Value::Table(table)) => {
            plain_table(&table)?;
            Ok(table)
        }
        _ => Err(HostError::ScriptFailed),
    }
}

fn callbacks(table: Table) -> Result<Callbacks, HostError> {
    plain_table(&table)?;
    let mut start = None;
    let mut set = None;
    let mut stop = None;
    let mut count = 0;
    for pair in table.pairs::<Value, Value>() {
        count += 1;
        if count > 3 {
            return Err(HostError::ScriptFailed);
        }
        let (key, value) = pair.map_err(|_| HostError::ScriptFailed)?;
        let name = lua_string(key)?;
        let Value::Function(function) = value else {
            return Err(HostError::ScriptFailed);
        };
        match name.as_str() {
            "on_start" => start = Some(function),
            "on_set" => set = Some(function),
            "on_stop" => stop = Some(function),
            _ => return Err(HostError::ScriptFailed),
        }
    }
    Ok(Callbacks {
        start,
        set: set.ok_or(HostError::ScriptFailed)?,
        stop,
    })
}

fn lua_string(value: Value) -> Result<String, HostError> {
    let Value::String(value) = value else {
        return Err(HostError::ScriptFailed);
    };
    // Maximum valid scalar is256 Unicode scalars (1024 UTF8 bytes); keys are smaller.
    if value.as_bytes().len() > 1024 {
        return Err(HostError::ScriptFailed);
    }
    value
        .to_str()
        .map(|value| value.to_owned())
        .map_err(|_| HostError::ScriptFailed)
}

fn scalar(value: Value) -> Result<Scalar, HostError> {
    match value {
        Value::Boolean(value) => Ok(Scalar::Bool(value)),
        Value::Integer(value) => Ok(Scalar::Number(value as f64)),
        Value::Number(value) if value.is_finite() => Ok(Scalar::Number(value)),
        Value::String(value) => lua_string(Value::String(value)).map(Scalar::String),
        _ => Err(HostError::ScriptFailed),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn elapsed_deadline_without_a_hook_is_fatal_and_cannot_be_reset() {
        let budget = Budget::new();
        budget.begin().unwrap();
        budget.started.set(Some(Instant::now() - DEADLINE));
        assert_eq!(budget.finish(Ok(())), Err(HostError::BudgetExceeded));
        assert_eq!(budget.begin(), Err(HostError::BudgetExceeded));
    }

    #[test]
    fn instruction_failure_is_sticky_after_hook_and_completed_call() {
        let budget = Budget::new();
        budget.begin().unwrap();
        for _ in 0..INSTRUCTIONS / HOOK_INTERVAL - 1 {
            assert!(matches!(budget.hook(), Ok(VmState::Continue)));
        }
        assert!(budget.hook().is_err());
        // Even a hypothetical caught Lua error cannot turn a latched failure into success.
        assert_eq!(budget.finish(Ok(())), Err(HostError::BudgetExceeded));
        assert_eq!(budget.begin(), Err(HostError::BudgetExceeded));
    }

    #[test]
    fn hidden_metatables_are_rejected_without_invoking_their_functions() {
        let lua = Lua::new();
        let table = lua.create_table().unwrap();
        let metatable = lua.create_table().unwrap();
        let called = Rc::new(Cell::new(false));
        let observed = Rc::clone(&called);
        let function = lua
            .create_function(move |_, ()| {
                observed.set(true);
                Ok(())
            })
            .unwrap();
        for name in ["__pairs", "__index", "__len", "__tostring"] {
            metatable.raw_set(name, function.clone()).unwrap();
        }
        metatable.raw_set("__metatable", false).unwrap();
        table.set_metatable(Some(metatable)).unwrap();
        assert_eq!(plain_table(&table), Err(HostError::ScriptFailed));
        assert_eq!(
            exact_keys(&table, &["binding", "value"]),
            Err(HostError::ScriptFailed)
        );
        assert!(!called.get());
    }
}
