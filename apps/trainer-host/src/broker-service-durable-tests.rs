//! Typed Session consumption of the real strict Broker. Adapter/storage faults
//! are simulated; these tests do not establish filesystem or OS proof.
use super::*;
use crate::broker::durable::{
    CleanupKind,
    tests::{Fixture, retired_owner},
};

#[test]
fn durable_session_retains_broker_after_uncertain_activation() {
    let fixture = Fixture::new();
    fixture.fail("result-grant");
    let mut session = Session::new(
        fixture.target(),
        fixture.identity.clone(),
        ExecutionFence::new(),
    );
    assert_eq!(
        session.initialize_durable(
            fixture.program.clone(),
            fixture.context.clone(),
            fixture.auth(),
            fixture.journal(),
            &fixture.authority()
        ),
        Err(BrokerError::TargetUnavailable)
    );
    assert!(session.broker.is_some());
    assert!(session.target.is_none());
    assert_eq!(
        session
            .cleanup_until(Instant::now() + Duration::from_secs(1))
            .status,
        CleanupStatus::Incomplete
    );
    assert!(session.durable_cleanup().is_none());
}

#[test]
fn durable_session_owns_prepare_commit_and_same_broker_cleanup_proof() {
    let fixture = Fixture::new();
    let mut session = Session::new(
        fixture.target(),
        fixture.identity.clone(),
        ExecutionFence::new(),
    );
    session
        .initialize_durable(
            fixture.program.clone(),
            fixture.context.clone(),
            fixture.auth(),
            fixture.journal(),
            &fixture.authority(),
        )
        .unwrap();
    let authority = fixture.authority();
    let ticket = session.prepare_owned(Action::Start, &authority).unwrap();
    session
        .commit_owned(
            ticket,
            vec![Effect {
                binding: "flag".into(),
                value: crate::model::Scalar::Bool(true),
            }],
            &authority,
        )
        .unwrap();
    assert_eq!(
        session
            .cleanup_until(Instant::now() + Duration::from_secs(1))
            .status,
        CleanupStatus::Restored
    );
    let proof = session.durable_cleanup().unwrap();
    assert_eq!(proof.kind(), CleanupKind::Released);
    assert_eq!(proof.session_id(), fixture.initial.binding.session_id);
    assert_eq!(
        session.initialize_durable(
            fixture.program.clone(),
            fixture.context.clone(),
            fixture.auth(),
            fixture.journal(),
            &fixture.authority()
        ),
        Err(BrokerError::InvalidState)
    );
    assert!(session.broker.is_some());
}

#[test]
fn recovered_session_fences_execution_and_uses_actual_retained_journal() {
    let fixture = Fixture::new();
    let mut broker = fixture.active();
    fixture.fail("result-apply");
    assert_eq!(
        fixture.apply(&mut broker),
        Err(BrokerError::TargetUnavailable)
    );
    drop(broker);
    let authenticated = fixture
        .auth()
        .for_test_checkpoint(fixture.latest())
        .unwrap()
        .for_test_owner(retired_owner());
    let fence = ExecutionFence::new();
    let mut session = Session::new(fixture.target(), fixture.identity.clone(), fence.clone());
    session
        .initialize_recovery(
            fixture.program.clone(),
            fixture.context.clone(),
            authenticated,
            fixture.journal(),
        )
        .unwrap();
    assert!(fence.is_revoked());
    assert!(
        session
            .prepare_owned(Action::Start, &fixture.authority())
            .is_err()
    );
    assert!(session.renew(&fixture.authority()).is_err());
    assert_eq!(
        session
            .cleanup_until(Instant::now() + Duration::from_secs(1))
            .status,
        CleanupStatus::Restored
    );
    assert_eq!(
        session.durable_cleanup().unwrap().kind(),
        CleanupKind::Released
    );
    assert!(fixture.latest().released.is_some());
}

#[test]
fn rejected_live_owner_recovery_revokes_session_and_has_no_durable_proof() {
    let fixture = Fixture::new();
    let fence = ExecutionFence::new();
    let mut session = Session::new(fixture.target(), fixture.identity.clone(), fence.clone());
    assert_eq!(
        session.initialize_recovery(
            fixture.program.clone(),
            fixture.context.clone(),
            fixture.auth(),
            fixture.journal()
        ),
        Err(BrokerError::InvalidState)
    );
    assert!(fence.is_revoked());
    assert!(session.broker.is_none());
    assert!(session.durable_cleanup().is_none());
}

use crate::{
    broker::{DurableTarget, Exchange, TargetError, TargetState},
    durable_model::*,
    model::Scalar,
};
use std::sync::{
    Arc,
    atomic::{AtomicUsize, Ordering},
};

struct GrantSpy {
    calls: Arc<AtomicUsize>,
    late: Option<Instant>,
}
macro_rules! unavailable {
    ($($name:ident($($arg:ident:$kind:ty),*)->$output:ty);* $(;)?) => {
        $(fn $name(&mut self,$($arg:$kind),*)->Result<$output,TargetError> {
            self.calls.fetch_add(1,Ordering::SeqCst);
            Err(TargetError::Unavailable)
        })*
    };
}
impl Target for GrantSpy {
    fn durable(&mut self) -> Option<&mut dyn DurableTarget> {
        Some(self)
    }
    unavailable! {
        state(_expected:&TargetIdentity)->TargetState;
        read(_expected:&TargetIdentity,_binding:&str)->Scalar;
        compare_exchange(_expected:&TargetIdentity,_binding:&str,_old:&Scalar,_new:&Scalar)->Exchange;
    }
}
impl DurableTarget for GrantSpy {
    fn grant(
        &mut self,
        _expected: &TargetIdentity,
        intent: &GrantIntent,
    ) -> Result<GrantReceipt, TargetError> {
        self.calls.fetch_add(1, Ordering::SeqCst);
        let Some(deadline) = self.late else {
            return Err(TargetError::Unavailable);
        };
        std::thread::sleep(
            deadline.saturating_duration_since(Instant::now()) + Duration::from_millis(1),
        );
        Ok(GrantReceipt {
            session_id: intent.payload.binding.session_id.clone(),
            target_instance: intent.payload.binding.target_instance.clone(),
            payload_sha256: intent.payload_sha256.clone(),
            outcome: GrantOutcome::Granted { epoch: 1 },
            originals: vec![Observation {
                binding: "flag".into(),
                generation: 1,
                value: ExactScalar::Bool { value: false },
            }],
        })
    }
    unavailable! {
        reserve(_expected:&TargetIdentity,_session_id:&str,_owner:&ProcessIdentity,_schemas:&[BindingSchema])->GrantIntent;
        resolve_or_cancel_grant(_expected:&TargetIdentity,_intent:&GrantIntent)->GrantReceipt;
        observe(_expected:&TargetIdentity,_session:&SessionBinding,_id:&str)->Observation;
        apply(_expected:&TargetIdentity,_session:&SessionBinding,_intent:&MutationIntent)->MutationReceipt;
        resolve_or_cancel(_expected:&TargetIdentity,_session:&SessionBinding,_intent:&MutationIntent)->MutationReceipt;
        begin_cleanup(_expected:&TargetIdentity,_session:&SessionBinding)->();
        restore(_expected:&TargetIdentity,_session:&SessionBinding,_intent:&MutationIntent)->MutationReceipt;
        inventory(_expected:&TargetIdentity,_session:&SessionBinding)->Inventory;
        handoff(_expected:&TargetIdentity,_session:&SessionBinding,_intent:&HandoffIntent)->HandoffReceipt;
        query_handoff(_expected:&TargetIdentity,_session:&SessionBinding,_intent:&HandoffIntent)->Option<HandoffReceipt>;
        release(_expected:&TargetIdentity,_session:&SessionBinding,_intent:&ReleaseIntent)->ReleaseReceipt;
        query_release(_expected:&TargetIdentity,_session:&SessionBinding,_intent:&ReleaseIntent)->Option<ReleaseReceipt>;
    }
}

#[test]
fn invalid_initial_authority_dispatches_no_grant_or_target_io() {
    for invalid in [
        "release",
        "subject",
        "deployment",
        "expired",
        "future",
        "revision",
        "duplicate-benefit",
        "invalid-benefit",
        "too-many-benefits",
        "duration",
    ] {
        let fixture = Fixture::new();
        let mut authority = fixture.authority();
        match invalid {
            "release" => authority.release_id = "f".repeat(32),
            "subject" => authority.subject_id = "f".repeat(32),
            "deployment" => authority.deployment_id = "f".repeat(64),
            "expired" => {
                authority.issued_at = Instant::now() - Duration::from_secs(2);
                authority.valid_until = Instant::now() - Duration::from_secs(1);
            }
            "future" => {
                authority.issued_at = Instant::now() + Duration::from_secs(1);
                authority.valid_until = authority.issued_at + Duration::from_secs(1);
            }
            "revision" => authority.revision = 0,
            "duplicate-benefit" => authority.grants = vec!["free".into(), "free".into()],
            "invalid-benefit" => authority.grants = vec!["not a benefit".into()],
            "too-many-benefits" => {
                authority.grants = (0..129).map(|id| format!("benefit-{id}")).collect()
            }
            "duration" => authority.valid_until = authority.issued_at + Duration::from_secs(61),
            _ => unreachable!(),
        }
        let calls = Arc::new(AtomicUsize::new(0));
        let mut session = Session::new(
            GrantSpy {
                calls: calls.clone(),
                late: None,
            },
            fixture.identity.clone(),
            ExecutionFence::new(),
        );
        let result = session.initialize_durable(
            fixture.program.clone(),
            fixture.context.clone(),
            fixture.auth(),
            fixture.journal(),
            &authority,
        );
        assert_eq!(
            calls.load(Ordering::SeqCst),
            0,
            "invalid {invalid} authority reached target"
        );
        assert_eq!(
            result,
            Err(BrokerError::InvalidAuthority),
            "invalid {invalid}"
        );
        assert!(session.broker.is_some());
        assert!(session.target.is_none());
        assert!(matches!(
            fixture.latest().grant_outcome,
            GrantOutcome::Unknown {}
        ));
    }
}

#[test]
fn grant_receipt_is_settled_when_initial_authority_expires_during_grant() {
    let fixture = Fixture::new();
    let mut authority = fixture.authority();
    authority.valid_until = Instant::now() + Duration::from_millis(100);
    let calls = Arc::new(AtomicUsize::new(0));
    let mut session = Session::new(
        GrantSpy {
            calls: calls.clone(),
            late: Some(authority.valid_until),
        },
        fixture.identity.clone(),
        ExecutionFence::new(),
    );
    let result = session.initialize_durable(
        fixture.program.clone(),
        fixture.context.clone(),
        fixture.auth(),
        fixture.journal(),
        &authority,
    );
    assert_eq!(
        calls.load(Ordering::SeqCst),
        1,
        "expired authority dispatched another target operation"
    );
    assert_eq!(result, Err(BrokerError::InvalidAuthority));
    assert!(session.broker.is_some());
    let persisted = fixture.latest();
    assert!(matches!(
        persisted.grant_outcome,
        GrantOutcome::Granted { .. }
    ));
    assert!(persisted.pending.is_none());
    assert!(session.durable_cleanup().is_none());
}
