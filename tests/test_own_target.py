"""Own-host admission: store identity without a trainer, discovery without a
supported-version list, and added trainers read as private host input.

Fictional catalog, trainers and Steam library only; no real Steam root or
process is consulted.
"""
from __future__ import annotations

from contextlib import closing
import hashlib
import json
import sqlite3
import struct

import pytest

from trainerctl import mod_store
from trainerctl import trainer_target as target
from trainerctl.authoring import STARTER_LUA, starter_trainer_manifest
from trainerctl.mirror_catalog import INDEX_SQL
from trainerctl.own_project import OWN_MODE, OwnProjectError, added_project
from trainerctl.trainer_plan import build_game_launch_plan, build_own_plan
from tools import own_target

VERSION = 555_000_111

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
LOCATIONS = '{"schema_version":1,"game_id":"example-game","builds":{}}\n'


def pe(stamp, dll=False):
    data = bytearray(512)
    data[:2] = b'MZ'
    struct.pack_into('<I', data, 0x3C, 0x80)
    data[0x80:0x84] = b'PE\0\0'
    struct.pack_into('<HHIIIHH', data, 0x84, 0x8664, 1, stamp, 0, 0, 240, 0x2002 if dll else 0x2)
    struct.pack_into('<H', data, 0x98, 0x20B)
    return bytes(data)


def write_json(path, value):
    path.parent.mkdir(parents=True, exist_ok=True)
    path.write_text(json.dumps(value), encoding='utf-8')


@pytest.fixture
def root(tmp_path):
    """A catalog title with a Steam store variant and no trainer at all."""
    write_json(tmp_path / 'data/library/games/10/20/game.json', {
        'id': '20', 'titleId': '10', 'platformId': 'steam', 'correlationIds': ['steam:123'],
        'versionPath': 'Game_Data\\Managed\\Assembly.dll'})
    index = tmp_path / '.workbench/mirror-catalog/index.sqlite3'
    index.parent.mkdir(parents=True)
    with closing(sqlite3.connect(index)) as db, db:
        db.executescript(INDEX_SQL)
        db.execute("INSERT INTO meta VALUES ('schema_version','3')")
        db.execute("INSERT INTO titles (stable_id,source_title_id,name,slug,genre_ids,gap,source_path)"
                   " VALUES ('fiction','10','Fiction','fiction','[]','saved','titles/10')")
        db.execute("INSERT INTO variants (source_game_id,source_title_id,stable_id,platform,version_path,"
                   "supported_count,cheat_count,source_path) VALUES ('20','10','fiction','steam',?,0,0,?)",
                   ('Game_Data\\Managed\\Assembly.dll', 'games/10/20'))
    return tmp_path


def steam(tmp_path):
    library = tmp_path / 'Fictional Steam'
    (library / 'steamapps/common/Fiction/Game_Data/Managed').mkdir(parents=True)
    (library / 'steamapps/appmanifest_123.acf').write_text(
        '"AppState" { "appid" "123" "installdir" "Fiction" }')
    exe = library / 'steamapps/common/Fiction/Game.exe'
    exe.write_bytes(pe(111))
    (library / 'steamapps/common/Fiction/Game_Data/Managed/Assembly.dll').write_bytes(pe(VERSION, dll=True))
    return library, target.ProcessIdentity(4321, '133000000000000009', str(exe))


def test_own_plan_needs_no_trainer_and_carries_no_supported_list(root):
    assert build_own_plan(root, 'fiction', '20') == {
        'ok': True, 'schemaVersion': 1, 'titleId': 'fiction', 'variantId': '20', 'platform': 'steam',
        'correlationIds': ['steam:123'], 'versionPath': 'Game_Data/Managed/Assembly.dll', 'loader': 'own',
        'version': {'algorithm': 'pe-coff-timestamp', 'supportedVersions': None},
        'execution': False, 'releaseEligible': False}
    # The shared store read did not change the launch plan.
    assert build_game_launch_plan(root, 'fiction', '20') == {
        'ok': True, 'schemaVersion': 1, 'titleId': 'fiction', 'variantId': '20',
        'platform': 'steam', 'appIds': ['123']}


def test_own_plan_refuses_what_a_launch_plan_refuses(root):
    assert build_own_plan(root, 'other', '20')['error']['code'] == 'TITLE_NOT_FOUND'
    assert build_own_plan(root, 'fiction', '999')['error']['code'] == 'VARIANT_NOT_FOUND'
    assert build_own_plan(root, 'Fiction', '20')['error']['code'] == 'INVALID_ID'


def test_own_discovery_observes_the_build_instead_of_requiring_a_listed_one(root, tmp_path):
    library, process = steam(tmp_path)
    plan = build_own_plan(root, 'fiction', '20')
    found = target.discover_target(plan, steam_roots=[library], process_provider=lambda: iter([process]))
    assert found['ok'] is True, found
    assert (found['gameVersion'], found['processId'], found['creationTime']) == (VERSION, 4321, '133000000000000009')
    assert found['supportedVersion'] is None, 'no list was checked, so none is claimed'
    listed = {**plan, 'loader': 'trainerlib', 'version': {'algorithm': 'pe-coff-timestamp', 'supportedVersions': [1]}}
    refused = target.discover_target(listed, steam_roots=[library], process_provider=lambda: iter([process]))
    assert refused['error']['code'] == 'GAME_VERSION_UNSUPPORTED', 'the trainerlib rule is unchanged'


@pytest.mark.parametrize('loader,supported', [('own', [VERSION]), ('trainerlib', None), ('mirror', None)])
def test_plan_loader_and_version_list_must_agree(root, loader, supported):
    plan = {**build_own_plan(root, 'fiction', '20'), 'loader': loader}
    plan['version'] = {'algorithm': 'pe-coff-timestamp', 'supportedVersions': supported}
    assert target.discover_target(plan, steam_roots=[], process_provider=lambda: iter([]))['error']['code'] \
        == 'INVALID_PLAN'


def test_build_only_needs_no_trainer_and_reports_the_running_build(root, tmp_path):
    library, process = steam(tmp_path)
    found = own_target.build_only(root, 'fiction', '20', discover=lambda plan: target.discover_target(
        plan, steam_roots=[library], process_provider=lambda: iter([process])))
    assert found == {'ok': True, 'build': str(VERSION)}
    absent = own_target.build_only(root, 'fiction', '20', discover=lambda plan: target.discover_target(
        plan, steam_roots=[library], process_provider=lambda: iter([])))
    assert absent == {'ok': False, 'code': 'GAME_NOT_RUNNING'}
    assert own_target.build_only(root, 'fiction', '999')['code'] == 'VARIANT_NOT_FOUND'


# ---------------------------------------------------------------- added Lua trainers (multi-mod B4)

LUA = 'return {on_set=function(id,value) return {{binding="gold",value=value}} end}\n'


def _lua_mod(tmp_path):
    """A fictional Lua mod folder someone shares: manifest, controls, locations and Lua."""
    source = tmp_path / 'Field Kit'
    (source / 'src').mkdir(parents=True)
    (source / 'manifest.toml').write_text(starter_trainer_manifest('example-game', trainer_id='field-kit'),
                                          encoding='utf-8')
    write_json(source / 'controls.json', CONTROLS)
    (source / 'locations.json').write_bytes(LOCATIONS.encode('utf-8'))
    (source / 'src/main.lua').write_bytes(LUA.encode('utf-8'))
    return source


def _files(folder):
    """The hashes the store records for a folder, as runnable() hands them over."""
    return [{'path': path.relative_to(folder).as_posix(), 'sha256': hashlib.sha256(path.read_bytes()).hexdigest(),
             'bytes': path.stat().st_size} for path in sorted(folder.rglob('*')) if path.is_file()]


def _added(folder, **options):
    return added_project(folder, 'fiction', 'field-kit', 'Field Kit', _files(folder), **options)


def _discover(tmp_path):
    library, process = steam(tmp_path)
    return lambda plan: target.discover_target(plan, steam_roots=[library], process_provider=lambda: iter([process]))


def test_an_added_lua_mod_runs_only_after_consent_with_mod_keys_and_its_own_name(root, tmp_path):
    source = _lua_mod(tmp_path)
    preview = mod_store.detect(source)
    mod_id = mod_store.add(root, 'fiction', source, 'Field Kit', preview['sha256'])['id']
    discover = _discover(tmp_path)
    refused = own_target.mod_snapshot(root, 'fiction', '20', mod_id, discover=discover)
    assert refused['project'] == {'ok': False, 'schemaVersion': 1, 'error': {'code': 'MOD_NOT_ACKNOWLEDGED'}}
    assert refused['target'] == refused['project'], 'no discovery before the owner agreed to run it'
    mod_store.acknowledge(root, 'fiction', mod_id, preview['sha256'])
    result = own_target.mod_snapshot(root, 'fiction', '20', mod_id, discover=discover)
    assert result['project']['ok'] and result['target']['ok'], result
    project = result['project']
    assert (project['gameId'], project['source'], project['locations'], project['draft']) == (
        'example-game', LUA, LOCATIONS, False)
    assert [row['id'] for row in project['controls']] == [
        mod_store.control_key('fiction', mod_id, 'god-mode'), mod_store.control_key('fiction', mod_id, 'gold')]
    assert all(row['id'].startswith('mod:') for row in project['controls'])
    assert {row['category'] for row in project['controls']} == {'Field Kit'}
    assert project['mode'] == OWN_MODE
    assert project['releaseEligible'] is False
    json.dumps(result, allow_nan=False)  # The tool's wire form.
    # Edited after consent: the store refuses before anything else is read.
    (root / 'Trainers/fiction' / mod_id / 'src/main.lua').write_bytes(b'return {}\n')
    changed = own_target.mod_snapshot(root, 'fiction', '20', mod_id, discover=discover)
    assert changed['project']['error']['code'] == 'MOD_CHANGED'
    assert own_target.mod_snapshot(root, 'fiction', '20', 'missing-mod', discover=discover)[
        'project']['error']['code'].startswith('MOD_')


def test_the_untouched_starter_means_the_generated_script(tmp_path):
    source = _lua_mod(tmp_path)
    (source / 'src/main.lua').write_text(STARTER_LUA, encoding='utf-8', newline='\n')
    project = _added(source)
    assert project['source'] is None
    assert project['locations'] == LOCATIONS and project['document'] == CONTROLS
    assert project['controls'] == [
        {'id': mod_store.control_key('fiction', 'field-kit', 'god-mode'), 'control': 'god-mode',
         'name': 'God mode', 'type': 'toggle', 'category': 'Field Kit'},
        {'id': mod_store.control_key('fiction', 'field-kit', 'gold'), 'control': 'gold', 'name': 'Gold',
         'type': 'number', 'category': 'Field Kit', 'min': 0, 'max': 9999, 'step': 1},
    ]
    (source / 'src/main.lua').write_bytes(STARTER_LUA.replace('\n', '\r\n').encode('utf-8'))
    assert _added(source)['source'] is None, 'a CRLF re-save is still the starter'
    assert _added(_lua_mod(tmp_path / 'edited'))['source'] == LUA


@pytest.mark.parametrize('change,code', [
    (lambda d: (d / 'locations.json').unlink(), 'LOCATIONS_MISSING'),
    (lambda d: (d / 'locations.json').write_bytes(b'\xef\xbb\xbf{}'), 'LOCATIONS_INVALID'),
    (lambda d: (d / 'locations.json').write_bytes(b''), 'LOCATIONS_INVALID'),
    (lambda d: (d / 'controls.json').write_text('{"schema_version":1}', encoding='utf-8'), 'CONTROLS_INVALID'),
    (lambda d: (d / 'controls.json').unlink(), 'CONTROLS_UNAVAILABLE'),
    (lambda d: (d / 'manifest.toml').write_text('schema_version = 1\n', encoding='utf-8'), 'MANIFEST_INVALID'),
])
def test_added_lua_trainer_failures_are_fixed_codes(tmp_path, change, code):
    source = _lua_mod(tmp_path)
    change(source)
    with pytest.raises(OwnProjectError) as raised:
        _added(source)
    assert raised.value.code == code


def test_select_and_text_controls_have_no_memory_form_yet(tmp_path):
    source = _lua_mod(tmp_path)
    document = json.loads(json.dumps(CONTROLS))
    choice = {"kind": "select", "default": "a", "options": [{"value": "a", "label": "A"}]}
    document['controls'][1]['value'] = choice
    document['bindings'][1]['value'] = choice
    write_json(source / 'controls.json', document)
    with pytest.raises(OwnProjectError) as raised:
        _added(source)
    assert raised.value.code == 'CONTROLS_UNSUPPORTED'


def test_bytes_read_after_the_store_check_are_checked_again(root, tmp_path):
    source = _lua_mod(tmp_path)
    files = mod_store.detect(source)['files']
    assert added_project(source, 'fiction', 'field-kit', 'Field Kit', files)['ok']
    for swapped in ('controls.json', 'locations.json', 'src/main.lua', 'manifest.toml'):
        tampered = [dict(row, sha256='0' * 64) if row['path'] == swapped else row for row in files]
        with pytest.raises(OwnProjectError) as refused:
            added_project(source, 'fiction', 'field-kit', 'Field Kit', tampered)
        assert refused.value.code == 'MOD_CHANGED', swapped


def test_only_a_lua_mod_takes_the_own_engine(root, tmp_path):
    source = _lua_mod(tmp_path)
    discover = _discover(tmp_path)
    info = {'format': 'trainerlib', 'folder': source, 'name': 'Field Kit', 'files': []}
    result = own_target.mod_snapshot(root, 'fiction', '20', 'field-kit', discover=discover,
                                     runnable=lambda *_: info)
    assert result['project']['error']['code'] == 'MOD_FORMAT'
    broken = {**info, 'format': 'tweakloom-lua'}
    (source / 'manifest.toml').write_text('schema_version = 1\n[trainer]\nruntime = "lua"\n', encoding='utf-8')
    broken['files'] = mod_store.detect(source)['files']
    result = own_target.mod_snapshot(root, 'fiction', '20', 'field-kit', discover=discover,
                                     runnable=lambda *_: broken)
    assert result['project']['error']['code'] == 'MANIFEST_INVALID'


# ---------------------------------------------------------------- added trainer packages (multi-mod B4)

from trainerctl.trainer_plan import build_added_plan  # noqa: E402

BLUEPRINT = {'config': {'activate': {'flags': 16}}, 'cheats': [
    {'name': 'Infinite Health', 'category': 'Player', 'type': 'toggle', 'target': 'health', 'uuid': 'fiction-1'},
    {'name': 'Speed', 'category': 'Player', 'type': 'number', 'target': 'speed',
     'args': {'min': 1, 'max': 5, 'step': 1}},
]}


def _trainer_mod(tmp_path, **extra):
    """A fictional third-party trainer package: trainer.json plus one DLL."""
    source = tmp_path / 'Community Trainer'
    (source / 'binaries').mkdir(parents=True)
    write_json(source / 'trainer.json', {'blueprint': BLUEPRINT, **extra})
    (source / 'binaries/Trainer.dll').write_bytes(pe(777, dll=True))
    return source


def _added_trainer(root, tmp_path, **extra):
    source = _trainer_mod(tmp_path, **extra)
    preview = mod_store.detect(source)
    mod_id = mod_store.add(root, 'fiction', source, 'Community Trainer', preview['sha256'])['id']
    return mod_id, preview


def test_an_added_trainer_package_plans_only_after_consent_with_mod_keys(root, tmp_path):
    mod_id, preview = _added_trainer(root, tmp_path)
    assert build_added_plan(root, 'fiction', '20', mod_id)['error']['code'] == 'MOD_NOT_ACKNOWLEDGED'
    mod_store.acknowledge(root, 'fiction', mod_id, preview['sha256'])
    plan = build_added_plan(root, 'fiction', '20', mod_id)
    assert plan['ok'], plan
    assert (plan['loader'], plan['modId'], plan['trainerId'], plan['origin'], plan['releaseEligible']) == (
        'trainerlib', mod_id, mod_id, 'third-party', False)
    assert plan['hosting'] == {'mode': 'external', 'activationFlags': 16}
    assert plan['binary']['path'] == f'Trainers/fiction/{mod_id}/binaries/Trainer.dll'
    assert plan['binary']['architecture'] == 'x64'
    assert plan['version']['supportedVersions'] is None, 'the package names no builds'
    assert [c['id'] for c in plan['controls']] == [
        mod_store.control_key('fiction', mod_id, 'fiction-1'),
        mod_store.control_key('fiction', mod_id, ['speed', 'number', 'Player', 'Speed'])]
    assert {c['category'] for c in plan['controls']} == {'Community Trainer'}
    assert plan['initialVars'] == ['health', 'speed']
    assert plan['correlationIds'] == ['steam:123']
    json.dumps(plan, allow_nan=False)


def test_an_added_trainer_is_checked_again_as_it_is_read(root, tmp_path):
    mod_id, preview = _added_trainer(root, tmp_path)
    mod_store.acknowledge(root, 'fiction', mod_id, preview['sha256'])
    stale = mod_store.runnable(root, 'fiction', mod_id)
    # Swapped after the store's check: the bytes read no longer match.
    (root / 'Trainers/fiction' / mod_id / 'binaries/Trainer.dll').write_bytes(pe(778, dll=True))
    assert build_added_plan(root, 'fiction', '20', mod_id, runnable=lambda *_: stale)['error']['code'] == 'MOD_CHANGED'
    assert build_added_plan(root, 'fiction', '20', mod_id)['error']['code'] == 'MOD_CHANGED'
    lua = {**stale, 'format': 'tweakloom-lua'}
    assert build_added_plan(root, 'fiction', '20', mod_id, runnable=lambda *_: lua)['error']['code'] == 'MOD_FORMAT'
    assert build_added_plan(root, 'fiction', '20', 'Bad_Id')['error']['code'] in ('MOD_UNAVAILABLE', 'INVALID_ID')


def test_discovery_tries_any_build_for_a_package_without_a_list_and_keeps_a_named_one(root, tmp_path):
    library, process = steam(tmp_path)

    def discover(plan):
        return target.discover_target(plan, steam_roots=[library], process_provider=lambda: iter([process]))

    mod_id, preview = _added_trainer(root, tmp_path)
    mod_store.acknowledge(root, 'fiction', mod_id, preview['sha256'])
    found = discover(build_added_plan(root, 'fiction', '20', mod_id))
    assert found['ok'] and found['supportedVersion'] is None and found['gameVersion'] == VERSION, found
    named, named_preview = _added_trainer(root, tmp_path / 'named', supportedVersions=[1, 2])
    mod_store.acknowledge(root, 'fiction', named, named_preview['sha256'])
    refused = discover(build_added_plan(root, 'fiction', '20', named))
    assert refused['error']['code'] == 'GAME_VERSION_UNSUPPORTED'
    # Only a plan that names its added mod may omit the list.
    plan = build_added_plan(root, 'fiction', '20', mod_id)
    assert discover({**plan, 'modId': None})['error']['code'] == 'INVALID_PLAN'


# ---------------------------------------------------------------- added Cheat Engine tables (multi-mod C1)

from tools import ce_target  # noqa: E402

CE_TABLE = '''<?xml version="1.0" encoding="utf-8"?>
<CheatTable CheatEngineTableVersion="45"><CheatEntries>
  <CheatEntry><ID>3</ID><Description>"God mode"</Description><VariableType>Auto Assembler Script</VariableType>
    <AssemblerScript>[ENABLE]
[DISABLE]
</AssemblerScript></CheatEntry>
  <CheatEntry><ID>1</ID><Description>"Gold"</Description><VariableType>4 Bytes</VariableType>
    <Address>"Game.exe"+10</Address></CheatEntry>
</CheatEntries></CheatTable>
'''


def _added_table(root, tmp_path, text=CE_TABLE):
    folder = tmp_path / 'src-table'
    folder.mkdir(parents=True, exist_ok=True)
    table = folder / 'Field Kit.CT'
    table.write_text(text, encoding='utf-8')
    preview = mod_store.detect(table)
    return mod_store.add(root, 'fiction', table, 'Field Kit', preview['sha256'])['id'], preview


def test_an_added_table_lists_its_entries_as_controls_only_after_consent(root, tmp_path):
    mod_id, preview = _added_table(root, tmp_path)
    discover = _discover(tmp_path)
    refused = ce_target.snapshot(root, 'fiction', '20', mod_id, discover=discover)
    assert refused['project'] == {'ok': False, 'schemaVersion': 1, 'error': {'code': 'MOD_NOT_ACKNOWLEDGED'}}
    mod_store.acknowledge(root, 'fiction', mod_id, preview['sha256'])
    result = ce_target.snapshot(root, 'fiction', '20', mod_id, discover=discover)
    assert result['project']['ok'] and result['target']['ok'], result
    project = result['project']
    assert project['table']['path'] == f'Trainers/fiction/{mod_id}/Field Kit.CT'
    assert project['releaseEligible'] is False
    summary = {row['id']: row for row in mod_store.mod_summary(root, 'fiction', mod_id)['controls']}
    assert [(c['key'], c['name'], c['type'], c['category']) for c in project['controls']] == [
        ('3', 'God mode', 'toggle', 'Field Kit'), ('1', 'Gold', 'number', 'Field Kit')]
    assert all(c['id'] in summary for c in project['controls']), 'the same IDs the page shows'
    json.dumps(result, allow_nan=False)


def test_a_table_changed_after_consent_or_of_another_format_is_refused(root, tmp_path):
    mod_id, preview = _added_table(root, tmp_path)
    mod_store.acknowledge(root, 'fiction', mod_id, preview['sha256'])
    stale = mod_store.runnable(root, 'fiction', mod_id)
    (root / 'Trainers/fiction' / mod_id / 'Field Kit.CT').write_text(CE_TABLE.replace('Gold', 'Gems'), encoding='utf-8')
    assert ce_target.project(root, 'fiction', mod_id, runnable=lambda *_: stale)['error']['code'] == 'MOD_CHANGED'
    assert ce_target.project(root, 'fiction', mod_id)['error']['code'] == 'MOD_CHANGED'
    assert ce_target.project(root, 'fiction', mod_id, runnable=lambda *_: {**stale, 'format': 'trainerlib'})[
        'error']['code'] == 'MOD_FORMAT'
    assert ce_target.project(root, 'fiction', 'Bad_Id')['error']['code'] == 'MOD_UNAVAILABLE'


# ---------------------------------------------------------------- launch-only programs (multi-mod E8)

from tools import launch_target  # noqa: E402


def _added_program(root, tmp_path):
    folder = tmp_path / 'src-program'
    folder.mkdir(parents=True, exist_ok=True)
    program = folder / 'Community Trainer.exe'
    program.write_bytes(pe(901))
    preview = mod_store.detect(program)
    assert preview['format'] == 'launch-only'
    return mod_store.add(root, 'fiction', program, 'Community Trainer', preview['sha256'])['id'], preview


def test_a_launch_only_program_is_handed_over_only_after_consent_and_unchanged(root, tmp_path):
    mod_id, preview = _added_program(root, tmp_path)
    assert launch_target.program(root, 'fiction', mod_id)['error']['code'] == 'MOD_NOT_ACKNOWLEDGED'
    mod_store.acknowledge(root, 'fiction', mod_id, preview['sha256'])
    found = launch_target.program(root, 'fiction', mod_id)
    assert found['ok'] and found['releaseEligible'] is False, found
    assert found['program']['path'] == f'Trainers/fiction/{mod_id}/Community Trainer.exe'
    assert found['program']['sha256'] == preview['files'][0]['sha256']
    stale = mod_store.runnable(root, 'fiction', mod_id)
    (root / 'Trainers/fiction' / mod_id / 'Community Trainer.exe').write_bytes(pe(902))
    assert launch_target.program(root, 'fiction', mod_id, runnable=lambda *_: stale)['error']['code'] == 'MOD_CHANGED'
    assert launch_target.program(root, 'fiction', mod_id)['error']['code'] == 'MOD_CHANGED'
    assert launch_target.program(root, 'fiction', mod_id, runnable=lambda *_: {**stale, 'format': 'trainerlib'})[
        'error']['code'] == 'MOD_FORMAT'
    assert launch_target.program(root, 'fiction', 'Bad_Id')['error']['code'] == 'MOD_UNAVAILABLE'
    assert launch_target.program(root, '../x', mod_id)['error']['code'] == 'MOD_UNAVAILABLE'


# ---------------------------------------------------------------- code-first Lua (multi-mod E5/D)

import hashlib  # noqa: E402
import os  # noqa: E402
import subprocess  # noqa: E402
from pathlib import Path  # noqa: E402

from trainerctl import lua_describe  # noqa: E402

CODE_FIRST = '''local mod = tweakloom.mod { name = "Field Kit", game = "example-game" }
mod.location("gold", { build = "555", type = "i32", module = "Game.exe", offset = 0x10 })
mod.number("gold", { label = "Gold", min = 0, max = 9999, step = 1 })
mod.toggle("god-mode", { label = "God mode", bindings = { "god" } })
mod.location("god", { build = "555", type = "bool", module = "Game.exe", offset = 0x20 })
return mod.program()
'''
DECLARED_DOCUMENT = {'schema_version': 1, 'controls': [
    {'id': 'gold', 'label': 'Gold', 'description': '', 'required_benefits': [], 'bindings': ['gold'],
     'value': {'kind': 'number', 'default': 0.0, 'min': 0.0, 'max': 9999.0, 'step': 1.0}},
    {'id': 'god-mode', 'label': 'God mode', 'description': '', 'required_benefits': [], 'bindings': ['god'],
     'value': {'kind': 'toggle', 'default': False}}],
    'bindings': [{'id': 'gold', 'value': {'kind': 'number', 'default': 0.0, 'min': 0.0, 'max': 9999.0, 'step': 1.0}},
                 {'id': 'god', 'value': {'kind': 'toggle', 'default': False}}]}
DECLARED_LOCATIONS = json.dumps({'schema_version': 1, 'game_id': 'example-game', 'builds': {'555': {'bindings': {
    'gold': {'kind': 'value', 'type': 'i32', 'module': 'Game.exe', 'offset': '0x10'},
    'god': {'kind': 'value', 'type': 'bool', 'module': 'Game.exe', 'offset': '0x20'}}}}})


def fake_run(reply):
    seen = []

    def run(source):
        seen.append(source)
        return reply
    run.seen = seen
    return run


OK_REPLY = {'ok': True, 'name': 'Field Kit', 'game': 'example-game', 'document': DECLARED_DOCUMENT,
            'locations': DECLARED_LOCATIONS, 'lines': [{'control': 'gold', 'line': 3}, {'control': 'god-mode', 'line': 4}]}


def describer(reply=OK_REPLY):
    run = fake_run(reply)
    return lambda source: lua_describe.describe(source, run=run)


def test_a_described_reply_is_checked_with_the_same_rules_as_files():
    described = lua_describe.describe(CODE_FIRST, run=fake_run(OK_REPLY))
    assert described['document'] == DECLARED_DOCUMENT
    assert described['locations'] == DECLARED_LOCATIONS
    assert (described['name'], described['game'], described['lines']) == ('Field Kit', 'example-game',
                                                                            {'gold': 3, 'god-mode': 4})
    with pytest.raises(lua_describe.DescribeError) as problems:
        lua_describe.describe(CODE_FIRST, run=fake_run({'ok': False, 'problems': [
            {'line': 3, 'code': 'control_invalid', 'message': 'mod.number("gold"): min and max are required'},
            {'line': 'x', 'code': 'bad code!', 'message': 7}]}))
    assert problems.value.code == 'LUA_PROBLEMS'
    assert problems.value.problems == [
        {'line': 3, 'code': 'control_invalid', 'message': 'mod.number("gold"): min and max are required'},
        {'line': None, 'code': 'problem', 'message': ''}]
    for reply in [{'ok': True, 'document': {'schema_version': 2}}, {**OK_REPLY, 'locations': '{"schema_version":9}'},
                  'not a dict']:
        with pytest.raises(lua_describe.DescribeError) as failed:
            lua_describe.describe(CODE_FIRST, run=fake_run(reply))
        assert failed.value.code == 'DESCRIBE_FAILED'
    with pytest.raises(lua_describe.DescribeError) as empty:
        lua_describe.describe('', run=fake_run(OK_REPLY))
    assert empty.value.code == 'LUA_PROBLEMS'


def _code_first_mod(tmp_path):
    source = _lua_mod(tmp_path)
    (source / 'controls.json').unlink()
    (source / 'locations.json').unlink()
    (source / 'src/main.lua').write_bytes(CODE_FIRST.encode('utf-8'))
    return source


def test_an_added_lua_trainer_can_declare_itself_in_its_lua(tmp_path):
    source = _code_first_mod(tmp_path)
    project = _added(source, describe=describer())
    assert project['codeFirst'] is True and project['source'] == CODE_FIRST
    assert project['locations'] == DECLARED_LOCATIONS and project['gameId'] == 'example-game'
    gold, god = (mod_store.control_key('fiction', 'field-kit', control) for control in ('gold', 'god-mode'))
    assert [row['id'] for row in project['controls']] == [gold, god]
    assert project['lines'] == {gold: 3, god: 4}
    # Locations in one place only.
    (source / 'locations.json').write_bytes(LOCATIONS.encode('utf-8'))
    with pytest.raises(OwnProjectError) as twice:
        _added(source, describe=describer())
    assert twice.value.code == 'LOCATIONS_TWICE'
    # A file without declarations stays the old way: controls.json is needed.
    (source / 'src/main.lua').write_text('return {}\n', encoding='utf-8')
    with pytest.raises(OwnProjectError) as plain:
        _added(source, describe=describer())
    assert plain.value.code == 'CONTROLS_UNAVAILABLE'


def _verified(source):
    """What the store hands over for an acknowledged Lua trainer in this folder."""
    return lambda *_: {'format': 'tweakloom-lua', 'folder': source, 'name': 'Field Kit', 'files': _files(source)}


def test_problems_travel_with_their_lines_to_the_tool_output(root, tmp_path, monkeypatch):
    source = _code_first_mod(tmp_path)
    reply = {'ok': False, 'problems': [{'line': 2, 'code': 'location_invalid', 'message': 'location rejected'}]}
    monkeypatch.setattr(own_target, '_describer', lambda _root: describer(reply))
    result = own_target.mod_snapshot(root, 'fiction', '20', 'field-kit', discover=_discover(tmp_path),
                                     runnable=_verified(source))
    assert result['project'] == {'ok': False, 'schemaVersion': 1, 'error': {'code': 'LUA_PROBLEMS', 'problems': [
        {'line': 2, 'code': 'location_invalid', 'message': 'location rejected'}]}}
    assert result['target'] == result['project'], 'no discovery while the Lua has problems'


def test_an_added_single_file_mod_declares_itself_and_is_hash_checked(tmp_path):
    folder = tmp_path / 'kit'
    folder.mkdir()
    (folder / 'mod.lua').write_bytes(CODE_FIRST.encode('utf-8'))
    files = [{'path': 'mod.lua', 'sha256': hashlib.sha256(CODE_FIRST.encode('utf-8')).hexdigest(), 'bytes': 1}]
    project = added_project(folder, 'fiction', 'kit', 'Field Kit', files, describe=describer())
    assert project['codeFirst'] and project['gameId'] == 'example-game'
    assert all(row['id'].startswith('mod:') and row['category'] == 'Field Kit' for row in project['controls'])
    with pytest.raises(OwnProjectError) as changed:
        added_project(folder, 'fiction', 'kit', 'Field Kit', [{**files[0], 'sha256': '0' * 64}], describe=describer())
    assert changed.value.code == 'MOD_CHANGED'
    # A single dropped file keeps its own name when it is the mod's only top-level Lua file.
    (folder / 'mod.lua').rename(folder / 'field-kit.lua')
    named = [{**files[0], 'path': 'field-kit.lua'}]
    assert added_project(folder, 'fiction', 'kit', 'Field Kit', named, describe=describer())['codeFirst']
    (folder / 'extra.lua').write_bytes(b'return {}\n')
    two = named + [{'path': 'extra.lua', 'sha256': hashlib.sha256(b'return {}\n').hexdigest(), 'bytes': 1}]
    with pytest.raises(OwnProjectError) as unclear:
        added_project(folder, 'fiction', 'kit', 'Field Kit', two, describe=describer())
    assert unclear.value.code == 'MANIFEST_INVALID', 'two Lua files and no manifest: which one runs is unclear'


def test_the_host_is_used_only_as_its_receipt_says(tmp_path):
    with pytest.raises(lua_describe.DescribeError) as missing:
        lua_describe.run_host(tmp_path)(CODE_FIRST)
    assert missing.value.code == 'HOST_MISSING'
    directory = tmp_path / 'app/native/own'
    directory.mkdir(parents=True)
    (directory / 'tweakloom-own-host.exe').write_bytes(b'fictional host')
    write_json(directory / 'receipt.json', {'schema': 1, 'filename': 'tweakloom-own-host.exe',
                                            'adapter': 'windows-owner-v1', 'sha256': '0' * 64})
    with pytest.raises(lua_describe.DescribeError) as altered:
        lua_describe.run_host(tmp_path)(CODE_FIRST)
    assert altered.value.code == 'HOST_INVALID'


REAL_HOST = os.environ.get('TWEAKLOOM_OWN_HOST_TEST_EXE')


@pytest.mark.skipif(not REAL_HOST, reason='set TWEAKLOOM_OWN_HOST_TEST_EXE to the built tweakloom-own-host')
def test_the_real_host_describes_an_added_lua_trainer(root, tmp_path):
    directory = root / 'app/native/own'
    directory.mkdir(parents=True)
    image = Path(REAL_HOST).read_bytes()
    (directory / 'tweakloom-own-host.exe').write_bytes(image)
    write_json(directory / 'receipt.json', {'schema': 1, 'filename': 'tweakloom-own-host.exe',
                                            'adapter': 'windows-owner-v1', 'sha256': hashlib.sha256(image).hexdigest()})
    source = _code_first_mod(tmp_path)
    discover = _discover(tmp_path)
    result = own_target.mod_snapshot(root, 'fiction', '20', 'field-kit', discover=discover,
                                     runnable=_verified(source))
    assert result['project']['ok'], result
    assert result['project']['codeFirst'] is True
    assert json.loads(result['project']['locations'])['builds']['555']['bindings']['god']['type'] == 'bool'
    assert not list((root / '.workbench/describe').iterdir()), 'the private host copy is removed'
    broken_source = _code_first_mod(tmp_path / 'broken')
    (broken_source / 'src/main.lua').write_bytes(CODE_FIRST.replace('min = 0, ', '').encode('utf-8'))
    broken = own_target.mod_snapshot(root, 'fiction', '20', 'field-kit', discover=discover,
                                     runnable=_verified(broken_source))
    assert broken['project']['error']['code'] == 'LUA_PROBLEMS'
    assert broken['project']['error']['problems'][0]['line'] == 3
    assert subprocess  # The host ran as a subprocess with no window.
