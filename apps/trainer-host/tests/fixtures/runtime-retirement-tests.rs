use super::*;

#[test]
fn retired_io_proof_is_bound_to_exact_session_and_journal_family() {
    let session = "a".repeat(32);
    let family = "b".repeat(64);
    let proof = cleanup_for_test(&session, &family);
    assert!(proof.matches_family(&session, &family));
    assert!(!proof.matches_family(&"c".repeat(32), &family));
    assert!(!proof.matches_family(&session, &"d".repeat(64)));
}

#[test]
fn actual_active_io_cannot_mint_a_retirement_proof() {
    let mut io = transport_for_test();
    let session = "a".repeat(32);
    let family = "b".repeat(64);
    assert!(strict_runtime_cleanup(&io, &session, &family).is_none());
    assert!(io.retire(Instant::now() + Duration::from_secs(3)));
    assert!(strict_runtime_cleanup(&io, &session, &family).is_some());
}
