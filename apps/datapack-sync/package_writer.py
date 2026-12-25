"""Deterministic ZIP writer shared by the local and hosted feed builders."""
from __future__ import annotations

import hashlib
import os
import re
from contextlib import contextmanager
from pathlib import Path
import stat
from tempfile import TemporaryDirectory
from typing import NamedTuple
from zipfile import ZIP_DEFLATED, ZIP_STORED, ZipFile, ZipInfo

from trainerctl.files import PlainDirectories
from trainerctl.sync_control import checkpoint
from trainerctl.datapacks import MAP_METADATA_MAX_BYTES, parse_map_label

from format import (
    CHUNK, END_RECORD, INVENTORY_NAME, MAP_METADATA_NAME, MAP_PMTILES_NAME, MAX_EXPANDED_BYTES,
    MAX_FILES, MAX_INVENTORY_BYTES, OPTIONAL_ROW_KEYS, PMTILES_HEADER_BYTES, RASTER_SUFFIXES, canonical_json,
    immutable_path, ordinary_path, package_inventory, payload_file_limit,
    validate_pmtiles_header, validate_row,
)

PACKAGE_FIELDS = {"id", "game_id", "title", "steam_app_ids", "kind", "version"}
RASTER_CACHE_BYTES = 512 << 20
SYNC_PART = re.compile(r"\.master-[1-9][0-9]*-[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}\.part")


class CachedPinImage(NamedTuple):
    """An owner-only map asset and its exact Sync image-cache alias."""
    path: Path
    cache: Path


def _same_regular_file(info, other: Path) -> bool:
    alias = other.lstat()
    return (bool(info.st_ino) and os.path.samestat(info, alias) and alias.st_nlink == info.st_nlink
            and not getattr(alias, "st_file_attributes", 0) & stat.FILE_ATTRIBUTE_REPARSE_POINT)


def raster_info(source: Path | CachedPinImage, plain: PlainDirectories):
    linked = isinstance(source, CachedPinImage)
    path = source.path if linked else source
    plain.require(path.parent)
    info = path.lstat()
    if (not stat.S_ISREG(info.st_mode) or info.st_nlink not in ((2, 3) if linked else (1,))
            or getattr(info, "st_file_attributes", 0) & stat.FILE_ATTRIBUTE_REPARSE_POINT):
        raise ValueError("Unsafe raster source.")
    if linked:
        plain.require(source.cache.parent)
        if not _same_regular_file(info, source.cache):
            raise ValueError("Map image does not match its Sync cache entry.")
        # An interrupted Sync can leave its temporary name alongside the
        # final pin image. Account for every name without opening the part.
        if info.st_nlink == 3 and not any(
            SYNC_PART.fullmatch(part.name[len(path.name):]) and _same_regular_file(info, part)
            for part in path.parent.glob(path.name + ".master-*.part")
        ):
            raise ValueError("Unsafe raster source.")
    return info


@contextmanager
def _open_source(name, source, plain):
    if name.startswith(("map/tiles/", "map/assets/")):
        info = raster_info(source, plain)
        path = source.path if isinstance(source, CachedPinImage) else source
    else:
        info = None
        path = ordinary_path(source)
    with path.open("rb") as stream:
        opened = os.fstat(stream.fileno())
        if info and (not os.path.samestat(info, opened) or opened.st_nlink != info.st_nlink):
            raise ValueError("Raster identity changed during export.")
        # Map labels have their own bounded reader and diagnostic.
        if name != MAP_METADATA_NAME and not 1 <= opened.st_size <= payload_file_limit(name):
            raise ValueError("Source file size is outside the package limit.")
        yield stream, opened.st_size


def file_entries(files, cache=None):
    # A map may have tens of thousands of sibling tiles. Check each parent
    # once per pass under the owner lease and retain small raster bytes up
    # to a fixed budget. Larger inputs use the streaming writer.
    plain = PlainDirectories()
    remaining = RASTER_CACHE_BYTES
    entries = []
    # Read images in the download log's order. Sorting by the hashed
    # filenames first causes random disk seeks on a mechanical drive.
    for name, source in files.items():
        checkpoint()
        with _open_source(name, source, plain) as (stream, size):
            if cache is not None and size <= remaining and Path(name).suffix.lower() in RASTER_SUFFIXES:
                raw = stream.read(size + 1)
                if len(raw) != size:
                    raise ValueError("A raster changed size during export.")
                cache[name] = raw
                remaining -= len(raw)
                entry = {"path": name, "bytes": len(raw), "sha256": hashlib.sha256(raw).hexdigest()}
            else:
                entry = _stream_entry(name, stream, size)
        entries.append(entry)
    return sorted(entries, key=lambda entry: entry["path"])


def _stream_entry(name, stream, size):
    if name == MAP_METADATA_NAME:
        raw = stream.read(MAP_METADATA_MAX_BYTES + 1)
        parse_map_label(raw)
        return {"path": name, "bytes": len(raw), "sha256": hashlib.sha256(raw).hexdigest()}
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


def _write_member(bundle: ZipFile, entry: dict, source: Path | CachedPinImage, plain: PlainDirectories) -> None:
    digest = hashlib.sha256()
    size = 0
    with _open_source(entry["path"], source, plain) as (stream, _), \
            bundle.open(_member(entry["path"], entry["bytes"]), "w") as output:
        while chunk := stream.read(CHUNK):
            checkpoint()
            size += len(chunk)
            if size > entry["bytes"]:
                raise ValueError("A source file grew during export.")
            digest.update(chunk)
            output.write(chunk)
    if size != entry["bytes"] or digest.hexdigest() != entry["sha256"]:
        raise ValueError("A source file changed during export.")


def write_package(output: Path, metadata: dict, files: dict[str, Path | CachedPinImage]) -> dict:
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
    cache = {}
    inventory["files"] = file_entries(files, cache)
    manifest = canonical_json(inventory)
    expanded = len(manifest) + sum(entry["bytes"] for entry in inventory["files"])
    if len(manifest) > MAX_INVENTORY_BYTES or expanded > MAX_EXPANDED_BYTES:
        raise ValueError("Package expanded size is outside its limit.")
    output = ordinary_path(output, directory=True)
    with TemporaryDirectory(prefix=".datapack-build-", dir=output) as scratch:
        archive = Path(scratch) / "package.zip"
        with ZipFile(archive, "x", allowZip64=False) as bundle:
            plain = PlainDirectories()
            bundle.writestr(_member(INVENTORY_NAME, len(manifest)), manifest)
            for entry in inventory["files"]:
                checkpoint()
                name = entry["path"]
                if name in cache:
                    bundle.writestr(_member(name, entry["bytes"]), cache.pop(name))
                else:
                    _write_member(bundle, entry, files[name], plain)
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
