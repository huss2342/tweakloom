use std::{
    cell::RefCell,
    collections::{BTreeMap, BTreeSet, VecDeque},
    rc::Rc,
    time::{Duration, Instant},
};

use serde_json::json;
use sha2::{Digest, Sha256};
use tweakloom_trainer_host::{
    broker::{
        AuthoritySnapshot, Broker, BrokerError, CleanupStatus, Exchange, SessionContext, Target,
        TargetError, TargetIdentity, TargetState,
    },
    engine::Engine,
    model::{Action, Binding, Effect, Program, Scalar, ValueSpec},
};

#[test]
fn renewal_accepts_metadata_without_target_io_and_preserves_monotonic_grants() {
    let target = OwnedTarget::new();
    let memory = target.0.clone();
    let mut broker = Broker::new(program(), context(), identity(), target).unwrap();
    broker.renew(&authority(&["pro"])).unwrap();
    let mut newer = authority(&["pro", "videos"]);
    newer.revision = 2;
    broker.renew(&newer).unwrap();
    let mut narrower = newer.clone();
    narrower.revision = 3;
    narrower.grants = vec!["videos".into()];
    assert_eq!(broker.renew(&narrower), Err(BrokerError::InvalidAuthority));
    assert_eq!(memory.borrow().state_calls, 0);
    assert!(memory.borrow().reads.is_empty());
    assert!(memory.borrow().writes.is_empty());
}

#[test]
fn renewal_rejects_expiry_foreign_binding_and_same_revision_changes() {
    let mut broker = Broker::new(program(), context(), identity(), OwnedTarget::new()).unwrap();
    broker.renew(&authority(&["pro"])).unwrap();
    assert_eq!(
        broker.renew(&authority(&[])),
        Err(BrokerError::InvalidAuthority)
    );
    let mut expired = authority(&["pro"]);
    expired.valid_until = Instant::now();
    assert_eq!(broker.renew(&expired), Err(BrokerError::InvalidAuthority));
    let mut foreign = authority(&["pro"]);
    foreign.subject_id = "e".repeat(32);
    assert_eq!(broker.renew(&foreign), Err(BrokerError::InvalidAuthority));
}

#[test]
fn rejected_renewal_keeps_the_applied_journal_for_independent_restoration() {
    let target = OwnedTarget::new();
    let memory = target.0.clone();
    let mut broker = Broker::new(program(), context(), identity(), target).unwrap();
    let initial = authority(&["pro"]);
    broker.renew(&initial).unwrap();
    let ticket = broker.prepare(Action::Start, &initial).unwrap();
    broker
        .commit(
            ticket,
            vec![effect("enabled", Scalar::Bool(true))],
            &initial,
        )
        .unwrap();
    assert_eq!(memory.borrow().values["enabled"], Scalar::Bool(true));
    let mut removed = authority(&[]);
    removed.revision = 2;
    assert_eq!(broker.renew(&removed), Err(BrokerError::InvalidAuthority));
    let report = broker.close();
    assert_eq!(report.status, CleanupStatus::Restored);
    assert_eq!(report.remaining, 0);
    assert_eq!(report.restored, 1);
    assert_eq!(memory.borrow().values["enabled"], Scalar::Bool(false));
}

fn program() -> Program {
    program_source(
        "return {on_start=function() return {{binding='enabled',value=true}} end,on_set=function() error('private script') end}",
    )
}

fn program_source(source: &str) -> Program {
    serde_json::from_value(json!({
        "abi":"tweakloom-lua54-v1", "release_id":"a".repeat(32),
        "source_sha256":format!("{:x}", Sha256::digest(source.as_bytes())), "source":source,
        "document":{"schema_version":1,"controls":[
            {"id":"basic","label":"Basic","description":"","required_benefits":[],"bindings":["enabled"],"value":{"kind":"toggle","default":false}},
            {"id":"speed","label":"Speed","description":"","required_benefits":["pro"],"bindings":["speed"],"value":{"kind":"number","min":-10,"max":10,"step":0.5,"default":0}},
            {"id":"message","label":"Message","description":"","required_benefits":[],"bindings":["message"],"value":{"kind":"text","default":"","max_length":256}}
        ],"bindings":[
            {"id":"speed","value":{"kind":"number","min":-10,"max":10,"step":0.5,"default":0}},
            {"id":"message","value":{"kind":"text","default":"","max_length":256}},
            {"id":"enabled","value":{"kind":"toggle","default":false}}
        ]}
    })).unwrap()
}

fn context() -> SessionContext {
    SessionContext {
        game_id: "fictional-game".into(),
        game_build: "fictional-build-42".into(),
        permitted_modes: vec!["offline".into()],
        subject_id: "b".repeat(32),
        deployment_id: "c".repeat(64),
    }
}

fn identity() -> TargetIdentity {
    TargetIdentity {
        process_id: 42,
        instance_id: "d".repeat(64),
        game_id: "fictional-game".into(),
        game_build: "fictional-build-42".into(),
        mode: "offline".into(),
        adapter_id: "owned-fixture".into(),
    }
}

fn authority(grants: &[&str]) -> AuthoritySnapshot {
    let now = Instant::now();
    AuthoritySnapshot {
        release_id: "a".repeat(32),
        subject_id: "b".repeat(32),
        deployment_id: "c".repeat(64),
        revision: 1,
        grants: grants.iter().map(|value| (*value).into()).collect(),
        issued_at: now - Duration::from_millis(1),
        valid_until: now + Duration::from_secs(30),
    }
}

fn effect(binding: &str, value: Scalar) -> Effect {
    Effect {
        binding: binding.into(),
        value,
    }
}
fn set(id: &str, value: Scalar) -> Action {
    Action::Set {
        control_id: id.into(),
        value,
    }
}
fn same(left: &Scalar, right: &Scalar) -> bool {
    match (left, right) {
        (Scalar::Number(a), Scalar::Number(b)) => a.to_bits() == b.to_bits(),
        (Scalar::Bool(a), Scalar::Bool(b)) => a == b,
        (Scalar::String(a), Scalar::String(b)) => a == b,
        _ => false,
    }
}

#[derive(Clone, Copy)]
enum Plan {
    Applied,
    ErrorBefore,
    ErrorAfter,
    Conflict,
}
struct Memory {
    identity: TargetIdentity,
    state: TargetState,
    state_error: bool,
    values: BTreeMap<String, Scalar>,
    state_calls: usize,
    reads: Vec<String>,
    exchanges: Vec<String>,
    writes: Vec<String>,
    plans: VecDeque<Plan>,
    read_errors: BTreeSet<String>,
    read_error_after_writes: Option<usize>,
    state_delay_after_writes: Option<(usize, Duration)>,
}

#[derive(Clone)]
struct OwnedTarget(Rc<RefCell<Memory>>);
impl OwnedTarget {
    fn new() -> Self {
        Self(Rc::new(RefCell::new(Memory {
            identity: identity(),
            state: TargetState::Bound,
            state_error: false,
            values: BTreeMap::from([
                ("enabled".into(), Scalar::Bool(false)),
                ("message".into(), Scalar::String("original".into())),
                ("speed".into(), Scalar::Number(0.0)),
            ]),
            state_calls: 0,
            reads: vec![],
            exchanges: vec![],
            writes: vec![],
            plans: VecDeque::new(),
            read_errors: BTreeSet::new(),
            read_error_after_writes: None,
            state_delay_after_writes: None,
        })))
    }
    fn value(&self, id: &str) -> Scalar {
        self.0.borrow().values[id].clone()
    }
    fn change(&self, id: &str, value: Scalar) {
        self.0.borrow_mut().values.insert(id.into(), value);
    }
}

impl Target for OwnedTarget {
    fn state(&mut self, expected: &TargetIdentity) -> Result<TargetState, TargetError> {
        let mut memory = self.0.borrow_mut();
        memory.state_calls += 1;
        if let Some((count, delay)) = memory.state_delay_after_writes
            && memory.writes.len() >= count
        {
            memory.state_delay_after_writes = None;
            std::thread::sleep(delay);
        }
        if memory.state_error {
            return Err(TargetError::Unavailable);
        }
        Ok(if &memory.identity == expected {
            memory.state
        } else {
            TargetState::Changed
        })
    }
    fn read(&mut self, expected: &TargetIdentity, binding: &str) -> Result<Scalar, TargetError> {
        let mut memory = self.0.borrow_mut();
        memory.reads.push(binding.into());
        if &memory.identity != expected
            || memory.state != TargetState::Bound
            || memory.read_errors.contains(binding)
            || memory
                .read_error_after_writes
                .is_some_and(|count| memory.writes.len() >= count)
        {
            return Err(TargetError::Unavailable);
        }
        memory
            .values
            .get(binding)
            .cloned()
            .ok_or(TargetError::Unavailable)
    }
    fn compare_exchange(
        &mut self,
        expected: &TargetIdentity,
        binding: &str,
        old: &Scalar,
        new: &Scalar,
    ) -> Result<Exchange, TargetError> {
        let mut memory = self.0.borrow_mut();
        memory.exchanges.push(binding.into());
        if &memory.identity != expected || memory.state != TargetState::Bound {
            return Err(TargetError::Unavailable);
        }
        if !memory
            .values
            .get(binding)
            .is_some_and(|value| same(value, old))
        {
            return Ok(Exchange::Conflict);
        }
        match memory.plans.pop_front().unwrap_or(Plan::Applied) {
            Plan::ErrorBefore => Err(TargetError::Unavailable),
            Plan::Conflict => Ok(Exchange::Conflict),
            plan => {
                memory.values.insert(binding.into(), new.clone());
                memory.writes.push(binding.into());
                if matches!(plan, Plan::ErrorAfter) {
                    Err(TargetError::Unavailable)
                } else {
                    Ok(Exchange::Applied)
                }
            }
        }
    }
}

fn broker() -> (Broker<OwnedTarget>, OwnedTarget) {
    let target = OwnedTarget::new();
    (
        Broker::new(program(), context(), identity(), target.clone()).unwrap(),
        target,
    )
}
fn start(broker: &mut Broker<OwnedTarget>, auth: &AuthoritySnapshot) {
    let ticket = broker.prepare(Action::Start, auth).unwrap();
    broker.commit(ticket, vec![], auth).unwrap();
}
fn speed(
    broker: &mut Broker<OwnedTarget>,
    value: f64,
    auth: &AuthoritySnapshot,
) -> Result<(), BrokerError> {
    let ticket = broker.prepare(set("speed", Scalar::Number(value)), auth)?;
    broker.commit(ticket, vec![effect("speed", Scalar::Number(value))], auth)
}

#[test]
fn construction_is_inert_and_all_fixed_metadata_debug_is_redacted() {
    let (mut broker, target) = broker();
    assert_eq!(target.0.borrow().state_calls, 0);
    let auth = authority(&["pro"]);
    let ticket = broker.prepare(Action::Start, &auth).unwrap();
    for debug in [
        format!("{broker:?}"),
        format!("{ticket:?}"),
        format!("{:?}", context()),
        format!("{:?}", identity()),
        format!("{auth:?}"),
    ] {
        for secret in [
            "fictional",
            "enabled",
            "private",
            &"b".repeat(32),
            &"d".repeat(64),
        ] {
            assert!(!debug.contains(secret));
        }
    }
    assert_eq!(
        BrokerError::TargetUnavailable.to_string(),
        "target_unavailable"
    );
    assert_eq!(broker.close().status, CleanupStatus::Restored);
}

#[test]
fn malformed_context_and_program_are_rejected_without_target_io() {
    let target = OwnedTarget::new();
    let mut invalid_program = program();
    invalid_program.source_sha256 = "0".repeat(64);
    assert_eq!(
        Broker::new(invalid_program, context(), identity(), target.clone()).unwrap_err(),
        BrokerError::InvalidContext
    );
    let contexts = [
        SessionContext {
            game_id: "a".into(),
            ..context()
        },
        SessionContext {
            game_build: " leading".into(),
            ..context()
        },
        SessionContext {
            permitted_modes: vec![],
            ..context()
        },
        SessionContext {
            permitted_modes: vec!["offline".into(), "offline".into()],
            ..context()
        },
        SessionContext {
            subject_id: "B".repeat(32),
            ..context()
        },
        SessionContext {
            deployment_id: "c".repeat(63),
            ..context()
        },
    ];
    for invalid in contexts {
        assert_eq!(
            Broker::new(program(), invalid, identity(), target.clone()).unwrap_err(),
            BrokerError::InvalidContext
        );
    }
    for invalid in [
        TargetIdentity {
            process_id: 0,
            ..identity()
        },
        TargetIdentity {
            instance_id: "D".repeat(64),
            ..identity()
        },
        TargetIdentity {
            game_id: "different-game".into(),
            ..identity()
        },
        TargetIdentity {
            game_build: "other".into(),
            ..identity()
        },
        TargetIdentity {
            mode: "public-online".into(),
            ..identity()
        },
        TargetIdentity {
            adapter_id: "Bad".into(),
            ..identity()
        },
    ] {
        assert_eq!(
            Broker::new(program(), context(), invalid, target.clone()).unwrap_err(),
            BrokerError::InvalidContext
        );
    }
    assert_eq!(target.0.borrow().state_calls, 0);
}

#[test]
fn prepare_reads_sorted_accessible_bindings_and_does_not_expose_inaccessible_values() {
    let (mut broker, target) = broker();
    let ticket = broker.prepare(Action::Start, &authority(&[])).unwrap();
    assert!(matches!(ticket.action(), Action::Start));
    assert_eq!(
        ticket
            .snapshot()
            .iter()
            .map(|value| value.binding.as_str())
            .collect::<Vec<_>>(),
        vec!["enabled", "message"]
    );
    assert_eq!(target.0.borrow().reads, vec!["enabled", "message"]);
    assert!(ticket.grants().is_empty());
    broker.cancel_pending();
    let mut current = authority(&["z-other", "pro"]);
    current.revision = 2;
    let ticket = broker.prepare(Action::Start, &current).unwrap();
    assert_eq!(ticket.grants(), &["pro".to_string(), "z-other".to_string()]);
    assert_eq!(ticket.snapshot().len(), 3);
}

#[test]
fn invalid_actions_and_denied_controls_leave_the_broker_usable_without_target_io() {
    let (mut broker, target) = broker();
    let auth = authority(&[]);
    assert_eq!(
        broker.prepare(Action::Stop, &auth).unwrap_err(),
        BrokerError::InvalidAction
    );
    assert_eq!(
        broker
            .prepare(set("basic", Scalar::Bool(true)), &auth)
            .unwrap_err(),
        BrokerError::InvalidState
    );
    assert_eq!(target.0.borrow().state_calls, 0);
    start(&mut broker, &auth);
    let calls = target.0.borrow().state_calls;
    assert_eq!(
        broker
            .prepare(set("missing", Scalar::Bool(true)), &auth)
            .unwrap_err(),
        BrokerError::InvalidAction
    );
    assert_eq!(
        broker
            .prepare(set("basic", Scalar::Number(1.0)), &auth)
            .unwrap_err(),
        BrokerError::InvalidAction
    );
    assert_eq!(
        broker
            .prepare(set("speed", Scalar::Number(1.0)), &auth)
            .unwrap_err(),
        BrokerError::AccessDenied
    );
    assert_eq!(target.0.borrow().state_calls, calls);
    let ticket = broker
        .prepare(set("basic", Scalar::Bool(true)), &auth)
        .unwrap();
    broker
        .commit(ticket, vec![effect("enabled", Scalar::Bool(true))], &auth)
        .unwrap();
    assert_eq!(target.value("enabled"), Scalar::Bool(true));
}

#[test]
fn pending_foreign_and_stale_tickets_cannot_displace_current_work() {
    let auth = authority(&[]);
    let (mut first, _) = broker();
    let (mut second, _) = broker();
    let current = first.prepare(Action::Start, &auth).unwrap();
    assert_eq!(
        first.prepare(Action::Start, &auth).unwrap_err(),
        BrokerError::InvalidState
    );
    let foreign = second.prepare(Action::Start, &auth).unwrap();
    assert_eq!(
        first.commit(foreign, vec![], &auth),
        Err(BrokerError::InvalidState)
    );
    first.commit(current, vec![], &auth).unwrap();
    let stale = first
        .prepare(set("basic", Scalar::Bool(true)), &auth)
        .unwrap();
    first.cancel_pending();
    let current = first
        .prepare(set("basic", Scalar::Bool(true)), &auth)
        .unwrap();
    assert_eq!(
        first.commit(stale, vec![], &auth),
        Err(BrokerError::InvalidState)
    );
    first.commit(current, vec![], &auth).unwrap();
    assert_eq!(
        first.prepare(Action::Start, &auth).unwrap_err(),
        BrokerError::InvalidState
    );
}

#[test]
fn malformed_batches_are_fully_rejected_before_any_write_and_then_fault() {
    for effects in [
        vec![
            effect("enabled", Scalar::Bool(true)),
            effect("speed", Scalar::Number(1.0)),
        ],
        vec![
            effect("enabled", Scalar::Bool(true)),
            effect("enabled", Scalar::Bool(false)),
        ],
        vec![
            effect("enabled", Scalar::Bool(true)),
            effect("message", Scalar::Number(1.0)),
        ],
        vec![
            effect("enabled", Scalar::Bool(true)),
            effect("message", Scalar::String("x".repeat(257))),
        ],
        (0..65)
            .map(|_| effect("enabled", Scalar::Bool(true)))
            .collect(),
    ] {
        let (mut broker, target) = broker();
        let auth = authority(&[]);
        let ticket = broker.prepare(Action::Start, &auth).unwrap();
        assert_eq!(
            broker.commit(ticket, effects, &auth),
            Err(BrokerError::InvalidEffects)
        );
        assert!(target.0.borrow().writes.is_empty());
        assert!(target.0.borrow().exchanges.is_empty());
        assert_eq!(
            broker.prepare(Action::Start, &auth).unwrap_err(),
            BrokerError::InvalidState
        );
    }
}

#[test]
fn serialized_effect_byte_bound_applies_to_otherwise_valid_typed_values() {
    let mut program = program();
    program.document.bindings = (0..25)
        .map(|index| Binding {
            id: format!("b-{index}"),
            value: ValueSpec::Text {
                default: String::new(),
                max_length: 256,
            },
        })
        .collect();
    program.document.controls.truncate(1);
    program.document.controls[0].bindings = program
        .document
        .bindings
        .iter()
        .map(|binding| binding.id.clone())
        .collect();
    let target = OwnedTarget::new();
    target.0.borrow_mut().values = program
        .document
        .bindings
        .iter()
        .map(|binding| (binding.id.clone(), Scalar::String(String::new())))
        .collect();
    let effects = program
        .document
        .bindings
        .iter()
        .map(|binding| effect(&binding.id, Scalar::String("🦀".repeat(256))))
        .collect();
    let mut broker = Broker::new(program, context(), identity(), target.clone()).unwrap();
    let auth = authority(&[]);
    let ticket = broker.prepare(Action::Start, &auth).unwrap();
    assert_eq!(
        broker.commit(ticket, effects, &auth),
        Err(BrokerError::InvalidEffects)
    );
    assert!(target.0.borrow().exchanges.is_empty());
}

#[test]
fn changed_snapshot_conflict_never_claims_or_overwrites_external_state() {
    let (mut broker, target) = broker();
    let auth = authority(&[]);
    let ticket = broker.prepare(Action::Start, &auth).unwrap();
    target.change("enabled", Scalar::Bool(true));
    assert_eq!(
        broker.commit(ticket, vec![effect("enabled", Scalar::Bool(true))], &auth),
        Err(BrokerError::Conflict)
    );
    assert!(target.0.borrow().writes.is_empty());
    let report = broker.close();
    assert_eq!(report.status, CleanupStatus::Restored);
    assert_eq!(report.remaining, 0);
    assert_eq!(target.value("enabled"), Scalar::Bool(true));
}

#[test]
fn first_baseline_survives_subsequent_successful_writes_but_old_owned_values_do_not() {
    let (mut broker, target) = broker();
    let auth = authority(&["pro"]);
    start(&mut broker, &auth);
    speed(&mut broker, 1.0, &auth).unwrap();
    speed(&mut broker, 2.0, &auth).unwrap();
    target.change("speed", Scalar::Number(1.0));
    let report = broker.close();
    assert_eq!(report.status, CleanupStatus::Incomplete);
    assert_eq!(report.remaining, 1);
    assert_eq!(report.conflicts, 1);
    assert_eq!(target.value("speed"), Scalar::Number(1.0));
    target.change("speed", Scalar::Number(2.0));
    let report = broker.close();
    assert_eq!(report.status, CleanupStatus::Restored);
    assert_eq!(report.restored, 1);
    assert!(same(&target.value("speed"), &Scalar::Number(0.0)));
}

#[test]
fn conflicting_later_write_retains_previous_ownership_without_claiming_attempted_value() {
    let (mut broker, target) = broker();
    let auth = authority(&["pro"]);
    start(&mut broker, &auth);
    speed(&mut broker, 1.0, &auth).unwrap();
    let ticket = broker
        .prepare(set("speed", Scalar::Number(2.0)), &auth)
        .unwrap();
    target.change("speed", Scalar::Number(3.0));
    assert_eq!(
        broker.commit(ticket, vec![effect("speed", Scalar::Number(2.0))], &auth),
        Err(BrokerError::Conflict)
    );
    target.change("speed", Scalar::Number(2.0));
    let report = broker.close();
    assert_eq!(report.status, CleanupStatus::Incomplete);
    assert_eq!(report.conflicts, 1);
    assert_eq!(target.value("speed"), Scalar::Number(2.0));
    target.change("speed", Scalar::Number(1.0));
    assert_eq!(broker.close().status, CleanupStatus::Restored);
    assert!(same(&target.value("speed"), &Scalar::Number(0.0)));
}

#[test]
fn ambiguous_first_and_later_writes_keep_every_possible_owned_candidate() {
    for plan in [Plan::ErrorBefore, Plan::ErrorAfter] {
        let (mut broker, target) = broker();
        let auth = authority(&["pro"]);
        start(&mut broker, &auth);
        target.0.borrow_mut().plans.push_back(plan);
        assert_eq!(
            speed(&mut broker, 1.0, &auth),
            Err(BrokerError::TargetUnavailable)
        );
        assert_eq!(broker.close().status, CleanupStatus::Restored);
        assert!(same(&target.value("speed"), &Scalar::Number(0.0)));
        let (mut broker, target) = self::broker();
        start(&mut broker, &auth);
        speed(&mut broker, 1.0, &auth).unwrap();
        target.0.borrow_mut().plans.push_back(plan);
        assert_eq!(
            speed(&mut broker, 2.0, &auth),
            Err(BrokerError::TargetUnavailable)
        );
        assert_eq!(broker.close().status, CleanupStatus::Restored);
        assert!(same(&target.value("speed"), &Scalar::Number(0.0)));
    }
}

#[test]
fn partial_batches_are_journaled_and_cleanup_runs_reverse_first_write_order() {
    let (mut broker, target) = broker();
    let auth = authority(&[]);
    let ticket = broker.prepare(Action::Start, &auth).unwrap();
    target
        .0
        .borrow_mut()
        .plans
        .extend([Plan::Applied, Plan::ErrorAfter]);
    assert_eq!(
        broker.commit(
            ticket,
            vec![
                effect("enabled", Scalar::Bool(true)),
                effect("message", Scalar::String("owned".into()))
            ],
            &auth
        ),
        Err(BrokerError::TargetUnavailable)
    );
    let report = broker.close();
    assert_eq!(report.status, CleanupStatus::Restored);
    assert_eq!(report.restored, 2);
    assert_eq!(
        target.0.borrow().writes,
        vec!["enabled", "message", "message", "enabled"]
    );
}

#[test]
fn authority_expiring_after_one_write_stops_the_batch_and_preserves_independent_cleanup() {
    let (mut broker, target) = broker();
    let mut auth = authority(&[]);
    let ticket = broker.prepare(Action::Start, &auth).unwrap();
    target.0.borrow_mut().state_delay_after_writes = Some((1, Duration::from_millis(60)));
    auth.valid_until = Instant::now() + Duration::from_millis(40);
    assert_eq!(
        broker.commit(
            ticket,
            vec![
                effect("enabled", Scalar::Bool(true)),
                effect("message", Scalar::String("owned".into()))
            ],
            &auth
        ),
        Err(BrokerError::InvalidAuthority)
    );
    assert_eq!(target.0.borrow().writes, vec!["enabled"]);
    assert_eq!(target.value("message"), Scalar::String("original".into()));
    let report = broker.close();
    assert_eq!(report.status, CleanupStatus::Restored);
    assert_eq!(report.restored, 1);
    assert_eq!(target.value("enabled"), Scalar::Bool(false));
}

#[test]
fn cleanup_continues_after_one_unavailable_binding_and_retries_without_reopening() {
    let (mut broker, target) = broker();
    let auth = authority(&[]);
    let ticket = broker.prepare(Action::Start, &auth).unwrap();
    broker
        .commit(
            ticket,
            vec![
                effect("enabled", Scalar::Bool(true)),
                effect("message", Scalar::String("owned".into())),
            ],
            &auth,
        )
        .unwrap();
    target.0.borrow_mut().read_errors.insert("message".into());
    let report = broker.close();
    assert_eq!(report.status, CleanupStatus::Incomplete);
    assert_eq!(report.remaining, 1);
    assert_eq!(report.restored, 1);
    assert_eq!(report.conflicts, 0);
    assert_eq!(target.value("enabled"), Scalar::Bool(false));
    assert_eq!(
        broker.prepare(Action::Start, &auth).unwrap_err(),
        BrokerError::InvalidState
    );
    target.0.borrow_mut().read_errors.clear();
    assert_eq!(broker.close().status, CleanupStatus::Restored);
}

#[test]
fn changed_unavailable_and_reused_identity_never_authorize_cleanup_writes() {
    for fault in 0..3 {
        let (mut broker, target) = broker();
        let auth = authority(&[]);
        let ticket = broker.prepare(Action::Start, &auth).unwrap();
        broker
            .commit(ticket, vec![effect("enabled", Scalar::Bool(true))], &auth)
            .unwrap();
        match fault {
            0 => target.0.borrow_mut().state = TargetState::Changed,
            1 => target.0.borrow_mut().state_error = true,
            _ => target.0.borrow_mut().identity.instance_id = "e".repeat(64),
        }
        let report = broker.close();
        assert_eq!(report.status, CleanupStatus::Incomplete);
        assert_eq!(report.remaining, 1);
        assert_eq!(target.0.borrow().writes.len(), 1);
        {
            let mut memory = target.0.borrow_mut();
            memory.state = TargetState::Bound;
            memory.state_error = false;
            memory.identity = identity();
        }
        assert_eq!(broker.close().status, CleanupStatus::Restored);
    }
}

#[test]
fn positive_retirement_clears_obligations_without_fictional_restoration() {
    let (mut broker, target) = broker();
    let auth = authority(&[]);
    let ticket = broker.prepare(Action::Start, &auth).unwrap();
    broker
        .commit(ticket, vec![effect("enabled", Scalar::Bool(true))], &auth)
        .unwrap();
    target.0.borrow_mut().state = TargetState::Retired;
    let report = broker.close();
    assert_eq!(report.status, CleanupStatus::TargetRetired);
    assert_eq!(report.remaining, 0);
    assert_eq!(report.restored, 0);
    assert_eq!(target.0.borrow().writes.len(), 1);
}

#[test]
fn uncertain_restore_and_failed_confirmation_retain_records_until_confirmed_baseline() {
    for confirm_failure in [false, true] {
        let (mut broker, target) = broker();
        let auth = authority(&[]);
        let ticket = broker.prepare(Action::Start, &auth).unwrap();
        broker
            .commit(ticket, vec![effect("enabled", Scalar::Bool(true))], &auth)
            .unwrap();
        if confirm_failure {
            target.0.borrow_mut().read_error_after_writes = Some(2);
        } else {
            target.0.borrow_mut().plans.push_back(Plan::ErrorAfter);
        }
        let report = broker.close();
        assert_eq!(report.status, CleanupStatus::Incomplete);
        assert_eq!(report.remaining, 1);
        assert_eq!(target.value("enabled"), Scalar::Bool(false));
        target.0.borrow_mut().read_error_after_writes = None;
        let report = broker.close();
        assert_eq!(report.status, CleanupStatus::Restored);
        assert_eq!(report.restored, 1);
        assert_eq!(target.0.borrow().writes.len(), 2);
    }
}

#[test]
fn cleanup_conflict_keeps_previous_ownership_for_an_independent_retry() {
    let (mut broker, target) = broker();
    let auth = authority(&[]);
    let ticket = broker.prepare(Action::Start, &auth).unwrap();
    broker
        .commit(ticket, vec![effect("enabled", Scalar::Bool(true))], &auth)
        .unwrap();
    target.0.borrow_mut().plans.push_back(Plan::Conflict);
    let report = broker.close();
    assert_eq!(report.status, CleanupStatus::Incomplete);
    assert_eq!(report.conflicts, 1);
    assert_eq!(report.remaining, 1);
    assert_eq!(broker.close().status, CleanupStatus::Restored);
}

#[test]
fn lost_set_and_start_benefits_cannot_reuse_old_ticket_capabilities() {
    for action in [Action::Start, set("speed", Scalar::Number(1.0))] {
        let (mut broker, target) = broker();
        let auth = authority(&["pro"]);
        if !matches!(action, Action::Start) {
            start(&mut broker, &auth);
        }
        let ticket = broker.prepare(action, &auth).unwrap();
        let mut revoked = authority(&[]);
        revoked.revision = 2;
        assert_eq!(
            broker.commit(ticket, vec![effect("speed", Scalar::Number(1.0))], &revoked),
            Err(BrokerError::AccessDenied)
        );
        assert!(target.0.borrow().writes.is_empty());
    }
}

#[test]
fn authority_ids_freshness_revision_and_grant_immutability_fail_closed() {
    for fault in 0..10 {
        let (mut broker, target) = broker();
        let mut auth = authority(&[]);
        match fault {
            0 => auth.release_id = "f".repeat(32),
            1 => auth.subject_id = "f".repeat(32),
            2 => auth.deployment_id = "f".repeat(64),
            3 => auth.revision = 0,
            4 => auth.issued_at = Instant::now() + Duration::from_secs(1),
            5 => auth.valid_until = Instant::now() - Duration::from_millis(1),
            6 => auth.valid_until = auth.issued_at + Duration::from_secs(61),
            7 => auth.grants = vec!["pro".into(), "pro".into()],
            8 => auth.grants = vec!["Bad".into()],
            _ => auth.grants = (0..129).map(|n| format!("g-{n}")).collect(),
        }
        assert_eq!(
            broker.prepare(Action::Start, &auth).unwrap_err(),
            BrokerError::InvalidAuthority
        );
        assert_eq!(target.0.borrow().state_calls, 0);
        assert_eq!(
            broker.prepare(Action::Start, &authority(&[])).unwrap_err(),
            BrokerError::InvalidState
        );
    }
    let (mut broker, _) = broker();
    let mut auth = authority(&["pro", "other"]);
    auth.revision = 2;
    broker.prepare(Action::Start, &auth).unwrap();
    broker.cancel_pending();
    auth.grants.reverse();
    broker.prepare(Action::Start, &auth).unwrap();
    broker.cancel_pending();
    auth.revision = 1;
    assert_eq!(
        broker.prepare(Action::Start, &auth).unwrap_err(),
        BrokerError::InvalidAuthority
    );
    let (mut broker, _) = self::broker();
    let auth = authority(&[]);
    broker.prepare(Action::Start, &auth).unwrap();
    broker.cancel_pending();
    assert_eq!(
        broker
            .prepare(Action::Start, &authority(&["pro"]))
            .unwrap_err(),
        BrokerError::InvalidAuthority
    );
}

#[test]
fn malformed_target_snapshot_poisoning_does_not_turn_into_lua_input() {
    let (mut broker, target) = broker();
    target.change("enabled", Scalar::Number(1.0));
    assert_eq!(
        broker.prepare(Action::Start, &authority(&[])).unwrap_err(),
        BrokerError::TargetUnavailable
    );
    assert_eq!(
        broker.prepare(Action::Start, &authority(&[])).unwrap_err(),
        BrokerError::InvalidState
    );
    assert!(target.0.borrow().writes.is_empty());
}

#[test]
fn cleanup_is_independent_of_lua_failure_and_lost_authority() {
    let original = program();
    let mut engine = Engine::new(original.clone()).unwrap();
    let target = OwnedTarget::new();
    let mut broker = Broker::new(original, context(), identity(), target.clone()).unwrap();
    let auth = authority(&[]);
    let ticket = broker.prepare(Action::Start, &auth).unwrap();
    let effects = engine
        .execute(
            ticket.action().clone(),
            ticket.snapshot().to_vec(),
            ticket.grants().to_vec(),
        )
        .unwrap();
    broker.commit(ticket, effects, &auth).unwrap();
    let ticket = broker
        .prepare(set("basic", Scalar::Bool(false)), &auth)
        .unwrap();
    assert!(
        engine
            .execute(
                ticket.action().clone(),
                ticket.snapshot().to_vec(),
                ticket.grants().to_vec()
            )
            .is_err()
    );
    broker.cancel_pending();
    let mut expired = auth.clone();
    expired.valid_until = Instant::now();
    assert_eq!(
        broker
            .prepare(set("basic", Scalar::Bool(false)), &expired)
            .unwrap_err(),
        BrokerError::InvalidAuthority
    );
    assert_eq!(broker.close().status, CleanupStatus::Restored);
    assert_eq!(target.value("enabled"), Scalar::Bool(false));
}

#[test]
fn close_invalidates_pending_work_and_drop_performs_no_target_io() {
    let (mut broker, target) = broker();
    let auth = authority(&[]);
    let ticket = broker.prepare(Action::Start, &auth).unwrap();
    let report = broker.close();
    assert_eq!(report.status, CleanupStatus::Restored);
    assert_eq!(
        broker.commit(ticket, vec![], &auth),
        Err(BrokerError::InvalidState)
    );
    let (mut broker, target2) = self::broker();
    let ticket = broker.prepare(Action::Start, &auth).unwrap();
    broker
        .commit(ticket, vec![effect("enabled", Scalar::Bool(true))], &auth)
        .unwrap();
    let calls = target2.0.borrow().state_calls;
    drop(broker);
    assert_eq!(target2.value("enabled"), Scalar::Bool(true));
    assert_eq!(target2.0.borrow().state_calls, calls);
    assert!(target.0.borrow().writes.is_empty());
}
