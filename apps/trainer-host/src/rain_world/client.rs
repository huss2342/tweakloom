use super::{
    hex,
    windows::{self, Held, Pipe},
    wire::*,
};
use crate::{
    broker::{DurableTarget, Exchange, Target, TargetError, TargetIdentity, TargetState},
    durable_model::*,
    model::Scalar,
    runtime_owner::AdapterExecutionWindow,
};
use std::{
    io,
    sync::{
        Arc,
        atomic::{AtomicBool, Ordering},
        mpsc::{self, Receiver, RecvTimeoutError, SyncSender},
    },
    thread::{self, JoinHandle},
    time::{Duration, Instant},
};

#[derive(Clone)]
struct Execution {
    window: Option<AdapterExecutionWindow>,
    #[cfg(feature = "owned-fixture")]
    fixture_until: Option<Instant>,
}
impl Execution {
    fn remaining(&self) -> Option<Duration> {
        if let Some(window) = &self.window {
            return window.remaining();
        }
        #[cfg(feature = "owned-fixture")]
        if let Some(until) = self.fixture_until {
            return until
                .checked_duration_since(Instant::now())
                .filter(|n| !n.is_zero());
        }
        None
    }
}
struct Connection {
    pipe: Option<Pipe>,
    token: String,
    epoch: u64,
    sequence: u64,
    #[cfg(feature = "owned-fixture")]
    fixture_execution: bool,
    #[cfg(feature = "owned-fixture")]
    budget_diagnosed: bool,
}
impl Connection {
    #[cfg(feature = "owned-fixture")]
    fn diagnose_budget(&mut self, operation: Option<&Operation>, class: &str) {
        if !self.fixture_execution || self.budget_diagnosed {
            return;
        }
        let phase = match operation {
            Some(Operation::BudgetChallenge {}) => "challenge",
            Some(Operation::Budget { .. }) => "budget",
            None => "local",
            _ => return,
        };
        self.budget_diagnosed = true;
        eprintln!("tweakloom-peer-budget-terminal phase={phase} class={class}");
    }
    fn exchange(
        &mut self,
        op: &Operation,
        stop: &AtomicBool,
        limit: Option<Duration>,
    ) -> io::Result<Reply> {
        self.sequence = self
            .sequence
            .checked_add(1)
            .filter(|s| *s < u64::MAX - 256)
            .ok_or_else(windows::invalid)?;
        let until = Instant::now()
            + limit
                .unwrap_or(Duration::from_secs(3))
                .min(Duration::from_secs(3));
        let pipe = self.pipe.as_mut().ok_or_else(windows::invalid)?;
        pipe.write(
            &Request {
                protocol: 1,
                request_id: self.sequence,
                connection_token: &self.token,
                epoch: self.epoch,
                operation: op,
            },
            until,
            stop,
        )?;
        let response: Response = match pipe.read(until, stop) {
            Ok(value) => value,
            // An in-flight operation is never resent after a local deadline.
            // Drain only its exact response under a separate bounded attempt.
            Err(error)
                if error.kind() == io::ErrorKind::TimedOut && !stop.load(Ordering::SeqCst) =>
            {
                pipe.read(Instant::now() + Duration::from_secs(3), stop)?
            }
            Err(error) => return Err(error),
        };
        if response.protocol != 1
            || response.request_id != self.sequence
            || response.connection_token != self.token
            || response.epoch == 0
        {
            #[cfg(feature = "owned-fixture")]
            self.diagnose_budget(Some(op), "response-correlation");
            return Err(windows::invalid());
        }
        if !valid_epoch(self.epoch, response.epoch, op) {
            #[cfg(feature = "owned-fixture")]
            self.diagnose_budget(Some(op), "response-epoch");
            return Err(windows::invalid());
        }
        self.epoch = response.epoch;
        if matches!(response.reply, Reply::Error {}) {
            #[cfg(feature = "owned-fixture")]
            self.diagnose_budget(Some(op), "remote-error-reply");
            return Err(windows::invalid());
        }
        Ok(response.reply)
    }
    fn budget(&mut self, execution: &Execution, stop: &AtomicBool) -> io::Result<BudgetOutcome> {
        let result = budget_exchange(
            Instant::now(),
            || execution.remaining(),
            |operation, limit| {
                let result = self.exchange(operation, stop, limit);
                #[cfg(feature = "owned-fixture")]
                if result.is_err() {
                    self.diagnose_budget(Some(operation), "exchange-error");
                }
                result
            },
        );
        #[cfg(feature = "owned-fixture")]
        match &result {
            Ok(BudgetOutcome::Expired) => self.diagnose_budget(None, "local-expiry"),
            Err(_) => self.diagnose_budget(None, "budget-validation-error"),
            _ => {}
        }
        result
    }
}

#[derive(Debug, PartialEq, Eq)]
enum BudgetOutcome {
    Renewed(Instant),
    Expired,
}

fn budget_exchange(
    started: Instant,
    mut remaining: impl FnMut() -> Option<Duration>,
    mut exchange: impl FnMut(&Operation, Option<Duration>) -> io::Result<Reply>,
) -> io::Result<BudgetOutcome> {
    let Some(left) = remaining() else {
        return Ok(BudgetOutcome::Expired);
    };
    let Reply::BudgetChallenge { nonce } = exchange(&Operation::BudgetChallenge {}, Some(left))?
    else {
        return Err(windows::invalid());
    };
    if !hex(&nonce, 64) {
        return Err(windows::invalid());
    }
    let Some(left) = remaining() else {
        return Ok(BudgetOutcome::Expired);
    };
    let valid_for_ms = left.as_millis().min(5000) as u64;
    if valid_for_ms == 0 {
        return Ok(BudgetOutcome::Expired);
    }
    let Some(left) = remaining() else {
        return Ok(BudgetOutcome::Expired);
    };
    if !matches!(
        exchange(
            &Operation::Budget {
                nonce,
                valid_for_ms
            },
            Some(left)
        )?,
        Reply::Clean {}
    ) {
        return Err(windows::invalid());
    }
    // Schedule from before the challenge, so response/queue delay consumes
    // the same conservative lease instead of postponing the next renewal.
    Ok(BudgetOutcome::Renewed(started + renew_after(valid_for_ms)))
}

struct ConnectionState {
    next_budget: Instant,
    fault: bool,
}
impl ConnectionState {
    fn record_budget(&mut self, result: io::Result<BudgetOutcome>, closed: &AtomicBool) {
        match result {
            Ok(BudgetOutcome::Renewed(next)) => self.next_budget = next,
            Ok(BudgetOutcome::Expired) => closed.store(true, Ordering::SeqCst),
            Err(_) => self.fault = true,
        }
    }
    fn limit(
        &self,
        operation: &Operation,
        cleanup: bool,
        closed: &AtomicBool,
        remaining: impl FnOnce() -> Option<Duration>,
    ) -> Result<Option<Duration>, TargetError> {
        if self.fault {
            return Err(TargetError::Unavailable);
        }
        if !operation.executes() {
            return Ok(None);
        }
        if cleanup || closed.load(Ordering::SeqCst) {
            return Err(TargetError::Unavailable);
        }
        match remaining() {
            Some(left) => Ok(Some(left)),
            None => {
                closed.store(true, Ordering::SeqCst);
                Err(TargetError::Unavailable)
            }
        }
    }
}
fn renew_after(valid_for_ms: u64) -> Duration {
    Duration::from_millis((valid_for_ms / 3).clamp(1, 1000))
}
fn valid_epoch(current: u64, received: u64, operation: &Operation) -> bool {
    received == current
        || matches!(operation, Operation::Handoff { intent, .. }
        if intent.payload.from_epoch == current && current.checked_add(1) == Some(received))
}
struct Job {
    operation: Operation,
    reply: SyncSender<Result<Reply, TargetError>>,
}
fn serve(
    mut connection: Connection,
    held: Arc<Held>,
    execution: Execution,
    cleanup: bool,
    stop: Arc<AtomicBool>,
    closed: Arc<AtomicBool>,
    jobs: Receiver<Job>,
) {
    let mut state = ConnectionState {
        next_budget: Instant::now(),
        fault: false,
    };
    while !stop.load(Ordering::SeqCst) {
        if execution.remaining().is_none() {
            closed.store(true, Ordering::SeqCst);
        }
        if !cleanup
            && !closed.load(Ordering::SeqCst)
            && !state.fault
            && Instant::now() >= state.next_budget
        {
            state.record_budget(connection.budget(&execution, &stop), &closed);
        }
        match jobs.recv_timeout(Duration::from_millis(20)) {
            Ok(job) => {
                if matches!(
                    job.operation,
                    Operation::BeginCleanup { .. }
                        | Operation::Handoff { .. }
                        | Operation::ResolveOrCancelGrant { .. }
                ) {
                    closed.store(true, Ordering::SeqCst);
                }
                let result = if !state.fault && held.alive().unwrap_or(false) {
                    state
                        .limit(&job.operation, cleanup, &closed, || execution.remaining())
                        .and_then(|limit| {
                            connection
                                .exchange(&job.operation, &stop, limit)
                                .map_err(|_| {
                                    state.fault = true;
                                    TargetError::Unavailable
                                })
                        })
                } else {
                    Err(TargetError::Unavailable)
                };
                if result.as_ref().is_ok_and(Reply::terminal) {
                    connection.pipe.take();
                    let _ = job.reply.send(result);
                    return;
                }
                let _ = job.reply.send(result);
            }
            Err(RecvTimeoutError::Timeout) => {}
            Err(RecvTimeoutError::Disconnected) => return,
        }
    }
}

struct Pending {
    operation_key: Vec<u8>,
    reply: Receiver<Result<Reply, TargetError>>,
}
pub(super) struct PeerSpec<'a> {
    pub peer_hash: &'a str,
    pub deployment: &'a str,
    pub game: &'a str,
    pub build: &'a str,
    pub fixture: bool,
}
pub struct RainWorldTarget {
    held: Arc<Held>,
    identity: TargetIdentity,
    execution: Execution,
    cleanup: bool,
    sender: Option<SyncSender<Job>>,
    thread: Option<JoinHandle<()>>,
    stop: Arc<AtomicBool>,
    terminal: Option<Reply>,
    closed: Arc<AtomicBool>,
    pending: Option<Pending>,
}
impl RainWorldTarget {
    pub(super) fn connect(
        held: Held,
        spec: PeerSpec<'_>,
        window: Option<AdapterExecutionWindow>,
        expected_instance: Option<&str>,
    ) -> Result<Self, TargetError> {
        let PeerSpec {
            peer_hash,
            deployment,
            game,
            build,
            fixture,
        } = spec;
        #[cfg(not(feature = "owned-fixture"))]
        if fixture {
            return Err(TargetError::Unavailable);
        }
        if !hex(peer_hash, 64) || !hex(deployment, 64) {
            return Err(TargetError::Unavailable);
        }
        let cleanup = expected_instance.is_some();
        let execution = Execution {
            window,
            #[cfg(feature = "owned-fixture")]
            fixture_until: (fixture && !cleanup).then(|| Instant::now() + Duration::from_secs(5)),
        };
        let stop = Arc::new(AtomicBool::new(false));
        let held = Arc::new(held);
        let closed = Arc::new(AtomicBool::new(cleanup));
        let (connection, identity) = (|| -> io::Result<_> {
            let mut pipe = Pipe::connect(&held.pipe_name(fixture), &held)?;
            let until = Instant::now() + Duration::from_secs(3);
            let challenge: Challenge = pipe.read(until, &stop)?;
            if challenge.protocol != 1
                || !hex(&challenge.nonce, 64)
                || challenge.process != held.birth
            {
                return Err(windows::invalid());
            }
            let nonce = windows::random()?;
            pipe.write(
                &Hello {
                    protocol: 1,
                    nonce: &challenge.nonce,
                    client_nonce: &nonce,
                    role: if cleanup { "cleanup" } else { "execute" },
                    expected_instance,
                    peer_sha256: peer_hash,
                    deployment_id: deployment,
                },
                until,
                &stop,
            )?;
            let connected: Connected = pipe.read(until, &stop)?;
            let i = &connected.identity;
            if connected.protocol != 1
                || connected.status != "connected"
                || connected.client_nonce != nonce
                || connected.epoch == 0
                || !hex(&connected.connection_token, 64)
                || i.process_id != held.birth.pid
                || i.created != held.birth.created
                || !hex(&i.instance_id, 64)
                || expected_instance.is_some_and(|id| id != i.instance_id)
                || i.game_id != game
                || i.game_build != build
                || i.mode != "single-player-offline"
                || i.adapter_id != peer_hash
            {
                return Err(windows::invalid());
            }
            Ok((
                Connection {
                    pipe: Some(pipe),
                    token: connected.connection_token,
                    epoch: connected.epoch,
                    sequence: 0,
                    #[cfg(feature = "owned-fixture")]
                    fixture_execution: execution.window.is_none()
                        && execution.fixture_until.is_some(),
                    #[cfg(feature = "owned-fixture")]
                    budget_diagnosed: false,
                },
                i.target(),
            ))
        })()
        .map_err(|_| TargetError::Unavailable)?;
        let (sender, receiver) = mpsc::sync_channel(1);
        let (owner, budget, stopping, closure) = (
            held.clone(),
            execution.clone(),
            stop.clone(),
            closed.clone(),
        );
        let thread = thread::Builder::new()
            .name("rain-world-target-io".into())
            .spawn(move || {
                serve(
                    connection, owner, budget, cleanup, stopping, closure, receiver,
                )
            })
            .map_err(|_| TargetError::Unavailable)?;
        Ok(Self {
            held,
            identity,
            execution,
            cleanup,
            sender: Some(sender),
            thread: Some(thread),
            stop,
            terminal: None,
            closed,
            pending: None,
        })
    }
    pub fn identity(&self) -> &TargetIdentity {
        &self.identity
    }
    fn verify(&self, expected: &TargetIdentity) -> Result<(), TargetError> {
        if self.identity != *expected || !self.held.alive().map_err(|_| TargetError::Unavailable)? {
            return Err(TargetError::Unavailable);
        }
        Ok(())
    }
    fn join(&mut self) -> Result<(), TargetError> {
        let until = Instant::now() + Duration::from_secs(3);
        while self.thread.as_ref().is_some_and(|t| !t.is_finished()) {
            if Instant::now() >= until {
                return Err(TargetError::Unavailable);
            }
            thread::sleep(Duration::from_millis(2));
        }
        if let Some(thread) = self.thread.take() {
            thread.join().map_err(|_| TargetError::Unavailable)?;
        }
        self.sender.take();
        Ok(())
    }
    fn call(
        &mut self,
        expected: &TargetIdentity,
        operation: Operation,
    ) -> Result<Reply, TargetError> {
        self.verify(expected)?;
        let key = serde_json::to_vec(&operation).map_err(|_| TargetError::Unavailable)?;
        if let Some(Pending {
            operation_key: previous,
            reply: receiver,
        }) = self.pending.take()
        {
            match receiver.recv_timeout(Duration::from_millis(3200)) {
                Ok(result) => {
                    let reply = result?;
                    if reply.terminal() {
                        self.terminal = Some(reply.clone());
                        self.join()?;
                    }
                    if previous == key {
                        return Ok(reply);
                    }
                }
                Err(RecvTimeoutError::Timeout) => {
                    self.pending = Some(Pending {
                        operation_key: previous,
                        reply: receiver,
                    });
                    return Err(TargetError::Unavailable);
                }
                Err(RecvTimeoutError::Disconnected) => return Err(TargetError::Unavailable),
            }
        }
        if self.terminal.is_some() {
            self.join()?;
        }
        if let Some(terminal) = &self.terminal {
            let reply = match (terminal, &operation) {
                (
                    Reply::Release { receipt }
                    | Reply::ReleaseQuery {
                        receipt: Some(receipt),
                    },
                    Operation::QueryRelease { intent, .. },
                ) => {
                    receipt
                        .validate_for(intent)
                        .map_err(|_| TargetError::Unavailable)?;
                    Reply::ReleaseQuery {
                        receipt: Some(receipt.clone()),
                    }
                }
                (
                    Reply::Release { receipt }
                    | Reply::ReleaseQuery {
                        receipt: Some(receipt),
                    },
                    Operation::Release { intent, .. },
                ) => {
                    receipt
                        .validate_for(intent)
                        .map_err(|_| TargetError::Unavailable)?;
                    Reply::Release {
                        receipt: receipt.clone(),
                    }
                }
                (Reply::Grant { receipt }, Operation::ResolveOrCancelGrant { intent }) => {
                    receipt
                        .validate_for(intent)
                        .map_err(|_| TargetError::Unavailable)?;
                    Reply::Grant {
                        receipt: receipt.clone(),
                    }
                }
                _ => return Err(TargetError::Unavailable),
            };
            return Ok(reply);
        }
        let (sender, receiver) = mpsc::sync_channel(1);
        self.sender
            .as_ref()
            .ok_or(TargetError::Unavailable)?
            .try_send(Job {
                operation,
                reply: sender,
            })
            .map_err(|_| TargetError::Unavailable)?;
        let reply = match receiver.recv_timeout(Duration::from_millis(3200)) {
            Ok(reply) => reply?,
            Err(RecvTimeoutError::Timeout) => {
                self.pending = Some(Pending {
                    operation_key: key,
                    reply: receiver,
                });
                return Err(TargetError::Unavailable);
            }
            Err(RecvTimeoutError::Disconnected) => return Err(TargetError::Unavailable),
        };
        if reply.terminal() {
            self.terminal = Some(reply.clone());
            self.join()?;
        }
        Ok(reply)
    }
}
impl Drop for RainWorldTarget {
    fn drop(&mut self) {
        self.stop.store(true, Ordering::SeqCst);
        self.sender.take();
        let _ = self.join();
    }
}
impl Target for RainWorldTarget {
    fn durable(&mut self) -> Option<&mut dyn DurableTarget> {
        Some(self)
    }
    fn state(&mut self, expected: &TargetIdentity) -> Result<TargetState, TargetError> {
        if self.identity != *expected {
            return Ok(TargetState::Changed);
        }
        if !self.held.alive().map_err(|_| TargetError::Unavailable)? {
            self.stop.store(true, Ordering::SeqCst);
            self.join()?;
            return Ok(TargetState::Retired);
        }
        if self.terminal.is_some() {
            return Ok(TargetState::Bound);
        }
        let Reply::State {
            mode_supported,
            cleanup,
        } = self.call(expected, Operation::State {})?
        else {
            return Err(TargetError::Unavailable);
        };
        if self.cleanup
            || self.closed.load(Ordering::SeqCst)
            || self.execution.remaining().is_none()
        {
            return Ok(TargetState::Bound);
        }
        Ok(if mode_supported && !cleanup {
            TargetState::Bound
        } else {
            TargetState::Changed
        })
    }
    fn read(&mut self, _: &TargetIdentity, _: &str) -> Result<Scalar, TargetError> {
        Err(TargetError::Unavailable)
    }
    fn compare_exchange(
        &mut self,
        _: &TargetIdentity,
        _: &str,
        _: &Scalar,
        _: &Scalar,
    ) -> Result<Exchange, TargetError> {
        Err(TargetError::Unavailable)
    }
}
impl DurableTarget for RainWorldTarget {
    fn birth(&mut self, expected: &TargetIdentity) -> Result<ProcessIdentity, TargetError> {
        self.verify(expected)?;
        Ok(self.held.birth.clone())
    }
    fn reserve(
        &mut self,
        e: &TargetIdentity,
        session_id: &str,
        owner: &ProcessIdentity,
        schemas: &[BindingSchema],
    ) -> Result<GrantIntent, TargetError> {
        if *owner != windows::current_birth().map_err(|_| TargetError::Unavailable)? {
            return Err(TargetError::Unavailable);
        }
        let Reply::Reserved { intent } = self.call(
            e,
            Operation::Reserve {
                session_id: session_id.into(),
                owner: owner.clone(),
                schemas: schemas.to_vec(),
            },
        )?
        else {
            return Err(TargetError::Unavailable);
        };
        intent.validate().map_err(|_| TargetError::Unavailable)?;
        let mut got = intent.payload.bindings.clone();
        got.sort();
        let mut want: Vec<_> = schemas.iter().map(|s| s.id.clone()).collect();
        want.sort();
        if intent.payload.binding.session_id != session_id
            || intent.payload.binding.target_instance != e.instance_id
            || intent.payload.owner != *owner
            || got != want
            || intent.payload.schemas_sha256
                != schemas_sha256(schemas).map_err(|_| TargetError::Unavailable)?
        {
            return Err(TargetError::Unavailable);
        }
        Ok(intent)
    }
    fn grant(&mut self, e: &TargetIdentity, i: &GrantIntent) -> Result<GrantReceipt, TargetError> {
        i.validate().map_err(|_| TargetError::Unavailable)?;
        let Reply::Grant { receipt } = self.call(e, Operation::Grant { intent: i.clone() })? else {
            return Err(TargetError::Unavailable);
        };
        receipt
            .validate_for(i)
            .map_err(|_| TargetError::Unavailable)?;
        Ok(receipt)
    }
    fn resolve_or_cancel_grant(
        &mut self,
        e: &TargetIdentity,
        i: &GrantIntent,
    ) -> Result<GrantReceipt, TargetError> {
        i.validate().map_err(|_| TargetError::Unavailable)?;
        let Reply::Grant { receipt } =
            self.call(e, Operation::ResolveOrCancelGrant { intent: i.clone() })?
        else {
            return Err(TargetError::Unavailable);
        };
        receipt
            .validate_for(i)
            .map_err(|_| TargetError::Unavailable)?;
        Ok(receipt)
    }
    fn observe(
        &mut self,
        e: &TargetIdentity,
        s: &SessionBinding,
        id: &str,
    ) -> Result<Observation, TargetError> {
        let Reply::Observation { value } = self.call(
            e,
            Operation::Observe {
                session: s.clone(),
                binding: id.into(),
            },
        )?
        else {
            return Err(TargetError::Unavailable);
        };
        value.validate().map_err(|_| TargetError::Unavailable)?;
        if value.binding != id {
            return Err(TargetError::Unavailable);
        }
        Ok(value)
    }
    fn apply(
        &mut self,
        e: &TargetIdentity,
        s: &SessionBinding,
        i: &MutationIntent,
    ) -> Result<MutationReceipt, TargetError> {
        i.validate().map_err(|_| TargetError::Unavailable)?;
        let Reply::Mutation { receipt } = self.call(
            e,
            Operation::Apply {
                session: s.clone(),
                intent: i.clone(),
            },
        )?
        else {
            return Err(TargetError::Unavailable);
        };
        receipt
            .validate_for(i)
            .map_err(|_| TargetError::Unavailable)?;
        Ok(receipt)
    }
    fn resolve_or_cancel(
        &mut self,
        e: &TargetIdentity,
        s: &SessionBinding,
        i: &MutationIntent,
    ) -> Result<MutationReceipt, TargetError> {
        i.validate().map_err(|_| TargetError::Unavailable)?;
        let Reply::Mutation { receipt } = self.call(
            e,
            Operation::ResolveOrCancel {
                session: s.clone(),
                intent: i.clone(),
            },
        )?
        else {
            return Err(TargetError::Unavailable);
        };
        receipt
            .validate_for(i)
            .map_err(|_| TargetError::Unavailable)?;
        Ok(receipt)
    }
    fn begin_cleanup(&mut self, e: &TargetIdentity, s: &SessionBinding) -> Result<(), TargetError> {
        if !matches!(
            self.call(e, Operation::BeginCleanup { session: s.clone() })?,
            Reply::Clean {}
        ) {
            return Err(TargetError::Unavailable);
        }
        Ok(())
    }
    fn restore(
        &mut self,
        e: &TargetIdentity,
        s: &SessionBinding,
        i: &MutationIntent,
    ) -> Result<MutationReceipt, TargetError> {
        i.validate().map_err(|_| TargetError::Unavailable)?;
        let Reply::Mutation { receipt } = self.call(
            e,
            Operation::Restore {
                session: s.clone(),
                intent: i.clone(),
            },
        )?
        else {
            return Err(TargetError::Unavailable);
        };
        receipt
            .validate_for(i)
            .map_err(|_| TargetError::Unavailable)?;
        Ok(receipt)
    }
    fn inventory(
        &mut self,
        e: &TargetIdentity,
        s: &SessionBinding,
    ) -> Result<Inventory, TargetError> {
        let Reply::Inventory { value } =
            self.call(e, Operation::Inventory { session: s.clone() })?
        else {
            return Err(TargetError::Unavailable);
        };
        value.validate().map_err(|_| TargetError::Unavailable)?;
        if value.session_id != s.session_id || value.target_instance != e.instance_id {
            return Err(TargetError::Unavailable);
        }
        Ok(value)
    }
    fn handoff(
        &mut self,
        e: &TargetIdentity,
        s: &SessionBinding,
        i: &HandoffIntent,
    ) -> Result<HandoffReceipt, TargetError> {
        i.validate().map_err(|_| TargetError::Unavailable)?;
        let Reply::Handoff { receipt } = self.call(
            e,
            Operation::Handoff {
                session: s.clone(),
                intent: i.clone(),
            },
        )?
        else {
            return Err(TargetError::Unavailable);
        };
        receipt
            .validate_for(i)
            .map_err(|_| TargetError::Unavailable)?;
        Ok(receipt)
    }
    fn query_handoff(
        &mut self,
        e: &TargetIdentity,
        s: &SessionBinding,
        i: &HandoffIntent,
    ) -> Result<Option<HandoffReceipt>, TargetError> {
        i.validate().map_err(|_| TargetError::Unavailable)?;
        let Reply::HandoffQuery { receipt } = self.call(
            e,
            Operation::QueryHandoff {
                session: s.clone(),
                intent: i.clone(),
            },
        )?
        else {
            return Err(TargetError::Unavailable);
        };
        if let Some(r) = &receipt {
            r.validate_for(i).map_err(|_| TargetError::Unavailable)?;
        }
        Ok(receipt)
    }
    fn release(
        &mut self,
        e: &TargetIdentity,
        s: &SessionBinding,
        i: &ReleaseIntent,
    ) -> Result<ReleaseReceipt, TargetError> {
        i.validate().map_err(|_| TargetError::Unavailable)?;
        let Reply::Release { receipt } = self.call(
            e,
            Operation::Release {
                session: s.clone(),
                intent: i.clone(),
            },
        )?
        else {
            return Err(TargetError::Unavailable);
        };
        receipt
            .validate_for(i)
            .map_err(|_| TargetError::Unavailable)?;
        Ok(receipt)
    }
    fn query_release(
        &mut self,
        e: &TargetIdentity,
        s: &SessionBinding,
        i: &ReleaseIntent,
    ) -> Result<Option<ReleaseReceipt>, TargetError> {
        i.validate().map_err(|_| TargetError::Unavailable)?;
        let Reply::ReleaseQuery { receipt } = self.call(
            e,
            Operation::QueryRelease {
                session: s.clone(),
                intent: i.clone(),
            },
        )?
        else {
            return Err(TargetError::Unavailable);
        };
        if let Some(r) = &receipt {
            r.validate_for(i).map_err(|_| TargetError::Unavailable)?;
        }
        Ok(receipt)
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn session() -> SessionBinding {
        SessionBinding {
            session_id: "a".repeat(32),
            target_instance: "b".repeat(64),
            capability: "c".repeat(64),
        }
    }
    fn challenge() -> Reply {
        Reply::BudgetChallenge {
            nonce: "a".repeat(64),
        }
    }
    fn state() -> ConnectionState {
        ConnectionState {
            next_budget: Instant::now(),
            fault: false,
        }
    }
    fn local_expiry(samples: &[Option<Duration>], replies: Vec<Reply>, expected: &[&str]) {
        let mut samples = samples.iter().copied();
        let mut replies = replies.into_iter();
        let mut calls = Vec::new();
        // One transport closure remains in use through expiry and cleanup.
        let mut exchange = |operation: &Operation, limit: Option<Duration>| {
            calls.push(match operation {
                Operation::BudgetChallenge {} => {
                    assert!(limit.is_some());
                    "challenge"
                }
                Operation::Budget { .. } => "budget",
                Operation::BeginCleanup { .. } => {
                    assert!(limit.is_none());
                    "cleanup"
                }
                _ => panic!("unexpected test exchange"),
            });
            Ok(replies.next().expect("unexpected test exchange"))
        };
        let outcome = budget_exchange(
            Instant::now(),
            || samples.next().expect("unexpected authority sample"),
            &mut exchange,
        );
        assert!(matches!(outcome, Ok(BudgetOutcome::Expired)), "{outcome:?}");
        let closed = AtomicBool::new(false);
        let mut state = state();
        state.record_budget(outcome, &closed);
        assert!(closed.load(Ordering::SeqCst));
        assert!(!state.fault);
        let cleanup = Operation::BeginCleanup { session: session() };
        let limit = state
            .limit(&cleanup, false, &closed, || {
                panic!("cleanup needs no authority")
            })
            .unwrap();
        assert!(matches!(exchange(&cleanup, limit), Ok(Reply::Clean {})));
        let executing = Operation::Reserve {
            session_id: "d".repeat(32),
            owner: ProcessIdentity {
                pid: 42,
                created: 1,
            },
            schemas: Vec::new(),
        };
        assert!(
            state
                .limit(&executing, false, &closed, || Some(Duration::from_secs(5)))
                .is_err()
        );
        assert_eq!(calls, expected);
    }
    #[test]
    fn local_expiry_before_challenge_preserves_cleanup() {
        local_expiry(&[None], vec![Reply::Clean {}], &["cleanup"]);
    }
    #[test]
    fn local_expiry_after_consumed_challenge_preserves_cleanup() {
        local_expiry(
            &[Some(Duration::from_secs(1)), None],
            vec![challenge(), Reply::Clean {}],
            &["challenge", "cleanup"],
        );
    }
    #[test]
    fn local_expiry_submillisecond_budget_preserves_cleanup() {
        local_expiry(
            &[
                Some(Duration::from_secs(1)),
                Some(Duration::from_micros(999)),
            ],
            vec![challenge(), Reply::Clean {}],
            &["challenge", "cleanup"],
        );
    }
    #[test]
    fn local_expiry_before_budget_send_never_uses_default_transport_limit() {
        local_expiry(
            &[
                Some(Duration::from_secs(1)),
                Some(Duration::from_secs(1)),
                None,
            ],
            vec![challenge(), Reply::Clean {}],
            &["challenge", "cleanup"],
        );
    }
    #[test]
    fn local_expiry_executing_limit_closes_without_transport_default() {
        let state = state();
        let closed = AtomicBool::new(false);
        let operation = Operation::Reserve {
            session_id: "d".repeat(32),
            owner: ProcessIdentity {
                pid: 42,
                created: 1,
            },
            schemas: Vec::new(),
        };
        assert!(state.limit(&operation, false, &closed, || None).is_err());
        assert!(closed.load(Ordering::SeqCst));
    }
    #[test]
    fn local_expiry_simultaneous_exchange_error_keeps_fault_sticky() {
        use std::cell::Cell;
        for failed_exchange in [0, 1] {
            let live = Cell::new(true);
            let mut exchanges = 0;
            let outcome = budget_exchange(
                Instant::now(),
                || live.get().then_some(Duration::from_secs(1)),
                |_, _| {
                    let current = exchanges;
                    exchanges += 1;
                    if current == failed_exchange {
                        live.set(false);
                        Err(io::ErrorKind::TimedOut.into())
                    } else {
                        Ok(challenge())
                    }
                },
            );
            assert!(!live.get());
            assert_eq!(
                outcome.as_ref().unwrap_err().kind(),
                io::ErrorKind::TimedOut
            );
            let mut state = state();
            let closed = AtomicBool::new(false);
            state.record_budget(outcome, &closed);
            state.record_budget(Ok(BudgetOutcome::Expired), &closed);
            assert!(state.fault);
            assert!(
                state
                    .limit(
                        &Operation::BeginCleanup { session: session() },
                        false,
                        &closed,
                        || None,
                    )
                    .is_err()
            );
        }
    }
    #[test]
    fn local_expiry_never_hides_invalid_challenge_reply() {
        use std::cell::Cell;
        for reply in [
            Reply::Error {},
            Reply::Clean {},
            Reply::BudgetChallenge {
                nonce: "bad".into(),
            },
        ] {
            let live = Cell::new(true);
            let mut reply = Some(reply);
            let outcome = budget_exchange(
                Instant::now(),
                || live.get().then_some(Duration::from_secs(1)),
                |_, _| {
                    live.set(false);
                    Ok(reply.take().unwrap())
                },
            );
            assert!(outcome.is_err(), "{outcome:?}");
        }
    }
    #[test]
    fn local_expiry_never_hides_budget_error_reply() {
        use std::cell::Cell;
        let live = Cell::new(true);
        let outcome = budget_exchange(
            Instant::now(),
            || live.get().then_some(Duration::from_secs(1)),
            |operation, _| match operation {
                Operation::BudgetChallenge {} => Ok(challenge()),
                Operation::Budget { .. } => {
                    live.set(false);
                    Ok(Reply::Error {})
                }
                _ => unreachable!(),
            },
        );
        assert!(!live.get());
        assert!(outcome.is_err(), "{outcome:?}");
    }
    #[test]
    fn renewal_accounts_for_clipped_subsecond_leases() {
        assert_eq!(renew_after(5000), Duration::from_secs(1));
        assert_eq!(renew_after(300), Duration::from_millis(100));
        assert!(renew_after(50) < Duration::from_millis(50));
    }
    #[test]
    fn historical_handoff_never_regresses_current_transport_epoch() {
        let session = SessionBinding {
            session_id: "a".repeat(32),
            target_instance: "b".repeat(64),
            capability: "c".repeat(64),
        };
        let intent = HandoffIntent::new(HandoffPayload {
            session_id: session.session_id.clone(),
            target_instance: session.target_instance.clone(),
            sequence: 1,
            from_epoch: 1,
            new_owner: ProcessIdentity {
                pid: 42,
                created: u64::MAX - 15,
            },
            nonce: "d".repeat(64),
        })
        .unwrap();
        let operation = Operation::Handoff { session, intent };
        assert!(valid_epoch(1, 2, &operation));
        assert!(valid_epoch(3, 3, &operation));
        assert!(!valid_epoch(3, 2, &operation));
        assert!(!valid_epoch(3, 4, &operation));
        assert!(!valid_epoch(3, 4, &Operation::State {}));
    }
}
