//! Native storage-only custody. Never interprets trainer cleanup as owner retirement.
#[cfg(windows)]
pub(crate) mod windows {
    use std::{
        mem::{size_of, zeroed},
        os::windows::io::{AsRawHandle, FromRawHandle, OwnedHandle},
        path::Path,
        ptr::{null, null_mut},
    };

    use serde::{Deserialize, Serialize};
    use windows_sys::Win32::{
        Foundation::{
            ERROR_NO_MORE_FILES, FILETIME, GetLastError, INVALID_HANDLE_VALUE, LocalFree,
            WAIT_OBJECT_0, WAIT_TIMEOUT,
        },
        Security::Cryptography::{
            BCRYPT_USE_SYSTEM_PREFERRED_RNG, BCryptGenRandom, CRYPT_INTEGER_BLOB,
            CRYPTPROTECT_UI_FORBIDDEN, CryptProtectData, CryptUnprotectData,
        },
        System::{
            Console::{GetStdHandle, STD_INPUT_HANDLE},
            Diagnostics::ToolHelp::{
                CreateToolhelp32Snapshot, PROCESSENTRY32W, Process32FirstW, Process32NextW,
                TH32CS_SNAPPROCESS,
            },
            Pipes::GetNamedPipeServerProcessId,
            Threading::{
                GetProcessTimes, OpenProcess, PROCESS_QUERY_LIMITED_INFORMATION,
                PROCESS_SYNCHRONIZE, WaitForSingleObject,
            },
        },
    };

    use crate::profile_custody::{
        CustodyError,
        windows::{Active, Gate, Identity},
    };

    const ACTIVE: &str = "runtime-custody.active";
    const PENDING: &str = "runtime-custody.storage-pending";
    const ENTROPY: &[u8] = b"Tweakloom/native-storage-custody/v1/current-user";

    pub(crate) mod durable {
        include!("durable_storage.rs");
    }

    use crate::profile_custodian::Purpose;

    #[derive(Deserialize, Serialize, PartialEq, Eq)]
    #[serde(deny_unknown_fields)]
    struct OwnerIdentity {
        pid: u32,
        created: u64,
    }

    pub(crate) struct Owner {
        handle: OwnedHandle,
        identity: OwnerIdentity,
    }

    // Minted only by this module's authenticated recovery loader. There is no
    // public record/PID/Job constructor; Lua still verifies the actual OS state.
    pub(crate) struct AuthenticatedLuaRecovery {
        containment: crate::windows_lua_job::LuaContainment,
        birth: Option<crate::windows_lua_job::LuaBirth>,
        custodian: crate::windows_lua_job::LuaBirth,
    }
    impl AuthenticatedLuaRecovery {
        pub(crate) fn containment(&self) -> &crate::windows_lua_job::LuaContainment {
            &self.containment
        }
        pub(crate) fn birth(&self) -> Option<&crate::windows_lua_job::LuaBirth> {
            self.birth.as_ref()
        }
        pub(crate) fn owner(&self) -> &crate::windows_lua_job::LuaBirth {
            &self.custodian
        }
    }

    fn require(condition: bool) -> Result<(), CustodyError> {
        if condition {
            Ok(())
        } else {
            Err(CustodyError::Unavailable)
        }
    }
    fn unavailable<T>(_: T) -> CustodyError {
        CustodyError::Unavailable
    }

    fn creation(handle: &OwnedHandle) -> Result<u64, CustodyError> {
        let (mut created, mut exit, mut kernel, mut user): (
            FILETIME,
            FILETIME,
            FILETIME,
            FILETIME,
        ) = unsafe { zeroed() };
        require(
            unsafe {
                GetProcessTimes(
                    handle.as_raw_handle(),
                    &mut created,
                    &mut exit,
                    &mut kernel,
                    &mut user,
                )
            } != 0,
        )?;
        let value = (u64::from(created.dwHighDateTime) << 32) | u64::from(created.dwLowDateTime);
        require(value > 0)?;
        Ok(value)
    }

    fn open_process(pid: u32) -> Option<OwnedHandle> {
        let handle = unsafe {
            OpenProcess(
                PROCESS_QUERY_LIMITED_INFORMATION | PROCESS_SYNCHRONIZE,
                0,
                pid,
            )
        };
        if handle.is_null() || handle == INVALID_HANDLE_VALUE {
            None
        } else {
            Some(unsafe { OwnedHandle::from_raw_handle(handle) })
        }
    }

    impl Owner {
        pub(crate) fn peer() -> Result<Self, CustodyError> {
            let pipe = unsafe { GetStdHandle(STD_INPUT_HANDLE) };
            require(!pipe.is_null() && pipe != INVALID_HANDLE_VALUE)?;
            let mut pid = 0;
            require(unsafe { GetNamedPipeServerProcessId(pipe, &mut pid) } != 0 && pid > 0)?;
            let handle = open_process(pid).ok_or(CustodyError::Unavailable)?;
            let created = creation(&handle)?;
            let owner = Self {
                handle,
                identity: OwnerIdentity { pid, created },
            };
            owner.live()?;
            Ok(owner)
        }

        pub(crate) fn live(&self) -> Result<(), CustodyError> {
            require(
                unsafe { WaitForSingleObject(self.handle.as_raw_handle(), 0) } == WAIT_TIMEOUT,
            )?;
            require(creation(&self.handle)? == self.identity.created)
        }
    }

    pub(crate) fn challenge() -> Result<String, CustodyError> {
        let mut bytes = [0_u8; 16];
        require(
            unsafe {
                BCryptGenRandom(
                    null_mut(),
                    bytes.as_mut_ptr(),
                    bytes.len() as u32,
                    BCRYPT_USE_SYSTEM_PREFERRED_RNG,
                )
            } >= 0,
        )?;
        Ok(bytes.iter().map(|byte| format!("{byte:02x}")).collect())
    }

    fn absent_process(pid: u32) -> Result<bool, CustodyError> {
        let raw = unsafe { CreateToolhelp32Snapshot(TH32CS_SNAPPROCESS, 0) };
        require(!raw.is_null() && raw != INVALID_HANDLE_VALUE)?;
        let snapshot = unsafe { OwnedHandle::from_raw_handle(raw) };
        let mut entry: PROCESSENTRY32W = unsafe { zeroed() };
        entry.dwSize = size_of::<PROCESSENTRY32W>() as u32;
        let mut ok = unsafe { Process32FirstW(snapshot.as_raw_handle(), &mut entry) };
        let mut found = false;
        while ok != 0 {
            found |= entry.th32ProcessID == pid;
            ok = unsafe { Process32NextW(snapshot.as_raw_handle(), &mut entry) };
        }
        require(unsafe { GetLastError() } == ERROR_NO_MORE_FILES)?;
        Ok(!found)
    }

    fn retired(owner: &OwnerIdentity) -> Result<bool, CustodyError> {
        require(owner.pid > 0 && owner.created > 0)?;
        let Some(handle) = open_process(owner.pid) else {
            return absent_process(owner.pid);
        };
        if creation(&handle)? != owner.created {
            return Ok(true);
        }
        match unsafe { WaitForSingleObject(handle.as_raw_handle(), 0) } {
            WAIT_OBJECT_0 => Ok(true),
            WAIT_TIMEOUT => Ok(false),
            _ => Err(CustodyError::Unavailable),
        }
    }

    struct Allocated(CRYPT_INTEGER_BLOB);
    impl Drop for Allocated {
        fn drop(&mut self) {
            if !self.0.pbData.is_null() {
                unsafe {
                    LocalFree(self.0.pbData.cast());
                }
            }
        }
    }
    fn protect(bytes: &[u8], encrypt: bool) -> Result<Vec<u8>, CustodyError> {
        protect_with(bytes, encrypt, ENTROPY)
    }

    fn protect_with(
        bytes: &[u8],
        encrypt: bool,
        entropy_bytes: &[u8],
    ) -> Result<Vec<u8>, CustodyError> {
        protect_bounded(bytes, encrypt, entropy_bytes, 4096, 8192)
    }

    fn protect_bounded(
        bytes: &[u8],
        encrypt: bool,
        entropy_bytes: &[u8],
        plaintext_limit: usize,
        ciphertext_limit: usize,
    ) -> Result<Vec<u8>, CustodyError> {
        require(
            !bytes.is_empty()
                && bytes.len()
                    <= if encrypt {
                        plaintext_limit
                    } else {
                        ciphertext_limit
                    },
        )?;
        let input = CRYPT_INTEGER_BLOB {
            cbData: bytes.len() as u32,
            pbData: bytes.as_ptr().cast_mut(),
        };
        let entropy = CRYPT_INTEGER_BLOB {
            cbData: entropy_bytes.len() as u32,
            pbData: entropy_bytes.as_ptr().cast_mut(),
        };
        let mut output = Allocated(unsafe { zeroed() });
        let result = unsafe {
            if encrypt {
                CryptProtectData(
                    &input,
                    null(),
                    &entropy,
                    null(),
                    null(),
                    CRYPTPROTECT_UI_FORBIDDEN,
                    &mut output.0,
                )
            } else {
                CryptUnprotectData(
                    &input,
                    null_mut(),
                    &entropy,
                    null(),
                    null(),
                    CRYPTPROTECT_UI_FORBIDDEN,
                    &mut output.0,
                )
            }
        };
        require(
            result != 0
                && !output.0.pbData.is_null()
                && output.0.cbData > 0
                && output.0.cbData as usize
                    <= if encrypt {
                        ciphertext_limit
                    } else {
                        plaintext_limit
                    },
        )?;
        Ok(
            unsafe { std::slice::from_raw_parts(output.0.pbData, output.0.cbData as usize) }
                .to_vec(),
        )
    }

    #[derive(Deserialize, Serialize)]
    #[serde(deny_unknown_fields)]
    struct Record {
        schema_version: u32,
        kind: String,
        purpose: Purpose,
        session_id: String,
        profile: Identity,
        owner: OwnerIdentity,
    }

    fn reserve_gate(profile: &Path, owner: &Owner) -> Result<Gate, CustodyError> {
        owner.live()?;
        let gate = Gate::acquire_storage(profile)?;
        let identity = gate.profile_identity()?;
        let pending = gate.load_storage(PENDING)?;
        if let Some(active) = gate.load_storage(ACTIVE)? {
            // No uncertain partial name is discarded beside a published lease.
            if pending.is_some() {
                return Err(CustodyError::Unresolved);
            }
            let checked = (|| {
                let plain = protect(gate.storage_bytes(&active), false)?;
                let record: Record = serde_json::from_slice(&plain).map_err(unavailable)?;
                require(
                    record.schema_version == 1
                        && record.kind == "storage"
                        && record.profile == identity
                        && record.purpose == Purpose::Mutation
                        && crate::profile_custodian::valid_hex(&record.session_id, 32),
                )?;
                require(retired(&record.owner)?)
            })();
            if checked.is_err() {
                return Err(CustodyError::Unresolved);
            }
            gate.delete_storage(ACTIVE, active)?;
        }
        // A pending entry never authorized Node I/O and has no runtime meaning.
        if let Some(pending) = pending {
            gate.delete_storage(PENDING, pending)?;
        }
        owner.live()?;
        Ok(gate)
    }

    // The managed owner receives the same held Gate plus the actual captured
    // pipe peer identity. No caller PID or release assertion enters this path.
    pub(crate) fn reserve_runtime_gate(
        profile: &Path,
        owner: &Owner,
    ) -> Result<(std::sync::Arc<Gate>, crate::durable_model::ProcessIdentity), CustodyError> {
        let gate = reserve_gate(profile, owner)?;
        owner.live()?;
        Ok((
            std::sync::Arc::new(gate),
            crate::durable_model::ProcessIdentity {
                pid: owner.identity.pid,
                created: owner.identity.created,
            },
        ))
    }

    // Declaration order retains the OS lock and namespace pins until record close.
    pub(crate) struct Lease {
        active: Option<Active>,
        gate: Gate,
        completed: bool,
    }
    impl Lease {
        pub(crate) fn acquire(
            profile: &Path,
            purpose: Purpose,
            session_id: &str,
            owner: &Owner,
        ) -> Result<Self, CustodyError> {
            owner.live()?;
            require(crate::profile_custodian::valid_hex(session_id, 32))?;
            let gate = reserve_gate(profile, owner)?;
            let identity = gate.profile_identity()?;
            let active = if purpose == Purpose::Read {
                None
            } else {
                let record = Record {
                    schema_version: 1,
                    kind: "storage".to_owned(),
                    purpose,
                    session_id: session_id.to_owned(),
                    profile: identity,
                    owner: OwnerIdentity {
                        pid: owner.identity.pid,
                        created: owner.identity.created,
                    },
                };
                let plain = serde_json::to_vec(&record).map_err(unavailable)?;
                Some(gate.publish_storage(protect(&plain, true)?)?)
            };
            owner.live()?;
            Ok(Self {
                active,
                gate,
                completed: false,
            })
        }

        pub(crate) fn complete(&mut self) -> Result<(), CustodyError> {
            require(!self.completed)?;
            self.gate.verify()?;
            require(self.gate.load_storage(PENDING)?.is_none())?;
            if let Some(active) = self.active.take() {
                self.gate.delete_storage(ACTIVE, active)?;
            } else {
                require(self.gate.load_storage(ACTIVE)?.is_none())?;
            }
            require(self.gate.load_storage(PENDING)?.is_none())?;
            self.completed = true;
            Ok(())
        }
    }

    const RUNTIME_ENTROPY: &[u8] = b"Tweakloom/runtime-custodian/v1/current-user";
    const RUNTIME_PENDING: &str = "runtime-custody.runtime-pending";

    pub(crate) struct RuntimeActivation {
        pub(crate) session_id: String,
        pub(crate) release_id: String,
        pub(crate) source_sha256: String,
        pub(crate) program_sha256: String,
        pub(crate) worker_sha256: String,
        pub(crate) context: crate::broker::SessionContext,
        pub(crate) target: crate::broker::TargetIdentity,
    }

    enum RuntimeState {
        Reserved,
        Attempted,
        Active(Active),
        Completed,
    }

    // Same held gate from read reservation through internal joint completion.
    // Dropping an active/uncertain lease deliberately leaves its durable record.
    pub(crate) struct RuntimeLease {
        state: RuntimeState,
        gate: Gate,
        session_id: String,
        release_id: String,
        peer: OwnerIdentity,
    }
    impl std::fmt::Debug for RuntimeLease {
        fn fmt(&self, output: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
            output.write_str("RuntimeLease { .. }")
        }
    }
    impl RuntimeLease {
        pub(crate) fn reserve(
            profile: &Path,
            session_id: &str,
            release_id: &str,
            owner: &Owner,
        ) -> Result<Self, CustodyError> {
            require(crate::profile_custodian::valid_hex(session_id, 32))?;
            require(crate::profile_custodian::valid_hex(release_id, 32))?;
            Ok(Self {
                state: RuntimeState::Reserved,
                gate: reserve_gate(profile, owner)?,
                session_id: session_id.to_owned(),
                release_id: release_id.to_owned(),
                peer: OwnerIdentity {
                    pid: owner.identity.pid,
                    created: owner.identity.created,
                },
            })
        }

        pub(crate) fn activate(&mut self, binding: RuntimeActivation) -> Result<(), CustodyError> {
            use crate::{model::valid_id, profile_custodian::valid_hex};
            require(matches!(self.state, RuntimeState::Reserved))?;
            require(
                binding.session_id == self.session_id && binding.release_id == self.release_id,
            )?;
            require(
                valid_hex(&binding.source_sha256, 64)
                    && valid_hex(&binding.program_sha256, 64)
                    && valid_hex(&binding.worker_sha256, 64),
            )?;
            let context = &binding.context;
            let target = &binding.target;
            require(valid_hex(&context.subject_id, 32) && valid_hex(&context.deployment_id, 64))?;
            require(
                (2..=63).contains(&context.game_id.len())
                    && context.game_id.as_bytes()[0].is_ascii_lowercase()
                    && context.game_id.bytes().all(|byte| {
                        byte.is_ascii_lowercase() || byte.is_ascii_digit() || byte == b'-'
                    })
                    && !context.game_build.is_empty()
                    && context.game_build.len() <= 512
                    && context.game_build.chars().count() <= 128
                    && context.game_build.trim() == context.game_build
                    && !context.game_build.chars().any(char::is_control),
            )?;
            require(
                !context.permitted_modes.is_empty()
                    && context.permitted_modes.len() <= 16
                    && context.permitted_modes.iter().all(|mode| valid_id(mode)),
            )?;
            require(
                context
                    .permitted_modes
                    .iter()
                    .collect::<std::collections::BTreeSet<_>>()
                    .len()
                    == context.permitted_modes.len(),
            )?;
            require(
                target.process_id > 0
                    && valid_hex(&target.instance_id, 64)
                    && valid_id(&target.adapter_id)
                    && valid_id(&target.mode)
                    && context.permitted_modes.contains(&target.mode)
                    && target.game_id == context.game_id
                    && target.game_build == context.game_build,
            )?;
            let profile = self.gate.profile_identity()?;
            let record = serde_json::json!({
                "schema_version":2,"kind":"runtime-owner","session_id":binding.session_id,
                "release_id":binding.release_id,"source_sha256":binding.source_sha256,
                "program_sha256":binding.program_sha256,"worker_sha256":binding.worker_sha256,
                "profile":profile,"owner":{"pid":self.peer.pid,"created":self.peer.created},
                "context":{"game_id":context.game_id,"game_build":context.game_build,"permitted_modes":context.permitted_modes,"subject_id":context.subject_id,"deployment_id":context.deployment_id},
                "target":{"process_id":target.process_id,"instance_id":target.instance_id,"game_id":target.game_id,"game_build":target.game_build,"mode":target.mode,"adapter_id":target.adapter_id}
            });
            let plain = serde_json::to_vec(&record).map_err(unavailable)?;
            let encrypted = protect_with(&plain, true, RUNTIME_ENTROPY)?;
            // Consume before any publication I/O. An uncertain write can never
            // turn into Reserved completion merely because no Lua was started.
            self.state = RuntimeState::Attempted;
            self.state = RuntimeState::Active(self.gate.publish_runtime(encrypted)?);
            Ok(())
        }

        pub(crate) fn complete(
            &mut self,
            proof: &crate::runtime_owner::RuntimeCleanup,
        ) -> Result<(), CustodyError> {
            require(proof.session_id() == self.session_id)?;
            self.gate.verify()?;
            require(self.gate.load_storage(PENDING)?.is_none())?;
            require(self.gate.load_storage(RUNTIME_PENDING)?.is_none())?;
            match &self.state {
                RuntimeState::Reserved => require(self.gate.load_storage(ACTIVE)?.is_none())?,
                RuntimeState::Active(active) => self.gate.verify_storage(ACTIVE, active)?,
                RuntimeState::Attempted | RuntimeState::Completed => {
                    return Err(CustodyError::Unresolved);
                }
            }
            let previous = std::mem::replace(&mut self.state, RuntimeState::Attempted);
            if let RuntimeState::Active(active) = previous {
                self.gate.delete_storage(ACTIVE, active)?;
            }
            require(
                self.gate.load_storage(ACTIVE)?.is_none()
                    && self.gate.load_storage(PENDING)?.is_none()
                    && self.gate.load_storage(RUNTIME_PENDING)?.is_none(),
            )?;
            self.state = RuntimeState::Completed;
            Ok(())
        }
    }

    #[cfg(test)]
    mod tests {
        use super::*;

        include!("../tests/fixtures/setup-admission-tests.rs");

        struct RuntimeProfile(std::path::PathBuf);
        impl RuntimeProfile {
            fn new() -> Self {
                let root = std::fs::canonicalize(
                    Path::new(env!("CARGO_MANIFEST_DIR")).join("../../.workbench"),
                )
                .unwrap();
                let path = root.join(format!(
                    "runtime-record-test-{}-{}",
                    std::process::id(),
                    challenge().unwrap()
                ));
                std::fs::create_dir(&path).unwrap();
                // canonicalize returns a verbatim Win32 path; the public gate
                // intentionally accepts only ordinary absolute drive paths.
                Self(std::path::PathBuf::from(
                    path.to_str().unwrap().strip_prefix(r"\\?\").unwrap(),
                ))
            }
        }
        impl Drop for RuntimeProfile {
            fn drop(&mut self) {
                let root = std::fs::canonicalize(
                    Path::new(env!("CARGO_MANIFEST_DIR")).join("../../.workbench"),
                )
                .unwrap();
                let path = std::fs::canonicalize(&self.0).unwrap();
                assert_eq!(path.parent(), Some(root.as_path()));
                assert!(
                    path.file_name()
                        .unwrap()
                        .to_str()
                        .unwrap()
                        .starts_with("runtime-record-test-")
                );
                std::fs::remove_dir_all(path).unwrap();
            }
        }
        fn current_owner() -> Owner {
            let pid = std::process::id();
            let handle = open_process(pid).unwrap();
            let created = creation(&handle).unwrap();
            Owner {
                handle,
                identity: OwnerIdentity { pid, created },
            }
        }

        fn activation() -> RuntimeActivation {
            RuntimeActivation {
                session_id: "a".repeat(32),
                release_id: "b".repeat(32),
                source_sha256: "c".repeat(64),
                program_sha256: "d".repeat(64),
                worker_sha256: "e".repeat(64),
                context: crate::broker::SessionContext {
                    game_id: "fictional-record".into(),
                    game_build: "record-42".into(),
                    permitted_modes: vec!["offline".into()],
                    subject_id: "f".repeat(32),
                    deployment_id: "0".repeat(64),
                },
                target: crate::broker::TargetIdentity {
                    process_id: 42,
                    instance_id: "1".repeat(64),
                    game_id: "fictional-record".into(),
                    game_build: "record-42".into(),
                    mode: "offline".into(),
                    adapter_id: "record-fixture".into(),
                },
            }
        }

        #[test]
        fn runtime_reservation_keeps_shared_gate_without_publishing_active_record() {
            let profile = RuntimeProfile::new();
            let owner = current_owner();
            let lease = RuntimeLease::reserve(&profile.0, &"a".repeat(32), &"b".repeat(32), &owner)
                .unwrap();
            assert!(
                !profile.0.join(ACTIVE).exists(),
                "a clean read reservation must not publish the old storage runtime record"
            );
            assert!(matches!(
                Lease::acquire(&profile.0, Purpose::Read, &"b".repeat(32), &owner),
                Err(CustodyError::Busy)
            ));
            drop(lease);
            assert!(Lease::acquire(&profile.0, Purpose::Read, &"c".repeat(32), &owner).is_ok());
        }

        #[test]
        fn runtime_activation_is_distinct_sealed_and_bound_and_never_ordinary_recovered() {
            let profile = RuntimeProfile::new();
            let owner = current_owner();
            let mut lease =
                RuntimeLease::reserve(&profile.0, &"a".repeat(32), &"b".repeat(32), &owner)
                    .unwrap();
            lease.activate(activation()).unwrap();
            let encrypted = std::fs::read(profile.0.join(ACTIVE)).unwrap();
            assert!(
                protect(&encrypted, false).is_err(),
                "ordinary storage entropy must not authenticate runtime records"
            );
            let plain = protect_with(&encrypted, false, RUNTIME_ENTROPY).unwrap();
            let value: serde_json::Value = serde_json::from_slice(&plain).unwrap();
            assert_eq!(value["schema_version"], 2);
            assert_eq!(value["kind"], "runtime-owner");
            assert_eq!(value["session_id"], "a".repeat(32));
            assert_eq!(value["release_id"], "b".repeat(32));
            assert_eq!(value["source_sha256"], "c".repeat(64));
            assert_eq!(value["program_sha256"], "d".repeat(64));
            assert_eq!(value["worker_sha256"], "e".repeat(64));
            assert_eq!(value["context"]["subject_id"], "f".repeat(32));
            assert_eq!(value["target"]["instance_id"], "1".repeat(64));
            assert_eq!(value["owner"]["pid"], std::process::id());
            assert!(value["profile"].is_object());
            assert!(lease.activate(activation()).is_err());
            assert_eq!(std::fs::read(profile.0.join(ACTIVE)).unwrap(), encrypted);
            drop(lease);
            assert!(matches!(
                RuntimeLease::reserve(&profile.0, &"2".repeat(32), &"b".repeat(32), &owner),
                Err(CustodyError::Unresolved)
            ));
            assert!(matches!(
                Lease::acquire(&profile.0, Purpose::Read, &"3".repeat(32), &owner),
                Err(CustodyError::Unresolved)
            ));
            assert_eq!(std::fs::read(profile.0.join(ACTIVE)).unwrap(), encrypted);
        }

        #[test]
        fn runtime_activation_validation_cannot_rebind_the_reserved_session_release_or_context() {
            let profile = RuntimeProfile::new();
            let owner = current_owner();
            let mut lease =
                RuntimeLease::reserve(&profile.0, &"a".repeat(32), &"b".repeat(32), &owner)
                    .unwrap();
            for field in [
                "session",
                "release",
                "source",
                "target",
                "mode",
                "duplicate-mode",
            ] {
                let mut binding = activation();
                match field {
                    "session" => binding.session_id = "0".repeat(32),
                    "release" => binding.release_id = "0".repeat(32),
                    "source" => binding.source_sha256 = "not-a-hash".into(),
                    "target" => binding.target.game_build = "other-build".into(),
                    "mode" => binding.target.mode = "public".into(),
                    _ => binding.context.permitted_modes.push("offline".into()),
                }
                assert!(lease.activate(binding).is_err());
                assert!(!profile.0.join(ACTIVE).exists());
            }
            lease.activate(activation()).unwrap();
        }

        #[test]
        fn runtime_record_preserves_existing_unicode_build_and_game_id_contract() {
            for (game_id, game_build) in [
                ("fictional--record-", "版本".repeat(64)),
                ("fictional-record", "🧪".repeat(128)),
            ] {
                let profile = RuntimeProfile::new();
                let owner = current_owner();
                let mut lease =
                    RuntimeLease::reserve(&profile.0, &"a".repeat(32), &"b".repeat(32), &owner)
                        .unwrap();
                let mut binding = activation();
                binding.context.game_id = game_id.into();
                binding.target.game_id = game_id.into();
                binding.context.game_build = game_build.clone();
                binding.target.game_build = game_build.clone();
                lease.activate(binding).unwrap();
                let encrypted = std::fs::read(profile.0.join(ACTIVE)).unwrap();
                let plain = protect_with(&encrypted, false, RUNTIME_ENTROPY).unwrap();
                let record: serde_json::Value = serde_json::from_slice(&plain).unwrap();
                assert_eq!(record["context"]["game_id"], game_id);
                assert_eq!(record["target"]["game_build"], game_build);
            }
        }

        #[test]
        fn partial_runtime_publication_is_never_ordinary_pending_recovery() {
            let profile = RuntimeProfile::new();
            let owner = current_owner();
            let pending = profile.0.join("runtime-custody.runtime-pending");
            std::fs::write(&pending, b"partial runtime sealed publication").unwrap();
            for purpose in [Purpose::Read, Purpose::Mutation, Purpose::Runtime] {
                assert!(matches!(
                    Lease::acquire(&profile.0, purpose, &"a".repeat(32), &owner),
                    Err(CustodyError::Unresolved)
                ));
            }
            assert!(matches!(
                RuntimeLease::reserve(&profile.0, &"a".repeat(32), &"b".repeat(32), &owner),
                Err(CustodyError::Unresolved)
            ));
            assert_eq!(
                std::fs::read(pending).unwrap(),
                b"partial runtime sealed publication"
            );
        }

        #[test]
        fn legacy_runtime_record_is_not_promoted_or_cleared_by_a_new_runtime_owner() {
            let profile = RuntimeProfile::new();
            let owner = current_owner();
            let old =
                Lease::acquire(&profile.0, Purpose::Runtime, &"a".repeat(32), &owner).unwrap();
            let old_bytes = std::fs::read(profile.0.join(ACTIVE)).unwrap();
            drop(old);
            assert!(matches!(
                RuntimeLease::reserve(&profile.0, &"a".repeat(32), &"b".repeat(32), &owner),
                Err(CustodyError::Unresolved)
            ));
            assert_eq!(std::fs::read(profile.0.join(ACTIVE)).unwrap(), old_bytes);
        }
        #[test]
        fn dpapi_rejects_corruption_and_preserves_exact_plaintext() {
            let text = br#"{"schema_version":1,"kind":"storage"}"#;
            let encrypted = protect(text, true).unwrap();
            assert_ne!(encrypted, text);
            assert_eq!(protect(&encrypted, false).unwrap(), text);
            let mut corrupt = encrypted;
            let last = corrupt.len() - 1;
            corrupt[last] ^= 1;
            assert!(protect(&corrupt, false).is_err());
            assert!(protect(&[], false).is_err());
            assert!(protect(&vec![0; 8193], false).is_err());
        }
        #[test]
        fn challenge_is_fresh_system_random_hex() {
            let first = challenge().unwrap();
            let second = challenge().unwrap();
            assert!(crate::profile_custodian::valid_hex(&first, 32));
            assert_ne!(first, second);
        }

        #[test]
        fn retirement_checks_the_held_process_creation_and_signaled_state() {
            let pid = std::process::id();
            let handle = open_process(pid).unwrap();
            let created = creation(&handle).unwrap();
            assert!(!retired(&OwnerIdentity { pid, created }).unwrap());
            assert!(
                retired(&OwnerIdentity {
                    pid,
                    created: created + 1
                })
                .unwrap()
            );
            assert!(retired(&OwnerIdentity { pid: 0, created }).is_err());
            // A successful complete snapshot, not OpenProcess failure alone,
            // supplies the absent-PID branch's retirement evidence.
            assert!(
                retired(&OwnerIdentity {
                    pid: u32::MAX,
                    created
                })
                .unwrap()
            );
        }
    }
}
