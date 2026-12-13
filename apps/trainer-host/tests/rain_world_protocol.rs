#![cfg(windows)]
use tweakloom_trainer_host::durable_model::*;
use tweakloom_trainer_host::rain_world::wire::{Challenge, Reply, decode};

#[test]
fn strict_wire_preserves_u64_and_rejects_ambiguous_json() {
    let value: Challenge = decode(
        br#"{"protocol":1,"nonce":"n","process":{"pid":42,"created":18446744073709551600}}"#,
    )
    .unwrap();
    assert_eq!(value.process.created, u64::MAX - 15);
    for bytes in [
        br#"{"protocol":1,"protocol":1,"nonce":"n","process":{"pid":42,"created":1}}"#.as_slice(),
        br#"{"protocol":1,"nonce":"n","process":{"pid":42,"created":1,"created":1}}"#,
        br#"{"protocol":1,"nonce":"n","process":{"pid":42,"created":1},"extra":0}"#,
        br#"{"protocol":1,"nonce":"n","process":{"pid":42,"created":1.0}}"#,
    ] {
        assert!(decode::<Challenge>(bytes).is_err());
    }
    assert!(
        decode::<serde_json::Value>(
            br#"{"a":{"a":{"a":{"a":{"a":{"a":{"a":{"a":{"a":{"a":{"a":{"a":{"a":0}}}}}}}}}}}}}"#
        )
        .is_err()
    );
    assert!(
        decode::<serde_json::Value>(serde_json::to_string(&"x".repeat(4097)).unwrap().as_bytes())
            .is_err()
    );
    assert!(decode::<Reply>(br#"{"kind":"clean","extra":0}"#).is_err());
    assert!(decode::<serde_json::Value>(&vec![b' '; 65537]).is_err());
    assert!(decode::<serde_json::Value>(b"{} {}").is_err());
    assert!(decode::<serde_json::Value>(b"\"\xff\"").is_err());
}

pub fn golden_vectors() -> serde_json::Value {
    let session = SessionBinding {
        session_id: "a".repeat(32),
        target_instance: "b".repeat(64),
        capability: "c".repeat(64),
    };
    let schemas = ["unlimited-jump", "unlimited-lung"]
        .iter()
        .map(|id| BindingSchema {
            id: (*id).into(),
            value: ExactValueSpec::Toggle { default: false },
        })
        .collect::<Vec<_>>();
    let owner = ProcessIdentity {
        pid: 42,
        created: u64::MAX - 15,
    };
    let grant = GrantIntent::new(GrantPayload {
        binding: session.clone(),
        bindings: schemas.iter().map(|s| s.id.clone()).collect(),
        schemas_sha256: schemas_sha256(&schemas).unwrap(),
        owner: owner.clone(),
        reservation_nonce: "d".repeat(64),
    })
    .unwrap();
    let mutation = MutationIntent::new(MutationPayload {
        session_id: session.session_id.clone(),
        target_instance: session.target_instance.clone(),
        id: MutationId::Apply { sequence: 1 },
        binding: "unlimited-lung".into(),
        expected: VersionedValue {
            generation: u64::MAX - 2,
            value: ExactScalar::Bool { value: false },
        },
        desired: ExactScalar::Bool { value: true },
    })
    .unwrap();
    let restore = MutationIntent::new(MutationPayload {
        session_id: session.session_id.clone(),
        target_instance: session.target_instance.clone(),
        id: MutationId::Restore {
            binding: "unlimited-lung".into(),
            last_owned_apply_seq: 1,
        },
        binding: "unlimited-lung".into(),
        expected: VersionedValue {
            generation: u64::MAX - 1,
            value: ExactScalar::Bool { value: true },
        },
        desired: ExactScalar::Bool { value: false },
    })
    .unwrap();
    let originals = schemas
        .iter()
        .map(|s| Observation {
            binding: s.id.clone(),
            generation: 0,
            value: ExactScalar::Bool { value: false },
        })
        .collect::<Vec<_>>();
    let handoff = HandoffIntent::new(HandoffPayload {
        session_id: session.session_id.clone(),
        target_instance: session.target_instance.clone(),
        sequence: 1,
        from_epoch: 1,
        new_owner: owner,
        nonce: "e".repeat(64),
    })
    .unwrap();
    let release = ReleaseIntent::new(ReleasePayload {
        session_id: session.session_id,
        target_instance: session.target_instance,
        apply_frontier: 1,
        originals_sha256: originals_sha256(&originals).unwrap(),
    })
    .unwrap();
    serde_json::json!({ "grant":serde_json::to_string(&grant).unwrap(), "mutation":serde_json::to_string(&mutation).unwrap(),
        "restore":serde_json::to_string(&restore).unwrap(), "handoff":serde_json::to_string(&handoff).unwrap(), "release":serde_json::to_string(&release).unwrap(),
        "schemas":schemas, "schemas_sha256":schemas_sha256(&schemas).unwrap(), "originals":originals,
        "originals_sha256":originals_sha256(&originals).unwrap() })
}
#[test]
fn canonical_vectors_are_actual_dto_values() {
    let vectors = golden_vectors();
    GrantIntent::parse_json(vectors["grant"].as_str().unwrap().as_bytes()).unwrap();
    MutationIntent::parse_json(vectors["mutation"].as_str().unwrap().as_bytes()).unwrap();
    MutationIntent::parse_json(vectors["restore"].as_str().unwrap().as_bytes()).unwrap();
    if let Some(path) = std::env::var_os("TWEAKLOOM_RAIN_WORLD_GOLDEN_OUTPUT") {
        use std::io::Write;
        let mut file = std::fs::OpenOptions::new()
            .write(true)
            .create_new(true)
            .open(path)
            .unwrap();
        file.write_all(&serde_json::to_vec(&vectors).unwrap())
            .unwrap();
        file.sync_all().unwrap();
    }
}
