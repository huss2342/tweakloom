//! Feature-gated cooperative target process. It owns four values in its own
//! address space and reports their addresses; it never reads or writes another
//! process. The parent of this fixture is the only cross-process actor.
//!
//! For the owner adapter it also reports its own module layout, keeps a
//! two-link pointer chain it can rebuild or drop on request, and holds a
//! marked byte run in read-only image memory that stands in for code bytes.
use std::io::{self, BufRead, BufReader, Write};
use std::sync::atomic::{AtomicI32, AtomicU8, AtomicU32, AtomicU64, Ordering};
use std::time::{Duration, Instant};

const DEADLINE: Duration = Duration::from_secs(120);
const COMMANDS: u64 = 512;
const LINE_LIMIT: usize = 4096;

#[repr(C)]
struct Cells {
    byte: AtomicU8,
    long: AtomicI32,
    float: AtomicU32,
    double: AtomicU64,
}

static CELLS: Cells = Cells {
    byte: AtomicU8::new(0),
    long: AtomicI32::new(7),
    float: AtomicU32::new(1.5f32.to_bits()),
    double: AtomicU64::new(2.25f64.to_bits()),
};

/// Second link of the chain: the parent reads `inner` at offset 0x8.
#[repr(C)]
struct Holder {
    pad: u64,
    inner: AtomicU64,
}

/// The chained object: `health` sits at offset 0x10.
#[repr(C)]
struct Node {
    pad: [u64; 2],
    health: AtomicI32,
}

/// First link: a module static holding the Holder's address, or zero.
static ROOT: AtomicU64 = AtomicU64::new(0);

/// An eight-byte marker, then the bytes an owner patch replaces. Immutable,
/// so it lives in read-only image memory; it is only ever read volatilely.
static PATCH_SITE: [u8; 12] = [
    0xd7, 0x3a, 0x91, 0x5e, 0x0c, 0xb4, 0x62, 0xf8, 0x89, 0x41, 0x10, 0xc3,
];

fn chain() -> Option<&'static Node> {
    let holder = ROOT.load(Ordering::SeqCst) as *const Holder;
    if holder.is_null() {
        return None;
    }
    // Chains are leaked, never freed, so every published address stays valid.
    let node = unsafe { &*holder }.inner.load(Ordering::SeqCst) as *const Node;
    (!node.is_null()).then(|| unsafe { &*node })
}

fn make_chain(health: i32) {
    let node: &'static Node = Box::leak(Box::new(Node {
        pad: [0; 2],
        health: AtomicI32::new(health),
    }));
    let holder: &'static Holder = Box::leak(Box::new(Holder {
        pad: 0,
        inner: AtomicU64::new(node as *const Node as u64),
    }));
    ROOT.store(holder as *const Holder as u64, Ordering::SeqCst);
}

fn patch_bytes() -> Vec<u8> {
    (0..PATCH_SITE.len())
        .map(|index| unsafe {
            std::ptr::read_volatile((&raw const PATCH_SITE).cast::<u8>().add(index))
        })
        .collect()
}

#[cfg(windows)]
fn layout() -> Option<String> {
    unsafe extern "C" {
        static __ImageBase: u8;
    }
    let base = (&raw const __ImageBase) as u64;
    let module = std::env::current_exe()
        .ok()?
        .file_name()?
        .to_str()?
        .to_owned();
    let offset = |address: u64| format!("{:x}", address - base);
    Some(format!(
        r#"{{"status":"ok","module":"{module}","base":"{base:x}","byte":"{}","long":"{}","float":"{}","double":"{}","root":"{}","patch":"{}"}}"#,
        offset(&raw const CELLS.byte as u64),
        offset(&raw const CELLS.long as u64),
        offset(&raw const CELLS.float as u64),
        offset(&raw const CELLS.double as u64),
        offset(&raw const ROOT as u64),
        offset((&raw const PATCH_SITE).cast::<u8>() as u64),
    ))
}

#[cfg(not(windows))]
fn layout() -> Option<String> {
    None
}

fn width(encoding: &str) -> Option<usize> {
    Some(match encoding {
        "byte" => 1,
        "long" | "float" => 4,
        "double" => 8,
        _ => return None,
    })
}

fn cell(name: &str) -> Option<(&'static str, u64)> {
    Some(match name {
        "byte" => ("byte", &raw const CELLS.byte as u64),
        "long" => ("long", &raw const CELLS.long as u64),
        "float" => ("float", &raw const CELLS.float as u64),
        "double" => ("double", &raw const CELLS.double as u64),
        _ => return None,
    })
}

fn load(name: &str) -> Option<Vec<u8>> {
    Some(match name {
        "byte" => CELLS.byte.load(Ordering::SeqCst).to_le_bytes().to_vec(),
        "long" => CELLS.long.load(Ordering::SeqCst).to_le_bytes().to_vec(),
        "float" => CELLS.float.load(Ordering::SeqCst).to_le_bytes().to_vec(),
        "double" => CELLS.double.load(Ordering::SeqCst).to_le_bytes().to_vec(),
        _ => return None,
    })
}

fn store(name: &str, bytes: &[u8]) -> bool {
    match name {
        "byte" if bytes.len() == 1 => CELLS.byte.store(bytes[0], Ordering::SeqCst),
        "long" if bytes.len() == 4 => {
            CELLS.long.store(
                i32::from_le_bytes(bytes.try_into().unwrap()),
                Ordering::SeqCst,
            );
        }
        "float" if bytes.len() == 4 => {
            CELLS.float.store(
                u32::from_le_bytes(bytes.try_into().unwrap()),
                Ordering::SeqCst,
            );
        }
        "double" if bytes.len() == 8 => {
            CELLS.double.store(
                u64::from_le_bytes(bytes.try_into().unwrap()),
                Ordering::SeqCst,
            );
        }
        _ => return false,
    }
    true
}

fn hex(bytes: &[u8]) -> String {
    bytes.iter().map(|byte| format!("{byte:02x}")).collect()
}

fn unhex(value: &str) -> Option<Vec<u8>> {
    if !value.len().is_multiple_of(2) || !value.bytes().all(|byte| byte.is_ascii_hexdigit()) {
        return None;
    }
    value
        .as_bytes()
        .chunks(2)
        .map(|pair| u8::from_str_radix(std::str::from_utf8(pair).ok()?, 16).ok())
        .collect()
}

fn value<'a>(json: &'a serde_json::Value, key: &str) -> Option<&'a str> {
    json.get(key)?.as_str()
}

fn main() -> io::Result<()> {
    let mut input = BufReader::new(io::stdin());
    let mut output = io::stdout();
    let started = Instant::now();
    let mut lines = 0;
    let mut line = String::new();
    loop {
        line.clear();
        if Instant::now() - started > DEADLINE
            || lines >= COMMANDS
            || input.read_line(&mut line)? == 0
        {
            return Ok(());
        }
        lines += 1;
        if line.len() > LINE_LIMIT {
            writeln!(output, r#"{{"status":"error"}}"#)?;
            output.flush()?;
            continue;
        }
        let request: serde_json::Value = match serde_json::from_str(line.trim_end()) {
            Ok(request) => request,
            Err(_) => {
                writeln!(output, r#"{{"status":"error"}}"#)?;
                output.flush()?;
                continue;
            }
        };
        let id = request.get("id").and_then(serde_json::Value::as_u64);
        let reply = match value(&request, "op") {
            Some("hello") => {
                let cells: Vec<String> = ["byte", "long", "float", "double"]
                    .iter()
                    .filter_map(|name| cell(name))
                    .map(|(encoding, address)| {
                        format!(r#"{{"binding":"{encoding}","encoding":"{encoding}","address":"{address:x}"}}"#)
                    })
                    .collect();
                format!(
                    r#"{{"status":"ok","pid":{},"cells":[{}]}}"#,
                    std::process::id(),
                    cells.join(",")
                )
            }
            Some("peek") => {
                let bytes = value(&request, "binding").and_then(load);
                match bytes {
                    Some(bytes) => format!(r#"{{"status":"ok","bytes":"{}"}}"#, hex(&bytes)),
                    None => r#"{"status":"error"}"#.to_owned(),
                }
            }
            Some("poke") => {
                let binding = value(&request, "binding").unwrap_or("");
                let wants = value(&request, "bytes").and_then(unhex);
                let ok = match (cell(binding), width(binding), wants) {
                    (Some(_), Some(size), Some(bytes)) if bytes.len() == size => {
                        store(binding, &bytes)
                    }
                    _ => false,
                };
                if ok {
                    format!(
                        r#"{{"status":"ok","bytes":"{}"}}"#,
                        hex(&load(binding).unwrap())
                    )
                } else {
                    r#"{"status":"error"}"#.to_owned()
                }
            }
            Some("layout") => layout().unwrap_or_else(|| r#"{"status":"error"}"#.to_owned()),
            Some("chain-make") => match request.get("health").and_then(serde_json::Value::as_i64) {
                Some(health) if i32::try_from(health).is_ok() => {
                    make_chain(health as i32);
                    r#"{"status":"ok"}"#.to_owned()
                }
                _ => r#"{"status":"error"}"#.to_owned(),
            },
            Some("chain-drop") => {
                ROOT.store(0, Ordering::SeqCst);
                r#"{"status":"ok"}"#.to_owned()
            }
            Some("chain-peek") => match chain() {
                Some(node) => format!(
                    r#"{{"status":"ok","health":{}}}"#,
                    node.health.load(Ordering::SeqCst)
                ),
                None => r#"{"status":"error"}"#.to_owned(),
            },
            Some("chain-poke") => match (
                chain(),
                request.get("health").and_then(serde_json::Value::as_i64),
            ) {
                (Some(node), Some(health)) if i32::try_from(health).is_ok() => {
                    node.health.store(health as i32, Ordering::SeqCst);
                    r#"{"status":"ok"}"#.to_owned()
                }
                _ => r#"{"status":"error"}"#.to_owned(),
            },
            Some("patch-peek") => format!(r#"{{"status":"ok","bytes":"{}"}}"#, hex(&patch_bytes())),
            Some("exit") => {
                writeln!(output, r#"{{"status":"bye"}}"#)?;
                output.flush()?;
                return Ok(());
            }
            _ => r#"{"status":"error"}"#.to_owned(),
        };
        let reply = match id {
            Some(id) => reply.replacen('{', &format!(r#"{{"id":{id},"#), 1),
            None => reply,
        };
        writeln!(output, "{reply}")?;
        output.flush()?;
    }
}
