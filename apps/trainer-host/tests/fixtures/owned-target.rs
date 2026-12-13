//! Feature-gated cooperative fictional target. Never discovers or accesses another process.
use std::{
    collections::BTreeMap,
    io::{self, BufRead, BufReader, Read, Write},
    time::{SystemTime, UNIX_EPOCH},
};

use serde::{Deserialize, Serialize};
use serde_json::{Value, json};
use sha2::{Digest, Sha256};

const FRAME: usize = 8192;
const COMMANDS: u64 = 4096;

#[derive(Clone, Eq, PartialEq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
struct Identity {
    process_id: u32,
    instance_id: String,
    game_id: String,
    game_build: String,
    mode: String,
    adapter_id: String,
}

#[derive(Clone, Eq, PartialEq, Serialize, Deserialize)]
#[serde(tag = "kind", rename_all = "snake_case", deny_unknown_fields)]
enum Scalar {
    Number { bits: String },
    Bool { value: bool },
    String { value: String },
}

impl Scalar {
    fn number(value: f64) -> Self {
        Self::Number {
            bits: format!("{:016x}", value.to_bits()),
        }
    }

    fn valid(&self) -> bool {
        match self {
            Self::Number { bits } => {
                bits.len() == 16
                    && bits
                        .bytes()
                        .all(|byte| byte.is_ascii_digit() || (b'a'..=b'f').contains(&byte))
                    && u64::from_str_radix(bits, 16).is_ok_and(|value| {
                        let number = f64::from_bits(value);
                        number.is_finite() && number.abs() <= 1e6
                    })
            }
            Self::Bool { .. } => true,
            Self::String { value } => {
                value.chars().count() <= 256 && !value.chars().any(char::is_control)
            }
        }
    }
}

#[derive(Clone, Copy, Deserialize)]
#[serde(rename_all = "snake_case")]
enum Fault {
    WriteThenError,
    BeforeWrite,
    ReadError,
    WriteThenReadError,
    ChangeIdentity,
}

#[derive(Deserialize)]
#[serde(tag = "op", rename_all = "snake_case", deny_unknown_fields)]
enum Request {
    State {
        request_id: u64,
        expected: Identity,
    },
    Read {
        request_id: u64,
        expected: Identity,
        binding: String,
    },
    Cas {
        request_id: u64,
        expected: Identity,
        binding: String,
        old: Scalar,
        new: Scalar,
    },
    Inspect {
        request_id: u64,
    },
    External {
        request_id: u64,
        binding: String,
        value: Scalar,
    },
    Fault {
        request_id: u64,
        binding: String,
        kind: Fault,
    },
    Mode {
        request_id: u64,
        mode: String,
    },
    Exit {
        request_id: u64,
    },
}

impl Request {
    fn id(&self) -> u64 {
        match self {
            Self::State { request_id, .. }
            | Self::Read { request_id, .. }
            | Self::Cas { request_id, .. }
            | Self::Inspect { request_id }
            | Self::External { request_id, .. }
            | Self::Fault { request_id, .. }
            | Self::Mode { request_id, .. }
            | Self::Exit { request_id } => *request_id,
        }
    }
}

struct Target {
    identity: Identity,
    values: BTreeMap<String, Scalar>,
    fault: Option<(String, Fault)>,
    writes: u64,
}

impl Target {
    fn apply(&mut self, request: Request) -> Result<Value, ()> {
        let id = request.id();
        let status = |value| json!({"request_id":id,"status":value});
        match request {
            Request::State { expected, .. } => Ok(status(if expected == self.identity {
                "bound"
            } else {
                "changed"
            })),
            Request::Read {
                expected, binding, ..
            } => {
                if expected != self.identity {
                    return Ok(status("unavailable"));
                }
                if matches!(&self.fault, Some((name, Fault::ReadError)) if name == &binding) {
                    self.fault = None;
                    return Ok(status("unavailable"));
                }
                let value = self.values.get(&binding).ok_or(())?;
                Ok(json!({"request_id":id,"status":"ok","value":value}))
            }
            Request::Cas {
                expected,
                binding,
                old,
                new,
                ..
            } => {
                if !old.valid() || !new.valid() {
                    return Err(());
                }
                let fault = if self
                    .fault
                    .as_ref()
                    .is_some_and(|(name, _)| name == &binding)
                {
                    self.fault.take().map(|(_, fault)| fault)
                } else {
                    None
                };
                if matches!(fault, Some(Fault::ChangeIdentity)) {
                    self.identity.mode = "unreviewed-mode".into();
                }
                // Full held identity is checked inside every read/CAS, not just state().
                if expected != self.identity || matches!(fault, Some(Fault::BeforeWrite)) {
                    return Ok(status("unavailable"));
                }
                let current = self.values.get(&binding).ok_or(())?;
                if current != &old {
                    return Ok(status("conflict"));
                }
                self.values.insert(binding.clone(), new);
                self.writes += 1;
                if matches!(fault, Some(Fault::WriteThenReadError)) {
                    self.fault = Some((binding, Fault::ReadError));
                }
                Ok(status(if matches!(fault, Some(Fault::WriteThenError)) {
                    "unavailable"
                } else {
                    "applied"
                }))
            }
            Request::Inspect { .. } => {
                Ok(json!({"request_id":id,"status":"ok","values":self.values,"writes":self.writes}))
            }
            Request::External { binding, value, .. } => {
                if !value.valid() || !self.values.contains_key(&binding) {
                    return Err(());
                }
                self.values.insert(binding, value);
                Ok(status("ok"))
            }
            Request::Fault { binding, kind, .. } => {
                if !self.values.contains_key(&binding) {
                    return Err(());
                }
                self.fault = Some((binding, kind));
                Ok(status("ok"))
            }
            Request::Mode { mode, .. } => {
                if mode.is_empty()
                    || mode.len() > 64
                    || !mode
                        .bytes()
                        .all(|byte| byte.is_ascii_lowercase() || byte == b'-')
                {
                    return Err(());
                }
                self.identity.mode = mode;
                Ok(status("ok"))
            }
            Request::Exit { .. } => Ok(status("closing")),
        }
    }
}

fn frame(reader: &mut impl BufRead) -> Result<Option<Vec<u8>>, ()> {
    let mut bytes = Vec::new();
    Read::by_ref(reader)
        .take((FRAME + 1) as u64)
        .read_until(b'\n', &mut bytes)
        .map_err(|_| ())?;
    if bytes.is_empty() {
        return Ok(None);
    }
    if bytes.len() > FRAME || bytes.pop() != Some(b'\n') {
        return Err(());
    }
    Ok(Some(bytes))
}

fn emit(output: &mut impl Write, value: &Value) -> Result<(), ()> {
    let mut bytes = serde_json::to_vec(value).map_err(|_| ())?;
    bytes.push(b'\n');
    if bytes.len() > FRAME {
        return Err(());
    }
    output
        .write_all(&bytes)
        .and_then(|()| output.flush())
        .map_err(|_| ())
}

fn run() -> Result<(), ()> {
    let nonce = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map_err(|_| ())?
        .as_nanos();
    let identity = Identity {
        process_id: std::process::id(),
        instance_id: format!(
            "{:x}",
            Sha256::digest(format!("owned:{}:{nonce}", std::process::id()).as_bytes())
        ),
        game_id: "fixture-broker".into(),
        game_build: "fixture-build-42".into(),
        mode: "single-player-offline".into(),
        adapter_id: "owned-fixture".into(),
    };
    let mut target = Target {
        identity,
        fault: None,
        writes: 0,
        values: BTreeMap::from([
            ("a".into(), Scalar::number(1.0)),
            ("b".into(), Scalar::number(2.0)),
            ("zero".into(), Scalar::number(-0.0)),
            ("enabled".into(), Scalar::Bool { value: false }),
            (
                "note".into(),
                Scalar::String {
                    value: "original".into(),
                },
            ),
        ]),
    };
    let mut input = BufReader::new(io::stdin().lock());
    let mut output = io::stdout().lock();
    emit(
        &mut output,
        &json!({"request_id":0,"status":"ready","identity":target.identity}),
    )?;
    let mut previous = 0;
    while let Some(bytes) = frame(&mut input)? {
        let request: Request = serde_json::from_slice(&bytes).map_err(|_| ())?;
        let id = request.id();
        if id <= previous || id > COMMANDS {
            return Err(());
        }
        previous = id;
        let closing = matches!(request, Request::Exit { .. });
        emit(&mut output, &target.apply(request)?)?;
        if closing {
            break;
        }
    }
    Ok(())
}

fn main() {
    if run().is_err() {
        std::process::exit(2);
    }
}
