//! Two actual processes over owned fictional profiles. No native store, Lua,
//! broker, target process, recovery bypass or production deployment is exercised.
#[cfg(windows)]
mod windows {
    use serde_json::{Value, json};
    use std::{
        fs::{self, File, OpenOptions},
        io::{BufRead, BufReader, Read, Write},
        os::windows::{fs::MetadataExt, io::AsRawHandle},
        path::{Path, PathBuf},
        process::{Child, ChildStdin, Command, ExitStatus, Stdio},
        sync::{
            atomic::{AtomicU64, Ordering},
            mpsc,
        },
        thread::{self, JoinHandle},
        time::{Duration, Instant, SystemTime, UNIX_EPOCH},
    };
    use windows_sys::Win32::Storage::FileSystem::{
        BY_HANDLE_FILE_INFORMATION, GetFileInformationByHandle,
    };
    static SERIAL: AtomicU64 = AtomicU64::new(0);
    const WAIT: Duration = Duration::from_secs(3);

    fn info(path: &Path) -> (u32, u64, u32, u64) {
        let file = File::open(path).expect("Owned regular fixture file");
        let mut raw = std::mem::MaybeUninit::<BY_HANDLE_FILE_INFORMATION>::uninit();
        // The live File owns this handle; Windows fills the documented C struct.
        assert_ne!(
            unsafe { GetFileInformationByHandle(file.as_raw_handle(), raw.as_mut_ptr()) },
            0
        );
        let raw = unsafe { raw.assume_init() };
        (
            raw.dwVolumeSerialNumber,
            ((raw.nFileIndexHigh as u64) << 32) | raw.nFileIndexLow as u64,
            raw.nNumberOfLinks,
            ((raw.nFileSizeHigh as u64) << 32) | raw.nFileSizeLow as u64,
        )
    }

    fn normalize(path: &Path) -> PathBuf {
        let value = path.to_str().expect("Owned Unicode fixture path");
        PathBuf::from(value.strip_prefix(r"\\?\").unwrap_or(value))
    }

    struct Fixture {
        profile: PathBuf,
        executable: PathBuf,
    }
    impl Fixture {
        fn new() -> Self {
            let workbench = Path::new(env!("CARGO_MANIFEST_DIR"))
                .parent()
                .unwrap()
                .parent()
                .unwrap()
                .join(".workbench");
            fs::create_dir_all(&workbench).unwrap();
            let profile = normalize(&fs::canonicalize(workbench).unwrap()).join(format!(
                "profile-custody-process-{}-{}-{}",
                std::process::id(),
                SystemTime::now()
                    .duration_since(UNIX_EPOCH)
                    .unwrap()
                    .as_nanos(),
                SERIAL.fetch_add(1, Ordering::SeqCst)
            ));
            fs::create_dir(&profile).unwrap();
            let source = std::env::var_os("TWEAKLOOM_CUSTODY_TEST_EXE")
                .map(PathBuf::from)
                .unwrap_or_else(|| {
                    PathBuf::from(env!("CARGO_BIN_EXE_tweakloom-owned-custody-fixture"))
                });
            assert!(source.is_absolute());
            let metadata = fs::symlink_metadata(&source).expect("Built custody fixture");
            assert!(
                metadata.is_file()
                    && metadata.file_attributes() & 0x400 == 0
                    && metadata.len() > 0
                    && metadata.len() <= 32 * 1024 * 1024
            );
            // Cargo build outputs can have2links. Never execute that source:
            // stage its exact bytes into a fresh owned single-link copy.
            let bytes = fs::read(source).unwrap();
            let executable = profile.join("tweakloom-owned-custody-fixture.exe");
            let mut staged = OpenOptions::new()
                .write(true)
                .create_new(true)
                .open(&executable)
                .unwrap();
            staged.write_all(&bytes).unwrap();
            staged.sync_all().unwrap();
            drop(staged);
            assert_eq!(fs::read(&executable).unwrap(), bytes);
            assert_eq!(info(&executable).2, 1);
            Self {
                profile,
                executable,
            }
        }
        fn start(&self, mode: &str) -> Process {
            Process::spawn(
                &self.executable,
                json!({"schema_version":1,"profile":self.profile,"mode":mode}),
            )
        }
        fn active(&self) -> Vec<u8> {
            fs::read(self.profile.join("runtime-custody.active")).unwrap()
        }
        fn lock(&self) -> (u32, u64, u32, u64) {
            info(&self.profile.join("runtime-custody.lock"))
        }
    }
    impl Drop for Fixture {
        fn drop(&mut self) {
            let workbench = normalize(
                &fs::canonicalize(
                    Path::new(env!("CARGO_MANIFEST_DIR"))
                        .parent()
                        .unwrap()
                        .parent()
                        .unwrap()
                        .join(".workbench"),
                )
                .unwrap(),
            );
            assert_eq!(self.profile.parent(), Some(workbench.as_path()));
            assert!(
                self.profile
                    .file_name()
                    .unwrap()
                    .to_str()
                    .unwrap()
                    .starts_with("profile-custody-process-")
            );
            assert_eq!(
                normalize(&fs::canonicalize(&self.profile).unwrap()),
                self.profile
            );
            // Explicit owned-test teardown; this is not an unresolved-state API.
            // Confirmed child exit can precede final Windows image-map release.
            // Retry only sharing/lock violations; actual deletion is required.
            let deadline = Instant::now() + WAIT;
            loop {
                assert_eq!(
                    normalize(&fs::canonicalize(&self.profile).unwrap()),
                    self.profile
                );
                match fs::remove_dir_all(&self.profile) {
                    Ok(()) => break,
                    Err(error)
                        if matches!(error.raw_os_error(), Some(32 | 33))
                            && Instant::now() < deadline =>
                    {
                        thread::sleep(Duration::from_millis(10));
                    }
                    Err(error) => panic!("owned fixture removal failed: {error}"),
                }
            }
        }
    }

    #[test]
    fn fixture_removal_requires_actual_deletion_after_transient_file_lock() {
        use std::os::windows::fs::OpenOptionsExt;
        let fixture = Fixture::new();
        let directory = fixture.profile.clone();
        let path = directory.join("owned-transient-lock.fixture");
        fs::write(&path, b"owned fixture").unwrap();
        let held = OpenOptions::new()
            .read(true)
            .share_mode(windows_sys::Win32::Storage::FileSystem::FILE_SHARE_READ)
            .open(path)
            .unwrap();
        let release = thread::spawn(move || {
            thread::sleep(Duration::from_millis(100));
            drop(held);
        });
        let removed = std::panic::catch_unwind(|| drop(fixture));
        release.join().unwrap();
        assert!(
            removed.is_ok(),
            "transient file lock must not fail teardown"
        );
        assert!(!directory.try_exists().unwrap());
    }

    struct Process {
        child: Child,
        input: Option<ChildStdin>,
        lines: mpsc::Receiver<Result<Value, ()>>,
        threads: Vec<JoinHandle<()>>,
        diagnostics: mpsc::Receiver<Vec<u8>>,
        exited: Option<ExitStatus>,
    }
    impl Process {
        fn spawn(executable: &Path, bootstrap: Value) -> Self {
            let mut bytes = serde_json::to_vec(&bootstrap).unwrap();
            bytes.push(b'\n');
            assert!(bytes.len() <= 8192);
            let (send, lines) = mpsc::sync_channel(4);
            let (error_send, diagnostics) = mpsc::sync_channel(1);
            let mut command = Command::new(executable);
            command
                .env_clear()
                .stdin(Stdio::piped())
                .stdout(Stdio::piped())
                .stderr(Stdio::piped());
            for key in ["SystemRoot", "WINDIR", "TEMP", "TMP"] {
                if let Some(value) = std::env::var_os(key) {
                    command.env(key, value);
                }
            }
            use std::os::windows::process::CommandExt;
            command.creation_flags(0x0800_0000);
            // Install the child owner immediately. Any later setup, thread or
            // bootstrap-write panic now confirms kill/wait through this guard.
            let mut process = Self {
                child: command.spawn().expect("Owned custody fixture process"),
                input: None,
                lines,
                threads: Vec::new(),
                diagnostics,
                exited: None,
            };
            process.input = process.child.stdin.take();
            let output = process.child.stdout.take().unwrap();
            let mut errors = process.child.stderr.take().unwrap();
            process.threads.push(thread::spawn(move || {
                let mut reader = BufReader::new(output);
                loop {
                    let mut bytes = Vec::new();
                    let result = Read::by_ref(&mut reader)
                        .take(1025)
                        .read_until(b'\n', &mut bytes);
                    if matches!(result, Ok(0)) {
                        break;
                    }
                    let value =
                        if result.is_ok() && bytes.len() <= 1024 && bytes.last() == Some(&b'\n') {
                            serde_json::from_slice(&bytes).map_err(|_| ())
                        } else {
                            Err(())
                        };
                    let failed = value.is_err();
                    if send.try_send(value).is_err() || failed {
                        break;
                    }
                }
            }));
            process.threads.push(thread::spawn(move || {
                let mut bytes = Vec::new();
                let _ = errors.by_ref().take(1025).read_to_end(&mut bytes);
                let _ = error_send.try_send(bytes);
            }));
            let input = process.input.as_mut().unwrap();
            input.write_all(&bytes).unwrap();
            input.flush().unwrap();
            process
        }
        fn message(&self, status: &str) {
            let value = self
                .lines
                .recv_timeout(WAIT)
                .expect("Bounded owned fixture reply")
                .expect("Bounded JSON reply");
            assert_eq!(value, json!({"status":status}));
        }
        fn eof(&mut self) {
            self.input.take();
        }
        fn wait(&mut self) -> ExitStatus {
            let deadline = Instant::now() + WAIT;
            while self.exited.is_none() {
                self.exited = self.child.try_wait().unwrap();
                if self.exited.is_some() {
                    break;
                }
                assert!(
                    Instant::now() < deadline,
                    "Owned fixture failed bounded exit"
                );
                thread::sleep(Duration::from_millis(5));
            }
            self.exited.unwrap()
        }
        fn finish(&mut self, code: i32) {
            assert_eq!(self.wait().code(), Some(code));
            for thread in self.threads.drain(..) {
                thread.join().unwrap();
            }
            assert_eq!(self.diagnostics.recv_timeout(WAIT).unwrap(), b"");
        }
        fn kill(&mut self) {
            assert!(self.child.try_wait().unwrap().is_none());
            self.child.kill().unwrap();
            assert!(!self.wait().success());
            for thread in self.threads.drain(..) {
                thread.join().unwrap();
            }
            assert_eq!(self.diagnostics.recv_timeout(WAIT).unwrap(), b"");
        }
    }
    impl Drop for Process {
        fn drop(&mut self) {
            self.input.take();
            if self.exited.is_none() {
                let _ = self.child.kill();
                let deadline = Instant::now() + WAIT;
                loop {
                    match self.child.try_wait() {
                        Ok(Some(status)) => {
                            self.exited = Some(status);
                            break;
                        }
                        _ if Instant::now() < deadline => thread::sleep(Duration::from_millis(5)),
                        _ => break,
                    }
                }
            }
            if self.exited.is_some() {
                for thread in self.threads.drain(..) {
                    let _ = thread.join();
                }
            }
            if !thread::panicking() {
                assert!(
                    self.exited.is_some(),
                    "Owned fixture process cleanup unconfirmed"
                );
            }
        }
    }

    #[test]
    fn actual_two_process_contention_preserves_one_stable_lock_and_clean_release() {
        let fixture = Fixture::new();
        let mut owner = fixture.start("clean");
        owner.message("acquired");
        let stable = fixture.lock();
        assert_eq!((stable.2, stable.3), (1, 0));
        let mut contender = fixture.start("clean");
        contender.message("busy");
        contender.finish(3);
        assert_eq!(fixture.lock(), stable);
        assert!(!fixture.profile.join("runtime-custody.active").exists());
        owner.eof();
        owner.message("released");
        owner.finish(0);
        let mut next = fixture.start("clean");
        next.message("acquired");
        next.eof();
        next.message("released");
        next.finish(0);
        assert_eq!(fixture.lock(), stable);
    }

    #[test]
    fn actual_clean_owner_abrupt_death_releases_only_its_os_reservation() {
        let fixture = Fixture::new();
        let mut owner = fixture.start("clean");
        owner.message("acquired");
        let stable = fixture.lock();
        owner.kill();
        assert!(!fixture.profile.join("runtime-custody.active").exists());
        let mut next = fixture.start("clean");
        next.message("acquired");
        next.eof();
        next.message("released");
        next.finish(0);
        assert_eq!(fixture.lock(), stable);
    }

    #[test]
    fn actual_active_owner_drop_or_abrupt_death_retains_exact_unresolved_record() {
        for abrupt in [false, true] {
            let fixture = Fixture::new();
            let mut owner = fixture.start("active");
            owner.message("active");
            let before = fixture.active();
            let stable = fixture.lock();
            assert!(before.len() <= 4096);
            let parsed: Value = serde_json::from_slice(&before).unwrap();
            assert!(parsed.is_object());
            let mut contender = fixture.start("clean");
            contender.message("busy");
            contender.finish(3);
            assert_eq!(fixture.active(), before);
            if abrupt {
                owner.kill();
            } else {
                owner.eof();
                owner.message("released");
                owner.finish(0);
            }
            assert_eq!(fixture.active(), before);
            let mut restarted = fixture.start("clean");
            restarted.message("unresolved");
            restarted.finish(4);
            assert_eq!(fixture.active(), before);
            assert_eq!(fixture.lock(), stable);
        }
    }

    #[test]
    fn actual_live_confirmed_completion_clears_only_the_active_record() {
        let fixture = Fixture::new();
        let mut owner = fixture.start("complete");
        owner.message("active");
        let stable = fixture.lock();
        let mut contender = fixture.start("clean");
        contender.message("busy");
        contender.finish(3);
        owner.eof();
        owner.message("completed");
        owner.finish(0);
        assert!(!fixture.profile.join("runtime-custody.active").exists());
        assert_eq!(fixture.lock(), stable);
        let mut next = fixture.start("clean");
        next.message("acquired");
        next.eof();
        next.message("released");
        next.finish(0);
    }

    #[test]
    fn actual_incomplete_live_report_preserves_bytes_and_permits_confirmed_retry() {
        let fixture = Fixture::new();
        let mut owner = fixture.start("retry");
        owner.message("incomplete");
        let before = fixture.active();
        let stable = fixture.lock();
        let mut contender = fixture.start("clean");
        contender.message("busy");
        contender.finish(3);
        assert_eq!(fixture.active(), before);
        owner.eof();
        owner.message("completed");
        owner.finish(0);
        assert!(!fixture.profile.join("runtime-custody.active").exists());
        assert_eq!(fixture.lock(), stable);
        let mut next = fixture.start("clean");
        next.message("acquired");
        next.eof();
        next.message("released");
        next.finish(0);
    }

    #[test]
    fn actual_completed_owner_keeps_os_lock_after_active_record_removal_until_drop() {
        let fixture = Fixture::new();
        let mut owner = fixture.start("complete_held");
        owner.message("completed");
        assert!(!fixture.profile.join("runtime-custody.active").exists());
        let stable = fixture.lock();
        let mut contender = fixture.start("clean");
        contender.message("busy");
        contender.finish(3);
        assert_eq!(fixture.lock(), stable);
        owner.eof();
        owner.message("released");
        owner.finish(0);
        let mut next = fixture.start("clean");
        next.message("acquired");
        next.eof();
        next.message("released");
        next.finish(0);
        assert_eq!(fixture.lock(), stable);
    }
}

#[cfg(not(windows))]
#[test]
fn custody_fixture_explicitly_fails_closed_without_windows() {
    use std::{
        process::{Command, Stdio},
        thread,
        time::{Duration, Instant},
    };
    let mut child = Command::new(env!("CARGO_BIN_EXE_tweakloom-owned-custody-fixture"))
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .spawn()
        .unwrap();
    let deadline = Instant::now() + Duration::from_secs(3);
    while child.try_wait().unwrap().is_none() {
        if Instant::now() >= deadline {
            let _ = child.kill();
            let cleanup = Instant::now() + Duration::from_secs(3);
            while child.try_wait().unwrap().is_none() {
                assert!(
                    Instant::now() < cleanup,
                    "Owned non-Windows fixture cleanup unconfirmed"
                );
                thread::sleep(Duration::from_millis(5));
            }
            let _ = child.wait();
            panic!("Owned non-Windows fixture did not fail closed");
        }
        thread::sleep(Duration::from_millis(5));
    }
    let output = child.wait_with_output().unwrap();
    assert_eq!(output.status.code(), Some(2));
    assert!(output.stdout.is_empty() && output.stderr.is_empty());
}
