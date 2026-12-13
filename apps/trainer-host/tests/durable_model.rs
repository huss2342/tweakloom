use serde_json::{Value, json};
use sha2::{Digest, Sha256};
use tweakloom_trainer_host::{durable_model::*, model::Scalar};

fn scalar(value: bool) -> Value {
    json!({"kind":"bool","value":value})
}

fn payload() -> Value {
    json!({
        "session_id":"a".repeat(32),"target_instance":"b".repeat(64),
        "id":{"kind":"apply","sequence":1},"binding":"switch",
        "expected":{"generation":4,"value":scalar(false)},"desired":scalar(true)
    })
}

fn intent(value: Value) -> MutationIntent {
    MutationIntent::new(serde_json::from_value(value).unwrap()).unwrap()
}

#[test]
fn numeric_bits_round_trip_without_collapsing_negative_zero() {
    for expected in [-0.0_f64, 0.0, 51.248178375505404, -1e6, 1e6] {
        let encoded = ExactScalar::from_scalar(&Scalar::Number(expected)).unwrap();
        let bytes = serde_json::to_vec(&encoded).unwrap();
        let decoded: ExactScalar = serde_json::from_slice(&bytes).unwrap();
        decoded.validate().unwrap();
        let Scalar::Number(actual) = decoded.to_scalar().unwrap() else {
            panic!("expected number")
        };
        assert_eq!(actual.to_bits(), expected.to_bits());
        assert_eq!(
            serde_json::from_slice::<Value>(&bytes).unwrap()["bits"],
            format!("{:016x}", expected.to_bits())
        );
    }
}

#[test]
fn mutation_digest_has_independent_domain_and_exact_payload_bytes() {
    let value = intent(payload());
    let mut hash = Sha256::new();
    hash.update(b"Tweakloom/durable/mutation/v1\0");
    hash.update(serde_json::to_vec(&value.payload).unwrap());
    assert_eq!(value.payload_sha256, format!("{:x}", hash.finalize()));
    let mut changed = payload();
    changed["expected"]["generation"] = json!(5);
    assert_ne!(value.payload_sha256, intent(changed).payload_sha256);
}

#[test]
fn numeric_and_text_values_are_bounded_and_strictly_typed() {
    for value in [
        json!({"kind":"number","bits":"7ff0000000000000"}),
        json!({"kind":"number","bits":"7ff8000000000000"}),
        json!({"kind":"number","bits":"800000000000000A"}),
        json!({"kind":"number","bits":"0"}),
        json!({"kind":"number","bits":format!("{:016x}", 1_000_001_f64.to_bits())}),
        json!({"kind":"string","value":"x".repeat(257)}),
        json!({"kind":"string","value":"line\nfeed"}),
    ] {
        let decoded: ExactScalar = serde_json::from_value(value).unwrap();
        assert!(decoded.validate().is_err());
    }
    let unicode: ExactScalar =
        serde_json::from_value(json!({"kind":"string","value":"🦊".repeat(256)})).unwrap();
    unicode.validate().unwrap();
    for value in [
        json!({"kind":"bool","value":1}),
        json!({"kind":"bool","value":true,"other":false}),
        json!({"kind":"number","value":0}),
    ] {
        assert!(serde_json::from_value::<ExactScalar>(value).is_err());
    }
}

#[test]
fn mutation_wire_rejects_duplicates_extra_fields_digest_changes_and_oversize() {
    let original = intent(payload());
    let encoded = serde_json::to_vec(&original).unwrap();
    MutationIntent::parse_json(&encoded).unwrap();
    let mut changed = serde_json::to_value(&original).unwrap();
    changed["payload"]["desired"] = scalar(false);
    assert!(MutationIntent::parse_json(&serde_json::to_vec(&changed).unwrap()).is_err());
    changed = serde_json::to_value(&original).unwrap();
    changed["payload"]["epoch"] = json!(1);
    assert!(MutationIntent::parse_json(&serde_json::to_vec(&changed).unwrap()).is_err());
    let text = String::from_utf8(encoded).unwrap();
    let duplicate = text.replacen("\"generation\":4", "\"generation\":4,\"generation\":4", 1);
    assert!(MutationIntent::parse_json(duplicate.as_bytes()).is_err());
    assert!(MutationIntent::parse_json(&vec![b' '; MAX_INTENT_BYTES + 1]).is_err());
}

#[test]
fn apply_reserves_generation_for_restore_and_restore_has_a_separate_id_namespace() {
    let mut value = payload();
    value["expected"]["generation"] = json!(u64::MAX - 2);
    intent(value.clone()).validate().unwrap();
    value["expected"]["generation"] = json!(u64::MAX - 1);
    let invalid: MutationPayload = serde_json::from_value(value.clone()).unwrap();
    assert!(MutationIntent::new(invalid).is_err());
    value["id"] = json!({"kind":"restore","binding":"switch","last_owned_apply_seq":10_000});
    let restore = intent(value.clone());
    restore.validate().unwrap();
    assert_eq!(restore.payload.id.apply_sequence(), None);
    value["id"]["binding"] = json!("other");
    assert!(MutationIntent::new(serde_json::from_value(value).unwrap()).is_err());
}

fn receipt(request: &MutationIntent, result: Value) -> MutationReceipt {
    serde_json::from_value(json!({
        "session_id":request.payload.session_id,"target_instance":request.payload.target_instance,
        "id":request.payload.id,"payload_sha256":request.payload_sha256,"result":result
    }))
    .unwrap()
}

#[test]
fn receipts_require_the_exact_intent_generation_value_and_identity() {
    let request = intent(payload());
    let good = receipt(
        &request,
        json!({"status":"applied","generation":5,"value":scalar(true)}),
    );
    good.validate_for(&request).unwrap();
    for bad in [
        json!({"status":"applied","generation":4,"value":scalar(true)}),
        json!({"status":"applied","generation":6,"value":scalar(true)}),
        json!({"status":"applied","generation":5,"value":scalar(false)}),
    ] {
        assert!(receipt(&request, bad).validate_for(&request).is_err());
    }
    let mut bad = good.clone();
    bad.target_instance = "c".repeat(64);
    assert!(bad.validate_for(&request).is_err());
    receipt(&request, json!({"status":"not_applied"}))
        .validate_for(&request)
        .unwrap();
    assert!(
        serde_json::from_value::<MutationResult>(json!({"status":"not_applied","applied":true}))
            .is_err()
    );
}

#[test]
fn execution_capacity_cannot_consume_cleanup_slots_or_reopen_cleanup() {
    let mut capacity = Capacity {
        apply_frontier: MAX_APPLY_OPERATIONS,
        cleanup: true,
        reserved_restore_bindings: vec!["switch".into()],
    };
    capacity.validate().unwrap();
    capacity.can_restore("switch", u64::MAX - 1).unwrap();
    assert!(capacity.can_apply("switch", 0).is_err());
    capacity.cleanup = false;
    assert!(capacity.can_apply("switch", 0).is_err());
    assert!(capacity.can_restore("switch", 0).is_err());
    capacity.apply_frontier = 0;
    capacity.can_apply("switch", u64::MAX - 2).unwrap();
    assert!(capacity.can_apply("switch", u64::MAX - 1).is_err());
    capacity.reserved_restore_bindings =
        (0..MAX_BINDINGS).map(|n| format!("binding-{n}")).collect();
    capacity.can_apply("binding-0", 0).unwrap();
    assert!(capacity.can_apply("new-binding", 0).is_err());
}

fn checkpoint() -> Checkpoint {
    let request = intent(payload());
    serde_json::from_value(json!({
        "schema_version":1,"binding":{"session_id":"a".repeat(32),"target_instance":"b".repeat(64),"capability":"c".repeat(64)},
        "checkpoint_sequence":1,"epoch":1,"handoff_frontier":0,"apply_frontier":1,"cleanup":false,
        "grant_outcome":{"status":"granted","epoch":1},"grant_sha256":"d".repeat(64),
        "schemas":[{"id":"switch","value":{"kind":"toggle","default":false}}],
        "reserved_restore_bindings":["switch"],
        "obligations":[{"binding":"switch","baseline":{"generation":4,"value":scalar(false)},
          "last_owned":{"apply_sequence":1,"payload_sha256":request.payload_sha256,"generation":5,"value":scalar(true)}}],
        "originals":[],"restore_receipts":[],"pending":null,"released":null
    })).unwrap()
}

fn inventory() -> Inventory {
    serde_json::from_value(json!({
        "session_id":"a".repeat(32),"target_instance":"b".repeat(64),"epoch":1,
        "handoff_frontier":0,"apply_frontier":1,"cleanup":false,"grant_sha256":"d".repeat(64),
        "bindings":[{"binding":"switch","generation":5,"value":scalar(true)}],"restore_receipts":[],"handoff":null,"released":null
    })).unwrap()
}

#[test]
fn checkpoint_graph_requires_schema_owned_generations_and_unique_operation_ids() {
    let good = checkpoint();
    good.validate().unwrap();
    Checkpoint::parse_json(&serde_json::to_vec(&good).unwrap()).unwrap();
    for changed in [
        ("/obligations/0/last_owned/generation", json!(4)),
        ("/obligations/0/last_owned/apply_sequence", json!(2)),
        (
            "/obligations/0/last_owned/value",
            json!({"kind":"string","value":"true"}),
        ),
        ("/schemas/0/id", json!("other")),
        ("/epoch", json!(2)),
        ("/grant_outcome/epoch", json!(2)),
    ] {
        let mut value = serde_json::to_value(&good).unwrap();
        *value.pointer_mut(changed.0).unwrap() = changed.1;
        assert!(
            Checkpoint::parse_json(&serde_json::to_vec(&value).unwrap()).is_err(),
            "{}",
            changed.0
        );
    }
    let mut reused = good.clone();
    let mut schema = reused.schemas[0].clone();
    schema.id = "second".into();
    reused.schemas.push(schema);
    reused.reserved_restore_bindings.push("second".into());
    let mut duplicate = reused.obligations[0].clone();
    duplicate.binding = "second".into();
    reused.obligations.push(duplicate);
    assert!(
        reused.validate().is_err(),
        "a single Apply ID cannot own two bindings"
    );
}

#[test]
fn pending_restore_is_fixed_to_the_last_owned_apply_and_exact_baseline() {
    let mut state = checkpoint();
    state.cleanup = true;
    let mut restore = payload();
    restore["id"] = json!({"kind":"restore","binding":"switch","last_owned_apply_seq":1});
    restore["expected"] = json!({"generation":5,"value":scalar(true)});
    restore["desired"] = scalar(false);
    let restore = intent(restore);
    state.pending = Some(PendingIntent::Mutation {
        intent: restore.clone(),
    });
    state.validate().unwrap();
    let bytes = serde_json::to_vec(&restore).unwrap();
    assert_eq!(
        serde_json::to_vec(&MutationIntent::parse_json(&bytes).unwrap()).unwrap(),
        bytes
    );
    let mut changed = restore.payload.clone();
    changed.expected.generation = 6;
    state.pending = Some(PendingIntent::Mutation {
        intent: MutationIntent::new(changed).unwrap(),
    });
    assert!(
        state.validate().is_err(),
        "foreign generation must not become the retry's expected value"
    );
}

fn handoff() -> HandoffIntent {
    HandoffIntent::new(serde_json::from_value(json!({
        "session_id":"a".repeat(32),"target_instance":"b".repeat(64),"sequence":1,
        "from_epoch":1,"new_owner":{"pid":42,"created":9007199254740993_u64},"nonce":"e".repeat(64)
    })).unwrap()).unwrap()
}

fn handoff_receipt(request: &HandoffIntent) -> HandoffReceipt {
    serde_json::from_value(json!({
        "session_id":request.payload.session_id,"target_instance":request.payload.target_instance,
        "sequence":request.payload.sequence,"payload_sha256":request.payload_sha256,
        "from_epoch":request.payload.from_epoch,"to_epoch":request.payload.from_epoch+1,"new_owner":request.payload.new_owner
    })).unwrap()
}

#[test]
fn handoff_lost_ack_can_match_successor_epoch_but_stale_checkpoint_cannot() {
    let request = handoff();
    let result = handoff_receipt(&request);
    result.validate_for(&request).unwrap();
    let old = checkpoint();
    let mut pending = old.clone();
    pending.pending_handoff = Some(request.clone());
    pending.cleanup = true;
    let mut before = inventory();
    before.cleanup = true;
    pending.compare_frontiers(&before).unwrap();
    let mut target = inventory();
    target.cleanup = true;
    target.epoch = 2;
    target.handoff_frontier = 1;
    target.handoff = Some(result);
    pending.compare_frontiers(&target).unwrap();
    assert!(
        old.compare_frontiers(&target).is_err(),
        "unchanged Apply count must not hide a completed handoff"
    );
    target.handoff.as_mut().unwrap().new_owner.pid += 1;
    assert!(pending.compare_frontiers(&target).is_err());
    let mut wrong_birth = request.payload.clone();
    wrong_birth.new_owner.created += 1;
    assert_ne!(
        request.payload_sha256,
        HandoffIntent::new(wrong_birth).unwrap().payload_sha256
    );
}

#[test]
fn apply_intent_allows_only_predecessor_or_exact_operation_frontier() {
    let mut state = checkpoint();
    let mut next = payload();
    next["id"]["sequence"] = json!(2);
    next["expected"] = json!({"generation":5,"value":scalar(true)});
    state.pending = Some(PendingIntent::Mutation {
        intent: intent(next),
    });
    state.compare_frontiers(&inventory()).unwrap();
    let mut target = inventory();
    target.apply_frontier = 2;
    state.compare_frontiers(&target).unwrap();
    target.apply_frontier = 3;
    assert!(state.compare_frontiers(&target).is_err());
    target.apply_frontier = 0;
    assert!(state.compare_frontiers(&target).is_err());
}

#[test]
fn initial_grant_requires_complete_schema_digest_and_known_cancel_outcome() {
    let mut state = checkpoint();
    let request = GrantIntent::new(GrantPayload {
        binding: state.binding.clone(),
        bindings: vec!["switch".into()],
        schemas_sha256: schemas_sha256(&state.schemas).unwrap(),
        owner: ProcessIdentity {
            pid: 42,
            created: 123,
        },
        reservation_nonce: "f".repeat(64),
    })
    .unwrap();
    state.apply_frontier = 0;
    state.obligations.clear();
    state.reserved_restore_bindings.clear();
    state.grant_outcome = GrantOutcome::Unknown {};
    state.grant_sha256 = request.payload_sha256.clone();
    state.pending = Some(PendingIntent::Grant {
        intent: request.clone(),
    });
    state.validate().unwrap();
    let cancelled = GrantReceipt {
        session_id: state.binding.session_id.clone(),
        target_instance: state.binding.target_instance.clone(),
        payload_sha256: request.payload_sha256.clone(),
        outcome: GrantOutcome::CancelledNeverGranted {},
        originals: vec![],
    };
    cancelled.validate_for(&request).unwrap();
    let mut bad = state.clone();
    bad.schemas[0].value = ExactValueSpec::Toggle { default: true };
    assert!(bad.validate().is_err());
    state.pending = None;
    assert!(
        state.validate().is_err(),
        "unknown grant cannot become an apparently clean checkpoint"
    );
    state.grant_outcome = cancelled.outcome;
    state.cleanup = true;
    state.validate().unwrap();
}

#[test]
fn maximum_unicode_baselines_owned_values_and_schemas_fit_checkpoint_bound() {
    let mut state = checkpoint();
    state.schemas.clear();
    state.obligations.clear();
    state.reserved_restore_bindings.clear();
    state.apply_frontier = MAX_BINDINGS as u64;
    for index in 0..MAX_BINDINGS {
        let id = format!("binding-{index}");
        let baseline = ExactScalar::String {
            value: "🦊".repeat(256),
        };
        state.schemas.push(BindingSchema {
            id: id.clone(),
            value: ExactValueSpec::Text {
                default: "🦊".repeat(256),
                max_length: 256,
            },
        });
        state.reserved_restore_bindings.push(id.clone());
        state.obligations.push(Obligation {
            binding: id,
            baseline: VersionedValue {
                generation: 0,
                value: baseline,
            },
            last_owned: Some(OwnedReceipt {
                apply_sequence: index as u64 + 1,
                payload_sha256: "e".repeat(64),
                generation: 1,
                value: ExactScalar::String {
                    value: "🐻".repeat(256),
                },
            }),
        });
    }
    let bytes = serde_json::to_vec(&state).unwrap();
    assert!(bytes.len() <= MAX_CHECKPOINT_BYTES, "{} bytes", bytes.len());
    Checkpoint::parse_json(&bytes).unwrap();
}

#[test]
fn debug_and_error_messages_never_include_capabilities_or_values() {
    let state = checkpoint();
    let message = format!("{state:?} {:?} {:?}", state.binding, state.obligations);
    assert!(!message.contains(&state.binding.capability));
    assert!(!message.contains(&state.binding.session_id));
    assert!(!message.contains("switch"));
    assert_eq!(ModelError::Invalid.to_string(), "durable_invalid");
}

#[test]
fn apply_admission_previews_settlement_restore_handoff_and_release_capacity() {
    let mut state = checkpoint();
    let owned = state.obligations.remove(0);
    state.originals.push(Observation {
        binding: owned.binding,
        generation: owned.baseline.generation,
        value: owned.baseline.value,
    });
    state.reserved_restore_bindings.clear();
    state.apply_frontier = 0;
    let admitted = state.admit_apply(intent(payload())).unwrap();
    assert_eq!(
        admitted.apply_frontier, 0,
        "admission cannot pretend Apply was acknowledged"
    );
    assert!(admitted.originals.is_empty());
    assert!(admitted.obligations[0].last_owned.is_none());
    assert!(matches!(
        admitted.pending,
        Some(PendingIntent::Mutation { .. })
    ));
    assert!(
        admitted.admit_apply(intent(payload())).is_err(),
        "one pending intent only"
    );
    state.cleanup = true;
    assert!(state.admit_apply(intent(payload())).is_err());
}

#[test]
fn release_digest_binds_complete_original_values_and_final_generations() {
    let mut state = checkpoint();
    let obligation = state.obligations.remove(0);
    state.originals.push(Observation {
        binding: obligation.binding,
        generation: 6,
        value: obligation.baseline.value,
    });
    state.cleanup = true;
    let request = ReleaseIntent::new(ReleasePayload {
        session_id: state.binding.session_id.clone(),
        target_instance: state.binding.target_instance.clone(),
        apply_frontier: state.apply_frontier,
        originals_sha256: originals_sha256(&state.originals).unwrap(),
    })
    .unwrap();
    let result = ReleaseReceipt {
        session_id: request.payload.session_id.clone(),
        target_instance: request.payload.target_instance.clone(),
        apply_frontier: request.payload.apply_frontier,
        originals_sha256: request.payload.originals_sha256.clone(),
        payload_sha256: request.payload_sha256.clone(),
        handoff_frontier: 0,
    };
    state.pending = Some(PendingIntent::Release {
        intent: request.clone(),
    });
    state.validate().unwrap();
    let mut target = inventory();
    target.cleanup = true;
    target.bindings = state.originals.clone();
    target.released = Some(result.clone());
    state.compare_frontiers(&target).unwrap();
    let mut old = state.clone();
    old.pending = None;
    assert!(
        old.compare_frontiers(&target).is_err(),
        "old clean checkpoint cannot invent a released tombstone"
    );
    state.pending = None;
    state.released = Some(Released {
        intent: request,
        receipt: result,
    });
    state.validate().unwrap();
    state.compare_frontiers(&target).unwrap();
    state.originals[0].generation += 1;
    assert!(
        state.validate().is_err(),
        "equal original bits with a foreign generation cannot release custody"
    );
}

#[test]
fn unchanged_apply_frontier_cannot_hide_an_unrepresented_restore() {
    let state = checkpoint();
    let mut target = inventory();
    target.cleanup = true;
    target.bindings[0].generation = 6;
    target.bindings[0].value = ExactScalar::Bool { value: false };
    assert!(
        state.compare_frontiers(&target).is_err(),
        "old owned checkpoint cannot ignore a later restoration or foreign generation"
    );
}

#[test]
fn only_the_exact_pending_restore_can_resolve_new_target_restore_history() {
    let mut state = checkpoint();
    state.cleanup = true;
    let mut restore = payload();
    restore["id"] = json!({"kind":"restore","binding":"switch","last_owned_apply_seq":1});
    restore["expected"] = json!({"generation":5,"value":scalar(true)});
    restore["desired"] = scalar(false);
    let request = intent(restore);
    let result = receipt(
        &request,
        json!({"status":"applied","generation":6,"value":scalar(false)}),
    );
    let mut target = inventory();
    target.cleanup = true;
    target.bindings[0].generation = 6;
    target.bindings[0].value = ExactScalar::Bool { value: false };
    target.restore_receipts.push(result.clone());
    assert!(state.compare_frontiers(&target).is_err());
    state.pending = Some(PendingIntent::Mutation { intent: request });
    state.compare_frontiers(&target).unwrap();
    let original = state.obligations.remove(0).baseline.value;
    state.originals.push(Observation {
        binding: "switch".into(),
        generation: 6,
        value: original,
    });
    state.restore_receipts.push(result);
    state.pending = None;
    state.validate().unwrap();
    state.compare_frontiers(&target).unwrap();
    target.restore_receipts.clear();
    assert!(
        state.compare_frontiers(&target).is_err(),
        "a committed Restore receipt cannot disappear"
    );
}

#[test]
fn full_128_binding_grant_fits_its_own_bound() {
    let bindings: Vec<String> = (0..MAX_BINDINGS)
        .map(|n| format!("b{n:03}{}", "x".repeat(60)))
        .collect();
    assert!(bindings.iter().all(|id| id.len() == 64));
    let request = GrantIntent::new(GrantPayload {
        binding: checkpoint().binding,
        bindings,
        schemas_sha256: "d".repeat(64),
        owner: ProcessIdentity {
            pid: u32::MAX,
            created: u64::MAX,
        },
        reservation_nonce: "e".repeat(64),
    })
    .unwrap();
    let bytes = serde_json::to_vec(&request).unwrap();
    assert!(bytes.len() > MAX_INTENT_BYTES);
    assert!(bytes.len() <= MAX_GRANT_BYTES);
    GrantIntent::parse_json(&bytes).unwrap();
}

#[test]
fn schema_numbers_preserve_bits_and_binding_order_is_not_digest_semantics() {
    use tweakloom_trainer_host::model::{Binding, ValueSpec};
    let exact = BindingSchema::from_binding(&Binding {
        id: "zero".into(),
        value: ValueSpec::Number {
            default: -0.0,
            min: -0.0,
            max: 1.0,
            step: 0.5,
        },
    })
    .unwrap();
    let ExactValueSpec::Number {
        default_bits,
        min_bits,
        ..
    } = &exact.value
    else {
        panic!("number schema")
    };
    assert_eq!(default_bits, "8000000000000000");
    assert_eq!(min_bits, "8000000000000000");
    let second = BindingSchema::from_binding(&Binding {
        id: "wide-step".into(),
        value: ValueSpec::Slider {
            default: -1e6,
            min: -1e6,
            max: 1e6,
            step: 2e6,
        },
    })
    .unwrap();
    assert_eq!(
        schemas_sha256(&[exact.clone(), second.clone()]).unwrap(),
        schemas_sha256(&[second, exact]).unwrap()
    );
}

#[test]
fn counters_reject_fractional_exponent_overflow_and_unknown_restore_fields() {
    let request = intent(payload());
    let encoded = serde_json::to_string(&request).unwrap();
    for replacement in ["1.0", "1e0", "-1", "18446744073709551616", "\"1\""] {
        let changed = encoded.replacen("\"sequence\":1", &format!("\"sequence\":{replacement}"), 1);
        assert!(
            MutationIntent::parse_json(changed.as_bytes()).is_err(),
            "{replacement}"
        );
    }
    assert!(
        serde_json::from_value::<MutationId>(
            json!({"kind":"restore","binding":"switch","last_owned_apply_seq":1,"sequence":1})
        )
        .is_err()
    );
}

#[test]
fn apply_is_denied_when_later_restore_checkpoint_would_exceed_bound() {
    let mut state = checkpoint();
    state.apply_frontier = 0;
    state.obligations.clear();
    state.schemas.clear();
    state.reserved_restore_bindings.clear();
    let option = |n: usize| format!("o{n:03}{}", "x".repeat(60));
    for n in 0..MAX_BINDINGS {
        let id = format!("binding-{n}");
        state.schemas.push(BindingSchema {
            id: id.clone(),
            value: ExactValueSpec::Select {
                default: option(0),
                options: vec![option(0)],
            },
        });
        state.originals.push(Observation {
            binding: id,
            generation: 0,
            value: ExactScalar::String { value: option(0) },
        });
    }
    let initial = serde_json::to_vec(&state).unwrap().len();
    let mut remaining = (MAX_CHECKPOINT_BYTES - ENVELOPE_RESERVE - 700 - initial) / 67;
    for schema in &mut state.schemas {
        let ExactValueSpec::Select { options, .. } = &mut schema.value else {
            unreachable!()
        };
        let add = remaining.min(63);
        for n in 1..=add {
            options.push(option(n));
        }
        remaining -= add;
    }
    assert_eq!(remaining, 0);
    state.validate().unwrap();
    let request = MutationIntent::new(MutationPayload {
        session_id: state.binding.session_id.clone(),
        target_instance: state.binding.target_instance.clone(),
        id: MutationId::Apply { sequence: 1 },
        binding: "binding-0".into(),
        expected: VersionedValue {
            generation: 0,
            value: ExactScalar::String { value: option(0) },
        },
        desired: ExactScalar::String { value: option(1) },
    })
    .unwrap();
    let mut pending = state.clone();
    let original = pending.originals.remove(0);
    pending.obligations.push(Obligation {
        binding: original.binding.clone(),
        baseline: VersionedValue {
            generation: original.generation,
            value: original.value,
        },
        last_owned: None,
    });
    pending.reserved_restore_bindings.push(original.binding);
    pending.pending = Some(PendingIntent::Mutation {
        intent: request.clone(),
    });
    pending.checkpoint_sequence += 1;
    pending
        .validate()
        .expect("the current intent fits; only later transition capacity must reject it");
    assert!(serde_json::to_vec(&pending).unwrap().len() <= MAX_CHECKPOINT_BYTES - ENVELOPE_RESERVE);
    assert_eq!(
        state.admit_apply(request).unwrap_err(),
        ModelError::Bounds,
        "small Apply intent cannot consume the bytes required for its later restoration"
    );
}

#[test]
fn crashed_apply_intent_survives_a_simultaneous_durable_recovery_handoff() {
    let mut state = checkpoint();
    let mut apply = payload();
    apply["id"]["sequence"] = json!(2);
    apply["expected"] = json!({"generation":5,"value":scalar(true)});
    apply["desired"] = scalar(false);
    state.pending = Some(PendingIntent::Mutation {
        intent: intent(apply),
    });
    let handoff = handoff();
    let mut wire = serde_json::to_value(&state).unwrap();
    wire["cleanup"] = json!(true);
    wire["pending_handoff"] = serde_json::to_value(&handoff).unwrap();
    let recovering = Checkpoint::parse_json(&serde_json::to_vec(&wire).unwrap())
        .expect("recovery must retain unresolved CAS and handoff together");
    let mut target = inventory();
    target.cleanup = true;
    target.epoch = 2;
    target.handoff_frontier = 1;
    target.handoff = Some(handoff_receipt(&handoff));
    target.apply_frontier = 2;
    target.bindings[0].generation = 6;
    target.bindings[0].value = ExactScalar::Bool { value: false };
    recovering.compare_frontiers(&target).unwrap();
    assert!(matches!(
        recovering.pending,
        Some(PendingIntent::Mutation { .. })
    ));
}

#[test]
fn pending_restore_and_release_survive_recovery_handoff_without_losing_their_ids() {
    let mut state = checkpoint();
    state.cleanup = true;
    let mut restore = payload();
    restore["id"] = json!({"kind":"restore","binding":"switch","last_owned_apply_seq":1});
    restore["expected"] = json!({"generation":5,"value":scalar(true)});
    restore["desired"] = scalar(false);
    let request = intent(restore);
    state.pending = Some(PendingIntent::Mutation {
        intent: request.clone(),
    });
    state.pending_handoff = Some(handoff());
    state.validate().unwrap();
    let mut target = inventory();
    target.cleanup = true;
    target.epoch = 2;
    target.handoff_frontier = 1;
    target.handoff = Some(handoff_receipt(state.pending_handoff.as_ref().unwrap()));
    target.bindings[0].generation = 6;
    target.bindings[0].value = ExactScalar::Bool { value: false };
    let restored = receipt(
        &request,
        json!({"status":"applied","generation":6,"value":scalar(false)}),
    );
    target.restore_receipts.push(restored.clone());
    state.compare_frontiers(&target).unwrap();
    state.obligations.clear();
    state.originals = target.bindings.clone();
    state.restore_receipts.push(restored);
    let release = ReleaseIntent::new(ReleasePayload {
        session_id: state.binding.session_id.clone(),
        target_instance: state.binding.target_instance.clone(),
        apply_frontier: 1,
        originals_sha256: originals_sha256(&state.originals).unwrap(),
    })
    .unwrap();
    state.pending = Some(PendingIntent::Release {
        intent: release.clone(),
    });
    state.validate().unwrap();
    target.released = Some(ReleaseReceipt {
        session_id: release.payload.session_id.clone(),
        target_instance: release.payload.target_instance.clone(),
        apply_frontier: 1,
        originals_sha256: release.payload.originals_sha256.clone(),
        payload_sha256: release.payload_sha256.clone(),
        handoff_frontier: 0,
    });
    state.compare_frontiers(&target).unwrap();
    assert_eq!(state.pending_handoff.as_ref().unwrap().payload.sequence, 1);
    assert!(matches!(state.pending, Some(PendingIntent::Release { .. })));
}

#[test]
fn apply_reserves_logical_checkpoint_and_first_recovery_epoch_headroom() {
    let mut state = checkpoint();
    let mut next = payload();
    next["id"]["sequence"] = json!(2);
    next["expected"] = json!({"generation":5,"value":scalar(true)});
    let request = intent(next);
    state.checkpoint_sequence = u64::MAX - APPLY_CHECKPOINT_HEADROOM;
    state.admit_apply(request.clone()).unwrap();
    state.checkpoint_sequence += 1;
    assert_eq!(
        state.admit_apply(request.clone()).unwrap_err(),
        ModelError::Bounds
    );
    state.checkpoint_sequence = 1;
    state.epoch = u64::MAX;
    state.handoff_frontier = u64::MAX - 1;
    assert_eq!(state.admit_apply(request).unwrap_err(), ModelError::Bounds);
}
