struct FinalizationFixture {
    shared: SharedJournal,
    broker: crate::broker::Broker<crate::broker::durable::tests::ScriptTarget>,
    lua: crate::windows_lua_job::LuaLifetime,
}

fn finalization_fixture(profile: &Profile) -> FinalizationFixture {
    finalization_fixture_at(&profile.0)
}

fn finalization_fixture_at(path: &std::path::Path) -> FinalizationFixture {
    // Pure cancel-never-granted adapter; actual filesystem, Job and I/O proof.
    // This fixture does not claim actual target-process recovery.
    let fixture = crate::broker::durable::tests::Fixture::new();
    let lua = crate::windows_lua_job::LuaLifetime::reserve_recoverable().unwrap();
    let current = LuaBirth::current().unwrap();
    let origin = Origin::new(
        &fixture.program,
        &fixture.context,
        &fixture.identity,
        ProcessIdentity {
            pid: 42,
            created: 9,
        },
        ProcessIdentity {
            pid: current.pid,
            created: current.created,
        },
        lua.containment().unwrap().clone(),
        &"9".repeat(64),
    )
    .unwrap();
    let shared = SharedJournal::new(
        DurableJournal::create(
            Arc::new(Gate::acquire_journal(path).unwrap()),
            origin,
            fixture.initial.clone(),
        )
        .unwrap(),
    );
    let mut broker = crate::broker::Broker::with_durable(
        fixture.program.clone(),
        fixture.context.clone(),
        fixture.identity.clone(),
        fixture.target(),
        crate::broker::ExecutionFence::new(),
        shared.authenticated_checkpoint().unwrap(),
        Box::new(shared.clone()),
    )
    .unwrap();
    broker.close();
    assert!(broker.durable_cleanup().is_some());
    FinalizationFixture {
        shared,
        broker,
        lua,
    }
}

#[test]
fn finalization_child() {
    let Ok(path) = std::env::var("TWEAKLOOM_TEST_FINALIZATION_PATH") else {
        return;
    };
    let path = std::path::PathBuf::from(path);
    assert_eq!(path.parent(), Some(std::env::temp_dir().as_path()));
    assert!(
        path.file_name()
            .unwrap()
            .to_str()
            .unwrap()
            .starts_with("tweakloom-durable-storage-")
    );
    let token = std::env::var("TWEAKLOOM_TEST_FINALIZATION_TOKEN").unwrap();
    assert!(crate::profile_custodian::valid_hex(&token, 32));
    assert_eq!(
        std::fs::read(path.join("fixture.owner")).unwrap(),
        token.as_bytes()
    );
    let cut: usize = std::env::var("TWEAKLOOM_TEST_FINALIZATION_CUT")
        .unwrap()
        .parse()
        .unwrap();
    assert!(cut <= 4);
    let mut fixture = finalization_fixture_at(&path);
    let authenticated = fixture.shared.authenticated_checkpoint().unwrap();
    let session = authenticated.checkpoint().binding.session_id.clone();
    let family = authenticated.family_sha256().to_owned();
    let lua = fixture
        .lua
        .cleanup_until(std::time::Instant::now() + std::time::Duration::from_secs(3))
        .unwrap();
    let io = crate::runtime_owner::cleanup_for_test(&session, &family);
    let mut completion = fixture
        .shared
        .begin_finalization(
            fixture.broker.durable_cleanup().unwrap(),
            LuaCompletion::Live(&lua),
            &io,
        )
        .unwrap();
    for _ in 0..cut {
        completion
            .advance(
                &io,
                std::time::Instant::now() + std::time::Duration::from_secs(3),
            )
            .unwrap();
    }
    // Deliberately bypass Rust destructors to exercise real process-death lock,
    // namespace and named-Job closure. No target was ever granted or changed.
    std::process::exit(0);
}

fn run_finalization_child(profile: &Profile, cut: usize) {
    use std::process::{Child, Command, Stdio};
    struct Held(Child);
    impl Drop for Held {
        fn drop(&mut self) {
            if self.0.try_wait().ok().flatten().is_some() {
                return;
            }
            let _ = self.0.kill();
            let deadline = std::time::Instant::now() + std::time::Duration::from_secs(3);
            while self.0.try_wait().ok().flatten().is_none() {
                assert!(
                    std::time::Instant::now() < deadline || std::thread::panicking(),
                    "owned finalization child cleanup unconfirmed"
                );
                if std::time::Instant::now() >= deadline {
                    return;
                }
                std::thread::sleep(std::time::Duration::from_millis(5));
            }
        }
    }
    let token = challenge().unwrap();
    std::fs::write(profile.0.join("fixture.owner"), token.as_bytes()).unwrap();
    let mut child = Held(
        Command::new(std::env::current_exe().unwrap())
            .args([
                "--exact",
                "storage_custody::windows::durable::tests::finalization_child",
                "--nocapture",
            ])
            .env("TWEAKLOOM_TEST_FINALIZATION_PATH", &profile.0)
            .env("TWEAKLOOM_TEST_FINALIZATION_TOKEN", &token)
            .env("TWEAKLOOM_TEST_FINALIZATION_CUT", cut.to_string())
            .stdin(Stdio::null())
            .stdout(Stdio::null())
            .stderr(Stdio::null())
            .spawn()
            .unwrap(),
    );
    let deadline = std::time::Instant::now() + std::time::Duration::from_secs(3);
    loop {
        if let Some(status) = child.0.try_wait().unwrap() {
            assert!(status.success(), "finalization cut {cut} failed: {status}");
            break;
        }
        assert!(
            std::time::Instant::now() < deadline,
            "finalization cut {cut} startup budget exhausted"
        );
        std::thread::sleep(std::time::Duration::from_millis(5));
    }
}

#[test]
fn process_death_after_each_finalization_deletion_is_recoverable() {
    for cut in 0..=4 {
        let profile = Profile::new();
        run_finalization_child(&profile, cut);
        match Completion::discover(profile.gate()).unwrap() {
            CompletionDiscovery::Found(mut completion) => {
                assert!(cut < 4);
                let io = crate::runtime_owner::cleanup_for_test(
                    completion.session_id(),
                    completion.family_sha256(),
                );
                completion
                    .finish(
                        &io,
                        std::time::Instant::now() + std::time::Duration::from_secs(3),
                    )
                    .unwrap();
                completion
                    .finish(
                        &io,
                        std::time::Instant::now() + std::time::Duration::from_secs(3),
                    )
                    .unwrap();
            }
            CompletionDiscovery::NoRecord => assert_eq!(
                cut, 4,
                "no-record is unknown history, never a cleanup proof"
            ),
        }
        assert!(Gate::acquire_storage(&profile.0).is_ok());
    }
}

#[test]
fn corrupt_residual_is_preserved_even_beside_valid_completion_seal() {
    let profile = Profile::new();
    run_finalization_child(&profile, 1);
    std::fs::write(
        profile.0.join("runtime-custody.journal-header"),
        b"corrupt residual",
    )
    .unwrap();
    assert!(Completion::discover(profile.gate()).is_err());
    assert_eq!(
        std::fs::read(profile.0.join("runtime-custody.journal-header")).unwrap(),
        b"corrupt residual"
    );
    assert!(profile.0.join("runtime-custody.completion").is_file());
}

#[test]
fn partial_completion_publication_and_corrupt_seal_remain_unresolved() {
    for partial in [true, false] {
        let profile = Profile::new();
        run_finalization_child(&profile, 0);
        let path = profile.0.join(if partial {
            "runtime-custody.completion-pending"
        } else {
            "runtime-custody.completion"
        });
        std::fs::write(&path, b"interrupted or corrupt completion").unwrap();
        assert!(Completion::discover(profile.gate()).is_err());
        assert_eq!(
            std::fs::read(&path).unwrap(),
            b"interrupted or corrupt completion"
        );
        assert!(profile.0.join("runtime-custody.journal-header").is_file());
        assert!(profile.0.join("runtime-custody.checkpoint-0").is_file());
        assert!(profile.0.join("runtime-custody.checkpoint-1").is_file());
    }
}

#[test]
fn valid_foreign_checkpoint_cannot_be_deleted_using_another_seal() {
    let profile = Profile::new();
    let foreign = Profile::new();
    run_finalization_child(&profile, 0);
    run_finalization_child(&foreign, 0);
    let name = "runtime-custody.checkpoint-0";
    let substituted = std::fs::read(foreign.0.join(name)).unwrap();
    std::fs::write(profile.0.join(name), &substituted).unwrap();
    assert!(Completion::discover(profile.gate()).is_err());
    assert_eq!(std::fs::read(profile.0.join(name)).unwrap(), substituted);
    assert!(profile.0.join("runtime-custody.completion").is_file());
    assert!(profile.0.join("runtime-custody.journal-header").is_file());
}

#[test]
fn expired_completion_budget_keeps_every_record_for_retry() {
    let profile = Profile::new();
    run_finalization_child(&profile, 0);
    let CompletionDiscovery::Found(mut completion) = Completion::discover(profile.gate()).unwrap()
    else {
        panic!("sealed completion missing");
    };
    let io =
        crate::runtime_owner::cleanup_for_test(completion.session_id(), completion.family_sha256());
    assert!(completion.advance(&io, std::time::Instant::now()).is_err());
    for name in [
        "runtime-custody.completion",
        "runtime-custody.journal-header",
        "runtime-custody.checkpoint-0",
        "runtime-custody.checkpoint-1",
    ] {
        assert!(profile.0.join(name).is_file());
    }
    completion
        .finish(
            &io,
            std::time::Instant::now() + std::time::Duration::from_secs(3),
        )
        .unwrap();
}

#[test]
fn still_live_sealer_blocks_completion_discovery() {
    let profile = Profile::new();
    let mut fixture = finalization_fixture(&profile);
    let authenticated = fixture.shared.authenticated_checkpoint().unwrap();
    let io = crate::runtime_owner::cleanup_for_test(
        &authenticated.checkpoint().binding.session_id,
        authenticated.family_sha256(),
    );
    let lua = fixture
        .lua
        .cleanup_until(std::time::Instant::now() + std::time::Duration::from_secs(3))
        .unwrap();
    let completion = fixture
        .shared
        .begin_finalization(
            fixture.broker.durable_cleanup().unwrap(),
            LuaCompletion::Live(&lua),
            &io,
        )
        .unwrap();
    // Release held file objects/Gate but keep their actual creator process
    // alive. Otherwise exclusive file sharing rejects reopening before the
    // owner/sealer retirement check is reached.
    drop(completion);
    drop(fixture);
    assert!(matches!(
        Completion::discover(profile.gate()),
        Err(CustodyError::Busy)
    ));
    assert!(profile.0.join("runtime-custody.completion").is_file());
    assert!(profile.0.join("runtime-custody.journal-header").is_file());
}

#[test]
fn finalization_requires_joint_proof_and_retires_all_fixed_files() {
    let profile = Profile::new();
    let mut fixture = finalization_fixture(&profile);
    let authenticated = fixture.shared.authenticated_checkpoint().unwrap();
    let session = authenticated.checkpoint().binding.session_id.clone();
    let family = authenticated.family_sha256().to_owned();
    let lua = fixture
        .lua
        .cleanup_until(std::time::Instant::now() + std::time::Duration::from_secs(3))
        .unwrap();
    let io = crate::runtime_owner::cleanup_for_test(&session, &family);
    let mut completed = fixture
        .shared
        .begin_finalization(
            fixture.broker.durable_cleanup().unwrap(),
            LuaCompletion::Live(&lua),
            &io,
        )
        .unwrap();
    assert!(fixture.shared.authenticated_checkpoint().is_err());
    assert!(
        fixture
            .shared
            .clone()
            .persist(authenticated.checkpoint())
            .is_err()
    );
    completed
        .finish(
            &io,
            std::time::Instant::now() + std::time::Duration::from_secs(3),
        )
        .unwrap();
    for slot in JournalSlot::ALL {
        assert!(completed.gate.load_journal(slot).unwrap().is_none());
    }
    drop(completed);
    drop(fixture);
    assert!(Gate::acquire_storage(&profile.0).is_ok());
}

#[test]
fn unrelated_family_io_or_lua_proof_cannot_publish_completion() {
    let profile = Profile::new();
    let other_profile = Profile::new();
    let mut fixture = finalization_fixture(&profile);
    let other = finalization_fixture(&other_profile);
    let authenticated = fixture.shared.authenticated_checkpoint().unwrap();
    let session = authenticated.checkpoint().binding.session_id.clone();
    let family = authenticated.family_sha256().to_owned();
    let lua = fixture
        .lua
        .cleanup_until(std::time::Instant::now() + std::time::Duration::from_secs(3))
        .unwrap();
    let wrong_io = crate::runtime_owner::cleanup_for_test(&session, &"0".repeat(64));
    assert!(
        fixture
            .shared
            .begin_finalization(
                fixture.broker.durable_cleanup().unwrap(),
                LuaCompletion::Live(&lua),
                &wrong_io
            )
            .is_err()
    );
    let io = crate::runtime_owner::cleanup_for_test(&session, &family);
    assert!(
        fixture
            .shared
            .begin_finalization(
                other.broker.durable_cleanup().unwrap(),
                LuaCompletion::Live(&lua),
                &io
            )
            .is_err()
    );
    let mut other_lua = crate::windows_lua_job::LuaLifetime::reserve_recoverable().unwrap();
    let wrong_lua = other_lua
        .cleanup_until(std::time::Instant::now() + std::time::Duration::from_secs(3))
        .unwrap();
    assert!(
        fixture
            .shared
            .begin_finalization(
                fixture.broker.durable_cleanup().unwrap(),
                LuaCompletion::Live(&wrong_lua),
                &io
            )
            .is_err()
    );
    assert!(fixture.shared.authenticated_checkpoint().is_ok());
    assert!(
        fixture
            .shared
            .inner
            .lock()
            .unwrap()
            .gate
            .load_journal(JournalSlot::Completion)
            .unwrap()
            .is_none()
    );
}
