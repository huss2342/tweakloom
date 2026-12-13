//! Explicit feature-only gateway: real broker service over one owned fictional child.
//! Fixed sibling files are test observations/controls, never production wire operations.
#[path = "owned-adapter.rs"]
mod owned_adapter;

use owned_adapter::OwnedTarget;
use serde::Deserialize;
use serde_json::{Value, json};
#[cfg(not(windows))]
use std::io::BufReader;
use std::{
    fs::{self, File, OpenOptions},
    io::{self, Read, Write},
    path::{Path, PathBuf},
    thread,
    time::{Duration, Instant},
};
use tweakloom_trainer_host::{
    broker::{Exchange, ExecutionFence, Target, TargetError, TargetIdentity, TargetState},
    broker_service,
    model::Scalar,
};

const CONTROL_LIMIT: usize = 4096;
const OBSERVATION_LIMIT: usize = 8192;

fn regular_one_link(file: &File) -> io::Result<()> {
    let metadata = file.metadata()?;
    if !metadata.is_file() {
        return Err(io::ErrorKind::InvalidData.into());
    }
    #[cfg(unix)]
    {
        use std::os::unix::fs::MetadataExt;
        if metadata.nlink() != 1 {
            return Err(io::ErrorKind::InvalidData.into());
        }
    }
    #[cfg(windows)]
    {
        use std::{
            ffi::c_void,
            os::windows::{fs::MetadataExt, io::AsRawHandle},
        };
        #[repr(C)]
        struct Information {
            attributes: u32,
            creation: [u32; 2],
            access: [u32; 2],
            write: [u32; 2],
            volume: u32,
            size_high: u32,
            size_low: u32,
            links: u32,
            index_high: u32,
            index_low: u32,
        }
        #[link(name = "kernel32")]
        unsafe extern "system" {
            fn GetFileInformationByHandle(handle: *mut c_void, result: *mut Information) -> i32;
        }
        let mut information = std::mem::MaybeUninit::<Information>::uninit();
        // The held File owns a live handle; the kernel fills this fixed C-layout structure.
        if unsafe { GetFileInformationByHandle(file.as_raw_handle(), information.as_mut_ptr()) }
            == 0
        {
            return Err(io::Error::last_os_error());
        }
        let information = unsafe { information.assume_init() };
        if information.links != 1 || metadata.file_attributes() & 0x400 != 0 {
            return Err(io::ErrorKind::InvalidData.into());
        }
    }
    Ok(())
}

fn open_regular(path: &Path) -> io::Result<File> {
    if fs::symlink_metadata(path)?.file_type().is_symlink() {
        return Err(io::ErrorKind::InvalidData.into());
    }
    let file = File::open(path)?;
    regular_one_link(&file)?;
    Ok(file)
}

fn observation(
    directory: &Path,
    target: &OwnedTarget,
    event: &str,
    closed: bool,
    sequence: u64,
) -> io::Result<()> {
    let inspected = target.command(json!({"op":"inspect"}));
    let value = json!({
        "sequence":sequence,
        "broker_pid":std::process::id(),
        "target_pid":target.identity.public().process_id,
        "event":event,
        "closed":closed,
        "values":target.values(),
        "writes":inspected["writes"],
    });
    write_observation(directory, &value)
}

fn write_observation(directory: &Path, value: &Value) -> io::Result<()> {
    let destination = directory.join("broker-observation.json");
    if destination.try_exists()? {
        regular_one_link(&open_regular(&destination)?)?;
    }
    let temporary = directory.join("broker-observation.pending");
    let mut file = OpenOptions::new()
        .write(true)
        .create_new(true)
        .open(&temporary)?;
    regular_one_link(&file)?;
    let bytes = serde_json::to_vec(value)?;
    if bytes.len() > OBSERVATION_LIMIT {
        return Err(io::ErrorKind::InvalidData.into());
    }
    file.write_all(&bytes)?;
    file.flush()?;
    drop(file);
    fs::rename(temporary, destination)
}

#[derive(Deserialize)]
#[serde(tag = "op", rename_all = "snake_case", deny_unknown_fields)]
enum Control {
    External {
        sequence: u64,
        binding: String,
        value: Scalar,
    },
    Fault {
        sequence: u64,
        binding: String,
        kind: String,
    },
}

struct FixtureTarget<'a> {
    target: &'a OwnedTarget,
    directory: &'a Path,
    sequence: u64,
    previous_control: u64,
    paused: bool,
    fence: ExecutionFence,
}

impl FixtureTarget<'_> {
    fn before(&mut self) -> Result<(), TargetError> {
        let filename = self.directory.join("broker-control.json");
        if !filename
            .try_exists()
            .map_err(|_| TargetError::Unavailable)?
        {
            return Ok(());
        }
        let file = open_regular(&filename).map_err(|_| TargetError::Unavailable)?;
        if file.metadata().map_err(|_| TargetError::Unavailable)?.len() > CONTROL_LIMIT as u64 {
            return Err(TargetError::Unavailable);
        }
        let mut bytes = Vec::new();
        file.take((CONTROL_LIMIT + 1) as u64)
            .read_to_end(&mut bytes)
            .map_err(|_| TargetError::Unavailable)?;
        if bytes.len() > CONTROL_LIMIT {
            return Err(TargetError::Unavailable);
        }
        let command: Control =
            serde_json::from_slice(&bytes).map_err(|_| TargetError::Unavailable)?;
        let (sequence, binding) = match &command {
            Control::External {
                sequence, binding, ..
            }
            | Control::Fault {
                sequence, binding, ..
            } => (*sequence, binding),
        };
        if sequence <= self.previous_control {
            return Ok(());
        }
        if sequence > 10000 || !["a", "b", "zero", "enabled", "note"].contains(&binding.as_str()) {
            return Err(TargetError::Unavailable);
        }
        match command {
            Control::External { binding, value, .. } => {
                let valid = match &value {
                    Scalar::Number(value) => value.is_finite() && value.abs() <= 1e6,
                    Scalar::Bool(_) => true,
                    Scalar::String(value) => {
                        value.chars().count() <= 256 && !value.chars().any(char::is_control)
                    }
                };
                if !valid {
                    return Err(TargetError::Unavailable);
                }
                self.target.external(&binding, value);
            }
            Control::Fault { binding, kind, .. } => {
                if ![
                    "write_then_error",
                    "before_write",
                    "read_error",
                    "write_then_read_error",
                    "change_identity",
                ]
                .contains(&kind.as_str())
                {
                    return Err(TargetError::Unavailable);
                }
                self.target.fault(&binding, &kind);
            }
        }
        self.previous_control = sequence;
        Ok(())
    }

    fn after(&mut self, event: &str) -> Result<(), TargetError> {
        self.sequence += 1;
        observation(self.directory, self.target, event, false, self.sequence)
            .map_err(|_| TargetError::Unavailable)
    }

    fn pause_after_first_write(&mut self) -> Result<(), TargetError> {
        let armed = self.directory.join("broker-disconnect-pause.json");
        if self.paused || !armed.try_exists().map_err(|_| TargetError::Unavailable)? {
            return Ok(());
        }
        fn signal(path: &Path) -> io::Result<()> {
            let file = open_regular(path)?;
            if file.metadata()?.len() > 128 {
                return Err(io::ErrorKind::InvalidData.into());
            }
            let mut bytes = Vec::new();
            file.take(129).read_to_end(&mut bytes)?;
            let value: Value = serde_json::from_slice(&bytes)?;
            if bytes.len() > 128 || value != json!({"schema_version":1}) {
                return Err(io::ErrorKind::InvalidData.into());
            }
            Ok(())
        }
        signal(&armed).map_err(|_| TargetError::Unavailable)?;
        // Inspect the actual cooperative process after its CAS, including an
        // ambiguous write. This is a fixture scheduling gate, never a wire op.
        if self.target.command(json!({"op":"inspect"}))["writes"] != 1 {
            return Ok(());
        }
        self.paused = true;
        fn marker(directory: &Path, name: &str) -> io::Result<()> {
            let destination = directory.join(name);
            if destination.try_exists()? {
                return Err(io::ErrorKind::AlreadyExists.into());
            }
            let temporary = directory.join(format!("{name}.pending"));
            let mut file = OpenOptions::new()
                .write(true)
                .create_new(true)
                .open(&temporary)?;
            regular_one_link(&file)?;
            file.write_all(b"{\"schema_version\":1}\n")?;
            file.sync_all()?;
            drop(file);
            fs::rename(temporary, destination)
        }
        marker(self.directory, "broker-disconnect-paused.json")
            .map_err(|_| TargetError::Unavailable)?;
        let resume = self.directory.join("broker-disconnect-resume.json");
        let deadline = Instant::now() + Duration::from_secs(6);
        let mut acknowledged = false;
        loop {
            if !acknowledged && self.fence.is_revoked() {
                marker(self.directory, "broker-disconnect-revoked.json")
                    .map_err(|_| TargetError::Unavailable)?;
                acknowledged = true;
            }
            if resume.try_exists().map_err(|_| TargetError::Unavailable)? {
                return signal(&resume).map_err(|_| TargetError::Unavailable);
            }
            if Instant::now() >= deadline {
                return Err(TargetError::Unavailable);
            }
            thread::sleep(Duration::from_millis(5));
        }
    }
}

impl Target for FixtureTarget<'_> {
    fn state(&mut self, expected: &TargetIdentity) -> Result<TargetState, TargetError> {
        self.before()?;
        let outcome = self.target.adapter.clone().state(expected);
        self.after("state")?;
        outcome
    }
    fn read(&mut self, expected: &TargetIdentity, binding: &str) -> Result<Scalar, TargetError> {
        self.before()?;
        let outcome = self.target.adapter.clone().read(expected, binding);
        self.after("read")?;
        outcome
    }
    fn compare_exchange(
        &mut self,
        expected: &TargetIdentity,
        binding: &str,
        old: &Scalar,
        new: &Scalar,
    ) -> Result<Exchange, TargetError> {
        self.before()?;
        let outcome = self
            .target
            .adapter
            .clone()
            .compare_exchange(expected, binding, old, new);
        self.after("cas")?;
        self.pause_after_first_write()?;
        outcome
    }
}

fn run() -> io::Result<i32> {
    if std::env::args_os().len() != 1 {
        return Err(io::ErrorKind::InvalidInput.into());
    }
    let executable = std::env::current_exe()?;
    let directory = executable.parent().ok_or(io::ErrorKind::InvalidInput)?;
    let mut sibling = PathBuf::from(directory);
    sibling.push(if cfg!(windows) {
        "tweakloom-owned-target-fixture.exe"
    } else {
        "tweakloom-owned-target-fixture"
    });
    regular_one_link(&open_regular(&sibling)?)?;
    let target = OwnedTarget::spawn(sibling);
    observation(directory, &target, "ready", false, 0)?;
    let identity = target.identity.public();
    let fence = ExecutionFence::new();
    let adapter = FixtureTarget {
        target: &target,
        directory,
        sequence: 0,
        previous_control: 0,
        paused: false,
        fence: fence.clone(),
    };
    #[cfg(windows)]
    let result = {
        use std::os::windows::io::AsHandle;
        // Clone owned private handles. No global stdio lock is held by a thread
        // that can block; the monitored service owns cancellation and joins.
        let input: File = io::stdin().as_handle().try_clone_to_owned()?.into();
        let output: File = io::stdout().as_handle().try_clone_to_owned()?.into();
        broker_service::serve_monitored_with_fence(adapter, identity, input, output, fence)
    };
    #[cfg(not(windows))]
    let result = broker_service::serve(
        adapter,
        identity,
        &mut BufReader::new(io::stdin().lock()),
        &mut io::stdout().lock(),
    );
    // Snapshot before retiring the actual owned child, then persist its confirmed closure.
    let mut final_bytes = Vec::new();
    open_regular(&directory.join("broker-observation.json"))?
        .take((OBSERVATION_LIMIT + 1) as u64)
        .read_to_end(&mut final_bytes)?;
    if final_bytes.len() > OBSERVATION_LIMIT {
        return Err(io::ErrorKind::InvalidData.into());
    }
    let mut final_value: Value = serde_json::from_slice(&final_bytes)?;
    // Process retirement and journal restoration are separate observations.
    // In particular EOF with a preserved external conflict returns3 even though
    // this owned fictional target is subsequently retired successfully.
    #[cfg(windows)]
    let exit_code = result.as_ref().map(|outcome| outcome.exit_code);
    #[cfg(not(windows))]
    let exit_code = result.as_ref().copied();
    final_value["service_exit_code"] = exit_code
        .as_ref()
        .ok()
        .map_or(Value::Null, |code| json!(code));
    final_value["cleanup_outcome"] = json!(match &exit_code {
        Ok(0) => "confirmed",
        Ok(3) => "incomplete",
        _ => "unconfirmed",
    });
    #[cfg(windows)]
    {
        use tweakloom_trainer_host::broker::CleanupStatus;
        final_value["io_closed"] = result
            .as_ref()
            .ok()
            .map_or(Value::Null, |outcome| json!(outcome.io_closed));
        final_value["typed_cleanup"] = result.as_ref().ok().map_or(Value::Null, |outcome| {
            let report = outcome.cleanup;
            json!({"status":match report.status {
                CleanupStatus::Restored => "restored",
                CleanupStatus::TargetRetired => "target_retired",
                CleanupStatus::Incomplete => "incomplete",
            }, "remaining":report.remaining,"restored":report.restored,"conflicts":report.conflicts})
        });
    }
    // Read current actual values before retirement, never convert a later held
    // target exit into restoration proof for the historical service result.
    final_value["values"] = serde_json::to_value(target.values())?;
    final_value["writes"] = target.command(json!({"op":"inspect"}))["writes"].clone();
    target.retire();
    final_value["closed"] = json!(true);
    final_value["event"] = json!("closed");
    write_observation(directory, &final_value)?;
    #[cfg(windows)]
    let result = result.map(|outcome| outcome.exit_code);
    result
}

fn main() {
    std::panic::set_hook(Box::new(|_| {}));
    let result = std::panic::catch_unwind(run);
    std::process::exit(match result {
        Ok(Ok(code)) => code,
        _ => 2,
    });
}
