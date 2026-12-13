//! Private bounded worker. No environment credentials, target I/O or public socket.
use serde::Deserialize;
use serde_json::{Value, json};
use std::io::{self, BufRead, Write};
use tweakloom_trainer_host::{
    engine::Engine,
    model::{Action, BindingValue, Program},
};

const FRAME_LIMIT: usize = 256 * 1024;
const REPLY_LIMIT: usize = 32 * 1024;
const COMMAND_LIMIT: u64 = 10_000;
const MAX_REQUEST: u64 = (1_u64 << 53) - 1;

#[derive(Deserialize)]
#[serde(tag = "op", rename_all = "snake_case", deny_unknown_fields)]
enum Request {
    Init {
        request_id: u64,
        program: Program,
    },
    Requirements {
        request_id: u64,
        action: Action,
        grants: Vec<String>,
    },
    Execute {
        request_id: u64,
        action: Action,
        snapshot: Vec<BindingValue>,
        grants: Vec<String>,
    },
}

impl Request {
    fn id(&self) -> u64 {
        match self {
            Self::Init { request_id, .. }
            | Self::Requirements { request_id, .. }
            | Self::Execute { request_id, .. } => *request_id,
        }
    }
}

// fill_buf bounds allocation before decoding or looking for a final newline.
fn frame<R: BufRead>(input: &mut R) -> io::Result<Option<Vec<u8>>> {
    let mut value = Vec::new();
    loop {
        let available = input.fill_buf()?;
        if available.is_empty() {
            return if value.is_empty() {
                Ok(None)
            } else {
                Err(io::ErrorKind::InvalidData.into())
            };
        }
        let newline = available.iter().position(|byte| *byte == b'\n');
        let count = newline.map_or(available.len(), |index| index + 1);
        if value.len().saturating_add(count) > FRAME_LIMIT {
            return Err(io::ErrorKind::InvalidData.into());
        }
        value.extend_from_slice(&available[..count]);
        input.consume(count);
        if newline.is_some() {
            value.pop();
            return Ok(Some(value));
        }
    }
}

fn send<W: Write>(output: &mut W, reply: Value) -> io::Result<()> {
    let encoded = serde_json::to_vec(&reply)?;
    if encoded.len() + 1 > REPLY_LIMIT {
        return Err(io::ErrorKind::InvalidData.into());
    }
    output.write_all(&encoded)?;
    output.write_all(b"\n")?;
    output.flush()
}

fn error(id: Option<u64>, code: &str) -> Value {
    json!({"request_id":id,"status":"error","code":code})
}

fn run<R: BufRead, W: Write>(input: &mut R, output: &mut W) -> io::Result<i32> {
    let mut engine = None;
    let mut previous = 0;
    let mut count = 0;
    loop {
        let bytes = match frame(input) {
            Ok(Some(bytes)) => bytes,
            Ok(None) => return Ok(0),
            Err(_) => {
                send(output, error(None, "invalid_frame"))?;
                return Ok(2);
            }
        };
        let request: Request = match serde_json::from_slice(&bytes) {
            Ok(request) => request,
            Err(_) => {
                send(output, error(None, "invalid_frame"))?;
                return Ok(2);
            }
        };
        let id = request.id();
        let correlation = (id > 0 && id <= MAX_REQUEST).then_some(id);
        count += 1;
        if correlation.is_none()
            || id <= previous
            || count > COMMAND_LIMIT
            || (engine.is_none() && !matches!(request, Request::Init { .. }))
            || (engine.is_some() && matches!(request, Request::Init { .. }))
        {
            send(output, error(correlation, "invalid_request"))?;
            return Ok(2);
        }
        previous = id;
        let reply = match request {
            Request::Init { program, .. } => match Engine::new(program) {
                Ok(value) => {
                    engine = Some(value);
                    json!({"request_id":id,"status":"ready"})
                }
                Err(failure) => {
                    send(output, error(Some(id), failure.code()))?;
                    return Ok(2);
                }
            },
            Request::Requirements { action, grants, .. } => {
                let Some(host) = engine.as_ref() else {
                    return Ok(2);
                };
                match host.required_bindings(&action, &grants) {
                    Ok(bindings) => json!({"request_id":id,"status":"ok","bindings":bindings}),
                    Err(failure) => error(Some(id), failure.code()),
                }
            }
            Request::Execute {
                action,
                snapshot,
                grants,
                ..
            } => {
                let Some(host) = engine.as_mut() else {
                    return Ok(2);
                };
                match host.execute(action, snapshot, grants) {
                    Ok(effects) => json!({"request_id":id,"status":"ok","effects":effects}),
                    Err(failure) => error(Some(id), failure.code()),
                }
            }
        };
        send(output, reply)?;
    }
}

fn main() {
    // An unexpected host panic must still fail, without dumping private input
    // or compiler/source paths into the parent's diagnostic channel.
    std::panic::set_hook(Box::new(|_| {}));
    let status = run(&mut io::stdin().lock(), &mut io::stdout().lock()).unwrap_or(2);
    // Intentionally no parser, Lua, path, target or OS diagnostics on stderr.
    if status != 0 {
        std::process::exit(status);
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn framing_bounds_before_accepting_an_incomplete_or_large_line() {
        assert!(frame(&mut io::Cursor::new(b"x")).is_err());
        assert!(frame(&mut io::Cursor::new(vec![b'x'; FRAME_LIMIT + 1])).is_err());
        assert_eq!(
            frame(&mut io::Cursor::new(b"{}\n")).unwrap(),
            Some(b"{}".to_vec())
        );
        assert_eq!(frame(&mut io::Cursor::new(b"")).unwrap(), None);
    }
}
