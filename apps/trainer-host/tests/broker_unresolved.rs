//! Absent locations (`TargetError::Unresolved`) never poison the broker, a
//! partial start leaves out exactly the controls that touch one, and the
//! read-only observation relates values to the journal without writing.

use std::cell::RefCell;
use std::collections::BTreeMap;
use std::rc::Rc;
use std::time::{Duration, Instant};

use serde_json::json;
use sha2::{Digest, Sha256};
use tweakloom_trainer_host::HostError;
use tweakloom_trainer_host::broker::{
    AuthoritySnapshot, Broker, BrokerError, CleanupStatus, Exchange, Origin, Reading,
    SessionContext, Target, TargetError, TargetIdentity, TargetState,
};
use tweakloom_trainer_host::engine::Engine;
use tweakloom_trainer_host::model::{Action, BindingValue, Effect, Program, Scalar};

const SOURCE: &str = r#"return {
  on_start = function(snapshot)
    if snapshot.gold ~= nil then return {{binding = "gold", value = snapshot.gold}} end
    return {}
  end,
  on_set = function(id, value, snapshot)
    if id == "combo" then return {{binding = "flag", value = value}} end
    return {{binding = id, value = value}}
  end,
}"#;

/// `None` is an absent location; a missing key is an unavailable one.
type Cells = Rc<RefCell<BTreeMap<String, Option<Scalar>>>>;

struct Fake {
    cells: Cells,
    writes: Rc<RefCell<usize>>,
}

impl Target for Fake {
    fn state(&mut self, expected: &TargetIdentity) -> Result<TargetState, TargetError> {
        Ok(if *expected == identity() {
            TargetState::Bound
        } else {
            TargetState::Changed
        })
    }

    fn read(&mut self, _: &TargetIdentity, binding: &str) -> Result<Scalar, TargetError> {
        match self.cells.borrow().get(binding) {
            Some(Some(value)) => Ok(value.clone()),
            Some(None) => Err(TargetError::Unresolved),
            None => Err(TargetError::Unavailable),
        }
    }

    fn compare_exchange(
        &mut self,
        _: &TargetIdentity,
        binding: &str,
        old: &Scalar,
        new: &Scalar,
    ) -> Result<Exchange, TargetError> {
        match self.cells.borrow_mut().get_mut(binding) {
            Some(Some(value)) if value == old => {
                *value = new.clone();
                *self.writes.borrow_mut() += 1;
                Ok(Exchange::Applied)
            }
            Some(Some(_)) => Ok(Exchange::Conflict),
            Some(None) => Err(TargetError::Unresolved),
            None => Err(TargetError::Unavailable),
        }
    }
}

fn identity() -> TargetIdentity {
    TargetIdentity {
        process_id: 7,
        instance_id: "a".repeat(64),
        game_id: "fixture-game".into(),
        game_build: "1".into(),
        mode: "offline".into(),
        adapter_id: "fake-adapter".into(),
    }
}

fn context() -> SessionContext {
    SessionContext {
        game_id: "fixture-game".into(),
        game_build: "1".into(),
        permitted_modes: vec!["offline".into()],
        subject_id: "1".repeat(32),
        deployment_id: "2".repeat(64),
    }
}

fn program(source: &str) -> Program {
    let number = json!({"kind":"number","default":0,"min":0,"max":1000,"step":1});
    let toggle = json!({"kind":"toggle","default":false});
    serde_json::from_value(json!({
        "abi": "tweakloom-lua54-v1",
        "release_id": "b".repeat(32),
        "source_sha256": format!("{:x}", Sha256::digest(source.as_bytes())),
        "source": source,
        "document": {
            "schema_version": 1,
            "controls": [
                {"id":"flag","label":"Flag","description":"","required_benefits":[],"bindings":["flag"],"value":toggle},
                {"id":"gold","label":"Gold","description":"","required_benefits":[],"bindings":["gold"],"value":number},
                {"id":"combo","label":"Combo","description":"","required_benefits":[],"bindings":["flag","health"],"value":toggle},
                {"id":"health","label":"Health","description":"","required_benefits":[],"bindings":["health"],"value":number}
            ],
            "bindings": [
                {"id":"flag","value":toggle},
                {"id":"gold","value":number},
                {"id":"health","value":number}
            ]
        }
    }))
    .unwrap()
}

fn authority() -> AuthoritySnapshot {
    let now = Instant::now();
    AuthoritySnapshot {
        release_id: "b".repeat(32),
        subject_id: "1".repeat(32),
        deployment_id: "2".repeat(64),
        revision: 1,
        grants: vec![],
        issued_at: now,
        valid_until: now + Duration::from_secs(30),
    }
}

struct Rig {
    cells: Cells,
    writes: Rc<RefCell<usize>>,
    broker: Broker<Fake>,
    engine: Engine,
}

fn rig(health: Option<f64>, partial: bool) -> Rig {
    let cells: Cells = Rc::new(RefCell::new(BTreeMap::from([
        ("flag".to_owned(), Some(Scalar::Bool(false))),
        ("gold".to_owned(), Some(Scalar::Number(0.0))),
        ("health".to_owned(), health.map(Scalar::Number)),
    ])));
    let writes = Rc::new(RefCell::new(0));
    let fake = Fake {
        cells: Rc::clone(&cells),
        writes: Rc::clone(&writes),
    };
    let mut broker = Broker::new(program(SOURCE), context(), identity(), fake).unwrap();
    if partial {
        broker.enable_partial_start().unwrap();
    }
    Rig {
        cells,
        writes,
        broker,
        engine: Engine::new(program(SOURCE)).unwrap(),
    }
}

impl Rig {
    fn value(&self, binding: &str) -> Option<Scalar> {
        self.cells.borrow()[binding].clone()
    }

    fn set_cell(&self, binding: &str, value: Option<Scalar>) {
        self.cells.borrow_mut().insert(binding.to_owned(), value);
    }

    fn start(&mut self) -> Result<Vec<String>, BrokerError> {
        let authority = authority();
        let ticket = self.broker.prepare(Action::Start, &authority)?;
        let unavailable = ticket.unavailable().to_vec();
        let effects = self
            .engine
            .execute_start_available(
                ticket.snapshot().to_vec(),
                ticket.grants().to_vec(),
                &unavailable,
            )
            .unwrap();
        self.broker.commit(ticket, effects, &authority)?;
        Ok(unavailable)
    }

    fn set(&mut self, control: &str, value: Scalar) -> Result<(), BrokerError> {
        let authority = authority();
        let action = Action::Set {
            control_id: control.into(),
            value,
        };
        let ticket = self.broker.prepare(action.clone(), &authority)?;
        let effects = self
            .engine
            .execute(action, ticket.snapshot().to_vec(), ticket.grants().to_vec())
            .unwrap();
        self.broker.commit(ticket, effects, &authority)
    }
}

fn bindings(values: &[BindingValue]) -> Vec<&str> {
    values.iter().map(|value| value.binding.as_str()).collect()
}

#[test]
fn a_set_on_an_absent_location_is_refused_without_a_fault_and_works_once_it_resolves() {
    let mut rig = rig(None, true);
    assert_eq!(rig.start(), Ok(vec!["health".to_owned()]));
    let before = *rig.writes.borrow();
    assert_eq!(
        rig.broker
            .prepare(
                Action::Set {
                    control_id: "health".into(),
                    value: Scalar::Number(5.0)
                },
                &authority()
            )
            .err(),
        Some(BrokerError::Unresolved)
    );
    assert_eq!(*rig.writes.borrow(), before, "a refused set wrote nothing");
    rig.set("gold", Scalar::Number(5.0))
        .expect("the broker is still usable");
    rig.set_cell("health", Some(Scalar::Number(10.0)));
    rig.set("health", Scalar::Number(20.0))
        .expect("a resolved location is settable");
    assert_eq!(rig.value("health"), Some(Scalar::Number(20.0)));
    let report = rig.broker.close();
    assert_eq!(report.status, CleanupStatus::Restored);
    assert_eq!(rig.value("gold"), Some(Scalar::Number(0.0)));
    assert_eq!(rig.value("health"), Some(Scalar::Number(10.0)));
}

#[test]
fn a_strict_start_refuses_an_absent_location_but_can_be_retried() {
    let mut rig = rig(None, false);
    assert_eq!(
        rig.broker.prepare(Action::Start, &authority()).err(),
        Some(BrokerError::Unresolved)
    );
    rig.set_cell("health", Some(Scalar::Number(3.0)));
    assert_eq!(
        rig.start(),
        Ok(vec![]),
        "the refusal did not poison the broker"
    );
}

#[test]
fn a_partial_start_leaves_out_exactly_the_controls_that_touch_an_absent_binding() {
    let mut rig = rig(None, true);
    let authority = authority();
    let ticket = rig.broker.prepare(Action::Start, &authority).unwrap();
    assert_eq!(ticket.unavailable(), ["health".to_owned()]);
    // combo touches health, but flag stays through its own fully resolved control.
    assert_eq!(bindings(ticket.snapshot()), ["flag", "gold"]);
    let mut stale = ticket.snapshot().to_vec();
    stale.push(BindingValue {
        binding: "health".into(),
        value: Scalar::Number(1.0),
    });
    assert_eq!(
        Engine::new(program(SOURCE))
            .unwrap()
            .execute_start_available(stale, vec![], &["health".to_owned()])
            .err(),
        Some(HostError::InvalidState),
        "the engine computes the same narrowed set"
    );
    let effects: Vec<Effect> = vec![BindingValue {
        binding: "health".into(),
        value: Scalar::Number(1.0),
    }];
    assert_eq!(
        rig.broker.commit(ticket, effects, &authority).err(),
        Some(BrokerError::InvalidEffects)
    );
    assert_eq!(
        rig.value("health"),
        None,
        "nothing was written to the absent binding"
    );
}

#[test]
fn an_absent_location_at_commit_writes_nothing_and_keeps_the_session() {
    let mut rig = rig(Some(1.0), true);
    assert_eq!(rig.start(), Ok(vec![]));
    let authority = authority();
    let action = Action::Set {
        control_id: "gold".into(),
        value: Scalar::Number(5.0),
    };
    let ticket = rig.broker.prepare(action.clone(), &authority).unwrap();
    let effects = rig
        .engine
        .execute(action, ticket.snapshot().to_vec(), ticket.grants().to_vec())
        .unwrap();
    rig.set_cell("gold", None);
    assert_eq!(
        rig.broker.commit(ticket, effects, &authority).err(),
        Some(BrokerError::Unresolved)
    );
    rig.set("flag", Scalar::Bool(true))
        .expect("the broker stayed started");
    rig.set_cell("gold", Some(Scalar::Number(0.0)));
    let report = rig.broker.close();
    assert_eq!(report.status, CleanupStatus::Restored);
    assert_eq!(
        rig.value("gold"),
        Some(Scalar::Number(0.0)),
        "gold was never written"
    );
    assert_eq!(rig.value("flag"), Some(Scalar::Bool(false)));
}

#[test]
fn cleanup_never_writes_through_an_absent_location_and_keeps_its_obligation() {
    let mut rig = rig(Some(10.0), true);
    rig.start().unwrap();
    rig.set("health", Scalar::Number(20.0)).unwrap();
    rig.set_cell("health", None);
    let report = rig.broker.close();
    assert_eq!(report.status, CleanupStatus::Incomplete);
    assert_eq!(report.remaining, 1);
    assert_eq!(
        report.conflicts, 0,
        "an absent location is not an external value"
    );
    let observed = rig.broker.observe();
    let health = observed
        .bindings
        .iter()
        .find(|entry| entry.binding == "health")
        .unwrap();
    assert_eq!(health.reading, Reading::Unresolved);
    assert_eq!(health.origin, Origin::Unknown);
    assert!(health.obligated);
    let gold = observed
        .bindings
        .iter()
        .find(|entry| entry.binding == "gold")
        .unwrap();
    assert!(!gold.obligated, "gold was restored and left the journal");
}

#[test]
fn observation_relates_each_value_to_the_journal_without_writing() {
    let mut rig = rig(Some(4.0), true);
    rig.start().unwrap();
    rig.set("flag", Scalar::Bool(true)).unwrap();
    rig.set_cell("gold", Some(Scalar::Number(9.0)));
    let writes = *rig.writes.borrow();
    let observed = rig.broker.observe();
    assert_eq!(*rig.writes.borrow(), writes);
    assert_eq!(observed.state, Some(TargetState::Bound));
    let origin = |binding: &str| {
        observed
            .bindings
            .iter()
            .find(|entry| entry.binding == binding)
            .map(|entry| (entry.reading.clone(), entry.origin))
            .unwrap()
    };
    assert_eq!(
        origin("flag"),
        (Reading::Value(Scalar::Bool(true)), Origin::Owned)
    );
    assert_eq!(
        origin("gold"),
        (Reading::Value(Scalar::Number(9.0)), Origin::External)
    );
    assert_eq!(
        origin("health"),
        (Reading::Value(Scalar::Number(4.0)), Origin::Untouched)
    );
    rig.set("flag", Scalar::Bool(false)).unwrap();
    let observed = rig.broker.observe();
    let flag = observed
        .bindings
        .iter()
        .find(|entry| entry.binding == "flag")
        .unwrap();
    assert_eq!(flag.origin, Origin::Original);
}

#[test]
fn partial_start_is_chosen_before_the_first_prepare_only() {
    let mut rig = rig(Some(1.0), false);
    rig.start().unwrap();
    assert_eq!(
        rig.broker.enable_partial_start(),
        Err(BrokerError::InvalidState)
    );
}

#[test]
fn the_engine_validates_the_unavailable_list_before_running_lua() {
    let mut engine = Engine::new(program(SOURCE)).unwrap();
    assert_eq!(
        engine
            .execute_start_available(vec![], vec![], &["nope".to_owned()])
            .err(),
        Some(HostError::InvalidState)
    );
    assert_eq!(
        engine
            .execute_start_available(vec![], vec![], &["health".to_owned(), "health".to_owned()])
            .err(),
        Some(HostError::InvalidState)
    );
    let snapshot = vec![
        BindingValue {
            binding: "flag".into(),
            value: Scalar::Bool(false),
        },
        BindingValue {
            binding: "gold".into(),
            value: Scalar::Number(3.0),
        },
    ];
    let effects = engine
        .execute_start_available(snapshot, vec![], &["health".to_owned()])
        .expect("refused lists did not poison the engine");
    assert_eq!(
        effects,
        vec![BindingValue {
            binding: "gold".into(),
            value: Scalar::Number(3.0)
        }]
    );

    let reaching = "return {on_start=function(s) return {{binding='health',value=1}} end,on_set=function() return {} end}";
    let mut engine = Engine::new(program(reaching)).unwrap();
    let snapshot = vec![
        BindingValue {
            binding: "flag".into(),
            value: Scalar::Bool(false),
        },
        BindingValue {
            binding: "gold".into(),
            value: Scalar::Number(0.0),
        },
    ];
    assert_eq!(
        engine
            .execute_start_available(snapshot, vec![], &["health".to_owned()])
            .err(),
        Some(HostError::ScriptFailed),
        "on_start cannot reach a binding the partial start left out"
    );
}

#[test]
fn a_conflict_faults_by_default_but_an_owner_session_can_retry() {
    for retryable in [false, true] {
        let mut rig = rig(Some(1.0), true);
        if retryable {
            rig.broker.enable_retryable_conflicts().unwrap();
        }
        rig.start().unwrap();
        let authority = authority();
        let action = Action::Set {
            control_id: "gold".into(),
            value: Scalar::Number(5.0),
        };
        let ticket = rig.broker.prepare(action.clone(), &authority).unwrap();
        let effects = rig
            .engine
            .execute(action, ticket.snapshot().to_vec(), ticket.grants().to_vec())
            .unwrap();
        // The game writes the same cell between our read and our write.
        rig.set_cell("gold", Some(Scalar::Number(3.0)));
        assert_eq!(
            rig.broker.commit(ticket, effects, &authority).err(),
            Some(BrokerError::Conflict)
        );
        assert_eq!(
            rig.value("gold"),
            Some(Scalar::Number(3.0)),
            "a conflict never writes"
        );
        let next = rig.broker.prepare(
            Action::Set {
                control_id: "flag".into(),
                value: Scalar::Bool(true),
            },
            &authority,
        );
        assert_eq!(next.is_ok(), retryable, "retryable={retryable}");
    }
    let mut late = rig(Some(1.0), false);
    late.start().unwrap();
    assert_eq!(
        late.broker.enable_retryable_conflicts(),
        Err(BrokerError::InvalidState)
    );
}
