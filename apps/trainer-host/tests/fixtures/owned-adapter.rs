//! Reusable feature-fixture adapter for one exact held cooperative child.
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};
use std::{
    collections::BTreeMap,
    io::{BufRead, BufReader, Read, Write},
    process::{Child, Command, ExitStatus, Stdio},
    sync::{
        Arc, Mutex,
        atomic::{AtomicBool, Ordering},
        mpsc,
    },
    thread::{self, JoinHandle},
    time::{Duration, Instant},
};
use tweakloom_trainer_host::{
    broker::{Exchange, Target, TargetError, TargetIdentity, TargetState},
    model::Scalar,
};

const IO_LIMIT: usize = 8192;
const IO_WAIT: Duration = Duration::from_secs(2);

#[derive(Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct Identity {
    process_id: u32,
    instance_id: String,
    game_id: String,
    game_build: String,
    mode: String,
    adapter_id: String,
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

    fn expected(value: &TargetIdentity) -> Self {
        Self {
            process_id: value.process_id,
            instance_id: value.instance_id.clone(),
            game_id: value.game_id.clone(),
            game_build: value.game_build.clone(),
            mode: value.mode.clone(),
            adapter_id: value.adapter_id.clone(),
        }
    }
}

#[derive(Serialize, Deserialize)]
#[serde(tag = "kind", rename_all = "snake_case", deny_unknown_fields)]
enum WireScalar {
    Number { bits: String },
    Bool { value: bool },
    String { value: String },
}

impl WireScalar {
    fn from_scalar(value: &Scalar) -> Self {
        match value {
            Scalar::Number(value) => Self::Number {
                bits: format!("{:016x}", value.to_bits()),
            },
            Scalar::Bool(value) => Self::Bool { value: *value },
            Scalar::String(value) => Self::String {
                value: value.clone(),
            },
        }
    }

    fn scalar(self) -> Result<Scalar, ()> {
        match self {
            Self::Number { bits }
                if bits.len() == 16
                    && bits
                        .bytes()
                        .all(|byte| byte.is_ascii_digit() || (b'a'..=b'f').contains(&byte)) =>
            {
                let number = f64::from_bits(u64::from_str_radix(&bits, 16).map_err(|_| ())?);
                if !number.is_finite() || number.abs() > 1e6 {
                    return Err(());
                }
                Ok(Scalar::Number(number))
            }
            Self::Bool { value } => Ok(Scalar::Bool(value)),
            Self::String { value }
                if value.chars().count() <= 256 && !value.chars().any(char::is_control) =>
            {
                Ok(Scalar::String(value))
            }
            _ => Err(()),
        }
    }
}

struct WriteJob {
    bytes: Vec<u8>,
    result: mpsc::SyncSender<Result<(), ()>>,
}

// The fixture adapter owns the exact Child object and three private pipes. Both
// read and write waits are bounded; no PID rediscovery or arbitrary process API.
struct Process {
    child: Child,
    startup_identity: Option<Identity>,
    writer: Option<mpsc::SyncSender<WriteJob>>,
    receive: mpsc::Receiver<Result<Vec<u8>, ()>>,
    threads: Vec<JoinHandle<()>>,
    diagnostic: Arc<AtomicBool>,
    sequence: u64,
    exited: Option<ExitStatus>,
}

impl Process {
    fn poll(&mut self) -> Result<bool, ()> {
        if self.exited.is_none() {
            self.exited = self.child.try_wait().map_err(|_| ())?;
        }
        Ok(self.exited.is_some())
    }

    fn response(&self, id: u64) -> Result<Value, ()> {
        let bytes = self.receive.recv_timeout(IO_WAIT).map_err(|_| ())??;
        if self.diagnostic.load(Ordering::SeqCst) {
            return Err(());
        }
        let value: Value = serde_json::from_slice(&bytes).map_err(|_| ())?;
        if value.get("request_id").and_then(Value::as_u64) != Some(id) {
            return Err(());
        }
        Ok(value)
    }

    fn request(&mut self, mut request: Value) -> Result<Value, ()> {
        if self.poll()? || self.sequence == 4096 {
            return Err(());
        }
        self.sequence += 1;
        request["request_id"] = json!(self.sequence);
        let mut bytes = serde_json::to_vec(&request).map_err(|_| ())?;
        bytes.push(b'\n');
        if bytes.len() > IO_LIMIT {
            return Err(());
        }
        let (result, completion) = mpsc::sync_channel(1);
        self.writer
            .as_ref()
            .ok_or(())?
            .try_send(WriteJob { bytes, result })
            .map_err(|_| ())?;
        completion.recv_timeout(IO_WAIT).map_err(|_| ())??;
        self.response(self.sequence)
    }

    fn wait(&mut self) -> Result<ExitStatus, ()> {
        let until = Instant::now() + IO_WAIT;
        while !self.poll()? {
            if Instant::now() >= until {
                return Err(());
            }
            thread::sleep(Duration::from_millis(5));
        }
        self.exited.ok_or(())
    }

    fn close(&mut self) -> Result<(), ()> {
        let mut graceful = true;
        if !self.poll()? {
            graceful = self
                .request(json!({"op":"exit"}))
                .is_ok_and(|value| value["status"] == "closing");
        }
        self.writer.take();
        let status = match self.wait() {
            Ok(status) => status,
            Err(()) => {
                graceful = false;
                self.child.kill().map_err(|_| ())?;
                self.wait()?
            }
        };
        for handle in self.threads.drain(..) {
            handle.join().map_err(|_| ())?;
        }
        if !graceful || !status.success() || self.diagnostic.load(Ordering::SeqCst) {
            return Err(());
        }
        Ok(())
    }
}

impl Drop for Process {
    fn drop(&mut self) {
        let outcome = self.close();
        if !thread::panicking() {
            assert!(
                outcome.is_ok(),
                "Owned target exit was not cleanly confirmed"
            );
        }
    }
}

#[derive(Clone)]
pub struct Adapter(Arc<Mutex<Process>>);

impl Target for Adapter {
    fn state(&mut self, expected: &TargetIdentity) -> Result<TargetState, TargetError> {
        let mut process = self.0.lock().map_err(|_| TargetError::Unavailable)?;
        if process.startup_identity.as_ref() != Some(&Identity::expected(expected)) {
            return Ok(TargetState::Changed);
        }
        if process.poll().map_err(|_| TargetError::Unavailable)? {
            return Ok(TargetState::Retired);
        }
        let response = process
            .request(json!({"op":"state","expected":Identity::expected(expected)}))
            .map_err(|_| TargetError::Unavailable)?;
        match response["status"].as_str() {
            Some("bound") => Ok(TargetState::Bound),
            Some("changed") => Ok(TargetState::Changed),
            _ => Err(TargetError::Unavailable),
        }
    }

    fn read(&mut self, expected: &TargetIdentity, binding: &str) -> Result<Scalar, TargetError> {
        let response = self
            .0
            .lock()
            .map_err(|_| TargetError::Unavailable)?
            .request(json!({"op":"read","expected":Identity::expected(expected),"binding":binding}))
            .map_err(|_| TargetError::Unavailable)?;
        if response["status"] != "ok" {
            return Err(TargetError::Unavailable);
        }
        serde_json::from_value::<WireScalar>(response["value"].clone())
            .map_err(|_| TargetError::Unavailable)?
            .scalar()
            .map_err(|_| TargetError::Unavailable)
    }

    fn compare_exchange(
        &mut self,
        expected: &TargetIdentity,
        binding: &str,
        old: &Scalar,
        new: &Scalar,
    ) -> Result<Exchange, TargetError> {
        let response = self.0.lock().map_err(|_| TargetError::Unavailable)?.request(json!({"op":"cas","expected":Identity::expected(expected),"binding":binding,"old":WireScalar::from_scalar(old),"new":WireScalar::from_scalar(new)})).map_err(|_| TargetError::Unavailable)?;
        match response["status"].as_str() {
            Some("applied") => Ok(Exchange::Applied),
            Some("conflict") => Ok(Exchange::Conflict),
            _ => Err(TargetError::Unavailable),
        }
    }
}

pub struct OwnedTarget {
    pub adapter: Adapter,
    pub identity: Identity,
}

impl OwnedTarget {
    pub fn spawn(executable: impl AsRef<std::ffi::OsStr>) -> Self {
        let mut command = Command::new(executable);
        command
            .env_clear()
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .stderr(Stdio::piped());
        for name in ["SystemRoot", "WINDIR", "TEMP", "TMP", "TMPDIR"] {
            if let Some(value) = std::env::var_os(name) {
                command.env(name, value);
            }
        }
        #[cfg(windows)]
        {
            use std::os::windows::process::CommandExt;
            command.creation_flags(0x0800_0000);
        }
        let mut child = command
            .spawn()
            .expect("Owned target fixture failed to start");
        let mut input = child.stdin.take().expect("Owned stdin");
        let output = child.stdout.take().expect("Owned stdout");
        let mut errors = child.stderr.take().expect("Owned stderr");
        let (send, receive) = mpsc::sync_channel(4);
        let (writer, jobs) = mpsc::sync_channel::<WriteJob>(1);
        let diagnostic = Arc::new(AtomicBool::new(false));
        let mut process = Process {
            child,
            startup_identity: None,
            writer: Some(writer),
            receive,
            threads: Vec::new(),
            diagnostic: Arc::clone(&diagnostic),
            sequence: 0,
            exited: None,
        };
        process.threads.push(thread::spawn(move || {
            let mut output = BufReader::new(output);
            loop {
                let mut bytes = Vec::new();
                let result = Read::by_ref(&mut output)
                    .take((IO_LIMIT + 1) as u64)
                    .read_until(b'\n', &mut bytes);
                if matches!(result, Ok(0)) {
                    break;
                }
                let valid = result.is_ok() && bytes.len() <= IO_LIMIT && bytes.pop() == Some(b'\n');
                if send
                    .try_send(if valid { Ok(bytes) } else { Err(()) })
                    .is_err()
                    || !valid
                {
                    break;
                }
            }
        }));
        process.threads.push(thread::spawn(move || {
            while let Ok(WriteJob { bytes, result }) = jobs.recv() {
                let outcome = input
                    .write_all(&bytes)
                    .and_then(|()| input.flush())
                    .map_err(|_| ());
                let failed = outcome.is_err();
                let _ = result.try_send(outcome);
                if failed {
                    break;
                }
            }
        }));
        process.threads.push(thread::spawn(move || {
            let mut bytes = [0; 1024];
            while let Ok(count) = errors.read(&mut bytes) {
                if count == 0 {
                    break;
                }
                diagnostic.store(true, Ordering::SeqCst);
            }
        }));
        let ready = process
            .response(0)
            .expect("Owned target did not become ready");
        assert_eq!(ready["status"], "ready");
        let identity: Identity =
            serde_json::from_value(ready["identity"].clone()).expect("Owned target identity");
        assert_eq!(identity.process_id, process.child.id());
        process.startup_identity = Some(identity.clone());
        Self {
            adapter: Adapter(Arc::new(Mutex::new(process))),
            identity,
        }
    }

    pub fn command(&self, value: Value) -> Value {
        let result = self
            .adapter
            .0
            .lock()
            .unwrap()
            .request(value)
            .expect("Owned target protocol failed");
        assert_eq!(result["status"], "ok");
        result
    }

    pub fn values(&self) -> BTreeMap<String, Scalar> {
        let response = self.command(json!({"op":"inspect"}));
        let values: BTreeMap<String, WireScalar> =
            serde_json::from_value(response["values"].clone()).unwrap();
        values
            .into_iter()
            .map(|(name, value)| (name, value.scalar().unwrap()))
            .collect()
    }

    pub fn external(&self, binding: &str, value: Scalar) {
        self.command(
            json!({"op":"external","binding":binding,"value":WireScalar::from_scalar(&value)}),
        );
    }

    pub fn fault(&self, binding: &str, kind: &str) {
        self.command(json!({"op":"fault","binding":binding,"kind":kind}));
    }

    pub fn retire(&self) {
        self.adapter
            .0
            .lock()
            .unwrap()
            .close()
            .expect("Owned target retirement must confirm successful exit");
    }
}

impl Drop for OwnedTarget {
    fn drop(&mut self) {
        let outcome = self
            .adapter
            .0
            .lock()
            .map_err(|_| ())
            .and_then(|mut process| process.close());
        if !thread::panicking() {
            assert!(outcome.is_ok(), "Owned target cleanup failed");
        }
    }
}
