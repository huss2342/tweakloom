use super::*;
use crate::{broker::*, durable_model::*, model::*};
use serde_json::json;
use sha2::{Digest, Sha256};
use std::{
    cell::Cell,
    rc::Rc,
    time::{Duration, Instant},
};

struct NoTargetIo(Rc<Cell<usize>>);
impl Target for NoTargetIo {
    fn durable(&mut self) -> Option<&mut dyn DurableTarget> {
        Some(self)
    }
    fn state(&mut self, _: &TargetIdentity) -> Result<TargetState, TargetError> {
        self.0.set(self.0.get() + 1);
        Err(TargetError::Unavailable)
    }
    fn read(&mut self, _: &TargetIdentity, _: &str) -> Result<Scalar, TargetError> {
        Err(TargetError::Unavailable)
    }
    fn compare_exchange(
        &mut self,
        _: &TargetIdentity,
        _: &str,
        _: &Scalar,
        _: &Scalar,
    ) -> Result<Exchange, TargetError> {
        Err(TargetError::Unavailable)
    }
}
impl DurableTarget for NoTargetIo {
    fn reserve(
        &mut self,
        _: &TargetIdentity,
        _: &str,
        _: &ProcessIdentity,
        _: &[BindingSchema],
    ) -> Result<GrantIntent, TargetError> {
        Err(TargetError::Unavailable)
    }
    fn grant(&mut self, _: &TargetIdentity, _: &GrantIntent) -> Result<GrantReceipt, TargetError> {
        Err(TargetError::Unavailable)
    }
    fn resolve_or_cancel_grant(
        &mut self,
        _: &TargetIdentity,
        _: &GrantIntent,
    ) -> Result<GrantReceipt, TargetError> {
        Err(TargetError::Unavailable)
    }
    fn observe(
        &mut self,
        _: &TargetIdentity,
        _: &SessionBinding,
        _: &str,
    ) -> Result<Observation, TargetError> {
        Err(TargetError::Unavailable)
    }
    fn apply(
        &mut self,
        _: &TargetIdentity,
        _: &SessionBinding,
        _: &MutationIntent,
    ) -> Result<MutationReceipt, TargetError> {
        Err(TargetError::Unavailable)
    }
    fn resolve_or_cancel(
        &mut self,
        _: &TargetIdentity,
        _: &SessionBinding,
        _: &MutationIntent,
    ) -> Result<MutationReceipt, TargetError> {
        Err(TargetError::Unavailable)
    }
    fn begin_cleanup(&mut self, _: &TargetIdentity, _: &SessionBinding) -> Result<(), TargetError> {
        Err(TargetError::Unavailable)
    }
    fn restore(
        &mut self,
        _: &TargetIdentity,
        _: &SessionBinding,
        _: &MutationIntent,
    ) -> Result<MutationReceipt, TargetError> {
        Err(TargetError::Unavailable)
    }
    fn inventory(
        &mut self,
        _: &TargetIdentity,
        _: &SessionBinding,
    ) -> Result<Inventory, TargetError> {
        Err(TargetError::Unavailable)
    }
    fn handoff(
        &mut self,
        _: &TargetIdentity,
        _: &SessionBinding,
        _: &HandoffIntent,
    ) -> Result<HandoffReceipt, TargetError> {
        Err(TargetError::Unavailable)
    }
    fn query_handoff(
        &mut self,
        _: &TargetIdentity,
        _: &SessionBinding,
        _: &HandoffIntent,
    ) -> Result<Option<HandoffReceipt>, TargetError> {
        Err(TargetError::Unavailable)
    }
    fn release(
        &mut self,
        _: &TargetIdentity,
        _: &SessionBinding,
        _: &ReleaseIntent,
    ) -> Result<ReleaseReceipt, TargetError> {
        Err(TargetError::Unavailable)
    }
    fn query_release(
        &mut self,
        _: &TargetIdentity,
        _: &SessionBinding,
        _: &ReleaseIntent,
    ) -> Result<Option<ReleaseReceipt>, TargetError> {
        Err(TargetError::Unavailable)
    }
}
struct NoJournalIo(Arc<AtomicUsize>);
impl Journal for NoJournalIo {
    fn persist(&mut self, _: &Checkpoint) -> Result<(), JournalError> {
        self.0.fetch_add(1, Ordering::Relaxed);
        Err(JournalError::Unavailable)
    }
}

fn metadata() -> (Program, SessionContext, TargetIdentity, Checkpoint) {
    let custodian = crate::windows_lua_job::LuaBirth::current().unwrap();
    let source = "return {on_start=function() return {} end,on_set=function() return {} end}";
    let program:Program=serde_json::from_value(json!({"abi":ABI,"release_id":"1".repeat(32),"source_sha256":format!("{:x}",Sha256::digest(source)),"source":source,
        "document":{"schema_version":1,"controls":[{"id":"switch","label":"Switch","description":"","required_benefits":[],"bindings":["flag"],"value":{"kind":"toggle","default":false}}],
        "bindings":[{"id":"flag","value":{"kind":"toggle","default":false}}]}})).unwrap();
    let context = SessionContext {
        game_id: "fictional-durable".into(),
        game_build: "42".into(),
        permitted_modes: vec!["offline".into()],
        subject_id: "2".repeat(32),
        deployment_id: "3".repeat(64),
    };
    let identity = TargetIdentity {
        process_id: 42,
        instance_id: "4".repeat(64),
        game_id: context.game_id.clone(),
        game_build: context.game_build.clone(),
        mode: "offline".into(),
        adapter_id: "durable-fixture".into(),
    };
    let schemas = program
        .document
        .bindings
        .iter()
        .map(BindingSchema::from_binding)
        .collect::<Result<Vec<_>, _>>()
        .unwrap();
    let binding = SessionBinding {
        session_id: "5".repeat(32),
        target_instance: identity.instance_id.clone(),
        capability: "6".repeat(64),
    };
    let grant = GrantIntent::new(GrantPayload {
        binding: binding.clone(),
        bindings: vec!["flag".into()],
        schemas_sha256: schemas_sha256(&schemas).unwrap(),
        owner: ProcessIdentity {
            pid: custodian.pid,
            created: custodian.created,
        },
        reservation_nonce: "7".repeat(64),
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
        grant_sha256: grant.payload_sha256.clone(),
        schemas,
        reserved_restore_bindings: vec![],
        obligations: vec![],
        originals: vec![],
        restore_receipts: vec![],
        pending: Some(PendingIntent::Grant { intent: grant }),
        pending_handoff: None,
        released: None,
    };
    checkpoint.validate().unwrap();
    (program, context, identity, checkpoint)
}

#[test]
fn strict_metadata_attachment_never_grants_target_custody_or_writes_storage() {
    let (program, context, identity, checkpoint) = metadata();
    let authenticated =
        crate::storage_custody::windows::durable::AuthenticatedCheckpoint::for_test(
            &program,
            &context,
            &identity,
            ProcessIdentity {
                pid: 42,
                created: 9,
            },
            checkpoint,
        )
        .unwrap();
    let target_io = Rc::new(Cell::new(0));
    let journal_io = Arc::new(AtomicUsize::new(0));
    let mut broker = Broker::with_durable(
        program.clone(),
        context.clone(),
        identity,
        NoTargetIo(target_io.clone()),
        ExecutionFence::new(),
        authenticated,
        Box::new(NoJournalIo(journal_io.clone())),
    )
    .unwrap();
    let authority = AuthoritySnapshot {
        release_id: program.release_id,
        subject_id: context.subject_id,
        deployment_id: context.deployment_id,
        revision: 1,
        grants: vec![],
        issued_at: Instant::now(),
        valid_until: Instant::now() + Duration::from_secs(10),
    };
    assert_eq!(
        broker.prepare(Action::Start, &authority).unwrap_err(),
        BrokerError::InvalidState
    );
    assert_eq!(target_io.get(), 0);
    assert_eq!(journal_io.load(Ordering::Relaxed), 0);
}

#[test]
fn failed_strict_activation_retains_the_actual_broker_and_unresolved_grant() {
    let (program, context, identity, checkpoint) = metadata();
    let authenticated =
        crate::storage_custody::windows::durable::AuthenticatedCheckpoint::for_test(
            &program,
            &context,
            &identity,
            ProcessIdentity {
                pid: 42,
                created: 9,
            },
            checkpoint,
        )
        .unwrap();
    let target_io = Rc::new(Cell::new(0));
    let journal_io = Arc::new(AtomicUsize::new(0));
    let mut broker = Broker::with_durable(
        program,
        context,
        identity,
        NoTargetIo(target_io),
        ExecutionFence::new(),
        authenticated,
        Box::new(NoJournalIo(journal_io)),
    )
    .unwrap();
    assert_eq!(
        broker.activate_durable(),
        Err(BrokerError::TargetUnavailable)
    );
    let state = broker
        .durable
        .as_ref()
        .expect("failed activation must retain the same Broker state");
    assert!(!state.ready);
    assert!(matches!(
        state.checkpoint.pending,
        Some(PendingIntent::Grant { .. })
    ));
}

#[test]
fn a_settled_checkpoint_cannot_be_attached_as_a_fresh_execution_session() {
    let (program, context, identity, initial) = metadata();
    let authenticated =
        crate::storage_custody::windows::durable::AuthenticatedCheckpoint::for_test(
            &program,
            &context,
            &identity,
            ProcessIdentity {
                pid: 42,
                created: 9,
            },
            initial.clone(),
        )
        .unwrap();
    let mut settled = initial;
    settled.checkpoint_sequence += 1;
    settled.pending = None;
    settled.grant_outcome = GrantOutcome::Granted { epoch: 1 };
    settled.originals = vec![Observation {
        binding: "flag".into(),
        generation: 1,
        value: ExactScalar::Bool { value: false },
    }];
    let authenticated = authenticated.for_test_checkpoint(settled).unwrap();
    let result = Broker::with_durable(
        program,
        context,
        identity,
        NoTargetIo(Rc::new(Cell::new(0))),
        ExecutionFence::new(),
        authenticated,
        Box::new(NoJournalIo(Arc::new(AtomicUsize::new(0)))),
    );
    assert_eq!(result.unwrap_err(), BrokerError::InvalidState);
}

#[test]
fn an_initial_grant_from_a_retired_custodian_cannot_start_fresh_execution() {
    let fixture = Fixture::new();
    let authenticated = fixture.auth().for_test_owner(retired_owner());
    let target_io = Rc::new(Cell::new(0));
    let journal_io = Arc::new(AtomicUsize::new(0));
    let result = Broker::with_durable(
        fixture.program,
        fixture.context,
        fixture.identity,
        NoTargetIo(target_io.clone()),
        ExecutionFence::new(),
        authenticated,
        Box::new(NoJournalIo(journal_io.clone())),
    );
    assert_eq!(result.unwrap_err(), BrokerError::InvalidState);
    assert_eq!(target_io.get(), 0);
    assert_eq!(journal_io.load(Ordering::Relaxed), 0);
}

// This is a pure trusted-adapter fault fixture. Filesystem authentication and
// actual target transport/generation custody have separate owned-process tests.
use std::{
    collections::BTreeMap,
    sync::{
        Arc, Mutex,
        atomic::{AtomicUsize, Ordering},
    },
};
struct Script {
    grant: GrantIntent,
    granted: bool,
    cancelled: bool,
    current: Observation,
    original: Observation,
    applies: BTreeMap<u64, MutationReceipt>,
    restore: Option<MutationReceipt>,
    cleanup: bool,
    handoff: Option<HandoffReceipt>,
    released: Option<ReleaseReceipt>,
    persisted: Checkpoint,
    events: Vec<String>,
    fail_publication: Option<&'static str>,
    lose_apply: bool,
    skip_apply: bool,
    lose_restore: bool,
    lose_release: bool,
    lose_handoff: bool,
    retired: bool,
    revoke_at: Option<(&'static str, ExecutionFence)>,
    restore_writes: usize,
    late: Option<(&'static str, Instant)>,
}
type Shared = Arc<Mutex<Script>>;
pub(crate) struct ScriptTarget(Shared);
impl Target for ScriptTarget {
    fn durable(&mut self) -> Option<&mut dyn DurableTarget> {
        Some(self)
    }
    fn state(&mut self, _: &TargetIdentity) -> Result<TargetState, TargetError> {
        let mut state = self.0.lock().unwrap();
        state.events.push("state".into());
        Ok(if state.retired {
            TargetState::Retired
        } else {
            TargetState::Bound
        })
    }
    fn read(&mut self, _: &TargetIdentity, _: &str) -> Result<Scalar, TargetError> {
        panic!("strict broker used scalar-only read")
    }
    fn compare_exchange(
        &mut self,
        _: &TargetIdentity,
        _: &str,
        _: &Scalar,
        _: &Scalar,
    ) -> Result<Exchange, TargetError> {
        panic!("strict broker used scalar-only CAS")
    }
}
fn receipt(intent: &MutationIntent, result: MutationResult) -> MutationReceipt {
    MutationReceipt {
        session_id: intent.payload.session_id.clone(),
        target_instance: intent.payload.target_instance.clone(),
        id: intent.payload.id.clone(),
        payload_sha256: intent.payload_sha256.clone(),
        result,
    }
}
impl Script {
    fn grant_receipt(&self) -> GrantReceipt {
        GrantReceipt {
            session_id: self.grant.payload.binding.session_id.clone(),
            target_instance: self.grant.payload.binding.target_instance.clone(),
            payload_sha256: self.grant.payload_sha256.clone(),
            outcome: if self.granted {
                GrantOutcome::Granted { epoch: 1 }
            } else if self.cancelled {
                GrantOutcome::CancelledNeverGranted {}
            } else {
                GrantOutcome::Unknown {}
            },
            originals: if self.granted {
                vec![self.original.clone()]
            } else {
                vec![]
            },
        }
    }
    fn inventory(&self) -> Inventory {
        Inventory {
            session_id: self.grant.payload.binding.session_id.clone(),
            target_instance: self.grant.payload.binding.target_instance.clone(),
            epoch: self.handoff.as_ref().map_or(1, |receipt| receipt.to_epoch),
            handoff_frontier: self.handoff.as_ref().map_or(0, |receipt| receipt.sequence),
            apply_frontier: self.applies.len() as u64,
            cleanup: self.cleanup,
            grant_sha256: self.grant.payload_sha256.clone(),
            bindings: vec![self.current.clone()],
            restore_receipts: self.restore.iter().cloned().collect(),
            handoff: self.handoff.clone(),
            released: None,
        }
    }
    fn revoke(&mut self, phase: &str) {
        if let Some((expected, fence)) = &self.revoke_at
            && *expected == phase
        {
            fence.revoke();
        }
    }
    fn delay_receipt(&self, phase: &str) {
        if let Some((selected, deadline)) = self.late
            && selected == phase
        {
            assert!(
                Instant::now() < deadline,
                "test operation was not admitted before its deadline"
            );
            std::thread::sleep(
                deadline.saturating_duration_since(Instant::now()) + Duration::from_millis(1),
            );
            assert!(Instant::now() >= deadline);
        }
    }
}
impl DurableTarget for ScriptTarget {
    fn reserve(
        &mut self,
        _: &TargetIdentity,
        _: &str,
        _: &ProcessIdentity,
        _: &[BindingSchema],
    ) -> Result<GrantIntent, TargetError> {
        Err(TargetError::Unavailable)
    }
    fn grant(
        &mut self,
        _: &TargetIdentity,
        intent: &GrantIntent,
    ) -> Result<GrantReceipt, TargetError> {
        let mut state = self.0.lock().unwrap();
        assert_eq!(intent, &state.grant);
        state.events.push("grant".into());
        state.granted = true;
        Ok(state.grant_receipt())
    }
    fn resolve_or_cancel_grant(
        &mut self,
        _: &TargetIdentity,
        intent: &GrantIntent,
    ) -> Result<GrantReceipt, TargetError> {
        let mut state = self.0.lock().unwrap();
        assert_eq!(intent, &state.grant);
        state.events.push("resolve-grant".into());
        if !state.granted {
            state.cancelled = true;
        }
        state.delay_receipt("grant");
        Ok(state.grant_receipt())
    }
    fn observe(
        &mut self,
        _: &TargetIdentity,
        _: &SessionBinding,
        id: &str,
    ) -> Result<Observation, TargetError> {
        let mut state = self.0.lock().unwrap();
        assert_eq!(id, "flag");
        state.events.push("observe".into());
        Ok(state.current.clone())
    }
    fn apply(
        &mut self,
        _: &TargetIdentity,
        _: &SessionBinding,
        intent: &MutationIntent,
    ) -> Result<MutationReceipt, TargetError> {
        let mut state = self.0.lock().unwrap();
        state.events.push("apply".into());
        assert!(!state.cleanup);
        if state.skip_apply {
            state.skip_apply = false;
            return Err(TargetError::Unavailable);
        }
        let MutationId::Apply { sequence } = intent.payload.id else {
            panic!("wrong operation")
        };
        assert!(
            !state.applies.contains_key(&sequence),
            "an uncertain Apply was replayed"
        );
        let result = if state.current.generation == intent.payload.expected.generation
            && state.current.value == intent.payload.expected.value
        {
            state.current.generation += 1;
            state.current.value = intent.payload.desired.clone();
            MutationResult::Applied {
                generation: state.current.generation,
                value: state.current.value.clone(),
            }
        } else {
            MutationResult::NotApplied {}
        };
        let receipt = receipt(intent, result);
        state.applies.insert(sequence, receipt.clone());
        state.revoke("apply");
        if std::mem::take(&mut state.lose_apply) {
            Err(TargetError::Unavailable)
        } else {
            Ok(receipt)
        }
    }
    fn resolve_or_cancel(
        &mut self,
        _: &TargetIdentity,
        _: &SessionBinding,
        intent: &MutationIntent,
    ) -> Result<MutationReceipt, TargetError> {
        let mut state = self.0.lock().unwrap();
        state.events.push("resolve-apply".into());
        let MutationId::Apply { sequence } = intent.payload.id else {
            panic!("wrong operation")
        };
        if let Some(receipt) = state.applies.get(&sequence) {
            return Ok(receipt.clone());
        }
        let receipt = receipt(intent, MutationResult::NotApplied {});
        state.applies.insert(sequence, receipt.clone());
        Ok(receipt)
    }
    fn begin_cleanup(&mut self, _: &TargetIdentity, _: &SessionBinding) -> Result<(), TargetError> {
        let mut state = self.0.lock().unwrap();
        state.events.push("begin-cleanup".into());
        state.cleanup = true;
        Ok(())
    }
    fn restore(
        &mut self,
        _: &TargetIdentity,
        _: &SessionBinding,
        intent: &MutationIntent,
    ) -> Result<MutationReceipt, TargetError> {
        let mut state = self.0.lock().unwrap();
        state.events.push("restore".into());
        assert!(state.cleanup);
        if let Some(receipt) = &state.restore {
            receipt.validate_for(intent).unwrap();
            return Ok(receipt.clone());
        }
        let result = if state.current.generation == intent.payload.expected.generation
            && state.current.value == intent.payload.expected.value
        {
            state.current.generation += 1;
            state.current.value = intent.payload.desired.clone();
            state.restore_writes += 1;
            MutationResult::Applied {
                generation: state.current.generation,
                value: state.current.value.clone(),
            }
        } else {
            MutationResult::NotApplied {}
        };
        let receipt = receipt(intent, result);
        state.restore = Some(receipt.clone());
        state.delay_receipt("restore");
        if std::mem::take(&mut state.lose_restore) {
            Err(TargetError::Unavailable)
        } else {
            Ok(receipt)
        }
    }
    fn inventory(
        &mut self,
        _: &TargetIdentity,
        _: &SessionBinding,
    ) -> Result<Inventory, TargetError> {
        let mut state = self.0.lock().unwrap();
        state.events.push("inventory".into());
        Ok(state.inventory())
    }
    fn handoff(
        &mut self,
        _: &TargetIdentity,
        _: &SessionBinding,
        intent: &HandoffIntent,
    ) -> Result<HandoffReceipt, TargetError> {
        let mut state = self.0.lock().unwrap();
        state
            .events
            .push(format!("handoff:{}", intent.payload.sequence));
        state.cleanup = true;
        if state.released.is_some() {
            return Err(TargetError::Unavailable);
        }
        if let Some(receipt) = &state.handoff
            && receipt.sequence == intent.payload.sequence
        {
            receipt.validate_for(intent).unwrap();
            return Ok(receipt.clone());
        }
        let receipt = HandoffReceipt {
            session_id: intent.payload.session_id.clone(),
            target_instance: intent.payload.target_instance.clone(),
            sequence: intent.payload.sequence,
            payload_sha256: intent.payload_sha256.clone(),
            from_epoch: intent.payload.from_epoch,
            to_epoch: intent.payload.from_epoch + 1,
            new_owner: intent.payload.new_owner.clone(),
        };
        state.handoff = Some(receipt.clone());
        state.delay_receipt("handoff");
        if std::mem::take(&mut state.lose_handoff) {
            Err(TargetError::Unavailable)
        } else {
            Ok(receipt)
        }
    }
    fn query_handoff(
        &mut self,
        _: &TargetIdentity,
        _: &SessionBinding,
        intent: &HandoffIntent,
    ) -> Result<Option<HandoffReceipt>, TargetError> {
        let state = self.0.lock().unwrap();
        Ok(state
            .handoff
            .as_ref()
            .filter(|receipt| receipt.sequence == intent.payload.sequence)
            .cloned())
    }
    fn release(
        &mut self,
        _: &TargetIdentity,
        _: &SessionBinding,
        intent: &ReleaseIntent,
    ) -> Result<ReleaseReceipt, TargetError> {
        let mut state = self.0.lock().unwrap();
        state.events.push("release".into());
        assert!(state.cleanup);
        assert_eq!(
            intent.payload.originals_sha256,
            originals_sha256(&[state.current.clone()]).unwrap()
        );
        assert_eq!(state.current.value, state.original.value);
        let receipt = ReleaseReceipt {
            session_id: intent.payload.session_id.clone(),
            target_instance: intent.payload.target_instance.clone(),
            apply_frontier: intent.payload.apply_frontier,
            originals_sha256: intent.payload.originals_sha256.clone(),
            payload_sha256: intent.payload_sha256.clone(),
            handoff_frontier: state.handoff.as_ref().map_or(0, |receipt| receipt.sequence),
        };
        state.released = Some(receipt.clone());
        state.delay_receipt("release");
        if std::mem::take(&mut state.lose_release) {
            Err(TargetError::Unavailable)
        } else {
            Ok(receipt)
        }
    }
    fn query_release(
        &mut self,
        _: &TargetIdentity,
        _: &SessionBinding,
        intent: &ReleaseIntent,
    ) -> Result<Option<ReleaseReceipt>, TargetError> {
        let mut state = self.0.lock().unwrap();
        state.events.push("query-release".into());
        if let Some(receipt) = &state.released {
            receipt.validate_for(intent).unwrap();
        }
        Ok(state.released.clone())
    }
}
struct ScriptJournal(Shared);
impl Journal for ScriptJournal {
    fn persist(&mut self, next: &Checkpoint) -> Result<(), JournalError> {
        next.validate().unwrap();
        let mut state = self.0.lock().unwrap();
        let phase = if next.pending_handoff.is_some() {
            "intent-handoff"
        } else if next.released.is_some() {
            "result-release"
        } else if let Some(pending) = &next.pending {
            match pending {
                PendingIntent::Grant { .. } => "grant",
                PendingIntent::Release { .. } => "intent-release",
                PendingIntent::Mutation { intent } => {
                    if matches!(intent.payload.id, MutationId::Apply { .. }) {
                        "intent-apply"
                    } else {
                        "intent-restore"
                    }
                }
            }
        } else if next.restore_receipts.len() > state.persisted.restore_receipts.len() {
            "result-restore"
        } else if next.apply_frontier > state.persisted.apply_frontier {
            "result-apply"
        } else if next.handoff_frontier > state.persisted.handoff_frontier {
            "result-handoff"
        } else if next.cleanup {
            "cleanup"
        } else {
            "result-grant"
        };
        state.events.push(format!("persist:{phase}"));
        state.revoke(phase);
        if state.fail_publication == Some(phase) {
            state.fail_publication = None;
            return Err(JournalError::Unavailable);
        }
        state.persisted = next.clone();
        Ok(())
    }
}
pub(crate) struct Fixture {
    pub(crate) program: Program,
    pub(crate) context: SessionContext,
    pub(crate) identity: TargetIdentity,
    pub(crate) initial: Checkpoint,
    shared: Shared,
}
impl Fixture {
    pub(crate) fn new() -> Self {
        let (program, context, identity, initial) = metadata();
        let Some(PendingIntent::Grant { intent }) = &initial.pending else {
            unreachable!()
        };
        let original = Observation {
            binding: "flag".into(),
            generation: 1,
            value: ExactScalar::Bool { value: false },
        };
        let shared = Arc::new(Mutex::new(Script {
            grant: intent.clone(),
            granted: false,
            cancelled: false,
            current: original.clone(),
            original,
            applies: BTreeMap::new(),
            restore: None,
            cleanup: false,
            handoff: None,
            released: None,
            persisted: initial.clone(),
            events: vec![],
            fail_publication: None,
            lose_apply: false,
            skip_apply: false,
            lose_restore: false,
            lose_release: false,
            lose_handoff: false,
            retired: false,
            revoke_at: None,
            restore_writes: 0,
            late: None,
        }));
        Self {
            program,
            context,
            identity,
            initial,
            shared,
        }
    }
    pub(crate) fn auth(&self) -> crate::storage_custody::windows::durable::AuthenticatedCheckpoint {
        crate::storage_custody::windows::durable::AuthenticatedCheckpoint::for_test(
            &self.program,
            &self.context,
            &self.identity,
            ProcessIdentity {
                pid: 42,
                created: 9,
            },
            self.initial.clone(),
        )
        .unwrap()
    }
    fn broker(&self, fence: ExecutionFence) -> Broker<ScriptTarget> {
        Broker::with_durable(
            self.program.clone(),
            self.context.clone(),
            self.identity.clone(),
            ScriptTarget(self.shared.clone()),
            fence,
            self.auth(),
            Box::new(ScriptJournal(self.shared.clone())),
        )
        .unwrap()
    }
    pub(crate) fn active(&self) -> Broker<ScriptTarget> {
        let mut broker = self.broker(ExecutionFence::new());
        broker.activate_durable().unwrap();
        broker
    }
    pub(crate) fn authority(&self) -> AuthoritySnapshot {
        let now = Instant::now();
        AuthoritySnapshot {
            release_id: self.program.release_id.clone(),
            subject_id: self.context.subject_id.clone(),
            deployment_id: self.context.deployment_id.clone(),
            revision: 1,
            grants: vec![],
            issued_at: now,
            valid_until: now + Duration::from_secs(10),
        }
    }
    pub(crate) fn apply(&self, broker: &mut Broker<ScriptTarget>) -> Result<(), BrokerError> {
        let authority = self.authority();
        let ticket = broker.prepare(Action::Start, &authority)?;
        broker.commit(
            ticket,
            vec![Effect {
                binding: "flag".into(),
                value: Scalar::Bool(true),
            }],
            &authority,
        )
    }
    fn recover(&self) -> Broker<ScriptTarget> {
        let authenticated = self
            .auth()
            .for_test_checkpoint(self.shared.lock().unwrap().persisted.clone())
            .unwrap()
            .for_test_owner(retired_owner());
        Broker::recover_durable(
            self.program.clone(),
            self.context.clone(),
            self.identity.clone(),
            ScriptTarget(self.shared.clone()),
            authenticated,
            Box::new(ScriptJournal(self.shared.clone())),
        )
        .unwrap()
    }
    pub(crate) fn target(&self) -> ScriptTarget {
        ScriptTarget(self.shared.clone())
    }
    pub(crate) fn journal(&self) -> Box<dyn Journal> {
        Box::new(ScriptJournal(self.shared.clone()))
    }
    pub(crate) fn latest(&self) -> Checkpoint {
        self.shared.lock().unwrap().persisted.clone()
    }
    pub(crate) fn fail(&self, phase: &'static str) {
        self.shared.lock().unwrap().fail_publication = Some(phase);
    }
}

pub(crate) fn retired_owner() -> ProcessIdentity {
    // These pure journal fault cases need one real retired birth, not one
    // simultaneous OS process per simulated checkpoint. Separate process suites
    // cover distinct owners and target connection fencing.
    static RETIRED: std::sync::OnceLock<ProcessIdentity> = std::sync::OnceLock::new();
    RETIRED.get_or_init(spawn_retired_owner).clone()
}
fn spawn_retired_owner() -> ProcessIdentity {
    use std::{
        os::windows::io::AsRawHandle,
        process::{Child, Command, Stdio},
    };
    use windows_sys::Win32::{Foundation::FILETIME, System::Threading::GetProcessTimes};
    struct Held(Child);
    impl Drop for Held {
        fn drop(&mut self) {
            if self.0.try_wait().ok().flatten().is_some() {
                return;
            }
            let _ = self.0.kill();
            let deadline = Instant::now() + Duration::from_secs(3);
            while Instant::now() < deadline {
                if self.0.try_wait().ok().flatten().is_some() {
                    return;
                }
                std::thread::sleep(Duration::from_millis(5));
            }
            if !std::thread::panicking() {
                panic!("owned test child retirement unconfirmed");
            }
        }
    }
    let mut child = Held(
        Command::new(std::env::current_exe().unwrap())
            .arg("--list")
            .stdin(Stdio::null())
            .stdout(Stdio::null())
            .stderr(Stdio::null())
            .spawn()
            .unwrap(),
    );
    let (mut created, mut exit, mut kernel, mut user): (FILETIME, FILETIME, FILETIME, FILETIME) =
        unsafe { std::mem::zeroed() };
    assert_ne!(
        unsafe {
            GetProcessTimes(
                child.0.as_raw_handle(),
                &mut created,
                &mut exit,
                &mut kernel,
                &mut user,
            )
        },
        0
    );
    let birth = ProcessIdentity {
        pid: child.0.id(),
        created: (u64::from(created.dwHighDateTime) << 32) | u64::from(created.dwLowDateTime),
    };
    let deadline = Instant::now() + Duration::from_secs(3);
    loop {
        if child.0.try_wait().unwrap().is_some() {
            break;
        }
        assert!(Instant::now() < deadline, "owned test child did not finish");
        std::thread::sleep(Duration::from_millis(5));
    }
    birth
}

#[test]
fn strict_apply_and_restore_use_flushed_intents_and_retained_release_proof() {
    let fixture = Fixture::new();
    let mut broker = fixture.active();
    fixture.apply(&mut broker).unwrap();
    assert_eq!(
        fixture.shared.lock().unwrap().current.value,
        ExactScalar::Bool { value: true }
    );
    let report = broker.close();
    assert_eq!(report.status, CleanupStatus::Restored);
    assert_eq!(report.restored, 1);
    let state = fixture.shared.lock().unwrap();
    assert_eq!(state.current.value, ExactScalar::Bool { value: false });
    for (intent, call) in [
        ("persist:intent-apply", "apply"),
        ("persist:intent-restore", "restore"),
        ("persist:intent-release", "release"),
    ] {
        let before = state
            .events
            .iter()
            .position(|event| event == intent)
            .expect("missing persisted intent");
        let after = state
            .events
            .iter()
            .position(|event| event == call)
            .expect("missing target mutation");
        assert!(before < after);
    }
    let proof = broker.durable_cleanup().unwrap();
    assert_eq!(proof.kind(), CleanupKind::Released);
    assert_eq!(proof.session_id(), fixture.initial.binding.session_id);
    assert_eq!(proof.family_sha256(), "1".repeat(64));
    assert_eq!(
        proof.target_birth(),
        &ProcessIdentity {
            pid: 42,
            created: 9
        }
    );
    assert!(state.persisted.released.is_some());
}

#[test]
fn intent_publication_failure_prevents_apply_and_any_cleanup_claim() {
    let fixture = Fixture::new();
    let mut broker = fixture.active();
    fixture.shared.lock().unwrap().fail_publication = Some("intent-apply");
    assert_eq!(
        fixture.apply(&mut broker),
        Err(BrokerError::TargetUnavailable)
    );
    assert!(fixture.shared.lock().unwrap().applies.is_empty());
    assert_eq!(broker.close().status, CleanupStatus::Incomplete);
    assert!(broker.durable_cleanup().is_none());
}

#[test]
fn post_apply_publication_failure_recovers_receipt_without_replaying_apply() {
    let fixture = Fixture::new();
    let mut broker = fixture.active();
    fixture.shared.lock().unwrap().fail_publication = Some("result-apply");
    assert_eq!(
        fixture.apply(&mut broker),
        Err(BrokerError::TargetUnavailable)
    );
    assert_eq!(broker.close().status, CleanupStatus::Incomplete);
    drop(broker);
    let mut recovered = fixture.recover();
    assert_eq!(recovered.close().status, CleanupStatus::Restored);
    let state = fixture.shared.lock().unwrap();
    assert_eq!(
        state
            .events
            .iter()
            .filter(|event| *event == "apply")
            .count(),
        1
    );
    assert_eq!(state.current.value, ExactScalar::Bool { value: false });
    assert_eq!(state.restore_writes, 1);
}

#[test]
fn uncertain_applied_or_unseen_operation_is_resolved_never_reexecuted() {
    for applied in [true, false] {
        let fixture = Fixture::new();
        let mut broker = fixture.active();
        fixture.shared.lock().unwrap().lose_apply = applied;
        fixture.shared.lock().unwrap().skip_apply = !applied;
        assert_eq!(
            fixture.apply(&mut broker),
            Err(BrokerError::TargetUnavailable)
        );
        assert_eq!(broker.close().status, CleanupStatus::Restored);
        let state = fixture.shared.lock().unwrap();
        assert_eq!(
            state
                .events
                .iter()
                .filter(|event| *event == "apply")
                .count(),
            1
        );
        assert_eq!(
            state
                .events
                .iter()
                .filter(|event| *event == "resolve-apply")
                .count(),
            1
        );
        assert_eq!(state.restore_writes, usize::from(applied));
        assert_eq!(state.applies.len(), 1);
    }
}

#[test]
fn revocation_after_intent_flush_blocks_dispatch_but_preserves_cancel_intent() {
    let fixture = Fixture::new();
    let fence = ExecutionFence::new();
    let mut broker = fixture.broker(fence.clone());
    broker.activate_durable().unwrap();
    fixture.shared.lock().unwrap().revoke_at = Some(("intent-apply", fence));
    assert_eq!(fixture.apply(&mut broker), Err(BrokerError::InvalidState));
    assert!(fixture.shared.lock().unwrap().applies.is_empty());
    assert_eq!(broker.close().status, CleanupStatus::Restored);
    let state = fixture.shared.lock().unwrap();
    assert!(!state.events.iter().any(|event| event == "apply"));
    assert_eq!(state.applies.len(), 1);
}

#[test]
fn revocation_during_apply_still_settles_receipt_before_restoration() {
    let fixture = Fixture::new();
    let fence = ExecutionFence::new();
    let mut broker = fixture.broker(fence.clone());
    broker.activate_durable().unwrap();
    fixture.shared.lock().unwrap().revoke_at = Some(("apply", fence));
    assert_eq!(fixture.apply(&mut broker), Err(BrokerError::InvalidState));
    assert!(fixture.shared.lock().unwrap().persisted.pending.is_none());
    assert_eq!(broker.close().status, CleanupStatus::Restored);
}

#[test]
fn equal_original_bits_with_foreign_generation_never_clear_an_obligation() {
    let fixture = Fixture::new();
    let mut broker = fixture.active();
    fixture.apply(&mut broker).unwrap();
    {
        let mut state = fixture.shared.lock().unwrap();
        state.current.value = ExactScalar::Bool { value: false };
        state.current.generation += 1;
    }
    assert_eq!(broker.close().status, CleanupStatus::Incomplete);
    assert!(broker.durable_cleanup().is_none());
    let state = fixture.shared.lock().unwrap();
    assert_eq!(state.restore_writes, 0);
    assert!(state.released.is_none());
}

#[test]
fn lost_restore_reply_retries_identical_restore_without_second_write() {
    let fixture = Fixture::new();
    let mut broker = fixture.active();
    fixture.apply(&mut broker).unwrap();
    fixture.shared.lock().unwrap().lose_restore = true;
    assert_eq!(broker.close().status, CleanupStatus::Incomplete);
    assert_eq!(broker.close().status, CleanupStatus::Restored);
    assert_eq!(fixture.shared.lock().unwrap().restore_writes, 1);
}

#[test]
fn failed_restore_settlement_preserves_intent_for_authenticated_recovery() {
    let fixture = Fixture::new();
    let mut broker = fixture.active();
    fixture.apply(&mut broker).unwrap();
    fixture.shared.lock().unwrap().fail_publication = Some("result-restore");
    assert_eq!(broker.close().status, CleanupStatus::Incomplete);
    drop(broker);
    let mut recovered = fixture.recover();
    assert_eq!(recovered.close().status, CleanupStatus::Restored);
    assert_eq!(fixture.shared.lock().unwrap().restore_writes, 1);
}

#[test]
fn lost_release_reply_is_queried_before_attempting_new_handoff() {
    let fixture = Fixture::new();
    let mut broker = fixture.active();
    fixture.apply(&mut broker).unwrap();
    fixture.shared.lock().unwrap().lose_release = true;
    assert_eq!(broker.close().status, CleanupStatus::Incomplete);
    drop(broker);
    let mut recovered = fixture.recover();
    assert_eq!(recovered.close().status, CleanupStatus::Restored);
    let state = fixture.shared.lock().unwrap();
    assert_eq!(
        state
            .events
            .iter()
            .filter(|event| *event == "release")
            .count(),
        1
    );
    assert!(
        !state
            .events
            .iter()
            .any(|event| event.starts_with("handoff:"))
    );
}

#[test]
fn failed_release_settlement_recovers_retained_release_and_never_resumes() {
    let fixture = Fixture::new();
    let mut broker = fixture.active();
    fixture.apply(&mut broker).unwrap();
    fixture.shared.lock().unwrap().fail_publication = Some("result-release");
    assert_eq!(broker.close().status, CleanupStatus::Incomplete);
    drop(broker);
    let mut recovered = fixture.recover();
    assert_eq!(recovered.close().status, CleanupStatus::Restored);
    assert_eq!(
        recovered
            .prepare(Action::Start, &fixture.authority())
            .unwrap_err(),
        BrokerError::InvalidState
    );
    assert_eq!(
        recovered.renew(&fixture.authority()),
        Err(BrokerError::InvalidState)
    );
}

#[test]
fn expired_cleanup_budget_dispatches_no_target_or_journal_io() {
    let fixture = Fixture::new();
    let mut broker = fixture.active();
    fixture.shared.lock().unwrap().events.clear();
    assert_eq!(
        broker.close_until(Instant::now()).status,
        CleanupStatus::Incomplete
    );
    assert!(fixture.shared.lock().unwrap().events.is_empty());
    assert!(broker.durable_cleanup().is_none());
}

#[test]
fn live_original_custodian_blocks_recovery_before_any_target_operation() {
    let fixture = Fixture::new();
    let result = Broker::recover_durable(
        fixture.program.clone(),
        fixture.context.clone(),
        fixture.identity.clone(),
        ScriptTarget(fixture.shared.clone()),
        fixture.auth(),
        Box::new(ScriptJournal(fixture.shared.clone())),
    );
    assert_eq!(result.unwrap_err(), BrokerError::InvalidState);
    assert!(fixture.shared.lock().unwrap().events.is_empty());
}

#[test]
fn exact_target_retirement_keeps_dirty_checkpoint_instead_of_fabricating_release() {
    let fixture = Fixture::new();
    let mut broker = fixture.active();
    fixture.apply(&mut broker).unwrap();
    fixture.shared.lock().unwrap().retired = true;
    assert_eq!(broker.close().status, CleanupStatus::TargetRetired);
    assert_eq!(
        broker.durable_cleanup().unwrap().kind(),
        CleanupKind::TargetRetired
    );
    let state = fixture.shared.lock().unwrap();
    assert_eq!(state.persisted.obligations.len(), 1);
    assert!(state.persisted.cleanup);
    assert!(state.persisted.released.is_none());
    assert!(state.released.is_none());
}

#[test]
fn unknown_grant_is_cancelled_and_flushed_without_synthetic_release() {
    let fixture = Fixture::new();
    let mut recovered = fixture.recover();
    assert_eq!(recovered.close().status, CleanupStatus::Restored);
    assert_eq!(
        recovered.durable_cleanup().unwrap().kind(),
        CleanupKind::CancelledGrant
    );
    let state = fixture.shared.lock().unwrap();
    assert!(state.cancelled);
    assert!(!state.granted);
    assert!(state.released.is_none());
    assert!(matches!(
        state.persisted.grant_outcome,
        GrantOutcome::CancelledNeverGranted {}
    ));
    assert!(state.persisted.cleanup);
    assert!(state.persisted.pending.is_none());
    drop(state);
    drop(recovered);
    let mut retry = fixture.recover();
    assert_eq!(retry.close().status, CleanupStatus::Restored);
    assert_eq!(
        retry.durable_cleanup().unwrap().kind(),
        CleanupKind::CancelledGrant
    );
}

#[test]
fn lost_grant_checkpoint_recovers_immutable_baselines_before_handoff() {
    let fixture = Fixture::new();
    let mut broker = fixture.broker(ExecutionFence::new());
    fixture.shared.lock().unwrap().fail_publication = Some("result-grant");
    assert_eq!(
        broker.activate_durable(),
        Err(BrokerError::TargetUnavailable)
    );
    drop(broker);
    let mut recovered = fixture.recover();
    assert_eq!(recovered.close().status, CleanupStatus::Restored);
    let state = fixture.shared.lock().unwrap();
    assert_eq!(
        state
            .events
            .iter()
            .filter(|event| *event == "grant")
            .count(),
        1
    );
    assert_eq!(state.restore_writes, 0);
    assert!(state.persisted.released.is_some());
}

#[test]
fn lost_handoff_ack_preserves_pending_apply_and_retries_same_semantics() {
    let fixture = Fixture::new();
    let mut broker = fixture.active();
    fixture.shared.lock().unwrap().lose_apply = true;
    assert_eq!(
        fixture.apply(&mut broker),
        Err(BrokerError::TargetUnavailable)
    );
    drop(broker);
    let mut recovered = fixture.recover();
    fixture.shared.lock().unwrap().lose_handoff = true;
    assert_eq!(recovered.close().status, CleanupStatus::Incomplete);
    {
        let state = fixture.shared.lock().unwrap();
        assert!(state.persisted.pending_handoff.is_some());
        assert!(matches!(
            state.persisted.pending,
            Some(PendingIntent::Mutation { .. })
        ));
    }
    assert_eq!(recovered.close().status, CleanupStatus::Restored);
    let state = fixture.shared.lock().unwrap();
    assert_eq!(
        state
            .events
            .iter()
            .filter(|event| *event == "handoff:1")
            .count(),
        2
    );
    assert_eq!(
        state
            .events
            .iter()
            .filter(|event| *event == "apply")
            .count(),
        1
    );
    assert_eq!(state.restore_writes, 1);
}

#[test]
fn successor_owner_delivers_predecessor_handoff_before_its_own_rotation() {
    let fixture = Fixture::new();
    let mut broker = fixture.active();
    fixture.shared.lock().unwrap().lose_apply = true;
    assert_eq!(
        fixture.apply(&mut broker),
        Err(BrokerError::TargetUnavailable)
    );
    drop(broker);
    {
        let mut state = fixture.shared.lock().unwrap();
        state.persisted.cleanup = true;
        state.persisted.checkpoint_sequence += 1;
        state.persisted.pending_handoff = Some(
            HandoffIntent::new(HandoffPayload {
                session_id: state.persisted.binding.session_id.clone(),
                target_instance: state.persisted.binding.target_instance.clone(),
                sequence: 1,
                from_epoch: 1,
                new_owner: retired_owner(),
                nonce: "a".repeat(64),
            })
            .unwrap(),
        );
    }
    let mut recovered = fixture.recover();
    assert_eq!(recovered.close().status, CleanupStatus::Restored);
    let state = fixture.shared.lock().unwrap();
    let handoffs: Vec<_> = state
        .events
        .iter()
        .filter(|event| event.starts_with("handoff:"))
        .cloned()
        .collect();
    assert_eq!(handoffs, vec!["handoff:1", "handoff:2"]);
    assert_eq!(state.persisted.handoff_frontier, 2);
    assert_eq!(
        state
            .events
            .iter()
            .filter(|event| *event == "apply")
            .count(),
        1
    );
}

#[test]
fn stale_checkpoint_missing_committed_restore_cannot_appear_clean() {
    let fixture = Fixture::new();
    let mut broker = fixture.active();
    fixture.apply(&mut broker).unwrap();
    let stale = fixture.shared.lock().unwrap().persisted.clone();
    assert_eq!(broker.close().status, CleanupStatus::Restored);
    // Model an authenticated older slot with the same Apply frontier while the
    // target retains newer Restore/release history. It cannot mint a proof.
    fixture.shared.lock().unwrap().persisted = stale;
    drop(broker);
    let mut recovered = fixture.recover();
    assert_eq!(recovered.close().status, CleanupStatus::Incomplete);
    assert!(recovered.durable_cleanup().is_none());
    assert_eq!(fixture.shared.lock().unwrap().restore_writes, 1);
}

#[test]
fn persisted_release_is_rechecked_without_reexecuting_target_operations() {
    let fixture = Fixture::new();
    let mut broker = fixture.active();
    fixture.apply(&mut broker).unwrap();
    assert_eq!(broker.close().status, CleanupStatus::Restored);
    drop(broker);
    fixture.shared.lock().unwrap().events.clear();
    let mut recovered = fixture.recover();
    assert_eq!(recovered.close().status, CleanupStatus::Restored);
    let state = fixture.shared.lock().unwrap();
    assert!(state.events.iter().any(|event| event == "query-release"));
    assert!(!state.events.iter().any(|event| event == "apply"
        || event == "restore"
        || event == "release"
        || event.starts_with("handoff:")));
}

#[test]
fn authoritative_late_restore_is_persisted_before_next_io_is_blocked() {
    let fixture = Fixture::new();
    let mut broker = fixture.active();
    fixture.apply(&mut broker).unwrap();
    let deadline = Instant::now() + Duration::from_millis(100);
    fixture.shared.lock().unwrap().late = Some(("restore", deadline));
    assert_eq!(
        broker.close_until(deadline).status,
        CleanupStatus::Incomplete
    );
    {
        let state = fixture.shared.lock().unwrap();
        assert!(
            state.persisted.pending.is_none(),
            "known Restore receipt was discarded at deadline"
        );
        assert!(state.persisted.obligations.is_empty());
        assert_eq!(state.persisted.restore_receipts.len(), 1);
        assert!(
            state.released.is_none(),
            "no new Release may dispatch after deadline"
        );
    }
    fixture.shared.lock().unwrap().late = None;
    assert_eq!(broker.close().status, CleanupStatus::Restored);
    assert_eq!(
        fixture
            .shared
            .lock()
            .unwrap()
            .events
            .iter()
            .filter(|event| *event == "restore")
            .count(),
        1
    );
}

#[test]
fn authoritative_late_handoff_is_persisted_without_losing_pending_apply() {
    let fixture = Fixture::new();
    let mut broker = fixture.active();
    fixture.shared.lock().unwrap().lose_apply = true;
    assert_eq!(
        fixture.apply(&mut broker),
        Err(BrokerError::TargetUnavailable)
    );
    drop(broker);
    let mut recovered = fixture.recover();
    let deadline = Instant::now() + Duration::from_millis(100);
    fixture.shared.lock().unwrap().late = Some(("handoff", deadline));
    assert_eq!(
        recovered.close_until(deadline).status,
        CleanupStatus::Incomplete
    );
    {
        let state = fixture.shared.lock().unwrap();
        assert!(
            state.persisted.pending_handoff.is_none(),
            "known Handoff receipt was discarded at deadline"
        );
        assert_eq!(state.persisted.handoff_frontier, 1);
        assert!(matches!(
            state.persisted.pending,
            Some(PendingIntent::Mutation { .. })
        ));
        assert!(!state.events.iter().any(|event| event == "resolve-apply"));
    }
    fixture.shared.lock().unwrap().late = None;
    assert_eq!(recovered.close().status, CleanupStatus::Restored);
    assert_eq!(
        fixture
            .shared
            .lock()
            .unwrap()
            .events
            .iter()
            .filter(|event| *event == "handoff:1")
            .count(),
        1
    );
}

#[test]
fn authoritative_late_release_is_persisted_before_cleanup_proof() {
    let fixture = Fixture::new();
    let mut broker = fixture.active();
    fixture.apply(&mut broker).unwrap();
    let deadline = Instant::now() + Duration::from_millis(100);
    fixture.shared.lock().unwrap().late = Some(("release", deadline));
    assert_eq!(broker.close_until(deadline).status, CleanupStatus::Restored);
    assert!(
        fixture.shared.lock().unwrap().persisted.released.is_some(),
        "known Release receipt was discarded at deadline"
    );
    assert!(broker.durable_cleanup().is_some());
}

#[test]
fn authoritative_late_grant_cancellation_is_persisted_before_proof() {
    let fixture = Fixture::new();
    let mut broker = fixture.broker(ExecutionFence::new());
    let deadline = Instant::now() + Duration::from_millis(100);
    fixture.shared.lock().unwrap().late = Some(("grant", deadline));
    assert_eq!(broker.close_until(deadline).status, CleanupStatus::Restored);
    let state = fixture.shared.lock().unwrap();
    assert!(
        state.persisted.pending.is_none(),
        "known Grant cancellation was discarded at deadline"
    );
    assert!(matches!(
        state.persisted.grant_outcome,
        GrantOutcome::CancelledNeverGranted {}
    ));
    assert_eq!(
        broker.durable_cleanup().unwrap().kind(),
        CleanupKind::CancelledGrant
    );
}

#[test]
fn equal_value_apply_still_requires_generation_specific_restore() {
    let fixture = Fixture::new();
    let mut broker = fixture.active();
    let authority = fixture.authority();
    let ticket = broker.prepare(Action::Start, &authority).unwrap();
    broker
        .commit(
            ticket,
            vec![Effect {
                binding: "flag".into(),
                value: Scalar::Bool(false),
            }],
            &authority,
        )
        .unwrap();
    {
        let state = fixture.shared.lock().unwrap();
        assert_eq!(state.current.generation, 2);
        assert_eq!(state.persisted.obligations.len(), 1);
        assert_eq!(state.current.value, state.original.value);
    }
    assert_eq!(broker.close().status, CleanupStatus::Restored);
    let state = fixture.shared.lock().unwrap();
    assert_eq!(state.current.generation, 3);
    assert_eq!(state.restore_writes, 1);
    assert!(state.persisted.released.is_some());
}
