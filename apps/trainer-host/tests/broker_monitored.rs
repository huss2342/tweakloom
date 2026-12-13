//! Actual owned Windows pipe monitors over the real Broker; no game/Lua/profile proof.
#[cfg(windows)]
mod windows {
    use serde_json::{Value, json};
    use sha2::{Digest, Sha256};
    use std::{
        collections::BTreeMap,
        fs::File,
        io::{Read, Write},
        os::windows::io::{AsRawHandle, FromRawHandle},
        ptr::null_mut,
        sync::{
            Arc, Mutex,
            atomic::{AtomicBool, AtomicUsize, Ordering},
            mpsc,
        },
        thread::{self, JoinHandle},
        time::{Duration, Instant},
    };
    use tweakloom_trainer_host::{
        broker::{
            CleanupStatus, Exchange, ExecutionFence, Target, TargetError, TargetIdentity,
            TargetState,
        },
        broker_service::{ServiceOutcome, serve_monitored_with_fence},
        model::Scalar,
    };
    use windows_sys::Win32::System::{
        IO::CancelSynchronousIo,
        Pipes::{CreatePipe, PeekNamedPipe},
    };

    fn identity() -> TargetIdentity {
        TargetIdentity {
            process_id: 42,
            instance_id: "d".repeat(64),
            game_id: "fixture-broker".into(),
            game_build: "fixture-42".into(),
            mode: "offline".into(),
            adapter_id: "owned-fixture".into(),
        }
    }
    fn init() -> Value {
        let source = "return {on_start=function() return {} end}";
        json!({"op":"init","request_id":1,"session_id":"a".repeat(32),"program":{"abi":"tweakloom-lua54-v1","release_id":"a".repeat(32),"source_sha256":format!("{:x}",Sha256::digest(source)),"source":source,
            "document":{"schema_version":1,"controls":[{"id":"both","label":"Both","description":"","required_benefits":[],"bindings":["a","b"],"value":{"kind":"toggle","default":false}}],"bindings":[{"id":"a","value":{"kind":"number","default":1,"min":0,"max":10,"step":1}},{"id":"b","value":{"kind":"number","default":1,"min":0,"max":10,"step":1}}]}},
            "context":{"game_id":"fixture-broker","game_build":"fixture-42","permitted_modes":["offline"],"subject_id":"b".repeat(32),"deployment_id":"c".repeat(64)}})
    }
    fn authority(challenge: u64) -> Value {
        json!({"challenge_id":challenge,"release_id":"a".repeat(32),"subject_id":"b".repeat(32),"deployment_id":"c".repeat(64),"revision":1,"grants":[],"valid_for_ms":60000})
    }
    fn pipe() -> (File, File) {
        let (mut read, mut write) = (null_mut(), null_mut());
        let success = unsafe { CreatePipe(&mut read, &mut write, null_mut(), 4096) };
        // Own either successful handle before any assertion can unwind.
        let read = (!read.is_null()).then(|| unsafe { File::from_raw_handle(read) });
        let write = (!write.is_null()).then(|| unsafe { File::from_raw_handle(write) });
        assert_ne!(success, 0);
        (read.unwrap(), write.unwrap())
    }
    #[derive(Clone)]
    struct Owned {
        values: Arc<Mutex<BTreeMap<String, Scalar>>>,
        writes: Arc<Mutex<Vec<String>>>,
        pause: Arc<AtomicBool>,
        calls: Arc<AtomicUsize>,
        slow_state_ms: Arc<AtomicUsize>,
        entered: mpsc::SyncSender<()>,
        resume: Arc<Mutex<mpsc::Receiver<()>>>,
    }
    impl Target for Owned {
        fn state(&mut self, expected: &TargetIdentity) -> Result<TargetState, TargetError> {
            self.calls.fetch_add(1, Ordering::Relaxed);
            let delay = self.slow_state_ms.swap(0, Ordering::AcqRel);
            if delay != 0 {
                thread::sleep(Duration::from_millis(delay as u64));
            }
            Ok(if expected == &identity() {
                TargetState::Bound
            } else {
                TargetState::Changed
            })
        }
        fn read(
            &mut self,
            expected: &TargetIdentity,
            binding: &str,
        ) -> Result<Scalar, TargetError> {
            if self.state(expected)? != TargetState::Bound {
                return Err(TargetError::Unavailable);
            }
            self.values
                .lock()
                .map_err(|_| TargetError::Unavailable)?
                .get(binding)
                .cloned()
                .ok_or(TargetError::Unavailable)
        }
        fn compare_exchange(
            &mut self,
            expected: &TargetIdentity,
            binding: &str,
            old: &Scalar,
            new: &Scalar,
        ) -> Result<Exchange, TargetError> {
            if self.state(expected)? != TargetState::Bound {
                return Err(TargetError::Unavailable);
            }
            {
                let mut values = self.values.lock().map_err(|_| TargetError::Unavailable)?;
                if values.get(binding) != Some(old) {
                    return Ok(Exchange::Conflict);
                }
                values.insert(binding.into(), new.clone());
            }
            self.writes
                .lock()
                .map_err(|_| TargetError::Unavailable)?
                .push(binding.into());
            if self.pause.swap(false, Ordering::AcqRel) {
                self.entered
                    .try_send(())
                    .map_err(|_| TargetError::Unavailable)?;
                self.resume
                    .lock()
                    .map_err(|_| TargetError::Unavailable)?
                    .recv_timeout(Duration::from_secs(5))
                    .map_err(|_| TargetError::Unavailable)?;
            }
            Ok(Exchange::Applied)
        }
    }
    struct Service {
        input: Option<File>,
        output: Option<File>,
        fill: Option<File>,
        handle: Option<JoinHandle<std::io::Result<ServiceOutcome<Owned>>>>,
        target: Owned,
        entered: mpsc::Receiver<()>,
        resume: mpsc::SyncSender<()>,
        fence: ExecutionFence,
        buffer: Vec<u8>,
        filler: Option<JoinHandle<()>>,
    }
    impl Service {
        fn new() -> Self {
            let (input, input_write) = pipe();
            let (output_read, output) = pipe();
            let fill = output.try_clone().unwrap();
            let (entered_send, entered) = mpsc::sync_channel(1);
            let (resume, resume_receive) = mpsc::sync_channel(1);
            let target = Owned {
                values: Arc::new(Mutex::new(BTreeMap::from([
                    ("a".into(), Scalar::Number(1.0)),
                    ("b".into(), Scalar::Number(1.0)),
                ]))),
                writes: Arc::new(Mutex::new(vec![])),
                pause: Arc::new(AtomicBool::new(false)),
                calls: Arc::new(AtomicUsize::new(0)),
                slow_state_ms: Arc::new(AtomicUsize::new(0)),
                entered: entered_send,
                resume: Arc::new(Mutex::new(resume_receive)),
            };
            let fence = ExecutionFence::new();
            let owned = target.clone();
            let service_fence = fence.clone();
            let handle = thread::spawn(move || {
                serve_monitored_with_fence(owned, identity(), input, output, service_fence)
            });
            Self {
                input: Some(input_write),
                output: Some(output_read),
                fill: Some(fill),
                handle: Some(handle),
                target,
                entered,
                resume,
                fence,
                buffer: vec![],
                filler: None,
            }
        }
        fn send(&mut self, value: Value) {
            let mut bytes = serde_json::to_vec(&value).unwrap();
            bytes.push(b'\n');
            self.input.as_mut().unwrap().write_all(&bytes).unwrap();
        }
        fn available(&self) -> usize {
            let mut count = 0;
            assert_ne!(
                unsafe {
                    PeekNamedPipe(
                        self.output.as_ref().unwrap().as_raw_handle(),
                        null_mut(),
                        0,
                        null_mut(),
                        &mut count,
                        null_mut(),
                    )
                },
                0
            );
            count as usize
        }
        fn response(&mut self) -> Value {
            let end = Instant::now() + Duration::from_secs(4);
            loop {
                if let Some(at) = self.buffer.iter().position(|byte| *byte == b'\n') {
                    let rest = self.buffer.split_off(at + 1);
                    let line = std::mem::replace(&mut self.buffer, rest);
                    return serde_json::from_slice(&line).unwrap();
                }
                assert!(Instant::now() < end, "bounded owned reply");
                let available = self.available();
                if available == 0 {
                    thread::sleep(Duration::from_millis(2));
                    continue;
                }
                let mut bytes = vec![0; available.min(192 * 1024)];
                let count = self.output.as_mut().unwrap().read(&mut bytes).unwrap();
                self.buffer.extend_from_slice(&bytes[..count]);
                assert!(self.buffer.len() <= 192 * 1024);
            }
        }
        fn ready(&mut self) {
            self.send(init());
            assert_eq!(self.response()["status"], "ready");
        }
        fn prepare(&mut self) -> String {
            self.send(json!({"op":"challenge","request_id":2}));
            assert_eq!(self.response()["challenge_id"], 2);
            self.send(json!({"op":"prepare","request_id":3,"action":{"kind":"start"},"authority":authority(2)}));
            self.response()["ticket_id"].as_str().unwrap().into()
        }
        fn commit(&mut self, token: String) {
            self.send(json!({"op":"challenge","request_id":4}));
            assert_eq!(self.response()["challenge_id"], 4);
            self.send(json!({"op":"commit","request_id":5,"ticket_id":token,"effects":[{"binding":"a","value":2},{"binding":"b","value":3}],"authority":authority(4)}));
        }
        fn revoked(&self) {
            let until = Instant::now() + Duration::from_secs(2);
            while !self.fence.is_revoked() {
                assert!(Instant::now() < until, "reader independently revokes");
                thread::sleep(Duration::from_millis(2));
            }
        }
        fn finish(&mut self) -> ServiceOutcome<Owned> {
            let end = Instant::now() + Duration::from_secs(9);
            while !self.handle.as_ref().unwrap().is_finished() {
                assert!(Instant::now() < end, "bounded owned service exit");
                thread::sleep(Duration::from_millis(2));
            }
            self.handle.take().unwrap().join().unwrap().unwrap()
        }
        fn clean_values(&self) {
            assert_eq!(
                *self.target.values.lock().unwrap(),
                BTreeMap::from([
                    ("a".into(), Scalar::Number(1.0)),
                    ("b".into(), Scalar::Number(1.0))
                ])
            );
        }
        fn backpressure(&mut self) -> usize {
            let mut writer = self.fill.take().unwrap();
            self.filler = Some(thread::spawn(move || {
                let _ = writer.write_all(&vec![b'x'; 64 * 1024]);
            }));
            let until = Instant::now() + Duration::from_secs(2);
            loop {
                assert!(Instant::now() < until, "bounded private pipe prefill");
                let count = self.available();
                if count > 0 {
                    thread::sleep(Duration::from_millis(20));
                    assert!(
                        !self.filler.as_ref().unwrap().is_finished(),
                        "actual large pipe write remains blocked"
                    );
                    return count;
                }
                thread::sleep(Duration::from_millis(2));
            }
        }
        fn drain_filler(&mut self) {
            let until = Instant::now() + Duration::from_secs(3);
            while !self.filler.as_ref().unwrap().is_finished() {
                assert!(Instant::now() < until, "bounded owned filler drain");
                let count = self.available();
                if count == 0 {
                    thread::sleep(Duration::from_millis(2));
                    continue;
                }
                let mut bytes = vec![0; count.min(64 * 1024)];
                let _ = self.output.as_mut().unwrap().read(&mut bytes).unwrap();
            }
        }
    }
    impl Drop for Service {
        fn drop(&mut self) {
            let _ = self.resume.try_send(());
            self.input.take();
            self.output.take();
            self.fill.take();
            if let Some(handle) = self.filler.take() {
                let until = Instant::now() + Duration::from_secs(3);
                while !handle.is_finished() && Instant::now() < until {
                    unsafe {
                        CancelSynchronousIo(handle.as_raw_handle());
                    }
                    thread::sleep(Duration::from_millis(2));
                }
                if handle.is_finished() {
                    let _ = handle.join();
                } else if !thread::panicking() {
                    panic!("owned filler cleanup unconfirmed");
                }
            }
            if let Some(handle) = self.handle.take() {
                let until = Instant::now() + Duration::from_secs(5);
                while !handle.is_finished() && Instant::now() < until {
                    thread::sleep(Duration::from_millis(2));
                }
                if handle.is_finished() {
                    let _ = handle.join();
                } else if !thread::panicking() {
                    panic!("owned service cleanup unconfirmed");
                }
            }
        }
    }
    #[test]
    fn explicit_shutdown_cancels_blocked_idle_reader_and_confirms_both_threads() {
        let mut service = Service::new();
        service.ready();
        service.send(json!({"op":"restore","request_id":2}));
        assert_eq!(service.response()["cleanup"]["remaining"], 0);
        service.send(json!({"op":"shutdown","request_id":3}));
        assert_eq!(service.response()["status"], "ok");
        let outcome = service.finish();
        assert_eq!(outcome.exit_code, 0);
        assert!(outcome.io_closed);
        assert_eq!(outcome.cleanup.status, CleanupStatus::Restored);
        assert_eq!(format!("{outcome:?}"), "ServiceOutcome { .. }");
    }
    #[test]
    fn actual_eof_during_applied_cas_revokes_before_the_second_write_and_restores() {
        let mut service = Service::new();
        service.ready();
        let token = service.prepare();
        service.target.pause.store(true, Ordering::Release);
        service.commit(token);
        service
            .entered
            .recv_timeout(Duration::from_secs(3))
            .unwrap();
        service.input.take();
        service.revoked();
        service.resume.send(()).unwrap();
        let outcome = service.finish();
        assert_eq!(outcome.exit_code, 0);
        assert!(outcome.io_closed);
        assert_eq!(outcome.cleanup.restored, 1);
        assert_eq!(outcome.cleanup.remaining, 0);
        assert_eq!(*service.target.writes.lock().unwrap(), vec!["a", "a"]);
        service.clean_values();
    }
    #[test]
    fn malformed_input_during_applied_cas_revokes_without_waiting_for_the_adapter() {
        let mut service = Service::new();
        service.ready();
        let token = service.prepare();
        service.target.pause.store(true, Ordering::Release);
        service.commit(token);
        service
            .entered
            .recv_timeout(Duration::from_secs(3))
            .unwrap();
        service
            .input
            .as_mut()
            .unwrap()
            .write_all(b"{\"private\":true}\n")
            .unwrap();
        service.revoked();
        service.resume.send(()).unwrap();
        let outcome = service.finish();
        assert_ne!(outcome.exit_code, 0);
        assert!(outcome.io_closed);
        assert_eq!(outcome.cleanup.restored, 1);
        assert_eq!(*service.target.writes.lock().unwrap(), vec!["a", "a"]);
        service.clean_values();
    }
    #[test]
    fn overfull_input_during_applied_cas_is_bounded_and_keeps_real_cleanup() {
        let mut service = Service::new();
        service.ready();
        let token = service.prepare();
        service.target.pause.store(true, Ordering::Release);
        service.commit(token);
        service
            .entered
            .recv_timeout(Duration::from_secs(3))
            .unwrap();
        let mut burst = vec![];
        for id in 6..=15 {
            serde_json::to_writer(&mut burst, &json!({"op":"challenge","request_id":id})).unwrap();
            burst.push(b'\n');
        }
        service.input.as_mut().unwrap().write_all(&burst).unwrap();
        service.revoked();
        service.resume.send(()).unwrap();
        let outcome = service.finish();
        assert_ne!(outcome.exit_code, 0);
        assert!(outcome.io_closed);
        assert_eq!(outcome.cleanup.remaining, 0);
        service.clean_values();
    }
    #[test]
    fn actual_output_backpressure_times_out_with_input_open_and_retains_unconfirmed_threads_for_retry()
     {
        let mut service = Service::new();
        service.ready();
        let token = service.prepare();
        service.commit(token);
        assert_eq!(service.response()["status"], "ok");
        // A retained duplicate has an actually blocked large write, rather than
        // assuming CreatePipe's advisory capacity. One input command cannot
        // overflow the request queue; its real reply must wait behind that IO.
        let buffered = service.backpressure();
        service.send(json!({"op":"challenge","request_id":6}));
        thread::sleep(Duration::from_millis(30));
        assert_eq!(service.available(), buffered);
        assert!(!service.filler.as_ref().unwrap().is_finished());
        // Keep input open. If the reply fitted, the idle service could not return:
        // only its bounded output timeout can trigger this independent cleanup.
        let mut outcome = service.finish();
        assert!(service.input.is_some());
        assert_ne!(outcome.exit_code, 0);
        assert!(!outcome.io_closed);
        assert_eq!(outcome.cleanup.restored, 2);
        assert_eq!(outcome.cleanup.remaining, 0);
        service.clean_values();
        let historical = (outcome.exit_code, outcome.io_closed);
        service.drain_filler();
        assert!(outcome.retry_io_close());
        assert_eq!((outcome.exit_code, outcome.io_closed), historical);
    }
    #[test]
    fn eof_cleanup_restores_while_real_output_is_still_backpressured() {
        let mut service = Service::new();
        service.ready();
        let token = service.prepare();
        service.commit(token);
        assert_eq!(service.response()["status"], "ok");
        let buffered = service.backpressure();
        service.send(json!({"op":"challenge","request_id":6}));
        thread::sleep(Duration::from_millis(30));
        assert_eq!(service.available(), buffered);
        service.input.take();
        service.revoked();
        let until = Instant::now() + Duration::from_secs(2);
        loop {
            if *service.target.values.lock().unwrap()
                == BTreeMap::from([
                    ("a".into(), Scalar::Number(1.0)),
                    ("b".into(), Scalar::Number(1.0)),
                ])
            {
                break;
            }
            assert!(
                Instant::now() < until,
                "cleanup independent of actual blocked output"
            );
            thread::sleep(Duration::from_millis(2));
        }
        assert!(!service.filler.as_ref().unwrap().is_finished());
        service.drain_filler();
        let outcome = service.finish();
        // EOF may win before reply dispatch (clean EOF), or interrupt the actual
        // blocked reply (transport fault). Neither ordering weakens the required
        // restoration and confirmed IO closure below.
        assert!([0, 2].contains(&outcome.exit_code));
        assert!(outcome.io_closed);
        assert_eq!(outcome.cleanup.status, CleanupStatus::Restored);
        assert_eq!(outcome.cleanup.remaining, 0);
        assert_eq!(outcome.cleanup.restored, 2);
    }
    #[test]
    fn disk_handles_are_rejected_before_any_target_io() {
        let root = std::fs::canonicalize(
            std::path::Path::new(env!("CARGO_MANIFEST_DIR")).join("../../.workbench"),
        )
        .unwrap();
        let path = root.join(format!(
            "broker-monitor-disk-{}-{}",
            std::process::id(),
            std::time::SystemTime::now()
                .duration_since(std::time::UNIX_EPOCH)
                .unwrap()
                .as_nanos()
        ));
        let disk = std::fs::OpenOptions::new()
            .read(true)
            .write(true)
            .create_new(true)
            .open(&path)
            .unwrap();
        struct Remove(std::path::PathBuf);
        impl Drop for Remove {
            fn drop(&mut self) {
                let _ = std::fs::remove_file(&self.0);
            }
        }
        let _remove = Remove(path);
        let target = Service::new();
        let failure = serve_monitored_with_fence(
            target.target.clone(),
            identity(),
            disk.try_clone().unwrap(),
            disk,
            ExecutionFence::new(),
        )
        .unwrap_err();
        assert_eq!(failure.kind(), std::io::ErrorKind::InvalidInput);
        assert!(target.target.writes.lock().unwrap().is_empty());
        assert_eq!(target.target.calls.load(Ordering::Relaxed), 0);
    }
    #[test]
    fn returned_outcome_retries_the_same_journal_after_cleanup_budget_without_rewriting_fault() {
        let mut service = Service::new();
        service.ready();
        let token = service.prepare();
        service.commit(token);
        assert_eq!(service.response()["status"], "ok");
        // A bounded adapter call can settle after the dispatch budget. Its
        // positive state result does not authorize further expired cleanup IO.
        service.target.slow_state_ms.store(3050, Ordering::Release);
        service
            .input
            .as_mut()
            .unwrap()
            .write_all(b"{\"private\":true}\n")
            .unwrap();
        service.revoked();
        let mut outcome = service.finish();
        assert_ne!(outcome.exit_code, 0);
        assert!(outcome.io_closed);
        assert_eq!(outcome.cleanup.status, CleanupStatus::Incomplete);
        assert_eq!(outcome.cleanup.remaining, 2);
        let historical = (outcome.exit_code, outcome.io_closed);
        let retried = outcome.retry_cleanup(Instant::now() + Duration::from_secs(1));
        assert_eq!(retried.status, CleanupStatus::Restored);
        assert_eq!(retried.restored, 2);
        assert_eq!(retried.remaining, 0);
        assert_eq!((outcome.exit_code, outcome.io_closed), historical);
        assert!(outcome.retry_io_close());
        service.clean_values();
    }
}
