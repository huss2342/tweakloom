// Included inside the authenticated journal module. These serde adapters keep
// recovery metadata private without adding a public wire format to Broker types.
#[derive(Serialize, Deserialize)]
#[serde(remote = "SessionContext", deny_unknown_fields)]
struct ContextData {
    game_id: String,
    game_build: String,
    permitted_modes: Vec<String>,
    subject_id: String,
    deployment_id: String,
}
#[derive(Serialize, Deserialize)]
#[serde(remote = "TargetIdentity", deny_unknown_fields)]
struct TargetData {
    process_id: u32,
    instance_id: String,
    game_id: String,
    game_build: String,
    mode: String,
    adapter_id: String,
}

#[derive(Clone, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
struct SelectionRecord {
    release_id: String,
    source_sha256: String,
    program_sha256: String,
    worker_sha256: String,
    schemas_sha256: String,
    #[serde(with = "ContextData")]
    context: SessionContext,
    #[serde(with = "TargetData")]
    target: TargetIdentity,
}
fn program_schemas(program: &Program) -> Result<String, CustodyError> {
    let schemas = program
        .document
        .bindings
        .iter()
        .map(crate::durable_model::BindingSchema::from_binding)
        .collect::<Result<Vec<_>, _>>()
        .map_err(unavailable)?;
    crate::durable_model::schemas_sha256(&schemas).map_err(unavailable)
}
impl SelectionRecord {
    fn new(
        program: &Program,
        context: &SessionContext,
        target: &TargetIdentity,
        worker_sha256: &str,
    ) -> Result<Self, CustodyError> {
        program.validate().map_err(unavailable)?;
        let result = Self {
            release_id: program.release_id.clone(),
            source_sha256: program.source_sha256.clone(),
            program_sha256: sha(&encoded(program)?),
            worker_sha256: worker_sha256.to_owned(),
            schemas_sha256: program_schemas(program)?,
            context: context.clone(),
            target: target.clone(),
        };
        result.validate()?;
        Ok(result)
    }
    fn validate(&self) -> Result<(), CustodyError> {
        require(crate::profile_custodian::valid_hex(&self.release_id, 32))?;
        for digest in [
            &self.source_sha256,
            &self.program_sha256,
            &self.worker_sha256,
            &self.schemas_sha256,
        ] {
            require(crate::profile_custodian::valid_hex(digest, 64))?;
        }
        crate::broker::validate_context(&self.context, &self.target).map_err(unavailable)
    }
    fn matches_program(&self, program: &Program) -> bool {
        program.validate().is_ok()
            && self.release_id == program.release_id
            && self.source_sha256 == program.source_sha256
            && encoded(program).is_ok_and(|bytes| sha(&bytes) == self.program_sha256)
            && program_schemas(program).is_ok_and(|hash| hash == self.schemas_sha256)
    }
    fn matches_checkpoint(&self, checkpoint: &Checkpoint) -> bool {
        self.target.instance_id == checkpoint.binding.target_instance
            && crate::durable_model::schemas_sha256(&checkpoint.schemas)
                .is_ok_and(|hash| hash == self.schemas_sha256)
    }
}

/// Original authenticated selectors, exposed only after original Rust retirement.
/// It is not authority to execute, target authenticity or an installation proof.
pub(crate) struct RecoverySelection {
    record: SelectionRecord,
    metadata_sha256: String,
}
impl std::fmt::Debug for RecoverySelection {
    fn fmt(&self, output: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        output.write_str("RecoverySelection { .. }")
    }
}
impl RecoverySelection {
    pub(crate) fn release_id(&self) -> &str {
        &self.record.release_id
    }
    pub(crate) fn source_sha256(&self) -> &str {
        &self.record.source_sha256
    }
    pub(crate) fn program_sha256(&self) -> &str {
        &self.record.program_sha256
    }
    pub(crate) fn worker_sha256(&self) -> &str {
        &self.record.worker_sha256
    }
    pub(crate) fn context(&self) -> SessionContext {
        self.record.context.clone()
    }
    pub(crate) fn target(&self) -> TargetIdentity {
        self.record.target.clone()
    }
    pub(crate) fn matches_program(&self, program: &Program) -> bool {
        self.record.matches_program(program)
            && metadata(program, &self.record.context, &self.record.target)
                .is_ok_and(|hash| hash == self.metadata_sha256)
    }
}
