//! Independent profile, broker journal and contained Lua lifetime owner.
//! No public target selector, cleanup assertion or externally supplied effects.
#[cfg(windows)]
use crate::{
    broker::{
        AuthoritySnapshot, CleanupReport, CleanupStatus, ExecutionFence, PreparedAction,
        SessionContext, Target, TargetError, TargetIdentity,
    },
    broker_service::{Session, WireAuthority, WireContext},
    model::{Action, Effect, Program},
    storage_custody::windows::{Owner, RuntimeActivation, RuntimeLease, challenge},
    windows_lua_job::{LuaCleanup, LuaLifetime},
};
#[cfg(windows)]
use serde::Deserialize;
#[cfg(windows)]
use serde_json::{Value, json};
#[cfg(windows)]
use sha2::{Digest, Sha256};
#[cfg(windows)]
use std::{
    fs::File,
    io,
    os::windows::io::{FromRawHandle, OwnedHandle},
    path::Path,
    thread,
    time::{Duration, Instant},
};

/// Only this module can construct joint completion after retiring its real objects.
#[cfg(windows)]
pub(crate) struct RuntimeCleanup {
    session_id: String,
    family_sha256: Option<String>,
}
#[cfg(windows)]
impl std::fmt::Debug for RuntimeCleanup {
    fn fmt(&self, out: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        out.write_str("RuntimeCleanup { .. }")
    }
}
#[cfg(windows)]
impl RuntimeCleanup {
    #[cfg(windows)]
    pub(crate) fn session_id(&self) -> &str {
        &self.session_id
    }
    pub(crate) fn matches_family(&self, session_id: &str, family_sha256: &str) -> bool {
        self.session_id == session_id && self.family_sha256.as_deref() == Some(family_sha256)
    }
}

#[cfg(windows)]
fn strict_runtime_cleanup(
    io: &transport::Transport,
    session_id: &str,
    family_sha256: &str,
) -> Option<RuntimeCleanup> {
    (io.retirement_confirmed()
        && crate::profile_custodian::valid_hex(session_id, 32)
        && crate::profile_custodian::valid_hex(family_sha256, 64))
    .then(|| RuntimeCleanup {
        session_id: session_id.into(),
        family_sha256: Some(family_sha256.into()),
    })
}

#[cfg(all(test, windows))]
fn transport_for_test() -> transport::Transport {
    fn pipe() -> (File, File) {
        let (mut read, mut write) = (std::ptr::null_mut(), std::ptr::null_mut());
        let success = unsafe {
            windows_sys::Win32::System::Pipes::CreatePipe(
                &mut read,
                &mut write,
                std::ptr::null_mut(),
                4096,
            )
        };
        let read = (!read.is_null()).then(|| unsafe { OwnedHandle::from_raw_handle(read) });
        let write = (!write.is_null()).then(|| unsafe { OwnedHandle::from_raw_handle(write) });
        assert_ne!(success, 0);
        (File::from(read.unwrap()), File::from(write.unwrap()))
    }
    let (input, _input_peer) = pipe();
    let (_output_peer, output) = pipe();
    let io = transport::Transport::start(input, output, ExecutionFence::new());
    assert!(io.ready());
    io
}

// This fixture exercises real pipe/monitor retirement. It cannot be linked into
// a normal helper and supplies no claim of target/Lua/profile completion.
#[cfg(all(test, windows))]
pub(crate) fn cleanup_for_test(session_id: &str, family_sha256: &str) -> RuntimeCleanup {
    let mut io = transport_for_test();
    assert!(io.retire(Instant::now() + Duration::from_secs(3)));
    strict_runtime_cleanup(&io, session_id, family_sha256).unwrap()
}

#[cfg(windows)]
#[path = "runtime_transport.rs"]
mod transport;

#[cfg(windows)]
pub use transport::AdapterExecutionWindow;

#[cfg(windows)]
#[path = "runtime_custody.rs"]
mod custody;

#[cfg(windows)]
#[path = "runtime_recovery.rs"]
mod recovery;

#[cfg(windows)]
fn hex(value: &str, length: usize) -> bool {
    value.len() == length
        && value
            .bytes()
            .all(|byte| byte.is_ascii_digit() || (b'a'..=b'f').contains(&byte))
}
#[cfg(windows)]
fn release(value: &str) -> Option<String> {
    if value.len() != 36
        || [8, 13, 18, 23]
            .iter()
            .any(|at| value.as_bytes()[*at] != b'-')
    {
        return None;
    }
    let result: String = value.chars().filter(|ch| *ch != '-').collect();
    hex(&result, 32).then_some(result)
}
#[cfg(windows)]
#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct Bootstrap {
    schema_version: u32,
    session_id: String,
    profile: String,
    release_id: String,
    worker_sha256: String,
    #[serde(default, deserialize_with = "configured_policy")]
    rain_world: Option<crate::rain_world::RainWorldPolicy>,
}
#[cfg(windows)]
#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct RecoveryBootstrap {
    schema_version: u32,
    mode: String,
    session_id: String,
    profile: String,
    #[serde(default, deserialize_with = "configured_policy")]
    rain_world: Option<crate::rain_world::RainWorldPolicy>,
}
#[cfg(windows)]
fn configured_policy<'de, D>(
    deserializer: D,
) -> Result<Option<crate::rain_world::RainWorldPolicy>, D::Error>
where
    D: serde::Deserializer<'de>,
{
    let policy = crate::rain_world::RainWorldPolicy::deserialize(deserializer)?;
    policy
        .validate()
        .map_err(|_| serde::de::Error::custom("invalid runtime policy"))?;
    Ok(Some(policy))
}
#[cfg(windows)]
fn bootstrap_version(
    version: u32,
    legacy: u32,
    policy: &Option<crate::rain_world::RainWorldPolicy>,
) -> bool {
    (version == legacy && policy.is_none()) || (version == 3 && policy.is_some())
}
#[cfg(windows)]
#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct Begin {
    schema_version: u32,
    session_id: String,
    status: String,
    challenge: String,
}
#[cfg(windows)]
#[derive(Deserialize)]
#[serde(tag = "op", rename_all = "snake_case", deny_unknown_fields)]
enum Request {
    Recover {
        session_id: String,
        request_id: u64,
        program: Box<Program>,
    },
    Challenge {
        session_id: String,
        request_id: u64,
    },
    Activate {
        session_id: String,
        request_id: u64,
        program: Box<Program>,
        context: WireContext,
        authority: WireAuthority,
    },
    Prepare {
        session_id: String,
        request_id: u64,
        action: Action,
        authority: WireAuthority,
    },
    Commit {
        session_id: String,
        request_id: u64,
        ticket_id: String,
        authority: WireAuthority,
    },
    Renew {
        session_id: String,
        request_id: u64,
        authority: WireAuthority,
    },
    Close {
        session_id: String,
        request_id: u64,
    },
    RetryCleanup {
        session_id: String,
        request_id: u64,
    },
}
#[cfg(windows)]
impl Request {
    fn correlation(&self) -> (&str, u64) {
        match self {
            Self::Recover {
                session_id,
                request_id,
                ..
            }
            | Self::Challenge {
                session_id,
                request_id,
            }
            | Self::Activate {
                session_id,
                request_id,
                ..
            }
            | Self::Prepare {
                session_id,
                request_id,
                ..
            }
            | Self::Commit {
                session_id,
                request_id,
                ..
            }
            | Self::Renew {
                session_id,
                request_id,
                ..
            }
            | Self::Close {
                session_id,
                request_id,
            }
            | Self::RetryCleanup {
                session_id,
                request_id,
            } => (session_id, *request_id),
        }
    }
    fn closes(&self) -> bool {
        matches!(self, Self::Close { .. } | Self::RetryCleanup { .. })
    }
    fn valid(&self) -> bool {
        match self {
            Self::Activate { authority, .. }
            | Self::Prepare { authority, .. }
            | Self::Renew { authority, .. } => authority.valid(),
            Self::Commit {
                authority,
                ticket_id,
                ..
            } => authority.valid() && hex(ticket_id, 64),
            _ => true,
        }
    }
}
#[cfg(windows)]
enum Message {
    Bootstrap(Bootstrap),
    RecoveryBootstrap(RecoveryBootstrap),
    Begin(Begin),
    Request(Box<Request>),
}
#[cfg(windows)]
impl Message {
    fn closes(&self) -> bool {
        matches!(self, Self::Request(request) if request.closes())
    }
}
#[cfg(windows)]
#[derive(Default)]
struct Decoder {
    phase: u8,
    session_id: String,
    previous: u64,
    count: u64,
    recovery: bool,
}
#[cfg(windows)]
impl Decoder {
    fn decode(&mut self, bytes: &[u8]) -> Result<Message, ()> {
        if bytes.starts_with(&[0xef, 0xbb, 0xbf]) {
            return Err(());
        }
        match self.phase {
            0 => {
                if let Ok(value) = serde_json::from_slice::<RecoveryBootstrap>(bytes) {
                    if !bootstrap_version(value.schema_version, 2, &value.rain_world)
                        || value.mode != "recover"
                        || !hex(&value.session_id, 32)
                    {
                        return Err(());
                    }
                    self.session_id = value.session_id.clone();
                    self.recovery = true;
                    self.phase = 1;
                    return Ok(Message::RecoveryBootstrap(value));
                }
                let value: Bootstrap = serde_json::from_slice(bytes).map_err(|_| ())?;
                if !bootstrap_version(value.schema_version, 1, &value.rain_world)
                    || !hex(&value.session_id, 32)
                    || release(&value.release_id).is_none()
                    || !hex(&value.worker_sha256, 64)
                {
                    return Err(());
                }
                self.session_id = value.session_id.clone();
                self.phase = 1;
                Ok(Message::Bootstrap(value))
            }
            1 => {
                let value: Begin = serde_json::from_slice(bytes).map_err(|_| ())?;
                if value.schema_version != if self.recovery { 2 } else { 1 }
                    || value.session_id != self.session_id
                    || value.status != "begin"
                    || !hex(&value.challenge, 32)
                {
                    return Err(());
                }
                self.phase = 2;
                Ok(Message::Begin(value))
            }
            _ => {
                let value: Request = serde_json::from_slice(bytes).map_err(|_| ())?;
                if self.recovery {
                    if !matches!(
                        value,
                        Request::Recover { .. }
                            | Request::Close { .. }
                            | Request::RetryCleanup { .. }
                    ) {
                        return Err(());
                    }
                } else if matches!(value, Request::Recover { .. }) {
                    return Err(());
                }
                let (session, id) = value.correlation();
                if session != self.session_id
                    || id == 0
                    || id > (1_u64 << 53) - 1
                    || id <= self.previous
                    || self.count >= 10_000
                    || !value.valid()
                {
                    return Err(());
                }
                self.previous = id;
                self.count += 1;
                Ok(Message::Request(Box::new(value)))
            }
        }
    }
}

#[cfg(windows)]
struct Pending {
    token: String,
    ticket: PreparedAction,
    effects: Vec<Effect>,
}
#[cfg(windows)]
#[derive(Deserialize)]
#[serde(tag = "status", rename_all = "snake_case", deny_unknown_fields)]
enum LuaReply {
    Ready {
        request_id: u64,
    },
    Ok {
        request_id: u64,
        effects: Vec<Effect>,
    },
    Error {
        request_id: u64,
        code: String,
    },
}
#[cfg(windows)]
struct Runtime<T: Target, F> {
    bootstrap: Bootstrap,
    bind: Option<F>,
    custody: custody::Custody,
    session: Option<Session<T>>,
    lua: LuaLifetime,
    lua_proof: Option<LuaCleanup>,
    lua_serial: u64,
    pending: Option<Pending>,
    serial: u64,
    challenge: Option<(u64, Instant)>,
    activated: bool,
    closing: bool,
    last_cleanup: CleanupReport,
}
#[cfg(windows)]
fn confirmed(report: CleanupReport) -> bool {
    report.remaining == 0
        && matches!(
            report.status,
            CleanupStatus::Restored | CleanupStatus::TargetRetired
        )
}
#[cfg(windows)]
fn bind_adapter<T, F>(
    bind: F,
    program: &Program,
    context: &SessionContext,
    authority: &AuthoritySnapshot,
    io: &transport::Transport,
) -> Result<(T, TargetIdentity), String>
where
    T: Target,
    F: FnOnce(
        &Program,
        &SessionContext,
        AdapterExecutionWindow,
    ) -> Result<(T, TargetIdentity), TargetError>,
{
    // Bind may perform native I/O before durable initialization. Bound it by the
    // original challenge's deadline without extending the reservation budget.
    if !io.cap_deadline(authority.valid_until) {
        return Err("invalid_authority".into());
    }
    bind(program, context, io.execution_window()).map_err(|_| "target_unavailable".into())
}
#[cfg(windows)]
impl<T, F> Runtime<T, F>
where
    T: Target,
    F: FnOnce(
        &Program,
        &SessionContext,
        AdapterExecutionWindow,
        Option<&crate::rain_world::RainWorldPolicy>,
    ) -> Result<(T, TargetIdentity), TargetError>,
{
    fn authority(&mut self, wire: WireAuthority) -> Result<AuthoritySnapshot, String> {
        let issue = self.challenge.take().ok_or("invalid_authority")?;
        wire.into_snapshot(issue).map_err(|e| e.to_string())
    }
    fn current(&self, fence: &ExecutionFence, until: Instant) -> Result<(), String> {
        if self.closing || fence.is_revoked() || Instant::now() >= until {
            Err("invalid_state".into())
        } else {
            Ok(())
        }
    }
    fn accept(
        &mut self,
        authority: &AuthoritySnapshot,
        io: &transport::Transport,
    ) -> Result<(), String> {
        self.session
            .as_mut()
            .ok_or("invalid_state")?
            .renew(authority)
            .map_err(|e| e.to_string())?;
        if !io.accept_deadline(authority.valid_until) {
            return Err("invalid_authority".into());
        }
        Ok(())
    }
    fn exchange(
        &mut self,
        mut request: Value,
        until: Instant,
        fence: &ExecutionFence,
    ) -> Result<LuaReply, String> {
        self.lua_serial = self
            .lua_serial
            .checked_add(1)
            .filter(|n| *n <= 10_000)
            .ok_or("invalid_state")?;
        request["request_id"] = json!(self.lua_serial);
        let mut bytes = serde_json::to_vec(&request).map_err(|_| "runtime_unavailable")?;
        bytes.push(b'\n');
        self.lua.send(bytes).map_err(|_| "runtime_unavailable")?;
        let deadline = (Instant::now() + Duration::from_secs(3)).min(until);
        loop {
            self.current(fence, deadline)?;
            if let Some(bytes) = self.lua.try_response().map_err(|_| "runtime_unavailable")? {
                let reply: LuaReply =
                    serde_json::from_slice(&bytes).map_err(|_| "runtime_unavailable")?;
                let id = match &reply {
                    LuaReply::Ready { request_id }
                    | LuaReply::Ok { request_id, .. }
                    | LuaReply::Error { request_id, .. } => *request_id,
                };
                if id != self.lua_serial {
                    return Err("runtime_unavailable".into());
                }
                if let LuaReply::Error { code, .. } = &reply {
                    if ![
                        "invalid_program",
                        "invalid_state",
                        "invalid_control",
                        "access_denied",
                        "script_failed",
                        "budget_exceeded",
                    ]
                    .contains(&code.as_str())
                    {
                        return Err("runtime_unavailable".into());
                    }
                    return Err(code.clone());
                }
                return Ok(reply);
            }
            if self.lua.is_stopped() {
                return Err("runtime_unavailable".into());
            }
            thread::sleep(Duration::from_millis(2));
        }
    }
    fn dispatch(
        &mut self,
        request: Request,
        io: &transport::Transport,
        fence: &ExecutionFence,
    ) -> Result<Value, String> {
        let id = request.correlation().1;
        let session_id = self.bootstrap.session_id.clone();
        let reply = |status: &str| json!({"session_id":session_id,"request_id":id,"status":status});
        if self.closing || fence.is_revoked() {
            return Err("invalid_state".into());
        }
        match request {
            Request::Challenge { .. } => {
                self.challenge = Some((id, Instant::now()));
                Ok(
                    json!({"session_id":self.bootstrap.session_id,"request_id":id,"status":"ok","challenge_id":id}),
                )
            }
            Request::Activate {
                program,
                context,
                authority,
                ..
            } => {
                let program = *program;
                if self.activated || self.session.is_some() {
                    return Err("invalid_state".into());
                }
                let expected = release(&self.bootstrap.release_id).ok_or("invalid_context")?;
                if program.release_id != expected || program.validate().is_err() {
                    return Err("invalid_program".into());
                }
                let context: SessionContext = context.into();
                let authority = self.authority(authority)?;
                self.current(fence, authority.valid_until)?;
                let bind = self.bind.take().ok_or("invalid_state")?;
                let policy = self.bootstrap.rain_world.as_ref();
                let (mut target, identity) = bind_adapter(
                    |program, context, window| bind(program, context, window, policy),
                    &program,
                    &context,
                    &authority,
                    io,
                )?;
                self.current(fence, authority.valid_until)?;
                let durable = self.custody.prepare(
                    &mut target,
                    &identity,
                    &program,
                    &context,
                    &self.bootstrap.worker_sha256,
                )?;
                let mut session = Session::new(target, identity.clone(), fence.clone());
                let initialized = match durable {
                    Some((authenticated, journal)) => session.initialize_durable(
                        program.clone(),
                        context.clone(),
                        authenticated,
                        Box::new(journal),
                        &authority,
                    ),
                    None => session.initialize(
                        program.clone(),
                        context.clone(),
                        self.bootstrap.session_id.clone(),
                    ),
                };
                self.session = Some(session);
                initialized.map_err(|e| e.to_string())?;
                self.session
                    .as_mut()
                    .ok_or("invalid_state")?
                    .renew(&authority)
                    .map_err(|e| e.to_string())?;
                // Do not extend the reservation's original 30-second deadline
                // while durable activation is still being sealed/published.
                if !io.cap_deadline(authority.valid_until) {
                    return Err("invalid_authority".into());
                }
                let bytes = serde_json::to_vec(&program).map_err(|_| "invalid_program")?;
                self.custody
                    .activate_legacy(RuntimeActivation {
                        session_id: self.bootstrap.session_id.clone(),
                        release_id: expected,
                        source_sha256: program.source_sha256.clone(),
                        program_sha256: format!("{:x}", Sha256::digest(&bytes)),
                        worker_sha256: self.bootstrap.worker_sha256.clone(),
                        context,
                        target: identity,
                    })
                    .map_err(|_| "runtime_unavailable")?;
                if !io.accept_deadline(authority.valid_until) {
                    return Err("invalid_authority".into());
                }
                self.custody
                    .start_lua(&mut self.lua, &self.bootstrap.worker_sha256)?;
                match self.exchange(
                    json!({"op":"init","program":program}),
                    authority.valid_until,
                    fence,
                )? {
                    LuaReply::Ready { .. } => {}
                    _ => return Err("runtime_unavailable".into()),
                }
                self.current(fence, authority.valid_until)?;
                self.activated = true;
                Ok(reply("ready"))
            }
            Request::Prepare {
                action, authority, ..
            } => {
                if !self.activated || self.pending.is_some() {
                    return Err("invalid_state".into());
                }
                let authority = self.authority(authority)?;
                self.accept(&authority, io)?;
                let ticket = self
                    .session
                    .as_mut()
                    .ok_or("invalid_state")?
                    .prepare_owned(action, &authority)
                    .map_err(|e| e.to_string())?;
                let effects = match self.exchange(json!({"op":"execute","action":ticket.action(),"snapshot":ticket.snapshot(),"grants":ticket.grants()}),authority.valid_until,fence)? {
                    LuaReply::Ok{effects,..} => effects, _=>return Err("runtime_unavailable".into()),
                };
                self.current(fence, authority.valid_until)?;
                self.serial = self.serial.checked_add(1).ok_or("invalid_state")?;
                let mut hash = Sha256::new();
                hash.update(self.bootstrap.session_id.as_bytes());
                hash.update(self.serial.to_be_bytes());
                let token = format!("{:x}", hash.finalize());
                self.pending = Some(Pending {
                    token: token.clone(),
                    ticket,
                    effects,
                });
                Ok(
                    json!({"session_id":self.bootstrap.session_id,"request_id":id,"status":"prepared","ticket_id":token}),
                )
            }
            Request::Commit {
                ticket_id,
                authority,
                ..
            } => {
                if !self
                    .pending
                    .as_ref()
                    .is_some_and(|pending| pending.token == ticket_id)
                {
                    return Err("invalid_state".into());
                }
                let authority = self.authority(authority)?;
                self.accept(&authority, io)?;
                let pending = self.pending.take().ok_or("invalid_state")?;
                self.session
                    .as_mut()
                    .ok_or("invalid_state")?
                    .commit_owned(pending.ticket, pending.effects, &authority)
                    .map_err(|e| e.to_string())?;
                self.current(fence, authority.valid_until)?;
                Ok(reply("ok"))
            }
            Request::Renew { authority, .. } => {
                if !self.activated {
                    return Err("invalid_state".into());
                }
                let authority = self.authority(authority)?;
                self.accept(&authority, io)?;
                Ok(reply("ok"))
            }
            Request::Recover { .. } | Request::Close { .. } | Request::RetryCleanup { .. } => {
                Err("invalid_state".into())
            }
        }
    }
    fn cleanup(&mut self, fence: &ExecutionFence) -> bool {
        self.closing = true;
        fence.revoke();
        self.pending = None;
        self.challenge = None;
        if self.lua_proof.is_none() {
            self.lua_proof = self
                .lua
                .cleanup_until(Instant::now() + Duration::from_millis(2200));
        }
        if let Some(session) = &mut self.session {
            self.last_cleanup = session.cleanup_until(Instant::now() + Duration::from_secs(3));
        }
        self.lua_proof.is_some() && confirmed(self.last_cleanup)
    }
}

#[cfg(windows)]
fn await_message(io: &transport::Transport, fence: &ExecutionFence) -> Option<Message> {
    loop {
        if fence.is_revoked() || io.end() != 0 {
            return None;
        }
        if let Some(message) = io.receive() {
            return Some(message);
        }
        thread::sleep(Duration::from_millis(2));
    }
}

/// Serve the actual retained objects. Incomplete cleanup remains alive and owned.
#[cfg(windows)]
pub fn serve_runtime<T, F>(input: File, output: File, receipt: File, bind: F) -> i32
where
    T: Target,
    F: FnOnce(&Program, &SessionContext) -> Result<(T, TargetIdentity), TargetError>,
{
    serve_runtime_with_recovery(input, output, receipt, bind, |_, _, _, _| {
        Err(TargetError::Unavailable)
    })
}

/// Cleanup-only reconnect is a separate compiled factory; it grants no execution.
#[cfg(windows)]
pub fn serve_runtime_with_recovery<T, F, R>(
    input: File,
    output: File,
    receipt: File,
    bind: F,
    reconnect: R,
) -> i32
where
    T: Target,
    F: FnOnce(&Program, &SessionContext) -> Result<(T, TargetIdentity), TargetError>,
    R: FnOnce(
        &Program,
        &SessionContext,
        &TargetIdentity,
        &crate::durable_model::ProcessIdentity,
    ) -> Result<T, TargetError>,
{
    serve_runtime_with_adapter(
        input,
        output,
        receipt,
        |program, context, _window| bind(program, context),
        reconnect,
    )
}

/// Serve an explicitly compiled adapter with the transport's read-only budget.
/// The separate reconnect factory receives no execution window or new authority.
#[cfg(windows)]
pub fn serve_runtime_with_adapter<T, F, R>(
    input: File,
    output: File,
    receipt: File,
    bind: F,
    reconnect: R,
) -> i32
where
    T: Target,
    F: FnOnce(
        &Program,
        &SessionContext,
        AdapterExecutionWindow,
    ) -> Result<(T, TargetIdentity), TargetError>,
    R: FnOnce(
        &Program,
        &SessionContext,
        &TargetIdentity,
        &crate::durable_model::ProcessIdentity,
    ) -> Result<T, TargetError>,
{
    serve_runtime_inner(
        input,
        output,
        receipt,
        |program, context, window, _policy| bind(program, context, window),
        |program, context, identity, birth, _policy| reconnect(program, context, identity, birth),
        false,
    )
}

/// Historical value-only fault fixture. Never exported by a normal helper.
#[cfg(all(windows, feature = "owned-fixture"))]
pub fn serve_legacy_runtime<T, F>(input: File, output: File, receipt: File, bind: F) -> i32
where
    T: Target,
    F: FnOnce(&Program, &SessionContext) -> Result<(T, TargetIdentity), TargetError>,
{
    serve_runtime_inner(
        input,
        output,
        receipt,
        |program, context, _window, _policy| bind(program, context),
        |_, _, _, _, _| Err(TargetError::Unavailable),
        true,
    )
}

#[cfg(windows)]
fn serve_runtime_inner<T, F, R>(
    input: File,
    output: File,
    receipt: File,
    bind: F,
    reconnect: R,
    legacy_fixture: bool,
) -> i32
where
    T: Target,
    F: FnOnce(
        &Program,
        &SessionContext,
        AdapterExecutionWindow,
        Option<&crate::rain_world::RainWorldPolicy>,
    ) -> Result<(T, TargetIdentity), TargetError>,
    R: FnOnce(
        &Program,
        &SessionContext,
        &TargetIdentity,
        &crate::durable_model::ProcessIdentity,
        Option<&crate::rain_world::RainWorldPolicy>,
    ) -> Result<T, TargetError>,
{
    if legacy_fixture && !cfg!(feature = "owned-fixture") {
        return 2;
    }
    if !transport::Transport::is_pipe(&input)
        || !transport::Transport::is_pipe(&output)
        || !transport::Transport::is_pipe(&receipt)
    {
        return 2;
    }
    // Query the actual pipe peer before a synchronous ReadFile is pending on
    // this same pipe object. Windows otherwise serializes that metadata query
    // behind the read, deadlocking the challenge until the caller sends EOF.
    let Ok(owner) = Owner::peer() else {
        return 2;
    };
    let fence = ExecutionFence::new();
    let mut io = transport::Transport::start(input, output, fence.clone());
    let first = if io.ready() {
        await_message(&io, &fence)
    } else {
        None
    };
    let first = match first {
        Some(Message::RecoveryBootstrap(bootstrap)) if !legacy_fixture => {
            let policy = bootstrap.rain_world.clone();
            return recovery::serve::<T, _>(
                bootstrap,
                owner,
                io,
                fence,
                receipt,
                |program, context, identity, birth| {
                    reconnect(program, context, identity, birth, policy.as_ref())
                },
            );
        }
        other => other,
    };
    let result = (|| {
        if !io.ready() {
            return None;
        }
        let Message::Bootstrap(bootstrap) = first? else {
            return None;
        };
        let nonce = challenge().ok()?;
        io.settled(false);
        if !io.send(json!({"schema_version":1,"session_id":bootstrap.session_id,"status":"challenge","challenge":nonce}),true) { return None; }
        let Message::Begin(begin) = await_message(&io, &fence)? else {
            return None;
        };
        if begin.challenge != nonce || owner.live().is_err() {
            return None;
        }
        let release_id = release(&bootstrap.release_id)?;
        let (custody, lua) = match custody::Custody::reserve(
            Path::new(&bootstrap.profile),
            &bootstrap.session_id,
            &release_id,
            &owner,
            legacy_fixture,
        ) {
            Ok(reserved) => reserved,
            Err(error) => {
                use crate::profile_custody::CustodyError;
                let (status, code) = match error {
                    CustodyError::Busy => ("busy", 3),
                    CustodyError::Unresolved => ("unresolved", 4),
                    CustodyError::Unavailable => ("unavailable", 2),
                };
                io.settled(false);
                let _ = io.send(
                    json!({"schema_version":1,"session_id":bootstrap.session_id,"status":status}),
                    true,
                );
                return Some(Err(code));
            }
        };
        io.settled(false);
        let sent = io.send(
            json!({"schema_version":1,"session_id":bootstrap.session_id,"status":"reserved"}),
            true,
        );
        let runtime = Runtime {
            bootstrap,
            bind: Some(bind),
            custody,
            session: None,
            lua,
            lua_proof: None,
            lua_serial: 0,
            pending: None,
            serial: 0,
            challenge: None,
            activated: false,
            closing: !sent,
            last_cleanup: CleanupReport {
                status: CleanupStatus::Restored,
                remaining: 0,
                restored: 0,
                conflicts: 0,
            },
        };
        Some(Ok(runtime))
    })();
    let mut runtime = match result {
        Some(Ok(runtime)) => runtime,
        other => {
            // Even a partial startup keeps every already-created monitor until
            // its exact handle is signaled and joined. No runtime existed here;
            // a joined panic is failure, never a joint completion proof.
            loop {
                let retired = io.retire(Instant::now() + Duration::from_secs(3));
                if io.handles_closed() {
                    return if retired {
                        other.and_then(Result::err).unwrap_or(2)
                    } else {
                        2
                    };
                }
                thread::sleep(Duration::from_secs(1));
            }
        }
    };
    let mut next_cleanup = Instant::now();
    let mut close_id = None;
    loop {
        if runtime.activated && !runtime.closing && runtime.lua.is_stopped() {
            io.fail();
        }
        if fence.is_revoked() {
            runtime.closing = true;
        }
        if runtime.closing && Instant::now() >= next_cleanup {
            if runtime.cleanup(&fence) && io.retire(Instant::now() + Duration::from_secs(3)) {
                let broker = runtime.session.as_ref().and_then(Session::durable_cleanup);
                let lua = runtime
                    .lua_proof
                    .as_ref()
                    .expect("cleanup confirmed Lua retirement");
                if runtime
                    .custody
                    .complete(broker, lua, &io, &runtime.bootstrap.session_id)
                    .is_ok()
                {
                    let status = if io.end() == transport::FAULT { 2 } else { 0 };
                    let mut bytes = serde_json::to_vec(&json!({"schema_version":1,"session_id":runtime.bootstrap.session_id,"status":"closed","lua_closed":true,"broker_closed":true,"io_closed":true,"profile_closed":true})).unwrap_or_default();
                    bytes.push(b'\n');
                    return if transport::receipt(receipt, bytes) {
                        status
                    } else {
                        2
                    };
                }
                // Management I/O has already retired. An unsuccessful seal or
                // residual removal cannot be retried through this owner. Keep
                // the durable files intact and let a new authenticated owner
                // classify them after this process has actually retired.
                if runtime.custody.is_durable() {
                    return 2;
                }
            }
            if runtime.custody.is_durable() && (io.end() != 0 || io.handles_closed()) {
                // A disconnected strict owner has write-ahead records for all
                // possible target effects. Bounded cleanup above is best effort;
                // neither process exit nor joined I/O proves target/Lua cleanup.
                // In-memory legacy journals must instead stay retained.
                let _ = io.retire(Instant::now() + Duration::from_secs(3));
                if io.handles_closed() {
                    return 2;
                }
            }
            if let Some(id) = close_id.take() {
                io.settled(true);
                let _ = io.send(json!({"session_id":runtime.bootstrap.session_id,"request_id":id,"status":"cleanup-required","remaining":runtime.last_cleanup.remaining}),true);
            }
            next_cleanup = Instant::now() + Duration::from_secs(1);
        }
        if let Some(message) = io.receive() {
            let Message::Request(request) = message else {
                io.fail();
                continue;
            };
            let id = request.correlation().1;
            if request.closes() {
                runtime.closing = true;
                close_id = Some(id);
                next_cleanup = Instant::now();
            } else {
                let result = runtime.dispatch(*request, &io, &fence);
                io.settled(false);
                let reply = match result {
                    Ok(reply) => reply,
                    Err(code) => {
                        runtime.closing = true;
                        json!({"session_id":runtime.bootstrap.session_id,"request_id":id,"status":"error","code":code})
                    }
                };
                let _ = io.send(reply, false);
            }
        } else {
            thread::sleep(Duration::from_millis(if runtime.closing && io.end() != 0 {
                100
            } else {
                2
            }));
        }
    }
}

#[cfg(windows)]
fn runtime_files() -> io::Result<(File, File, File)> {
    use windows_sys::Win32::{
        Foundation::{DUPLICATE_SAME_ACCESS, DuplicateHandle, INVALID_HANDLE_VALUE},
        System::{
            Console::{GetStdHandle, STD_ERROR_HANDLE, STD_INPUT_HANDLE, STD_OUTPUT_HANDLE},
            Threading::GetCurrentProcess,
        },
    };
    fn file(kind: u32) -> io::Result<File> {
        let source = unsafe { GetStdHandle(kind) };
        if source.is_null() || source == INVALID_HANDLE_VALUE {
            return Err(io::ErrorKind::InvalidInput.into());
        }
        let mut copy = std::ptr::null_mut();
        let current = unsafe { GetCurrentProcess() };
        if unsafe {
            DuplicateHandle(
                current,
                source,
                current,
                &mut copy,
                0,
                0,
                DUPLICATE_SAME_ACCESS,
            )
        } == 0
        {
            return Err(io::Error::last_os_error());
        }
        Ok(File::from(unsafe { OwnedHandle::from_raw_handle(copy) }))
    }
    Ok((
        file(STD_INPUT_HANDLE)?,
        file(STD_OUTPUT_HANDLE)?,
        file(STD_ERROR_HANDLE)?,
    ))
}

#[cfg(windows)]
fn bind_rain_world(
    program: &Program,
    context: &SessionContext,
    window: AdapterExecutionWindow,
    policy: Option<&crate::rain_world::RainWorldPolicy>,
) -> Result<(crate::rain_world::RainWorldTarget, TargetIdentity), TargetError> {
    crate::rain_world::bind(
        program,
        context,
        policy.ok_or(TargetError::Unavailable)?,
        window,
    )
}

/// Normal compiled adapter. Only protected, exact bootstrap policy enables binding.
/// Missing policy preserves unsupported activation and cleanup-only recovery.
pub fn run_normal() -> i32 {
    std::panic::set_hook(Box::new(|_| {}));
    if std::env::args_os().count() != 1 {
        return 2;
    }
    #[cfg(windows)]
    {
        let Ok((input, output, receipt)) = runtime_files() else {
            return 2;
        };
        serve_runtime_inner(
            input,
            output,
            receipt,
            bind_rain_world,
            |program, context, identity, birth, policy| {
                crate::rain_world::reconnect_cleanup(
                    program,
                    context,
                    identity,
                    birth,
                    policy.ok_or(TargetError::Unavailable)?,
                )
            },
            false,
        )
    }
    #[cfg(not(windows))]
    {
        2
    }
}

/// Compatibility entrypoint for historical unsupported-runtime fixtures.
pub fn run_unsupported() -> i32 {
    std::panic::set_hook(Box::new(|_| {}));
    if std::env::args_os().count() != 1 {
        return 2;
    }
    #[cfg(windows)]
    {
        struct Unsupported;
        impl Target for Unsupported {
            fn state(
                &mut self,
                _: &TargetIdentity,
            ) -> Result<crate::broker::TargetState, TargetError> {
                Err(TargetError::Unavailable)
            }
            fn read(
                &mut self,
                _: &TargetIdentity,
                _: &str,
            ) -> Result<crate::model::Scalar, TargetError> {
                Err(TargetError::Unavailable)
            }
            fn compare_exchange(
                &mut self,
                _: &TargetIdentity,
                _: &str,
                _: &crate::model::Scalar,
                _: &crate::model::Scalar,
            ) -> Result<crate::broker::Exchange, TargetError> {
                Err(TargetError::Unavailable)
            }
        }
        let Ok((input, output, receipt)) = runtime_files() else {
            return 2;
        };
        serve_runtime::<Unsupported, _>(input, output, receipt, |_, _| {
            Err(TargetError::Unavailable)
        })
    }
    #[cfg(not(windows))]
    {
        2
    }
}

#[cfg(all(test, windows))]
mod retirement_tests {
    include!("../tests/fixtures/runtime-retirement-tests.rs");
}

#[cfg(all(test, windows))]
mod tests {
    use super::*;
    struct Unavailable;
    impl Target for Unavailable {
        fn state(&mut self, _: &TargetIdentity) -> Result<crate::broker::TargetState, TargetError> {
            Err(TargetError::Unavailable)
        }
        fn read(
            &mut self,
            _: &TargetIdentity,
            _: &str,
        ) -> Result<crate::model::Scalar, TargetError> {
            Err(TargetError::Unavailable)
        }
        fn compare_exchange(
            &mut self,
            _: &TargetIdentity,
            _: &str,
            _: &crate::model::Scalar,
            _: &crate::model::Scalar,
        ) -> Result<crate::broker::Exchange, TargetError> {
            Err(TargetError::Unavailable)
        }
    }
    fn adapter_transport() -> (transport::Transport, File, File) {
        fn pipe() -> (File, File) {
            let (mut read, mut write) = (std::ptr::null_mut(), std::ptr::null_mut());
            assert_ne!(
                unsafe {
                    windows_sys::Win32::System::Pipes::CreatePipe(
                        &mut read,
                        &mut write,
                        std::ptr::null_mut(),
                        4096,
                    )
                },
                0
            );
            unsafe { (File::from_raw_handle(read), File::from_raw_handle(write)) }
        }
        let (input, held_input) = pipe();
        let (held_output, output) = pipe();
        let io = transport::Transport::start(input, output, ExecutionFence::new());
        assert!(io.ready());
        (io, held_input, held_output)
    }
    fn adapter_inputs() -> (Program, SessionContext) {
        let source = "return {}";
        let program = serde_json::from_value(json!({
            "abi":"tweakloom-lua54-v1", "release_id":"b".repeat(32),
            "source":source, "source_sha256":format!("{:x}",Sha256::digest(source)),
            "document":{"schema_version":1,"controls":[],"bindings":[]}
        }))
        .unwrap();
        let context = SessionContext {
            game_id: "fixture-game".into(),
            game_build: "fixture-build".into(),
            permitted_modes: vec!["offline".into()],
            subject_id: "c".repeat(32),
            deployment_id: "d".repeat(64),
        };
        (program, context)
    }
    fn adapter_authority(issued: Instant) -> AuthoritySnapshot {
        let wire: WireAuthority = serde_json::from_value(json!({
            "challenge_id":1,"release_id":"b".repeat(32),"subject_id":"c".repeat(32),
            "deployment_id":"d".repeat(64),"revision":1,"grants":[],"valid_for_ms":60000
        }))
        .unwrap();
        wire.into_snapshot((1, issued)).unwrap()
    }
    #[test]
    fn adapter_factory_sees_challenge_deadline_capped_before_bind_without_reservation_extension() {
        let (program, context) = adapter_inputs();
        for age in [0, 59] {
            let (mut io, held_input, held_output) = adapter_transport();
            let authority = adapter_authority(Instant::now() - Duration::from_secs(age));
            let maximum = if age == 0 { 30 } else { 1 };
            let mut observed = None;
            let result = bind_adapter::<Unavailable, _>(
                |received_program, received_context, window| {
                    assert_eq!(received_program.source_sha256, program.source_sha256);
                    assert_eq!(received_context.subject_id, context.subject_id);
                    assert!(window.remaining().unwrap() <= Duration::from_secs(maximum));
                    observed = Some(window);
                    Err(TargetError::Unavailable)
                },
                &program,
                &context,
                &authority,
                &io,
            );
            assert!(matches!(result, Err(code) if code == "target_unavailable"));
            assert!(observed.as_ref().unwrap().remaining().is_some());
            assert!(io.retire(Instant::now() + Duration::from_secs(1)));
            assert!(observed.unwrap().remaining().is_none());
            drop((held_input, held_output));
        }
    }
    #[test]
    fn expired_challenge_never_invokes_adapter_factory_or_revives_budget() {
        let (program, context) = adapter_inputs();
        let (mut io, held_input, held_output) = adapter_transport();
        let authority = adapter_authority(Instant::now() - Duration::from_secs(61));
        let mut invoked = false;
        let result = bind_adapter::<Unavailable, _>(
            |_, _, _| {
                invoked = true;
                Err(TargetError::Unavailable)
            },
            &program,
            &context,
            &authority,
            &io,
        );
        assert!(matches!(result, Err(code) if code == "invalid_authority"));
        assert!(!invoked);
        assert!(!io.accept_deadline(Instant::now() + Duration::from_secs(60)));
        assert!(io.retire(Instant::now() + Duration::from_secs(1)));
        drop((held_input, held_output));
    }
    #[test]
    fn fixture_factories_keep_two_arguments_and_recovery_has_no_execution_window() {
        fn files() -> [File; 3] {
            std::array::from_fn(|_| File::open(std::env::current_exe().unwrap()).unwrap())
        }
        let [input, output, receipt] = files();
        assert_eq!(
            serve_runtime::<Unavailable, _>(input, output, receipt, |_, _| Err(
                TargetError::Unavailable
            )),
            2
        );
        let [input, output, receipt] = files();
        assert_eq!(
            serve_runtime_with_recovery::<Unavailable, _, _>(
                input,
                output,
                receipt,
                |_, _| Err(TargetError::Unavailable),
                |_, _, _, _| Err(TargetError::Unavailable)
            ),
            2
        );
        let [input, output, receipt] = files();
        assert_eq!(
            serve_runtime_with_adapter::<Unavailable, _, _>(
                input,
                output,
                receipt,
                |_, _, window| {
                    let _ = window.remaining();
                    Err(TargetError::Unavailable)
                },
                |_, _, _, _| Err(TargetError::Unavailable)
            ),
            2
        );
        #[cfg(feature = "owned-fixture")]
        {
            let [input, output, receipt] = files();
            assert_eq!(
                serve_legacy_runtime::<Unavailable, _>(input, output, receipt, |_, _| Err(
                    TargetError::Unavailable
                )),
                2
            );
        }
    }
    fn bootstrap() -> Value {
        json!({"schema_version":1,"session_id":"a".repeat(32),"profile":"C:\\owned","release_id":"bbbbbbbb-bbbb-bbbb-bbbb-bbbbbbbbbbbb","worker_sha256":"c".repeat(64)})
    }
    fn operational() -> Decoder {
        let mut decoder = Decoder::default();
        decoder
            .decode(&serde_json::to_vec(&bootstrap()).unwrap())
            .unwrap();
        decoder.decode(&serde_json::to_vec(&json!({"schema_version":1,"session_id":"a".repeat(32),"status":"begin","challenge":"d".repeat(32)})).unwrap()).unwrap();
        decoder
    }
    fn recovery_bootstrap() -> Value {
        json!({"schema_version":2,"mode":"recover","session_id":"a".repeat(32),"profile":"C:\\owned"})
    }
    fn rain_world_policy() -> Value {
        json!({"protocol":1,"peerSha256":"1".repeat(64),"gameBuild":"22785462",
            "gameExeSha256":"2".repeat(64),"gameAssemblySha256":"3".repeat(64),
            "unityCoreSha256":"4".repeat(64),"unityFacadeSha256":"5".repeat(64),
            "bepInExSha256":"6".repeat(64),"runtimeDetourSha256":"7".repeat(64),
            "deploymentId":"8".repeat(64)})
    }
    #[test]
    fn configured_bootstrap_accepts_only_exact_policy_and_keeps_service_versions() {
        for (mut frame, service_version) in [(bootstrap(), 1), (recovery_bootstrap(), 2)] {
            frame["schema_version"] = json!(3);
            frame["rain_world"] = rain_world_policy();
            let mut decoder = Decoder::default();
            assert!(decoder.decode(&serde_json::to_vec(&frame).unwrap()).is_ok());
            let mut begin = json!({"schema_version":3,"session_id":"a".repeat(32),"status":"begin","challenge":"d".repeat(32)});
            assert!(
                decoder
                    .decode(&serde_json::to_vec(&begin).unwrap())
                    .is_err()
            );
            begin["schema_version"] = json!(service_version);
            assert!(decoder.decode(&serde_json::to_vec(&begin).unwrap()).is_ok());
        }
    }
    #[test]
    fn policy_cannot_be_smuggled_into_legacy_or_null_or_coerced() {
        for original in [bootstrap(), recovery_bootstrap()] {
            let mut legacy = original.clone();
            legacy["rain_world"] = rain_world_policy();
            assert!(
                Decoder::default()
                    .decode(&serde_json::to_vec(&legacy).unwrap())
                    .is_err()
            );
            let mut configured = original.clone();
            configured["schema_version"] = json!(3);
            assert!(
                Decoder::default()
                    .decode(&serde_json::to_vec(&configured).unwrap())
                    .is_err()
            );
            for invalid in [Value::Null, json!({}), json!({"protocol":1})] {
                configured["rain_world"] = invalid;
                assert!(
                    Decoder::default()
                        .decode(&serde_json::to_vec(&configured).unwrap())
                        .is_err()
                );
            }
            configured["rain_world"] = rain_world_policy();
            for field in ["pid", "authority", "fixture", "executable"] {
                let mut forged = configured.clone();
                forged["rain_world"][field] = json!(42);
                assert!(
                    Decoder::default()
                        .decode(&serde_json::to_vec(&forged).unwrap())
                        .is_err()
                );
            }
            for (field, invalid) in [
                ("protocol", json!(2)),
                ("gameBuild", json!(22785462)),
                ("gameBuild", json!("")),
                ("peerSha256", json!("A".repeat(64))),
                ("deploymentId", json!("0".repeat(63))),
            ] {
                let mut forged = configured.clone();
                forged["rain_world"][field] = invalid;
                assert!(
                    Decoder::default()
                        .decode(&serde_json::to_vec(&forged).unwrap())
                        .is_err()
                );
            }
            let bytes = serde_json::to_string(&configured).unwrap();
            let duplicate = bytes.replace("\"protocol\":1", "\"protocol\":1,\"protocol\":1");
            assert_ne!(bytes, duplicate);
            assert!(Decoder::default().decode(duplicate.as_bytes()).is_err());
        }
    }
    #[test]
    fn normal_factory_requires_policy_before_game_discovery() {
        let (program, context) = adapter_inputs();
        let (mut io, held_input, held_output) = adapter_transport();
        assert!(matches!(
            bind_rain_world(&program, &context, io.execution_window(), None),
            Err(TargetError::Unavailable)
        ));
        assert!(io.retire(Instant::now() + Duration::from_secs(1)));
        drop((held_input, held_output));
    }
    fn recovery_decoder() -> Decoder {
        let mut decoder = Decoder::default();
        decoder
            .decode(&serde_json::to_vec(&recovery_bootstrap()).unwrap())
            .unwrap();
        decoder.decode(&serde_json::to_vec(&json!({"schema_version":2,"session_id":"a".repeat(32),"status":"begin","challenge":"d".repeat(32)})).unwrap()).unwrap();
        decoder
    }
    #[test]
    fn recovery_wire_is_distinct_and_never_accepts_execution_commands() {
        let mut decoder = recovery_decoder();
        let close = json!({"op":"close","session_id":"a".repeat(32),"request_id":1});
        assert!(decoder.decode(&serde_json::to_vec(&close).unwrap()).is_ok());
        assert!(
            decoder
                .decode(&serde_json::to_vec(&close).unwrap())
                .is_err()
        );
        for op in ["challenge", "activate", "prepare", "commit", "renew"] {
            let command = json!({"op":op,"session_id":"a".repeat(32),"request_id":1});
            assert!(
                recovery_decoder()
                    .decode(&serde_json::to_vec(&command).unwrap())
                    .is_err()
            );
        }
        for field in [
            "release_id",
            "worker_sha256",
            "target",
            "context",
            "authority",
        ] {
            let mut forged = recovery_bootstrap();
            forged[field] = json!("b".repeat(32));
            assert!(
                Decoder::default()
                    .decode(&serde_json::to_vec(&forged).unwrap())
                    .is_err()
            );
        }
        let mut decoder = Decoder::default();
        decoder
            .decode(&serde_json::to_vec(&recovery_bootstrap()).unwrap())
            .unwrap();
        assert!(decoder.decode(&serde_json::to_vec(&json!({"schema_version":1,"session_id":"a".repeat(32),"status":"begin","challenge":"d".repeat(32)})).unwrap()).is_err());
    }
    #[test]
    fn recover_request_carries_only_the_original_program_and_correlation() {
        let source = "return {}";
        let program = json!({"abi":"tweakloom-lua54-v1","release_id":"b".repeat(32),
            "source":source,"source_sha256":format!("{:x}",Sha256::digest(source)),
            "document":{"schema_version":1,"controls":[],"bindings":[]}});
        let command =
            json!({"op":"recover","session_id":"a".repeat(32),"request_id":1,"program":program});
        let bytes = serde_json::to_vec(&command).unwrap();
        let mut decoder = recovery_decoder();
        assert!(decoder.decode(&bytes).is_ok());
        assert!(decoder.decode(&bytes).is_err());
        assert!(operational().decode(&bytes).is_err());
        for field in [
            "target",
            "context",
            "authority",
            "cleanup",
            "effects",
            "snapshot",
        ] {
            let mut forged = command.clone();
            forged[field] = json!({});
            assert!(
                recovery_decoder()
                    .decode(&serde_json::to_vec(&forged).unwrap())
                    .is_err()
            );
        }
        for id in [json!(0), json!(1.0), json!(9007199254740992_u64)] {
            let mut forged = command.clone();
            forged["request_id"] = id;
            assert!(
                recovery_decoder()
                    .decode(&serde_json::to_vec(&forged).unwrap())
                    .is_err()
            );
        }
    }
    #[test]
    fn bootstrap_is_exact_canonical_and_duplicate_sensitive() {
        let valid = serde_json::to_string(&bootstrap()).unwrap();
        assert!(Decoder::default().decode(valid.as_bytes()).is_ok());
        for invalid in [
            valid.replace("\"schema_version\":1", "\"schema_version\":1.0"),
            valid.replace(
                "\"schema_version\":1",
                "\"schema_version\":1,\"schema_version\":1",
            ),
            valid.replace("\"schema_version\":1", "\"schema_version\":1,\"pid\":42"),
            valid.replace(
                "bbbbbbbb-bbbb-bbbb-bbbb-bbbbbbbbbbbb",
                "BBBBBBBB-bbbb-bbbb-bbbb-bbbbbbbbbbbb",
            ),
            format!("\u{feff}{valid}"),
        ] {
            assert!(Decoder::default().decode(invalid.as_bytes()).is_err());
        }
    }
    #[test]
    fn operational_replay_foreign_session_extras_and_completion_assertions_fail() {
        let command = json!({"op":"challenge","session_id":"a".repeat(32),"request_id":1});
        let bytes = serde_json::to_vec(&command).unwrap();
        let mut decoder = operational();
        assert!(decoder.decode(&bytes).is_ok());
        assert!(decoder.decode(&bytes).is_err());
        for changed in [
            json!({"op":"challenge","session_id":"b".repeat(32),"request_id":1}),
            json!({"op":"close","session_id":"a".repeat(32),"request_id":1,"worker_closed":true}),
            json!({"op":"done","session_id":"a".repeat(32),"request_id":1}),
            json!({"op":"close","session_id":"a".repeat(32),"request_id":1.0}),
            json!({"op":"challenge","session_id":"a".repeat(32),"request_id":9007199254740992_u64}),
        ] {
            assert!(
                operational()
                    .decode(&serde_json::to_vec(&changed).unwrap())
                    .is_err()
            );
        }
    }
    #[test]
    fn runtime_commit_cannot_accept_effects_or_lua_snapshots() {
        let authority = json!({"challenge_id":1,"release_id":"b".repeat(32),"subject_id":"c".repeat(32),"deployment_id":"d".repeat(64),"revision":1,"grants":[],"valid_for_ms":1000});
        let base = json!({"op":"commit","session_id":"a".repeat(32),"request_id":2,"ticket_id":"e".repeat(64),"authority":authority});
        assert!(
            operational()
                .decode(&serde_json::to_vec(&base).unwrap())
                .is_ok()
        );
        for field in ["effects", "snapshot", "cleanup"] {
            let mut forged = base.clone();
            forged[field] = json!([]);
            assert!(
                operational()
                    .decode(&serde_json::to_vec(&forged).unwrap())
                    .is_err()
            );
        }
        let mut expired = base;
        expired["authority"]["valid_for_ms"] = json!(0);
        assert!(
            operational()
                .decode(&serde_json::to_vec(&expired).unwrap())
                .is_err()
        );
    }
}
