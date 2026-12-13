//! Real private-pipe storage leases, using only generated owned profiles.
#[test]
fn service_entry_is_available_without_diagnostics_api() {
    let _entry: fn() -> i32 = tweakloom_trainer_host::profile_custodian::run;
}

#[cfg(windows)]
mod windows {
    use serde_json::{Value, json};
    use std::{
        fs,
        io::{BufRead, BufReader, Read, Write},
        ops::{Deref, DerefMut},
        path::{Path, PathBuf},
        process::{Child, ChildStdin, Command, Stdio},
        sync::{
            atomic::{AtomicBool, AtomicU64, Ordering},
            mpsc,
        },
        thread,
        time::{Duration, Instant, SystemTime, UNIX_EPOCH},
    };
    use tweakloom_trainer_host::profile_custody::{CustodyError, ProfileGate};
    const SESSION: &str = "aabbccddeeff00112233445566778899";
    static NEXT: AtomicU64 = AtomicU64::new(0);
    static UNKNOWN_CHILD: AtomicBool = AtomicBool::new(false);

    struct Fixture {
        path: PathBuf,
        base: PathBuf,
    }
    impl Fixture {
        fn new() -> Self {
            let root = Path::new(env!("CARGO_MANIFEST_DIR")).join("../../.workbench");
            fs::create_dir_all(&root).unwrap();
            let canonical = fs::canonicalize(&root).unwrap();
            let base = PathBuf::from(
                canonical
                    .to_str()
                    .unwrap()
                    .strip_prefix(r"\\?\")
                    .unwrap_or(canonical.to_str().unwrap()),
            );
            let path = base.join(format!(
                "profile-custodian-unit-{}-{}-{}",
                std::process::id(),
                SystemTime::now()
                    .duration_since(UNIX_EPOCH)
                    .unwrap()
                    .as_nanos(),
                NEXT.fetch_add(1, Ordering::Relaxed)
            ));
            fs::create_dir(&path).unwrap();
            Self { path, base }
        }
        fn active(&self) -> PathBuf {
            self.path.join("runtime-custody.active")
        }
        fn pending(&self) -> PathBuf {
            self.path.join("runtime-custody.storage-pending")
        }
    }
    impl Drop for Fixture {
        fn drop(&mut self) {
            if UNKNOWN_CHILD.load(Ordering::Acquire) {
                return;
            }
            let result = (|| -> std::io::Result<()> {
                let canonical = fs::canonicalize(&self.path)?;
                let resolved = PathBuf::from(
                    canonical
                        .to_str()
                        .unwrap()
                        .strip_prefix(r"\\?\")
                        .unwrap_or(canonical.to_str().unwrap()),
                );
                if resolved != self.path
                    || !resolved.starts_with(&self.base)
                    || !resolved
                        .file_name()
                        .unwrap()
                        .to_str()
                        .unwrap()
                        .starts_with("profile-custodian-unit-")
                {
                    return Err(std::io::ErrorKind::PermissionDenied.into());
                }
                fs::remove_dir_all(&resolved)
            })();
            if !thread::panicking() {
                result.unwrap();
            }
        }
    }
    struct OwnedChild {
        child: Child,
    }
    impl OwnedChild {
        fn spawn(command: &mut Command) -> Self {
            command.spawn().map(|child| Self { child }).unwrap()
        }
        fn close(&mut self) -> bool {
            if self.child.try_wait().ok().flatten().is_none() {
                for _ in 0..3 {
                    let _attempt = self.child.kill();
                    let until = Instant::now() + Duration::from_millis(250);
                    while Instant::now() < until {
                        if self.child.try_wait().ok().flatten().is_some() {
                            break;
                        }
                        thread::sleep(Duration::from_millis(5));
                    }
                    if self.child.try_wait().ok().flatten().is_some() {
                        break;
                    }
                }
            }
            let closed = self.child.try_wait().ok().flatten().is_some();
            if !closed {
                UNKNOWN_CHILD.store(true, Ordering::Release);
            }
            closed
        }
    }
    impl Drop for OwnedChild {
        fn drop(&mut self) {
            let closed = self.close();
            if !thread::panicking() {
                assert!(closed, "owned child cleanup unconfirmed");
            }
        }
    }
    impl Deref for OwnedChild {
        type Target = Child;
        fn deref(&self) -> &Child {
            &self.child
        }
    }
    impl DerefMut for OwnedChild {
        fn deref_mut(&mut self) -> &mut Child {
            &mut self.child
        }
    }
    struct Process {
        child: OwnedChild,
        input: Option<ChildStdin>,
        output: mpsc::Receiver<Vec<u8>>,
        reader: Option<thread::JoinHandle<()>>,
    }
    impl Process {
        fn new() -> Self {
            let mut child = OwnedChild::spawn(
                Command::new(env!("CARGO_BIN_EXE_tweakloom-profile-custodian"))
                    .stdin(Stdio::piped())
                    .stdout(Stdio::piped())
                    .stderr(Stdio::piped()),
            );
            let stdout = child.stdout.take().unwrap();
            let (send, output) = mpsc::sync_channel(8);
            let reader = thread::spawn(move || {
                let mut input = BufReader::new(stdout);
                loop {
                    let mut line = Vec::new();
                    match input.by_ref().take(8193).read_until(b'\n', &mut line) {
                        Ok(0) | Err(_) => break,
                        Ok(_) => {
                            if line.len() > 8192 || send.send(line).is_err() {
                                break;
                            }
                        }
                    }
                }
            });
            Self {
                input: child.stdin.take(),
                child,
                output,
                reader: Some(reader),
            }
        }
        fn send(&mut self, value: Value) {
            self.raw(format!("{value}\n").as_bytes());
        }
        fn raw(&mut self, bytes: &[u8]) {
            self.input.as_mut().unwrap().write_all(bytes).unwrap();
        }
        fn response(&self) -> Value {
            serde_json::from_slice(
                &self
                    .output
                    .recv_timeout(Duration::from_secs(3))
                    .expect("bounded private response"),
            )
            .unwrap()
        }
        fn acquire(profile: &Path, purpose: &str) -> (Self, Value) {
            let mut child = Self::new();
            child.send(json!({"schema_version":1,"session_id":SESSION,"profile":profile,"purpose":purpose}));
            let challenge = child.response();
            assert_eq!(challenge["status"], "challenge");
            child.send(json!({"schema_version":1,"session_id":SESSION,"status":"begin","challenge":challenge["challenge"]}));
            let result = child.response();
            (child, result)
        }
        fn wait(&mut self) -> i32 {
            let end = Instant::now() + Duration::from_secs(3);
            while Instant::now() < end {
                if let Some(status) = self.child.try_wait().unwrap() {
                    self.reader.take().unwrap().join().unwrap();
                    let mut stderr = Vec::new();
                    self.child
                        .stderr
                        .take()
                        .unwrap()
                        .take(8193)
                        .read_to_end(&mut stderr)
                        .unwrap();
                    assert!(stderr.is_empty(), "private process emitted diagnostics");
                    return status.code().unwrap();
                }
                thread::sleep(Duration::from_millis(5));
            }
            panic!("owned custodian exit deadline");
        }
        fn complete(&mut self) {
            self.send(json!({"schema_version":1,"session_id":SESSION,"status":"done"}));
            drop(self.input.take());
            assert_eq!(self.response()["status"], "completed");
            assert_eq!(self.wait(), 0);
        }
    }
    impl Drop for Process {
        fn drop(&mut self) {
            drop(self.input.take());
            let closed = self.child.close();
            if closed && let Some(reader) = self.reader.take() {
                let _joined = reader.join();
            }
            if !thread::panicking() {
                assert!(closed, "owned custodian cleanup unconfirmed");
            }
        }
    }

    #[test]
    fn immediate_child_guard_reaps_on_injected_setup_panic() {
        use std::os::windows::io::{AsRawHandle, FromRawHandle, OwnedHandle};
        use windows_sys::Win32::{
            Foundation::WAIT_OBJECT_0,
            System::Threading::{
                OpenProcess, PROCESS_SYNCHRONIZE, PROCESS_TERMINATE, TerminateProcess,
                WaitForSingleObject,
            },
        };
        let mut held = None;
        let panic = std::panic::catch_unwind(std::panic::AssertUnwindSafe(|| {
            let child = OwnedChild::spawn(
                Command::new("node")
                    .args(["-e", "setInterval(()=>{},1000)"])
                    .stdin(Stdio::null())
                    .stdout(Stdio::null())
                    .stderr(Stdio::null()),
            );
            let raw =
                unsafe { OpenProcess(PROCESS_SYNCHRONIZE | PROCESS_TERMINATE, 0, child.id()) };
            assert!(!raw.is_null());
            held = Some(unsafe { OwnedHandle::from_raw_handle(raw) });
            panic!("injected post-spawn setup failure");
        }));
        assert!(panic.is_err());
        let held = held.unwrap();
        let observed = unsafe { WaitForSingleObject(held.as_raw_handle(), 300) };
        if observed != WAIT_OBJECT_0 {
            let _terminated = unsafe { TerminateProcess(held.as_raw_handle(), 2) };
        }
        let closed = unsafe { WaitForSingleObject(held.as_raw_handle(), 2000) } == WAIT_OBJECT_0;
        if !closed {
            UNKNOWN_CHILD.store(true, Ordering::Release);
        }
        assert!(closed, "owned panic-regression child cleanup unconfirmed");
        assert_eq!(
            observed, WAIT_OBJECT_0,
            "post-spawn unwind left the actual child alive"
        );
    }

    #[test]
    fn actual_peer_mutation_flushes_sealed_fence_and_completes_before_unlock() {
        let fixture = Fixture::new();
        for purpose in ["mutation", "runtime"] {
            let (mut child, result) = Process::acquire(&fixture.path, purpose);
            assert_eq!(result["status"], "acquired");
            let bytes = fs::read(fixture.active()).unwrap();
            assert!(!bytes.is_empty() && bytes.len() <= 8192);
            assert!(
                !bytes
                    .windows(SESSION.len())
                    .any(|part| part == SESSION.as_bytes())
            );
            assert!(matches!(
                ProfileGate::acquire(&fixture.path),
                Err(CustodyError::Busy)
            ));
            child.complete();
            assert!(!fixture.active().exists());
        }
        let (mut read, result) = Process::acquire(&fixture.path, "read");
        assert_eq!(result["status"], "acquired");
        assert!(!fixture.active().exists());
        read.complete();
        assert!(ProfileGate::acquire(&fixture.path).is_ok());
    }

    #[test]
    fn eof_and_extra_final_frame_preserve_the_same_live_owner_fence() {
        for suffix in [b"".as_slice(),b"{\"schema_version\":1,\"session_id\":\"aabbccddeeff00112233445566778899\",\"status\":\"done\"}\n{}\n"] {
            let fixture=Fixture::new();
            let (mut child,result)=Process::acquire(&fixture.path,"mutation");
            assert_eq!(result["status"],"acquired");
            let before=fs::read(fixture.active()).unwrap();
            child.raw(suffix);
            drop(child.input.take());
            assert_eq!(child.wait(),2);
            let (mut retry,result)=Process::acquire(&fixture.path,"mutation");
            assert_eq!(result["status"],"unresolved");
            assert_eq!(retry.wait(),4);
            assert_eq!(fs::read(fixture.active()).unwrap(),before);
        }
    }

    #[test]
    fn bounded_pre_ack_pending_is_recovered_but_partial_active_never_is() {
        let fixture = Fixture::new();
        fs::write(fixture.pending(), b"partial-seal").unwrap();
        let (mut child, result) = Process::acquire(&fixture.path, "mutation");
        assert_eq!(result["status"], "acquired");
        assert!(!fixture.pending().exists());
        child.complete();
        fs::write(fixture.active(), b"partial-unknown").unwrap();
        fs::write(fixture.pending(), b"must-remain").unwrap();
        let (mut child, result) = Process::acquire(&fixture.path, "read");
        assert_eq!(result["status"], "unresolved");
        assert_eq!(child.wait(), 4);
        assert_eq!(fs::read(fixture.active()).unwrap(), b"partial-unknown");
        assert_eq!(fs::read(fixture.pending()).unwrap(), b"must-remain");
    }

    #[test]
    fn challenge_mismatch_does_not_create_a_fence() {
        let fixture = Fixture::new();
        let mut child = Process::new();
        child.send(json!({"schema_version":1,"session_id":SESSION,"profile":fixture.path,"purpose":"mutation"}));
        assert_eq!(child.response()["status"], "challenge");
        child.send(json!({"schema_version":1,"session_id":SESSION,"status":"begin","challenge":"00000000000000000000000000000000"}));
        drop(child.input.take());
        assert_eq!(child.wait(), 2);
        assert!(!fixture.active().exists());
    }

    #[test]
    fn pending_cleanup_refuses_links_directories_and_oversized_entries() {
        for kind in ["link", "directory", "oversized"] {
            let fixture = Fixture::new();
            match kind {
                "link" => {
                    fs::write(fixture.pending(), b"pre-ack").unwrap();
                    fs::hard_link(fixture.pending(), fixture.path.join("other-link")).unwrap();
                }
                "directory" => fs::create_dir(fixture.pending()).unwrap(),
                _ => fs::write(fixture.pending(), vec![7; 8193]).unwrap(),
            }
            let (mut child, result) = Process::acquire(&fixture.path, "read");
            assert_eq!(result["status"], "unresolved");
            assert_eq!(child.wait(), 4);
            assert!(!fixture.active().exists());
            assert!(fixture.pending().exists());
            if kind == "link" {
                assert_eq!(
                    fs::read(fixture.path.join("other-link")).unwrap(),
                    b"pre-ack"
                );
            }
            if kind == "oversized" {
                assert_eq!(fs::read(fixture.pending()).unwrap(), vec![7; 8193]);
            }
        }
    }

    fn exited_node_owner(fixture: &Fixture, purpose: &str) {
        const SCRIPT: &str = r#"
const {spawn}=require('node:child_process');
const [executable,profile,purpose]=process.argv.slice(1);
const session_id='aabbccddeeff00112233445566778899';
const child=spawn(executable,[],{stdio:['pipe','pipe','pipe'],windowsHide:true});
let buffer='';
const deadline=setTimeout(()=>{child.kill();process.exit(98)},3000);
child.on('error',()=>process.exit(97));
child.stderr.on('data',()=>process.exit(96));
child.stdout.on('data',bytes=>{
 buffer+=bytes.toString('utf8');
 if(buffer.length>8192)process.exit(95);
 let end;
 while((end=buffer.indexOf('\n'))>=0){
  const value=JSON.parse(buffer.slice(0,end));buffer=buffer.slice(end+1);
  if(value.status==='challenge')child.stdin.write(JSON.stringify({schema_version:1,session_id,status:'begin',challenge:value.challenge})+'\n');
  else if(value.status==='acquired'){
   clearTimeout(deadline);process.stdout.write('acquired\n',()=>process.exit(0));
  }else process.exit(94);
 }
});
child.stdin.write(JSON.stringify({schema_version:1,session_id,profile,purpose})+'\n');
"#;
        let mut child = OwnedChild::spawn(
            Command::new("node")
                .args([
                    "--input-type=commonjs",
                    "-e",
                    SCRIPT,
                    env!("CARGO_BIN_EXE_tweakloom-profile-custodian"),
                ])
                .arg(&fixture.path)
                .arg(purpose)
                .stdin(Stdio::null())
                .stdout(Stdio::piped())
                .stderr(Stdio::piped()),
        );
        let until = Instant::now() + Duration::from_secs(5);
        let status = loop {
            if let Some(status) = child.try_wait().unwrap() {
                break Some(status);
            }
            if Instant::now() >= until {
                break None;
            }
            thread::sleep(Duration::from_millis(5));
        };
        if status.is_none() {
            let closed = child.close();
            assert!(closed, "owned Node cleanup unconfirmed");
            panic!("owned Node fixture exceeded deadline");
        }
        let mut stdout = Vec::new();
        child
            .stdout
            .take()
            .unwrap()
            .take(8193)
            .read_to_end(&mut stdout)
            .unwrap();
        let mut stderr = Vec::new();
        child
            .stderr
            .take()
            .unwrap()
            .take(8193)
            .read_to_end(&mut stderr)
            .unwrap();
        assert!(
            status.unwrap().success(),
            "owned Node failed private handshake: {:?}; {}",
            status.unwrap().code(),
            String::from_utf8_lossy(&stderr)
        );
        assert_eq!(stdout, b"acquired\n");
        assert!(stderr.is_empty());
        assert!(fixture.active().exists());
    }

    fn acquire_after_owner_exit(profile: &Path, purpose: &str) -> (Process, Value) {
        let until = Instant::now() + Duration::from_secs(3);
        loop {
            let (mut child, result) = Process::acquire(profile, purpose);
            if result["status"] != "busy" {
                return (child, result);
            }
            assert_eq!(child.wait(), 3);
            assert!(Instant::now() < until, "old owned custodian retained lock");
            thread::sleep(Duration::from_millis(10));
        }
    }

    #[test]
    fn actual_node_retirement_recovers_only_mutation_fences() {
        for purpose in ["mutation", "runtime"] {
            let fixture = Fixture::new();
            exited_node_owner(&fixture, purpose);
            let bytes = fs::read(fixture.active()).unwrap();
            let (mut child, result) = acquire_after_owner_exit(&fixture.path, "read");
            if purpose == "mutation" {
                assert_eq!(result["status"], "acquired");
                assert!(!fixture.active().exists());
                child.complete();
            } else {
                assert_eq!(result["status"], "unresolved");
                assert_eq!(child.wait(), 4);
                assert_eq!(fs::read(fixture.active()).unwrap(), bytes);
            }
        }
    }

    #[test]
    fn sealed_owner_record_cannot_be_copied_to_another_profile_or_tampered() {
        let original = Fixture::new();
        exited_node_owner(&original, "mutation");
        let bytes = fs::read(original.active()).unwrap();
        let other = Fixture::new();
        fs::write(other.active(), &bytes).unwrap();
        let (mut denied, result) = Process::acquire(&other.path, "mutation");
        assert_eq!(result["status"], "unresolved");
        assert_eq!(denied.wait(), 4);
        assert_eq!(fs::read(other.active()).unwrap(), bytes);
        let mut corrupt = bytes.clone();
        let last = corrupt.len() - 1;
        corrupt[last] ^= 1;
        fs::write(other.active(), &corrupt).unwrap();
        let (mut denied, result) = Process::acquire(&other.path, "read");
        assert_eq!(result["status"], "unresolved");
        assert_eq!(denied.wait(), 4);
        assert_eq!(fs::read(other.active()).unwrap(), corrupt);
        let (mut recovered, result) = acquire_after_owner_exit(&original.path, "read");
        assert_eq!(result["status"], "acquired");
        recovered.complete();
    }
}
