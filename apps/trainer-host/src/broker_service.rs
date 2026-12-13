//! Private bounded broker protocol. No Lua, process selector or token verifier.

use std::io::{self, BufRead, Write};
use std::{
    sync::{Arc, Mutex},
    time::{Duration, Instant},
};

use serde::Deserialize;
use serde_json::{Value, json};
use sha2::{Digest, Sha256};

use crate::{
    broker::{
        AuthoritySnapshot, Broker, BrokerError, CleanupReport, CleanupStatus, ExecutionFence,
        PreparedAction, SessionContext, Target, TargetIdentity,
    },
    model::{Action, Effect, Program},
};

const FRAME_LIMIT: usize = 256 * 1024;
const REPLY_LIMIT: usize = 192 * 1024;
const COMMAND_LIMIT: u64 = 10_000;
const MAX_INTEGER: u64 = (1_u64 << 53) - 1;

#[cfg(all(test, windows))]
#[path = "broker-service-durable-tests.rs"]
mod durable_tests;

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
pub(crate) struct WireContext {
    game_id: String,
    game_build: String,
    permitted_modes: Vec<String>,
    subject_id: String,
    deployment_id: String,
}
impl From<WireContext> for SessionContext {
    fn from(value: WireContext) -> Self {
        Self {
            game_id: value.game_id,
            game_build: value.game_build,
            permitted_modes: value.permitted_modes,
            subject_id: value.subject_id,
            deployment_id: value.deployment_id,
        }
    }
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
pub(crate) struct WireAuthority {
    challenge_id: u64,
    release_id: String,
    subject_id: String,
    deployment_id: String,
    revision: u64,
    grants: Vec<String>,
    valid_for_ms: u64,
}
impl WireAuthority {
    pub(crate) fn valid(&self) -> bool {
        (1..=MAX_INTEGER).contains(&self.challenge_id)
            && (1..=MAX_INTEGER).contains(&self.revision)
            && (1..=60000).contains(&self.valid_for_ms)
    }
    pub(crate) fn into_snapshot(
        self,
        challenge: (u64, Instant),
    ) -> Result<AuthoritySnapshot, BrokerError> {
        if !self.valid() || self.challenge_id != challenge.0 {
            return Err(BrokerError::InvalidAuthority);
        }
        Ok(AuthoritySnapshot {
            release_id: self.release_id,
            subject_id: self.subject_id,
            deployment_id: self.deployment_id,
            revision: self.revision,
            grants: self.grants,
            issued_at: challenge.1,
            valid_until: challenge
                .1
                .checked_add(Duration::from_millis(self.valid_for_ms))
                .ok_or(BrokerError::InvalidAuthority)?,
        })
    }
}

#[derive(Deserialize)]
#[serde(tag = "op", rename_all = "snake_case", deny_unknown_fields)]
pub(crate) enum Request {
    Init {
        request_id: u64,
        session_id: String,
        program: Program,
        context: WireContext,
    },
    Challenge {
        request_id: u64,
    },
    Prepare {
        request_id: u64,
        action: Action,
        authority: WireAuthority,
    },
    Commit {
        request_id: u64,
        ticket_id: String,
        effects: Vec<Effect>,
        authority: WireAuthority,
    },
    Restore {
        request_id: u64,
    },
    Shutdown {
        request_id: u64,
    },
}
impl Request {
    fn id(&self) -> u64 {
        match self {
            Self::Init { request_id, .. }
            | Self::Challenge { request_id }
            | Self::Prepare { request_id, .. }
            | Self::Commit { request_id, .. }
            | Self::Restore { request_id }
            | Self::Shutdown { request_id } => *request_id,
        }
    }
    fn valid(&self) -> bool {
        match self {
            Self::Init { session_id, .. } => hex(session_id, 32),
            Self::Prepare { authority, .. } => authority.valid(),
            Self::Commit {
                ticket_id,
                authority,
                ..
            } => hex(ticket_id, 64) && authority.valid(),
            _ => true,
        }
    }
}

fn hex(value: &str, length: usize) -> bool {
    value.len() == length
        && value
            .bytes()
            .all(|byte| byte.is_ascii_digit() || (b'a'..=b'f').contains(&byte))
}
fn error(id: Option<u64>, code: &str) -> Value {
    json!({"request_id":id,"status":"error","code":code})
}
fn domain(id: u64, failure: BrokerError) -> Value {
    error(Some(id), &failure.to_string())
}
fn confirmed(report: CleanupReport) -> bool {
    report.remaining == 0
        && matches!(
            report.status,
            CleanupStatus::Restored | CleanupStatus::TargetRetired
        )
}
fn cleanup_value(report: CleanupReport) -> Value {
    json!({"status":match report.status { CleanupStatus::Restored=>"restored",CleanupStatus::TargetRetired=>"target_retired",CleanupStatus::Incomplete=>"incomplete" },"remaining":report.remaining,"restored":report.restored,"conflicts":report.conflicts})
}

// Bound allocation before parsing and before accepting any incomplete line.
fn frame<R: BufRead>(input: &mut R) -> io::Result<Option<Vec<u8>>> {
    frame_while(input, || true)
}
fn frame_while<R: BufRead>(
    input: &mut R,
    allowed: impl Fn() -> bool,
) -> io::Result<Option<Vec<u8>>> {
    let mut bytes = vec![];
    loop {
        if !allowed() {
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
        let count = newline.map_or(available.len(), |index| index + 1);
        if bytes.len().saturating_add(count) > FRAME_LIMIT {
            return Err(io::ErrorKind::InvalidData.into());
        }
        bytes.extend_from_slice(&available[..count]);
        input.consume(count);
        if newline.is_some() {
            bytes.pop();
            return Ok(Some(bytes));
        }
    }
}
fn send<W: Write>(output: &mut W, reply: Value) -> io::Result<()> {
    let bytes = serde_json::to_vec(&reply)?;
    if bytes.len() + 1 > REPLY_LIMIT {
        return Err(io::ErrorKind::InvalidData.into());
    }
    output.write_all(&bytes)?;
    output.write_all(b"\n")?;
    output.flush()
}

pub(crate) struct Session<T: Target> {
    target: Option<T>,
    identity: TargetIdentity,
    broker: Option<Broker<T>>,
    session_id: String,
    serial: u64,
    pending: Option<(String, PreparedAction)>,
    challenge: Option<(u64, Instant)>,
    proof: bool,
    decoder: Arc<Mutex<Decoder>>,
    fence: ExecutionFence,
    last_cleanup: CleanupReport,
}
impl<T: Target> Session<T> {
    pub(crate) fn new(target: T, identity: TargetIdentity, fence: ExecutionFence) -> Self {
        Self {
            target: Some(target),
            identity,
            broker: None,
            session_id: String::new(),
            serial: 0,
            pending: None,
            challenge: None,
            proof: false,
            decoder: Arc::new(Mutex::new(Decoder::default())),
            fence,
            last_cleanup: empty_cleanup(),
        }
    }
    fn authority(&mut self, wire: WireAuthority) -> Result<AuthoritySnapshot, BrokerError> {
        let challenge = self.challenge.ok_or(BrokerError::InvalidAuthority)?;
        let snapshot = wire.into_snapshot(challenge)?;
        self.challenge = None;
        Ok(snapshot)
    }
    pub(crate) fn cleanup_until(&mut self, deadline: Instant) -> CleanupReport {
        self.pending = None;
        self.challenge = None;
        let report = self
            .broker
            .as_mut()
            .map_or(empty_cleanup(), |broker| broker.close_until(deadline));
        self.proof = confirmed(report);
        self.last_cleanup = report;
        report
    }
    pub(crate) fn initialize(
        &mut self,
        program: Program,
        context: SessionContext,
        session_id: String,
    ) -> Result<(), BrokerError> {
        if !hex(&session_id, 32) || self.broker.is_some() {
            return Err(BrokerError::InvalidState);
        }
        self.session_id = session_id;
        let target = self.target.take().ok_or(BrokerError::InvalidState)?;
        self.broker = Some(Broker::with_fence(
            program,
            context,
            self.identity.clone(),
            target,
            self.fence.clone(),
        )?);
        Ok(())
    }
    #[cfg(windows)]
    pub(crate) fn initialize_durable(
        &mut self,
        program: Program,
        context: SessionContext,
        authenticated: crate::storage_custody::windows::durable::AuthenticatedCheckpoint,
        journal: Box<dyn crate::broker::durable::Journal>,
        authority: &AuthoritySnapshot,
    ) -> Result<(), BrokerError> {
        if self.broker.is_some() {
            return Err(BrokerError::InvalidState);
        }
        let session_id = authenticated.checkpoint().binding.session_id.clone();
        let target = self.target.take().ok_or(BrokerError::InvalidState)?;
        let broker = Broker::with_durable(
            program,
            context,
            self.identity.clone(),
            target,
            self.fence.clone(),
            authenticated,
            journal,
        )?;
        // The real Broker owns the target and journal before Grant can run.
        // An uncertain activation leaves it available for independent cleanup.
        self.session_id = session_id;
        self.proof = false;
        self.broker = Some(broker);
        self.broker
            .as_mut()
            .ok_or(BrokerError::InvalidState)?
            .activate_durable_authorized(authority)
    }
    #[cfg(windows)]
    pub(crate) fn initialize_recovery(
        &mut self,
        program: Program,
        context: SessionContext,
        authenticated: crate::storage_custody::windows::durable::AuthenticatedCheckpoint,
        journal: Box<dyn crate::broker::durable::Journal>,
    ) -> Result<(), BrokerError> {
        self.fence.revoke();
        self.pending = None;
        self.challenge = None;
        if self.broker.is_some() {
            return Err(BrokerError::InvalidState);
        }
        let session_id = authenticated.checkpoint().binding.session_id.clone();
        let target = self.target.take().ok_or(BrokerError::InvalidState)?;
        let broker = Broker::recover_durable(
            program,
            context,
            self.identity.clone(),
            target,
            authenticated,
            journal,
        )?;
        self.session_id = session_id;
        self.proof = false;
        self.broker = Some(broker);
        Ok(())
    }
    #[cfg(windows)]
    pub(crate) fn durable_cleanup(&self) -> Option<&crate::broker::durable::BrokerCleanup> {
        self.broker.as_ref().and_then(Broker::durable_cleanup)
    }
    pub(crate) fn prepare_owned(
        &mut self,
        action: Action,
        authority: &AuthoritySnapshot,
    ) -> Result<PreparedAction, BrokerError> {
        self.broker
            .as_mut()
            .ok_or(BrokerError::InvalidState)?
            .prepare(action, authority)
    }
    pub(crate) fn commit_owned(
        &mut self,
        ticket: PreparedAction,
        effects: Vec<Effect>,
        authority: &AuthoritySnapshot,
    ) -> Result<(), BrokerError> {
        self.broker
            .as_mut()
            .ok_or(BrokerError::InvalidState)?
            .commit(ticket, effects, authority)
    }
    #[cfg(windows)]
    pub(crate) fn renew(&mut self, authority: &AuthoritySnapshot) -> Result<(), BrokerError> {
        self.broker
            .as_mut()
            .ok_or(BrokerError::InvalidState)?
            .renew(authority)
    }
    #[cfg(windows)]
    pub(crate) fn decoder(&self) -> Arc<Mutex<Decoder>> {
        Arc::clone(&self.decoder)
    }
    pub(crate) fn dispatch(&mut self, decoded: Decoded) -> io::Result<Reply> {
        match decoded {
            Decoded::Rejected(reply) => Ok(reply),
            Decoded::Request(request) => {
                let (value, shutdown) = self.dispatch_request(*request);
                Reply::new(value, shutdown.then_some(0))
            }
        }
    }
    fn dispatch_request(&mut self, request: Request) -> (Value, bool) {
        let id = request.id();
        let result = (|| -> Result<(Value, bool), BrokerError> {
            match request {
                Request::Init {
                    session_id,
                    program,
                    context,
                    ..
                } => {
                    self.initialize(program, context.into(), session_id)?;
                    Ok((
                        json!({"request_id":id,"status":"ready","identity":{"process_id":self.identity.process_id,"instance_id":self.identity.instance_id,"game_id":self.identity.game_id,"game_build":self.identity.game_build,"mode":self.identity.mode,"adapter_id":self.identity.adapter_id}}),
                        false,
                    ))
                }
                Request::Challenge { .. } => {
                    // Capture before writing the reply; receipt never renews TTL.
                    self.challenge = Some((id, Instant::now()));
                    Ok((
                        json!({"request_id":id,"status":"ok","challenge_id":id}),
                        false,
                    ))
                }
                Request::Prepare {
                    action, authority, ..
                } => {
                    let authority = self.authority(authority)?;
                    let ticket = self.prepare_owned(action, &authority)?;
                    let Some(serial) = self.serial.checked_add(1) else {
                        self.broker
                            .as_mut()
                            .ok_or(BrokerError::InvalidState)?
                            .cancel_pending();
                        return Err(BrokerError::InvalidState);
                    };
                    self.serial = serial;
                    let mut hash = Sha256::new();
                    hash.update(self.session_id.as_bytes());
                    hash.update(serial.to_be_bytes());
                    let token = format!("{:x}", hash.finalize());
                    let reply = json!({"request_id":id,"status":"ok","ticket_id":token,"snapshot":ticket.snapshot(),"grants":ticket.grants()});
                    self.pending = Some((token, ticket));
                    Ok((reply, false))
                }
                Request::Commit {
                    ticket_id,
                    effects,
                    authority,
                    ..
                } => {
                    let authority = self.authority(authority)?;
                    if !self
                        .pending
                        .as_ref()
                        .is_some_and(|(token, _)| token == &ticket_id)
                    {
                        return Err(BrokerError::InvalidState);
                    }
                    // Never consume a real PreparedAction for an unrelated token.
                    let (_, ticket) = self.pending.take().ok_or(BrokerError::InvalidState)?;
                    self.commit_owned(ticket, effects, &authority)?;
                    Ok((json!({"request_id":id,"status":"ok"}), false))
                }
                Request::Restore { .. } => {
                    let report = self.cleanup_until(Instant::now() + Duration::from_secs(3));
                    Ok((
                        json!({"request_id":id,"status":"ok","cleanup":cleanup_value(report)}),
                        false,
                    ))
                }
                Request::Shutdown { .. } => {
                    if !self.proof {
                        return Err(BrokerError::InvalidState);
                    }
                    Ok((json!({"request_id":id,"status":"ok"}), true))
                }
            }
        })();
        result.unwrap_or_else(|failure| (domain(id, failure), false))
    }
}

fn empty_cleanup() -> CleanupReport {
    CleanupReport {
        status: CleanupStatus::Restored,
        remaining: 0,
        restored: 0,
        conflicts: 0,
    }
}
pub(crate) struct Reply {
    pub(crate) bytes: Vec<u8>,
    pub(crate) terminal: Option<i32>,
}
impl Reply {
    fn new(value: Value, terminal: Option<i32>) -> io::Result<Self> {
        let mut bytes = serde_json::to_vec(&value)?;
        bytes.push(b'\n');
        if bytes.len() > REPLY_LIMIT {
            return Err(io::ErrorKind::InvalidData.into());
        }
        Ok(Self { bytes, terminal })
    }
    pub(crate) fn invalid_frame() -> Self {
        Self {
            bytes: b"{\"request_id\":null,\"status\":\"error\",\"code\":\"invalid_frame\"}\n"
                .to_vec(),
            terminal: Some(2),
        }
    }
}
pub(crate) enum Decoded {
    Request(Box<Request>),
    Rejected(Reply),
}
#[derive(Default)]
pub(crate) struct Decoder {
    previous: u64,
    count: u64,
    initialized: bool,
}
impl Decoder {
    pub(crate) fn decode(&mut self, bytes: &[u8]) -> io::Result<Decoded> {
        let request: Request = match serde_json::from_slice(bytes) {
            Ok(request) => request,
            Err(_) => return Ok(Decoded::Rejected(Reply::invalid_frame())),
        };
        let id = request.id();
        let correlation = (1..=MAX_INTEGER).contains(&id).then_some(id);
        self.count += 1;
        if correlation.is_none()
            || id <= self.previous
            || self.count > COMMAND_LIMIT
            || !request.valid()
            || (!self.initialized && !matches!(request, Request::Init { .. }))
            || (self.initialized && matches!(request, Request::Init { .. }))
        {
            return Ok(Decoded::Rejected(Reply::new(
                error(correlation, "invalid_request"),
                Some(2),
            )?));
        }
        self.previous = id;
        if matches!(request, Request::Init { .. }) {
            self.initialized = true;
        }
        Ok(Decoded::Request(Box::new(request)))
    }
}

enum End {
    Eof,
    Exit(i32),
}
fn run<T: Target, R: BufRead, W: Write>(
    session: &mut Session<T>,
    input: &mut R,
    output: &mut W,
) -> io::Result<End> {
    loop {
        let bytes = match frame(input) {
            Ok(Some(bytes)) => bytes,
            Ok(None) => return Ok(End::Eof),
            Err(_) => {
                send(output, error(None, "invalid_frame"))?;
                return Ok(End::Exit(2));
            }
        };
        let decoded = session
            .decoder
            .lock()
            .map_err(|_| io::ErrorKind::Other)?
            .decode(&bytes)?;
        let reply = session.dispatch(decoded)?;
        output.write_all(&reply.bytes)?;
        output.flush()?;
        if let Some(code) = reply.terminal {
            return Ok(End::Exit(code));
        }
    }
}

/// Serve one adapter-held target. Every normal/error return attempts independent
/// cleanup; only explicit restore replies are evidence for the native owner.
pub fn serve<T: Target, R: BufRead, W: Write>(
    target: T,
    identity: TargetIdentity,
    input: &mut R,
    output: &mut W,
) -> io::Result<i32> {
    let mut session = Session::new(target, identity, ExecutionFence::new());
    let result = run(&mut session, input, output);
    let report = session.cleanup_until(Instant::now() + Duration::from_secs(3));
    result.map(|end| match end {
        End::Eof => {
            if confirmed(report) {
                0
            } else {
                3
            }
        }
        End::Exit(status) => status,
    })
}

#[cfg(windows)]
#[path = "broker_transport.rs"]
mod transport;
#[cfg(windows)]
pub use transport::{serve_monitored, serve_monitored_with_fence};

#[cfg(windows)]
pub struct ServiceOutcome<T: Target> {
    pub exit_code: i32,
    pub cleanup: CleanupReport,
    pub io_closed: bool,
    session: Session<T>,
    transport: transport::Transport,
}
#[cfg(windows)]
impl<T: Target> ServiceOutcome<T> {
    /// Retry the actual retained journal; this never resumes execution or rewrites
    /// the historical transport result.
    pub fn retry_cleanup(&mut self, deadline: Instant) -> CleanupReport {
        self.session.fence.revoke();
        self.cleanup = self.session.cleanup_until(deadline);
        self.cleanup
    }
    /// A new observation of these same owned threads, not retroactive success.
    pub fn retry_io_close(&mut self) -> bool {
        self.transport
            .retire(Instant::now() + Duration::from_secs(3))
    }
}
#[cfg(windows)]
impl<T: Target> std::fmt::Debug for ServiceOutcome<T> {
    fn fmt(&self, output: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        output.write_str("ServiceOutcome { .. }")
    }
}
