use super::*;

#[test]
fn live_cleanup_proof_is_bound_to_its_named_containment() {
    let mut first = LuaLifetime::reserve_recoverable().unwrap();
    let second = LuaLifetime::reserve_recoverable().unwrap();
    let first_identity = first.containment().unwrap().clone();
    let second_identity = second.containment().unwrap().clone();
    let proof = first
        .cleanup_until(Instant::now() + Duration::from_secs(2))
        .unwrap();
    assert!(proof.matches_containment(&first_identity, None));
    assert!(!proof.matches_containment(&second_identity, None));
    let current = LuaBirth::current().unwrap();
    assert!(!proof.matches_containment(&first_identity, Some(&current)));
}

#[test]
fn anonymous_cleanup_cannot_complete_a_named_journal() {
    let named = LuaLifetime::reserve_recoverable().unwrap();
    let mut anonymous = LuaLifetime::new();
    let proof = anonymous
        .cleanup_until(Instant::now() + Duration::from_secs(2))
        .unwrap();
    assert!(!proof.matches_containment(named.containment().unwrap(), None));
}

#[test]
fn live_cleanup_matches_the_actual_retired_child_birth_only() {
    struct Capture(Option<LuaBirth>);
    impl LuaBirthSink for Capture {
        fn checkpoint_birth(&mut self, birth: &LuaBirth) -> io::Result<()> {
            self.0 = Some(birth.clone());
            Ok(())
        }
    }
    let mut lifetime = LuaLifetime::reserve_recoverable().unwrap();
    let identity = lifetime.containment().unwrap().clone();
    let executable = std::env::current_exe().unwrap();
    let directory = executable.parent().unwrap().parent().unwrap();
    let mut sink = Capture(None);
    let _pipes = spawn(
        lifetime.job.as_ref().unwrap(),
        directory,
        &mut lifetime.process,
        Some((&mut sink, lifetime.stop.as_ref())),
    )
    .unwrap();
    let actual = sink.0.unwrap();
    let proof = lifetime
        .cleanup_until(Instant::now() + Duration::from_secs(3))
        .unwrap();
    assert!(proof.matches_containment(&identity, Some(&actual)));
    assert!(proof.matches_containment(&identity, None));
    let mut wrong = actual;
    wrong.created += 1;
    assert!(!proof.matches_containment(&identity, Some(&wrong)));
}
