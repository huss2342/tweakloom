//! Owner-local session host: runs the owner's own program against one held
//! process on the owner's own machine. Not a customer runtime and not an
//! entitlement. Wire contract: docs/owner-host-contract.md.

#[cfg(windows)]
fn main() {
    // An unexpected panic must still fail, without writing private input,
    // locations or source paths to the parent's diagnostic channel.
    std::panic::set_hook(Box::new(|_| {}));
    // `--pipe-relay <name>`: the local-only pipe the Cheat Engine bridge uses
    // (src/pipe_relay.rs). Any other argument is refused.
    let arguments: Vec<String> = std::env::args().skip(1).collect();
    match arguments.as_slice() {
        [] => {}
        [flag, name] if flag == "--pipe-relay" => {
            std::process::exit(tweakloom_trainer_host::pipe_relay::relay(name))
        }
        // `--describe`: a code-first mod's Lua on stdin (at most 64 KiB), run
        // once in the sandbox with no game attached; one JSON line on stdout
        // with its controls and locations, or its problems with line numbers.
        [flag] if flag == "--describe" => {
            use std::io::{Read, Write};
            let mut source = Vec::new();
            let read = std::io::stdin().take(65537).read_to_end(&mut source);
            let Some(source) = read.ok().and_then(|_| String::from_utf8(source).ok()) else {
                std::process::exit(2);
            };
            let reply = tweakloom_trainer_host::declare::describe(&source);
            let mut out = std::io::stdout().lock();
            let written = serde_json::to_writer(&mut out, &reply)
                .ok()
                .and_then(|()| out.write_all(b"\n").and_then(|()| out.flush()).ok());
            std::process::exit(if written.is_some() { 0 } else { 2 });
        }
        // `--migrate`: a form-made project as one JSON frame on stdin
        // (`{document, locations, source, name, game}`); one JSON line on stdout
        // with its code-first Lua file, accepted only when that file describes
        // exactly the same controls and locations, or the problems.
        [flag] if flag == "--migrate" => {
            use std::io::{Read, Write};
            let limit = tweakloom_trainer_host::migrate::MAX_INPUT_BYTES as u64;
            let mut frame = Vec::new();
            let read = std::io::stdin().take(limit + 1).read_to_end(&mut frame);
            let Some(input) = read
                .ok()
                .filter(|_| frame.len() as u64 <= limit)
                .and_then(|_| serde_json::from_slice::<serde_json::Value>(&frame).ok())
            else {
                std::process::exit(2);
            };
            let reply = tweakloom_trainer_host::migrate::migrate(&input);
            let mut out = std::io::stdout().lock();
            let written = serde_json::to_writer(&mut out, &reply)
                .ok()
                .and_then(|()| out.write_all(b"\n").and_then(|()| out.flush()).ok());
            std::process::exit(if written.is_some() { 0 } else { 2 });
        }
        _ => std::process::exit(2),
    }
    // A reader thread owns stdin so holds can tick between requests.
    let status = tweakloom_trainer_host::owner_host::serve(
        std::io::BufReader::new(std::io::stdin()),
        &mut std::io::stdout().lock(),
    )
    .unwrap_or(2);
    std::process::exit(status);
}

#[cfg(not(windows))]
fn main() {
    // The owner adapter is Windows-only.
    std::process::exit(2);
}
