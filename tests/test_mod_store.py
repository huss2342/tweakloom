"""Trainers people add to a game (Trainers/<title>/<mod>/): fictional fixtures only, nothing is run."""
from __future__ import annotations

import hashlib
import json
import os
import shutil
import struct
import zipfile
from dataclasses import replace
from pathlib import Path

import pytest

from trainerctl import mod_store
from trainerctl.authoring import starter_trainer_manifest
from trainerctl.mod_project import _control_key
from trainerctl.mod_store import ModStoreError
from tools import mod_store as tool

TITLE = 'example-game'

CONTROLS = {
    "schema_version": 1,
    "controls": [
        {"id": "god-mode", "label": "God mode", "description": "", "required_benefits": [],
         "bindings": ["god"], "value": {"kind": "toggle", "default": False}},
        {"id": "gold", "label": "Gold", "description": "", "required_benefits": [],
         "bindings": ["gold"], "value": {"kind": "number", "default": 0, "min": 0, "max": 9999, "step": 1}},
    ],
    "bindings": [
        {"id": "god", "value": {"kind": "toggle", "default": False}},
        {"id": "gold", "value": {"kind": "number", "default": 0, "min": 0, "max": 9999, "step": 1}},
    ],
}

TABLE = b"""<?xml version="1.0" encoding="utf-8"?>
<CheatTable CheatEngineTableVersion="45">
  <CheatEntries>
    <CheatEntry><ID>1</ID><Description>"Infinite ammo"</Description>
      <VariableType>Auto Assembler Script</VariableType>
      <AssemblerScript>[ENABLE]
[DISABLE]
</AssemblerScript></CheatEntry>
    <CheatEntry><ID>2</ID><Description>"Money"</Description><VariableType>4 Bytes</VariableType>
      <Address>example.exe+1000</Address></CheatEntry>
  </CheatEntries>
</CheatTable>
"""


def pe(dll: bool) -> bytes:
    data = bytearray(512)
    data[:2] = b'MZ'
    struct.pack_into('<I', data, 0x3C, 0x80)
    data[0x80:0x84] = b'PE\0\0'
    struct.pack_into('<HHIIIHH', data, 0x84, 0x8664, 1, 0, 0, 0, 240, 0x2002 if dll else 0x2)
    return bytes(data)


def lua_project(parent: Path, name: str = 'Field Kit') -> Path:
    folder = parent / name
    (folder / 'src').mkdir(parents=True)
    (folder / 'manifest.toml').write_text(starter_trainer_manifest('example-game'), encoding='utf-8')
    (folder / 'controls.json').write_text(json.dumps(CONTROLS), encoding='utf-8')
    (folder / 'src' / 'main.lua').write_text('-- fictional\n', encoding='utf-8')
    return folder


def trainer_package(parent: Path, name: str = 'Community trainer') -> Path:
    folder = parent / name
    (folder / 'binaries').mkdir(parents=True)
    (folder / 'trainer.json').write_text(json.dumps({'id': '1', 'blueprint': {'cheats': [
        {'uuid': 'abc123', 'name': 'Unlimited health', 'category': 'player', 'type': 'toggle',
         'target': 'unlimited_health'},
        {'uuid': 'def456', 'name': 'Speed', 'category': 'movement', 'type': 'slider', 'target': 'speed',
         'args': {'min': 1, 'max': 5, 'step': 0.5}},
    ]}}), encoding='utf-8')
    (folder / 'binaries' / 'Trainer_1_0000000000.dll').write_bytes(pe(dll=True))
    return folder


@pytest.fixture
def downloads(tmp_path: Path) -> Path:
    folder = tmp_path / 'downloads'
    folder.mkdir()
    return folder


@pytest.fixture
def root(tmp_path: Path) -> Path:
    folder = tmp_path / 'checkout'
    folder.mkdir()
    return folder


def code(call, *args, **kwargs) -> str:
    with pytest.raises(ModStoreError) as error:
        call(*args, **kwargs)
    return error.value.code


# ---------------------------------------------------------------- detection


def test_detects_each_format_by_content_without_running_anything(downloads: Path):
    lua = mod_store.public_preview(TITLE, mod_store.detect(lua_project(downloads)))
    assert lua['format'] == 'tweakloom-lua' and lua['name'] == 'Field Kit' and lua['origin'] == 'third-party'
    assert [(row['name'], row['kind']) for row in lua['controls']] == [('God mode', 'toggle'), ('Gold', 'number')]
    assert lua['controls'][1]['max'] == 9999 and lua['file_count'] == 3 and len(lua['sha256']) == 64

    package = mod_store.public_preview(TITLE, mod_store.detect(trainer_package(downloads)))
    assert package['format'] == 'trainerlib' and package['warnings'] == ['DLL_UNREVIEWED']
    assert package['controls'][1] == {'name': 'Speed', 'kind': 'slider', 'category': 'movement',
                                      'min': 1, 'max': 5, 'step': 0.5}

    # The extension does not decide: a table saved as .CT with an XML header is a table.
    (downloads / 'Field Kit.CT').write_bytes(TABLE)
    table = mod_store.public_preview(TITLE, mod_store.detect(downloads / 'Field Kit.CT'))
    assert table['format'] == 'cheat-engine-table' and table['name'] == 'Field Kit'
    assert [(row['name'], row['kind']) for row in table['controls']] == [('Infinite ammo', 'toggle'),
                                                                        ('Money', 'number')]
    assert table['warnings'] == ['CT_SCRIPTS']

    (downloads / 'Other trainer.exe').write_bytes(pe(dll=False))
    program = mod_store.public_preview(TITLE, mod_store.detect(downloads / 'Other trainer.exe'))
    assert program['format'] == 'launch-only' and program['controls'] == []
    assert program['warnings'] == ['LAUNCH_ONLY']


def test_refuses_what_it_cannot_run_or_recognise(downloads: Path):
    (downloads / 'Trainer.dll').write_bytes(pe(dll=True))
    assert code(mod_store.detect, downloads / 'Trainer.dll') == 'MOD_DLL_ALONE'
    # An .exe name does not make a DLL a program.
    (downloads / 'renamed.exe').write_bytes(pe(dll=True))
    assert code(mod_store.detect, downloads / 'renamed.exe') == 'MOD_DLL_ALONE'
    (downloads / 'script.lua').write_text('print(1)\n', encoding='utf-8')
    assert code(mod_store.detect, downloads / 'script.lua') == 'MOD_LUA_NEEDS_PROJECT'
    (downloads / 'notes.txt').write_text('hello\n', encoding='utf-8')
    assert code(mod_store.detect, downloads / 'notes.txt') == 'MOD_UNRECOGNISED'
    (downloads / 'fake.CT').write_text('not a table\n', encoding='utf-8')
    assert code(mod_store.detect, downloads / 'fake.CT') == 'MOD_UNRECOGNISED'
    (downloads / 'entity.CT').write_bytes(TABLE.replace(b'<CheatTable', b'<!DOCTYPE x [<!ENTITY a "b">]><CheatTable'))
    assert code(mod_store.detect, downloads / 'entity.CT') == 'MOD_TABLE_INVALID'
    assert code(mod_store.detect, downloads / 'missing.CT') == 'MOD_NOT_FOUND'

    mixed = downloads / 'mixed'
    mixed.mkdir()
    (mixed / 'table.CT').write_bytes(TABLE)
    (mixed / 'trainer.exe').write_bytes(pe(dll=False))
    assert code(mod_store.detect, mixed) == 'MOD_MIXED'

    package = trainer_package(downloads, 'two dlls')
    (package / 'binaries' / 'Trainer_2_0000000000.dll').write_bytes(pe(dll=True))
    assert code(mod_store.detect, package) == 'MOD_TRAINER_INVALID'

    broken = lua_project(downloads, 'broken')
    (broken / 'controls.json').write_text('{"schema_version": 1, "controls": "no"}', encoding='utf-8')
    assert code(mod_store.detect, broken) == 'MOD_CONTROLS_INVALID'
    other_runtime = lua_project(downloads, 'other runtime')
    (other_runtime / 'manifest.toml').write_text('[trainer]\nruntime = "native"\n', encoding='utf-8')
    assert code(mod_store.detect, other_runtime) == 'MOD_MANIFEST_INVALID'


def test_refuses_links_oversize_and_deep_trees(downloads: Path, monkeypatch: pytest.MonkeyPatch):
    project = lua_project(downloads)
    outside = downloads / 'outside'
    outside.mkdir()
    (outside / 'secret.txt').write_text('private\n', encoding='utf-8')
    linked = project / 'linked'
    if os.name == 'nt':
        import _winapi

        _winapi.CreateJunction(str(outside), str(linked))
    else:
        linked.symlink_to(outside, target_is_directory=True)
    assert code(mod_store.detect, project) == 'MOD_PATH_UNSAFE'
    os.rmdir(linked) if os.name == 'nt' else linked.unlink()

    os.link(project / 'controls.json', downloads / 'hard-link.json')
    assert code(mod_store.detect, project) == 'MOD_PATH_UNSAFE'
    (downloads / 'hard-link.json').unlink()

    # A file may sit at most four names deep (a/b/c/x.txt); one folder more is refused.
    deep = project / 'a' / 'b' / 'c'
    deep.mkdir(parents=True)
    (deep / 'x.txt').write_text('x', encoding='utf-8')
    mod_store.detect(project, hashes=False)
    (deep / 'd').mkdir()
    assert code(mod_store.detect, project) == 'MOD_TOO_DEEP'
    (deep / 'd').rmdir()
    (deep / 'x.txt').unlink()

    monkeypatch.setattr(mod_store, 'MAX_FILES', 2)  # manifest, controls, main.lua
    assert code(mod_store.detect, project) == 'MOD_TOO_MANY_FILES'
    monkeypatch.setattr(mod_store, 'MAX_FILES', 256)
    monkeypatch.setattr(mod_store, 'MAX_BYTES', 64)
    assert code(mod_store.detect, project) == 'MOD_TOO_LARGE'


# ---------------------------------------------------------------- store


def test_add_copies_exactly_the_previewed_bytes_and_records_them(root: Path, downloads: Path):
    source = lua_project(downloads)
    preview = mod_store.detect(source)
    added = mod_store.add(root, TITLE, source, '  Field Kit  ', preview['sha256'])
    assert added['id'] == 'field-kit' and added['name'] == 'Field Kit' and added['status'] == 'ok'
    assert added['origin'] == 'third-party' and added['format'] == 'tweakloom-lua'
    # IDs are the library's _control_key with a scope naming this game and this mod.
    assert [row['id'] for row in added['controls']] == [
        _control_key('mod', 'example-game_field-kit', 'god-mode'), _control_key('mod', 'example-game_field-kit', 'gold')]
    assert added['controls'][0]['id'].startswith('mod:example-game_field-kit:')
    folder = root / 'Trainers' / TITLE / 'field-kit'
    document = json.loads((folder / 'mod.json').read_text(encoding='utf-8'))
    assert document['schema'] == 'tweakloom-mod' and document['version'] == 1
    assert document['origin'] == 'third-party' and document['added']['from'] == 'Field Kit'
    assert document['runAcknowledged'] is None and document['derivedFrom'] is None
    assert mod_store.combined_hash(document['files']) == preview['sha256']
    assert (folder / 'src' / 'main.lua').read_text(encoding='utf-8') == '-- fictional\n'
    assert not any((root / '.workbench' / 'mod-staging').iterdir())

    # Same name again gets its own folder; a stale preview is refused.
    again = mod_store.add(root, TITLE, source, 'Field Kit', preview['sha256'])
    assert again['id'] == 'field-kit-2'
    (source / 'src' / 'main.lua').write_text('-- changed\n', encoding='utf-8')
    assert code(mod_store.add, root, TITLE, source, 'Field Kit', preview['sha256']) == 'MOD_CHANGED'
    assert code(mod_store.add, root, TITLE, source, '   ', preview['sha256']) == 'MOD_DISPLAY_NAME_INVALID'
    assert code(mod_store.add, root, '../elsewhere', source, 'x', preview['sha256']) == 'MOD_TITLE_INVALID'
    assert code(mod_store.add, root, 'con', source, 'x', preview['sha256']) == 'MOD_TITLE_INVALID'


def test_new_imports_and_loose_folders_leave_the_library_id_reserved(root: Path, downloads: Path):
    source = lua_project(downloads)
    imported = mod_store.add(root, TITLE, source, 'Store trainer', mod_store.detect(source)['sha256'])
    assert imported['id'] == 'store-trainer-2'

    games = root / 'Trainers' / TITLE
    lua_project(games, 'store-trainer')
    configured = mod_store.setup(root, TITLE, 'store-trainer')
    assert configured['id'] == 'store-trainer-3'
    assert configured['name'] == 'store-trainer'
    assert not (games / 'store-trainer').exists()
    assert (games / configured['id'] / 'src' / 'main.lua').read_text(encoding='utf-8') == '-- fictional\n'


def test_legacy_library_id_still_lists_with_its_saved_control_ids(root: Path, downloads: Path):
    source = lua_project(downloads)
    added = mod_store.add(root, TITLE, source, 'Legacy trainer', mod_store.detect(source)['sha256'])
    games = root / 'Trainers' / TITLE
    legacy = games / 'store-trainer'
    (games / added['id']).rename(legacy)
    file = legacy / 'mod.json'
    saved = json.loads(file.read_text(encoding='utf-8'))
    saved['id'] = 'store-trainer'
    old_bytes = json.dumps(saved).encode('utf-8')
    file.write_bytes(old_bytes)
    listed, = mod_store.list_mods(root, TITLE)['mods']
    assert listed['id'] == 'store-trainer'
    assert listed['controls'][0]['id'] == _control_key('mod', f'{TITLE}_store-trainer', 'god-mode')
    assert file.read_bytes() == old_bytes


def test_list_shows_mods_and_anything_copied_in_by_hand(root: Path, downloads: Path):
    package = trainer_package(downloads)
    mod_store.add(root, TITLE, package, 'Community trainer', mod_store.detect(package)['sha256'])
    games = root / 'Trainers' / TITLE
    (games / 'Field Kit.CT').write_bytes(TABLE)
    lua_project(games, 'My Lua mod')
    (games / 'notes.txt').write_text('hello\n', encoding='utf-8')
    (games / '.hidden').mkdir()
    listing = mod_store.list_mods(root, TITLE)
    assert [mod['id'] for mod in listing['mods']] == ['community-trainer']
    assert listing['mods'][0]['format'] == 'trainerlib' and listing['mods'][0]['status'] == 'ok'
    assert listing['found'] == [
        {'entry': 'Field Kit.CT', 'format': 'cheat-engine-table', 'name': 'Field Kit'},
        {'entry': 'My Lua mod', 'format': 'tweakloom-lua', 'name': 'My Lua mod'},
        {'entry': 'notes.txt', 'code': 'MOD_UNRECOGNISED'},
    ]
    assert mod_store.list_mods(root, 'another-game') == {'mods': [], 'found': []}

    # Edited files are noticed, never silently trusted.
    dll = games / 'community-trainer' / 'binaries' / 'Trainer_1_0000000000.dll'
    dll.write_bytes(pe(dll=True) + b'\0')
    assert mod_store.list_mods(root, TITLE)['mods'][0]['status'] == 'changed'
    dll.write_bytes(b'not a pe file at all' * 10)
    assert mod_store.list_mods(root, TITLE)['mods'][0]['status'] == 'damaged'


def test_migrates_legacy_trainers_on_first_store_resolution(root: Path, downloads: Path):
    source = lua_project(downloads)
    mod_id = mod_store.add(root, TITLE, source, 'Field Kit', mod_store.detect(source)['sha256'])['id']
    review = mod_store.review(root, TITLE, mod_id)
    mod_store.acknowledge(root, TITLE, mod_id, review['sha256'])

    trainers = root / 'Trainers'
    legacy = trainers.rename(root / 'Mods')
    record = legacy / TITLE / mod_id / 'mod.json'
    record_bytes = record.read_bytes()
    (legacy / TITLE / 'Loose Table.CT').write_bytes(TABLE)
    second = legacy / 'other-game'
    second.mkdir()
    (second / 'Other Table.CT').write_bytes(TABLE)

    ready = mod_store.runnable(root, TITLE, mod_id)
    assert ready['folder'] == trainers / TITLE / mod_id
    assert ready['sha256'] == review['sha256']
    assert (ready['folder'] / 'mod.json').read_bytes() == record_bytes
    assert (trainers / 'other-game' / 'Other Table.CT').read_bytes() == TABLE
    assert not legacy.exists()
    assert mod_store.list_mods(root, TITLE)['found'][0]['entry'] == 'Loose Table.CT'


@pytest.mark.parametrize('occupied', [False, True])
def test_migration_leaves_and_reports_a_clash(root: Path, occupied: bool):
    source = root / 'Mods' / TITLE / 'field-kit'
    source.mkdir(parents=True)
    (source / 'payload').write_bytes(b'old')
    (source.parent / 'Loose Table.CT').write_bytes(TABLE)
    destination = root / 'Trainers' / TITLE / source.name
    destination.mkdir(parents=True)
    if occupied:
        (destination / 'payload').write_bytes(b'new')

    report = tool.run(['list', '--title', TITLE], root)
    assert report['ok'] is True
    assert report['migrationIssues'] == [{'path': f'Mods/{TITLE}/field-kit', 'code': 'MOD_EXISTS'}]
    assert (source / 'payload').read_bytes() == b'old'
    assert (destination.parent / 'Loose Table.CT').read_bytes() == TABLE
    if occupied:
        assert (destination / 'payload').read_bytes() == b'new'
    else:
        assert not list(destination.iterdir())


def test_migration_cleans_empty_legacy_store_and_leaves_absent_store_alone(root: Path):
    assert mod_store.list_mods(root, TITLE) == {'mods': [], 'found': []}
    assert not list(root.iterdir())

    legacy = root / 'Mods'
    (legacy / TITLE).mkdir(parents=True)
    assert mod_store.list_mods(root, TITLE) == {'mods': [], 'found': []}
    assert not list(root.iterdir())


@pytest.mark.parametrize('where', ['Mods', f'Mods/{TITLE}', f'Mods/{TITLE}/field-kit',
                                   f'Mods/{TITLE}/field-kit/nested', 'Trainers'])
def test_migration_never_follows_links(root: Path, tmp_path: Path, where: str):
    outside = tmp_path / 'outside'
    (outside / TITLE / 'field-kit').mkdir(parents=True)
    (outside / TITLE / 'field-kit' / 'payload').write_bytes(b'outside')
    linked = root / where
    linked.parent.mkdir(parents=True, exist_ok=True)
    try:
        linked.symlink_to(outside, target_is_directory=True)
    except OSError:
        if os.name != 'nt':
            raise
        # Directory junctions exercise the same reparse-point guard without admin access.
        import subprocess
        subprocess.run(['cmd.exe', '/c', 'mklink', '/J', str(linked), str(outside)],
                       capture_output=True, check=True)

    if where == 'Trainers':
        source = root / 'Mods' / TITLE / 'field-kit'
        source.mkdir(parents=True)
        (source / 'payload').write_bytes(b'old')
        assert code(mod_store.list_mods, root, TITLE) == 'MOD_PATH_UNSAFE'
        assert (source / 'payload').read_bytes() == b'old'
    else:
        report = mod_store.list_mods(root, TITLE)
        assert report['migrationIssues'] == [{'path': where.removesuffix('/nested'), 'code': 'MOD_PATH_UNSAFE'}]
        assert not (root / 'Trainers').exists()

    assert linked.exists()
    assert (outside / TITLE / 'field-kit' / 'payload').read_bytes() == b'outside'


def test_setup_records_hand_copied_mods_and_puts_files_back_on_failure(root: Path, monkeypatch):
    games = root / 'Trainers' / TITLE
    games.mkdir(parents=True)
    (games / 'Field Kit.CT').write_bytes(TABLE)
    lua_project(games, 'my-lua-mod')
    table = mod_store.setup(root, TITLE, 'Field Kit.CT')
    assert table['id'] == 'field-kit' and table['format'] == 'cheat-engine-table'
    assert (games / 'field-kit' / 'Field Kit.CT').read_bytes() == TABLE
    assert not (games / 'Field Kit.CT').exists()
    lua = mod_store.setup(root, TITLE, 'my-lua-mod')
    assert lua['id'] == 'my-lua-mod' and lua['name'] == 'my-lua-mod'
    assert mod_store.list_mods(root, TITLE)['found'] == []
    assert code(mod_store.setup, root, TITLE, 'my-lua-mod') == 'MOD_EXISTS'
    assert code(mod_store.setup, root, TITLE, '../outside') == 'MOD_NOT_FOUND'

    (games / 'Second.CT').write_bytes(TABLE)

    def broken(stage, destination):
        raise ModStoreError('MOD_WRITE_FAILED')

    monkeypatch.setattr(mod_store, '_publish', broken)
    assert code(mod_store.setup, root, TITLE, 'Second.CT') == 'MOD_WRITE_FAILED'
    assert (games / 'Second.CT').read_bytes() == TABLE


def test_mod_json_cannot_claim_to_be_yours_or_from_the_future(root: Path, downloads: Path):
    package = trainer_package(downloads)
    mod_store.add(root, TITLE, package, 'Community trainer', mod_store.detect(package)['sha256'])
    path = root / 'Trainers' / TITLE / 'community-trainer' / 'mod.json'
    document = json.loads(path.read_text(encoding='utf-8'))
    path.write_text(json.dumps({**document, 'origin': 'mine'}), encoding='utf-8')
    listing = mod_store.list_mods(root, TITLE)
    assert listing['mods'] == [] and listing['found'] == [{'entry': 'community-trainer', 'code': 'MOD_JSON_INVALID'}]
    path.write_text(json.dumps({**document, 'version': 2}), encoding='utf-8')
    assert mod_store.list_mods(root, TITLE)['found'] == [{'entry': 'community-trainer', 'code': 'MOD_NEWER'}]


def test_rename_and_remove_only_touch_that_mod(root: Path, downloads: Path):
    package = trainer_package(downloads)
    sha = mod_store.detect(package)['sha256']
    mod_store.add(root, TITLE, package, 'Community trainer', sha)
    mod_store.add(root, TITLE, package, 'Spare', sha)
    renamed = mod_store.rename(root, TITLE, 'community-trainer', 'Old trainer')
    assert renamed['name'] == 'Old trainer' and renamed['id'] == 'community-trainer'
    assert renamed['controls'][0]['id'] == _control_key('mod', 'example-game_community-trainer', 'abc123')
    assert code(mod_store.rename, root, TITLE, 'missing', 'x') == 'MOD_UNKNOWN'
    assert code(mod_store.rename, root, TITLE, '..', 'x') == 'MOD_UNKNOWN'
    assert mod_store.remove(root, TITLE, 'community-trainer') == {'id': 'community-trainer'}
    assert [mod['id'] for mod in mod_store.list_mods(root, TITLE)['mods']] == ['spare']
    assert code(mod_store.remove, root, TITLE, 'community-trainer') == 'MOD_UNKNOWN'
    assert package.is_dir()  # The original download is never touched.


def test_tool_speaks_json_with_fixed_codes(root: Path, downloads: Path, capsys: pytest.CaptureFixture):
    source = lua_project(downloads)
    assert tool.main(['detect', '--title', TITLE, '--path', str(source)], root) == 0
    preview = json.loads(capsys.readouterr().out)['preview']
    assert preview['format'] == 'tweakloom-lua' and 'files' not in preview and '_inventory' not in preview
    assert tool.main(['add', '--title', TITLE, '--path', str(source), '--name', 'Field Kit',
                      '--expect', preview['sha256']], root) == 0
    assert json.loads(capsys.readouterr().out)['mod']['id'] == 'field-kit'
    assert tool.main(['list', '--title', TITLE], root) == 0
    assert [mod['id'] for mod in json.loads(capsys.readouterr().out)['mods']] == ['field-kit']
    assert tool.main(['detect', '--title', TITLE, '--path', 'relative\\path'], root) == 2
    assert json.loads(capsys.readouterr().out) == {'ok': False, 'code': 'MOD_PATH_INVALID'}
    assert tool.main(['detect', '--title', TITLE, '--path', '\\\\server\\share\\mod'], root) == 2
    assert json.loads(capsys.readouterr().out) == {'ok': False, 'code': 'MOD_PATH_INVALID'}
    with pytest.raises(SystemExit):
        tool.main(['list', '--title', TITLE, '--path', str(source)], root)


def test_runnable_needs_unchanged_files_and_an_accepted_warning(root: Path, downloads: Path):
    package = trainer_package(downloads)
    sha = mod_store.detect(package)['sha256']
    mod_store.add(root, TITLE, package, 'Community trainer', sha)
    folder = root / 'Trainers' / TITLE / 'community-trainer'
    assert code(mod_store.runnable, root, TITLE, 'community-trainer') == 'MOD_NOT_ACKNOWLEDGED'
    info = mod_store.runnable(root, TITLE, 'community-trainer', require_acknowledged=False)
    assert info['acknowledged'] is False and info['format'] == 'trainerlib' and info['folder'] == folder
    assert info['entry'] == 'binaries/Trainer_1_0000000000.dll' and info['sha256'] == sha
    assert info['origin'] == 'third-party' and [row['path'] for row in info['files']] == [
        'binaries/Trainer_1_0000000000.dll', 'trainer.json']

    # The warning is accepted only for the bytes it showed.
    assert code(mod_store.acknowledge, root, TITLE, 'community-trainer', 'b' * 64) == 'MOD_CHANGED'
    assert mod_store.acknowledge(root, TITLE, 'community-trainer', sha)['status'] == 'ok'
    assert mod_store.runnable(root, TITLE, 'community-trainer')['acknowledged'] is True
    document = json.loads((folder / 'mod.json').read_text(encoding='utf-8'))
    assert document['runAcknowledged'] is None

    # An edited file is never run silently: review and accept again.
    dll = folder / 'binaries' / 'Trainer_1_0000000000.dll'
    dll.write_bytes(pe(dll=True) + b'\0')
    assert code(mod_store.runnable, root, TITLE, 'community-trainer') == 'MOD_CHANGED'
    assert code(mod_store.runnable, root, TITLE, 'community-trainer', require_acknowledged=False) == 'MOD_CHANGED'
    edited = mod_store.detect(folder, skip_mod_file=True)['sha256']
    mod_store.acknowledge(root, TITLE, 'community-trainer', edited)
    assert mod_store.runnable(root, TITLE, 'community-trainer')['sha256'] == edited

    # An old embedded acknowledgement is ignored even when the exact bytes match.
    consent = root / '.workbench' / 'mod-consents' / TITLE / 'community-trainer.json'
    consent.unlink()
    document = json.loads((folder / 'mod.json').read_text(encoding='utf-8'))
    document['runAcknowledged'] = {'sha256': edited, 'utc': '2026-12-01T00:00:00Z'}
    (folder / 'mod.json').write_text(json.dumps(document), encoding='utf-8')
    assert mod_store.review(root, TITLE, 'community-trainer')['acknowledged'] is False
    assert code(mod_store.runnable, root, TITLE, 'community-trainer') == 'MOD_NOT_ACKNOWLEDGED'
    document['runAcknowledged'] = {'sha256': 'yes'}
    (folder / 'mod.json').write_text(json.dumps(document), encoding='utf-8')
    assert code(mod_store.runnable, root, TITLE, 'community-trainer') == 'MOD_JSON_INVALID'
    assert code(mod_store.runnable, root, TITLE, 'missing') == 'MOD_UNKNOWN'


def test_copying_a_trainer_folder_requires_fresh_consent(root: Path, downloads: Path, tmp_path: Path):
    source = lua_project(downloads)
    sha = mod_store.detect(source)['sha256']
    mod_id = mod_store.add(root, TITLE, source, 'Field Kit', sha)['id']
    mod_store.acknowledge(root, TITLE, mod_id, sha)
    original = root / 'Trainers' / TITLE / mod_id

    recipient = tmp_path / 'recipient'
    shutil.copytree(original, recipient / 'Trainers' / TITLE / mod_id)
    assert mod_store.list_mods(recipient, TITLE)['mods'][0]['acknowledged'] is False
    assert code(mod_store.runnable, recipient, TITLE, mod_id) == 'MOD_NOT_ACKNOWLEDGED'
    assert mod_store.runnable(root, TITLE, mod_id)['acknowledged'] is True

    # A different folder at the same ID is a fresh install, even in this workspace.
    original.rename(tmp_path / 'original-trainer')
    shutil.copytree(tmp_path / 'original-trainer', original)
    assert code(mod_store.runnable, root, TITLE, mod_id) == 'MOD_NOT_ACKNOWLEDGED'
    assert mod_store.acknowledge(root, TITLE, mod_id, sha)['acknowledged'] is True


def test_review_shows_the_bytes_the_warning_accepts_and_how_a_dll_runs(root: Path, downloads: Path):
    package = trainer_package(downloads)
    sha = mod_store.detect(package)['sha256']
    added = mod_store.add(root, TITLE, package, 'Community trainer', sha)
    assert added['acknowledged'] is False and added['hosting'] == 'game'
    review = mod_store.review(root, TITLE, 'community-trainer')
    assert review == {'id': 'community-trainer', 'name': 'Community trainer', 'format': 'trainerlib', 'sha256': sha,
                      'changed': False, 'acknowledged': False, 'warnings': ['DLL_UNREVIEWED'], 'hosting': 'game'}
    mod_store.acknowledge(root, TITLE, 'community-trainer', review['sha256'])
    assert mod_store.review(root, TITLE, 'community-trainer')['acknowledged'] is True
    assert mod_store.list_mods(root, TITLE)['mods'][0]['acknowledged'] is True

    # Edited files: the review says so and asks again.
    document = root / 'Trainers' / TITLE / 'community-trainer' / 'trainer.json'
    document.write_text(document.read_text(encoding='utf-8') + ' ', encoding='utf-8')
    again = mod_store.review(root, TITLE, 'community-trainer')
    assert again['changed'] is True and again['acknowledged'] is False and again['sha256'] != sha

    # A trainer whose activation asks to run beside the game is "external".
    outside = trainer_package(downloads, 'Outside trainer')
    data = json.loads((outside / 'trainer.json').read_text(encoding='utf-8'))
    data['blueprint']['config'] = {'activate': {'flags': 16}}
    (outside / 'trainer.json').write_text(json.dumps(data), encoding='utf-8')
    assert mod_store.public_preview(TITLE, mod_store.detect(outside))['hosting'] == 'external'
    data['blueprint']['config'] = {'activate': {'flags': 'yes'}}
    (outside / 'trainer.json').write_text(json.dumps(data), encoding='utf-8')
    assert code(mod_store.detect, outside) == 'MOD_TRAINER_INVALID'
    assert mod_store.public_preview(TITLE, mod_store.detect(lua_project(downloads)))['hosting'] is None


def test_tool_reviews_and_acknowledges(root: Path, downloads: Path, capsys: pytest.CaptureFixture):
    package = trainer_package(downloads)
    mod_store.add(root, TITLE, package, 'Community trainer', mod_store.detect(package)['sha256'])
    assert tool.main(['review', '--title', TITLE, '--mod', 'community-trainer'], root) == 0
    review = json.loads(capsys.readouterr().out)['review']
    assert tool.main(['acknowledge', '--title', TITLE, '--mod', 'community-trainer', '--expect', 'c' * 64], root) == 2
    assert json.loads(capsys.readouterr().out) == {'ok': False, 'code': 'MOD_CHANGED'}
    assert tool.main(['acknowledge', '--title', TITLE, '--mod', 'community-trainer', '--expect', review['sha256']], root) == 0
    assert json.loads(capsys.readouterr().out)['mod']['acknowledged'] is True


# ---------------------------------------------------------------- shared packages and copies

import hashlib  # noqa: E402
import tempfile  # noqa: E402
import zipfile  # noqa: E402


def write_package(path: Path, manifest: dict, entries: list) -> Path:
    with zipfile.ZipFile(path, 'w', zipfile.ZIP_DEFLATED) as archive:
        archive.writestr('tweakloom-mod.json', json.dumps(manifest))
        for name, data in entries:
            archive.writestr(name, data)
    return path


def table_manifest(data: bytes = TABLE, **changes) -> dict:
    return {'schema': 'tweakloom-mod-package', 'version': 1, 'name': 'Kit', 'format': 'cheat-engine-table',
            'entry': 'kit.CT', 'files': [{'path': 'kit.CT', 'sha256': hashlib.sha256(data).hexdigest(),
                                         'bytes': len(data)}],
            'origin': 'third-party', 'derivedFrom': None, 'exported': {'utc': '2026-12-01T00:00:00Z'}, **changes}


def unpacked_folders() -> set:
    return {path.name for path in Path(tempfile.gettempdir()).glob('tweakloom-mod-*')}


def test_a_shared_mod_round_trips_as_one_file_and_never_carries_consent(root: Path, downloads: Path):
    source = lua_project(downloads)
    sha = mod_store.detect(source)['sha256']
    mod_store.add(root, TITLE, source, 'Field Kit', sha)
    mod_store.acknowledge(root, TITLE, 'field-kit', sha)
    out = downloads / 'Field Kit.tweakloom-mod'
    assert mod_store.export_mod(root, TITLE, 'field-kit', out) == {'id': 'field-kit', 'name': 'Field Kit'}
    with zipfile.ZipFile(out) as archive:
        names = sorted(archive.namelist())
        manifest = json.loads(archive.read('tweakloom-mod.json'))
    assert names == ['files/controls.json', 'files/manifest.toml', 'files/src/main.lua', 'tweakloom-mod.json']
    assert manifest['origin'] == 'third-party' and manifest['format'] == 'tweakloom-lua'
    assert 'runAcknowledged' not in json.dumps(manifest)

    # Someone else imports it: same bytes and hash, still third-party, and their own consent is needed.
    before = unpacked_folders()
    preview = mod_store.detect(out)
    try:
        public = mod_store.public_preview(TITLE, preview)
    finally:
        mod_store.release(preview)
    assert public['shared'] is True and public['format'] == 'tweakloom-lua' and public['name'] == 'Field Kit'
    assert public['sha256'] == sha and public['based_on'] is None
    assert unpacked_folders() == before
    other = root.parent / 'other-pc'
    other.mkdir()
    added = mod_store.add(other, TITLE, out, 'Shared kit', sha)
    assert added['origin'] == 'third-party' and added['acknowledged'] is False and added['status'] == 'ok'
    assert added['copied_here'] is False
    assert unpacked_folders() == before

    assert code(mod_store.export_mod, root, TITLE, 'field-kit', downloads / 'kit.zip') == 'MOD_PATH_INVALID'
    assert code(mod_store.export_mod, root, TITLE, 'field-kit', Path('kit.tweakloom-mod')) == 'MOD_PATH_INVALID'
    assert code(mod_store.export_mod, root, TITLE, 'missing', downloads / 'x.tweakloom-mod') == 'MOD_UNKNOWN'


def test_shared_files_cannot_escape_lie_or_explode(downloads: Path):
    good = write_package(downloads / 'good.tweakloom-mod', table_manifest(), [('files/kit.CT', TABLE)])
    preview = mod_store.detect(good)
    mod_store.release(preview)
    assert preview['format'] == 'cheat-engine-table' and preview['name'] == 'Kit'
    before = unpacked_folders()
    changed = TABLE.replace(b'Money', b'Monex')
    cases = {
        'slip': (table_manifest(), [('files/../../evil.CT', TABLE)]),
        'absolute': (table_manifest(), [('/files/kit.CT', TABLE)]),
        'extra': (table_manifest(), [('files/kit.CT', TABLE), ('other/notes.txt', b'x')]),
        'missing': (table_manifest(), []),
        'hash': (table_manifest(), [('files/kit.CT', changed)]),
        'mine': (table_manifest(origin='mine'), [('files/kit.CT', TABLE)]),
        'format': (table_manifest(format='trainerlib'), [('files/kit.CT', TABLE)]),
        'duplicate': (table_manifest(), [('files/kit.CT', TABLE), ('files/KIT.CT', TABLE)]),
        'reserved': (table_manifest(), [('files/kit.CT', TABLE), ('files/con.txt', b'x')]),
    }
    for label, (manifest, entries) in cases.items():
        path = write_package(downloads / f'{label}.tweakloom-mod', manifest, entries)
        assert code(mod_store.detect, path) in ('MOD_PACKAGE_INVALID', 'MOD_FILE_NAME_INVALID'), label
    assert code(mod_store.detect, write_package(downloads / 'newer.tweakloom-mod', table_manifest(version=2),
                                                [('files/kit.CT', TABLE)])) == 'MOD_NEWER'

    # A huge file that compresses to almost nothing is refused before it is unpacked.
    zeros = b'\0' * (2 * 1024 * 1024)
    bomb = table_manifest(zeros, entry='kit.CT')
    assert code(mod_store.detect, write_package(downloads / 'bomb.tweakloom-mod', bomb,
                                                [('files/kit.CT', zeros)])) == 'MOD_PACKAGE_INVALID'
    # A link entry is refused.
    linked = downloads / 'link.tweakloom-mod'
    with zipfile.ZipFile(linked, 'w') as archive:
        archive.writestr('tweakloom-mod.json', json.dumps(table_manifest()))
        info = zipfile.ZipInfo('files/kit.CT')
        info.external_attr = 0o120777 << 16
        archive.writestr(info, TABLE)
    assert code(mod_store.detect, linked) == 'MOD_PACKAGE_INVALID'
    (downloads / 'broken.tweakloom-mod').write_bytes(b'PK\x03\x04 not really a zip')
    assert code(mod_store.detect, downloads / 'broken.tweakloom-mod') == 'MOD_PACKAGE_INVALID'
    assert unpacked_folders() == before


def test_a_package_copied_into_the_mods_folder_is_unpacked_by_set_up(root: Path, downloads: Path):
    games = root / 'Trainers' / TITLE
    games.mkdir(parents=True)
    write_package(games / 'Kit.tweakloom-mod', table_manifest(), [('files/kit.CT', TABLE)])
    assert mod_store.list_mods(root, TITLE)['found'] == [
        {'entry': 'Kit.tweakloom-mod', 'format': 'cheat-engine-table', 'name': 'Kit'}]
    mod = mod_store.setup(root, TITLE, 'Kit.tweakloom-mod')
    assert mod['id'] == 'kit' and mod['format'] == 'cheat-engine-table' and mod['origin'] == 'third-party'
    assert (games / 'kit' / 'kit.CT').read_bytes() == TABLE
    assert not (games / 'Kit.tweakloom-mod').exists()
    assert mod_store.list_mods(root, TITLE)['found'] == []


def test_make_my_copy_is_editable_and_stays_third_party(root: Path, downloads: Path):
    source = lua_project(downloads)
    sha = mod_store.detect(source)['sha256']
    mod_store.add(root, TITLE, source, 'Field Kit', sha)
    mod_store.acknowledge(root, TITLE, 'field-kit', sha)
    copy = mod_store.copy_mod(root, TITLE, 'field-kit')
    assert copy['id'] == 'field-kit-my-copy' and copy['name'] == 'Field Kit (my copy)'
    assert copy['origin'] == 'third-party' and copy['derived_from'] == {'modId': 'field-kit', 'name': 'Field Kit'}
    assert copy['acknowledged'] is False  # approval belongs to the original trainer
    assert copy['copied_here'] is True
    assert mod_store.mod_summary(root, TITLE, 'field-kit')['copied_here'] is False
    original = mod_store.mod_summary(root, TITLE, 'field-kit')
    assert {row['id'] for row in copy['controls']}.isdisjoint(row['id'] for row in original['controls'])

    # Editing the copy asks again before it runs; the original is untouched.
    (root / 'Trainers' / TITLE / 'field-kit-my-copy' / 'src' / 'main.lua').write_text('-- mine\n', encoding='utf-8')
    assert code(mod_store.runnable, root, TITLE, 'field-kit-my-copy') == 'MOD_CHANGED'
    assert mod_store.runnable(root, TITLE, 'field-kit')['acknowledged'] is True

    # A shared copy says what it was based on; a DLL trainer cannot be copied.
    out = downloads / 'copy.tweakloom-mod'
    mod_store.acknowledge(root, TITLE, 'field-kit-my-copy',
                          mod_store.review(root, TITLE, 'field-kit-my-copy')['sha256'])
    mod_store.export_mod(root, TITLE, 'field-kit-my-copy', out)
    preview = mod_store.detect(out)
    try:
        assert mod_store.public_preview(TITLE, preview)['based_on'] == 'Field Kit'
    finally:
        mod_store.release(preview)
    package = trainer_package(downloads)
    mod_store.add(root, TITLE, package, 'Community trainer', mod_store.detect(package)['sha256'])
    assert code(mod_store.copy_mod, root, TITLE, 'community-trainer') == 'MOD_COPY_UNSUPPORTED'


def test_tool_exports_and_copies(root: Path, downloads: Path, capsys: pytest.CaptureFixture):
    (downloads / 'Field Kit.CT').write_bytes(TABLE)
    mod_store.add(root, TITLE, downloads / 'Field Kit.CT', 'Field Kit',
                  mod_store.detect(downloads / 'Field Kit.CT')['sha256'])
    out = downloads / 'shared.tweakloom-mod'
    assert tool.main(['export', '--title', TITLE, '--mod', 'field-kit', '--path', str(out)], root) == 0
    assert json.loads(capsys.readouterr().out) == {'ok': True, 'id': 'field-kit', 'name': 'Field Kit'}
    assert tool.main(['detect', '--title', TITLE, '--path', str(out)], root) == 0
    assert json.loads(capsys.readouterr().out)['preview']['shared'] is True
    assert tool.main(['copy', '--title', TITLE, '--mod', 'field-kit'], root) == 0
    assert json.loads(capsys.readouterr().out)['mod']['derived_from'] == {'modId': 'field-kit', 'name': 'Field Kit'}


# ---------------------------------------------------------------- code-first Lua

CODE_FIRST = 'local mod = tweakloom.mod { name = "Speed kit", game = "example-game" }\nreturn mod.program()\n'


def fake_describe(replies: dict):
    """Stands in for the own host's describe pass: the reply depends on the source text."""
    def run(source: str) -> dict:
        for marker, reply in replies.items():
            if marker in source:
                return reply
        return {'ok': True, 'document': CONTROLS, 'locations': None, 'name': 'Speed kit', 'game': 'example-game',
                'lines': [{'control': 'god-mode', 'line': 2}]}
    return run


@pytest.fixture
def managed_package(root, monkeypatch):
    from trainerctl import datapacks
    from trainerctl.library_layout import LIBRARY_ROOT

    active = []
    monkeypatch.setattr(mod_store, 'managed_trainers',
                        lambda data_root, title: tuple(active) if data_root == root and title == TITLE else ())

    def install(format_name, filename, content):
        pack = datapacks.InstalledPack('Fixture', 'a' * 64, 'test-trainer', TITLE, 'Example Game', ('42',),
                                      'trainer', hashlib.sha256(str(len(active)).encode()).hexdigest(), '')
        folder = pack.object_path(root / LIBRARY_ROOT)
        archive_path = folder / mod_store.MANAGED_PACKAGE
        archive_path.parent.mkdir(parents=True)
        manifest = {'schema': mod_store.PACKAGE_SCHEMA, 'version': mod_store.PACKAGE_VERSION, 'name': 'Managed fixture',
                    'format': format_name, 'entry': filename, 'files': [{
                        'path': filename, 'bytes': len(content), 'sha256': hashlib.sha256(content).hexdigest()}],
                    'origin': 'third-party', 'derivedFrom': None, 'exported': {'utc': '2026-01-01T00:00:00Z'}}
        with zipfile.ZipFile(archive_path, 'x') as archive:
            archive.writestr(mod_store.PACKAGE_MANIFEST, json.dumps(manifest))
            archive.writestr('files/' + filename, content)
        files = mod_store.stage_managed_trainer(folder, pack.fingerprint, {
            'id': pack.package_id, 'game_id': pack.game_id, 'kind': 'trainer'},
            {mod_store.MANAGED_PACKAGE: hashlib.sha256(archive_path.read_bytes()).hexdigest()})
        raw = json.dumps(files, sort_keys=True, separators=(',', ':')).encode()
        (folder / '.receipt.json').write_bytes(raw)
        pack = replace(pack, inventory=hashlib.sha256(raw).hexdigest())
        active.append(pack)
        return pack, folder / 'trainer' / pack.trainer_id

    return install, active


def test_managed_code_requires_local_exact_consent_and_leaves_personal_data(
        root, downloads, monkeypatch, managed_package):
    install, active = managed_package
    calls = []

    def describe(source):
        calls.append(source)
        return fake_describe({})(source)

    monkeypatch.setattr(mod_store, '_describe_runner', describe)
    table = downloads / 'Private.CT'
    table.write_bytes(TABLE)
    personal = mod_store.add(root, TITLE, table, 'Personal trainer', mod_store.detect(table)['sha256'])
    pack, folder = install('tweakloom-lua', 'mod.lua', CODE_FIRST.encode())
    mod_id = pack.trainer_id
    normalized = (folder / mod_store.MOD_FILE).read_bytes()
    rows = mod_store.list_mods(root, TITLE)['mods']
    assert [row['id'] for row in rows] == [personal['id'], mod_id]
    assert rows[-1]['status'] == 'ok' and rows[-1]['managed'] and rows[-1]['controls'] == []
    review = mod_store.review(root, TITLE, mod_id)
    assert not review['acknowledged']
    assert code(mod_store.runnable, root, TITLE, mod_id, require_acknowledged=False) == 'MOD_NOT_ACKNOWLEDGED'
    assert not calls

    approved = mod_store.acknowledge(root, TITLE, mod_id, review['sha256'])
    assert approved['acknowledged'] and approved['controls']
    assert calls == [CODE_FIRST]
    info = mod_store.runnable(root, TITLE, mod_id)
    assert info['folder'] == folder and info['steam_app_ids'] == ('42',)
    assert mod_store.restrict_trainer_correlations(info, ['steam:1', 'steam:42']) == ['steam:42']
    assert code(mod_store.restrict_trainer_correlations, info, ['steam:1']) == 'MOD_VARIANT'
    assert (folder / mod_store.MOD_FILE).read_bytes() == normalized

    (folder / 'mod.lua').write_bytes(CODE_FIRST.replace('Speed', 'Other').encode())
    assert mod_store.mod_summary(root, TITLE, mod_id)['status'] == 'changed'
    assert code(mod_store.review, root, TITLE, mod_id) == 'MOD_CHANGED'
    assert code(mod_store.runnable, root, TITLE, mod_id) == 'MOD_CHANGED'
    assert code(mod_store.acknowledge, root, TITLE, mod_id, review['sha256']) == 'MOD_CHANGED'
    assert calls == [CODE_FIRST]
    updated, new_folder = install('tweakloom-lua', 'mod.lua', CODE_FIRST.encode())
    active.remove(pack)
    assert updated.trainer_id == mod_id and new_folder != folder
    assert (new_folder / mod_store.MOD_FILE).read_bytes() == normalized
    assert not mod_store.review(root, TITLE, mod_id)['acknowledged']
    assert (root / 'Trainers' / TITLE / personal['id'] / 'Private.CT').read_bytes() == TABLE
    assert code(mod_store.copy_mod, root, TITLE, mod_id) == 'MOD_COPY_UNSUPPORTED'
    assert code(mod_store.rename, root, TITLE, mod_id, 'Some name') == 'MOD_UNKNOWN'


def test_managed_table_receipt_pins_the_normalized_files_and_active_title(root, managed_package, monkeypatch):
    from trainerctl import datapacks
    from trainerctl.library_layout import DATAPACK_STATE, LIBRARY_ROOT
    from trainerctl.mirror_catalog import MirrorCatalog
    from tools import ce_target

    monkeypatch.setattr(mod_store, 'managed_trainers', datapacks.managed_trainers)
    install, _ = managed_package
    pack, folder = install('cheat-engine-table', 'Fixture.CT', TABLE)
    mod_id = pack.trainer_id
    row = {'id': pack.package_id, 'game_id': pack.game_id, 'title': pack.title,
           'steam_app_ids': list(pack.steam_app_ids), 'kind': pack.kind, 'object': pack.object_id,
           'inventory': pack.inventory}
    library = root / LIBRARY_ROOT
    (library / DATAPACK_STATE).write_text(json.dumps({'schema': 1, 'sources': {
        pack.fingerprint: {'publisher': pack.publisher, 'packages': {pack.package_id: row}}}}), encoding='utf-8')
    catalog = MirrorCatalog(library, root=root)
    catalog.build(maps_mode='skip')
    with catalog.reading() as connection:
        title, = connection.execute('SELECT stable_id FROM datapack_trainers').fetchone()
    reviewed = mod_store.review(root, title, mod_id)
    mod_store.acknowledge(root, title, mod_id, reviewed['sha256'])
    variant = datapacks.steam_variant_id('42')
    snapshot = ce_target.snapshot(root, title, variant, mod_id,
                                  discover=lambda plan: {'ok': True, 'ids': plan['correlationIds']})
    project = snapshot['project']
    assert snapshot['target'] == {'ok': True, 'ids': ['steam:42']}
    assert project['ok'] and project['table']['path'] == (folder / 'Fixture.CT').relative_to(root).as_posix()
    assert code(mod_store.runnable, root, 'other-game', mod_id) == 'MOD_UNKNOWN'
    document = folder / mod_store.MOD_FILE
    document.write_bytes(document.read_bytes().replace(b'Managed fixture', b'Altered fixture'))
    assert code(mod_store.runnable, root, title, mod_id) == 'MOD_CHANGED'
    assert mod_store.list_mods(root, title)['mods'] == []


def test_managed_publisher_cannot_enable_launch_only(managed_package):
    install, _ = managed_package
    assert code(install, 'launch-only', 'Fixture.exe', pe(dll=False)) == 'MOD_PACKAGE_INVALID'


def test_code_first_lua_is_detected_through_the_describe_pass(root: Path, downloads: Path,
                                                               monkeypatch: pytest.MonkeyPatch):
    problems = [{'line': 3, 'code': 'syntax', 'message': "'=' expected near 'speed'"}]
    monkeypatch.setattr(mod_store, '_describe_runner', fake_describe({'BROKEN': {'ok': False, 'problems': problems}}))
    folder = downloads / 'Speed kit'
    folder.mkdir()
    (folder / 'mod.lua').write_text(CODE_FIRST, encoding='utf-8')
    (folder / 'helpers.lua').write_text('return {}\n', encoding='utf-8')
    preview = mod_store.public_preview(TITLE, mod_store.detect(folder))
    assert preview['format'] == 'tweakloom-lua' and preview['name'] == 'Speed kit'
    assert [(row['name'], row['kind']) for row in preview['controls']] == [('God mode', 'toggle'), ('Gold', 'number')]

    # One dropped .lua file keeps its own name.
    single = downloads / 'speed.lua'
    single.write_text(CODE_FIRST, encoding='utf-8')
    sha = mod_store.detect(single)['sha256']
    added = mod_store.add(root, TITLE, single, 'Speed kit', sha)
    assert added['format'] == 'tweakloom-lua' and added['status'] == 'ok' and added['problems'] == []
    assert (root / 'Trainers' / TITLE / 'speed-kit' / 'speed.lua').read_text(encoding='utf-8') == CODE_FIRST

    # Problems carry their lines, at add time and on the game page after an edit.
    (downloads / 'broken.lua').write_text(CODE_FIRST + '-- BROKEN\n', encoding='utf-8')
    with pytest.raises(ModStoreError) as error:
        mod_store.detect(downloads / 'broken.lua')
    assert error.value.code == 'MOD_LUA_PROBLEMS' and error.value.problems == problems
    (root / 'Trainers' / TITLE / 'speed-kit' / 'speed.lua').write_text(CODE_FIRST + '-- BROKEN\n', encoding='utf-8')
    listed = mod_store.list_mods(root, TITLE)['mods'][0]
    assert listed['status'] == 'problems' and listed['problems'] == problems

    # Plain Lua without the declaration, two candidates, or no host: said plainly.
    (downloads / 'plain.lua').write_text('print(1)\n', encoding='utf-8')
    assert code(mod_store.detect, downloads / 'plain.lua') == 'MOD_LUA_NEEDS_PROJECT'
    two = downloads / 'two'
    two.mkdir()
    (two / 'a.lua').write_text(CODE_FIRST, encoding='utf-8')
    (two / 'b.lua').write_text(CODE_FIRST, encoding='utf-8')
    assert code(mod_store.detect, two) == 'MOD_LUA_NEEDS_PROJECT'
    monkeypatch.setattr(mod_store, '_describe_runner', None)
    assert code(mod_store.detect, single) == 'MOD_LUA_HOST_MISSING'


def test_tool_reports_lua_problems_with_lines(root: Path, downloads: Path, capsys: pytest.CaptureFixture,
                                              monkeypatch: pytest.MonkeyPatch):
    problems = [{'line': 1, 'code': 'syntax', 'message': 'unexpected symbol'}]
    monkeypatch.setattr(mod_store, 'configure', lambda _root: None)
    monkeypatch.setattr(mod_store, '_describe_runner', fake_describe({'BROKEN': {'ok': False, 'problems': problems}}))
    (downloads / 'broken.lua').write_text(CODE_FIRST + '-- BROKEN\n', encoding='utf-8')
    assert tool.main(['detect', '--title', TITLE, '--path', str(downloads / 'broken.lua')], root) == 2
    assert json.loads(capsys.readouterr().out) == {'ok': False, 'code': 'MOD_LUA_PROBLEMS', 'problems': problems}
