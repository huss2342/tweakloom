//! Owned profile fixtures only; no native mutation or recovery authority claim.
use std::path::Path;
use tweakloom_trainer_host::profile_custody::{CustodyError, ProfileGate};

#[test]
fn errors_have_only_fixed_diagnostics() {
    for (error, expected) in [
        (CustodyError::Busy, "profile_busy"),
        (CustodyError::Unresolved, "profile_unresolved"),
        (CustodyError::Unavailable, "profile_unavailable"),
    ] {
        assert_eq!(error.to_string(), expected);
        assert!(std::error::Error::source(&error).is_none());
    }
}

#[cfg(not(windows))]
#[test]
fn unsupported_platform_is_unavailable() {
    assert!(matches!(
        ProfileGate::acquire(Path::new("/tmp")),
        Err(CustodyError::Unavailable)
    ));
}

#[cfg(windows)]
mod windows {
    use super::*;
    use std::{
        fs,
        path::PathBuf,
        sync::{
            Arc,
            atomic::{AtomicBool, AtomicU64, Ordering},
        },
        time::{SystemTime, UNIX_EPOCH},
    };
    use tweakloom_trainer_host::{
        broker::{CleanupReport, CleanupStatus, TargetIdentity},
        profile_custody::RuntimeBinding,
    };

    static NEXT: AtomicU64 = AtomicU64::new(0);
    struct Fixture {
        path: PathBuf,
        base: PathBuf,
        cleanup_allowed: Arc<AtomicBool>,
    }
    impl Fixture {
        fn new() -> Self {
            let root = Path::new(env!("CARGO_MANIFEST_DIR")).join("../../.workbench");
            fs::create_dir_all(&root).unwrap();
            let canonical = fs::canonicalize(root).unwrap();
            let base = PathBuf::from(
                canonical
                    .to_str()
                    .unwrap()
                    .strip_prefix(r"\\?\")
                    .unwrap_or(canonical.to_str().unwrap()),
            );
            let path = base.join(format!(
                "profile-custody-unit-{}-{}-{}",
                std::process::id(),
                SystemTime::now()
                    .duration_since(UNIX_EPOCH)
                    .unwrap()
                    .as_nanos(),
                NEXT.fetch_add(1, Ordering::Relaxed)
            ));
            fs::create_dir(&path).unwrap();
            Self {
                path,
                base,
                cleanup_allowed: Arc::new(AtomicBool::new(true)),
            }
        }
        fn active(&self) -> PathBuf {
            self.path.join("runtime-custody.active")
        }
        fn lock(&self) -> PathBuf {
            self.path.join("runtime-custody.lock")
        }
    }
    impl Drop for Fixture {
        fn drop(&mut self) {
            // A fixture helper with unknown termination may still touch these
            // paths. Retain that owned namespace instead of racing its cleanup.
            if !self.cleanup_allowed.load(Ordering::Acquire) {
                return;
            }
            // Fresh names are below the canonical ignored fixture namespace.
            assert!(self.path.starts_with(&self.base));
            assert!(
                self.path
                    .file_name()
                    .unwrap()
                    .to_str()
                    .unwrap()
                    .starts_with("profile-custody-unit-")
            );
            let cleanup = (|| -> std::io::Result<()> {
                let resolved = fs::canonicalize(&self.path)?;
                let resolved = PathBuf::from(
                    resolved
                        .to_str()
                        .unwrap()
                        .strip_prefix(r"\\?\")
                        .unwrap_or(resolved.to_str().unwrap()),
                );
                if resolved != self.path || !resolved.starts_with(&self.base) {
                    return Err(std::io::ErrorKind::PermissionDenied.into());
                }
                fs::remove_dir_all(&resolved)
            })();
            if !std::thread::panicking() {
                cleanup.unwrap();
            }
        }
    }

    fn binding() -> RuntimeBinding {
        RuntimeBinding {
            session_id: "1".repeat(32),
            release_id: "2".repeat(32),
            source_sha256: "3".repeat(64),
            subject_id: "4".repeat(32),
            deployment_id: "5".repeat(64),
            target: TargetIdentity {
                process_id: std::process::id(),
                instance_id: "6".repeat(64),
                game_id: "fictional-game".into(),
                game_build: "fixture-42".into(),
                mode: "offline".into(),
                adapter_id: "owned-fixture".into(),
            },
        }
    }
    fn restored() -> CleanupReport {
        CleanupReport {
            status: CleanupStatus::Restored,
            remaining: 0,
            restored: 1,
            conflicts: 0,
        }
    }

    #[test]
    fn clean_reservation_contends_and_reuses_one_stable_empty_file() {
        let fixture = Fixture::new();
        let first = ProfileGate::acquire(&fixture.path).unwrap();
        assert!(matches!(
            ProfileGate::acquire(&fixture.path),
            Err(CustodyError::Busy)
        ));
        assert_eq!(fs::metadata(fixture.lock()).unwrap().len(), 0);
        assert!(!fixture.active().exists());
        drop(first);
        let second = ProfileGate::acquire(&fixture.path).unwrap();
        assert_eq!(fs::metadata(fixture.lock()).unwrap().len(), 0);
        drop(second);
    }

    #[test]
    fn active_drop_preserves_exact_record_and_restart_is_unresolved() {
        let fixture = Fixture::new();
        let mut gate = ProfileGate::acquire(&fixture.path).unwrap();
        gate.begin_runtime(binding()).unwrap();
        let bytes = fs::read(fixture.active()).unwrap();
        let value: serde_json::Value = serde_json::from_slice(&bytes).unwrap();
        assert_eq!(value["schema_version"], 1);
        assert_eq!(value["source_sha256"], "3".repeat(64));
        assert_eq!(value["target"]["instance_id"], "6".repeat(64));
        assert!(bytes.len() <= 4096);
        drop(gate);
        assert!(matches!(
            ProfileGate::acquire(&fixture.path),
            Err(CustodyError::Unresolved)
        ));
        assert_eq!(fs::read(fixture.active()).unwrap(), bytes);
    }

    #[test]
    fn positive_completion_clears_only_active_and_keeps_lock_until_drop() {
        let fixture = Fixture::new();
        fs::write(fixture.path.join("keep"), b"untouched").unwrap();
        let mut gate = ProfileGate::acquire(&fixture.path).unwrap();
        gate.begin_runtime(binding()).unwrap();
        gate.complete(restored()).unwrap();
        assert!(!fixture.active().exists());
        assert!(fixture.lock().exists());
        assert_eq!(fs::read(fixture.path.join("keep")).unwrap(), b"untouched");
        assert!(matches!(
            ProfileGate::acquire(&fixture.path),
            Err(CustodyError::Busy)
        ));
        assert!(matches!(
            gate.begin_runtime(binding()),
            Err(CustodyError::Unavailable)
        ));
        assert!(matches!(
            gate.complete(restored()),
            Err(CustodyError::Unavailable)
        ));
        drop(gate);
        assert!(ProfileGate::acquire(&fixture.path).is_ok());
    }

    #[test]
    fn incomplete_proof_preserves_record_and_valid_retry_completes() {
        let fixture = Fixture::new();
        let mut gate = ProfileGate::acquire(&fixture.path).unwrap();
        gate.begin_runtime(binding()).unwrap();
        let bytes = fs::read(fixture.active()).unwrap();
        assert!(matches!(
            gate.complete(CleanupReport {
                status: CleanupStatus::Incomplete,
                remaining: 1,
                restored: 0,
                conflicts: 1
            }),
            Err(CustodyError::Unresolved)
        ));
        assert_eq!(fs::read(fixture.active()).unwrap(), bytes);
        gate.complete(CleanupReport {
            status: CleanupStatus::TargetRetired,
            remaining: 0,
            restored: 0,
            conflicts: 1,
        })
        .unwrap();
        assert!(!fixture.active().exists());
    }

    #[test]
    fn invalid_binding_consumes_begin_without_creating_a_record() {
        for variant in 0..11 {
            let fixture = Fixture::new();
            let mut gate = ProfileGate::acquire(&fixture.path).unwrap();
            let mut value = binding();
            match variant {
                0 => value.session_id = "A".repeat(32),
                1 => value.release_id.pop().map(|_| ()).unwrap(),
                2 => value.source_sha256 = "x".repeat(64),
                3 => value.subject_id.clear(),
                4 => value.deployment_id.push('a'),
                5 => value.target.process_id = 0,
                6 => value.target.instance_id = "x".repeat(64),
                7 => value.target.game_id = "A".into(),
                8 => value.target.game_build = "x".repeat(129),
                9 => value.target.mode = "../offline".into(),
                _ => value.target.adapter_id = "private-path/adapter".into(),
            }
            assert!(matches!(
                gate.begin_runtime(value),
                Err(CustodyError::Unavailable)
            ));
            assert!(!fixture.active().exists());
            assert!(matches!(
                gate.begin_runtime(binding()),
                Err(CustodyError::Unavailable)
            ));
            assert!(matches!(
                gate.complete(restored()),
                Err(CustodyError::Unavailable)
            ));
            drop(gate);
            assert!(ProfileGate::acquire(&fixture.path).is_ok());
        }
    }

    #[test]
    fn partial_unknown_and_oversized_active_files_are_never_interpreted_or_changed() {
        for bytes in [
            Vec::new(),
            b"{\"schema_version\":".to_vec(),
            vec![b'x'; 8192],
        ] {
            let fixture = Fixture::new();
            fs::write(fixture.active(), &bytes).unwrap();
            assert!(matches!(
                ProfileGate::acquire(&fixture.path),
                Err(CustodyError::Unresolved)
            ));
            assert_eq!(fs::read(fixture.active()).unwrap(), bytes);
        }
    }

    #[test]
    fn an_active_directory_or_hardlink_is_unresolved_not_a_cleanup_target() {
        let directory = Fixture::new();
        fs::create_dir(directory.active()).unwrap();
        assert!(matches!(
            ProfileGate::acquire(&directory.path),
            Err(CustodyError::Unresolved)
        ));
        assert!(directory.active().is_dir());
        let link = Fixture::new();
        fs::write(link.path.join("other"), b"keep").unwrap();
        fs::hard_link(link.path.join("other"), link.active()).unwrap();
        assert!(matches!(
            ProfileGate::acquire(&link.path),
            Err(CustodyError::Unresolved)
        ));
        assert_eq!(fs::read(link.active()).unwrap(), b"keep");
        assert_eq!(fs::read(link.path.join("other")).unwrap(), b"keep");
    }

    #[test]
    fn preexisting_nonempty_linked_or_directory_lock_is_unavailable_without_truncation() {
        let nonempty = Fixture::new();
        fs::write(nonempty.lock(), b"keep").unwrap();
        assert!(matches!(
            ProfileGate::acquire(&nonempty.path),
            Err(CustodyError::Unavailable)
        ));
        assert_eq!(fs::read(nonempty.lock()).unwrap(), b"keep");
        let link = Fixture::new();
        fs::write(link.path.join("other"), b"").unwrap();
        fs::hard_link(link.path.join("other"), link.lock()).unwrap();
        assert!(matches!(
            ProfileGate::acquire(&link.path),
            Err(CustodyError::Unavailable)
        ));
        assert_eq!(fs::metadata(link.lock()).unwrap().len(), 0);
        let directory = Fixture::new();
        fs::create_dir(directory.lock()).unwrap();
        assert!(matches!(
            ProfileGate::acquire(&directory.path),
            Err(CustodyError::Unavailable)
        ));
        assert!(directory.lock().is_dir());
    }

    #[test]
    fn external_active_name_race_consumes_begin_and_cannot_be_cleared() {
        let fixture = Fixture::new();
        let mut gate = ProfileGate::acquire(&fixture.path).unwrap();
        fs::write(fixture.active(), b"partial-foreign-record").unwrap();
        assert!(matches!(
            gate.begin_runtime(binding()),
            Err(CustodyError::Unresolved)
        ));
        assert!(matches!(
            gate.begin_runtime(binding()),
            Err(CustodyError::Unavailable)
        ));
        assert!(matches!(
            gate.complete(restored()),
            Err(CustodyError::Unavailable)
        ));
        assert_eq!(
            fs::read(fixture.active()).unwrap(),
            b"partial-foreign-record"
        );
        drop(gate);
        assert!(matches!(
            ProfileGate::acquire(&fixture.path),
            Err(CustodyError::Unresolved)
        ));
    }

    #[test]
    fn held_paths_and_records_cannot_be_renamed_or_overwritten() {
        let fixture = Fixture::new();
        let mut gate = ProfileGate::acquire(&fixture.path).unwrap();
        assert!(fs::rename(&fixture.path, fixture.base.join("forbidden-profile-move")).is_err());
        assert!(fs::rename(fixture.lock(), fixture.path.join("forbidden-lock-move")).is_err());
        gate.begin_runtime(binding()).unwrap();
        let bytes = fs::read(fixture.active()).unwrap();
        assert!(fs::write(fixture.active(), b"changed").is_err());
        assert!(fs::remove_file(fixture.active()).is_err());
        assert!(fs::rename(fixture.active(), fixture.path.join("forbidden-active-move")).is_err());
        assert_eq!(fs::read(fixture.active()).unwrap(), bytes);
        gate.complete(restored()).unwrap();
    }

    #[test]
    fn lock_metadata_is_revalidated_before_begin_and_completion() {
        let fixture = Fixture::new();
        let mut gate = ProfileGate::acquire(&fixture.path).unwrap();
        fs::hard_link(fixture.lock(), fixture.path.join("extra-lock-link")).unwrap();
        assert!(matches!(
            gate.begin_runtime(binding()),
            Err(CustodyError::Unavailable)
        ));
        assert!(!fixture.active().exists());
        drop(gate);
        let active = Fixture::new();
        let mut gate = ProfileGate::acquire(&active.path).unwrap();
        gate.begin_runtime(binding()).unwrap();
        let bytes = fs::read(active.active()).unwrap();
        fs::hard_link(active.lock(), active.path.join("extra-lock-link")).unwrap();
        assert!(matches!(
            gate.complete(restored()),
            Err(CustodyError::Unavailable)
        ));
        assert_eq!(fs::read(active.active()).unwrap(), bytes);
    }

    #[test]
    fn active_link_count_is_revalidated_before_held_handle_deletion() {
        let fixture = Fixture::new();
        let mut gate = ProfileGate::acquire(&fixture.path).unwrap();
        gate.begin_runtime(binding()).unwrap();
        let bytes = fs::read(fixture.active()).unwrap();
        fs::hard_link(fixture.active(), fixture.path.join("extra-active-link")).unwrap();
        assert!(matches!(
            gate.complete(restored()),
            Err(CustodyError::Unavailable)
        ));
        assert_eq!(fs::read(fixture.active()).unwrap(), bytes);
        assert_eq!(
            fs::read(fixture.path.join("extra-active-link")).unwrap(),
            bytes
        );
    }

    #[test]
    fn inadequate_or_impossible_report_never_clears_live_state() {
        let fixture = Fixture::new();
        let mut gate = ProfileGate::acquire(&fixture.path).unwrap();
        assert!(matches!(
            gate.complete(restored()),
            Err(CustodyError::Unavailable)
        ));
        gate.begin_runtime(binding()).unwrap();
        let bytes = fs::read(fixture.active()).unwrap();
        for report in [
            CleanupReport {
                status: CleanupStatus::Restored,
                remaining: 1,
                restored: 0,
                conflicts: 0,
            },
            CleanupReport {
                status: CleanupStatus::Restored,
                remaining: 0,
                restored: 0,
                conflicts: 1,
            },
            CleanupReport {
                status: CleanupStatus::TargetRetired,
                remaining: 1,
                restored: 0,
                conflicts: 0,
            },
            CleanupReport {
                status: CleanupStatus::Incomplete,
                remaining: 0,
                restored: 0,
                conflicts: 0,
            },
            CleanupReport {
                status: CleanupStatus::Restored,
                remaining: 0,
                restored: 129,
                conflicts: 0,
            },
        ] {
            assert!(matches!(
                gate.complete(report),
                Err(CustodyError::Unresolved)
            ));
            assert_eq!(fs::read(fixture.active()).unwrap(), bytes);
        }
        gate.complete(restored()).unwrap();
    }

    #[test]
    fn lexical_alias_stream_and_device_forms_are_rejected_before_writing() {
        let fixture = Fixture::new();
        for path in [
            PathBuf::from("relative"),
            PathBuf::from("C:relative"),
            PathBuf::from(format!(r"\\?\{}", fixture.path.display())),
            PathBuf::from(r"\\server\share\profile"),
            fixture.path.join("."),
            fixture.path.join(".."),
            PathBuf::from(format!("{}\\", fixture.path.display())),
            PathBuf::from(format!("{}:stream", fixture.path.display())),
            fixture.path.join("NUL"),
            fixture.path.join("COM¹.txt"),
        ] {
            assert!(matches!(
                ProfileGate::acquire(&path),
                Err(CustodyError::Unavailable)
            ));
        }
        assert!(!fixture.lock().exists());
        assert!(!fixture.active().exists());
    }

    #[test]
    fn canonical_case_variation_still_contends_on_the_same_os_file() {
        let fixture = Fixture::new();
        let gate = ProfileGate::acquire(&fixture.path).unwrap();
        let upper = PathBuf::from(fixture.path.to_str().unwrap().to_ascii_uppercase());
        assert!(matches!(
            ProfileGate::acquire(&upper),
            Err(CustodyError::Busy)
        ));
        drop(gate);
        assert!(ProfileGate::acquire(&upper).is_ok());
    }

    #[test]
    fn junction_ancestor_cannot_redirect_custody_into_another_owned_profile() {
        use std::os::windows::{fs::MetadataExt, process::CommandExt};
        use std::{
            process::{Command, Stdio},
            thread,
            time::{Duration, Instant},
        };
        use windows_sys::Win32::System::Threading::CREATE_NO_WINDOW;
        struct Junction {
            path: PathBuf,
            target: PathBuf,
            allowed: Arc<AtomicBool>,
        }
        impl Drop for Junction {
            fn drop(&mut self) {
                if !self.allowed.load(Ordering::Acquire) {
                    return;
                }
                // Remove only the junction entry, before recursive fixture cleanup.
                let result = (|| -> std::io::Result<()> {
                    let metadata = match fs::symlink_metadata(&self.path) {
                        Ok(value) => value,
                        Err(error) if error.kind() == std::io::ErrorKind::NotFound => return Ok(()),
                        Err(error) => return Err(error),
                    };
                    if metadata.file_attributes() & 0x400 == 0
                        || fs::read_link(&self.path).is_err()
                        || fs::canonicalize(&self.path)? != fs::canonicalize(&self.target)?
                    {
                        return Err(std::io::ErrorKind::PermissionDenied.into());
                    }
                    fs::remove_dir(&self.path)
                })();
                if result.is_err() {
                    // Never proceed to recursive cleanup after an unremoved or
                    // unrecognized redirect, even while another panic unwinds.
                    self.allowed.store(false, Ordering::Release);
                }
                if !thread::panicking() {
                    result.unwrap();
                }
            }
        }
        struct Helper {
            child: std::process::Child,
            confirmed: bool,
            allowed: Arc<AtomicBool>,
        }
        impl Helper {
            fn close(&mut self) -> bool {
                if self.confirmed {
                    return true;
                }
                for _ in 0..3 {
                    let _ = self.child.kill();
                    let deadline = Instant::now() + Duration::from_millis(250);
                    loop {
                        if self.child.try_wait().is_ok_and(|value| value.is_some()) {
                            self.confirmed = true;
                            self.allowed.store(true, Ordering::Release);
                            return true;
                        }
                        if Instant::now() >= deadline {
                            break;
                        }
                        thread::sleep(Duration::from_millis(5));
                    }
                }
                false
            }
        }
        impl Drop for Helper {
            fn drop(&mut self) {
                if !self.close() {
                    eprintln!(
                        "owned junction helper cleanup unconfirmed (pid {})",
                        self.child.id()
                    );
                }
            }
        }
        let mut first = Fixture::new();
        let mut other = Fixture::new();
        let allowed = Arc::new(AtomicBool::new(true));
        first.cleanup_allowed = Arc::clone(&allowed);
        other.cleanup_allowed = Arc::clone(&allowed);
        let alias = first.path.join("redirect");
        // Install the entry-only cleanup owner before helper creation; even a
        // failing helper may already have created its junction.
        let _junction = Junction {
            path: alias.clone(),
            target: other.path.clone(),
            allowed: Arc::clone(&allowed),
        };
        // Node is already pinned/setup before the Rust gate. Its junction API
        // avoids shell path parsing and requires no symlink privilege.
        let child = Command::new("node")
            .args([
                "-e",
                "require('node:fs').symlinkSync(process.argv[1],process.argv[2],'junction')",
            ])
            .arg(&other.path)
            .arg(&alias)
            .creation_flags(CREATE_NO_WINDOW)
            .stdin(Stdio::null())
            .stdout(Stdio::null())
            .stderr(Stdio::null())
            .spawn()
            .unwrap();
        allowed.store(false, Ordering::Release);
        let mut helper = Helper {
            child,
            confirmed: false,
            allowed,
        };
        let deadline = Instant::now() + Duration::from_secs(5);
        let status = loop {
            if let Some(status) = helper.child.try_wait().unwrap() {
                helper.confirmed = true;
                helper.allowed.store(true, Ordering::Release);
                break status;
            }
            if Instant::now() >= deadline {
                assert!(
                    helper.close(),
                    "owned junction helper cleanup unconfirmed (pid {})",
                    helper.child.id()
                );
                panic!("owned junction helper deadline");
            }
            thread::sleep(Duration::from_millis(5));
        };
        assert!(status.success(), "owned junction helper rejected fixture");
        assert!(matches!(
            ProfileGate::acquire(&alias),
            Err(CustodyError::Unavailable)
        ));
        fs::create_dir(other.path.join("child")).unwrap();
        assert!(matches!(
            ProfileGate::acquire(&alias.join("child")),
            Err(CustodyError::Unavailable)
        ));
        assert!(!other.lock().exists() && !other.path.join("child/runtime-custody.lock").exists());
    }
}
