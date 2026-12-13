//! Local-only named pipe relay for the Cheat Engine bridge (multi-mod C1).
//!
//! `tweakloom-own-host --pipe-relay <name>` creates `\\.\pipe\<name>` with
//! `PIPE_REJECT_REMOTE_CLIENTS` (a client arriving over the network, even via
//! the loopback SMB path, is refused by Windows), as the first and only
//! instance, then prints `ready` on stderr, accepts one client and copies
//! bytes between that client and its own stdin/stdout until either side ends.
//!
//! Node cannot set that flag on the pipes it creates, so the desktop listens
//! through this relay. The relay understands nothing of the traffic: the
//! desktop still checks the one-time code and every frame. It opens no
//! network connection, no file and no process, and reads no game memory.

use std::io::{self, Read, Write};
use std::mem::zeroed;
use std::ptr::{null, null_mut};

use windows_sys::Win32::Foundation::{
    CloseHandle, ERROR_IO_PENDING, ERROR_PIPE_CONNECTED, GetLastError, HANDLE, INVALID_HANDLE_VALUE,
};
use windows_sys::Win32::Storage::FileSystem::{
    FILE_FLAG_FIRST_PIPE_INSTANCE, FILE_FLAG_OVERLAPPED, PIPE_ACCESS_DUPLEX, ReadFile, WriteFile,
};
use windows_sys::Win32::System::IO::{GetOverlappedResult, OVERLAPPED};
use windows_sys::Win32::System::Pipes::{
    ConnectNamedPipe, CreateNamedPipeW, PIPE_READMODE_BYTE, PIPE_REJECT_REMOTE_CLIENTS,
    PIPE_TYPE_BYTE, PIPE_WAIT,
};
use windows_sys::Win32::System::Threading::CreateEventW;

const BUFFER: u32 = 64 * 1024;
/// One client, ever: this is the first and only instance of the pipe name.
const MAX_INSTANCES: u32 = 1;

/// `tweakloom-ce-` followed by a lowercase hyphenated UUID, nothing else.
pub fn valid_name(name: &str) -> bool {
    let Some(uuid) = name.strip_prefix("tweakloom-ce-") else {
        return false;
    };
    let groups: Vec<&str> = uuid.split('-').collect();
    groups.len() == 5
        && groups.iter().zip([8, 4, 4, 4, 12]).all(|(group, length)| {
            group.len() == length
                && group
                    .bytes()
                    .all(|byte| byte.is_ascii_digit() || (b'a'..=b'f').contains(&byte))
        })
}

/// The pipe handle, used for overlapped reads on one thread and overlapped
/// writes on another (each with its own OVERLAPPED and event).
struct Pipe(HANDLE);

// SAFETY: an overlapped pipe handle may be used from several threads at once;
// every operation below carries its own OVERLAPPED structure and event.
unsafe impl Send for Pipe {}
unsafe impl Sync for Pipe {}

impl Drop for Pipe {
    fn drop(&mut self) {
        unsafe { CloseHandle(self.0) };
    }
}

/// One overlapped operation, waited for completion.
fn complete(handle: HANDLE, start: impl FnOnce(*mut OVERLAPPED) -> i32) -> io::Result<u32> {
    let event = unsafe { CreateEventW(null(), 1, 0, null()) };
    if event.is_null() {
        return Err(io::Error::last_os_error());
    }
    let mut overlapped: OVERLAPPED = unsafe { zeroed() };
    overlapped.hEvent = event;
    let started = start(&mut overlapped);
    let result = if started == 0 && unsafe { GetLastError() } != ERROR_IO_PENDING {
        Err(io::Error::last_os_error())
    } else {
        let mut count = 0;
        if unsafe { GetOverlappedResult(handle, &overlapped, &mut count, 1) } == 0 {
            Err(io::Error::last_os_error())
        } else {
            Ok(count)
        }
    };
    unsafe { CloseHandle(event) };
    result
}

fn read(pipe: &Pipe, buffer: &mut [u8]) -> io::Result<usize> {
    let length = buffer.len() as u32;
    complete(pipe.0, |overlapped| unsafe {
        ReadFile(pipe.0, buffer.as_mut_ptr(), length, null_mut(), overlapped)
    })
    .map(|count| count as usize)
}

fn write_all(pipe: &Pipe, mut bytes: &[u8]) -> io::Result<()> {
    while !bytes.is_empty() {
        let length = bytes.len().min(BUFFER as usize) as u32;
        let written = complete(pipe.0, |overlapped| unsafe {
            WriteFile(pipe.0, bytes.as_ptr(), length, null_mut(), overlapped)
        })? as usize;
        if written == 0 {
            return Err(io::ErrorKind::WriteZero.into());
        }
        bytes = &bytes[written..];
    }
    Ok(())
}

/// Runs the relay; the process exit status: 0 when either side ended
/// normally, 2 for a refused name or a pipe that could not be created
/// (another instance already holds the name).
pub fn relay(name: &str) -> i32 {
    if !valid_name(name) {
        return 2;
    }
    let path: Vec<u16> = format!(r"\\.\pipe\{name}")
        .encode_utf16()
        .chain(Some(0))
        .collect();
    let handle = unsafe {
        CreateNamedPipeW(
            path.as_ptr(),
            PIPE_ACCESS_DUPLEX | FILE_FLAG_FIRST_PIPE_INSTANCE | FILE_FLAG_OVERLAPPED,
            PIPE_TYPE_BYTE | PIPE_READMODE_BYTE | PIPE_WAIT | PIPE_REJECT_REMOTE_CLIENTS,
            MAX_INSTANCES,
            BUFFER,
            BUFFER,
            0,
            null(),
        )
    };
    if handle == INVALID_HANDLE_VALUE || handle.is_null() {
        return 2;
    }
    let pipe = Pipe(handle);
    let mut control = io::stderr();
    if writeln!(control, "ready")
        .and_then(|()| control.flush())
        .is_err()
    {
        return 2;
    }
    std::thread::scope(|scope| {
        // The desktop's bytes to the client. Started before any client
        // connects: stdin closing (the desktop gone) always ends the relay.
        // The desktop writes nothing before the bridge's hello arrives.
        scope.spawn(|| {
            let mut input = io::stdin().lock();
            let mut buffer = vec![0_u8; BUFFER as usize];
            loop {
                match input.read(&mut buffer) {
                    Ok(0) | Err(_) => std::process::exit(0),
                    Ok(count) => {
                        if write_all(&pipe, &buffer[..count]).is_err() {
                            std::process::exit(0);
                        }
                    }
                }
            }
        });
        let connected = complete(pipe.0, |overlapped| unsafe {
            ConnectNamedPipe(pipe.0, overlapped)
        });
        if let Err(error) = connected
            && error.raw_os_error() != Some(ERROR_PIPE_CONNECTED as i32)
        {
            std::process::exit(2);
        }
        let _ = writeln!(control, "connected").and_then(|()| control.flush());
        // The client's bytes to the desktop; the client leaving ends the relay.
        let mut output = io::stdout().lock();
        let mut buffer = vec![0_u8; BUFFER as usize];
        loop {
            match read(&pipe, &mut buffer) {
                Ok(0) | Err(_) => std::process::exit(0),
                Ok(count) => {
                    if output
                        .write_all(&buffer[..count])
                        .and_then(|()| output.flush())
                        .is_err()
                    {
                        std::process::exit(0);
                    }
                }
            }
        }
    })
}

#[cfg(test)]
mod tests {
    use super::valid_name;

    #[test]
    fn only_one_time_bridge_pipe_names_are_accepted() {
        assert!(valid_name(
            "tweakloom-ce-0f0e0d0c-0b0a-4908-8706-050403020100"
        ));
        for bad in [
            "",
            "tweakloom-ce-",
            "other-0f0e0d0c-0b0a-4908-8706-050403020100",
            "tweakloom-ce-0F0E0D0C-0B0A-4908-8706-050403020100",
            "tweakloom-ce-0f0e0d0c-0b0a-4908-8706-0504030201000",
            r"tweakloom-ce-..\..\x",
        ] {
            assert!(!valid_name(bad), "{bad}");
        }
    }
}
