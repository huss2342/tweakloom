"""Trainer import, inspection and local run consent.

People can add several trainers with "+ Add trainer" or copy them into the
visible ``Trainers`` folder with Explorer. Detection reads files to determine
the format. Added trainers stay third-party and unreviewed. The store records
their hashes and requires explicit consent before they can run.
Run approvals live in the local workspace, apart from the trainer files.

``Trainers/`` is Git-ignored and protected from library sync. Adds are staged
under ``.workbench/mod-staging/`` and published with one rename.
Managed datapack trainers share the game page and consent store. Their bytes
stay in the companion's installed package objects.
"""
from __future__ import annotations

import hashlib
import json
import os
import re
import shutil
import stat
import struct
import tempfile
import time
import tomllib
import uuid
import zipfile
from dataclasses import dataclass, field
from datetime import datetime, timezone
from pathlib import Path, PurePosixPath

from . import authoring
from .datapacks import InstalledPack, managed_trainers
from .files import atomic_write_utf8, ensure_plain_directory, reject_link, require_plain_path
from .library_layout import LIBRARY_ROOT, MOD_CONSENT_DIR
from .local_games import GAME_FILE as LOCAL_GAME_FILE, LOCAL_GAME_ID
from .mirror_catalog import read_ct_labels, slugify
from .mod_project import _control_key

MODS_DIR = 'Trainers'
STAGING_DIR = ('.workbench', 'mod-staging')
MOD_FILE = 'mod.json'
# New folder IDs leave this name to the library trainer. Legacy folders
# keep their ID and use a separate lane in the desktop trainer group.
LIBRARY_MOD_ID = 'store-trainer'
SCHEMA = 'tweakloom-mod'
VERSION = 1
FORMATS = ('tweakloom-lua', 'trainerlib', 'cheat-engine-table', 'launch-only')
ORIGIN_THIRD_PARTY = 'third-party'

MAX_MODS_PER_GAME = 32
MAX_FOUND = 64
MAX_FILES = 256
MAX_BYTES = 64 * 1024 * 1024
MAX_DEPTH = 4
MAX_MOD_ID = 48
MAX_DISPLAY_NAME = 80
MAX_PART = 120
MAX_MOD_JSON = 128 * 1024
MAX_MANIFEST = 64 * 1024
MAX_TRAINER_JSON = 4 * 1024 * 1024
MAX_TABLE = 8 * 1024 * 1024
MAX_CONTROLS = 512
MAX_CONTROL_NAME = 120
# A shared mod is one zip file: a manifest plus files/<path> for every file, with hashes.
PACKAGE_SUFFIX = '.tweakloom-mod'
PACKAGE_MANIFEST = 'tweakloom-mod.json'
MANAGED_PACKAGE = 'trainers/trainer.tweakloom-mod'
MANAGED_TRAINER = re.compile(r'dp-[0-9a-f]{40}')
PACKAGE_SCHEMA = 'tweakloom-mod-package'
PACKAGE_VERSION = 1
MAX_PACKAGE_RATIO = 200
ZIP_FILE_TYPE = 0o170000
ZIP_REGULAR = 0o100000
# Formats whose files a person can read and edit; "Make my copy" applies to these.
COPYABLE = ('tweakloom-lua', 'cheat-engine-table')

TITLE_ID = re.compile(r'[a-z0-9]+(?:-[a-z0-9]+)*')
SHA256 = re.compile(r'[0-9a-f]{64}')
_BAD_PART = re.compile(r'[<>:"/\\|?*\x00-\x1f\x7f]')
_CONTROL_TEXT = re.compile(r'[\x00-\x1f\x7f]')
_SCRIPT_ENTRY = re.compile(rb'<(?:AssemblerScript|LuaScript)\b', re.I)
_DTD = re.compile(rb'<!(?:DOCTYPE|ENTITY)', re.I)
IMAGE_FILE_DLL = 0x2000


class ModStoreError(Exception):
    """A fixed, user-explainable refusal; ``code`` never carries file text or paths."""

    def __init__(self, code: str, problems: list[dict] | None = None):
        super().__init__(code)
        self.code = code
        # Code-first Lua only: [{line, code, message}] from the describe pass.
        self.problems = problems or []


# Code-first Lua mods are described by the own host (no game, no writes). The tool
# configures the runner for its root; without one they cannot be read here.
_describe_runner = None


def configure(root: Path) -> None:
    global _describe_runner
    from . import lua_describe
    _describe_runner = lua_describe.run_host(Path(root))


def _fail(code: str):
    raise ModStoreError(code)


def check_title(title: str) -> str:
    if (not isinstance(title, str) or not 1 <= len(title) <= 128 or not TITLE_ID.fullmatch(title)
            or authoring.RESERVED_FOLDER.fullmatch(title)):
        _fail('MOD_TITLE_INVALID')
    return title


def check_mod_id(mod_id: str) -> str:
    if (not isinstance(mod_id, str) or not 1 <= len(mod_id) <= MAX_MOD_ID
            or not authoring.CONTROL_ID.fullmatch(mod_id) or authoring.RESERVED_FOLDER.fullmatch(mod_id)):
        _fail('MOD_UNKNOWN')
    return mod_id


def check_display_name(name: str) -> str:
    text = name.strip() if isinstance(name, str) else ''
    if not 1 <= len(text) <= MAX_DISPLAY_NAME or _CONTROL_TEXT.search(text):
        _fail('MOD_DISPLAY_NAME_INVALID')
    return text


def _portable_part(part: str) -> bool:
    stem = part.split('.', 1)[0].lower()
    return (1 <= len(part) <= MAX_PART and part not in ('.', '..') and not _BAD_PART.search(part)
            and not part.endswith((' ', '.')) and not authoring.RESERVED_FOLDER.fullmatch(stem))


def mod_scope(title: str, mod_id: str) -> str:
    # Both are kebab-case, so "_" separates them unambiguously; _control_key keeps
    # a scope of at most 80 [A-Za-z0-9_-] characters readable and hashes others.
    return f'{title}_{mod_id}'


def control_key(title: str, mod_id: str, identity: object) -> str:
    return _control_key('mod', mod_scope(title, mod_id), identity)


# ---------------------------------------------------------------- inventory


@dataclass
class _File:
    relative: str          # POSIX path inside the mod
    path: Path
    size: int
    sha256: str | None = None


@dataclass
class _Inventory:
    root: Path             # the folder, or the single file's parent
    files: list[_File] = field(default_factory=list)
    single: bool = False

    def find(self, relative: str) -> _File | None:
        wanted = relative.lower()
        return next((item for item in self.files if item.relative.lower() == wanted), None)


def _plain_file_info(path: Path) -> os.stat_result:
    try:
        reject_link(path)
        info = path.lstat()
    except FileNotFoundError:
        _fail('MOD_NOT_FOUND')
    except ValueError:
        _fail('MOD_PATH_UNSAFE')
    except OSError:
        _fail('MOD_NOT_FOUND')
    if not stat.S_ISREG(info.st_mode) or info.st_nlink != 1:
        _fail('MOD_PATH_UNSAFE')
    return info


def _inventory(source: Path, *, skip_mod_file: bool = False) -> _Inventory:
    """Every file of a mod, refusing links, junctions, hard links and oversize trees."""
    try:
        reject_link(source)
        info = source.lstat()
    except FileNotFoundError:
        _fail('MOD_NOT_FOUND')
    except ValueError:
        _fail('MOD_PATH_UNSAFE')
    except OSError:
        _fail('MOD_NOT_FOUND')
    if stat.S_ISREG(info.st_mode):
        if not _portable_part(source.name):
            _fail('MOD_FILE_NAME_INVALID')
        file_info = _plain_file_info(source)
        if file_info.st_size > MAX_BYTES:
            _fail('MOD_TOO_LARGE')
        return _Inventory(source.parent, [_File(source.name, source, file_info.st_size)], single=True)
    if not stat.S_ISDIR(info.st_mode):
        _fail('MOD_PATH_UNSAFE')
    inventory = _Inventory(source)
    total = 0
    seen: set[str] = set()
    pending = [(source, ())]
    while pending:
        directory, parts = pending.pop()
        try:
            children = sorted(directory.iterdir(), key=lambda item: item.name)
        except OSError:
            _fail('MOD_NOT_FOUND')
        for child in children:
            if not parts and skip_mod_file and child.name.lower() == MOD_FILE:
                continue
            if not _portable_part(child.name):
                _fail('MOD_FILE_NAME_INVALID')
            relative_parts = (*parts, child.name)
            try:
                reject_link(child)
                child_info = child.lstat()
            except ValueError:
                _fail('MOD_PATH_UNSAFE')
            except OSError:
                _fail('MOD_NOT_FOUND')
            if stat.S_ISDIR(child_info.st_mode):
                if len(relative_parts) >= MAX_DEPTH:
                    _fail('MOD_TOO_DEEP')
                pending.append((child, relative_parts))
                continue
            if not stat.S_ISREG(child_info.st_mode) or child_info.st_nlink != 1:
                _fail('MOD_PATH_UNSAFE')
            relative = '/'.join(relative_parts)
            if relative.lower() in seen:
                _fail('MOD_FILE_NAME_INVALID')
            seen.add(relative.lower())
            total += child_info.st_size
            if len(inventory.files) >= MAX_FILES:
                _fail('MOD_TOO_MANY_FILES')
            if total > MAX_BYTES:
                _fail('MOD_TOO_LARGE')
            inventory.files.append(_File(relative, child, child_info.st_size))
    inventory.files.sort(key=lambda item: item.relative)
    if not inventory.files:
        _fail('MOD_UNRECOGNISED')
    return inventory


def _read(item: _File, maximum: int, code: str) -> bytes:
    if item.size > maximum:
        _fail(code)
    try:
        with item.path.open('rb') as stream:
            data = stream.read(maximum + 1)
    except OSError:
        _fail('MOD_NOT_FOUND')
    if len(data) > maximum:
        _fail(code)
    return data


def _hash(item: _File) -> str:
    digest = hashlib.sha256()
    size = 0
    try:
        with item.path.open('rb') as stream:
            while chunk := stream.read(1024 * 1024):
                size += len(chunk)
                if size > MAX_BYTES:
                    _fail('MOD_TOO_LARGE')
                digest.update(chunk)
    except OSError:
        _fail('MOD_NOT_FOUND')
    if size != item.size:
        _fail('MOD_CHANGED')
    return digest.hexdigest()


def combined_hash(files: list[dict]) -> str:
    """One identity for a mod's exact bytes: sha256 of sorted ``path:sha256`` lines."""
    lines = sorted(f"{row['path']}:{row['sha256']}" for row in files)
    return hashlib.sha256('\n'.join(lines).encode('utf-8')).hexdigest()


# ---------------------------------------------------------------- formats


def _pe_kind(head: bytes) -> str | None:
    """'dll', 'exe' or None: header fields only, nothing loaded."""
    if len(head) < 64 or head[:2] != b'MZ':
        return None
    offset = struct.unpack_from('<I', head, 0x3C)[0]
    if offset + 24 > len(head) or head[offset:offset + 4] != b'PE\0\0':
        return None
    characteristics = struct.unpack_from('<H', head, offset + 22)[0]
    return 'dll' if characteristics & IMAGE_FILE_DLL else 'exe'


def _head(item: _File, size: int = 4096) -> bytes:
    try:
        with item.path.open('rb') as stream:
            return stream.read(size)
    except OSError:
        _fail('MOD_NOT_FOUND')


def _is_table(item: _File) -> bool:
    head = _head(item, 512).lstrip(b'\xef\xbb\xbf').lstrip()
    return head.startswith(b'<?xml') and b'<CheatTable' in _head(item) or head.startswith(b'<CheatTable')


def _lua_project(inventory: _Inventory) -> dict:
    manifest_file = inventory.find('manifest.toml')
    controls_file = inventory.find(authoring.OWNER_CONTROLS_NAME)
    try:
        manifest = tomllib.loads(_read(manifest_file, MAX_MANIFEST, 'MOD_MANIFEST_INVALID').decode('utf-8'))
    except (UnicodeDecodeError, tomllib.TOMLDecodeError):
        _fail('MOD_MANIFEST_INVALID')
    trainer = manifest.get('trainer')
    if not isinstance(trainer, dict) or trainer.get('runtime', 'lua') != 'lua':
        _fail('MOD_MANIFEST_INVALID')
    entrypoint = trainer.get('entrypoint', 'src/main.lua')
    if (not isinstance(entrypoint, str) or not entrypoint.endswith('.lua') or len(entrypoint) > 200
            or PurePosixPath(entrypoint).is_absolute() or '..' in PurePosixPath(entrypoint).parts
            or '\\' in entrypoint):
        _fail('MOD_MANIFEST_INVALID')
    execution = manifest.get('execution')
    if execution is not None and execution != {'abi': authoring.LUA_EXECUTION_ABI,
                                                'controls': authoring.OWNER_CONTROLS_NAME}:
        _fail('MOD_MANIFEST_INVALID')
    try:
        document = authoring.parse_controls(_read(controls_file, authoring.MAX_DOCUMENT_BYTES,
                                                  'MOD_CONTROLS_INVALID'))
    except authoring.AuthoringError:
        _fail('MOD_CONTROLS_INVALID')
    controls = []
    for control in document['controls']:
        value = control['value']
        row = {'identity': slugify(control['id']) or control['id'], 'name': control['label'],
               'kind': value['kind']}
        for key in ('min', 'max', 'step'):
            if key in value:
                row[key] = value[key]
        controls.append(row)
    name = trainer.get('name') if isinstance(trainer.get('name'), str) else None
    return {'format': 'tweakloom-lua', 'entry': manifest_file.relative, 'controls': controls,
            'name': name, 'warnings': [] if inventory.find(entrypoint) else ['LUA_DEFAULT_SCRIPT']}


def _trainer_package(inventory: _Inventory) -> dict:
    # Imported lazily: trainer_plan validates blueprints exactly as library trainers are checked.
    from .trainer_plan import _PlanError, _controls, _hosting

    trainer_file = inventory.find('trainer.json')
    try:
        document = json.loads(_read(trainer_file, MAX_TRAINER_JSON, 'MOD_TRAINER_INVALID').decode('utf-8'))
    except (UnicodeDecodeError, ValueError):
        _fail('MOD_TRAINER_INVALID')
    if not isinstance(document, dict):
        _fail('MOD_TRAINER_INVALID')
    try:
        rows, _ = _controls(document.get('blueprint'), 'mod')
    except _PlanError:
        _fail('MOD_CONTROLS_INVALID')
    try:
        hosting = _hosting(document['blueprint'])['mode']
    except _PlanError:
        _fail('MOD_TRAINER_INVALID')
    binaries = [item for item in inventory.files if item.relative.lower().startswith('binaries/')]
    libraries = [item for item in binaries if item.relative.lower().endswith('.dll')]
    # One mod pack = one trainer: exactly one DLL, nothing else beside it.
    if len(libraries) != 1 or len(binaries) != 1 or libraries[0].relative.count('/') != 1:
        _fail('MOD_TRAINER_INVALID')
    if _pe_kind(_head(libraries[0])) != 'dll':
        _fail('MOD_TRAINER_INVALID')
    controls = []
    for row in rows:
        control = {'identity': row['uuid'] or [row['target'], row['type'], row['category'], row['name']],
                   'name': row['name'], 'kind': row['type']}
        if row['category']:
            control['category'] = row['category']
        for key in ('min', 'max', 'step'):
            if key in row:
                control[key] = row[key]
        controls.append(control)
    return {'format': 'trainerlib', 'entry': libraries[0].relative, 'controls': controls,
            'name': None, 'warnings': ['DLL_UNREVIEWED'], 'hosting': hosting}


def _cheat_table(item: _File) -> dict:
    raw = _read(item, MAX_TABLE, 'MOD_TOO_LARGE')
    if _DTD.search(raw):
        _fail('MOD_TABLE_INVALID')
    rows = read_ct_labels(item.path)
    controls = []
    for row in rows[:MAX_CONTROLS]:
        kind = row['type'] or ''
        controls.append({'identity': row['mod_id'], 'name': row['name'],
                         'kind': 'toggle' if not kind or 'script' in kind.lower() else 'number'})
    warnings = []
    if _SCRIPT_ENTRY.search(raw):
        warnings.append('CT_SCRIPTS')
    if not controls:
        warnings.append('CT_RUNTIME_ENTRIES')
    return {'format': 'cheat-engine-table', 'entry': item.relative, 'controls': controls,
            'name': None, 'warnings': warnings}


def _classify(inventory: _Inventory) -> dict:
    if not inventory.single:
        if inventory.find('manifest.toml') and inventory.find(authoring.OWNER_CONTROLS_NAME):
            return _lua_project(inventory)
        if inventory.find('trainer.json'):
            return _trainer_package(inventory)
    tables = [item for item in inventory.files if item.relative.lower().endswith('.ct') and _is_table(item)]
    programs, libraries = [], []
    for item in inventory.files:
        kind = _pe_kind(_head(item)) if item.size >= 64 else None
        (programs if kind == 'exe' else libraries if kind == 'dll' else []).append(item)
    if len(tables) + len(programs) > 1:
        _fail('MOD_MIXED')
    if tables:
        return _cheat_table(tables[0])
    if programs:
        if libraries:
            _fail('MOD_MIXED')
        return {'format': 'launch-only', 'entry': programs[0].relative, 'controls': [], 'name': None,
                'warnings': ['LAUNCH_ONLY']}
    if libraries:
        _fail('MOD_DLL_ALONE')
    if any(item.relative.lower().endswith('.lua') for item in inventory.files):
        return _code_first(inventory)
    _fail('MOD_UNRECOGNISED')


def _code_first_source(inventory: _Inventory) -> tuple[_File, str]:
    from . import lua_describe

    top = [item for item in inventory.files if '/' not in item.relative and item.relative.lower().endswith('.lua')]
    named = [item for item in top if item.relative.lower() == 'mod.lua']
    chosen = named[0] if named else top[0] if len(top) == 1 else None
    if chosen is None:
        _fail('MOD_LUA_NEEDS_PROJECT')
    try:
        source = _read(chosen, lua_describe.MAX_SOURCE_BYTES, 'MOD_TOO_LARGE').decode('utf-8')
    except UnicodeDecodeError:
        _fail('MOD_LUA_NEEDS_PROJECT')
    if not lua_describe.is_code_first(source):
        _fail('MOD_LUA_NEEDS_PROJECT')
    return chosen, source


def _code_first(inventory: _Inventory, expected_hashes: dict[str, str] | None = None) -> dict:
    """List declarations via the own host. Managed Lua must match approved bytes."""
    from . import lua_describe

    chosen, source = _code_first_source(inventory)
    if (expected_hashes is not None
            and hashlib.sha256(source.encode('utf-8')).hexdigest() != expected_hashes.get(chosen.relative)):
        _fail('MOD_CHANGED')
    if _describe_runner is None:
        _fail('MOD_LUA_HOST_MISSING')
    try:
        described = lua_describe.describe(source, run=_describe_runner)
    except lua_describe.DescribeError as error:
        if error.code == 'LUA_PROBLEMS':
            raise ModStoreError('MOD_LUA_PROBLEMS', error.problems) from error
        _fail('MOD_LUA_HOST_MISSING' if error.code in ('HOST_MISSING', 'HOST_INVALID') else 'MOD_LUA_UNREADABLE')
    controls = []
    for control in described['document']['controls']:
        value = control['value']
        row = {'identity': slugify(control['id']) or control['id'], 'name': control['label'], 'kind': value['kind']}
        for key in ('min', 'max', 'step'):
            if key in value:
                row[key] = value[key]
        controls.append(row)
    return {'format': 'tweakloom-lua', 'entry': chosen.relative, 'controls': controls,
            'name': described['name'], 'warnings': [], 'code_first': True}


def _suggested_name(source: Path, inventory: _Inventory, detected: dict) -> str:
    raw = detected.get('name') or (Path(detected['entry']).stem if inventory.single else source.name)
    text = re.sub(r'[\x00-\x1f\x7f]+', ' ', str(raw)).strip()[:MAX_DISPLAY_NAME].strip()
    return text or 'Mod'


def _derived(value) -> bool:
    """``derivedFrom``: which mod a copy was made from (shown, never trusted for origin)."""
    return value is None or (
        isinstance(value, dict) and set(value) == {'titleId', 'modId', 'name', 'sha256'}
        and isinstance(value['titleId'], str) and TITLE_ID.fullmatch(value['titleId']) is not None
        and isinstance(value['modId'], str) and len(value['modId']) <= MAX_MOD_ID
        and authoring.CONTROL_ID.fullmatch(value['modId']) is not None
        and isinstance(value['name'], str) and 1 <= len(value['name'].strip()) <= MAX_DISPLAY_NAME
        and not _CONTROL_TEXT.search(value['name'])
        and isinstance(value['sha256'], str) and SHA256.fullmatch(value['sha256']) is not None)


def _is_package(source: Path) -> bool:
    if not source.name.lower().endswith(PACKAGE_SUFFIX):
        return False
    try:
        reject_link(source)
        if not source.is_file():
            return False
        with source.open('rb') as stream:
            return stream.read(4) == b'PK\x03\x04'
    except (OSError, ValueError):
        return False


def _extract_package(source: Path, *, destination: Path | None = None) -> tuple[Path, dict]:
    """Unpack a shared mod into a private temporary folder; refuse anything a zip can hide."""
    if _plain_file_info(source).st_size > MAX_BYTES:
        _fail('MOD_TOO_LARGE')
    target = Path(tempfile.mkdtemp(prefix='tweakloom-mod-')) if destination is None else destination
    if destination is not None:
        require_plain_path(destination.parent)
        target.mkdir()
    try:
        with zipfile.ZipFile(source) as archive:
            entries = archive.infolist()
            if len(entries) > MAX_FILES * 2 + 1:
                _fail('MOD_TOO_MANY_FILES')
            seen, payload, manifest_entry, total = set(), {}, None, 0
            for entry in entries:
                name = entry.filename
                kind = (entry.external_attr >> 16) & ZIP_FILE_TYPE
                parts = name.rstrip('/').split('/')
                # Encrypted entries, links and devices, absolute or parent paths, and names
                # Windows would read differently are refused before anything is written.
                if (entry.flag_bits & 0x1 or (kind and kind not in (ZIP_REGULAR, 0o040000)) or '\\' in name
                        or name.startswith('/') or any(part in ('', '.', '..') for part in parts)
                        or name.lower() in seen):
                    _fail('MOD_PACKAGE_INVALID')
                seen.add(name.lower())
                if entry.is_dir():
                    if parts[0] != 'files' or not all(_portable_part(part) for part in parts[1:]):
                        _fail('MOD_PACKAGE_INVALID')
                    continue
                if name == PACKAGE_MANIFEST:
                    manifest_entry = entry
                elif (parts[0] == 'files' and 2 <= len(parts) <= MAX_DEPTH + 1
                      and all(_portable_part(part) for part in parts[1:])):
                    relative = '/'.join(parts[1:])
                    if relative.lower() in {key.lower() for key in payload}:
                        _fail('MOD_PACKAGE_INVALID')
                    payload[relative] = entry
                else:
                    _fail('MOD_PACKAGE_INVALID')
                total += entry.file_size
                if total > MAX_BYTES:
                    _fail('MOD_TOO_LARGE')
                if entry.file_size > 1024 * 1024 and entry.compress_size * MAX_PACKAGE_RATIO < entry.file_size:
                    _fail('MOD_PACKAGE_INVALID')
            if manifest_entry is None or not payload or len(payload) > MAX_FILES:
                _fail('MOD_PACKAGE_INVALID')
            with archive.open(manifest_entry) as stream:
                raw = stream.read(MAX_MOD_JSON + 1)
            if len(raw) > MAX_MOD_JSON:
                _fail('MOD_PACKAGE_INVALID')
            manifest = json.loads(raw.decode('utf-8'))
            if not isinstance(manifest, dict) or manifest.get('schema') != PACKAGE_SCHEMA:
                _fail('MOD_PACKAGE_INVALID')
            if type(manifest.get('version')) is int and manifest['version'] > PACKAGE_VERSION:
                _fail('MOD_NEWER')
            files = manifest.get('files')
            if (type(manifest.get('version')) is not int or manifest['version'] != PACKAGE_VERSION
                    or set(manifest) != {'schema', 'version', 'name', 'format', 'entry', 'files', 'origin',
                                         'derivedFrom', 'exported'}
                    or manifest['format'] not in FORMATS or manifest['origin'] != ORIGIN_THIRD_PARTY
                    or not _derived(manifest['derivedFrom']) or not isinstance(files, list)
                    or not isinstance(manifest['exported'], dict)
                    or any(not isinstance(row, dict) or not isinstance(row.get('path'), str) for row in files)
                    or {row['path'] for row in files} != set(payload)
                    or not isinstance(manifest['entry'], str)
                    or len(files) != len(payload) or manifest['entry'] not in payload):
                _fail('MOD_PACKAGE_INVALID')
            check_display_name(manifest['name'])
            for row in files:
                if (set(row) != {'path', 'sha256', 'bytes'} or not isinstance(row['sha256'], str)
                        or not SHA256.fullmatch(row['sha256']) or type(row['bytes']) is not int):
                    _fail('MOD_PACKAGE_INVALID')
                entry = payload[row['path']]
                destination = target.joinpath(*row['path'].split('/'))
                destination.parent.mkdir(parents=True, exist_ok=True)
                digest, size = hashlib.sha256(), 0
                with archive.open(entry) as stream, destination.open('xb') as out:
                    while chunk := stream.read(1024 * 1024):
                        size += len(chunk)
                        if size > row['bytes'] or size > MAX_BYTES:
                            _fail('MOD_PACKAGE_INVALID')
                        digest.update(chunk)
                        out.write(chunk)
                if size != row['bytes'] or digest.hexdigest() != row['sha256']:
                    _fail('MOD_PACKAGE_INVALID')
        return target, manifest
    except ModStoreError:
        shutil.rmtree(target, ignore_errors=True)
        raise
    except (OSError, ValueError, UnicodeDecodeError, zipfile.BadZipFile, zipfile.LargeZipFile, RuntimeError,
            EOFError, NotImplementedError, KeyError):
        shutil.rmtree(target, ignore_errors=True)
        _fail('MOD_PACKAGE_INVALID')


def _managed_description(inventory: _Inventory, format_name: str, *,
                         approved_hashes: dict[str, str] | None = None) -> dict:
    """Read managed trainer metadata. Unapproved code-first Lua stays dormant."""
    if format_name == 'launch-only':
        _fail('MOD_PACKAGE_INVALID')
    if (format_name == 'tweakloom-lua'
            and not (inventory.find('manifest.toml') and inventory.find(authoring.OWNER_CONTROLS_NAME))):
        if approved_hashes is not None:
            return _code_first(inventory, approved_hashes)
        chosen, _ = _code_first_source(inventory)
        return {'format': format_name, 'entry': chosen.relative, 'controls': [], 'warnings': []}
    # A mismatched packed format must not send arbitrary Lua through _classify.
    if format_name == 'tweakloom-lua':
        return _lua_project(inventory)
    if format_name == 'trainerlib' and inventory.find('trainer.json'):
        return _trainer_package(inventory)
    if format_name == 'cheat-engine-table':
        tables = [item for item in inventory.files if item.relative.lower().endswith('.ct') and _is_table(item)]
        if len(tables) == 1:
            return _cheat_table(tables[0])
    _fail('MOD_PACKAGE_INVALID')


def stage_managed_trainer(staged: Path, fingerprint: str, row: dict, files: dict[str, str]) -> dict[str, str]:
    """Normalize an already verified archive inside the companion's staging tree.

    The resulting runtime files stay with this object, alongside the signed
    package. The owner's personal Trainers folder and run consent stay separate.
    """
    if row['kind'] != 'trainer' or not SHA256.fullmatch(fingerprint):
        _fail('MOD_PACKAGE_INVALID')
    source = staged / MANAGED_PACKAGE
    require_plain_path(source)
    if _hash(_File(MANAGED_PACKAGE, source, _plain_file_info(source).st_size)) != files.get(MANAGED_PACKAGE):
        _fail('MOD_CHANGED')
    mod_id = 'dp-' + hashlib.sha256(f"{fingerprint}/{row['id']}".encode('ascii')).hexdigest()[:40]
    title = 'dp-' + hashlib.sha256(f"{fingerprint}/{row['game_id']}".encode('ascii')).hexdigest()[:40]
    folder = staged / 'trainer' / mod_id
    folder.parent.mkdir()
    _, manifest = _extract_package(source, destination=folder)
    inventory = _inventory(folder)
    if any(item.relative.lower() == MOD_FILE for item in inventory.files):
        _fail('MOD_PACKAGE_INVALID')
    description = _managed_description(inventory, manifest['format'])
    if description['entry'] != manifest['entry']:
        _fail('MOD_PACKAGE_INVALID')
    document = _document(title, mod_id, manifest['name'], manifest, 'datapack')
    exported = manifest['exported'].get('utc')
    document['added']['utc'] = (exported if isinstance(exported, str) and _UTC.fullmatch(exported)
                               else '1970-01-01T00:00:00Z')
    document['derivedFrom'] = manifest['derivedFrom']
    raw = (json.dumps(document, ensure_ascii=True, indent=2) + '\n').encode('ascii')
    with (folder / MOD_FILE).open('xb') as output:
        output.write(raw)
    prefix = f'trainer/{mod_id}/'
    return {**files, prefix + MOD_FILE: hashlib.sha256(raw).hexdigest(),
            **{prefix + item['path']: item['sha256'] for item in manifest['files']}}


def release(preview: dict | None) -> None:
    """Remove a package's temporary unpacked copy once its preview or add is done."""
    folder = (preview or {}).get('_temporary')
    if folder:
        shutil.rmtree(folder, ignore_errors=True)


def detect(source: Path, *, hashes: bool = True, skip_mod_file: bool = False) -> dict:
    """What a file or folder is, read only. Nothing is copied, loaded or run.

    A shared ``.tweakloom-mod`` package is unpacked into a private temporary folder
    and detected from its files; call ``release`` with the result when done.
    """
    if _is_package(Path(source)):
        folder, manifest = _extract_package(Path(source))
        try:
            preview = detect(folder, hashes=hashes)
            if preview['format'] != manifest['format'] or preview['entry'] != manifest['entry']:
                _fail('MOD_PACKAGE_INVALID')
        except BaseException:
            shutil.rmtree(folder, ignore_errors=True)
            raise
        preview.update(name=check_display_name(manifest['name']), single=False, _temporary=folder,
                       package={'derivedFrom': manifest['derivedFrom']})
        return preview
    inventory = _inventory(Path(source), skip_mod_file=skip_mod_file)
    detected = _classify(inventory)
    if len(detected['controls']) > MAX_CONTROLS:
        _fail('MOD_CONTROLS_INVALID')
    preview = {**detected, 'name': _suggested_name(Path(source), inventory, detected),
               'file_count': len(inventory.files), 'bytes': sum(item.size for item in inventory.files),
               'single': inventory.single}
    if hashes:
        files = [{'path': item.relative, 'sha256': _hash(item), 'bytes': item.size} for item in inventory.files]
        preview['files'] = files
        preview['sha256'] = combined_hash(files)
    preview['_inventory'] = inventory
    return preview


def _public_controls(title: str, mod_id: str | None, controls: list[dict]) -> list[dict]:
    rows = []
    for control in controls:
        # The overlay shows names of at most 120 characters.
        row = {'name': str(control['name']).strip()[:MAX_CONTROL_NAME] or 'Control', 'kind': control['kind']}
        if mod_id is not None:
            row['id'] = control_key(title, mod_id, control['identity'])
        for key in ('category', 'min', 'max', 'step'):
            if key in control:
                row[key] = control[key]
        rows.append(row)
    return rows


def public_preview(title: str, preview: dict) -> dict:
    return {'format': preview['format'], 'name': preview['name'], 'origin': ORIGIN_THIRD_PARTY,
            'controls': _public_controls(title, None, preview['controls']), 'file_count': preview['file_count'],
            'bytes': preview['bytes'], 'sha256': preview['sha256'], 'warnings': list(preview['warnings']),
            'hosting': preview.get('hosting'), 'shared': bool(preview.get('package')),
            'based_on': ((preview.get('package') or {}).get('derivedFrom') or {}).get('name')}


# ---------------------------------------------------------------- store


def _now() -> str:
    return datetime.now(timezone.utc).replace(microsecond=0).isoformat().replace('+00:00', 'Z')


def _legacy_children(directory: Path) -> list[Path]:
    require_plain_path(directory)
    if not directory.is_dir():
        raise ValueError('Expected a store directory')
    return sorted(directory.iterdir(), key=lambda child: child.name)


def _remove_empty_legacy_directory(directory: Path) -> None:
    try:
        require_plain_path(directory)
        directory.rmdir()
    except (OSError, ValueError):
        pass  # Leftovers, including clashes, stay in the old store.


def _move_legacy_entry(source: Path, destination: Path) -> None:
    # Check the tree without reading trainer contents or traversing a link.
    require_plain_path(source)
    pending = [source]
    while pending:
        path = pending.pop()
        reject_link(path)
        info = path.lstat()
        if stat.S_ISDIR(info.st_mode):
            pending.extend(path.iterdir())
        elif not stat.S_ISREG(info.st_mode) or info.st_nlink != 1:
            raise ValueError('Expected a plain trainer file')

    ensure_plain_directory(destination.parent)
    if os.name == 'nt':
        _rename(source, destination)  # Windows rename refuses any existing destination.
        return

    # On POSIX rename can replace an existing path. Reserve our own slot first.
    is_directory = source.is_dir()
    if is_directory:
        destination.mkdir()
    else:
        with destination.open('xb'):
            pass
    try:
        _rename(source, destination)
    except OSError:
        if is_directory:
            destination.rmdir()
        else:
            destination.unlink()
        raise


def _migrate_legacy_store(root: Path) -> list[dict]:
    """Move legacy entries intact. An unresolved entry remains available for retry."""
    legacy = root / 'Mods'
    issues = []

    def report(source: Path, code: str) -> None:
        if len(issues) < MAX_FOUND:
            issues.append({'path': source.relative_to(root).as_posix(), 'code': code})

    def children(directory: Path) -> list[Path]:
        try:
            return _legacy_children(directory)
        except FileNotFoundError:
            pass  # Absent or already moved by another store operation.
        except ValueError:
            report(directory, 'MOD_PATH_UNSAFE')
        except OSError:
            report(directory, 'MOD_WRITE_FAILED')
        return []

    for old_title in children(legacy):
        for source in children(old_title):
            destination = root / MODS_DIR / old_title.name / source.name
            try:
                _move_legacy_entry(source, destination)
            except FileExistsError:
                report(source, 'MOD_EXISTS')
            except FileNotFoundError:
                pass  # Another store operation can move the same entry first.
            except ValueError:
                report(source, 'MOD_PATH_UNSAFE')
            except OSError:
                report(source, 'MOD_WRITE_FAILED')
        _remove_empty_legacy_directory(old_title)
    _remove_empty_legacy_directory(legacy)
    return issues


def _mods_root(root: Path, title: str, *, create: bool = False, migration_issues: list[dict] | None = None) -> Path:
    directory = Path(root) / MODS_DIR / check_title(title)
    issues = _migrate_legacy_store(Path(root))
    if migration_issues is not None:
        migration_issues.extend(issues)
    try:
        if create:
            for path in (directory.parent, directory):
                try:
                    require_plain_path(path)
                except FileNotFoundError:
                    path.mkdir()
                    require_plain_path(path)
        else:
            require_plain_path(directory)
    except FileNotFoundError:
        return directory
    except ValueError:
        _fail('MOD_PATH_UNSAFE')
    except OSError:
        _fail('MOD_WRITE_FAILED')
    if directory.exists() and not directory.is_dir():
        _fail('MOD_PATH_UNSAFE')
    return directory


def _staging(root: Path) -> Path:
    directory = Path(root).joinpath(*STAGING_DIR)
    try:
        for path in (directory.parent, directory):
            try:
                require_plain_path(path)
            except FileNotFoundError:
                path.mkdir()
                require_plain_path(path)
    except (OSError, ValueError):
        _fail('MOD_WRITE_FAILED')
    return directory


def _unique_id(directory: Path, name: str, taken: set[str] = frozenset()) -> str:
    base = slugify(name)[:MAX_MOD_ID - 3].strip('-') or 'mod'
    if authoring.RESERVED_FOLDER.fullmatch(base) or not authoring.CONTROL_ID.fullmatch(base):
        base = f'mod-{base}'.strip('-')[:MAX_MOD_ID - 3] if authoring.CONTROL_ID.fullmatch(f'mod-{base}') else 'mod'
    existing = {child.name.lower() for child in directory.iterdir()} if directory.is_dir() else set()
    for number in range(1, 1000):
        candidate = base if number == 1 else f'{base}-{number}'
        if (candidate != LIBRARY_MOD_ID and not MANAGED_TRAINER.fullmatch(candidate)
                and candidate not in existing and candidate not in taken):
            return candidate
    _fail('MOD_LIMIT')


def _document(title: str, mod_id: str, name: str, preview: dict, source_name: str) -> dict:
    return {'schema': SCHEMA, 'version': VERSION, 'id': mod_id, 'titleId': title, 'name': name,
            'format': preview['format'], 'origin': ORIGIN_THIRD_PARTY,
            'added': {'utc': _now(), 'from': source_name[:MAX_PART]},
            'files': preview['files'], 'entry': preview['entry'], 'runAcknowledged': None, 'derivedFrom': None}


def _mod_count(directory: Path) -> int:
    if not directory.is_dir():
        return 0
    return sum(1 for child in directory.iterdir() if (child / MOD_FILE).is_file())


def _copy_verified(preview: dict, destination: Path) -> None:
    expected = {row['path']: row['sha256'] for row in preview['files']}
    for item in preview['_inventory'].files:
        target = destination.joinpath(*item.relative.split('/'))
        target.parent.mkdir(parents=True, exist_ok=True)
        digest = hashlib.sha256()
        size = 0
        try:
            with item.path.open('rb') as source, target.open('xb') as stream:
                while chunk := source.read(1024 * 1024):
                    size += len(chunk)
                    if size > MAX_BYTES:
                        _fail('MOD_CHANGED')
                    digest.update(chunk)
                    stream.write(chunk)
        except OSError:
            _fail('MOD_WRITE_FAILED')
        if size != item.size or digest.hexdigest() != expected.get(item.relative):
            _fail('MOD_CHANGED')


def _rename(source: Path, destination: Path) -> None:
    """One rename, retried briefly while Windows still holds a just-written file open (scanners, indexers)."""
    for attempt in range(8):
        try:
            os.rename(source, destination)
            return
        except PermissionError:
            if attempt == 7:
                raise
            time.sleep(0.05 * (attempt + 1))


def _publish(stage: Path, destination: Path) -> None:
    try:
        _rename(stage, destination)  # Refuses an existing destination on Windows.
    except FileExistsError:
        _fail('MOD_EXISTS')
    except OSError:
        if destination.exists():
            _fail('MOD_EXISTS')
        _fail('MOD_WRITE_FAILED')


def add(root: Path, title: str, source: Path, name: str, expected_sha256: str) -> dict:
    """Copy a detected mod into ``Trainers/<title>/<id>/`` only if its bytes are what the preview showed."""
    name = check_display_name(name)
    if not isinstance(expected_sha256, str) or not SHA256.fullmatch(expected_sha256):
        _fail('MOD_CHANGED')
    directory = _mods_root(root, title, create=True)
    preview = detect(Path(source))
    stage = _staging(root) / f'add-{uuid.uuid4().hex}'
    try:
        if preview['sha256'] != expected_sha256:
            _fail('MOD_CHANGED')
        if _mod_count(directory) >= MAX_MODS_PER_GAME:
            _fail('MOD_LIMIT')
        mod_id = _unique_id(directory, name)
        stage.mkdir()
        _copy_verified(preview, stage)
        document = _document(title, mod_id, name, preview, Path(source).name)
        # A shared mod says what it was copied from; it stays third-party either way.
        document['derivedFrom'] = (preview.get('package') or {}).get('derivedFrom')
        (stage / MOD_FILE).write_text(json.dumps(document, indent=2) + '\n', encoding='utf-8')
        _publish(stage, directory / mod_id)
    except ModStoreError:
        raise
    except OSError:
        _fail('MOD_WRITE_FAILED')
    finally:
        release(preview)
        if stage.exists():
            shutil.rmtree(stage, ignore_errors=True)
    return mod_summary(root, title, mod_id)


def setup(root: Path, title: str, entry: str) -> dict:
    """Record a folder or file someone copied into ``Trainers/<title>/`` by hand. Nothing runs."""
    directory = _mods_root(root, title)
    if (not isinstance(entry, str) or entry.startswith('.') or not _portable_part(entry)
            or entry.lower() == MOD_FILE):
        _fail('MOD_NOT_FOUND')
    source = directory / entry
    if (source / MOD_FILE).exists():
        _fail('MOD_EXISTS')
    if _mod_count(directory) >= MAX_MODS_PER_GAME:
        _fail('MOD_LIMIT')
    preview = detect(source)
    if preview.get('package'):
        stage = _staging(root) / f'setup-{uuid.uuid4().hex}'
        try:
            mod_id = _unique_id(directory, preview['name'])
            stage.mkdir()
            _copy_verified(preview, stage)
            document = _document(title, mod_id, preview['name'], preview, entry)
            document['derivedFrom'] = preview['package']['derivedFrom']
            (stage / MOD_FILE).write_text(json.dumps(document, indent=2) + '\n', encoding='utf-8')
            _publish(stage, directory / mod_id)
        except OSError:
            _fail('MOD_WRITE_FAILED')
        finally:
            release(preview)
            if stage.exists():
                shutil.rmtree(stage, ignore_errors=True)
        try:
            source.unlink()  # Its files now live in their own folder.
        except OSError:
            pass
        return mod_summary(root, title, mod_id)
    name = _suggested_name(source, preview['_inventory'], {**preview, 'name': None}) \
        if preview['single'] else check_display_name(source.name[:MAX_DISPLAY_NAME])
    stage = _staging(root) / f'setup-{uuid.uuid4().hex}'
    mod_id = None
    try:
        stage.mkdir()
        if preview['single']:
            # A loose file becomes its own folder; the bytes are moved, then checked again.
            _rename(source, stage / source.name)
        else:
            stage.rmdir()
            _rename(source, stage)
        moved = detect(stage)
        if moved['sha256'] != preview['sha256']:
            _fail('MOD_CHANGED')
        mod_id = entry if (not preview['single'] and len(entry) <= MAX_MOD_ID
                           and entry != LIBRARY_MOD_ID
                           and not MANAGED_TRAINER.fullmatch(entry)
                           and authoring.CONTROL_ID.fullmatch(entry)
                           and not authoring.RESERVED_FOLDER.fullmatch(entry)) else _unique_id(directory, name)
        document = _document(title, mod_id, name, moved, entry)
        (stage / MOD_FILE).write_text(json.dumps(document, indent=2) + '\n', encoding='utf-8')
        _publish(stage, directory / mod_id)
    except BaseException:
        # Put the person's files back exactly where they were.
        if stage.exists() and not source.exists():
            try:
                (stage / MOD_FILE).unlink(missing_ok=True)
                if preview['single']:
                    _rename(stage / source.name, source)
                    stage.rmdir()
                else:
                    _rename(stage, source)
            except OSError:
                pass
        raise
    return mod_summary(root, title, mod_id)


_UTC = re.compile(r'\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}Z')


def _acknowledgement(value) -> bool:
    """Validate the legacy manifest field, which no longer records trusted consent."""
    return value is None or (isinstance(value, dict) and set(value) == {'sha256', 'utc'}
                             and isinstance(value['sha256'], str) and SHA256.fullmatch(value['sha256']) is not None
                             and isinstance(value['utc'], str) and _UTC.fullmatch(value['utc']) is not None)


def _load_document(folder: Path, *, expected_sha256: str | None = None) -> dict:
    path = folder / MOD_FILE
    item = _File(MOD_FILE, path, _plain_file_info(path).st_size)
    raw = _read(item, MAX_MOD_JSON, 'MOD_JSON_INVALID')
    if expected_sha256 is not None and hashlib.sha256(raw).hexdigest() != expected_sha256:
        _fail('MOD_CHANGED')
    try:
        document = json.loads(raw.decode('utf-8'))
    except (UnicodeDecodeError, ValueError):
        _fail('MOD_JSON_INVALID')
    if not isinstance(document, dict) or document.get('schema') != SCHEMA:
        _fail('MOD_JSON_INVALID')
    version = document.get('version')
    if type(version) is int and version > VERSION:
        _fail('MOD_NEWER')
    keys = {'schema', 'version', 'id', 'titleId', 'name', 'format', 'origin', 'added', 'files', 'entry',
            'runAcknowledged', 'derivedFrom'}
    if version != VERSION or set(document) != keys:
        _fail('MOD_JSON_INVALID')
    files = document['files']
    added = document['added']
    if (document['id'] != folder.name or document['format'] not in FORMATS
            or document['origin'] != ORIGIN_THIRD_PARTY or not isinstance(files, list)
            or not 1 <= len(files) <= MAX_FILES or not isinstance(document['entry'], str)
            or not isinstance(added, dict) or set(added) not in ({'utc', 'from'}, {'utc', 'from', 'copy'})
            or added.get('copy', True) is not True
            or not _acknowledgement(document['runAcknowledged']) or not _derived(document['derivedFrom'])):
        _fail('MOD_JSON_INVALID')
    check_display_name(document['name'])
    for row in files:
        if (not isinstance(row, dict) or set(row) != {'path', 'sha256', 'bytes'} or not isinstance(row['path'], str)
                or not all(_portable_part(part) for part in row['path'].split('/'))
                or not isinstance(row['sha256'], str) or not SHA256.fullmatch(row['sha256'])
                or type(row['bytes']) is not int or row['bytes'] < 0):
            _fail('MOD_JSON_INVALID')
    if document['entry'] not in {row['path'] for row in files}:
        _fail('MOD_JSON_INVALID')
    return document


def _consent_path(root: Path, title: str, mod_id: str) -> Path:
    return Path(root) / MOD_CONSENT_DIR / title / f'{mod_id}.json'


def _consent_record(folder: Path, sha256: str) -> dict:
    require_plain_path(folder)
    identity = folder.stat()
    # File identity survives renames within the store, but a copied folder or
    # another trainer added under the same ID must earn its own approval.
    return {'sha256': sha256, 'folder': [identity.st_dev, identity.st_ino,
                                        getattr(identity, 'st_birthtime_ns', None)]}


def _has_consent(root: Path, title: str, folder: Path, sha256: str) -> bool:
    path = _consent_path(root, title, folder.name)
    try:
        require_plain_path(path)
        item = _File(path.name, path, _plain_file_info(path).st_size)
        receipt = json.loads(_read(item, 1024, 'MOD_JSON_INVALID'))
        return receipt == _consent_record(folder, sha256)
    except (OSError, ValueError, ModStoreError):
        return False


def mod_summary(root: Path, title: str, mod_id: str) -> dict:
    """One added mod as the game page shows it: describe its files again, never trust stored controls."""
    folder, document, pack = _recorded_folder(root, title, mod_id)
    return _mod_summary(root, title, folder, document=document, managed=pack is not None)


def _managed_record(root: Path, pack: InstalledPack) -> tuple[Path, dict]:
    library = Path(root) / LIBRARY_ROOT
    prefix = f'trainer/{pack.trainer_id}/'
    folder = pack.object_path(library) / 'trainer' / pack.trainer_id
    try:
        files = pack.inventory_files(library)
        require_plain_path(folder)
        document = _load_document(folder, expected_sha256=files[prefix + MOD_FILE])
    except (KeyError, OSError, ValueError):
        _fail('MOD_CHANGED')
    expected = {prefix + row['path']: row['sha256'] for row in document['files']}
    if (document['titleId'] != pack.title_key or document['runAcknowledged'] is not None
            or expected != {path: sha for path, sha in files.items()
                            if path.startswith(prefix) and path != prefix + MOD_FILE}):
        _fail('MOD_CHANGED')
    return folder, document


def _managed_current(folder: Path, document: dict, *, describe: bool = False) -> dict:
    def file_identity(row):
        return row['path'], row['sha256'], row['bytes']

    inventory = _inventory(folder, skip_mod_file=True)
    files = [{'path': item.relative, 'sha256': _hash(item), 'bytes': item.size} for item in inventory.files]
    if sorted(map(file_identity, files)) != sorted(map(file_identity, document['files'])):
        _fail('MOD_CHANGED')
    approved = {row['path']: row['sha256'] for row in files} if describe else None
    description = _managed_description(inventory, document['format'], approved_hashes=approved)
    if document['entry'] != description['entry']:
        _fail('MOD_CHANGED')
    if len(description['controls']) > MAX_CONTROLS:
        _fail('MOD_CONTROLS_INVALID')
    return {**description, 'files': files, 'sha256': combined_hash(files), '_inventory': inventory}


def _mod_summary(root: Path, title: str, folder: Path, *, document: dict | None = None,
                 managed: bool = False) -> dict:
    mod_id = folder.name
    if not (folder / MOD_FILE).is_file():
        _fail('MOD_UNKNOWN')
    if document is None:
        document = _load_document(folder)
    status = 'ok'
    warnings: list[str] = []
    controls: list[dict] = []
    hosting = None
    problems: list[dict] = []
    consent = _has_consent(root, title, folder, combined_hash(document['files']))
    try:
        current = (_managed_current(folder, document, describe=consent) if managed
                   else detect(folder, hashes=False, skip_mod_file=True))
        recorded = {row['path']: row['bytes'] for row in document['files']}
        present = {item.relative: item.size for item in current['_inventory'].files}
        if current['format'] != document['format'] or current['entry'] != document['entry'] or present != recorded:
            status = 'changed'
        controls = _public_controls(title, mod_id, current['controls'])
        warnings = list(current['warnings'])
        hosting = current.get('hosting')
    except ModStoreError as error:
        if managed and error.code == 'MOD_CHANGED':
            status = 'changed'
        else:
            status = 'problems' if error.code == 'MOD_LUA_PROBLEMS' else 'damaged'
        problems = error.problems
    return {'id': mod_id, 'name': document['name'], 'format': document['format'], 'origin': document['origin'],
            'status': status, 'added_utc': document['added'].get('utc') if isinstance(document['added'].get('utc'), str)
            else None, 'file_count': len(document['files']),
            'bytes': sum(row['bytes'] for row in document['files']), 'controls': controls, 'warnings': warnings,
            'hosting': hosting,
            'acknowledged': status == 'ok' and consent,
            'derived_from': {'modId': document['derivedFrom']['modId'], 'name': document['derivedFrom']['name']}
            if document['derivedFrom'] else None, 'copied_here': document['added'].get('copy') is True,
            'problems': problems, **({'managed': True} if managed else {})}


def list_mods(root: Path, title: str) -> dict:
    """Added trainers for one game and loose entries in its Trainers folder."""
    migration_issues: list[dict] = []
    directory = _mods_root(root, title, migration_issues=migration_issues)
    mods, found = [], []
    result = {'mods': mods, 'found': found}
    if migration_issues:
        result['migrationIssues'] = migration_issues
    children = sorted(directory.iterdir(), key=lambda item: item.name.lower()) if directory.is_dir() else ()
    for child in children:
        if child.name.startswith('.') or (child.name == LOCAL_GAME_FILE and LOCAL_GAME_ID.fullmatch(title)):
            continue
        entry = {'entry': child.name[:MAX_PART]}
        try:
            reject_link(child)
            if child.is_dir() and (child / MOD_FILE).exists():
                if len(mods) < MAX_MODS_PER_GAME:
                    check_mod_id(child.name)
                    mods.append(_mod_summary(root, title, child))
                continue
        except ModStoreError as error:
            entry['code'] = 'MOD_JSON_INVALID' if error.code == 'MOD_UNKNOWN' else error.code
        except ValueError:
            entry['code'] = 'MOD_PATH_UNSAFE'
        except OSError:
            entry['code'] = 'MOD_NOT_FOUND'
        if 'code' not in entry and _portable_part(child.name):
            try:
                preview = detect(child, hashes=False)
                release(preview)
                entry.update({'format': preview['format'], 'name': preview['name']})
            except ModStoreError as error:
                entry['code'] = error.code
        elif 'code' not in entry:
            entry['code'] = 'MOD_FILE_NAME_INVALID'
        if len(found) < MAX_FOUND:
            found.append(entry)
    personal_ids = {mod['id'] for mod in mods}
    for pack in managed_trainers(root, title):
        if len(mods) >= MAX_MODS_PER_GAME:
            break
        if pack.trainer_id in personal_ids:
            continue
        try:
            folder, document = _managed_record(root, pack)
            mods.append(_mod_summary(root, title, folder, document=document, managed=True))
        except ModStoreError:
            # Sync verifies and repairs damaged object receipts. Their unverified labels stay hidden.
            continue
    return result


def rename(root: Path, title: str, mod_id: str, name: str) -> dict:
    name = check_display_name(name)
    folder = _mods_root(root, title) / check_mod_id(mod_id)
    if not (folder / MOD_FILE).is_file():
        _fail('MOD_UNKNOWN')
    document = _load_document(folder)
    document['name'] = name
    try:
        atomic_write_utf8(folder / MOD_FILE, json.dumps(document, indent=2) + '\n')
    except (OSError, ValueError):
        _fail('MOD_WRITE_FAILED')
    return mod_summary(root, title, mod_id)


def _recorded_folder(root: Path, title: str, mod_id: str) -> tuple[Path, dict, InstalledPack | None]:
    folder = _mods_root(root, title) / check_mod_id(mod_id)
    if (folder / MOD_FILE).is_file():
        return folder, _load_document(folder), None
    if MANAGED_TRAINER.fullmatch(mod_id):
        for pack in managed_trainers(root, title):
            if pack.trainer_id == mod_id:
                folder, document = _managed_record(root, pack)
                return folder, document, pack
    _fail('MOD_UNKNOWN')


def acknowledge(root: Path, title: str, mod_id: str, expected_sha256: str) -> dict:
    """Record that the person accepted the run warning for exactly these bytes.

    ``expected_sha256`` is the combined hash the warning showed. If the files
    differ now, nothing is recorded (``MOD_CHANGED``). For personal trainers
    the files list is rewritten to what was accepted. Managed trainers must
    match their installed receipt before the local approval is written.
    """
    if not isinstance(expected_sha256, str) or not SHA256.fullmatch(expected_sha256):
        _fail('MOD_CHANGED')
    folder, document, pack = _recorded_folder(root, title, mod_id)
    current = _managed_current(folder, document) if pack else detect(folder, skip_mod_file=True)
    if current['sha256'] != expected_sha256 or current['format'] != document['format']:
        _fail('MOD_CHANGED')
    try:
        receipt = _consent_record(folder, current['sha256'])
        if pack is None:
            document.update(files=current['files'], entry=current['entry'], runAcknowledged=None)
            atomic_write_utf8(folder / MOD_FILE, json.dumps(document, indent=2) + '\n')
        atomic_write_utf8(_consent_path(root, title, mod_id), json.dumps(receipt) + '\n')
    except (OSError, ValueError):
        _fail('MOD_WRITE_FAILED')
    return mod_summary(root, title, mod_id)


def review(root: Path, title: str, mod_id: str) -> dict:
    """What the run warning shows: the mod's bytes now, and whether they still match what was added or accepted.

    The returned ``sha256`` is what ``acknowledge`` must be given. A mod whose
    format changed must be added again (``MOD_CHANGED``).
    """
    folder, document, pack = _recorded_folder(root, title, mod_id)
    current = _managed_current(folder, document) if pack else detect(folder, skip_mod_file=True)
    if current['format'] != document['format']:
        _fail('MOD_CHANGED')
    recorded = {row['path']: (row['sha256'], row['bytes']) for row in document['files']}
    present = {row['path']: (row['sha256'], row['bytes']) for row in current['files']}
    changed = present != recorded or current['entry'] != document['entry']
    acknowledged = not changed and _has_consent(root, title, folder, current['sha256'])
    return {'id': mod_id, 'name': document['name'], 'format': document['format'], 'sha256': current['sha256'],
            'changed': changed, 'acknowledged': acknowledged, 'warnings': list(current['warnings']),
            'hosting': current.get('hosting')}


def runnable(root: Path, title: str, mod_id: str, *, require_acknowledged: bool = True) -> dict:
    """What an engine may prepare: every file re-hashed and identical to ``mod.json``.

    Nothing runs. Refuses ``MOD_CHANGED`` when any file, the format
    or the entry differs from the record, and ``MOD_NOT_ACKNOWLEDGED`` until the
    run warning was accepted for this exact combined hash. Engines must check
    the bytes they read against ``files`` again (they may change after this call).
    """
    folder, document, pack = _recorded_folder(root, title, mod_id)
    current = _managed_current(folder, document) if pack else detect(folder, skip_mod_file=True)
    recorded = {row['path']: (row['sha256'], row['bytes']) for row in document['files']}
    present = {row['path']: (row['sha256'], row['bytes']) for row in current['files']}
    if present != recorded or current['format'] != document['format'] or current['entry'] != document['entry']:
        _fail('MOD_CHANGED')
    acknowledged = _has_consent(root, title, folder, current['sha256'])
    if (require_acknowledged or pack is not None) and not acknowledged:
        _fail('MOD_NOT_ACKNOWLEDGED')
    return {'id': mod_id, 'title_id': title, 'name': document['name'], 'format': document['format'],
            'origin': document['origin'], 'entry': document['entry'], 'folder': folder, 'sha256': current['sha256'],
            'files': current['files'], 'acknowledged': acknowledged,
            **({'steam_app_ids': tuple(pack.steam_app_ids)} if pack else {})}


def restrict_trainer_correlations(info: dict, correlations: list[str]) -> list[str]:
    """Constrain a managed trainer to the Steam IDs in its package receipt."""
    if 'steam_app_ids' not in info:
        return correlations
    allowed = {f'steam:{app_id}' for app_id in info['steam_app_ids']}
    matching = [value for value in correlations if value in allowed]
    if not matching:
        _fail('MOD_VARIANT')
    return matching


def export_mod(root: Path, title: str, mod_id: str, out: Path) -> dict:
    """Write one ``.tweakloom-mod`` file: a manifest with every file's hash, plus the files.

    The run consent never travels, and the package always says third-party: whoever
    imports it decides for themselves. Each file is checked against its hash as it is
    written, and the file appears only when complete.
    """
    out = Path(out)
    if not out.is_absolute() or not out.name.lower().endswith(PACKAGE_SUFFIX) or not _portable_part(out.name):
        _fail('MOD_PATH_INVALID')
    try:
        reject_link(out.parent)
        if not out.parent.is_dir():
            _fail('MOD_PATH_INVALID')
        if out.exists():
            info = out.lstat()
            if not stat.S_ISREG(info.st_mode) or info.st_nlink != 1:
                _fail('MOD_PATH_UNSAFE')
    except ValueError:
        _fail('MOD_PATH_UNSAFE')
    except OSError:
        _fail('MOD_PATH_INVALID')
    folder, document, pack = _recorded_folder(root, title, mod_id)
    if pack:
        _fail('MOD_COPY_UNSUPPORTED')
    current = detect(folder, skip_mod_file=True)
    if current['format'] != document['format']:
        _fail('MOD_CHANGED')
    manifest = {'schema': PACKAGE_SCHEMA, 'version': PACKAGE_VERSION, 'name': document['name'],
                'format': current['format'], 'entry': current['entry'], 'files': current['files'],
                'origin': ORIGIN_THIRD_PARTY, 'derivedFrom': document['derivedFrom'], 'exported': {'utc': _now()}}
    hashes = {row['path']: row['sha256'] for row in current['files']}
    temporary = out.with_name(f'.{uuid.uuid4().hex}.tmp')
    try:
        with zipfile.ZipFile(temporary, 'x', compression=zipfile.ZIP_DEFLATED) as archive:
            archive.writestr(PACKAGE_MANIFEST, json.dumps(manifest, indent=2) + '\n')
            for item in current['_inventory'].files:
                data = _read(item, MAX_BYTES, 'MOD_TOO_LARGE')
                if hashlib.sha256(data).hexdigest() != hashes[item.relative]:
                    _fail('MOD_CHANGED')
                archive.writestr('files/' + item.relative, data)
        os.replace(temporary, out)
    except ModStoreError:
        raise
    except OSError:
        _fail('MOD_WRITE_FAILED')
    finally:
        temporary.unlink(missing_ok=True)
    return {'id': mod_id, 'name': document['name']}


def copy_mod(root: Path, title: str, mod_id: str) -> dict:
    """Make my copy: an editable copy of a readable mod (Lua project or Cheat Engine table).

    The copy says which mod it came from and stays third-party: its code is someone
    else's until it is rewritten. Each copy needs its own run approval.
    """
    folder, document, pack = _recorded_folder(root, title, mod_id)
    if pack:
        _fail('MOD_COPY_UNSUPPORTED')
    if document['format'] not in COPYABLE:
        _fail('MOD_COPY_UNSUPPORTED')
    directory = _mods_root(root, title)
    if _mod_count(directory) >= MAX_MODS_PER_GAME:
        _fail('MOD_LIMIT')
    current = detect(folder, skip_mod_file=True)
    if current['format'] != document['format']:
        _fail('MOD_CHANGED')
    name = check_display_name(document['name'][:MAX_DISPLAY_NAME - len(' (my copy)')].rstrip() + ' (my copy)')
    copy_id = _unique_id(directory, name)
    stage = _staging(root) / f'copy-{uuid.uuid4().hex}'
    try:
        stage.mkdir()
        _copy_verified(current, stage)
        copy = _document(title, copy_id, name, current, folder.name)
        copy['added']['copy'] = True  # Made on this PC (an imported copy is someone else's).
        copy['derivedFrom'] = {'titleId': title, 'modId': mod_id, 'name': document['name'], 'sha256': current['sha256']}
        (stage / MOD_FILE).write_text(json.dumps(copy, indent=2) + '\n', encoding='utf-8')
        _publish(stage, directory / copy_id)
    except ModStoreError:
        raise
    except OSError:
        _fail('MOD_WRITE_FAILED')
    finally:
        if stage.exists():
            shutil.rmtree(stage, ignore_errors=True)
    return mod_summary(root, title, copy_id)


def remove(root: Path, title: str, mod_id: str) -> dict:
    """Move one added trainer out of ``Trainers/`` first, then delete it. Never follows links."""
    folder = _mods_root(root, title) / check_mod_id(mod_id)
    if not (folder / MOD_FILE).is_file():
        _fail('MOD_UNKNOWN')
    _inventory(folder)  # Refuses links, junctions and hard links before anything moves.
    trash = _staging(root) / f'removed-{uuid.uuid4().hex}'
    try:
        _rename(folder, trash)
    except OSError:
        _fail('MOD_WRITE_FAILED')
    shutil.rmtree(trash, ignore_errors=True)
    return {'id': mod_id}
