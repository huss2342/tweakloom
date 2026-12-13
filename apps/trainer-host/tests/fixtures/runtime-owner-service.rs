//! Feature-only unified runtime over one cooperative fictional owned child.
//! Fixed sibling controls/observations are test evidence, never production ingress.
#[cfg(windows)]
#[path = "owned-adapter.rs"]
mod owned_adapter;
#[cfg(windows)]
#[path = "runtime-owner-pressure.rs"]
mod pressure;

#[cfg(windows)]
mod fixture {
    use super::owned_adapter::OwnedTarget;
    use serde::Deserialize;
    use serde_json::{Value, json};
    use std::{
        fs::{self, File, OpenOptions},
        io::{self, Read, Write},
        os::windows::{
            fs::MetadataExt,
            io::{AsHandle, AsRawHandle, FromRawHandle, OwnedHandle},
        },
        path::{Path, PathBuf},
        thread,
        time::{Duration, Instant},
    };
    use tweakloom_trainer_host::{
        broker::{Exchange, SessionContext, Target, TargetError, TargetIdentity, TargetState},
        model::{Program, Scalar},
        runtime_owner::serve_legacy_runtime as serve_runtime,
    };
    use windows_sys::Win32::{
        Foundation::{INVALID_HANDLE_VALUE, WAIT_OBJECT_0},
        System::{
            Diagnostics::ToolHelp::{
                CreateToolhelp32Snapshot, PROCESSENTRY32W, Process32FirstW, Process32NextW,
                TH32CS_SNAPPROCESS,
            },
            Threading::{
                OpenProcess, PROCESS_QUERY_LIMITED_INFORMATION, PROCESS_SYNCHRONIZE,
                QueryFullProcessImageNameW, WaitForSingleObject,
            },
        },
    };

    fn regular(path: &Path, maximum: u64) -> io::Result<File> {
        let metadata = fs::symlink_metadata(path)?;
        if !metadata.is_file()
            || metadata.file_attributes() & 0x400 != 0
            || metadata.len() > maximum
        {
            return Err(io::ErrorKind::InvalidData.into());
        }
        let file = File::open(path)?;
        if !file.metadata()?.is_file() {
            return Err(io::ErrorKind::InvalidData.into());
        }
        Ok(file)
    }
    fn write_observation(directory: &Path, value: &Value) -> io::Result<()> {
        let bytes = serde_json::to_vec(value)?;
        if bytes.len() > 8192 {
            return Err(io::ErrorKind::InvalidData.into());
        }
        let temporary = directory.join("runtime-owner-observation.pending");
        let mut output = OpenOptions::new()
            .write(true)
            .create_new(true)
            .open(&temporary)?;
        output.write_all(&bytes)?;
        output.sync_all()?;
        drop(output);
        fs::rename(temporary, directory.join("runtime-owner-observation.json"))
    }
    fn worker(directory: &Path) -> io::Result<Option<OwnedHandle>> {
        let raw = unsafe { CreateToolhelp32Snapshot(TH32CS_SNAPPROCESS, 0) };
        if raw == INVALID_HANDLE_VALUE || raw.is_null() {
            return Err(io::Error::last_os_error());
        }
        let snapshot = unsafe { OwnedHandle::from_raw_handle(raw) };
        let mut entry: PROCESSENTRY32W = unsafe { std::mem::zeroed() };
        entry.dwSize = std::mem::size_of::<PROCESSENTRY32W>() as u32;
        let expected = fs::canonicalize(directory.join("tweakloom-trainer-host.exe"))?;
        let mut more = unsafe { Process32FirstW(snapshot.as_raw_handle(), &mut entry) } != 0;
        while more {
            if entry.th32ParentProcessID == std::process::id() {
                let raw = unsafe {
                    OpenProcess(
                        PROCESS_QUERY_LIMITED_INFORMATION | PROCESS_SYNCHRONIZE,
                        0,
                        entry.th32ProcessID,
                    )
                };
                if !raw.is_null() {
                    let handle = unsafe { OwnedHandle::from_raw_handle(raw) };
                    let mut name = [0u16; 32768];
                    let mut length = name.len() as u32;
                    if unsafe {
                        QueryFullProcessImageNameW(
                            handle.as_raw_handle(),
                            0,
                            name.as_mut_ptr(),
                            &mut length,
                        )
                    } != 0
                    {
                        let image = String::from_utf16(&name[..length as usize])
                            .map_err(|_| io::ErrorKind::InvalidData)?;
                        if fs::canonicalize(image)?
                            .to_str()
                            .ok_or(io::ErrorKind::InvalidData)?
                            .eq_ignore_ascii_case(
                                expected.to_str().ok_or(io::ErrorKind::InvalidData)?,
                            )
                        {
                            return Ok(Some(handle));
                        }
                    }
                }
            }
            more = unsafe { Process32NextW(snapshot.as_raw_handle(), &mut entry) } != 0;
        }
        Ok(None)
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
        Unreadable {
            sequence: u64,
            value: bool,
        },
    }
    struct FixtureTarget {
        target: OwnedTarget,
        directory: PathBuf,
        previous: u64,
        sequence: u64,
        unreadable: bool,
        unreadable_after_write: bool,
        lua: Option<OwnedHandle>,
        pressure: Option<super::pressure::Pressure>,
        pressure_observed: bool,
    }
    impl FixtureTarget {
        fn before(&mut self) -> Result<(), TargetError> {
            let path = self.directory.join("runtime-owner-control.json");
            if !path.try_exists().map_err(|_| TargetError::Unavailable)? {
                return Ok(());
            }
            let mut bytes = Vec::new();
            regular(&path, 4096)
                .map_err(|_| TargetError::Unavailable)?
                .take(4097)
                .read_to_end(&mut bytes)
                .map_err(|_| TargetError::Unavailable)?;
            if bytes.len() > 4096 {
                return Err(TargetError::Unavailable);
            }
            let control: Control =
                serde_json::from_slice(&bytes).map_err(|_| TargetError::Unavailable)?;
            let sequence = match &control {
                Control::External { sequence, .. }
                | Control::Fault { sequence, .. }
                | Control::Unreadable { sequence, .. } => *sequence,
            };
            if sequence <= self.previous {
                return Ok(());
            }
            if sequence > 10000 {
                return Err(TargetError::Unavailable);
            }
            match control {
                Control::External { binding, value, .. } => {
                    if !["a", "b", "zero", "enabled", "note"].contains(&binding.as_str()) {
                        return Err(TargetError::Unavailable);
                    }
                    self.target.external(&binding, value);
                }
                Control::Fault { binding, kind, .. } => {
                    if !["a", "b", "zero", "enabled", "note"].contains(&binding.as_str())
                        || ![
                            "write_then_error",
                            "before_write",
                            "read_error",
                            "write_then_read_error",
                            "write_then_unreadable",
                            "change_identity",
                        ]
                        .contains(&kind.as_str())
                    {
                        return Err(TargetError::Unavailable);
                    }
                    if kind == "write_then_unreadable" {
                        self.unreadable_after_write = true;
                    } else {
                        self.target.fault(&binding, &kind);
                    }
                }
                Control::Unreadable { value, .. } => self.unreadable = value,
            }
            self.previous = sequence;
            Ok(())
        }
        fn observe(&mut self, event: &str, closed: bool) -> io::Result<()> {
            self.sequence += 1;
            if self.lua.is_none() {
                self.lua = worker(&self.directory)?;
            }
            let inspected = self.target.command(json!({"op":"inspect"}));
            write_observation(
                &self.directory,
                &json!({
                    "sequence":self.sequence,"owner_pid":std::process::id(),"target_pid":self.target.identity.public().process_id,
                    "event":event,"closed":closed,"target_alive":!closed,"values":self.target.values(),"writes":inspected["writes"],
                    "lua_exited":self.lua.as_ref().map(|handle|unsafe{WaitForSingleObject(handle.as_raw_handle(),0)==WAIT_OBJECT_0}),
                    "unreadable":self.unreadable,
                "pressure_pending":self.pressure.as_ref().is_some_and(super::pressure::Pressure::pending),
                }),
            )
        }
        fn after(&mut self, event: &str) -> Result<(), TargetError> {
            self.observe(event, false)
                .map_err(|_| TargetError::Unavailable)
        }
    }
    impl Target for FixtureTarget {
        fn state(&mut self, expected: &TargetIdentity) -> Result<TargetState, TargetError> {
            self.before()?;
            let result = self.target.adapter.clone().state(expected);
            self.after("state")?;
            result
        }
        fn read(
            &mut self,
            expected: &TargetIdentity,
            binding: &str,
        ) -> Result<Scalar, TargetError> {
            self.before()?;
            let result = if self.unreadable {
                Err(TargetError::Unavailable)
            } else {
                self.target.adapter.clone().read(expected, binding)
            };
            self.after("read")?;
            if matches!(result,Ok(Scalar::Number(value)) if value.to_bits()==1_f64.to_bits())
                && !self.pressure_observed
                && self
                    .pressure
                    .as_ref()
                    .is_some_and(super::pressure::Pressure::pending)
            {
                let deadline = Instant::now() + Duration::from_secs(3);
                let observed = self.directory.join("runtime-owner-pressure-observed");
                while Instant::now() < deadline && !observed.try_exists().unwrap_or(false) {
                    thread::sleep(Duration::from_millis(2));
                }
                if !observed.try_exists().unwrap_or(false) {
                    return Err(TargetError::Unavailable);
                }
                self.pressure_observed = true;
            }
            result
        }
        fn compare_exchange(
            &mut self,
            expected: &TargetIdentity,
            binding: &str,
            old: &Scalar,
            new: &Scalar,
        ) -> Result<Exchange, TargetError> {
            self.before()?;
            let result = self
                .target
                .adapter
                .clone()
                .compare_exchange(expected, binding, old, new);
            if result == Ok(Exchange::Applied) && self.unreadable_after_write {
                self.unreadable = true;
                self.unreadable_after_write = false;
            }
            if result == Ok(Exchange::Applied)
                && self.pressure.is_none()
                && super::pressure::armed(&self.directory)
            {
                self.pressure = Some(
                    super::pressure::Pressure::start(&self.directory)
                        .map_err(|_| TargetError::Unavailable)?,
                );
            }
            self.after("cas")?;
            result
        }
    }
    impl Drop for FixtureTarget {
        fn drop(&mut self) {
            if let Some(pressure) = self.pressure.take() {
                drop(pressure);
                let _ = super::pressure::released(&self.directory);
            }
            // Values are observed while the exact child still answers. Its later
            // retirement must never become evidence that the journal restored.
            let _ = self.observe("before-retire", false);
            if self
                .directory
                .join("runtime-owner-hold-retirement")
                .try_exists()
                .unwrap_or(true)
            {
                let until = Instant::now() + Duration::from_secs(5);
                while Instant::now() < until
                    && !self
                        .directory
                        .join("runtime-owner-retire")
                        .try_exists()
                        .unwrap_or(false)
                {
                    thread::sleep(Duration::from_millis(5));
                }
            }
            self.target.retire();
            if let Ok(mut file) =
                regular(&self.directory.join("runtime-owner-observation.json"), 8192)
            {
                let mut bytes = Vec::new();
                if file.read_to_end(&mut bytes).is_ok()
                    && let Ok(mut value) = serde_json::from_slice::<Value>(&bytes)
                {
                    value["event"] = json!("retired");
                    value["closed"] = json!(true);
                    value["target_alive"] = json!(false);
                    let _ = write_observation(&self.directory, &value);
                }
            }
        }
    }
    pub fn run() -> io::Result<i32> {
        if std::env::args_os().len() != 1 {
            return Err(io::ErrorKind::InvalidInput.into());
        }
        let executable = std::env::current_exe()?;
        let directory = executable
            .parent()
            .ok_or(io::ErrorKind::InvalidInput)?
            .to_path_buf();
        let input: File = io::stdin().as_handle().try_clone_to_owned()?.into();
        let output: File = io::stdout().as_handle().try_clone_to_owned()?.into();
        let receipt: File = io::stderr().as_handle().try_clone_to_owned()?.into();
        Ok(serve_runtime(
            input,
            output,
            receipt,
            move |_: &Program, _: &SessionContext| {
                let path = directory.join("tweakloom-owned-target-fixture.exe");
                regular(&path, 32 * 1024 * 1024).map_err(|_| TargetError::Unavailable)?;
                let target = OwnedTarget::spawn(path);
                let identity = target.identity.public();
                let mut adapter = FixtureTarget {
                    target,
                    directory,
                    previous: 0,
                    sequence: 0,
                    unreadable: false,
                    unreadable_after_write: false,
                    lua: None,
                    pressure: None,
                    pressure_observed: false,
                };
                adapter.after("bound")?;
                Ok((adapter, identity))
            },
        ))
    }
}
fn main() {
    std::panic::set_hook(Box::new(|_| {}));
    #[cfg(windows)]
    let code = match std::panic::catch_unwind(fixture::run) {
        Ok(Ok(code)) => code,
        _ => 2,
    };
    #[cfg(not(windows))]
    let code = 2;
    std::process::exit(code);
}
