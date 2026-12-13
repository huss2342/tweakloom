//! Execution cancellation and cleanup dispatch budgets preserve real obligations.
use std::{
    cell::RefCell,
    collections::BTreeMap,
    rc::Rc,
    thread,
    time::{Duration, Instant},
};

use serde_json::json;
use sha2::{Digest, Sha256};
use tweakloom_trainer_host::{
    broker::{
        AuthoritySnapshot, Broker, BrokerError, CleanupStatus, Exchange, ExecutionFence,
        SessionContext, Target, TargetError, TargetIdentity, TargetState,
    },
    model::{Action, Effect, Program, Scalar},
};

#[derive(Clone, Copy, Debug, Eq, PartialEq)]
enum Operation {
    State,
    Read,
    Cas,
}

#[derive(Clone, Copy)]
enum CasResult {
    Applied,
    Ambiguous,
    Conflict,
}

struct Memory {
    values: BTreeMap<String, bool>,
    calls: Vec<Operation>,
    writes: Vec<String>,
    revoke_on: Option<(Operation, usize)>,
    expire_on: Option<(Operation, usize, Instant)>,
    cas_result: CasResult,
    state: TargetState,
}

struct OwnedTarget {
    memory: Rc<RefCell<Memory>>,
    fence: ExecutionFence,
}

impl OwnedTarget {
    fn observe(&mut self, operation: Operation) {
        let mut memory = self.memory.borrow_mut();
        memory.calls.push(operation);
        let count = memory
            .calls
            .iter()
            .filter(|item| **item == operation)
            .count();
        if memory.revoke_on == Some((operation, count)) {
            self.fence.revoke();
        }
        if let Some((selected, occurrence, deadline)) = memory.expire_on
            && selected == operation
            && occurrence == count
        {
            thread::sleep(
                deadline.saturating_duration_since(Instant::now()) + Duration::from_millis(1),
            );
        }
    }
}

impl Target for OwnedTarget {
    fn state(&mut self, _: &TargetIdentity) -> Result<TargetState, TargetError> {
        self.observe(Operation::State);
        Ok(self.memory.borrow().state)
    }

    fn read(&mut self, _: &TargetIdentity, binding: &str) -> Result<Scalar, TargetError> {
        self.observe(Operation::Read);
        self.memory
            .borrow()
            .values
            .get(binding)
            .copied()
            .map(Scalar::Bool)
            .ok_or(TargetError::Unavailable)
    }

    fn compare_exchange(
        &mut self,
        _: &TargetIdentity,
        binding: &str,
        old: &Scalar,
        new: &Scalar,
    ) -> Result<Exchange, TargetError> {
        let (Scalar::Bool(old), Scalar::Bool(new)) = (old, new) else {
            return Err(TargetError::Unavailable);
        };
        let result = {
            let mut memory = self.memory.borrow_mut();
            if memory.values.get(binding) != Some(old)
                || matches!(memory.cas_result, CasResult::Conflict)
            {
                Ok(Exchange::Conflict)
            } else {
                memory.values.insert(binding.into(), *new);
                memory.writes.push(binding.into());
                if matches!(memory.cas_result, CasResult::Ambiguous) {
                    Err(TargetError::Unavailable)
                } else {
                    Ok(Exchange::Applied)
                }
            }
        };
        // This boundary is after the actual in-memory write, before its return.
        self.observe(Operation::Cas);
        result
    }
}

fn fixture() -> (Broker<OwnedTarget>, Rc<RefCell<Memory>>, ExecutionFence) {
    let source = "return {on_start=function() return {} end}";
    let program: Program = serde_json::from_value(json!({
        "abi":"tweakloom-lua54-v1", "release_id":"a".repeat(32),
        "source_sha256":format!("{:x}", Sha256::digest(source.as_bytes())),
        "source":source,
        "document":{"schema_version":1,
            "controls":[{"id":"enabled","label":"Enabled","description":"",
                "required_benefits":[],"bindings":["first","second"],
                "value":{"kind":"toggle","default":false}}],
            "bindings":[
                {"id":"first","value":{"kind":"toggle","default":false}},
                {"id":"second","value":{"kind":"toggle","default":false}}
            ]}
    }))
    .unwrap();
    let context = SessionContext {
        game_id: "fixture-game".into(),
        game_build: "fixture-build".into(),
        permitted_modes: vec!["offline".into()],
        subject_id: "b".repeat(32),
        deployment_id: "c".repeat(64),
    };
    let identity = TargetIdentity {
        process_id: 42,
        instance_id: "d".repeat(64),
        game_id: context.game_id.clone(),
        game_build: context.game_build.clone(),
        mode: "offline".into(),
        adapter_id: "owned-fixture".into(),
    };
    let memory = Rc::new(RefCell::new(Memory {
        values: BTreeMap::from([("first".into(), false), ("second".into(), false)]),
        calls: vec![],
        writes: vec![],
        revoke_on: None,
        expire_on: None,
        cas_result: CasResult::Applied,
        state: TargetState::Bound,
    }));
    let fence = ExecutionFence::new();
    let target = OwnedTarget {
        memory: memory.clone(),
        fence: fence.clone(),
    };
    let broker = Broker::with_fence(program, context, identity, target, fence.clone()).unwrap();
    (broker, memory, fence)
}

fn authority() -> AuthoritySnapshot {
    let now = Instant::now();
    AuthoritySnapshot {
        release_id: "a".repeat(32),
        subject_id: "b".repeat(32),
        deployment_id: "c".repeat(64),
        revision: 1,
        grants: vec![],
        issued_at: now,
        valid_until: now + Duration::from_secs(30),
    }
}

fn effects() -> Vec<Effect> {
    ["first", "second"]
        .into_iter()
        .map(|binding| Effect {
            binding: binding.into(),
            value: Scalar::Bool(true),
        })
        .collect()
}

fn apply(broker: &mut Broker<OwnedTarget>) {
    let auth = authority();
    let ticket = broker.prepare(Action::Start, &auth).unwrap();
    broker.commit(ticket, effects(), &auth).unwrap();
}

fn expiry(memory: &Rc<RefCell<Memory>>, operation: Operation, occurrence: usize) -> Instant {
    let deadline = Instant::now() + Duration::from_millis(20);
    let mut state = memory.borrow_mut();
    state.calls.clear();
    state.expire_on = Some((operation, occurrence, deadline));
    deadline
}

#[test]
fn shared_fence_is_monotonic_thread_safe_and_redacted() {
    let fence = ExecutionFence::new();
    assert!(!fence.is_revoked());
    let other = fence.clone();
    thread::spawn(move || other.revoke()).join().unwrap();
    assert!(fence.is_revoked());
    fence.revoke();
    assert!(fence.clone().is_revoked());
    assert_eq!(format!("{fence:?}"), "ExecutionFence { .. }");
}

#[test]
fn revoked_prepare_and_prepared_commit_dispatch_no_adapter_io() {
    let (mut broker, memory, fence) = fixture();
    fence.revoke();
    assert_eq!(
        broker.prepare(Action::Start, &authority()).unwrap_err(),
        BrokerError::InvalidState
    );
    assert!(memory.borrow().calls.is_empty());

    let (mut broker, memory, fence) = fixture();
    let auth = authority();
    let ticket = broker.prepare(Action::Start, &auth).unwrap();
    memory.borrow_mut().calls.clear();
    fence.revoke();
    assert_eq!(
        broker.commit(ticket, effects(), &auth),
        Err(BrokerError::InvalidState)
    );
    assert!(memory.borrow().calls.is_empty());
    assert_eq!(broker.close().remaining, 0);
    assert!(memory.borrow().calls.is_empty());
}

#[test]
fn revocation_during_execution_state_or_read_stops_snapshot_io() {
    for operation in [Operation::State, Operation::Read] {
        let (mut broker, memory, _) = fixture();
        memory.borrow_mut().revoke_on = Some((operation, 1));
        assert_eq!(
            broker.prepare(Action::Start, &authority()).unwrap_err(),
            BrokerError::InvalidState
        );
        let calls = &memory.borrow().calls;
        assert_eq!(calls.iter().filter(|item| **item == operation).count(), 1);
        assert_eq!(calls.last(), Some(&operation));
        assert!(memory.borrow().writes.is_empty());
    }
}

#[test]
fn revocation_during_first_applied_cas_prevents_second_and_preserves_restoration() {
    let (mut broker, memory, fence) = fixture();
    let auth = authority();
    let ticket = broker.prepare(Action::Start, &auth).unwrap();
    memory.borrow_mut().revoke_on = Some((Operation::Cas, 1));
    assert_eq!(
        broker.commit(ticket, effects(), &auth),
        Err(BrokerError::InvalidState)
    );
    assert!(fence.is_revoked());
    assert_eq!(memory.borrow().writes, ["first"]);
    assert!(!memory.borrow().values["second"]);
    let report = broker.close();
    assert_eq!(report.status, CleanupStatus::Restored);
    assert_eq!(report.restored, 1);
    assert_eq!(report.remaining, 0);
    assert!(memory.borrow().values.values().all(|value| !value));
    assert_eq!(
        broker.prepare(Action::Start, &authority()).unwrap_err(),
        BrokerError::InvalidState
    );
}

#[test]
fn revoked_ambiguous_cas_keeps_attempted_value_for_independent_cleanup() {
    let (mut broker, memory, _) = fixture();
    let auth = authority();
    let ticket = broker.prepare(Action::Start, &auth).unwrap();
    memory.borrow_mut().cas_result = CasResult::Ambiguous;
    memory.borrow_mut().revoke_on = Some((Operation::Cas, 1));
    assert_eq!(
        broker.commit(ticket, effects(), &auth),
        Err(BrokerError::InvalidState)
    );
    assert_eq!(memory.borrow().writes, ["first"]);
    memory.borrow_mut().cas_result = CasResult::Applied;
    let report = broker.close();
    assert_eq!(report.status, CleanupStatus::Restored);
    assert_eq!(report.restored, 1);
    assert!(!memory.borrow().values["first"]);
}

#[test]
fn revocation_preserves_prior_obligations_and_a_later_ambiguous_write() {
    let (mut broker, memory, _) = fixture();
    let auth = authority();
    let ticket = broker.prepare(Action::Start, &auth).unwrap();
    broker
        .commit(ticket, vec![effects().remove(0)], &auth)
        .unwrap();
    let ticket = broker
        .prepare(
            Action::Set {
                control_id: "enabled".into(),
                value: Scalar::Bool(true),
            },
            &auth,
        )
        .unwrap();
    memory.borrow_mut().cas_result = CasResult::Ambiguous;
    memory.borrow_mut().revoke_on = Some((Operation::Cas, 2));
    assert_eq!(
        broker.commit(ticket, vec![effects().remove(1)], &auth),
        Err(BrokerError::InvalidState)
    );
    assert_eq!(memory.borrow().writes, ["first", "second"]);
    memory.borrow_mut().cas_result = CasResult::Applied;
    let report = broker.close();
    assert_eq!(report.status, CleanupStatus::Restored);
    assert_eq!(report.restored, 2);
    assert_eq!(
        memory.borrow().writes,
        ["first", "second", "second", "first"]
    );
    assert!(memory.borrow().values.values().all(|value| !value));
}

#[test]
fn revoked_unattempted_conflict_keeps_the_binding_previous_obligation() {
    let (mut broker, memory, _) = fixture();
    let auth = authority();
    let ticket = broker.prepare(Action::Start, &auth).unwrap();
    broker
        .commit(ticket, vec![effects().remove(0)], &auth)
        .unwrap();
    let ticket = broker
        .prepare(
            Action::Set {
                control_id: "enabled".into(),
                value: Scalar::Bool(false),
            },
            &auth,
        )
        .unwrap();
    memory.borrow_mut().cas_result = CasResult::Conflict;
    memory.borrow_mut().revoke_on = Some((Operation::Cas, 2));
    let different_candidate = Effect {
        binding: "first".into(),
        value: Scalar::Bool(false),
    };
    assert_eq!(
        broker.commit(ticket, vec![different_candidate], &auth),
        Err(BrokerError::InvalidState)
    );
    assert_eq!(memory.borrow().writes, ["first"]);
    memory.borrow_mut().cas_result = CasResult::Applied;
    let report = broker.close();
    assert_eq!(report.status, CleanupStatus::Restored);
    assert_eq!(report.restored, 1);
    assert!(!memory.borrow().values["first"]);
}

#[test]
fn revoked_conflict_never_creates_an_unattempted_restoration_obligation() {
    let (mut broker, memory, _) = fixture();
    let auth = authority();
    let ticket = broker.prepare(Action::Start, &auth).unwrap();
    memory.borrow_mut().cas_result = CasResult::Conflict;
    memory.borrow_mut().revoke_on = Some((Operation::Cas, 1));
    assert_eq!(
        broker.commit(ticket, effects(), &auth),
        Err(BrokerError::InvalidState)
    );
    memory.borrow_mut().calls.clear();
    let report = broker.close();
    assert_eq!(report.status, CleanupStatus::Restored);
    assert_eq!(report.restored, 0);
    assert!(memory.borrow().calls.is_empty());
}

#[test]
fn expired_cleanup_dispatches_zero_io_and_retains_every_obligation_for_retry() {
    let (mut broker, memory, fence) = fixture();
    apply(&mut broker);
    memory.borrow_mut().calls.clear();
    fence.revoke();
    let report = broker.close_until(Instant::now());
    assert_eq!(report.status, CleanupStatus::Incomplete);
    assert_eq!(report.remaining, 2);
    assert_eq!(report.restored, 0);
    assert_eq!(report.conflicts, 0);
    assert!(memory.borrow().calls.is_empty());
    assert_eq!(broker.close().status, CleanupStatus::Restored);
    assert!(memory.borrow().values.values().all(|value| !value));
}

#[test]
fn empty_cleanup_needs_no_time_budget_or_adapter_io() {
    let (mut broker, memory, _) = fixture();
    let report = broker.close_until(Instant::now());
    assert_eq!(report.status, CleanupStatus::Restored);
    assert_eq!(report.remaining, 0);
    assert!(memory.borrow().calls.is_empty());
}

#[test]
fn cleanup_checks_deadline_before_each_new_state_read_and_cas() {
    // These boundaries cover state->read, read->state, state->CAS,
    // CAS->state, and state->confirming-read respectively.
    for (operation, occurrence) in [
        (Operation::State, 1),
        (Operation::Read, 1),
        (Operation::State, 2),
        (Operation::Cas, 1),
        (Operation::State, 3),
    ] {
        let (mut broker, memory, _) = fixture();
        apply(&mut broker);
        let deadline = expiry(&memory, operation, occurrence);
        let report = broker.close_until(deadline);
        assert_eq!(report.status, CleanupStatus::Incomplete);
        assert_eq!(report.remaining, 2);
        {
            let memory = memory.borrow();
            assert_eq!(memory.calls.last(), Some(&operation));
            assert_eq!(
                memory
                    .calls
                    .iter()
                    .filter(|item| **item == operation)
                    .count(),
                occurrence
            );
        }
        memory.borrow_mut().expire_on = None;
        assert_eq!(broker.close().status, CleanupStatus::Restored);
        assert!(memory.borrow().values.values().all(|value| !value));
    }
}

#[test]
fn positive_retirement_returning_after_deadline_is_still_proof() {
    let (mut broker, memory, _) = fixture();
    apply(&mut broker);
    memory.borrow_mut().state = TargetState::Retired;
    let deadline = expiry(&memory, Operation::State, 1);
    let report = broker.close_until(deadline);
    assert_eq!(report.status, CleanupStatus::TargetRetired);
    assert_eq!(report.remaining, 0);
    assert_eq!(memory.borrow().calls, [Operation::State]);
}

#[test]
fn positive_original_read_returning_after_deadline_retires_only_that_obligation() {
    let (mut broker, memory, _) = fixture();
    apply(&mut broker);
    memory.borrow_mut().values.insert("second".into(), false);
    let deadline = expiry(&memory, Operation::Read, 1);
    let report = broker.close_until(deadline);
    assert_eq!(report.status, CleanupStatus::Incomplete);
    assert_eq!(report.remaining, 1);
    assert_eq!(report.restored, 1);
    assert_eq!(memory.borrow().calls, [Operation::State, Operation::Read]);
    assert_eq!(broker.close().status, CleanupStatus::Restored);
}

#[test]
fn positive_confirmation_read_after_deadline_is_usable_without_more_dispatch() {
    let (mut broker, memory, _) = fixture();
    apply(&mut broker);
    let deadline = expiry(&memory, Operation::Read, 2);
    let report = broker.close_until(deadline);
    assert_eq!(report.status, CleanupStatus::Incomplete);
    assert_eq!(report.remaining, 1);
    assert_eq!(report.restored, 1);
    assert!(!memory.borrow().values["second"]);
    assert!(memory.borrow().values["first"]);
    assert_eq!(broker.close().status, CleanupStatus::Restored);
}
