"""Build a static signed feed from an explicit inventory of approved files."""
from __future__ import annotations

import argparse
import hashlib
import json
import os
import re
import sys
from pathlib import Path
from tempfile import TemporaryDirectory
from zipfile import LargeZipFile, ZIP_DEFLATED, ZIP_STORED, ZipFile, ZipInfo

from cryptography.hazmat.primitives.asymmetric.ed25519 import Ed25519PrivateKey
from cryptography.hazmat.primitives.serialization import Encoding, NoEncryption, PrivateFormat, PublicFormat
from trainerctl.datapacks import MAP_METADATA_MAX_BYTES, parse_map_label

from format import (
    CHUNK, END_RECORD, INVENTORY_NAME, MAP_METADATA_NAME, MAP_PMTILES_NAME, MAX_CATALOG_BYTES, MAX_EXPANDED_BYTES,
    MAX_FILES, MAX_INVENTORY_BYTES, OPTIONAL_ROW_KEYS, PMTILES_HEADER_BYTES, RASTER_SUFFIXES, canonical_json,
    immutable_path, key_fingerprint, ordinary_path, package_inventory, payload_file_limit, sign_catalog,
    validate_pmtiles_header, validate_row,
)

PACKAGE_FIELDS = {"id", "game_id", "title", "steam_app_ids", "kind", "version"}
SPEC_FIELDS = PACKAGE_FIELDS | {"files"}


def public_fingerprint(key: Ed25519PrivateKey) -> str:
    return key_fingerprint(key.public_key().public_bytes(Encoding.Raw, PublicFormat.Raw))


def _ordinary_open(path: Path):
    return ordinary_path(path).open("rb")


def _file_entry(name: str, source: Path) -> dict:
    with _ordinary_open(source) as stream:
        if name == MAP_METADATA_NAME:
            raw = stream.read(MAP_METADATA_MAX_BYTES + 1)
            parse_map_label(raw)
            return {"path": name, "bytes": len(raw), "sha256": hashlib.sha256(raw).hexdigest()}
        size = os.fstat(stream.fileno()).st_size
        if not 1 <= size <= payload_file_limit(name):
            raise ValueError("Source file size is outside the package limit.")
        if name == MAP_PMTILES_NAME:
            validate_pmtiles_header(stream.read(PMTILES_HEADER_BYTES), size)
            stream.seek(0)
        remaining = size
        digest = hashlib.sha256()
        while remaining and (chunk := stream.read(min(CHUNK, remaining))):
            remaining -= len(chunk)
            digest.update(chunk)
        if remaining or stream.read(1):
            raise ValueError("A source file changed size during export.")
    return {"path": name, "bytes": size, "sha256": digest.hexdigest()}


def _member(name: str, size: int) -> ZipInfo:
    member = ZipInfo(name)
    member.create_system = 3
    member.external_attr = 0o100644 << 16
    # Raster codecs and PMTiles already encode their data. The trainer's inner
    # ZIP deliberately stores its payload, so DEFLATE it here for downloads.
    encoded_raster = name == MAP_PMTILES_NAME or (name.startswith('map/') and Path(name).suffix.lower() in RASTER_SUFFIXES)
    member.compress_type = ZIP_STORED if encoded_raster else ZIP_DEFLATED
    member.file_size = size
    return member


def _write_member(bundle: ZipFile, entry: dict, source: Path) -> None:
    digest = hashlib.sha256()
    size = 0
    with _ordinary_open(source) as stream, bundle.open(_member(entry["path"], entry["bytes"]), "w") as output:
        while chunk := stream.read(CHUNK):
            size += len(chunk)
            if size > entry["bytes"]:
                raise ValueError("A source file grew during export.")
            digest.update(chunk)
            output.write(chunk)
    if size != entry["bytes"] or digest.hexdigest() != entry["sha256"]:
        raise ValueError("A source file changed during export.")


def write_package(output: Path, metadata: dict, files: dict[str, Path]) -> dict:
    """Write the immutable archive into an existing, owned publication stage."""
    if not isinstance(metadata, dict) or not PACKAGE_FIELDS <= metadata.keys() <= PACKAGE_FIELDS | OPTIONAL_ROW_KEYS:
        raise ValueError("Invalid package specification.")
    if (not isinstance(files, dict) or not 1 <= len(files) < MAX_FILES
            or not all(isinstance(name, str) for name in files)):
        raise ValueError("Invalid explicit package file list.")
    identity = {key: metadata[key] for key in ("id", "game_id", "kind", "version")}
    row = {**metadata, "bytes": END_RECORD.size, "expanded_bytes": 1, "sha256": "0" * 64,
           "path": immutable_path(metadata["id"], metadata["version"], "0" * 64)}
    validate_row(row)
    inventory = {"schema": 1, **identity, "files": [
        {"path": name, "sha256": "0" * 64, "bytes": 1} for name in sorted(files)
    ]}
    # Validate all destinations before reading source files.
    package_inventory(inventory, row)
    inventory["files"] = [_file_entry(name, files[name]) for name in sorted(files)]
    manifest = canonical_json(inventory)
    expanded = len(manifest) + sum(entry["bytes"] for entry in inventory["files"])
    if len(manifest) > MAX_INVENTORY_BYTES or expanded > MAX_EXPANDED_BYTES:
        raise ValueError("Package expanded size is outside its limit.")
    output = ordinary_path(output, directory=True)
    with TemporaryDirectory(prefix=".datapack-build-", dir=output) as scratch:
        archive = Path(scratch) / "package.zip"
        with ZipFile(archive, "x", allowZip64=False) as bundle:
            bundle.writestr(_member(INVENTORY_NAME, len(manifest)), manifest)
            for entry in inventory["files"]:
                _write_member(bundle, entry, files[entry["path"]])
        with archive.open("rb") as stream:
            digest = hashlib.file_digest(stream, "sha256").hexdigest()
        row.update(bytes=archive.stat().st_size, expanded_bytes=expanded, sha256=digest,
                   path=immutable_path(row["id"], row["version"], digest))
        validate_row(row)
        target = output.joinpath(*row["path"].split("/"))
        target.parent.mkdir(parents=True, exist_ok=True)
        ordinary_path(target.parent, directory=True)
        if target.exists() or target.is_symlink():
            raise ValueError("Publication package filename already exists.")
        archive.rename(target)
    return row


def write_feed(destination: Path, specification: dict, key: Ed25519PrivateKey, *, source_root: Path) -> dict:
    """Build a feed as a new directory. Relative source paths anchor at the spec."""
    if (not isinstance(specification, dict)
            or specification.keys() != {"schema", "publisher", "revision", "packages"}
            or type(specification["schema"]) is not int or specification["schema"] != 1
            or not isinstance(specification["packages"], list)
            or len(specification["packages"]) > 10_000):
        raise ValueError("Invalid publisher specification.")
    publisher = specification["publisher"]
    revision = specification["revision"]
    # Validate catalog identity before opening input files or making a stage.
    sign_catalog({"schema": 1, "publisher": publisher, "revision": revision, "packages": []}, key)
    ids = set()
    for item in specification["packages"]:
        if (not isinstance(item, dict) or not SPEC_FIELDS <= item.keys() <= SPEC_FIELDS | OPTIONAL_ROW_KEYS
                or not isinstance(item["id"], str) or item["id"] in ids
                or not isinstance(item["files"], dict)
                or not all(isinstance(v, str) and v for v in item["files"].values())):
            raise ValueError("Invalid package specification or repeated package ID.")
        ids.add(item["id"])

    parent = ordinary_path(destination.parent, directory=True)
    destination = parent / destination.name
    if destination.exists() or destination.is_symlink():
        raise ValueError("Publication output already exists.")
    with TemporaryDirectory(prefix=".datapack-publish-", dir=parent) as scratch:
        stage = Path(scratch) / "feed"
        stage.mkdir()
        packages = []
        for item in specification["packages"]:
            metadata = {key: value for key, value in item.items() if key != "files"}
            files = {name: source_root / source for name, source in item["files"].items()}
            packages.append(write_package(stage, metadata, files))
        catalog = sign_catalog({
            "schema": 1, "publisher": publisher, "revision": revision, "packages": packages,
        }, key)
        (stage / "catalog.json").write_bytes(catalog)
        # A directory rename is atomic and refuses to replace an existing
        # nonempty folder. Check absence again before publishing the stage.
        if destination.exists() or destination.is_symlink():
            raise ValueError("Publication output already exists.")
        stage.rename(destination)
    return {"fingerprint": public_fingerprint(key), "catalog": "catalog.json",
            "packages": len(packages), "download_bytes": sum(row["bytes"] for row in packages)}


def _unique_fields(pairs: list[tuple]) -> dict:
    value = dict(pairs)
    if len(value) != len(pairs):
        raise ValueError("Publisher specification repeats a field.")
    return value


def read_spec(path: Path) -> dict:
    with _ordinary_open(path) as stream:
        raw = stream.read(MAX_CATALOG_BYTES + 1)
    if not raw or len(raw) > MAX_CATALOG_BYTES:
        raise ValueError("Publisher specification size is outside its limit.")
    return json.loads(raw.decode("utf-8"), object_pairs_hook=_unique_fields)


def read_key(path: Path) -> Ed25519PrivateKey:
    with _ordinary_open(path) as stream:
        secret = stream.read(66)
    if not re.fullmatch(rb"[0-9a-f]{64}\n?", secret):
        raise ValueError("Invalid signing key file.")
    return Ed25519PrivateKey.from_private_bytes(bytes.fromhex(secret.decode("ascii")))


def create_key(path: Path) -> str:
    path = ordinary_path(path.parent, directory=True) / path.name
    key = Ed25519PrivateKey.generate()
    secret = key.private_bytes(Encoding.Raw, PrivateFormat.Raw, NoEncryption())
    # Explicit fresh output, on a private path selected by the publisher.
    flags = os.O_CREAT | os.O_EXCL | os.O_WRONLY | getattr(os, "O_BINARY", 0)
    with os.fdopen(os.open(path, flags, 0o600), "wb") as stream:
        stream.write(secret.hex().encode("ascii") + b"\n")
    return public_fingerprint(key)


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(description=__doc__)
    commands = parser.add_subparsers(dest="command", required=True)
    key_parser = commands.add_parser("keygen", help="create a new private key and display its public fingerprint")
    key_parser.add_argument("--output", type=Path, required=True)
    build = commands.add_parser("build", help="build a signed feed from an explicit JSON inventory")
    build.add_argument("--spec", type=Path, required=True)
    build.add_argument("--key", type=Path, required=True)
    build.add_argument("--output", type=Path, required=True)
    args = parser.parse_args(argv)
    try:
        if args.command == "keygen":
            result = {"fingerprint": create_key(args.output)}
        else:
            spec = read_spec(args.spec)
            result = write_feed(args.output, spec, read_key(args.key), source_root=args.spec.absolute().parent)
    except OSError:
        print("Datapack export could not read or write a local file.", file=sys.stderr)
        return 1
    except (ValueError, RecursionError, LargeZipFile) as exc:
        # Only fixed format error strings should be printed; JSON decode errors
        # may include local content on some runtimes.
        message = "Invalid publisher specification." if isinstance(exc, json.JSONDecodeError) else str(exc)
        print(f"Datapack export failed. {message}", file=sys.stderr)
        return 1
    print(canonical_json(result).decode("utf-8"))
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
