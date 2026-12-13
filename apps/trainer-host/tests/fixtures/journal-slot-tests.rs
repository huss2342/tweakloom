use super::*;
use std::sync::atomic::{AtomicU64, Ordering};

static NEXT: AtomicU64 = AtomicU64::new(0);
struct Profile(PathBuf);
impl Profile {
    fn new() -> Self {
        let path = std::env::temp_dir().join(format!(
            "tweakloom-journal-slots-{}-{}-{}",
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
}
impl Drop for Profile {
    fn drop(&mut self) {
        std::fs::remove_dir_all(&self.0).unwrap();
    }
}

#[test]
fn journal_slots_block_ordinary_acquisition_even_without_active_record() {
    for slot in JournalSlot::ALL {
        let profile = Profile::new();
        std::fs::write(profile.0.join(slot.name()), b"unresolved").unwrap();
        assert!(matches!(
            Gate::acquire_storage(&profile.0),
            Err(CustodyError::Unresolved)
        ));
        let gate = Gate::acquire_journal(&profile.0).unwrap();
        let held = gate.load_journal(slot).unwrap().unwrap();
        assert_eq!(gate.journal_bytes(&held), b"unresolved");
        gate.delete_journal(held).unwrap();
    }
}

#[test]
fn journal_large_slot_roundtrip_does_not_relax_legacy_storage_limit() {
    let profile = Profile::new();
    let gate = Gate::acquire_journal(&profile.0).unwrap();
    let bytes = vec![42; 512 * 1024 + 1024];
    let held = gate
        .publish_journal(JournalSlot::Checkpoint0, bytes.clone())
        .unwrap();
    assert_eq!(gate.journal_bytes(&held), bytes);
    assert!(gate.load_storage(JournalSlot::Checkpoint0.name()).is_err());
    gate.verify_journal(&held).unwrap();
    gate.delete_journal(held).unwrap();
}

#[test]
fn journal_publication_never_replaces_committed_slot() {
    let profile = Profile::new();
    let gate = Gate::acquire_journal(&profile.0).unwrap();
    let original = gate
        .publish_journal(JournalSlot::Header, b"original".to_vec())
        .unwrap();
    assert!(
        gate.publish_journal(JournalSlot::Header, b"replacement".to_vec())
            .is_err()
    );
    assert_eq!(gate.journal_bytes(&original), b"original");
    gate.verify_journal(&original).unwrap();
    gate.delete_journal(original).unwrap();
}

#[test]
fn journal_rejects_empty_oversize_and_pending_destination_before_creation() {
    let profile = Profile::new();
    let gate = Gate::acquire_journal(&profile.0).unwrap();
    assert!(gate.publish_journal(JournalSlot::Header, vec![]).is_err());
    assert!(
        gate.publish_journal(JournalSlot::Header, vec![0; JOURNAL_CIPHER_LIMIT + 1])
            .is_err()
    );
    assert!(gate.publish_journal(JournalSlot::Pending, vec![1]).is_err());
    for slot in JournalSlot::ALL {
        assert!(gate.load_journal(slot).unwrap().is_none());
    }
}

#[test]
fn journal_rejects_hardlinked_and_directory_entries() {
    for directory in [false, true] {
        let profile = Profile::new();
        let path = profile.0.join(JournalSlot::Checkpoint1.name());
        if directory {
            std::fs::create_dir(&path).unwrap();
        } else {
            std::fs::write(&path, b"linked").unwrap();
            std::fs::hard_link(&path, profile.0.join("second-link")).unwrap();
        }
        let gate = Gate::acquire_journal(&profile.0).unwrap();
        assert!(gate.load_journal(JournalSlot::Checkpoint1).is_err());
    }
}

#[test]
fn journal_handle_cannot_clear_another_profile() {
    let profile = Profile::new();
    let other = Profile::new();
    let gate = Gate::acquire_journal(&profile.0).unwrap();
    let other_gate = Gate::acquire_journal(&other.0).unwrap();
    let held = gate
        .publish_journal(JournalSlot::Checkpoint0, b"first".to_vec())
        .unwrap();
    let other_held = other_gate
        .publish_journal(JournalSlot::Checkpoint0, b"second".to_vec())
        .unwrap();
    assert!(other_gate.verify_journal(&held).is_err());
    assert!(other_gate.delete_journal(held).is_err());
    other_gate.verify_journal(&other_held).unwrap();
    other_gate.delete_journal(other_held).unwrap();
    let original = gate
        .load_journal(JournalSlot::Checkpoint0)
        .unwrap()
        .unwrap();
    assert_eq!(gate.journal_bytes(&original), b"first");
    gate.delete_journal(original).unwrap();
}

#[test]
fn pending_uncertainty_is_preserved_and_cannot_be_overwritten() {
    let profile = Profile::new();
    let pending = profile.0.join(JournalSlot::Pending.name());
    std::fs::write(&pending, b"interrupted").unwrap();
    let gate = Gate::acquire_journal(&profile.0).unwrap();
    assert!(
        gate.publish_journal(JournalSlot::Header, b"new".to_vec())
            .is_err()
    );
    assert_eq!(std::fs::read(&pending).unwrap(), b"interrupted");
    assert!(gate.load_journal(JournalSlot::Header).unwrap().is_none());
}

#[test]
fn completion_uses_distinct_pending_name_and_larger_bounded_slot() {
    let profile = Profile::new();
    let gate = Gate::acquire_journal(&profile.0).unwrap();
    let bytes = vec![7; 1024 * 1024 + 16 * 1024];
    let held = gate
        .publish_journal(JournalSlot::Completion, bytes.clone())
        .unwrap();
    assert_eq!(gate.journal_bytes(&held), bytes);
    assert!(gate.load_journal(JournalSlot::Pending).unwrap().is_none());
    assert!(
        gate.load_journal(JournalSlot::CompletionPending)
            .unwrap()
            .is_none()
    );
    assert!(
        gate.publish_journal(JournalSlot::CompletionPending, vec![1])
            .is_err()
    );
    gate.delete_journal(held).unwrap();
}

#[test]
fn completion_pending_never_allows_checkpoint_publication() {
    let profile = Profile::new();
    std::fs::write(
        profile.0.join("runtime-custody.completion-pending"),
        b"partial seal",
    )
    .unwrap();
    let gate = Gate::acquire_journal(&profile.0).unwrap();
    assert!(
        gate.publish_journal(JournalSlot::Checkpoint0, vec![1])
            .is_err()
    );
    assert_eq!(
        std::fs::read(profile.0.join("runtime-custody.completion-pending")).unwrap(),
        b"partial seal"
    );
}
