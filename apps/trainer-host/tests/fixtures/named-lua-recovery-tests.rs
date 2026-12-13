// Dedicated real Windows containment checks. No game or target is selected.
use super::*;
use std::process::{Child as ProcessChild, Command, Stdio};

struct OwnedProcess(ProcessChild);
impl Drop for OwnedProcess {
    fn drop(&mut self) {
        let until = Instant::now() + Duration::from_secs(3);
        loop {
            if matches!(self.0.try_wait(), Ok(Some(_))) {
                return;
            }
            let _ = self.0.kill();
            if Instant::now() >= until {
                assert!(
                    std::thread::panicking(),
                    "owned process closure unconfirmed"
                );
                return;
            }
            thread::sleep(POLL);
        }
    }
}

fn retired_owner() -> LuaBirth {
    // A test-owned copy of this exact test process lists tests, then exits.
    // Install cleanup ownership immediately, before any identity/read assertion.
    let mut child = OwnedProcess(
        Command::new(std::env::current_exe().unwrap())
            .arg("--list")
            .stdin(Stdio::null())
            .stdout(Stdio::null())
            .stderr(Stdio::null())
            .spawn()
            .unwrap(),
    );
    let birth = LuaBirth::from_handle(child.0.as_raw_handle()).unwrap();
    let until = Instant::now() + Duration::from_secs(3);
    loop {
        if child.0.try_wait().unwrap().is_some() {
            return birth;
        }
        assert!(Instant::now() < until, "owned listing process must exit");
        thread::sleep(POLL);
    }
}

struct OwnedLua(LuaLifetime);
impl Drop for OwnedLua {
    fn drop(&mut self) {
        let result = self
            .0
            .cleanup_until(Instant::now() + Duration::from_secs(3));
        assert!(
            result.is_some() || std::thread::panicking(),
            "owned Lua cleanup unconfirmed"
        );
    }
}

fn worker_directory() -> std::path::PathBuf {
    let executable = std::env::current_exe().unwrap();
    let directory = executable.parent().unwrap().parent().unwrap().to_path_buf();
    assert!(
        directory.join("tweakloom-trainer-host.exe").is_file(),
        "build the normal worker before actual birth tests"
    );
    directory
}

struct CaptureBirth {
    captured: Option<LuaBirth>,
    reject: bool,
}
impl LuaBirthSink for CaptureBirth {
    fn checkpoint_birth(&mut self, birth: &LuaBirth) -> io::Result<()> {
        assert!(self.captured.is_none());
        self.captured = Some(birth.clone());
        if self.reject {
            Err(io::ErrorKind::Other.into())
        } else {
            Ok(())
        }
    }
}

#[test]
fn reservation_creates_distinct_named_jobs_before_any_child_exists() {
    let mut first = LuaLifetime::reserve_recoverable().unwrap();
    let mut second = LuaLifetime::reserve_recoverable().unwrap();
    let a = serde_json::to_value(first.containment().unwrap()).unwrap();
    let b = serde_json::to_value(second.containment().unwrap()).unwrap();
    assert_eq!(a["policy_version"], 1);
    assert_eq!(a["windows_session_id"], b["windows_session_id"]);
    assert!(
        a["job_name"]
            .as_str()
            .unwrap()
            .starts_with("Local\\Tweakloom-Lua-")
    );
    assert_ne!(a["job_name"], b["job_name"]);
    assert_eq!(a.as_object().unwrap().len(), 3);
    assert!(
        first
            .cleanup_until(Instant::now() + Duration::from_secs(1))
            .is_some()
    );
    assert!(
        second
            .cleanup_until(Instant::now() + Duration::from_secs(1))
            .is_some()
    );
}

#[test]
fn containment_and_birth_deserialization_rejects_duplicate_unknown_and_fractional_fields() {
    let first = LuaLifetime::reserve_recoverable().unwrap();
    let valid = serde_json::to_string(first.containment().unwrap()).unwrap();
    for text in [
        valid.replace("\"policy_version\":1", "\"policy_version\":1.0"),
        valid.replace(
            "\"policy_version\":1",
            "\"policy_version\":1,\"policy_version\":1",
        ),
        valid.replace(
            "\"policy_version\":1",
            "\"policy_version\":1,\"selector\":7",
        ),
    ] {
        assert!(serde_json::from_str::<LuaContainment>(&text).is_err());
    }
    for text in [
        "{\"pid\":1.0,\"created\":1}",
        "{\"pid\":1,\"created\":1e0}",
        "{\"pid\":1,\"pid\":1,\"created\":1}",
        "{\"pid\":1,\"created\":1,\"path\":\"no\"}",
    ] {
        assert!(serde_json::from_str::<LuaBirth>(text).is_err());
    }
}

#[test]
fn containment_rejects_noncanonical_names_and_unknown_policy() {
    let lifetime = LuaLifetime::reserve_recoverable().unwrap();
    let valid = lifetime.containment().unwrap();
    for name in [
        "",
        "Global\\Tweakloom-Lua-dead",
        "Local\\Other",
        "Local\\Tweakloom-Lua-../x",
        "Local\\Tweakloom-Lua-AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA",
    ] {
        let mut changed = valid.clone();
        changed.job_name = name.into();
        assert!(changed.validate().is_err());
    }
    let mut changed = valid.clone();
    changed.policy_version = 2;
    assert!(changed.validate().is_err());
    assert!(LuaBirth { pid: 0, created: 1 }.validate().is_err());
    assert!(LuaBirth { pid: 1, created: 0 }.validate().is_err());
    assert_eq!(format!("{valid:?}"), "LuaContainment { .. }");
    assert_eq!(
        format!("{:?}", LuaBirth::current().unwrap()),
        "LuaBirth { .. }"
    );
}

#[test]
fn named_collision_is_rejected_without_reconfiguring_the_existing_job() {
    let lifetime = LuaLifetime::reserve_recoverable().unwrap();
    let identity = lifetime.containment().unwrap();
    assert_eq!(
        Job::create_named(identity).err().unwrap().kind(),
        io::ErrorKind::AlreadyExists
    );
    lifetime.job.as_ref().unwrap().verify_policy().unwrap();
    assert!(lifetime.job.as_ref().unwrap().empty());
}

#[test]
fn named_job_handle_is_noninheritable_and_dacl_is_explicitly_protected() {
    use windows_sys::Win32::{
        Foundation::GetHandleInformation,
        Security::{
            DACL_SECURITY_INFORMATION, GetKernelObjectSecurity, GetSecurityDescriptorControl,
            GetSecurityDescriptorDacl,
        },
    };
    let lifetime = LuaLifetime::reserve_recoverable().unwrap();
    let handle = lifetime.job.as_ref().unwrap().0.as_raw_handle();
    let mut flags = 0;
    check(unsafe { GetHandleInformation(handle, &mut flags) }).unwrap();
    assert_eq!(flags & HANDLE_FLAG_INHERIT, 0);
    let mut size = 0;
    unsafe {
        GetKernelObjectSecurity(handle, DACL_SECURITY_INFORMATION, null_mut(), 0, &mut size);
    }
    assert!(size > 0 && size <= 4096);
    let mut bytes = vec![0_usize; (size as usize).div_ceil(size_of::<usize>())];
    check(unsafe {
        GetKernelObjectSecurity(
            handle,
            DACL_SECURITY_INFORMATION,
            bytes.as_mut_ptr().cast(),
            size,
            &mut size,
        )
    })
    .unwrap();
    let (mut control, mut revision) = (0, 0);
    check(unsafe {
        GetSecurityDescriptorControl(bytes.as_mut_ptr().cast(), &mut control, &mut revision)
    })
    .unwrap();
    assert_ne!(control & SE_DACL_PROTECTED, 0);
    let (mut present, mut defaulted, mut acl) = (0, 0, null_mut());
    check(unsafe {
        GetSecurityDescriptorDacl(
            bytes.as_mut_ptr().cast(),
            &mut present,
            &mut acl,
            &mut defaulted,
        )
    })
    .unwrap();
    assert_ne!(present, 0);
    assert!(!acl.is_null());
    assert_eq!(unsafe { (*acl).AceCount }, 1);
}

#[test]
fn a_live_original_rust_owner_denies_recovery_even_when_the_job_is_empty() {
    let lifetime = LuaLifetime::reserve_recoverable().unwrap();
    let result = LuaRecovery::open_parts(
        lifetime.containment().unwrap(),
        None,
        &LuaBirth::current().unwrap(),
    );
    assert!(result.is_err());
    assert!(lifetime.job.as_ref().unwrap().empty());
}

#[test]
fn namespace_mismatch_is_not_absence_proof() {
    let lifetime = LuaLifetime::reserve_recoverable().unwrap();
    let mut identity = lifetime.containment().unwrap().clone();
    identity.windows_session_id = identity.windows_session_id.wrapping_add(1);
    assert!(Job::reopen(&identity).is_err());
    assert!(LuaRecovery::open_parts(&identity, None, &retired_owner()).is_err());
}

#[test]
fn destroyed_same_session_job_proves_unknown_child_birth_is_retired() {
    let identity = {
        let lifetime = LuaLifetime::reserve_recoverable().unwrap();
        lifetime.containment().unwrap().clone()
    };
    assert!(Job::reopen(&identity).unwrap().is_none());
    let mut recovery = LuaRecovery::open_parts(&identity, None, &retired_owner()).unwrap();
    let proof = recovery.cleanup_until(Instant::now()).unwrap();
    assert_eq!(format!("{proof:?}"), "LuaRecoveryProof { .. }");
    assert_eq!(proof.containment, identity);
    assert!(proof.birth.is_none());
}

#[test]
fn reopening_rejects_modified_job_policy_instead_of_treating_it_as_empty() {
    let lifetime = LuaLifetime::reserve_recoverable().unwrap();
    let mut limits: JOBOBJECT_EXTENDED_LIMIT_INFORMATION = unsafe { zeroed() };
    limits.BasicLimitInformation.LimitFlags = JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE;
    check(unsafe {
        SetInformationJobObject(
            lifetime.job.as_ref().unwrap().0.as_raw_handle(),
            JobObjectExtendedLimitInformation,
            (&limits as *const JOBOBJECT_EXTENDED_LIMIT_INFORMATION).cast(),
            size_of::<JOBOBJECT_EXTENDED_LIMIT_INFORMATION>() as u32,
        )
    })
    .unwrap();
    assert!(Job::reopen(lifetime.containment().unwrap()).is_err());
}

#[test]
fn wrong_kernel_object_type_is_not_file_not_found_proof() {
    let (job, identity) = Job::named().unwrap();
    drop(job);
    let name = wide(OsStr::new(&identity.job_name)).unwrap();
    let event = owned(unsafe {
        windows_sys::Win32::System::Threading::CreateEventW(null(), 0, 0, name.as_ptr())
    })
    .unwrap();
    assert!(Job::reopen(&identity).is_err());
    drop(event);
}

#[test]
fn access_denied_open_is_never_named_job_destruction_proof() {
    use windows_sys::Win32::Security::{DACL_SECURITY_INFORMATION, SetKernelObjectSecurity};
    let lifetime = LuaLifetime::reserve_recoverable().unwrap();
    let mut acl: ACL = unsafe { zeroed() };
    check(unsafe { InitializeAcl(&mut acl, size_of::<ACL>() as u32, ACL_REVISION) }).unwrap();
    let mut descriptor: SECURITY_DESCRIPTOR = unsafe { zeroed() };
    let pointer = (&mut descriptor as *mut SECURITY_DESCRIPTOR).cast();
    check(unsafe { InitializeSecurityDescriptor(pointer, 1) }).unwrap();
    check(unsafe { SetSecurityDescriptorDacl(pointer, 1, &acl, 0) }).unwrap();
    check(unsafe {
        SetKernelObjectSecurity(
            lifetime.job.as_ref().unwrap().0.as_raw_handle(),
            DACL_SECURITY_INFORMATION,
            pointer,
        )
    })
    .unwrap();
    assert!(Job::reopen(lifetime.containment().unwrap()).is_err());
    // The already held exact handle stays valid for real containment despite a
    // newly denied lookup. No other process/object security is changed.
    assert!(lifetime.job.as_ref().unwrap().empty());
}

#[test]
fn current_live_child_cannot_be_discarded_when_the_named_job_is_absent() {
    let identity = {
        let lifetime = LuaLifetime::reserve_recoverable().unwrap();
        lifetime.containment().unwrap().clone()
    };
    assert!(
        LuaRecovery::open_parts(
            &identity,
            Some(&LuaBirth::current().unwrap()),
            &retired_owner()
        )
        .is_err()
    );
}

#[test]
fn a_foreign_live_child_is_not_terminated_through_an_authenticated_job() {
    let lifetime = LuaLifetime::reserve_recoverable().unwrap();
    assert!(
        LuaRecovery::open_parts(
            lifetime.containment().unwrap(),
            Some(&LuaBirth::current().unwrap()),
            &retired_owner()
        )
        .is_err()
    );
    assert_eq!(
        unsafe { WaitForSingleObject(GetCurrentProcess(), 0) },
        WAIT_TIMEOUT
    );
}

#[test]
fn old_pid_with_different_creation_is_original_instance_retirement() {
    let lifetime = LuaLifetime::reserve_recoverable().unwrap();
    let mut old = LuaBirth::current().unwrap();
    old.created -= 1;
    let mut recovery =
        LuaRecovery::open_parts(lifetime.containment().unwrap(), None, &old).unwrap();
    assert!(recovery.cleanup_until(Instant::now()).is_some());
}

#[test]
fn checkpoint_failure_retains_exact_suspended_child_for_real_cleanup() {
    let mut owned_lua = OwnedLua(LuaLifetime::reserve_recoverable().unwrap());
    let lifetime = &mut owned_lua.0;
    let mut sink = CaptureBirth {
        captured: None,
        reject: true,
    };
    assert!(
        spawn(
            lifetime.job.as_ref().unwrap(),
            &worker_directory(),
            &mut lifetime.process,
            Some((&mut sink, lifetime.stop.as_ref()))
        )
        .is_err()
    );
    let process = lifetime.process.as_ref().unwrap().try_clone().unwrap();
    assert_eq!(
        sink.captured.as_ref(),
        Some(&LuaBirth::from_handle(process.as_raw_handle()).unwrap())
    );
    assert!(!signaled(&process).unwrap());
    assert!(lifetime.threads.is_empty());
    assert!(lifetime.writes.is_none());
    assert!(
        lifetime
            .cleanup_until(Instant::now() + Duration::from_secs(2))
            .is_some()
    );
    assert!(signaled(&process).unwrap());
}

#[test]
fn stop_during_birth_checkpoint_prevents_resume_and_keeps_custody() {
    struct StopAtBirth<'a>(&'a AtomicBool, Option<LuaBirth>);
    impl LuaBirthSink for StopAtBirth<'_> {
        fn checkpoint_birth(&mut self, birth: &LuaBirth) -> io::Result<()> {
            self.1 = Some(birth.clone());
            self.0.store(true, Ordering::SeqCst);
            Ok(())
        }
    }
    let mut owned_lua = OwnedLua(LuaLifetime::reserve_recoverable().unwrap());
    let lifetime = &mut owned_lua.0;
    let state = Arc::clone(&lifetime.stop);
    let mut sink = StopAtBirth(state.as_ref(), None);
    assert!(
        spawn(
            lifetime.job.as_ref().unwrap(),
            &worker_directory(),
            &mut lifetime.process,
            Some((&mut sink, state.as_ref()))
        )
        .is_err()
    );
    assert!(sink.1.is_some());
    assert!(lifetime.process.is_some());
    assert!(
        lifetime
            .cleanup_until(Instant::now() + Duration::from_secs(2))
            .is_some()
    );
}

#[test]
fn recovery_terminates_the_exact_named_job_and_records_actual_child_retirement() {
    let mut owned_lua = OwnedLua(LuaLifetime::reserve_recoverable().unwrap());
    let lifetime = &mut owned_lua.0;
    let mut sink = CaptureBirth {
        captured: None,
        reject: false,
    };
    let _pipes = spawn(
        lifetime.job.as_ref().unwrap(),
        &worker_directory(),
        &mut lifetime.process,
        Some((&mut sink, lifetime.stop.as_ref())),
    )
    .unwrap();
    let birth = sink.captured.unwrap();
    let mut recovery = LuaRecovery::open_parts(
        lifetime.containment().unwrap(),
        Some(&birth),
        &retired_owner(),
    )
    .unwrap();
    let proof = recovery
        .cleanup_until(Instant::now() + Duration::from_secs(2))
        .unwrap();
    assert_eq!(proof.birth.as_ref(), Some(&birth));
    assert!(signaled(lifetime.process.as_ref().unwrap()).unwrap());
    assert!(lifetime.job.as_ref().unwrap().empty());
}

#[test]
fn last_named_job_handle_close_retires_an_actual_resumed_worker_before_absence() {
    let mut owned_lua = OwnedLua(LuaLifetime::reserve_recoverable().unwrap());
    let lifetime = &mut owned_lua.0;
    let identity = lifetime.containment().unwrap().clone();
    let mut sink = CaptureBirth {
        captured: None,
        reject: false,
    };
    let _pipes = spawn(
        lifetime.job.as_ref().unwrap(),
        &worker_directory(),
        &mut lifetime.process,
        Some((&mut sink, lifetime.stop.as_ref())),
    )
    .unwrap();
    assert!(!signaled(lifetime.process.as_ref().unwrap()).unwrap());
    // The child's restricted inheritance list contains only its three pipes.
    // Closing the sole Job handle exercises kill-on-close independently of an
    // explicit termination request, while the exact worker handle stays held.
    drop(lifetime.job.take());
    let until = Instant::now() + Duration::from_secs(2);
    while !signaled(lifetime.process.as_ref().unwrap()).unwrap() {
        assert!(
            Instant::now() < until,
            "kill-on-close must retire the held worker"
        );
        thread::sleep(POLL);
    }
    assert!(Job::reopen(&identity).unwrap().is_none());
}

#[test]
fn expired_retirement_attempt_retains_handles_for_same_owner_retry() {
    let mut owned_lua = OwnedLua(LuaLifetime::reserve_recoverable().unwrap());
    let lifetime = &mut owned_lua.0;
    let mut sink = CaptureBirth {
        captured: None,
        reject: false,
    };
    let _pipes = spawn(
        lifetime.job.as_ref().unwrap(),
        &worker_directory(),
        &mut lifetime.process,
        Some((&mut sink, lifetime.stop.as_ref())),
    )
    .unwrap();
    let birth = sink.captured.unwrap();
    let mut recovery = LuaRecovery::open_parts(
        lifetime.containment().unwrap(),
        Some(&birth),
        &retired_owner(),
    )
    .unwrap();
    let _first = recovery.cleanup_until(Instant::now());
    // Whether the OS completed termination immediately or later, the original
    // exact handles remain owned by this same recovery object for the retry.
    assert!(recovery.job.is_some());
    assert!(recovery.process.is_some());
    assert!(
        recovery
            .cleanup_until(Instant::now() + Duration::from_secs(2))
            .is_some()
    );
}
