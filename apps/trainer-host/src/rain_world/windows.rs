use super::{RainWorldPolicy, wire::FRAME_LIMIT};
use crate::{broker::TargetError, durable_model::ProcessIdentity};
use sha2::{Digest, Sha256};
use std::{
    fs::{self, File, OpenOptions},
    io::{self, Read},
    mem::{size_of, zeroed},
    os::windows::{
        fs::{MetadataExt, OpenOptionsExt},
        io::{AsRawHandle, FromRawHandle, OwnedHandle},
    },
    path::{Path, PathBuf},
    ptr::{null, null_mut},
    sync::atomic::{AtomicBool, Ordering},
    thread,
    time::{Duration, Instant},
};
use windows_sys::Win32::{
    Foundation::*,
    Security::*,
    Storage::FileSystem::*,
    System::{Diagnostics::ToolHelp::*, Pipes::*, Threading::*},
};

pub(crate) fn invalid() -> io::Error {
    io::ErrorKind::InvalidData.into()
}
fn check(value: i32) -> io::Result<()> {
    if value == 0 {
        Err(io::Error::last_os_error())
    } else {
        Ok(())
    }
}
unsafe fn own(raw: HANDLE) -> io::Result<OwnedHandle> {
    if raw.is_null() || raw == INVALID_HANDLE_VALUE {
        Err(io::Error::last_os_error())
    } else {
        Ok(unsafe { OwnedHandle::from_raw_handle(raw) })
    }
}
fn wide(value: &std::ffi::OsStr) -> io::Result<Vec<u16>> {
    use std::os::windows::ffi::OsStrExt;
    let mut bytes: Vec<_> = value.encode_wide().collect();
    if bytes.is_empty() || bytes.len() > 32767 || bytes.contains(&0) {
        return Err(invalid());
    }
    bytes.push(0);
    Ok(bytes)
}
fn birth(raw: HANDLE, pid: u32) -> io::Result<ProcessIdentity> {
    let (mut created, mut exited, mut kernel, mut user) =
        unsafe { (zeroed(), zeroed(), zeroed(), zeroed()) };
    check(unsafe { GetProcessTimes(raw, &mut created, &mut exited, &mut kernel, &mut user) })?;
    let created = (u64::from(created.dwHighDateTime) << 32) | u64::from(created.dwLowDateTime);
    if created == 0 {
        return Err(invalid());
    }
    Ok(ProcessIdentity { pid, created })
}
pub(crate) fn current_birth() -> io::Result<ProcessIdentity> {
    birth(unsafe { GetCurrentProcess() }, std::process::id())
}
fn process(pid: u32) -> io::Result<OwnedHandle> {
    unsafe {
        own(OpenProcess(
            PROCESS_QUERY_LIMITED_INFORMATION | PROCESS_SYNCHRONIZE,
            0,
            pid,
        ))
    }
}
fn image_path(process: &OwnedHandle) -> io::Result<PathBuf> {
    let mut name = vec![0u16; 32768];
    let mut length = name.len() as u32;
    check(unsafe {
        QueryFullProcessImageNameW(process.as_raw_handle(), 0, name.as_mut_ptr(), &mut length)
    })?;
    fs::canonicalize(String::from_utf16(&name[..length as usize]).map_err(|_| invalid())?)
}
fn token_user(raw: HANDLE) -> io::Result<(OwnedHandle, Vec<usize>)> {
    let mut token = null_mut();
    check(unsafe { OpenProcessToken(raw, TOKEN_QUERY, &mut token) })?;
    let token = unsafe { own(token) }?;
    let mut size = 0;
    unsafe {
        GetTokenInformation(token.as_raw_handle(), TokenUser, null_mut(), 0, &mut size);
    }
    if size == 0 || size > 4096 {
        return Err(invalid());
    }
    let mut bytes = vec![0usize; (size as usize).div_ceil(size_of::<usize>())];
    check(unsafe {
        GetTokenInformation(
            token.as_raw_handle(),
            TokenUser,
            bytes.as_mut_ptr().cast(),
            size,
            &mut size,
        )
    })?;
    Ok((token, bytes))
}
fn same_user_session(handle: &OwnedHandle, pid: u32) -> io::Result<()> {
    if pid == 0 {
        return Err(invalid());
    }
    let (mut current_session, mut peer_session) = (0u32, 0u32);
    let (ta, a) = token_user(unsafe { GetCurrentProcess() })?;
    let (tb, b) = token_user(handle.as_raw_handle())?;
    let mut length = 0;
    check(unsafe {
        GetTokenInformation(
            ta.as_raw_handle(),
            TokenSessionId,
            (&mut current_session as *mut u32).cast(),
            4,
            &mut length,
        )
    })?;
    if length != 4 {
        return Err(invalid());
    }
    check(unsafe {
        GetTokenInformation(
            tb.as_raw_handle(),
            TokenSessionId,
            (&mut peer_session as *mut u32).cast(),
            4,
            &mut length,
        )
    })?;
    if length != 4 {
        return Err(invalid());
    }
    if current_session != peer_session {
        return Err(invalid());
    }
    check(unsafe {
        EqualSid(
            (*(a.as_ptr().cast::<TOKEN_USER>())).User.Sid,
            (*(b.as_ptr().cast::<TOKEN_USER>())).User.Sid,
        )
    })
}
pub(crate) fn pin(path: &Path, expected: &str) -> io::Result<File> {
    for ancestor in path.ancestors() {
        let metadata = fs::symlink_metadata(ancestor)?;
        if metadata.file_attributes() & FILE_ATTRIBUTE_REPARSE_POINT != 0 || metadata.is_symlink() {
            return Err(invalid());
        }
    }
    let mut file = OpenOptions::new()
        .read(true)
        .share_mode(FILE_SHARE_READ)
        .custom_flags(FILE_FLAG_OPEN_REPARSE_POINT)
        .open(path)?;
    let mut info: BY_HANDLE_FILE_INFORMATION = unsafe { zeroed() };
    check(unsafe { GetFileInformationByHandle(file.as_raw_handle(), &mut info) })?;
    let size = (u64::from(info.nFileSizeHigh) << 32) | u64::from(info.nFileSizeLow);
    if info.dwFileAttributes & (FILE_ATTRIBUTE_DIRECTORY | FILE_ATTRIBUTE_REPARSE_POINT) != 0
        || info.nNumberOfLinks != 1
        || size == 0
        || size > 128 * 1024 * 1024
    {
        return Err(invalid());
    }
    let mut hash = Sha256::new();
    let mut read = 0u64;
    let mut buffer = [0u8; 65536];
    loop {
        let count = file.read(&mut buffer)?;
        if count == 0 {
            break;
        }
        read += count as u64;
        if read > size {
            return Err(invalid());
        }
        hash.update(&buffer[..count]);
    }
    if read != size || format!("{:x}", hash.finalize()) != expected {
        return Err(invalid());
    }
    Ok(file)
}
pub(crate) struct Held {
    pub process: OwnedHandle,
    pub birth: ProcessIdentity,
    pub pins: Vec<File>,
    pub image: PathBuf,
}
impl Held {
    pub fn alive(&self) -> io::Result<bool> {
        match unsafe { WaitForSingleObject(self.process.as_raw_handle(), 0) } {
            WAIT_TIMEOUT => Ok(true),
            WAIT_OBJECT_0 => Ok(false),
            _ => Err(invalid()),
        }
    }
    pub fn pipe_name(&self, fixture: bool) -> String {
        let prefix = super::wire::PIPE_PREFIX;
        #[cfg(feature = "owned-fixture")]
        let prefix = if fixture {
            super::wire::FIXTURE_PREFIX
        } else {
            prefix
        };
        #[cfg(not(feature = "owned-fixture"))]
        let _ = fixture;
        format!("{prefix}{:08x}-{:016x}", self.birth.pid, self.birth.created)
    }
}
fn hold(pid: u32, expected: &str) -> io::Result<Held> {
    let process = process(pid)?;
    same_user_session(&process, pid)?;
    let birth = birth(process.as_raw_handle(), pid)?;
    let image = image_path(&process)?;
    let pins = vec![pin(&image, expected)?];
    let held = Held {
        process,
        birth,
        pins,
        image,
    };
    if !held.alive()? {
        return Err(invalid());
    }
    Ok(held)
}
fn sdk_files(policy: &RainWorldPolicy) -> [(&'static str, &str); 6] {
    [
        (
            "RainWorld_Data/Managed/Assembly-CSharp.dll",
            &policy.game_assembly_sha256,
        ),
        (
            "RainWorld_Data/Managed/UnityEngine.CoreModule.dll",
            &policy.unity_core_sha256,
        ),
        (
            "RainWorld_Data/Managed/UnityEngine.dll",
            &policy.unity_facade_sha256,
        ),
        ("BepInEx/core/BepInEx.dll", &policy.bep_in_ex_sha256),
        (
            "RainWorld_Data/Managed/MonoMod.RuntimeDetour.dll",
            &policy.runtime_detour_sha256,
        ),
        (
            "BepInEx/plugins/Tweakloom.RainWorld.Adapter.dll",
            &policy.peer_sha256,
        ),
    ]
}
fn sdk(held: &mut Held, policy: &RainWorldPolicy) -> io::Result<()> {
    let root = held.image.parent().ok_or_else(invalid)?;
    for (relative, hash) in sdk_files(policy) {
        held.pins.push(pin(&root.join(relative), hash)?);
    }
    Ok(())
}

pub(crate) fn discover(policy: &RainWorldPolicy) -> Result<Held, TargetError> {
    (|| -> io::Result<Held> {
        let snapshot = unsafe { own(CreateToolhelp32Snapshot(TH32CS_SNAPPROCESS, 0)) }?;
        let mut entry: PROCESSENTRY32W = unsafe { zeroed() };
        entry.dwSize = size_of::<PROCESSENTRY32W>() as u32;
        let mut more = unsafe { Process32FirstW(snapshot.as_raw_handle(), &mut entry) } != 0;
        let mut selected = None;
        let mut matches = 0;
        while more {
            let length = entry
                .szExeFile
                .iter()
                .position(|&c| c == 0)
                .unwrap_or(entry.szExeFile.len());
            if String::from_utf16_lossy(&entry.szExeFile[..length])
                .eq_ignore_ascii_case("RainWorld.exe")
            {
                matches += 1;
                if matches > 8 {
                    return Err(invalid());
                }
                let mut held = hold(entry.th32ProcessID, &policy.game_exe_sha256)?;
                sdk(&mut held, policy)?;
                if selected.is_some() {
                    return Err(invalid());
                }
                selected = Some(held);
            }
            more = unsafe { Process32NextW(snapshot.as_raw_handle(), &mut entry) } != 0;
        }
        selected.ok_or_else(invalid)
    })()
    .map_err(|_| TargetError::Unavailable)
}
pub(crate) fn hold_exact(
    expected: &ProcessIdentity,
    policy: &RainWorldPolicy,
) -> Result<Held, TargetError> {
    let mut held =
        hold(expected.pid, &policy.game_exe_sha256).map_err(|_| TargetError::Unavailable)?;
    if held.birth != *expected {
        return Err(TargetError::Unavailable);
    }
    sdk(&mut held, policy).map_err(|_| TargetError::Unavailable)?;
    Ok(held)
}
#[cfg(feature = "owned-fixture")]
pub(crate) fn hold_fixture(expected: &ProcessIdentity, hash: &str) -> Result<Held, TargetError> {
    let held = hold(expected.pid, hash).map_err(|_| TargetError::Unavailable)?;
    if held.birth != *expected {
        return Err(TargetError::Unavailable);
    }
    Ok(held)
}
pub(crate) fn random() -> io::Result<String> {
    use windows_sys::Win32::Security::Cryptography::*;
    let mut bytes = [0u8; 32];
    if unsafe {
        BCryptGenRandom(
            null_mut(),
            bytes.as_mut_ptr(),
            32,
            BCRYPT_USE_SYSTEM_PREFERRED_RNG,
        )
    } < 0
    {
        return Err(invalid());
    }
    Ok(bytes.iter().map(|v| format!("{v:02x}")).collect())
}
pub(crate) struct Pipe {
    handle: OwnedHandle,
    incoming: Vec<u8>,
}
impl Pipe {
    pub fn connect(name: &str, expected: &Held) -> io::Result<Self> {
        let name = wide(std::ffi::OsStr::new(name))?;
        let until = Instant::now() + Duration::from_secs(3);
        let handle = loop {
            let raw = unsafe {
                CreateFileW(
                    name.as_ptr(),
                    0xc0000000,
                    0,
                    null(),
                    OPEN_EXISTING,
                    0,
                    null_mut(),
                )
            };
            if raw != INVALID_HANDLE_VALUE {
                break unsafe { own(raw) }?;
            }
            if Instant::now() >= until {
                return Err(io::ErrorKind::TimedOut.into());
            }
            thread::sleep(Duration::from_millis(2));
        };
        let mut pid = 0;
        check(unsafe { GetNamedPipeServerProcessId(handle.as_raw_handle(), &mut pid) })?;
        let peer = process(pid)?;
        same_user_session(&peer, pid)?;
        if birth(peer.as_raw_handle(), pid)? != expected.birth
            || image_path(&peer)? != expected.image
            || !expected.alive()?
        {
            return Err(invalid());
        }
        let mode = PIPE_NOWAIT;
        check(unsafe { SetNamedPipeHandleState(handle.as_raw_handle(), &mode, null(), null()) })?;
        Ok(Self {
            handle,
            incoming: Vec::new(),
        })
    }
    pub fn write(
        &self,
        value: &impl serde::Serialize,
        until: Instant,
        stop: &AtomicBool,
    ) -> io::Result<()> {
        let bytes = serde_json::to_vec(value)?;
        if bytes.is_empty() || bytes.len() > FRAME_LIMIT {
            return Err(invalid());
        }
        let mut frame = (bytes.len() as u32).to_le_bytes().to_vec();
        frame.extend(bytes);
        let mut at = 0;
        while at < frame.len() && Instant::now() < until && !stop.load(Ordering::SeqCst) {
            let mut written = 0;
            let ok = unsafe {
                WriteFile(
                    self.handle.as_raw_handle(),
                    frame[at..].as_ptr(),
                    (frame.len() - at) as u32,
                    &mut written,
                    null_mut(),
                )
            };
            if ok == 0 && unsafe { GetLastError() } != ERROR_NO_DATA {
                return Err(io::Error::last_os_error());
            }
            at += written as usize;
            if written == 0 {
                thread::sleep(Duration::from_millis(2));
            }
        }
        if at != frame.len() {
            return Err(io::ErrorKind::TimedOut.into());
        }
        Ok(())
    }
    pub fn read<T: serde::de::DeserializeOwned>(
        &mut self,
        until: Instant,
        stop: &AtomicBool,
    ) -> io::Result<T> {
        loop {
            if self.incoming.len() >= 4 {
                let length =
                    u32::from_le_bytes(self.incoming[..4].try_into().map_err(|_| invalid())?)
                        as usize;
                if length == 0 || length > FRAME_LIMIT {
                    return Err(invalid());
                }
                if self.incoming.len() >= length + 4 {
                    let bytes: Vec<_> = self.incoming.drain(..length + 4).collect();
                    return super::wire::decode(&bytes[4..]);
                }
            }
            if Instant::now() >= until || stop.load(Ordering::SeqCst) {
                return Err(io::ErrorKind::TimedOut.into());
            }
            let mut bytes = [0u8; 8192];
            let mut count = 0;
            let ok = unsafe {
                ReadFile(
                    self.handle.as_raw_handle(),
                    bytes.as_mut_ptr(),
                    bytes.len() as u32,
                    &mut count,
                    null_mut(),
                )
            };
            if ok == 0 {
                if unsafe { GetLastError() } == ERROR_NO_DATA {
                    thread::sleep(Duration::from_millis(2));
                    continue;
                }
                return Err(io::Error::last_os_error());
            }
            if count == 0 || self.incoming.len() + count as usize > FRAME_LIMIT + 4 {
                return Err(invalid());
            }
            self.incoming.extend_from_slice(&bytes[..count as usize]);
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn production_runtime_detour_uses_game_managed_sdk() {
        let policy=RainWorldPolicy::parse(&serde_json::to_vec(&serde_json::json!({
            "protocol":1,"peerSha256":"a".repeat(64),"gameBuild":"22785462",
            "gameExeSha256":"b".repeat(64),"gameAssemblySha256":"c".repeat(64),
            "unityCoreSha256":"d".repeat(64),"unityFacadeSha256":"e".repeat(64),
            "bepInExSha256":"f".repeat(64),"runtimeDetourSha256":"1".repeat(64),"deploymentId":"2".repeat(64)
        })).unwrap()).unwrap();
        let selected = sdk_files(&policy)
            .into_iter()
            .filter(|(_, hash)| *hash == policy.runtime_detour_sha256)
            .collect::<Vec<_>>();
        assert_eq!(
            selected.len(),
            1,
            "one exact RuntimeDetour SDK pin required"
        );
        assert_eq!(
            selected[0].0, "RainWorld_Data/Managed/MonoMod.RuntimeDetour.dll",
            "native must pin the game-loaded Managed RuntimeDetour"
        );
    }

    #[test]
    fn production_peer_path_pins_one_plugin_location() {
        let policy=RainWorldPolicy::parse(&serde_json::to_vec(&serde_json::json!({
            "protocol":1,"peerSha256":"a".repeat(64),"gameBuild":"22785462",
            "gameExeSha256":"b".repeat(64),"gameAssemblySha256":"c".repeat(64),
            "unityCoreSha256":"d".repeat(64),"unityFacadeSha256":"e".repeat(64),
            "bepInExSha256":"f".repeat(64),"runtimeDetourSha256":"1".repeat(64),"deploymentId":"2".repeat(64)
        })).unwrap()).unwrap();
        let selected = sdk_files(&policy)
            .into_iter()
            .filter(|(_, hash)| *hash == policy.peer_sha256)
            .collect::<Vec<_>>();
        assert_eq!(
            selected.len(),
            1,
            "peer pin must select one production file"
        );
        assert_eq!(
            selected[0].0, "BepInEx/plugins/Tweakloom.RainWorld.Adapter.dll",
            "native discovery must pin the expected peer plugin"
        );
    }
}
