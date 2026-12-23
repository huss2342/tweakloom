"""Generated application catalog over a read-only research mirror.

The raw mirror is never reorganised or rewritten. This module reads it once and
emits a versioned, indexed application catalog into a Git-ignored output
directory, keeping source IDs, paths and hashes beside every generated record.

Inventory is not verification: a supported-version claim or a present trainer
binary is recorded as such and never promoted to a tested game build.
"""
from __future__ import annotations

import json
import os
import re
import sqlite3
import stat
import tempfile
import unicodedata
import xml.etree.ElementTree as ElementTree
from collections import Counter
from contextlib import ExitStack, closing, contextmanager
from dataclasses import dataclass, field
from datetime import datetime, timezone
from pathlib import Path, PurePosixPath
from uuid import uuid4

from .catalog_publication import (INDEX_NAME, MANIFEST_NAME, CatalogPublication,
                                  CatalogPublicationError, sha256_file)
from .datapacks import MAP_JSON_MAX_BYTES, STEAM_VARIANT_PREFIX, installed_packs, steam_variant_id
from .files import reject_link, require_plain_path
from .local_games import GAME_FILE as LOCAL_GAME_FILE, GAMES_DIR as LOCAL_GAMES_DIR, read_games
from .mirror_map_tiles import effective_tile_source
from .title_identity import (IDENTITY_REPAIR, IDENTITY_VERSION, REFERENCE_ID,
                             TitleIdentities, TitleIdentityError, identity_path)

CATALOG_DIRNAME = "mirror-catalog"
BROWSER_NAME = "browser.html"
MAPS_DIRNAME = "maps"
from .library_layout import DATAPACK_DIR, GAME_RECORD, RAW_CATALOG_PATH, SYNC_GUARD  # noqa: E402,F401 (re-exported)
CATALOG_SCHEMA_VERSION = 3

# Genre id -> display name, so views can label a genre instead of showing "7".
GENRES_NAME = "genres.json"
GENRE_LIMIT = 64
GENRE_NAME_LENGTH = 40

# Coverage vocabulary required by the rebuild guide. A record is never promoted
# by implication: absence of evidence is labelled, not hidden.
GAP_SAVED = "saved"
GAP_UPSTREAM_MISSING = "upstream-missing"
GAP_MALFORMED_SOURCE = "malformed-source"
GAP_UNRESOLVED_TITLE = "unresolved-title"
GAP_NOT_COLLECTED = "not-collected"
GAP_NOT_TESTED = "not-yet-tested"
GAP_LABELS = (
    GAP_SAVED,
    GAP_UPSTREAM_MISSING,
    GAP_MALFORMED_SOURCE,
    GAP_UNRESOLVED_TITLE,
    GAP_NOT_COLLECTED,
    GAP_NOT_TESTED,
)

IMPLEMENTATION_MIRROR = "mirror-reference"
# The `mods` table held the retired owner projects' controls under this value.
# Nothing writes it any more; the table stays so the schema is unchanged.
IMPLEMENTATION_TWEAKLOOM = "tweakloom"

MAPS_SUMMARY = "summary"
MAPS_DEEP = "deep"
MAPS_SKIP = "skip"
MAPS_MODES = (MAPS_SUMMARY, MAPS_DEEP, MAPS_SKIP)

# Confirmed against a stored tile: 256px webp, XYZ addressing on disk.
DEFAULT_TILE_SIZE = 256
COVERAGE_XYZ = "xyz"
COVERAGE_PMTILES = "pmtiles"

# Everything the offline map viewer needs from a map, before it is read.
_EMPTY_RENDER = {
    "min_zoom": None,
    "max_zoom": None,
    "initial_zoom": None,
    "tms": None,
    "tile_size": None,
    "coverage_kind": None,
    "background": None,
    "thumbnail": None,
    "pins_with_coords": None,
    "pins_with_image": None,
}

# Shown verbatim when no index exists yet, so the dashboard can offer the fix.
SUMMARY_COMMANDS = {
    "build": "trainerctl mirror-index build",
    "browse": "trainerctl mirror-index browse",
}


STABLE_ID_RE = re.compile(r"^[a-z][a-z0-9-]{1,62}$")
HEX64_RE = re.compile(r"^[0-9a-f]{64}$")
HEX_COLOR_RE = re.compile(r"^#(?:[0-9a-fA-F]{3}|[0-9a-fA-F]{6}|[0-9a-fA-F]{8})$")
# The mirror sits beside live credentials; nothing matching this is indexed.
SECRET_NAME_RE = re.compile(r"token|secret|credential|passwor|cookie|\.key$|\.pem$", re.I)
UNDEFINED_TOKEN = re.compile(r"undefined", re.I)

# Trainer hotkeys arrive as Windows virtual-key codes, e.g. [[17, 112]].
VK_NAMES = {
    8: "Backspace", 9: "Tab", 13: "Enter", 19: "Pause", 20: "CapsLock", 27: "Esc", 32: "Space",
    33: "PgUp", 34: "PgDn", 35: "End", 36: "Home", 37: "Left", 38: "Up", 39: "Right", 40: "Down",
    44: "PrintScreen", 45: "Insert", 46: "Delete", 91: "Win", 92: "Win", 93: "Menu",
    96: "Num0", 97: "Num1", 98: "Num2", 99: "Num3", 100: "Num4", 101: "Num5",
    102: "Num6", 103: "Num7", 104: "Num8", 105: "Num9",
    106: "Num*", 107: "Num+", 109: "Num-", 110: "Num.", 111: "Num/",
    144: "NumLock", 145: "ScrollLock",
    186: ";", 187: "=", 188: ",", 189: "-", 190: ".", 191: "/", 192: "`",
    219: "[", 220: "\\", 221: "]", 222: "'", 223: "#",
}
VK_MODIFIERS = {16: "Shift", 17: "Ctrl", 18: "Alt", 91: "Win", 92: "Win"}
MODIFIER_ORDER = ("Ctrl", "Alt", "Shift", "Win")


def vk_name(code: int) -> str:
    """Readable name for one virtual-key code."""
    if code in VK_MODIFIERS:
        return VK_MODIFIERS[code]
    if 65 <= code <= 90:
        return chr(code)
    if 48 <= code <= 57:
        return str(code - 48)
    if 112 <= code <= 123:
        return f"F{code - 111}"
    return VK_NAMES.get(code, f"vk{code}")


def format_hotkeys(raw: object) -> str:
    """'[[17, 112], [18, 67]]' -> 'Ctrl+F1 / Alt+C'; unknown shapes degrade to ''."""
    try:
        groups = json.loads(raw) if isinstance(raw, str) else raw
    except (ValueError, TypeError):
        return ""
    if not isinstance(groups, list):
        return ""
    labels = []
    for group in groups:
        codes = group if isinstance(group, list) else [group]
        names = [code for code in codes if isinstance(code, int)]
        if not names:
            continue
        modifiers = [vk_name(code) for code in names if code in VK_MODIFIERS]
        modifiers.sort(key=lambda item: MODIFIER_ORDER.index(item))
        primary = [vk_name(code) for code in names if code not in VK_MODIFIERS]
        text = "+".join(modifiers + primary)
        if text and text not in labels:
            labels.append(text)
    return " / ".join(labels)


class MirrorError(ValueError):
    """Raised when the mirror is missing, unreadable, or structurally unexpected."""


INDEX_SQL = """
CREATE TABLE meta (
  key   TEXT PRIMARY KEY,
  value TEXT NOT NULL
);

CREATE TABLE titles (
  stable_id       TEXT PRIMARY KEY,
  source_title_id TEXT NOT NULL UNIQUE,
  name            TEXT NOT NULL,
  slug            TEXT NOT NULL,
  genre_ids       TEXT NOT NULL,
  variant_count   INTEGER NOT NULL DEFAULT 0,
  trainer_count   INTEGER NOT NULL DEFAULT 0,
  cheat_count     INTEGER NOT NULL DEFAULT 0,
  map_count       INTEGER NOT NULL DEFAULT 0,
  artwork_path    TEXT,
  artwork_sha     TEXT,
  local_mod       TEXT, -- retired owner-project binding: always NULL, kept for the schema
  gap             TEXT NOT NULL,
  source_path     TEXT NOT NULL
);
CREATE INDEX idx_titles_name ON titles(name);

CREATE TABLE variants (
  source_game_id  TEXT PRIMARY KEY,
  source_title_id TEXT NOT NULL,
  stable_id       TEXT NOT NULL,
  platform        TEXT,
  version_path    TEXT,
  updated_utc     TEXT,
  supported_count INTEGER NOT NULL DEFAULT 0,
  players         INTEGER,
  rank            INTEGER,
  cheat_count     INTEGER NOT NULL DEFAULT 0,
  source_path     TEXT NOT NULL
);
CREATE INDEX idx_variants_title ON variants(stable_id);

CREATE TABLE datapack_trainers (
  stable_id  TEXT NOT NULL,
  fingerprint TEXT NOT NULL,
  package_id TEXT NOT NULL,
  object_id  TEXT NOT NULL,
  PRIMARY KEY(stable_id, fingerprint, package_id)
);

CREATE TABLE trainers (
  source_trainer_id TEXT PRIMARY KEY,
  source_game_id    TEXT NOT NULL,
  source_title_id   TEXT NOT NULL,
  stable_id         TEXT NOT NULL,
  loader            TEXT,
  binary_url        TEXT,
  binary_sha        TEXT,
  released_utc      TEXT,
  updated_utc       TEXT,
  supported_count   INTEGER NOT NULL DEFAULT 0,
  cheat_count       INTEGER NOT NULL DEFAULT 0,
  notes             TEXT,
  has_binaries      INTEGER NOT NULL DEFAULT 0,
  gap               TEXT NOT NULL,
  source_path       TEXT NOT NULL
);
CREATE INDEX idx_trainers_title ON trainers(stable_id);

CREATE TABLE cheats (
  id                INTEGER PRIMARY KEY,
  source_trainer_id TEXT NOT NULL,
  stable_id         TEXT NOT NULL,
  uuid              TEXT,
  name              TEXT,
  category          TEXT,
  type              TEXT,
  target            TEXT,
  hotkeys           TEXT,
  label             TEXT
);
CREATE INDEX idx_cheats_title ON cheats(stable_id);
CREATE INDEX idx_cheats_name ON cheats(name);

CREATE TABLE maps (
  source_map_id   TEXT PRIMARY KEY,
  source_title_id TEXT NOT NULL,
  stable_id       TEXT,
  name            TEXT,
  slug            TEXT,
  external_id     TEXT,
  teleport        INTEGER,
  checklist       INTEGER,
  active_dev      INTEGER,
  game_coords     INTEGER,
  updated_utc     TEXT,
  tile_available  INTEGER,
  tile_missing    INTEGER,
  tile_failed     INTEGER,
  tile_pending    INTEGER,
  pin_count       INTEGER,
  category_count  INTEGER,
  min_zoom        INTEGER,
  max_zoom        INTEGER,
  initial_zoom    INTEGER,
  tms             INTEGER,
  tile_size       INTEGER,
  coverage_kind   TEXT,
  background      TEXT,
  thumbnail       TEXT,
  pins_with_coords INTEGER,
  pins_with_image INTEGER,
  source_sha      TEXT,
  gap             TEXT NOT NULL,
  source_path     TEXT
);
CREATE INDEX idx_maps_title ON maps(stable_id);

CREATE TABLE assets (
  id              INTEGER PRIMARY KEY,
  sha             TEXT,
  source_url      TEXT,
  local_path      TEXT,
  kind            TEXT,
  available       INTEGER NOT NULL DEFAULT 0,
  source_title_id TEXT,
  source_game_id  TEXT,
  source_map_id   TEXT,
  gap             TEXT NOT NULL,
  source_path     TEXT NOT NULL
);
CREATE INDEX idx_assets_title ON assets(source_title_id);

CREATE TABLE mods (
  stable_id      TEXT NOT NULL,
  implementation TEXT NOT NULL,
  mod_id         TEXT NOT NULL,
  name           TEXT,
  category       TEXT,
  type           TEXT,
  target         TEXT,
  label          TEXT,
  game_build     TEXT,
  version        TEXT,
  status         TEXT,
  detail         TEXT,
  source_path    TEXT,
  PRIMARY KEY (stable_id, implementation, mod_id)
);
"""


def utcnow_iso() -> str:
    return datetime.now(timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ")


def _parse_utc(value: str) -> datetime | None:
    try:
        return datetime.strptime(value, "%Y-%m-%dT%H:%M:%SZ").replace(tzinfo=timezone.utc)
    except ValueError:
        return None


def slugify(name: object) -> str:
    """Lowercase kebab-case slug, matching the workbench stable-ID convention."""
    text = unicodedata.normalize("NFKD", str(name or ""))
    text = text.encode("ascii", "ignore").decode("ascii").lower()
    text = re.sub(r"[^a-z0-9]+", "-", text).strip("-")
    if len(text) > 63:
        text = text[:63].rstrip("-")
    return text


def reserve_stable_id(name: object, source_title_id: str, used: set[str]) -> str:
    """Mint a unique stable ID; display names never become filesystem paths."""
    base = slugify(name)
    if not STABLE_ID_RE.fullmatch(base):
        base = slugify(f"title-{source_title_id}")
    candidate = base
    suffix = 2
    while candidate in used:
        ending = f"-{suffix}"
        candidate = base[:63 - len(ending)].rstrip("-") + ending
        suffix += 1
    used.add(candidate)
    return candidate


def default_mirror_root(root: Path) -> Path:
    """Application-owned library data, portable with the workbench folder."""
    return Path(root).resolve() / "data" / "library"


def library_available(path: Path) -> bool:
    """Distinguish an absent library from a malformed or redirected tree."""
    try:
        require_plain_path(path)
    except FileNotFoundError:
        return False
    except ValueError as exc:
        raise MirrorError(str(exc)) from exc
    if not path.is_dir():
        raise MirrorError(f"mirror root must be a directory: {path}")
    return True


def library_has_inputs(path: Path) -> bool:
    """An empty folder opened in Explorer is still an empty workspace."""
    if not library_available(path):
        return False
    for entry in path.iterdir():
        if entry.name == '_meta' and library_available(entry):
            for item in entry.iterdir():
                if item.name != Path(SYNC_GUARD).name:
                    return True
                require_plain_path(item)
                if not item.is_file():
                    return True
        elif entry.name == DATAPACK_DIR and library_available(entry):
            for item in entry.iterdir():
                if item.name in ('staging', 'objects', 'retired') and library_available(item):
                    continue
                if item.name == 'refresh-pending.json':
                    require_plain_path(item)
                    if item.is_file():
                        continue
                return True
        else:
            return True
    return False


def default_catalog_dir(root: Path) -> Path:
    """The one generated default output directory; Git-ignored, never packaged."""
    return Path(root).resolve() / ".workbench" / CATALOG_DIRNAME


def map_path_part(value: object, fallback: str) -> str:
    """Keep map slugs and IDs in one filename component."""
    text = re.sub(r"[^a-z0-9-]+", "-", str(value or "").lower()).strip("-")[:64].strip("-")
    return text or fallback


def _as_flag(value) -> int | None:
    return None if value is None else (1 if value else 0)


def _as_int(value) -> int | None:
    """Zoom levels and tile sizes must be small integers, not arbitrary source data."""
    if not _is_number(value) or not -1 < value < 65:
        return None
    return int(value)


def _is_number(value) -> bool:
    return isinstance(value, (int, float)) and not isinstance(value, bool)


def _as_color(value) -> str | None:
    """Only a literal hex colour may reach generated CSS; anything else is dropped."""
    text = str(value or "").strip()
    return text if HEX_COLOR_RE.fullmatch(text) else None


def _is_secret_reference(*candidates: str) -> bool:
    """Credential-shaped references are dropped, never recorded."""
    return any(SECRET_NAME_RE.search(value) for value in candidates if value)


def _is_malformed_reference(*candidates: str) -> bool:
    """'undefined' is a recorded source defect, so it is kept and labelled."""
    return any(UNDEFINED_TOKEN.search(Path(str(value or "").replace("\\", "/")).name)
               for value in candidates)


def _asset_identity(local_path: str) -> str:
    """The content-addressed cache filename is the hash; reuse it, don't rehash."""
    stem = Path(str(local_path or "").replace("\\", "/")).name.rsplit(".", 1)[0].lower()
    return stem if HEX64_RE.fullmatch(stem) else ""


# Cheat Engine table labels, for added trainers (mod_store, mod_overlaps).
# Labels and types only: a Cheat Engine script body is never read out of the table.
TABLE_CATEGORY = "controls"
MAX_TABLE_BYTES = 8 * 1024 * 1024
MAX_TABLE_CONTROLS = 200
CT_LABEL_TAGS = ("ID", "Description", "VariableType", "GroupHeader")


def _clean_ct_label(text: str) -> str:
    """Cheat Engine quotes its own descriptions; keep the label, drop the quoting."""
    value = str(text or "").strip()
    if len(value) > 1 and value[0] == value[-1] and value[0] in "\"'":
        value = value[1:-1]
    return value.strip()


def _control_row(mod_id: str, name: str, *, category: str | None = None,
                 type_: str | None = None, target: str | None = None,
                 label: str | None = None) -> dict | None:
    """One table control, or None when it is credential-shaped or unnamed."""
    if not mod_id or _is_secret_reference(mod_id, name, target or ""):
        return None
    return {
        "mod_id": slugify(mod_id) or mod_id,
        "name": (name or mod_id).strip()[:160],
        "category": (category or TABLE_CATEGORY).strip()[:60] or TABLE_CATEGORY,
        "type": (type_ or "").strip()[:60] or None,
        "target": (target or "").strip()[:160] or None,
        "label": (label or "").strip()[:40] or None,
    }


def read_ct_labels(path: Path) -> list[dict]:
    """Label-only read of a Cheat Engine table; group headers are containers, not controls."""
    try:
        require_plain_path(path)
        if path.stat().st_size > MAX_TABLE_BYTES:
            return []
        raw = path.read_bytes()
        # A real Cheat Engine table has no DTD; refusing one blocks entity expansion.
        if re.search(rb"<!(DOCTYPE|ENTITY)", raw, re.I):
            return []
        root = ElementTree.fromstring(raw.decode("utf-8", "replace"))
    except (OSError, ValueError, ElementTree.ParseError):
        return []
    stem = slugify(path.stem) or path.stem.lower()
    rows: list[dict] = []
    queue = [root]
    while queue and len(rows) < MAX_TABLE_CONTROLS:
        element = queue.pop(0)
        for child in element:
            if child.tag == "CheatEntry":
                fields = {tag: _clean_ct_label(getattr(child.find(tag), "text", "") or "")
                          for tag in CT_LABEL_TAGS if child.find(tag) is not None}
                if fields.get("GroupHeader") == "1":
                    queue.append(child)
                    continue
                entry_id = fields.get("ID") or f"entry-{len(rows) + 1}"
                row = _control_row(f"{stem}-{entry_id}", fields.get("Description") or entry_id,
                                   type_=fields.get("VariableType") or None)
                if row:
                    rows.append(row)
                queue.append(child)
            else:
                queue.append(child)
    return rows


@dataclass
class BuildStats:
    """Counters reported by a build; every field is derived from files read."""

    titles: int = 0
    title_variants: int = 0
    trainers: int = 0
    trainers_with_binaries: int = 0
    cheats: int = 0
    maps: int = 0
    unlisted_titles: int = 0
    maps_unresolved: int = 0
    assets: int = 0
    assets_available: int = 0
    gaps: dict[str, int] = field(default_factory=lambda: {label: 0 for label in GAP_LABELS})

    def note(self, gap: str | None) -> None:
        # 'saved' is the expected state, not a gap; only exceptions are counted.
        if gap and gap != GAP_SAVED:
            self.gaps[gap] = self.gaps.get(gap, 0) + 1

    def as_dict(self) -> dict:
        values = {key: value for key, value in vars(self).items() if key != "gaps"}
        values["gaps"] = dict(self.gaps)
        return values


# Incremental builds. A unit is one title's cover art, one games/<title> folder
# or one map. Each build with a reuse key records every unit's output and the
# lstat state of every library path it consulted in UNIT_CACHE_NAME, beside the
# index. A later build with the same key reuses an output whose recorded states
# all still hold, and re-reads only the rest; with trust (the caller proved the
# library unchanged since the published build) it skips those checks.
UNIT_CACHE_NAME = "index-units.sqlite3"
UNIT_CACHE_FORMAT = 1
# Library reads are small random files, often on a spinning disk: keeping many
# queued lets the disk order them. Results are still taken in order.
READ_THREADS_ENV = "TWEAKLOOM_INDEX_READ_THREADS"
READ_THREADS = 16


def read_threads() -> int:
    """Reader threads for a build; TWEAKLOOM_INDEX_READ_THREADS=1 reads one file at a time."""
    configured = os.environ.get(READ_THREADS_ENV, "").strip()
    try:
        return max(1, min(int(configured), 64)) if configured else READ_THREADS
    except ValueError:
        return 1


class _Listing:
    """A unit source that is a directory's entry list rather than one path."""

    def __init__(self, path: Path):
        self.path = Path(path)


def _read_ahead(load, items, threads: int, window: int):
    """Yield (item, load(item)) in order, running up to ``window`` loads ahead in threads.

    A load's exception is raised when its item's turn comes, as a loop would raise it.
    """
    if threads <= 1:
        for item in items:
            yield item, load(item)
        return
    from collections import deque
    from concurrent.futures import ThreadPoolExecutor
    pending = deque()
    with ThreadPoolExecutor(max_workers=threads, thread_name_prefix="catalog-read") as pool:
        try:
            for item in items:
                pending.append((item, pool.submit(load, item)))
                while len(pending) >= max(1, window):
                    head, future = pending.popleft()
                    yield head, future.result()
            while pending:
                head, future = pending.popleft()
                yield head, future.result()
        finally:
            for _, future in pending:
                future.cancel()


def _staged_writes(connection: sqlite3.Connection) -> None:
    """No journal file and no flush per statement while a staged database is written.

    A staged build is discarded whole if it stops, and publication fsyncs every
    staged file before it replaces the published pair, so the per-statement
    flushes (dozens of disk syncs for the schema alone) protect nothing.
    """
    connection.execute("PRAGMA journal_mode = MEMORY")
    connection.execute("PRAGMA synchronous = OFF")


def _stats_delta(stats: "BuildStats") -> dict:
    return {"counts": {key: value for key, value in vars(stats).items() if key != "gaps" and value},
            "gaps": {key: value for key, value in stats.gaps.items() if value}}


def _merge_stats(stats: "BuildStats", delta: dict) -> None:
    for key, value in delta["counts"].items():
        setattr(stats, key, getattr(stats, key) + value)
    for key, value in delta["gaps"].items():
        stats.gaps[key] = stats.gaps.get(key, 0) + value


class _Units:
    """Unit outputs of one build: reused when provably unchanged, otherwise derived."""

    def __init__(self, catalog: "MirrorCatalog", previous: dict | None = None, *, trust: bool = False,
                 threads: int = 1):
        self.catalog = catalog
        self.previous = previous or {}
        self.trust = trust
        self.threads = threads
        self.recorded: dict[str, tuple[str | None, str]] = {}
        self.reused = 0
        self.derived = 0

    def evaluate(self, items, derive, *, window: int | None = None):
        """Yield (item, output) in order for (key, inputs, item) triples.

        ``derive(item, touched)`` computes an output from the library, appending
        every path it consults to ``touched``. Outputs pass through JSON either
        way, so a reused output and a derived one are the same values.
        """
        def load(entry):
            key, inputs, item = entry
            return self._one(key, inputs, lambda touched: derive(item, touched))

        for (key, _, item), (fingerprint, encoded, output, reused) in _read_ahead(
                load, items, self.threads, window or self.threads * 4):
            self.recorded[key] = (fingerprint, encoded)
            if reused:
                self.reused += 1
            else:
                self.derived += 1
            yield item, output

    def _one(self, key, inputs, derive):
        inputs = json.dumps(inputs, sort_keys=True, separators=(",", ":"))
        previous = self.previous.get(key)
        if previous is not None and previous[0]:
            fingerprint, encoded = previous
            try:
                recorded = json.loads(fingerprint)
                if (isinstance(recorded, dict) and recorded.get("inputs") == inputs
                        and (self.trust or self.catalog._sources_unchanged(recorded.get("sources")))):
                    return fingerprint, encoded, json.loads(encoded), True
            except ValueError:
                pass
        touched: list = []
        encoded = json.dumps(derive(touched), separators=(",", ":"))
        sources = self.catalog._source_states(touched)
        fingerprint = (json.dumps({"inputs": inputs, "sources": sources}, sort_keys=True, separators=(",", ":"))
                       if sources is not None else None)
        return fingerprint, encoded, json.loads(encoded), False


class MirrorCatalog:
    """Build and query the generated catalog. The mirror is opened read-only."""

    def __init__(self, mirror_root: Path, out_dir: Path | None = None, root: Path | None = None,
                 *, local_only: bool = False):
        self.mirror_root = Path(mirror_root).expanduser().absolute()
        self.local_only = local_only
        try:
            self.managed_packs = installed_packs(self.mirror_root) if not local_only else None
        except (OSError, ValueError) as exc:
            raise MirrorError("cannot read installed datapack state") from exc
        if local_only:
            self._require_absent_library()
        else:
            if not library_available(self.mirror_root):
                raise MirrorError(f"mirror root does not exist: {self.mirror_root}")
        # A new installation can contain only managed packs and its lease.
        # Preserve validation of any existing legacy library alongside it.
        self.legacy = (not local_only and (self.managed_packs is None
                       or self._legacy_paths_present()))
        if self.legacy:
            for name in ("_meta", "games", "titles"):
                if not library_available(self.mirror_root / name):
                    raise MirrorError(f"mirror root is missing {name}/: {self.mirror_root}")
        self.root = Path(root).resolve() if root else self.mirror_root.parent
        base = Path(out_dir) if out_dir else default_catalog_dir(self.root)
        self.out_dir = base
        self.db_path = base / INDEX_NAME
        self.manifest_path = base / MANIFEST_NAME
        self.publication = CatalogPublication(self.db_path, self.manifest_path)
        # Library directories whose whole ancestry was checked during the current build.
        self._plain_directories: set[Path] | None = None
        # The units of the last build in this process (what it reused and re-read).
        self.last_units: _Units | None = None

    def _legacy_paths_present(self) -> bool:
        for relative in (RAW_CATALOG_PATH, "games", "titles", "maps"):
            try:
                (self.mirror_root / relative).lstat()
            except FileNotFoundError:
                continue
            return True
        return False

    def _require_plain_source(self, path: Path) -> None:
        """require_plain_path for library reads, checking each directory's ancestry once per build.

        One build observes a quiescent library, as map rendering already assumes:
        reuse a validated parent for its sibling files, but still inspect every
        file itself. Rewalking every ancestor per file cost ~10 lstat calls per
        JSON read without a stronger concurrent-writer guarantee.
        """
        checked = getattr(self, "_plain_directories", None)
        if checked is None:
            require_plain_path(path)
            return
        parent = Path(path).absolute().parent
        if parent not in checked:
            require_plain_path(parent)
            checked.add(parent)
        reject_link(path)

    def _require_absent_library(self) -> None:
        try:
            present = library_has_inputs(self.mirror_root)
        except (OSError, ValueError) as exc:
            raise MirrorError('Cannot verify local library storage.') from exc
        if present:
            raise MirrorError(f"local-only refresh requires an empty or absent library: {self.mirror_root}")

    def relative(self, path: Path) -> str:
        try:
            return Path(path).resolve().relative_to(self.mirror_root).as_posix()
        except (ValueError, OSError):
            return str(path)

    def _under_root(self, path: Path) -> str:
        """Keep workbench paths portable; an absolute drive path is not a stable ID."""
        try:
            return Path(path).resolve().relative_to(self.root).as_posix()
        except (ValueError, OSError):
            return Path(path).name

    # ------------------------------------------------------------------ build

    def build(self, *, maps_mode: str = MAPS_SUMMARY, artwork: bool = True,
              progress=None, preserve_library: bool = False,
              units_key: str | None = None, reuse_units: bool = False, trust_library: bool = False) -> dict:
        """Build and publish a new index generation.

        ``units_key`` (the caller's fingerprint of the index code, runtime and
        settings) records every library unit's output and sources beside the
        index (see UNIT_CACHE_NAME). ``reuse_units`` reuses those an earlier
        build recorded under the same key whose sources are unchanged;
        ``trust_library`` reuses them unchecked when they belong to the
        published generation (only when the library is proven unchanged since).
        """
        if (reuse_units and not units_key) or (trust_library and not reuse_units):
            raise MirrorError("reusing library units needs a units key, and trusting them needs reuse")
        if maps_mode not in MAPS_MODES:
            raise MirrorError(f"unknown maps mode {maps_mode!r}; use {', '.join(MAPS_MODES)}")
        if self.local_only:
            artwork = False
        self.out_dir.mkdir(parents=True, exist_ok=True)
        require_plain_path(self.out_dir)
        try:
            with self.publication.locked():
                self.publication.recover()
                if self.local_only and preserve_library:
                    self._require_local_predecessor()
                path = identity_path(self.root)
                path.parent.mkdir(parents=True, exist_ok=True)
                require_plain_path(path.parent)
                with CatalogPublication(path).locked():
                    if progress:
                        progress("checking title identities")
                    identities = self._load_title_identities()
                    return self._build(maps_mode, artwork, progress, identities,
                                       units_key=units_key, reuse_units=reuse_units,
                                       trust_library=trust_library)
        except (CatalogPublicationError, TitleIdentityError) as exc:
            raise MirrorError(str(exc)) from exc

    def _require_local_predecessor(self) -> None:
        try:
            self.db_path.lstat()
        except FileNotFoundError:
            return
        with self.reading() as connection:
            source = connection.execute("SELECT value FROM meta WHERE key = 'source'").fetchone()
        if source is None or source[0] != "local-only":
            raise MirrorError("Previous catalog uses the library. Restore data/library or rerun refresh_library.py --local-only.")

    def _load_title_identities(self) -> TitleIdentities:
        """Reconcile the alias registry with the selected catalog predecessor."""
        stored = TitleIdentities.load(self.root)
        identities = stored if stored is not None else TitleIdentities()
        used = {alias: key for key, alias in identities.references.items()}
        # Aliases of the retired owner projects stay reserved, so no title takes one over.
        used.update({alias: f"owner:{key}" for key, alias in identities.owners.items()})
        default = default_catalog_dir(self.root)
        publications = [self.publication]
        if stored is None and default != self.out_dir.absolute():
            publications.insert(0, CatalogPublication(default / INDEX_NAME))
        for publication in publications:
            index, receipt = publication.targets
            if not (index.exists() or receipt.exists() or index.is_symlink() or receipt.is_symlink()):
                continue
            try:
                with publication.read_index():
                    require_plain_path(index)
                    publication.check_sidecars()
                    with closing(sqlite3.connect(index.absolute().as_uri() + "?mode=ro", uri=True)) as db:
                        db.execute("BEGIN")
                        manifest = publication.validate_index(db)
                        if manifest is None:
                            raise TitleIdentityError(IDENTITY_REPAIR)
                        version = db.execute("SELECT value FROM meta WHERE key = 'title_identity_version'").fetchone()
                        if version is not None and stored is None:
                            raise TitleIdentityError("catalog title identity registry is missing; restore its previous copy")
                        if version is not None and version[0] != str(IDENTITY_VERSION):
                            raise TitleIdentityError(IDENTITY_REPAIR)
                        if version is None and sha256_file(index) != manifest["index_sha256"]:
                            raise TitleIdentityError(IDENTITY_REPAIR)
                        rows = db.execute("SELECT stable_id, source_title_id, source_path FROM titles").fetchall()
            except CatalogPublicationError as exc:
                raise TitleIdentityError(f"{IDENTITY_REPAIR}. {exc}") from exc
            except (OSError, sqlite3.Error) as exc:
                raise TitleIdentityError(IDENTITY_REPAIR) from exc
            for alias, source_id, source_path in rows:
                if (not isinstance(alias, str) or not STABLE_ID_RE.fullmatch(alias)
                        or not isinstance(source_id, str) or not isinstance(source_path, str)):
                    raise TitleIdentityError(IDENTITY_REPAIR)
                if source_id.startswith("owner:"):
                    # A title of a retired owner project, in an index built before
                    # they were removed: keep its alias reserved, never rebuild it.
                    key = source_id.removeprefix("owner:")
                    if not STABLE_ID_RE.fullmatch(key):
                        raise TitleIdentityError(IDENTITY_REPAIR)
                    section = identities.owners
                else:
                    key = source_id
                    if not REFERENCE_ID.fullmatch(key) or source_path != f"titles/{key}":
                        raise TitleIdentityError(IDENTITY_REPAIR)
                    section = identities.references
                if (used.get(alias, source_id) != source_id or section.get(key, alias) != alias
                        or (version is not None and key not in section)):
                    raise TitleIdentityError(IDENTITY_REPAIR)
                used[alias] = source_id
                section[key] = alias
        return identities

    def _build(self, maps_mode, artwork, progress, identities, *, units_key=None,
               reuse_units=False, trust_library=False) -> dict:
        # Readers keep the previous generation until a complete, closed database
        # and its success manifest are ready. Never unlink the live SQLite files.
        with tempfile.TemporaryDirectory(prefix=".catalog-build-", dir=self.out_dir) as temporary:
            staged = Path(temporary)
            index = staged / INDEX_NAME
            connection = sqlite3.connect(index)
            _staged_writes(connection)
            stats = BuildStats()
            generated_utc = utcnow_iso()
            generation_id = uuid4().hex
            used_aliases = set(identities.references.values()) | set(identities.owners.values())
            self._plain_directories = set()
            unit_key = None if units_key is None or self.local_only else self._unit_key(units_key, maps_mode, artwork)
            previous, trusted = (self._previous_units(unit_key, trust_library) if unit_key and reuse_units
                                 else ({}, False))
            # Trusted units are only decoded: threads would add nothing but overhead.
            units = _Units(self, previous, trust=trusted, threads=1 if trusted else read_threads())
            self.last_units = units
            try:
                connection.executescript(INDEX_SQL)
                self._build_local_games(connection, identities, used_aliases)
                by_source = {}
                source = {}
                if self.legacy:
                    if progress:
                        progress("reading the library catalog")
                    source, gap = self._read(self.mirror_root / RAW_CATALOG_PATH)
                    if gap or not isinstance(source, dict):
                        raise MirrorError(f"cannot read {RAW_CATALOG_PATH} ({gap or 'unexpected shape'})")
                    by_source = self._build_titles(connection, stats, artwork, progress, source, identities,
                                                   used_aliases, units)
                    self._build_games(connection, stats, by_source, progress, source.get("games"), units)
                    self._build_maps(connection, stats, by_source, maps_mode, progress, units)
                self._build_datapacks(connection, stats, source, by_source, maps_mode, identities, used_aliases)
                if progress:
                    progress("writing catalog index")
                self._roll_up(connection)
                self._write_meta(connection, stats, maps_mode, artwork, generated_utc, generation_id)
                connection.commit()
            finally:
                self._plain_directories = None
                connection.close()
            if progress:
                progress("publishing catalog index")
            manifest = self._write_manifest(stats, index=index, destination=staged / MANIFEST_NAME,
                                            generated_utc=generated_utc, generation_id=generation_id)
            if self.local_only:
                self._require_absent_library()
            # An interrupted publication can leave unused reservations, which must
            # remain reserved so retries cannot recycle an assigned alias.
            identities.save(self.root)
            if unit_key:
                self._write_units(staged / UNIT_CACHE_NAME, unit_key, generation_id, units)
            self.publication.publish(staged)
            if unit_key:
                self._place_units(staged / UNIT_CACHE_NAME)
            return manifest

    def _build_local_games(self, connection, identities, used):
        for identifier, name in read_games(self.root).items():
            reserved = identities.owners.get(identifier)
            if (reserved is not None and reserved != identifier) or (identifier in used and reserved is None):
                raise MirrorError('A local game shares an existing catalog identity.')
            identities.owners[identifier] = identifier
            used.add(identifier)
            connection.execute(
                'INSERT INTO titles (stable_id, source_title_id, name, slug, genre_ids, gap, source_path)'
                ' VALUES (?,?,?,?,?,?,?)',
                (identifier, f'owner:{identifier}', name, slugify(name), '[]', GAP_SAVED,
                 f'{LOCAL_GAMES_DIR}/{identifier}/{LOCAL_GAME_FILE}'))

    def _place_units(self, staged: Path) -> None:
        """Move the recorded units beside the just-published index.

        A failure only costs reuse: units left from an earlier build are still
        checked one by one, and trusted only for the generation they recorded.
        """
        target = self.out_dir / UNIT_CACHE_NAME
        try:
            try:
                reject_link(target)
            except FileNotFoundError:
                pass
            os.replace(staged, target)
        except (OSError, ValueError):
            pass

    def _read(self, path: Path, *, limit: int | None = None):
        try:
            self._require_plain_source(path)
            with open(path, "rb") as handle:
                if limit is not None:
                    raw = handle.read(limit + 1)
                    if len(raw) > limit:
                        return None, GAP_MALFORMED_SOURCE
                    return json.loads(raw), None
                return json.load(handle), None
        except FileNotFoundError:
            return None, GAP_NOT_COLLECTED
        except (OSError, ValueError, RecursionError):
            return None, GAP_MALFORMED_SOURCE

    @staticmethod
    def _reference_alias(identities, used, source_id, name, record):
        if not REFERENCE_ID.fullmatch(source_id) or ("id" in record and str(record["id"]) != source_id):
            raise TitleIdentityError(IDENTITY_REPAIR)
        if source_id not in identities.references:
            identities.references[source_id] = reserve_stable_id(name, source_id, used)
        return identities.references[source_id]

    def _build_titles(self, connection, stats, artwork, progress, source, identities, used, units):
        source_titles = source.get("titles") or {}
        ordered = sorted(source_titles.items(), key=lambda item: str(item[0]))
        if artwork:
            art = units.evaluate([(f"title:{key}", None, str(key)) for key, _ in ordered], self._title_art)
        else:
            art = ((str(key), [None, None, GAP_NOT_COLLECTED]) for key, _ in ordered)
        rows = []
        for (source_title_id, record), (_, (artwork_path, artwork_sha, title_gap)) in zip(ordered, art):
            record = record if isinstance(record, dict) else {}
            name = str(record.get("name") or f"Untitled {source_title_id}")
            stable_id = self._reference_alias(identities, used, str(source_title_id), name, record)
            rows.append((
                stable_id, str(source_title_id), name, str(record.get("slug") or ""),
                json.dumps(record.get("genreIds") or []),
                artwork_path, artwork_sha, title_gap, f"titles/{source_title_id}",
            ))
            stats.titles += 1
            stats.note(title_gap)
            if progress:
                progress(f"titles {stats.titles}/{len(source_titles)}")
        rows.extend(self._recover_unlisted_titles(source_titles, used, stats, identities))
        connection.executemany(
            "INSERT OR IGNORE INTO titles (stable_id, source_title_id, name, slug, genre_ids,"
            " artwork_path, artwork_sha, gap, source_path) VALUES (?,?,?,?,?,?,?,?,?)",
            rows)
        return {row[1]: row[0] for row in rows}

    def _title_art(self, source_title_id, touched) -> list:
        """[artwork_path, artwork_sha, gap] of one catalog title, from its images.json."""
        images_path = self.mirror_root / "titles" / source_title_id / "images.json"
        touched.append(images_path)
        images, images_gap = self._read(images_path)
        if images is None:
            return [None, None, images_gap or GAP_NOT_COLLECTED]
        found = self._first_available_image(images, touched)
        return [found[0], found[1], GAP_SAVED] if found else [None, None, GAP_SAVED]

    def _recover_unlisted_titles(self, source_titles: dict, used: set[str], stats, identities) -> list[tuple]:
        """Titles present on disk but absent from the catalog index stay visible."""
        recovered = []
        titles_root = self.mirror_root / "titles"
        with os.scandir(titles_root) as entries:
            listed = sorted(entries, key=lambda entry: entry.name)
        for entry in listed:
            source_title_id = entry.name
            # Listed titles are skipped before is_dir(): no per-title stat for them.
            if source_title_id in source_titles or not entry.is_dir():
                continue
            directory = titles_root / source_title_id
            record, gap = self._read(directory / "title.json")
            if not isinstance(record, dict):
                continue
            name = str(record.get("name") or f"Untitled {source_title_id}")
            stable_id = self._reference_alias(identities, used, source_title_id, name, record)
            images, _ = self._read(directory / "images.json")
            found = self._first_available_image(images) if images else None
            recovered.append((
                stable_id, source_title_id, name, str(record.get("slug") or ""),
                json.dumps(record.get("genreIds") or []),
                found[0] if found else None, found[1] if found else None,
                GAP_UNRESOLVED_TITLE, f"titles/{source_title_id}",
            ))
            stats.titles += 1
            stats.unlisted_titles += 1
            stats.note(GAP_UNRESOLVED_TITLE)
        return recovered

    def _first_available_image(self, images, examined: list | None = None) -> tuple[str, str] | None:
        """The best retained title cover; ``examined`` collects every path whose state decided it."""
        records = images.get("images") if isinstance(images, dict) else images
        def cover_priority(record):
            if not isinstance(record, dict):
                return (False, 0)
            size = re.search(r'/title_thumbnails/[^/]+/[^/]+/(\d+)/', str(record.get('url') or ''))
            return (record.get('kind') == 'title-thumbnail', int(size.group(1)) if size else 0)
        # Harvester stores thumbnail variants smallest first. Cards need the
        # largest retained title cover, with ordinary fallback if unavailable.
        for record in sorted(records or [], key=cover_priority, reverse=True):
            if not isinstance(record, dict) or not record.get("available"):
                continue
            local = str(record.get("path") or "")
            if not local or _is_secret_reference(local, str(record.get("url") or "")):
                continue
            if _is_malformed_reference(local, str(record.get("url") or "")):
                continue
            path = PurePosixPath(local)
            if (path.is_absolute() or any(character in local for character in '\\:<>"|?*')
                    or any(ord(character) < 32 for character in local)
                    or any(part in ("", ".", "..") or part.endswith((".", " "))
                           for part in local.split("/"))):
                continue
            candidate = self.mirror_root.joinpath(*path.parts)
            if examined is not None:
                examined.append(candidate)
            try:
                # Check the lexical path before resolving it: a junction into
                # the library is still a forbidden external runtime dependency.
                self._require_plain_source(candidate)
                candidate.resolve().relative_to(self.mirror_root)
                available = candidate.is_file()
            except (OSError, ValueError):
                continue
            if available:
                return local, _asset_identity(local) or None
        return None

    def _build_games(self, connection, stats, by_source, progress, source_games, units):
        games_root = self.mirror_root / "games"
        require_plain_path(games_root)
        with os.scandir(games_root) as entries:
            listed = sorted(entries, key=lambda entry: entry.name)
        folders = []
        for entry in listed:
            if not entry.is_dir():
                continue
            source_title_id = entry.name
            if source_title_id not in by_source:
                # A variant directory whose title is absent from the catalog index.
                stats.note(GAP_UNRESOLVED_TITLE)
                continue
            stable_id = by_source[source_title_id]
            folders.append((f"games:{source_title_id}", {"stable_id": stable_id},
                            (games_root / source_title_id, source_title_id, stable_id)))
        variant_rows: list = []
        trainer_rows: list = []
        cheat_rows: list = []
        asset_rows: list = []
        visited = 0
        for _, folder in units.evaluate(folders, self._games_folder):
            variant_rows += folder["variants"]
            trainer_rows += folder["trainers"]
            cheat_rows += folder["cheats"]
            asset_rows += folder["assets"]
            _merge_stats(stats, folder["stats"])
            visited += folder["visited"]
            if progress:
                progress(f"variants {visited}")
        # The retained catalog can describe a variant even when its individual
        # game.json was never collected. Prefer local records and retain provenance.
        local_ids = {row[0] for row in variant_rows}
        if isinstance(source_games, dict):
            for game_id, record in source_games.items():
                if game_id in local_ids or not isinstance(record, dict):
                    continue
                title_id = str(record.get("titleId") or "")
                stable_id = by_source.get(title_id)
                if stable_id and str(record.get("id") or "") == game_id:
                    variant_rows.append(self._variant_row(record, game_id, title_id, stable_id,
                                                          RAW_CATALOG_PATH))
        connection.executemany(
            "INSERT OR IGNORE INTO variants (source_game_id, source_title_id, stable_id, platform,"
            " version_path, updated_utc, supported_count, players, rank, cheat_count, source_path)"
            " VALUES (?,?,?,?,?,?,?,?,?,?,?)", variant_rows)
        stats.title_variants = connection.execute("SELECT COUNT(*) FROM variants").fetchone()[0]
        connection.executemany(
            "INSERT OR IGNORE INTO trainers (source_trainer_id, source_game_id, source_title_id,"
            " stable_id, loader, binary_url, binary_sha, released_utc, updated_utc, supported_count,"
            " cheat_count, notes, has_binaries, gap, source_path) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)",
            trainer_rows)
        connection.executemany(
            "INSERT INTO cheats (source_trainer_id, stable_id, uuid, name, category, type, target,"
            " hotkeys, label) VALUES (?,?,?,?,?,?,?,?,?)", cheat_rows)
        connection.executemany(
            "INSERT INTO assets (sha, source_url, local_path, kind, available, source_title_id,"
            " source_game_id, source_map_id, gap, source_path) VALUES (?,?,?,?,?,?,?,?,?,?)", asset_rows)

    def _games_folder(self, folder, touched) -> dict:
        """Every variant row, trainer, listed mod and asset under one games/<title> folder."""
        title_directory, source_title_id, stable_id = folder
        variant_rows: list = []
        trainer_rows: list = []
        cheat_rows: list = []
        asset_rows: list = []
        stats = BuildStats()
        visited = 0
        touched.append(_Listing(title_directory))
        with os.scandir(title_directory) as entries:
            listed = sorted(entries, key=lambda entry: entry.name)
        for entry in listed:
            if not entry.is_dir():
                continue
            game_directory = title_directory / entry.name
            touched.extend(game_directory / name for name in ("game.json", "trainer.json", "binaries", "images.json"))
            visited += 1
            # Resolved once per variant directory: every row from it shares this path.
            source_path = self.relative(game_directory)
            self._read_variant(game_directory, source_title_id, stable_id, variant_rows, stats,
                               source_path=source_path)
            self._read_trainer(game_directory, source_title_id, stable_id,
                               trainer_rows, cheat_rows, stats, source_path=source_path)
            images, images_gap = self._read(game_directory / "images.json")
            if images is not None:
                self._collect_assets(images, game_directory, source_title_id,
                                     game_directory.name, None, asset_rows, stats,
                                     source_path=source_path)
            else:
                stats.note(images_gap)
        return {"visited": visited, "variants": variant_rows, "trainers": trainer_rows,
                "cheats": cheat_rows, "assets": asset_rows, "stats": _stats_delta(stats)}

    def _read_variant(self, game_directory, source_title_id, stable_id, rows, stats, *, source_path=None):
        record, gap = self._read(game_directory / "game.json")
        if not isinstance(record, dict) or not record:
            stats.note(gap or GAP_MALFORMED_SOURCE)
            return
        source_game_id = str(record.get("id") or game_directory.name)
        rows.append(self._variant_row(record, source_game_id, source_title_id, stable_id,
                                      source_path if source_path is not None
                                      else self.relative(game_directory)))

    @staticmethod
    def _variant_row(record, source_game_id, source_title_id, stable_id, source_path):
        trainer = record.get("trainer") or {}
        return (
            source_game_id, source_title_id, stable_id,
            str(record.get("platformId") or ""), str(record.get("versionPath") or ""),
            str(record.get("updatedAt") or ""), len(trainer.get("supportedVersions") or []),
            trainer.get("players"), trainer.get("rank"), int(trainer.get("cheatCount") or 0),
            source_path,
        )

    def _read_trainer(self, game_directory, source_title_id, stable_id, trainer_rows, cheat_rows, stats,
                      *, source_path=None):
        record, gap = self._read(game_directory / "trainer.json")
        if not isinstance(record, dict) or not record:
            # Absent trainer metadata is the common case for map-only variants.
            stats.note(GAP_NOT_COLLECTED if gap == GAP_NOT_COLLECTED else (gap or GAP_MALFORMED_SOURCE))
            return
        stats.trainers += 1
        blueprint = record.get("blueprint") or {}
        loader_args = record.get("loaderArgs") or {}
        binary_sha = str(loader_args.get("binaryHash") or "")
        binaries = game_directory / "binaries"
        has_binaries = binaries.is_dir() and any(binaries.iterdir())
        if has_binaries:
            stats.trainers_with_binaries += 1
        cheats = [item for item in (blueprint.get("cheats") or []) if isinstance(item, dict)]
        trainer_gap = gap or GAP_SAVED
        if not record.get("id"):
            trainer_gap = GAP_MALFORMED_SOURCE
        # A binary present without a real-game test is never 'saved' evidence.
        trainer_rows.append((
            str(record.get("id")), str(record.get("gameId") or game_directory.name), source_title_id,
            stable_id, str(record.get("loader") or ""), str(loader_args.get("binaryUrl") or ""),
            binary_sha if HEX64_RE.fullmatch(binary_sha) else None,
            str(record.get("releasedAt") or ""), str(record.get("updatedAt") or ""),
            len(record.get("supportedVersions") or []), len(cheats),
            str(blueprint.get("notes") or "")[:2000], 1 if has_binaries else 0,
            trainer_gap, source_path if source_path is not None else self.relative(game_directory),
        ))
        if has_binaries:
            stats.note(GAP_NOT_TESTED)
        for cheat in cheats:
            encoded = json.dumps(cheat.get("hotkeys") or [])
            cheat_rows.append((
                str(record.get("id")), stable_id, str(cheat.get("uuid") or ""),
                str(cheat.get("name") or ""), str(cheat.get("category") or ""),
                str(cheat.get("type") or ""), str(cheat.get("target") or ""),
                encoded, format_hotkeys(encoded),
            ))
        stats.cheats += len(cheats)

    def _collect_assets(self, images, base_directory, source_title_id, source_game_id,
                        source_map_id, rows, stats, *, source_path=None):
        records = images.get("images") if isinstance(images, dict) else images
        if source_path is None:
            source_path = self.relative(base_directory)
        for record in records or []:
            if not isinstance(record, dict):
                continue
            url = str(record.get("url") or "")
            local = str(record.get("path") or "")
            kind = str(record.get("kind") or "")
            if _is_secret_reference(local, url):
                continue
            if _is_malformed_reference(local, url):
                rows.append((None, url or None, None, kind, 0, source_title_id, source_game_id,
                             source_map_id, GAP_MALFORMED_SOURCE, source_path))
                stats.note(GAP_MALFORMED_SOURCE)
                continue
            available = bool(record.get("available")) and bool(local)
            rows.append((
                _asset_identity(local) or None, url or None, local if available else None, kind,
                1 if available else 0, source_title_id, source_game_id, source_map_id,
                GAP_SAVED if available else GAP_UPSTREAM_MISSING, source_path))
            stats.assets += 1
            if available:
                stats.assets_available += 1
            else:
                stats.note(GAP_UPSTREAM_MISSING)

    def _build_maps(self, connection, stats, by_source, maps_mode, progress=None, units=None):
        if maps_mode == MAPS_SKIP:
            return
        units = units or _Units(self)
        records, gap = self._read(self.mirror_root / "_meta" / "maps_index.json")
        entries = records if isinstance(records, list) else None
        if entries is None:
            catalog, _ = self._read(self.mirror_root / "_meta" / "catalog_raw.json")
            entries = (catalog or {}).get("maps") or []
        if not entries:
            stats.note(gap or GAP_NOT_COLLECTED)
            return
        deep = maps_mode == MAPS_DEEP
        items, seen = [], Counter()
        for record in entries:
            if not isinstance(record, dict):
                continue
            source_title_id = str(record.get("titleId") or "")
            stable_id = by_source.get(source_title_id)
            place = f"{source_title_id}/{record.get('id') or ''}"
            seen[place] += 1
            items.append((f"map:{place}#{seen[place]}", {"record": record, "stable_id": stable_id, "deep": deep},
                          (record, source_title_id, stable_id, deep)))
        rows = []
        # A map's content.json can be large: keep fewer of them parsed ahead.
        for _, unit in units.evaluate(items, self._map_unit, window=units.threads * 2):
            rows.append(unit["row"])
            _merge_stats(stats, unit["stats"])
            if progress:
                progress(f"maps {stats.maps}/{len(entries)}")
        self._insert_maps(connection, rows)

    @staticmethod
    def _insert_maps(connection, rows):
        connection.executemany(
            "INSERT OR IGNORE INTO maps (source_map_id, source_title_id, stable_id, name, slug,"
            " external_id, teleport, checklist, active_dev, game_coords, updated_utc, tile_available,"
            " tile_missing, tile_failed, tile_pending, pin_count, category_count, min_zoom, max_zoom,"
            " initial_zoom, tms, tile_size, coverage_kind, background, thumbnail, pins_with_coords,"
            " pins_with_image, source_sha, gap, source_path)"
            " VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)", rows)

    def _build_datapacks(self, connection, stats, source, by_source, maps_mode, identities, used):
        if not self.managed_packs:
            return
        from .library_covers import steam_app_ids_by_source

        sources_by_app = {}
        for source_id, ids in steam_app_ids_by_source(source).items():
            if source_id in by_source:
                for app_id in ids:
                    sources_by_app.setdefault(app_id, set()).add(source_id)
        sources_by_game = self._datapack_game_sources(sources_by_app, identities.references)
        steam_by_title, map_rows, trainer_games = {}, [], {}
        for pack in self.managed_packs:
            if pack.kind == 'map' and maps_mode == MAPS_SKIP:
                continue
            source_id = sources_by_game[pack.title_key]
            if source_id not in by_source:
                stable_id = self._reference_alias(identities, used, source_id, pack.title, {})
                by_source[source_id] = stable_id
                connection.execute(
                    "INSERT INTO titles (stable_id, source_title_id, name, slug, genre_ids, gap, source_path)"
                    " VALUES (?,?,?,?,?,?,?)", (stable_id, source_id, pack.title, pack.game_id, "[]",
                                                GAP_SAVED, f"titles/{source_id}"))
                stats.titles += 1
            stable_id = by_source[source_id]
            steam_by_title.setdefault(stable_id, set()).update(pack.steam_app_ids)
            if pack.kind == 'trainer':
                connection.execute("INSERT INTO datapack_trainers VALUES (?,?,?,?)",
                                   (stable_id, pack.fingerprint, pack.package_id, pack.object_id))
                trainer_games.setdefault((source_id, stable_id), set()).update(pack.steam_app_ids)
                continue
            try:
                record = pack.map_metadata(self.mirror_root)
            except (OSError, ValueError) as exc:
                raise MirrorError("cannot read installed datapack map") from exc
            directory = pack.object_path(self.mirror_root) / 'map'
            unit = self._map_unit((record, source_id, stable_id, maps_mode == MAPS_DEEP), [], directory)
            map_rows.append(unit["row"])
            _merge_stats(stats, unit["stats"])
        self._insert_maps(connection, map_rows)
        if steam_by_title:
            connection.execute("INSERT INTO meta VALUES (?,?)", ("datapack_steam_app_ids",
                json.dumps({key: sorted(ids) for key, ids in steam_by_title.items()})))
        if trainer_games:
            claims = Counter(app_id for ids in steam_by_title.values() for app_id in ids)
            variants = {}
            for (source_id, stable_id), ids in trainer_games.items():
                variants.update(self._datapack_variants(connection, source_id, stable_id,
                                                       {app_id for app_id in ids if claims[app_id] == 1}))
            connection.execute("INSERT INTO meta VALUES (?,?)", ("datapack_trainer_variants", json.dumps(variants)))
            stats.title_variants = connection.execute("SELECT COUNT(*) FROM variants").fetchone()[0]

    def _datapack_game_sources(self, sources_by_app, reserved):
        ids_by_game = {}
        for pack in self.managed_packs:
            ids_by_game.setdefault(pack.title_key, set()).update(pack.steam_app_ids)
        resolved, unmatched, overlapping = {}, {}, {}
        for game_key, ids in ids_by_game.items():
            targets = set().union(*(sources_by_app.get(app_id, set()) for app_id in ids))
            if targets:
                resolved[game_key] = next(iter(targets)) if len(targets) == 1 else game_key
                continue
            unmatched[game_key] = ids
            for app_id in ids:
                overlapping.setdefault(app_id, set()).add(game_key)
        for game_key, ids in unmatched.items():
            # Reuse previous aliases before computing a new shared Steam identity.
            prior = {f'dp-steam-{app_id}' for app_id in ids if f'dp-steam-{app_id}' in reserved}
            shared = {app_id for app_id in ids if len(overlapping[app_id]) > 1}
            candidates = shared or ids
            if game_key in reserved or len(prior) > 1:
                resolved[game_key] = game_key
            elif prior:
                resolved[game_key] = next(iter(prior))
            else:
                resolved[game_key] = f'dp-steam-{next(iter(candidates))}' if len(candidates) == 1 else game_key
        return resolved

    def _datapack_variants(self, connection, source_id, stable_id, app_ids):
        variants = {}
        for variant_id, path in connection.execute(
                "SELECT source_game_id, source_path FROM variants WHERE stable_id=? AND platform='steam'", (stable_id,)):
            if path != f'games/{source_id}/{variant_id}':
                continue
            record, gap = self._read(self.mirror_root / path / GAME_RECORD)
            if gap or not isinstance(record, dict) or not isinstance(record.get('correlationIds'), list):
                continue
            matches = sorted(app_id for app_id in app_ids if f'steam:{app_id}' in record['correlationIds'])
            if matches:
                variants[variant_id] = matches
        for app_id in sorted(app_ids.difference(app_id for ids in variants.values() for app_id in ids)):
            variant_id = steam_variant_id(app_id)
            row = self._variant_row({'platformId': 'steam'}, variant_id, source_id, stable_id,
                                    STEAM_VARIANT_PREFIX + app_id)
            # An existing legacy variant always keeps its identity.
            if connection.execute("INSERT OR IGNORE INTO variants VALUES (?,?,?,?,?,?,?,?,?,?,?)", row).rowcount:
                variants[variant_id] = [app_id]
        return variants

    def _map_unit(self, item, touched, directory=None) -> dict:
        """One maps row and the counts it adds, from its index record and map folder."""
        record, source_title_id, stable_id, deep = item
        stats = BuildStats()
        map_gap = GAP_SAVED if stable_id else GAP_UNRESOLVED_TITLE
        if not stable_id:
            stats.maps_unresolved += 1
        limit = MAP_JSON_MAX_BYTES if directory is not None else None
        if directory is None:
            directory = self.mirror_root / "maps" / source_title_id / str(record.get("id") or "")
        touched.append(directory)
        tiles = {"available": None, "missing": None, "failed": None, "pending": None}
        pins = categories = None
        source_sha = None
        render = _EMPTY_RENDER.copy()
        game_coords = _as_flag(record.get("hasGameCoordinates"))
        name = str(record.get("name") or "")
        slug = str(record.get("slug") or "")
        external_id = str(record.get("externalId") or "")
        if deep:
            touched.extend(directory / name for name in ("tile-manifest.json", "content.json", "categories.json",
                                                         "tiles/source-selection.json", "thumbnail.webp"))
            manifest, manifest_gap = self._read(directory / "tile-manifest.json", limit=limit)
            if isinstance(manifest, dict):
                summary = manifest.get("summary")
                if isinstance(summary, dict):
                    for key in tiles:
                        value = summary.get(key)
                        if type(value) is int and 0 <= value <= 2**63 - 1:
                            tiles[key] = value
            elif manifest_gap != GAP_NOT_COLLECTED:
                stats.note(manifest_gap)
            content, _ = self._read(directory / "content.json", limit=limit)
            if isinstance(content, dict):
                provenance = content.get("provenance")
                source_sha = str(provenance.get("sourceSha256") or "") if isinstance(provenance, dict) else None
                if not HEX64_RE.fullmatch(source_sha or ""):
                    source_sha = None
                info_rows = content.get("mapInfo")
                map_info = next((item for item in (info_rows if isinstance(info_rows, list) else ())
                                 if isinstance(item, dict) and str(item.get("id")) == str(record.get("id"))), {})
                name = name or str(map_info.get("name") or "")
                slug = slug or str(map_info.get("slug") or "")
                external_id = external_id or str(map_info.get("externalId") or "")
                if game_coords is None:
                    game_coords = _as_flag(map_info.get("hasGameCoordinates"))
                map_data = content.get("mapData")
                geojson = map_data.get("geojson") if isinstance(map_data, dict) else None
                if isinstance(geojson, dict):
                    features = geojson.get("features")
                    pins = len(features) if isinstance(features, list) else 0
                categories_data, _ = self._read(directory / "categories.json", limit=limit)
                if isinstance(categories_data, dict):
                    category_rows = categories_data.get("categories")
                    categories = len(category_rows) if isinstance(category_rows, list) else 0
                render = self._render_payload(directory, content, manifest)
        row = (
            str(record.get("id")), source_title_id, stable_id, name, slug, external_id,
            _as_flag(record.get("supportsTeleport")), _as_flag(record.get("isChecklistPublished")),
            _as_flag(record.get("isInActiveDevelopment")), game_coords,
            str(record.get("updatedAt") or ""),
            tiles["available"], tiles["missing"], tiles["failed"], tiles["pending"],
            pins, categories,
            render["min_zoom"], render["max_zoom"], render["initial_zoom"], render["tms"],
            render["tile_size"], render["coverage_kind"], render["background"],
            render["thumbnail"], render["pins_with_coords"], render["pins_with_image"],
            source_sha, map_gap, self.relative(directory),
        )
        stats.maps += 1
        stats.note(map_gap)
        return {"row": row, "stats": _stats_delta(stats)}

    # ------------------------------------------------------------------ incremental build

    def _path_state(self, path: Path) -> list | None:
        """[kind, size, mtime_ns] of a plain library path, or ["missing"].

        lstat reads the file's own record, which a directory listing only
        copies lazily. None means the state cannot vouch for content (a link, a
        reparse point, an unreadable entry): such a unit is always re-read.
        """
        checked = self._plain_directories
        parent = Path(path).parent
        try:
            if checked is None or parent not in checked:
                require_plain_path(parent)
                if checked is not None:
                    checked.add(parent)
        except FileNotFoundError:
            return ["missing"]
        except (OSError, ValueError):
            return None
        try:
            info = os.lstat(path)
        except FileNotFoundError:
            return ["missing"]
        except OSError:
            return None
        if stat.S_ISLNK(info.st_mode) or getattr(info, "st_file_attributes", 0) & 0x400:
            return None
        if stat.S_ISDIR(info.st_mode):
            # A directory's own time changes when an entry is added, removed or renamed.
            return ["dir", 0, info.st_mtime_ns]
        if stat.S_ISREG(info.st_mode):
            return ["file", info.st_size, info.st_mtime_ns]
        return None

    def _listing_state(self, directory: Path) -> list | None:
        """The entries of a plain directory as [name, kind] pairs; None when any is a link."""
        state = self._path_state(directory)
        if state is None or state[0] != "dir":
            return state
        entries = []
        try:
            with os.scandir(directory) as listed:
                for entry in listed:
                    info = entry.stat(follow_symlinks=False)
                    if stat.S_ISLNK(info.st_mode) or getattr(info, "st_file_attributes", 0) & 0x400:
                        return None
                    entries.append([entry.name, "dir" if stat.S_ISDIR(info.st_mode) else "file"])
        except OSError:
            return None
        return ["listing", sorted(entries)]

    def _source_states(self, touched) -> dict | None:
        """The state of every library path a unit consulted, by mirror-relative path."""
        states = {}
        for item in touched:
            listing = isinstance(item, _Listing)
            path = item.path if listing else Path(item)
            try:
                relative = path.relative_to(self.mirror_root).as_posix()
            except ValueError:
                return None
            state = self._listing_state(path) if listing else self._path_state(path)
            if state is None:
                return None
            states[relative + "/" if listing else relative] = state
        return states

    def _sources_unchanged(self, sources) -> bool:
        if not isinstance(sources, dict):
            return False
        for relative, recorded in sources.items():
            listing = relative.endswith("/")
            parts = PurePosixPath(relative.rstrip("/")).parts if relative.rstrip("/") else ()
            if any(part in ("", ".", "..") for part in parts) or ":" in relative or "\\" in relative:
                return False
            path = self.mirror_root.joinpath(*parts)
            state = self._listing_state(path) if listing else self._path_state(path)
            if state is None or state != recorded:
                return False
        return True

    def _unit_key(self, units_key: str, maps_mode: str, artwork: bool) -> str:
        """What every recorded unit output also depends on: code, settings and build options."""
        return json.dumps([UNIT_CACHE_FORMAT, units_key, maps_mode, bool(artwork), str(self.mirror_root)])

    def _previous_units(self, key: str, trust: bool) -> tuple[dict, bool]:
        """Unit outputs recorded by an earlier build with the same key; trusted only for the published generation."""
        path = self.out_dir / UNIT_CACHE_NAME
        try:
            require_plain_path(path)
            with closing(sqlite3.connect(path.absolute().as_uri() + "?mode=ro", uri=True)) as db:
                meta = dict(db.execute("SELECT key, value FROM meta").fetchall())
                if meta.get("key") != key:
                    return {}, False
                units = {row[0]: (row[1], row[2]) for row in db.execute("SELECT key, fingerprint, output FROM units")}
            if trust:
                require_plain_path(self.manifest_path)
                published = json.loads(self.manifest_path.read_bytes()).get("generation_id")
                trust = isinstance(published, str) and meta.get("generation_id") == published
        except FileNotFoundError:
            return {}, False
        except (OSError, ValueError, TypeError, AttributeError, sqlite3.Error):
            return {}, False
        return units, trust

    @staticmethod
    def _write_units(path: Path, key: str, generation_id: str, units: "_Units") -> None:
        with closing(sqlite3.connect(path)) as db:
            _staged_writes(db)
            db.executescript("CREATE TABLE meta (key TEXT PRIMARY KEY, value TEXT NOT NULL);"
                             "CREATE TABLE units (key TEXT PRIMARY KEY, fingerprint TEXT, output TEXT NOT NULL);")
            db.executemany("INSERT INTO meta (key, value) VALUES (?, ?)",
                           [("key", key), ("generation_id", generation_id)])
            db.executemany("INSERT INTO units (key, fingerprint, output) VALUES (?, ?, ?)",
                           ((name, fingerprint, output) for name, (fingerprint, output) in units.recorded.items()))
            db.commit()
        with open(path, "r+b") as stream:
            os.fsync(stream.fileno())  # Placed beside the index after publication, which syncs only its pair.

    def _render_payload(self, directory: Path, content, manifest) -> dict:
        """What the offline map viewer needs, read once from the same source files.

        Values are coerced hard: a zoom level must be a small integer and a
        background must be a literal hex colour, because both end up in generated
        markup. Anything else is dropped rather than sanitized into a guess.
        """
        payload = _EMPTY_RENDER.copy()
        if isinstance(manifest, dict):
            coverage = manifest.get("coverage") or {}
            kind = str((coverage if isinstance(coverage, dict) else {}).get("kind") or "")
            payload["coverage_kind"] = kind or None
        map_data = (content or {}).get("mapData") or {}
        metadata = map_data.get("metadata") if isinstance(map_data, dict) else None
        if isinstance(metadata, dict):
            selection, _ = self._read(directory / "tiles" / "source-selection.json")
            source = effective_tile_source(metadata, payload["coverage_kind"], selection)
            for output, field_name in (("min_zoom", "minZoom"), ("max_zoom", "maxZoom"),
                                       ("initial_zoom", "initialZoom")):
                nested = _as_int(source.get(field_name))
                payload[output] = nested if nested is not None else _as_int(metadata.get(field_name))
            payload["tms"] = _as_flag(metadata.get("tmsEnabled"))
            scheme = str(source.get("scheme") or "").lower()
            if scheme in ("xyz", "tms"):
                payload["tms"] = int(scheme == "tms")
            payload["background"] = _as_color(metadata.get("backgroundColor"))
            if source.get("type") in (COVERAGE_XYZ, COVERAGE_PMTILES):
                payload["coverage_kind"] = source["type"]
            size = source.get("tileSize")
            if isinstance(size, int) and not isinstance(size, bool) and 1 <= size <= 8192:
                payload["tile_size"] = size
        if payload["coverage_kind"] and payload["tile_size"] is None:
            payload["tile_size"] = DEFAULT_TILE_SIZE
        thumbnail = directory / "thumbnail.webp"
        try:
            require_plain_path(thumbnail)
            if thumbnail.is_file():
                payload["thumbnail"] = self.relative(thumbnail)
        except OSError:
            pass
        geojson = map_data.get("geojson") if isinstance(map_data, dict) else None
        features = (geojson or {}).get("features") if isinstance(geojson, dict) else None
        if isinstance(features, list) and features:
            coords = images = 0
            for feature in features:
                if not isinstance(feature, dict):
                    continue
                geometry = feature.get("geometry")
                points = geometry.get("coordinates") if isinstance(geometry, dict) else None
                if (isinstance(points, list) and len(points) >= 2
                        and all(_is_number(value) for value in points[:2])):
                    coords += 1
                properties = feature.get("properties")
                if isinstance(properties, dict) and str(properties.get("imagePath") or ""):
                    images += 1
            payload["pins_with_coords"] = coords
            payload["pins_with_image"] = images
        return payload

    def _roll_up(self, connection):
        connection.execute(
            "UPDATE titles SET variant_count = ("
            " SELECT COUNT(*) FROM variants WHERE variants.stable_id = titles.stable_id),"
            " trainer_count = ("
            " SELECT COUNT(*) FROM trainers WHERE trainers.stable_id = titles.stable_id),"
            " cheat_count = (SELECT COALESCE(SUM(cheat_count), 0) FROM trainers"
            " WHERE trainers.stable_id = titles.stable_id),"
            " map_count = (SELECT COUNT(*) FROM maps WHERE maps.stable_id = titles.stable_id)"
        )

    def _genre_names(self) -> str:
        """Genre id -> display name, so views never show the raw numeric ids."""
        source, gap = self._read(self.mirror_root / "_meta" / GENRES_NAME)
        if gap or not isinstance(source, dict):
            return "{}"
        names = {}
        for key, record in source.items():
            name = record.get("name") if isinstance(record, dict) else None
            if not isinstance(name, str) or not name.strip():
                continue
            if len(name) > GENRE_NAME_LENGTH or len(names) >= GENRE_LIMIT:
                continue
            if _is_secret_reference(name, str(key)):
                continue
            names[str(key)] = name.strip()
        return json.dumps(names, sort_keys=True)

    def _write_meta(self, connection, stats, maps_mode, artwork, generated_utc, generation_id):
        values = {
            "schema_version": str(CATALOG_SCHEMA_VERSION),
            "title_identity_version": str(IDENTITY_VERSION),
            "generated_utc": generated_utc,
            "generation_id": generation_id,
            "mirror_root": self._under_root(self.mirror_root),
            "maps_mode": maps_mode,
            "artwork": str(artwork),
            "gaps": json.dumps(stats.gaps),
            "genres_json": "{}" if self.local_only else self._genre_names(),
            "source": "local-only" if self.local_only else "library",
        }
        for key, value in vars(stats).items():
            if key != "gaps":
                values[f"count_{key}"] = str(value)
        connection.executemany("INSERT OR REPLACE INTO meta (key, value) VALUES (?,?)", list(values.items()))

    def _write_manifest(self, stats, *, index: Path, destination: Path,
                        generated_utc: str, generation_id: str) -> dict:
        manifest = {
            "catalog_schema_version": CATALOG_SCHEMA_VERSION,
            "generated_utc": generated_utc,
            "generation_id": generation_id,
            "mirror_root": self._under_root(self.mirror_root),
            "source": "local-only" if self.local_only else "library",
            "index_path": self._under_root(self.db_path),
            "index_sha256": sha256_file(index),
            "counts": stats.as_dict(),
            "limits": [
                "Inventory only: no trainer binary was executed.",
                "A supported-version claim is not a verified game build.",
                "No mod here is release-eligible; research and mirror data never ship.",
            ],
        }
        destination.write_text(json.dumps(manifest, indent=2, sort_keys=True), encoding="utf-8")
        return manifest

    # ------------------------------------------------------------------ query

    def connect(self) -> sqlite3.Connection:
        return self._open_index(read_only=False)

    def _check_index_readable(self) -> None:
        try:
            self.publication.check_readable()
        except CatalogPublicationError as exc:
            raise MirrorError(str(exc)) from exc

    def _open_index(self, *, read_only: bool) -> sqlite3.Connection:
        with ExitStack() as resources:
            with self._index_read():
                connection = resources.enter_context(closing(self._connect_index(read_only=read_only)))
                self.publication.validate_index(connection)
            resources.pop_all()
            return connection

    @contextmanager
    def reading(self):
        """Read and materialize catalog rows inside a pair fence."""
        with self._index_read():
            with closing(self._connect_index(read_only=True)) as connection:
                connection.execute("BEGIN")
                self.publication.validate_index(connection)
                yield connection

    @contextmanager
    def _index_read(self):
        try:
            with self.publication.read_index():
                yield
        except FileNotFoundError as exc:
            raise MirrorError(f"no generated catalog at {self.db_path}; run mirror-index build first") from exc
        except CatalogPublicationError as exc:
            raise MirrorError(str(exc)) from exc

    def _connect_index(self, *, read_only: bool) -> sqlite3.Connection:
        try:
            require_plain_path(self.db_path)
        except ValueError as exc:
            raise MirrorError(str(exc)) from exc
        mode = "ro" if read_only else "rw"
        connection = sqlite3.connect(f"{self.db_path.absolute().as_uri()}?mode={mode}", uri=True)
        connection.row_factory = sqlite3.Row
        return connection

    def status(self) -> dict:
        with self.reading() as connection:
            meta = {row["key"]: row["value"] for row in connection.execute("SELECT key, value FROM meta")}
            counts = {}
            for key, value in meta.items():
                if key.startswith("count_"):
                    counts[key[len("count_"):]] = int(value) if value.lstrip("-").isdigit() else value
            return {
                "generated_utc": meta.get("generated_utc"),
                "source": meta.get("source", "library"),
                "mirror_root": str(self.mirror_root),
                "schema_version": meta.get("schema_version"),
                "options": {key: meta.get(key) for key in ("maps_mode", "artwork")},
                "counts": counts,
                "gaps": json.loads(meta.get("gaps") or "{}"),
                "index_path": str(self.db_path),
            }

    def search(self, query: str = "", limit: int = 50) -> list[dict]:
        with self.reading() as connection:
            columns = ("stable_id", "name", "variant_count", "trainer_count", "cheat_count",
                       "map_count", "artwork_path", "gap")
            if query:
                pattern = f"%{query}%"
                rows = connection.execute(
                    f"SELECT {', '.join(columns)} FROM titles WHERE name LIKE ? OR stable_id LIKE ?"
                    " ORDER BY cheat_count DESC, name LIMIT ?", (pattern, pattern, limit)).fetchall()
            else:
                rows = connection.execute(
                    f"SELECT {', '.join(columns)} FROM titles WHERE trainer_count > 0"
                    " ORDER BY cheat_count DESC, name LIMIT ?", (limit,)).fetchall()
            return [dict(row) for row in rows]

    def detail(self, stable_id: str) -> dict:
        with self.reading() as connection:
            title = connection.execute("SELECT * FROM titles WHERE stable_id = ?", (stable_id,)).fetchone()
            if title is None:
                raise MirrorError(f"no catalog title {stable_id!r}")
            source_title_id = title["source_title_id"]
            return {
                "title": dict(title),
                "trainers": [dict(row) for row in connection.execute(
                    "SELECT * FROM trainers WHERE stable_id = ? ORDER BY updated_utc DESC", (stable_id,))],
                "cheats": [dict(row) for row in connection.execute(
                    "SELECT uuid, name, category, type, target, hotkeys, label, source_trainer_id"
                    " FROM cheats WHERE stable_id = ? ORDER BY category, name", (stable_id,))],
                "maps": [dict(row) for row in connection.execute(
                    "SELECT * FROM maps WHERE stable_id = ? ORDER BY name", (stable_id,))],
                "assets": [dict(row) for row in connection.execute(
                    "SELECT sha, source_url, local_path, kind, available, gap FROM assets"
                    " WHERE source_title_id = ? AND available = 1 LIMIT 24", (source_title_id,))],
                "mods": [dict(row) for row in connection.execute(
                    "SELECT * FROM mods WHERE stable_id = ? ORDER BY implementation", (stable_id,))],
            }

    # ------------------------------------------------------- dashboard reads

    def _display_path(self, path: Path) -> str:
        try:
            return Path(path).resolve().relative_to(self.root).as_posix()
        except (ValueError, OSError):
            return Path(path).as_posix()

    def _connect_readonly(self) -> sqlite3.Connection:
        return self._open_index(read_only=True)

    def _mirror_touched_since(self, timestamp: float) -> bool:
        try:
            return any(path.is_file() and path.stat().st_mtime > timestamp
                       for path in (self.mirror_root / "_meta").rglob("*"))
        except OSError:
            # An unreadable mirror directory is not evidence of a change.
            return False

    def summary(self, top: int = 8) -> dict:
        """Dashboard snapshot of the generated catalog; never raises for a missing index."""
        self._check_index_readable()
        if not self.db_path.is_file():
            return {
                "exists": False,
                "index_path": self._display_path(self.db_path),
                "catalog_dir": self._display_path(self.out_dir),
                "commands": dict(SUMMARY_COMMANDS),
            }
        with self.reading() as connection:
            meta = {row["key"]: row["value"]
                    for row in connection.execute("SELECT key, value FROM meta")}
            counts = {key[len("count_"):]: int(value) for key, value in meta.items()
                      if key.startswith("count_") and value.lstrip("-").isdigit()}
            generated = _parse_utc(meta.get("generated_utc") or "")
            index_mtime = self.db_path.stat().st_mtime
            # meta's stamp has one-second resolution, so the change check uses the
            # index file's own mtime instead.
            born = generated.timestamp() if generated else index_mtime
            age_hours = round(max(0.0, (datetime.now(timezone.utc).timestamp() - born) / 3600), 1)
            version = meta.get("schema_version") or ""
            title_rows = connection.execute(
                "SELECT stable_id, name, cheat_count, map_count FROM titles"
                " ORDER BY cheat_count DESC, name LIMIT ?", (max(int(top), 0),)).fetchall()
            return {
                "exists": True,
                "index_path": self._display_path(self.db_path),
                "browser_path": self._display_path(self.out_dir / BROWSER_NAME),
                "mirror_root": self._display_path(self.mirror_root),
                "generated_utc": meta.get("generated_utc"),
                "age_hours": age_hours,
                "mirror_changed_since_index": self._mirror_touched_since(index_mtime),
                "schema_version": int(version) if version.isdigit() else version,
                "maps_mode": meta.get("maps_mode"),
                "counts": {
                    "titles": counts.get("titles", 0),
                    "title_variants": counts.get("title_variants", 0),
                    "trainers": counts.get("trainers", 0),
                    "cheats": counts.get("cheats", 0),
                    "maps": counts.get("maps", 0),
                    "assets": counts.get("assets", 0),
                    "assets_available": counts.get("assets_available", 0),
                },
                "gaps": {key: value for key, value in json.loads(meta.get("gaps") or "{}").items()
                         if value},
                "top": [{"stable_id": row["stable_id"], "name": row["name"],
                         "mods": row["cheat_count"], "maps": row["map_count"]} for row in title_rows],
            }

    def titles_for(self, stable_ids: list[str]) -> dict[str, dict]:
        """Inventory rows for the requested titles; an unknown ID is simply absent."""
        ids = [str(value) for value in stable_ids if value]
        if not ids:
            return {}
        marks = ", ".join("?" for _ in ids)
        with self.reading() as connection:
            rows = connection.execute(
                "SELECT stable_id, name, cheat_count, trainer_count, map_count,"
                f" source_title_id FROM titles WHERE stable_id IN ({marks})", ids).fetchall()
        return {row["stable_id"]: dict(row) for row in rows}
