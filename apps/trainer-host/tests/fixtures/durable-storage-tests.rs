use super::*;
use crate::durable_model::{
    BindingSchema, ExactValueSpec, GrantIntent, GrantPayload, SessionBinding, schemas_sha256,
};
use std::{
    path::PathBuf,
    process::{Command, Stdio},
    sync::atomic::{AtomicU64, Ordering},
};

static NEXT: AtomicU64 = AtomicU64::new(0);
struct Profile(PathBuf);
impl Profile {
    fn new() -> Self {
        let path = std::env::temp_dir().join(format!(
            "tweakloom-durable-storage-{}-{}-{}",
            std::process::id(),
            std::time::SystemTime::now()
                .duration_since(std::time::UNIX_EPOCH)
                .unwrap()
                .as_nanos(),
            NEXT.fetch_add(1, Ordering::Relaxed)
        ));
        std::fs::create_dir(&path).unwrap();
        Self(path)
    }
    fn gate(&self) -> Arc<Gate> {
        Arc::new(Gate::acquire_journal(&self.0).unwrap())
    }
}
impl Drop for Profile {
    fn drop(&mut self) {
        std::fs::remove_dir_all(&self.0).unwrap();
    }
}

fn retired_test_owner() -> ProcessIdentity {
    static RETIRED: std::sync::OnceLock<ProcessIdentity> = std::sync::OnceLock::new();
    RETIRED.get_or_init(spawn_retired_test_owner).clone()
}

fn spawn_retired_test_owner() -> ProcessIdentity {
    use std::os::windows::io::AsRawHandle;
    let mut child = Command::new(std::env::current_exe().unwrap())
        .arg("--list")
        .stdin(Stdio::null())
        .stdout(Stdio::null())
        .stderr(Stdio::null())
        .spawn()
        .unwrap();
    let (mut created, mut exit, mut kernel, mut user): (FILETIME, FILETIME, FILETIME, FILETIME) =
        unsafe { zeroed() };
    let result = unsafe {
        GetProcessTimes(
            child.as_raw_handle(),
            &mut created,
            &mut exit,
            &mut kernel,
            &mut user,
        )
    };
    let pid = child.id();
    let until = std::time::Instant::now() + std::time::Duration::from_secs(3);
    loop {
        if child.try_wait().unwrap().is_some() {
            break;
        }
        if std::time::Instant::now() >= until {
            child.kill().unwrap();
            let cleanup = std::time::Instant::now() + std::time::Duration::from_secs(3);
            while child.try_wait().unwrap().is_none() {
                assert!(
                    std::time::Instant::now() < cleanup,
                    "owned listing child cleanup unconfirmed"
                );
                std::thread::sleep(std::time::Duration::from_millis(5));
            }
            panic!("owned listing child did not retire within the 3 second fixture budget");
        }
        std::thread::sleep(std::time::Duration::from_millis(5));
    }
    assert_ne!(result, 0);
    ProcessIdentity {
        pid,
        created: (u64::from(created.dwHighDateTime) << 32) | u64::from(created.dwLowDateTime),
    }
}

fn inputs(owner: ProcessIdentity) -> (Origin, Checkpoint) {
    let schemas = vec![BindingSchema {
        id: "switch".into(),
        value: ExactValueSpec::Toggle { default: false },
    }];
    let binding = SessionBinding {
        session_id: "a".repeat(32),
        target_instance: "b".repeat(64),
        capability: "c".repeat(64),
    };
    let intent = GrantIntent::new(GrantPayload {
        binding: binding.clone(),
        schemas_sha256: schemas_sha256(&schemas).unwrap(),
        bindings: vec!["switch".into()],
        owner: owner.clone(),
        reservation_nonce: "e".repeat(64),
    })
    .unwrap();
    let checkpoint = Checkpoint {
        schema_version: 1,
        binding,
        checkpoint_sequence: 1,
        epoch: 1,
        handoff_frontier: 0,
        apply_frontier: 0,
        cleanup: false,
        grant_outcome: GrantOutcome::Unknown {},
        grant_sha256: intent.payload_sha256.clone(),
        schemas,
        reserved_restore_bindings: vec![],
        obligations: vec![],
        originals: vec![],
        restore_receipts: vec![],
        pending: Some(PendingIntent::Grant { intent }),
        pending_handoff: None,
        released: None,
    };
    checkpoint.validate().unwrap();
    let lifetime = crate::windows_lua_job::LuaLifetime::reserve_recoverable().unwrap();
    let containment = lifetime.containment().unwrap().clone();
    // No worker is started. The fresh named Job is empty before its handle drops.
    drop(lifetime);
    let fixture = crate::broker::durable::tests::Fixture::new();
    let mut program = fixture.program;
    program.document.bindings[0].id = "switch".into();
    for control in &mut program.document.controls {
        control.bindings = vec!["switch".into()];
    }
    let mut target = fixture.identity;
    target.process_id = owner.pid;
    target.instance_id = checkpoint.binding.target_instance.clone();
    let selection =
        SelectionRecord::new(&program, &fixture.context, &target, &"9".repeat(64)).unwrap();
    (
        Origin {
            metadata_sha256: metadata(&program, &fixture.context, &target).unwrap(),
            selection,
            target_birth: owner.clone(),
            custodian: owner.clone(),
            coordinator: owner,
            containment,
        },
        checkpoint,
    )
}

#[test]
fn actual_dpapi_checkpoint_survives_rotation_and_reload() {
    let profile = Profile::new();
    let (origin, initial) = inputs(retired_test_owner());
    let mut journal = DurableJournal::create(profile.gate(), origin, initial.clone()).unwrap();
    for sequence in 2..=5 {
        let mut next = initial.clone();
        next.checkpoint_sequence = sequence;
        journal.persist(&next).unwrap();
    }
    assert_eq!(journal.current.as_ref().unwrap().physical_sequence, 5);
    drop(journal);
    let loaded = DurableJournal::load(profile.gate()).unwrap();
    assert_eq!(
        loaded
            .authenticated_checkpoint()
            .unwrap()
            .checkpoint()
            .checkpoint_sequence,
        5
    );
}

#[test]
fn newer_corrupt_committed_snapshot_never_falls_back() {
    let profile = Profile::new();
    let (origin, initial) = inputs(retired_test_owner());
    let mut journal = DurableJournal::create(profile.gate(), origin, initial.clone()).unwrap();
    let mut next = initial;
    next.checkpoint_sequence = 2;
    journal.persist(&next).unwrap();
    drop(journal);
    std::fs::write(
        profile.0.join("runtime-custody.checkpoint-0"),
        b"corrupt newer",
    )
    .unwrap();
    assert!(DurableJournal::load(profile.gate()).is_err());
}

#[test]
fn pending_interruption_remains_unresolved() {
    let profile = Profile::new();
    let (origin, initial) = inputs(retired_test_owner());
    drop(DurableJournal::create(profile.gate(), origin, initial).unwrap());
    std::fs::write(
        profile.0.join("runtime-custody.checkpoint-pending"),
        b"partial",
    )
    .unwrap();
    assert!(DurableJournal::load(profile.gate()).is_err());
    assert_eq!(
        std::fs::read(profile.0.join("runtime-custody.checkpoint-pending")).unwrap(),
        b"partial"
    );
}

#[test]
fn original_rust_owner_still_alive_blocks_recovery() {
    let profile = Profile::new();
    let birth = LuaBirth::current().unwrap();
    let (origin, initial) = inputs(ProcessIdentity {
        pid: birth.pid,
        created: birth.created,
    });
    let journal = DurableJournal::create(profile.gate(), origin, initial).unwrap();
    assert!(matches!(
        journal.authenticated_lua_recovery(),
        Err(CustodyError::Busy)
    ));
    drop(journal);
    assert!(matches!(
        DurableJournal::load(profile.gate()),
        Err(CustodyError::Busy)
    ));
}

#[test]
fn single_committed_snapshot_after_older_deletion_is_loadable() {
    let profile = Profile::new();
    let (origin, initial) = inputs(retired_test_owner());
    let mut journal = DurableJournal::create(profile.gate(), origin, initial.clone()).unwrap();
    let mut next = initial;
    next.checkpoint_sequence = 2;
    journal.persist(&next).unwrap();
    let older = journal.slots[1].take().unwrap();
    journal.gate.delete_journal(older).unwrap();
    drop(journal);
    assert_eq!(
        DurableJournal::load(profile.gate())
            .unwrap()
            .current
            .unwrap()
            .physical_sequence,
        2
    );
}

#[test]
fn mismatched_predecessor_is_rejected_despite_valid_dpapi() {
    let profile = Profile::new();
    let (origin, initial) = inputs(retired_test_owner());
    let mut journal = DurableJournal::create(profile.gate(), origin, initial.clone()).unwrap();
    let mut next = initial;
    next.checkpoint_sequence = 2;
    journal.persist(&next).unwrap();
    let held = journal.slots[0].take().unwrap();
    let mut envelope: Envelope =
        serde_json::from_slice(&decrypt(&journal.gate, &held).unwrap()).unwrap();
    envelope.predecessor_sha256 = "0".repeat(64);
    journal.gate.delete_journal(held).unwrap();
    let cipher = protect_bounded(
        &encoded(&envelope).unwrap(),
        true,
        ENTROPY,
        PLAIN_LIMIT,
        CIPHER_LIMIT,
    )
    .unwrap();
    drop(
        journal
            .gate
            .publish_journal(JournalSlot::Checkpoint0, cipher)
            .unwrap(),
    );
    drop(journal);
    assert!(DurableJournal::load(profile.gate()).is_err());
}

#[test]
fn physical_counter_exhaustion_rejects_before_publication() {
    let profile = Profile::new();
    let (origin, initial) = inputs(retired_test_owner());
    let mut journal = DurableJournal::create(profile.gate(), origin, initial.clone()).unwrap();
    journal.current.as_mut().unwrap().physical_sequence = u64::MAX - 2;
    assert!(journal.persist(&initial).is_err());
    // Existing exact held file remains present; no pending entry was created.
    assert!(
        journal
            .gate
            .load_journal(JournalSlot::Pending)
            .unwrap()
            .is_none()
    );
}

#[test]
fn header_only_interruption_restores_exact_pending_grant_not_empty_state() {
    let profile = Profile::new();
    let (origin, initial) = inputs(retired_test_owner());
    let mut journal = DurableJournal::create(profile.gate(), origin, initial.clone()).unwrap();
    let first = journal.slots[1].take().unwrap();
    journal.gate.delete_journal(first).unwrap();
    drop(journal);
    let loaded = DurableJournal::load(profile.gate()).unwrap();
    assert_eq!(loaded.current.as_ref().unwrap().physical_sequence, 1);
    let recovered = loaded.authenticated_checkpoint().unwrap();
    assert!(recovered.checkpoint() == &initial);
    assert!(matches!(
        recovered.checkpoint().pending,
        Some(PendingIntent::Grant { .. })
    ));
}

#[test]
fn lua_birth_is_durable_before_sink_success_and_cannot_be_replaced() {
    use crate::windows_lua_job::LuaBirthSink;
    let profile = Profile::new();
    let (origin, initial) = inputs(retired_test_owner());
    let mut journal = DurableJournal::create(profile.gate(), origin, initial).unwrap();
    let current = LuaBirth::current().unwrap();
    journal.checkpoint_birth(&current).unwrap();
    assert_eq!(journal.current.as_ref().unwrap().physical_sequence, 2);
    assert_eq!(
        journal
            .current
            .as_ref()
            .unwrap()
            .checkpoint
            .checkpoint_sequence,
        1
    );
    let mut changed = current.clone();
    changed.created += 1;
    assert!(journal.checkpoint_birth(&changed).is_err());
    journal.checkpoint_birth(&current).unwrap();
    assert_eq!(journal.current.as_ref().unwrap().physical_sequence, 2);
    drop(journal);
    let loaded = DurableJournal::load(profile.gate()).unwrap();
    assert!(loaded.current.as_ref().unwrap().lua_birth.as_ref() == Some(&current));
}

#[test]
fn authenticated_empty_named_job_recovery_uses_actual_retired_owner() {
    let profile = Profile::new();
    let (origin, initial) = inputs(retired_test_owner());
    let journal = DurableJournal::create(profile.gate(), origin, initial).unwrap();
    let authenticated = journal.authenticated_lua_recovery().unwrap();
    let mut recovery = crate::windows_lua_job::LuaRecovery::open(&authenticated).unwrap();
    let proof = recovery
        .cleanup_until(std::time::Instant::now() + std::time::Duration::from_secs(2))
        .unwrap();
    assert!(proof.matches(&authenticated));
}

#[test]
fn distinct_entropy_rejects_legacy_dpapi_record() {
    let legacy = protect(b"legacy storage", true).unwrap();
    assert!(protect_bounded(&legacy, false, ENTROPY, PLAIN_LIMIT, CIPHER_LIMIT).is_err());
    let journal =
        protect_bounded(b"durable storage", true, ENTROPY, PLAIN_LIMIT, CIPHER_LIMIT).unwrap();
    assert!(protect(&journal, false).is_err());
    assert!(
        protect_bounded(
            &vec![0; CIPHER_LIMIT + 1],
            false,
            ENTROPY,
            PLAIN_LIMIT,
            CIPHER_LIMIT
        )
        .is_err()
    );
}

#[test]
fn envelope_metadata_fits_reserved_budget_at_maximum_counter_width() {
    let (_origin, checkpoint) = inputs(retired_test_owner());
    let checkpoint_bytes = serde_json::to_vec(&checkpoint).unwrap().len();
    let envelope = Envelope {
        schema_version: 4,
        family_sha256: "a".repeat(64),
        physical_sequence: u64::MAX,
        predecessor_sha256: "b".repeat(64),
        lua_birth: Some(LuaBirth {
            pid: u32::MAX,
            created: u64::MAX,
        }),
        checkpoint,
    };
    let overhead = serde_json::to_vec(&envelope).unwrap().len() - checkpoint_bytes;
    assert!(overhead < 4096, "actual envelope overhead={overhead}");
}

#[test]
fn storage_repeats_logical_apply_reserve_before_any_publication() {
    use crate::durable_model::{
        ExactScalar, MutationId, MutationIntent, MutationPayload, Observation, VersionedValue,
    };
    let profile = Profile::new();
    let (origin, initial) = inputs(retired_test_owner());
    let mut journal = DurableJournal::create(profile.gate(), origin, initial.clone()).unwrap();
    let mut granted = initial;
    granted.checkpoint_sequence = 2;
    granted.pending = None;
    granted.grant_outcome = GrantOutcome::Granted { epoch: 1 };
    granted.originals = vec![Observation {
        binding: "switch".into(),
        generation: 0,
        value: ExactScalar::Bool { value: false },
    }];
    journal.persist(&granted).unwrap();
    let intent = MutationIntent::new(MutationPayload {
        session_id: granted.binding.session_id.clone(),
        target_instance: granted.binding.target_instance.clone(),
        id: MutationId::Apply { sequence: 1 },
        binding: "switch".into(),
        expected: VersionedValue {
            generation: 0,
            value: ExactScalar::Bool { value: false },
        },
        desired: ExactScalar::Bool { value: true },
    })
    .unwrap();
    let mut pending = granted.admit_apply(intent).unwrap();
    pending.checkpoint_sequence = u64::MAX - 2;
    pending.validate().unwrap();
    let before = journal.current_sha256.clone();
    assert!(journal.persist(&pending).is_err());
    assert_eq!(journal.current_sha256, before);
    assert!(
        journal
            .gate
            .load_journal(JournalSlot::Pending)
            .unwrap()
            .is_none()
    );
}

#[test]
fn shared_journal_serializes_the_same_gate_across_thread_handoff() {
    let profile = Profile::new();
    let (origin, initial) = inputs(retired_test_owner());
    let shared = SharedJournal::new(
        DurableJournal::create(profile.gate(), origin, initial.clone()).unwrap(),
    );
    let mut writer = shared.clone();
    let mut next = initial;
    next.checkpoint_sequence = 2;
    std::thread::spawn(move || writer.persist(&next))
        .join()
        .unwrap()
        .unwrap();
    assert_eq!(
        shared
            .authenticated_checkpoint()
            .unwrap()
            .checkpoint()
            .checkpoint_sequence,
        2
    );
    assert!(matches!(
        Gate::acquire_journal(&profile.0),
        Err(CustodyError::Busy)
    ));
    drop(shared);
    assert_eq!(
        DurableJournal::load(profile.gate())
            .unwrap()
            .authenticated_checkpoint()
            .unwrap()
            .checkpoint()
            .checkpoint_sequence,
        2
    );
}

#[test]
fn poisoned_shared_journal_never_supplies_proof_or_discards_its_record() {
    let profile = Profile::new();
    let (origin, initial) = inputs(retired_test_owner());
    let mut shared = SharedJournal::new(
        DurableJournal::create(profile.gate(), origin, initial.clone()).unwrap(),
    );
    let poison = shared.clone();
    assert!(
        std::thread::spawn(move || {
            let _guard = poison.inner.lock().unwrap();
            panic!("intentional shared-journal fault fixture");
        })
        .join()
        .is_err()
    );
    assert!(shared.persist(&initial).is_err());
    assert!(shared.authenticated_checkpoint().is_err());
    drop(shared);
    assert!(
        DurableJournal::load(profile.gate())
            .unwrap()
            .authenticated_checkpoint()
            .unwrap()
            .checkpoint()
            == &initial
    );
}

include!("durable-finalization-tests.rs");
include!("durable-selection-tests.rs");
