//! Feature-only local file-custody fixture. Fixed cleanup reports here exercise
//! the API; they establish no Lua termination, broker restoration or entitlement.
#[cfg(windows)]
mod windows {
    use serde::Deserialize;
    use serde_json::json;
    use std::{
        fs,
        io::{self, BufRead, Read, Write},
        path::{Path, PathBuf},
    };
    use tweakloom_trainer_host::{
        broker::{CleanupReport, CleanupStatus, TargetIdentity},
        profile_custody::{CustodyError, ProfileGate, RuntimeBinding},
    };

    #[derive(Deserialize)]
    #[serde(deny_unknown_fields)]
    struct Bootstrap {
        schema_version: u32,
        profile: String,
        mode: Mode,
    }

    #[derive(Deserialize)]
    #[serde(rename_all = "snake_case")]
    enum Mode {
        Clean,
        Active,
        Complete,
        CompleteHeld,
        Retry,
    }

    fn emit(status: &str) -> io::Result<()> {
        let mut bytes = serde_json::to_vec(&json!({"status":status}))?;
        bytes.push(b'\n');
        if bytes.len() > 128 {
            return Err(io::ErrorKind::InvalidData.into());
        }
        let mut output = io::stdout().lock();
        output.write_all(&bytes)?;
        output.flush()
    }

    fn normalize(path: &Path) -> io::Result<PathBuf> {
        let value = path.to_str().ok_or(io::ErrorKind::InvalidData)?;
        Ok(PathBuf::from(value.strip_prefix(r"\\?\").unwrap_or(value)))
    }

    fn owned_profile(value: &str) -> io::Result<PathBuf> {
        if value.is_empty() || value.len() > 4096 {
            return Err(io::ErrorKind::InvalidInput.into());
        }
        let path = PathBuf::from(value);
        let workbench = normalize(&fs::canonicalize(
            Path::new(env!("CARGO_MANIFEST_DIR"))
                .parent()
                .and_then(Path::parent)
                .ok_or(io::ErrorKind::InvalidInput)?
                .join(".workbench"),
        )?)?;
        if !path.is_absolute()
            || normalize(&fs::canonicalize(&path)?)? != path
            || path.parent() != Some(workbench.as_path())
            || !path
                .file_name()
                .and_then(|part| part.to_str())
                .is_some_and(|part| part.starts_with("profile-custody-process-"))
        {
            return Err(io::ErrorKind::InvalidInput.into());
        }
        Ok(path)
    }

    fn binding() -> RuntimeBinding {
        RuntimeBinding {
            session_id: "1".repeat(32),
            release_id: "2".repeat(32),
            source_sha256: "3".repeat(64),
            subject_id: "4".repeat(32),
            deployment_id: "5".repeat(64),
            target: TargetIdentity {
                process_id: 42,
                instance_id: "6".repeat(64),
                game_id: "fixture-custody".into(),
                game_build: "fixture-build".into(),
                mode: "single-player-offline".into(),
                adapter_id: "owned-fixture".into(),
            },
        }
    }

    fn status(error: CustodyError) -> (&'static str, i32) {
        match error {
            CustodyError::Busy => ("busy", 3),
            CustodyError::Unresolved => ("unresolved", 4),
            CustodyError::Unavailable => ("unavailable", 2),
        }
    }

    pub fn run() -> io::Result<i32> {
        if std::env::args_os().len() != 1 {
            return Err(io::ErrorKind::InvalidInput.into());
        }
        let mut input = io::stdin().lock();
        let mut bytes = Vec::new();
        Read::by_ref(&mut input)
            .take(8193)
            .read_until(b'\n', &mut bytes)?;
        if bytes.len() > 8192 || bytes.last() != Some(&b'\n') {
            return Err(io::ErrorKind::InvalidData.into());
        }
        let bootstrap: Bootstrap = serde_json::from_slice(&bytes)?;
        if bootstrap.schema_version != 1 {
            return Err(io::ErrorKind::InvalidData.into());
        }
        let profile = owned_profile(&bootstrap.profile)?;
        let mut gate = match ProfileGate::acquire(&profile) {
            Ok(gate) => gate,
            Err(error) => {
                let (message, code) = status(error);
                emit(message)?;
                return Ok(code);
            }
        };
        if !matches!(bootstrap.mode, Mode::Clean)
            && let Err(error) = gate.begin_runtime(binding())
        {
            let (message, code) = status(error);
            emit(message)?;
            return Ok(code);
        }
        if matches!(bootstrap.mode, Mode::CompleteHeld) {
            if let Err(error) = gate.complete(CleanupReport {
                status: CleanupStatus::Restored,
                remaining: 0,
                restored: 1,
                conflicts: 0,
            }) {
                let (message, code) = status(error);
                emit(message)?;
                return Ok(code);
            }
            emit("completed")?;
        } else if matches!(bootstrap.mode, Mode::Retry) {
            let before = fs::read(profile.join("runtime-custody.active"))?;
            let result = gate.complete(CleanupReport {
                status: CleanupStatus::Incomplete,
                remaining: 1,
                restored: 0,
                conflicts: 1,
            });
            if !matches!(result, Err(CustodyError::Unresolved))
                || fs::read(profile.join("runtime-custody.active"))? != before
            {
                return Err(io::ErrorKind::InvalidData.into());
            }
            emit("incomplete")?;
        } else {
            emit(if matches!(bootstrap.mode, Mode::Clean) {
                "acquired"
            } else {
                "active"
            })?;
        }
        // There is no second command or JSON cleanup receipt. Only EOF releases
        // this fixture's live reservation (or completes its fixed local case).
        let mut additional = [0u8; 1];
        if input.read(&mut additional)? != 0 {
            return Err(io::ErrorKind::InvalidData.into());
        }
        if matches!(bootstrap.mode, Mode::Complete | Mode::Retry) {
            if let Err(error) = gate.complete(CleanupReport {
                status: CleanupStatus::Restored,
                remaining: 0,
                restored: 1,
                conflicts: 0,
            }) {
                let (message, code) = status(error);
                emit(message)?;
                return Ok(code);
            }
            emit("completed")?;
        } else {
            emit("released")?;
        }
        drop(gate);
        Ok(0)
    }
}

fn main() {
    std::panic::set_hook(Box::new(|_| {}));
    #[cfg(windows)]
    let code = match std::panic::catch_unwind(windows::run) {
        Ok(Ok(code)) => code,
        _ => 2,
    };
    #[cfg(not(windows))]
    let code = 2;
    std::process::exit(code);
}
