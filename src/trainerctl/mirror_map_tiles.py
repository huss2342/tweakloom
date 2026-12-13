"""Derive file-only raster tiles from local PMTiles v3 archives.

Uses Protomaps' official Python directory and Hilbert tile-ID codec. Sources
are opened read-only; derived files and their completion manifest live under
the generated catalog. No HTTP reader or external decompressor is used.
"""
from __future__ import annotations

import gzip
import hashlib
import io
import json
import os
import re
import stat
import tempfile
import zlib
from pathlib import Path

from .files import PlainDirectories, require_plain_path

MAX_TILES = 200_000
MAX_TILE_BYTES = 32 * 1024 * 1024
MAX_EXTRACTED_BYTES = 2 * 1024 * 1024 * 1024
MAX_DIRECTORIES = 4096
MAX_DIRECTORY_ENTRIES = 200_000
# Combined encoded input and expanded directory bytes across the whole tree.
MAX_DIRECTORY_BYTES = 64 * 1024 * 1024
MAX_VERIFIED_SOURCE_BYTES = 4 * 1024 * 1024 * 1024
MAX_VERIFIED_RASTER_READ_BYTES = 2 * 1024 * 1024 * 1024
MAX_VERIFIED_MANIFEST_BYTES = 64 * 1024 * 1024
HASH_CHUNK_BYTES = 1024 * 1024
CACHE_VERSION = 1


class MapTileError(ValueError):
    """An archive cannot supply supported offline raster tiles."""


class _TileLimit(MapTileError):
    """The selected range has more than MAX_TILES tiles; fewer zooms may fit."""


def effective_tile_source(metadata: object, coverage_kind: str | None = None,
                          selection: object = None) -> dict:
    """Resolve the acquisition source contract without reading or changing data.

    Explicit XYZ sources default to XYZ regardless of legacy ``tmsEnabled``.
    Legacy sources use z/y/x URLs for XYZ and z/x/y URLs for TMS. A bound saved
    PMTiles selection wins over coverage; older manifests retain the selected
    fallback through their XYZ coverage kind. Nested zooms override metadata.
    """
    if not isinstance(metadata, dict):
        return {}
    source = metadata.get("tileSource")
    legacy = source is None
    if legacy:
        tms = bool(metadata.get("tmsEnabled"))
        base = metadata.get("baseTilePath")
        template = None
        if isinstance(base, str) and base:
            template = base.rstrip("/") + ("/{z}/{x}/{y}.webp" if tms else "/{z}/{y}/{x}.webp")
        source = {"type": "xyz", "scheme": "tms" if tms else "xyz", "urlTemplate": template}
    if not isinstance(source, dict):
        return {}
    if source.get("type") == "pmtiles":
        bound = (isinstance(selection, dict) and bool(source.get("url"))
                 and selection.get("primaryUrl") == source["url"]
                 and type(selection.get("fallback")) is bool)
        use_fallback = selection["fallback"] if bound else coverage_kind == "xyz"
        fallback = source.get("fallback")
        if use_fallback and isinstance(fallback, dict) and fallback.get("type") == "xyz":
            source = fallback
    result = dict(source, legacy=legacy)
    for field in ("minZoom", "maxZoom"):
        if result.get(field) is None:
            result[field] = metadata.get(field)
    if source.get("type") == "xyz":
        result["scheme"] = source.get("scheme") or "xyz"
    return result


def _valid_cache(cached: object, target: Path, fingerprint: str,
                 low: int, high: int, extension: str) -> bool:
    """Validate the entire derived manifest before exposing it to a viewer."""
    if not isinstance(cached, dict) or cached.get("fingerprint") != fingerprint:
        return False
    if any(type(cached.get(field)) is not int or cached[field] != expected
           for field, expected in (("minZoom", low), ("maxZoom", high))):
        return False
    tiles, sizes, total = cached.get("tiles"), cached.get("sizes"), cached.get("bytes")
    if (not isinstance(tiles, dict) or not 0 < len(tiles) <= MAX_TILES
            or not isinstance(sizes, dict) or sizes.keys() != tiles.keys()
            or type(total) is not int or not 0 < total <= MAX_EXTRACTED_BYTES):
        return False
    observed = 0
    checked = PlainDirectories()
    for key, relative in tiles.items():
        z, x, y = map(int, key.split("/"))
        size = sizes[key]
        if (not low <= z <= high or not (0 <= x < 2 ** z and 0 <= y < 2 ** z)
                or key != f"{z}/{x}/{y}" or relative != f"{key}.{extension}"
                or type(size) is not int or not 0 < size <= MAX_TILE_BYTES):
            return False
        if _cached_size(target / relative, checked) != size:
            return False
        observed += size
    return observed == total


def _cached_size(path: Path, checked: PlainDirectories) -> int | None:
    """Size of an ordinary, unshared cache leaf; None when it is absent.

    Same admission rules as _cache_leaf. One validation pass observes a
    quiescent cache, so each tile directory's ancestry is checked once and
    every tile leaf is still inspected. Rewalking every ancestor per tile cost
    about 22 lstat calls per tile without a stronger concurrent-writer guarantee.
    """
    checked.require(path.parent)
    try:
        info = path.lstat()
    except FileNotFoundError:
        return None
    if stat.S_ISLNK(info.st_mode) or getattr(info, "st_file_attributes", 0) & 0x400:
        raise ValueError(f"links/junctions are not allowed: {path}")
    if not stat.S_ISREG(info.st_mode) or info.st_nlink != 1:
        raise MapTileError("PMTiles cache destination must be an ordinary single-link file")
    return info.st_size


def _directory(path: Path) -> None:
    """Create cache directories without following a pre-existing link."""
    if not path.exists():
        _directory(path.parent)
        path.mkdir(exist_ok=True)
    require_plain_path(path)


def _cache_leaf(path: Path) -> bool:
    """Admit only an absent leaf or an ordinary, unshared cache file."""
    require_plain_path(path.parent)
    try:
        require_plain_path(path)
    except FileNotFoundError:
        return False
    info = path.lstat()
    if not stat.S_ISREG(info.st_mode) or info.st_nlink != 1:
        raise MapTileError("PMTiles cache destination must be an ordinary single-link file")
    return True


def _write_cache(path: Path, data: bytes) -> None:
    """Complete a private sibling before replacing a checked cache leaf."""
    _cache_leaf(path)
    temporary = None
    try:
        with tempfile.NamedTemporaryFile(mode="wb", dir=path.parent,
                                         prefix=f".{path.name}.", suffix=".tmp",
                                         delete=False) as stream:
            temporary = Path(stream.name)
            stream.write(data)
        _cache_leaf(path)
        os.replace(temporary, path)
    finally:
        if temporary is not None:
            temporary.unlink(missing_ok=True)


def _decode_directory(raw: bytes, *, compressed: bool, byte_limit: int,
                      entry_limit: int) -> tuple[list, int]:
    """Bound gzip expansion and uint64 fields before the official allocation."""
    from pmtiles.tile import deserialize_directory

    if compressed:
        with gzip.GzipFile(fileobj=io.BytesIO(raw)) as stream:
            decoded = stream.read(byte_limit + 1)
    else:
        decoded = raw
    if len(decoded) > byte_limit:
        raise MapTileError("PMTiles directory extraction exceeds byte limit")
    stream = io.BytesIO(decoded)

    def varint() -> int:
        value = 0
        for shift in range(0, 70, 7):
            octet = stream.read(1)
            if not octet:
                raise MapTileError("truncated PMTiles directory integer")
            byte = octet[0]
            if shift == 63 and byte > 1:
                break
            value |= (byte & 127) << shift
            if not byte & 128:
                return value
        raise MapTileError("invalid PMTiles directory integer")

    count = varint()
    if count > entry_limit:
        raise MapTileError("PMTiles directory extraction exceeds entry limit")
    # Four columns, each with one uint64 varint per entry. Check the count
    # before either looping or letting the codec allocate Entry objects.
    if count > (len(decoded) - stream.tell()) // 4:
        raise MapTileError("truncated PMTiles directory columns")
    for _ in range(count * 4):
        varint()
    if stream.read(1):
        raise MapTileError("invalid PMTiles directory trailing data")
    normalized = raw if compressed else gzip.compress(decoded)
    return deserialize_directory(normalized), len(decoded)


def _identity(info) -> tuple:
    # Windows stat/fstat can expose different ctime semantics. Compare ctime
    # only within the same API while retaining cross-API file/size/mtime checks.
    return (info.st_dev, info.st_ino, info.st_size, info.st_mtime_ns)


def _metadata(info) -> tuple:
    return (*_identity(info), info.st_ctime_ns)


def _sha256_file(path: Path, size: int, limit: int) -> str:
    """Hash exactly the admitted bytes, rejecting changed identities or sizes."""
    if not 0 <= size <= limit:
        raise MapTileError("PMTiles verification exceeds byte limit")
    if not _cache_leaf(path):
        raise MapTileError("PMTiles verified cache file unavailable")
    before = path.stat()
    if before.st_size != size:
        raise MapTileError("PMTiles verified cache file size changed")
    digest = hashlib.sha256()
    with path.open("rb") as source:
        opened = os.fstat(source.fileno())
        if _identity(opened) != _identity(before):
            raise MapTileError("PMTiles verification file changed")
        remaining = size
        while remaining:
            data = source.read(min(HASH_CHUNK_BYTES, remaining))
            if not data:
                raise MapTileError("PMTiles verification file truncated")
            digest.update(data)
            remaining -= len(data)
        if _metadata(os.fstat(source.fileno())) != _metadata(opened):
            raise MapTileError("PMTiles verification file changed")
    _cache_leaf(path)
    if _metadata(path.stat()) != _metadata(before):
        raise MapTileError("PMTiles verification file changed")
    return digest.hexdigest()


def _verified_json(path: Path, limit: int) -> dict:
    try:
        if not _cache_leaf(path):
            raise MapTileError("PMTiles verified cache metadata unavailable")
        before = path.stat()
        if before.st_size > limit:
            raise MapTileError("PMTiles verified cache metadata unavailable or exceeds limit")
        with path.open("rb") as stream:
            opened = os.fstat(stream.fileno())
            if _identity(opened) != _identity(before):
                raise MapTileError("PMTiles verified cache metadata changed")
            data = stream.read(before.st_size)
            if len(data) != before.st_size or _metadata(os.fstat(stream.fileno())) != _metadata(opened):
                raise MapTileError("PMTiles verified cache metadata changed")
        _cache_leaf(path)
        if _metadata(path.stat()) != _metadata(before):
            raise MapTileError("PMTiles verified cache metadata changed")
        value = json.loads(data)
        if not isinstance(value, dict):
            raise ValueError("invalid object")
        return value
    except (OSError, ValueError, TypeError, RecursionError) as exc:
        raise MapTileError("PMTiles verified cache metadata unavailable or invalid") from exc


def _verified_owner(target: Path, owner: dict, rebuild: bool) -> None:
    """Claim only a newly created entry; existing entries need intact ownership."""
    marker = target / "owner.json"
    if rebuild and not target.exists():
        _directory(target.parent)
        target.mkdir()  # Exclusive: never claim an existing unknown directory.
        require_plain_path(target)
        _write_cache(marker, json.dumps(owner, separators=(",", ":")).encode("utf-8"))
    else:
        observed = _verified_json(marker, 4096)
        if json.dumps(observed, sort_keys=True) != json.dumps(owner, sort_keys=True):
            raise MapTileError("PMTiles verified cache ownership mismatch")


def _verify_tiles(cached: dict, target: Path, fingerprint: str, low: int,
                  high: int, extension: str, source_receipt: dict) -> None:
    hashes = cached.get("tile_sha256")
    recorded_source = cached.get("source")
    if (type(cached.get("schema_version")) is not int or cached["schema_version"] != 2
            or not isinstance(recorded_source, dict) or type(recorded_source.get("bytes")) is not int
            or recorded_source != source_receipt
            or not _valid_cache(cached, target, fingerprint, low, high, extension)
            or not isinstance(hashes, dict) or hashes.keys() != cached["tiles"].keys()
            or any(not isinstance(value, str) or not re.fullmatch(r"[0-9a-f]{64}", value)
                   for value in hashes.values())):
        raise MapTileError("PMTiles verified cache receipt mismatch")
    for key, relative in cached["tiles"].items():
        if _sha256_file(target / relative, cached["sizes"][key], MAX_TILE_BYTES) != hashes[key]:
            raise MapTileError("PMTiles verified cache tile hash mismatch")


def extract_pmtiles(archive: Path, cache_root: Path, min_zoom: int,
                    max_zoom: int, *, verify_cache: bool = False,
                    expected_source_sha256: str | None = None,
                    rebuild_verified: bool = False) -> tuple[Path, dict]:
    """Extract one selected map's declared zoom range, reusing complete caches.

    Return cache directory and manifest. ``tiles`` maps canonical screen XYZ
    keys to local raster paths. Header compression is independent from tile
    compression; PMTiles coordinates are XYZ regardless of legacy TMS metadata.
    Unsupported/corrupt input raises MapTileError, never a success-shaped cache.
    Explicit verification requires an independent source pin and scans only the
    separate v2 namespace. It is read-only unless rebuild_verified is explicit.
    Default extraction/reuse retains its original availability-only behavior.

    When the declared range exceeds a directory-walk budget (MAX_TILES or a
    directory limit), default extraction caps it at the highest complete range
    ``min..N`` that fits the unchanged budgets; the manifest's maxZoom is N, so
    viewers never offer zooms without tiles. Ranges that fit are unaffected.
    Verification keeps its explicit range and refuses instead.
    """
    try:
        from pmtiles.reader import Reader
        from pmtiles.tile import Compression, TileType, tileid_to_zxy
    except ImportError as exc:
        raise MapTileError("PMTiles raster extraction requires pmtiles==3.7.0") from exc

    try:
        if type(verify_cache) is not bool or type(rebuild_verified) is not bool:
            raise MapTileError("invalid PMTiles verification mode")
        if verify_cache:
            if (not isinstance(expected_source_sha256, str)
                    or not re.fullmatch(r"[0-9a-fA-F]{64}", expected_source_sha256)):
                raise MapTileError("PMTiles verification requires a source SHA-256 pin")
            expected_source_sha256 = expected_source_sha256.lower()
            if (type(min_zoom) is not int or type(max_zoom) is not int
                    or not 0 <= min_zoom <= max_zoom <= 26):
                raise MapTileError("invalid PMTiles verification zoom range")
        elif rebuild_verified or expected_source_sha256 is not None:
            raise MapTileError("source pin and rebuild require explicit PMTiles verification")
        require_plain_path(archive)
        archive_stat = archive.stat()
        if verify_cache:
            if not stat.S_ISREG(archive_stat.st_mode) or archive_stat.st_nlink != 1:
                raise MapTileError("PMTiles verification requires an ordinary single-link source")
            if archive_stat.st_size > MAX_VERIFIED_SOURCE_BYTES:
                raise MapTileError("PMTiles source verification exceeds byte limit")
        with archive.open("rb") as source:
            opened_source = os.fstat(source.fileno()) if verify_cache else None
            if verify_cache and _identity(opened_source) != _identity(archive_stat):
                raise MapTileError("PMTiles source changed during verification")
            header_bytes = source.read(127)
            if len(header_bytes) != 127 or header_bytes[:8] != b"PMTiles\x03":
                raise MapTileError("invalid PMTiles v3 archive")

            def read(offset: int, length: int) -> bytes:
                if offset < 0 or length < 0 or offset + length > archive_stat.st_size:
                    raise MapTileError("truncated PMTiles archive")
                source.seek(offset)
                result = source.read(length)
                if len(result) != length:
                    raise MapTileError("truncated PMTiles archive")
                return result

            header = Reader(read).header()
            formats = {TileType.PNG: "png", TileType.JPEG: "jpg",
                       TileType.WEBP: "webp", TileType.AVIF: "avif"}
            extension = formats.get(header["tile_type"])
            if extension is None:
                raise MapTileError("PMTiles tile type is not a supported raster image")
            if header["internal_compression"] not in (Compression.NONE, Compression.GZIP):
                raise MapTileError("unsupported PMTiles directory compression (requires none or gzip)")
            if header["tile_compression"] not in (Compression.NONE, Compression.GZIP):
                raise MapTileError("unsupported PMTiles raster compression (requires none or gzip)")
            low, high = max(min_zoom, header["min_zoom"]), min(max_zoom, header["max_zoom"])
            if not 0 <= low <= high <= 26:
                raise MapTileError("PMTiles has no supported tiles in the declared zoom range")

            def default_entry(top: int) -> tuple[str, Path]:
                fingerprint = hashlib.sha256(header_bytes +
                    f"{CACHE_VERSION}:{archive.parts[-4:]}:{archive_stat.st_size}:{archive_stat.st_mtime_ns}:{low}:{top}".encode()).hexdigest()[:24]
                return fingerprint, Path(cache_root) / fingerprint

            fingerprint, target = default_entry(high)
            source_receipt = None
            if verify_cache:
                actual = _sha256_file(archive, archive_stat.st_size, MAX_VERIFIED_SOURCE_BYTES)
                if actual != expected_source_sha256:
                    raise MapTileError("PMTiles source SHA-256 mismatch")
                source_receipt = {"sha256": actual, "bytes": archive_stat.st_size}
                fingerprint = hashlib.sha256(f"verified-v2:{actual}:{low}:{high}".encode()).hexdigest()[:24]
                target = Path(cache_root) / "verified-v2" / fingerprint
                owner = {"kind": "tweakloom-verified-pmtiles", "schema_version": 2,
                         "fingerprint": fingerprint, "source": source_receipt,
                         "minZoom": low, "maxZoom": high}
                _verified_owner(target, owner, rebuild_verified)
            manifest_path = target / "manifest.json"
            if verify_cache and not rebuild_verified:
                cached = _verified_json(manifest_path, MAX_VERIFIED_MANIFEST_BYTES)
                _verify_tiles(cached, target, fingerprint, low, high, extension, source_receipt)
                require_plain_path(archive)
                if (_metadata(os.fstat(source.fileno())) != _metadata(opened_source)
                        or _metadata(archive.stat()) != _metadata(archive_stat)):
                    raise MapTileError("PMTiles source changed during verification")
                return target, cached

            def reusable(target: Path, fingerprint: str, top: int) -> dict | None:
                manifest_path = target / "manifest.json"
                if not manifest_path.exists():
                    return None
                _cache_leaf(manifest_path)
                try:
                    require_plain_path(manifest_path)
                    if manifest_path.stat().st_size <= 32 * 1024 * 1024:
                        cached = json.loads(manifest_path.read_text(encoding="utf-8"))
                        if _valid_cache(cached, target, fingerprint, low, top, extension):
                            return cached
                except (OSError, ValueError, KeyError, TypeError, AttributeError):
                    pass  # A missing/corrupt derived cache is rebuilt from source.
                return None

            def selected(top: int, with_tiles: bool = True):
                """Walk the directory tree in archive order under fresh budgets.

                Without tiles only directories are read; every directory and
                selected-tile limit is still enforced at the same point.
                """
                first_tile = ((1 << (2 * low)) - 1) // 3
                last_tile = ((1 << (2 * (top + 1))) - 1) // 3
                visited = set()
                directory_bytes = directory_entries = selected_tiles = 0

                def visit(offset: int, length: int, depth: int = 0):
                    nonlocal directory_bytes, directory_entries, selected_tiles
                    if depth > 3 or (offset, length) in visited or length > MAX_TILE_BYTES:
                        raise MapTileError("invalid PMTiles directory tree")
                    if len(visited) >= MAX_DIRECTORIES:
                        raise MapTileError("PMTiles directory extraction exceeds directory limit")
                    remaining_bytes = MAX_DIRECTORY_BYTES - directory_bytes
                    if length >= remaining_bytes:
                        raise MapTileError("PMTiles directory extraction exceeds byte limit")
                    visited.add((offset, length))
                    raw = read(offset, length)
                    entries, decoded_bytes = _decode_directory(
                        raw, compressed=header["internal_compression"] == Compression.GZIP,
                        byte_limit=min(MAX_TILE_BYTES, remaining_bytes - length),
                        entry_limit=MAX_DIRECTORY_ENTRIES - directory_entries)
                    directory_bytes += length + decoded_bytes
                    directory_entries += len(entries)
                    for index, entry in enumerate(entries):
                        if (entry.offset < 0 or entry.length <= 0
                                or entry.tile_id + entry.run_length >= 1 << 64
                                or (index and entry.tile_id <= entries[index - 1].tile_id)):
                            raise MapTileError("invalid PMTiles directory entry")
                        if entry.run_length == 0:
                            end = entries[index + 1].tile_id if index + 1 < len(entries) else last_tile
                            if entry.tile_id >= last_tile or end <= first_tile:
                                continue
                            yield from visit(header["leaf_directory_offset"] + entry.offset,
                                             entry.length, depth + 1)
                        else:
                            start = max(first_tile, entry.tile_id)
                            end = min(last_tile, entry.tile_id + entry.run_length)
                            selected_tiles += max(0, end - start)
                            if selected_tiles > MAX_TILES:
                                raise _TileLimit("PMTiles raster extraction exceeds tile limit")
                            if with_tiles:
                                for tile_id in range(start, end):
                                    yield tile_id, entry

                return visit(header["root_offset"], header["root_length"])

            def walk(top: int) -> None:
                for _ in selected(top, with_tiles=False):
                    pass

            def extract(write: bool):
                tiles, sizes, hashes = {}, {}, {}
                total = 0
                encoded_raster_bytes = 0
                prepared = {target}
                for tile_id, entry in selected(high):
                    z, x, y = tileid_to_zxy(tile_id)
                    if len(tiles) >= MAX_TILES or entry.length > MAX_TILE_BYTES:
                        raise MapTileError("PMTiles raster extraction exceeds tile limit")
                    if verify_cache:
                        encoded_raster_bytes += entry.length
                        if encoded_raster_bytes > MAX_VERIFIED_RASTER_READ_BYTES:
                            raise MapTileError("PMTiles verified raster reads exceed byte limit")
                    data = read(header["tile_data_offset"] + entry.offset, entry.length)
                    if header["tile_compression"] == Compression.GZIP:
                        # Bound decompression before allocating the entire result.
                        with gzip.GzipFile(fileobj=io.BytesIO(data)) as compressed:
                            data = compressed.read(MAX_TILE_BYTES + 1)
                    total += len(data)
                    if not data or len(data) > MAX_TILE_BYTES or total > MAX_EXTRACTED_BYTES:
                        raise MapTileError("PMTiles raster extraction exceeds byte limit")
                    key = f"{z}/{x}/{y}"
                    relative = f"{key}.{extension}"
                    if write:
                        path = target / relative
                        if path.parent not in prepared:
                            _directory(path.parent)
                            prepared.add(path.parent)
                        _write_cache(path, data)
                    tiles[key], sizes[key] = relative, len(data)
                    if write and verify_cache:
                        digest = hashlib.sha256(data).hexdigest()
                        if _sha256_file(path, len(data), MAX_TILE_BYTES) != digest:
                            raise MapTileError("PMTiles verified cache writeback hash mismatch")
                        hashes[key] = digest
                return tiles, sizes, hashes, total

            walked = False
            if not verify_cache:
                cached = reusable(target, fingerprint, high)
                if cached is not None:
                    return target, cached
                # Over budget: keep the highest complete zoom range that fits.
                # Zooms are contiguous in archive order, so each narrower walk
                # reads a prefix of the wider one. Nothing fitting, or another
                # error, leaves the declared range to the checks below.
                top = high
                while True:
                    try:
                        walk(top)
                    except _TileLimit:
                        if top > low:
                            top -= 1
                            continue
                        top = high
                    except Exception:
                        pass
                    else:
                        walked = True
                    break
                if top != high:
                    high = top
                    fingerprint, target = default_entry(high)
                    manifest_path = target / "manifest.json"
                    cached = reusable(target, fingerprint, high)
                    if cached is not None:
                        return target, cached
            _directory(target)
            if _cache_leaf(manifest_path):
                manifest_path.unlink()
            # An archive that selects too many tiles, or has a damaged directory,
            # fails part-way through extraction, after writing every earlier tile,
            # and would repeat that work on every refresh. The directories alone
            # reveal it. Then replay the extraction without writing, so the first
            # error raised is exactly the one a writing pass would have raised.
            if not walked:
                try:
                    walk(high)
                except Exception:
                    extract(write=False)
            tiles, sizes, hashes, total = extract(write=True)
            if not tiles:
                raise MapTileError("PMTiles contains no raster tiles in the declared zoom range")
            result = {"fingerprint": fingerprint, "tiles": tiles, "sizes": sizes,
                      "minZoom": low, "maxZoom": high, "bytes": total}
            if verify_cache:
                require_plain_path(archive)
                if (_metadata(os.fstat(source.fileno())) != _metadata(opened_source)
                        or _metadata(archive.stat()) != _metadata(archive_stat)):
                    raise MapTileError("PMTiles source changed during verification")
                result.update(schema_version=2, source=source_receipt, tile_sha256=hashes)
            # Written last: interrupted extraction never produces a complete cache.
            encoded_manifest = json.dumps(result, separators=(",", ":")).encode("utf-8")
            if verify_cache and len(encoded_manifest) > MAX_VERIFIED_MANIFEST_BYTES:
                raise MapTileError("PMTiles verified manifest exceeds byte limit")
            _write_cache(manifest_path, encoded_manifest)
            return target, result
    except MapTileError:
        raise
    except (OSError, ValueError, KeyError, TypeError, EOFError, OverflowError, zlib.error) as exc:
        raise MapTileError("invalid or unavailable PMTiles raster archive") from exc
