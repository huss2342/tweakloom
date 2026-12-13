//! Feature-only held-handle observations of this test's fixed unified owner tree.
//! Termination is fail-only fixture containment, never restoration evidence.
#[cfg(windows)]
mod fixture {
    use serde::Deserialize;
    use serde_json::json;
    use std::{
        fs,
        io::{self, BufRead, Read, Write},
        mem::zeroed,
        os::windows::io::{AsRawHandle, FromRawHandle, OwnedHandle},
        path::Path,
        thread,
        time::{Duration, Instant},
    };
    use windows_sys::Win32::{
        Foundation::{FILETIME, INVALID_HANDLE_VALUE, WAIT_OBJECT_0, WAIT_TIMEOUT},
        System::{
            Diagnostics::ToolHelp::{
                CreateToolhelp32Snapshot, PROCESSENTRY32W, Process32FirstW, Process32NextW,
                TH32CS_SNAPPROCESS,
            },
            Threading::{
                GetProcessTimes, OpenProcess, PROCESS_QUERY_LIMITED_INFORMATION,
                PROCESS_SYNCHRONIZE, PROCESS_TERMINATE, QueryFullProcessImageNameW,
                TerminateProcess, WaitForSingleObject,
            },
        },
    };

    struct Held {
        handle: OwnedHandle,
        pid: u32,
        created: u64,
    }
    impl Held {
        fn live(&self) -> bool {
            unsafe { WaitForSingleObject(self.handle.as_raw_handle(), 0) == WAIT_TIMEOUT }
        }
        fn wait(&self, deadline: Instant) -> bool {
            let ms = deadline
                .saturating_duration_since(Instant::now())
                .as_millis()
                .min(15000) as u32;
            unsafe { WaitForSingleObject(self.handle.as_raw_handle(), ms) == WAIT_OBJECT_0 }
        }
        fn cpu(&self) -> io::Result<u64> {
            let times = times(&self.handle)?;
            Ok(value(times[2]) + value(times[3]))
        }
    }
    fn value(time: FILETIME) -> u64 {
        (u64::from(time.dwHighDateTime) << 32) | u64::from(time.dwLowDateTime)
    }
    fn times(handle: &OwnedHandle) -> io::Result<[FILETIME; 4]> {
        let mut result: [FILETIME; 4] = unsafe { zeroed() };
        let p = result.as_mut_ptr();
        if unsafe { GetProcessTimes(handle.as_raw_handle(), p, p.add(1), p.add(2), p.add(3)) } == 0
        {
            return Err(io::Error::last_os_error());
        }
        Ok(result)
    }
    fn open(pid: u32, expected: &Path) -> io::Result<Held> {
        let raw = unsafe {
            OpenProcess(
                PROCESS_QUERY_LIMITED_INFORMATION | PROCESS_SYNCHRONIZE | PROCESS_TERMINATE,
                0,
                pid,
            )
        };
        if raw.is_null() {
            return Err(io::Error::last_os_error());
        }
        let handle = unsafe { OwnedHandle::from_raw_handle(raw) };
        let mut name = [0u16; 32768];
        let mut length = name.len() as u32;
        if unsafe {
            QueryFullProcessImageNameW(handle.as_raw_handle(), 0, name.as_mut_ptr(), &mut length)
        } == 0
        {
            return Err(io::Error::last_os_error());
        }
        let image =
            String::from_utf16(&name[..length as usize]).map_err(|_| io::ErrorKind::InvalidData)?;
        let actual = fs::canonicalize(image)?;
        let expected = fs::canonicalize(expected)?;
        if !actual
            .to_str()
            .ok_or(io::ErrorKind::InvalidData)?
            .eq_ignore_ascii_case(expected.to_str().ok_or(io::ErrorKind::InvalidData)?)
        {
            return Err(io::ErrorKind::InvalidData.into());
        }
        let times = times(&handle)?;
        let held = Held {
            handle,
            pid,
            created: value(times[0]),
        };
        if held.created == 0 || !held.live() {
            return Err(io::ErrorKind::InvalidData.into());
        }
        Ok(held)
    }
    struct Family {
        owner: Held,
        lua: Option<Held>,
        target: Option<Held>,
        finished: bool,
    }
    impl Family {
        fn populate(&mut self, directory: &Path) -> io::Result<()> {
            let deadline = Instant::now() + Duration::from_secs(3);
            loop {
                let raw = unsafe { CreateToolhelp32Snapshot(TH32CS_SNAPPROCESS, 0) };
                if raw.is_null() || raw == INVALID_HANDLE_VALUE {
                    return Err(io::Error::last_os_error());
                }
                let snapshot = unsafe { OwnedHandle::from_raw_handle(raw) };
                let mut entry: PROCESSENTRY32W = unsafe { zeroed() };
                entry.dwSize = std::mem::size_of::<PROCESSENTRY32W>() as u32;
                let mut more =
                    unsafe { Process32FirstW(snapshot.as_raw_handle(), &mut entry) } != 0;
                while more {
                    if entry.th32ParentProcessID == self.owner.pid {
                        let end = entry
                            .szExeFile
                            .iter()
                            .position(|c| *c == 0)
                            .unwrap_or(entry.szExeFile.len());
                        let name = String::from_utf16_lossy(&entry.szExeFile[..end]);
                        let slot = if name.eq_ignore_ascii_case("tweakloom-trainer-host.exe") {
                            &mut self.lua
                        } else if name.eq_ignore_ascii_case("tweakloom-owned-target-fixture.exe") {
                            &mut self.target
                        } else {
                            more = unsafe { Process32NextW(snapshot.as_raw_handle(), &mut entry) }
                                != 0;
                            continue;
                        };
                        if slot.is_none() {
                            let held = open(entry.th32ProcessID, &directory.join(&name))?;
                            if held.created < self.owner.created {
                                return Err(io::ErrorKind::InvalidData.into());
                            }
                            *slot = Some(held);
                        }
                    }
                    more = unsafe { Process32NextW(snapshot.as_raw_handle(), &mut entry) } != 0;
                }
                if self.lua.is_some() && self.target.is_some() {
                    return Ok(());
                }
                if Instant::now() >= deadline || !self.owner.live() {
                    return Err(io::ErrorKind::TimedOut.into());
                }
                thread::sleep(Duration::from_millis(5));
            }
        }
        fn contain(&mut self) -> bool {
            for process in [
                &self.owner,
                self.lua.as_ref().unwrap_or(&self.owner),
                self.target.as_ref().unwrap_or(&self.owner),
            ] {
                if process.live() {
                    unsafe {
                        TerminateProcess(process.handle.as_raw_handle(), 9);
                    }
                }
            }
            let deadline = Instant::now() + Duration::from_secs(3);
            self.owner.wait(deadline)
                && self.lua.as_ref().is_none_or(|p| p.wait(deadline))
                && self.target.as_ref().is_none_or(|p| p.wait(deadline))
        }
    }
    impl Drop for Family {
        fn drop(&mut self) {
            if !self.finished {
                let _ = self.contain();
            }
        }
    }
    #[derive(Deserialize)]
    #[serde(deny_unknown_fields)]
    struct Bootstrap {
        owner_pid: u32,
    }
    #[derive(Deserialize)]
    #[serde(tag = "op", rename_all = "snake_case", deny_unknown_fields)]
    enum Command {
        Check,
        WaitLua,
        TerminateLua,
        TerminateOwner,
        Finish,
        Contain,
    }
    fn read(input: &mut impl BufRead) -> io::Result<Option<Vec<u8>>> {
        let mut bytes = Vec::new();
        Read::by_ref(input)
            .take(513)
            .read_until(b'\n', &mut bytes)?;
        if bytes.is_empty() {
            return Ok(None);
        }
        if bytes.len() > 512 || bytes.pop() != Some(b'\n') {
            return Err(io::ErrorKind::InvalidData.into());
        }
        Ok(Some(bytes))
    }
    fn emit(value: serde_json::Value) -> io::Result<()> {
        let mut bytes = serde_json::to_vec(&value)?;
        bytes.push(b'\n');
        if bytes.len() > 1024 {
            return Err(io::ErrorKind::InvalidData.into());
        }
        let mut out = io::stdout().lock();
        out.write_all(&bytes)?;
        out.flush()
    }
    pub fn run() -> io::Result<i32> {
        if std::env::args_os().len() != 1 {
            return Err(io::ErrorKind::InvalidInput.into());
        }
        let exe = std::env::current_exe()?;
        let dir = exe.parent().ok_or(io::ErrorKind::InvalidInput)?;
        let mut input = io::BufReader::new(io::stdin());
        let boot: Bootstrap =
            serde_json::from_slice(&read(&mut input)?.ok_or(io::ErrorKind::UnexpectedEof)?)?;
        if boot.owner_pid == 0 {
            return Err(io::ErrorKind::InvalidData.into());
        }
        let mut family = Family {
            owner: open(
                boot.owner_pid,
                &dir.join("tweakloom-owned-runtime-fixture.exe"),
            )?,
            lua: None,
            target: None,
            finished: false,
        };
        family.populate(dir)?;
        emit(
            json!({"status":"ready","owner_pid":family.owner.pid,"worker_pid":family.lua.as_ref().unwrap().pid,"target_pid":family.target.as_ref().unwrap().pid}),
        )?;
        for _ in 0..64 {
            let Some(bytes) = read(&mut input)? else {
                return Ok(2);
            };
            let command: Command = serde_json::from_slice(&bytes)?;
            match command {
                Command::Check => emit(
                    json!({"status":"checked","owner_alive":family.owner.live(),"lua_alive":family.lua.as_ref().unwrap().live(),"target_alive":family.target.as_ref().unwrap().live(),"lua_cpu_100ns":family.lua.as_ref().unwrap().cpu()?.to_string()}),
                )?,
                Command::WaitLua => {
                    let exited = family
                        .lua
                        .as_ref()
                        .unwrap()
                        .wait(Instant::now() + Duration::from_secs(12));
                    emit(
                        json!({"status":"lua-exited","lua_exited":exited,"target_alive":family.target.as_ref().unwrap().live()}),
                    )?;
                }
                Command::TerminateLua => {
                    let lua = family.lua.as_ref().unwrap();
                    if unsafe { TerminateProcess(lua.handle.as_raw_handle(), 9) } == 0 {
                        return Err(io::Error::last_os_error());
                    }
                    let exited = lua.wait(Instant::now() + Duration::from_secs(3));
                    emit(json!({"status":"lua-terminated","lua_exited":exited}))?;
                }
                Command::TerminateOwner => {
                    if unsafe { TerminateProcess(family.owner.handle.as_raw_handle(), 9) } == 0 {
                        return Err(io::Error::last_os_error());
                    }
                    let exited = family.owner.wait(Instant::now() + Duration::from_secs(3));
                    emit(
                        json!({"status":"owner-terminated","owner_exited":exited,"target_alive":family.target.as_ref().unwrap().live()}),
                    )?;
                }
                Command::Finish => {
                    let until = Instant::now() + Duration::from_secs(12);
                    let all = family.owner.wait(until)
                        && family.lua.as_ref().unwrap().wait(until)
                        && family.target.as_ref().unwrap().wait(until);
                    emit(json!({"status":"finished","all_exited":all}))?;
                    family.finished = all;
                    return Ok(if all { 0 } else { 2 });
                }
                Command::Contain => {
                    let all = family.contain();
                    emit(json!({"status":"contained","all_exited":all}))?;
                    family.finished = all;
                    return Ok(if all { 0 } else { 2 });
                }
            }
        }
        Ok(2)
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
