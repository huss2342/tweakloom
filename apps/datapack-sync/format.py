"""Signed catalog and file inventory for the separate datapack companion."""
from __future__ import annotations

import base64
import hashlib
import json
import os
import re
import stat
import struct
import zlib
from collections.abc import Set
from pathlib import Path
from zipfile import BadZipFile, ZIP_DEFLATED, ZIP_STORED, ZipFile, ZipInfo

from cryptography.exceptions import InvalidSignature
from cryptography.hazmat.primitives.asymmetric.ed25519 import Ed25519PrivateKey, Ed25519PublicKey
from cryptography.hazmat.primitives.serialization import Encoding, PublicFormat
from trainerctl.datapacks import MAP_JSON_MAX_BYTES, MAP_METADATA_MAX_BYTES, read_map_label
from trainerctl.mirror_map_tiles import MAX_TILE_BYTES

MAX_CATALOG_BYTES = 8 * 1024**2
MAX_PACKAGE_BYTES = 2 * 1024**3 - 1
MAX_EXPANDED_BYTES = 8 * 1024**3
MAX_FILE_BYTES = 2 * 1024**3 - 1
MAX_FILES = 50_000
MAX_INVENTORY_BYTES = 12 * 1024**2
MAX_CENTRAL_BYTES = 16 * 1024**2
MAX_NUMBER = 2**31 - 1
IDENTIFIER = re.compile(r"[a-z0-9]+(?:-[a-z0-9]+)*")
FILE_PART = re.compile(r"[A-Za-z0-9_-][A-Za-z0-9_.-]{0,127}")
WINDOWS_DEVICES = frozenset({"con", "prn", "aux", "nul", "com0", "lpt0"} | {
    f"{prefix}{i}" for prefix in ("com", "lpt") for i in range(1, 10)
})
KINDS = ("map", "trainer")
MAP_RECORDS = frozenset({
    "metadata.json", "content.json", "categories.json", "tile-manifest.json",
    "images.json", "pins.geojson", "thumbnail.webp",
})
RASTER_SUFFIXES = frozenset({".png", ".jpg", ".jpeg", ".webp", ".gif", ".avif"})
ROW_KEYS = {
    "id", "game_id", "title", "steam_app_ids", "kind", "version", "bytes",
    "expanded_bytes", "sha256", "path",
}
OPTIONAL_ROW_KEYS = {"name"}
INVENTORY_NAME = "pack.json"
MAP_METADATA_NAME = "map/metadata.json"
MAP_PMTILES_NAME = "map/tiles/map.pmtiles"
PMTILES_HEADER_BYTES = 127
END_RECORD = struct.Struct("<4s4H2LH")
CENTRAL_RECORD = struct.Struct("<4s6H3L5H2L")
CHUNK = 1024**2


def canonical_json(value: object) -> bytes:
    return json.dumps(value, ensure_ascii=False, allow_nan=False, sort_keys=True,
                      separators=(",", ":")).encode("utf-8")


def _load_canonical(raw: bytes, limit: int) -> object:
    if not raw or len(raw) > limit:
        raise ValueError("Document size is outside its limit.")
    try:
        value = json.loads(raw.decode("utf-8"))
        # Exact re-encoding also rejects duplicate keys and mixed encodings.
        if canonical_json(value) != raw:
            raise ValueError("Document is not canonical JSON.")
        return value
    except (ValueError, RecursionError) as exc:
        raise ValueError("Invalid canonical JSON document.") from exc


def _shape(value: object, keys: set[str]) -> bool:
    return isinstance(value, dict) and value.keys() == keys


def _number(value: object, low: int, high: int) -> bool:
    return type(value) is int and low <= value <= high


def _label(value: object, limit: int) -> bool:
    return (isinstance(value, str) and 1 <= len(value) <= limit
            and value.strip() == value and value.isprintable())


def _id(value: object) -> bool:
    return (isinstance(value, str) and len(value) <= 64
            and IDENTIFIER.fullmatch(value) is not None and value not in WINDOWS_DEVICES)


def _hex(value: object, size: int) -> bool:
    return isinstance(value, str) and re.fullmatch(rf"[0-9a-f]{{{size}}}", value) is not None


def immutable_path(package_id: str, version: int, digest: str) -> str:
    return f"packs/{package_id}/{version}/{digest}.zip"


def validate_row(row: object) -> dict:
    if not isinstance(row, dict) or not ROW_KEYS <= row.keys() <= ROW_KEYS | OPTIONAL_ROW_KEYS:
        raise ValueError("Invalid catalog package fields.")
    if not (_id(row["id"]) and _id(row["game_id"]) and _label(row["title"], 150)
            and ("name" not in row or _label(row["name"], 150))
            and row["kind"] in KINDS and _number(row["version"], 1, MAX_NUMBER)
            and _number(row["bytes"], END_RECORD.size, MAX_PACKAGE_BYTES)
            and _number(row["expanded_bytes"], 1, MAX_EXPANDED_BYTES)
            and _hex(row["sha256"], 64)
            and row["path"] == immutable_path(row["id"], row["version"], row["sha256"])):
        raise ValueError("Invalid catalog package metadata.")
    appids = row["steam_app_ids"]
    if not isinstance(appids, list) or not 1 <= len(appids) <= 32 or any(
        not isinstance(appid, str) or not re.fullmatch(r"[1-9][0-9]{0,9}", appid)
        or int(appid) > 2**32 - 1 for appid in appids
    ) or len(set(appids)) != len(appids):
        raise ValueError("Invalid catalog Steam App IDs.")
    return row


def _validate_catalog(document: object) -> dict:
    if (not _shape(document, {"schema", "publisher", "revision", "packages"})
            or not _number(document["schema"], 1, 1)
            or not _label(document["publisher"], 100)
            or not _number(document["revision"], 1, MAX_NUMBER)):
        raise ValueError("Invalid catalog identity.")
    rows = document["packages"]
    if not isinstance(rows, list) or len(rows) > 10_000:
        raise ValueError("Invalid catalog package count.")
    ids = set()
    for row in rows:
        validate_row(row)
        if row["id"] in ids:
            raise ValueError("Catalog repeats a package ID.")
        ids.add(row["id"])
    return document


def key_fingerprint(public_key: bytes) -> str:
    return hashlib.sha256(public_key).hexdigest()


def sign_catalog(payload: dict, key: Ed25519PrivateKey) -> bytes:
    signed = canonical_json(_validate_catalog(payload))
    public = key.public_key().public_bytes(Encoding.Raw, PublicFormat.Raw)
    envelope = canonical_json({
        "schema": 1, "catalog": base64.b64encode(signed).decode("ascii"),
        "public_key": public.hex(), "signature": key.sign(signed).hex(),
    })
    if len(envelope) > MAX_CATALOG_BYTES:
        raise ValueError("Signed catalog exceeds its size limit.")
    return envelope


def verify_catalog(raw: bytes) -> dict:
    """Verify the envelope; caller still checks the independently trusted fingerprint."""
    envelope = _load_canonical(raw, MAX_CATALOG_BYTES)
    if (not _shape(envelope, {"schema", "catalog", "public_key", "signature"})
            or not _number(envelope["schema"], 1, 1)
            or not _hex(envelope["public_key"], 64) or not _hex(envelope["signature"], 128)
            or not isinstance(envelope["catalog"], str)):
        raise ValueError("Invalid signed catalog envelope.")
    try:
        signed = base64.b64decode(envelope["catalog"], validate=True)
        if base64.b64encode(signed).decode("ascii") != envelope["catalog"]:
            raise ValueError("Catalog encoding is not canonical base64.")
        public = bytes.fromhex(envelope["public_key"])
        Ed25519PublicKey.from_public_bytes(public).verify(bytes.fromhex(envelope["signature"]), signed)
    except (ValueError, InvalidSignature) as exc:
        raise ValueError("Catalog signature could not be verified.") from exc
    payload = _validate_catalog(_load_canonical(signed, MAX_CATALOG_BYTES))
    return {**payload, "fingerprint": key_fingerprint(public),
            "digest": hashlib.sha256(signed).hexdigest()}


def ordinary_path(path: Path, *, directory: bool = False) -> Path:
    """Check each ancestor without following links or Windows reparse points."""
    path = Path(os.path.abspath(path))
    for candidate in (*reversed(path.parents), path):
        info = candidate.lstat()
        check_directory = candidate != path or directory
        if (getattr(info, "st_file_attributes", 0) & stat.FILE_ATTRIBUTE_REPARSE_POINT
                or not (stat.S_ISDIR(info.st_mode) if check_directory else
                        stat.S_ISREG(info.st_mode) and info.st_nlink == 1)):
            raise ValueError("A local path is linked or has the wrong file type.")
    return path


def _payload_path(kind: str, name: object) -> bool:
    if not isinstance(name, str) or len(name) > 512:
        return False
    segments = name.split("/")
    if len(segments) > 12 or any(
        not FILE_PART.fullmatch(seg) or seg.endswith(".")
        or seg.split(".")[0].lower() in WINDOWS_DEVICES for seg in segments
    ):
        return False
    if kind == "trainer":
        return name == "trainers/trainer.tweakloom-mod"
    if kind == "map" and segments[0] == "map":
        if name == MAP_PMTILES_NAME:
            return True
        if len(segments) == 2:
            return segments[1] in MAP_RECORDS
        return (segments[1] in ("tiles", "assets")
                and Path(segments[-1]).suffix.lower() in RASTER_SUFFIXES)
    return False


def validate_pmtiles_header(raw: bytes, size: int) -> None:
    """Admit only the bounds and raster formats supported by the offline reader."""
    from pmtiles.tile import Compression, TileType, deserialize_header

    if len(raw) != PMTILES_HEADER_BYTES or raw[:8] != b"PMTiles\x03":
        raise ValueError("Invalid PMTiles v3 raster header.")
    try:
        header = deserialize_header(raw)
    except ValueError as exc:
        raise ValueError("Invalid PMTiles v3 raster header.") from exc
    if header["tile_type"] not in (TileType.PNG, TileType.JPEG, TileType.WEBP, TileType.AVIF):
        raise ValueError("PMTiles must contain a supported raster image type.")
    if any(header[key] not in (Compression.NONE, Compression.GZIP)
           for key in ("internal_compression", "tile_compression")):
        raise ValueError("Unsupported PMTiles compression.")
    if (not 0 <= header["min_zoom"] <= header["max_zoom"] <= 26
            or not 0 < header["root_length"] <= MAX_TILE_BYTES or not header["tile_data_length"]):
        raise ValueError("Invalid PMTiles section or zoom bounds.")
    sections = sorted((header[f"{part}_offset"], header[f"{part}_length"])
                      for part in ("root", "metadata", "leaf_directory", "tile_data") if header[f"{part}_length"])
    end = PMTILES_HEADER_BYTES
    for offset, length in sections:
        if offset < end or offset + length > size:
            raise ValueError("Invalid PMTiles section bounds.")
        end = offset + length


def _reject_collisions(names: Set[str]) -> None:
    aliases = {}
    for name in names:
        segments = name.split("/")
        for i in range(1, len(segments) + 1):
            prefix = "/".join(segments[:i])
            if (aliases.setdefault(prefix.lower(), prefix) != prefix
                    or (i < len(segments) and prefix in names)):
                raise ValueError("Package paths collide on Windows.")


def payload_file_limit(name: str) -> int:
    if name == MAP_METADATA_NAME:
        return MAP_METADATA_MAX_BYTES
    if name.startswith("map/") and name[4:] in MAP_RECORDS and name.endswith((".json", ".geojson")):
        return MAP_JSON_MAX_BYTES
    return MAX_FILE_BYTES


def package_inventory(document: object, row: dict) -> dict[str, dict]:
    expected = {key: row[key] for key in ("id", "game_id", "kind", "version")}
    if (not _shape(document, {"schema", "files", *expected})
            or not _number(document["schema"], 1, 1)
            or not _number(document["version"], 1, MAX_NUMBER)
            or any(document[key] != value for key, value in expected.items())):
        raise ValueError("Package inventory identity does not match the catalog.")
    entries = document["files"]
    if not isinstance(entries, list) or not 1 <= len(entries) < MAX_FILES:
        raise ValueError("Package file count is outside its limit.")
    files = {}
    for entry in entries:
        if (not _shape(entry, {"path", "sha256", "bytes"})
                or not _payload_path(row["kind"], entry["path"])
                or not _hex(entry["sha256"], 64)
                or not _number(entry["bytes"], 1, payload_file_limit(entry["path"]))
                or entry["path"] in files):
            raise ValueError("Package inventory lists an invalid or unsupported file.")
        files[entry["path"]] = entry
    required = "trainers/trainer.tweakloom-mod" if row["kind"] == "trainer" else MAP_METADATA_NAME
    if required not in files:
        raise ValueError("Package does not contain its required payload.")
    _reject_collisions(files.keys())
    return files


def _file_id(info: os.stat_result) -> tuple:
    return info.st_dev, info.st_ino, info.st_size, info.st_mtime_ns, info.st_ctime_ns


def _end_record(stream, size: int) -> tuple[int, int]:
    # Bound central directory allocation before ZipFile parses any records.
    stream.seek(-END_RECORD.size, os.SEEK_END)
    magic, disk, central_disk, disk_count, count, central_bytes, central_at, comment = (
        END_RECORD.unpack(stream.read(END_RECORD.size))
    )
    if (magic != b"PK\x05\x06" or disk or central_disk or comment or disk_count != count
            or not 2 <= count <= MAX_FILES
            or not count * CENTRAL_RECORD.size <= central_bytes <= MAX_CENTRAL_BYTES
            or central_at <= 0 or central_at + central_bytes + END_RECORD.size != size):
        raise ValueError("Package ZIP directory is invalid or outside its limits.")
    end = central_at + central_bytes
    stream.seek(central_at)
    for _ in range(count):
        if stream.tell() + CENTRAL_RECORD.size > end:
            raise ValueError("Package ZIP directory ends before its recorded file count.")
        fields = CENTRAL_RECORD.unpack(stream.read(CENTRAL_RECORD.size))
        name_size, extra, note, first_disk = fields[10:14]
        if (fields[0] != b"PK\x01\x02" or not 1 <= name_size <= 512 or extra or note
                or first_disk or stream.tell() + name_size > end):
            raise ValueError("Package ZIP directory contains an unsupported record.")
        stream.seek(name_size, os.SEEK_CUR)
    if stream.tell() != end:
        raise ValueError("Package ZIP directory has more files than recorded.")
    return count, central_at


def _zip_inventory(bundle: ZipFile, row: dict, count: int, central_at: int) -> dict[str, ZipInfo]:
    all_info = bundle.infolist()
    members = {}
    expanded = 0
    for info in all_info:
        name = info.filename
        mode = stat.S_IFMT(info.external_attr >> 16)
        if (name in members or info.orig_filename != name or info.is_dir()
                or mode not in (0, stat.S_IFREG) or info.external_attr & 0x410
                or info.flag_bits & ~0x800 or info.extra or info.comment
                or info.compress_type not in (ZIP_STORED, ZIP_DEFLATED)
                or not 0 <= info.header_offset < central_at
                or not 1 <= info.compress_size <= row["bytes"]
                or not 1 <= info.file_size <= MAX_FILE_BYTES
                or (name != INVENTORY_NAME and not _payload_path(row["kind"], name))):
            raise ValueError("Package ZIP lists an invalid or unsupported file.")
        if info.file_size > payload_file_limit(name):
            raise ValueError("Datapack map metadata or data record is too large.")
        members[name] = info
        expanded += info.file_size
    if (len(members) != count or expanded != row["expanded_bytes"]
            or INVENTORY_NAME not in members or members[INVENTORY_NAME].file_size > MAX_INVENTORY_BYTES):
        raise ValueError("Package ZIP inventory or size does not match the catalog.")
    if min(info.header_offset for info in members.values()) != 0:
        raise ValueError("Package ZIP has an unexpected prefix.")
    return members


def extract_package(archive: Path, destination: Path, row: dict) -> dict[str, str]:
    """Verify an archive into a new staging directory owned by the caller.

    Only a successful return authorizes publishing the stage. On failure the
    caller may discard the stage. No files outside this stage are changed.
    """
    validate_row(row)
    archive = ordinary_path(archive)
    destination = ordinary_path(destination.parent, directory=True) / destination.name
    try:
        with archive.open("rb") as stream:
            info = os.fstat(stream.fileno())
            if not stat.S_ISREG(info.st_mode) or info.st_nlink != 1 or info.st_size != row["bytes"]:
                raise ValueError("Package byte count or file type does not match the catalog.")
            if hashlib.file_digest(stream, "sha256").hexdigest() != row["sha256"]:
                raise ValueError("Package digest does not match the catalog.")
            count, central_at = _end_record(stream, info.st_size)
            with ZipFile(stream) as bundle:
                members = _zip_inventory(bundle, row, count, central_at)
                manifest = bundle.read(members[INVENTORY_NAME])
                entries = package_inventory(_load_canonical(manifest, MAX_INVENTORY_BYTES), row)
                if (members.keys() - {INVENTORY_NAME} != entries.keys()
                        or any(members[name].file_size != entry["bytes"] for name, entry in entries.items())):
                    raise ValueError("Package ZIP does not match its file inventory.")
                if MAP_PMTILES_NAME in entries:
                    with bundle.open(members[MAP_PMTILES_NAME]) as raster:
                        validate_pmtiles_header(raster.read(PMTILES_HEADER_BYTES), entries[MAP_PMTILES_NAME]["bytes"])
                destination.mkdir()
                with (destination / INVENTORY_NAME).open("xb") as record:
                    record.write(manifest)
                hashes = {INVENTORY_NAME: hashlib.sha256(manifest).hexdigest()}
                for name, entry in entries.items():
                    target = destination.joinpath(*name.split("/"))
                    target.parent.mkdir(parents=True, exist_ok=True)
                    ordinary_path(target.parent, directory=True)
                    digest = hashlib.sha256()
                    size = 0
                    with bundle.open(members[name]) as source, target.open("xb") as output:
                        while chunk := source.read(CHUNK):
                            size += len(chunk)
                            if size > entry["bytes"]:
                                raise ValueError("A package file exceeded its recorded size.")
                            digest.update(chunk)
                            output.write(chunk)
                    if size != entry["bytes"] or digest.hexdigest() != entry["sha256"]:
                        raise ValueError("A package file failed integrity verification.")
                    hashes[name] = entry["sha256"]
            if _file_id(os.fstat(stream.fileno())) != _file_id(info):
                raise ValueError("Package archive changed during extraction.")
        if row["kind"] == "map":
            read_map_label(destination / MAP_METADATA_NAME)
        return hashes
    except (BadZipFile, EOFError, struct.error, zlib.error, OSError) as exc:
        raise ValueError("Package could not be verified or staged.") from exc
