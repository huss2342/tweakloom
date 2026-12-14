"""An added Lua trainer, as private input for the own host.

Reads only the trainer's own folder (``Trainers/<title>/<trainer>/``):
``controls.json`` or the code-first Lua declarations, the Lua entry point and
``locations.json``. Nothing is executed, nothing mirrored is read, and nothing
here is release evidence. ``tweakloom-own-host`` validates every field again
before it opens the game process (docs/owner-host-contract.md).
"""
from __future__ import annotations

import hashlib
import json
from pathlib import Path, PurePosixPath
import tomllib

from . import authoring, lua_describe
from .files import require_plain_path
from .manifests import parse_trainer_manifest
from .mirror_catalog import slugify

LOCATIONS_NAME = 'locations.json'
MAX_LOCATIONS_BYTES = 512 * 1024
#: The broker mode an owner session asserts. The owner chooses offline,
#: single-player or consenting private play; Tweakloom cannot observe it.
OWN_MODE = 'owner-local'
RUNNABLE_KINDS = ('toggle', 'number', 'slider')


class OwnProjectError(Exception):
    def __init__(self, code: str, problems: list[dict] | None = None):
        super().__init__(code)
        self.code = code
        # Code-first Lua (LUA_PROBLEMS): each problem with its line number.
        self.problems = problems or []


#: A code-first mod's Lua file when it has no manifest naming another one.
CODE_FIRST_ENTRY = 'mod.lua'


def _bytes(path: Path, maximum: int, missing: str, invalid: str, verify=None) -> bytes:
    try:
        require_plain_path(path)
        if not path.is_file():
            raise OwnProjectError(missing)
        if path.stat().st_nlink != 1:
            raise OwnProjectError(invalid)
        with path.open('rb') as stream:
            data = stream.read(maximum + 1)
    except FileNotFoundError as error:
        raise OwnProjectError(missing) from error
    except (OSError, ValueError) as error:
        raise OwnProjectError(invalid) from error
    if not data or len(data) > maximum:
        raise OwnProjectError(invalid)
    if verify is not None:
        verify(path, data)
    return data


def _text(data: bytes, invalid: str) -> str:
    try:
        text = data.decode('utf-8')
    except UnicodeDecodeError as error:
        raise OwnProjectError(invalid) from error
    if text.startswith('﻿') or '\0' in text:
        raise OwnProjectError(invalid)
    return text


def added_project(folder: Path, title_id: str, mod_id: str, name: str, files: list[dict], *,
                  describe=None) -> dict:
    """A Lua trainer the owner added (``Trainers/<title>/<trainer>/``): its
    document, optional Lua and locations text. ``source`` is ``None`` while the
    entry point is still the untouched starter (or absent): the desktop then
    generates the default script that writes each control's value to its
    bindings. Its controls take ``mod:`` keys (``mod_store.control_key``) and
    the trainer's display name as their category, so the page groups and keys
    them as one section. The caller already verified the files against
    ``mod.json`` and the owner's one-time consent to run them; every byte read
    here is checked again against those hashes (``files``), so a file swapped
    in between is refused (``MOD_CHANGED``)."""
    from .mod_store import control_key  # The store imports this module's neighbours lazily.

    recorded = {row['path']: row['sha256'] for row in files}

    def verify(path: Path, data: bytes) -> None:
        try:
            relative = PurePosixPath(Path(path).relative_to(folder).as_posix()).as_posix()
        except ValueError as error:
            raise OwnProjectError('MOD_CHANGED') from error
        if recorded.get(relative) != hashlib.sha256(data).hexdigest():
            raise OwnProjectError('MOD_CHANGED')

    key = lambda identity: control_key(title_id, mod_id, identity)  # noqa: E731
    path = folder / 'manifest.toml'
    if not path.exists():
        # A single code-first file (``mod.lua``, or the only top-level Lua file the
        # mod recorded): its own declarations name the game.
        scripts = [row for row in recorded if row.lower().endswith('.lua') and '/' not in row]
        entry = next((row for row in scripts if row.lower() == CODE_FIRST_ENTRY),
                     scripts[0] if len(scripts) == 1 else None)
        if entry is not None:
            return _project(folder, None, key, game_id=None, draft=False, category=name, verify=verify,
                            describe=describe, code_entry=entry)
    data = _bytes(path, 64 * 1024, 'MANIFEST_INVALID', 'MANIFEST_INVALID', verify)
    try:
        manifest = parse_trainer_manifest(tomllib.loads(_text(data, 'MANIFEST_INVALID')), path)
    except (tomllib.TOMLDecodeError, ValueError) as error:
        raise OwnProjectError('MANIFEST_INVALID') from error
    if manifest.runtime != 'lua':
        raise OwnProjectError('MANIFEST_INVALID')
    return _project(folder, manifest, key, game_id=manifest.game_id, draft=False, category=name, verify=verify,
                    describe=describe)


def _code_first(directory: Path, manifest, verify, describe, entry: str = CODE_FIRST_ENTRY):
    """``(source, described)`` when the mod declares itself in its Lua (no
    controls.json, and the entry file calls ``tweakloom.mod``), else ``None``."""
    if describe is None or (directory / authoring.OWNER_CONTROLS_NAME).exists():
        return None
    entry = directory / (manifest.entrypoint if manifest is not None else entry)
    if not entry.exists():
        return None
    text = _text(_bytes(entry, authoring.MAX_LUA_BYTES, 'ENTRYPOINT_INVALID', 'ENTRYPOINT_INVALID', verify),
                 'ENTRYPOINT_INVALID')
    if not lua_describe.is_code_first(text):
        return None
    try:
        return text, describe(text)
    except lua_describe.DescribeError as error:
        raise OwnProjectError(error.code, error.problems) from error


def _project(directory: Path, manifest, key, *, game_id: str | None, draft: bool, category: str | None = None,
             verify=None, describe=None, code_entry: str = CODE_FIRST_ENTRY) -> dict:
    code_first = _code_first(directory, manifest, verify, describe, code_entry)
    if code_first is not None:
        document = code_first[1]['document']
    else:
        controls = directory / authoring.OWNER_CONTROLS_NAME
        data = _bytes(controls, authoring.MAX_DOCUMENT_BYTES, 'CONTROLS_UNAVAILABLE', 'CONTROLS_INVALID', verify)
        try:
            document = authoring.parse_controls(data)
        except authoring.AuthoringError as error:
            raise OwnProjectError('CONTROLS_INVALID') from error
    rows = []
    for control in document['controls']:
        kind = control['value']['kind']
        if kind not in RUNNABLE_KINDS:
            raise OwnProjectError('CONTROLS_UNSUPPORTED')
        row = {'id': key(slugify(control['id']) or control['id']),
               'control': control['id'], 'name': control['label'], 'type': kind}
        if category is not None:
            row['category'] = category
        if kind != 'toggle':
            row.update({field: control['value'][field] for field in ('min', 'max', 'step')})
        rows.append(row)
    source = None
    if code_first is not None:
        source = code_first[0]
    elif manifest is not None:
        entry = directory / manifest.entrypoint
        if entry.exists():
            try:
                authoring.check_lua_entrypoint(manifest)
            except authoring.AuthoringError as error:
                raise OwnProjectError('ENTRYPOINT_INVALID') from error
            text = _text(_bytes(entry, authoring.MAX_LUA_BYTES, 'ENTRYPOINT_INVALID', 'ENTRYPOINT_INVALID', verify),
                         'ENTRYPOINT_INVALID')
            # An editor may have re-saved the untouched starter with CRLF endings.
            source = None if text.replace('\r\n', '\n') == authoring.STARTER_LUA else text
    declared = code_first[1] if code_first is not None else None
    if declared is not None and declared['locations'] is not None:
        # Locations live in one place: the Lua or locations.json, never both.
        if (directory / LOCATIONS_NAME).exists():
            raise OwnProjectError('LOCATIONS_TWICE')
        locations = declared['locations']
        game_id = declared['game'] or game_id
    else:
        locations = _text(_bytes(directory / LOCATIONS_NAME, MAX_LOCATIONS_BYTES, 'LOCATIONS_MISSING',
                                 'LOCATIONS_INVALID', verify), 'LOCATIONS_INVALID')
        if game_id is None:
            try:
                game_id = json.loads(locations).get('game_id')
            except (ValueError, AttributeError) as error:
                raise OwnProjectError('LOCATIONS_INVALID') from error
    if not isinstance(game_id, str) or not game_id:
        raise OwnProjectError('LOCATIONS_INVALID')
    project = {'ok': True, 'gameId': game_id, 'draft': draft, 'mode': OWN_MODE,
               'document': document, 'source': source, 'locations': locations, 'controls': rows,
               'execution': 'owner-local', 'releaseEligible': False, 'codeFirst': declared is not None}
    if declared is not None:
        # Where each control is declared, for the page to point the owner at it.
        project['lines'] = {row['id']: declared['lines'][row['control']] for row in rows
                            if row['control'] in declared['lines']}
    return project
