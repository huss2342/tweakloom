"""Read the companion's installed datapack pointer without network access."""
from __future__ import annotations

import hashlib
import json
import re
import sqlite3
import stat
import unicodedata
from dataclasses import dataclass
from pathlib import Path, PurePosixPath

from .files import require_plain_path
from .library_layout import DATAPACK_DIR, DATAPACK_STATE, LIBRARY_ROOT

_ID = re.compile(r'[a-z0-9]+(?:-[a-z0-9]+)*')
_SHA = re.compile(r'[a-f0-9]{64}')
_STEAM_ID = re.compile(r'[1-9][0-9]{0,9}')
_MAX_STATE = 32 << 20
_MAX_PACKAGES = 100_000
_MAX_INVENTORY = 16 << 20
MAP_METADATA_MAX_BYTES = 64 << 10
MAP_JSON_MAX_BYTES = 32 << 20
STEAM_VARIANT_PREFIX = f'{DATAPACK_DIR}/steam/'


def steam_variant_id(app_id: str) -> str:
    if not _STEAM_ID.fullmatch(app_id) or int(app_id) > 0xffffffff:
        raise ValueError('Invalid Steam app ID')
    return str(1_000_000_000_000 + int(app_id))


def _record(path: Path, limit: int) -> bytes | None:
    try:
        require_plain_path(path)
        info = path.lstat()
    except FileNotFoundError:
        return None
    if not stat.S_ISREG(info.st_mode) or info.st_nlink != 1 or info.st_size > limit:
        raise ValueError('Invalid managed datapack record')
    with path.open('rb') as file:
        raw = file.read(limit + 1)
    if len(raw) > limit:
        raise ValueError('Invalid managed datapack record')
    return raw


def _hex(value: object) -> bool:
    return isinstance(value, str) and _SHA.fullmatch(value) is not None


def _id(value: object) -> bool:
    return isinstance(value, str) and len(value) <= 128 and _ID.fullmatch(value) is not None


def _label(value: object) -> bool:
    return (isinstance(value, str) and 1 <= len(value) <= 256 and bool(value.strip())
            and not any(unicodedata.category(char) in ('Cc', 'Cs') for char in value))


def _steam_ids(value: object) -> bool:
    return (isinstance(value, list) and 1 <= len(value) <= 32
            and all(isinstance(item, str) and _STEAM_ID.fullmatch(item) and int(item) <= 0xffffffff
                    for item in value)
            and len(set(value)) == len(value))


def parse_map_label(raw: bytes) -> dict:
    """Validate the same map label bytes in staging and the offline catalog."""
    if len(raw) > MAP_METADATA_MAX_BYTES:
        raise ValueError('Invalid installed datapack map metadata')
    try:
        record = json.loads(raw)
    except (ValueError, RecursionError) as exc:
        raise ValueError('Invalid installed datapack map metadata') from exc
    if not isinstance(record, dict) or not _label(record.get('name')):
        raise ValueError('Invalid installed datapack map metadata')
    result = {'name': record['name']}
    if _id(record.get('slug')):
        result['slug'] = record['slug']
    return result


def read_map_label(path: Path) -> dict:
    raw = _record(path, MAP_METADATA_MAX_BYTES)
    if raw is None:
        raise ValueError('Missing installed datapack map metadata')
    return parse_map_label(raw)


@dataclass(frozen=True)
class InstalledPack:
    publisher: str
    fingerprint: str
    package_id: str
    game_id: str
    title: str
    steam_app_ids: tuple[str, ...]
    kind: str
    object_id: str
    inventory: str

    @property
    def title_key(self) -> str:
        # Scoped so distinct sources can't impersonate each other's saved IDs.
        digest = hashlib.sha256(f'{self.fingerprint}/{self.game_id}'.encode('ascii')).hexdigest()
        return 'dp-' + digest[:40]

    @property
    def map_key(self) -> str:
        digest = hashlib.sha256(f'{self.fingerprint}/{self.package_id}'.encode('ascii')).hexdigest()
        return 'dp-' + digest[:40]

    @property
    def trainer_id(self) -> str:
        return self.map_key

    def object_path(self, library: Path) -> Path:
        return library / DATAPACK_DIR / 'objects' / self.object_id

    def inventory_files(self, library: Path) -> dict[str, str]:
        raw = _record(self.object_path(library) / '.receipt.json', _MAX_INVENTORY)
        if raw is None or hashlib.sha256(raw).hexdigest() != self.inventory:
            raise ValueError('Managed datapack file receipt changed')
        files = json.loads(raw)
        if not isinstance(files, dict) or not files:
            raise ValueError('Invalid managed datapack file receipt')
        for name, digest in files.items():
            path = PurePosixPath(name)
            if (not _hex(digest) or path.is_absolute() or not path.parts or path.as_posix() != name
                    or '..' in path.parts or '\\' in name or ':' in name or name == '.receipt.json'):
                raise ValueError('Invalid managed datapack file receipt')
        return files

    def map_metadata(self, library: Path) -> dict:
        # Select presentation fields only. All routing comes from the receipt.
        return {'id': self.map_key, **read_map_label(self.object_path(library) / 'map' / 'metadata.json')}


def installed_packs(library: Path) -> tuple[InstalledPack, ...] | None:
    """None identifies a legacy library. An empty receipt still owns no packs."""
    raw = _record(library / DATAPACK_STATE, _MAX_STATE)
    if raw is None:
        return None
    state = json.loads(raw)
    if (not isinstance(state, dict) or type(state.get('schema')) is not int or state['schema'] != 1
            or not isinstance(state.get('sources'), dict)):
        raise ValueError('Invalid installed datapack state')
    packs = []
    for fingerprint, source in sorted(state['sources'].items()):
        if (not _hex(fingerprint) or not isinstance(source, dict) or not _label(source.get('publisher'))
                or not isinstance(source.get('packages'), dict)):
            raise ValueError('Invalid installed datapack source')
        for package_id, row in sorted(source['packages'].items()):
            if (not _id(package_id) or not isinstance(row, dict) or row.get('id') != package_id
                    or not _id(row.get('game_id')) or not _label(row.get('title'))
                    or row.get('kind') not in ('map', 'trainer') or not _steam_ids(row.get('steam_app_ids'))
                    or not _hex(row.get('object')) or not _hex(row.get('inventory'))):
                raise ValueError('Invalid installed datapack package')
            packs.append(InstalledPack(source['publisher'], fingerprint, package_id, row['game_id'], row['title'],
                                       tuple(row['steam_app_ids']), row['kind'], row['object'], row['inventory']))
            if len(packs) > _MAX_PACKAGES:
                raise ValueError('Too many installed datapack packages')
    return tuple(packs)


def managed_trainers(root: Path, title: str) -> tuple[InstalledPack, ...]:
    """Admit only active objects associated with this title by the published catalog."""
    from .mirror_catalog import MirrorCatalog

    root = Path(root)
    try:
        catalog = MirrorCatalog(root / LIBRARY_ROOT, root=root)
        packs = tuple(pack for pack in catalog.managed_packs or () if pack.kind == 'trainer')
        if not packs:
            return ()
        with catalog.reading() as connection:
            indexed = {tuple(row) for row in connection.execute(
                'SELECT fingerprint, package_id, object_id FROM datapack_trainers WHERE stable_id=?', (title,))}
    except (OSError, ValueError, sqlite3.Error):
        return ()
    return tuple(pack for pack in packs if (pack.fingerprint, pack.package_id, pack.object_id) in indexed)
