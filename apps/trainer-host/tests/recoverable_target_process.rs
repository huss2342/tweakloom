#![cfg(windows)]

#[path = "fixtures/recoverable-adapter.rs"]
pub mod adapter;

use adapter::{OwnedTarget, RecoverableAdapter, current_owner};
use tweakloom_trainer_host::{broker::DurableTarget, durable_model::*};

#[test]
fn node_facing_birth_identity_uses_exact_hex_instead_of_an_unsafe_json_number() {
    let identity = adapter::wire::Identity {
        process_id: 42,
        created: u64::MAX,
        instance_id: "b".repeat(64),
        game_id: "fixture-broker".into(),
        game_build: "fixture-build-42".into(),
        mode: "single-player-offline".into(),
        adapter_id: "recoverable-owned-v1".into(),
    };
    let encoded = serde_json::to_value(&identity).unwrap();
    assert_eq!(encoded["created"], "ffffffffffffffff");
    let decoded: adapter::wire::Identity = serde_json::from_value(encoded).unwrap();
    assert_eq!(decoded.created, u64::MAX);
    for invalid in [
        serde_json::json!(u64::MAX),
        serde_json::json!(1.0),
        serde_json::json!("FFFFFFFFFFFFFFFF"),
        serde_json::json!("fffffffffffffff"),
        serde_json::json!("0000000000000000"),
        serde_json::json!("18446744073709551615"),
    ] {
        let mut encoded = serde_json::to_value(&identity).unwrap();
        encoded["created"] = invalid;
        assert!(serde_json::from_value::<adapter::wire::Identity>(encoded).is_err());
    }
}

fn scalar(value: bool) -> ExactScalar {
    ExactScalar::Bool { value }
}
fn target() -> OwnedTarget {
    OwnedTarget::spawn(
        env!("CARGO_BIN_EXE_tweakloom-recoverable-target-fixture"),
        vec![BindingSchema {
            id: "switch".into(),
            value: ExactValueSpec::Toggle { default: false },
        }],
        vec![Observation {
            binding: "switch".into(),
            generation: 0,
            value: scalar(false),
        }],
    )
    .unwrap()
}
fn apply(grant: &GrantIntent, observation: Observation) -> MutationIntent {
    MutationIntent::new(MutationPayload {
        session_id: grant.payload.binding.session_id.clone(),
        target_instance: grant.payload.binding.target_instance.clone(),
        id: MutationId::Apply { sequence: 1 },
        binding: observation.binding,
        expected: VersionedValue {
            generation: observation.generation,
            value: observation.value,
        },
        desired: scalar(true),
    })
    .unwrap()
}
fn handoff(grant: &GrantIntent) -> HandoffIntent {
    HandoffIntent::new(HandoffPayload {
        session_id: grant.payload.binding.session_id.clone(),
        target_instance: grant.payload.binding.target_instance.clone(),
        sequence: 1,
        from_epoch: 1,
        new_owner: current_owner().unwrap(),
        nonce: "e".repeat(64),
    })
    .unwrap()
}
fn restore(grant: &GrantIntent, receipt: &MutationReceipt) -> MutationIntent {
    let MutationResult::Applied { generation, value } = &receipt.result else {
        panic!("expected actual write")
    };
    MutationIntent::new(MutationPayload {
        session_id: grant.payload.binding.session_id.clone(),
        target_instance: grant.payload.binding.target_instance.clone(),
        id: MutationId::Restore {
            binding: "switch".into(),
            last_owned_apply_seq: 1,
        },
        binding: "switch".into(),
        expected: VersionedValue {
            generation: *generation,
            value: value.clone(),
        },
        desired: scalar(false),
    })
    .unwrap()
}

#[test]
fn actual_target_survives_session_eof_and_reconnect_restores_exact_owned_generation() {
    let mut target = target();
    let endpoint = target.endpoint().clone();
    let identity = endpoint.identity.public();
    let mut first = RecoverableAdapter::connect(&endpoint).unwrap();
    let grant = first
        .reserve(
            &identity,
            &"a".repeat(32),
            &current_owner().unwrap(),
            target.schemas(),
        )
        .unwrap();
    first.grant(&identity, &grant).unwrap();
    let original = first
        .observe(&identity, &grant.payload.binding, "switch")
        .unwrap();
    let intent = apply(&grant, original);
    let receipt = first
        .apply(&identity, &grant.payload.binding, &intent)
        .unwrap();
    first.disconnect();
    assert!(target.is_alive().unwrap());
    assert_eq!(target.inspect("switch").unwrap().generation, 1);
    let mut recovered = RecoverableAdapter::connect(&endpoint).unwrap();
    recovered
        .handoff(&identity, &grant.payload.binding, &handoff(&grant))
        .unwrap();
    assert_eq!(
        recovered
            .resolve_or_cancel(&identity, &grant.payload.binding, &intent)
            .unwrap(),
        receipt
    );
    let restoration = restore(&grant, &receipt);
    let receipt = recovered
        .restore(&identity, &grant.payload.binding, &restoration)
        .unwrap();
    assert_eq!(
        recovered
            .restore(&identity, &grant.payload.binding, &restoration)
            .unwrap(),
        receipt
    );
    assert_eq!(target.inspect("switch").unwrap().value, scalar(false));
    let inventory = recovered
        .inventory(&identity, &grant.payload.binding)
        .unwrap();
    let release = ReleaseIntent::new(ReleasePayload {
        session_id: grant.payload.binding.session_id.clone(),
        target_instance: grant.payload.binding.target_instance.clone(),
        apply_frontier: 1,
        originals_sha256: originals_sha256(&inventory.bindings).unwrap(),
    })
    .unwrap();
    let receipt = recovered
        .release(&identity, &grant.payload.binding, &release)
        .unwrap();
    recovered.disconnect();
    let mut again = RecoverableAdapter::connect(&endpoint).unwrap();
    assert_eq!(
        again
            .query_release(&identity, &grant.payload.binding, &release)
            .unwrap(),
        Some(receipt)
    );
    assert!(target.is_alive().unwrap());
    target.retire().unwrap();
}

#[test]
fn actual_same_value_external_write_and_aba_cannot_be_restored_as_owned() {
    let mut target = target();
    let endpoint = target.endpoint().clone();
    let identity = endpoint.identity.public();
    let mut client = RecoverableAdapter::connect(&endpoint).unwrap();
    let grant = client
        .reserve(
            &identity,
            &"a".repeat(32),
            &current_owner().unwrap(),
            target.schemas(),
        )
        .unwrap();
    client.grant(&identity, &grant).unwrap();
    let intent = apply(
        &grant,
        client
            .observe(&identity, &grant.payload.binding, "switch")
            .unwrap(),
    );
    let receipt = client
        .apply(&identity, &grant.payload.binding, &intent)
        .unwrap();
    target.external_write("switch", scalar(false)).unwrap();
    target.external_write("switch", scalar(true)).unwrap();
    client
        .begin_cleanup(&identity, &grant.payload.binding)
        .unwrap();
    assert_eq!(
        client
            .restore(
                &identity,
                &grant.payload.binding,
                &restore(&grant, &receipt)
            )
            .unwrap()
            .result,
        MutationResult::NotApplied {}
    );
    assert_eq!(target.inspect("switch").unwrap().generation, 3);
    assert!(target.is_alive().unwrap());
    client.disconnect();
    target.retire().unwrap();
}

#[test]
fn actual_unseen_cancel_and_reconnect_fence_prevent_delayed_apply() {
    let mut target = target();
    let endpoint = target.endpoint().clone();
    let identity = endpoint.identity.public();
    let mut first = RecoverableAdapter::connect(&endpoint).unwrap();
    let grant = first
        .reserve(
            &identity,
            &"a".repeat(32),
            &current_owner().unwrap(),
            target.schemas(),
        )
        .unwrap();
    first.grant(&identity, &grant).unwrap();
    let intent = apply(
        &grant,
        first
            .observe(&identity, &grant.payload.binding, "switch")
            .unwrap(),
    );
    let mut second = RecoverableAdapter::connect(&endpoint).unwrap();
    second
        .handoff(&identity, &grant.payload.binding, &handoff(&grant))
        .unwrap();
    assert_eq!(
        second
            .resolve_or_cancel(&identity, &grant.payload.binding, &intent)
            .unwrap()
            .result,
        MutationResult::NotApplied {}
    );
    assert!(
        first
            .apply(&identity, &grant.payload.binding, &intent)
            .is_err()
    );
    assert!(
        second
            .apply(&identity, &grant.payload.binding, &intent)
            .is_err()
    );
    assert_eq!(target.inspect("switch").unwrap().generation, 0);
    first.disconnect();
    second.disconnect();
    target.retire().unwrap();
}

#[test]
fn actual_server_identity_and_peer_owner_are_checked_before_grant() {
    let mut target = target();
    let endpoint = target.endpoint().clone();
    let mut wrong = endpoint.clone();
    wrong.identity.created += 1;
    assert!(RecoverableAdapter::connect(&wrong).is_err());
    let identity = endpoint.identity.public();
    let mut client = RecoverableAdapter::connect(&endpoint).unwrap();
    assert_eq!(
        client.birth(&identity).unwrap(),
        ProcessIdentity {
            pid: endpoint.identity.process_id,
            created: endpoint.identity.created
        }
    );
    let mut foreign = identity.clone();
    foreign.game_build = "foreign-build".into();
    assert!(client.birth(&foreign).is_err());
    foreign = identity.clone();
    foreign.instance_id = "f".repeat(64);
    assert!(client.birth(&foreign).is_err());
    let mut owner = current_owner().unwrap();
    owner.created += 1;
    assert!(
        client
            .reserve(&identity, &"a".repeat(32), &owner, target.schemas())
            .is_err()
    );
    assert_eq!(target.inspect("switch").unwrap().generation, 0);
    client.disconnect();
    target.retire().unwrap();
}

#[test]
fn actual_applied_and_terminal_release_receipts_survive_replies_lost_before_ack() {
    use adapter::wire::{Operation, PausePoint};
    let mut target = target();
    let endpoint = target.endpoint().clone();
    let identity = endpoint.identity.public();
    let mut client = RecoverableAdapter::connect(&endpoint).unwrap();
    let grant = client
        .reserve(
            &identity,
            &"a".repeat(32),
            &current_owner().unwrap(),
            target.schemas(),
        )
        .unwrap();
    client.grant(&identity, &grant).unwrap();
    let intent = apply(
        &grant,
        client
            .observe(&identity, &grant.payload.binding, "switch")
            .unwrap(),
    );
    target.pause(Some(PausePoint::Apply)).unwrap();
    client
        .dispatch_without_reply_for_fixture(
            &identity,
            Operation::Apply {
                session: grant.payload.binding.clone(),
                intent: intent.clone(),
            },
        )
        .unwrap();
    let values = target.wait_paused().unwrap();
    assert_eq!(values[0].generation, 1);
    assert_eq!(values[0].value, scalar(true));
    assert!(client.inventory(&identity, &grant.payload.binding).is_err());
    client.disconnect();
    let mut recovered = RecoverableAdapter::connect(&endpoint).unwrap();
    recovered
        .handoff(&identity, &grant.payload.binding, &handoff(&grant))
        .unwrap();
    let receipt = recovered
        .resolve_or_cancel(&identity, &grant.payload.binding, &intent)
        .unwrap();
    assert_eq!(
        receipt.result,
        MutationResult::Applied {
            generation: 1,
            value: scalar(true)
        }
    );
    assert_eq!(target.inspect("switch").unwrap().generation, 1);
    recovered
        .restore(
            &identity,
            &grant.payload.binding,
            &restore(&grant, &receipt),
        )
        .unwrap();
    let inventory = recovered
        .inventory(&identity, &grant.payload.binding)
        .unwrap();
    let release = ReleaseIntent::new(ReleasePayload {
        session_id: grant.payload.binding.session_id.clone(),
        target_instance: grant.payload.binding.target_instance.clone(),
        apply_frontier: 1,
        originals_sha256: originals_sha256(&inventory.bindings).unwrap(),
    })
    .unwrap();
    target.pause(Some(PausePoint::Release)).unwrap();
    recovered
        .dispatch_without_reply_for_fixture(
            &identity,
            Operation::Release {
                session: grant.payload.binding.clone(),
                intent: release.clone(),
            },
        )
        .unwrap();
    let values = target.wait_paused().unwrap();
    assert_eq!(values[0].generation, 2);
    assert_eq!(values[0].value, scalar(false));
    recovered.disconnect();
    let mut final_reader = RecoverableAdapter::connect(&endpoint).unwrap();
    assert!(
        final_reader
            .query_release(&identity, &grant.payload.binding, &release)
            .unwrap()
            .is_some()
    );
    target.pause(None).unwrap();
    assert!(target.is_alive().unwrap());
    final_reader.disconnect();
    target.retire().unwrap();
}

#[test]
fn actual_grant_lost_reply_returns_its_atomic_originals_without_fresh_grant() {
    use adapter::wire::{Operation, PausePoint};
    let mut target = target();
    let endpoint = target.endpoint().clone();
    let identity = endpoint.identity.public();
    let mut client = RecoverableAdapter::connect(&endpoint).unwrap();
    let grant = client
        .reserve(
            &identity,
            &"a".repeat(32),
            &current_owner().unwrap(),
            target.schemas(),
        )
        .unwrap();
    target.pause(Some(PausePoint::Grant)).unwrap();
    client
        .dispatch_without_reply_for_fixture(
            &identity,
            Operation::Grant {
                intent: grant.clone(),
            },
        )
        .unwrap();
    target.wait_paused().unwrap();
    client.disconnect();
    target.external_write("switch", scalar(true)).unwrap();
    let mut recovered = RecoverableAdapter::connect(&endpoint).unwrap();
    let receipt = recovered
        .resolve_or_cancel_grant(&identity, &grant)
        .unwrap();
    assert_eq!(receipt.outcome, GrantOutcome::Granted { epoch: 1 });
    assert_eq!(
        receipt.originals,
        vec![Observation {
            binding: "switch".into(),
            generation: 0,
            value: scalar(false)
        }]
    );
    assert_eq!(target.inspect("switch").unwrap().generation, 1);
    target.pause(None).unwrap();
    recovered.disconnect();
    assert!(target.is_alive().unwrap());
    target.retire().unwrap();
}
