//! Actual owned cooperative child target; no game/process discovery or memory access.
#[path = "fixtures/owned-adapter.rs"]
mod owned_adapter;
use owned_adapter::{Adapter, OwnedTarget};
use serde_json::json;
use sha2::{Digest, Sha256};
use std::time::{Duration, Instant};
use tweakloom_trainer_host::{
    HostError,
    broker::{
        AuthoritySnapshot, Broker, BrokerError, CleanupStatus, SessionContext, Target, TargetState,
    },
    engine::Engine,
    model::{Action, Effect, Program, Scalar},
};
fn owned_target() -> OwnedTarget {
    OwnedTarget::spawn(env!("CARGO_BIN_EXE_tweakloom-owned-target-fixture"))
}

fn program() -> Program {
    let source = "return {on_set=function(id,value) if id=='fail' then error('owned-lua-failure') end; if id=='batch' then return {{binding='a',value=5},{binding='b',value=6}} end; return {{binding=id,value=value}} end}";
    let number = json!({"kind":"number","default":1,"min":-10,"max":10,"step":0.25});
    serde_json::from_value(json!({"abi":"tweakloom-lua54-v1","release_id":"a".repeat(32),"source_sha256":format!("{:x}",Sha256::digest(source.as_bytes())),"source":source,
        "document":{"schema_version":1,"controls":[
            {"id":"a","label":"A","description":"","required_benefits":["basic-tools"],"bindings":["a"],"value":number},
            {"id":"batch","label":"Batch","description":"","required_benefits":["basic-tools"],"bindings":["a","b"],"value":{"kind":"toggle","default":false}},
            {"id":"fail","label":"Fail","description":"","required_benefits":["basic-tools"],"bindings":["a"],"value":{"kind":"toggle","default":false}},
            {"id":"zero","label":"Zero","description":"","required_benefits":[],"bindings":["zero"],"value":{"kind":"number","default":-0.0,"min":-1,"max":1,"step":1}},
            {"id":"enabled","label":"Enabled","description":"","required_benefits":["basic-tools"],"bindings":["enabled"],"value":{"kind":"toggle","default":false}},
            {"id":"note","label":"Note","description":"","required_benefits":["basic-tools"],"bindings":["note"],"value":{"kind":"text","default":"original","max_length":64}}
        ],"bindings":[
            {"id":"a","value":number},{"id":"b","value":{"kind":"number","default":2,"min":-10,"max":10,"step":0.25}},
            {"id":"zero","value":{"kind":"number","default":-0.0,"min":-1,"max":1,"step":1}},
            {"id":"enabled","value":{"kind":"toggle","default":false}},{"id":"note","value":{"kind":"text","default":"original","max_length":64}}
        ]}})).unwrap()
}

fn context() -> SessionContext {
    SessionContext {
        game_id: "fixture-broker".into(),
        game_build: "fixture-build-42".into(),
        permitted_modes: vec!["single-player-offline".into()],
        subject_id: "1".repeat(32),
        deployment_id: "2".repeat(64),
    }
}

fn authority() -> AuthoritySnapshot {
    let now = Instant::now();
    AuthoritySnapshot {
        release_id: "a".repeat(32),
        subject_id: "1".repeat(32),
        deployment_id: "2".repeat(64),
        revision: 1,
        grants: vec!["basic-tools".into()],
        issued_at: now,
        valid_until: now + Duration::from_secs(30),
    }
}

fn set(control: &str, value: Scalar) -> Action {
    Action::Set {
        control_id: control.into(),
        value,
    }
}

fn apply(
    broker: &mut Broker<Adapter>,
    engine: &mut Engine,
    action: Action,
    authority: &AuthoritySnapshot,
) -> Result<(), BrokerError> {
    let ticket = broker.prepare(action, authority)?;
    let effects = engine
        .execute(
            ticket.action().clone(),
            ticket.snapshot().to_vec(),
            ticket.grants().to_vec(),
        )
        .expect("Owned Lua proposal");
    broker.commit(ticket, effects, authority)
}

fn started(target: &OwnedTarget) -> (Broker<Adapter>, Engine) {
    let p = program();
    let mut engine = Engine::new(p.clone()).unwrap();
    let mut broker = Broker::new(
        p,
        context(),
        target.identity.public(),
        target.adapter.clone(),
    )
    .unwrap();
    apply(&mut broker, &mut engine, Action::Start, &authority()).unwrap();
    (broker, engine)
}

fn bits(value: &Scalar) -> u64 {
    let Scalar::Number(number) = value else {
        panic!("Expected owned numeric fixture value")
    };
    number.to_bits()
}

#[test]
fn actual_lua_proposals_write_typed_values_and_independent_close_restores_first_baselines() {
    let target = owned_target();
    let before = target.values();
    let (mut broker, mut engine) = started(&target);
    for (id, value) in [
        ("a", Scalar::Number(3.25)),
        ("a", Scalar::Number(4.5)),
        ("enabled", Scalar::Bool(true)),
        ("note", Scalar::String("owned change".into())),
    ] {
        apply(
            &mut broker,
            &mut engine,
            set(id, value.clone()),
            &authority(),
        )
        .unwrap();
        assert_eq!(target.values()[id], value);
    }
    let report = broker.close();
    assert_eq!(report.status, CleanupStatus::Restored);
    assert_eq!(report.remaining, 0);
    assert_eq!(report.restored, 3);
    assert_eq!(target.values(), before);
}

#[test]
fn independent_cleanup_survives_poisoned_lua_and_pending_ticket() {
    let target = owned_target();
    let (mut broker, mut engine) = started(&target);
    apply(
        &mut broker,
        &mut engine,
        set("a", Scalar::Number(4.0)),
        &authority(),
    )
    .unwrap();
    let ticket = broker
        .prepare(set("fail", Scalar::Bool(true)), &authority())
        .unwrap();
    assert_eq!(
        engine.execute(
            ticket.action().clone(),
            ticket.snapshot().to_vec(),
            ticket.grants().to_vec()
        ),
        Err(HostError::ScriptFailed)
    );
    let report = broker.close();
    assert_eq!(report.status, CleanupStatus::Restored);
    assert_eq!(report.remaining, 0);
    assert_eq!(target.values()["a"], Scalar::Number(1.0));
    assert_eq!(
        engine.execute(Action::Stop, vec![], vec![]),
        Err(HostError::InvalidState)
    );
}

#[test]
fn lost_authority_faults_new_writes_but_cannot_prevent_independent_restore() {
    let target = owned_target();
    let (mut broker, mut engine) = started(&target);
    apply(
        &mut broker,
        &mut engine,
        set("a", Scalar::Number(3.0)),
        &authority(),
    )
    .unwrap();
    let ticket = broker
        .prepare(set("a", Scalar::Number(4.0)), &authority())
        .unwrap();
    let effects = engine
        .execute(
            ticket.action().clone(),
            ticket.snapshot().to_vec(),
            ticket.grants().to_vec(),
        )
        .unwrap();
    let mut expired = authority();
    expired.issued_at = Instant::now() - Duration::from_secs(2);
    expired.valid_until = Instant::now() - Duration::from_secs(1);
    assert_eq!(
        broker.commit(ticket, effects, &expired),
        Err(BrokerError::InvalidAuthority)
    );
    assert_eq!(target.values()["a"], Scalar::Number(3.0));
    assert_eq!(broker.close().status, CleanupStatus::Restored);
    assert_eq!(target.values()["a"], Scalar::Number(1.0));
}

#[test]
fn stale_snapshot_conflict_never_clobbers_external_change_or_claims_ownership() {
    let target = owned_target();
    let (mut broker, mut engine) = started(&target);
    let ticket = broker
        .prepare(set("a", Scalar::Number(4.0)), &authority())
        .unwrap();
    let effects = engine
        .execute(
            ticket.action().clone(),
            ticket.snapshot().to_vec(),
            ticket.grants().to_vec(),
        )
        .unwrap();
    target.external("a", Scalar::Number(7.0));
    assert_eq!(
        broker.commit(ticket, effects, &authority()),
        Err(BrokerError::Conflict)
    );
    assert_eq!(target.values()["a"], Scalar::Number(7.0));
    let report = broker.close();
    assert_eq!(report.status, CleanupStatus::Restored);
    assert_eq!(report.remaining, 0);
    assert_eq!(target.values()["a"], Scalar::Number(7.0));
}

#[test]
fn ambiguous_post_write_error_remains_owned_and_restorable() {
    let target = owned_target();
    let (mut broker, mut engine) = started(&target);
    target.fault("a", "write_then_error");
    assert_eq!(
        apply(
            &mut broker,
            &mut engine,
            set("a", Scalar::Number(4.0)),
            &authority()
        ),
        Err(BrokerError::TargetUnavailable)
    );
    assert_eq!(target.values()["a"], Scalar::Number(4.0));
    let report = broker.close();
    assert_eq!(report.status, CleanupStatus::Restored);
    assert_eq!(report.restored, 1);
    assert_eq!(report.remaining, 0);
    assert_eq!(target.values()["a"], Scalar::Number(1.0));
}

#[test]
fn partial_batch_preserves_earlier_write_journal_and_restores_without_lua() {
    let target = owned_target();
    let (mut broker, mut engine) = started(&target);
    target.fault("b", "before_write");
    assert_eq!(
        apply(
            &mut broker,
            &mut engine,
            set("batch", Scalar::Bool(true)),
            &authority()
        ),
        Err(BrokerError::TargetUnavailable)
    );
    let values = target.values();
    assert_eq!(values["a"], Scalar::Number(5.0));
    assert_eq!(values["b"], Scalar::Number(2.0));
    let report = broker.close();
    assert_eq!(report.status, CleanupStatus::Restored);
    // Both obligations are resolved: A is restored, B is proven already original.
    assert_eq!(report.restored, 2);
    assert_eq!(report.remaining, 0);
    let values = target.values();
    assert_eq!(values["a"], Scalar::Number(1.0));
    assert_eq!(values["b"], Scalar::Number(2.0));
}

#[test]
fn cleanup_confirmation_error_keeps_obligation_until_retry_proves_original() {
    let target = owned_target();
    let (mut broker, mut engine) = started(&target);
    apply(
        &mut broker,
        &mut engine,
        set("a", Scalar::Number(3.0)),
        &authority(),
    )
    .unwrap();
    target.fault("a", "write_then_read_error");
    let report = broker.close();
    assert_eq!(report.status, CleanupStatus::Incomplete);
    assert_eq!(report.remaining, 1);
    assert_eq!(target.values()["a"], Scalar::Number(1.0));
    let report = broker.close();
    assert_eq!(report.status, CleanupStatus::Restored);
    assert_eq!(report.remaining, 0);
}

#[test]
fn external_cleanup_conflict_stays_incomplete_until_actual_held_child_exits() {
    let target = owned_target();
    let (mut broker, mut engine) = started(&target);
    apply(
        &mut broker,
        &mut engine,
        set("a", Scalar::Number(3.0)),
        &authority(),
    )
    .unwrap();
    target.external("a", Scalar::Number(7.0));
    let report = broker.close();
    assert_eq!(report.status, CleanupStatus::Incomplete);
    assert_eq!(report.remaining, 1);
    assert_eq!(report.conflicts, 1);
    assert_eq!(target.values()["a"], Scalar::Number(7.0));
    target.retire();
    let report = broker.close();
    assert_eq!(report.status, CleanupStatus::TargetRetired);
    assert_eq!(report.remaining, 0);
}

#[test]
fn confirmed_retirement_is_evidence_only_for_the_exact_original_child_identity() {
    let target = owned_target();
    let mut adapter = target.adapter.clone();
    let original = target.identity.public();
    assert_eq!(adapter.state(&original), Ok(TargetState::Bound));
    target.retire();
    let mut wrong_instance = original.clone();
    wrong_instance.instance_id = "f".repeat(64);
    assert_ne!(wrong_instance.instance_id, original.instance_id);
    assert_eq!(adapter.state(&wrong_instance), Ok(TargetState::Changed));
    let mut wrong_process = original.clone();
    wrong_process.process_id = original.process_id.checked_add(1).unwrap();
    assert_eq!(adapter.state(&wrong_process), Ok(TargetState::Changed));
    assert_eq!(adapter.state(&original), Ok(TargetState::Retired));
}

#[test]
fn identity_change_inside_cas_is_denied_even_after_parent_preflight_state_check() {
    let target = owned_target();
    let (mut broker, mut engine) = started(&target);
    target.fault("a", "change_identity");
    assert_eq!(
        apply(
            &mut broker,
            &mut engine,
            set("a", Scalar::Number(4.0)),
            &authority()
        ),
        Err(BrokerError::TargetUnavailable)
    );
    assert_eq!(target.values()["a"], Scalar::Number(1.0));
    assert_eq!(broker.close().status, CleanupStatus::Incomplete);
    target.retire();
    assert_eq!(broker.close().status, CleanupStatus::TargetRetired);
}

#[test]
fn signed_zero_is_compared_by_exact_bits_within_the_actual_target_cas() {
    let target = owned_target();
    let (mut broker, mut engine) = started(&target);
    assert_eq!(bits(&target.values()["zero"]), (-0.0_f64).to_bits());
    let ticket = broker
        .prepare(set("zero", Scalar::Number(1.0)), &authority())
        .unwrap();
    let effects = engine
        .execute(
            ticket.action().clone(),
            ticket.snapshot().to_vec(),
            ticket.grants().to_vec(),
        )
        .unwrap();
    target.external("zero", Scalar::Number(0.0));
    assert_eq!(
        broker.commit(ticket, effects, &authority()),
        Err(BrokerError::Conflict)
    );
    assert_eq!(bits(&target.values()["zero"]), 0.0_f64.to_bits());
    assert_eq!(broker.close().status, CleanupStatus::Restored);
}

#[test]
fn denied_or_malformed_proposals_cannot_write_to_the_owned_target() {
    let target = owned_target();
    let before = target.values();
    let p = program();
    let mut engine = Engine::new(p.clone()).unwrap();
    let mut broker = Broker::new(
        p,
        context(),
        target.identity.public(),
        target.adapter.clone(),
    )
    .unwrap();
    let mut denied = authority();
    denied.grants.clear();
    apply(&mut broker, &mut engine, Action::Start, &denied).unwrap();
    assert!(matches!(
        broker.prepare(set("a", Scalar::Number(4.0)), &denied),
        Err(BrokerError::AccessDenied)
    ));
    let ticket = broker
        .prepare(set("zero", Scalar::Number(1.0)), &denied)
        .unwrap();
    let effects = vec![Effect {
        binding: "a".into(),
        value: Scalar::Number(4.0),
    }];
    assert_eq!(
        broker.commit(ticket, effects, &denied),
        Err(BrokerError::InvalidEffects)
    );
    assert_eq!(target.values(), before);
    assert_eq!(broker.close().status, CleanupStatus::Restored);
}

#[test]
fn wrong_mode_context_cannot_bind_and_changed_live_mode_never_allows_restore_writes() {
    let target = owned_target();
    let before = target.values();
    let mut wrong = context();
    wrong.permitted_modes = vec!["other-mode".into()];
    assert!(matches!(
        Broker::new(
            program(),
            wrong,
            target.identity.public(),
            target.adapter.clone()
        ),
        Err(BrokerError::InvalidContext)
    ));
    assert_eq!(target.values(), before);
    let (mut broker, mut engine) = started(&target);
    apply(
        &mut broker,
        &mut engine,
        set("a", Scalar::Number(3.0)),
        &authority(),
    )
    .unwrap();
    target.command(json!({"op":"mode","mode":"other-mode"}));
    let report = broker.close();
    assert_eq!(report.status, CleanupStatus::Incomplete);
    assert_eq!(report.remaining, 1);
    assert_eq!(target.values()["a"], Scalar::Number(3.0));
    target.retire();
    assert_eq!(broker.close().status, CleanupStatus::TargetRetired);
}
