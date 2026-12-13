//! Real private-process custody checks. Fixtures never attach to a game.
#[cfg(windows)]
mod windows {
    use serde_json::{Value, json};
    use sha2::{Digest, Sha256};
    use std::{
        fs,
        io::{Read, Write},
        os::windows::io::AsRawHandle,
        path::PathBuf,
        process::{Child, Command, Stdio},
        sync::atomic::{AtomicBool, AtomicU64, Ordering},
        thread,
        time::{Duration, Instant, SystemTime, UNIX_EPOCH},
    };
    use windows_sys::Win32::System::Pipes::{GetNamedPipeInfo, PeekNamedPipe};

    static NEXT: AtomicU64 = AtomicU64::new(0);
    static UNCONFIRMED_CHILD: AtomicBool = AtomicBool::new(false);
    const SESSION: &str = "0123456789abcdef0123456789abcdef";

    struct Fixture {
        root: PathBuf,
        directory: PathBuf,
        digest: String,
    }

    struct OwnedChild(Option<Child>);
    impl std::ops::Deref for OwnedChild {
        type Target = Child;
        fn deref(&self) -> &Child {
            self.0.as_ref().unwrap()
        }
    }
    impl std::ops::DerefMut for OwnedChild {
        fn deref_mut(&mut self) -> &mut Child {
            self.0.as_mut().unwrap()
        }
    }
    impl Drop for OwnedChild {
        fn drop(&mut self) {
            if let Some(child) = self.0.as_mut() {
                let until = Instant::now() + Duration::from_secs(3);
                loop {
                    if matches!(child.try_wait(), Ok(Some(_))) {
                        return;
                    }
                    let _ = child.kill();
                    if Instant::now() >= until {
                        break;
                    }
                    thread::sleep(Duration::from_millis(5));
                }
                // Failed containment is never a license to remove the fixture
                // namespace or claim the owned process has closed.
                UNCONFIRMED_CHILD.store(true, Ordering::SeqCst);
                assert!(
                    thread::panicking(),
                    "owned guardian termination unconfirmed"
                );
            }
        }
    }

    impl Fixture {
        fn new(image: bool) -> Self {
            let root = fs::canonicalize(
                PathBuf::from(env!("CARGO_MANIFEST_DIR")).join("../../.workbench"),
            )
            .unwrap();
            let directory = root.join(format!(
                "windows-guardian-test-{}-{}-{}",
                std::process::id(),
                SystemTime::now()
                    .duration_since(UNIX_EPOCH)
                    .unwrap()
                    .as_nanos(),
                NEXT.fetch_add(1, Ordering::Relaxed)
            ));
            fs::create_dir(&directory).unwrap();
            // Own the generated namespace before any copy/hash/setup can fail.
            let mut fixture = Self {
                root,
                directory,
                digest: String::new(),
            };
            fs::copy(
                env!("CARGO_BIN_EXE_tweakloom-lua-guardian"),
                fixture.directory.join("tweakloom-lua-guardian.exe"),
            )
            .unwrap();
            let bytes = fs::read(env!("CARGO_BIN_EXE_tweakloom-trainer-host")).unwrap();
            fixture.digest = format!("{:x}", Sha256::digest(&bytes));
            if image {
                fs::write(fixture.directory.join("tweakloom-trainer-host.exe"), bytes).unwrap();
            }
            fixture
        }

        fn spawn(&self) -> OwnedChild {
            self.spawn_arguments(&[])
        }

        fn spawn_arguments(&self, arguments: &[&str]) -> OwnedChild {
            OwnedChild(Some(
                Command::new(self.directory.join("tweakloom-lua-guardian.exe"))
                    .args(arguments)
                    .env_clear()
                    .env("SystemRoot", std::env::var_os("SystemRoot").unwrap())
                    .stdin(Stdio::piped())
                    .stdout(Stdio::piped())
                    .stderr(Stdio::piped())
                    .spawn()
                    .unwrap(),
            ))
        }

        fn bootstrap(&self) -> Value {
            json!({"schema_version":1,"session_id":SESSION,"worker_sha256":self.digest})
        }
    }

    impl Drop for Fixture {
        fn drop(&mut self) {
            // Every case confirms its own child termination before fixture removal.
            if UNCONFIRMED_CHILD.load(Ordering::SeqCst) {
                return;
            }
            let resolved = fs::canonicalize(&self.directory).unwrap();
            assert_eq!(resolved.parent(), Some(self.root.as_path()));
            assert_eq!(resolved, self.directory);
            // Positive process exit precedes this point, but Windows can keep
            // an image/file briefly busy during final teardown. Retry only the
            // observed sharing/lock violations, within a fixed cleanup budget.
            // A persistent lock still fails and retains the owned namespace.
            let deadline = Instant::now() + Duration::from_secs(3);
            loop {
                match fs::remove_dir_all(&resolved) {
                    Ok(()) => break,
                    Err(error)
                        if matches!(error.raw_os_error(), Some(32 | 33))
                            && Instant::now() < deadline =>
                    {
                        let checked = fs::canonicalize(&self.directory).unwrap();
                        assert_eq!(checked, resolved);
                        thread::sleep(Duration::from_millis(5));
                    }
                    Err(error) => panic!("owned fixture removal failed: {error}"),
                }
            }
        }
    }

    #[test]
    fn fixture_removal_waits_for_a_transient_owned_file_lock() {
        use std::os::windows::fs::OpenOptionsExt;
        let fixture = Fixture::new(false);
        let directory = fixture.directory.clone();
        let root = fixture.root.clone();
        let path = directory.join("owned-transient-lock.fixture");
        fs::write(&path, b"owned cleanup regression fixture").unwrap();
        let held = fs::OpenOptions::new()
            .read(true)
            .share_mode(windows_sys::Win32::Storage::FileSystem::FILE_SHARE_READ)
            .open(path)
            .unwrap();
        let result = thread::scope(|scope| {
            scope.spawn(move || {
                thread::sleep(Duration::from_millis(50));
                drop(held);
            });
            std::panic::catch_unwind(|| drop(fixture))
        });
        // Even the intentional RED must retire its lock and clean its exact
        // owned directory; this does not convert that failure into a pass.
        if result.is_err() {
            let actual = fs::canonicalize(&directory).unwrap();
            assert_eq!(actual.parent(), Some(root.as_path()));
            fs::remove_dir_all(actual).unwrap();
        }
        assert!(
            result.is_ok(),
            "fixture cleanup failed on a transient owned lock"
        );
        assert!(!directory.exists());
    }

    fn send(child: &mut Child, value: &Value) {
        let input = child.stdin.as_mut().unwrap();
        serde_json::to_writer(&mut *input, value).unwrap();
        input.write_all(b"\n").unwrap();
        input.flush().unwrap();
    }

    fn read_available(
        pipe: &mut (impl Read + AsRawHandle),
        bytes: &mut Vec<u8>,
        limit: usize,
    ) -> usize {
        let mut available = 0;
        let success = unsafe {
            PeekNamedPipe(
                pipe.as_raw_handle(),
                std::ptr::null_mut(),
                0,
                std::ptr::null_mut(),
                &mut available,
                std::ptr::null_mut(),
            )
        };
        if success == 0 {
            assert!(matches!(
                std::io::Error::last_os_error().raw_os_error(),
                Some(109 | 232 | 233)
            ));
            return 0;
        }
        if available == 0 {
            return 0;
        }
        assert!(
            bytes.len().saturating_add(available as usize) <= limit,
            "bounded owned pipe output"
        );
        let mut chunk = vec![0; (available as usize).min(64 * 1024)];
        let count = pipe.read(&mut chunk).unwrap();
        bytes.extend_from_slice(&chunk[..count]);
        count
    }

    fn finish(owner: OwnedChild) -> (std::process::ExitStatus, Vec<u8>, Vec<u8>) {
        finish_input(owner, true)
    }

    fn finish_input(
        mut owner: OwnedChild,
        close_input: bool,
    ) -> (std::process::ExitStatus, Vec<u8>, Vec<u8>) {
        let child = owner.0.as_mut().unwrap();
        if close_input {
            drop(child.stdin.take());
        }
        let mut stdout = child.stdout.take().unwrap();
        let mut stderr = child.stderr.take().unwrap();
        let mut out = vec![];
        let mut err = vec![];
        let deadline = Instant::now() + Duration::from_secs(5);
        let status = loop {
            read_available(&mut stdout, &mut out, 1024 * 1024);
            read_available(&mut stderr, &mut err, 1024);
            if let Some(status) = child.try_wait().unwrap() {
                break status;
            }
            if Instant::now() >= deadline {
                let _ = child.kill();
                panic!("guardian failed bounded owned-process cleanup");
            }
            thread::sleep(Duration::from_millis(5));
        };
        while read_available(&mut stdout, &mut out, 1024 * 1024) != 0 {}
        while read_available(&mut stderr, &mut err, 1024) != 0 {}
        (status, out, err)
    }

    fn reply(child: &mut OwnedChild) -> Value {
        let mut bytes = vec![];
        let until = Instant::now() + Duration::from_secs(5);
        loop {
            read_available(child.stdout.as_mut().unwrap(), &mut bytes, 32 * 1024);
            if bytes.ends_with(b"\n") {
                return serde_json::from_slice(&bytes).unwrap();
            }
            assert!(Instant::now() < until, "owned guardian reply deadline");
            thread::sleep(Duration::from_millis(2));
        }
    }

    fn receipt(bytes: &[u8]) {
        assert!(bytes.len() <= 512 && bytes.ends_with(b"\n"));
        assert_eq!(
            serde_json::from_slice::<Value>(bytes).unwrap(),
            json!({"schema_version":2,"session_id":SESSION,"status":"closed","worker_exited":true,"job_empty":true,"io_closed":true})
        );
    }

    fn program(source: &str) -> Value {
        let value = json!({"kind":"number","default":50,"min":0,"max":100,"step":1});
        json!({
            "abi":"tweakloom-lua54-v1", "release_id":"11111111111111111111111111111111",
            "source":source, "source_sha256":format!("{:x}",Sha256::digest(source.as_bytes())),
            "document":{"schema_version":1,
                "controls":[{"id":"health","label":"Health","description":"","required_benefits":[],"bindings":["health"],"value":value}],
                "bindings":[{"id":"health","value":value}]}
        })
    }

    #[test]
    fn relays_real_lua_and_proves_cleanup() {
        let fixture = Fixture::new(true);
        let mut child = fixture.spawn();
        send(&mut child, &fixture.bootstrap());
        send(
            &mut child,
            &json!({"op":"init","request_id":1,"program":program("return {on_start=function() return {} end,on_set=function() return {} end,on_stop=function() return {} end}")}),
        );
        assert_eq!(reply(&mut child), json!({"request_id":1,"status":"ready"}));
        let (status, output, error) = finish(child);
        assert!(status.success());
        assert!(output.is_empty());
        receipt(&error);
    }

    #[test]
    fn valid_bootstrap_with_missing_image_proves_empty_custody() {
        let fixture = Fixture::new(false);
        let mut child = fixture.spawn();
        send(&mut child, &fixture.bootstrap());
        let (status, output, error) = finish(child);
        assert!(status.success());
        assert!(output.is_empty());
        receipt(&error);
    }

    #[test]
    fn missing_image_with_parent_input_held_open_still_joins_the_started_input_monitor() {
        let fixture = Fixture::new(false);
        let mut child = fixture.spawn();
        send(&mut child, &fixture.bootstrap());
        // No EOF: the already-started parent reader must be canceled/joined even
        // though no Lua child was created. Exit alone is not the IO assertion.
        let (status, output, error) = finish_input(child, false);
        assert!(status.success());
        assert!(output.is_empty());
        receipt(&error);
    }

    #[test]
    fn worker_initialization_exit_with_parent_input_open_requires_joint_v2_proof() {
        let fixture = Fixture::new(true);
        let mut child = fixture.spawn();
        send(&mut child, &fixture.bootstrap());
        let mut definition = program("return {on_set=function() return {} end}");
        definition["source_sha256"] = json!("0".repeat(64));
        send(
            &mut child,
            &json!({"op":"init","request_id":1,"program":definition}),
        );
        // The relay accepts this bounded init shape; the actual worker rejects
        // its source binding and exits. Parent input remains open throughout.
        let (status, output, error) = finish_input(child, false);
        assert!(status.success());
        assert_eq!(
            serde_json::from_slice::<Value>(&output).unwrap(),
            json!({"request_id":1,"status":"error","code":"invalid_program"})
        );
        receipt(&error);
    }

    #[test]
    fn malformed_bootstrap_never_emits_a_positive_receipt() {
        let fixture = Fixture::new(false);
        let valid = serde_json::to_string(&fixture.bootstrap()).unwrap();
        let mut cases = vec![
            b"{}\n".to_vec(),
            b"{\"schema_version\":1,\"schema_version\":1}\n".to_vec(),
            vec![b'x'; 513],
            b"\xff\n".to_vec(),
        ];
        for changed in [
            valid.replace("\"schema_version\":1", "\"schema_version\":1.0"),
            valid.replace(
                "\"schema_version\":1",
                "\"schema_version\":1,\"path\":\"private-value\"",
            ),
            valid.replace(
                "\"schema_version\":1",
                "\"schema_version\":1,\"schema_version\":1",
            ),
            valid.replace(SESSION, &SESSION.to_uppercase()),
            format!("\u{feff}{valid}"),
        ] {
            cases.push(format!("{changed}\n").into_bytes());
        }
        for bytes in cases {
            let mut child = fixture.spawn();
            child.stdin.as_mut().unwrap().write_all(&bytes).unwrap();
            let (status, output, error) = finish(child);
            assert!(!status.success());
            assert!(output.is_empty() && error.is_empty());
        }
    }

    #[test]
    fn arguments_are_rejected_before_valid_bootstrap() {
        let fixture = Fixture::new(true);
        let child = fixture.spawn_arguments(&["--worker", "private-path"]);
        let (status, output, error) = finish(child);
        assert!(!status.success());
        assert!(output.is_empty() && error.is_empty());
    }

    #[test]
    fn wrong_digest_cannot_start_the_fixed_sibling() {
        let fixture = Fixture::new(true);
        let mut child = fixture.spawn();
        let mut value = fixture.bootstrap();
        value["worker_sha256"] = Value::String("0".repeat(64));
        send(&mut child, &value);
        let (status, output, error) = finish(child);
        assert!(status.success());
        assert!(output.is_empty());
        receipt(&error);
    }

    #[test]
    fn linked_image_is_rejected_even_with_matching_hash() {
        let fixture = Fixture::new(true);
        fs::hard_link(
            fixture.directory.join("tweakloom-trainer-host.exe"),
            fixture.directory.join("other.exe"),
        )
        .unwrap();
        let mut child = fixture.spawn();
        send(&mut child, &fixture.bootstrap());
        let (status, output, error) = finish(child);
        assert!(status.success());
        assert!(output.is_empty());
        receipt(&error);
    }

    #[test]
    fn eof_terminates_a_real_lua_blocking_c_callback() {
        let fixture = Fixture::new(true);
        let mut child = fixture.spawn();
        send(&mut child, &fixture.bootstrap());
        let source = "return {on_set=function() return {} end,on_start=function() string.find(string.rep('a',10000),string.rep('a*',32)..'b'); return {} end}";
        send(
            &mut child,
            &json!({"op":"init","request_id":1,"program":program(source)}),
        );
        assert_eq!(reply(&mut child), json!({"request_id":1,"status":"ready"}));
        send(
            &mut child,
            &json!({"op":"execute","request_id":2,"action":{"kind":"start"},"snapshot":[{"binding":"health","value":50}],"grants":[]}),
        );
        thread::sleep(Duration::from_millis(100));
        let started = Instant::now();
        let (status, output, error) = finish(child);
        assert!(status.success());
        assert!(started.elapsed() < Duration::from_secs(3));
        assert!(output.is_empty());
        receipt(&error);
    }

    #[test]
    fn invalid_command_is_never_forwarded_as_private_diagnostics() {
        let fixture = Fixture::new(true);
        let mut child = fixture.spawn();
        send(&mut child, &fixture.bootstrap());
        send(
            &mut child,
            &json!({"op":"init","request_id":1,"program":program("return {on_set=function() return {} end}")}),
        );
        assert_eq!(reply(&mut child), json!({"request_id":1,"status":"ready"}));
        child
            .stdin
            .as_mut()
            .unwrap()
            .write_all(b"{\"private-path-token\":\"private-data\"}\n")
            .unwrap();
        let (status, output, error) = finish(child);
        assert!(status.success());
        assert!(output.is_empty());
        receipt(&error);
    }

    fn pressured_parent_stdout(fixture: &Fixture) -> OwnedChild {
        let mut child = fixture.spawn();
        send(&mut child, &fixture.bootstrap());
        let source = "local function effects() local r={}; for i=1,64 do r[i]={binding='binding-'..i,value=string.rep('x',256)} end; return r end; return {on_set=effects,on_start=effects}";
        let value = json!({"kind":"text","default":"","max_length":256});
        let bindings: Vec<Value> = (1..=64)
            .map(|index| json!({"id":format!("binding-{index}"),"value":value}))
            .collect();
        let names: Vec<String> = (1..=64).map(|index| format!("binding-{index}")).collect();
        let mut definition = program(source);
        definition["document"] = json!({"schema_version":1,"controls":[{"id":"text","label":"Text","description":"","required_benefits":[],"bindings":names,"value":value}],"bindings":bindings});
        send(
            &mut child,
            &json!({"op":"init","request_id":1,"program":definition}),
        );
        assert_eq!(reply(&mut child), json!({"request_id":1,"status":"ready"}));
        let snapshot: Vec<Value> = (1..=64)
            .map(|index| json!({"binding":format!("binding-{index}"),"value":""}))
            .collect();
        let effects: Vec<Value> = (1..=64)
            .map(|index| json!({"binding":format!("binding-{index}"),"value":"x".repeat(256)}))
            .collect();
        let mut expected_total = 0;
        let mut preceding_total = 0;
        let mut expected_bytes = vec![];
        let mut available = 0;
        let mut current_id = 0;
        for id in 2..=66 {
            current_id = id;
            preceding_total = expected_total;
            let action = if id == 2 {
                json!({"kind":"start"})
            } else {
                json!({"kind":"set","control_id":"text","value":"x"})
            };
            send(
                &mut child,
                &json!({"op":"execute","request_id":id,"action":action,"snapshot":snapshot,"grants":[]}),
            );
            expected_bytes.extend(
                serde_json::to_vec(&json!({"request_id":id,"status":"ok","effects":effects}))
                    .unwrap(),
            );
            expected_bytes.push(b'\n');
            expected_total = expected_bytes.len();
            let deadline = Instant::now() + Duration::from_millis(500);
            loop {
                assert_ne!(
                    unsafe {
                        PeekNamedPipe(
                            child.stdout.as_ref().unwrap().as_raw_handle(),
                            std::ptr::null_mut(),
                            0,
                            std::ptr::null_mut(),
                            &mut available,
                            std::ptr::null_mut(),
                        )
                    },
                    0
                );
                if available as usize >= expected_total || Instant::now() >= deadline {
                    break;
                }
                thread::sleep(Duration::from_millis(5));
            }
            // Inspect complete preceding responses without consuming their
            // bytes; dispatch the next request only after its predecessor exists.
            if (available as usize) < expected_total {
                break;
            }
        }
        let (mut flags, mut output_capacity, mut input_capacity) = (0, 0, 0);
        assert_ne!(
            unsafe {
                GetNamedPipeInfo(
                    child.stdout.as_ref().unwrap().as_raw_handle(),
                    &mut flags,
                    &mut output_capacity,
                    &mut input_capacity,
                    std::ptr::null_mut(),
                )
            },
            0
        );
        // Observe buffered unread replies and an outstanding expected response.
        // Windows may leave only the preceding complete reply visible here;
        // Peek does not prove an exact pending write or its completion. The
        // lifetime's owned-pipe unit tests establish that stronger IO property.
        assert!(
            available > 0 && (available as usize) < expected_total,
            "fixture never filled parent output: available={available} preceding={preceding_total} expected={expected_total} id={current_id} status={:?} flags={flags} out_capacity={output_capacity} in_capacity={input_capacity}",
            child.try_wait().unwrap()
        );
        let mut prefix = vec![0; available as usize];
        let mut copied = 0;
        assert_ne!(
            unsafe {
                PeekNamedPipe(
                    child.stdout.as_ref().unwrap().as_raw_handle(),
                    prefix.as_mut_ptr().cast(),
                    prefix.len() as u32,
                    &mut copied,
                    std::ptr::null_mut(),
                    std::ptr::null_mut(),
                )
            },
            0
        );
        prefix.truncate(copied as usize);
        assert_eq!(prefix, expected_bytes[..copied as usize]);
        child
    }

    fn finish_with_stdout_unread(child: &mut OwnedChild) -> Vec<u8> {
        let deadline = Instant::now() + Duration::from_secs(3);
        let status = loop {
            if let Some(status) = child.try_wait().unwrap() {
                break status;
            }
            assert!(
                Instant::now() < deadline,
                "blocked stdout prevented guardian exit"
            );
            thread::sleep(Duration::from_millis(5));
        };
        assert!(status.success());
        let mut error = vec![];
        while read_available(child.stderr.as_mut().unwrap(), &mut error, 512) != 0 {}
        error
    }

    #[test]
    fn parent_stdout_backpressure_never_prevents_eof_cleanup_or_exit() {
        let fixture = Fixture::new(true);
        let mut child = pressured_parent_stdout(&fixture);
        drop(child.stdin.take());
        let error = finish_with_stdout_unread(&mut child);
        receipt(&error);
        // Output has intentionally remained unread until confirmed exit.
    }

    #[test]
    fn malformed_input_with_stdout_held_unread_still_requires_all_relay_threads_closed() {
        let fixture = Fixture::new(true);
        let mut child = pressured_parent_stdout(&fixture);
        child
            .stdin
            .as_mut()
            .unwrap()
            .write_all(b"{\"private-path-token\":\"private-data\"}\n")
            .unwrap();
        // Keep stdin open and stdout unread. The independently observed framing
        // fault must stop both parent-input and blocked parent-output work.
        let error = finish_with_stdout_unread(&mut child);
        assert!(child.stdin.is_some());
        receipt(&error);
    }
}

#[cfg(not(windows))]
#[test]
fn unsupported_platform_fails_closed() {
    let output = std::process::Command::new(env!("CARGO_BIN_EXE_tweakloom-lua-guardian"))
        .output()
        .unwrap();
    assert!(!output.status.success());
    assert!(output.stdout.is_empty() && output.stderr.is_empty());
}
