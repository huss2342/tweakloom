//! Trusted local filesystem prerequisite, not native admission or recovery proof.
use std::{fmt, path::Path};

use crate::broker::{CleanupReport, TargetIdentity};

#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub enum CustodyError {
    Busy,
    Unresolved,
    Unavailable,
}

impl fmt::Display for CustodyError {
    fn fmt(&self, output: &mut fmt::Formatter<'_>) -> fmt::Result {
        output.write_str(match self {
            Self::Busy => "profile_busy",
            Self::Unresolved => "profile_unresolved",
            Self::Unavailable => "profile_unavailable",
        })
    }
}
impl std::error::Error for CustodyError {}

pub struct RuntimeBinding {
    pub session_id: String,
    pub release_id: String,
    pub source_sha256: String,
    pub subject_id: String,
    pub deployment_id: String,
    pub target: TargetIdentity,
}

// Deliberately expose neither handles nor record contents through Debug.
pub struct ProfileGate {
    #[cfg(windows)]
    inner: windows::Gate,
    #[cfg(not(windows))]
    _private: (),
}
impl fmt::Debug for ProfileGate {
    fn fmt(&self, output: &mut fmt::Formatter<'_>) -> fmt::Result {
        output.write_str("ProfileGate { .. }")
    }
}

impl ProfileGate {
    pub fn acquire(profile: &Path) -> Result<Self, CustodyError> {
        #[cfg(windows)]
        {
            windows::Gate::acquire(profile).map(|inner| Self { inner })
        }
        #[cfg(not(windows))]
        {
            let _ = profile;
            Err(CustodyError::Unavailable)
        }
    }

    pub fn begin_runtime(&mut self, binding: RuntimeBinding) -> Result<(), CustodyError> {
        #[cfg(windows)]
        {
            self.inner.begin(binding)
        }
        #[cfg(not(windows))]
        {
            let _ = binding;
            Err(CustodyError::Unavailable)
        }
    }

    /// Caller must supply its own broker proof and whole-session Lua closure.
    /// This private prerequisite does not authenticate a report from another process.
    pub fn complete(&mut self, report: CleanupReport) -> Result<(), CustodyError> {
        #[cfg(windows)]
        {
            self.inner.complete(report)
        }
        #[cfg(not(windows))]
        {
            let _ = report;
            Err(CustodyError::Unavailable)
        }
    }
}

#[cfg(windows)]
pub(crate) mod windows {
    use super::*;
    use crate::{broker::CleanupStatus, model::valid_id};
    use std::{
        ffi::OsStr,
        fs::{File, TryLockError},
        io::{Read, Seek, SeekFrom, Write},
        mem::{size_of, zeroed},
        os::windows::{
            ffi::{OsStrExt, OsStringExt},
            io::{AsRawHandle, FromRawHandle, OwnedHandle},
        },
        path::PathBuf,
        ptr::{null, null_mut},
    };
    use windows_sys::Win32::{
        Foundation::{
            ERROR_FILE_NOT_FOUND, GetLastError, HANDLE, INVALID_HANDLE_VALUE, OBJ_CASE_INSENSITIVE,
            OBJ_DONT_REPARSE, UNICODE_STRING,
        },
        Storage::FileSystem::{
            BY_HANDLE_FILE_INFORMATION, CREATE_NEW, CreateFileW, DELETE, FILE_ATTRIBUTE_DIRECTORY,
            FILE_ATTRIBUTE_REPARSE_POINT, FILE_DISPOSITION_INFO, FILE_FLAG_BACKUP_SEMANTICS,
            FILE_FLAG_OPEN_REPARSE_POINT, FILE_GENERIC_READ, FILE_GENERIC_WRITE, FILE_ID_INFO,
            FILE_READ_ATTRIBUTES, FILE_RENAME_INFO, FILE_SHARE_DELETE, FILE_SHARE_READ,
            FILE_SHARE_WRITE, FILE_TYPE_DISK, FileDispositionInfo, FileIdInfo, FileRenameInfo,
            GetDriveTypeW, GetFileAttributesW, GetFileInformationByHandle,
            GetFileInformationByHandleEx, GetFileType, GetFinalPathNameByHandleW,
            INVALID_FILE_ATTRIBUTES, OPEN_ALWAYS, OPEN_EXISTING, SYNCHRONIZE,
            SetFileInformationByHandle,
        },
    };

    use windows_sys::Win32::System::IO::IO_STATUS_BLOCK;

    const LOCK: &str = "runtime-custody.lock";
    const ACTIVE: &str = "runtime-custody.active";
    const RECORD_LIMIT: usize = 4096;
    const DRIVE_FIXED: u32 = 3;
    // Separate from the legacy 8 KiB storage record. The authenticated loader
    // additionally bounds decrypted plaintext before deserialization.
    const JOURNAL_CIPHER_LIMIT: usize = 512 * 1024 + 64 * 1024;
    const JOURNAL_HEADER_CIPHER_LIMIT: usize = 512 * 1024 + 64 * 1024;
    const COMPLETION_CIPHER_LIMIT: usize = 1024 * 1024 + 16 * 1024 + 64 * 1024;

    // Setup is a separate namespace. Never add these entries to JournalSlot.
    #[derive(Clone, Copy)]
    enum SetupSlot {
        Intent,
        IntentPending,
        Receipt,
        ReceiptPending,
    }
    impl SetupSlot {
        const ALL: [Self; 4] = [
            Self::Intent,
            Self::IntentPending,
            Self::Receipt,
            Self::ReceiptPending,
        ];
        fn name(self) -> &'static str {
            match self {
                Self::Intent => "adapter-setup.intent",
                Self::IntentPending => "adapter-setup.intent-pending",
                Self::Receipt => "adapter-setup.receipt",
                Self::ReceiptPending => "adapter-setup.receipt-pending",
            }
        }
    }

    // Same private WDK ABI used by the accepted staged namespace component.
    #[repr(C)]
    struct SetupObjectAttributes {
        length: u32,
        root_directory: HANDLE,
        object_name: *const UNICODE_STRING,
        attributes: u32,
        security_descriptor: *const std::ffi::c_void,
        security_quality_of_service: *const std::ffi::c_void,
    }
    #[link(name = "ntdll")]
    unsafe extern "system" {
        fn NtCreateFile(
            handle: *mut HANDLE,
            access: u32,
            attributes: *const SetupObjectAttributes,
            status: *mut IO_STATUS_BLOCK,
            allocation_size: *const i64,
            file_attributes: u32,
            share: u32,
            disposition: u32,
            options: u32,
            ea_buffer: *const std::ffi::c_void,
            ea_length: u32,
        ) -> i32;
    }

    #[derive(Clone, Copy, PartialEq, Eq)]
    pub(crate) enum JournalSlot {
        Header,
        Checkpoint0,
        Checkpoint1,
        Pending,
        Completion,
        CompletionPending,
    }
    impl JournalSlot {
        pub(crate) const ALL: [Self; 6] = [
            Self::Header,
            Self::Checkpoint0,
            Self::Checkpoint1,
            Self::Pending,
            Self::Completion,
            Self::CompletionPending,
        ];
        fn name(self) -> &'static str {
            match self {
                Self::Header => "runtime-custody.journal-header",
                Self::Checkpoint0 => "runtime-custody.checkpoint-0",
                Self::Checkpoint1 => "runtime-custody.checkpoint-1",
                Self::Pending => "runtime-custody.checkpoint-pending",
                Self::Completion => "runtime-custody.completion",
                Self::CompletionPending => "runtime-custody.completion-pending",
            }
        }
        fn limit(self) -> usize {
            match self {
                Self::Header => JOURNAL_HEADER_CIPHER_LIMIT,
                Self::Completion | Self::CompletionPending => COMPLETION_CIPHER_LIMIT,
                _ => JOURNAL_CIPHER_LIMIT,
            }
        }
    }
    pub(crate) struct JournalActive {
        slot: JournalSlot,
        active: Active,
    }

    fn unavailable<T>(_: T) -> CustodyError {
        CustodyError::Unavailable
    }
    fn require(condition: bool) -> Result<(), CustodyError> {
        if condition {
            Ok(())
        } else {
            Err(CustodyError::Unavailable)
        }
    }
    fn wide(value: &OsStr) -> Result<Vec<u16>, CustodyError> {
        let mut text: Vec<u16> = value.encode_wide().collect();
        require(!text.is_empty() && text.len() < 32767 && !text.contains(&0))?;
        text.push(0);
        Ok(text)
    }
    fn hex(value: &str, length: usize) -> bool {
        value.len() == length
            && value
                .bytes()
                .all(|value| value.is_ascii_digit() || (b'a'..=b'f').contains(&value))
    }

    fn serialized(binding: &RuntimeBinding) -> Result<Vec<u8>, CustodyError> {
        let target = &binding.target;
        require(
            hex(&binding.session_id, 32)
                && hex(&binding.release_id, 32)
                && hex(&binding.source_sha256, 64)
                && hex(&binding.subject_id, 32)
                && hex(&binding.deployment_id, 64)
                && target.process_id > 0
                && hex(&target.instance_id, 64)
                && (2..=63).contains(&target.game_id.len())
                && target.game_id.as_bytes()[0].is_ascii_lowercase()
                && target
                    .game_id
                    .bytes()
                    .all(|byte| byte.is_ascii_lowercase() || byte.is_ascii_digit() || byte == b'-')
                && !target.game_build.is_empty()
                && target.game_build.len() <= 512
                && target.game_build.chars().count() <= 128
                && target.game_build.trim() == target.game_build
                && !target.game_build.chars().any(char::is_control)
                && valid_id(&target.mode)
                && valid_id(&target.adapter_id),
        )?;
        let bytes = serde_json::to_vec(&serde_json::json!({
            "schema_version":1,"session_id":binding.session_id,"release_id":binding.release_id,
            "source_sha256":binding.source_sha256,"subject_id":binding.subject_id,
            "deployment_id":binding.deployment_id,
            "target":{"process_id":target.process_id,"instance_id":target.instance_id,
                "game_id":target.game_id,"game_build":target.game_build,
                "mode":target.mode,"adapter_id":target.adapter_id}
        }))
        .map_err(unavailable)?;
        require(bytes.len() <= RECORD_LIMIT)?;
        Ok(bytes)
    }

    // Reject Win32 device/stream aliases before any filesystem operation.
    fn normal_path(path: &Path) -> Result<String, CustodyError> {
        let text = path.to_str().ok_or(CustodyError::Unavailable)?;
        let bytes = text.as_bytes();
        require(
            bytes.len() >= 3
                && bytes[0].is_ascii_alphabetic()
                && bytes[1] == b':'
                && bytes[2] == b'\\',
        )?;
        require(text.encode_utf16().count() < 32767)?;
        if text.len() == 3 {
            return Ok(text.to_owned());
        }
        for part in text[3..].split('\\') {
            require(
                !part.is_empty()
                    && part != "."
                    && part != ".."
                    && !part.ends_with(['.', ' '])
                    && !part
                        .chars()
                        .any(|value| value.is_control() || ":/<>\"|?*".contains(value)),
            )?;
            let stem = part.split('.').next().unwrap_or("").to_ascii_uppercase();
            let device = ["CON", "PRN", "AUX", "NUL", "CONIN$", "CONOUT$"].contains(&stem.as_str())
                || ["COM", "LPT"].iter().any(|prefix| {
                    stem.strip_prefix(prefix).is_some_and(|suffix| {
                        matches!(
                            suffix,
                            "1" | "2" | "3" | "4" | "5" | "6" | "7" | "8" | "9" | "¹" | "²" | "³"
                        )
                    })
                });
            require(!device)?;
        }
        Ok(text.to_owned())
    }

    fn open(
        path: &Path,
        access: u32,
        share: u32,
        disposition: u32,
        flags: u32,
    ) -> Result<File, CustodyError> {
        let name = wide(path.as_os_str())?;
        let handle = unsafe {
            CreateFileW(
                name.as_ptr(),
                access,
                share,
                null(),
                disposition,
                flags,
                null_mut(),
            )
        };
        if handle.is_null() || handle == INVALID_HANDLE_VALUE {
            return Err(CustodyError::Unavailable);
        }
        // One successful CreateFileW call owns this non-inheritable handle.
        Ok(File::from(unsafe { OwnedHandle::from_raw_handle(handle) }))
    }

    #[derive(Clone, Copy, Eq, PartialEq, serde::Serialize, serde::Deserialize)]
    #[serde(deny_unknown_fields)]
    pub(crate) struct Identity {
        pub(crate) volume: u64,
        pub(crate) file: [u8; 16],
    }
    fn info(file: &File) -> Result<BY_HANDLE_FILE_INFORMATION, CustodyError> {
        require(unsafe { GetFileType(file.as_raw_handle()) } == FILE_TYPE_DISK)?;
        let mut data: BY_HANDLE_FILE_INFORMATION = unsafe { zeroed() };
        require(unsafe { GetFileInformationByHandle(file.as_raw_handle(), &mut data) } != 0)?;
        Ok(data)
    }
    fn identity_parts(data: &FILE_ID_INFO) -> Identity {
        Identity {
            volume: data.VolumeSerialNumber,
            file: data.FileId.Identifier,
        }
    }
    fn file_identity(file: &File) -> Result<Identity, CustodyError> {
        // ReFS explicitly does not guarantee unique 64-bit file indexes.
        // Never fall back to the truncated BY_HANDLE_FILE_INFORMATION identity.
        let mut data: FILE_ID_INFO = unsafe { zeroed() };
        require(
            unsafe {
                GetFileInformationByHandleEx(
                    file.as_raw_handle(),
                    FileIdInfo,
                    (&mut data as *mut FILE_ID_INFO).cast(),
                    size_of::<FILE_ID_INFO>() as u32,
                )
            } != 0,
        )?;
        Ok(identity_parts(&data))
    }
    fn regular(file: &File, expected_size: u64) -> Result<Identity, CustodyError> {
        let data = info(file)?;
        require(
            data.dwFileAttributes & (FILE_ATTRIBUTE_DIRECTORY | FILE_ATTRIBUTE_REPARSE_POINT) == 0
                && data.nNumberOfLinks == 1
                && ((u64::from(data.nFileSizeHigh) << 32) | u64::from(data.nFileSizeLow))
                    == expected_size,
        )?;
        file_identity(file)
    }

    fn final_name(file: &File) -> Result<String, CustodyError> {
        let mut buffer = vec![0_u16; 32768];
        let count = unsafe {
            GetFinalPathNameByHandleW(
                file.as_raw_handle(),
                buffer.as_mut_ptr(),
                buffer.len() as u32,
                0,
            )
        } as usize;
        require(count > 0 && count < buffer.len())?;
        let name = std::ffi::OsString::from_wide(&buffer[..count]);
        let text = name.to_str().ok_or(CustodyError::Unavailable)?;
        let normal = text.strip_prefix(r"\\?\").unwrap_or(text);
        normal_path(Path::new(normal))
    }

    struct Directory {
        file: File,
        path: PathBuf,
        id: Identity,
    }
    impl Directory {
        fn open(path: &Path) -> Result<Self, CustodyError> {
            let file = open(
                path,
                FILE_READ_ATTRIBUTES,
                FILE_SHARE_READ | FILE_SHARE_WRITE,
                OPEN_EXISTING,
                FILE_FLAG_BACKUP_SEMANTICS | FILE_FLAG_OPEN_REPARSE_POINT,
            )?;
            let data = info(&file)?;
            require(
                data.dwFileAttributes & FILE_ATTRIBUTE_DIRECTORY != 0
                    && data.dwFileAttributes & FILE_ATTRIBUTE_REPARSE_POINT == 0,
            )?;
            require(
                final_name(&file)?
                    .eq_ignore_ascii_case(path.to_str().ok_or(CustodyError::Unavailable)?),
            )?;
            let id = file_identity(&file)?;
            Ok(Self {
                file,
                path: path.to_owned(),
                id,
            })
        }
        fn verify(&self) -> Result<(), CustodyError> {
            let held = info(&self.file)?;
            require(
                file_identity(&self.file)? == self.id
                    && held.dwFileAttributes & FILE_ATTRIBUTE_REPARSE_POINT == 0,
            )?;
            require(Self::open(&self.path)?.id == self.id)
        }
    }

    fn absent(path: &Path) -> Result<bool, CustodyError> {
        let name = wide(path.as_os_str())?;
        if unsafe { GetFileAttributesW(name.as_ptr()) } != INVALID_FILE_ATTRIBUTES {
            return Ok(false);
        }
        if unsafe { GetLastError() } == ERROR_FILE_NOT_FOUND {
            Ok(true)
        } else {
            Err(CustodyError::Unavailable)
        }
    }

    pub(crate) struct Active {
        file: File,
        id: Identity,
        bytes: Vec<u8>,
    }
    enum State {
        Reserved,
        Attempted,
        Active(Active),
        Completed,
    }
    pub(crate) struct Gate {
        // Field drop order is part of custody: close active record, unlock the
        // stable file, then release leaf-to-root namespace pins last.
        state: State,
        lock: File,
        lock_id: Identity,
        profile: PathBuf,
        directories: Vec<Directory>,
    }
    impl Gate {
        pub(super) fn acquire(profile: &Path) -> Result<Self, CustodyError> {
            let gate = Self::acquire_storage(profile)?;
            if !absent(&profile.join(ACTIVE))? {
                return Err(CustodyError::Unresolved);
            }
            Ok(gate)
        }

        pub(crate) fn acquire_storage(profile: &Path) -> Result<Self, CustodyError> {
            let gate = Self::acquire_journal(profile)?;
            gate.reject_setup_entries()?;
            if !absent(&profile.join("runtime-custody.runtime-pending"))? {
                return Err(CustodyError::Unresolved);
            }
            for slot in JournalSlot::ALL {
                if !absent(&profile.join(slot.name()))? {
                    return Err(CustodyError::Unresolved);
                }
            }
            Ok(gate)
        }

        fn reject_setup_entries(&self) -> Result<(), CustodyError> {
            self.verify().map_err(|_| CustodyError::Unresolved)?;
            let parent = self.directories.first().ok_or(CustodyError::Unresolved)?;
            for slot in SetupSlot::ALL {
                let mut name: Vec<u16> = slot.name().encode_utf16().collect();
                let unicode = UNICODE_STRING {
                    Length: (name.len() * 2) as u16,
                    MaximumLength: (name.len() * 2) as u16,
                    Buffer: name.as_mut_ptr(),
                };
                let attributes = SetupObjectAttributes {
                    length: size_of::<SetupObjectAttributes>() as u32,
                    root_directory: parent.file.as_raw_handle(),
                    object_name: &unicode,
                    attributes: OBJ_CASE_INSENSITIVE | OBJ_DONT_REPARSE,
                    security_descriptor: null(),
                    security_quality_of_service: null(),
                };
                let mut handle: HANDLE = null_mut();
                let mut status: IO_STATUS_BLOCK = unsafe { zeroed() };
                let code = unsafe {
                    NtCreateFile(
                        &mut handle,
                        FILE_READ_ATTRIBUTES | SYNCHRONIZE,
                        &attributes,
                        &mut status,
                        null(),
                        0,
                        FILE_SHARE_READ | FILE_SHARE_WRITE | FILE_SHARE_DELETE,
                        1,                  // FILE_OPEN: never create or overwrite.
                        0x20 | 0x0020_0000, // SYNCHRONOUS_IO_NONALERT | OPEN_REPARSE_POINT.
                        null(),
                        0,
                    )
                };
                let opened = !handle.is_null() && handle != INVALID_HANDLE_VALUE;
                if opened {
                    drop(unsafe { OwnedHandle::from_raw_handle(handle) });
                }
                // Any successful open/kind, reparse or other status is unresolved.
                if code as u32 != 0xc000_0034 || opened {
                    return Err(CustodyError::Unresolved);
                }
            }
            self.verify().map_err(|_| CustodyError::Unresolved)
        }

        // Lock and pin only: the dedicated authenticated loader must decide
        // recovery semantics. Ordinary storage acquisition never uses this to
        // ignore an unresolved journal.
        pub(crate) fn acquire_journal(profile: &Path) -> Result<Self, CustodyError> {
            let name = normal_path(profile)?;
            let drive = wide(OsStr::new(&name[..3]))?;
            require(unsafe { GetDriveTypeW(drive.as_ptr()) } == DRIVE_FIXED)?;
            let mut directory = PathBuf::from(&name[..3]);
            let mut directories = vec![Directory::open(&directory)?];
            if name.len() > 3 {
                for part in name[3..].split('\\') {
                    directory.push(part);
                    directories.push(Directory::open(&directory)?);
                }
            }
            let lock = open(
                &profile.join(LOCK),
                FILE_GENERIC_READ | FILE_GENERIC_WRITE,
                FILE_SHARE_READ | FILE_SHARE_WRITE,
                OPEN_ALWAYS,
                FILE_FLAG_OPEN_REPARSE_POINT,
            )?;
            let lock_id = regular(&lock, 0)?;
            match lock.try_lock() {
                Ok(()) => (),
                Err(TryLockError::WouldBlock) => return Err(CustodyError::Busy),
                Err(TryLockError::Error(_)) => return Err(CustodyError::Unavailable),
            }
            directories.reverse();
            let gate = Self {
                directories,
                profile: profile.to_owned(),
                lock,
                lock_id,
                state: State::Reserved,
            };
            gate.verify()?;
            Ok(gate)
        }

        pub(crate) fn verify(&self) -> Result<(), CustodyError> {
            for directory in &self.directories {
                directory.verify()?;
            }
            require(regular(&self.lock, 0)? == self.lock_id)?;
            let named = open(
                &self.profile.join(LOCK),
                FILE_READ_ATTRIBUTES,
                FILE_SHARE_READ | FILE_SHARE_WRITE,
                OPEN_EXISTING,
                FILE_FLAG_OPEN_REPARSE_POINT,
            )?;
            require(regular(&named, 0)? == self.lock_id)
        }

        pub(crate) fn profile_identity(&self) -> Result<Identity, CustodyError> {
            self.verify()?;
            self.directories
                .first()
                .map(|directory| directory.id)
                .ok_or(CustodyError::Unavailable)
        }

        pub(crate) fn load_storage(&self, name: &str) -> Result<Option<Active>, CustodyError> {
            self.load_bounded(name, 8192)
        }

        fn load_bounded(&self, name: &str, limit: usize) -> Result<Option<Active>, CustodyError> {
            self.verify()?;
            let path = self.profile.join(name);
            if absent(&path)? {
                return Ok(None);
            }
            let mut file = open(
                &path,
                FILE_GENERIC_READ | FILE_GENERIC_WRITE | DELETE,
                FILE_SHARE_READ,
                OPEN_EXISTING,
                FILE_FLAG_OPEN_REPARSE_POINT,
            )
            .map_err(|_| CustodyError::Unresolved)?;
            let length = file.metadata().map_err(unavailable)?.len();
            require(length <= limit as u64).map_err(|_| CustodyError::Unresolved)?;
            let id = regular(&file, length).map_err(|_| CustodyError::Unresolved)?;
            let mut bytes = Vec::with_capacity(length as usize);
            (&mut file)
                .take(limit as u64 + 1)
                .read_to_end(&mut bytes)
                .map_err(unavailable)?;
            require(bytes.len() as u64 == length)?;
            let active = Active { file, id, bytes };
            self.verify_bounded(name, &active, limit)?;
            Ok(Some(active))
        }

        pub(crate) fn storage_bytes<'a>(&self, active: &'a Active) -> &'a [u8] {
            &active.bytes
        }

        pub(crate) fn verify_storage(
            &self,
            name: &str,
            active: &Active,
        ) -> Result<(), CustodyError> {
            self.verify_bounded(name, active, 8192)
        }

        fn verify_bounded(
            &self,
            name: &str,
            active: &Active,
            limit: usize,
        ) -> Result<(), CustodyError> {
            self.verify()?;
            require(active.bytes.len() <= limit)?;
            require(regular(&active.file, active.bytes.len() as u64)? == active.id)?;
            let named = open(
                &self.profile.join(name),
                FILE_READ_ATTRIBUTES,
                FILE_SHARE_READ | FILE_SHARE_WRITE | FILE_SHARE_DELETE,
                OPEN_EXISTING,
                FILE_FLAG_OPEN_REPARSE_POINT,
            )?;
            require(regular(&named, active.bytes.len() as u64)? == active.id)?;
            let mut reader = &active.file;
            reader.seek(SeekFrom::Start(0)).map_err(unavailable)?;
            let mut bytes = Vec::with_capacity(active.bytes.len());
            reader
                .take(limit as u64 + 1)
                .read_to_end(&mut bytes)
                .map_err(unavailable)?;
            require(bytes == active.bytes)
        }

        pub(crate) fn delete_storage(
            &self,
            name: &str,
            active: Active,
        ) -> Result<(), CustodyError> {
            self.delete_bounded(name, active, 8192)
        }

        fn delete_bounded(
            &self,
            name: &str,
            active: Active,
            limit: usize,
        ) -> Result<(), CustodyError> {
            self.verify_bounded(name, &active, limit)?;
            let delete = FILE_DISPOSITION_INFO { DeleteFile: true };
            require(
                unsafe {
                    SetFileInformationByHandle(
                        active.file.as_raw_handle(),
                        FileDispositionInfo,
                        (&delete as *const FILE_DISPOSITION_INFO).cast(),
                        size_of::<FILE_DISPOSITION_INFO>() as u32,
                    )
                } != 0,
            )?;
            drop(active);
            self.verify()?;
            require(absent(&self.profile.join(name))?)
        }

        pub(crate) fn load_journal(
            &self,
            slot: JournalSlot,
        ) -> Result<Option<JournalActive>, CustodyError> {
            Ok(self
                .load_bounded(slot.name(), slot.limit())?
                .map(|active| JournalActive { slot, active }))
        }

        pub(crate) fn journal_bytes<'a>(&self, held: &'a JournalActive) -> &'a [u8] {
            &held.active.bytes
        }

        pub(crate) fn verify_journal(&self, held: &JournalActive) -> Result<(), CustodyError> {
            self.verify_bounded(held.slot.name(), &held.active, held.slot.limit())
        }

        pub(crate) fn delete_journal(&self, held: JournalActive) -> Result<(), CustodyError> {
            self.remove_journal(&mut Some(held))
        }

        pub(crate) fn remove_journal(
            &self,
            held: &mut Option<JournalActive>,
        ) -> Result<(), CustodyError> {
            let active = held.as_ref().ok_or(CustodyError::Unresolved)?;
            self.verify_journal(active)?;
            let slot = active.slot;
            let delete = FILE_DISPOSITION_INFO { DeleteFile: true };
            require(
                unsafe {
                    SetFileInformationByHandle(
                        active.active.file.as_raw_handle(),
                        FileDispositionInfo,
                        (&delete as *const FILE_DISPOSITION_INFO).cast(),
                        size_of::<FILE_DISPOSITION_INFO>() as u32,
                    )
                } != 0,
            )?;
            // Retain the original handle on pre-delete failure. After a confirmed
            // disposition, close it and verify absence before supplying success.
            drop(held.take());
            self.verify()?;
            require(absent(&self.profile.join(slot.name()))?)
        }

        pub(crate) fn publish_journal(
            &self,
            slot: JournalSlot,
            bytes: Vec<u8>,
        ) -> Result<JournalActive, CustodyError> {
            self.verify()?;
            require(
                !matches!(slot, JournalSlot::Pending | JournalSlot::CompletionPending)
                    && !bytes.is_empty()
                    && bytes.len() <= slot.limit(),
            )?;
            let pending = if slot == JournalSlot::Completion {
                JournalSlot::CompletionPending
            } else {
                JournalSlot::Pending
            };
            if !absent(&self.profile.join(slot.name()))?
                || !absent(&self.profile.join(JournalSlot::Pending.name()))?
                || !absent(&self.profile.join(JournalSlot::CompletionPending.name()))?
            {
                return Err(CustodyError::Unresolved);
            }
            let mut file = open(
                &self.profile.join(pending.name()),
                FILE_GENERIC_READ | FILE_GENERIC_WRITE | DELETE,
                FILE_SHARE_READ,
                CREATE_NEW,
                FILE_FLAG_OPEN_REPARSE_POINT,
            )?;
            let id = regular(&file, 0)?;
            file.write_all(&bytes).map_err(unavailable)?;
            file.sync_all().map_err(unavailable)?;
            let active = Active { file, id, bytes };
            self.verify_bounded(pending.name(), &active, slot.limit())?;
            self.rename_held(&active, slot.name())?;
            self.verify_bounded(slot.name(), &active, slot.limit())?;
            require(absent(&self.profile.join(pending.name()))?)?;
            Ok(JournalActive { slot, active })
        }

        fn rename_held(&self, active: &Active, destination_name: &str) -> Result<(), CustodyError> {
            let destination = wide(self.profile.join(destination_name).as_os_str())?;
            let name = &destination[..destination.len() - 1];
            let size = std::mem::offset_of!(FILE_RENAME_INFO, FileName) + (name.len() + 1) * 2;
            let mut allocation = vec![0_usize; size.div_ceil(size_of::<usize>())];
            let rename = allocation.as_mut_ptr().cast::<FILE_RENAME_INFO>();
            unsafe {
                (*rename).Anonymous.ReplaceIfExists = false;
                (*rename).RootDirectory = null_mut();
                (*rename).FileNameLength = (name.len() * 2) as u32;
                std::ptr::copy_nonoverlapping(
                    name.as_ptr(),
                    (*rename).FileName.as_mut_ptr(),
                    name.len(),
                );
            }
            require(
                unsafe {
                    SetFileInformationByHandle(
                        active.file.as_raw_handle(),
                        FileRenameInfo,
                        rename.cast(),
                        size as u32,
                    )
                } != 0,
            )
        }

        pub(crate) fn publish_storage(&self, bytes: Vec<u8>) -> Result<Active, CustodyError> {
            self.publish_custody(bytes, "runtime-custody.storage-pending")
        }

        pub(crate) fn publish_runtime(&self, bytes: Vec<u8>) -> Result<Active, CustodyError> {
            self.publish_custody(bytes, "runtime-custody.runtime-pending")
        }

        fn publish_custody(&self, bytes: Vec<u8>, pending: &str) -> Result<Active, CustodyError> {
            self.verify()?;
            require(!bytes.is_empty() && bytes.len() <= 8192)?;
            if !absent(&self.profile.join(ACTIVE))?
                || !absent(&self.profile.join("runtime-custody.storage-pending"))?
                || !absent(&self.profile.join("runtime-custody.runtime-pending"))?
            {
                return Err(CustodyError::Unresolved);
            }
            let mut file = open(
                &self.profile.join(pending),
                FILE_GENERIC_READ | FILE_GENERIC_WRITE | DELETE,
                FILE_SHARE_READ,
                CREATE_NEW,
                FILE_FLAG_OPEN_REPARSE_POINT,
            )?;
            let id = regular(&file, 0)?;
            file.write_all(&bytes).map_err(unavailable)?;
            file.sync_all().map_err(unavailable)?;
            let active = Active { file, id, bytes };
            self.verify_storage(pending, &active)?;
            self.rename_held(&active, ACTIVE)?;
            self.verify_storage(ACTIVE, &active)?;
            require(absent(&self.profile.join(pending))?)?;
            Ok(active)
        }

        pub(super) fn begin(&mut self, binding: RuntimeBinding) -> Result<(), CustodyError> {
            if !matches!(self.state, State::Reserved) {
                return Err(CustodyError::Unavailable);
            }
            // Consume before validation, file creation or writes. No retry may
            // overwrite or replace an uncertain partial record.
            self.state = State::Attempted;
            let bytes = serialized(&binding)?;
            self.verify()?;
            if !absent(&self.profile.join(ACTIVE))? {
                return Err(CustodyError::Unresolved);
            }
            let mut file = open(
                &self.profile.join(ACTIVE),
                FILE_GENERIC_READ | FILE_GENERIC_WRITE | DELETE,
                FILE_SHARE_READ,
                CREATE_NEW,
                FILE_FLAG_OPEN_REPARSE_POINT,
            )?;
            let id = regular(&file, 0)?;
            file.write_all(&bytes).map_err(unavailable)?;
            file.sync_all().map_err(unavailable)?;
            self.verify()?;
            let active = Active { file, id, bytes };
            Self::verify_active(&self.profile, &active)?;
            self.state = State::Active(active);
            Ok(())
        }

        fn verify_active(profile: &Path, active: &Active) -> Result<(), CustodyError> {
            require(regular(&active.file, active.bytes.len() as u64)? == active.id)?;
            let named = open(
                &profile.join(ACTIVE),
                FILE_READ_ATTRIBUTES,
                FILE_SHARE_READ | FILE_SHARE_WRITE | FILE_SHARE_DELETE,
                OPEN_EXISTING,
                FILE_FLAG_OPEN_REPARSE_POINT,
            )?;
            require(regular(&named, active.bytes.len() as u64)? == active.id)?;
            let mut reader = &active.file;
            reader.seek(SeekFrom::Start(0)).map_err(unavailable)?;
            let mut bytes = Vec::with_capacity(active.bytes.len());
            reader
                .take((RECORD_LIMIT + 1) as u64)
                .read_to_end(&mut bytes)
                .map_err(unavailable)?;
            require(bytes == active.bytes)
        }

        pub(super) fn complete(&mut self, report: CleanupReport) -> Result<(), CustodyError> {
            if !matches!(self.state, State::Active(_)) {
                return Err(CustodyError::Unavailable);
            }
            if report.remaining != 0
                || report.restored > 128
                || report.conflicts > 128
                || !matches!(
                    report.status,
                    CleanupStatus::Restored | CleanupStatus::TargetRetired
                )
                || (report.status == CleanupStatus::Restored && report.conflicts != 0)
            {
                return Err(CustodyError::Unresolved);
            }
            self.verify()?;
            let State::Active(active) = &self.state else {
                return Err(CustodyError::Unavailable);
            };
            Self::verify_active(&self.profile, active)?;
            let delete = FILE_DISPOSITION_INFO { DeleteFile: true };
            require(
                unsafe {
                    SetFileInformationByHandle(
                        active.file.as_raw_handle(),
                        FileDispositionInfo,
                        (&delete as *const FILE_DISPOSITION_INFO).cast(),
                        size_of::<FILE_DISPOSITION_INFO>() as u32,
                    )
                } != 0,
            )?;
            // Drop exactly the proven handle only after marking its own file.
            // Any failure after this point stays unavailable; no false retry ack.
            drop(std::mem::replace(&mut self.state, State::Attempted));
            self.verify()?;
            require(absent(&self.profile.join(ACTIVE))?)?;
            self.state = State::Completed;
            Ok(())
        }
    }

    #[cfg(test)]
    mod journal_tests {
        include!("../tests/fixtures/journal-slot-tests.rs");
    }

    #[cfg(test)]
    mod tests {
        use super::*;
        #[test]
        fn full_file_identity_preserves_high_volume_and_file_bits() {
            let first: FILE_ID_INFO = unsafe { zeroed() };
            let mut high_file = first;
            high_file.FileId.Identifier[15] = 1;
            let mut high_volume = first;
            high_volume.VolumeSerialNumber = 1_u64 << 48;
            assert!(identity_parts(&first) != identity_parts(&high_file));
            assert!(identity_parts(&first) != identity_parts(&high_volume));
        }
    }
}
