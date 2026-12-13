//! Owned private pipe monitors. These threads never touch a target or Lua.
use super::{Decoder, Message};
use crate::broker::ExecutionFence;
use std::{
    fs::File,
    io::{self, BufRead, BufReader, Write},
    os::windows::io::AsRawHandle,
    sync::{
        Arc, Condvar, Mutex,
        atomic::{AtomicBool, AtomicU8, Ordering},
        mpsc::{self, Receiver, SyncSender, TryRecvError},
    },
    thread::{self, JoinHandle},
    time::{Duration, Instant},
};
use windows_sys::Win32::{
    Foundation::WAIT_OBJECT_0,
    Storage::FileSystem::{FILE_TYPE_PIPE, GetFileType},
    System::{IO::CancelSynchronousIo, Threading::WaitForSingleObject},
};

const POLL: Duration = Duration::from_millis(2);
const LIMIT: usize = 256 * 1024;
pub(super) const EOF: u8 = 1;
pub(super) const FAULT: u8 = 2;

struct Deadline {
    until: Instant,
}
struct Shared {
    fence: ExecutionFence,
    retiring: AtomicBool,
    end: AtomicU8,
    ordinary: AtomicBool,
    close_pending: AtomicBool,
    deadline: Mutex<Deadline>,
    changed: Condvar,
}
impl Shared {
    fn end(&self, status: u8) {
        if status == FAULT {
            self.end.store(FAULT, Ordering::SeqCst);
        } else {
            let _ = self
                .end
                .compare_exchange(0, EOF, Ordering::SeqCst, Ordering::SeqCst);
        }
        self.fence.revoke();
        self.changed.notify_all();
    }
}

/// Read-only budget for a compiled adapter, backed by the runtime transport.
///
/// A budget does not grant target custody. Only the transport can create it or
/// change its deadline; clones observe the same renewals and permanent fence.
#[derive(Clone)]
pub struct AdapterExecutionWindow {
    shared: Arc<Shared>,
}
impl AdapterExecutionWindow {
    /// Returns the current monotonic budget, or `None` after any terminal state.
    /// Observing expiry permanently revokes execution, even before the timer runs.
    pub fn remaining(&self) -> Option<Duration> {
        let Ok(deadline) = self.shared.deadline.lock() else {
            self.shared.end(FAULT);
            return None;
        };
        if self.shared.retiring.load(Ordering::SeqCst)
            || self.shared.end.load(Ordering::SeqCst) != 0
            || self.shared.fence.is_revoked()
        {
            return None;
        }
        let remaining = deadline
            .until
            .checked_duration_since(Instant::now())
            .filter(|remaining| !remaining.is_zero());
        if remaining.is_none() {
            self.shared.fence.revoke();
            self.shared.changed.notify_all();
        }
        remaining
    }
}
struct Monitor(Arc<Shared>);
impl Drop for Monitor {
    fn drop(&mut self) {
        if !self.0.retiring.load(Ordering::SeqCst) && self.0.end.load(Ordering::SeqCst) == 0 {
            self.0.end(FAULT);
        }
    }
}
fn frame(input: &mut impl BufRead, shared: &Shared) -> io::Result<Option<Vec<u8>>> {
    let mut bytes = Vec::new();
    loop {
        if shared.retiring.load(Ordering::SeqCst) {
            return Err(io::ErrorKind::Interrupted.into());
        }
        let available = input.fill_buf()?;
        if available.is_empty() {
            return if bytes.is_empty() {
                Ok(None)
            } else {
                Err(io::ErrorKind::InvalidData.into())
            };
        }
        let newline = available.iter().position(|byte| *byte == b'\n');
        let count = newline.map_or(available.len(), |at| at + 1);
        if bytes.len().saturating_add(count) > LIMIT {
            return Err(io::ErrorKind::InvalidData.into());
        }
        bytes.extend_from_slice(&available[..count]);
        input.consume(count);
        if newline.is_some() {
            return Ok(Some(bytes));
        }
    }
}
fn reader(input: File, queue: SyncSender<Message>, shared: Arc<Shared>) {
    let _owned = Monitor(Arc::clone(&shared));
    let mut input = BufReader::with_capacity(8192, input);
    let mut decoder = Decoder::default();
    while !shared.retiring.load(Ordering::SeqCst) {
        let bytes = match frame(&mut input, &shared) {
            Ok(Some(bytes)) => bytes,
            Ok(None) => {
                if !shared.retiring.load(Ordering::SeqCst) {
                    shared.end(EOF);
                }
                return;
            }
            Err(_) => {
                if !shared.retiring.load(Ordering::SeqCst) {
                    shared.end(FAULT);
                }
                return;
            }
        };
        let message = match decoder.decode(&bytes) {
            Ok(message) => message,
            Err(()) => {
                shared.end(FAULT);
                return;
            }
        };
        if message.closes() {
            if shared.close_pending.swap(true, Ordering::SeqCst) {
                shared.end(FAULT);
                return;
            }
            // This does not wait for a target callback, Lua reply or output pipe.
            shared.fence.revoke();
            shared.changed.notify_all();
        } else if shared.ordinary.swap(true, Ordering::SeqCst) {
            shared.end(FAULT);
            return;
        }
        if queue.try_send(message).is_err() {
            shared.end(FAULT);
            return;
        }
    }
}
struct WriteJob {
    bytes: Vec<u8>,
    done: SyncSender<()>,
    #[cfg(test)]
    entered: Option<SyncSender<()>>,
}
fn write_while(output: &mut File, bytes: &[u8], allowed: impl Fn() -> bool) -> io::Result<()> {
    let mut remaining = bytes;
    while !remaining.is_empty() {
        if !allowed() {
            return Err(io::ErrorKind::Interrupted.into());
        }
        let count = output.write(remaining)?;
        if count == 0 {
            return Err(io::ErrorKind::WriteZero.into());
        }
        remaining = &remaining[count..];
    }
    if !allowed() {
        return Err(io::ErrorKind::Interrupted.into());
    }
    output.flush()
}
fn writer(mut output: File, queue: Receiver<WriteJob>, shared: Arc<Shared>) {
    let _owned = Monitor(Arc::clone(&shared));
    while let Ok(job) = queue.recv() {
        #[cfg(test)]
        if let Some(entered) = job.entered {
            let _ = entered.try_send(());
        }
        if write_while(&mut output, &job.bytes, || {
            !shared.retiring.load(Ordering::SeqCst)
        })
        .is_err()
        {
            if !shared.retiring.load(Ordering::SeqCst) {
                shared.end(FAULT);
            }
            return;
        }
        let _ = job.done.try_send(());
    }
}
fn timer(shared: Arc<Shared>) {
    let _owned = Monitor(Arc::clone(&shared));
    let Ok(mut state) = shared.deadline.lock() else {
        shared.end(FAULT);
        return;
    };
    loop {
        if shared.retiring.load(Ordering::SeqCst) {
            return;
        }
        if shared.fence.is_revoked() {
            // Remain owned but idle until terminal cleanup; revocation is final.
            state = match shared.changed.wait(state) {
                Ok(state) => state,
                Err(_) => return,
            };
            continue;
        }
        let now = Instant::now();
        if now >= state.until {
            shared.fence.revoke();
            continue;
        }
        let wait = state.until.saturating_duration_since(now);
        state = match shared.changed.wait_timeout(state, wait) {
            Ok((state, _)) => state,
            Err(_) => return,
        };
    }
}

pub(super) struct Transport {
    shared: Arc<Shared>,
    requests: Receiver<Message>,
    output: Option<SyncSender<WriteJob>>,
    threads: Vec<JoinHandle<()>>,
    panicked: bool,
    ready: bool,
}
impl Transport {
    pub(super) fn is_pipe(file: &File) -> bool {
        unsafe { GetFileType(file.as_raw_handle()) == FILE_TYPE_PIPE }
    }
    pub(super) fn start(input: File, output: File, fence: ExecutionFence) -> Self {
        let shared = Arc::new(Shared {
            fence,
            retiring: AtomicBool::new(false),
            end: AtomicU8::new(0),
            ordinary: AtomicBool::new(false),
            close_pending: AtomicBool::new(false),
            deadline: Mutex::new(Deadline {
                until: Instant::now() + Duration::from_secs(30),
            }),
            changed: Condvar::new(),
        });
        let (sender, requests) = mpsc::sync_channel(2);
        let (output_sender, jobs) = mpsc::sync_channel(1);
        let mut owner = Self {
            shared,
            requests,
            output: Some(output_sender),
            threads: Vec::with_capacity(3),
            panicked: false,
            ready: false,
        };
        if unsafe { GetFileType(input.as_raw_handle()) } != FILE_TYPE_PIPE
            || unsafe { GetFileType(output.as_raw_handle()) } != FILE_TYPE_PIPE
        {
            owner.fail();
            return owner;
        }
        let state = Arc::clone(&owner.shared);
        if !owner.spawn("runtime-input", move || reader(input, sender, state)) {
            return owner;
        }
        let state = Arc::clone(&owner.shared);
        if !owner.spawn("runtime-output", move || writer(output, jobs, state)) {
            return owner;
        }
        let state = Arc::clone(&owner.shared);
        if !owner.spawn("runtime-expiry", move || timer(state)) {
            return owner;
        }
        owner.ready = true;
        owner
    }
    fn spawn(&mut self, name: &str, work: impl FnOnce() + Send + 'static) -> bool {
        match thread::Builder::new().name(name.into()).spawn(work) {
            Ok(thread) => {
                self.threads.push(thread);
                true
            }
            Err(_) => {
                self.fail();
                false
            }
        }
    }
    pub(super) fn ready(&self) -> bool {
        self.ready
    }
    pub(super) fn handles_closed(&self) -> bool {
        self.threads.is_empty()
    }
    pub(super) fn retirement_confirmed(&self) -> bool {
        self.ready && self.threads.is_empty() && !self.panicked
    }
    pub(super) fn fail(&self) {
        self.shared.end(FAULT);
    }
    pub(super) fn end(&self) -> u8 {
        self.shared.end.load(Ordering::SeqCst)
    }
    pub(super) fn receive(&self) -> Option<Message> {
        match self.requests.try_recv() {
            Ok(message) => Some(message),
            Err(TryRecvError::Empty) => None,
            Err(TryRecvError::Disconnected) => {
                self.shared.end(EOF);
                None
            }
        }
    }
    pub(super) fn accept_deadline(&self, until: Instant) -> bool {
        self.set_deadline(until, true)
    }
    pub(super) fn execution_window(&self) -> AdapterExecutionWindow {
        AdapterExecutionWindow {
            shared: Arc::clone(&self.shared),
        }
    }
    pub(super) fn cap_deadline(&self, until: Instant) -> bool {
        self.set_deadline(until, false)
    }
    fn set_deadline(&self, until: Instant, extend: bool) -> bool {
        let Ok(mut current) = self.shared.deadline.lock() else {
            self.fail();
            return false;
        };
        let now = Instant::now();
        if self.shared.fence.is_revoked() || now >= current.until || now >= until {
            self.shared.fence.revoke();
            self.shared.changed.notify_all();
            return false;
        }
        current.until = if extend {
            until
        } else {
            until.min(current.until)
        };
        self.shared.changed.notify_all();
        true
    }
    pub(super) fn send(&self, value: serde_json::Value, urgent: bool) -> bool {
        if self.end() != 0 {
            return false;
        }
        let Ok(mut bytes) = serde_json::to_vec(&value) else {
            self.fail();
            return false;
        };
        bytes.push(b'\n');
        if bytes.len() > 32 * 1024 {
            self.fail();
            return false;
        }
        let Some(output) = &self.output else {
            return false;
        };
        let (done, acknowledged) = mpsc::sync_channel(1);
        if output
            .try_send(WriteJob {
                bytes,
                done,
                #[cfg(test)]
                entered: None,
            })
            .is_err()
        {
            self.fail();
            return false;
        }
        let deadline = Instant::now() + Duration::from_secs(3);
        loop {
            match acknowledged.try_recv() {
                Ok(()) => return true,
                Err(TryRecvError::Disconnected) => {
                    self.fail();
                    return false;
                }
                Err(TryRecvError::Empty) => {}
            }
            if Instant::now() >= deadline {
                self.fail();
                return false;
            }
            if self.end() != 0 || (!urgent && self.shared.fence.is_revoked()) {
                return false;
            }
            thread::sleep(POLL);
        }
    }
    pub(super) fn settled(&self, close: bool) {
        if close {
            self.shared.close_pending.store(false, Ordering::SeqCst);
        } else {
            self.shared.ordinary.store(false, Ordering::SeqCst);
        }
    }
    pub(super) fn retire(&mut self, deadline: Instant) -> bool {
        self.shared.fence.revoke();
        self.shared.retiring.store(true, Ordering::SeqCst);
        self.output.take();
        // Pair notification with the same mutex so the idle timer cannot miss it.
        if let Ok(_state) = self.shared.deadline.lock() {
            self.shared.changed.notify_all();
        }
        loop {
            let mut index = 0;
            while index < self.threads.len() {
                if unsafe { WaitForSingleObject(self.threads[index].as_raw_handle(), 0) }
                    == WAIT_OBJECT_0
                {
                    self.panicked |= self.threads.remove(index).join().is_err();
                } else {
                    index += 1;
                }
            }
            if self.threads.is_empty() {
                return !self.panicked;
            }
            if Instant::now() >= deadline {
                return false;
            }
            for thread in &self.threads {
                unsafe {
                    CancelSynchronousIo(thread.as_raw_handle());
                }
            }
            thread::sleep(POLL);
        }
    }
}
impl Drop for Transport {
    fn drop(&mut self) {
        let _ = self.retire(Instant::now());
    }
}

struct ReceiptWriter {
    thread: Option<JoinHandle<io::Result<()>>>,
    stop: Arc<AtomicBool>,
    failed: bool,
}
impl ReceiptWriter {
    fn start(mut file: File, bytes: Vec<u8>) -> io::Result<Self> {
        let stop = Arc::new(AtomicBool::new(false));
        let flag = Arc::clone(&stop);
        let thread = thread::Builder::new()
            .name("runtime-receipt".into())
            .spawn(move || write_while(&mut file, &bytes, || !flag.load(Ordering::SeqCst)))?;
        Ok(Self {
            thread: Some(thread),
            stop,
            failed: false,
        })
    }
    fn finish_until(&mut self, deadline: Instant) -> Option<bool> {
        loop {
            let now = Instant::now();
            if now >= deadline {
                self.failed = true;
            }
            let thread = self.thread.as_ref()?;
            if unsafe { WaitForSingleObject(thread.as_raw_handle(), 0) } == WAIT_OBJECT_0 {
                let written = self
                    .thread
                    .take()
                    .unwrap()
                    .join()
                    .is_ok_and(|written| written.is_ok());
                return Some(!self.failed && written);
            }
            if self.failed || now + Duration::from_millis(100) >= deadline {
                self.stop.store(true, Ordering::SeqCst);
                unsafe {
                    CancelSynchronousIo(thread.as_raw_handle());
                }
            }
            if now >= deadline {
                return None;
            }
            thread::sleep(POLL);
        }
    }
}
impl Drop for ReceiptWriter {
    fn drop(&mut self) {
        self.failed = true;
        // Normal serving keeps this object until the actual join. This is only
        // a best-effort unwind path and never supplies terminal proof.
        let _ = self.finish_until(Instant::now() + Duration::from_millis(1200));
    }
}
pub(super) fn receipt(file: File, bytes: Vec<u8>) -> bool {
    if bytes.len() > 512 {
        return false;
    }
    let Ok(mut owner) = ReceiptWriter::start(file, bytes) else {
        return false;
    };
    let mut deadline = Instant::now() + Duration::from_millis(300);
    loop {
        if let Some(result) = owner.finish_until(deadline) {
            return result;
        }
        // A missed success budget is permanent failure. Keep/cancel/join the
        // same handle instead of returning a detached writer to a library caller.
        deadline = Instant::now() + Duration::from_millis(300);
        thread::sleep(POLL);
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;
    use std::{
        os::windows::io::{FromRawHandle, OwnedHandle},
        ptr::null_mut,
    };
    fn pipe() -> (File, File) {
        let (mut read, mut write) = (null_mut(), null_mut());
        let success = unsafe {
            windows_sys::Win32::System::Pipes::CreatePipe(&mut read, &mut write, null_mut(), 4096)
        };
        let read = (!read.is_null()).then(|| unsafe { OwnedHandle::from_raw_handle(read) });
        let write = (!write.is_null()).then(|| unsafe { OwnedHandle::from_raw_handle(write) });
        assert_ne!(success, 0);
        (File::from(read.unwrap()), File::from(write.unwrap()))
    }
    fn observed(io: &Transport) -> Message {
        let deadline = Instant::now() + Duration::from_secs(1);
        loop {
            if let Some(message) = io.receive() {
                return message;
            }
            assert!(Instant::now() < deadline);
            thread::sleep(POLL);
        }
    }
    fn line(writer: &mut File, value: serde_json::Value) {
        let mut bytes = serde_json::to_vec(&value).unwrap();
        bytes.push(b'\n');
        writer.write_all(&bytes).unwrap();
    }
    #[test]
    fn execution_window_clones_observe_the_live_deadline_and_active_renewal() {
        let (input, held_input) = pipe();
        let (held_output, output) = pipe();
        let mut owner = Transport::start(input, output, ExecutionFence::new());
        assert!(owner.ready());
        let window = owner.execution_window();
        let clone = window.clone();
        let reservation = owner.shared.deadline.lock().unwrap().until;
        assert!(owner.cap_deadline(Instant::now() + Duration::from_secs(60)));
        assert_eq!(owner.shared.deadline.lock().unwrap().until, reservation);
        assert!(owner.cap_deadline(Instant::now() + Duration::from_millis(500)));
        assert!(window.remaining().unwrap() <= Duration::from_millis(500));
        assert!(owner.accept_deadline(Instant::now() + Duration::from_secs(10)));
        thread::sleep(Duration::from_millis(600));
        assert!(clone.remaining().unwrap() > Duration::from_secs(5));
        assert!(window.remaining().unwrap() > Duration::from_secs(5));
        assert!(owner.retire(Instant::now() + Duration::from_secs(1)));
        assert!(window.remaining().is_none());
        assert!(clone.remaining().is_none());
        assert!(!owner.accept_deadline(Instant::now() + Duration::from_secs(60)));
        drop((held_input, held_output));
    }
    #[test]
    fn execution_window_expiry_is_sticky_without_waiting_for_the_timer() {
        let (input, held_input) = pipe();
        let (held_output, output) = pipe();
        let fence = ExecutionFence::new();
        let mut owner = Transport::start(input, output, fence.clone());
        let window = owner.execution_window();
        // Expire the actual shared deadline; the window must not await a timer tick.
        owner.shared.deadline.lock().unwrap().until = Instant::now();
        assert!(window.remaining().is_none());
        assert!(fence.is_revoked());
        assert!(!owner.accept_deadline(Instant::now() + Duration::from_secs(60)));
        assert!(!owner.cap_deadline(Instant::now() + Duration::from_secs(60)));
        assert!(window.clone().remaining().is_none());
        assert!(owner.retire(Instant::now() + Duration::from_secs(1)));
        drop((held_input, held_output));
    }
    #[test]
    fn execution_window_cancellation_and_fault_cannot_be_renewed() {
        for fault in [false, true] {
            let (input, held_input) = pipe();
            let (held_output, output) = pipe();
            let fence = ExecutionFence::new();
            let mut owner = Transport::start(input, output, fence.clone());
            let window = owner.execution_window();
            assert!(window.remaining().is_some());
            if fault {
                owner.fail();
            } else {
                fence.revoke();
            }
            assert!(window.remaining().is_none());
            assert!(!owner.accept_deadline(Instant::now() + Duration::from_secs(60)));
            assert!(owner.retire(Instant::now() + Duration::from_secs(1)));
            drop((held_input, held_output));
        }
    }
    #[test]
    fn execution_window_poison_revokes_instead_of_returning_a_budget() {
        let (input, held_input) = pipe();
        let (held_output, output) = pipe();
        let fence = ExecutionFence::new();
        let mut owner = Transport::start(input, output, fence.clone());
        let window = owner.execution_window();
        assert!(
            std::panic::catch_unwind(|| {
                let _guard = owner.shared.deadline.lock().unwrap();
                panic!("owned execution-window poison fixture");
            })
            .is_err()
        );
        assert!(window.remaining().is_none());
        assert!(fence.is_revoked());
        assert_eq!(owner.end(), FAULT);
        assert!(!owner.accept_deadline(Instant::now() + Duration::from_secs(60)));
        assert!(owner.retire(Instant::now() + Duration::from_secs(1)));
        drop((held_input, held_output));
    }
    #[test]
    fn independent_expiry_revokes_idle_execution_and_late_renewal_cannot_reopen() {
        let (input, held_input) = pipe();
        let (held_output, output) = pipe();
        let fence = ExecutionFence::new();
        let mut owner = Transport::start(input, output, fence.clone());
        assert!(owner.ready());
        let window = owner.execution_window();
        assert!(owner.accept_deadline(Instant::now() + Duration::from_millis(20)));
        assert!(owner.cap_deadline(Instant::now() + Duration::from_secs(60)));
        let deadline = Instant::now() + Duration::from_secs(1);
        while !fence.is_revoked() {
            assert!(Instant::now() < deadline);
            thread::sleep(POLL);
        }
        assert!(window.remaining().is_none());
        assert!(!owner.accept_deadline(Instant::now() + Duration::from_secs(60)));
        assert!(owner.retire(Instant::now() + Duration::from_secs(1)));
        assert!(owner.threads.is_empty());
        drop((held_input, held_output));
    }
    #[test]
    fn urgent_close_revokes_while_an_ordinary_request_remains_undispatched() {
        let (input, mut writer) = pipe();
        let (reader, output) = pipe();
        let fence = ExecutionFence::new();
        let mut owner = Transport::start(input, output, fence.clone());
        let window = owner.execution_window();
        line(
            &mut writer,
            json!({"schema_version":1,"session_id":"a".repeat(32),"profile":"C:\\owned","release_id":"bbbbbbbb-bbbb-bbbb-bbbb-bbbbbbbbbbbb","worker_sha256":"c".repeat(64)}),
        );
        assert!(matches!(observed(&owner), Message::Bootstrap(_)));
        owner.settled(false);
        line(
            &mut writer,
            json!({"schema_version":1,"session_id":"a".repeat(32),"status":"begin","challenge":"d".repeat(32)}),
        );
        assert!(matches!(observed(&owner), Message::Begin(_)));
        owner.settled(false);
        line(
            &mut writer,
            json!({"op":"challenge","session_id":"a".repeat(32),"request_id":1}),
        );
        line(
            &mut writer,
            json!({"op":"close","session_id":"a".repeat(32),"request_id":2}),
        );
        let deadline = Instant::now() + Duration::from_secs(1);
        while !fence.is_revoked() {
            assert!(Instant::now() < deadline);
            thread::sleep(POLL);
        }
        assert_eq!(owner.end(), 0, "valid urgent close is not a protocol fault");
        assert!(window.remaining().is_none());
        assert!(!owner.accept_deadline(Instant::now() + Duration::from_secs(60)));
        assert!(matches!(observed(&owner), Message::Request(_)));
        assert!(observed(&owner).closes());
        assert!(owner.retire(Instant::now() + Duration::from_secs(1)));
        drop((writer, reader));
    }
    #[test]
    fn input_eof_retires_reader_without_rewriting_it_as_protocol_fault() {
        let (input, writer) = pipe();
        let (reader, output) = pipe();
        let fence = ExecutionFence::new();
        let mut owner = Transport::start(input, output, fence.clone());
        let window = owner.execution_window();
        drop(writer);
        let deadline = Instant::now() + Duration::from_secs(1);
        while owner.end() == 0 {
            assert!(Instant::now() < deadline);
            thread::sleep(POLL);
        }
        assert_eq!(owner.end(), EOF);
        assert!(fence.is_revoked());
        assert!(window.remaining().is_none());
        assert!(!owner.accept_deadline(Instant::now() + Duration::from_secs(60)));
        assert!(owner.retire(Instant::now() + Duration::from_secs(1)));
        assert_eq!(owner.end(), EOF);
        drop(reader);
    }
    #[test]
    fn output_delivers_a_bounded_frame_before_peer_input_closes() {
        let (input, held_input) = pipe();
        let (mut reader, output) = pipe();
        let fence = ExecutionFence::new();
        let mut owner = Transport::start(input, output, fence);
        let (observed, received) = mpsc::sync_channel(1);
        struct ReaderThread(Option<JoinHandle<()>>);
        impl Drop for ReaderThread {
            fn drop(&mut self) {
                let deadline = Instant::now() + Duration::from_secs(2);
                while let Some(handle) = self.0.as_ref() {
                    if unsafe { WaitForSingleObject(handle.as_raw_handle(), 0) } == WAIT_OBJECT_0 {
                        self.0.take().unwrap().join().unwrap();
                        break;
                    }
                    assert!(Instant::now() < deadline, "bounded owned test reader close");
                    unsafe {
                        CancelSynchronousIo(handle.as_raw_handle());
                    }
                    thread::sleep(POLL);
                }
            }
        }
        let held = ReaderThread(Some(thread::spawn(move || {
            let mut bytes = Vec::new();
            let result = BufReader::new(&mut reader).read_until(b'\n', &mut bytes);
            let _ = observed.send((result.is_ok(), bytes));
        })));
        let sent = owner.send(json!({"status":"challenge"}), true);
        assert!(owner.retire(Instant::now() + Duration::from_secs(1)));
        let (read, bytes) = received.recv_timeout(Duration::from_secs(1)).unwrap();
        assert!(sent && read);
        assert_eq!(bytes, b"{\"status\":\"challenge\"}\n");
        drop((held, held_input));
    }
    #[test]
    fn receipt_timeout_retains_exact_thread_and_late_success_stays_failure() {
        let (release, waiting) = mpsc::sync_channel(1);
        let (entered, started) = mpsc::sync_channel(1);
        let thread = thread::spawn(move || {
            entered.send(()).unwrap();
            waiting
                .recv_timeout(Duration::from_secs(1))
                .map_err(|_| io::ErrorKind::TimedOut)?;
            Ok(())
        });
        let mut owner = ReceiptWriter {
            thread: Some(thread),
            stop: Arc::new(AtomicBool::new(false)),
            failed: false,
        };
        started.recv_timeout(Duration::from_secs(1)).unwrap();
        assert_eq!(owner.finish_until(Instant::now()), None);
        assert!(owner.thread.is_some());
        assert!(owner.failed);
        release.send(()).unwrap();
        assert_eq!(
            owner.finish_until(Instant::now() + Duration::from_secs(1)),
            Some(false)
        );
        assert!(owner.thread.is_none());
    }

    fn pressure_cleanup(malformed: bool) {
        use crate::{
            broker::{
                AuthoritySnapshot, CleanupStatus, Exchange, SessionContext, Target, TargetError,
                TargetIdentity, TargetState,
            },
            broker_service::Session,
            model::{Action, Effect, Program, Scalar},
        };
        use sha2::{Digest, Sha256};
        use std::{cell::RefCell, rc::Rc};
        struct Memory(Rc<RefCell<bool>>);
        impl Target for Memory {
            fn state(&mut self, _: &TargetIdentity) -> Result<TargetState, TargetError> {
                Ok(TargetState::Bound)
            }
            fn read(&mut self, _: &TargetIdentity, _: &str) -> Result<Scalar, TargetError> {
                Ok(Scalar::Bool(*self.0.borrow()))
            }
            fn compare_exchange(
                &mut self,
                _: &TargetIdentity,
                _: &str,
                old: &Scalar,
                new: &Scalar,
            ) -> Result<Exchange, TargetError> {
                let (Scalar::Bool(old), Scalar::Bool(new)) = (old, new) else {
                    return Err(TargetError::Unavailable);
                };
                let mut value = self.0.borrow_mut();
                if *value != *old {
                    return Ok(Exchange::Conflict);
                }
                *value = *new;
                Ok(Exchange::Applied)
            }
        }
        struct HeldTransport(Transport);
        impl Drop for HeldTransport {
            fn drop(&mut self) {
                let joined = self.0.retire(Instant::now() + Duration::from_secs(2));
                if !thread::panicking() {
                    assert!(joined, "owned pressure monitors joined");
                }
            }
        }
        let (input, mut input_write) = pipe();
        let (reader, mut output) = pipe();
        let relay = output.try_clone().unwrap();
        let fence = ExecutionFence::new();
        let mut owner = HeldTransport(Transport::start(input, relay, fence.clone()));
        owner.0.threads.reserve(1);
        let (entered, started) = mpsc::sync_channel(1);
        let state = Arc::clone(&owner.0.shared);
        assert!(owner.0.spawn("runtime-owned-pressure-filler", move || {
            if output.write_all(&[b'x'; 4096]).is_err() {
                return;
            }
            let _ = entered.send(());
            for _ in 0..15 {
                if write_while(&mut output, &[b'x'; 4096], || {
                    !state.retiring.load(Ordering::SeqCst)
                })
                .is_err()
                {
                    break;
                }
            }
        }));
        started.recv_timeout(Duration::from_secs(1)).unwrap();
        let available = || {
            let mut count = 0;
            assert_ne!(
                unsafe {
                    windows_sys::Win32::System::Pipes::PeekNamedPipe(
                        reader.as_raw_handle(),
                        null_mut(),
                        0,
                        null_mut(),
                        &mut count,
                        null_mut(),
                    )
                },
                0
            );
            count
        };
        let mut previous = None;
        for _ in 0..2 {
            assert_eq!(
                unsafe { WaitForSingleObject(owner.0.threads[3].as_raw_handle(), 50) },
                windows_sys::Win32::Foundation::WAIT_TIMEOUT
            );
            let count = available();
            assert!(
                count > 0 && count < 64 * 1024,
                "entered filler still has undelivered bytes"
            );
            if let Some(previous) = previous {
                assert_eq!(count, previous);
            }
            previous = Some(count);
        }
        let (write_entered, write_started) = mpsc::sync_channel(1);
        let (done, ack) = mpsc::sync_channel(1);
        assert!(
            owner
                .0
                .output
                .as_ref()
                .unwrap()
                .try_send(WriteJob {
                    bytes: b"{\"status\":\"ok\"}\n".to_vec(),
                    done,
                    entered: Some(write_entered)
                })
                .is_ok()
        );
        write_started.recv_timeout(Duration::from_secs(1)).unwrap();
        assert_eq!(
            unsafe { WaitForSingleObject(owner.0.threads[1].as_raw_handle(), 50) },
            windows_sys::Win32::Foundation::WAIT_TIMEOUT
        );
        assert!(matches!(ack.try_recv(), Err(TryRecvError::Empty)));
        assert_eq!(available(), previous.unwrap());
        let source = "return {}";
        let program:Program=serde_json::from_value(json!({"abi":"tweakloom-lua54-v1","release_id":"b".repeat(32),"source_sha256":format!("{:x}",Sha256::digest(source)),"source":source,
            "document":{"schema_version":1,"controls":[{"id":"enabled","label":"Enabled","description":"","required_benefits":[],"bindings":["a"],"value":{"kind":"toggle","default":false}}],"bindings":[{"id":"a","value":{"kind":"toggle","default":false}}]}})).unwrap();
        let context = SessionContext {
            game_id: "fixture-game".into(),
            game_build: "fixture-build".into(),
            permitted_modes: vec!["offline".into()],
            subject_id: "c".repeat(32),
            deployment_id: "d".repeat(64),
        };
        let identity = TargetIdentity {
            process_id: 42,
            instance_id: "e".repeat(64),
            game_id: context.game_id.clone(),
            game_build: context.game_build.clone(),
            mode: "offline".into(),
            adapter_id: "owned-fixture".into(),
        };
        let memory = Rc::new(RefCell::new(false));
        let mut session = Session::new(Memory(memory.clone()), identity, fence.clone());
        session
            .initialize(program, context, "a".repeat(32))
            .unwrap();
        let now = Instant::now();
        let authority = AuthoritySnapshot {
            release_id: "b".repeat(32),
            subject_id: "c".repeat(32),
            deployment_id: "d".repeat(64),
            revision: 1,
            grants: vec![],
            issued_at: now,
            valid_until: now + Duration::from_secs(30),
        };
        let ticket = session.prepare_owned(Action::Start, &authority).unwrap();
        session
            .commit_owned(
                ticket,
                vec![Effect {
                    binding: "a".into(),
                    value: Scalar::Bool(true),
                }],
                &authority,
            )
            .unwrap();
        assert!(*memory.borrow());
        if malformed {
            input_write.write_all(b"{malformed-owned-frame}\n").unwrap();
        } else {
            drop(input_write);
        }
        let deadline = Instant::now() + Duration::from_secs(1);
        while !fence.is_revoked() {
            assert!(Instant::now() < deadline);
            thread::sleep(POLL);
        }
        let restored = session.cleanup_until(Instant::now() + Duration::from_secs(1));
        assert_eq!(restored.status, CleanupStatus::Restored);
        assert_eq!(restored.remaining, 0);
        assert_eq!(restored.restored, 1);
        assert!(!*memory.borrow());
        assert_eq!(
            available(),
            previous.unwrap(),
            "actual restoration preceded any output drain"
        );
        assert!(matches!(ack.try_recv(), Err(TryRecvError::Empty)));
        assert!(owner.0.retire(Instant::now() + Duration::from_secs(1)));
        assert!(owner.0.threads.is_empty());
        // The peer stays open/unread through exact writer/filler/reader/timer
        // retirement. Target state remained Bound; retirement never cleared it.
        drop(reader);
    }
    #[test]
    fn measured_runtime_output_pressure_eof_restores_same_journal_before_io_join() {
        pressure_cleanup(false);
    }
    #[test]
    fn measured_runtime_output_pressure_malformed_input_restores_same_journal_before_io_join() {
        pressure_cleanup(true);
    }
}
