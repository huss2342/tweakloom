use serde_json::{Value, json};
use sha2::{Digest, Sha256};
use tweakloom_trainer_host::{
    HostError,
    engine::Engine,
    model::{Action, BindingValue, Program, Scalar},
};

fn program(source: &str) -> Program {
    let sha256 = format!("{:x}", Sha256::digest(source.as_bytes()));
    serde_json::from_value(json!({
        "abi":"tweakloom-lua54-v1", "release_id":"a".repeat(32),
        "source_sha256":sha256, "source":source,
        "document":{
            "schema_version":1,
            "controls":[
                {"id":"basic", "label":"Basic", "description":"", "required_benefits":[],
                 "bindings":["enabled"], "value":{"kind":"toggle","default":false}},
                {"id":"speed", "label":"Speed", "description":"", "required_benefits":["premium-tools","advanced-tools"],
                 "bindings":["speed","enabled"], "value":{"kind":"slider","default":1,"min":0,"max":10,"step":0.5}},
                {"id":"message", "label":"Message", "description":"", "required_benefits":["premium-tools"],
                 "bindings":["message"], "value":{"kind":"text","default":"","max_length":256}}
            ],
            "bindings":[
                {"id":"enabled", "value":{"kind":"toggle","default":false}},
                {"id":"speed", "value":{"kind":"number","default":1,"min":0,"max":10,"step":0.5}},
                {"id":"message", "value":{"kind":"text","default":"","max_length":256}}
            ]
        }
    })).unwrap()
}

fn grants() -> Vec<String> {
    vec!["premium-tools".into(), "advanced-tools".into()]
}

fn bindings(values: Value) -> Vec<BindingValue> {
    serde_json::from_value(values).unwrap()
}

fn full_snapshot() -> Vec<BindingValue> {
    bindings(json!([
        {"binding":"speed","value":1},
        {"binding":"enabled","value":false},
        {"binding":"message","value":"previous"}
    ]))
}

fn basic_snapshot() -> Vec<BindingValue> {
    bindings(json!([{"binding":"enabled","value":false}]))
}

fn set(id: &str, value: Scalar) -> Action {
    Action::Set {
        control_id: id.into(),
        value,
    }
}

fn inert() -> &'static str {
    "return { on_set = function() return {} end }"
}

fn started(source: &str) -> Engine {
    let mut engine = Engine::new(program(source)).unwrap();
    assert!(
        engine
            .execute(Action::Start, full_snapshot(), grants())
            .unwrap()
            .is_empty()
    );
    engine
}

#[test]
fn actual_lua_callbacks_receive_exact_typed_snapshot_and_return_owned_effects() {
    let mut engine = Engine::new(program(r#"
        return {
          on_start = function(snapshot)
            assert(snapshot.enabled == false and snapshot.speed == 1 and snapshot.message == "previous")
            return {{binding="enabled", value=true}}
          end,
          on_set = function(id, value, snapshot)
            assert(id == "speed" and value == 2.5)
            assert(snapshot.enabled == false and snapshot.speed == 1 and snapshot.message == nil)
            return {{binding="speed",value=value},{binding="enabled",value=true}}
          end,
          on_stop = function(snapshot) assert(next(snapshot) == nil); return {} end
        }
    "#)).unwrap();
    assert_eq!(
        serde_json::to_value(
            engine
                .execute(Action::Start, full_snapshot(), grants())
                .unwrap()
        )
        .unwrap(),
        json!([{"binding":"enabled","value":true}])
    );
    let snapshot =
        bindings(json!([{"binding":"speed","value":1},{"binding":"enabled","value":false}]));
    assert_eq!(
        serde_json::to_value(
            engine
                .execute(set("speed", Scalar::Number(2.5)), snapshot, grants())
                .unwrap()
        )
        .unwrap(),
        json!([{"binding":"speed","value":2.5},{"binding":"enabled","value":true}])
    );
    assert!(
        engine
            .execute(Action::Stop, vec![], vec![])
            .unwrap()
            .is_empty()
    );
    assert_eq!(
        engine.execute(Action::Stop, vec![], vec![]),
        Err(HostError::InvalidState)
    );
}

#[test]
fn requirements_are_sorted_authorized_and_do_not_advance_lifecycle() {
    let mut engine = Engine::new(program(inert())).unwrap();
    assert_eq!(
        engine.required_bindings(&Action::Start, &[]).unwrap(),
        vec!["enabled"]
    );
    assert_eq!(
        engine.required_bindings(&Action::Start, &grants()).unwrap(),
        vec!["enabled", "message", "speed"]
    );
    assert_eq!(
        engine.required_bindings(&Action::Stop, &[]),
        Err(HostError::InvalidState)
    );
    assert_eq!(
        engine.required_bindings(&set("basic", Scalar::Bool(true)), &[]),
        Err(HostError::InvalidState)
    );
    engine
        .execute(Action::Start, basic_snapshot(), vec![])
        .unwrap();
    assert_eq!(
        engine.required_bindings(&Action::Start, &[]),
        Err(HostError::InvalidState)
    );
    assert_eq!(
        engine.required_bindings(
            &set("speed", Scalar::Number(2.0)),
            &["premium-tools".into()]
        ),
        Err(HostError::AccessDenied)
    );
    assert_eq!(
        engine
            .required_bindings(&set("speed", Scalar::Number(2.0)), &grants())
            .unwrap(),
        vec!["enabled", "speed"]
    );
    assert!(
        engine
            .required_bindings(&Action::Stop, &[])
            .unwrap()
            .is_empty()
    );
}

#[test]
fn denied_or_malformed_requests_do_not_invoke_lua_or_poison_healthy_engine() {
    let mut engine = started(
        "local calls=0; return {on_set=function(_,value) calls=calls+1; assert(calls==1); return {{binding='enabled',value=value}} end}",
    );
    assert_eq!(
        engine.execute(set("speed", Scalar::Number(2.0)), vec![], vec![]),
        Err(HostError::AccessDenied)
    );
    assert_eq!(
        engine.execute(set("missing", Scalar::Bool(true)), vec![], grants()),
        Err(HostError::InvalidControl)
    );
    assert_eq!(
        engine.execute(set("basic", Scalar::Number(1.0)), basic_snapshot(), vec![]),
        Err(HostError::InvalidControl)
    );
    assert_eq!(
        engine.execute(set("basic", Scalar::Bool(true)), vec![], vec![]),
        Err(HostError::InvalidState)
    );
    assert!(
        engine
            .execute(set("basic", Scalar::Bool(true)), basic_snapshot(), vec![])
            .is_ok()
    );
}

#[test]
fn snapshots_require_exact_capabilities_and_binding_value_types() {
    let cases = vec![
        vec![],
        bindings(json!([{"binding":"enabled","value":false},{"binding":"enabled","value":false}])),
        bindings(json!([{"binding":"enabled","value":false},{"binding":"speed","value":1}])),
        bindings(json!([{"binding":"unknown","value":false}])),
        bindings(json!([{"binding":"enabled","value":"false"}])),
    ];
    for snapshot in cases {
        let mut engine = Engine::new(program(inert())).unwrap();
        assert_eq!(
            engine.execute(Action::Start, snapshot, vec![]),
            Err(HostError::InvalidState)
        );
        assert!(
            engine
                .execute(Action::Start, basic_snapshot(), vec![])
                .is_ok()
        );
    }
    let mut engine = started(inert());
    for value in [
        Scalar::Number(f64::NAN),
        Scalar::Number(f64::INFINITY),
        Scalar::Number(2.25),
        Scalar::String("2".into()),
    ] {
        assert_eq!(
            engine.execute(set("speed", value), full_snapshot(), grants()),
            Err(HostError::InvalidControl)
        );
    }
}

#[test]
fn grant_inputs_are_bounded_unique_canonical_and_unknown_valid_benefits_are_ignored() {
    let engine = Engine::new(program(inert())).unwrap();
    for values in [
        vec!["bad grant".into()],
        vec!["premium-tools".into(), "premium-tools".into()],
        (0..129).map(|i| format!("benefit-{i}")).collect(),
    ] {
        assert_eq!(
            engine.required_bindings(&Action::Start, &values),
            Err(HostError::InvalidState)
        );
    }
    assert_eq!(
        engine
            .required_bindings(&Action::Start, &["future-tier-benefit".into()])
            .unwrap(),
        vec!["enabled"]
    );
}

#[test]
fn start_may_have_no_authorized_capabilities_and_stop_remains_empty() {
    let mut p = program(
        "return {on_set=function() return {} end,on_start=function(s) assert(next(s)==nil); return {} end}",
    );
    for control in &mut p.document.controls {
        control.required_benefits = vec!["not-granted".into()];
    }
    let mut engine = Engine::new(p).unwrap();
    assert!(
        engine
            .required_bindings(&Action::Start, &[])
            .unwrap()
            .is_empty()
    );
    assert!(
        engine
            .execute(Action::Start, vec![], vec![])
            .unwrap()
            .is_empty()
    );
    assert!(
        engine
            .execute(Action::Stop, vec![], vec![])
            .unwrap()
            .is_empty()
    );
    assert_eq!(
        engine.required_bindings(&Action::Start, &grants()),
        Err(HostError::InvalidState)
    );
}

#[test]
fn stop_cannot_write_even_previously_authorized_bindings() {
    let mut engine = started(
        "return {on_set=function() return {} end,on_stop=function() return {{binding='enabled',value=false}} end}",
    );
    assert_eq!(
        engine.execute(Action::Stop, vec![], grants()),
        Err(HostError::ScriptFailed)
    );
    assert_eq!(
        engine.execute(Action::Stop, vec![], vec![]),
        Err(HostError::InvalidState)
    );
}

#[test]
fn script_and_return_errors_poison_without_leaking_diagnostics_or_partial_effects() {
    for expression in [
        "error('private-script-data')",
        "return nil",
        "return {}, {}",
        "return true",
        "return 'table'",
        "return {[2]={binding='enabled',value=true}}",
        "return {[1]={binding='enabled',value=true},extra=true}",
        "return {{binding='enabled',value=true,extra='private'}}",
        "return {{binding='enabled'}}",
        "return {{binding='enabled',value=true},{binding='enabled',value=false}}",
        "return {{binding='speed',value=2}}",
        "return {{binding='unknown',value=true}}",
        "return {{binding='enabled',value=1}}",
        "return {{binding=1,value=true}}",
        "return {{binding='enabled',value=function()end}}",
        "return {{binding='enabled',value=0/0}}",
    ] {
        let source = format!("return {{on_set=function() {expression} end}}");
        let mut engine = started(&source);
        let error = engine
            .execute(set("basic", Scalar::Bool(true)), basic_snapshot(), vec![])
            .unwrap_err();
        assert_eq!(error, HostError::ScriptFailed, "{expression}");
        assert_eq!(error.to_string(), "script_failed");
        assert_eq!(
            engine.required_bindings(&Action::Stop, &[]),
            Err(HostError::InvalidState)
        );
        assert_eq!(
            engine.execute(Action::Stop, vec![], vec![]),
            Err(HostError::InvalidState)
        );
    }
}

#[test]
fn callback_contract_has_exact_keys_functions_and_one_return_value() {
    for source in [
        "return {}",
        "return {on_set=true}",
        "return {on_set=function()return{}end,other=true}",
        "return {on_set=function()return{}end,on_start=false}",
        "return {},{}",
        "return function()end",
        "return {on_set=function()return{}end,on_stop=1}",
        "private invalid syntax",
    ] {
        assert!(
            matches!(Engine::new(program(source)), Err(HostError::ScriptFailed)),
            "{source}"
        );
    }
}

#[test]
fn all_ambient_io_loaders_metatable_mutators_and_protected_calls_are_absent() {
    let source = r#"
      local forbidden={'io','os','package','debug','coroutine','load','loadfile','dofile','require',
        'print','warn','collectgarbage','pcall','xpcall','setmetatable','getmetatable'}
      for _,name in ipairs(forbidden) do assert(_G[name]==nil) end
      assert(string.dump==nil)
      assert(type(table)=='table' and type(string)=='table' and type(math)=='table' and type(utf8)=='table')
      return {on_set=function() return {} end}
    "#;
    assert!(Engine::new(program(source)).is_ok());
}

#[test]
fn each_engine_has_independent_globals_and_callback_state() {
    let source = "assert(private_counter==nil); private_counter=0; return {on_set=function() private_counter=private_counter+1; assert(private_counter==1); return {} end}";
    let mut a = started(source);
    let mut b = started(source);
    assert!(
        a.execute(set("basic", Scalar::Bool(true)), basic_snapshot(), vec![])
            .is_ok()
    );
    assert!(
        b.execute(set("basic", Scalar::Bool(true)), basic_snapshot(), vec![])
            .is_ok()
    );
}

#[test]
fn source_is_hash_validated_before_lua_and_never_accepts_binary_chunks() {
    let mut p = program("error('must-not-execute')");
    p.source_sha256 = "0".repeat(64);
    assert!(matches!(Engine::new(p), Err(HostError::InvalidProgram)));
    for source in ["\u{1b}Lua\u{0}", "return {on_set=function()return{}end}\0"] {
        assert!(matches!(
            Engine::new(program(source)),
            Err(HostError::ScriptFailed)
        ));
    }
}

#[test]
fn infinite_source_and_callback_exhaust_budget_and_callback_poison_is_terminal() {
    assert!(matches!(
        Engine::new(program("while true do end")),
        Err(HostError::BudgetExceeded)
    ));
    let mut engine = started("return {on_set=function() while true do end end}");
    assert_eq!(
        engine.execute(set("basic", Scalar::Bool(true)), basic_snapshot(), vec![]),
        Err(HostError::BudgetExceeded)
    );
    assert_eq!(
        engine.execute(Action::Stop, vec![], vec![]),
        Err(HostError::InvalidState)
    );
}

#[test]
fn allocations_are_capped_during_source_and_callback() {
    assert!(matches!(
        Engine::new(program(
            "local x=string.rep('x',32*1024*1024); return {on_set=function()return{}end}"
        )),
        Err(HostError::BudgetExceeded)
    ));
    let mut engine =
        started("return {on_set=function() local x=string.rep('x',32*1024*1024); return {} end}");
    assert_eq!(
        engine.execute(set("basic", Scalar::Bool(true)), basic_snapshot(), vec![]),
        Err(HostError::BudgetExceeded)
    );
    assert_eq!(
        engine.execute(Action::Stop, vec![], vec![]),
        Err(HostError::InvalidState)
    );
}

#[test]
fn too_many_effects_is_a_fatal_budget_error_before_any_effects_escape() {
    let mut engine = started(
        "return {on_set=function() local r={}; for i=1,65 do r[i]={binding='enabled',value=true} end; return r end}",
    );
    assert_eq!(
        engine.execute(set("basic", Scalar::Bool(true)), basic_snapshot(), vec![]),
        Err(HostError::BudgetExceeded)
    );
    assert_eq!(
        engine.execute(Action::Stop, vec![], vec![]),
        Err(HostError::InvalidState)
    );
}

#[test]
fn numeric_strings_are_not_coerced_and_binding_grids_are_enforced() {
    for value in ["'2'", "2.25", "math.huge", "0/0", "true"] {
        let source = format!(
            "return {{on_set=function() return {{{{binding='speed',value={value}}}}} end}}"
        );
        let mut engine = started(&source);
        let snapshot =
            bindings(json!([{"binding":"speed","value":1},{"binding":"enabled","value":false}]));
        assert_eq!(
            engine.execute(set("speed", Scalar::Number(2.0)), snapshot, grants()),
            Err(HostError::ScriptFailed)
        );
    }
}

fn text_effect_fixture(target_bytes: usize) -> (Program, Vec<BindingValue>) {
    let ids: Vec<String> = (0..24).map(|index| format!("text-{index}")).collect();
    let mut effects: Vec<Value> = ids
        .iter()
        .map(|id| json!({"binding":id,"value":"🧪".repeat(256)}))
        .collect();
    let total = serde_json::to_vec(&effects).unwrap().len();
    let removed = total - target_bytes;
    let mut last = "🧪".repeat(256 - removed.div_ceil(4));
    last.push_str(&"x".repeat((4 - removed % 4) % 4));
    effects[23]["value"] = json!(last);
    assert_eq!(serde_json::to_vec(&effects).unwrap().len(), target_bytes);
    let records = effects
        .iter()
        .map(|effect| {
            format!(
                "{{binding='{}',value='{}'}}",
                effect["binding"].as_str().unwrap(),
                effect["value"].as_str().unwrap()
            )
        })
        .collect::<Vec<_>>()
        .join(",");
    let mut p = program(&format!(
        "return {{on_set=function() return {{{records}}} end}}"
    ));
    p.document.controls = serde_json::from_value(json!([{
        "id":"text-control","label":"Text control","description":"","required_benefits":[],
        "bindings":ids,"value":{"kind":"toggle","default":false}
    }]))
    .unwrap();
    p.document.bindings = serde_json::from_value(json!(
        ids.iter()
            .map(|id| json!({
                "id":id,"value":{"kind":"text","default":"","max_length":256}
            }))
            .collect::<Vec<_>>()
    ))
    .unwrap();
    let snapshot = bindings(json!(
        ids.iter()
            .map(|id| json!({"binding":id,"value":""}))
            .collect::<Vec<_>>()
    ));
    (p, snapshot)
}

#[test]
fn serialized_effect_bytes_accept_exact_limit_and_poison_at_one_byte_over() {
    for target in [24 * 1024, 24 * 1024 + 1] {
        let (p, snapshot) = text_effect_fixture(target);
        let mut engine = Engine::new(p).unwrap();
        engine
            .execute(Action::Start, snapshot.clone(), vec![])
            .unwrap();
        let result = engine.execute(set("text-control", Scalar::Bool(true)), snapshot, vec![]);
        if target == 24 * 1024 {
            assert_eq!(serde_json::to_vec(&result.unwrap()).unwrap().len(), target);
            assert!(engine.execute(Action::Stop, vec![], vec![]).is_ok());
        } else {
            assert_eq!(result, Err(HostError::BudgetExceeded));
            assert_eq!(
                engine.execute(Action::Stop, vec![], vec![]),
                Err(HostError::InvalidState)
            );
        }
    }
}

#[test]
fn malformed_stop_does_not_advance_state_and_stop_needs_no_expired_grants() {
    let mut engine = started(
        "return {on_set=function() return {} end,on_stop=function(snapshot) assert(next(snapshot)==nil); return {} end}",
    );
    assert_eq!(
        engine.execute(Action::Stop, basic_snapshot(), vec![]),
        Err(HostError::InvalidState)
    );
    assert!(
        engine
            .execute(Action::Stop, vec![], vec![])
            .unwrap()
            .is_empty()
    );
    assert_eq!(
        engine.required_bindings(&set("basic", Scalar::Bool(true)), &[]),
        Err(HostError::InvalidState)
    );
}

#[test]
fn returned_bytes_do_not_escape_utf8_or_plain_text_validation() {
    for expression in [
        "string.char(255)",
        "'private\\nvalue'",
        "string.rep('x',257)",
    ] {
        let source = format!(
            "return {{on_set=function() return {{{{binding='message',value={expression}}}}} end}}"
        );
        let mut engine = started(&source);
        let snapshot = bindings(json!([{"binding":"message","value":""}]));
        assert_eq!(
            engine.execute(
                set("message", Scalar::String("valid".into())),
                snapshot,
                grants()
            ),
            Err(HostError::ScriptFailed)
        );
    }
}

#[test]
fn callback_state_cannot_change_previously_returned_rust_values() {
    let mut engine = started(
        "local record={binding='enabled',value=true}; return {on_set=function() local previous=record.value; record.value=not previous; return {{binding='enabled',value=previous}} end}",
    );
    let first = engine
        .execute(set("basic", Scalar::Bool(true)), basic_snapshot(), vec![])
        .unwrap();
    let second = engine
        .execute(set("basic", Scalar::Bool(true)), basic_snapshot(), vec![])
        .unwrap();
    assert_eq!(first[0].value, Scalar::Bool(true));
    assert_eq!(second[0].value, Scalar::Bool(false));
    assert_eq!(first[0].value, Scalar::Bool(true));
    assert_eq!(format!("{engine:?}"), "Engine { .. }");
}
