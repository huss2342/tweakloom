"""Execution planning uses fictional source files, never installed games."""
from __future__ import annotations

import hashlib
from contextlib import closing
import json
import math
import os
from pathlib import Path
import shutil
import sqlite3
import struct
import subprocess
import sys
from types import SimpleNamespace

import pytest

from trainerctl.mirror_browser import _control_key
from trainerctl.mirror_catalog import INDEX_SQL
from trainerctl.trainer_plan import build_plan
from trainerctl import trainer_plan


def pe_bytes(machine=0x8664, magic=0x20B):
    data = bytearray(512)
    data[:2] = b'MZ'
    struct.pack_into('<I', data, 0x3C, 0x80)
    data[0x80:0x84] = b'PE\0\0'
    struct.pack_into('<HHIIIHH', data, 0x84, machine, 1, 123456789, 0, 0, 240, 0x2002)
    struct.pack_into('<H', data, 0x98, magic)
    return bytes(data)


def write_json(path, value):
    path.parent.mkdir(parents=True, exist_ok=True)
    path.write_text(json.dumps(value), encoding='utf-8')


@pytest.fixture
def project(tmp_path):
    base = tmp_path / 'data/library/games/10/20'
    base.mkdir(parents=True)
    binary = pe_bytes()
    sha = hashlib.sha256(binary).hexdigest()
    (base / 'binaries').mkdir()
    (base / f'binaries/Trainer_30_{sha[:10]}.dll').write_bytes(binary)
    write_json(base / 'game.json', {
        'id': '20', 'titleId': '10', 'platformId': 'steam',
        'correlationIds': ['steam:123'], 'versionPath': 'Fiction_Data\\Managed\\Assembly.dll',
        'trainer': {'supportedVersions': [123456789], 'cheatCount': 2},
    })
    write_json(base / 'trainer.json', {
        'id': '30', 'gameId': '20', 'titleId': '10', 'loader': 'trainerlib',
        'loaderArgs': {'trainerId': '30', 'binaryHash': sha},
        'supportedVersions': [123456789], 'blueprint': {'cheats': [
            {'uuid': 'health-uuid', 'name': 'Health', 'category': 'player',
             'target': 'health', 'type': 'toggle', 'hotkeys': [[112]], 'flags': 1},
            {'name': 'Speed', 'category': 'player', 'target': 'speed', 'type': 'value',
             'hotkeys': [], 'defaultValue': 1.5},
        ]},
    })
    index = tmp_path / '.workbench/mirror-catalog/index.sqlite3'
    index.parent.mkdir(parents=True)
    with closing(sqlite3.connect(index)) as db, db:
        db.executescript(INDEX_SQL)
        db.execute("INSERT INTO meta VALUES ('schema_version','3')")
        db.execute("INSERT INTO titles (stable_id,source_title_id,name,slug,genre_ids,gap,source_path)"
                   " VALUES ('fiction','10','Fiction','fiction','[]','saved','titles/10')")
        db.execute("INSERT INTO variants (source_game_id,source_title_id,stable_id,platform,version_path,"
                   "supported_count,cheat_count,source_path) VALUES ('20','10','fiction','steam',?,1,2,?)",
                   ('Fiction_Data\\Managed\\Assembly.dll', 'games/10/20'))
        db.execute("INSERT INTO trainers (source_trainer_id,source_game_id,source_title_id,stable_id,"
                   "loader,binary_sha,supported_count,cheat_count,has_binaries,gap,source_path)"
                   " VALUES ('30','20','10','fiction','trainerlib',?,1,2,1,'saved','games/10/20')", (sha,))
        db.executemany("INSERT INTO cheats (id,source_trainer_id,stable_id,uuid,name,category,type,target,hotkeys)"
                       " VALUES (?,'30','fiction',?,?,?,?,?,?)", [
                           (8, 'health-uuid', 'Health', 'player', 'toggle', 'health', '[[112]]'),
                           (9, '', 'Speed', 'player', 'value', 'speed', '[]'),
                       ])
        # Same title, different store: must never inherit Steam's trainer.
        db.execute("INSERT INTO variants (source_game_id,source_title_id,stable_id,platform,source_path)"
                   " VALUES ('21','10','fiction','epic','games/10/21')")
    return tmp_path


def source(project, name='trainer.json'):
    return project / 'data/library/games/10/20' / name


def change_source(project, change, name='trainer.json'):
    path = source(project, name)
    record = json.loads(path.read_text())
    change(record)
    write_json(path, record)


def sql(project, statement, params=()):
    with closing(sqlite3.connect(project / '.workbench/mirror-catalog/index.sqlite3')) as db, db:
        db.execute(statement, params)


def expect_error(project, code, title='fiction', variant='20'):
    result = build_plan(project, title, variant)
    assert result['ok'] is False
    assert result['error']['code'] == code
    assert set(result) == {'ok', 'schemaVersion', 'error'}
    assert str(project) not in json.dumps(result)
    return result


def test_game_launch_plan_does_not_require_a_trainer_binary_or_version(project):
    shutil.rmtree(project / 'data/library/games/10/20/binaries')
    source(project, 'trainer.json').unlink()
    sql(project, 'DELETE FROM trainers')
    change_source(project, lambda game: [game.pop(key) for key in ('versionPath', 'trainer')], 'game.json')
    result = trainer_plan.build_game_launch_plan(project, 'fiction', '20')
    assert result == {'ok': True, 'schemaVersion': 1, 'titleId': 'fiction', 'variantId': '20',
                      'platform': 'steam', 'appIds': ['123']}


@pytest.mark.parametrize('correlations', [['steam:0'], ['steam:01'], ['steam:4294967296'],
    ['steam:123/anything'], ['steam:123 --args'], ['steam:123', 'steam:123'], [], None])
def test_game_launch_plan_refuses_invalid_store_identity(project, correlations):
    change_source(project, lambda game: game.update(correlationIds=correlations), 'game.json')
    result = trainer_plan.build_game_launch_plan(project, 'fiction', '20')
    assert result['error']['code'] == 'GAME_METADATA_INVALID'
    assert str(project) not in json.dumps(result)


def test_game_launch_plan_binds_selected_title_variant_and_platform(project):
    assert trainer_plan.build_game_launch_plan(project, 'other', '20')['error']['code'] == 'TITLE_NOT_FOUND'
    assert trainer_plan.build_game_launch_plan(project, 'fiction', '999')['error']['code'] == 'VARIANT_NOT_FOUND'
    change_source(project, lambda game: game.update(platformId='epic'), 'game.json')
    assert trainer_plan.build_game_launch_plan(project, 'fiction', '20')['error']['code'] == 'SOURCE_INDEX_MISMATCH'
    sql(project, "UPDATE variants SET platform='epic'")
    assert trainer_plan.build_game_launch_plan(project, 'fiction', '20')['error']['code'] == 'PLATFORM_UNSUPPORTED'


def test_plan_is_deterministic_canonical_and_portable(project, tmp_path):
    result = build_plan(project, 'fiction', '20')
    assert result['ok'], result
    assert result == build_plan(project, 'fiction', '20')
    assert result['platform'] == 'steam'
    assert result['correlationIds'] == ['steam:123']
    assert result['execution'] is False and result['releaseEligible'] is False
    assert result['binary']['architecture'] == 'x64'
    assert result['binary']['path'].startswith('data/library/games/10/20/binaries/')
    assert result['initialVars'] == ['health', 'speed']
    assert result['controls'][0]['id'] == _control_key('ref', '20', 'health-uuid')
    assert result['controls'][1]['id'] == _control_key('ref', '20', ['speed', 'value', 'player', 'Speed'])
    assert result['controls'][0]['hasDefaultValue'] is False
    assert result['controls'][0]['defaultValue'] is None
    assert result['controls'][1]['defaultValue'] == 1.5
    assert result['version'] == {
        'algorithm': 'pe-coff-timestamp', 'gameVersion': None, 'fallbackGameVersion': 0,
        'verified': False, 'supportedVersions': [123456789], 'compatibility': 'unverified',
    }
    assert str(project) not in json.dumps(result)
    relocated = tmp_path / 'moved'  # Move contents to another ordinary root.
    relocated.mkdir()
    for entry in ('data', '.workbench'):
        shutil.copytree(project / entry, relocated / entry)
    assert result == build_plan(relocated, 'fiction', '20')


def test_store_selection_and_missing_title(project):
    expect_error(project, 'TRAINER_UNAVAILABLE', variant='21')
    expect_error(project, 'VARIANT_NOT_FOUND', variant='22')
    expect_error(project, 'TITLE_NOT_FOUND', title='other')
    expect_error(project, 'INVALID_ID', variant='../20')
    expect_error(project, 'INVALID_ID', title='own:fiction:control')


@pytest.mark.parametrize('name,key,value', [
    ('trainer.json', 'id', '31'), ('trainer.json', 'gameId', '21'),
    ('trainer.json', 'titleId', '11'), ('game.json', 'id', '21'),
    ('game.json', 'titleId', '11'),
])
def test_metadata_id_mismatch(project, name, key, value):
    change_source(project, lambda obj: obj.update({key: value}), name)
    expect_error(project, 'SOURCE_ID_MISMATCH')


def test_loader_trainer_id_mismatch(project):
    change_source(project, lambda obj: obj['loaderArgs'].update(trainerId='31'))
    expect_error(project, 'SOURCE_ID_MISMATCH')


@pytest.mark.parametrize('statement', [
    "UPDATE trainers SET binary_sha='" + '0' * 64 + "'",
    "UPDATE cheats SET target='fake' WHERE uuid='health-uuid'",
    "UPDATE variants SET platform='epic' WHERE source_game_id='20'",
    "UPDATE variants SET version_path='other.exe' WHERE source_game_id='20'",
])
def test_changed_index_source_binding(project, statement):
    sql(project, statement)
    expect_error(project, 'SOURCE_INDEX_MISMATCH')


def test_source_changed_after_index(project):
    change_source(project, lambda obj: obj['blueprint']['cheats'][0].update(target='changed'))
    expect_error(project, 'SOURCE_INDEX_MISMATCH')


@pytest.mark.parametrize('path', ['../outside', '/outside', 'C:/outside', 'C:relative',
                                   'games/10/../20', 'games\\10\\20', '//server/share',
                                   'games/10/20:stream', 'games/10/20.'])
def test_index_paths_are_never_authority(project, path):
    sql(project, 'UPDATE trainers SET source_path=?', (path,))
    expect_error(project, 'UNSAFE_PATH')


@pytest.mark.parametrize('path', ['../outside.dll', 'C:\\outside.dll', 'C:relative.dll',
                                   '\\\\host\\share\\a.dll', 'data/CON.dll', 'a.dll:stream',
                                   'a/./b.dll', 'a./b.dll'])
def test_unsafe_version_path(project, path):
    change_source(project, lambda obj: obj.update(versionPath=path), 'game.json')
    expect_error(project, 'UNSAFE_PATH')


def test_missing_binary_and_quarantine(project):
    binary = next(source(project).parent.joinpath('binaries').iterdir())
    raw = binary.read_bytes()
    binary.unlink()
    expect_error(project, 'BINARY_MISSING')
    binary.with_suffix('.dll.quarantine').write_bytes(raw)
    expect_error(project, 'BINARY_QUARANTINED')


def test_quarantine_marker_blocks_present_binary(project):
    binary = next(source(project).parent.joinpath('binaries').iterdir())
    binary.with_suffix('.dll.quarantine').write_text('quarantined')
    expect_error(project, 'BINARY_QUARANTINED')


def test_hash_mismatch(project):
    binary = next(source(project).parent.joinpath('binaries').iterdir())
    binary.write_bytes(pe_bytes() + b'changed')
    expect_error(project, 'BINARY_HASH_MISMATCH')


@pytest.mark.parametrize('machine,magic', [(0xAA64, 0x20B), (0x14C, 0x20B), (0x8664, 0x10B)])
def test_unsupported_or_inconsistent_architecture(project, machine, magic):
    replace_binary(project, pe_bytes(machine, magic))
    expect_error(project, 'BINARY_ARCHITECTURE')


def replace_binary(project, raw):
    old = next(source(project).parent.joinpath('binaries').iterdir())
    old.unlink()
    sha = hashlib.sha256(raw).hexdigest()
    old.with_name(f'Trainer_30_{sha[:10]}.dll').write_bytes(raw)
    change_source(project, lambda obj: obj['loaderArgs'].update(binaryHash=sha))
    sql(project, 'UPDATE trainers SET binary_sha=?', (sha,))


def test_x86_supported_and_non_pe_rejected(project):
    replace_binary(project, pe_bytes(0x14C, 0x10B))
    assert build_plan(project, 'fiction', '20')['binary']['architecture'] == 'x86'
    replace_binary(project, b'not a DLL')
    expect_error(project, 'BINARY_INVALID_PE')


@pytest.mark.parametrize('target', ['binary', 'metadata', 'index'])
def test_hardlinks_rejected(project, target):
    path = {'binary': next(source(project).parent.joinpath('binaries').iterdir()),
            'metadata': source(project),
            'index': project / '.workbench/mirror-catalog/index.sqlite3'}[target]
    os.link(path, project / 'linked-file')
    expect_error(project, 'UNSAFE_PATH')


@pytest.mark.parametrize('target', ['binary', 'metadata', 'directory', 'index'])
def test_symlinks_rejected(project, target):
    path = {'binary': next(source(project).parent.joinpath('binaries').iterdir()),
            'metadata': source(project), 'directory': source(project).parent / 'binaries',
            'index': project / '.workbench/mirror-catalog/index.sqlite3'}[target]
    saved = project / ('saved-dir' if path.is_dir() else 'saved-file')
    directory = path.is_dir()
    path.rename(saved)
    try:
        path.symlink_to(saved, target_is_directory=directory)
    except OSError as error:
        pytest.skip(f'Symlink creation unavailable: {error}')
    expect_error(project, 'UNSAFE_PATH')


def test_owner_controls_never_become_native_targets(project):
    sql(project, "INSERT INTO mods (stable_id,mod_id,implementation,category,name,status)"
                 " VALUES ('fiction','owner-health','tweakloom','player','Owner Health','saved')")
    assert len(build_plan(project, 'fiction', '20')['controls']) == 2
    sql(project, "DELETE FROM cheats")
    change_source(project, lambda obj: obj['blueprint'].update(cheats=[]))
    sql(project, "UPDATE trainers SET cheat_count=0")
    expect_error(project, 'CONTROLS_UNAVAILABLE')


@pytest.mark.skipif(os.name != 'nt', reason='Windows junction protection')
def test_windows_junction_rejected_without_symlink_privilege(project):
    import _winapi
    binaries = source(project).parent / 'binaries'
    saved = project / 'saved-binaries'
    binaries.rename(saved)
    _winapi.CreateJunction(str(saved), str(binaries))
    expect_error(project, 'UNSAFE_PATH')


def test_sql_row_ids_do_not_change_control_ids(project):
    before = build_plan(project, 'fiction', '20')
    sql(project, 'UPDATE cheats SET id=id+10000')
    assert before == build_plan(project, 'fiction', '20')


@pytest.mark.parametrize('target', ['binary', 'metadata', 'index'])
def test_reparse_file_rejected_without_symlink_privilege(project, monkeypatch, target):
    path = {'binary': next(source(project).parent.joinpath('binaries').iterdir()),
            'metadata': source(project),
            'index': project / '.workbench/mirror-catalog/index.sqlite3'}[target]
    original = Path.lstat

    def reparse(self, *args, **kwargs):
        info = original(self, *args, **kwargs)
        if self == path:
            return SimpleNamespace(st_mode=info.st_mode, st_file_attributes=0x400)
        return info

    monkeypatch.setattr(Path, 'lstat', reparse)
    expect_error(project, 'UNSAFE_PATH')


@pytest.mark.parametrize('change,code', [
    (lambda obj: obj.update(loader='other'), 'LOADER_UNSUPPORTED'),
    (lambda obj: obj['loaderArgs'].update(binaryHash=None), 'HASH_UNAVAILABLE'),
    (lambda obj: obj.update(brokenCheatUuids=['health-uuid']), 'TRAINER_BROKEN'),
    (lambda obj: obj.update(status='quarantined'), 'BINARY_QUARANTINED'),
    (lambda obj: obj.update(supportedVersions=['123456789']), 'GAME_METADATA_INVALID'),
    (lambda obj: obj['blueprint']['cheats'][0].update(defaultValue=10**400), 'CONTROLS_INVALID'),
    (lambda obj: obj['blueprint']['cheats'][0].update(target='a' * 32), 'CONTROLS_INVALID'),
    (lambda obj: obj['blueprint']['cheats'][1].update(target='health'), 'CONTROLS_INVALID'),
    (lambda obj: obj['blueprint']['cheats'][1].update(uuid='health-uuid'), 'CONTROLS_INVALID'),
    (lambda obj: obj['blueprint']['cheats'][0].update(hotkeys=0), 'CONTROLS_INVALID'),
    (lambda obj: obj['blueprint']['cheats'][0].update(uuid=0), 'CONTROLS_INVALID'),
])
def test_malformed_native_metadata_has_fixed_error(project, change, code):
    change_source(project, change)
    expect_error(project, code)


@pytest.mark.parametrize('change', [
    lambda obj: obj.update(correlationIds=[]),
    lambda obj: obj.update(correlationIds=['epic:123']),
    lambda obj: obj.update(correlationIds=['steam:../123']),
    lambda obj: obj.update(platformId='Steam'),
    lambda obj: obj.update(trainer={'supportedVersions': [True]}),
])
def test_malformed_game_metadata(project, change):
    change_source(project, change, 'game.json')
    expect_error(project, 'GAME_METADATA_INVALID')


@pytest.mark.parametrize('raw', ['{"id":"30","id":"31"}', '{', 'null', '{"x":NaN}'])
def test_invalid_json_fixed_error(project, raw):
    source(project).write_text(raw)
    expect_error(project, 'SOURCE_INVALID')


def test_explicit_bounds_and_unavailable_inputs(project, monkeypatch):
    import trainerctl.trainer_plan as planner
    monkeypatch.setattr(planner, 'MAX_BINARY_BYTES', 32)
    expect_error(project, 'BINARY_UNAVAILABLE')
    monkeypatch.setattr(planner, 'MAX_INDEX_BYTES', 32)
    expect_error(project, 'INDEX_INVALID')
    monkeypatch.setattr(planner, 'MAX_INDEX_BYTES', 128 * 1024 * 1024)
    monkeypatch.setattr(planner, 'MAX_METADATA_BYTES', 32)
    expect_error(project, 'SOURCE_UNAVAILABLE')


def test_incompatible_or_damaged_index(project):
    sql(project, "UPDATE meta SET value='2'")
    expect_error(project, 'INDEX_SCHEMA')
    index = project / '.workbench/mirror-catalog/index.sqlite3'
    index.write_bytes(b'bad database')
    expect_error(project, 'INDEX_INVALID')
    index.unlink()
    expect_error(project, 'INDEX_UNAVAILABLE')


def test_index_sidecar_never_ignored(project):
    (project / '.workbench/mirror-catalog/index.sqlite3-wal').write_bytes(b'pending WAL')
    expect_error(project, 'INDEX_INVALID')


def test_broken_index_schema_has_fixed_error(project):
    sql(project, 'ALTER TABLE cheats RENAME COLUMN hotkeys TO missing_hotkeys')
    expect_error(project, 'INDEX_INVALID')


def test_index_views_are_not_native_metadata(project):
    sql(project, 'DROP TABLE cheats')
    sql(project, "CREATE VIEW cheats AS SELECT '30' AS source_trainer_id")
    expect_error(project, 'INDEX_INVALID')


@pytest.mark.parametrize('relocated_tool', [False, True])
def test_cli_from_other_working_directory(project, tmp_path, relocated_tool):
    tool = Path(__file__).resolve().parents[1] / 'tools/trainer_plan.py'
    root_args = ['--root', str(project)]
    if relocated_tool:
        # Move code and fictional data together. Tool must derive its new root,
        # without a sibling mirror, site packages, or the current directory.
        package = Path(__file__).resolve().parents[1] / 'src/trainerctl'
        shutil.copytree(package, project / 'src/trainerctl', ignore=shutil.ignore_patterns('__pycache__'))
        (project / 'tools').mkdir()
        shutil.copyfile(tool, project / 'tools/trainer_plan.py')
        tool = project / 'tools/trainer_plan.py'
        root_args = []
    outcome = subprocess.run([sys.executable, '-I', '-S', str(tool), *root_args,
                              '--title', 'fiction', '--variant', '20'],
                             cwd=tmp_path.parent, capture_output=True, text=True, timeout=15)
    assert outcome.returncode == 0, outcome.stderr
    assert json.loads(outcome.stdout) == build_plan(project, 'fiction', '20')
    assert outcome.stderr == ''
    outcome = subprocess.run([sys.executable, '-I', str(tool), '--root', str(project),
                              '--title', 'fiction', '--variant', '../escape'],
                             cwd=tmp_path, capture_output=True, text=True, timeout=15)
    assert outcome.returncode == 2
    assert json.loads(outcome.stdout)['error']['code'] == 'INVALID_ID'


def test_index_read_only_and_no_sidecar_creation(project):
    index = project / '.workbench/mirror-catalog/index.sqlite3'
    before = index.read_bytes()
    assert build_plan(project, 'fiction', '20')['ok']
    assert index.read_bytes() == before
    assert sorted(p.name for p in index.parent.iterdir()) == ['index.sqlite3']


@pytest.mark.parametrize('config', [None, {}, {'activate': None}, {'activate': {}}])
def test_hosting_defaults_game_and_does_not_use_blueprint_feature_flags(project, config):
    change_source(project, lambda obj: obj['blueprint'].update(flags=16, config=config))
    result = build_plan(project, 'fiction', '20')
    assert result['ok'], result
    assert result['hosting'] == {'mode': 'game', 'activationFlags': 0}
    assert result['execution'] is False


@pytest.mark.parametrize('flags,mode', [(0, 'game'), (1, 'game'), (2, 'game'), (3, 'game'),
                                       (16, 'external'), (17, 'external'), (18, 'external'), (19, 'external')])
def test_hosting_uses_only_canonical_activation_flags(project, flags, mode):
    change_source(project, lambda obj: obj['blueprint'].update(config={'activate': {'flags': flags}}))
    result = build_plan(project, 'fiction', '20')
    assert result['ok'], result
    assert result['hosting'] == {'mode': mode, 'activationFlags': flags}
    assert result['execution'] is False


@pytest.mark.parametrize('flags', [4, 8, 12, 20, 24, 31, 32, 0xFFFFFFFF])
def test_unsupported_activation_flags_are_never_silently_ignored(project, flags):
    change_source(project, lambda obj: obj['blueprint'].update(config={'activate': {'flags': flags}}))
    expect_error(project, 'ACTIVATION_FLAGS_UNSUPPORTED')


@pytest.mark.parametrize('config', [False, [], 'invalid', {'activate': False}, {'activate': []},
    {'activate': {'flags': None}}, {'activate': {'flags': True}}, {'activate': {'flags': '16'}},
    {'activate': {'flags': 16.0}}, {'activate': {'flags': -1}}, {'activate': {'flags': 0x100000000}},
    {'activate': {'flags': {}}}])
def test_malformed_activation_flags_have_fixed_error(project, config):
    change_source(project, lambda obj: obj['blueprint'].update(config=config))
    expect_error(project, 'ACTIVATION_FLAGS_INVALID')


def test_numeric_limits_project_from_canonical_args_without_invented_defaults(project):
    change_source(project, lambda obj: obj['blueprint']['cheats'][1].update(
        args={'min': 0.5, 'max': 10, 'step': 0.25}, min=999, max=1000))
    result = build_plan(project, 'fiction', '20')
    assert result['ok'], result
    speed = result['controls'][1]
    assert (speed['min'], speed['max'], speed['step']) == (0.5, 10, 0.25)
    assert speed['defaultValue'] == 1.5
    assert not any(key in result['controls'][0] for key in ('min', 'max', 'step'))


@pytest.mark.parametrize('args', [{'min': 0}, {'max': 3.5}, {'step': 0.5}, {'min': 1, 'max': 1}, {}])
def test_numeric_limits_optional_fields_remain_optional(project, args):
    change_source(project, lambda obj: obj['blueprint']['cheats'][1].update(args=args))
    result = build_plan(project, 'fiction', '20')
    assert result['ok'], result
    control = result['controls'][1]
    assert {key: control[key] for key in ('min', 'max', 'step') if key in control} == args


@pytest.mark.parametrize('args', [False, [], {'min': None}, {'max': True}, {'step': '1'},
    {'min': 10, 'max': 1}, {'step': 0}, {'step': -0.5}, {'min': 10**400},
    {'max': float('inf')}, {'step': float('nan')}])
def test_invalid_canonical_numeric_constraints_fail_closed(project, args):
    change_source(project, lambda obj: obj['blueprint']['cheats'][1].update(args=args))
    # Nonfinite JSON tokens are rejected by the metadata decoder first.
    expect_error(project, 'SOURCE_INVALID' if isinstance(args, dict) and any(
        type(v) is float and not math.isfinite(v) for v in args.values()) else 'CONTROLS_INVALID')
