"""Deterministic, local-only trainer plans; this module never loads native code.

``build_plan(root, title_id, variant_id)`` returns a JSON-compatible dictionary.
Only catalog IDs select inputs. Paths in the result are project-relative. A
successful plan proves bounded metadata/hash/PE checks, not game compatibility,
permission to execute, a verified game version, or release eligibility.

Schema 3 does not retain source JSON hashes. Indexed projections are checked
against current canonical metadata; returned source hashes bind that current
snapshot only. In particular, unindexed source fields cannot be compared with
their historical values. Consumers must revalidate before loading a DLL: these
filesystem checks are not custody against a concurrent hostile writer.
"""
from __future__ import annotations

from collections import Counter
from contextlib import closing
import hashlib
import json
import math
import os
from pathlib import Path
import re
import sqlite3
import stat
import struct

from .catalog_publication import INDEX_NAME, CatalogIndexChanged, CatalogPublication, CatalogPublicationError
from .catalog_publication import stat_signature as _signature
from .datapacks import STEAM_VARIANT_PREFIX, managed_trainers, steam_variant_id
from .files import require_plain_path
from .library_layout import GAME_RECORD, LIBRARY_ROOT, TRAINER_RECORD
# Import the defining module directly: mirror_browser re-exports this same
# function but pulls in the dashboard/page stack, which every start would pay.
from .mod_project import _control_key

SCHEMA_VERSION = 1
MAX_INDEX_BYTES = 128 * 1024 * 1024
MAX_METADATA_BYTES = 2 * 1024 * 1024
MAX_BINARY_BYTES = 64 * 1024 * 1024
MAX_CONTROLS = 4096
MAX_VERSIONS = 4096
MAX_SQL_STEPS = 2_000_000
MAX_SQL_VALUE_BYTES = 64 * 1024
_TITLE_ID = re.compile(r'[a-z0-9]+(?:-[a-z0-9]+)*\Z', re.ASCII)
_SOURCE_ID = re.compile(r'[1-9][0-9]{0,19}\Z', re.ASCII)
_SHA256 = re.compile(r'[0-9a-fA-F]{64}\Z', re.ASCII)
_TARGET = re.compile(r'[a-zA-Z_][a-zA-Z0-9_]{0,30}\Z', re.ASCII)
_MESSAGES = {
    'PLATFORM_UNSUPPORTED': 'Start game currently supports installed Steam games.',
    'INVALID_ID': 'A valid catalog title ID and source game ID are required.',
    'UNSAFE_PATH': 'An input path is not an ordinary project-contained path.',
    'INDEX_UNAVAILABLE': 'The local catalog is unavailable. Restore its matching index and manifest or refresh the library.',
    'INDEX_INVALID': 'The local catalog index is invalid or exceeds planning limits.',
    'INDEX_SCHEMA': 'Catalog schema 3 is required.',
    'TITLE_NOT_FOUND': 'The selected catalog title does not exist.',
    'VARIANT_NOT_FOUND': 'The selected store variant does not belong to this title.',
    'TRAINER_UNAVAILABLE': 'No unique native trainer is available for this store variant.',
    'SOURCE_UNAVAILABLE': 'Selected canonical source metadata is missing or unreadable.',
    'SOURCE_INVALID': 'Selected canonical source metadata is invalid or exceeds planning limits.',
    'SOURCE_ID_MISMATCH': 'Canonical source IDs do not match the selected catalog records.',
    'SOURCE_INDEX_MISMATCH': 'Selected catalog records differ from current canonical source metadata.',
    'LOADER_UNSUPPORTED': 'The selected trainer does not declare the trainerlib loader.',
    'HASH_UNAVAILABLE': 'A valid expected trainer SHA256 is required.',
    'BINARY_MISSING': 'The exact expected trainer DLL is missing.',
    'BINARY_QUARANTINED': 'The selected trainer DLL is quarantined.',
    'BINARY_UNAVAILABLE': 'The selected trainer DLL is unreadable or exceeds planning limits.',
    'BINARY_HASH_MISMATCH': 'The selected trainer DLL does not match the expected SHA256.',
    'BINARY_INVALID_PE': 'The selected trainer binary is not a valid PE DLL.',
    'BINARY_ARCHITECTURE': 'The selected DLL architecture is unsupported or inconsistent.',
    'CONTROLS_UNAVAILABLE': 'No native canonical controls are available.',
    'CONTROLS_INVALID': 'Canonical native controls are invalid, ambiguous, or exceed planning limits.',
    'GAME_METADATA_INVALID': 'Store correlation IDs or game-version metadata are invalid.',
    'TRAINER_BROKEN': 'Canonical metadata marks this trainer or its controls as broken.',
    'ACTIVATION_FLAGS_INVALID': 'Canonical trainer activation flags must be an unsigned 32-bit integer.',
    'ACTIVATION_FLAGS_UNSUPPORTED': 'Canonical trainer activation flags include unsupported behavior.',
    'INPUT_CHANGED': 'An input changed while the plan was being built.',
    # Added mods (Trainers/<title>/<mod>/): the mod store re-checks files and consent.
    'MOD_CHANGED': 'The added mod changed since it was added or confirmed. Check it again.',
    'MOD_VARIANT': 'This download is for a different Steam edition.',
    'MOD_NOT_ACKNOWLEDGED': 'Confirm running this added mod first.',
    'MOD_UNAVAILABLE': 'The added mod could not be read.',
    'MOD_FORMAT': 'This added mod is not a trainer package.',
}


class _PlanError(Exception):
    def __init__(self, code: str):
        self.code = code


def _fail(code: str):
    raise _PlanError(code)


def _relative(value: object, *, windows: bool = False) -> str:
    """Validate lexical components before pathlib can normalize away traversal."""
    if not isinstance(value, str) or not value or len(value) > 1024:
        _fail('UNSAFE_PATH')
    normalized = value.replace('\\', '/') if windows else value
    if any(ord(c) < 32 or c in '\\:<>"|?*' for c in normalized):
        _fail('UNSAFE_PATH')
    parts = normalized.split('/')
    for part in parts:
        reserved = part.split('.')[0].upper()
        if (part in ('', '.', '..') or part.endswith(('.', ' '))
                or reserved in {'CON', 'PRN', 'AUX', 'NUL',
                                *(f'COM{i}' for i in range(10)),
                                *(f'LPT{i}' for i in range(10))}):
            _fail('UNSAFE_PATH')
    return normalized


def _plain(path: Path, *, directory: bool = False):
    try:
        require_plain_path(path)
        info = path.lstat()
    except ValueError:
        _fail('UNSAFE_PATH')
    if directory:
        if not stat.S_ISDIR(info.st_mode):
            _fail('UNSAFE_PATH')
    elif not stat.S_ISREG(info.st_mode) or info.st_nlink != 1:
        _fail('UNSAFE_PATH')
    return info


def _read(path: Path, limit: int, unavailable: str) -> bytes:
    try:
        before = _plain(path)
        if before.st_size > limit:
            _fail(unavailable)
        flags = os.O_RDONLY | getattr(os, 'O_BINARY', 0) | getattr(os, 'O_NOFOLLOW', 0)
        with os.fdopen(os.open(path, flags), 'rb') as stream:
            opened = os.fstat(stream.fileno())
            if (opened.st_nlink != 1 or not stat.S_ISREG(opened.st_mode)
                    or _signature(before) != _signature(opened)):
                _fail('INPUT_CHANGED')
            raw = stream.read(limit + 1)
            after = os.fstat(stream.fileno())
        if len(raw) > limit:
            _fail(unavailable)
        if _signature(opened) != _signature(after) or _signature(after) != _signature(_plain(path)):
            _fail('INPUT_CHANGED')
        return raw
    except FileNotFoundError:
        _fail(unavailable)
    except OSError:
        _fail(unavailable)


def _object_pairs(pairs):
    result = {}
    for key, value in pairs:
        if key in result:
            raise ValueError('Duplicate metadata key')
        result[key] = value
    return result


def _invalid_constant(value):
    raise ValueError('Nonfinite JSON value')


def _metadata(path: Path):
    raw = _read(path, MAX_METADATA_BYTES, 'SOURCE_UNAVAILABLE')
    try:
        value = json.loads(raw.decode('utf-8-sig'), object_pairs_hook=_object_pairs,
                           parse_constant=_invalid_constant)
    except (ValueError, UnicodeError, RecursionError):
        _fail('SOURCE_INVALID')
    if not isinstance(value, dict):
        _fail('SOURCE_INVALID')
    return value, hashlib.sha256(raw).hexdigest()


def _text(value, limit=512, *, empty=False, code='SOURCE_INVALID'):
    if (not isinstance(value, str) or len(value) > limit or (not empty and not value)
            or any(ord(c) < 32 for c in value)):
        _fail(code)
    return value


def _versions(value):
    if (not isinstance(value, list) or len(value) > MAX_VERSIONS
            or any(type(v) is not int or not 0 <= v <= 0xFFFFFFFF for v in value)
            or len(value) != len(set(value))):
        _fail('GAME_METADATA_INVALID')
    return value


def _hotkeys(value):
    if (not isinstance(value, list) or len(value) > 16
            or any(not isinstance(g, list) or not 1 <= len(g) <= 8
                   or any(type(k) is not int or not 0 <= k <= 255 for k in g) for g in value)):
        _fail('CONTROLS_INVALID')
    return value


def _hosting(blueprint):
    # Activation configuration is distinct from blueprint feature flags.
    config = blueprint.get('config')
    if config is None:
        config = {}
    if not isinstance(config, dict):
        _fail('ACTIVATION_FLAGS_INVALID')
    activate = config.get('activate')
    if activate is None:
        activate = {}
    if not isinstance(activate, dict):
        _fail('ACTIVATION_FLAGS_INVALID')
    flags = activate.get('flags', 0)
    if type(flags) is not int or not 0 <= flags <= 0xFFFFFFFF:
        _fail('ACTIVATION_FLAGS_INVALID')
    # Preserve known suspend/resume declarations as metadata for the native
    # owner. Never silently enable masking/hiding or discard unknown flags.
    if flags & ~(1 | 2 | 16):
        _fail('ACTIVATION_FLAGS_UNSUPPORTED')
    return {'mode': 'external' if flags & 16 else 'game', 'activationFlags': flags}


def _controls(blueprint, game_id):
    cheats = blueprint.get('cheats') if isinstance(blueprint, dict) else None
    if not isinstance(cheats, list) or len(cheats) > MAX_CONTROLS:
        _fail('CONTROLS_INVALID')
    if not cheats:
        _fail('CONTROLS_UNAVAILABLE')
    controls, projection, ids, targets = [], [], set(), set()
    for cheat in cheats:
        if not isinstance(cheat, dict):
            _fail('CONTROLS_INVALID')
        name = _text(cheat.get('name'), code='CONTROLS_INVALID')
        category = _text(cheat.get('category', ''), 128, empty=True, code='CONTROLS_INVALID')
        kind = _text(cheat.get('type'), 64, code='CONTROLS_INVALID')
        target = _text(cheat.get('target'), 31, code='CONTROLS_INVALID')
        if not _TARGET.fullmatch(target):
            _fail('CONTROLS_INVALID')
        uuid = _text(cheat.get('uuid') if cheat.get('uuid') is not None else '',
                     128, empty=True, code='CONTROLS_INVALID')
        hotkeys = _hotkeys(cheat.get('hotkeys') if cheat.get('hotkeys') is not None else [])
        flags = cheat.get('flags', 0)
        default = cheat.get('defaultValue')
        if type(flags) is not int or not 0 <= flags <= 0xFFFFFFFF:
            _fail('CONTROLS_INVALID')
        if default is not None:
            try:
                if type(default) not in (bool, int, float) or not math.isfinite(default):
                    _fail('CONTROLS_INVALID')
            except OverflowError:
                _fail('CONTROLS_INVALID')
        control_id = _control_key('ref', game_id, uuid or [target, kind, category, name])
        if control_id in ids or target in targets:
            _fail('CONTROLS_INVALID')
        ids.add(control_id)
        targets.add(target)
        control = {'id': control_id, 'uuid': uuid or None, 'name': name,
                   'category': category, 'type': kind, 'target': target,
                   'defaultValue': default, 'hasDefaultValue': 'defaultValue' in cheat,
                   'flags': flags, 'hotkeys': hotkeys}
        args = cheat.get('args')
        if args is not None:
            if not isinstance(args, dict):
                _fail('CONTROLS_INVALID')
            for key in ('min', 'max', 'step'):
                if key not in args:
                    continue
                value = args[key]
                try:
                    if type(value) not in (int, float) or not math.isfinite(value):
                        _fail('CONTROLS_INVALID')
                except OverflowError:
                    _fail('CONTROLS_INVALID')
                control[key] = value
            if ('min' in control and 'max' in control and control['min'] > control['max']
                    or 'step' in control and control['step'] <= 0):
                _fail('CONTROLS_INVALID')
        controls.append(control)
        projection.append((uuid, name, category, kind, target, json.dumps(hotkeys, separators=(',', ':'))))
    return controls, Counter(projection)


def _pe_architecture(raw):
    if len(raw) < 64 or raw[:2] != b'MZ':
        _fail('BINARY_INVALID_PE')
    offset = struct.unpack_from('<I', raw, 0x3C)[0]
    if offset < 64 or offset + 26 > len(raw) or raw[offset:offset + 4] != b'PE\0\0':
        _fail('BINARY_INVALID_PE')
    machine, sections = struct.unpack_from('<HH', raw, offset + 4)
    optional_size, characteristics = struct.unpack_from('<HH', raw, offset + 20)
    if (not characteristics & 0x2000 or not 1 <= sections <= 96 or optional_size < 2
            or offset + 24 + optional_size + sections * 40 > len(raw)):
        _fail('BINARY_INVALID_PE')
    magic = struct.unpack_from('<H', raw, offset + 24)[0]
    if (machine, magic) == (0x8664, 0x20B) and optional_size >= 240:
        return 'x64'
    if (machine, magic) == (0x14C, 0x10B) and optional_size >= 224:
        return 'x86'
    _fail('BINARY_ARCHITECTURE')


def _rows(db, statement, args=(), limit=2):
    return db.execute(statement + ' LIMIT ?', (*args, limit)).fetchall()


def _catalog(root, title_id, game_id, *, include_trainer=True):
    path = root / '.workbench/mirror-catalog' / INDEX_NAME
    publication = CatalogPublication(path)
    try:
        with publication.read_index(stat_index=_plain) as before:
            if before.st_size > MAX_INDEX_BYTES:
                _fail('INDEX_INVALID')
            # Refuse sidecars: a checkpointed, fixed snapshot is required. immutable
            # also prevents SQLite from creating WAL/SHM files during this read.
            for suffix in ('-wal', '-shm', '-journal'):
                if os.path.lexists(str(path) + suffix):
                    _fail('INDEX_INVALID')
            uri = path.as_uri() + '?mode=ro&immutable=1'
            with closing(sqlite3.connect(uri, uri=True, timeout=1)) as db:
                db.row_factory = sqlite3.Row
                db.setlimit(sqlite3.SQLITE_LIMIT_LENGTH, MAX_SQL_VALUE_BYTES)
                db.setlimit(sqlite3.SQLITE_LIMIT_COLUMN, 64)
                db.setlimit(sqlite3.SQLITE_LIMIT_SQL_LENGTH, 16 * 1024)
                db.setlimit(sqlite3.SQLITE_LIMIT_EXPR_DEPTH, 32)
                db.execute('PRAGMA query_only=ON')
                db.execute('PRAGMA trusted_schema=OFF')
                steps = [0]

                def progress():
                    steps[0] += 1000
                    return int(steps[0] > MAX_SQL_STEPS)

                db.set_progress_handler(progress, 1000)
                tables = _rows(db, "SELECT name,type FROM sqlite_schema WHERE name IN"
                               " ('meta','titles','variants','trainers','cheats')", limit=6)
                if len(tables) != 5 or any(r['type'] != 'table' for r in tables):
                    _fail('INDEX_INVALID')
                publication.validate_index(db, verify_digest=True)
                meta = _rows(db, "SELECT value FROM meta WHERE key='schema_version'")
                if len(meta) != 1 or meta[0]['value'] != '3':
                    _fail('INDEX_SCHEMA')
                title = _rows(db, 'SELECT source_title_id,source_path FROM titles WHERE stable_id=?',
                              (title_id,))
                if not title:
                    _fail('TITLE_NOT_FOUND')
                variants = _rows(db, 'SELECT source_title_id,source_path,platform,version_path,updated_utc,'
                                 'supported_count,cheat_count FROM variants WHERE stable_id=? AND source_game_id=?',
                                 (title_id, game_id))
                if not variants:
                    _fail('VARIANT_NOT_FOUND')
                if len(title) != 1 or len(variants) != 1:
                    _fail('INDEX_INVALID')
                trainer, cheats = None, []
                if include_trainer:
                    trainers = _rows(db, 'SELECT source_trainer_id,source_title_id,source_path,loader,binary_sha,'
                                     'binary_url,released_utc,updated_utc,supported_count,cheat_count,gap'
                                     ' FROM trainers WHERE stable_id=? AND source_game_id=?',
                                     (title_id, game_id))
                    if len(trainers) != 1:
                        _fail('TRAINER_UNAVAILABLE')
                    trainer = dict(trainers[0])
                    cheats = [dict(r) for r in _rows(db, 'SELECT stable_id,uuid,name,category,type,target,hotkeys'
                                                   ' FROM cheats WHERE source_trainer_id=?',
                                                   (trainer['source_trainer_id'],), MAX_CONTROLS + 1)]
        return dict(title[0]), dict(variants[0]), trainer, cheats
    except CatalogIndexChanged:
        _fail('INPUT_CHANGED')
    except CatalogPublicationError:
        _fail('INDEX_UNAVAILABLE')
    except FileNotFoundError:
        _fail('INDEX_UNAVAILABLE')
    except OSError:
        _fail('INDEX_UNAVAILABLE')
    except (sqlite3.Error, KeyError, TypeError, IndexError):
        _fail('INDEX_INVALID')


def _build(root, title_id, game_id):
    title, variant, trainer, indexed_cheats = _catalog(root, title_id, game_id)
    source_title_id = title['source_title_id']
    trainer_id = trainer['source_trainer_id']
    if (not isinstance(source_title_id, str) or not _SOURCE_ID.fullmatch(source_title_id)
            or not isinstance(trainer_id, str) or not _SOURCE_ID.fullmatch(trainer_id)):
        _fail('SOURCE_ID_MISMATCH')
    base = f'games/{source_title_id}/{game_id}'
    for row, expected in ((title, f'titles/{source_title_id}'), (variant, base), (trainer, base)):
        if _relative(row['source_path']) != expected:
            _fail('UNSAFE_PATH')
    for row in (variant, trainer):
        if row['source_title_id'] != source_title_id:
            _fail('SOURCE_ID_MISMATCH')
    relative_base = f'{LIBRARY_ROOT}/{base}'
    game_path, trainer_path = f'{relative_base}/{GAME_RECORD}', f'{relative_base}/{TRAINER_RECORD}'
    game, game_sha = _metadata(root / game_path)
    native, trainer_sha = _metadata(root / trainer_path)
    args = native.get('loaderArgs')
    if not isinstance(args, dict):
        _fail('SOURCE_INVALID')
    if (game.get('id') != game_id or game.get('titleId') != source_title_id
            or native.get('id') != trainer_id or native.get('gameId') != game_id
            or native.get('titleId') != source_title_id or args.get('trainerId') != trainer_id):
        _fail('SOURCE_ID_MISMATCH')
    if native.get('loader') != 'trainerlib' or trainer['loader'] != 'trainerlib':
        _fail('LOADER_UNSUPPORTED')
    if (native.get('brokenCheatUuids') or native.get('broken')
            or native.get('status') == 'broken' or trainer['gap'] == 'broken'):
        _fail('TRAINER_BROKEN')
    if native.get('quarantined') or native.get('status') == 'quarantined' or trainer['gap'] == 'quarantined':
        _fail('BINARY_QUARANTINED')
    expected_sha = args.get('binaryHash')
    if not isinstance(expected_sha, str) or not _SHA256.fullmatch(expected_sha):
        _fail('HASH_UNAVAILABLE')
    expected_sha = expected_sha.lower()
    if not isinstance(trainer['binary_sha'], str) or not _SHA256.fullmatch(trainer['binary_sha']):
        _fail('HASH_UNAVAILABLE')
    platform = _text(game.get('platformId'), 32, code='GAME_METADATA_INVALID')
    if not re.fullmatch(r'[a-z][a-z0-9-]{0,31}', platform):
        _fail('GAME_METADATA_INVALID')
    correlations = game.get('correlationIds')
    if (not isinstance(correlations, list) or not 1 <= len(correlations) <= 32
            or any(not isinstance(c, str) or len(c) > 256 or not c.startswith(platform + ':')
                   or not c[len(platform) + 1:] or any(ord(k) < 33 for k in c) for c in correlations)
            or len(correlations) != len(set(correlations))):
        _fail('GAME_METADATA_INVALID')
    if platform == 'steam' and any(not re.fullmatch(r'steam:[1-9][0-9]{0,9}', c) for c in correlations):
        _fail('GAME_METADATA_INVALID')
    version_path = _relative(game.get('versionPath'), windows=True)
    supported = _versions(native.get('supportedVersions'))
    game_trainer = game.get('trainer')
    if not isinstance(game_trainer, dict):
        _fail('GAME_METADATA_INVALID')
    game_supported = _versions(game_trainer.get('supportedVersions'))
    controls, projection = _controls(native.get('blueprint'), game_id)
    hosting = _hosting(native['blueprint'])
    try:
        indexed_projection = Counter()
        for row in indexed_cheats:
            if row['stable_id'] != title_id:
                _fail('SOURCE_INDEX_MISMATCH')
            hotkeys = json.loads(row['hotkeys'])
            indexed_projection[(row['uuid'] or '', row['name'] or '', row['category'] or '',
                                row['type'] or '', row['target'] or '',
                                json.dumps(hotkeys, separators=(',', ':')))] += 1
    except (ValueError, TypeError, RecursionError):
        _fail('SOURCE_INDEX_MISMATCH')
    comparisons = (
        (trainer['binary_sha'].lower(), expected_sha),
        (variant['platform'], platform),
        (variant['version_path'], game.get('versionPath')),
        (trainer['supported_count'], len(supported)),
        (variant['supported_count'], len(game_supported)),
        (trainer['cheat_count'], len(controls)),
        (variant['cheat_count'], game_trainer.get('cheatCount')),
        (trainer['binary_url'] or '', str(args.get('binaryUrl') or '')),
        (trainer['released_utc'] or '', str(native.get('releasedAt') or '')),
        (trainer['updated_utc'] or '', str(native.get('updatedAt') or '')),
        (variant['updated_utc'] or '', str(game.get('updatedAt') or '')),
        (projection, indexed_projection),
    )
    if any(left != right for left, right in comparisons):
        _fail('SOURCE_INDEX_MISMATCH')
    binary_path = f'{relative_base}/binaries/Trainer_{trainer_id}_{expected_sha[:10]}.dll'
    candidate = root / binary_path
    try:
        _plain(candidate.parent, directory=True)
    except FileNotFoundError:
        _fail('BINARY_MISSING')
    # Fixed adjacent quarantine markers only. Never enumerate other DLLs or
    # substitute another trainer/architecture/store when the selected one is absent.
    for suffix in ('.quarantine', '.quarantined', '.blocked'):
        if os.path.lexists(str(candidate) + suffix):
            _fail('BINARY_QUARANTINED')
    if not os.path.lexists(candidate):
        _fail('BINARY_MISSING')
    raw = _read(candidate, MAX_BINARY_BYTES, 'BINARY_UNAVAILABLE')
    if hashlib.sha256(raw).hexdigest() != expected_sha:
        _fail('BINARY_HASH_MISMATCH')
    architecture = _pe_architecture(raw)
    return {
        'ok': True, 'schemaVersion': SCHEMA_VERSION, 'titleId': title_id,
        'sourceTitleId': source_title_id, 'variantId': game_id, 'trainerId': trainer_id,
        'platform': platform, 'correlationIds': correlations, 'versionPath': version_path,
        'loader': 'trainerlib',
        'hosting': hosting,
        'binary': {'path': binary_path, 'sha256': expected_sha, 'size': len(raw),
                   'architecture': architecture},
        'source': {'gamePath': game_path, 'gameSha256': game_sha,
                   'trainerPath': trainer_path, 'trainerSha256': trainer_sha,
                   'indexBinding': 'indexed-fields-cross-checked'},
        'version': {'algorithm': 'pe-coff-timestamp' if Path(version_path).suffix.lower() in ('.dll', '.exe')
                    else 'unknown', 'gameVersion': None, 'fallbackGameVersion': 0,
                    'verified': False, 'supportedVersions': supported, 'compatibility': 'unverified'},
        'controls': controls, 'initialVars': [c['target'] for c in controls],
        'execution': False, 'releaseEligible': False,
    }


def _validated_plan(project_root, title_id, variant_id, builder):
    """Return a validated plan or ``{ok: False, schemaVersion: 1, error: ...}``.

    IDs are mandatory: no commands, renderer control IDs, executable paths, or
    alternate index/library locations are accepted. No input is modified.
    """
    try:
        if (not isinstance(title_id, str) or len(title_id) > 128 or not _TITLE_ID.fullmatch(title_id)
                or not isinstance(variant_id, str) or not _SOURCE_ID.fullmatch(variant_id)):
            _fail('INVALID_ID')
        try:
            root = Path(project_root).absolute()
            if '..' in root.parts or (os.name == 'nt' and str(root).startswith(('\\\\', '//'))):
                _fail('UNSAFE_PATH')
            _plain(root, directory=True)
        except (OSError, TypeError, ValueError):
            _fail('UNSAFE_PATH')
        return builder(root, title_id, variant_id)
    except _PlanError as error:
        return {'ok': False, 'schemaVersion': SCHEMA_VERSION,
                'error': {'code': error.code, 'message': _MESSAGES[error.code]}}


def build_plan(project_root: Path | str, title_id: str, variant_id: str) -> dict:
    """Build a trainer plan without executing it."""
    return _validated_plan(project_root, title_id, variant_id, _build)


def _game_launch(root, title_id, game_id):
    _, ids = _steam_game(root, title_id, game_id)
    return {'ok': True, 'schemaVersion': 1, 'titleId': title_id, 'variantId': game_id,
            'platform': 'steam', 'appIds': ids}


def _steam_game(root, title_id, game_id):
    """The selected Steam store variant's canonical game metadata and app IDs."""
    title, variant, _, _ = _catalog(root, title_id, game_id, include_trainer=False)
    source_id = title['source_title_id']
    path = _relative(variant['source_path'])
    if path.startswith(STEAM_VARIANT_PREFIX):
        app_id = path.removeprefix(STEAM_VARIANT_PREFIX)
        try:
            expected_id = steam_variant_id(app_id)
        except ValueError:
            _fail('SOURCE_INVALID')
        if (expected_id != game_id or variant['source_title_id'] != source_id
                or variant['platform'] != 'steam'):
            _fail('SOURCE_INDEX_MISMATCH')
        if not any(app_id in pack.steam_app_ids for pack in managed_trainers(root, title_id)):
            _fail('SOURCE_UNAVAILABLE')
        return {}, [app_id]
    if not isinstance(source_id, str) or not _SOURCE_ID.fullmatch(source_id):
        _fail('SOURCE_ID_MISMATCH')
    base = f'games/{source_id}/{game_id}'
    if _relative(title['source_path']) != f'titles/{source_id}' or path != base:
        _fail('UNSAFE_PATH')
    if variant['source_title_id'] != source_id:
        _fail('SOURCE_ID_MISMATCH')
    game, _ = _metadata(root / LIBRARY_ROOT / base / GAME_RECORD)
    if game.get('id') != game_id or game.get('titleId') != source_id:
        _fail('SOURCE_ID_MISMATCH')
    if game.get('platformId') != variant['platform']:
        _fail('SOURCE_INDEX_MISMATCH')
    if game.get('platformId') != 'steam':
        _fail('PLATFORM_UNSUPPORTED')
    correlations = game.get('correlationIds')
    if not isinstance(correlations, list) or not 1 <= len(correlations) <= 32:
        _fail('GAME_METADATA_INVALID')
    ids = []
    for value in correlations:
        if (not isinstance(value, str) or not re.fullmatch(r'steam:[1-9][0-9]{0,9}', value)
                or int(value[6:]) > 0xffffffff or value[6:] in ids):
            _fail('GAME_METADATA_INVALID')
        ids.append(value[6:])
    return game, ids


def build_game_launch_plan(project_root: Path | str, title_id: str, variant_id: str) -> dict:
    """Resolve only the selected store identity; no trainer or game binaries needed."""
    return _validated_plan(project_root, title_id, variant_id, _game_launch)


def _own(root, title_id, game_id):
    game, ids = _steam_game(root, title_id, game_id)
    version_path = None if game.get('versionPath') is None else _relative(game['versionPath'], windows=True)
    return {
        'ok': True, 'schemaVersion': SCHEMA_VERSION, 'titleId': title_id, 'variantId': game_id,
        'platform': 'steam', 'correlationIds': [f'steam:{value}' for value in ids],
        'versionPath': version_path, 'loader': 'own',
        # No supported list: the owner's locations file is keyed by the build
        # discovery observes, and an unlisted build is refused by the host.
        'version': {'algorithm': 'pe-coff-timestamp', 'supportedVersions': None},
        'execution': False, 'releaseEligible': False,
    }


def _store_runnable(root, title_id, mod_id):
    # Imported here: only an added mod needs the store, which re-hashes every
    # file against mod.json and requires the owner's one-time consent.
    from .mod_store import runnable
    return runnable(root, title_id, mod_id)


def _added(root, title_id, game_id, mod_id, runnable):
    """A package the owner added or installed from a managed datapack.

    The store identity and game-version source come from the selected catalog
    variant, exactly as for the owner's own mod; the trainer comes only from the
    mod folder, whose bytes are checked against ``mod.json`` as they are read.
    No catalog trainer row is involved, the package is third-party and
    unreviewed, and nothing here is release evidence.
    """
    from .mod_store import ModStoreError, check_mod_id, control_key, restrict_trainer_correlations

    try:
        check_mod_id(mod_id)
        info = runnable(root, title_id, mod_id)
        if info.get('format') != 'trainerlib':
            _fail('MOD_FORMAT')
        game, ids = _steam_game(root, title_id, game_id)
        correlations = restrict_trainer_correlations(info, [f'steam:{value}' for value in ids])
    except ModStoreError as error:
        code = error.code if error.code in _MESSAGES else 'MOD_UNAVAILABLE'
        _fail(code)
    folder = Path(info['folder'])
    recorded = {row['path']: row['sha256'] for row in info['files']}
    try:
        relative_folder = folder.absolute().relative_to(root).as_posix()
    except ValueError:
        _fail('UNSAFE_PATH')

    def verified(relative, raw):
        if recorded.get(relative) != hashlib.sha256(raw).hexdigest():
            _fail('MOD_CHANGED')
        return raw

    raw = verified('trainer.json', _read(folder / 'trainer.json', MAX_METADATA_BYTES, 'MOD_UNAVAILABLE'))
    try:
        native = json.loads(raw.decode('utf-8-sig'), object_pairs_hook=_object_pairs,
                            parse_constant=_invalid_constant)
    except (ValueError, UnicodeError, RecursionError):
        _fail('SOURCE_INVALID')
    if not isinstance(native, dict) or not isinstance(native.get('blueprint'), dict):
        _fail('SOURCE_INVALID')
    controls, _ = _controls(native['blueprint'], game_id)
    for control in controls:
        identity = control['uuid'] or [control['target'], control['type'], control['category'], control['name']]
        # The page keys and groups an added mod's controls under the mod's own name.
        control['id'] = control_key(title_id, mod_id, identity)
        control['category'] = info['name']
    hosting = _hosting(native['blueprint'])
    supported = native.get('supportedVersions')
    supported = None if supported is None else _versions(supported)
    entry = info['entry']
    if not isinstance(entry, str) or not entry.lower().startswith('binaries/') or not entry.lower().endswith('.dll'):
        _fail('MOD_FORMAT')
    binary = verified(entry, _read(folder / entry, MAX_BINARY_BYTES, 'BINARY_UNAVAILABLE'))
    architecture = _pe_architecture(binary)
    version_path = None if game.get('versionPath') is None else _relative(game['versionPath'], windows=True)
    return {
        'ok': True, 'schemaVersion': SCHEMA_VERSION, 'titleId': title_id, 'variantId': game_id,
        'trainerId': mod_id, 'modId': mod_id, 'origin': 'third-party',
        'platform': 'steam', 'correlationIds': correlations, 'versionPath': version_path,
        'loader': 'trainerlib', 'hosting': hosting,
        'binary': {'path': f'{relative_folder}/{entry}', 'sha256': hashlib.sha256(binary).hexdigest(),
                   'size': len(binary), 'architecture': architecture},
        'source': {'modPath': relative_folder, 'modSha256': info['sha256'], 'indexBinding': 'mod-json-hashes'},
        # Absent list: the package names no builds, so any running build is tried.
        'version': {'algorithm': 'pe-coff-timestamp', 'gameVersion': None, 'fallbackGameVersion': 0,
                    'verified': False, 'supportedVersions': supported, 'compatibility': 'unverified'},
        'controls': controls, 'initialVars': [c['target'] for c in controls],
        'execution': False, 'releaseEligible': False,
    }


def build_added_plan(project_root: Path | str, title_id: str, variant_id: str, mod_id: str,
                     *, runnable=_store_runnable) -> dict:
    """A trainer plan for a third-party trainer package the owner added and agreed to run."""
    return _validated_plan(project_root, title_id, variant_id,
                           lambda root, title, game: _added(root, title, game, mod_id, runnable))


def build_own_plan(project_root: Path | str, title_id: str, variant_id: str) -> dict:
    """Store identity and game-version source for running the owner's own mod.

    No trainer, binary or supported-version list is involved, and the result is
    never release evidence: it only lets discovery find the exact running game.
    """
    return _validated_plan(project_root, title_id, variant_id, _own)
