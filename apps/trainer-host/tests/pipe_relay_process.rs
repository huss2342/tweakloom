#![cfg(windows)]

//! `tweakloom-own-host --pipe-relay`: the local-only pipe for the Cheat Engine
//! bridge. A real relay process and real pipe clients; no Cheat Engine.
//!
//! The remote case connects through `\\127.0.0.1\pipe\...`, which Windows
//! treats as a network client. A plain Node pipe server accepts it on this
//! machine (checked by hand on 2026-12-01); this relay must refuse it. If the
//! machine's file-sharing service is off, that open fails anyway, so the
//! assertion cannot pass falsely in the other direction.

use std::fs::OpenOptions;
use std::io::{BufRead, BufReader, Read, Write};
use std::process::{Child, Command, Stdio};

fn name() -> String {
    let nanos = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .unwrap()
        .as_nanos();
    let hex = format!("{:032x}", nanos ^ u128::from(std::process::id()) << 64);
    format!(
        "tweakloom-ce-{}-{}-{}-{}-{}",
        &hex[0..8],
        &hex[8..12],
        &hex[12..16],
        &hex[16..20],
        &hex[20..32]
    )
}

/// Kills the relay when a test ends, passing or not: a relay still waiting
/// for a client would otherwise outlive the test run.
struct Relay(Child);

impl Drop for Relay {
    fn drop(&mut self) {
        let _ = self.0.kill();
        let _ = self.0.wait();
    }
}

impl std::ops::Deref for Relay {
    type Target = Child;
    fn deref(&self) -> &Child {
        &self.0
    }
}

impl std::ops::DerefMut for Relay {
    fn deref_mut(&mut self) -> &mut Child {
        &mut self.0
    }
}

fn relay(pipe: &str) -> (Relay, BufReader<std::process::ChildStderr>) {
    let mut child = Command::new(env!("CARGO_BIN_EXE_tweakloom-own-host"))
        .args(["--pipe-relay", pipe])
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .spawn()
        .expect("the relay starts");
    let mut control = BufReader::new(child.stderr.take().unwrap());
    let mut line = String::new();
    control.read_line(&mut line).unwrap();
    assert_eq!(line.trim(), "ready");
    (Relay(child), control)
}

#[test]
fn a_local_client_is_relayed_both_ways_and_a_network_client_is_refused() {
    let pipe = name();
    let (mut child, mut control) = relay(&pipe);
    let remote = OpenOptions::new()
        .read(true)
        .write(true)
        .open(format!(r"\\127.0.0.1\pipe\{pipe}"));
    assert!(remote.is_err(), "a network client must be refused");
    let mut client = OpenOptions::new()
        .read(true)
        .write(true)
        .open(format!(r"\\.\pipe\{pipe}"))
        .expect("a local client connects");
    let mut line = String::new();
    control.read_line(&mut line).unwrap();
    assert_eq!(line.trim(), "connected");
    assert!(
        OpenOptions::new()
            .read(true)
            .write(true)
            .open(format!(r"\\.\pipe\{pipe}"))
            .is_err(),
        "one client only"
    );
    client.write_all(b"from-ce").unwrap();
    let mut seen = [0_u8; 7];
    child
        .stdout
        .as_mut()
        .unwrap()
        .read_exact(&mut seen)
        .unwrap();
    assert_eq!(&seen, b"from-ce");
    child.stdin.as_mut().unwrap().write_all(b"to-ce").unwrap();
    child.stdin.as_mut().unwrap().flush().unwrap();
    let mut back = [0_u8; 5];
    client.read_exact(&mut back).unwrap();
    assert_eq!(&back, b"to-ce");
    drop(client);
    assert_eq!(
        child.wait().unwrap().code(),
        Some(0),
        "the client leaving ends the relay"
    );
}

#[test]
fn closing_stdin_ends_the_relay_and_bad_names_or_arguments_are_refused() {
    let pipe = name();
    let (mut child, _control) = relay(&pipe);
    let _client = OpenOptions::new()
        .read(true)
        .write(true)
        .open(format!(r"\\.\pipe\{pipe}"))
        .unwrap();
    drop(child.stdin.take());
    assert_eq!(child.wait().unwrap().code(), Some(0));
    for arguments in [
        vec!["--pipe-relay", r"..\..\other"],
        vec!["--pipe-relay"],
        vec!["--unknown"],
    ] {
        let status = Command::new(env!("CARGO_BIN_EXE_tweakloom-own-host"))
            .args(&arguments)
            .stdin(Stdio::null())
            .stdout(Stdio::null())
            .stderr(Stdio::null())
            .status()
            .unwrap();
        assert_eq!(status.code(), Some(2), "{arguments:?}");
    }
}

#[test]
fn the_desktop_leaving_before_any_client_ends_the_relay() {
    let (mut child, _control) = relay(&name());
    drop(child.stdin.take());
    assert_eq!(child.wait().unwrap().code(), Some(0));
}

#[test]
fn a_name_already_held_cannot_be_taken_over() {
    let pipe = name();
    let (_first, _control) = relay(&pipe);
    let status = Command::new(env!("CARGO_BIN_EXE_tweakloom-own-host"))
        .args(["--pipe-relay", &pipe])
        .stdin(Stdio::null())
        .stdout(Stdio::null())
        .stderr(Stdio::null())
        .status()
        .unwrap();
    assert_eq!(status.code(), Some(2), "first instance only");
}
