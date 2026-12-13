//! Private fixed-image Lua custody. This module accepts no process selector.
#[cfg(any(windows, test))]
use std::io::{self, BufRead};

#[cfg(any(windows, test))]
const BOOTSTRAP_LIMIT: usize = 512;
#[cfg(any(windows, test))]
const INPUT_LIMIT: usize = 256 * 1024;
#[cfg(any(windows, test))]
const OUTPUT_LIMIT: usize = 32 * 1024;

#[cfg(any(windows, test))]
#[derive(serde::Deserialize)]
#[serde(deny_unknown_fields)]
struct Bootstrap {
    schema_version: u32,
    session_id: String,
    worker_sha256: String,
}

#[cfg(any(windows, test))]
fn hex(value: &str, length: usize) -> bool {
    value.len() == length
        && value
            .bytes()
            .all(|byte| byte.is_ascii_digit() || (b'a'..=b'f').contains(&byte))
}

#[cfg(any(windows, test))]
fn bootstrap(bytes: &[u8]) -> Option<Bootstrap> {
    if bytes.len() > BOOTSTRAP_LIMIT {
        return None;
    }
    let value: Bootstrap = serde_json::from_slice(bytes).ok()?;
    (value.schema_version == 1 && hex(&value.session_id, 32) && hex(&value.worker_sha256, 64))
        .then_some(value)
}

// Include the newline in the bound and preserve every byte forwarded to Lua.
#[cfg(any(windows, test))]
fn frame<R: BufRead>(input: &mut R, limit: usize) -> io::Result<Option<Vec<u8>>> {
    frame_while(input, limit, || true)
}

#[cfg(any(windows, test))]
fn frame_while<R: BufRead>(
    input: &mut R,
    limit: usize,
    allowed: impl Fn() -> bool,
) -> io::Result<Option<Vec<u8>>> {
    let mut result = Vec::new();
    loop {
        if !allowed() {
            return Err(io::ErrorKind::Interrupted.into());
        }
        let bytes = input.fill_buf()?;
        if bytes.is_empty() {
            return if result.is_empty() {
                Ok(None)
            } else {
                Err(io::ErrorKind::InvalidData.into())
            };
        }
        let newline = bytes.iter().position(|byte| *byte == b'\n');
        let count = newline.map_or(bytes.len(), |index| index + 1);
        if result.len().saturating_add(count) > limit {
            return Err(io::ErrorKind::InvalidData.into());
        }
        result.extend_from_slice(&bytes[..count]);
        input.consume(count);
        if newline.is_some() {
            return Ok(Some(result));
        }
    }
}

// IgnoredAny avoids constructing a second Program tree. The actual pinned
// engine remains responsible for its complete semantic/duplicate-field checks.
#[cfg(any(windows, test))]
#[derive(serde::Deserialize)]
#[serde(tag = "op", rename_all = "snake_case", deny_unknown_fields)]
enum Request {
    Init {
        request_id: u64,
        program: serde::de::IgnoredAny,
    },
    Requirements {
        request_id: u64,
        action: serde::de::IgnoredAny,
        grants: serde::de::IgnoredAny,
    },
    Execute {
        request_id: u64,
        action: serde::de::IgnoredAny,
        snapshot: serde::de::IgnoredAny,
        grants: serde::de::IgnoredAny,
    },
}

#[cfg(any(windows, test))]
fn request(bytes: &[u8], previous: u64) -> Option<u64> {
    let value: Request = serde_json::from_slice(bytes).ok()?;
    let (id, initial) = match value {
        Request::Init {
            request_id,
            program,
        } => {
            let _ = program;
            (request_id, true)
        }
        Request::Requirements {
            request_id,
            action,
            grants,
        } => {
            let _ = (action, grants);
            (request_id, false)
        }
        Request::Execute {
            request_id,
            action,
            snapshot,
            grants,
        } => {
            let _ = (action, snapshot, grants);
            (request_id, false)
        }
    };
    (id > previous && id < (1_u64 << 53) && initial == (previous == 0)).then_some(id)
}

/// Guardian entrypoint only. Unsupported platforms fail without starting work.
pub fn run() -> i32 {
    std::panic::set_hook(Box::new(|_| {}));
    #[cfg(windows)]
    {
        std::panic::catch_unwind(windows::run).unwrap_or(2)
    }
    #[cfg(not(windows))]
    {
        2
    }
}

#[cfg(windows)]
pub(crate) use windows::{
    LuaBirth, LuaBirthSink, LuaCleanup, LuaContainment, LuaLifetime, LuaRecovery, LuaRecoveryProof,
};

#[cfg(windows)]
mod windows {
    use super::*;
    use sha2::{Digest, Sha256};
    use std::{
        ffi::OsStr,
        fs::File,
        io::{BufReader, Read, Write},
        mem::{size_of, zeroed},
        os::windows::{
            ffi::OsStrExt,
            io::{AsRawHandle, FromRawHandle, OwnedHandle},
        },
        path::Path,
        ptr::{null, null_mut},
        sync::{
            Arc,
            atomic::{AtomicBool, Ordering},
            mpsc::{self, Receiver, SyncSender, TryRecvError},
        },
        thread::{self, JoinHandle},
        time::{Duration, Instant},
    };
    use windows_sys::Win32::{
        Foundation::{
            DUPLICATE_SAME_ACCESS, DuplicateHandle, ERROR_ALREADY_EXISTS, ERROR_FILE_NOT_FOUND,
            ERROR_NO_MORE_FILES, FILETIME, GetLastError, HANDLE, HANDLE_FLAG_INHERIT,
            INVALID_HANDLE_VALUE, SetHandleInformation, SetLastError, WAIT_OBJECT_0, WAIT_TIMEOUT,
        },
        Security::{
            ACCESS_ALLOWED_ACE, ACL, ACL_REVISION, AddAccessAllowedAceEx,
            Cryptography::{BCRYPT_USE_SYSTEM_PREFERRED_RNG, BCryptGenRandom},
            GetLengthSid, GetTokenInformation, InitializeAcl, InitializeSecurityDescriptor,
            SE_DACL_PROTECTED, SECURITY_ATTRIBUTES, SECURITY_DESCRIPTOR,
            SetSecurityDescriptorControl, SetSecurityDescriptorDacl, TOKEN_QUERY, TOKEN_USER,
            TokenSessionId, TokenUser,
        },
        Storage::FileSystem::{
            BY_HANDLE_FILE_INFORMATION, CreateFileW, FILE_ATTRIBUTE_DIRECTORY,
            FILE_ATTRIBUTE_REPARSE_POINT, FILE_FLAG_OPEN_REPARSE_POINT, FILE_SHARE_READ,
            GetFileInformationByHandle, OPEN_EXISTING,
        },
        System::{
            Console::{GetStdHandle, STD_ERROR_HANDLE, STD_INPUT_HANDLE, STD_OUTPUT_HANDLE},
            Diagnostics::ToolHelp::{
                CreateToolhelp32Snapshot, PROCESSENTRY32W, Process32FirstW, Process32NextW,
                TH32CS_SNAPPROCESS,
            },
            IO::CancelSynchronousIo,
            JobObjects::{
                CreateJobObjectW, IsProcessInJob, JOB_OBJECT_LIMIT_ACTIVE_PROCESS,
                JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE, JOBOBJECT_BASIC_ACCOUNTING_INFORMATION,
                JOBOBJECT_EXTENDED_LIMIT_INFORMATION, JobObjectBasicAccountingInformation,
                JobObjectExtendedLimitInformation, OpenJobObjectW, QueryInformationJobObject,
                SetInformationJobObject, TerminateJobObject,
            },
            Pipes::CreatePipe,
            Threading::{
                CREATE_NO_WINDOW, CREATE_SUSPENDED, CREATE_UNICODE_ENVIRONMENT, CreateProcessW,
                DeleteProcThreadAttributeList, EXTENDED_STARTUPINFO_PRESENT, GetCurrentProcess,
                GetProcessId, GetProcessTimes, InitializeProcThreadAttributeList,
                LPPROC_THREAD_ATTRIBUTE_LIST, OpenProcess, OpenProcessToken,
                PROC_THREAD_ATTRIBUTE_HANDLE_LIST, PROC_THREAD_ATTRIBUTE_JOB_LIST,
                PROCESS_INFORMATION, PROCESS_QUERY_LIMITED_INFORMATION, PROCESS_SYNCHRONIZE,
                ResumeThread, STARTF_USESTDHANDLES, STARTUPINFOEXW, TerminateProcess,
                UpdateProcThreadAttribute, WaitForSingleObject,
            },
        },
    };

    const CLEANUP: Duration = Duration::from_millis(2200);
    const GENERIC_READ_ACCESS: u32 = 0x8000_0000;
    // WinNT Job access masks. No assign/set access is granted to recovery.
    const JOB_QUERY: u32 = 0x0004;
    const JOB_TERMINATE: u32 = 0x0008;
    const JOB_ALL_ACCESS: u32 = 0x001f_003f;
    const JOB_LIMITS: u32 = JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE | JOB_OBJECT_LIMIT_ACTIVE_PROCESS;
    const JOB_PREFIX: &str = "Local\\Tweakloom-Lua-";

    fn wide(value: &OsStr) -> io::Result<Vec<u16>> {
        let mut result: Vec<u16> = value.encode_wide().collect();
        if result.is_empty() || result.len() > 32766 || result.contains(&0) {
            return Err(io::ErrorKind::InvalidInput.into());
        }
        result.push(0);
        Ok(result)
    }

    fn check(success: i32) -> io::Result<()> {
        if success == 0 {
            Err(io::ErrorKind::Other.into())
        } else {
            Ok(())
        }
    }

    fn owned(handle: HANDLE) -> io::Result<OwnedHandle> {
        if handle.is_null() || handle == INVALID_HANDLE_VALUE {
            return Err(io::ErrorKind::Other.into());
        }
        // Each successful creation API transfers one unique owned handle here.
        Ok(unsafe { OwnedHandle::from_raw_handle(handle) })
    }

    fn standard_file(which: u32) -> io::Result<File> {
        let original = unsafe { GetStdHandle(which) };
        if original.is_null() || original == INVALID_HANDLE_VALUE {
            return Err(io::ErrorKind::Other.into());
        }
        let current = unsafe { GetCurrentProcess() };
        let mut copy = null_mut();
        check(unsafe {
            DuplicateHandle(
                current,
                original,
                current,
                &mut copy,
                0,
                0,
                DUPLICATE_SAME_ACCESS,
            )
        })?;
        Ok(File::from(owned(copy)?))
    }

    fn image(path: &Path, expected: &str) -> io::Result<File> {
        let name = wide(path.as_os_str())?;
        // Sharing only reads pins the hashed image against writes and deletion
        // through creation; OPEN_REPARSE_POINT exposes rather than follows a link.
        let raw = unsafe {
            CreateFileW(
                name.as_ptr(),
                GENERIC_READ_ACCESS,
                FILE_SHARE_READ,
                null(),
                OPEN_EXISTING,
                FILE_FLAG_OPEN_REPARSE_POINT,
                null_mut(),
            )
        };
        let mut file = File::from(owned(raw)?);
        let mut info: BY_HANDLE_FILE_INFORMATION = unsafe { zeroed() };
        check(unsafe { GetFileInformationByHandle(file.as_raw_handle(), &mut info) })?;
        let length = (u64::from(info.nFileSizeHigh) << 32) | u64::from(info.nFileSizeLow);
        if info.dwFileAttributes & (FILE_ATTRIBUTE_DIRECTORY | FILE_ATTRIBUTE_REPARSE_POINT) != 0
            || info.nNumberOfLinks != 1
            || length == 0
            || length > 32 * 1024 * 1024
        {
            return Err(io::ErrorKind::InvalidData.into());
        }
        let mut digest = Sha256::new();
        let mut buffer = [0_u8; 64 * 1024];
        let mut read = 0_u64;
        loop {
            let count = file.read(&mut buffer)?;
            if count == 0 {
                break;
            }
            read += count as u64;
            if read > length {
                return Err(io::ErrorKind::InvalidData.into());
            }
            digest.update(&buffer[..count]);
        }
        if read != length || format!("{:x}", digest.finalize()) != expected {
            return Err(io::ErrorKind::InvalidData.into());
        }
        Ok(file)
    }

    fn process_token() -> io::Result<OwnedHandle> {
        let mut raw = null_mut();
        check(unsafe { OpenProcessToken(GetCurrentProcess(), TOKEN_QUERY, &mut raw) })?;
        owned(raw)
    }

    fn windows_session() -> io::Result<u32> {
        let token = process_token()?;
        let mut value = 0_u32;
        let mut size = 0;
        check(unsafe {
            GetTokenInformation(
                token.as_raw_handle(),
                TokenSessionId,
                (&mut value as *mut u32).cast(),
                size_of::<u32>() as u32,
                &mut size,
            )
        })?;
        if size != size_of::<u32>() as u32 {
            return Err(io::ErrorKind::InvalidData.into());
        }
        Ok(value)
    }

    // An explicit protected DACL grants only the actual process token's user.
    // Its backing allocations outlive CreateJobObjectW; the handle is never
    // inheritable. Compromise of that Windows user remains outside this scope.
    struct JobSecurity {
        _user: Vec<usize>,
        _acl: Vec<usize>,
        descriptor: SECURITY_DESCRIPTOR,
    }
    impl JobSecurity {
        fn new() -> io::Result<Self> {
            let token = process_token()?;
            let mut size = 0;
            unsafe {
                GetTokenInformation(token.as_raw_handle(), TokenUser, null_mut(), 0, &mut size);
            }
            if size < size_of::<TOKEN_USER>() as u32 || size > 4096 {
                return Err(io::ErrorKind::Other.into());
            }
            let mut user = vec![0_usize; (size as usize).div_ceil(size_of::<usize>())];
            check(unsafe {
                GetTokenInformation(
                    token.as_raw_handle(),
                    TokenUser,
                    user.as_mut_ptr().cast(),
                    size,
                    &mut size,
                )
            })?;
            let sid = unsafe { (*(user.as_ptr().cast::<TOKEN_USER>())).User.Sid };
            let sid_size = unsafe { GetLengthSid(sid) } as usize;
            if sid_size == 0 || sid_size > 1024 {
                return Err(io::ErrorKind::InvalidData.into());
            }
            let acl_size = size_of::<ACL>() + size_of::<ACCESS_ALLOWED_ACE>() - 4 + sid_size;
            let mut acl = vec![0_usize; acl_size.div_ceil(size_of::<usize>())];
            check(unsafe {
                InitializeAcl(acl.as_mut_ptr().cast(), acl_size as u32, ACL_REVISION)
            })?;
            check(unsafe {
                AddAccessAllowedAceEx(
                    acl.as_mut_ptr().cast(),
                    ACL_REVISION,
                    0,
                    JOB_ALL_ACCESS,
                    sid,
                )
            })?;
            let mut descriptor: SECURITY_DESCRIPTOR = unsafe { zeroed() };
            let pointer = (&mut descriptor as *mut SECURITY_DESCRIPTOR).cast();
            check(unsafe { InitializeSecurityDescriptor(pointer, 1) })?;
            check(unsafe { SetSecurityDescriptorDacl(pointer, 1, acl.as_ptr().cast(), 0) })?;
            check(unsafe {
                SetSecurityDescriptorControl(pointer, SE_DACL_PROTECTED, SE_DACL_PROTECTED)
            })?;
            Ok(Self {
                _user: user,
                _acl: acl,
                descriptor,
            })
        }

        fn attributes(&mut self) -> SECURITY_ATTRIBUTES {
            SECURITY_ATTRIBUTES {
                nLength: size_of::<SECURITY_ATTRIBUTES>() as u32,
                lpSecurityDescriptor: (&mut self.descriptor as *mut SECURITY_DESCRIPTOR).cast(),
                bInheritHandle: 0,
            }
        }
    }

    struct Job(OwnedHandle);
    impl Job {
        fn new() -> io::Result<Self> {
            let job = Self(owned(unsafe { CreateJobObjectW(null(), null()) })?);
            job.configure()?;
            Ok(job)
        }

        fn named() -> io::Result<(Self, LuaContainment)> {
            let mut nonce = [0_u8; 16];
            if unsafe {
                BCryptGenRandom(
                    null_mut(),
                    nonce.as_mut_ptr(),
                    nonce.len() as u32,
                    BCRYPT_USE_SYSTEM_PREFERRED_RNG,
                )
            } < 0
            {
                return Err(io::ErrorKind::Other.into());
            }
            let suffix: String = nonce.iter().map(|byte| format!("{byte:02x}")).collect();
            let identity = LuaContainment {
                policy_version: 1,
                windows_session_id: windows_session()?,
                job_name: format!("{JOB_PREFIX}{suffix}"),
            };
            Ok((Self::create_named(&identity)?, identity))
        }

        fn create_named(identity: &LuaContainment) -> io::Result<Self> {
            identity.validate()?;
            if identity.windows_session_id != windows_session()? {
                return Err(io::ErrorKind::InvalidInput.into());
            }
            let name = wide(OsStr::new(&identity.job_name))?;
            let mut security = JobSecurity::new()?;
            let attributes = security.attributes();
            unsafe { SetLastError(0) };
            let raw = unsafe { CreateJobObjectW(&attributes, name.as_ptr()) };
            let error = unsafe { GetLastError() };
            let job = Self(owned(raw)?);
            if error == ERROR_ALREADY_EXISTS {
                return Err(io::ErrorKind::AlreadyExists.into());
            }
            job.configure()?;
            Ok(job)
        }

        fn reopen(identity: &LuaContainment) -> io::Result<Option<Self>> {
            identity.validate()?;
            // A Local name in another Windows session is a DIFFERENT object.
            // Namespace mismatch must be rejected before interpreting absence.
            if identity.windows_session_id != windows_session()? {
                return Err(io::ErrorKind::PermissionDenied.into());
            }
            let name = wide(OsStr::new(&identity.job_name))?;
            let raw = unsafe { OpenJobObjectW(JOB_QUERY | JOB_TERMINATE, 0, name.as_ptr()) };
            let error = unsafe { GetLastError() };
            if raw.is_null() {
                return if error == ERROR_FILE_NOT_FOUND {
                    Ok(None)
                } else {
                    Err(io::ErrorKind::Other.into())
                };
            }
            let job = Self(owned(raw)?);
            job.verify_policy()?;
            Ok(Some(job))
        }

        fn configure(&self) -> io::Result<()> {
            let mut limits: JOBOBJECT_EXTENDED_LIMIT_INFORMATION = unsafe { zeroed() };
            limits.BasicLimitInformation.LimitFlags = JOB_LIMITS;
            limits.BasicLimitInformation.ActiveProcessLimit = 1;
            check(unsafe {
                SetInformationJobObject(
                    self.0.as_raw_handle(),
                    JobObjectExtendedLimitInformation,
                    (&limits as *const JOBOBJECT_EXTENDED_LIMIT_INFORMATION).cast(),
                    size_of::<JOBOBJECT_EXTENDED_LIMIT_INFORMATION>() as u32,
                )
            })?;
            self.verify_policy()
        }

        fn verify_policy(&self) -> io::Result<()> {
            let mut limits: JOBOBJECT_EXTENDED_LIMIT_INFORMATION = unsafe { zeroed() };
            check(unsafe {
                QueryInformationJobObject(
                    self.0.as_raw_handle(),
                    JobObjectExtendedLimitInformation,
                    (&mut limits as *mut JOBOBJECT_EXTENDED_LIMIT_INFORMATION).cast(),
                    size_of::<JOBOBJECT_EXTENDED_LIMIT_INFORMATION>() as u32,
                    null_mut(),
                )
            })?;
            if limits.BasicLimitInformation.LimitFlags != JOB_LIMITS
                || limits.BasicLimitInformation.ActiveProcessLimit != 1
            {
                return Err(io::ErrorKind::InvalidData.into());
            }
            Ok(())
        }

        fn empty(&self) -> bool {
            let mut info: JOBOBJECT_BASIC_ACCOUNTING_INFORMATION = unsafe { zeroed() };
            (unsafe {
                QueryInformationJobObject(
                    self.0.as_raw_handle(),
                    JobObjectBasicAccountingInformation,
                    (&mut info as *mut JOBOBJECT_BASIC_ACCOUNTING_INFORMATION).cast(),
                    size_of::<JOBOBJECT_BASIC_ACCOUNTING_INFORMATION>() as u32,
                    null_mut(),
                ) != 0
            }) && info.ActiveProcesses == 0
        }

        fn contain(&self, child: Option<&OwnedHandle>) {
            // Return values from termination requests are not exit evidence.
            unsafe {
                TerminateJobObject(self.0.as_raw_handle(), 2);
                // Defensive exact-handle fallback also covers failed membership
                // validation after a successful CreateProcessW return.
                if let Some(child) = child {
                    TerminateProcess(child.as_raw_handle(), 2);
                }
            }
        }
    }

    // Parent and worker ends are new pipes, never aliases of Node-facing stdio.
    fn pipe(child_reads: bool) -> io::Result<(OwnedHandle, OwnedHandle)> {
        let attributes = SECURITY_ATTRIBUTES {
            nLength: size_of::<SECURITY_ATTRIBUTES>() as u32,
            lpSecurityDescriptor: null_mut(),
            bInheritHandle: 1,
        };
        let (mut read, mut write) = (null_mut(), null_mut());
        let result = unsafe { CreatePipe(&mut read, &mut write, &attributes, 4096) };
        let read = (!read.is_null() && read != INVALID_HANDLE_VALUE)
            .then(|| owned(read))
            .transpose()?;
        let write = (!write.is_null() && write != INVALID_HANDLE_VALUE)
            .then(|| owned(write))
            .transpose()?;
        check(result)?;
        let read = read.ok_or(io::ErrorKind::Other)?;
        let write = write.ok_or(io::ErrorKind::Other)?;
        let (parent, child) = if child_reads {
            (write, read)
        } else {
            (read, write)
        };
        check(unsafe { SetHandleInformation(parent.as_raw_handle(), HANDLE_FLAG_INHERIT, 0) })?;
        Ok((parent, child))
    }

    struct Attributes {
        // usize alignment is required by the opaque Win32 attribute storage.
        storage: Vec<usize>,
        initialized: bool,
    }
    impl Attributes {
        fn new(handles: &[HANDLE; 3], job: &HANDLE) -> io::Result<Self> {
            let mut size = 0;
            unsafe {
                InitializeProcThreadAttributeList(null_mut(), 2, 0, &mut size);
            }
            if size == 0 || size > 64 * 1024 {
                return Err(io::ErrorKind::Other.into());
            }
            let mut value = Self {
                storage: vec![0; size.div_ceil(size_of::<usize>())],
                initialized: false,
            };
            check(unsafe { InitializeProcThreadAttributeList(value.pointer(), 2, 0, &mut size) })?;
            value.initialized = true;
            check(unsafe {
                UpdateProcThreadAttribute(
                    value.pointer(),
                    0,
                    PROC_THREAD_ATTRIBUTE_HANDLE_LIST as usize,
                    handles.as_ptr().cast(),
                    size_of::<[HANDLE; 3]>(),
                    null_mut(),
                    null(),
                )
            })?;
            check(unsafe {
                UpdateProcThreadAttribute(
                    value.pointer(),
                    0,
                    PROC_THREAD_ATTRIBUTE_JOB_LIST as usize,
                    (job as *const HANDLE).cast(),
                    size_of::<HANDLE>(),
                    null_mut(),
                    null(),
                )
            })?;
            Ok(value)
        }
        fn pointer(&mut self) -> LPPROC_THREAD_ATTRIBUTE_LIST {
            self.storage.as_mut_ptr().cast()
        }
    }
    impl Drop for Attributes {
        fn drop(&mut self) {
            if self.initialized {
                unsafe {
                    DeleteProcThreadAttributeList(self.pointer());
                }
            }
        }
    }

    fn environment() -> io::Result<Vec<u16>> {
        let mut result = Vec::new();
        for key in ["SystemRoot", "TEMP", "TMP", "TMPDIR", "WINDIR"] {
            if let Some(value) = std::env::var_os(key) {
                result.extend(key.encode_utf16());
                result.push(b'=' as u16);
                result.extend(wide(&value)?);
            }
        }
        if result.is_empty() {
            result.push(0);
        }
        result.push(0);
        if result.len() > 32767 {
            return Err(io::ErrorKind::InvalidInput.into());
        }
        Ok(result)
    }

    struct Child {
        input: File,
        output: File,
        error: File,
    }

    fn spawn(
        job: &Job,
        directory: &Path,
        process: &mut Option<OwnedHandle>,
        checkpoint: Option<(&mut dyn LuaBirthSink, &AtomicBool)>,
    ) -> io::Result<Child> {
        let (input, input_child) = pipe(true)?;
        let (output, output_child) = pipe(false)?;
        let (error, error_child) = pipe(false)?;
        let handles = [
            input_child.as_raw_handle(),
            output_child.as_raw_handle(),
            error_child.as_raw_handle(),
        ];
        let job_handle = job.0.as_raw_handle();
        let mut attributes = Attributes::new(&handles, &job_handle)?;
        let mut startup: STARTUPINFOEXW = unsafe { zeroed() };
        startup.StartupInfo.cb = size_of::<STARTUPINFOEXW>() as u32;
        startup.StartupInfo.dwFlags = STARTF_USESTDHANDLES;
        startup.StartupInfo.hStdInput = handles[0];
        startup.StartupInfo.hStdOutput = handles[1];
        startup.StartupInfo.hStdError = handles[2];
        startup.lpAttributeList = attributes.pointer();
        let image = wide(directory.join("tweakloom-trainer-host.exe").as_os_str())?;
        let cwd = wide(directory.as_os_str())?;
        let env = environment()?;
        let mut info: PROCESS_INFORMATION = unsafe { zeroed() };
        // JOB_LIST assigns atomically, including for the suspended recoverable
        // birth. There is no AssignProcessToJobObject fallback or PID lookup.
        let suspended = if checkpoint.is_some() {
            CREATE_SUSPENDED
        } else {
            0
        };
        let result = unsafe {
            CreateProcessW(
                image.as_ptr(),
                null_mut(),
                null(),
                null(),
                1,
                CREATE_NO_WINDOW
                    | CREATE_UNICODE_ENVIRONMENT
                    | EXTENDED_STARTUPINFO_PRESENT
                    | suspended,
                env.as_ptr().cast(),
                cwd.as_ptr(),
                &startup.StartupInfo,
                &mut info,
            )
        };
        // Retain any created process immediately, even if a later setup check
        // fails. The caller still owns this exact process and its Job on Err.
        *process = (!info.hProcess.is_null() && info.hProcess != INVALID_HANDLE_VALUE)
            .then(|| owned(info.hProcess))
            .transpose()?;
        let initial_thread = (!info.hThread.is_null() && info.hThread != INVALID_HANDLE_VALUE)
            .then(|| owned(info.hThread))
            .transpose()?;
        check(result)?;
        if process.is_none() || initial_thread.is_none() {
            return Err(io::ErrorKind::Other.into());
        }
        if let Some((sink, stop)) = checkpoint {
            let held = process.as_ref().unwrap();
            let mut member = 0;
            check(unsafe {
                IsProcessInJob(held.as_raw_handle(), job.0.as_raw_handle(), &mut member)
            })?;
            if member == 0 || stop.load(Ordering::SeqCst) {
                return Err(io::ErrorKind::Interrupted.into());
            }
            let birth = LuaBirth::from_handle(held.as_raw_handle())?;
            // This must succeed durably before ResumeThread or any worker IO.
            sink.checkpoint_birth(&birth)?;
            if stop.load(Ordering::SeqCst) || signaled(held)? {
                return Err(io::ErrorKind::Interrupted.into());
            }
            // We created the primary thread suspended exactly once. Any other
            // count is uncertainty; the lifetime retains process and Job.
            if unsafe { ResumeThread(initial_thread.as_ref().unwrap().as_raw_handle()) } != 1 {
                return Err(io::ErrorKind::Other.into());
            }
        }
        drop(initial_thread);
        drop((input_child, output_child, error_child));
        Ok(Child {
            input: File::from(input),
            output: File::from(output),
            error: File::from(error),
        })
    }

    include!("windows_lua_lifetime.rs");

    #[cfg(test)]
    mod lua_cleanup_binding_tests {
        include!("../tests/fixtures/lua-cleanup-binding-tests.rs");
    }

    #[cfg(test)]
    mod named_lua_recovery_tests {
        include!("../tests/fixtures/named-lua-recovery-tests.rs");
    }

    #[cfg(test)]
    mod lifetime_tests {
        use super::*;

        #[test]
        fn empty_lifetime_proof_is_opaque_and_retirement_is_permanent() {
            let mut lifetime = LuaLifetime::new();
            let proof = lifetime.cleanup_until(Instant::now()).unwrap();
            assert_eq!(format!("{lifetime:?}"), "LuaLifetime { .. }");
            assert_eq!(format!("{proof:?}"), "LuaCleanup { .. }");
            assert!(lifetime.start(&"a".repeat(64)).is_err());
            assert!(lifetime.send(b"{}\n".to_vec()).is_err());
        }

        #[test]
        fn explicit_stop_rejects_all_new_io_registration() {
            let mut lifetime = LuaLifetime::new();
            lifetime.request_stop();
            assert!(
                lifetime
                    .spawn_io("lua-after-stop", || panic!("must not run"))
                    .is_err()
            );
            let (input, held_writer) = pipe(false).unwrap();
            assert!(
                lifetime
                    .attach_parent(BufReader::new(File::from(input)))
                    .is_err()
            );
            let (output, held_reader) = pipe(true).unwrap();
            assert!(lifetime.attach_output(File::from(output)).is_err());
            assert!(lifetime.threads.is_empty());
            assert!(!lifetime.parent_attached);
            assert!(lifetime.output.is_none());
            assert!(lifetime.cleanup_until(Instant::now()).is_some());
            drop((held_writer, held_reader));
        }

        #[test]
        fn expired_cleanup_retains_unconfirmed_thread_for_same_lifetime_retry() {
            let mut lifetime = LuaLifetime::new();
            let (entered, running) = mpsc::sync_channel(1);
            let (release, waiting) = mpsc::sync_channel(1);
            lifetime
                .spawn_io("lua-owned-test-delay", move || {
                    entered.send(()).unwrap();
                    waiting.recv_timeout(Duration::from_secs(2)).unwrap();
                })
                .unwrap();
            running.recv_timeout(Duration::from_secs(1)).unwrap();
            assert!(lifetime.cleanup_until(Instant::now()).is_none());
            assert_eq!(lifetime.threads.len(), 1);
            release.send(()).unwrap();
            assert!(
                lifetime
                    .cleanup_until(Instant::now() + Duration::from_secs(1))
                    .is_some()
            );
            assert!(lifetime.threads.is_empty());
            assert!(lifetime.is_stopped());
        }

        #[test]
        fn measured_blocked_output_stays_owned_until_exact_threads_are_joined() {
            let (write, held_read) = pipe(true).unwrap();
            let mut output = File::from(write);
            let reader = File::from(held_read);
            // Fill an actual existing buffer first. An empty anonymous pipe may
            // accept a whole oversized first write by expanding its buffer.
            let mut capacity = 0;
            check(unsafe {
                windows_sys::Win32::System::Pipes::GetNamedPipeInfo(
                    reader.as_raw_handle(),
                    null_mut(),
                    &mut capacity,
                    null_mut(),
                    null_mut(),
                )
            })
            .unwrap();
            assert!(capacity >= 4096);
            let relay = output.try_clone().unwrap();
            let mut lifetime = LuaLifetime::new();
            lifetime.attach_output(relay).unwrap();
            let retiring = Arc::clone(&lifetime.retiring);
            let (entered, started) = mpsc::sync_channel(1);
            lifetime
                .spawn_io("lua-owned-output-pressure", move || {
                    output.write_all(&[b'x'; 4096]).unwrap();
                    entered.send(()).unwrap();
                    for _ in 0..15 {
                        if write_while(&mut output, &[b'x'; 4096], || {
                            !retiring.load(Ordering::SeqCst)
                        })
                        .is_err()
                        {
                            break;
                        }
                    }
                })
                .unwrap();
            started.recv_timeout(Duration::from_secs(1)).unwrap();
            let mut previous = None;
            for _ in 0..2 {
                assert_eq!(
                    unsafe { WaitForSingleObject(lifetime.threads[1].as_raw_handle(), 50) },
                    windows_sys::Win32::Foundation::WAIT_TIMEOUT,
                    "entered output writer must remain unfinished during bounded observation"
                );
                let mut buffered = 0;
                check(unsafe {
                    windows_sys::Win32::System::Pipes::PeekNamedPipe(
                        reader.as_raw_handle(),
                        null_mut(),
                        0,
                        null_mut(),
                        &mut buffered,
                        null_mut(),
                    )
                })
                .unwrap();
                assert!(
                    buffered > 0 && buffered < 64 * 1024,
                    "entered writer has undelivered bytes, not merely a delayed thread exit"
                );
                if let Some(previous) = previous {
                    assert_eq!(buffered, previous, "unread partial buffer stays unchanged");
                }
                previous = Some(buffered);
            }
            lifetime
                .queue_output(b"bounded queued reply\n".to_vec())
                .unwrap();
            assert!(lifetime.cleanup_until(Instant::now()).is_none());
            assert_eq!(lifetime.threads.len(), 2);
            assert!(
                lifetime
                    .cleanup_until(Instant::now() + Duration::from_secs(1))
                    .is_some()
            );
            assert!(lifetime.threads.is_empty());
            // Reader remained held and unread: explicit retirement and join,
            // rather than dropping its peer, supplies the positive IO proof.
            drop(reader);
        }

        #[test]
        fn partial_initialization_failure_still_owns_parent_input_thread() {
            let (input, held_writer) = pipe(false).unwrap();
            let mut lifetime = LuaLifetime::new();
            let _requests = lifetime
                .attach_parent(BufReader::new(File::from(input)))
                .unwrap();
            assert!(lifetime.start("invalid").is_err());
            assert_eq!(lifetime.threads.len(), 1);
            assert!(
                lifetime
                    .cleanup_until(Instant::now() + Duration::from_secs(1))
                    .is_some()
            );
            assert!(lifetime.threads.is_empty());
            drop(held_writer);
        }

        #[test]
        fn owned_monitor_unwind_revokes_and_cannot_issue_positive_cleanup() {
            let mut lifetime = LuaLifetime::new();
            lifetime
                .spawn_io("lua-owned-test-panic", || panic!("fixture"))
                .unwrap();
            assert!(
                lifetime
                    .cleanup_until(Instant::now() + Duration::from_secs(1))
                    .is_none()
            );
            assert!(lifetime.is_stopped());
            assert!(lifetime.threads.is_empty());
            assert!(lifetime.cleanup_until(Instant::now()).is_none());
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::io::Cursor;

    #[test]
    fn bootstrap_is_exact_and_duplicate_sensitive() {
        let valid = format!(
            "{{\"schema_version\":1,\"session_id\":\"{}\",\"worker_sha256\":\"{}\"}}\n",
            "a".repeat(32),
            "b".repeat(64)
        );
        assert!(bootstrap(valid.as_bytes()).is_some());
        for text in [
            valid.replace("\"schema_version\":1", "\"schema_version\":1.0"),
            valid.replace(
                "\"schema_version\":1",
                "\"schema_version\":1,\"schema_version\":1",
            ),
            valid.replace(
                "\"schema_version\":1",
                "\"schema_version\":1,\"path\":\"bad\"",
            ),
            valid.replace(&"a".repeat(32), &"A".repeat(32)),
            valid.replace(&"b".repeat(64), &"b".repeat(65)),
            format!("\u{feff}{valid}"),
        ] {
            assert!(bootstrap(text.as_bytes()).is_none());
        }
    }

    #[test]
    fn frames_preserve_exact_bytes_and_bound_newline() {
        let value = b"{\"value\":-0.0,\"other\":51.248178375505404}\r\n";
        assert_eq!(
            frame(&mut Cursor::new(value), INPUT_LIMIT).unwrap(),
            Some(value.to_vec())
        );
        assert!(frame(&mut Cursor::new(vec![b'x'; INPUT_LIMIT + 1]), INPUT_LIMIT).is_err());
        assert!(frame(&mut Cursor::new(b"{}"), INPUT_LIMIT).is_err());
        assert!(frame(&mut Cursor::new(b"x\n"), 1).is_err());
        assert_eq!(
            frame(&mut Cursor::new(b"x\n"), 2).unwrap(),
            Some(b"x\n".to_vec())
        );
        assert_eq!(frame(&mut Cursor::new(b""), OUTPUT_LIMIT).unwrap(), None);
    }

    #[test]
    fn relay_header_rejects_replay_unknown_and_duplicate_fields() {
        assert_eq!(
            request(b"{\"op\":\"init\",\"request_id\":1,\"program\":{}}\n", 0),
            Some(1)
        );
        for bytes in [
            b"{\"op\":\"init\",\"request_id\":1,\"request_id\":1,\"program\":{}}".as_slice(),
            b"{\"op\":\"init\",\"request_id\":1.0,\"program\":{}}".as_slice(),
            b"{\"op\":\"init\",\"request_id\":0,\"program\":{}}".as_slice(),
            b"{\"op\":\"init\",\"request_id\":9007199254740992,\"program\":{}}".as_slice(),
            b"{\"op\":\"init\",\"request_id\":1,\"program\":{},\"path\":\"bad\"}".as_slice(),
        ] {
            assert!(request(bytes, 0).is_none());
        }
        assert!(request(b"{\"op\":\"init\",\"request_id\":2,\"program\":{}}", 1).is_none());
        assert!(request(b"{\"op\":\"execute\",\"request_id\":1,\"action\":{},\"snapshot\":[],\"grants\":[]}", 0).is_none());
    }
}
