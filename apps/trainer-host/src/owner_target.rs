//! Owner-machine target adapter `windows-owner-v1`.
//!
//! It keeps `windows-rpm-v1`'s identity rules: the instance comes from the
//! creation time of the handle it holds, every read and exchange re-proves
//! that instance, and `Retired` comes only from that handle signalling. On top
//! it resolves the location forms a Lua trainer needs
//! (`crate::locations`):
//!
//! - module base plus offset, with the module found once at attach and its
//!   mapping re-checked before every operation;
//! - pointer links, followed again on every operation, so a game object that
//!   moves is found where it is now;
//! - byte patterns, matched exactly once inside the module image at attach;
//! - code-byte patches, written through a temporary protection change that is
//!   put back before the exchange reports.
//!
//! An absent location (a null or unreadable pointer link, a page that is not
//! committed writable memory, bytes that are not the binding's shape) is
//! `TargetError::Unresolved`: the held instance was confirmed and nothing was
//! written. Anything that may have written stays `Unavailable`.
//!
//! The adapter's limits are the same as `windows-rpm-v1`'s: one exchange is
//! read, compare, write, verify with no atomic cross-process compare, and
//! `durable()` stays `None`, so restoration is the broker's in-memory journal.
//! It is for the person's own machine and the Lua trainers they added only. It uses documented
//! Win32 memory calls, no driver, no injected thread and no hidden handle.

use std::cell::RefCell;
use std::collections::BTreeMap;
use std::ffi::c_void;
use std::mem::{size_of, zeroed};
use std::os::windows::io::{AsRawHandle, FromRawHandle, OwnedHandle};
use std::rc::Rc;
use std::time::{Duration, Instant};

use windows_sys::Win32::Foundation::{
    ERROR_BAD_LENGTH, GetLastError, HANDLE, INVALID_HANDLE_VALUE,
};
use windows_sys::Win32::System::Diagnostics::Debug::{
    FlushInstructionCache, ReadProcessMemory, WriteProcessMemory,
};
use windows_sys::Win32::System::Diagnostics::ToolHelp::{
    CreateToolhelp32Snapshot, MODULEENTRY32W, Module32FirstW, Module32NextW, TH32CS_SNAPMODULE,
    TH32CS_SNAPMODULE32,
};
use windows_sys::Win32::System::Memory::{
    MEM_COMMIT, MEM_IMAGE, MEMORY_BASIC_INFORMATION, PAGE_EXECUTE, PAGE_EXECUTE_READ,
    PAGE_EXECUTE_READWRITE, PAGE_EXECUTE_WRITECOPY, PAGE_GUARD, PAGE_READONLY, PAGE_READWRITE,
    PAGE_WRITECOPY, VirtualProtectEx, VirtualQueryEx,
};
use windows_sys::Win32::System::Threading::IsWow64Process;

use crate::broker::{Exchange, Target, TargetError, TargetIdentity, TargetState};
use crate::claims::Range;
use crate::locations::{Anchor, Location, LocationKind};
use crate::model::Scalar;
use crate::windows_target::{AttachError, ProcessBirth, creation, exited, hold};

pub const ADAPTER_ID: &str = "windows-owner-v1";
const SCAN_LIMIT: u64 = 1 << 30;
const SCAN_BUDGET: Duration = Duration::from_secs(5);
const SCAN_CHUNK: usize = 1 << 20;
const SNAPSHOT_RETRIES: usize = 8;
const MAX_MODULES: usize = 8192;
const READABLE: [u32; 6] = [
    PAGE_READONLY,
    PAGE_READWRITE,
    PAGE_WRITECOPY,
    PAGE_EXECUTE_READ,
    PAGE_EXECUTE_READWRITE,
    PAGE_EXECUTE_WRITECOPY,
];
const WRITABLE: [u32; 4] = [
    PAGE_READWRITE,
    PAGE_WRITECOPY,
    PAGE_EXECUTE_READWRITE,
    PAGE_EXECUTE_WRITECOPY,
];
const EXECUTABLE: [u32; 4] = [
    PAGE_EXECUTE,
    PAGE_EXECUTE_READ,
    PAGE_EXECUTE_READWRITE,
    PAGE_EXECUTE_WRITECOPY,
];

/// Why an attach was refused. Codes name the stage the owner can act on.
#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub enum OwnerAttachError {
    /// The target description is not usable as a broker identity.
    Description,
    /// No location was supplied.
    Empty,
    /// The PID could not be opened with memory access.
    Inaccessible,
    /// The instance had already exited.
    Retired,
    /// The PID is not the instance discovery reported.
    Changed,
    /// The named module is not loaded, or more than one module has its name.
    Module,
    /// The byte pattern does not occur in the module image.
    PatternMissing,
    /// The byte pattern occurs more than once.
    PatternAmbiguous,
    /// The module image is too large or the scan ran out of time.
    PatternBudget,
    /// The anchored address lies outside the module image.
    Outside,
    /// A pointer-free value location is not committed writable memory.
    NotWritable,
    /// A patch site is not in the module image or holds neither byte run.
    PatchMismatch,
}

impl OwnerAttachError {
    pub const fn code(self) -> &'static str {
        match self {
            Self::Description => "invalid_target",
            Self::Empty => "no_locations",
            Self::Inaccessible => "attach_failed",
            Self::Retired => "target_exited",
            Self::Changed => "target_changed",
            Self::Module => "module_missing",
            Self::PatternMissing => "pattern_not_found",
            Self::PatternAmbiguous => "pattern_ambiguous",
            Self::PatternBudget => "pattern_budget",
            Self::Outside => "location_outside_module",
            Self::NotWritable => "location_not_writable",
            Self::PatchMismatch => "patch_mismatch",
        }
    }
}

/// An attach refusal and, for a location problem, the owner's binding ID.
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct AttachFailure {
    pub error: OwnerAttachError,
    pub binding: Option<String>,
}

impl AttachFailure {
    fn plain(error: OwnerAttachError) -> Self {
        Self {
            error,
            binding: None,
        }
    }

    fn at(error: OwnerAttachError, binding: &str) -> Self {
        Self {
            error,
            binding: Some(binding.to_owned()),
        }
    }
}

#[derive(Clone, Copy, Debug, Eq, PartialEq)]
struct Module {
    base: u64,
    size: u64,
}

impl Module {
    fn end(self) -> u64 {
        self.base.saturating_add(self.size)
    }

    fn holds(self, address: u64, width: usize) -> bool {
        address >= self.base
            && address
                .checked_add(width as u64)
                .is_some_and(|end| end <= self.end())
    }
}

struct Bound {
    module: Module,
    start: u64,
    pointers: Vec<i64>,
    kind: LocationKind,
    width: usize,
}

fn query(process: HANDLE, address: u64) -> Option<MEMORY_BASIC_INFORMATION> {
    let mut info: MEMORY_BASIC_INFORMATION = unsafe { zeroed() };
    (unsafe {
        VirtualQueryEx(
            process,
            address as *const c_void,
            &mut info,
            size_of::<MEMORY_BASIC_INFORMATION>(),
        )
    } == size_of::<MEMORY_BASIC_INFORMATION>())
    .then_some(info)
}

/// The range sits in one committed region whose protection is in `allowed`.
fn region(
    process: HANDLE,
    address: u64,
    width: usize,
    allowed: &[u32],
) -> Option<MEMORY_BASIC_INFORMATION> {
    let info = query(process, address)?;
    let base = info.BaseAddress as u64;
    let end = address.checked_add(width as u64)?;
    (base != 0
        && info.State == MEM_COMMIT
        && info.Protect & PAGE_GUARD == 0
        && allowed.contains(&(info.Protect & 0xff))
        && address >= base
        && end - base <= info.RegionSize as u64)
        .then_some(info)
}

fn modules(process_id: u32) -> Option<Vec<(String, Module)>> {
    for _ in 0..SNAPSHOT_RETRIES {
        let raw = unsafe {
            CreateToolhelp32Snapshot(TH32CS_SNAPMODULE | TH32CS_SNAPMODULE32, process_id)
        };
        if raw == INVALID_HANDLE_VALUE || raw.is_null() {
            // Toolhelp reports a transient loader race as a bad length.
            if unsafe { GetLastError() } == ERROR_BAD_LENGTH {
                continue;
            }
            return None;
        }
        let snapshot = unsafe { OwnedHandle::from_raw_handle(raw) };
        let mut entry: MODULEENTRY32W = unsafe { zeroed() };
        entry.dwSize = size_of::<MODULEENTRY32W>() as u32;
        let mut list = Vec::new();
        let mut more = unsafe { Module32FirstW(snapshot.as_raw_handle(), &mut entry) } != 0;
        while more {
            let length = entry
                .szModule
                .iter()
                .position(|unit| *unit == 0)
                .unwrap_or(entry.szModule.len());
            list.push((
                String::from_utf16_lossy(&entry.szModule[..length]).to_lowercase(),
                Module {
                    base: entry.modBaseAddr as u64,
                    size: u64::from(entry.modBaseSize),
                },
            ));
            if list.len() > MAX_MODULES {
                return None;
            }
            more = unsafe { Module32NextW(snapshot.as_raw_handle(), &mut entry) } != 0;
        }
        return Some(list);
    }
    None
}

pub struct OwnerTarget {
    identity: TargetIdentity,
    birth: ProcessBirth,
    process: OwnedHandle,
    pointer_width: usize,
    bindings: BTreeMap<String, Bound>,
}

impl std::fmt::Debug for OwnerTarget {
    fn fmt(&self, output: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        output.write_str("OwnerTarget { .. }")
    }
}

impl OwnerTarget {
    /// Opens the PID, proves it is the instance born at `expected_created`
    /// (the FILETIME discovery reported), finds every module and pattern and
    /// checks every fixed location. Pointer links are not followed here: a
    /// game object that does not exist yet is an absent location later, not a
    /// refused attach. Nothing is written.
    pub fn attach(
        process_id: u32,
        expected_created: u64,
        game_id: &str,
        game_build: &str,
        mode: &str,
        locations: &BTreeMap<String, Location>,
    ) -> Result<Self, AttachFailure> {
        if Self::undescribed(game_id, game_build, mode, expected_created) {
            return Err(AttachFailure::plain(OwnerAttachError::Description));
        }
        // Nothing located for this build: no control could run.
        if locations.is_empty() {
            return Err(AttachFailure::plain(OwnerAttachError::Empty));
        }
        let mut target = Self::open(process_id, expected_created, game_id, game_build, mode)?;
        target.bind_all(None, locations)?;
        Ok(target)
    }

    /// The identity proof of `attach` with no location yet: several of the
    /// owner's mods then add theirs (`add`) against this one held instance.
    pub fn open(
        process_id: u32,
        expected_created: u64,
        game_id: &str,
        game_build: &str,
        mode: &str,
    ) -> Result<Self, AttachFailure> {
        if Self::undescribed(game_id, game_build, mode, expected_created) {
            return Err(AttachFailure::plain(OwnerAttachError::Description));
        }
        let process = hold(process_id).map_err(|error| {
            AttachFailure::plain(match error {
                AttachError::Retired => OwnerAttachError::Retired,
                _ => OwnerAttachError::Inaccessible,
            })
        })?;
        let birth = creation(&process, process_id)
            .map_err(|_| AttachFailure::plain(OwnerAttachError::Inaccessible))?;
        if birth.created != expected_created {
            return Err(AttachFailure::plain(OwnerAttachError::Changed));
        }
        if exited(&process).ok_or(AttachFailure::plain(OwnerAttachError::Inaccessible))? {
            return Err(AttachFailure::plain(OwnerAttachError::Retired));
        }
        let mut wow = 0;
        if unsafe { IsWow64Process(process.as_raw_handle(), &mut wow) } == 0 {
            return Err(AttachFailure::plain(OwnerAttachError::Inaccessible));
        }
        let pointer_width = if wow != 0 { 4 } else { 8 };
        Ok(Self {
            identity: TargetIdentity {
                process_id,
                instance_id: birth.instance_id(),
                game_id: game_id.to_owned(),
                game_build: game_build.to_owned(),
                mode: mode.to_owned(),
                adapter_id: ADAPTER_ID.to_owned(),
            },
            birth,
            process,
            pointer_width,
            bindings: BTreeMap::new(),
        })
    }

    fn undescribed(game_id: &str, game_build: &str, mode: &str, expected_created: u64) -> bool {
        [game_id, game_build, mode].iter().any(|field| {
            field.is_empty() || field.len() > 128 || field.chars().any(char::is_control)
        }) || expected_created == 0
    }

    /// Adds one mod's locations under `owner/<binding>`, all or nothing,
    /// with the same checks as `attach`. A mod that located nothing for this
    /// build is refused (`no_locations`).
    pub fn add(
        &mut self,
        owner: &str,
        locations: &BTreeMap<String, Location>,
    ) -> Result<(), AttachFailure> {
        if locations.is_empty() {
            return Err(AttachFailure::plain(OwnerAttachError::Empty));
        }
        if self.reborn().unwrap_or(true) || self.gone().unwrap_or(true) {
            return Err(AttachFailure::plain(OwnerAttachError::Retired));
        }
        self.bind_all(Some(owner), locations)
    }

    /// Forgets one mod's locations, before that mod is loaded again.
    pub fn remove(&mut self, owner: &str) {
        let prefix = format!("{owner}/");
        self.bindings.retain(|key, _| !key.starts_with(&prefix));
    }

    fn bind_all(
        &mut self,
        owner: Option<&str>,
        locations: &BTreeMap<String, Location>,
    ) -> Result<(), AttachFailure> {
        // The held handle keeps this PID from being reused, so a snapshot by
        // PID describes the same instance.
        let loaded = modules(self.identity.process_id)
            .ok_or(AttachFailure::plain(OwnerAttachError::Inaccessible))?;
        let mut bound = Vec::with_capacity(locations.len());
        for (id, location) in locations {
            let place = self
                .bind(&loaded, location)
                .map_err(|error| AttachFailure::at(error, id))?;
            let key = owner.map_or_else(|| id.clone(), |owner| format!("{owner}/{id}"));
            bound.push((key, place));
        }
        self.bindings.extend(bound);
        Ok(())
    }

    /// Where a binding resolves right now, for the owner-local claims ledger.
    /// Only reads happen; an absent location is `Unresolved`.
    pub fn range(&self, expected: &TargetIdentity, binding: &str) -> Result<Range, TargetError> {
        let (bound, address) = self.located(expected, binding)?;
        Ok(Range {
            address,
            width: bound.width,
            kind: bound.kind.clone(),
        })
    }

    pub fn identity(&self) -> &TargetIdentity {
        &self.identity
    }

    fn bind(
        &self,
        loaded: &[(String, Module)],
        location: &Location,
    ) -> Result<Bound, OwnerAttachError> {
        let name = location.place.module.to_lowercase();
        let mut matches = loaded.iter().filter(|(candidate, _)| *candidate == name);
        let module = match (matches.next(), matches.next()) {
            (Some((_, module)), None) => *module,
            _ => return Err(OwnerAttachError::Module),
        };
        let start = match &location.place.anchor {
            Anchor::Offset(offset) => module.base.checked_add(*offset),
            Anchor::Pattern { bytes, offset } => {
                self.scan(module, bytes)?.checked_add_signed(*offset)
            }
        }
        .ok_or(OwnerAttachError::Outside)?;
        let width = location.width();
        let bound = Bound {
            module,
            start,
            pointers: location.place.pointers.clone(),
            kind: location.kind.clone(),
            width,
        };
        if !bound.pointers.is_empty() {
            // The first link is a slot inside the module image.
            return module
                .holds(start, self.pointer_width)
                .then_some(bound)
                .ok_or(OwnerAttachError::Outside);
        }
        if !module.holds(start, width) {
            return Err(OwnerAttachError::Outside);
        }
        match &bound.kind {
            LocationKind::Value(_) => region(self.handle(), start, width, &WRITABLE)
                .map(|_| bound)
                .ok_or(OwnerAttachError::NotWritable),
            LocationKind::Patch { original, patched } => {
                let mut current = vec![0_u8; width];
                if !self.site(module, start, width) || self.read_at(start, &mut current).is_err() {
                    return Err(OwnerAttachError::PatchMismatch);
                }
                (current == *original || current == *patched)
                    .then_some(bound)
                    .ok_or(OwnerAttachError::PatchMismatch)
            }
        }
    }

    /// The single match of `pattern` inside the module's readable image.
    fn scan(&self, module: Module, pattern: &[Option<u8>]) -> Result<u64, OwnerAttachError> {
        if module.size > SCAN_LIMIT || pattern.is_empty() {
            return Err(OwnerAttachError::PatternBudget);
        }
        let deadline = Instant::now() + SCAN_BUDGET;
        let length = pattern.len();
        let first = pattern[0].ok_or(OwnerAttachError::PatternBudget)?;
        let mut found = None;
        let mut cursor = module.base;
        while cursor < module.end() {
            let Some(info) = query(self.handle(), cursor) else {
                break;
            };
            let region_end = (info.BaseAddress as u64)
                .saturating_add(info.RegionSize as u64)
                .min(module.end());
            if region_end <= cursor {
                break;
            }
            let readable = info.State == MEM_COMMIT
                && info.Protect & PAGE_GUARD == 0
                && READABLE.contains(&(info.Protect & 0xff));
            let mut chunk = cursor;
            while readable && chunk < region_end {
                if Instant::now() >= deadline {
                    return Err(OwnerAttachError::PatternBudget);
                }
                let take = ((region_end - chunk) as usize).min(SCAN_CHUNK + length - 1);
                let mut buffer = vec![0_u8; take];
                if take >= length && self.read_at(chunk, &mut buffer).is_ok() {
                    // Matches starting in the overlap belong to the next chunk.
                    for index in 0..(take - length + 1).min(SCAN_CHUNK) {
                        if buffer[index] == first
                            && pattern
                                .iter()
                                .zip(&buffer[index..index + length])
                                .all(|(want, have)| want.is_none_or(|want| want == *have))
                        {
                            if found.is_some() {
                                return Err(OwnerAttachError::PatternAmbiguous);
                            }
                            found = Some(chunk + index as u64);
                        }
                    }
                }
                chunk = chunk.saturating_add(SCAN_CHUNK as u64);
            }
            cursor = region_end;
        }
        found.ok_or(OwnerAttachError::PatternMissing)
    }

    fn handle(&self) -> HANDLE {
        self.process.as_raw_handle()
    }

    fn reborn(&self) -> Result<bool, TargetError> {
        Ok(
            creation(&self.process, self.birth.process_id).map_err(|_| TargetError::Unavailable)?
                != self.birth,
        )
    }

    fn gone(&self) -> Result<bool, TargetError> {
        exited(&self.process).ok_or(TargetError::Unavailable)
    }

    fn read_at(&self, address: u64, buffer: &mut [u8]) -> Result<(), TargetError> {
        let mut done = 0;
        if unsafe {
            ReadProcessMemory(
                self.handle(),
                address as *const c_void,
                buffer.as_mut_ptr().cast::<c_void>(),
                buffer.len(),
                &mut done,
            )
        } == 0
            || done != buffer.len()
        {
            return Err(TargetError::Unavailable);
        }
        Ok(())
    }

    fn write_at(&self, address: u64, bytes: &[u8]) -> Result<(), TargetError> {
        let mut done = 0;
        if unsafe {
            WriteProcessMemory(
                self.handle(),
                address as *const c_void,
                bytes.as_ptr().cast::<c_void>(),
                bytes.len(),
                &mut done,
            )
        } == 0
            || done != bytes.len()
        {
            return Err(TargetError::Unavailable);
        }
        Ok(())
    }

    /// A patch site: committed image memory of this exact module mapping.
    fn site(&self, module: Module, address: u64, width: usize) -> bool {
        let Some(info) = query(self.handle(), address) else {
            return false;
        };
        let base = info.BaseAddress as u64;
        info.State == MEM_COMMIT
            && info.Type == MEM_IMAGE
            && info.AllocationBase as u64 == module.base
            && info.Protect & PAGE_GUARD == 0
            && READABLE.contains(&(info.Protect & 0xff))
            && address >= base
            && address
                .checked_add(width as u64)
                .is_some_and(|end| end - base <= info.RegionSize as u64)
    }

    /// The module is still mapped at the base found at attach.
    fn mapped(&self, module: Module) -> bool {
        query(self.handle(), module.base).is_some_and(|info| {
            info.State == MEM_COMMIT
                && info.Type == MEM_IMAGE
                && info.AllocationBase as u64 == module.base
        })
    }

    fn pointer(&self, address: u64) -> Option<u64> {
        let mut bytes = [0_u8; 8];
        self.read_at(address, &mut bytes[..self.pointer_width])
            .ok()?;
        let value = u64::from_le_bytes(bytes);
        (value != 0).then_some(value)
    }

    /// Re-proves the held instance and the module mapping, then follows the
    /// pointer links as they are now. Every refusal after the identity proof
    /// is `Unresolved`: only reads have happened.
    fn located(
        &self,
        expected: &TargetIdentity,
        binding: &str,
    ) -> Result<(&Bound, u64), TargetError> {
        if *expected != self.identity || self.reborn()? || self.gone()? {
            return Err(TargetError::Unavailable);
        }
        // A declared binding the owner has not located for this build is an
        // absent location: the instance was just proved and nothing is written.
        let bound = self.bindings.get(binding).ok_or(TargetError::Unresolved)?;
        if !self.mapped(bound.module) {
            return Err(TargetError::Unavailable);
        }
        let mut address = bound.start;
        for offset in &bound.pointers {
            address = self
                .pointer(address)
                .and_then(|pointer| pointer.checked_add_signed(*offset))
                .filter(|next| self.pointer_width == 8 || *next <= u64::from(u32::MAX))
                .ok_or(TargetError::Unresolved)?;
        }
        let present = match &bound.kind {
            LocationKind::Value(_) => {
                region(self.handle(), address, bound.width, &WRITABLE).is_some()
            }
            LocationKind::Patch { .. } => self.site(bound.module, address, bound.width),
        };
        if !present {
            return Err(TargetError::Unresolved);
        }
        Ok((bound, address))
    }

    fn decode(bound: &Bound, bytes: &[u8]) -> Option<Scalar> {
        match &bound.kind {
            LocationKind::Value(kind) => kind.decode(bytes),
            LocationKind::Patch { original, patched } => {
                if bytes == patched.as_slice() {
                    Some(Scalar::Bool(true))
                } else if bytes == original.as_slice() {
                    Some(Scalar::Bool(false))
                } else {
                    None
                }
            }
        }
    }

    fn encode(bound: &Bound, value: &Scalar) -> Option<Vec<u8>> {
        match (&bound.kind, value) {
            (LocationKind::Value(kind), value) => kind.encode(value),
            (LocationKind::Patch { patched, .. }, Scalar::Bool(true)) => Some(patched.clone()),
            (LocationKind::Patch { original, .. }, Scalar::Bool(false)) => Some(original.clone()),
            _ => None,
        }
    }

    /// Writes code bytes through a temporary protection change. A refused
    /// protection change writes nothing; once the write was dispatched any
    /// later failure is ambiguous.
    fn patch(&self, address: u64, bytes: &[u8]) -> Result<(), TargetError> {
        let info = query(self.handle(), address).ok_or(TargetError::Unresolved)?;
        let protection = info.Protect & 0xff;
        let writable = matches!(protection, PAGE_READWRITE | PAGE_EXECUTE_READWRITE);
        let temporary = if EXECUTABLE.contains(&protection) {
            PAGE_EXECUTE_READWRITE
        } else {
            PAGE_READWRITE
        };
        let mut previous = 0;
        if !writable
            && unsafe {
                VirtualProtectEx(
                    self.handle(),
                    address as *const c_void,
                    bytes.len(),
                    temporary,
                    &mut previous,
                )
            } == 0
        {
            return Err(TargetError::Unresolved);
        }
        let written = self.write_at(address, bytes);
        let mut ignored = 0;
        let protected = writable
            || unsafe {
                VirtualProtectEx(
                    self.handle(),
                    address as *const c_void,
                    bytes.len(),
                    previous,
                    &mut ignored,
                )
            } != 0;
        let flushed =
            unsafe { FlushInstructionCache(self.handle(), address as *const c_void, bytes.len()) }
                != 0;
        written?;
        if !protected || !flushed {
            return Err(TargetError::Unavailable);
        }
        Ok(())
    }
}

impl Target for OwnerTarget {
    fn state(&mut self, expected: &TargetIdentity) -> Result<TargetState, TargetError> {
        if *expected != self.identity || self.reborn()? {
            return Ok(TargetState::Changed);
        }
        if self.gone()? {
            return Ok(TargetState::Retired);
        }
        Ok(TargetState::Bound)
    }

    fn read(&mut self, expected: &TargetIdentity, binding: &str) -> Result<Scalar, TargetError> {
        let (bound, address) = self.located(expected, binding)?;
        let mut bytes = vec![0_u8; bound.width];
        self.read_at(address, &mut bytes)
            .map_err(|_| TargetError::Unresolved)?;
        Self::decode(bound, &bytes).ok_or(TargetError::Unresolved)
    }

    fn compare_exchange(
        &mut self,
        expected: &TargetIdentity,
        binding: &str,
        old: &Scalar,
        new: &Scalar,
    ) -> Result<Exchange, TargetError> {
        let (bound, address) = self.located(expected, binding)?;
        let want = Self::encode(bound, old).ok_or(TargetError::Unresolved)?;
        let next = Self::encode(bound, new).ok_or(TargetError::Unresolved)?;
        let mut current = vec![0_u8; bound.width];
        self.read_at(address, &mut current)
            .map_err(|_| TargetError::Unresolved)?;
        if current != want {
            return Ok(Exchange::Conflict);
        }
        match bound.kind {
            LocationKind::Value(_) => self.write_at(address, &next)?,
            LocationKind::Patch { .. } => self.patch(address, &next)?,
        }
        self.read_at(address, &mut current)?;
        if current != next || self.reborn()? || self.gone()? {
            return Err(TargetError::Unavailable);
        }
        Ok(Exchange::Applied)
    }
}

/// One mod's view of a target several of the owner's mods share: its bindings
/// are the shared target's `owner/<binding>`, so two mods may use the same
/// binding names. Single-threaded; the owner host owns every view.
pub struct SharedTarget {
    inner: Rc<RefCell<OwnerTarget>>,
    owner: String,
}

impl SharedTarget {
    pub fn new(inner: Rc<RefCell<OwnerTarget>>, owner: &str) -> Self {
        Self {
            inner,
            owner: owner.to_owned(),
        }
    }

    fn key(&self, binding: &str) -> String {
        format!("{}/{binding}", self.owner)
    }
}

impl std::fmt::Debug for SharedTarget {
    fn fmt(&self, output: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        output.write_str("SharedTarget { .. }")
    }
}

impl Target for SharedTarget {
    fn state(&mut self, expected: &TargetIdentity) -> Result<TargetState, TargetError> {
        self.inner.borrow_mut().state(expected)
    }

    fn read(&mut self, expected: &TargetIdentity, binding: &str) -> Result<Scalar, TargetError> {
        let key = self.key(binding);
        self.inner.borrow_mut().read(expected, &key)
    }

    fn compare_exchange(
        &mut self,
        expected: &TargetIdentity,
        binding: &str,
        old: &Scalar,
        new: &Scalar,
    ) -> Result<Exchange, TargetError> {
        let key = self.key(binding);
        self.inner
            .borrow_mut()
            .compare_exchange(expected, &key, old, new)
    }
}
