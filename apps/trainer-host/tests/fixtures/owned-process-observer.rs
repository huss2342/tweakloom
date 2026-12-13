//! Feature-only evidence over one fixture guardian and its fixed-sibling child.
//! Never a production process selector or an arbitrary-image termination API.
#[cfg(windows)]
mod windows {
    use serde::Deserialize;
    use serde_json::json;
    use std::{
        fs,
        io::{self, BufRead, Read, Write},
        mem,
        os::windows::fs::MetadataExt,
        path::{Path, PathBuf},
        thread,
        time::{Duration, Instant},
    };
    use windows_sys::Win32::{
        Foundation::{
            CloseHandle, FILETIME, HANDLE, INVALID_HANDLE_VALUE, WAIT_OBJECT_0, WAIT_TIMEOUT,
        },
        System::{
            Diagnostics::ToolHelp::{
                CreateToolhelp32Snapshot, PROCESSENTRY32W, Process32FirstW, Process32NextW,
                TH32CS_SNAPPROCESS,
            },
            Threading::{
                GetExitCodeProcess, GetProcessTimes, OpenProcess,
                PROCESS_QUERY_LIMITED_INFORMATION, PROCESS_TERMINATE, QueryFullProcessImageNameW,
                TerminateProcess, WaitForSingleObject,
            },
        },
    };

    const SYNCHRONIZE: u32 = 0x0010_0000;
    const WAIT_MS: u32 = 10000;

    struct Handle(HANDLE);
    impl Drop for Handle {
        fn drop(&mut self) {
            // Every instance was obtained from a successful Windows handle call.
            unsafe {
                CloseHandle(self.0);
            }
        }
    }

    #[derive(Deserialize)]
    #[serde(deny_unknown_fields)]
    struct Bootstrap {
        guardian_pid: u32,
        #[serde(default)]
        mode: Mode,
        #[serde(default)]
        action: Action,
    }

    #[derive(Default, Deserialize)]
    #[serde(rename_all = "snake_case")]
    enum Mode {
        #[default]
        Lua,
        Runtime,
    }

    #[derive(Default, Deserialize)]
    #[serde(rename_all = "snake_case")]
    enum Action {
        #[default]
        Wait,
        TerminateLua,
    }

    struct Held {
        handle: Handle,
        pid: u32,
        created: u64,
    }

    fn emit(value: serde_json::Value) -> io::Result<()> {
        let mut bytes = serde_json::to_vec(&value)?;
        bytes.push(b'\n');
        if bytes.len() > 512 {
            return Err(io::ErrorKind::InvalidData.into());
        }
        let mut output = io::stdout().lock();
        output.write_all(&bytes)?;
        output.flush()
    }

    fn expected_image(path: &Path) -> io::Result<PathBuf> {
        let metadata = fs::symlink_metadata(path)?;
        if !metadata.is_file() || metadata.file_attributes() & 0x400 != 0 {
            return Err(io::ErrorKind::InvalidData.into());
        }
        fs::canonicalize(path)
    }

    fn open(pid: u32, expected: &Path) -> io::Result<Held> {
        // The PID comes only from this test's live owned coordinator Child;
        // image verification precedes any fixture-only cleanup operation.
        let raw = unsafe {
            OpenProcess(
                PROCESS_QUERY_LIMITED_INFORMATION | PROCESS_TERMINATE | SYNCHRONIZE,
                0,
                pid,
            )
        };
        if raw.is_null() {
            return Err(io::Error::last_os_error());
        }
        let handle = Handle(raw);
        let mut image = [0u16; 32768];
        let mut length = image.len() as u32;
        if unsafe { QueryFullProcessImageNameW(handle.0, 0, image.as_mut_ptr(), &mut length) } == 0
        {
            return Err(io::Error::last_os_error());
        }
        let image = String::from_utf16(&image[..length as usize])
            .map_err(|_| io::ErrorKind::InvalidData)?;
        let actual = fs::canonicalize(image)?;
        if !actual
            .to_str()
            .ok_or(io::ErrorKind::InvalidData)?
            .eq_ignore_ascii_case(expected.to_str().ok_or(io::ErrorKind::InvalidData)?)
        {
            return Err(io::ErrorKind::InvalidData.into());
        }
        let zero = FILETIME {
            dwLowDateTime: 0,
            dwHighDateTime: 0,
        };
        let (mut creation, mut exit, mut kernel, mut user) = (zero, zero, zero, zero);
        if unsafe { GetProcessTimes(handle.0, &mut creation, &mut exit, &mut kernel, &mut user) }
            == 0
        {
            return Err(io::Error::last_os_error());
        }
        let created = ((creation.dwHighDateTime as u64) << 32) | creation.dwLowDateTime as u64;
        if created == 0 || unsafe { WaitForSingleObject(handle.0, 0) } != WAIT_TIMEOUT {
            return Err(io::ErrorKind::InvalidData.into());
        }
        Ok(Held {
            handle,
            pid,
            created,
        })
    }

    fn processes() -> io::Result<Vec<(u32, u32)>> {
        let snapshot = unsafe { CreateToolhelp32Snapshot(TH32CS_SNAPPROCESS, 0) };
        if snapshot == INVALID_HANDLE_VALUE {
            return Err(io::Error::last_os_error());
        }
        let snapshot = Handle(snapshot);
        // PROCESSENTRY32W is the documented plain C process-entry structure.
        let mut entry: PROCESSENTRY32W = unsafe { mem::zeroed() };
        entry.dwSize = mem::size_of::<PROCESSENTRY32W>() as u32;
        let mut result = Vec::new();
        let mut more = unsafe { Process32FirstW(snapshot.0, &mut entry) } != 0;
        while more {
            result.push((entry.th32ProcessID, entry.th32ParentProcessID));
            more = unsafe { Process32NextW(snapshot.0, &mut entry) } != 0;
        }
        Ok(result)
    }

    fn coordinator(guardian: &Held) -> io::Result<Held> {
        let pid = processes()?
            .into_iter()
            .find(|entry| entry.0 == guardian.pid)
            .ok_or(io::ErrorKind::NotFound)?
            .1;
        let raw = unsafe { OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION | SYNCHRONIZE, 0, pid) };
        if raw.is_null() {
            return Err(io::Error::last_os_error());
        }
        let query = Handle(raw);
        let mut image = [0u16; 32768];
        let mut length = image.len() as u32;
        if unsafe { QueryFullProcessImageNameW(query.0, 0, image.as_mut_ptr(), &mut length) } == 0 {
            return Err(io::Error::last_os_error());
        }
        let image = PathBuf::from(
            String::from_utf16(&image[..length as usize])
                .map_err(|_| io::ErrorKind::InvalidData)?,
        );
        if !image
            .file_name()
            .and_then(|name| name.to_str())
            .is_some_and(|name| name.eq_ignore_ascii_case("node.exe"))
        {
            return Err(io::ErrorKind::InvalidData.into());
        }
        let held = open(pid, &expected_image(&image)?)?;
        if held.created > guardian.created {
            return Err(io::ErrorKind::InvalidData.into());
        }
        Ok(held)
    }

    fn child(parent: &Held, expected: &Path) -> io::Result<Held> {
        let deadline = Instant::now() + Duration::from_secs(2);
        loop {
            let mut found = None;
            for (pid, parent_pid) in processes()? {
                if parent_pid == parent.pid {
                    // Runtime mode's Node parent also owns the guardian. Only
                    // the exact fixture image can become the held broker.
                    let candidate = unsafe {
                        OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION | SYNCHRONIZE, 0, pid)
                    };
                    if candidate.is_null() {
                        continue;
                    }
                    let candidate = Handle(candidate);
                    let mut image = [0u16; 32768];
                    let mut length = image.len() as u32;
                    if unsafe {
                        QueryFullProcessImageNameW(candidate.0, 0, image.as_mut_ptr(), &mut length)
                    } == 0
                    {
                        continue;
                    }
                    let image = PathBuf::from(
                        String::from_utf16(&image[..length as usize])
                            .map_err(|_| io::ErrorKind::InvalidData)?,
                    );
                    if !fs::canonicalize(image)?
                        .to_str()
                        .ok_or(io::ErrorKind::InvalidData)?
                        .eq_ignore_ascii_case(expected.to_str().ok_or(io::ErrorKind::InvalidData)?)
                    {
                        continue;
                    }
                    if found.is_some() {
                        return Err(io::ErrorKind::InvalidData.into());
                    }
                    found = Some(pid);
                }
            }
            if unsafe { WaitForSingleObject(parent.handle.0, 0) } != WAIT_TIMEOUT {
                return Err(io::ErrorKind::InvalidData.into());
            }
            if let Some(pid) = found {
                let held = open(pid, expected)?;
                if held.created < parent.created {
                    return Err(io::ErrorKind::InvalidData.into());
                }
                // Recheck the held parent after opening the exact child.
                if unsafe { WaitForSingleObject(parent.handle.0, 0) } != WAIT_TIMEOUT {
                    return Err(io::ErrorKind::InvalidData.into());
                }
                return Ok(held);
            }
            if Instant::now() >= deadline {
                return Err(io::ErrorKind::TimedOut.into());
            }
            thread::sleep(Duration::from_millis(5));
        }
    }

    pub fn run() -> io::Result<i32> {
        if std::env::args_os().len() != 1 {
            return Err(io::ErrorKind::InvalidInput.into());
        }
        let mut bytes = Vec::new();
        io::stdin().lock().take(513).read_until(b'\n', &mut bytes)?;
        if bytes.len() > 512 || bytes.last() != Some(&b'\n') {
            return Err(io::ErrorKind::InvalidData.into());
        }
        let bootstrap: Bootstrap = serde_json::from_slice(&bytes)?;
        if bootstrap.guardian_pid == 0 {
            return Err(io::ErrorKind::InvalidData.into());
        }
        let executable = std::env::current_exe()?;
        let directory = executable.parent().ok_or(io::ErrorKind::InvalidInput)?;
        let guardian = open(
            bootstrap.guardian_pid,
            &expected_image(&directory.join("tweakloom-lua-guardian.exe"))?,
        )?;
        let worker = child(
            &guardian,
            &expected_image(&directory.join("tweakloom-trainer-host.exe"))?,
        )?;
        let runtime = if matches!(bootstrap.mode, Mode::Runtime) {
            let coordinator = coordinator(&guardian)?;
            let broker = child(
                &coordinator,
                &expected_image(&directory.join("tweakloom-owned-broker-fixture.exe"))?,
            )?;
            let target = child(
                &broker,
                &expected_image(&directory.join("tweakloom-owned-target-fixture.exe"))?,
            )?;
            Some((coordinator, broker, target))
        } else {
            None
        };
        let mut ready = json!({"status":"ready","guardian_pid":guardian.pid,"worker_pid":worker.pid,
            "guardian_created":format!("{:016x}",guardian.created),"worker_created":format!("{:016x}",worker.created)});
        if let Some((coordinator, broker, target)) = &runtime {
            ready["coordinator_pid"] = json!(coordinator.pid);
            ready["broker_pid"] = json!(broker.pid);
            ready["target_pid"] = json!(target.pid);
        }
        emit(ready)?;
        if matches!(bootstrap.action, Action::TerminateLua)
            && unsafe { TerminateProcess(worker.handle.0, 9) } == 0
        {
            return Err(io::Error::last_os_error());
        }
        let deadline = Instant::now() + Duration::from_millis(WAIT_MS as u64);
        let mut waits = vec![&worker, &guardian];
        if let Some((_, broker, target)) = &runtime {
            waits.push(broker);
            waits.push(target);
        }
        let confirmed = waits.iter().all(|held| {
            let remaining = deadline
                .saturating_duration_since(Instant::now())
                .as_millis()
                .min(WAIT_MS as u128) as u32;
            unsafe { WaitForSingleObject(held.handle.0, remaining) == WAIT_OBJECT_0 }
        });
        if !confirmed {
            // Fail-only fixture containment of these positively verified held
            // instances. A fallback can never produce a successful test proof.
            unsafe {
                TerminateProcess(guardian.handle.0, 3);
                TerminateProcess(worker.handle.0, 3);
            }
            if let Some((coordinator, broker, target)) = &runtime {
                unsafe {
                    TerminateProcess(coordinator.handle.0, 3);
                    TerminateProcess(broker.handle.0, 3);
                    TerminateProcess(target.handle.0, 3);
                }
            }
            unsafe {
                WaitForSingleObject(worker.handle.0, 3000);
            }
            emit(json!({"status":"timeout","worker_exited":false}))?;
            return Ok(3);
        }
        let mut code = 0;
        if unsafe { GetExitCodeProcess(worker.handle.0, &mut code) } == 0 {
            return Err(io::Error::last_os_error());
        }
        let mut exited = json!({"status":"exited","guardian_pid":guardian.pid,"worker_pid":worker.pid,
            "worker_created":format!("{:016x}",worker.created),"worker_exited":true,"exit_code":code});
        if let Some((_, broker, target)) = &runtime {
            let mut broker_code = 0;
            let mut target_code = 0;
            if unsafe { GetExitCodeProcess(broker.handle.0, &mut broker_code) } == 0
                || unsafe { GetExitCodeProcess(target.handle.0, &mut target_code) } == 0
            {
                return Err(io::Error::last_os_error());
            }
            exited["broker_exited"] = json!(true);
            exited["broker_exit_code"] = json!(broker_code);
            exited["target_exited"] = json!(true);
            exited["target_exit_code"] = json!(target_code);
        }
        emit(exited)?;
        Ok(0)
    }
}

fn main() {
    std::panic::set_hook(Box::new(|_| {}));
    #[cfg(windows)]
    let code = match std::panic::catch_unwind(windows::run) {
        Ok(Ok(code)) => code,
        _ => 2,
    };
    #[cfg(not(windows))]
    let code = 2;
    std::process::exit(code);
}
