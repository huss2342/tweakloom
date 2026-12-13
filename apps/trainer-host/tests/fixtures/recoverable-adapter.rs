//! Feature-only reconnecting adapter and outer-owned fictional target harness.
//! No renderer path, arbitrary target discovery, or production adapter exists.

pub mod wire {
    use serde::{Deserialize, Serialize};
    use tweakloom_trainer_host::{broker::TargetIdentity, durable_model::*};

    pub const FRAME_LIMIT: usize = 768 * 1024;
    pub const PIPE_PREFIX: &str = r"\\.\pipe\Tweakloom-Recoverable-";
    #[derive(Clone, PartialEq, Eq, Serialize, Deserialize)]
    #[serde(deny_unknown_fields)]
    pub struct Identity {
        pub process_id: u32,
        #[serde(with = "birth_hex")]
        pub created: u64,
        pub instance_id: String,
        pub game_id: String,
        pub game_build: String,
        pub mode: String,
        pub adapter_id: String,
    }
    mod birth_hex {
        use serde::{Deserialize, Deserializer, Serializer};
        pub fn serialize<S: Serializer>(value: &u64, serializer: S) -> Result<S::Ok, S::Error> {
            serializer.serialize_str(&format!("{value:016x}"))
        }
        pub fn deserialize<'de, D: Deserializer<'de>>(deserializer: D) -> Result<u64, D::Error> {
            let text = String::deserialize(deserializer)?;
            if !super::hex(&text, 16) {
                return Err(serde::de::Error::custom("invalid birth"));
            }
            let value = u64::from_str_radix(&text, 16)
                .map_err(|_| serde::de::Error::custom("invalid birth"))?;
            if value == 0 {
                return Err(serde::de::Error::custom("invalid birth"));
            }
            Ok(value)
        }
    }
    impl Identity {
        pub fn public(&self) -> TargetIdentity {
            TargetIdentity {
                process_id: self.process_id,
                instance_id: self.instance_id.clone(),
                game_id: self.game_id.clone(),
                game_build: self.game_build.clone(),
                mode: self.mode.clone(),
                adapter_id: self.adapter_id.clone(),
            }
        }
        pub fn validate(&self) -> bool {
            self.process_id > 0
                && self.created > 0
                && hex(&self.instance_id, 64)
                && self.game_id == "fixture-broker"
                && self.game_build == "fixture-build-42"
                && self.mode == "single-player-offline"
                && self.adapter_id == "recoverable-owned-v1"
        }
    }
    #[derive(Clone, PartialEq, Eq, Serialize, Deserialize)]
    #[serde(deny_unknown_fields)]
    pub struct Endpoint {
        pub pipe_name: String,
        pub identity: Identity,
    }
    impl Endpoint {
        pub fn validate(&self) -> bool {
            self.identity.validate()
                && self
                    .pipe_name
                    .strip_prefix(PIPE_PREFIX)
                    .is_some_and(|value| hex(value, 64))
        }
    }
    pub fn hex(value: &str, size: usize) -> bool {
        value.len() == size
            && value
                .bytes()
                .all(|b| b.is_ascii_digit() || (b'a'..=b'f').contains(&b))
    }

    #[derive(Serialize, Deserialize)]
    #[serde(deny_unknown_fields)]
    pub struct Bootstrap {
        pub schema_version: u32,
        pub schemas: Vec<BindingSchema>,
        pub values: Vec<Observation>,
    }
    #[derive(Serialize, Deserialize)]
    #[serde(deny_unknown_fields)]
    pub struct Challenge {
        pub nonce: String,
        pub endpoint: Endpoint,
    }
    #[derive(Serialize, Deserialize)]
    #[serde(deny_unknown_fields)]
    pub struct Hello {
        pub nonce: String,
        pub expected: Identity,
    }
    #[derive(Serialize, Deserialize)]
    #[serde(deny_unknown_fields)]
    pub struct Request {
        pub request_id: u64,
        pub operation: Operation,
    }
    #[derive(Serialize, Deserialize)]
    #[serde(tag = "op", rename_all = "snake_case", deny_unknown_fields)]
    pub enum Operation {
        Reserve {
            session_id: String,
            owner: ProcessIdentity,
            schemas: Vec<BindingSchema>,
        },
        Grant {
            intent: GrantIntent,
        },
        ResolveOrCancelGrant {
            intent: GrantIntent,
        },
        Observe {
            session: SessionBinding,
            binding: String,
        },
        Inventory {
            session: SessionBinding,
        },
        Apply {
            session: SessionBinding,
            intent: MutationIntent,
        },
        ResolveOrCancel {
            session: SessionBinding,
            intent: MutationIntent,
        },
        BeginCleanup {
            session: SessionBinding,
        },
        Restore {
            session: SessionBinding,
            intent: MutationIntent,
        },
        Handoff {
            session: SessionBinding,
            intent: HandoffIntent,
        },
        QueryHandoff {
            session: SessionBinding,
            intent: HandoffIntent,
        },
        Release {
            session: SessionBinding,
            intent: ReleaseIntent,
        },
        QueryRelease {
            session: SessionBinding,
            intent: ReleaseIntent,
        },
    }
    #[derive(Serialize, Deserialize)]
    #[serde(tag = "kind", rename_all = "snake_case", deny_unknown_fields)]
    pub enum Reply {
        Reserved { intent: GrantIntent },
        Grant { receipt: GrantReceipt },
        Observation { value: Observation },
        Inventory { value: Inventory },
        Mutation { receipt: MutationReceipt },
        Clean {},
        Handoff { receipt: HandoffReceipt },
        HandoffQuery { receipt: Option<HandoffReceipt> },
        Release { receipt: ReleaseReceipt },
        ReleaseQuery { receipt: Option<ReleaseReceipt> },
        Error {},
    }
    #[derive(Serialize, Deserialize)]
    #[serde(deny_unknown_fields)]
    pub struct Response {
        pub request_id: u64,
        pub reply: Reply,
    }
    #[derive(Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
    #[serde(rename_all = "snake_case")]
    pub enum PausePoint {
        Grant,
        Apply,
        Restore,
        Handoff,
        Release,
    }
    #[derive(Serialize, Deserialize)]
    #[serde(deny_unknown_fields)]
    pub struct ControlRequest {
        pub request_id: u64,
        pub operation: Control,
    }
    #[derive(Serialize, Deserialize)]
    #[serde(tag = "op", rename_all = "snake_case", deny_unknown_fields)]
    pub enum Control {
        Inspect { binding: String },
        ExternalWrite { binding: String, value: ExactScalar },
        Unreadable { enabled: bool },
        Pause { point: Option<PausePoint> },
        Snapshot {},
        Retire {},
    }
    #[derive(Serialize, Deserialize)]
    #[serde(tag = "kind", rename_all = "snake_case", deny_unknown_fields)]
    pub enum ControlReply {
        Ready {
            endpoint: Endpoint,
        },
        Value {
            value: Observation,
        },
        Snapshot {
            paused: bool,
            values: Vec<Observation>,
        },
        Ok {},
        Error {},
    }
    #[derive(Serialize, Deserialize)]
    #[serde(deny_unknown_fields)]
    pub struct ControlResponse {
        pub request_id: u64,
        pub reply: ControlReply,
    }
}

#[cfg(windows)]
pub mod windows {
    use super::wire::*;
    use std::{
        io,
        mem::{size_of, zeroed},
        os::windows::io::{AsRawHandle, BorrowedHandle, FromRawHandle, OwnedHandle, RawHandle},
        ptr::{null, null_mut},
        sync::atomic::{AtomicBool, Ordering},
        thread,
        time::{Duration, Instant},
    };
    use tweakloom_trainer_host::durable_model::ProcessIdentity;
    use windows_sys::Win32::{
        Foundation::*,
        Security::{
            Cryptography::{BCRYPT_USE_SYSTEM_PREFERRED_RNG, BCryptGenRandom},
            *,
        },
        Storage::FileSystem::*,
        System::{Pipes::*, Threading::*},
    };

    pub fn invalid() -> io::Error {
        io::ErrorKind::InvalidData.into()
    }
    pub fn check(result: i32) -> io::Result<()> {
        if result != 0 {
            Ok(())
        } else {
            Err(io::Error::last_os_error())
        }
    }
    // Caller transfers a fresh, uniquely owned OS handle on success.
    unsafe fn own(handle: HANDLE) -> io::Result<OwnedHandle> {
        if handle.is_null() || handle == INVALID_HANDLE_VALUE {
            Err(io::Error::last_os_error())
        } else {
            Ok(unsafe { OwnedHandle::from_raw_handle(handle) })
        }
    }
    pub fn random_hex() -> io::Result<String> {
        let mut bytes = [0u8; 32];
        if unsafe {
            BCryptGenRandom(
                null_mut(),
                bytes.as_mut_ptr(),
                bytes.len() as u32,
                BCRYPT_USE_SYSTEM_PREFERRED_RNG,
            )
        } < 0
        {
            return Err(invalid());
        }
        Ok(bytes.iter().map(|byte| format!("{byte:02x}")).collect())
    }
    pub fn birth(handle: &impl AsRawHandle, pid: u32) -> io::Result<ProcessIdentity> {
        let (mut created, mut exited, mut kernel, mut user): (
            FILETIME,
            FILETIME,
            FILETIME,
            FILETIME,
        ) = unsafe { zeroed() };
        check(unsafe {
            GetProcessTimes(
                handle.as_raw_handle(),
                &mut created,
                &mut exited,
                &mut kernel,
                &mut user,
            )
        })?;
        let result = ProcessIdentity {
            pid,
            created: u64::from(created.dwLowDateTime) | (u64::from(created.dwHighDateTime) << 32),
        };
        result.validate().map_err(|_| invalid())?;
        Ok(result)
    }
    pub fn current_owner() -> io::Result<ProcessIdentity> {
        let current = unsafe { BorrowedHandle::borrow_raw(GetCurrentProcess()) };
        birth(&current, std::process::id())
    }
    pub fn hold_process(pid: u32) -> io::Result<(OwnedHandle, ProcessIdentity)> {
        let held = unsafe {
            own(OpenProcess(
                PROCESS_QUERY_LIMITED_INFORMATION | 0x0010_0000,
                0,
                pid,
            ))
        }?;
        if unsafe { WaitForSingleObject(held.as_raw_handle(), 0) } != WAIT_TIMEOUT {
            return Err(invalid());
        }
        let identity = birth(&held, pid)?;
        Ok((held, identity))
    }
    pub fn peer(
        pipe: &impl AsRawHandle,
        server: bool,
    ) -> io::Result<(OwnedHandle, ProcessIdentity)> {
        let mut pid = 0;
        check(unsafe {
            if server {
                GetNamedPipeClientProcessId(pipe.as_raw_handle(), &mut pid)
            } else {
                GetNamedPipeServerProcessId(pipe.as_raw_handle(), &mut pid)
            }
        })?;
        hold_process(pid)
    }
    /// # Safety
    /// `handle` must be a live borrowed OS handle for the duration of this call.
    /// The caller retains ownership of the original handle.
    pub unsafe fn duplicate(handle: RawHandle) -> io::Result<OwnedHandle> {
        let mut raw = null_mut();
        check(unsafe {
            DuplicateHandle(
                GetCurrentProcess(),
                handle,
                GetCurrentProcess(),
                &mut raw,
                0,
                0,
                DUPLICATE_SAME_ACCESS,
            )
        })?;
        unsafe { own(raw) }
    }

    /// Protected current-user-only DACL; backing allocations outlive creation.
    pub struct Security {
        _user: Vec<usize>,
        _acl: Vec<usize>,
        descriptor: SECURITY_DESCRIPTOR,
    }
    impl Security {
        pub fn new() -> io::Result<Self> {
            let mut token = null_mut();
            check(unsafe { OpenProcessToken(GetCurrentProcess(), TOKEN_QUERY, &mut token) })?;
            let token = unsafe { own(token) }?;
            let mut size = 0;
            unsafe {
                GetTokenInformation(token.as_raw_handle(), TokenUser, null_mut(), 0, &mut size);
            }
            if size < size_of::<TOKEN_USER>() as u32 || size > 4096 {
                return Err(invalid());
            }
            let mut user = vec![0usize; (size as usize).div_ceil(size_of::<usize>())];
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
            let size = unsafe { GetLengthSid(sid) } as usize;
            if size == 0 || size > 1024 {
                return Err(invalid());
            }
            let acl_size = size_of::<ACL>() + size_of::<ACCESS_ALLOWED_ACE>() - 4 + size;
            let mut acl = vec![0usize; acl_size.div_ceil(size_of::<usize>())];
            check(unsafe {
                InitializeAcl(acl.as_mut_ptr().cast(), acl_size as u32, ACL_REVISION)
            })?;
            check(unsafe {
                AddAccessAllowedAceEx(acl.as_mut_ptr().cast(), ACL_REVISION, 0, 0x001f_01ff, sid)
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
        pub fn attributes(&mut self) -> SECURITY_ATTRIBUTES {
            SECURITY_ATTRIBUTES {
                nLength: size_of::<SECURITY_ATTRIBUTES>() as u32,
                lpSecurityDescriptor: (&mut self.descriptor as *mut SECURITY_DESCRIPTOR).cast(),
                bInheritHandle: 0,
            }
        }
    }

    pub struct Pipe {
        pub held: OwnedHandle,
        buffer: Vec<u8>,
    }
    impl Pipe {
        pub fn pair() -> io::Result<(Self, Self)> {
            let name = format!("{PIPE_PREFIX}{}", random_hex()?);
            let server = Self::server(&name, true)?;
            let client = Self::connect(&name)?;
            if !server.accept()? {
                return Err(invalid());
            }
            Ok((server, client))
        }
        pub fn new(held: OwnedHandle) -> io::Result<Self> {
            let mode = PIPE_NOWAIT;
            check(unsafe { SetNamedPipeHandleState(held.as_raw_handle(), &mode, null(), null()) })?;
            Ok(Self {
                held,
                buffer: Vec::new(),
            })
        }
        pub fn connect(name: &str) -> io::Result<Self> {
            if !name.strip_prefix(PIPE_PREFIX).is_some_and(|v| hex(v, 64)) {
                return Err(invalid());
            }
            let name: Vec<u16> = name.encode_utf16().chain(Some(0)).collect();
            let deadline = Instant::now() + Duration::from_secs(3);
            loop {
                let raw = unsafe {
                    CreateFileW(
                        name.as_ptr(),
                        GENERIC_READ | GENERIC_WRITE,
                        0,
                        null(),
                        OPEN_EXISTING,
                        0,
                        null_mut(),
                    )
                };
                if raw != INVALID_HANDLE_VALUE {
                    return Self::new(unsafe { own(raw) }?);
                }
                if Instant::now() >= deadline {
                    return Err(io::ErrorKind::TimedOut.into());
                }
                thread::sleep(Duration::from_millis(2));
            }
        }
        pub fn server(name: &str, first: bool) -> io::Result<Self> {
            let name: Vec<u16> = name.encode_utf16().chain(Some(0)).collect();
            let mut security = Security::new()?;
            let raw = unsafe {
                CreateNamedPipeW(
                    name.as_ptr(),
                    PIPE_ACCESS_DUPLEX
                        | if first {
                            FILE_FLAG_FIRST_PIPE_INSTANCE
                        } else {
                            0
                        },
                    PIPE_TYPE_BYTE | PIPE_READMODE_BYTE | PIPE_NOWAIT | PIPE_REJECT_REMOTE_CLIENTS,
                    4,
                    64 * 1024,
                    64 * 1024,
                    0,
                    &security.attributes(),
                )
            };
            Self::new(unsafe { own(raw) }?)
        }
        pub fn accept(&self) -> io::Result<bool> {
            if unsafe { ConnectNamedPipe(self.held.as_raw_handle(), null_mut()) } != 0 {
                return Ok(true);
            }
            match unsafe { GetLastError() } {
                ERROR_PIPE_CONNECTED => Ok(true),
                ERROR_PIPE_LISTENING => Ok(false),
                ERROR_NO_DATA => Err(io::ErrorKind::UnexpectedEof.into()),
                _ => Err(io::Error::last_os_error()),
            }
        }
        pub fn poll_frame(&mut self) -> io::Result<Option<Vec<u8>>> {
            if let Some(index) = self.buffer.iter().position(|byte| *byte == b'\n') {
                let frame: Vec<u8> = self.buffer.drain(..=index).collect();
                return Ok(Some(frame));
            }
            let mut bytes = [0u8; 8192];
            let mut count = 0;
            if unsafe {
                ReadFile(
                    self.held.as_raw_handle(),
                    bytes.as_mut_ptr(),
                    bytes.len() as u32,
                    &mut count,
                    null_mut(),
                )
            } == 0
            {
                if unsafe { GetLastError() } == ERROR_NO_DATA {
                    return Ok(None);
                }
                return Err(io::Error::last_os_error());
            }
            if count == 0 {
                return Err(io::ErrorKind::UnexpectedEof.into());
            }
            if self.buffer.len() + count as usize > FRAME_LIMIT {
                return Err(invalid());
            }
            self.buffer.extend_from_slice(&bytes[..count as usize]);
            if let Some(index) = self.buffer.iter().position(|byte| *byte == b'\n') {
                Ok(Some(self.buffer.drain(..=index).collect()))
            } else {
                Ok(None)
            }
        }
        pub fn has_partial_frame(&self) -> bool {
            !self.buffer.is_empty()
        }
        pub fn read_frame(&mut self, stop: &AtomicBool) -> io::Result<Vec<u8>> {
            let deadline = Instant::now() + Duration::from_secs(3);
            while !stop.load(Ordering::SeqCst) && Instant::now() < deadline {
                if let Some(frame) = self.poll_frame()? {
                    return Ok(frame);
                }
                thread::sleep(Duration::from_millis(2));
            }
            Err(io::ErrorKind::TimedOut.into())
        }
        pub fn write<T: serde::Serialize>(&self, value: &T, stop: &AtomicBool) -> io::Result<()> {
            let mut bytes = serde_json::to_vec(value).map_err(|_| invalid())?;
            bytes.push(b'\n');
            if bytes.len() > FRAME_LIMIT {
                return Err(invalid());
            }
            let deadline = Instant::now() + Duration::from_secs(3);
            let mut offset = 0;
            while offset < bytes.len() && !stop.load(Ordering::SeqCst) && Instant::now() < deadline
            {
                let mut written = 0;
                check(unsafe {
                    WriteFile(
                        self.held.as_raw_handle(),
                        bytes[offset..].as_ptr(),
                        (bytes.len() - offset) as u32,
                        &mut written,
                        null_mut(),
                    )
                })?;
                offset += written as usize;
                if written == 0 {
                    thread::sleep(Duration::from_millis(2));
                }
            }
            if offset == bytes.len() {
                Ok(())
            } else {
                Err(io::ErrorKind::TimedOut.into())
            }
        }
    }
}

#[cfg(windows)]
mod client {
    use super::{windows::*, wire::*};
    use std::{
        io,
        os::windows::io::{AsRawHandle, OwnedHandle},
        process::{Child, Command, Stdio},
        sync::atomic::AtomicBool,
        thread,
        time::{Duration, Instant},
    };
    use tweakloom_trainer_host::{
        broker::{DurableTarget, Exchange, Target, TargetError, TargetIdentity, TargetState},
        durable_model::*,
        model::Scalar,
    };

    pub struct RecoverableAdapter {
        endpoint: Endpoint,
        pipe: Option<Pipe>,
        process: OwnedHandle,
        sequence: u64,
        pending_unread: bool,
    }
    impl RecoverableAdapter {
        pub fn connect(endpoint: &Endpoint) -> io::Result<Self> {
            if !endpoint.validate() {
                return Err(invalid());
            }
            let mut pipe = Pipe::connect(&endpoint.pipe_name)?;
            // Query and hold exact server birth BEFORE any reader can block.
            let (process, peer) = peer(&pipe.held, false)?;
            if peer.pid != endpoint.identity.process_id || peer.created != endpoint.identity.created
            {
                return Err(invalid());
            }
            let stop = AtomicBool::new(false);
            let challenge: Challenge =
                serde_json::from_slice(&pipe.read_frame(&stop)?).map_err(|_| invalid())?;
            if challenge.endpoint != *endpoint || !hex(&challenge.nonce, 64) {
                return Err(invalid());
            }
            pipe.write(
                &Hello {
                    nonce: challenge.nonce,
                    expected: endpoint.identity.clone(),
                },
                &stop,
            )?;
            Ok(Self {
                endpoint: endpoint.clone(),
                pipe: Some(pipe),
                process,
                sequence: 0,
                pending_unread: false,
            })
        }
        pub fn disconnect(&mut self) {
            self.pipe.take();
        }
        /// Test driver only: dispatch a complete typed frame, then deliberately
        /// abandon its response. A pending frame forbids any further dispatch.
        pub fn dispatch_without_reply_for_fixture(
            &mut self,
            expected: &TargetIdentity,
            operation: Operation,
        ) -> Result<(), TargetError> {
            self.verify(expected)?;
            if self.pending_unread || self.sequence >= 25_000 {
                return Err(TargetError::Unavailable);
            }
            self.pending_unread = true;
            self.sequence += 1;
            let result = self.pipe.as_ref().ok_or(TargetError::Unavailable)?.write(
                &Request {
                    request_id: self.sequence,
                    operation,
                },
                &AtomicBool::new(false),
            );
            if result.is_err() {
                self.disconnect();
                return Err(TargetError::Unavailable);
            }
            Ok(())
        }
        fn verify(&self, expected: &TargetIdentity) -> Result<(), TargetError> {
            if self.endpoint.identity.public() != *expected
                || unsafe {
                    windows_sys::Win32::System::Threading::WaitForSingleObject(
                        self.process.as_raw_handle(),
                        0,
                    )
                } != windows_sys::Win32::Foundation::WAIT_TIMEOUT
            {
                return Err(TargetError::Unavailable);
            }
            Ok(())
        }
        fn call(
            &mut self,
            expected: &TargetIdentity,
            operation: Operation,
        ) -> Result<Reply, TargetError> {
            self.verify(expected)?;
            if self.pending_unread || self.sequence >= 25_000 {
                return Err(TargetError::Unavailable);
            }
            self.sequence += 1;
            let pipe = self.pipe.as_mut().ok_or(TargetError::Unavailable)?;
            let stop = AtomicBool::new(false);
            let response = (|| -> io::Result<Response> {
                pipe.write(
                    &Request {
                        request_id: self.sequence,
                        operation,
                    },
                    &stop,
                )?;
                serde_json::from_slice(&pipe.read_frame(&stop)?).map_err(|_| invalid())
            })();
            match response {
                Ok(value) if value.request_id == self.sequence => Ok(value.reply),
                _ => {
                    self.disconnect();
                    Err(TargetError::Unavailable)
                }
            }
        }
    }
    impl Target for RecoverableAdapter {
        fn durable(&mut self) -> Option<&mut dyn DurableTarget> {
            Some(self)
        }
        fn state(&mut self, expected: &TargetIdentity) -> Result<TargetState, TargetError> {
            if self.endpoint.identity.public() != *expected {
                return Ok(TargetState::Changed);
            }
            match unsafe {
                windows_sys::Win32::System::Threading::WaitForSingleObject(
                    self.process.as_raw_handle(),
                    0,
                )
            } {
                windows_sys::Win32::Foundation::WAIT_OBJECT_0 => Ok(TargetState::Retired),
                windows_sys::Win32::Foundation::WAIT_TIMEOUT => Ok(TargetState::Bound),
                _ => Err(TargetError::Unavailable),
            }
        }
        fn read(&mut self, _: &TargetIdentity, _: &str) -> Result<Scalar, TargetError> {
            Err(TargetError::Unavailable)
        }
        fn compare_exchange(
            &mut self,
            _: &TargetIdentity,
            _: &str,
            _: &Scalar,
            _: &Scalar,
        ) -> Result<Exchange, TargetError> {
            Err(TargetError::Unavailable)
        }
    }
    impl DurableTarget for RecoverableAdapter {
        fn birth(&mut self, expected: &TargetIdentity) -> Result<ProcessIdentity, TargetError> {
            self.verify(expected)?;
            let actual = super::windows::birth(&self.process, expected.process_id)
                .map_err(|_| TargetError::Unavailable)?;
            if actual.pid != self.endpoint.identity.process_id
                || actual.created != self.endpoint.identity.created
            {
                return Err(TargetError::Unavailable);
            }
            self.verify(expected)?;
            Ok(actual)
        }
        fn reserve(
            &mut self,
            expected: &TargetIdentity,
            session_id: &str,
            owner: &ProcessIdentity,
            schemas: &[BindingSchema],
        ) -> Result<GrantIntent, TargetError> {
            let Reply::Reserved { intent } = self.call(
                expected,
                Operation::Reserve {
                    session_id: session_id.into(),
                    owner: owner.clone(),
                    schemas: schemas.to_vec(),
                },
            )?
            else {
                return Err(TargetError::Unavailable);
            };
            intent.validate().map_err(|_| TargetError::Unavailable)?;
            if intent.payload.binding.session_id != session_id
                || intent.payload.binding.target_instance != expected.instance_id
                || intent.payload.owner != *owner
                || intent.payload.schemas_sha256
                    != schemas_sha256(schemas).map_err(|_| TargetError::Unavailable)?
            {
                return Err(TargetError::Unavailable);
            }
            let mut ids: Vec<_> = schemas.iter().map(|s| s.id.as_str()).collect();
            ids.sort();
            let mut got: Vec<_> = intent.payload.bindings.iter().map(String::as_str).collect();
            got.sort();
            if ids != got {
                return Err(TargetError::Unavailable);
            }
            Ok(intent)
        }
        fn grant(
            &mut self,
            e: &TargetIdentity,
            i: &GrantIntent,
        ) -> Result<GrantReceipt, TargetError> {
            let Reply::Grant { receipt } = self.call(e, Operation::Grant { intent: i.clone() })?
            else {
                return Err(TargetError::Unavailable);
            };
            receipt
                .validate_for(i)
                .map_err(|_| TargetError::Unavailable)?;
            Ok(receipt)
        }
        fn resolve_or_cancel_grant(
            &mut self,
            e: &TargetIdentity,
            i: &GrantIntent,
        ) -> Result<GrantReceipt, TargetError> {
            let Reply::Grant { receipt } =
                self.call(e, Operation::ResolveOrCancelGrant { intent: i.clone() })?
            else {
                return Err(TargetError::Unavailable);
            };
            receipt
                .validate_for(i)
                .map_err(|_| TargetError::Unavailable)?;
            Ok(receipt)
        }
        fn observe(
            &mut self,
            e: &TargetIdentity,
            s: &SessionBinding,
            id: &str,
        ) -> Result<Observation, TargetError> {
            let Reply::Observation { value } = self.call(
                e,
                Operation::Observe {
                    session: s.clone(),
                    binding: id.into(),
                },
            )?
            else {
                return Err(TargetError::Unavailable);
            };
            value.validate().map_err(|_| TargetError::Unavailable)?;
            if value.binding != id {
                return Err(TargetError::Unavailable);
            }
            Ok(value)
        }
        fn apply(
            &mut self,
            e: &TargetIdentity,
            s: &SessionBinding,
            i: &MutationIntent,
        ) -> Result<MutationReceipt, TargetError> {
            let Reply::Mutation { receipt } = self.call(
                e,
                Operation::Apply {
                    session: s.clone(),
                    intent: i.clone(),
                },
            )?
            else {
                return Err(TargetError::Unavailable);
            };
            receipt
                .validate_for(i)
                .map_err(|_| TargetError::Unavailable)?;
            Ok(receipt)
        }
        fn resolve_or_cancel(
            &mut self,
            e: &TargetIdentity,
            s: &SessionBinding,
            i: &MutationIntent,
        ) -> Result<MutationReceipt, TargetError> {
            let Reply::Mutation { receipt } = self.call(
                e,
                Operation::ResolveOrCancel {
                    session: s.clone(),
                    intent: i.clone(),
                },
            )?
            else {
                return Err(TargetError::Unavailable);
            };
            receipt
                .validate_for(i)
                .map_err(|_| TargetError::Unavailable)?;
            Ok(receipt)
        }
        fn begin_cleanup(
            &mut self,
            e: &TargetIdentity,
            s: &SessionBinding,
        ) -> Result<(), TargetError> {
            match self.call(e, Operation::BeginCleanup { session: s.clone() })? {
                Reply::Clean {} => Ok(()),
                _ => Err(TargetError::Unavailable),
            }
        }
        fn restore(
            &mut self,
            e: &TargetIdentity,
            s: &SessionBinding,
            i: &MutationIntent,
        ) -> Result<MutationReceipt, TargetError> {
            let Reply::Mutation { receipt } = self.call(
                e,
                Operation::Restore {
                    session: s.clone(),
                    intent: i.clone(),
                },
            )?
            else {
                return Err(TargetError::Unavailable);
            };
            receipt
                .validate_for(i)
                .map_err(|_| TargetError::Unavailable)?;
            Ok(receipt)
        }
        fn inventory(
            &mut self,
            e: &TargetIdentity,
            s: &SessionBinding,
        ) -> Result<Inventory, TargetError> {
            let Reply::Inventory { value } =
                self.call(e, Operation::Inventory { session: s.clone() })?
            else {
                return Err(TargetError::Unavailable);
            };
            value.validate().map_err(|_| TargetError::Unavailable)?;
            if value.session_id != s.session_id || value.target_instance != s.target_instance {
                return Err(TargetError::Unavailable);
            }
            Ok(value)
        }
        fn handoff(
            &mut self,
            e: &TargetIdentity,
            s: &SessionBinding,
            i: &HandoffIntent,
        ) -> Result<HandoffReceipt, TargetError> {
            let Reply::Handoff { receipt } = self.call(
                e,
                Operation::Handoff {
                    session: s.clone(),
                    intent: i.clone(),
                },
            )?
            else {
                return Err(TargetError::Unavailable);
            };
            receipt
                .validate_for(i)
                .map_err(|_| TargetError::Unavailable)?;
            Ok(receipt)
        }
        fn query_handoff(
            &mut self,
            e: &TargetIdentity,
            s: &SessionBinding,
            i: &HandoffIntent,
        ) -> Result<Option<HandoffReceipt>, TargetError> {
            let Reply::HandoffQuery { receipt } = self.call(
                e,
                Operation::QueryHandoff {
                    session: s.clone(),
                    intent: i.clone(),
                },
            )?
            else {
                return Err(TargetError::Unavailable);
            };
            if let Some(r) = &receipt {
                r.validate_for(i).map_err(|_| TargetError::Unavailable)?;
            }
            Ok(receipt)
        }
        fn release(
            &mut self,
            e: &TargetIdentity,
            s: &SessionBinding,
            i: &ReleaseIntent,
        ) -> Result<ReleaseReceipt, TargetError> {
            let Reply::Release { receipt } = self.call(
                e,
                Operation::Release {
                    session: s.clone(),
                    intent: i.clone(),
                },
            )?
            else {
                return Err(TargetError::Unavailable);
            };
            receipt
                .validate_for(i)
                .map_err(|_| TargetError::Unavailable)?;
            Ok(receipt)
        }
        fn query_release(
            &mut self,
            e: &TargetIdentity,
            s: &SessionBinding,
            i: &ReleaseIntent,
        ) -> Result<Option<ReleaseReceipt>, TargetError> {
            let Reply::ReleaseQuery { receipt } = self.call(
                e,
                Operation::QueryRelease {
                    session: s.clone(),
                    intent: i.clone(),
                },
            )?
            else {
                return Err(TargetError::Unavailable);
            };
            if let Some(r) = &receipt {
                r.validate_for(i).map_err(|_| TargetError::Unavailable)?;
            }
            Ok(receipt)
        }
    }

    pub struct OwnedTarget {
        child: Child,
        input: Option<Pipe>,
        output: Option<Pipe>,
        endpoint: Option<Endpoint>,
        schemas: Vec<BindingSchema>,
        sequence: u64,
        retired: bool,
    }
    impl OwnedTarget {
        pub fn spawn(
            executable: &str,
            schemas: Vec<BindingSchema>,
            values: Vec<Observation>,
        ) -> io::Result<Self> {
            // Rust's anonymous pipe ends lack the mode-setting rights needed
            // for bounded polling. Give the fixture private duplex named-pipe
            // ends, with the same explicit current-user-only security policy.
            let (input, input_child) = Pipe::pair()?;
            let (output, output_child) = Pipe::pair()?;
            let child = Command::new(executable)
                .stdin(Stdio::from(std::fs::File::from(input_child.held)))
                .stdout(Stdio::from(std::fs::File::from(output_child.held)))
                .stderr(Stdio::null())
                .spawn()?;
            // Install the Child owner immediately, before any fallible setup.
            let mut owner = Self {
                child,
                input: Some(input),
                output: Some(output),
                endpoint: None,
                schemas,
                sequence: 0,
                retired: false,
            };
            owner.write(&Bootstrap {
                schema_version: 1,
                schemas: owner.schemas.clone(),
                values,
            })?;
            let response: ControlResponse =
                serde_json::from_slice(&owner.read()?).map_err(|_| invalid())?;
            let ControlReply::Ready { endpoint } = response.reply else {
                return Err(invalid());
            };
            if response.request_id != 0
                || !endpoint.validate()
                || endpoint.identity.process_id != owner.child.id()
            {
                return Err(invalid());
            }
            owner.endpoint = Some(endpoint);
            Ok(owner)
        }
        fn write<T: serde::Serialize>(&mut self, value: &T) -> io::Result<()> {
            self.input
                .as_ref()
                .ok_or_else(invalid)?
                .write(value, &AtomicBool::new(false))
        }
        fn read(&mut self) -> io::Result<Vec<u8>> {
            self.output
                .as_mut()
                .ok_or_else(invalid)?
                .read_frame(&AtomicBool::new(false))
        }
        pub fn endpoint(&self) -> &Endpoint {
            self.endpoint.as_ref().expect("owned target ready")
        }
        pub fn schemas(&self) -> &[BindingSchema] {
            &self.schemas
        }
        pub fn is_alive(&mut self) -> io::Result<bool> {
            Ok(self.child.try_wait()?.is_none())
        }
        pub fn control(&mut self, operation: Control) -> io::Result<ControlReply> {
            self.sequence += 1;
            self.write(&ControlRequest {
                request_id: self.sequence,
                operation,
            })?;
            let value: ControlResponse =
                serde_json::from_slice(&self.read()?).map_err(|_| invalid())?;
            if value.request_id != self.sequence {
                return Err(invalid());
            }
            Ok(value.reply)
        }
        pub fn inspect(&mut self, binding: &str) -> io::Result<Observation> {
            match self.control(Control::Inspect {
                binding: binding.into(),
            })? {
                ControlReply::Value { value } => Ok(value),
                _ => Err(invalid()),
            }
        }
        pub fn external_write(
            &mut self,
            binding: &str,
            value: ExactScalar,
        ) -> io::Result<Observation> {
            match self.control(Control::ExternalWrite {
                binding: binding.into(),
                value,
            })? {
                ControlReply::Value { value } => Ok(value),
                _ => Err(invalid()),
            }
        }
        pub fn pause(&mut self, point: Option<PausePoint>) -> io::Result<()> {
            match self.control(Control::Pause { point })? {
                ControlReply::Ok {} => Ok(()),
                _ => Err(invalid()),
            }
        }
        pub fn wait_paused(&mut self) -> io::Result<Vec<Observation>> {
            let deadline = Instant::now() + Duration::from_secs(3);
            while Instant::now() < deadline {
                if let ControlReply::Snapshot {
                    paused: true,
                    values,
                } = self.control(Control::Snapshot {})?
                {
                    return Ok(values);
                }
                thread::sleep(Duration::from_millis(2));
            }
            Err(io::ErrorKind::TimedOut.into())
        }
        pub fn retire(&mut self) -> io::Result<()> {
            if self.retired {
                return Ok(());
            }
            let graceful = self.child.try_wait()?.is_some()
                || matches!(self.control(Control::Retire {}), Ok(ControlReply::Ok {}));
            self.input.take();
            let until = Instant::now() + Duration::from_secs(3);
            let status = loop {
                if let Some(status) = self.child.try_wait()? {
                    break status;
                }
                if Instant::now() >= until {
                    let _ = self.child.kill();
                    return Err(io::ErrorKind::TimedOut.into());
                }
                thread::sleep(Duration::from_millis(2));
            };
            self.output.take();
            self.retired = true;
            if graceful && status.success() {
                Ok(())
            } else {
                Err(invalid())
            }
        }
    }
    impl Drop for OwnedTarget {
        fn drop(&mut self) {
            if !self.retired && self.retire().is_err() {
                let _ = self.child.kill();
                let deadline = Instant::now() + Duration::from_secs(3);
                while Instant::now() < deadline {
                    if self.child.try_wait().is_ok_and(|value| value.is_some()) {
                        break;
                    }
                    thread::sleep(Duration::from_millis(2));
                }
            }
        }
    }
}

#[cfg(windows)]
pub use client::{OwnedTarget, RecoverableAdapter};
#[cfg(windows)]
pub use windows::current_owner;
