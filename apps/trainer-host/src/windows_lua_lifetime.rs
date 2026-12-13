// Included in windows_lua_job::windows: no raw worker endpoint escapes this owner.

const POLL: Duration = Duration::from_millis(2);
const DRAIN: Duration = Duration::from_millis(200);

#[derive(Clone, PartialEq, Eq, serde::Serialize, serde::Deserialize)]
#[serde(deny_unknown_fields)]
pub(crate) struct LuaContainment {
    pub(crate) policy_version: u32,
    pub(crate) windows_session_id: u32,
    pub(crate) job_name: String,
}
impl std::fmt::Debug for LuaContainment {
    fn fmt(&self, output: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        output.write_str("LuaContainment { .. }")
    }
}
impl LuaContainment {
    pub(crate) fn validate(&self) -> io::Result<()> {
        if self.policy_version != 1
            || self
                .job_name
                .strip_prefix(JOB_PREFIX)
                .is_none_or(|suffix| !hex(suffix, 32))
        {
            return Err(io::ErrorKind::InvalidData.into());
        }
        Ok(())
    }
}

#[derive(Clone, PartialEq, Eq, serde::Serialize, serde::Deserialize)]
#[serde(deny_unknown_fields)]
pub(crate) struct LuaBirth {
    pub(crate) pid: u32,
    pub(crate) created: u64,
}
impl std::fmt::Debug for LuaBirth {
    fn fmt(&self, output: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        output.write_str("LuaBirth { .. }")
    }
}
impl LuaBirth {
    pub(crate) fn current() -> io::Result<Self> {
        Self::from_handle(unsafe { GetCurrentProcess() })
    }

    pub(crate) fn validate(&self) -> io::Result<()> {
        if self.pid == 0 || self.created == 0 {
            return Err(io::ErrorKind::InvalidData.into());
        }
        Ok(())
    }

    fn from_handle(handle: HANDLE) -> io::Result<Self> {
        let (mut created, mut exit, mut kernel, mut user): (
            FILETIME,
            FILETIME,
            FILETIME,
            FILETIME,
        ) = unsafe { zeroed() };
        check(unsafe { GetProcessTimes(handle, &mut created, &mut exit, &mut kernel, &mut user) })?;
        let value = Self {
            pid: unsafe { GetProcessId(handle) },
            created: (u64::from(created.dwHighDateTime) << 32) | u64::from(created.dwLowDateTime),
        };
        value.validate()?;
        Ok(value)
    }
}

/// Persists the actual held child identity. It cannot mint containment proof.
/// Success means the checkpoint is durable before the primary thread resumes.
pub(crate) trait LuaBirthSink {
    fn checkpoint_birth(&mut self, birth: &LuaBirth) -> io::Result<()>;
}

fn process_absent(pid: u32) -> io::Result<bool> {
    let snapshot = owned(unsafe { CreateToolhelp32Snapshot(TH32CS_SNAPPROCESS, 0) })?;
    let mut entry: PROCESSENTRY32W = unsafe { zeroed() };
    entry.dwSize = size_of::<PROCESSENTRY32W>() as u32;
    let mut available = unsafe { Process32FirstW(snapshot.as_raw_handle(), &mut entry) };
    let mut found = false;
    while available != 0 {
        found |= entry.th32ProcessID == pid;
        available = unsafe { Process32NextW(snapshot.as_raw_handle(), &mut entry) };
    }
    if unsafe { GetLastError() } != ERROR_NO_MORE_FILES {
        return Err(io::ErrorKind::Other.into());
    }
    Ok(!found)
}

// None is positive original-instance retirement, never an arbitrary lookup error.
fn original_process(birth: &LuaBirth) -> io::Result<Option<OwnedHandle>> {
    birth.validate()?;
    let raw = unsafe {
        OpenProcess(
            PROCESS_QUERY_LIMITED_INFORMATION | PROCESS_SYNCHRONIZE,
            0,
            birth.pid,
        )
    };
    if raw.is_null() {
        return if process_absent(birth.pid)? {
            Ok(None)
        } else {
            Err(io::ErrorKind::Other.into())
        };
    }
    let process = owned(raw)?;
    if LuaBirth::from_handle(process.as_raw_handle())? != *birth {
        return Ok(None);
    }
    Ok(Some(process))
}

fn signaled(process: &OwnedHandle) -> io::Result<bool> {
    match unsafe { WaitForSingleObject(process.as_raw_handle(), 0) } {
        WAIT_OBJECT_0 => Ok(true),
        WAIT_TIMEOUT => Ok(false),
        _ => Err(io::ErrorKind::Other.into()),
    }
}

pub(crate) struct LuaRecoveryProof {
    containment: LuaContainment,
    birth: Option<LuaBirth>,
    owner: LuaBirth,
}
impl std::fmt::Debug for LuaRecoveryProof {
    fn fmt(&self, output: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        output.write_str("LuaRecoveryProof { .. }")
    }
}
impl LuaRecoveryProof {
    pub(crate) fn matches(
        &self,
        authenticated: &crate::storage_custody::windows::AuthenticatedLuaRecovery,
    ) -> bool {
        self.containment == *authenticated.containment()
            && self.birth.as_ref() == authenticated.birth()
            && self.owner == *authenticated.owner()
    }
}

/// Retains exact OS objects across bounded retirement retries. No scripts or IO
/// threads are created, and no public caller-controlled PID/Job ingress exists.
pub(crate) struct LuaRecovery {
    containment: LuaContainment,
    birth: Option<LuaBirth>,
    owner: LuaBirth,
    _owner_handle: Option<OwnedHandle>,
    job: Option<Job>,
    process: Option<OwnedHandle>,
}
impl std::fmt::Debug for LuaRecovery {
    fn fmt(&self, output: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        output.write_str("LuaRecovery { .. }")
    }
}
impl LuaRecovery {
    pub(crate) fn open(
        authenticated: &crate::storage_custody::windows::AuthenticatedLuaRecovery,
    ) -> io::Result<Self> {
        Self::open_parts(
            authenticated.containment(),
            authenticated.birth(),
            authenticated.owner(),
        )
    }

    fn open_parts(
        containment: &LuaContainment,
        birth: Option<&LuaBirth>,
        owner: &LuaBirth,
    ) -> io::Result<Self> {
        containment.validate()?;
        owner.validate()?;
        let original_owner = original_process(owner)?;
        if let Some(handle) = &original_owner
            && !signaled(handle)?
        {
            return Err(io::ErrorKind::PermissionDenied.into());
        }
        let job = Job::reopen(containment)?;
        let process = birth.map(original_process).transpose()?.flatten();
        if let Some(process) = &process
            && !signaled(process)?
        {
            let Some(job) = &job else {
                return Err(io::ErrorKind::InvalidData.into());
            };
            let mut member = 0;
            check(unsafe {
                IsProcessInJob(process.as_raw_handle(), job.0.as_raw_handle(), &mut member)
            })?;
            if member == 0 {
                return Err(io::ErrorKind::InvalidData.into());
            }
        }
        Ok(Self {
            containment: containment.clone(),
            birth: birth.cloned(),
            owner: owner.clone(),
            _owner_handle: original_owner,
            job,
            process,
        })
    }

    pub(crate) fn cleanup_until(&mut self, deadline: Instant) -> Option<LuaRecoveryProof> {
        loop {
            if let Some(job) = &self.job {
                job.contain(None);
            }
            let process_done = self
                .process
                .as_ref()
                .is_none_or(|process| signaled(process).unwrap_or(false));
            if process_done && self.job.as_ref().is_none_or(Job::empty) {
                return Some(LuaRecoveryProof {
                    containment: self.containment.clone(),
                    birth: self.birth.clone(),
                    owner: self.owner.clone(),
                });
            }
            if Instant::now() >= deadline {
                return None;
            }
            thread::sleep(POLL.min(deadline.saturating_duration_since(Instant::now())));
        }
    }
}
impl Drop for LuaRecovery {
    fn drop(&mut self) {
        // Destruction may request containment; it is never cleanup evidence.
        // Callers retain this object after an uncertain bounded retry.
        if let Some(job) = &self.job {
            job.contain(None);
        }
    }
}

pub(crate) struct LuaCleanup {
    containment: Option<LuaContainment>,
    birth: Option<LuaBirth>,
}
impl LuaCleanup {
    pub(crate) fn matches_containment(
        &self,
        expected: &LuaContainment,
        recorded_birth: Option<&LuaBirth>,
    ) -> bool {
        self.containment.as_ref() == Some(expected)
            && recorded_birth.is_none_or(|birth| self.birth.as_ref() == Some(birth))
    }
}
impl std::fmt::Debug for LuaCleanup {
    fn fmt(&self, output: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        output.write_str("LuaCleanup { .. }")
    }
}

struct MonitorEnd {
    stop: Arc<AtomicBool>,
    done: Option<Arc<AtomicBool>>,
}
impl Drop for MonitorEnd {
    fn drop(&mut self) {
        self.stop.store(true, Ordering::SeqCst);
        if let Some(done) = &self.done {
            done.store(true, Ordering::SeqCst);
        }
    }
}

fn write_while(output: &mut File, mut bytes: &[u8], allowed: impl Fn() -> bool) -> io::Result<()> {
    while !bytes.is_empty() {
        if !allowed() {
            return Err(io::ErrorKind::Interrupted.into());
        }
        let count = output.write(bytes)?;
        if count == 0 {
            return Err(io::ErrorKind::WriteZero.into());
        }
        bytes = &bytes[count..];
    }
    if !allowed() {
        return Err(io::ErrorKind::Interrupted.into());
    }
    output.flush()
}

/// Same-process containment/transport owner; no external cleanup assertion API.
pub(crate) struct LuaLifetime {
    // Handles close in this order only after best-effort retirement in Drop.
    process: Option<OwnedHandle>,
    job: Option<Job>,
    containment: Option<LuaContainment>,
    image: Option<File>,
    threads: Vec<JoinHandle<()>>,
    writes: Option<SyncSender<Vec<u8>>>,
    replies: Option<Receiver<Vec<u8>>>,
    output: Option<SyncSender<Vec<u8>>>,
    stop: Arc<AtomicBool>,
    retiring: Arc<AtomicBool>,
    pending: Arc<AtomicBool>,
    output_pending: Arc<AtomicBool>,
    worker_output_done: Arc<AtomicBool>,
    started: bool,
    parent_attached: bool,
    closing: bool,
    panicked: bool,
    previous: u64,
    count: u64,
}
impl std::fmt::Debug for LuaLifetime {
    fn fmt(&self, output: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        output.write_str("LuaLifetime { .. }")
    }
}
impl LuaLifetime {
    pub(crate) fn new() -> Self {
        Self {
            process: None,
            job: None,
            containment: None,
            image: None,
            threads: Vec::with_capacity(5),
            writes: None,
            replies: None,
            output: None,
            stop: Arc::new(AtomicBool::new(false)),
            retiring: Arc::new(AtomicBool::new(false)),
            pending: Arc::new(AtomicBool::new(false)),
            output_pending: Arc::new(AtomicBool::new(false)),
            worker_output_done: Arc::new(AtomicBool::new(true)),
            started: false,
            parent_attached: false,
            closing: false,
            panicked: false,
            previous: 0,
            count: 0,
        }
    }

    pub(crate) fn reserve_recoverable() -> io::Result<Self> {
        let mut lifetime = Self::new();
        let (job, containment) = Job::named()?;
        lifetime.job = Some(job);
        lifetime.containment = Some(containment);
        Ok(lifetime)
    }

    pub(crate) fn containment(&self) -> Option<&LuaContainment> {
        self.containment.as_ref()
    }

    fn spawn_io(&mut self, name: &str, work: impl FnOnce() + Send + 'static) -> io::Result<()> {
        if self.closing || self.is_stopped() || self.threads.len() == 5 {
            return Err(io::ErrorKind::InvalidInput.into());
        }
        let stop = Arc::clone(&self.stop);
        match thread::Builder::new().name(name.into()).spawn(move || {
            let _end = MonitorEnd { stop, done: None };
            work();
        }) {
            Ok(handle) => {
                // Capacity was reserved before owning any resource; this push
                // does not allocate after successful thread creation.
                self.threads.push(handle);
                Ok(())
            }
            Err(error) => {
                self.request_stop();
                Err(error)
            }
        }
    }

    pub(crate) fn request_stop(&self) {
        self.stop.store(true, Ordering::SeqCst);
    }

    pub(crate) fn is_stopped(&self) -> bool {
        self.stop.load(Ordering::SeqCst)
            || self.process.as_ref().is_some_and(|process| unsafe {
                WaitForSingleObject(process.as_raw_handle(), 0) == WAIT_OBJECT_0
            })
    }

    pub(crate) fn start(&mut self, expected: &str) -> io::Result<()> {
        if self.containment.is_some() {
            return Err(io::ErrorKind::InvalidInput.into());
        }
        self.start_checked(expected, None)
    }

    pub(crate) fn start_recoverable(
        &mut self,
        expected: &str,
        sink: &mut impl LuaBirthSink,
    ) -> io::Result<()> {
        if self.containment.is_none() || self.job.is_none() {
            return Err(io::ErrorKind::InvalidInput.into());
        }
        self.start_checked(expected, Some(sink))
    }

    fn start_checked(
        &mut self,
        expected: &str,
        sink: Option<&mut dyn LuaBirthSink>,
    ) -> io::Result<()> {
        if self.started || self.closing || self.is_stopped() {
            return Err(io::ErrorKind::InvalidInput.into());
        }
        self.started = true;
        let result = self.start_inner(expected, sink);
        if result.is_err() {
            self.request_stop();
        }
        result
    }

    fn start_inner(
        &mut self,
        expected: &str,
        sink: Option<&mut dyn LuaBirthSink>,
    ) -> io::Result<()> {
        if !hex(expected, 64) {
            return Err(io::ErrorKind::InvalidInput.into());
        }
        let executable = std::env::current_exe()?;
        let directory = executable.parent().ok_or(io::ErrorKind::InvalidInput)?;
        self.image = Some(image(
            &directory.join("tweakloom-trainer-host.exe"),
            expected,
        )?);
        if self.is_stopped() {
            return Err(io::ErrorKind::Interrupted.into());
        }
        if self.job.is_none() {
            self.job = Some(Job::new()?);
        }
        if self.is_stopped() {
            return Err(io::ErrorKind::Interrupted.into());
        }
        let child = spawn(
            self.job.as_ref().unwrap(),
            directory,
            &mut self.process,
            sink.map(|sink| (sink, self.stop.as_ref())),
        )?;
        let mut member = 0;
        check(unsafe {
            IsProcessInJob(
                self.process.as_ref().unwrap().as_raw_handle(),
                self.job.as_ref().unwrap().0.as_raw_handle(),
                &mut member,
            )
        })?;
        if member == 0 {
            return Err(io::ErrorKind::Other.into());
        }
        let Child {
            mut input,
            output,
            mut error,
        } = child;
        let (writes, jobs) = mpsc::sync_channel::<Vec<u8>>(1);
        self.writes = Some(writes);
        let retiring = Arc::clone(&self.retiring);
        let stop = Arc::clone(&self.stop);
        self.spawn_io("lua-worker-input", move || {
            while !retiring.load(Ordering::SeqCst) && !stop.load(Ordering::SeqCst) {
                // The lifetime owns the sole sender and drops it before joining.
                let Ok(bytes) = jobs.recv() else {
                    return;
                };
                if write_while(&mut input, &bytes, || {
                    !retiring.load(Ordering::SeqCst) && !stop.load(Ordering::SeqCst)
                })
                .is_err()
                {
                    return;
                }
            }
        })?;
        let (replies, received) = mpsc::sync_channel(1);
        self.replies = Some(received);
        let retiring = Arc::clone(&self.retiring);
        let pending = Arc::clone(&self.pending);
        let stop = Arc::clone(&self.stop);
        let done = Arc::clone(&self.worker_output_done);
        done.store(false, Ordering::SeqCst);
        self.spawn_io("lua-worker-output", move || {
            let _done = MonitorEnd {
                stop,
                done: Some(done),
            };
            let mut reader = BufReader::new(output);
            while !retiring.load(Ordering::SeqCst) {
                match frame_while(&mut reader, OUTPUT_LIMIT, || {
                    !retiring.load(Ordering::SeqCst)
                }) {
                    Ok(Some(bytes)) if pending.swap(false, Ordering::SeqCst) => {
                        if replies.try_send(bytes).is_err() {
                            return;
                        }
                    }
                    _ => return,
                }
            }
        })?;
        let retiring = Arc::clone(&self.retiring);
        self.spawn_io("lua-worker-error", move || {
            if !retiring.load(Ordering::SeqCst) {
                let mut byte = [0_u8; 1];
                // EOF is harmless; any actual diagnostic revokes the owner. No
                // worker byte is copied to the separate receipt channel.
                let _ = error.read(&mut byte);
            }
        })?;
        Ok(())
    }

    pub(crate) fn send(&mut self, bytes: Vec<u8>) -> io::Result<()> {
        let result = (|| {
            if self.closing
                || self.is_stopped()
                || self.writes.is_none()
                || bytes.is_empty()
                || bytes.len() > INPUT_LIMIT
                || bytes.last() != Some(&b'\n')
                || bytes[..bytes.len() - 1].contains(&b'\n')
                || self.count == 10_000
            {
                return Err(io::ErrorKind::InvalidInput.into());
            }
            let id = request(&bytes, self.previous).ok_or(io::ErrorKind::InvalidData)?;
            if self.pending.swap(true, Ordering::SeqCst) {
                return Err(io::ErrorKind::InvalidData.into());
            }
            self.writes
                .as_ref()
                .unwrap()
                .try_send(bytes)
                .map_err(|_| io::ErrorKind::Other)?;
            self.previous = id;
            self.count += 1;
            Ok(())
        })();
        if result.is_err() {
            self.request_stop();
        }
        result
    }

    pub(crate) fn try_response(&mut self) -> io::Result<Option<Vec<u8>>> {
        match self
            .replies
            .as_ref()
            .ok_or(io::ErrorKind::InvalidInput)?
            .try_recv()
        {
            Ok(bytes) => Ok(Some(bytes)),
            Err(TryRecvError::Empty) => Ok(None),
            Err(TryRecvError::Disconnected) => Err(io::ErrorKind::BrokenPipe.into()),
        }
    }

    fn attach_parent(&mut self, mut input: BufReader<File>) -> io::Result<Receiver<Vec<u8>>> {
        if self.parent_attached || self.closing || self.is_stopped() {
            return Err(io::ErrorKind::InvalidInput.into());
        }
        self.parent_attached = true;
        let (send, received) = mpsc::sync_channel(1);
        let retiring = Arc::clone(&self.retiring);
        self.spawn_io("lua-parent-input", move || {
            while !retiring.load(Ordering::SeqCst) {
                match frame_while(&mut input, INPUT_LIMIT, || !retiring.load(Ordering::SeqCst)) {
                    Ok(Some(bytes)) if !retiring.load(Ordering::SeqCst) => {
                        if send.try_send(bytes).is_err() {
                            return;
                        }
                    }
                    _ => return,
                }
            }
        })?;
        Ok(received)
    }

    fn attach_output(&mut self, mut output: File) -> io::Result<()> {
        if self.output.is_some() || self.closing || self.is_stopped() {
            return Err(io::ErrorKind::InvalidInput.into());
        }
        let (send, received) = mpsc::sync_channel::<Vec<u8>>(1);
        self.output = Some(send);
        let retiring = Arc::clone(&self.retiring);
        let pending = Arc::clone(&self.output_pending);
        self.spawn_io("lua-parent-output", move || {
            while !retiring.load(Ordering::SeqCst) {
                // Cleanup drops the sole sender after the bounded drain phase.
                let Ok(bytes) = received.recv() else {
                    return;
                };
                if write_while(&mut output, &bytes, || !retiring.load(Ordering::SeqCst)).is_err() {
                    return;
                }
                pending.store(false, Ordering::SeqCst);
            }
        })
    }

    fn queue_output(&mut self, bytes: Vec<u8>) -> io::Result<()> {
        if self.retiring.load(Ordering::SeqCst) || self.output_pending.swap(true, Ordering::SeqCst)
        {
            return Err(io::ErrorKind::InvalidData.into());
        }
        self.output
            .as_ref()
            .ok_or(io::ErrorKind::InvalidInput)?
            .try_send(bytes)
            .map_err(|_| io::ErrorKind::BrokenPipe.into())
    }

    fn join_signaled(&mut self, deadline: Instant) {
        let mut index = 0;
        while index < self.threads.len() && Instant::now() < deadline {
            if unsafe { WaitForSingleObject(self.threads[index].as_raw_handle(), 0) }
                == WAIT_OBJECT_0
            {
                self.panicked |= self.threads.remove(index).join().is_err();
            } else {
                index += 1;
            }
        }
    }

    pub(crate) fn cleanup_until(&mut self, deadline: Instant) -> Option<super::LuaCleanup> {
        self.closing = true;
        self.request_stop();
        self.writes.take();
        let drain = (Instant::now() + DRAIN).min(deadline);
        while Instant::now() < deadline && !self.retiring.load(Ordering::SeqCst) {
            if let Some(job) = &self.job {
                job.contain(self.process.as_ref());
            }
            if self.output.is_some()
                && !self.output_pending.load(Ordering::SeqCst)
                && let Ok(Some(bytes)) = self.try_response()
            {
                let _ = self.queue_output(bytes);
            }
            if Instant::now() >= drain
                || (self.worker_output_done.load(Ordering::SeqCst)
                    && !self.output_pending.load(Ordering::SeqCst))
            {
                break;
            }
            thread::sleep(POLL);
        }
        self.retiring.store(true, Ordering::SeqCst);
        self.output.take();
        loop {
            self.join_signaled(deadline);
            let worker_exited = self.process.as_ref().is_none_or(|process| unsafe {
                WaitForSingleObject(process.as_raw_handle(), 0) == WAIT_OBJECT_0
            });
            let job_empty = self.job.as_ref().is_none_or(Job::empty);
            if worker_exited && job_empty && self.threads.is_empty() && !self.panicked {
                // Query the same retained handle even after exit; an arbitrary
                // PID lookup or another lifetime cannot provide this identity.
                let birth = self
                    .process
                    .as_ref()
                    .map(|process| LuaBirth::from_handle(process.as_raw_handle()))
                    .transpose()
                    .ok()?;
                return Some(LuaCleanup {
                    containment: self.containment.clone(),
                    birth,
                });
            }
            if worker_exited && job_empty && self.threads.is_empty() && self.panicked {
                return None;
            }
            if Instant::now() >= deadline {
                return None;
            }
            if let Some(job) = &self.job {
                job.contain(self.process.as_ref());
            }
            for handle in &self.threads {
                if Instant::now() >= deadline {
                    return None;
                }
                unsafe {
                    CancelSynchronousIo(handle.as_raw_handle());
                }
            }
            thread::sleep(POLL);
        }
    }
}
impl Drop for LuaLifetime {
    fn drop(&mut self) {
        // No Drop result is cleanup authority. Memory-only owners must retain
        // this object after incomplete cleanup. A failed durable owner may exit
        // unconfirmed with its recovery records intact; the guardian exits2.
        let _ = self.cleanup_until(Instant::now());
        if let Some(job) = &self.job {
            job.contain(self.process.as_ref());
        }
    }
}

struct ReceiptWriter {
    handle: Option<JoinHandle<io::Result<()>>>,
    stop: Arc<AtomicBool>,
}
impl ReceiptWriter {
    fn start(mut output: File, bytes: Vec<u8>) -> io::Result<Self> {
        let stop = Arc::new(AtomicBool::new(false));
        let state = Arc::clone(&stop);
        let handle = thread::Builder::new()
            .name("lua-cleanup-receipt".into())
            .spawn(move || write_while(&mut output, &bytes, || !state.load(Ordering::SeqCst)))?;
        Ok(Self {
            handle: Some(handle),
            stop,
        })
    }
    fn finish_until(&mut self, deadline: Instant) -> bool {
        let cancel_at = deadline
            .checked_sub(Duration::from_millis(100))
            .unwrap_or(deadline);
        loop {
            if self.handle.as_ref().is_some_and(|handle| unsafe {
                WaitForSingleObject(handle.as_raw_handle(), 0) == WAIT_OBJECT_0
            }) {
                return self
                    .handle
                    .take()
                    .unwrap()
                    .join()
                    .is_ok_and(|result| result.is_ok());
            }
            if Instant::now() >= deadline {
                return false;
            }
            if Instant::now() >= cancel_at {
                self.stop.store(true, Ordering::SeqCst);
                if let Some(handle) = &self.handle {
                    // Keep the exact handle until observed completion. Repeated
                    // cancellation also covers ERROR_NOT_FOUND racing a write.
                    unsafe {
                        CancelSynchronousIo(handle.as_raw_handle());
                    }
                }
            }
            thread::sleep(POLL);
        }
    }
}
impl Drop for ReceiptWriter {
    fn drop(&mut self) {
        self.stop.store(true, Ordering::SeqCst);
        if let Some(handle) = &self.handle {
            unsafe {
                CancelSynchronousIo(handle.as_raw_handle());
            }
        }
    }
}

pub(super) fn run() -> i32 {
    if std::env::args_os().count() != 1 {
        return 2;
    }
    let Ok(input) = standard_file(STD_INPUT_HANDLE) else {
        return 2;
    };
    let mut reader = BufReader::new(input);
    let Ok(Some(bytes)) = frame(&mut reader, BOOTSTRAP_LIMIT) else {
        return 2;
    };
    let Some(value) = bootstrap(&bytes) else {
        return 2;
    };
    let mut lifetime = super::LuaLifetime::new();
    let relay = (|| -> io::Result<()> {
        let input = lifetime.attach_parent(reader)?;
        lifetime.start(&value.worker_sha256)?;
        lifetime.attach_output(standard_file(STD_OUTPUT_HANDLE)?)?;
        while !lifetime.is_stopped() {
            if !lifetime.output_pending.load(Ordering::SeqCst)
                && let Some(bytes) = lifetime.try_response()?
            {
                lifetime.queue_output(bytes)?;
            }
            match input.try_recv() {
                Ok(bytes) => lifetime.send(bytes)?,
                Err(TryRecvError::Disconnected) => break,
                Err(TryRecvError::Empty) => thread::sleep(POLL),
            }
        }
        Ok(())
    })();
    // Protocol/setup errors revoke, but cleanup itself is independently proved.
    let _ = relay;
    let Some(_proof) = lifetime.cleanup_until(Instant::now() + CLEANUP) else {
        return 2;
    };
    let receipt = serde_json::json!({"schema_version":2,"session_id":value.session_id,
        "status":"closed","worker_exited":true,"job_empty":true,"io_closed":true});
    let Ok(mut encoded) = serde_json::to_vec(&receipt) else {
        return 2;
    };
    encoded.push(b'\n');
    if encoded.len() > BOOTSTRAP_LIMIT {
        return 2;
    }
    let Ok(output) = standard_file(STD_ERROR_HANDLE) else {
        return 2;
    };
    let Ok(mut writer) = ReceiptWriter::start(output, encoded) else {
        return 2;
    };
    if writer.finish_until(Instant::now() + Duration::from_millis(300)) {
        0
    } else {
        2
    }
}
