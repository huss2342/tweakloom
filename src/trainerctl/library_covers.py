"""Locally saved Steam store art and Steam app IDs for catalog titles.

Covers are optional, Git-ignored library data under
``data/library/covers/<stable-id>/`` written by Sync's ``tools/fetch_covers.py``. Page
generation reads only the local index and files; it never opens the network.
Anything missing, malformed or redirected falls back to the existing artwork.
The OS lease helpers below keep a cover fetch and Sync Library from overlapping.
"""
from __future__ import annotations

import errno
import json
import os
import re
import stat
from pathlib import Path

from .files import reject_link, require_plain_path
# Shared layout names (re-exported: Sync's cover fetcher and refresh_library import them from here).
from .library_layout import (COVER_INDEX, COVER_LEASE, COVER_LEASE_MAX_BYTES, COVERS_DIR,  # noqa: F401
                             RAW_CATALOG_PATH, SYNC_GUARD, SYNC_GUARD_MAX_BYTES)
from .mirror_catalog import STABLE_ID_RE

COVER_INDEX_VERSION = 1
COVER_SOURCE = "steam-store-cdn"
# Steam store file names, kept verbatim so each folder mirrors the store layout.
COVER_FILES = ("header.jpg", "capsule_616x353.jpg", "library_600x900.jpg")
# Tile and hero frames use aspect-ratio 2.12; header.jpg (460x215) matches it.
TILE_PREFERENCE = ("header.jpg", "capsule_616x353.jpg")
# Optional Steam library art, saved only for titles installed through Steam:
# library_hero.jpg (wide banner, 1920x620 from the store CDN) and logo.png
# (transparent title logo, 640x360 canvas). Steam has no logo for some games,
# so a gap is normal. A gap is asked again after ART_RETRY_DAYS.
ART_FILES = {"hero": "library_hero.jpg", "logo": "logo.png"}
ART_RETRY_DAYS = 30
ALL_FILES = COVER_FILES + tuple(ART_FILES.values())
MAX_INDEX_BYTES = 64 << 20
MAX_RAW_CATALOG_BYTES = 512 << 20
MAX_STEAM_IDS_PER_TITLE = 16
STEAM_APP_ID = re.compile(r"[1-9][0-9]{0,9}")
_WINDOWS_RESERVED = frozenset({"con", "prn", "aux", "nul", *(f"com{n}" for n in range(1, 10)),
                               *(f"lpt{n}" for n in range(1, 10))})


def safe_folder_id(stable_id: object) -> bool:
    """A stable ID usable as one plain Windows folder name."""
    return (isinstance(stable_id, str) and STABLE_ID_RE.fullmatch(stable_id) is not None
            and stable_id not in _WINDOWS_RESERVED)


def read_json_file(path: Path, limit: int):
    """Parse one ordinary, link-free JSON file; None when absent."""
    try:
        require_plain_path(path)
    except FileNotFoundError:
        return None
    info = path.stat()
    if not stat.S_ISREG(info.st_mode):
        raise ValueError(f"not an ordinary file: {path}")
    if info.st_size > limit:
        raise ValueError(f"file exceeds its size limit: {path}")
    with open(path, "rb") as handle:
        data = handle.read(limit + 1)
    if len(data) > limit:
        raise ValueError(f"file exceeds its size limit: {path}")
    return json.loads(data.decode("utf-8"))


def steam_app_ids_by_source(raw: object) -> dict[str, list[str]]:
    """Source title ID -> unique Steam app IDs, Steam-platform variants first."""
    if not isinstance(raw, dict):
        return {}
    titles, games = raw.get("titles"), raw.get("games")
    if not isinstance(titles, dict) or not isinstance(games, dict):
        return {}
    result: dict[str, list[str]] = {}
    for source_id, record in titles.items():
        game_ids = record.get("gameIds") if isinstance(record, dict) else None
        if not isinstance(game_ids, list):
            continue
        variants = [games.get(str(game_id)) for game_id in game_ids
                    if isinstance(game_id, (str, int)) and not isinstance(game_id, bool)]
        variants = [variant for variant in variants if isinstance(variant, dict)]
        # Stable sort: the Steam store entry decides the primary app ID.
        variants.sort(key=lambda variant: variant.get("platformId") != "steam")
        ids: list[str] = []
        for variant in variants:
            correlations = variant.get("correlationIds")
            for value in correlations if isinstance(correlations, list) else ():
                if not isinstance(value, str) or not value.startswith("steam:"):
                    continue
                app_id = value[len("steam:"):]
                if STEAM_APP_ID.fullmatch(app_id) and app_id not in ids:
                    ids.append(app_id)
        if ids:
            result[str(source_id)] = ids[:MAX_STEAM_IDS_PER_TITLE]
    return result


def steam_app_ids(mirror_root: Path, source_ids: dict[str, str]) -> dict[str, list[str]]:
    """Stable ID -> Steam app IDs for the given titles; empty when the catalog is unreadable."""
    try:
        raw = read_json_file(Path(mirror_root) / RAW_CATALOG_PATH, MAX_RAW_CATALOG_BYTES)
    except (OSError, ValueError):
        return {}
    by_source = steam_app_ids_by_source(raw)
    return {stable_id: by_source[source_id] for stable_id, source_id in source_ids.items()
            if source_id in by_source}


def validate_index(document: object) -> dict:
    """The index's title map, or ValueError when the document is not a cover index."""
    if (not isinstance(document, dict) or document.get("version") != COVER_INDEX_VERSION
            or type(document.get("version")) is not int
            or document.get("source") != COVER_SOURCE or not isinstance(document.get("titles"), dict)):
        raise ValueError("cover index has an unsupported format")
    return document["titles"]


def _indexed_titles(mirror_root: Path, source_ids: dict[str, str]):
    """(stable ID, entry files, covers root) for index entries of current titles."""
    covers_root = Path(mirror_root) / COVERS_DIR
    try:
        titles = validate_index(read_json_file(covers_root / COVER_INDEX, MAX_INDEX_BYTES))
    except (OSError, ValueError, TypeError, AttributeError):
        return
    for stable_id, entry in titles.items():
        source_id = source_ids.get(stable_id)
        # A stale alias must not show another title's art after an identity reset.
        if (source_id is None or not safe_folder_id(stable_id) or not isinstance(entry, dict)
                or entry.get("source_title_id") != source_id or not isinstance(entry.get("files"), dict)):
            continue
        yield stable_id, entry["files"], covers_root


def _saved(covers_root: Path, stable_id: str, files: dict, name: str) -> bool:
    """The indexed file exists as a plain file of its recorded size."""
    record = files.get(name)
    size = record.get("bytes") if isinstance(record, dict) else None
    if type(size) is not int or size <= 0:
        return False
    directory = covers_root / stable_id
    path = directory / name
    try:
        reject_link(directory)
        reject_link(path)
        info = path.stat()
    except (OSError, ValueError):
        return False
    return stat.S_ISREG(info.st_mode) and info.st_size == size


def tile_covers(mirror_root: Path, source_ids: dict[str, str]) -> dict[str, str]:
    """Stable ID -> library-relative tile art for verified local covers."""
    result: dict[str, str] = {}
    for stable_id, files, covers_root in _indexed_titles(mirror_root, source_ids):
        for name in TILE_PREFERENCE:
            if _saved(covers_root, stable_id, files, name):
                result[stable_id] = f"{COVERS_DIR}/{stable_id}/{name}"
                break
    return result


def title_art(mirror_root: Path, source_ids: dict[str, str]) -> dict[str, dict[str, str]]:
    """Stable ID -> {"hero"|"logo": library-relative path} for saved library art.

    Only installed Steam games get this art, and Steam has no logo for some
    games, so a title can have one, both or neither. Paths are relative to the
    library folder, like ``tile_covers``.
    """
    result: dict[str, dict[str, str]] = {}
    for stable_id, files, covers_root in _indexed_titles(mirror_root, source_ids):
        art = {kind: f"{COVERS_DIR}/{stable_id}/{name}" for kind, name in ART_FILES.items()
               if _saved(covers_root, stable_id, files, name)}
        if art:
            result[stable_id] = art
    return result

# ---------------------------------------------------------------- leases
# One OS lease protocol shared with the optional Sync Library toolkit (.sync):
# a nonblocking lock on byte 0 of a plain marker file. The kernel drops the lock
# when its holder exits, so a marker left by a crash never blocks anyone, and
# markers are never deleted. Sync holds SYNC_GUARD for its whole workflow
# (snapshot, harvest, audit, rebuild); a cover fetch holds COVER_LEASE. The
# names and sizes live in library_layout, which the library contract publishes.
_BUSY_ERRNOS = (errno.EACCES, errno.EAGAIN, errno.EDEADLK)


class OsLease:
    """A held lease; release() (or process exit) frees it."""

    def __init__(self, descriptor: int):
        self._descriptor: int | None = descriptor

    def release(self) -> None:
        descriptor, self._descriptor = self._descriptor, None
        if descriptor is None:
            return
        try:
            _unlock(descriptor)
        except OSError:
            pass  # Closing the descriptor drops the lock as well.
        finally:
            os.close(descriptor)

    def __enter__(self) -> "OsLease":
        return self

    def __exit__(self, *_exc) -> None:
        self.release()


def _try_lock(descriptor: int) -> bool:
    try:
        if os.name == "nt":
            import msvcrt
            os.lseek(descriptor, 0, os.SEEK_SET)
            msvcrt.locking(descriptor, msvcrt.LK_NBLCK, 1)
        else:
            import fcntl
            fcntl.flock(descriptor, fcntl.LOCK_EX | fcntl.LOCK_NB)
    except OSError as error:
        if error.errno not in _BUSY_ERRNOS:
            raise
        return False
    return True


def _unlock(descriptor: int) -> None:
    if os.name == "nt":
        import msvcrt
        os.lseek(descriptor, 0, os.SEEK_SET)
        msvcrt.locking(descriptor, msvcrt.LK_UNLCK, 1)
    else:
        import fcntl
        fcntl.flock(descriptor, fcntl.LOCK_UN)


def _check_marker(info: os.stat_result, path: Path, max_bytes: int) -> None:
    if not stat.S_ISREG(info.st_mode) or info.st_nlink != 1 or info.st_size > max_bytes:
        raise ValueError(f"lease marker must be a small plain single-link file: {path}")


def acquire_lease(path: Path, *, create: bool, max_bytes: int) -> OsLease | None:
    """Hold the lease on ``path``; None when another live process holds it.

    ``create=False`` raises FileNotFoundError for an absent marker and opens an
    existing one read-only, so probing another tool's marker never writes it.
    """
    path = Path(path).absolute()
    require_plain_path(path.parent)
    try:
        reject_link(path)
        _check_marker(path.lstat(), path, max_bytes)
    except FileNotFoundError:
        if not create:
            raise
    flags = (os.O_RDWR | os.O_CREAT if create else os.O_RDONLY)
    descriptor = os.open(path, flags | getattr(os, "O_BINARY", 0) | getattr(os, "O_NOFOLLOW", 0), 0o600)
    try:
        info = os.fstat(descriptor)
        reject_link(path)
        if not os.path.samestat(info, path.lstat()):
            raise ValueError(f"lease marker changed while opening it: {path}")
        _check_marker(info, path, max_bytes)
        if _try_lock(descriptor):
            return OsLease(descriptor)
    except BaseException:
        os.close(descriptor)
        raise
    os.close(descriptor)
    return None


def lease_held(path: Path, *, max_bytes: int) -> bool:
    """Whether a live process holds the lease; an absent marker is free."""
    try:
        lease = acquire_lease(path, create=False, max_bytes=max_bytes)
    except FileNotFoundError:
        return False
    if lease is None:
        return True
    lease.release()
    return False
