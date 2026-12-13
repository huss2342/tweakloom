//! Boundary regressions independent of the broker implementation's test fixture.
use std::{
    cell::RefCell,
    rc::Rc,
    thread,
    time::{Duration, Instant},
};

use serde_json::json;
use sha2::{Digest, Sha256};
use tweakloom_trainer_host::{
    broker::{
        AuthoritySnapshot, Broker, BrokerError, CleanupStatus, Exchange, SessionContext, Target,
        TargetError, TargetIdentity, TargetState,
    },
    model::{Action, BindingValue, Program, Scalar},
};

#[derive(Default)]
struct Observation {
    value: f64,
    writes: usize,
    states: usize,
    reads: usize,
    delay_state: bool,
    delay_read: bool,
}

struct ObservedTarget(Rc<RefCell<Observation>>);

impl Target for ObservedTarget {
    fn state(&mut self, _: &TargetIdentity) -> Result<TargetState, TargetError> {
        let mut state = self.0.borrow_mut();
        state.states += 1;
        if state.delay_state {
            thread::sleep(Duration::from_millis(150));
        }
        Ok(TargetState::Bound)
    }

    fn read(&mut self, _: &TargetIdentity, _: &str) -> Result<Scalar, TargetError> {
        let mut state = self.0.borrow_mut();
        state.reads += 1;
        if state.delay_read {
            thread::sleep(Duration::from_millis(150));
        }
        Ok(Scalar::Number(state.value))
    }

    fn compare_exchange(
        &mut self,
        _: &TargetIdentity,
        _: &str,
        old: &Scalar,
        new: &Scalar,
    ) -> Result<Exchange, TargetError> {
        let mut state = self.0.borrow_mut();
        let (Scalar::Number(old), Scalar::Number(new)) = (old, new) else {
            return Err(TargetError::Unavailable);
        };
        if state.value.to_bits() != old.to_bits() {
            return Ok(Exchange::Conflict);
        }
        state.value = *new;
        state.writes += 1;
        Ok(Exchange::Applied)
    }
}

fn fixture() -> (Broker<ObservedTarget>, Rc<RefCell<Observation>>) {
    let source = "return { on_set = function() return {} end }";
    let program: Program = serde_json::from_value(json!({
        "abi":"tweakloom-lua54-v1", "release_id":"a".repeat(32),
        "source_sha256":format!("{:x}", Sha256::digest(source.as_bytes())),
        "source":source,
        "document":{"schema_version":1,
            "controls":[{"id":"value","label":"Value","description":"",
                "required_benefits":[],"bindings":["value"],
                "value":{"kind":"number","default":1,"min":-10,"max":10,"step":1}}],
            "bindings":[{"id":"value","value":{"kind":"number","default":1,
                "min":-10,"max":10,"step":1}}]}
    }))
    .unwrap();
    let context = SessionContext {
        game_id: "fixture-game".into(),
        game_build: "fixture-1".into(),
        permitted_modes: vec!["offline".into()],
        subject_id: "b".repeat(32),
        deployment_id: "c".repeat(64),
    };
    let identity = TargetIdentity {
        process_id: 1,
        instance_id: "d".repeat(64),
        game_id: "fixture-game".into(),
        game_build: "fixture-1".into(),
        mode: "offline".into(),
        adapter_id: "owned-fixture".into(),
    };
    let state = Rc::new(RefCell::new(Observation {
        value: 1.0,
        ..Observation::default()
    }));
    let broker = Broker::new(program, context, identity, ObservedTarget(state.clone())).unwrap();
    (broker, state)
}

fn authority(lifetime: Duration) -> AuthoritySnapshot {
    let now = Instant::now();
    AuthoritySnapshot {
        release_id: "a".repeat(32),
        subject_id: "b".repeat(32),
        deployment_id: "c".repeat(64),
        revision: 1,
        grants: vec![],
        issued_at: now,
        valid_until: now + lifetime,
    }
}

fn effect(value: f64) -> Vec<BindingValue> {
    vec![BindingValue {
        binding: "value".into(),
        value: Scalar::Number(value),
    }]
}

#[test]
fn authority_expiring_inside_snapshot_read_cannot_issue_a_ticket() {
    let (mut broker, state) = fixture();
    state.borrow_mut().delay_read = true;
    let result = broker.prepare(Action::Start, &authority(Duration::from_millis(100)));
    assert_eq!(result.unwrap_err(), BrokerError::InvalidAuthority);
    assert_eq!(state.borrow().reads, 1);
    assert_eq!(state.borrow().writes, 0);
    assert_eq!(broker.close().status, CleanupStatus::Restored);
}

#[test]
fn authority_expiring_inside_commit_state_check_cannot_reach_cas() {
    let (mut broker, state) = fixture();
    let ticket = broker
        .prepare(Action::Start, &authority(Duration::from_secs(10)))
        .unwrap();
    let states_before = state.borrow().states;
    state.borrow_mut().delay_state = true;
    let result = broker.commit(ticket, effect(2.0), &authority(Duration::from_millis(100)));
    assert_eq!(result.unwrap_err(), BrokerError::InvalidAuthority);
    assert!(state.borrow().states > states_before);
    assert_eq!(state.borrow().writes, 0);
    state.borrow_mut().delay_state = false;
    assert_eq!(broker.close().status, CleanupStatus::Restored);
}

#[test]
fn cleanup_does_not_treat_external_negative_zero_as_owned_positive_zero() {
    let (mut broker, state) = fixture();
    let auth = authority(Duration::from_secs(10));
    let ticket = broker.prepare(Action::Start, &auth).unwrap();
    broker.commit(ticket, effect(0.0), &auth).unwrap();
    state.borrow_mut().value = -0.0;
    let report = broker.close();
    assert_eq!(report.status, CleanupStatus::Incomplete);
    assert_eq!(report.remaining, 1);
    assert_eq!(state.borrow().writes, 1);
    assert_eq!(state.borrow().value.to_bits(), (-0.0_f64).to_bits());
    state.borrow_mut().value = 0.0;
    assert_eq!(broker.close().status, CleanupStatus::Restored);
    assert_eq!(state.borrow().value, 1.0);
}

#[test]
fn cleanup_preserves_the_exact_negative_zero_baseline() {
    let (mut broker, state) = fixture();
    state.borrow_mut().value = -0.0;
    let auth = authority(Duration::from_secs(10));
    let ticket = broker.prepare(Action::Start, &auth).unwrap();
    broker.commit(ticket, effect(2.0), &auth).unwrap();
    assert_eq!(broker.close().status, CleanupStatus::Restored);
    assert_eq!(state.borrow().value.to_bits(), (-0.0_f64).to_bits());
    assert_eq!(state.borrow().writes, 2);
}
