use serde_json::{Value, json};
use sha2::{Digest, Sha256};
use tweakloom_trainer_host::{HostError, model::*};

#[test]
fn wire_scalar_decimals_preserve_f64_bits() {
    // Upstream serde_json regression vectors, all within the host value bounds.
    for expected in [
        51.248178375505404_f64,
        -93.31137037688033,
        -36.573994842753436,
        52.314008204106244,
        97.45365320034685,
    ] {
        let json = serde_json::to_string(&expected).unwrap();
        let decoded: Scalar = serde_json::from_str(&json).unwrap();
        let Scalar::Number(actual) = decoded else {
            panic!("expected typed numeric scalar")
        };
        assert_eq!(
            actual.to_bits(),
            expected.to_bits(),
            "wire decimal changed: {json}"
        );
    }
}

fn program_json() -> Value {
    let source = "return { on_set = function() return {} end }";
    json!({
        "abi": "tweakloom-lua54-v1",
        "release_id": "0123456789abcdef0123456789abcdef",
        "source_sha256": format!("{:x}", Sha256::digest(source.as_bytes())),
        "source": source,
        "document": {
            "schema_version": 1,
            "controls": [{
                "id": "speed-control", "label": "Movement", "description": "",
                "required_benefits": ["premium-tools"], "bindings": ["speed-value"],
                "value": {"kind": "number", "default": 1.0, "min": 0.0, "max": 10.0, "step": 0.5}
            }],
            "bindings": [{"id": "speed-value", "value": {"kind": "number", "default": 1.0, "min": 0.0, "max": 10.0, "step": 0.5}}]
        }
    })
}

fn program(value: Value) -> Program {
    serde_json::from_value(value).expect("owned typed fixture")
}

fn rejected(value: Value) {
    if let Ok(value) = serde_json::from_value::<Program>(value) {
        assert_eq!(value.validate(), Err(HostError::InvalidProgram));
    }
}

#[test]
fn valid_program_round_trips_and_value_defaults_are_typed() {
    let fixture = program_json();
    let value = program(fixture.clone());
    assert_eq!(value.validate(), Ok(()));
    assert_eq!(serde_json::to_value(&value).unwrap(), fixture);
    assert_eq!(
        value.document.controls[0].value.default_value(),
        Scalar::Number(1.0)
    );
    assert!(
        value.document.controls[0]
            .value
            .accepts(&Scalar::Number(2.5))
    );
    assert!(
        !value.document.controls[0]
            .value
            .accepts(&Scalar::String("2.5".into()))
    );
}

#[test]
fn every_struct_rejects_unknown_fields_and_no_defaults_are_inferred() {
    for path in [
        "",
        "/document",
        "/document/controls/0",
        "/document/bindings/0",
        "/document/controls/0/value",
    ] {
        let mut value = program_json();
        let target = if path.is_empty() {
            &mut value
        } else {
            value.pointer_mut(path).unwrap()
        };
        target
            .as_object_mut()
            .unwrap()
            .insert("unknown".into(), json!(true));
        assert!(serde_json::from_value::<Program>(value).is_err());
    }
    for path in ["abi", "release_id", "source_sha256", "source", "document"] {
        let mut value = program_json();
        value.as_object_mut().unwrap().remove(path);
        assert!(serde_json::from_value::<Program>(value).is_err());
    }
    for key in [
        "id",
        "label",
        "description",
        "required_benefits",
        "bindings",
        "value",
    ] {
        let mut value = program_json();
        value["document"]["controls"][0]
            .as_object_mut()
            .unwrap()
            .remove(key);
        assert!(serde_json::from_value::<Program>(value).is_err());
    }
}

#[test]
fn duplicate_fields_are_rejected_even_when_equal() {
    let original = serde_json::to_string(&program_json()).unwrap();
    for (needle, replacement) in [
        (
            "\"abi\":\"tweakloom-lua54-v1\"",
            "\"abi\":\"tweakloom-lua54-v1\",\"abi\":\"tweakloom-lua54-v1\"",
        ),
        (
            "\"schema_version\":1",
            "\"schema_version\":1,\"schema_version\":1",
        ),
        (
            "\"id\":\"speed-control\"",
            "\"id\":\"speed-control\",\"id\":\"speed-control\"",
        ),
        (
            "\"kind\":\"number\"",
            "\"kind\":\"number\",\"kind\":\"number\"",
        ),
    ] {
        let changed = original.replacen(needle, replacement, 1);
        assert_ne!(changed, original);
        assert!(serde_json::from_str::<Program>(&changed).is_err());
    }
    assert!(
        serde_json::from_str::<ValueSpec>(r#"{"kind":"toggle","default":true,"default":true}"#)
            .is_err()
    );
    assert!(
        serde_json::from_str::<Choice>(r#"{"value":"one","label":"One","label":"One"}"#).is_err()
    );
}

#[test]
fn schema_release_abi_and_source_hash_are_bound_without_running_source() {
    for (field, invalid) in [
        ("abi", json!("tweakloom-lua54-v2")),
        ("abi", json!("")),
        ("release_id", json!("01234567-89ab-cdef-0123-456789abcdef")),
        ("release_id", json!("ABCDEF0123456789ABCDEF0123456789")),
        ("source_sha256", json!("a".repeat(64))),
        ("source_sha256", json!("A".repeat(64))),
        ("source", json!("")),
        ("source", json!("x".repeat(65537))),
    ] {
        let mut value = program_json();
        value[field] = invalid;
        rejected(value);
    }
    for schema in [json!(0), json!(2), json!(true), json!(1.0), json!("1")] {
        let mut value = program_json();
        value["document"]["schema_version"] = schema;
        rejected(value);
    }
    for source in ["this is not Lua syntax", "\0", "\u{1b}Lua"] {
        let mut value = program_json();
        value["source"] = json!(source);
        value["source_sha256"] = json!(format!("{:x}", Sha256::digest(source.as_bytes())));
        assert_eq!(
            program(value).validate(),
            Ok(()),
            "Lua text parsing belongs to engine"
        );
    }
}

#[test]
fn source_bounds_count_utf8_bytes_and_not_characters() {
    for (source, valid) in [
        ("x".repeat(65536), true),
        ("é".repeat(32768), true),
        ("é".repeat(32769), false),
    ] {
        let mut value = program_json();
        value["source_sha256"] = json!(format!("{:x}", Sha256::digest(source.as_bytes())));
        value["source"] = json!(source);
        assert_eq!(program(value).validate().is_ok(), valid);
    }
}

#[test]
fn ids_references_and_separate_namespaces_are_strict() {
    for id in [
        "",
        "Upper",
        "-leading",
        "trailing-",
        "two--parts",
        "with space",
        "é",
        &"x".repeat(65),
    ] {
        let mut value = program_json();
        value["document"]["controls"][0]["id"] = json!(id);
        rejected(value);
    }
    for id in ["1", "a", "a-1", &"x".repeat(64)] {
        let mut value = program_json();
        value["document"]["controls"][0]["id"] = json!(id);
        assert_eq!(program(value).validate(), Ok(()));
    }
    let mut value = program_json();
    value["document"]["controls"][0]["id"] = json!("speed-value");
    assert_eq!(
        program(value).validate(),
        Ok(()),
        "Control and binding namespaces are separate"
    );
    for field in ["controls", "bindings"] {
        let mut value = program_json();
        let duplicate = value["document"][field][0].clone();
        value["document"][field]
            .as_array_mut()
            .unwrap()
            .push(duplicate);
        rejected(value);
    }
    for refs in [
        json!(["missing"]),
        json!(["speed-value", "speed-value"]),
        json!(["Bad"]),
    ] {
        let mut value = program_json();
        value["document"]["controls"][0]["bindings"] = refs;
        rejected(value);
    }
    for benefits in [json!(["premium-tools", "premium-tools"]), json!(["Bad"])] {
        let mut value = program_json();
        value["document"]["controls"][0]["required_benefits"] = benefits;
        rejected(value);
    }
}

#[test]
fn cardinality_limits_do_not_invent_membership_or_binding_requirements() {
    let mut value = program_json();
    value["document"]["controls"][0]["bindings"] = json!([]);
    value["document"]["controls"][0]["required_benefits"] = json!([]);
    value["document"]["bindings"] = json!([]);
    assert_eq!(program(value).validate(), Ok(()));
    for (field, count) in [("controls", 0), ("controls", 129), ("bindings", 129)] {
        let mut value = program_json();
        if field == "bindings" {
            value["document"]["controls"][0]["bindings"] = json!([]);
        }
        let original = value["document"][field][0].clone();
        value["document"][field] = Value::Array(
            (0..count)
                .map(|index| {
                    let mut item = original.clone();
                    item["id"] = json!(format!("item-{index}"));
                    item
                })
                .collect(),
        );
        rejected(value);
    }
    for (field, count) in [("required_benefits", 17), ("bindings", 65)] {
        let mut value = program_json();
        if field == "bindings" {
            value["document"]["bindings"] = json!((0..count)
                .map(|index| json!({"id":format!("item-{index}"),"value":{"kind":"toggle","default":false}}))
                .collect::<Vec<_>>());
        }
        value["document"]["controls"][0][field] = json!(
            (0..count)
                .map(|index| format!("item-{index}"))
                .collect::<Vec<_>>()
        );
        rejected(value);
    }
}

#[test]
fn labels_and_descriptions_count_unicode_scalars_and_are_plain_trimmed() {
    for (field, text) in [
        ("label", "".into()),
        ("label", "🦀".repeat(81)),
        ("description", "é".repeat(241)),
        ("label", " leading".into()),
        ("description", "trailing ".into()),
        ("label", "bad\nline".into()),
        ("description", "bad\u{85}line".into()),
    ] {
        let mut value = program_json();
        value["document"]["controls"][0][field] = json!(text);
        rejected(value);
    }
    let mut value = program_json();
    value["document"]["controls"][0]["label"] = json!("🦀".repeat(80));
    value["document"]["controls"][0]["description"] = json!("é".repeat(240));
    assert_eq!(program(value).validate(), Ok(()));
}

#[test]
fn numeric_values_are_finite_typed_in_range_and_on_min_anchored_grid() {
    for kind in ["number", "slider"] {
        let spec: ValueSpec = serde_json::from_value(
            json!({"kind":kind,"default":0.3,"min":0.1,"max":0.9,"step":0.2}),
        )
        .unwrap();
        assert!(spec.accepts(&Scalar::Number(0.3)));
        assert!(spec.accepts(&Scalar::Number(0.1)));
        assert!(spec.accepts(&Scalar::Number(0.9)));
        for bad in [
            Scalar::Number(0.2),
            Scalar::Number(1.1),
            Scalar::Number(f64::NAN),
            Scalar::Number(f64::INFINITY),
            Scalar::Bool(true),
            Scalar::String("0.3".into()),
        ] {
            assert!(!spec.accepts(&bad));
        }
    }
    let spec = ValueSpec::Number {
        default: 0.3,
        min: 0.0,
        max: 1.0,
        step: 0.1,
    };
    assert!(spec.accepts(&Scalar::Number(0.30000000005)));
    assert!(!spec.accepts(&Scalar::Number(0.3000000002)));
    let spec = ValueSpec::Slider {
        default: -999999.5,
        min: -1000000.0,
        max: 1000000.0,
        step: 0.5,
    };
    assert!(spec.accepts(&Scalar::Number(1000000.0)));
}

#[test]
fn invalid_numeric_specifications_fail_program_validation_and_accept_nothing() {
    for (default, min, max, step) in [
        (0.0, 1.0, 0.0, 1.0),
        (0.0, -1000000.1, 1.0, 1.0),
        (0.0, 0.0, 1000000.1, 1.0),
        (0.0, 0.0, 1.0, 0.0),
        (0.0, 0.0, 1.0, 0.0000009),
        (0.0, 0.0, 1.0, 2000000.1),
        (0.3, 0.0, 1.0, 0.2),
        (2.0, 0.0, 1.0, 0.1),
        (f64::NAN, 0.0, 1.0, 1.0),
        (0.0, f64::NEG_INFINITY, 1.0, 1.0),
        (0.0, 0.0, 1.0, f64::NAN),
    ] {
        let spec = ValueSpec::Number {
            default,
            min,
            max,
            step,
        };
        assert!(!spec.accepts(&Scalar::Number(0.0)));
        let mut value = program(program_json());
        value.document.controls[0].value = spec;
        assert_eq!(value.validate(), Err(HostError::InvalidProgram));
    }
}

#[test]
fn select_text_and_toggle_have_no_value_coercion() {
    let toggle = ValueSpec::Toggle { default: false };
    assert_eq!(toggle.default_value(), Scalar::Bool(false));
    assert!(toggle.accepts(&Scalar::Bool(true)));
    assert!(!toggle.accepts(&Scalar::Number(1.0)));
    let select = ValueSpec::Select {
        default: "one".into(),
        options: vec![Choice {
            value: "one".into(),
            label: "One".into(),
        }],
    };
    assert_eq!(select.default_value(), Scalar::String("one".into()));
    assert!(select.accepts(&Scalar::String("one".into())));
    assert!(!select.accepts(&Scalar::String("One".into())));
    assert!(!select.accepts(&Scalar::Bool(true)));
    let text = ValueSpec::Text {
        default: "".into(),
        max_length: 2,
    };
    assert!(text.accepts(&Scalar::String("".into())));
    assert!(text.accepts(&Scalar::String(" 🦀".into())));
    assert!(text.accepts(&Scalar::String("🦀 ".into())));
    assert!(!text.accepts(&Scalar::String("🦀🦀🦀".into())));
    assert!(!text.accepts(&Scalar::String("x\0".into())));
    assert!(!text.accepts(&Scalar::String("x\u{7f}".into())));
    assert!(!text.accepts(&Scalar::Number(1.0)));
    let text = ValueSpec::Text {
        default: "🦀".repeat(256),
        max_length: 256,
    };
    assert!(text.accepts(&Scalar::String("🦀".repeat(256))));
    assert!(!text.accepts(&Scalar::String("🦀".repeat(257))));
}

#[test]
fn inclusive_cardinality_and_choice_limits_accept_valid_complete_definitions() {
    let mut value = program(program_json());
    value.document.bindings = (0..128)
        .map(|index| Binding {
            id: format!("b{index}"),
            value: ValueSpec::Toggle { default: false },
        })
        .collect();
    value.document.controls = (0..128)
        .map(|index| Control {
            id: format!("c{index}"),
            label: "X".into(),
            description: String::new(),
            required_benefits: (0..16).map(|index| format!("p{index}")).collect(),
            bindings: (0..64).map(|index| format!("b{index}")).collect(),
            value: ValueSpec::Toggle { default: false },
        })
        .collect();
    assert_eq!(value.validate(), Ok(()));
    let mut options: Vec<Choice> = (0..64)
        .map(|index| Choice {
            value: format!("o{index}"),
            label: format!("Option {index}"),
        })
        .collect();
    let spec = ValueSpec::Select {
        default: "o0".into(),
        options: options.clone(),
    };
    assert!(spec.accepts(&Scalar::String("o63".into())));
    options.push(Choice {
        value: "o64".into(),
        label: "One too many".into(),
    });
    let oversized = ValueSpec::Select {
        default: "o0".into(),
        options,
    };
    assert!(!oversized.accepts(&Scalar::String("o0".into())));
}

#[test]
fn invalid_select_or_text_specs_reject_even_otherwise_matching_values() {
    let specs = [
        ValueSpec::Select {
            default: "one".into(),
            options: vec![],
        },
        ValueSpec::Select {
            default: "missing".into(),
            options: vec![Choice {
                value: "one".into(),
                label: "One".into(),
            }],
        },
        ValueSpec::Select {
            default: "one".into(),
            options: vec![
                Choice {
                    value: "one".into(),
                    label: "One".into()
                };
                2
            ],
        },
        ValueSpec::Select {
            default: "Bad".into(),
            options: vec![Choice {
                value: "Bad".into(),
                label: "One".into(),
            }],
        },
        ValueSpec::Select {
            default: "one".into(),
            options: vec![Choice {
                value: "one".into(),
                label: " Bad".into(),
            }],
        },
        ValueSpec::Text {
            default: "".into(),
            max_length: 0,
        },
        ValueSpec::Text {
            default: "".into(),
            max_length: 257,
        },
        ValueSpec::Text {
            default: "long".into(),
            max_length: 2,
        },
        ValueSpec::Text {
            default: "\n".into(),
            max_length: 2,
        },
    ];
    for spec in specs {
        let mut value = program(program_json());
        value.document.controls[0].value = spec;
        assert_eq!(value.validate(), Err(HostError::InvalidProgram));
    }
}

#[test]
fn serialized_document_and_program_limits_are_enforced_after_typed_validation() {
    let mut value = program(program_json());
    let mut controls = Vec::new();
    for index in 0..128 {
        let mut control = value.document.controls[0].clone();
        control.id = format!("control-{index}");
        control.label = "🦀".repeat(80);
        control.description = "🦀".repeat(240);
        controls.push(control);
    }
    value.document.controls = controls;
    assert!(serde_json::to_vec(&value.document).unwrap().len() > 128 * 1024);
    assert_eq!(value.validate(), Err(HostError::InvalidProgram));
    let mut value = program(program_json());
    value.source = "\0".repeat(65536);
    value.source_sha256 = format!("{:x}", Sha256::digest(value.source.as_bytes()));
    assert!(serde_json::to_vec(&value).unwrap().len() > 240 * 1024);
    assert_eq!(value.validate(), Err(HostError::InvalidProgram));
}

#[test]
fn action_scalar_effect_and_binding_records_have_exact_schemas() {
    assert_eq!(
        serde_json::from_value::<Action>(json!({"kind":"start"})).unwrap(),
        Action::Start
    );
    assert_eq!(
        serde_json::from_value::<Action>(json!({"kind":"stop"})).unwrap(),
        Action::Stop
    );
    assert_eq!(
        serde_json::from_value::<Action>(json!({"kind":"set","control_id":"speed","value":1}))
            .unwrap(),
        Action::Set {
            control_id: "speed".into(),
            value: Scalar::Number(1.0)
        }
    );
    for bad in [
        json!({"kind":"start","value":false}),
        json!({"kind":"set","control_id":"speed"}),
        json!({"kind":"unknown"}),
        json!({"kind":"stop","extra":true}),
    ] {
        assert!(serde_json::from_value::<Action>(bad).is_err());
    }
    for raw in [
        r#"{"kind":"start","kind":"start"}"#,
        r#"{"kind":"set","control_id":"speed","value":1,"value":1}"#,
    ] {
        assert!(serde_json::from_str::<Action>(raw).is_err());
    }
    for bad in [json!(null), json!([]), json!({}), json!([1])] {
        assert!(serde_json::from_value::<Scalar>(bad).is_err());
    }
    assert!(
        serde_json::from_value::<Effect>(json!({"binding":"speed","value":1,"extra":true}))
            .is_err()
    );
    assert!(serde_json::from_value::<BindingValue>(json!({"binding":"speed"})).is_err());
}

#[test]
fn model_debug_is_redacted_and_mutations_are_revalidated() {
    let mut value = program(program_json());
    for debug in [
        format!("{value:?}"),
        format!("{:?}", value.document),
        format!("{:?}", value.document.controls[0]),
        format!("{:?}", value.document.bindings[0]),
        format!("{:?}", value.document.controls[0].value),
        format!("{:?}", Scalar::String("private-value".into())),
        format!(
            "{:?}",
            BindingValue {
                binding: "private-binding".into(),
                value: Scalar::Number(12.0)
            }
        ),
    ] {
        for secret in [
            "return",
            "Movement",
            "premium-tools",
            "speed-value",
            "private-value",
            "private-binding",
        ] {
            assert!(!debug.contains(secret));
        }
    }
    value.source.push_str(" -- mutated");
    assert_eq!(value.validate(), Err(HostError::InvalidProgram));
}
