#[path = "fixtures/recoverable-target-state.rs"]
mod target;

use target::{State, StateError};
use tweakloom_trainer_host::durable_model::*;

fn value(value: bool) -> ExactScalar {
    ExactScalar::Bool { value }
}

fn connect(state: &mut State, pid: u32) -> target::Connection {
    state
        .connect(ProcessIdentity {
            pid,
            created: u64::from(pid) + 100,
        })
        .unwrap()
}

fn fixture(count: usize, generation: u64) -> State {
    let schemas = (0..count)
        .map(|n| BindingSchema {
            id: format!("binding-{n}"),
            value: ExactValueSpec::Toggle { default: false },
        })
        .collect();
    let values = (0..count)
        .map(|n| Observation {
            binding: format!("binding-{n}"),
            generation,
            value: value(false),
        })
        .collect();
    State::new(&"b".repeat(64), schemas, values).unwrap()
}

fn grant(state: &State, character: char) -> GrantIntent {
    GrantIntent::new(GrantPayload {
        binding: SessionBinding {
            session_id: character.to_string().repeat(32),
            target_instance: "b".repeat(64),
            capability: "c".repeat(64),
        },
        bindings: state
            .schemas()
            .iter()
            .map(|schema| schema.id.clone())
            .collect(),
        schemas_sha256: schemas_sha256(state.schemas()).unwrap(),
        owner: ProcessIdentity {
            pid: 100,
            created: 200,
        },
        reservation_nonce: "d".repeat(64),
    })
    .unwrap()
}

fn active(state: &mut State) -> (GrantIntent, target::Connection) {
    let intent = grant(state, 'a');
    state.reserve(&intent).unwrap();
    let connection = connect(state, 100);
    assert_eq!(
        state.grant(&connection, &intent).unwrap().outcome,
        GrantOutcome::Granted { epoch: 1 }
    );
    (intent, connection)
}

fn mutation(
    grant: &GrantIntent,
    sequence: u64,
    binding: &str,
    expected: Observation,
    desired: bool,
) -> MutationIntent {
    MutationIntent::new(MutationPayload {
        session_id: grant.payload.binding.session_id.clone(),
        target_instance: grant.payload.binding.target_instance.clone(),
        id: MutationId::Apply { sequence },
        binding: binding.into(),
        expected: VersionedValue {
            generation: expected.generation,
            value: expected.value,
        },
        desired: value(desired),
    })
    .unwrap()
}

fn restore(grant: &GrantIntent, sequence: u64, expected: Observation) -> MutationIntent {
    MutationIntent::new(MutationPayload {
        session_id: grant.payload.binding.session_id.clone(),
        target_instance: grant.payload.binding.target_instance.clone(),
        id: MutationId::Restore {
            binding: expected.binding.clone(),
            last_owned_apply_seq: sequence,
        },
        binding: expected.binding,
        expected: VersionedValue {
            generation: expected.generation,
            value: expected.value,
        },
        desired: value(false),
    })
    .unwrap()
}

fn handoff(grant: &GrantIntent, sequence: u64, epoch: u64) -> HandoffIntent {
    HandoffIntent::new(HandoffPayload {
        session_id: grant.payload.binding.session_id.clone(),
        target_instance: grant.payload.binding.target_instance.clone(),
        sequence,
        from_epoch: epoch,
        new_owner: ProcessIdentity {
            pid: 101,
            created: 201,
        },
        nonce: "e".repeat(64),
    })
    .unwrap()
}

fn release(grant: &GrantIntent, inventory: &Inventory) -> ReleaseIntent {
    ReleaseIntent::new(ReleasePayload {
        session_id: grant.payload.binding.session_id.clone(),
        target_instance: grant.payload.binding.target_instance.clone(),
        apply_frontier: inventory.apply_frontier,
        originals_sha256: originals_sha256(&inventory.bindings).unwrap(),
    })
    .unwrap()
}

#[test]
fn constructor_rejects_duplicate_missing_invalid_and_mismatched_values() {
    let schema = BindingSchema {
        id: "binding-0".into(),
        value: ExactValueSpec::Toggle { default: false },
    };
    let original = Observation {
        binding: "binding-0".into(),
        generation: 0,
        value: value(false),
    };
    assert!(
        State::new(
            &"b".repeat(64),
            vec![schema.clone(), schema.clone()],
            vec![original.clone()]
        )
        .is_err()
    );
    assert!(State::new(&"b".repeat(64), vec![schema.clone()], vec![]).is_err());
    let mut wrong = original.clone();
    wrong.value = ExactScalar::String {
        value: "false".into(),
    };
    assert!(State::new(&"b".repeat(64), vec![schema.clone()], vec![wrong]).is_err());
    assert!(State::new("wrong", vec![schema], vec![original]).is_err());
    assert!(State::new(&"b".repeat(64), vec![], vec![]).is_err());
}

#[test]
fn reservations_are_nonexclusive_and_only_one_exact_grant_takes_custody() {
    let mut state = fixture(1, 0);
    let first = grant(&state, 'a');
    let second = grant(&state, 'e');
    state.reserve(&first).unwrap();
    state.reserve(&second).unwrap();
    let one = connect(&mut state, 100);
    let two = connect(&mut state, 100);
    let receipt = state.grant(&one, &first).unwrap();
    receipt.validate_for(&first).unwrap();
    assert_eq!(state.grant(&two, &second), Err(StateError::Conflict));
    assert_eq!(
        state.query_grant(&second).unwrap().outcome,
        GrantOutcome::Unknown {}
    );
    assert_eq!(state.grant(&two, &first).unwrap(), receipt);
    assert!(
        state
            .observe(&two, &first.payload.binding, "binding-0")
            .is_err()
    );
    assert_eq!(
        state
            .observe(&one, &first.payload.binding, "binding-0")
            .unwrap()
            .generation,
        0
    );
}

#[test]
fn grant_cancellation_is_a_permanent_exact_tombstone_even_without_reservation() {
    let mut state = fixture(1, 0);
    let intent = grant(&state, 'a');
    assert_eq!(
        state.query_grant(&intent).unwrap().outcome,
        GrantOutcome::Unknown {}
    );
    let cancelled = state.cancel_grant(&intent).unwrap();
    assert_eq!(cancelled.outcome, GrantOutcome::CancelledNeverGranted {});
    assert_eq!(state.cancel_grant(&intent).unwrap(), cancelled);
    let connection = connect(&mut state, 100);
    assert!(state.reserve(&intent).is_err());
    assert!(state.grant(&connection, &intent).is_err());
    let mut changed = intent.payload.clone();
    changed.reservation_nonce = "e".repeat(64);
    assert!(
        state
            .cancel_grant(&GrantIntent::new(changed).unwrap())
            .is_err()
    );
}

#[test]
fn apply_and_receipt_are_atomic_and_replay_does_not_write_twice() {
    let mut state = fixture(1, 0);
    let (grant, connection) = active(&mut state);
    let intent = mutation(
        &grant,
        1,
        "binding-0",
        state.inspect("binding-0").unwrap(),
        true,
    );
    let first = state
        .apply(&connection, &grant.payload.binding, &intent)
        .unwrap();
    first.validate_for(&intent).unwrap();
    assert_eq!(
        first.result,
        MutationResult::Applied {
            generation: 1,
            value: value(true)
        }
    );
    assert_eq!(
        state
            .apply(&connection, &grant.payload.binding, &intent)
            .unwrap(),
        first
    );
    assert_eq!(state.inspect("binding-0").unwrap().generation, 1);
    let mut different = intent.payload.clone();
    different.desired = value(false);
    assert!(
        state
            .apply(
                &connection,
                &grant.payload.binding,
                &MutationIntent::new(different).unwrap()
            )
            .is_err()
    );
    let gap = mutation(
        &grant,
        3,
        "binding-0",
        state.inspect("binding-0").unwrap(),
        false,
    );
    assert!(
        state
            .apply(&connection, &grant.payload.binding, &gap)
            .is_err()
    );
    assert_eq!(
        state
            .inventory(&connection, &grant.payload.binding)
            .unwrap()
            .apply_frontier,
        1
    );
}

#[test]
fn cancel_unseen_apply_consumes_sequence_and_delayed_apply_cannot_write() {
    let mut state = fixture(1, 0);
    let (grant, connection) = active(&mut state);
    let intent = mutation(
        &grant,
        1,
        "binding-0",
        state.inspect("binding-0").unwrap(),
        true,
    );
    let receipt = state
        .resolve_or_cancel(&connection, &grant.payload.binding, &intent)
        .unwrap();
    assert_eq!(receipt.result, MutationResult::NotApplied {});
    assert_eq!(
        state
            .apply(&connection, &grant.payload.binding, &intent)
            .unwrap(),
        receipt
    );
    assert_eq!(state.inspect("binding-0").unwrap().generation, 0);
    let next = mutation(
        &grant,
        2,
        "binding-0",
        state.inspect("binding-0").unwrap(),
        true,
    );
    assert!(matches!(
        state
            .apply(&connection, &grant.payload.binding, &next)
            .unwrap()
            .result,
        MutationResult::Applied { .. }
    ));
}

#[test]
fn same_value_external_writes_and_aba_never_match_an_old_generation() {
    let mut state = fixture(1, 0);
    let (grant, connection) = active(&mut state);
    let original = state.inspect("binding-0").unwrap();
    state.external_write("binding-0", value(false)).unwrap();
    state.external_write("binding-0", value(true)).unwrap();
    state.external_write("binding-0", value(false)).unwrap();
    assert_eq!(state.inspect("binding-0").unwrap().generation, 3);
    let intent = mutation(&grant, 1, "binding-0", original, true);
    assert_eq!(
        state
            .apply(&connection, &grant.payload.binding, &intent)
            .unwrap()
            .result,
        MutationResult::NotApplied {}
    );
    assert_eq!(state.inspect("binding-0").unwrap().value, value(false));
}

#[test]
fn foreign_generation_cannot_be_restored_even_when_candidate_bits_match() {
    let mut state = fixture(1, 0);
    let (grant, connection) = active(&mut state);
    let apply = mutation(
        &grant,
        1,
        "binding-0",
        state.inspect("binding-0").unwrap(),
        true,
    );
    state
        .apply(&connection, &grant.payload.binding, &apply)
        .unwrap();
    let owned = state.inspect("binding-0").unwrap();
    state.external_write("binding-0", value(false)).unwrap();
    state.external_write("binding-0", value(true)).unwrap();
    state
        .begin_cleanup(&connection, &grant.payload.binding)
        .unwrap();
    let intent = restore(&grant, 1, owned);
    assert_eq!(
        state
            .restore(&connection, &grant.payload.binding, &intent)
            .unwrap()
            .result,
        MutationResult::NotApplied {}
    );
    assert_eq!(state.inspect("binding-0").unwrap().generation, 3);
    let inventory = state
        .inventory(&connection, &grant.payload.binding)
        .unwrap();
    assert!(
        state
            .release(
                &connection,
                &grant.payload.binding,
                &release(&grant, &inventory)
            )
            .is_err()
    );
}

#[test]
fn cleanup_is_irreversible_and_restore_is_idempotent_across_transport_handoff() {
    let mut state = fixture(1, 0);
    let (grant, connection) = active(&mut state);
    let apply = mutation(
        &grant,
        1,
        "binding-0",
        state.inspect("binding-0").unwrap(),
        true,
    );
    state
        .apply(&connection, &grant.payload.binding, &apply)
        .unwrap();
    let intent = restore(&grant, 1, state.inspect("binding-0").unwrap());
    assert!(
        state
            .restore(&connection, &grant.payload.binding, &intent)
            .is_err()
    );
    state
        .begin_cleanup(&connection, &grant.payload.binding)
        .unwrap();
    let restored = state
        .restore(&connection, &grant.payload.binding, &intent)
        .unwrap();
    assert_eq!(
        state
            .restore(&connection, &grant.payload.binding, &intent)
            .unwrap(),
        restored
    );
    let two = connect(&mut state, 101);
    let handoff = handoff(&grant, 1, 1);
    state
        .handoff(&two, &grant.payload.binding, &handoff)
        .unwrap();
    assert_eq!(
        state
            .restore(&two, &grant.payload.binding, &intent)
            .unwrap(),
        restored
    );
    assert_eq!(state.inspect("binding-0").unwrap().generation, 2);
    let next = mutation(
        &grant,
        2,
        "binding-0",
        state.inspect("binding-0").unwrap(),
        true,
    );
    assert!(state.apply(&two, &grant.payload.binding, &next).is_err());
    let inventory = state.inventory(&two, &grant.payload.binding).unwrap();
    assert!(inventory.cleanup);
    assert_eq!(inventory.restore_receipts, vec![restored]);
}

#[test]
fn handoff_lost_ack_is_queryable_and_rebinding_never_revives_an_old_socket() {
    let mut state = fixture(1, 0);
    let (grant, one) = active(&mut state);
    let intent = handoff(&grant, 1, 1);
    let two = connect(&mut state, 101);
    let receipt = state
        .handoff(&two, &grant.payload.binding, &intent)
        .unwrap();
    receipt.validate_for(&intent).unwrap();
    assert_eq!(
        state
            .query_handoff(&grant.payload.binding, &intent)
            .unwrap(),
        Some(receipt.clone())
    );
    assert!(
        state
            .observe(&one, &grant.payload.binding, "binding-0")
            .is_err()
    );
    let three = connect(&mut state, 101);
    assert_eq!(
        state
            .handoff(&three, &grant.payload.binding, &intent)
            .unwrap(),
        receipt
    );
    assert!(
        state
            .observe(&two, &grant.payload.binding, "binding-0")
            .is_err()
    );
    assert!(
        state
            .handoff(&one, &grant.payload.binding, &intent)
            .is_err()
    );
    let next = handoff(&grant, 2, 2);
    let four = connect(&mut state, 101);
    state.handoff(&four, &grant.payload.binding, &next).unwrap();
    assert!(
        state
            .handoff(&three, &grant.payload.binding, &intent)
            .is_err()
    );
    assert!(
        state
            .query_handoff(&grant.payload.binding, &intent)
            .is_err()
    );
    assert_eq!(
        state
            .inventory(&four, &grant.payload.binding)
            .unwrap()
            .epoch,
        3
    );
}

#[test]
fn recovery_handoff_atomically_rejects_delayed_apply_before_any_cleanup_call() {
    let mut state = fixture(1, 0);
    let (grant, one) = active(&mut state);
    let pending = mutation(
        &grant,
        1,
        "binding-0",
        state.inspect("binding-0").unwrap(),
        true,
    );
    let two = connect(&mut state, 101);
    state
        .handoff(&two, &grant.payload.binding, &handoff(&grant, 1, 1))
        .unwrap();
    assert!(state.apply(&one, &grant.payload.binding, &pending).is_err());
    assert!(state.apply(&two, &grant.payload.binding, &pending).is_err());
    assert_eq!(
        state
            .resolve_or_cancel(&two, &grant.payload.binding, &pending)
            .unwrap()
            .result,
        MutationResult::NotApplied {}
    );
    assert_eq!(state.inspect("binding-0").unwrap().generation, 0);
    assert!(
        state
            .inventory(&two, &grant.payload.binding)
            .unwrap()
            .cleanup
    );
}

#[test]
fn wrong_capability_target_schema_digest_and_connection_cannot_observe_or_write() {
    let mut state = fixture(1, 0);
    let (grant, connection) = active(&mut state);
    let stranger = connect(&mut state, 100);
    assert!(state.inventory(&stranger, &grant.payload.binding).is_err());
    let mut wrong = grant.payload.binding.clone();
    wrong.capability = "f".repeat(64);
    assert!(state.observe(&connection, &wrong, "binding-0").is_err());
    wrong = grant.payload.binding.clone();
    wrong.target_instance = "f".repeat(64);
    assert!(state.inventory(&connection, &wrong).is_err());
    let mut pending = grant.payload.clone();
    pending.binding.session_id = "e".repeat(32);
    pending.schemas_sha256 = "f".repeat(64);
    assert!(state.reserve(&GrantIntent::new(pending).unwrap()).is_err());
}

#[test]
fn all_ten_thousand_apply_slots_leave_a_restore_slot_for_every_binding() {
    let mut state = fixture(MAX_BINDINGS, 0);
    let (grant, connection) = active(&mut state);
    let mut last = vec![0; MAX_BINDINGS];
    for sequence in 1..=MAX_APPLY_OPERATIONS {
        let index = (sequence as usize - 1) % MAX_BINDINGS;
        let binding = format!("binding-{index}");
        let observed = state.inspect(&binding).unwrap();
        let desired = !matches!(&observed.value, ExactScalar::Bool { value: true });
        let intent = mutation(&grant, sequence, &binding, observed, desired);
        state
            .apply(&connection, &grant.payload.binding, &intent)
            .unwrap();
        last[index] = sequence;
    }
    state
        .begin_cleanup(&connection, &grant.payload.binding)
        .unwrap();
    for (index, sequence) in last.into_iter().enumerate() {
        let binding = format!("binding-{index}");
        let intent = restore(&grant, sequence, state.inspect(&binding).unwrap());
        let receipt = state
            .restore(&connection, &grant.payload.binding, &intent)
            .unwrap();
        assert!(matches!(receipt.result, MutationResult::Applied { .. }));
        assert_eq!(
            state
                .restore(&connection, &grant.payload.binding, &intent)
                .unwrap(),
            receipt
        );
    }
    let inventory = state
        .inventory(&connection, &grant.payload.binding)
        .unwrap();
    assert_eq!(inventory.apply_frontier, 10_000);
    assert_eq!(inventory.restore_receipts.len(), 128);
    state
        .release(
            &connection,
            &grant.payload.binding,
            &release(&grant, &inventory),
        )
        .unwrap();
}

#[test]
fn generation_space_is_reserved_before_apply_and_never_wraps() {
    let mut state = fixture(1, u64::MAX - 2);
    let (grant, connection) = active(&mut state);
    let intent = mutation(
        &grant,
        1,
        "binding-0",
        state.inspect("binding-0").unwrap(),
        true,
    );
    state
        .apply(&connection, &grant.payload.binding, &intent)
        .unwrap();
    state
        .begin_cleanup(&connection, &grant.payload.binding)
        .unwrap();
    let intent = restore(&grant, 1, state.inspect("binding-0").unwrap());
    state
        .restore(&connection, &grant.payload.binding, &intent)
        .unwrap();
    assert_eq!(state.inspect("binding-0").unwrap().generation, u64::MAX);
    assert!(state.external_write("binding-0", value(false)).is_err());
    assert_eq!(state.inspect("binding-0").unwrap().generation, u64::MAX);
}

#[test]
fn terminal_release_receipt_survives_lost_ack_and_another_session() {
    let mut state = fixture(1, 0);
    let (first, one) = active(&mut state);
    state.begin_cleanup(&one, &first.payload.binding).unwrap();
    let inventory = state.inventory(&one, &first.payload.binding).unwrap();
    let intent = release(&first, &inventory);
    let receipt = state
        .release(&one, &first.payload.binding, &intent)
        .unwrap();
    receipt.validate_for(&intent).unwrap();
    assert_eq!(
        state
            .query_release(&first.payload.binding, &intent)
            .unwrap(),
        Some(receipt.clone())
    );
    assert!(
        state
            .observe(&one, &first.payload.binding, "binding-0")
            .is_err()
    );
    let second = grant(&state, 'e');
    state.reserve(&second).unwrap();
    let two = connect(&mut state, 100);
    state.grant(&two, &second).unwrap();
    state.external_write("binding-0", value(true)).unwrap();
    assert_eq!(
        state
            .query_release(&first.payload.binding, &intent)
            .unwrap(),
        Some(receipt)
    );
    assert!(
        state
            .release(&one, &first.payload.binding, &intent)
            .is_err()
    );
}

#[test]
fn foreign_change_after_restore_blocks_release_instead_of_using_equal_bits() {
    let mut state = fixture(1, 0);
    let (grant, connection) = active(&mut state);
    let apply = mutation(
        &grant,
        1,
        "binding-0",
        state.inspect("binding-0").unwrap(),
        true,
    );
    state
        .apply(&connection, &grant.payload.binding, &apply)
        .unwrap();
    state
        .begin_cleanup(&connection, &grant.payload.binding)
        .unwrap();
    let intent = restore(&grant, 1, state.inspect("binding-0").unwrap());
    state
        .restore(&connection, &grant.payload.binding, &intent)
        .unwrap();
    let inventory = state
        .inventory(&connection, &grant.payload.binding)
        .unwrap();
    let release = release(&grant, &inventory);
    state.external_write("binding-0", value(false)).unwrap();
    assert!(
        state
            .inventory(&connection, &grant.payload.binding)
            .is_err()
    );
    assert!(
        state
            .release(&connection, &grant.payload.binding, &release)
            .is_err()
    );
}

#[test]
fn a_connection_cannot_be_used_against_another_state_or_adopt_a_foreign_generation() {
    let mut first = fixture(1, 0);
    let (_, connection) = active(&mut first);
    let mut second = fixture(1, 0);
    let (grant, actual) = active(&mut second);
    assert!(
        second
            .observe(&connection, &grant.payload.binding, "binding-0")
            .is_err()
    );
    let foreign = second.external_write("binding-0", value(false)).unwrap();
    let intent = mutation(&grant, 1, "binding-0", foreign, true);
    assert!(
        second
            .apply(&actual, &grant.payload.binding, &intent)
            .is_err()
    );
    assert_eq!(second.inspect("binding-0").unwrap().generation, 1);
    assert_eq!(
        second
            .inventory(&actual, &grant.payload.binding)
            .unwrap()
            .apply_frontier,
        0
    );
}

#[test]
fn reservation_and_terminal_history_capacity_are_bounded_without_eviction() {
    let mut state = fixture(1, 0);
    for index in 0..target::MAX_SESSION_RECORDS {
        let mut payload = grant(&state, 'a').payload;
        payload.binding.session_id = format!("{index:032x}");
        let intent = GrantIntent::new(payload).unwrap();
        state.cancel_grant(&intent).unwrap();
    }
    let intent = grant(&state, 'f');
    assert_eq!(state.reserve(&intent), Err(StateError::Capacity));
    assert_eq!(state.cancel_grant(&intent), Err(StateError::Capacity));
    assert_eq!(
        state.query_grant(&intent).unwrap().outcome,
        GrantOutcome::Unknown {}
    );
}

#[test]
fn grant_requires_the_exact_peer_birth_identity_bound_to_the_connection() {
    let mut state = fixture(1, 0);
    let intent = grant(&state, 'a');
    state.reserve(&intent).unwrap();
    let wrong = connect(&mut state, 999);
    assert_eq!(state.grant(&wrong, &intent), Err(StateError::Unauthorized));
    assert_eq!(
        state.query_grant(&intent).unwrap().outcome,
        GrantOutcome::Unknown {}
    );
    let one = connect(&mut state, 100);
    state.grant(&one, &intent).unwrap();
    assert_eq!(
        state
            .inventory(&one, &intent.payload.binding)
            .unwrap()
            .epoch,
        1
    );
}

#[test]
fn another_recovery_peer_can_finish_prior_handoff_before_or_after_its_ack_was_lost() {
    for first_delivery_completed in [false, true] {
        let mut state = fixture(1, 0);
        let (grant, original) = active(&mut state);
        let dead_recovery = connect(&mut state, 101);
        let pending = handoff(&grant, 1, 1);
        if first_delivery_completed {
            state
                .handoff(&dead_recovery, &grant.payload.binding, &pending)
                .unwrap();
        }
        let recovery = connect(&mut state, 102);
        let receipt = state
            .handoff(&recovery, &grant.payload.binding, &pending)
            .unwrap();
        assert_eq!(
            receipt.new_owner,
            ProcessIdentity {
                pid: 101,
                created: 201
            }
        );
        assert_eq!(
            state
                .handoff(&recovery, &grant.payload.binding, &pending)
                .unwrap(),
            receipt
        );
        assert!(
            state
                .handoff(&original, &grant.payload.binding, &pending)
                .is_err()
        );
        assert!(
            state
                .handoff(&dead_recovery, &grant.payload.binding, &pending)
                .is_err()
        );
        let successor = HandoffIntent::new(HandoffPayload {
            session_id: grant.payload.binding.session_id.clone(),
            target_instance: grant.payload.binding.target_instance.clone(),
            sequence: 2,
            from_epoch: 2,
            new_owner: ProcessIdentity {
                pid: 102,
                created: 202,
            },
            nonce: "f".repeat(64),
        })
        .unwrap();
        state
            .handoff(&recovery, &grant.payload.binding, &successor)
            .unwrap();
        let fresh = connect(&mut state, 103);
        assert!(
            state
                .handoff(&fresh, &grant.payload.binding, &pending)
                .is_err()
        );
        let inventory = state.inventory(&recovery, &grant.payload.binding).unwrap();
        assert!(inventory.cleanup);
        assert_eq!(inventory.epoch, 3);
    }
}

#[test]
fn effect_free_setup_reuses_only_the_exact_peers_ungranted_reservation() {
    let mut state = fixture(1, 0);
    let owner = ProcessIdentity {
        pid: 100,
        created: 200,
    };
    let first = state
        .setup(&"a".repeat(32), &owner, "c".repeat(64), "d".repeat(64))
        .unwrap();
    let again = state
        .setup(&"a".repeat(32), &owner, "e".repeat(64), "f".repeat(64))
        .unwrap();
    assert_eq!(again, first);
    assert_eq!(state.inspect("binding-0").unwrap().generation, 0);
    assert!(
        state
            .setup(
                &"a".repeat(32),
                &ProcessIdentity {
                    pid: 100,
                    created: 999
                },
                "e".repeat(64),
                "f".repeat(64)
            )
            .is_err()
    );
    state.cancel_grant(&first).unwrap();
    assert!(
        state
            .setup(&"a".repeat(32), &owner, "e".repeat(64), "f".repeat(64))
            .is_err()
    );
}

#[test]
fn granted_receipt_retains_atomic_originals_instead_of_reconstructing_current_values() {
    let mut state = fixture(1, 4);
    let intent = grant(&state, 'a');
    state.reserve(&intent).unwrap();
    assert!(state.query_grant(&intent).unwrap().originals.is_empty());
    let connection = connect(&mut state, 100);
    let granted = state.grant(&connection, &intent).unwrap();
    assert_eq!(
        granted.originals,
        vec![Observation {
            binding: "binding-0".into(),
            generation: 4,
            value: value(false)
        }]
    );
    state.external_write("binding-0", value(true)).unwrap();
    assert_eq!(state.query_grant(&intent).unwrap(), granted);
    assert_eq!(state.cancel_grant(&intent).unwrap(), granted);
    assert_eq!(state.inspect("binding-0").unwrap().generation, 5);
}

#[test]
fn candidate_created_before_winning_handoff_cannot_revive() {
    let mut state = fixture(1, 0);
    let (grant, _) = active(&mut state);
    let winner = connect(&mut state, 101);
    let obsolete = connect(&mut state, 102);
    let intent = handoff(&grant, 1, 1);
    state
        .handoff(&winner, &grant.payload.binding, &intent)
        .unwrap();
    assert!(
        state
            .handoff(&obsolete, &grant.payload.binding, &intent)
            .is_err()
    );
    let fresh = connect(&mut state, 102);
    assert_eq!(
        state
            .handoff(&fresh, &grant.payload.binding, &intent)
            .unwrap()
            .to_epoch,
        2
    );
}

#[test]
fn apply_reserves_a_semantic_handoff_epoch_before_accepting_an_effect() {
    let mut state = fixture(1, 0);
    let (grant, connection) = active(&mut state);
    state.set_epoch_for_test(u64::MAX);
    let intent = mutation(
        &grant,
        1,
        "binding-0",
        state.inspect("binding-0").unwrap(),
        true,
    );
    assert_eq!(
        state.apply(&connection, &grant.payload.binding, &intent),
        Err(StateError::Capacity)
    );
    assert_eq!(state.inspect("binding-0").unwrap().generation, 0);
}

#[test]
fn the_final_reserved_handoff_epoch_still_allows_owned_restoration_and_receipt_redelivery() {
    let mut state = fixture(1, 0);
    let (grant, connection) = active(&mut state);
    state.set_epoch_for_test(u64::MAX - 1);
    let intent = mutation(
        &grant,
        1,
        "binding-0",
        state.inspect("binding-0").unwrap(),
        true,
    );
    state
        .apply(&connection, &grant.payload.binding, &intent)
        .unwrap();
    let handoff = HandoffIntent::new(HandoffPayload {
        session_id: grant.payload.binding.session_id.clone(),
        target_instance: grant.payload.binding.target_instance.clone(),
        sequence: u64::MAX - 1,
        from_epoch: u64::MAX - 1,
        new_owner: ProcessIdentity {
            pid: 101,
            created: 201,
        },
        nonce: "f".repeat(64),
    })
    .unwrap();
    let recovery = connect(&mut state, 101);
    state
        .handoff(&recovery, &grant.payload.binding, &handoff)
        .unwrap();
    let restore = restore(&grant, 1, state.inspect("binding-0").unwrap());
    state
        .restore(&recovery, &grant.payload.binding, &restore)
        .unwrap();
    let next = connect(&mut state, 102);
    assert_eq!(
        state
            .handoff(&next, &grant.payload.binding, &handoff)
            .unwrap()
            .to_epoch,
        u64::MAX
    );
    state
        .restore(&next, &grant.payload.binding, &restore)
        .unwrap();
    let inventory = state.inventory(&next, &grant.payload.binding).unwrap();
    assert_eq!(inventory.epoch, u64::MAX);
    assert_eq!(inventory.bindings[0].generation, 2);
}
