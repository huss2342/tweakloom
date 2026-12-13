//! Measured Windows pipe pressure over the real service and an actual held fictional target.
//! No discovery, game memory, credentials, Lua or profile completion is involved.
#[cfg(windows)]
#[path = "owned-adapter.rs"]
mod owned_adapter;

#[cfg(windows)]
mod windows {
    use super::owned_adapter::{Adapter, OwnedTarget};
    use serde_json::{Value, json};
    use sha2::{Digest, Sha256};
    use std::{
        fs::File,
        io::{self, Read, Write},
        os::windows::io::{AsRawHandle, FromRawHandle},
        ptr::null_mut,
        thread::{self, JoinHandle},
        time::{Duration, Instant},
    };
    use tweakloom_trainer_host::{
        broker::{CleanupStatus, ExecutionFence, Target, TargetState},
        broker_service::{ServiceOutcome, serve_monitored_with_fence},
        model::Scalar,
    };
    use windows_sys::Win32::System::{
        IO::CancelSynchronousIo,
        Pipes::{CreatePipe, PeekNamedPipe},
    };

    fn pipe() -> (File, File) {
        let (mut read, mut write) = (null_mut(), null_mut());
        let result = unsafe { CreatePipe(&mut read, &mut write, null_mut(), 4096) };
        // Own every returned handle before assertions/fallible setup can unwind.
        let read = (!read.is_null()).then(|| unsafe { File::from_raw_handle(read) });
        let write = (!write.is_null()).then(|| unsafe { File::from_raw_handle(write) });
        assert_ne!(result, 0);
        (read.unwrap(), write.unwrap())
    }
    struct Service {
        target: OwnedTarget,
        input: Option<File>,
        output: Option<File>,
        fill: Option<File>,
        handle: Option<JoinHandle<io::Result<ServiceOutcome<Adapter>>>>,
        filler: Option<JoinHandle<io::Result<()>>>,
        fence: ExecutionFence,
        buffer: Vec<u8>,
    }
    impl Service {
        fn new() -> Self {
            let target = OwnedTarget::spawn(env!("CARGO_BIN_EXE_tweakloom-owned-target-fixture"));
            let (input, input_write) = pipe();
            let (output_read, output) = pipe();
            let fill = output.try_clone().unwrap();
            let fence = ExecutionFence::new();
            let mut owned = Self {
                target,
                input: Some(input_write),
                output: Some(output_read),
                fill: Some(fill),
                handle: None,
                filler: None,
                fence: fence.clone(),
                buffer: vec![],
            };
            let adapter = owned.target.adapter.clone();
            let identity = owned.target.identity.public();
            // The service container already owns its target/pipes before spawning.
            owned.handle = Some(thread::spawn(move || {
                serve_monitored_with_fence(adapter, identity, input, output, fence)
            }));
            owned
        }
        fn send(&mut self, value: Value) {
            let mut bytes = serde_json::to_vec(&value).unwrap();
            bytes.push(b'\n');
            assert!(bytes.len() <= 256 * 1024);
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
                assert!(Instant::now() < end, "bounded actual target service reply");
                let count = self.available();
                if count == 0 {
                    thread::sleep(Duration::from_millis(2));
                    continue;
                }
                let mut bytes = vec![0; count.min(192 * 1024)];
                let count = self.output.as_mut().unwrap().read(&mut bytes).unwrap();
                self.buffer.extend_from_slice(&bytes[..count]);
                assert!(self.buffer.len() <= 192 * 1024);
            }
        }
        fn establish_real_effect(&mut self) {
            let source = "return {}";
            self.send(json!({"op":"init","request_id":1,"session_id":"4".repeat(32),
                "program":{"abi":"tweakloom-lua54-v1","release_id":"1".repeat(32),
                    "source_sha256":format!("{:x}",Sha256::digest(source)),"source":source,
                    "document":{"schema_version":1,"controls":[{"id":"a","label":"A","description":"",
                        "required_benefits":[],"bindings":["a"],"value":{"kind":"slider","default":1,"min":0,"max":10,"step":1}}],
                        "bindings":[{"id":"a","value":{"kind":"number","default":1,"min":0,"max":10,"step":1}}]}},
                "context":{"game_id":"fixture-broker","game_build":"fixture-build-42","permitted_modes":["single-player-offline"],
                    "subject_id":"2".repeat(32),"deployment_id":"3".repeat(64)}}));
            assert_eq!(self.response()["status"], "ready");
            self.send(json!({"op":"challenge","request_id":2}));
            assert_eq!(self.response()["challenge_id"], 2);
            self.send(json!({"op":"prepare","request_id":3,"action":{"kind":"start"},"authority":authority(2)}));
            let prepared = self.response();
            assert_eq!(prepared["status"], "ok");
            self.send(json!({"op":"challenge","request_id":4}));
            assert_eq!(self.response()["challenge_id"], 4);
            self.send(
                json!({"op":"commit","request_id":5,"ticket_id":prepared["ticket_id"],
                "effects":[{"binding":"a","value":4}],"authority":authority(4)}),
            );
            assert_eq!(self.response()["status"], "ok");
            assert_eq!(self.target.values()["a"], Scalar::Number(4.0));
            assert_eq!(self.target.command(json!({"op":"inspect"}))["writes"], 1);
        }
        fn pressure(&mut self) -> usize {
            assert_eq!(self.available(), 0);
            assert!(self.buffer.is_empty());
            let mut writer = self.fill.take().unwrap();
            self.filler = Some(thread::spawn(move || {
                writer.write_all(&vec![b'x'; 64 * 1024])
            }));
            let end = Instant::now() + Duration::from_secs(2);
            loop {
                assert!(Instant::now() < end, "bounded actual output pipe pressure");
                let count = self.available();
                if count != 0 {
                    assert!(
                        !self.filler.as_ref().unwrap().is_finished(),
                        "actual large WriteFile remains pending"
                    );
                    return count;
                }
                thread::sleep(Duration::from_millis(2));
            }
        }
        fn revoked(&self) {
            let end = Instant::now() + Duration::from_secs(2);
            while !self.fence.is_revoked() {
                assert!(
                    Instant::now() < end,
                    "input watcher must revoke independently"
                );
                thread::sleep(Duration::from_millis(2));
            }
        }
        fn baseline(&self) {
            let end = Instant::now() + Duration::from_secs(3);
            while self.target.values()["a"] != Scalar::Number(1.0) {
                assert!(
                    Instant::now() < end,
                    "actual target must restore while output is blocked"
                );
                thread::sleep(Duration::from_millis(2));
            }
            assert_eq!(self.target.command(json!({"op":"inspect"}))["writes"], 2);
            assert_eq!(
                self.target
                    .adapter
                    .clone()
                    .state(&self.target.identity.public()),
                Ok(TargetState::Bound),
                "A live exact held target proves value restoration, not retirement"
            );
        }
        fn drain(&mut self) {
            let end = Instant::now() + Duration::from_secs(3);
            while !self.filler.as_ref().unwrap().is_finished() {
                assert!(Instant::now() < end, "bounded exact filler drain");
                let count = self.available();
                if count == 0 {
                    thread::sleep(Duration::from_millis(2));
                    continue;
                }
                let mut bytes = vec![0; count.min(64 * 1024)];
                self.output
                    .as_mut()
                    .unwrap()
                    .read_exact(&mut bytes)
                    .unwrap();
            }
            self.filler.take().unwrap().join().unwrap().unwrap();
        }
        fn finish(&mut self) -> ServiceOutcome<Adapter> {
            let end = Instant::now() + Duration::from_secs(9);
            while !self.handle.as_ref().unwrap().is_finished() {
                assert!(Instant::now() < end, "bounded monitored owner completion");
                thread::sleep(Duration::from_millis(2));
            }
            self.handle.take().unwrap().join().unwrap().unwrap()
        }
    }
    impl Drop for Service {
        fn drop(&mut self) {
            self.fence.revoke();
            self.input.take();
            self.output.take();
            self.fill.take();
            if let Some(handle) = self.filler.take() {
                let end = Instant::now() + Duration::from_secs(3);
                while !handle.is_finished() && Instant::now() < end {
                    unsafe {
                        CancelSynchronousIo(handle.as_raw_handle());
                    }
                    thread::sleep(Duration::from_millis(2));
                }
                if handle.is_finished() {
                    let _ = handle.join();
                } else if !thread::panicking() {
                    panic!("owned pressure thread closure unconfirmed");
                }
            }
            if let Some(handle) = self.handle.take() {
                let end = Instant::now() + Duration::from_secs(10);
                while !handle.is_finished() && Instant::now() < end {
                    thread::sleep(Duration::from_millis(2));
                }
                if handle.is_finished() {
                    let _ = handle.join();
                } else if !thread::panicking() {
                    panic!("owned actual-target service closure unconfirmed");
                }
            }
            // OwnedTarget's own held Child Drop independently confirms its exit.
        }
    }
    fn authority(challenge: u64) -> Value {
        json!({"challenge_id":challenge,"release_id":"1".repeat(32),"subject_id":"2".repeat(32),
            "deployment_id":"3".repeat(64),"revision":1,"grants":[],"valid_for_ms":60000})
    }
    #[test]
    fn actual_target_reply_timeout_with_input_open_restores_before_io_retry_and_retirement() {
        let mut service = Service::new();
        service.establish_real_effect();
        let buffered = service.pressure();
        service.send(json!({"op":"challenge","request_id":6}));
        // Input stays open and there is exactly one command: queue overflow and
        // EOF cannot cause this return. Its real reply is blocked behind filler.
        let mut outcome = service.finish();
        assert!(service.input.is_some());
        assert_ne!(outcome.exit_code, 0);
        assert!(!outcome.io_closed);
        assert_eq!(service.available(), buffered);
        assert!(!service.filler.as_ref().unwrap().is_finished());
        service.baseline();
        assert_eq!(outcome.cleanup.status, CleanupStatus::Restored);
        assert_eq!(outcome.cleanup.remaining, 0);
        assert_eq!(outcome.cleanup.restored, 1);
        service.drain();
        assert!(outcome.retry_io_close());
        assert!(
            !outcome.io_closed,
            "A new join proof cannot rewrite the historical failure"
        );
        service.target.retire();
    }
    fn disconnect(mode: &str) {
        let mut service = Service::new();
        service.establish_real_effect();
        let buffered = service.pressure();
        service.send(json!({"op":"challenge","request_id":6}));
        if mode == "eof" {
            service.input.take();
        } else {
            service
                .input
                .as_mut()
                .unwrap()
                .write_all(b"{malformed-owned-fixture}\n")
                .unwrap();
        }
        service.revoked();
        service.baseline();
        assert_eq!(service.available(), buffered);
        assert!(
            !service.filler.as_ref().unwrap().is_finished(),
            "Cleanup completed before any output drain"
        );
        service.drain();
        let mut outcome = service.finish();
        assert!(outcome.retry_io_close());
        assert_eq!(outcome.cleanup.status, CleanupStatus::Restored);
        assert_eq!(outcome.cleanup.remaining, 0);
        assert_eq!(outcome.cleanup.restored, 1);
        assert!(outcome.io_closed);
        if mode == "malformed" {
            assert_ne!(
                outcome.exit_code, 0,
                "A framing fault remains a failure after cleanup"
            );
        } else {
            // EOF may win before dispatching the reply (clean EOF0), or interrupt
            // its delivery (transport2). Both still require the same positive
            // cleanup and joined-IO proofs; neither receipt timing is assumed.
            assert!([0, 2].contains(&outcome.exit_code));
        }
        service.baseline();
        service.target.retire();
    }
    #[test]
    fn actual_target_eof_restores_while_measured_output_pressure_remains() {
        disconnect("eof");
    }
    #[test]
    fn actual_target_malformed_input_restores_while_measured_output_pressure_remains() {
        disconnect("malformed");
    }

    fn unresolved(mode: &str) {
        let mut service = Service::new();
        if mode == "ambiguous" {
            service.target.fault("a", "write_then_read_error");
        }
        service.establish_real_effect();
        if mode == "conflict" {
            service.target.external("a", Scalar::Number(8.0));
        }
        let buffered = service.pressure();
        service.send(json!({"op":"challenge","request_id":6}));
        service.input.take();
        service.revoked();
        // The service may spend its cleanup/join budget, but must retain the real
        // unresolved obligation. Output and target exit cannot substitute for it.
        let mut outcome = service.finish();
        assert_eq!(service.available(), buffered);
        assert!(!service.filler.as_ref().unwrap().is_finished());
        assert_eq!(outcome.cleanup.status, CleanupStatus::Incomplete);
        assert_eq!(outcome.cleanup.remaining, 1);
        assert_eq!(outcome.cleanup.restored, 0);
        assert_eq!(outcome.cleanup.conflicts, usize::from(mode == "conflict"));
        assert_eq!(
            service.target.values()["a"],
            Scalar::Number(if mode == "conflict" { 8.0 } else { 4.0 })
        );
        assert_eq!(
            service
                .target
                .adapter
                .clone()
                .state(&service.target.identity.public()),
            Ok(TargetState::Bound)
        );
        service.drain();
        assert!(outcome.retry_io_close());
        service.target.retire();
        assert_eq!(outcome.cleanup.status, CleanupStatus::Incomplete);
        assert_eq!(outcome.cleanup.remaining, 1);
    }
    #[test]
    fn actual_target_external_conflict_under_pressure_is_not_repaired_by_fixture_retirement() {
        unresolved("conflict");
    }
    #[test]
    fn actual_target_ambiguous_unreadable_write_under_pressure_remains_incomplete() {
        unresolved("ambiguous");
    }
}
