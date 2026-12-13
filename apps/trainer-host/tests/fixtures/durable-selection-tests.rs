// Actual DPAPI/Gate recovery metadata; no target grant or Lua execution.
fn selection_inputs(
    owner: ProcessIdentity,
) -> (Origin, Checkpoint, Program, SessionContext, TargetIdentity) {
    let fixture = crate::broker::durable::tests::Fixture::new();
    let program = fixture.program;
    let context = fixture.context;
    let mut target = fixture.identity;
    target.process_id = owner.pid;
    let mut initial = fixture.initial;
    let Some(PendingIntent::Grant { intent }) = initial.pending.as_mut() else {
        unreachable!()
    };
    let mut payload = intent.payload.clone();
    payload.owner = owner.clone();
    *intent = GrantIntent::new(payload).unwrap();
    initial.grant_sha256 = intent.payload_sha256.clone();
    let lua = crate::windows_lua_job::LuaLifetime::reserve_recoverable().unwrap();
    let mut origin = Origin::new(
        &program,
        &context,
        &target,
        owner.clone(),
        owner.clone(),
        lua.containment().unwrap().clone(),
        &"9".repeat(64),
    )
    .unwrap();
    // This private fixture binds to an actual already-retired helper birth;
    // no claim that its short-lived listing process performed target work.
    origin.custodian = owner;
    (origin, initial, program, context, target)
}

#[test]
fn authenticated_selection_recovers_original_metadata_without_source_or_authority() {
    let profile = Profile::new();
    let (origin, initial, program, context, target) = selection_inputs(retired_test_owner());
    let serialized = serde_json::to_value(&origin).unwrap();
    assert!(serialized["selection"].get("source").is_none());
    assert!(serialized["selection"].get("authority").is_none());
    assert!(serialized["selection"].get("path").is_none());
    let journal = DurableJournal::create(profile.gate(), origin, initial).unwrap();
    drop(journal);
    let recovered = DurableJournal::load(profile.gate()).unwrap();
    let auth = recovered.authenticated_checkpoint().unwrap();
    let selection = auth.recovery_selection().unwrap();
    assert_eq!(selection.release_id(), program.release_id);
    assert_eq!(selection.source_sha256(), program.source_sha256);
    assert_eq!(
        selection.program_sha256(),
        sha(&serde_json::to_vec(&program).unwrap())
    );
    assert_eq!(selection.worker_sha256(), "9".repeat(64));
    assert!(selection.context() == context);
    assert!(selection.target() == target);
    assert!(selection.matches_program(&program));
    assert!(auth.matches(&program, &selection.context(), &selection.target()));
    let mut changed = program.clone();
    changed.document.controls[0].label.push_str(" changed");
    assert!(changed.validate().is_ok());
    assert!(!selection.matches_program(&changed));
    assert!(!auth.matches(&changed, &context, &target));
    let mut current_account = context;
    current_account.subject_id = "e".repeat(32);
    assert!(!auth.matches(&program, &current_account, &target));
}

#[test]
fn live_owner_cannot_expose_a_recovery_selection() {
    let current = LuaBirth::current().unwrap();
    let (origin, initial, ..) = selection_inputs(ProcessIdentity {
        pid: current.pid,
        created: current.created,
    });
    let profile = Profile::new();
    let journal = DurableJournal::create(profile.gate(), origin, initial).unwrap();
    assert!(matches!(
        journal
            .authenticated_checkpoint()
            .unwrap()
            .recovery_selection(),
        Err(CustodyError::Busy)
    ));
}

#[test]
fn origin_rejects_wrong_context_or_worker_digest_before_publication() {
    let (origin, _, program, mut context, target) = selection_inputs(retired_test_owner());
    for worker in ["", "A", &"A".repeat(64)] {
        assert!(
            Origin::new(
                &program,
                &context,
                &target,
                origin.target_birth.clone(),
                origin.coordinator.clone(),
                origin.containment.clone(),
                worker
            )
            .is_err()
        );
    }
    context.game_build.push_str(" different");
    assert!(
        Origin::new(
            &program,
            &context,
            &target,
            origin.target_birth.clone(),
            origin.coordinator.clone(),
            origin.containment.clone(),
            &"9".repeat(64)
        )
        .is_err()
    );
}

#[test]
fn selection_must_bind_initial_target_and_exact_schemas() {
    for wrong_target in [true, false] {
        let profile = Profile::new();
        let (origin, mut initial, ..) = selection_inputs(retired_test_owner());
        if wrong_target {
            initial.binding.target_instance = "f".repeat(64);
            let Some(PendingIntent::Grant { intent }) = initial.pending.as_mut() else {
                unreachable!()
            };
            let mut payload = intent.payload.clone();
            payload.binding = initial.binding.clone();
            *intent = GrantIntent::new(payload).unwrap();
            initial.grant_sha256 = intent.payload_sha256.clone();
        } else {
            initial.schemas[0].value = ExactValueSpec::Toggle { default: true };
            let Some(PendingIntent::Grant { intent }) = initial.pending.as_mut() else {
                unreachable!()
            };
            let mut payload = intent.payload.clone();
            payload.schemas_sha256 = schemas_sha256(&initial.schemas).unwrap();
            *intent = GrantIntent::new(payload).unwrap();
            initial.grant_sha256 = intent.payload_sha256.clone();
        }
        initial.validate().unwrap();
        let gate = profile.gate();
        assert!(DurableJournal::create(gate.clone(), origin, initial).is_err());
        for slot in JournalSlot::ALL {
            assert!(gate.load_journal(slot).unwrap().is_none());
        }
    }
}

#[test]
fn selection_schema_rejects_missing_or_unknown_data() {
    let (origin, ..) = selection_inputs(retired_test_owner());
    let valid = serde_json::to_value(origin).unwrap();
    for field in [
        "release_id",
        "source_sha256",
        "program_sha256",
        "worker_sha256",
        "context",
        "target",
        "schemas_sha256",
    ] {
        let mut changed = valid.clone();
        changed["selection"].as_object_mut().unwrap().remove(field);
        assert!(serde_json::from_value::<Origin>(changed).is_err());
    }
    let mut changed = valid;
    changed["selection"]["path"] = serde_json::json!("not-a-trusted-selector");
    assert!(serde_json::from_value::<Origin>(changed).is_err());
}

#[test]
fn reconstructed_program_must_match_the_complete_sealed_metadata_hash() {
    let profile = Profile::new();
    let (mut origin, initial, program, ..) = selection_inputs(retired_test_owner());
    // An internally inconsistent but validly encrypted fixture must not turn
    // an otherwise matching Program into an accepted recovery selection.
    origin.selection.context.subject_id = "e".repeat(32);
    let journal = DurableJournal::create(profile.gate(), origin, initial).unwrap();
    drop(journal);
    let recovered = DurableJournal::load(profile.gate()).unwrap();
    let selection = recovered
        .authenticated_checkpoint()
        .unwrap()
        .recovery_selection()
        .unwrap();
    assert!(!selection.matches_program(&program));
}

#[test]
fn old_journal_version_never_republishes_a_new_selection_record() {
    let profile = Profile::new();
    let gate = profile.gate();
    let (origin, initial, ..) = selection_inputs(retired_test_owner());
    let header = Header {
        schema_version: 3,
        kind: "durable-runtime".into(),
        profile: gate.profile_identity().unwrap(),
        origin,
        initial,
    };
    let plain = serde_json::to_vec(&header).unwrap();
    let cipher = protect_bounded(&plain, true, ENTROPY, PLAIN_LIMIT, CIPHER_LIMIT).unwrap();
    drop(
        gate.publish_journal(JournalSlot::Header, cipher.clone())
            .unwrap(),
    );
    drop(gate);
    assert!(DurableJournal::load(profile.gate()).is_err());
    assert_eq!(
        std::fs::read(profile.0.join("runtime-custody.journal-header")).unwrap(),
        cipher
    );
    assert!(!profile.0.join("runtime-custody.checkpoint-0").exists());
    assert!(!profile.0.join("runtime-custody.checkpoint-1").exists());
}
