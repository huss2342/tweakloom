//! Fixture-only pressure on the exact stdout file object used by serve_runtime.
//! No queue flooding: one real CAS starts one bounded filler, independently owned.
use std::{
    fs::{self, File, OpenOptions},
    io::{self, Write},
    os::windows::io::{AsHandle, AsRawHandle},
    path::{Path, PathBuf},
    sync::{
        Arc,
        atomic::{AtomicBool, Ordering},
    },
    thread::{self, JoinHandle},
    time::{Duration, Instant},
};
use windows_sys::Win32::{
    Foundation::WAIT_OBJECT_0,
    System::{IO::CancelSynchronousIo, Threading::WaitForSingleObject},
};

pub struct Pressure {
    writer: Option<JoinHandle<()>>,
    monitor: Option<JoinHandle<()>>,
    stop: Arc<AtomicBool>,
}
fn write(output: &mut File, mut bytes: &[u8], stop: &AtomicBool) -> io::Result<()> {
    while !bytes.is_empty() {
        if stop.load(Ordering::SeqCst) {
            return Err(io::ErrorKind::Interrupted.into());
        }
        let count = output.write(bytes)?;
        if count == 0 {
            return Err(io::ErrorKind::WriteZero.into());
        }
        bytes = &bytes[count..];
    }
    Ok(())
}
impl Pressure {
    pub fn pending(&self) -> bool {
        self.writer.as_ref().is_some_and(
            |handle| unsafe { WaitForSingleObject(handle.as_raw_handle(), 0) } != WAIT_OBJECT_0,
        )
    }
    pub fn start(directory: &Path) -> io::Result<Self> {
        let mut result = Self {
            writer: None,
            monitor: None,
            stop: Arc::new(AtomicBool::new(false)),
        };
        let mut output: File = io::stdout().as_handle().try_clone_to_owned()?.into();
        let primed = Arc::new(AtomicBool::new(false));
        let entered = Arc::clone(&primed);
        let stop = Arc::clone(&result.stop);
        result.writer = Some(
            thread::Builder::new()
                .name("runtime-fixture-pressure-write".into())
                .spawn(move || {
                    if write(&mut output, &[b'x'; 4096], &stop).is_err() {
                        return;
                    }
                    entered.store(true, Ordering::SeqCst);
                    let _ = write(&mut output, &vec![b'x'; 256 * 1024], &stop);
                })?,
        );
        let held = result
            .writer
            .as_ref()
            .unwrap()
            .as_handle()
            .try_clone_to_owned()?;
        let released = directory.join("runtime-owner-pressure-release");
        let stop = Arc::clone(&result.stop);
        result.monitor = Some(
            thread::Builder::new()
                .name("runtime-fixture-pressure-cancel".into())
                .spawn(move || {
                    let deadline = Instant::now() + Duration::from_secs(15);
                    while Instant::now() < deadline && !released.try_exists().unwrap_or(true) {
                        if unsafe { WaitForSingleObject(held.as_raw_handle(), 0) } == WAIT_OBJECT_0
                        {
                            return;
                        }
                        thread::sleep(Duration::from_millis(2));
                    }
                    stop.store(true, Ordering::SeqCst);
                    let deadline = Instant::now() + Duration::from_secs(2);
                    while Instant::now() < deadline
                        && unsafe { WaitForSingleObject(held.as_raw_handle(), 0) } != WAIT_OBJECT_0
                    {
                        unsafe {
                            CancelSynchronousIo(held.as_raw_handle());
                        }
                        thread::sleep(Duration::from_millis(2));
                    }
                })?,
        );
        let until = Instant::now() + Duration::from_secs(2);
        while !primed.load(Ordering::SeqCst) {
            if Instant::now() >= until
                || unsafe {
                    WaitForSingleObject(result.writer.as_ref().unwrap().as_raw_handle(), 0)
                } == WAIT_OBJECT_0
            {
                return Err(io::ErrorKind::TimedOut.into());
            }
            thread::sleep(Duration::from_millis(2));
        }
        if unsafe { WaitForSingleObject(result.writer.as_ref().unwrap().as_raw_handle(), 0) }
            == WAIT_OBJECT_0
        {
            return Err(io::ErrorKind::InvalidData.into());
        }
        let mut observation = OpenOptions::new()
            .write(true)
            .create_new(true)
            .open(directory.join("runtime-owner-pressure.json"))?;
        observation.write_all(
            br#"{"primed_bytes":4096,"total_bytes":266240,"held_writer_pending":true}"#,
        )?;
        observation.sync_all()?;
        Ok(result)
    }
    fn retire(&mut self) -> bool {
        self.stop.store(true, Ordering::SeqCst);
        let until = Instant::now() + Duration::from_secs(3);
        for handle in [&self.writer, &self.monitor].into_iter().flatten() {
            while Instant::now() < until
                && unsafe { WaitForSingleObject(handle.as_raw_handle(), 0) } != WAIT_OBJECT_0
            {
                unsafe {
                    CancelSynchronousIo(handle.as_raw_handle());
                }
                thread::sleep(Duration::from_millis(2));
            }
        }
        let mut joined = true;
        for slot in [&mut self.writer, &mut self.monitor] {
            if slot.as_ref().is_some_and(
                |h| unsafe { WaitForSingleObject(h.as_raw_handle(), 0) } == WAIT_OBJECT_0,
            ) {
                joined &= slot.take().unwrap().join().is_ok();
            } else if slot.is_some() {
                joined = false;
            }
        }
        joined
    }
}
impl Drop for Pressure {
    fn drop(&mut self) {
        let clean = self.retire();
        if !thread::panicking() {
            assert!(clean, "Owned fixture pressure threads did not join");
        }
    }
}

pub fn armed(directory: &Path) -> bool {
    directory
        .join("runtime-owner-pressure-arm")
        .try_exists()
        .unwrap_or(false)
}
pub fn released(directory: &Path) -> io::Result<()> {
    let path: PathBuf = directory.join("runtime-owner-pressure-joined");
    fs::write(path, b"fixture pressure joined\n")
}
