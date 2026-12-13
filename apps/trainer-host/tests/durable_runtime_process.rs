#![cfg(windows)]
//! Actual native managed owner against an independently surviving target.
//! The target's later retirement is resource cleanup, never restoration proof.
#[path = "fixtures/recoverable-adapter.rs"]
pub mod adapter;
#[path = "fixtures/mapped-journal.rs"]
mod mapped_journal;

use adapter::{OwnedTarget, windows::Pipe, wire::PausePoint};
use serde_json::{Value, json};
use std::{
    collections::BTreeMap,
    fs::{self, File, OpenOptions},
    io::{self, Write},
    path::{Path, PathBuf},
    process::{Child, Command, Stdio},
    thread,
    time::{Duration, Instant},
};
use tweakloom_trainer_host::durable_model::{
    BindingSchema, ExactScalar, ExactValueSpec, Observation,
};

fn invalid() -> io::Error {
    io::ErrorKind::InvalidData.into()
}
fn ensure(condition: bool) -> io::Result<()> {
    if condition { Ok(()) } else { Err(invalid()) }
}
fn boolean(value: bool) -> ExactScalar {
    ExactScalar::Bool { value }
}

struct Stage {
    root: PathBuf,
    directory: PathBuf,
}
impl Stage {
    fn new() -> io::Result<Self> {
        let root =
            fs::canonicalize(Path::new(env!("CARGO_MANIFEST_DIR")).join("../../.workbench"))?;
        let directory = root.join(format!(
            "durable-runtime-c-{}",
            adapter::windows::random_hex()?
        ));
        fs::create_dir(&directory)?;
        ensure(fs::canonicalize(&directory)? == directory)?;
        fs::create_dir(directory.join("profile"))?;
        Ok(Self { root, directory })
    }
    fn stage(&self, source: &Path, name: &str) -> io::Result<()> {
        let bytes = fs::read(source)?;
        ensure(!bytes.is_empty() && bytes.len() <= 128 * 1024 * 1024)?;
        let mut output = OpenOptions::new()
            .write(true)
            .create_new(true)
            .open(self.directory.join(name))?;
        output.write_all(&bytes)?;
        output.sync_all()
    }
    fn remove(self) -> io::Result<()> {
        let actual = fs::canonicalize(&self.directory)?;
        ensure(
            actual == self.directory
                && actual.parent() == Some(self.root.as_path())
                && actual
                    .file_name()
                    .and_then(|s| s.to_str())
                    .is_some_and(|v| v.starts_with("durable-runtime-c-")),
        )?;
        // Test-only, exact fresh owned tree; called only after confirmed owned exits.
        // Windows can retain an image mapping briefly after child close. A
        // sharing violation is not cleanup proof: require actual removal within
        // a separate bounded teardown window, preserving every other error.
        let deadline = Instant::now() + Duration::from_secs(3);
        loop {
            ensure(fs::canonicalize(&self.directory)? == actual)?;
            match fs::remove_dir_all(&actual) {
                Ok(()) => return Ok(()),
                Err(error)
                    if matches!(error.raw_os_error(), Some(32 | 33))
                        && Instant::now() < deadline =>
                {
                    thread::sleep(Duration::from_millis(10));
                }
                Err(error) => return Err(error),
            }
        }
    }
}

struct Node {
    child: Child,
    input: Option<Pipe>,
    output: Pipe,
    stderr: Pipe,
    reaped: bool,
}
impl Node {
    fn spawn(directory: &Path, scenario: &str) -> io::Result<Self> {
        let (input, child_input) = Pipe::pair()?;
        let (output, child_output) = Pipe::pair()?;
        let (stderr, child_error) = Pipe::pair()?;
        let script =
            Path::new(env!("CARGO_MANIFEST_DIR")).join("tests/fixtures/durable-runtime-client.cjs");
        let node_executable = std::env::var_os("TWEAKLOOM_DURABLE_TEST_NODE_EXE")
            .unwrap_or_else(|| "C:/Program Files/nodejs/node.exe".into());
        let mut command = Command::new(node_executable);
        // Strip only Rust's internally returned local extended-path prefix for
        // Node's strict local-path API, never a caller-selected UNC alias.
        let directory_text = directory.to_str().ok_or_else(invalid)?;
        let node_directory = directory_text
            .strip_prefix(r"\\?\")
            .unwrap_or(directory_text);
        ensure(!node_directory.starts_with(r"\\"))?;
        ensure(
            [
                "lifecycle",
                "incomplete-eof",
                "seal-publication-failure",
                "restart-recovery",
                "installed-recovery",
                "recovery-handoff-loss",
                "recovery-restore-loss",
                "recovery-release-loss",
                "restart-foreign-generation",
                "installed-tampered-archive",
                "installed-missing-archive",
                "restart-target-retired",
                "retired-completion-deletion-interruption",
                "restart-normal-live-target",
                "completion-deletion-interruption",
            ]
            .contains(&scenario),
        )?;
        command
            .arg(script)
            .arg(node_directory)
            .arg(scenario)
            .env_clear();
        for name in ["SystemRoot", "WINDIR", "TEMP", "TMP", "TMPDIR"] {
            if let Some(value) = std::env::var_os(name) {
                command.env(name, value);
            }
        }
        let child = command
            .stdin(Stdio::from(File::from(child_input.held)))
            .stdout(Stdio::from(File::from(child_output.held)))
            .stderr(Stdio::from(File::from(child_error.held)))
            .spawn()?;
        // Child ownership installed immediately; no fallible setup after spawn.
        Ok(Self {
            child,
            input: Some(input),
            output,
            stderr,
            reaped: false,
        })
    }
    fn event(&mut self, expected: &str) -> io::Result<()> {
        let deadline = Instant::now() + Duration::from_secs(20);
        while Instant::now() < deadline {
            if let Some(bytes) = self.output.poll_frame()? {
                let event: Value = serde_json::from_slice(&bytes).map_err(|_| invalid())?;
                if event != json!({"event": expected}) {
                    eprintln!(
                        "owned driver expected {expected}, received fixed event {}",
                        event["event"]
                    );
                    if event["event"] == "failed" {
                        eprintln!(
                            "owned driver fixed failure phase/code: {}/{}",
                            event["phase"], event["code"]
                        );
                    }
                    return Err(invalid());
                }
                return Ok(());
            }
            if let Some(bytes) = self.stderr.poll_frame()? {
                // The fixture has no secrets. Do not echo arbitrary child output.
                eprintln!("owned driver stderr frame length {}", bytes.len());
                return Err(invalid());
            }
            if self.child.try_wait()?.is_some() {
                return Err(invalid());
            }
            thread::sleep(Duration::from_millis(2));
        }
        Err(io::ErrorKind::TimedOut.into())
    }
    fn advance(&self) -> io::Result<()> {
        // Pipe::write JSON would quote this private control line.
        use std::os::windows::io::AsRawHandle;
        let pipe = self.input.as_ref().ok_or_else(invalid)?;
        let bytes = b"continue\n";
        let mut written = 0;
        adapter::windows::check(unsafe {
            windows_sys::Win32::Storage::FileSystem::WriteFile(
                pipe.held.as_raw_handle(),
                bytes.as_ptr(),
                bytes.len() as u32,
                &mut written,
                std::ptr::null_mut(),
            )
        })?;
        ensure(written == bytes.len() as u32)
    }
    fn finish(&mut self) -> io::Result<()> {
        self.input.take();
        let deadline = Instant::now() + Duration::from_secs(25);
        while Instant::now() < deadline {
            if let Some(status) = self.child.try_wait()? {
                self.reaped = true;
                return ensure(status.success());
            }
            thread::sleep(Duration::from_millis(2));
        }
        Err(io::ErrorKind::TimedOut.into())
    }
}
impl Drop for Node {
    fn drop(&mut self) {
        if !self.reaped {
            self.input.take();
            let _ = self.child.kill();
            let deadline = Instant::now() + Duration::from_secs(3);
            while Instant::now() < deadline {
                if self.child.try_wait().is_ok_and(|v| v.is_some()) {
                    self.reaped = true;
                    break;
                }
                thread::sleep(Duration::from_millis(2));
            }
            if !self.reaped {
                eprintln!("owned driver termination unconfirmed");
            }
        }
    }
}

fn fixture() -> (Stage, OwnedTarget) {
    let stage = Stage::new().unwrap();
    let gateway = Path::new(env!("CARGO_BIN_EXE_tweakloom-durable-runtime-fixture"));
    let compiled = gateway.parent().unwrap();
    stage
        .stage(gateway, "tweakloom-durable-runtime-fixture.exe")
        .unwrap();
    stage
        .stage(
            &compiled.join("tweakloom-trainer-host.exe"),
            "tweakloom-trainer-host.exe",
        )
        .unwrap();
    stage
        .stage(
            &compiled.join("tweakloom-profile-custodian.exe"),
            "tweakloom-profile-custodian.exe",
        )
        .unwrap();
    stage
        .stage(
            &compiled.join("tweakloom-runtime-custodian.exe"),
            "tweakloom-runtime-custodian.exe",
        )
        .unwrap();
    let target = OwnedTarget::spawn(
        env!("CARGO_BIN_EXE_tweakloom-recoverable-target-fixture"),
        vec![BindingSchema {
            id: "switch".into(),
            value: ExactValueSpec::Toggle { default: false },
        }],
        vec![Observation {
            binding: "switch".into(),
            generation: 0,
            value: boolean(false),
        }],
    )
    .unwrap();
    let mut endpoint = OpenOptions::new()
        .write(true)
        .create_new(true)
        .open(stage.directory.join("recoverable-target.endpoint.json"))
        .unwrap();
    endpoint
        .write_all(&serde_json::to_vec(target.endpoint()).unwrap())
        .unwrap();
    endpoint.sync_all().unwrap();
    drop(endpoint);
    (stage, target)
}

#[test]
fn native_managed_runtime_grants_applies_restores_and_releases_the_same_surviving_target() {
    let (stage, mut target) = fixture();
    let mut node = Node::spawn(&stage.directory, "lifecycle").unwrap();
    let result = (|| -> io::Result<()> {
        node.event("busy-confirmed")?;
        ensure(
            target.inspect("switch")?
                == Observation {
                    binding: "switch".into(),
                    generation: 0,
                    value: boolean(false),
                },
        )?;
        node.advance()?;
        for (applied, closed, generation) in [
            ("applied", "closed", 1),
            ("second-applied", "second-closed", 3),
        ] {
            node.event(applied)?;
            ensure(target.is_alive()?)?;
            ensure(
                target.inspect("switch")?
                    == Observation {
                        binding: "switch".into(),
                        generation,
                        value: boolean(true),
                    },
            )?;
            node.advance()?;
            node.event(closed)?;
            ensure(target.is_alive()?)?;
            ensure(
                target.inspect("switch")?
                    == Observation {
                        binding: "switch".into(),
                        generation: generation + 1,
                        value: boolean(false),
                    },
            )?;
            node.advance()?;
        }
        for event in ["normal-reserved", "normal-rejected-closed"] {
            node.event(event)?;
            ensure(target.is_alive()?)?;
            ensure(
                target.inspect("switch")?
                    == Observation {
                        binding: "switch".into(),
                        generation: 4,
                        value: boolean(false),
                    },
            )?;
            node.advance()?;
        }
        node.event("ordinary-free")?;
        ensure(target.is_alive()?)?;
        Ok(())
    })();
    let node_result = node.finish();
    let final_value = target.inspect("switch");
    let target_live = target.is_alive();
    if let Ok(value) = &final_value {
        eprintln!(
            "owned final target generation {}, baseline {}, live {}",
            value.generation,
            value.value == boolean(false),
            target_live.as_ref().is_ok_and(|live| *live)
        );
    }
    let target_result = target.retire();
    let reaped = node.reaped;
    drop(node);
    if reaped && target_result.is_ok() {
        stage.remove().unwrap();
    }
    assert!(
        result.is_ok(),
        "actual native durable runtime lifecycle failed: {result:?}"
    );
    assert!(
        node_result.is_ok(),
        "owned driver did not exit successfully: {node_result:?}"
    );
    target_result.unwrap();
}

fn journal_snapshot(profile: &Path) -> io::Result<BTreeMap<String, Vec<u8>>> {
    let mut result = BTreeMap::new();
    for name in [
        "runtime-custody.journal-header",
        "runtime-custody.checkpoint-0",
        "runtime-custody.checkpoint-1",
    ] {
        let path = profile.join(name);
        let metadata = match fs::symlink_metadata(&path) {
            Ok(metadata) => metadata,
            Err(error) if error.kind() == io::ErrorKind::NotFound => continue,
            Err(error) => return Err(error),
        };
        ensure(
            metadata.is_file()
                && !metadata.is_symlink()
                && metadata.len() > 0
                && metadata.len() <= 1024 * 1024,
        )?;
        let bytes = fs::read(&path)?;
        ensure(bytes.len() as u64 == metadata.len())?;
        result.insert(name.into(), bytes);
    }
    ensure(result.contains_key("runtime-custody.journal-header") && result.len() >= 2)?;
    Ok(result)
}

#[test]
fn native_restart_recovery_restores_the_original_surviving_target_after_actual_owner_death() {
    restart_recovery_scenario("restart-recovery");
}
#[test]
fn installed_restart_recovery_reconstructs_the_original_program_without_account_or_keys() {
    restart_recovery_scenario("installed-recovery");
}
#[test]
fn recovery_owner_death_after_committed_handoff_before_ack_preserves_exactly_once_restoration() {
    restart_recovery_scenario("recovery-handoff-loss");
}
#[test]
fn recovery_owner_death_after_committed_restore_before_ack_preserves_exactly_once_restoration() {
    restart_recovery_scenario("recovery-restore-loss");
}
#[test]
fn recovery_owner_death_after_committed_release_before_ack_preserves_exactly_once_restoration() {
    restart_recovery_scenario("recovery-release-loss");
}
#[test]
fn restart_recovery_preserves_foreign_generation_and_retains_unresolved_obligations() {
    restart_recovery_scenario("restart-foreign-generation");
}
#[test]
fn installed_recovery_rejects_tampered_original_archive_then_restores_after_exact_repair() {
    restart_recovery_scenario("installed-tampered-archive");
}
#[test]
fn installed_recovery_rejects_missing_original_archive_then_restores_after_exact_repair() {
    restart_recovery_scenario("installed-missing-archive");
}
#[test]
fn normal_recovery_proves_original_target_retired_only_after_exact_program_validation() {
    restart_recovery_scenario("restart-target-retired");
}
#[test]
fn normal_recovery_preserves_target_retired_after_interrupted_completion_deletion() {
    restart_recovery_scenario("retired-completion-deletion-interruption");
}
#[test]
fn normal_recovery_rejects_the_still_live_original_target_and_preserves_obligations() {
    restart_recovery_scenario("restart-normal-live-target");
}

fn owned_original_archive(profile: &Path) -> io::Result<(PathBuf, Vec<u8>)> {
    let base = fs::canonicalize(profile.join("installations"))?;
    let pointer = base.join("11111111-1111-1111-1111-111111111111.json");
    let metadata = fs::symlink_metadata(&pointer)?;
    ensure(metadata.is_file() && !metadata.is_symlink() && metadata.len() <= 1024)?;
    let record: Value = serde_json::from_slice(&fs::read(pointer)?).map_err(|_| invalid())?;
    let name = record["directory"].as_str().ok_or_else(invalid)?;
    ensure(
        name.len() == 12
            && name.starts_with("stage-")
            && name[6..].bytes().all(|b| b.is_ascii_alphanumeric()),
    )?;
    let stage = base.join(name);
    ensure(!fs::symlink_metadata(&stage)?.is_symlink() && fs::canonicalize(&stage)? == stage)?;
    let path = stage.join("trainer.zip");
    let metadata = fs::symlink_metadata(&path)?;
    ensure(
        metadata.is_file()
            && !metadata.is_symlink()
            && metadata.len() >= 22
            && metadata.len() <= 64 * 1024 * 1024,
    )?;
    ensure(fs::canonicalize(&path)? == path)?;
    let bytes = fs::read(&path)?;
    ensure(bytes.len() as u64 == metadata.len())?;
    Ok((path, bytes))
}
fn restart_recovery_scenario(scenario: &str) {
    let (stage, mut target) = fixture();
    let mut node = Node::spawn(&stage.directory, scenario).unwrap();
    let mut target_reaped = false;
    let result = (|| -> io::Result<()> {
        let profile = stage.directory.join("profile");
        let installed = [
            "installed-recovery",
            "installed-tampered-archive",
            "installed-missing-archive",
        ]
        .contains(&scenario);
        let missing_archive = scenario == "installed-missing-archive";
        let foreign = scenario == "restart-foreign-generation";
        let retired_completion = scenario == "retired-completion-deletion-interruption";
        let retired_target = scenario == "restart-target-retired" || retired_completion;
        let normal_live_target = scenario == "restart-normal-live-target";
        let mut foreign_applied = false;
        let mut original_archive = None;
        let mut mapped_header = None;
        let crash_point = match scenario {
            "recovery-handoff-loss" => Some(PausePoint::Handoff),
            "recovery-restore-loss" => Some(PausePoint::Restore),
            "recovery-release-loss" => Some(PausePoint::Release),
            _ => None,
        };
        let mut persisted = None;
        for event in [
            "restart-applied",
            "restart-owner-retired",
            "recovery-reserved",
            "recovery-attached",
        ] {
            if (installed || retired_target || normal_live_target) && event == "recovery-attached" {
                continue;
            }
            node.event(event)?;
            if !target_reaped {
                ensure(target.is_alive()?)?;
                ensure(
                    target.inspect("switch")?
                        == Observation {
                            binding: "switch".into(),
                            generation: if foreign_applied { 2 } else { 1 },
                            value: boolean(!foreign_applied),
                        },
                )?;
            }
            let snapshot = journal_snapshot(&profile)?;
            if let Some(before) = &persisted {
                // Reservation and attachment alone must neither restore nor
                // execute Lua nor advance the durable mutation journal.
                ensure(snapshot == *before)?;
            } else {
                persisted = Some(snapshot);
            }
            if event == "restart-owner-retired" {
                if retired_target {
                    // Positive outer-owned exit/reap, after observed true/gen1
                    // and actual original owner death. This is not restoration.
                    target.retire()?;
                    target_reaped = true;
                }
                if foreign {
                    // Returning to baseline bits still advances the target's
                    // independent generation; recovery must never overwrite it.
                    ensure(
                        target.external_write("switch", boolean(false))?
                            == Observation {
                                binding: "switch".into(),
                                generation: 2,
                                value: boolean(false),
                            },
                    )?;
                    foreign_applied = true;
                }
                if scenario == "installed-tampered-archive" || missing_archive {
                    let (path, original) = owned_original_archive(&profile)?;
                    if missing_archive {
                        fs::remove_file(&path)?;
                        ensure(!path.try_exists()?)?;
                    } else {
                        let mut changed = original.clone();
                        let offset = changed.len() / 2;
                        changed[offset] ^= 1;
                        fs::write(&path, changed)?;
                    }
                    original_archive = Some((path, original));
                }
            }
            if event == "recovery-attached"
                && let Some(point) = crash_point
            {
                target.pause(Some(point))?;
            }
            node.advance()?;
        }
        if retired_target || normal_live_target {
            node.event(if retired_target {
                "retired-wrong-program-rejected"
            } else {
                "normal-live-target-rejected"
            })?;
            ensure(journal_snapshot(&profile)? == *persisted.as_ref().ok_or_else(invalid)?)?;
            if normal_live_target {
                ensure(
                    target.is_alive()?
                        && target.inspect("switch")?
                            == Observation {
                                binding: "switch".into(),
                                generation: 1,
                                value: boolean(true),
                            },
                )?;
            } else {
                ensure(target_reaped)?;
            }
            node.advance()?;
            if normal_live_target {
                node.event("ordinary-unresolved")?;
                ensure(
                    target.is_alive()?
                        && target.inspect("switch")?
                            == Observation {
                                binding: "switch".into(),
                                generation: 1,
                                value: boolean(true),
                            },
                )?;
                ensure(journal_snapshot(&profile)? == *persisted.as_ref().ok_or_else(invalid)?)?;
                return Ok(());
            }
            node.event("recovery-attached")?;
            ensure(journal_snapshot(&profile)? == *persisted.as_ref().ok_or_else(invalid)?)?;
            if retired_completion {
                // Actual read-only mapping prevents physical header deletion;
                // no journal bytes or production cleanup proof are changed.
                mapped_header = Some(mapped_journal::MappedJournal::hold(
                    &profile.join("runtime-custody.journal-header"),
                )?);
            }
            node.advance()?;
        }
        if foreign {
            node.event("foreign-generation-retained")?;
            ensure(
                target.is_alive()?
                    && target.inspect("switch")?
                        == Observation {
                            binding: "switch".into(),
                            generation: 2,
                            value: boolean(false),
                        },
            )?;
            let retained = journal_snapshot(&profile)?;
            ensure(
                retained.get("runtime-custody.journal-header")
                    == persisted
                        .as_ref()
                        .and_then(|s| s.get("runtime-custody.journal-header")),
            )?;
            node.advance()?;
            node.event("foreign-generation-abandoned")?;
            ensure(
                target.is_alive()?
                    && target.inspect("switch")?
                        == Observation {
                            binding: "switch".into(),
                            generation: 2,
                            value: boolean(false),
                        },
            )?;
            ensure(journal_snapshot(&profile)? == retained)?;
            node.advance()?;
            node.event("ordinary-unresolved")?;
            ensure(target.is_alive()? && journal_snapshot(&profile)? == retained)?;
            return Ok(());
        }
        if let Some((path, original)) = original_archive {
            node.event(if missing_archive {
                "missing-original-rejected"
            } else {
                "tampered-original-rejected"
            })?;
            ensure(
                target.is_alive()?
                    && target.inspect("switch")?
                        == Observation {
                            binding: "switch".into(),
                            generation: 1,
                            value: boolean(true),
                        },
            )?;
            ensure(journal_snapshot(&profile)? == *persisted.as_ref().ok_or_else(invalid)?)?;
            if missing_archive {
                ensure(!path.try_exists()?)?;
            } else {
                ensure(fs::canonicalize(&path)? == path && fs::read(&path)? != original)?;
            }
            // Fault-injection repair only, after the rejected helper actually
            // exited. Production recovery never repairs or downloads anything.
            if missing_archive {
                let mut output = OpenOptions::new()
                    .write(true)
                    .create_new(true)
                    .open(&path)?;
                output.write_all(&original)?;
                output.sync_all()?;
            } else {
                fs::write(&path, &original)?;
            }
            ensure(fs::canonicalize(&path)? == path)?;
            ensure(fs::read(&path)? == original)?;
            node.advance()?;
            node.event("restored-original-reserved")?;
            ensure(
                target.is_alive()?
                    && target.inspect("switch")?
                        == Observation {
                            binding: "switch".into(),
                            generation: 1,
                            value: boolean(true),
                        },
            )?;
            ensure(journal_snapshot(&profile)? == *persisted.as_ref().ok_or_else(invalid)?)?;
            node.advance()?;
        }
        if let Some(point) = crash_point {
            node.event("recovery-closing")?;
            let expected = Observation {
                binding: "switch".into(),
                generation: if point == PausePoint::Handoff { 1 } else { 2 },
                value: boolean(point == PausePoint::Handoff),
            };
            // wait_paused is the target's independent control channel. Its
            // handler commits Handoff/Restore/Release before withholding ACK.
            ensure(target.wait_paused()? == vec![expected.clone()])?;
            ensure(target.is_alive()? && target.inspect("switch")? == expected)?;
            let uncertain = journal_snapshot(&profile)?;
            let original = persisted.as_ref().ok_or_else(invalid)?;
            ensure(
                uncertain != *original
                    && uncertain.get("runtime-custody.journal-header")
                        == original.get("runtime-custody.journal-header"),
            )?;
            // Only now allow the driver to kill its exact second Rust child.
            node.advance()?;
            node.event("recovery-owner-retired")?;
            ensure(target.is_alive()? && target.inspect("switch")? == expected)?;
            ensure(journal_snapshot(&profile)? == uncertain)?;
            target.pause(None)?;
            node.advance()?;
            node.event("recovery-reattached")?;
            ensure(target.is_alive()? && target.inspect("switch")? == expected)?;
            ensure(journal_snapshot(&profile)? == uncertain)?;
            node.advance()?;
        }
        if retired_completion {
            node.event("retired-completion-deletion-interrupted")?;
            ensure(target_reaped)?;
            let header = profile.join("runtime-custody.journal-header");
            let original_header = persisted
                .as_ref()
                .and_then(|snapshot| snapshot.get("runtime-custody.journal-header"))
                .ok_or_else(invalid)?;
            ensure(fs::read(&header)? == *original_header)?;
            let completion = profile.join("runtime-custody.completion");
            let metadata = fs::symlink_metadata(&completion)?;
            ensure(
                metadata.is_file()
                    && !metadata.is_symlink()
                    && metadata.len() > 0
                    && metadata.len() <= 2 * 1024 * 1024,
            )?;
            let seal = fs::read(&completion)?;
            ensure(seal.len() as u64 == metadata.len())?;
            for name in [
                "runtime-custody.checkpoint-0",
                "runtime-custody.checkpoint-1",
                "runtime-custody.checkpoint-pending",
                "runtime-custody.completion-pending",
            ] {
                ensure(!profile.join(name).try_exists()?)?;
            }
            // A real ordinary acquisition must reject the retained records.
            node.event("ordinary-unresolved")?;
            ensure(fs::read(&header)? == *original_header && fs::read(&completion)? == seal)?;
            mapped_header.take().ok_or_else(invalid)?.release()?;
            node.advance()?;
            node.event("retired-completion-normal-reserved")?;
            // Completion-only reservation neither deletes the authenticated
            // residuals nor relies on a new target/Program/authority.
            ensure(fs::read(&header)? == *original_header && fs::read(&completion)? == seal)?;
            node.advance()?;
        }
        for event in ["recovery-closed", "recovery-no-record"] {
            node.event(event)?;
            if !target_reaped {
                ensure(target.is_alive()?)?;
                ensure(
                    target.inspect("switch")?
                        == Observation {
                            binding: "switch".into(),
                            generation: 2,
                            value: boolean(false),
                        },
                )?;
            }
            for name in [
                "runtime-custody.journal-header",
                "runtime-custody.checkpoint-0",
                "runtime-custody.checkpoint-1",
                "runtime-custody.checkpoint-pending",
                "runtime-custody.completion",
                "runtime-custody.completion-pending",
            ] {
                ensure(!profile.join(name).try_exists()?)?;
            }
            node.advance()?;
        }
        node.event("ordinary-free")?;
        if !target_reaped {
            ensure(target.is_alive()?)?;
        }
        Ok(())
    })();
    let node_result = node.finish();
    let final_value = if target_reaped {
        None
    } else {
        target.inspect("switch").ok()
    };
    if let Some(value) = &final_value {
        eprintln!(
            "owned restart recovery target generation {}, baseline {}, live {}",
            value.generation,
            value.value == boolean(false),
            target.is_alive().unwrap_or(false)
        );
    } else if target_reaped {
        eprintln!(
            "owned restart recovery original target positively retired; no restoration claim"
        );
    }
    let target_result = target.retire();
    let reaped = node.reaped;
    drop(node);
    // Driver success includes actual close of every exact owned Node child.
    // Preserve the fresh tree if that independent cleanup proof failed.
    if reaped && node_result.is_ok() && target_result.is_ok() {
        stage.remove().unwrap();
    }
    assert!(
        result.is_ok(),
        "actual native restart recovery failed: {result:?}"
    );
    assert!(
        node_result.is_ok(),
        "owned recovery driver failed: {node_result:?}"
    );
    target_result.unwrap();
}

#[test]
fn strict_durable_owner_retains_reachable_incomplete_then_exits_without_receipt_on_control_eof() {
    let (stage, mut target) = fixture();
    let mut node = Node::spawn(&stage.directory, "incomplete-eof").unwrap();
    let result = (|| -> io::Result<()> {
        node.event("incomplete-applied")?;
        ensure(target.is_alive()?)?;
        ensure(
            target.inspect("switch")?
                == Observation {
                    binding: "switch".into(),
                    generation: 1,
                    value: boolean(true),
                },
        )?;
        // Identical bits are still a foreign generation, so restoration may
        // not overwrite this change or manufacture a positive cleanup receipt.
        ensure(
            target.external_write("switch", boolean(true))?
                == Observation {
                    binding: "switch".into(),
                    generation: 2,
                    value: boolean(true),
                },
        )?;
        node.advance()?;
        node.event("reachable-incomplete")?;
        let before = journal_snapshot(&stage.directory.join("profile"))?;
        node.advance()?;
        node.event("incomplete-exited")?;
        ensure(target.is_alive()?)?;
        ensure(
            target.inspect("switch")?
                == Observation {
                    binding: "switch".into(),
                    generation: 2,
                    value: boolean(true),
                },
        )?;
        ensure(journal_snapshot(&stage.directory.join("profile"))? == before)?;
        node.advance()?;
        Ok(())
    })();
    let node_result = node.finish();
    let final_value = target.inspect("switch").unwrap();
    eprintln!(
        "owned incomplete target generation {}, foreign-value {}, live {}",
        final_value.generation,
        final_value.value == boolean(true),
        target.is_alive().unwrap()
    );
    let target_result = target.retire();
    let reaped = node.reaped;
    drop(node);
    if reaped && target_result.is_ok() {
        stage.remove().unwrap();
    }
    assert!(
        result.is_ok(),
        "actual strict incomplete retirement failed: {result:?}"
    );
    assert!(
        node_result.is_ok(),
        "owned driver exit failed: {node_result:?}"
    );
    target_result.unwrap();
}

#[test]
fn strict_durable_owner_exits_without_receipt_after_real_cleanup_but_failed_seal_publication() {
    let (stage, mut target) = fixture();
    let mut node = Node::spawn(&stage.directory, "seal-publication-failure").unwrap();
    let result = (|| -> io::Result<()> {
        node.event("seal-applied")?;
        ensure(target.is_alive()?)?;
        ensure(
            target.inspect("switch")?
                == Observation {
                    binding: "switch".into(),
                    generation: 1,
                    value: boolean(true),
                },
        )?;
        let profile = stage.directory.join("profile");
        let before = journal_snapshot(&profile)?;
        // Block ONLY the final seal destination, not completion-pending: the
        // latter would prevent ordinary restoration checkpoint publication.
        // No existing file is changed or replaced, and no fake proof is added.
        let blocker = profile.join("runtime-custody.completion");
        fs::create_dir(&blocker)?;
        node.advance()?;
        node.event("seal-failed-exited")?;
        ensure(target.is_alive()?)?;
        ensure(
            target.inspect("switch")?
                == Observation {
                    binding: "switch".into(),
                    generation: 2,
                    value: boolean(false),
                },
        )?;
        let after = journal_snapshot(&profile)?;
        // Cleanup must persist newer checkpoints. The immutable header and
        // bounded surviving checkpoint records must remain for later recovery.
        ensure(
            after.get("runtime-custody.journal-header")
                == before.get("runtime-custody.journal-header"),
        )?;
        let metadata = fs::symlink_metadata(&blocker)?;
        ensure(
            metadata.is_dir() && !metadata.is_symlink() && fs::read_dir(&blocker)?.next().is_none(),
        )?;
        node.advance()?;
        Ok(())
    })();
    let node_result = node.finish();
    let final_value = target.inspect("switch");
    if let Ok(value) = &final_value {
        eprintln!(
            "owned seal-failure target generation {}, baseline {}, live {}",
            value.generation,
            value.value == boolean(false),
            target.is_alive().unwrap_or(false)
        );
    }
    let target_result = target.retire();
    let reaped = node.reaped;
    drop(node);
    if reaped && target_result.is_ok() {
        stage.remove().unwrap();
    }
    assert!(
        result.is_ok(),
        "actual post-I/O seal failure retirement failed: {result:?}"
    );
    assert!(
        node_result.is_ok(),
        "owned driver exit failed: {node_result:?}"
    );
    target_result.unwrap();
}

#[test]
fn normal_recovery_finishes_committed_completion_after_physical_header_deletion_interruption() {
    let (stage, mut target) = fixture();
    let mut node = Node::spawn(&stage.directory, "completion-deletion-interruption").unwrap();
    let result = (|| -> io::Result<()> {
        let profile = stage.directory.join("profile");
        let header = profile.join("runtime-custody.journal-header");
        node.event("completion-applied")?;
        ensure(
            target.is_alive()?
                && target.inspect("switch")?
                    == Observation {
                        binding: "switch".into(),
                        generation: 1,
                        value: boolean(true),
                    },
        )?;
        let before = journal_snapshot(&profile)?;
        let mapping = mapped_journal::MappedJournal::hold(&header)?;
        node.advance()?;
        node.event("completion-deletion-interrupted")?;
        ensure(
            target.is_alive()?
                && target.inspect("switch")?
                    == Observation {
                        binding: "switch".into(),
                        generation: 2,
                        value: boolean(false),
                    },
        )?;
        // Positive cleanup already occurred, but this physical deletion failed.
        // The old owner must preserve its immutable header and committed seal.
        ensure(
            fs::read(&header)?
                == *before
                    .get("runtime-custody.journal-header")
                    .ok_or_else(invalid)?,
        )?;
        let completion = profile.join("runtime-custody.completion");
        let metadata = fs::symlink_metadata(&completion)?;
        ensure(
            metadata.is_file()
                && !metadata.is_symlink()
                && metadata.len() > 0
                && metadata.len() <= 2 * 1024 * 1024,
        )?;
        let seal = fs::read(&completion)?;
        ensure(seal.len() as u64 == metadata.len())?;
        for name in [
            "runtime-custody.checkpoint-0",
            "runtime-custody.checkpoint-1",
            "runtime-custody.checkpoint-pending",
            "runtime-custody.completion-pending",
        ] {
            ensure(!profile.join(name).try_exists()?)?;
        }
        mapping.release()?;
        node.advance()?;
        node.event("completion-normal-reserved")?;
        ensure(
            target.is_alive()?
                && target.inspect("switch")?
                    == Observation {
                        binding: "switch".into(),
                        generation: 2,
                        value: boolean(false),
                    },
        )?;
        ensure(
            fs::read(&completion)? == seal
                && fs::read(&header)?
                    == *before
                        .get("runtime-custody.journal-header")
                        .ok_or_else(invalid)?,
        )?;
        node.advance()?;
        for event in ["completion-normal-closed", "completion-no-record"] {
            node.event(event)?;
            ensure(
                target.is_alive()?
                    && target.inspect("switch")?
                        == Observation {
                            binding: "switch".into(),
                            generation: 2,
                            value: boolean(false),
                        },
            )?;
            for name in [
                "runtime-custody.journal-header",
                "runtime-custody.checkpoint-0",
                "runtime-custody.checkpoint-1",
                "runtime-custody.checkpoint-pending",
                "runtime-custody.completion",
                "runtime-custody.completion-pending",
            ] {
                ensure(!profile.join(name).try_exists()?)?;
            }
            node.advance()?;
        }
        node.event("ordinary-free")?;
        ensure(target.is_alive()?)?;
        Ok(())
    })();
    let node_result = node.finish();
    let final_value = target.inspect("switch");
    if let Ok(value) = &final_value {
        eprintln!(
            "owned completion recovery target generation {}, baseline {}, live {}",
            value.generation,
            value.value == boolean(false),
            target.is_alive().unwrap_or(false)
        );
    }
    let target_result = target.retire();
    let reaped = node.reaped;
    drop(node);
    if reaped && target_result.is_ok() {
        stage.remove().unwrap();
    }
    assert!(
        result.is_ok(),
        "actual completion-only recovery failed: {result:?}"
    );
    assert!(
        node_result.is_ok(),
        "owned completion driver failed: {node_result:?}"
    );
    target_result.unwrap();
}
