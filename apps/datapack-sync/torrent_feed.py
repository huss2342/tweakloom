"""One trackerless torrent. Only immutable archives in the signed catalog are addressable."""
import hashlib
import json
import os
import tempfile
from pathlib import Path

from cryptography.exceptions import InvalidSignature
from cryptography.hazmat.primitives.asymmetric.ed25519 import Ed25519PublicKey

from format import MAX_CATALOG_BYTES, ordinary_path, verify_catalog


PIECE = 1024 * 1024
DOMAIN = b"Tweakloom signed torrent v1\0"
FILENAME = "library.torrent"


def _string(value):
    return str(len(value)).encode() + b":" + value


def _layout(rows):
    """BEP 3 file list with BEP 47 virtual padding. Never fetch a neighbour's bytes."""
    if not rows:
        raise ValueError("Empty torrent.")
    files, indexes, count = [], {}, 0
    for index, row in enumerate(rows):
        size = row["bytes"]
        path = b"".join(_string(part.encode("ascii")) for part in row["path"].split("/"))
        indexes[row["id"]] = len(files)
        files.append(b"d6:lengthi%de4:pathl%see" % (size, path))
        count += (size + PIECE - 1) // PIECE
        pad = -size % PIECE
        if pad and index + 1 < len(rows):
            files.append(b"d4:attr1:p6:lengthi%de4:pathl4:.pad%see" % (
                pad, _string(f"{index}-{pad}".encode())))
    prefix = (b"d5:filesl" + b"".join(files) +
              b"e4:name9:tweakloom12:piece lengthi%de6:pieces%d:" % (PIECE, count * 20))
    return prefix, indexes, count * 20


def check_archive(path, row, *, last, checkpoint=None):
    """Check the signed SHA-256 in the same sequential pass as wire piece hashes."""
    whole, pieces = hashlib.sha256(), bytearray()
    with ordinary_path(path).open("rb") as stream:
        if os.fstat(stream.fileno()).st_size != row["bytes"]:
            raise ValueError("Archive size mismatch.")
        while data := stream.read(PIECE):
            if checkpoint is not None:
                checkpoint()
            whole.update(data)
            if len(data) < PIECE and not last:
                data = data.ljust(PIECE, b"\0")
            pieces.extend(hashlib.sha1(data, usedforsecurity=False).digest())
    if whole.hexdigest() != row["sha256"]:
        raise ValueError("Archive hash mismatch.")
    return bytes(pieces)


def make_torrent(raw, key, pieces):
    catalog = verify_catalog(raw)
    prefix, _, length = _layout(catalog["packages"])
    if len(pieces) != length:
        raise ValueError("Incomplete torrent pieces.")
    body = b"d1:c" + _string(raw) + b"4:info" + prefix + pieces + b"e"
    result = body + b"1:s64:" + key.sign(DOMAIN + body) + b"e"
    verify_torrent(result)
    return result


def verify_torrent(raw):
    """Accept a single canonical encoding. Never pass arbitrary metainfo to native code."""
    if len(raw) > MAX_CATALOG_BYTES or not raw.startswith(b"d1:c"):
        raise ValueError("Invalid torrent header or size.")
    split = raw.index(b":", 4, 12)
    length = raw[4:split]
    if not length.isdigit() or length.startswith(b"0"):
        raise ValueError("Invalid catalog length.")
    end = split + 1 + int(length)
    envelope = raw[split + 1:end]
    catalog = verify_catalog(envelope)
    prefix, indexes, size = _layout(catalog["packages"])
    stop = end + len(b"4:info") + len(prefix) + size
    if (not raw.startswith(b"4:info" + prefix, end) or len(raw) != stop + 72
            or not raw.startswith(b"e1:s64:", stop) or not raw.endswith(b"e")):
        raise ValueError("Unexpected torrent layout.")
    key = Ed25519PublicKey.from_public_bytes(bytes.fromhex(json.loads(envelope)["public_key"]))
    try:
        key.verify(raw[-65:-1], DOMAIN + raw[:stop + 1])
    except InvalidSignature as exc:
        raise ValueError("Invalid torrent signature.") from exc
    # BEP 9 identifies only the exact bencoded info dictionary. The signature
    # covers the whole descriptor and remains mandatory for installation.
    info = memoryview(raw)[end + len(b"4:info"):stop + 1]
    info_hash = hashlib.sha1(info, usedforsecurity=False).hexdigest()
    return {**catalog, "torrent": raw, "indexes": indexes, "info_hash": info_hash}


def write_torrent(directory, raw):
    target = ordinary_path(directory, directory=True) / FILENAME
    if os.path.lexists(target):
        ordinary_path(target)
    with tempfile.NamedTemporaryFile(dir=directory, delete=False) as f:
        temporary = Path(f.name)
    try:
        with ordinary_path(temporary).open("wb") as f:
            f.write(raw)
            f.flush()
            os.fsync(f.fileno())
        os.replace(temporary, target)
    finally:
        temporary.unlink(missing_ok=True)
