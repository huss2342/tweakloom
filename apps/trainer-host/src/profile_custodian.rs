//! One-shot native storage reservation. No trainer or renderer operations.
#[cfg(any(windows, test))]
use serde::Deserialize;
#[cfg(windows)]
use serde::Serialize;
#[cfg(any(windows, test))]
use std::io::BufRead;
#[cfg(windows)]
use std::io::{self, Write};

#[cfg(any(windows, test))]
const LIMIT: usize = 8192;

#[cfg(windows)]
#[derive(Clone, Copy, Deserialize, Serialize, PartialEq, Eq)]
#[serde(rename_all = "lowercase")]
pub(crate) enum Purpose {
    Read,
    Mutation,
    Runtime,
}

#[cfg(windows)]
#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct Bootstrap {
    schema_version: u32,
    session_id: String,
    profile: String,
    purpose: Purpose,
}
#[cfg(windows)]
#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct Begin {
    schema_version: u32,
    session_id: String,
    status: String,
    challenge: String,
}
#[cfg(any(windows, test))]
#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct Done {
    schema_version: u32,
    session_id: String,
    status: String,
}

#[cfg(windows)]
pub(crate) fn valid_hex(value: &str, length: usize) -> bool {
    value.len() == length
        && value
            .bytes()
            .all(|byte| byte.is_ascii_digit() || (b'a'..=b'f').contains(&byte))
}

#[cfg(any(windows, test))]
fn frame<T: serde::de::DeserializeOwned>(reader: &mut impl BufRead) -> Result<T, ()> {
    let mut bytes = Vec::new();
    std::io::Read::take(reader, (LIMIT + 1) as u64)
        .read_until(b'\n', &mut bytes)
        .map_err(|_| ())?;
    if bytes.is_empty()
        || bytes.len() > LIMIT
        || bytes.last() != Some(&b'\n')
        || bytes.starts_with(&[0xef, 0xbb, 0xbf])
    {
        return Err(());
    }
    serde_json::from_slice(&bytes).map_err(|_| ())
}

#[cfg(windows)]
fn output(writer: &mut impl Write, value: serde_json::Value) -> Result<(), ()> {
    let mut bytes = serde_json::to_vec(&value).map_err(|_| ())?;
    bytes.push(b'\n');
    if bytes.len() > LIMIT {
        return Err(());
    }
    writer
        .write_all(&bytes)
        .and_then(|()| writer.flush())
        .map_err(|_| ())
}

#[cfg(windows)]
fn serve(reader: &mut impl BufRead, writer: &mut impl Write) -> Result<i32, ()> {
    use crate::{
        profile_custody::CustodyError,
        storage_custody::windows::{Lease, Owner, challenge},
    };
    use serde_json::json;
    let bootstrap: Bootstrap = frame(reader)?;
    if bootstrap.schema_version != 1 || !valid_hex(&bootstrap.session_id, 32) {
        return Err(());
    }
    let owner = Owner::peer().map_err(|_| ())?;
    let nonce = challenge().map_err(|_| ())?;
    output(
        writer,
        json!({"schema_version":1,"session_id":bootstrap.session_id,
        "status":"challenge","challenge":nonce}),
    )?;
    let begin: Begin = frame(reader)?;
    if begin.schema_version != 1
        || begin.session_id != bootstrap.session_id
        || begin.status != "begin"
        || begin.challenge != nonce
    {
        return Err(());
    }
    owner.live().map_err(|_| ())?;
    let mut lease = match Lease::acquire(
        std::path::Path::new(&bootstrap.profile),
        bootstrap.purpose,
        &bootstrap.session_id,
        &owner,
    ) {
        Ok(lease) => lease,
        Err(error) => {
            let (status, code) = match error {
                CustodyError::Busy => ("busy", 3),
                CustodyError::Unresolved => ("unresolved", 4),
                CustodyError::Unavailable => ("unavailable", 2),
            };
            output(
                writer,
                json!({"schema_version":1,"session_id":bootstrap.session_id,"status":status}),
            )?;
            return Ok(code);
        }
    };
    output(
        writer,
        json!({"schema_version":1,"session_id":bootstrap.session_id,"status":"acquired"}),
    )?;
    let done: Done = frame(reader)?;
    if done.schema_version != 1 || done.session_id != bootstrap.session_id || done.status != "done"
    {
        return Err(());
    }
    // EOF is part of the one-shot completion proof: extra/partial frames cannot clear a fence.
    if !reader.fill_buf().map_err(|_| ())?.is_empty() {
        return Err(());
    }
    owner.live().map_err(|_| ())?;
    lease.complete().map_err(|_| ())?;
    output(
        writer,
        json!({"schema_version":1,"session_id":bootstrap.session_id,"status":"completed"}),
    )?;
    Ok(0)
}

pub fn run() -> i32 {
    // No panic diagnostics, source strings or platform errors cross the private boundary.
    std::panic::set_hook(Box::new(|_| {}));
    if std::env::args_os().count() != 1 {
        return 2;
    }
    #[cfg(windows)]
    {
        std::panic::catch_unwind(|| {
            serve(&mut io::stdin().lock(), &mut io::stdout().lock()).unwrap_or(2)
        })
        .unwrap_or(2)
    }
    #[cfg(not(windows))]
    {
        2
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn strict_frames_reject_duplicates_extras_partial_bom_and_bounds() {
        let good = br#"{"schema_version":1,"session_id":"aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa","status":"done"}
"#;
        let parsed = frame::<Done>(&mut &good[..]).unwrap();
        assert_eq!(parsed.schema_version, 1);
        assert_eq!(parsed.status, "done");
        assert_eq!(parsed.session_id, "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa");
        for bad in [
            b"{\"schema_version\":1,\"schema_version\":1,\"session_id\":\"a\",\"status\":\"done\"}\n".as_slice(),
            b"{\"schema_version\":1,\"session_id\":\"a\",\"status\":\"done\",\"extra\":0}\n",
            b"{}", b"\xef\xbb\xbf{}\n", b"\xff\n",
        ] { assert!(frame::<Done>(&mut &bad[..]).is_err()); }
        assert!(frame::<Done>(&mut &vec![b' '; LIMIT + 1][..]).is_err());
    }
}
