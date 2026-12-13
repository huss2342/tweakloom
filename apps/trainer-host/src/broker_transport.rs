//! Owned Windows synchronous pipe monitors. No target work runs on these threads.

use std::{
    fs::File,
    io::{self, BufReader, Write},
    os::windows::io::AsRawHandle,
    sync::{
        Arc, Mutex,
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

use super::{Decoded, Decoder, Reply, ServiceOutcome, Session, confirmed, frame_while};
use crate::broker::{ExecutionFence, Target, TargetIdentity};

const POLL: Duration = Duration::from_millis(2);
const BUDGET: Duration = Duration::from_secs(3);
const EOF: u8 = 1;
const FAULT: u8 = 2;

struct Shared {
    fence: ExecutionFence,
    stopping: AtomicBool,
    end: AtomicU8,
    rejected: Mutex<Option<Reply>>,
}
impl Shared {
    fn end(&self, kind: u8) {
        if kind == FAULT {
            self.end.store(FAULT, Ordering::SeqCst);
        } else {
            let _ = self
                .end
                .compare_exchange(0, EOF, Ordering::SeqCst, Ordering::SeqCst);
        }
        self.fence.revoke();
    }
    fn reject(&self, reply: Reply) {
        if let Ok(mut slot) = self.rejected.lock() {
            *slot = Some(reply);
        }
        self.end(FAULT);
    }
}

// Unexpected monitor unwinding must revoke independently of the owner thread.
struct MonitorEnd(Arc<Shared>);
impl Drop for MonitorEnd {
    fn drop(&mut self) {
        if !self.0.stopping.load(Ordering::SeqCst) && self.0.end.load(Ordering::SeqCst) == 0 {
            self.0.end(FAULT);
        }
    }
}

struct WriteJob {
    bytes: Vec<u8>,
    delivered: SyncSender<()>,
}

fn read_input(
    input: File,
    decoder: Arc<Mutex<Decoder>>,
    queue: SyncSender<Decoded>,
    shared: Arc<Shared>,
) {
    let _end = MonitorEnd(Arc::clone(&shared));
    let mut input = BufReader::with_capacity(8192, input);
    while !shared.stopping.load(Ordering::SeqCst) {
        let bytes = match frame_while(&mut input, || !shared.stopping.load(Ordering::SeqCst)) {
            Ok(Some(bytes)) => bytes,
            Ok(None) => {
                shared.end(EOF);
                return;
            }
            Err(_) => {
                if !shared.stopping.load(Ordering::SeqCst) {
                    shared.reject(Reply::invalid_frame());
                }
                return;
            }
        };
        let decoded = match decoder
            .lock()
            .ok()
            .and_then(|mut decoder| decoder.decode(&bytes).ok())
        {
            Some(decoded) => decoded,
            None => {
                shared.reject(Reply::invalid_frame());
                return;
            }
        };
        if let Decoded::Rejected(reply) = decoded {
            shared.reject(reply);
            return;
        }
        if shared.stopping.load(Ordering::SeqCst) {
            return;
        }
        if queue.try_send(decoded).is_err() {
            shared.reject(Reply::invalid_frame());
            return;
        }
    }
}

fn write_output(mut output: File, queue: Receiver<WriteJob>, shared: Arc<Shared>) {
    let _end = MonitorEnd(Arc::clone(&shared));
    while !shared.stopping.load(Ordering::SeqCst) {
        let job = match queue.recv_timeout(POLL) {
            Ok(job) => job,
            Err(mpsc::RecvTimeoutError::Timeout) => continue,
            Err(mpsc::RecvTimeoutError::Disconnected) => return,
        };
        let result = (|| {
            let mut remaining = job.bytes.as_slice();
            while !remaining.is_empty() {
                if shared.stopping.load(Ordering::SeqCst) {
                    return Err(io::Error::from(io::ErrorKind::Interrupted));
                }
                let written = output.write(remaining)?;
                if written == 0 {
                    return Err(io::ErrorKind::WriteZero.into());
                }
                remaining = &remaining[written..];
            }
            if shared.stopping.load(Ordering::SeqCst) {
                return Err(io::ErrorKind::Interrupted.into());
            }
            output.flush()
        })();
        if result.is_err() {
            if !shared.stopping.load(Ordering::SeqCst) {
                shared.end(FAULT);
            }
            return;
        }
        let _ = job.delivered.try_send(());
    }
}

pub(super) struct Transport {
    shared: Arc<Shared>,
    requests: Receiver<Decoded>,
    output: Option<SyncSender<WriteJob>>,
    reader: Option<JoinHandle<()>>,
    writer: Option<JoinHandle<()>>,
    panicked: bool,
    setup: bool,
}
impl Transport {
    fn start(
        input: File,
        output: File,
        decoder: Arc<Mutex<Decoder>>,
        fence: ExecutionFence,
    ) -> Self {
        let shared = Arc::new(Shared {
            fence,
            stopping: AtomicBool::new(false),
            end: AtomicU8::new(0),
            rejected: Mutex::new(None),
        });
        // One currently dispatched request plus two queued bounded frames. The
        // decoder runs independently before enqueueing; it cannot touch a target.
        let (send, requests) = mpsc::sync_channel(2);
        let (write, jobs) = mpsc::sync_channel(1);
        let mut owned = Self {
            shared,
            requests,
            output: Some(write),
            reader: None,
            writer: None,
            panicked: false,
            setup: false,
        };
        let state = Arc::clone(&owned.shared);
        match thread::Builder::new()
            .name("broker-input".into())
            .spawn(move || read_input(input, decoder, send, state))
        {
            Ok(handle) => owned.reader = Some(handle),
            Err(_) => {
                owned.shared.end(FAULT);
                return owned;
            }
        }
        // The first thread already has an owner before this fallible spawn.
        let state = Arc::clone(&owned.shared);
        match thread::Builder::new()
            .name("broker-output".into())
            .spawn(move || write_output(output, jobs, state))
        {
            Ok(handle) => owned.writer = Some(handle),
            Err(_) => {
                owned.shared.end(FAULT);
                return owned;
            }
        }
        owned.setup = true;
        owned
    }

    fn send(&self, reply: Reply, observe_end: bool) -> bool {
        let Some(output) = &self.output else {
            return false;
        };
        let (delivered, ack) = mpsc::sync_channel(1);
        if output
            .try_send(WriteJob {
                bytes: reply.bytes,
                delivered,
            })
            .is_err()
        {
            return false;
        }
        let until = Instant::now() + BUDGET;
        loop {
            // Successful acknowledgment is emitted only after actual writes.
            match ack.try_recv() {
                Ok(()) => return true,
                Err(TryRecvError::Disconnected) => return false,
                Err(TryRecvError::Empty) => {}
            }
            if Instant::now() >= until || (observe_end && self.shared.fence.is_revoked()) {
                return false;
            }
            thread::sleep(POLL);
        }
    }

    pub(super) fn retire(&mut self, deadline: Instant) -> bool {
        self.shared.fence.revoke();
        self.shared.stopping.store(true, Ordering::SeqCst);
        self.output.take();
        loop {
            self.join_signaled();
            if self.reader.is_none() && self.writer.is_none() {
                return !self.panicked;
            }
            if Instant::now() >= deadline {
                return false;
            }
            for handle in [&self.reader, &self.writer].into_iter().flatten() {
                // This exact held thread can race between reads/writes. A cancel
                // return (including ERROR_NOT_FOUND) is never a completion proof.
                unsafe {
                    CancelSynchronousIo(handle.as_raw_handle());
                }
            }
            thread::sleep(POLL);
        }
    }

    fn join_signaled(&mut self) {
        for slot in [&mut self.reader, &mut self.writer] {
            if slot.as_ref().is_some_and(|handle| unsafe {
                WaitForSingleObject(handle.as_raw_handle(), 0) == WAIT_OBJECT_0
            }) && let Some(handle) = slot.take()
            {
                self.panicked |= handle.join().is_err();
            }
        }
    }
}
impl Drop for Transport {
    fn drop(&mut self) {
        // Best effort containment is not a claimed cleanup proof. Unknown handles
        // remain owned until this final Drop; no arbitrary OS thread termination.
        let _ = self.retire(Instant::now() + BUDGET);
    }
}

pub fn serve_monitored<T: Target>(
    target: T,
    identity: TargetIdentity,
    input: File,
    output: File,
) -> io::Result<ServiceOutcome<T>> {
    serve_monitored_with_fence(target, identity, input, output, ExecutionFence::new())
}

pub fn serve_monitored_with_fence<T: Target>(
    target: T,
    identity: TargetIdentity,
    input: File,
    output: File,
    fence: ExecutionFence,
) -> io::Result<ServiceOutcome<T>> {
    // Reject disk/console handles before any target IO or thread creation.
    if unsafe { GetFileType(input.as_raw_handle()) } != FILE_TYPE_PIPE
        || unsafe { GetFileType(output.as_raw_handle()) } != FILE_TYPE_PIPE
    {
        return Err(io::ErrorKind::InvalidInput.into());
    }
    let mut session = Session::new(target, identity, fence.clone());
    let mut transport = Transport::start(input, output, session.decoder(), fence.clone());
    let mut code = 2;
    if transport.setup {
        loop {
            let end = transport.shared.end.load(Ordering::SeqCst);
            if end != 0 || fence.is_revoked() {
                code = if end == EOF { 0 } else { 2 };
                break;
            }
            let decoded = match transport.requests.recv_timeout(POLL) {
                Ok(request) => request,
                Err(mpsc::RecvTimeoutError::Timeout) => continue,
                Err(mpsc::RecvTimeoutError::Disconnected) => break,
            };
            if fence.is_revoked() {
                continue;
            }
            let reply = match session.dispatch(decoded) {
                Ok(reply) => reply,
                Err(_) => {
                    transport.shared.end(FAULT);
                    break;
                }
            };
            let end = transport.shared.end.load(Ordering::SeqCst);
            if end != 0 || fence.is_revoked() {
                code = if end == EOF { 0 } else { 2 };
                break;
            }
            let terminal = reply.terminal;
            if !transport.send(reply, true) {
                transport.shared.end(FAULT);
                break;
            }
            if let Some(status) = terminal {
                code = status;
                break;
            }
        }
    }
    fence.revoke();
    let cleanup = session.cleanup_until(Instant::now() + BUDGET);
    // Protocol errors are fixed replies, but output cannot delay restoration.
    let rejected = transport
        .shared
        .rejected
        .lock()
        .ok()
        .and_then(|mut slot| slot.take());
    if let Some(reply) = rejected {
        let _ = transport.send(reply, false);
    }
    let io_closed = transport.retire(Instant::now() + BUDGET);
    // A terminal selection is not permission to erase a framing/output fault
    // independently observed while the actual cleanup call was still settling.
    if transport.shared.end.load(Ordering::SeqCst) == FAULT {
        code = 2;
    }
    if code == 0 && (!confirmed(cleanup) || !io_closed) {
        code = 3;
    }
    Ok(ServiceOutcome {
        exit_code: code,
        cleanup,
        io_closed,
        session,
        transport,
    })
}
