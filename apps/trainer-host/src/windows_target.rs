//! Real cross-process target access for the trainer host.
//!
//! Two limits bound what this adapter can prove
//! (docs/rust-effect-broker-contract.md):
//!
//! - Value compare-and-swap cannot show that no other writer touched a binding,
//!   so this type implements `Target` and never `DurableTarget`. `durable()`
//!   keeps its default `None`, which fails every durable custody path closed.
//! - Windows offers no atomic cross-process compare-and-swap. One exchange is
//!   read, compare, write, verify. A third-party write inside that window is
//!   undetectable here, so `Applied` claims only that the value matched before
//!   the write and survived after it.
//!
//! The instance identity is derived from the held process handle rather than
//! asserted by the caller: `attach` opens the PID, reads its creation time and
//! mints `instance_id` from it. A recycled PID therefore fails the address
//! proof at attach or reports `Changed` later, and a positive `Retired` comes
//! from the handle this adapter still holds.

use std::collections::BTreeMap;
use std::ffi::c_void;
use std::mem::zeroed;
use std::os::windows::io::{AsRawHandle, FromRawHandle, OwnedHandle};

use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use windows_sys::Win32::Foundation::{FILETIME, HANDLE, WAIT_OBJECT_0, WAIT_TIMEOUT};
use windows_sys::Win32::System::Diagnostics::Debug::{ReadProcessMemory, WriteProcessMemory};
use windows_sys::Win32::System::Memory::{
    MEM_COMMIT, MEMORY_BASIC_INFORMATION, PAGE_EXECUTE_READWRITE, PAGE_EXECUTE_WRITECOPY,
    PAGE_READWRITE, PAGE_WRITECOPY, VirtualQueryEx,
};
use windows_sys::Win32::System::Threading::{
    GetProcessTimes, OpenProcess, PROCESS_QUERY_LIMITED_INFORMATION, PROCESS_SYNCHRONIZE,
    PROCESS_VM_OPERATION, PROCESS_VM_READ, PROCESS_VM_WRITE, WaitForSingleObject,
};

use crate::broker::{Exchange, Target, TargetError, TargetIdentity, TargetState};
use crate::model::Scalar;

pub const ADAPTER_ID: &str = "windows-rpm-v1";
const IDENTITY_DOMAIN: &[u8] = b"tweakloom:process-instance:v1\n";
const ACCESS: u32 = PROCESS_VM_READ
    | PROCESS_VM_WRITE
    | PROCESS_VM_OPERATION
    | PROCESS_QUERY_LIMITED_INFORMATION
    | PROCESS_SYNCHRONIZE;
const WRITABLE: [u32; 4] = [
    PAGE_READWRITE,
    PAGE_WRITECOPY,
    PAGE_EXECUTE_READWRITE,
    PAGE_EXECUTE_WRITECOPY,
];

/// How one binding's bytes map onto the broker's scalar domain.
#[derive(Clone, Copy, Debug, Eq, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum Encoding {
    Byte,
    Long,
    Float,
    Double,
}

impl Encoding {
    pub const fn width(self) -> usize {
        match self {
            Self::Byte => 1,
            Self::Long | Self::Float => 4,
            Self::Double => 8,
        }
    }

    fn decode(self, bytes: &[u8]) -> Option<Scalar> {
        Some(match self {
            Self::Byte => Scalar::Bool(bytes[0] != 0),
            Self::Long => Scalar::Number(i32::from_le_bytes(bytes.try_into().ok()?) as f64),
            Self::Float => Scalar::Number(f32::from_le_bytes(bytes.try_into().ok()?) as f64),
            Self::Double => Scalar::Number(f64::from_le_bytes(bytes.try_into().ok()?)),
        })
    }

    fn encode(self, value: &Scalar) -> Option<[u8; 8]> {
        let mut bytes = [0_u8; 8];
        match (self, value) {
            (Self::Byte, Scalar::Bool(value)) => bytes[0] = u8::from(*value),
            (Self::Long, Scalar::Number(value)) => {
                if !value.is_finite()
                    || value.fract() != 0.0
                    || *value < i32::MIN as f64
                    || *value > i32::MAX as f64
                {
                    return None;
                }
                bytes[..4].copy_from_slice(&(*value as i32).to_le_bytes());
            }
            (Self::Float, Scalar::Number(value)) => {
                let narrow = *value as f32;
                if narrow as f64 != *value {
                    return None;
                }
                bytes[..4].copy_from_slice(&narrow.to_le_bytes());
            }
            (Self::Double, Scalar::Number(value)) => {
                bytes.copy_from_slice(&value.to_bits().to_le_bytes());
            }
            _ => return None,
        }
        Some(bytes)
    }
}

/// Where one declared binding lives in the target process.
#[derive(Clone, Copy, Debug, Eq, PartialEq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct BindingAddress {
    pub address: u64,
    pub encoding: Encoding,
}

/// The creation time of one process instance, as the kernel reports it.
#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub struct ProcessBirth {
    pub process_id: u32,
    pub created: u64,
}

impl ProcessBirth {
    /// The 64-hex `TargetIdentity::instance_id` for this instance. Nothing else
    /// mints it, so a caller cannot choose which instance it claims to hold.
    pub fn instance_id(&self) -> String {
        let mut hash = Sha256::new();
        hash.update(IDENTITY_DOMAIN);
        hash.update(self.process_id.to_le_bytes());
        hash.update(self.created.to_le_bytes());
        format!("{:x}", hash.finalize())
    }
}

/// Why an attach was refused. Attach is the only place a target selector is
/// accepted, so its failures stay diagnosable; every later adapter error is the
/// broker's opaque `Unavailable`.
#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub enum AttachError {
    /// The target description is not usable as a broker identity.
    Description,
    /// No binding was addressed, so the adapter could do nothing.
    Empty,
    /// The PID could not be opened with the access the bindings need.
    Inaccessible,
    /// The instance had already exited when it was opened.
    Retired,
    /// A binding address is not inside one committed writable region.
    Address,
}

/// The creation time of a live PID, for callers that discover a target before
/// attaching. A PID that exits and is recycled before `attach` yields a
/// different instance identity, which `attach` then reports.
pub fn process_birth(process_id: u32) -> Result<ProcessBirth, AttachError> {
    let held = hold(process_id)?;
    creation(&held, process_id)
}

pub(crate) fn hold(process_id: u32) -> Result<OwnedHandle, AttachError> {
    if process_id == 0 {
        return Err(AttachError::Inaccessible);
    }
    let raw = unsafe { OpenProcess(ACCESS, 0, process_id) };
    if raw.is_null() {
        return Err(AttachError::Inaccessible);
    }
    Ok(unsafe { OwnedHandle::from_raw_handle(raw) })
}

pub(crate) fn creation(
    process: &OwnedHandle,
    process_id: u32,
) -> Result<ProcessBirth, AttachError> {
    let (mut created, mut exit, mut kernel, mut user): (FILETIME, FILETIME, FILETIME, FILETIME) =
        unsafe { zeroed() };
    if unsafe {
        GetProcessTimes(
            process.as_raw_handle(),
            &mut created,
            &mut exit,
            &mut kernel,
            &mut user,
        )
    } == 0
    {
        return Err(AttachError::Inaccessible);
    }
    let birth = ProcessBirth {
        process_id,
        created: (u64::from(created.dwHighDateTime) << 32) | u64::from(created.dwLowDateTime),
    };
    if birth.created == 0 {
        return Err(AttachError::Inaccessible);
    }
    Ok(birth)
}

// None means the query itself failed, which is never read as an exit proof.
pub(crate) fn exited(process: &OwnedHandle) -> Option<bool> {
    match unsafe { WaitForSingleObject(process.as_raw_handle(), 0) } {
        WAIT_OBJECT_0 => Some(true),
        WAIT_TIMEOUT => Some(false),
        _ => None,
    }
}

fn writable(process: &OwnedHandle, binding: &BindingAddress) -> bool {
    let width = binding.encoding.width();
    let end = match binding.address.checked_add(width as u64) {
        Some(end) => end,
        None => return false,
    };
    let mut info: MEMORY_BASIC_INFORMATION = unsafe { zeroed() };
    if unsafe {
        VirtualQueryEx(
            process.as_raw_handle(),
            binding.address as *const c_void,
            &mut info,
            size_of::<MEMORY_BASIC_INFORMATION>(),
        )
    } != size_of::<MEMORY_BASIC_INFORMATION>()
    {
        return false;
    }
    let base = info.BaseAddress as usize;
    base != 0
        && info.State == MEM_COMMIT
        && WRITABLE.contains(&info.Protect)
        && binding.address as usize >= base
        && end as usize - base <= info.RegionSize
}

pub struct WindowsTarget {
    identity: TargetIdentity,
    birth: ProcessBirth,
    process: OwnedHandle,
    bindings: BTreeMap<String, BindingAddress>,
}

impl std::fmt::Debug for WindowsTarget {
    fn fmt(&self, output: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        output.write_str("WindowsTarget { .. }")
    }
}

impl WindowsTarget {
    /// Opens the PID, derives the instance identity from its creation time and
    /// proves every addressed binding sits in one committed writable region.
    /// One bad address leaves no partially bound target.
    pub fn attach(
        process_id: u32,
        game_id: &str,
        game_build: &str,
        mode: &str,
        bindings: impl IntoIterator<Item = (String, BindingAddress)>,
    ) -> Result<Self, AttachError> {
        if [game_id, game_build, mode].iter().any(|field| {
            field.is_empty() || field.len() > 128 || field.chars().any(char::is_control)
        }) {
            return Err(AttachError::Description);
        }
        let bindings: BTreeMap<String, BindingAddress> = bindings.into_iter().collect();
        if bindings.is_empty() {
            return Err(AttachError::Empty);
        }
        let process = hold(process_id)?;
        let birth = creation(&process, process_id)?;
        if exited(&process).ok_or(AttachError::Inaccessible)? {
            return Err(AttachError::Retired);
        }
        if !bindings.values().all(|binding| writable(&process, binding)) {
            return Err(AttachError::Address);
        }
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
            bindings,
        })
    }

    /// The identity every later operation must present, including the instance
    /// ID derived from the held handle.
    pub fn identity(&self) -> &TargetIdentity {
        &self.identity
    }

    /// Re-proves the held instance and resolves the binding. The contract
    /// checks identity inside every read and exchange, not only in `state`.
    fn located(
        &self,
        expected: &TargetIdentity,
        binding: &str,
    ) -> Result<BindingAddress, TargetError> {
        if *expected != self.identity || self.reborn()? || self.gone()? {
            return Err(TargetError::Unavailable);
        }
        self.bindings
            .get(binding)
            .copied()
            .ok_or(TargetError::Unavailable)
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

    fn handle(&self) -> HANDLE {
        self.process.as_raw_handle()
    }

    fn scalar(&self, place: BindingAddress) -> Result<Scalar, TargetError> {
        let mut buffer = [0_u8; 8];
        self.read_at(place.address, &mut buffer[..place.encoding.width()])?;
        place
            .encoding
            .decode(&buffer[..place.encoding.width()])
            .ok_or(TargetError::Unavailable)
    }
}

impl Target for WindowsTarget {
    fn state(&mut self, expected: &TargetIdentity) -> Result<TargetState, TargetError> {
        if *expected != self.identity || self.reborn()? {
            return Ok(TargetState::Changed);
        }
        // The handle was opened against this exact instance, so it signalling
        // is the positive exit proof the contract requires for Retired.
        if self.gone()? {
            return Ok(TargetState::Retired);
        }
        Ok(TargetState::Bound)
    }

    fn read(&mut self, expected: &TargetIdentity, binding: &str) -> Result<Scalar, TargetError> {
        self.scalar(self.located(expected, binding)?)
    }

    fn compare_exchange(
        &mut self,
        expected: &TargetIdentity,
        binding: &str,
        old: &Scalar,
        new: &Scalar,
    ) -> Result<Exchange, TargetError> {
        let place = self.located(expected, binding)?;
        let width = place.encoding.width();
        let want = place.encoding.encode(old).ok_or(TargetError::Unavailable)?;
        let next = place.encoding.encode(new).ok_or(TargetError::Unavailable)?;
        let mut buffer = [0_u8; 8];
        self.read_at(place.address, &mut buffer[..width])?;
        if buffer[..width] != want[..width] {
            return Ok(Exchange::Conflict);
        }
        self.write_at(place.address, &next[..width])?;
        self.read_at(place.address, &mut buffer[..width])?;
        if buffer[..width] != next[..width] || self.reborn()? || self.gone()? {
            // The write happened and did not stick, or the instance went away
            // during it. Either way the outcome is unknown and the broker must
            // treat the obligation as unresolved rather than applied.
            return Err(TargetError::Unavailable);
        }
        Ok(Exchange::Applied)
    }
}
