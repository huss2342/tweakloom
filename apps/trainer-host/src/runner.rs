//! Developer-local control file -> Program -> Broker<WindowsTarget> path.
//!
//! `controls.json` carries UI identity only, so a run needs a second, private
//! input: the session metadata the trusted coordinator owns and the binding ->
//! address table RE produces. This module parses that input, refuses it before
//! anything is opened, then drives one real broker round trip and restores it.
//!
//! The authority is locally asserted, not server-verified: this is the
//! developer's own machine, not the customer path, and nothing here makes a
//! control release-eligible. See docs/rust-effect-broker-contract.md.
//!
//! Two limits carry over from the adapter:
//!
//! - `WindowsTarget` implements `Target` only, so `durable()` stays `None` and
//!   every obligation is restored from the broker's in-memory journal by
//!   `close_until`. Nothing here can offer durable custody.
//! - A declared binding without exactly one address, or an address the target
//!   cannot prove sits inside one committed writable region, refuses the run
//!   before any memory is touched.
//!
//! Restoration is explicit: `close` is the only path that writes values back
//! and, like the broker, this type performs no I/O when dropped.

use std::collections::{BTreeMap, BTreeSet};
use std::fmt;
use std::fs;
use std::path::{Path, PathBuf};
use std::time::{Duration, Instant};

use serde::Deserialize;

use crate::HostError;
use crate::broker::{
    AuthoritySnapshot, Broker, BrokerError, CleanupReport, SessionContext, TargetIdentity,
    validate_context,
};
use crate::engine::Engine;
use crate::model::{Action, Program, valid_id};
use crate::windows_target::{
    ADAPTER_ID, AttachError, BindingAddress, Encoding, ProcessBirth, WindowsTarget,
};

pub const SCHEMA_VERSION: u32 = 1;
const MAX_FILE_BYTES: u64 = 512 * 1024;
const MAX_ADDRESS_DIGITS: usize = 16;
const MAX_MODES: usize = 16;
const MAX_GRANTS: usize = 128;
const AUTHORITY_SECONDS: u64 = 30;
const CLEANUP_SECONDS: u64 = 3;

fn lower_hex(value: &str) -> bool {
    !value.is_empty()
        && value
            .bytes()
            .all(|byte| byte.is_ascii_digit() || (b'a'..=b'f').contains(&byte))
}

fn exact_hex(value: &str, length: usize) -> bool {
    value.len() == length && lower_hex(value)
}

/// Why a run was refused. Codes name the stage, never the offending content.
#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub enum RunnerError {
    /// The file is unreadable, oversized, or is not this schema.
    InvalidFile,
    /// A session field is outside the bounds the broker enforces.
    InvalidSession,
    /// The embedded program failed its own validation.
    InvalidProgram,
    /// The address table does not match the declared bindings.
    InvalidBinding,
    /// Metadata bounds refused the run before the PID was opened.
    UnverifiedIdentity,
    /// The OS adapter refused the process.
    Attach,
    /// A memory access happened and the broker refused or could not settle it.
    Broker,
    /// Lua produced an unusable proposal.
    Script,
}

impl RunnerError {
    pub const fn code(self) -> &'static str {
        match self {
            Self::InvalidFile => "invalid_file",
            Self::InvalidSession => "invalid_session",
            Self::InvalidProgram => "invalid_program",
            Self::InvalidBinding => "invalid_binding",
            Self::UnverifiedIdentity => "unverified_identity",
            Self::Attach => "attach_failed",
            Self::Broker => "broker_refused",
            Self::Script => "script_failed",
        }
    }

    /// Attach is the only stage that sees the OS refusal, so its reasons
    /// collapse onto the stage the owner can act on.
    fn from_attach(error: AttachError) -> Self {
        match error {
            AttachError::Description | AttachError::Empty => Self::InvalidSession,
            AttachError::Address => Self::InvalidBinding,
            AttachError::Inaccessible | AttachError::Retired => Self::Attach,
        }
    }
}

impl fmt::Display for RunnerError {
    fn fmt(&self, formatter: &mut fmt::Formatter<'_>) -> fmt::Result {
        formatter.write_str(self.code())
    }
}

impl std::error::Error for RunnerError {}

impl From<BrokerError> for RunnerError {
    fn from(_: BrokerError) -> Self {
        Self::Broker
    }
}

impl From<HostError> for RunnerError {
    fn from(_: HostError) -> Self {
        Self::Script
    }
}

/// Which process a run is for, and under what asserted authority.
#[derive(Clone, Debug, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct Session {
    pub process_id: u32,
    pub game_id: String,
    pub game_build: String,
    pub mode: String,
    pub permitted_modes: Vec<String>,
    pub subject_id: String,
    pub deployment_id: String,
    pub grants: Vec<String>,
}

/// One declared binding and where the target holds it.
#[derive(Clone, Debug, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct DeclaredBinding {
    pub binding: String,
    pub address: String,
    pub encoding: Encoding,
}

/// The whole developer-local input: session, program, and address table.
#[derive(Clone, Debug, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct ControlFile {
    pub schema_version: u32,
    pub session: Session,
    pub program: Program,
    pub bindings: Vec<DeclaredBinding>,
}

impl Session {
    /// Bounds this runner enforces before opening anything. `validate_context`
    /// stays the authority; these checks exist so a malformed file never
    /// reaches the OS adapter.
    fn check(&self) -> Result<(), RunnerError> {
        if self.process_id == 0
            || self.process_id == u32::MAX
            || !valid_id(&self.mode)
            || self.permitted_modes.is_empty()
            || self.permitted_modes.len() > MAX_MODES
            || !self.permitted_modes.iter().all(|mode| valid_id(mode))
            || !exact_hex(&self.subject_id, 32)
            || !exact_hex(&self.deployment_id, 64)
            || self.grants.len() > MAX_GRANTS
            || !self.grants.iter().all(|grant| valid_id(grant))
        {
            return Err(RunnerError::InvalidSession);
        }
        let mut unique = BTreeSet::new();
        if !self.grants.iter().all(|grant| unique.insert(grant)) {
            return Err(RunnerError::InvalidSession);
        }
        if !self.permitted_modes.contains(&self.mode) {
            return Err(RunnerError::UnverifiedIdentity);
        }
        Ok(())
    }

    fn context(&self) -> Result<SessionContext, RunnerError> {
        self.check()?;
        Ok(SessionContext {
            game_id: self.game_id.clone(),
            game_build: self.game_build.clone(),
            permitted_modes: self.permitted_modes.clone(),
            subject_id: self.subject_id.clone(),
            deployment_id: self.deployment_id.clone(),
        })
    }

    /// Locally asserted and short-lived. The broker re-checks it before every
    /// target call; server-verified entitlements belong to the hosted path.
    fn authority(&self, release_id: &str) -> AuthoritySnapshot {
        let now = Instant::now();
        AuthoritySnapshot {
            release_id: release_id.to_owned(),
            subject_id: self.subject_id.clone(),
            deployment_id: self.deployment_id.clone(),
            revision: 1,
            grants: self.grants.clone(),
            issued_at: now,
            valid_until: now + Duration::from_secs(AUTHORITY_SECONDS),
        }
    }
}

impl ControlFile {
    /// Reads a plain regular file of bounded size, then validates it. Links and
    /// junctions are refused rather than followed.
    pub fn load(path: &Path) -> Result<Self, RunnerError> {
        let metadata = fs::symlink_metadata(path).map_err(|_| RunnerError::InvalidFile)?;
        if !metadata.file_type().is_file() || metadata.len() > MAX_FILE_BYTES {
            return Err(RunnerError::InvalidFile);
        }
        let bytes = fs::read(path).map_err(|_| RunnerError::InvalidFile)?;
        // Admission rejects a byte-order mark rather than hiding one, the same
        // rule the launcher applies to trainer files.
        if bytes.len() as u64 > MAX_FILE_BYTES || bytes.starts_with(&[0xef, 0xbb, 0xbf]) {
            return Err(RunnerError::InvalidFile);
        }
        let text = String::from_utf8(bytes).map_err(|_| RunnerError::InvalidFile)?;
        Self::parse(&text)
    }

    pub fn parse(text: &str) -> Result<Self, RunnerError> {
        let file: Self = serde_json::from_str(text).map_err(|_| RunnerError::InvalidFile)?;
        if file.schema_version != SCHEMA_VERSION {
            return Err(RunnerError::InvalidFile);
        }
        file.session.check()?;
        file.program
            .validate()
            .map_err(|_| RunnerError::InvalidProgram)?;
        file.table()?;
        Ok(file)
    }

    /// The broker's bounds, asserted against an unverified identity so a bad
    /// game, build, mode or adapter never reaches `OpenProcess`.
    fn assert_bounds(&self) -> Result<(), RunnerError> {
        let context = self.session.context()?;
        let identity = TargetIdentity {
            process_id: self.session.process_id,
            instance_id: ProcessBirth {
                process_id: self.session.process_id,
                created: 0,
            }
            .instance_id(),
            game_id: context.game_id.clone(),
            game_build: context.game_build.clone(),
            mode: self.session.mode.clone(),
            adapter_id: ADAPTER_ID.to_owned(),
        };
        validate_context(&context, &identity).map_err(|_| RunnerError::InvalidSession)
    }

    /// Exactly one addressable entry per declared binding, and nothing else.
    fn table(&self) -> Result<BTreeMap<String, BindingAddress>, RunnerError> {
        let mut table = BTreeMap::new();
        for entry in &self.bindings {
            let address = if entry.address.len() <= MAX_ADDRESS_DIGITS && lower_hex(&entry.address)
            {
                match u64::from_str_radix(&entry.address, 16) {
                    Ok(address) => address,
                    Err(_) => return Err(RunnerError::InvalidBinding),
                }
            } else {
                return Err(RunnerError::InvalidBinding);
            };
            if !self
                .program
                .document
                .bindings
                .iter()
                .any(|binding| binding.id == entry.binding)
                || table
                    .insert(
                        entry.binding.clone(),
                        BindingAddress {
                            address,
                            encoding: entry.encoding,
                        },
                    )
                    .is_some()
            {
                return Err(RunnerError::InvalidBinding);
            }
        }
        let addressed: BTreeSet<&String> = table.keys().collect();
        let declared: BTreeSet<&String> = self
            .program
            .document
            .bindings
            .iter()
            .map(|binding| &binding.id)
            .collect();
        if addressed != declared {
            return Err(RunnerError::InvalidBinding);
        }
        Ok(table)
    }

    /// Validates and returns the plan; the live PID is still to be proven.
    pub fn plan(&self) -> Result<Plan, RunnerError> {
        self.assert_bounds()?;
        Ok(Plan {
            file: None,
            session: self.session.clone(),
            program: self.program.clone(),
            table: self.table()?,
        })
    }
}

/// Reads a control file and plans the run it describes.
pub fn load_plan(path: &Path) -> Result<Plan, RunnerError> {
    let mut plan = ControlFile::load(path)?.plan()?;
    plan.file = Some(path.to_path_buf());
    Ok(plan)
}

/// A validated control file, still without a proven process.
pub struct Plan {
    file: Option<PathBuf>,
    session: Session,
    program: Program,
    table: BTreeMap<String, BindingAddress>,
}

impl fmt::Debug for Plan {
    fn fmt(&self, formatter: &mut fmt::Formatter<'_>) -> fmt::Result {
        formatter.write_str("Plan { .. }")
    }
}

impl Plan {
    /// The path this plan came from, when a file supplied it.
    pub fn file(&self) -> Option<&Path> {
        self.file.as_deref()
    }

    pub fn program(&self) -> &Program {
        &self.program
    }

    /// Opens the PID, proves every address against it, and builds the broker
    /// over the real adapter. No Lua runs and nothing is written here.
    pub fn attach(&self) -> Result<Run, RunnerError> {
        let target = WindowsTarget::attach(
            self.session.process_id,
            &self.session.game_id,
            &self.session.game_build,
            &self.session.mode,
            self.table.clone(),
        )
        .map_err(RunnerError::from_attach)?;
        let identity = target.identity().clone();
        let context = self.session.context()?;
        validate_context(&context, &identity).map_err(|_| RunnerError::InvalidSession)?;
        let release_id = self.program.release_id.clone();
        Ok(Run {
            engine: Engine::new(self.program.clone())?,
            broker: Broker::new(self.program.clone(), context, identity.clone(), target)?,
            identity,
            session: self.session.clone(),
            release_id,
        })
    }
}

/// One attached run: a broker over the real adapter plus its Lua engine.
pub struct Run {
    engine: Engine,
    broker: Broker<WindowsTarget>,
    identity: TargetIdentity,
    session: Session,
    release_id: String,
}

impl fmt::Debug for Run {
    fn fmt(&self, formatter: &mut fmt::Formatter<'_>) -> fmt::Result {
        formatter.write_str("Run { .. }")
    }
}

impl Run {
    /// Applies one action: snapshot through the adapter, Lua proposal, then the
    /// journal-before-write commit. A proposal Lua cannot produce leaves no
    /// pending ticket; already committed writes stay restorable.
    pub fn apply(&mut self, action: Action) -> Result<(), RunnerError> {
        let authority = self.session.authority(&self.release_id);
        let ticket = self.broker.prepare(action, &authority)?;
        let effects = match self.engine.execute(
            ticket.action().clone(),
            ticket.snapshot().to_vec(),
            ticket.grants().to_vec(),
        ) {
            Ok(effects) => effects,
            Err(error) => {
                self.broker.cancel_pending();
                return Err(error.into());
            }
        };
        self.broker.commit(ticket, effects, &authority)?;
        Ok(())
    }

    /// The identity the adapter derived from the handle it holds.
    pub fn identity(&self) -> &TargetIdentity {
        &self.identity
    }

    /// Restoration is independent of Lua and of the asserted authority, and it
    /// still runs after a poisoned script. Because `durable()` is `None`, this
    /// is the in-memory journal path alone.
    pub fn close(&mut self) -> CleanupReport {
        self.broker
            .close_until(Instant::now() + Duration::from_secs(CLEANUP_SECONDS))
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::{Value, json};
    use sha2::{Digest, Sha256};

    const SOURCE: &str = "return {on_set=function(id,value) return {{binding=id,value=value}} end}";

    fn base() -> Value {
        let number = json!({"kind":"number","default":7,"min":-1024,"max":1024,"step":1});
        json!({
            "schema_version": 1,
            "session": {
                "process_id": 4096,
                "game_id": "fixture-game",
                "game_build": "1.0.0",
                "mode": "single-player-offline",
                "permitted_modes": ["single-player-offline"],
                "subject_id": "1".repeat(32),
                "deployment_id": "2".repeat(64),
                "grants": ["basic-tools"]
            },
            "program": {
                "abi": "tweakloom-lua54-v1",
                "release_id": "a".repeat(32),
                "source_sha256": format!("{:x}", Sha256::digest(SOURCE.as_bytes())),
                "source": SOURCE,
                "document": {
                    "schema_version": 1,
                    "controls": [
                        {"id":"long","label":"Long","description":"","required_benefits":["basic-tools"],
                         "bindings":["long"],"value":number},
                        {"id":"flag","label":"Flag","description":"","required_benefits":[],
                         "bindings":["flag"],"value":{"kind":"toggle","default":false}}
                    ],
                    "bindings": [
                        {"id":"long","value":number},
                        {"id":"flag","value":{"kind":"toggle","default":false}}
                    ]
                }
            },
            "bindings": [
                {"binding":"long","address":"7ff0a00","encoding":"long"},
                {"binding":"flag","address":"7ff0a04","encoding":"byte"}
            ]
        })
    }

    fn parse(value: &Value) -> Result<ControlFile, RunnerError> {
        ControlFile::parse(&serde_json::to_string(value).unwrap())
    }

    #[test]
    fn a_well_formed_file_plans_without_touching_the_process_it_names() {
        let file = parse(&base()).expect("the fixture file is well formed");
        let plan = file.plan().expect("bounds hold before any handle exists");
        assert!(plan.file().is_none(), "only a loaded path is reported");
        assert_eq!(plan.program().abi, "tweakloom-lua54-v1");
    }

    #[test]
    fn another_schema_or_an_extra_field_is_the_file_not_the_run() {
        let mut version = base();
        version["schema_version"] = json!(2);
        assert_eq!(parse(&version).err(), Some(RunnerError::InvalidFile));
        let mut extra = base();
        extra["note"] = json!("x");
        assert_eq!(parse(&extra).err(), Some(RunnerError::InvalidFile));
        let mut inside = base();
        inside["session"]["pid"] = json!(4096);
        assert_eq!(parse(&inside).err(), Some(RunnerError::InvalidFile));
    }

    #[test]
    fn the_address_table_must_match_the_declared_bindings_exactly() {
        let mut unlisted = base();
        unlisted["bindings"][0]["binding"] = json!("unlisted");
        assert_eq!(parse(&unlisted).err(), Some(RunnerError::InvalidBinding));

        let mut missing = base();
        missing["bindings"] = json!([{"binding":"long","address":"7ff0a00","encoding":"long"}]);
        assert_eq!(parse(&missing).err(), Some(RunnerError::InvalidBinding));

        let mut doubled = base();
        doubled["bindings"] = json!([
            {"binding":"long","address":"7ff0a00","encoding":"long"},
            {"binding":"long","address":"7ff0a08","encoding":"long"}
        ]);
        assert_eq!(parse(&doubled).err(), Some(RunnerError::InvalidBinding));
    }

    #[test]
    fn address_text_is_bounded_lowercase_hex() {
        let long = "1".repeat(17);
        for bad in ["", "7FF0A00", "0x7ff0a00", "7ff0a0g", long.as_str()] {
            let mut file = base();
            file["bindings"][0]["address"] = json!(bad);
            assert_eq!(
                parse(&file).err(),
                Some(RunnerError::InvalidBinding),
                "{bad:?} is not a usable address"
            );
        }
    }

    #[test]
    fn session_bounds_fail_before_the_program_is_consulted() {
        let mut mode = base();
        mode["session"]["permitted_modes"] = json!(["other"]);
        assert_eq!(parse(&mode).err(), Some(RunnerError::UnverifiedIdentity));

        let mut subject = base();
        subject["session"]["subject_id"] = json!("1".repeat(31));
        assert_eq!(parse(&subject).err(), Some(RunnerError::InvalidSession));

        let mut zero = base();
        zero["session"]["process_id"] = json!(0);
        assert_eq!(parse(&zero).err(), Some(RunnerError::InvalidSession));

        let mut repeated = base();
        repeated["session"]["grants"] = json!(["basic-tools", "basic-tools"]);
        assert_eq!(parse(&repeated).err(), Some(RunnerError::InvalidSession));
    }

    #[test]
    fn a_program_that_fails_its_own_validation_is_not_a_binding_problem() {
        let mut hashed = base();
        hashed["program"]["source"] = json!(SOURCE.to_uppercase());
        assert_eq!(parse(&hashed).err(), Some(RunnerError::InvalidProgram));

        let mut unknown = base();
        unknown["program"]["abi"] = json!("tweakloom-lua55-v1");
        assert_eq!(parse(&unknown).err(), Some(RunnerError::InvalidProgram));
    }

    #[test]
    fn a_path_that_is_not_a_plain_bounded_file_is_refused() {
        assert_eq!(
            ControlFile::load(Path::new(env!("CARGO_MANIFEST_DIR"))).err(),
            Some(RunnerError::InvalidFile),
            "a directory is followed by nothing"
        );
        assert_eq!(
            ControlFile::load(&Path::new(env!("CARGO_MANIFEST_DIR")).join("absent.json")).err(),
            Some(RunnerError::InvalidFile)
        );
    }

    #[test]
    fn a_byte_order_mark_is_not_a_control_file() {
        let path =
            std::env::temp_dir().join(format!("tweakloom-runner-{}-bom.json", std::process::id()));
        let text = serde_json::to_string(&base()).unwrap();
        fs::write(&path, [&[0xef, 0xbb, 0xbf][..], text.as_bytes()].concat())
            .expect("the marked file is written");
        assert_eq!(
            ControlFile::load(&path).err(),
            Some(RunnerError::InvalidFile),
            "a mark is reported, not hidden"
        );
        fs::write(&path, &text).expect("the plain file is written");
        assert!(ControlFile::load(&path).is_ok());
        let _ = fs::remove_file(&path);
    }
}
