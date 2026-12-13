//! Private recovery-only composition. A retired original is OS evidence, never
//! an adapter receipt or permission to operate against a replacement process.
use crate::{
    broker::{
        DurableTarget, Exchange, SessionContext, Target, TargetError, TargetIdentity, TargetState,
    },
    durable_model::{
        BindingSchema, GrantIntent, GrantReceipt, HandoffIntent, HandoffReceipt, Inventory,
        MutationIntent, MutationReceipt, Observation, ProcessIdentity, ReleaseIntent,
        ReleaseReceipt, SessionBinding,
    },
    model::{Program, Scalar},
    storage_custody::windows::durable::AuthenticatedCheckpoint,
};

pub(super) struct RecoveryTarget<T> {
    inner: Kind<T>,
}

enum Kind<T> {
    Attached(T),
    Retired(RetiredOriginal),
}

// Its only production constructor is attach(), after the same authenticated
// checkpoint independently proves complete metadata and exact OS retirement.
// It cannot be serialized, caller-built or minted from a failed reconnect.
struct RetiredOriginal {
    identity: TargetIdentity,
}

impl<T: Target> RecoveryTarget<T> {
    pub(super) fn attach<R>(
        program: &Program,
        context: &SessionContext,
        identity: &TargetIdentity,
        authenticated: &AuthenticatedCheckpoint,
        reconnect: &mut Option<R>,
    ) -> Result<Self, &'static str>
    where
        R: FnOnce(
            &Program,
            &SessionContext,
            &TargetIdentity,
            &ProcessIdentity,
        ) -> Result<T, TargetError>,
    {
        let inner = if authenticated
            .original_target_retired(program, context, identity)
            .map_err(|_| "runtime_unavailable")?
        {
            Kind::Retired(RetiredOriginal {
                identity: identity.clone(),
            })
        } else {
            Kind::Attached(
                reconnect.take().ok_or("invalid_state")?(
                    program,
                    context,
                    identity,
                    authenticated.target_birth(),
                )
                .map_err(|_| "target_unavailable")?,
            )
        };
        Ok(Self { inner })
    }
}

impl<T: Target> Target for RecoveryTarget<T> {
    fn durable(&mut self) -> Option<&mut dyn DurableTarget> {
        match &mut self.inner {
            Kind::Attached(target) => target.durable(),
            Kind::Retired(original) => Some(original),
        }
    }
    fn state(&mut self, expected: &TargetIdentity) -> Result<TargetState, TargetError> {
        match &mut self.inner {
            Kind::Attached(target) => target.state(expected),
            Kind::Retired(original) if original.identity == *expected => Ok(TargetState::Retired),
            Kind::Retired(_) => Err(TargetError::Unavailable),
        }
    }
    fn read(&mut self, expected: &TargetIdentity, binding: &str) -> Result<Scalar, TargetError> {
        match &mut self.inner {
            Kind::Attached(target) => target.read(expected, binding),
            Kind::Retired(_) => Err(TargetError::Unavailable),
        }
    }
    fn compare_exchange(
        &mut self,
        expected: &TargetIdentity,
        binding: &str,
        old: &Scalar,
        new: &Scalar,
    ) -> Result<Exchange, TargetError> {
        match &mut self.inner {
            Kind::Attached(target) => target.compare_exchange(expected, binding, old, new),
            Kind::Retired(_) => Err(TargetError::Unavailable),
        }
    }
}

// These methods are unreachable in successful retired-original cleanup: the
// same Broker observes exact Retired state, persists cleanup, and mints its own
// TargetRetired proof. No target operation, birth assertion or receipt exists.
impl DurableTarget for RetiredOriginal {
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

#[cfg(test)]
mod tests {
    use super::*;

    struct NeverAttached;
    impl Target for NeverAttached {
        fn state(&mut self, _: &TargetIdentity) -> Result<TargetState, TargetError> {
            panic!("retired witness cannot call a live adapter")
        }
        fn read(&mut self, _: &TargetIdentity, _: &str) -> Result<Scalar, TargetError> {
            panic!("retired witness cannot call a live adapter")
        }
        fn compare_exchange(
            &mut self,
            _: &TargetIdentity,
            _: &str,
            _: &Scalar,
            _: &Scalar,
        ) -> Result<Exchange, TargetError> {
            panic!("retired witness cannot call a live adapter")
        }
    }

    // Pure private dispatch tests only. This constructor is absent from normal
    // builds and supplies no OS, authenticated-journal or completion evidence.
    fn witness() -> (RecoveryTarget<NeverAttached>, TargetIdentity) {
        let identity = TargetIdentity {
            process_id: 1,
            instance_id: "1".repeat(64),
            game_id: "fictional".into(),
            game_build: "fixture-build".into(),
            mode: "single-player".into(),
            adapter_id: "fixture".into(),
        };
        (
            RecoveryTarget {
                inner: Kind::Retired(RetiredOriginal {
                    identity: identity.clone(),
                }),
            },
            identity,
        )
    }

    #[test]
    fn retired_witness_requires_every_original_identity_field() {
        let (mut target, identity) = witness();
        assert_eq!(target.state(&identity), Ok(TargetState::Retired));
        let mut alternatives = vec![identity.clone(); 6];
        alternatives[0].process_id += 1;
        alternatives[1].instance_id = "2".repeat(64);
        alternatives[2].game_id.push_str("-changed");
        alternatives[3].game_build.push_str("-changed");
        alternatives[4].mode = "changed".into();
        alternatives[5].adapter_id.push_str("-changed");
        for changed in alternatives {
            assert_eq!(target.state(&changed), Err(TargetError::Unavailable));
        }
    }

    #[test]
    fn retired_witness_cannot_read_write_or_reserve_a_new_session() {
        let (mut target, identity) = witness();
        assert!(target.read(&identity, "flag").is_err());
        assert_eq!(
            target.compare_exchange(&identity, "flag", &Scalar::Bool(true), &Scalar::Bool(false)),
            Err(TargetError::Unavailable)
        );
        let durable = target.durable().unwrap();
        assert!(durable.birth(&identity).is_err());
        assert!(
            durable
                .reserve(
                    &identity,
                    "session",
                    &ProcessIdentity { pid: 1, created: 1 },
                    &[]
                )
                .is_err()
        );
    }

    #[test]
    fn retired_witness_never_manufactures_any_target_receipt() {
        use crate::durable_model::{
            ExactScalar, GrantPayload, HandoffPayload, MutationId, MutationPayload, ReleasePayload,
            VersionedValue,
        };
        let (mut target, identity) = witness();
        let binding = SessionBinding {
            session_id: "1".repeat(32),
            target_instance: identity.instance_id.clone(),
            capability: "2".repeat(64),
        };
        let grant = GrantIntent::new(GrantPayload {
            binding: binding.clone(),
            bindings: vec!["flag".into()],
            schemas_sha256: "3".repeat(64),
            owner: ProcessIdentity { pid: 1, created: 1 },
            reservation_nonce: "4".repeat(64),
        })
        .unwrap();
        let mutation = |id| {
            MutationIntent::new(MutationPayload {
                session_id: binding.session_id.clone(),
                target_instance: binding.target_instance.clone(),
                id,
                binding: "flag".into(),
                expected: VersionedValue {
                    generation: 1,
                    value: ExactScalar::from_scalar(&Scalar::Bool(true)).unwrap(),
                },
                desired: ExactScalar::from_scalar(&Scalar::Bool(false)).unwrap(),
            })
            .unwrap()
        };
        let apply = mutation(MutationId::Apply { sequence: 1 });
        let restore = mutation(MutationId::Restore {
            binding: "flag".into(),
            last_owned_apply_seq: 1,
        });
        let handoff = HandoffIntent::new(HandoffPayload {
            session_id: binding.session_id.clone(),
            target_instance: binding.target_instance.clone(),
            sequence: 1,
            from_epoch: 1,
            new_owner: ProcessIdentity { pid: 2, created: 2 },
            nonce: "5".repeat(64),
        })
        .unwrap();
        let release = ReleaseIntent::new(ReleasePayload {
            session_id: binding.session_id.clone(),
            target_instance: binding.target_instance.clone(),
            apply_frontier: 1,
            originals_sha256: "6".repeat(64),
        })
        .unwrap();
        let durable = target.durable().unwrap();
        assert!(durable.grant(&identity, &grant).is_err());
        assert!(durable.resolve_or_cancel_grant(&identity, &grant).is_err());
        assert!(durable.observe(&identity, &binding, "flag").is_err());
        assert!(durable.apply(&identity, &binding, &apply).is_err());
        assert!(
            durable
                .resolve_or_cancel(&identity, &binding, &apply)
                .is_err()
        );
        assert!(durable.begin_cleanup(&identity, &binding).is_err());
        assert!(durable.restore(&identity, &binding, &restore).is_err());
        assert!(durable.inventory(&identity, &binding).is_err());
        assert!(durable.handoff(&identity, &binding, &handoff).is_err());
        assert!(
            durable
                .query_handoff(&identity, &binding, &handoff)
                .is_err()
        );
        assert!(durable.release(&identity, &binding, &release).is_err());
        assert!(
            durable
                .query_release(&identity, &binding, &release)
                .is_err()
        );
    }
}
