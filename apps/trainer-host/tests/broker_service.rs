use std::{
    cell::RefCell,
    collections::{BTreeMap, VecDeque},
    io::{self, BufRead, Read, Write},
    rc::Rc,
    time::Duration,
};

use serde_json::{Value, json};
use sha2::{Digest, Sha256};
use tweakloom_trainer_host::{
    broker::{Exchange, Target, TargetError, TargetIdentity, TargetState},
    broker_service::serve,
    model::Scalar,
};

const SESSION: &str = "0123456789abcdef0123456789abcdef";
fn identity() -> TargetIdentity {
    TargetIdentity {
        process_id: 42,
        instance_id: "d".repeat(64),
        game_id: "fictional-game".into(),
        game_build: "fixture-42".into(),
        mode: "offline".into(),
        adapter_id: "owned-fixture".into(),
    }
}
fn program() -> Value {
    let source = "return {on_set=function() return {} end}";
    json!({"abi":"tweakloom-lua54-v1","release_id":"a".repeat(32),"source_sha256":format!("{:x}",Sha256::digest(source)),"source":source,
        "document":{"schema_version":1,"controls":[
            {"id":"basic","label":"Basic","description":"","required_benefits":[],"bindings":["enabled"],"value":{"kind":"toggle","default":false}},
            {"id":"speed","label":"Speed","description":"","required_benefits":["pro"],"bindings":["speed"],"value":{"kind":"number","default":0,"min":0,"max":10,"step":0.5}}
        ],"bindings":[{"id":"enabled","value":{"kind":"toggle","default":false}},{"id":"speed","value":{"kind":"number","default":0,"min":0,"max":10,"step":0.5}}]}})
}
fn init(id: u64) -> Value {
    json!({"op":"init","request_id":id,"session_id":SESSION,"program":program(),"context":{"game_id":"fictional-game","game_build":"fixture-42","permitted_modes":["offline"],"subject_id":"b".repeat(32),"deployment_id":"c".repeat(64)}})
}
fn challenge(id: u64) -> Value {
    json!({"op":"challenge","request_id":id})
}
fn auth(challenge: u64, grants: &[&str]) -> Value {
    json!({"challenge_id":challenge,"release_id":"a".repeat(32),"subject_id":"b".repeat(32),"deployment_id":"c".repeat(64),"revision":1,"grants":grants,"valid_for_ms":60000})
}
fn token(serial: u64) -> String {
    let mut hash = Sha256::new();
    hash.update(SESSION.as_bytes());
    hash.update(serial.to_be_bytes());
    format!("{:x}", hash.finalize())
}
fn prepare(id: u64, challenge: u64) -> Value {
    json!({"op":"prepare","request_id":id,"action":{"kind":"start"},"authority":auth(challenge,&[])})
}
fn commit(id: u64, challenge: u64, serial: u64) -> Value {
    json!({"op":"commit","request_id":id,"ticket_id":token(serial),"effects":[{"binding":"enabled","value":true}],"authority":auth(challenge,&[])})
}
fn restore(id: u64) -> Value {
    json!({"op":"restore","request_id":id})
}
fn shutdown(id: u64) -> Value {
    json!({"op":"shutdown","request_id":id})
}
fn bytes(values: &[Value]) -> Vec<u8> {
    values
        .iter()
        .flat_map(|value| {
            let mut bytes = serde_json::to_vec(value).unwrap();
            bytes.push(b'\n');
            bytes
        })
        .collect()
}

#[derive(Default)]
struct Memory {
    values: BTreeMap<String, Scalar>,
    writes: Vec<String>,
    changed: bool,
    retired: bool,
    read_failure: bool,
    error_after_write: bool,
}
#[derive(Clone)]
struct Owned(Rc<RefCell<Memory>>);
impl Owned {
    fn new() -> Self {
        Self(Rc::new(RefCell::new(Memory {
            values: BTreeMap::from([
                ("enabled".into(), Scalar::Bool(false)),
                ("speed".into(), Scalar::Number(-0.0)),
            ]),
            ..Memory::default()
        })))
    }
}
fn same(a: &Scalar, b: &Scalar) -> bool {
    match (a, b) {
        (Scalar::Number(a), Scalar::Number(b)) => a.to_bits() == b.to_bits(),
        _ => a == b,
    }
}
impl Target for Owned {
    fn state(&mut self, expected: &TargetIdentity) -> Result<TargetState, TargetError> {
        let memory = self.0.borrow();
        Ok(if expected != &identity() || memory.changed {
            TargetState::Changed
        } else if memory.retired {
            TargetState::Retired
        } else {
            TargetState::Bound
        })
    }
    fn read(&mut self, expected: &TargetIdentity, binding: &str) -> Result<Scalar, TargetError> {
        if self.state(expected)? != TargetState::Bound || self.0.borrow().read_failure {
            return Err(TargetError::Unavailable);
        }
        self.0
            .borrow()
            .values
            .get(binding)
            .cloned()
            .ok_or(TargetError::Unavailable)
    }
    fn compare_exchange(
        &mut self,
        expected: &TargetIdentity,
        binding: &str,
        old: &Scalar,
        new: &Scalar,
    ) -> Result<Exchange, TargetError> {
        if self.state(expected)? != TargetState::Bound {
            return Err(TargetError::Unavailable);
        }
        let mut memory = self.0.borrow_mut();
        if !memory
            .values
            .get(binding)
            .is_some_and(|value| same(value, old))
        {
            return Ok(Exchange::Conflict);
        }
        memory.values.insert(binding.into(), new.clone());
        memory.writes.push(binding.into());
        if std::mem::take(&mut memory.error_after_write) {
            Err(TargetError::Unavailable)
        } else {
            Ok(Exchange::Applied)
        }
    }
}
fn run(input: Vec<u8>, target: &Owned) -> (i32, Vec<Value>, Vec<u8>) {
    let mut output = vec![];
    let result = serve(
        target.clone(),
        identity(),
        &mut io::Cursor::new(input),
        &mut output,
    )
    .unwrap();
    let replies = output
        .split(|byte| *byte == b'\n')
        .filter(|line| !line.is_empty())
        .map(|line| serde_json::from_slice(line).unwrap())
        .collect();
    (result, replies, output)
}

#[test]
fn initialization_reports_only_held_identity_and_requires_explicit_restoration_before_shutdown() {
    let target = Owned::new();
    let (status, replies, _) = run(
        bytes(&[init(1), shutdown(2), restore(3), shutdown(4)]),
        &target,
    );
    assert_eq!(status, 0);
    assert_eq!(replies[0]["status"], "ready");
    assert_eq!(
        replies[0]["identity"],
        json!({"process_id":42,"instance_id":"d".repeat(64),"game_id":"fictional-game","game_build":"fixture-42","mode":"offline","adapter_id":"owned-fixture"})
    );
    assert_eq!(replies[1]["code"], "invalid_state");
    assert_eq!(
        replies[2]["cleanup"],
        json!({"status":"restored","remaining":0,"restored":0,"conflicts":0})
    );
    assert_eq!(replies[3], json!({"request_id":4,"status":"ok"}));
    assert!(target.0.borrow().writes.is_empty());
}

#[test]
fn foreign_and_stale_wire_tokens_never_displace_the_real_pending_ticket() {
    let target = Owned::new();
    let mut foreign = commit(5, 4, 1);
    foreign["ticket_id"] = json!("f".repeat(64));
    let mut second = prepare(10, 9);
    second["action"] = json!({"kind":"set","control_id":"basic","value":false});
    let mut correct = commit(14, 13, 2);
    correct["effects"][0]["value"] = json!(false);
    let (status, replies, _) = run(
        bytes(&[
            init(1),
            challenge(2),
            prepare(3, 2),
            challenge(4),
            foreign,
            challenge(6),
            commit(7, 6, 1),
            challenge(9),
            second,
            challenge(11),
            commit(12, 11, 1),
            challenge(13),
            correct,
            restore(15),
            shutdown(16),
        ]),
        &target,
    );
    assert_eq!(status, 0);
    assert_eq!(replies[2]["ticket_id"], token(1));
    assert_eq!(replies[4]["code"], "invalid_state");
    assert_eq!(replies[6]["status"], "ok");
    assert_eq!(replies[10]["code"], "invalid_state");
    assert_eq!(replies[12]["status"], "ok");
    assert_eq!(target.0.borrow().writes, vec!["enabled", "enabled"]);
    assert_eq!(target.0.borrow().values["enabled"], Scalar::Bool(false));
}

#[test]
fn challenge_replacement_and_replay_cannot_reset_or_reuse_authority() {
    let target = Owned::new();
    let (status, replies, _) = run(
        bytes(&[
            init(1),
            challenge(2),
            challenge(3),
            prepare(4, 2),
            prepare(5, 3),
            commit(6, 3, 1),
            challenge(7),
            commit(8, 7, 1),
            restore(9),
            shutdown(10),
        ]),
        &target,
    );
    assert_eq!(status, 0);
    assert_eq!(replies[3]["code"], "invalid_authority");
    assert_eq!(replies[4]["status"], "ok");
    assert_eq!(replies[5]["code"], "invalid_authority");
    assert_eq!(replies[7]["status"], "ok");
    assert_eq!(target.0.borrow().values["enabled"], Scalar::Bool(false));
}

#[test]
fn malformed_fractional_integer_unknown_duplicate_and_correlation_fields_terminate_privately() {
    let base = prepare(3, 2).to_string();
    let cases = vec![
        base.replace("\"revision\":1", "\"revision\":1.0"),
        base.replace("\"revision\":1", "\"revision\":1e0"),
        base.replace("\"valid_for_ms\":60000", "\"valid_for_ms\":1.0"),
        base.replace("\"valid_for_ms\":60000", "\"valid_for_ms\":1e0"),
        base.replace("\"revision\":1", "\"revision\":9007199254740992"),
        base.replace("\"valid_for_ms\":60000", "\"valid_for_ms\":60001"),
        base.replace("\"revision\":1", "\"revision\":1,\"revi\\u0073ion\":1"),
        base.replace("\"kind\":\"start\"", "\"kind\":\"start\",\"private\":true"),
        "{\"op\":\"challenge\",\"request_id\":2,\"private\":\"do-not-leak\"}".into(),
        "{\"op\":\"challenge\",\"request_id\":1}".into(),
    ];
    for malformed in cases {
        let target = Owned::new();
        let mut input = bytes(&[init(1), challenge(2)]);
        input.extend_from_slice(malformed.as_bytes());
        input.push(b'\n');
        let (status, replies, output) = run(input, &target);
        assert_eq!(status, 2);
        assert_eq!(replies.last().unwrap()["status"], "error");
        assert!(!String::from_utf8(output).unwrap().contains("private"));
        assert!(target.0.borrow().writes.is_empty());
    }
}

#[test]
fn invalid_frames_and_eof_always_attempt_independent_cleanup() {
    for ending in [
        vec![0xff, b'\n'],
        b"private unterminated".to_vec(),
        vec![b' '; 256 * 1024 + 1],
        b"{\"private\":true}\n".to_vec(),
    ] {
        let target = Owned::new();
        let mut input = bytes(&[
            init(1),
            challenge(2),
            prepare(3, 2),
            challenge(4),
            commit(5, 4, 1),
        ]);
        input.extend(ending);
        let (status, replies, output) = run(input, &target);
        assert_eq!(status, 2);
        assert_eq!(replies.last().unwrap()["status"], "error");
        assert_eq!(target.0.borrow().values["enabled"], Scalar::Bool(false));
        assert_eq!(target.0.borrow().writes.len(), 2);
        assert!(!String::from_utf8(output).unwrap().contains("private"));
    }
    let target = Owned::new();
    assert_eq!(
        run(
            bytes(&[
                init(1),
                challenge(2),
                prepare(3, 2),
                challenge(4),
                commit(5, 4, 1)
            ]),
            &target
        )
        .0,
        0
    );
    assert_eq!(target.0.borrow().values["enabled"], Scalar::Bool(false));
}

#[test]
fn domain_errors_keep_the_journal_and_process_alive_for_restoration() {
    let target = Owned::new();
    target.0.borrow_mut().error_after_write = true;
    let (status, replies, _) = run(
        bytes(&[
            init(1),
            challenge(2),
            prepare(3, 2),
            challenge(4),
            commit(5, 4, 1),
            restore(6),
            shutdown(7),
        ]),
        &target,
    );
    assert_eq!(status, 0);
    assert_eq!(replies[4]["code"], "target_unavailable");
    assert_eq!(replies[5]["cleanup"]["restored"], 1);
    assert_eq!(target.0.borrow().values["enabled"], Scalar::Bool(false));
}

#[test]
fn commit_rechecks_current_grants_and_restore_disables_future_effects() {
    let target = Owned::new();
    let mut prepared = prepare(3, 2);
    prepared["authority"] = auth(2, &["pro"]);
    let mut committed = commit(5, 4, 1);
    committed["effects"] = json!([{"binding":"speed","value":1.0}]);
    committed["authority"]["revision"] = json!(2);
    let (status, replies, _) = run(
        bytes(&[
            init(1),
            challenge(2),
            prepared,
            challenge(4),
            committed,
            restore(6),
            challenge(7),
            prepare(8, 7),
            shutdown(9),
        ]),
        &target,
    );
    assert_eq!(status, 0);
    assert_eq!(replies[4]["code"], "access_denied");
    assert_eq!(replies[7]["code"], "invalid_state");
    assert!(target.0.borrow().writes.is_empty());
}

struct Scripted {
    chunks: VecDeque<(Duration, Vec<u8>)>,
    offset: usize,
    delayed: bool,
}
impl Scripted {
    fn new(chunks: Vec<(Duration, Vec<u8>)>) -> Self {
        Self {
            chunks: chunks.into(),
            offset: 0,
            delayed: false,
        }
    }
}
impl BufRead for Scripted {
    fn fill_buf(&mut self) -> io::Result<&[u8]> {
        let Some((delay, bytes)) = self.chunks.front() else {
            return Ok(&[]);
        };
        if !self.delayed {
            std::thread::sleep(*delay);
            self.delayed = true;
        }
        Ok(&bytes[self.offset..])
    }
    fn consume(&mut self, amount: usize) {
        self.offset += amount;
        if self
            .chunks
            .front()
            .is_some_and(|(_, bytes)| self.offset == bytes.len())
        {
            self.chunks.pop_front();
            self.offset = 0;
            self.delayed = false;
        }
    }
}
impl Read for Scripted {
    fn read(&mut self, output: &mut [u8]) -> io::Result<usize> {
        let available = self.fill_buf()?;
        let count = available.len().min(output.len());
        output[..count].copy_from_slice(&available[..count]);
        self.consume(count);
        Ok(count)
    }
}

#[test]
fn a_delayed_authority_uses_challenge_time_not_receipt_time() {
    let target = Owned::new();
    let mut prepared = prepare(3, 2);
    prepared["authority"]["valid_for_ms"] = json!(1);
    let mut input = Scripted::new(vec![
        (Duration::ZERO, bytes(&[init(1), challenge(2)])),
        (
            Duration::from_millis(15),
            bytes(&[prepared, restore(4), shutdown(5)]),
        ),
    ]);
    let mut output = vec![];
    assert_eq!(
        serve(target.clone(), identity(), &mut input, &mut output).unwrap(),
        0
    );
    let replies: Vec<Value> = output
        .split(|byte| *byte == b'\n')
        .filter(|line| !line.is_empty())
        .map(|line| serde_json::from_slice(line).unwrap())
        .collect();
    assert_eq!(replies[2]["code"], "invalid_authority");
    assert!(target.0.borrow().writes.is_empty());
}

#[test]
fn maximum_valid_snapshot_exceeds_lua_frame_limit_and_retains_negative_zero() {
    let target = Owned::new();
    let mut initialized = init(1);
    let bindings:Vec<Value>=(0..128).map(|index|json!({"id":format!("b-{index:03}-{}","x".repeat(56)),"value":{"kind":"text","default":"","max_length":256}})).collect();
    let controls:Vec<Value>=bindings.chunks(64).enumerate().map(|(index,chunk)|json!({"id":format!("c-{index}"),"label":"Text","description":"","required_benefits":[],"bindings":chunk.iter().map(|binding|binding["id"].as_str().unwrap()).collect::<Vec<_>>(),"value":{"kind":"toggle","default":false}})).collect();
    target.0.borrow_mut().values = bindings
        .iter()
        .map(|binding| {
            (
                binding["id"].as_str().unwrap().into(),
                Scalar::String("🦀".repeat(256)),
            )
        })
        .collect();
    initialized["program"]["document"] =
        json!({"schema_version":1,"controls":controls,"bindings":bindings});
    let (status, replies, output) = run(
        bytes(&[
            initialized,
            challenge(2),
            prepare(3, 2),
            restore(4),
            shutdown(5),
        ]),
        &target,
    );
    assert_eq!(status, 0);
    assert_eq!(replies[2]["snapshot"].as_array().unwrap().len(), 128);
    let size = output.split(|byte| *byte == b'\n').nth(2).unwrap().len() + 1;
    assert!(size > 128 * 1024);
    assert!(size <= 192 * 1024);
    let mut prepared = prepare(3, 2);
    prepared["authority"] = auth(2, &["pro"]);
    let (_, _, output) = run(
        bytes(&[init(1), challenge(2), prepared, restore(4), shutdown(5)]),
        &Owned::new(),
    );
    assert!(String::from_utf8(output).unwrap().contains("-0.0"));
}

#[test]
fn failed_initialization_is_consumed_but_allows_empty_restoration_and_shutdown() {
    let target = Owned::new();
    let mut initialized = init(1);
    initialized["context"]["game_build"] = json!("different-build");
    let (status, replies, _) = run(bytes(&[initialized, restore(2), shutdown(3)]), &target);
    assert_eq!(status, 0);
    assert_eq!(replies[0]["code"], "invalid_context");
    assert_eq!(replies[1]["cleanup"]["remaining"], 0);
    let (status, _, _) = run(bytes(&[challenge(1)]), &Owned::new());
    assert_eq!(status, 2);
    let (status, _, _) = run(bytes(&[init(1), init(2)]), &Owned::new());
    assert_eq!(status, 2);
}

struct WatchingWriter {
    output: Vec<u8>,
    offset: usize,
    target: Owned,
    change_on: Option<u64>,
    recover_on: Option<u64>,
    fail_on: Option<u64>,
}
impl WatchingWriter {
    fn new(target: &Owned) -> Self {
        Self {
            output: vec![],
            offset: 0,
            target: target.clone(),
            change_on: None,
            recover_on: None,
            fail_on: None,
        }
    }
    fn replies(&self) -> Vec<Value> {
        self.output
            .split(|byte| *byte == b'\n')
            .filter(|line| !line.is_empty())
            .map(|line| serde_json::from_slice(line).unwrap())
            .collect()
    }
}
impl Write for WatchingWriter {
    fn write(&mut self, bytes: &[u8]) -> io::Result<usize> {
        self.output.extend_from_slice(bytes);
        Ok(bytes.len())
    }
    fn flush(&mut self) -> io::Result<()> {
        let reply: Value = serde_json::from_slice(&self.output[self.offset..]).unwrap();
        self.offset = self.output.len();
        let id = reply["request_id"].as_u64();
        if id == self.change_on && id.is_some() {
            self.target.0.borrow_mut().changed = true;
        }
        if id == self.recover_on && id.is_some() {
            self.target.0.borrow_mut().changed = false;
        }
        if id == self.fail_on && id.is_some() {
            return Err(io::Error::other("private output failure"));
        }
        Ok(())
    }
}

#[test]
fn incomplete_restoration_blocks_shutdown_and_can_be_retried_in_the_same_process() {
    let target = Owned::new();
    let mut output = WatchingWriter::new(&target);
    output.change_on = Some(5);
    output.recover_on = Some(7);
    let input = bytes(&[
        init(1),
        challenge(2),
        prepare(3, 2),
        challenge(4),
        commit(5, 4, 1),
        restore(6),
        shutdown(7),
        restore(8),
        shutdown(9),
    ]);
    let status = serve(
        target.clone(),
        identity(),
        &mut io::Cursor::new(input),
        &mut output,
    )
    .unwrap();
    assert_eq!(status, 0);
    let replies = output.replies();
    assert_eq!(
        replies[5]["cleanup"],
        json!({"status":"incomplete","remaining":1,"restored":0,"conflicts":0})
    );
    assert_eq!(replies[6]["code"], "invalid_state");
    assert_eq!(
        replies[7]["cleanup"],
        json!({"status":"restored","remaining":0,"restored":1,"conflicts":0})
    );
    assert_eq!(target.0.borrow().values["enabled"], Scalar::Bool(false));
}

#[test]
fn eof_with_unresolved_obligations_reports_exit_three_without_a_false_cleanup_reply() {
    let target = Owned::new();
    let mut output = WatchingWriter::new(&target);
    output.change_on = Some(5);
    let input = bytes(&[
        init(1),
        challenge(2),
        prepare(3, 2),
        challenge(4),
        commit(5, 4, 1),
    ]);
    assert_eq!(
        serve(
            target.clone(),
            identity(),
            &mut io::Cursor::new(input),
            &mut output
        )
        .unwrap(),
        3
    );
    assert_eq!(output.replies().len(), 5);
    assert_eq!(target.0.borrow().values["enabled"], Scalar::Bool(true));
    assert_eq!(target.0.borrow().writes.len(), 1);
}

#[test]
fn an_output_io_error_still_restores_writes_before_returning_the_io_failure() {
    let target = Owned::new();
    let mut output = WatchingWriter::new(&target);
    output.fail_on = Some(5);
    let input = bytes(&[
        init(1),
        challenge(2),
        prepare(3, 2),
        challenge(4),
        commit(5, 4, 1),
    ]);
    let failure = serve(
        target.clone(),
        identity(),
        &mut io::Cursor::new(input),
        &mut output,
    )
    .unwrap_err();
    assert_eq!(failure.kind(), io::ErrorKind::Other);
    assert_eq!(target.0.borrow().values["enabled"], Scalar::Bool(false));
    assert_eq!(target.0.borrow().writes.len(), 2);
    assert!(
        !String::from_utf8(output.output)
            .unwrap()
            .contains("private")
    );
}

#[test]
fn command_request_id_and_input_frame_limits_are_exact() {
    let target = Owned::new();
    let mut exact = serde_json::to_vec(&init(1)).unwrap();
    exact.resize(256 * 1024 - 1, b' ');
    exact.push(b'\n');
    assert_eq!(run(exact, &target).0, 0);
    for request_id in [0_u64, 9007199254740992] {
        let mut request = challenge(2);
        request["request_id"] = json!(request_id);
        let (status, replies, _) = run(bytes(&[init(1), request]), &Owned::new());
        assert_eq!(status, 2);
        assert_eq!(replies[1]["request_id"], Value::Null);
        assert_eq!(replies[1]["code"], "invalid_request");
    }
    let (status, replies, _) = run(
        bytes(&[init(1), challenge(9007199254740991)]),
        &Owned::new(),
    );
    assert_eq!(status, 0);
    assert_eq!(replies[1]["challenge_id"], 9007199254740991_u64);
    let mut requests = vec![init(1)];
    requests.extend((2..=10001).map(challenge));
    let (status, replies, _) = run(bytes(&requests), &Owned::new());
    assert_eq!(status, 2);
    assert_eq!(replies.len(), 10001);
    assert_eq!(replies.last().unwrap()["code"], "invalid_request");
}

#[test]
fn service_never_executes_or_echoes_the_program_source_or_accepts_a_wire_target_selector() {
    let source = "private source that is deliberately not Lua";
    let mut initialized = init(1);
    initialized["program"]["source"] = json!(source);
    initialized["program"]["source_sha256"] = json!(format!("{:x}", Sha256::digest(source)));
    let (status, replies, output) = run(
        bytes(&[initialized.clone(), restore(2), shutdown(3)]),
        &Owned::new(),
    );
    assert_eq!(status, 0);
    assert_eq!(replies[0]["status"], "ready");
    assert!(!String::from_utf8(output).unwrap().contains(source));
    initialized["identity"] = json!({"process_id":9999});
    let (status, replies, _) = run(bytes(&[initialized]), &Owned::new());
    assert_eq!(status, 2);
    assert_eq!(replies[0]["code"], "invalid_frame");
}
