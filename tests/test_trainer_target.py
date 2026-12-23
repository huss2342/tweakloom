"""Selected target discovery: fictional Steam/PE files and owned process queries."""
from __future__ import annotations

from dataclasses import replace
from contextlib import contextmanager
import json
import os
from pathlib import Path
import struct
import subprocess
import sys
from types import SimpleNamespace

import pytest

from trainerctl import trainer_target as target


STAMP = 123456789
# Hang guard only (never a behavior budget): process spawn alone exceeded 5-10 s
# on a saturated shared machine on 2026-11-30.
SUBPROCESS_HANG_GUARD = 120


def pe(machine=0x8664, magic=0x20B, stamp=STAMP, dll=False):
    data = bytearray(512)
    data[:2] = b'MZ'
    struct.pack_into('<I', data, 0x3C, 0x80)
    data[0x80:0x84] = b'PE\0\0'
    struct.pack_into('<HHIIIHH', data, 0x84, machine, 1, stamp, 0, 0,
                     240 if magic == 0x20B else 224, 0x2002 if dll else 0x2)
    struct.pack_into('<H', data, 0x98, magic)
    return bytes(data)


def quote(text):
    return '"' + str(text).replace('\\', '\\\\').replace('"', '\\"') + '"'


def library(path):
    (path / 'steamapps/common').mkdir(parents=True)
    return path


def install(root, app='123', name='Fiction'):
    manifest = root / 'steamapps' / f'appmanifest_{app}.acf'
    manifest.write_text('"AppState" { "appid" ' + quote(app) + ' "installdir" ' + quote(name) + ' }')
    game = root / 'steamapps/common' / name
    game.mkdir(exist_ok=True)
    return manifest, game


@pytest.fixture
def fixture(tmp_path):
    steam = library(tmp_path / 'Fictional Steam')
    manifest, game = install(steam)
    exe = game / 'Game.exe'
    exe.write_bytes(pe())
    version = game / 'Game_Data/Managed/Assembly.dll'
    version.parent.mkdir(parents=True)
    version.write_bytes(pe(dll=True))
    plan = {'ok': True, 'schemaVersion': 1, 'titleId': 'fiction', 'variantId': '20',
            'loader': 'trainerlib', 'platform': 'steam', 'correlationIds': ['steam:123'],
            'versionPath': 'Game_Data/Managed/Assembly.dll',
            'version': {'algorithm': 'pe-coff-timestamp', 'supportedVersions': [STAMP],
                        'fallbackGameVersion': 0}}
    process = target.ProcessIdentity(1234, '133000000000000001', str(exe))
    return {'steam': steam, 'manifest': manifest, 'game': game, 'exe': exe,
            'version': version, 'plan': plan, 'process': process}


def discover(f, processes=None, roots=None):
    return target.discover_target(f['plan'], steam_roots=roots if roots is not None else [f['steam']],
        process_provider=lambda: iter(processes if processes is not None else [f['process']]))


def error(result, code):
    assert result['ok'] is False, result
    assert result['error']['code'] == code, result
    assert set(result) == {'ok', 'schemaVersion', 'error'}
    assert set(result['error']) == {'code', 'message'}
    assert '\\' not in result['error']['message'] and '/' not in result['error']['message']


def test_selected_install_and_process_return_private_identity_snapshot(fixture):
    result = discover(fixture)
    assert result == {'ok': True, 'schemaVersion': 1, 'titleId': 'fiction', 'variantId': '20',
        'platform': 'steam', 'appId': '123', 'processId': 1234,
        'creationTime': '133000000000000001', 'executable': str(fixture['exe']),
        'installRoot': str(fixture['game']), 'architecture': 'x64', 'gameVersion': STAMP,
        'supportedVersion': True, 'identity': 'snapshot', 'requiresRevalidation': True}
    assert json.loads(json.dumps(result)) == result


def test_only_selected_manifest_and_selected_game_directories_are_inspected(fixture, monkeypatch):
    (fixture['steam'] / 'steamapps/appmanifest_999.acf').write_bytes(b'bad unselected metadata')
    original_scandir = os.scandir
    visited = []
    def selected_scandir(path):
        candidate = Path(path)
        assert candidate.is_relative_to(fixture['game']), 'Other-game or Steam directory enumeration is forbidden'
        visited.append(candidate)
        return original_scandir(path)
    def forbidden(*args, **kwargs):
        raise AssertionError('Unbounded glob discovery is forbidden')
    monkeypatch.setattr(os, 'scandir', selected_scandir)
    monkeypatch.setattr(Path, 'glob', forbidden)
    monkeypatch.setattr(Path, 'rglob', forbidden)
    assert discover(fixture)['ok']
    assert fixture['game'] in visited


@pytest.mark.parametrize('legacy', [True, False])
def test_direct_library_refs_are_followed_once_without_recursive_crawl(fixture, tmp_path, legacy):
    first = library(tmp_path / 'Steam Root')
    ref = quote(fixture['steam'])
    (first / 'steamapps/libraryfolders.vdf').write_text('"libraryfolders" { "0" { "path" '
        + quote(first) + ' } "1" ' + (ref if legacy else '{ "path" ' + ref + ' }') + ' }')
    # Poison indirect metadata: only the default root's direct refs may be read.
    (fixture['steam'] / 'steamapps/libraryfolders.vdf').write_text('invalid {')
    assert discover(fixture, roots=[first])['ok']


def test_duplicate_default_root_hints_are_deduplicated_but_duplicate_installs_reject(fixture, tmp_path):
    assert discover(fixture, roots=[fixture['steam'], fixture['steam']])['ok']
    second = library(tmp_path / 'second')
    install(second)
    error(discover(fixture, roots=[fixture['steam'], second]), 'INSTALL_AMBIGUOUS')


@pytest.mark.parametrize('text', ['"AppState" {', '\x00', '"AppState" { "appid" "123" "APPID" "123" }',
    '"AppState" { "appid" "456" "installdir" "Fiction" }'])
def test_invalid_selected_manifest_rejects(fixture, text):
    fixture['manifest'].write_text(text)
    error(discover(fixture), 'STEAM_METADATA_INVALID')


@pytest.mark.parametrize('name', ['../outside', '..\\outside', 'C:\\outside', 'Fiction/other', 'NUL',
    'Fiction:ads', 'Fiction.', 'Fiction ', '.', '', 'CON.txt'])
def test_unsafe_install_component_rejects_without_access_outside_steam(fixture, name):
    fixture['manifest'].write_text('"AppState" { "appid" "123" "installdir" ' + quote(name) + ' }')
    error(discover(fixture), 'UNSAFE_PATH')


@pytest.mark.parametrize('text', ['"libraryfolders" {', '"libraryfolders" { "1" { "path" "../escape" } }'])
def test_damaged_or_unsafe_library_metadata_rejects(fixture, text):
    (fixture['steam'] / 'steamapps/libraryfolders.vdf').write_text(text)
    assert discover(fixture)['ok'] is False


def test_duplicate_library_path_refs_reject(fixture):
    path = quote(fixture['steam'])
    (fixture['steam'] / 'steamapps/libraryfolders.vdf').write_text(
        '"libraryfolders" { "0" { "path" ' + path + ' } "1" { "path" ' + path + ' } }')
    error(discover(fixture), 'STEAM_METADATA_INVALID')


def test_metadata_and_root_budgets_fail_explicitly_instead_of_truncating(fixture, monkeypatch):
    monkeypatch.setattr(target, 'MAX_METADATA_BYTES', 16)
    error(discover(fixture), 'STEAM_METADATA_INVALID')
    monkeypatch.setattr(target, 'MAX_METADATA_BYTES', 1024 * 1024)
    monkeypatch.setattr(target, 'MAX_ROOTS', 1)
    error(discover(fixture, roots=iter([fixture['steam'], fixture['steam']])), 'DISCOVERY_INCOMPLETE')


def test_missing_roots_install_and_process_have_distinct_actionable_errors(fixture, tmp_path):
    error(discover(fixture, roots=[]), 'STEAM_UNAVAILABLE')
    error(discover(fixture, roots=[tmp_path / 'absent']), 'STEAM_UNAVAILABLE')
    fixture['manifest'].unlink()
    error(discover(fixture), 'GAME_NOT_INSTALLED')
    fixture['manifest'], _ = install(fixture['steam'])
    error(discover(fixture, processes=[]), 'GAME_NOT_RUNNING')


def test_only_live_exact_descendants_are_candidates_helpers_are_excluded(fixture):
    p = fixture['process']
    others = [replace(p, process_id=5, executable=str(fixture['game'].with_name('FictionElse') / 'Game.exe')),
              replace(p, process_id=6, running=False),
              replace(p, process_id=7, executable=str(fixture['game'] / 'UnityCrashHandler64.exe')),
              replace(p, process_id=8, executable=str(fixture['game'] / 'helper.exe')),
              replace(p, process_id=9, executable=str(fixture['game'] / 'services/Service.exe'))]
    assert discover(fixture, processes=[*others, p])['processId'] == 1234
    error(discover(fixture, processes=others), 'GAME_NOT_RUNNING')


def test_ambiguous_processes_never_pick_larger_pid_or_matching_version(fixture):
    p = fixture['process']
    error(discover(fixture, processes=[p, replace(p, process_id=80000)]), 'PROCESS_AMBIGUOUS')


@pytest.mark.parametrize('change', [{'process_id': True}, {'process_id': 0}, {'creation_time': '0'},
    {'creation_time': '-1'}, {'creation_time': '18446744073709551616'}, {'creation_time': '1.5'},
    {'executable': 'relative/Game.exe'}, {'running': 1}])
def test_untrustworthy_provider_records_fail_incomplete(fixture, change):
    error(discover(fixture, processes=[replace(fixture['process'], **change)]), 'PROCESS_ENUMERATION_INCOMPLETE')


def test_process_enumeration_failure_duplicate_pid_and_bounds_cannot_be_hidden_by_a_match(fixture, monkeypatch):
    p = fixture['process']
    error(discover(fixture, processes=[p, p]), 'PROCESS_ENUMERATION_INCOMPLETE')
    monkeypatch.setattr(target, 'MAX_PROCESSES', 1)
    error(discover(fixture, processes=[p, replace(p, process_id=8)]), 'PROCESS_ENUMERATION_INCOMPLETE')
    def broken():
        yield p
        raise OSError('private process details')
    result = target.discover_target(fixture['plan'], steam_roots=[fixture['steam']], process_provider=broken)
    error(result, 'PROCESS_ENUMERATION_INCOMPLETE')
    assert 'private' not in json.dumps(result)


@pytest.mark.parametrize('path', ['../outside.dll', '/absolute.dll', 'C:\\outside.dll', 'a//b.dll',
    'a/../b.dll', 'a:b.dll', 'CON.dll', 'file.dll ', ''])
def test_unsafe_declared_version_paths_never_fall_back(fixture, path):
    fixture['plan']['versionPath'] = path
    error(discover(fixture), 'UNSAFE_PATH')


def test_declared_version_is_exact_not_executable_timestamp_fallback(fixture):
    fixture['exe'].write_bytes(pe(stamp=777))
    assert discover(fixture)['gameVersion'] == STAMP
    fixture['version'].unlink()
    error(discover(fixture), 'GAME_VERSION_UNAVAILABLE')


@pytest.mark.parametrize('absent', ['missing', None])
def test_executable_version_fallback_only_when_source_path_absent(fixture, absent):
    if absent == 'missing':
        del fixture['plan']['versionPath']
    else:
        fixture['plan']['versionPath'] = None
    assert discover(fixture)['gameVersion'] == STAMP


@pytest.mark.parametrize('stamp', [0, 0xFFFFFFFF, STAMP + 1])
def test_unknown_or_unsupported_versions_reject_without_fallback_zero(fixture, stamp):
    fixture['version'].write_bytes(pe(stamp=stamp, dll=True))
    fixture['plan']['version']['fallbackGameVersion'] = STAMP
    error(discover(fixture), 'GAME_VERSION_UNAVAILABLE' if stamp in (0, 0xFFFFFFFF) else 'GAME_VERSION_UNSUPPORTED')


@pytest.mark.parametrize('machine,magic,arch', [(0x8664, 0x20B, 'x64'), (0x14C, 0x10B, 'x86')])
def test_executable_architecture_comes_from_headers(fixture, machine, magic, arch):
    fixture['exe'].write_bytes(pe(machine, magic))
    assert discover(fixture)['architecture'] == arch


@pytest.mark.parametrize('raw', [b'', b'MZ', b'not a PE', pe(dll=True), pe(machine=0xAA64), pe(magic=0x10B)])
def test_invalid_or_unsupported_executable_rejects(fixture, raw):
    fixture['exe'].write_bytes(raw)
    assert discover(fixture)['ok'] is False


def test_pe_header_offset_limit_and_declared_non_pe_algorithm_reject(fixture):
    raw = bytearray(pe()); struct.pack_into('<I', raw, 0x3C, 0xFFFFFFF0)
    fixture['exe'].write_bytes(raw)
    error(discover(fixture), 'GAME_EXECUTABLE_INVALID')
    fixture['plan']['version']['algorithm'] = 'unknown'
    error(discover(fixture), 'GAME_VERSION_UNAVAILABLE')


def test_selected_metadata_changed_during_process_provider_is_rejected(fixture):
    def changed():
        before = fixture['manifest'].stat()
        fixture['manifest'].write_text(fixture['manifest'].read_text() + ' // changed')
        os.utime(fixture['manifest'], ns=(before.st_atime_ns, before.st_mtime_ns))
        yield fixture['process']
    result = target.discover_target(fixture['plan'], steam_roots=[fixture['steam']], process_provider=changed)
    error(result, 'INPUT_CHANGED')


def link_directory(link, destination):
    if os.name == 'nt':
        subprocess.run(['cmd', '/c', 'mklink', '/J', str(link), str(destination)],
                       check=True, capture_output=True, timeout=SUBPROCESS_HANG_GUARD)
    else:
        link.symlink_to(destination, target_is_directory=True)


@pytest.mark.parametrize('part', ['root', 'steamapps', 'common', 'game', 'executable-parent', 'version-parent'])
def test_junctions_reject_at_every_selected_boundary(fixture, tmp_path, part):
    if part == 'root':
        linked = tmp_path / 'linked'
        link_directory(linked, fixture['steam'])
        error(discover(fixture, roots=[linked]), 'UNSAFE_PATH')
        return
    chosen = {'steamapps': fixture['steam'] / 'steamapps', 'common': fixture['steam'] / 'steamapps/common',
              'game': fixture['game'], 'version-parent': fixture['version'].parent}.get(part)
    if part == 'executable-parent':
        link_directory(fixture['game'] / 'linked', fixture['game'])
        p = replace(fixture['process'], executable=str(fixture['game'] / 'linked/Game.exe'))
        error(discover(fixture, processes=[p]), 'UNSAFE_PATH')
        return
    moved = chosen.with_name(chosen.name + '-real')
    chosen.rename(moved)
    link_directory(chosen, moved)
    error(discover(fixture), 'UNSAFE_PATH')


@pytest.mark.parametrize('part', ['manifest', 'executable', 'version'])
def test_hardlinked_selected_files_reject(fixture, tmp_path, part):
    source = fixture[{'manifest': 'manifest', 'executable': 'exe', 'version': 'version'}[part]]
    os.link(source, tmp_path / 'hardlink')
    error(discover(fixture), 'UNSAFE_PATH')


def test_invalid_and_unsupported_plans_do_not_consult_machine(fixture, monkeypatch):
    def forbidden():
        raise AssertionError('Machine discovery must not run')
    monkeypatch.setattr(target, '_default_steam_roots', forbidden)
    error(target.discover_target({}), 'INVALID_PLAN')
    fixture['plan']['platform'] = 'epic'
    error(target.discover_target(fixture['plan']), 'PLATFORM_UNSUPPORTED')


def test_cli_isolated_entry_accepts_only_catalog_ids_and_root(tmp_path):
    tool = Path(__file__).resolve().parents[1] / 'tools/trainer_target.py'
    result = subprocess.run([sys.executable, '-I', str(tool), '--root', str(tmp_path), '--title', '../bad', '--variant', '20'],
        cwd=tmp_path, capture_output=True, text=True, timeout=SUBPROCESS_HANG_GUARD)
    assert result.returncode == 2, result.stderr
    assert json.loads(result.stdout)['error']['code'] == 'INVALID_ID'
    for extra in ['--pid', '--executable', '--install-root', '--steam-root']:
        result = subprocess.run([sys.executable, '-I', str(tool), '--title', 'fiction', '--variant', '20', extra, '1'],
            cwd=tmp_path, capture_output=True, text=True, timeout=SUBPROCESS_HANG_GUARD)
        assert result.returncode == 2 and 'unrecognized arguments' in result.stderr


@pytest.mark.skipif(os.name != 'nt', reason='Windows owned-process identity query')
def test_actual_current_python_process_identity_without_launch_or_memory_access():
    first = target.query_process_identity(os.getpid())
    second = target.query_process_identity(os.getpid())
    assert first == second
    assert first.process_id == os.getpid() and first.running is True
    assert int(first.creation_time) > 0
    interpreters = [Path(sys.executable)]
    # CPython's Windows venv redirector launches the base interpreter while
    # retaining the redirector path in sys.executable (PC/venvlauncher.c).
    base_executable = getattr(sys, '_base_executable', None)
    if sys.prefix != sys.base_prefix and base_executable:
        interpreters.append(Path(base_executable))
    assert all(interpreter.is_file() for interpreter in interpreters)
    assert any(Path(first.executable).samefile(interpreter) for interpreter in interpreters)


class FakeWin32:
    """Owned API double; records every access mask, handle, and enumeration end."""
    def __init__(self, records=None, *, fail=None, first_error=18, next_error=18, retries=0):
        self.records = records if records is not None else [
            {'pid': 10, 'name': 'Game.exe', 'path': str(Path.cwd() / 'Game.exe'), 'born': 133000000000000001}]
        self.fail = fail
        self.first_error, self.next_error, self.retries = first_error, next_error, retries
        self.index, self.error = -1, 0
        self.opened, self.closed, self.snapshots, self.waits = [], [], [], 0

    def last_error(self):
        return self.error

    def snapshot(self, flags, process_id):
        assert flags == 2 and process_id == 0
        self.snapshots.append((flags, process_id))
        if self.retries:
            self.retries -= 1
            self.error = 24
            return target.ctypes.c_void_p(-1).value
        if self.fail == 'snapshot':
            self.error = 5
            return target.ctypes.c_void_p(-1).value
        return 999

    def _entry(self, pointer):
        entry = pointer._obj
        assert entry.dwSize == target.ctypes.sizeof(target._ProcessEntry)
        if self.index >= len(self.records):
            return 0
        record = self.records[self.index]
        entry.th32ProcessID = record['pid']
        entry.szExeFile = record['name']
        return 1

    def first(self, handle, pointer):
        assert handle == 999
        self.index = 0
        if self.fail == 'first' or not self.records:
            self.error = self.first_error
            return 0
        return self._entry(pointer)

    def next(self, handle, pointer):
        assert handle == 999
        self.index += 1
        if self.index >= len(self.records):
            self.error = self.next_error
            return 0
        return self._entry(pointer)

    def open(self, rights, inherit, process_id):
        assert rights == 0x101000 and inherit is False
        self.opened.append((rights, inherit, process_id))
        row = next((r for r in self.records if r['pid'] == process_id), {})
        if self.fail in {'open', 'gone'} or row.get('denied'):
            self.error = 87 if self.fail == 'gone' else 5
            return None
        return 10000 + process_id

    def _record(self, handle):
        return next(r for r in self.records if r['pid'] == handle - 10000)

    def wait(self, handle, milliseconds):
        assert milliseconds == 0
        self.waits += 1
        if self.fail == 'wait':
            return 0xFFFFFFFF
        if self.fail == 'exited' or (self.fail == 'exit-during-query' and self.waits == 2):
            return 0
        return 258

    def image(self, handle, flags, buffer, size):
        assert flags == 0
        if self.fail == 'image':
            return 0
        buffer.value = self._record(handle)['path']
        size._obj.value = len(buffer.value) if self.fail != 'image-size' else 32768
        return 1

    def times(self, handle, creation, exit_time, kernel, user):
        if self.fail == 'times':
            return 0
        born = self._record(handle)['born'] if self.fail != 'birth-zero' else 0
        creation._obj.low, creation._obj.high = born & 0xFFFFFFFF, born >> 32
        return 1

    def close(self, handle):
        self.closed.append(handle)
        return self.fail != 'close'


def test_complete_toolhelp_snapshot_uses_only_identity_rights_and_closes_all_handles():
    api = FakeWin32()
    records = target.windows_processes(_api=api)
    assert len(records) == 1 and records[0].creation_time == '133000000000000001'
    assert api.opened == [(0x101000, False, 10)]
    assert api.closed == [10010, 999]


@pytest.mark.parametrize('failure', ['open', 'image', 'image-size', 'times', 'birth-zero', 'wait', 'close'])
def test_query_failures_are_explicit_and_close_opened_process_handles(failure):
    api = FakeWin32(fail=failure)
    with pytest.raises(target.TargetDiscoveryError, match='complete identity snapshot'):
        target.query_process_identity(10, _api=api)
    assert api.closed == ([] if failure == 'open' else [10010])


@pytest.mark.parametrize('failure', ['gone', 'exited', 'exit-during-query'])
def test_gone_processes_are_not_live_candidates_and_held_query_handles_close(failure):
    api = FakeWin32(fail=failure)
    assert target.query_process_identity(10, _api=api) is None
    assert api.closed == ([] if failure == 'gone' else [10010])


def test_snapshot_end_errors_cannot_hide_an_unqueried_process_after_a_match():
    api = FakeWin32(next_error=5)
    with pytest.raises(target.TargetDiscoveryError):
        target.windows_processes(_api=api)
    assert api.closed == [10010, 999]


def test_snapshot_creation_bad_length_retry_is_bounded_and_does_not_close_invalid_handles():
    api = FakeWin32(retries=2)
    assert len(target.windows_processes(_api=api)) == 1
    assert len(api.snapshots) == 3 and api.closed == [10010, 999]
    api = FakeWin32(retries=4)
    with pytest.raises(target.TargetDiscoveryError):
        target.windows_processes(_api=api)
    assert len(api.snapshots) == 3 and api.closed == []


@pytest.mark.parametrize('failure,expected', [('snapshot', []), ('first', [999])])
def test_snapshot_open_and_first_failures_have_no_leaked_snapshot(failure, expected):
    api = FakeWin32(fail=failure, first_error=5)
    with pytest.raises(target.TargetDiscoveryError):
        target.windows_processes(_api=api)
    assert api.closed == expected


def test_empty_complete_snapshot_and_kernel_pseudo_processes_do_not_open_game_handles():
    api = FakeWin32(records=[])
    assert target.windows_processes(_api=api) == () and api.closed == [999]
    api = FakeWin32(records=[{'pid': 0, 'name': 'System Idle Process'}, {'pid': 4, 'name': 'System'}])
    assert target.windows_processes(_api=api) == ()
    assert api.opened == [] and api.closed == [999]


def test_snapshot_duplicates_time_budget_and_process_count_are_incomplete(monkeypatch):
    api = FakeWin32()
    api.records.append(dict(api.records[0]))
    with pytest.raises(target.TargetDiscoveryError):
        target.windows_processes(_api=api)
    assert api.closed == [10010, 999]
    monkeypatch.setattr(target, 'MAX_PROCESSES', 0)
    api = FakeWin32()
    with pytest.raises(target.TargetDiscoveryError):
        target.windows_processes(_api=api)
    assert api.opened == [] and api.closed == [999]
    monkeypatch.setattr(target, 'MAX_PROCESSES', 16384)
    monkeypatch.setattr(target, 'MAX_DISCOVERY_SECONDS', -1)
    api = FakeWin32()
    with pytest.raises(target.TargetDiscoveryError):
        target.windows_processes(_api=api)
    assert api.opened == [] and api.closed == [999]


def test_snapshot_image_name_change_is_incomplete_and_never_retargets():
    api = FakeWin32()
    api.records[0]['path'] = str(Path.cwd() / 'Other.exe')
    with pytest.raises(target.TargetDiscoveryError):
        target.windows_processes(_api=api)
    assert api.closed == [10010, 999]


def test_snapshot_missing_image_name_is_incomplete_and_closes_snapshot():
    api = FakeWin32(records=[{'pid': 10, 'name': ''}])
    with pytest.raises(target.TargetDiscoveryError):
        target.windows_processes(_api=api)
    assert api.opened == [] and api.closed == [999]


@pytest.mark.parametrize('changes', [
    {'schemaVersion': True}, {'correlationIds': ['steam:123', 'steam:123']},
    {'correlationIds': ['steam:4294967296']}, {'correlationIds': ['steam:00123']},
    {'version': {'algorithm': 'pe-coff-timestamp', 'supportedVersions': [True]}},
    {'version': {'algorithm': 'pe-coff-timestamp', 'supportedVersions': [STAMP, STAMP]}},
])
def test_invalid_plan_projection_never_reaches_discovery(fixture, changes):
    fixture['plan'].update(changes)
    error(discover(fixture), 'INVALID_PLAN')


def test_library_count_and_total_metadata_budget_reject_incomplete(fixture, tmp_path, monkeypatch):
    other = library(tmp_path / 'second-library')
    (fixture['steam'] / 'steamapps/libraryfolders.vdf').write_text(
        '"libraryfolders" { "0" { "path" ' + quote(other) + ' } }')
    monkeypatch.setattr(target, 'MAX_LIBRARIES', 1)
    error(discover(fixture), 'DISCOVERY_INCOMPLETE')
    monkeypatch.setattr(target, 'MAX_LIBRARIES', 64)
    monkeypatch.setattr(target, 'MAX_TOTAL_METADATA_BYTES', 1)
    error(discover(fixture), 'DISCOVERY_INCOMPLETE')


def test_process_provider_generator_closes_on_bounded_rejection(fixture, monkeypatch):
    closed = []
    def processes():
        try:
            while True:
                yield fixture['process']
        finally:
            closed.append(True)
    monkeypatch.setattr(target, 'MAX_PROCESSES', 1)
    error(target.discover_target(fixture['plan'], steam_roots=[fixture['steam']],
                                process_provider=processes), 'PROCESS_ENUMERATION_INCOMPLETE')
    assert closed == [True]


def protected_rows():
    return [{'pid': 1276, 'name': 'smss.exe', 'denied': True},
            {'pid': 1920, 'name': 'csrss.exe', 'denied': True},
            {'pid': 2204, 'name': 'svchost.exe', 'denied': True},
            {'pid': 2072, 'name': 'lsass.exe', 'denied': True}]


def test_protected_unrelated_system_rows_do_not_block_unique_admitted_game(fixture, monkeypatch):
    game = {'pid': 10, 'name': 'Game.exe', 'path': str(fixture['exe']), 'born': 133000000000000001}
    api = FakeWin32(records=[*protected_rows(), game])
    monkeypatch.setattr(target, '_Win32', lambda: api)
    result = target.discover_target(fixture['plan'], steam_roots=[fixture['steam']])
    assert result['ok'] is True, result
    assert result['processId'] == 10
    assert api.opened == [(0x101000, False, 10)]
    assert api.closed == [10010, 999]
    assert api.index == len(api.records)  # Full Toolhelp list, not first match.


def test_protected_system_rows_without_selected_game_report_not_running(fixture, monkeypatch):
    api = FakeWin32(records=protected_rows())
    monkeypatch.setattr(target, '_Win32', lambda: api)
    error(target.discover_target(fixture['plan'], steam_roots=[fixture['steam']]), 'GAME_NOT_RUNNING')
    assert api.opened == [] and api.closed == [999]
    assert api.index == len(api.records)


def test_matching_protected_basename_is_incomplete_even_when_another_match_is_readable(fixture, monkeypatch):
    game = {'pid': 10, 'name': 'Game.exe', 'path': str(fixture['exe']), 'born': 133000000000000001}
    api = FakeWin32(records=[game, {'pid': 11, 'name': 'gAmE.ExE', 'denied': True}])
    monkeypatch.setattr(target, '_Win32', lambda: api)
    error(target.discover_target(fixture['plan'], steam_roots=[fixture['steam']]), 'PROCESS_ENUMERATION_INCOMPLETE')
    assert api.opened == [(0x101000, False, 10), (0x101000, False, 11)]
    assert api.closed == [10010, 999]


def test_system_like_basename_is_not_trusted_or_ignored_when_present_in_selected_install(fixture, monkeypatch):
    fixture['exe'].rename(fixture['game'] / 'csrss.exe')
    api = FakeWin32(records=protected_rows())
    monkeypatch.setattr(target, '_Win32', lambda: api)
    error(target.discover_target(fixture['plan'], steam_roots=[fixture['steam']]), 'PROCESS_ENUMERATION_INCOMPLETE')
    assert api.opened == [(0x101000, False, 1920)]


def test_matching_name_outside_install_does_not_replace_actual_path_proof(fixture, monkeypatch, tmp_path):
    records = [*protected_rows(),
        {'pid': 10, 'name': 'Game.exe', 'path': str(tmp_path / 'Elsewhere/Game.exe'), 'born': 11},
        {'pid': 12, 'name': 'Game.exe', 'path': str(fixture['exe']), 'born': 12}]
    api = FakeWin32(records=records)
    monkeypatch.setattr(target, '_Win32', lambda: api)
    result = target.discover_target(fixture['plan'], steam_roots=[fixture['steam']])
    assert result['ok'] and result['processId'] == 12
    assert [pid for _, _, pid in api.opened] == [10, 12]


def test_matching_names_still_require_unique_running_full_paths(fixture, monkeypatch):
    api = FakeWin32(records=[*protected_rows(),
        {'pid': 10, 'name': 'Game.exe', 'path': str(fixture['exe']), 'born': 11},
        {'pid': 12, 'name': 'Game.exe', 'path': str(fixture['exe']), 'born': 12}])
    monkeypatch.setattr(target, '_Win32', lambda: api)
    error(target.discover_target(fixture['plan'], steam_roots=[fixture['steam']]), 'PROCESS_AMBIGUOUS')
    assert api.closed == [10010, 10012, 999]


def test_filtered_snapshot_still_rejects_truncated_end_without_any_game_rows(fixture, monkeypatch):
    api = FakeWin32(records=protected_rows(), next_error=5)
    monkeypatch.setattr(target, '_Win32', lambda: api)
    error(target.discover_target(fixture['plan'], steam_roots=[fixture['steam']]), 'PROCESS_ENUMERATION_INCOMPLETE')
    assert api.opened == [] and api.closed == [999]


def test_selected_game_metadata_inventory_does_not_open_asset_or_executable_contents_without_process(fixture, monkeypatch):
    (fixture['game'] / 'Asset.dat').write_bytes(b'not inspected')
    original_open = os.open
    def guarded_open(path, *args, **kwargs):
        assert not Path(path).is_relative_to(fixture['game']), 'Inventory must not open game file contents'
        return original_open(path, *args, **kwargs)
    monkeypatch.setattr(os, 'open', guarded_open)
    error(discover(fixture, processes=[]), 'GAME_NOT_RUNNING')


@pytest.mark.parametrize('constant,value', [('MAX_GAME_DIRECTORIES', 1), ('MAX_GAME_ENTRIES', 1),
    ('MAX_GAME_DEPTH', 1), ('MAX_GAME_DIRECTORIES', 0), ('MAX_GAME_ENTRIES', 0),
    ('MAX_GAME_DEPTH', 0), ('MAX_GAME_EXECUTABLES', 0)])
def test_selected_game_inventory_bounds_fail_incomplete(fixture, monkeypatch, constant, value):
    monkeypatch.setattr(target, constant, value)
    error(discover(fixture), 'DISCOVERY_INCOMPLETE')


def test_new_executable_added_after_inventory_invalidates_basename_exclusion_proof(fixture):
    def changed():
        (fixture['game'] / 'Unexpected.exe').write_bytes(pe())
        yield fixture['process']
    error(target.discover_target(fixture['plan'], steam_roots=[fixture['steam']], process_provider=changed), 'INPUT_CHANGED')


def test_empty_process_provider_cannot_hide_expired_total_discovery_budget(fixture, monkeypatch):
    instances = []
    original_init = target._Tracker.__init__
    def tracked_init(self):
        original_init(self)
        instances.append(self)
    monkeypatch.setattr(target._Tracker, '__init__', tracked_init)
    def expired():
        instances[0].deadline = 0
        return iter(())
    error(target.discover_target(fixture['plan'], steam_roots=[fixture['steam']], process_provider=expired),
          'DISCOVERY_INCOMPLETE')


def test_real_log_rotation_and_jit_cache_mutations_still_reject(fixture):
    old_log = fixture['game'] / 'output.log'
    old_log.write_text('old session')
    obsolete_cache = fixture['game'] / 'cache/old-jit'
    obsolete_cache.mkdir(parents=True)
    (obsolete_cache / 'code.cache').write_bytes(b'old JIT bytes, never read')
    def volatile_game():
        old_log.rename(fixture['game'] / 'output.previous.log')
        old_log.write_text('new session')
        (obsolete_cache / 'code.cache').unlink()
        obsolete_cache.rmdir()
        fresh_cache = fixture['game'] / 'cache/current-jit'
        fresh_cache.mkdir()
        (fresh_cache / 'code.cache').write_bytes(b'new JIT bytes, never read')
        yield fixture['process']
    error(target.discover_target(fixture['plan'], steam_roots=[fixture['steam']],
                                 process_provider=volatile_game), 'INPUT_CHANGED')


def test_actual_directory_mtime_change_during_inventory_still_rejects(fixture, monkeypatch):
    original_scandir = os.scandir
    directory = fixture['game']
    changed = []
    def volatile_scandir(path):
        stream = original_scandir(path)
        if Path(path) == directory and not changed:
            before = directory.stat()
            (directory / 'runtime.log').write_text('game writes while inventory is open')
            # Host filesystems can give consecutive directory updates the same timestamp.
            os.utime(directory, ns=(before.st_atime_ns, before.st_mtime_ns - 2_000_000_000))
            assert directory.stat().st_mtime_ns != before.st_mtime_ns
            changed.append(True)
        return stream
    monkeypatch.setattr(os, 'scandir', volatile_scandir)
    error(discover(fixture), 'INPUT_CHANGED')
    assert changed == [True]


def test_executable_added_under_new_cache_directory_still_invalidates_admission(fixture):
    def changed():
        path = fixture['game'] / 'cache/new-job'
        path.mkdir(parents=True)
        (path / 'Unexpected.exe').write_bytes(pe())
        yield fixture['process']
    error(target.discover_target(fixture['plan'], steam_roots=[fixture['steam']], process_provider=changed),
          'INPUT_CHANGED')


def test_new_unsafe_junction_after_initial_inventory_is_not_hidden_by_log_tolerance(fixture, tmp_path):
    elsewhere = tmp_path / 'elsewhere'
    elsewhere.mkdir()
    def changed():
        link_directory(fixture['game'] / 'new-cache-link', elsewhere)
        yield fixture['process']
    result = target.discover_target(fixture['plan'], steam_roots=[fixture['steam']], process_provider=changed)
    assert result['ok'] is False
    assert result['error']['code'] in {'UNSAFE_PATH', 'INPUT_CHANGED'}


@pytest.mark.parametrize('file_key', ['exe', 'version'])
def test_selected_pe_mutation_after_header_read_still_rejects(fixture, monkeypatch, file_key):
    original_pe = target._pe
    changed = []
    def mutate_after_read(path, tracker, *, executable):
        result = original_pe(path, tracker, executable=executable)
        if Path(path) == fixture[file_key] and not changed:
            before = Path(path).stat()
            with Path(path).open('ab') as stream:
                stream.write(b'mutated after the selected PE read')
            os.utime(path, ns=(before.st_atime_ns, before.st_mtime_ns))
            changed.append(True)
        return result
    monkeypatch.setattr(target, '_pe', mutate_after_read)
    error(discover(fixture), 'INPUT_CHANGED')
    assert changed == [True]


@pytest.mark.parametrize('phase', ['during-scandir', 'before-verify'])
def test_windows_directory_size_representation_change_keeps_identity_times_and_executables(fixture, monkeypatch, phase):
    # Reproduce the captured Windows trace exactly: the directory's metadata
    # reports size 0 before scandir and 65536 afterward. No entry or time changes.
    directory = fixture['game'] / 'Data/world/uw-rooms'
    directory.mkdir(parents=True)
    (directory / 'room_settings.txt').write_text('ordinary non-executable asset')
    original_lstat, original_scandir = Path.lstat, os.scandir
    after = [False]
    def represented_lstat(path, *args, **kwargs):
        info = original_lstat(path, *args, **kwargs)
        if path != directory:
            return info
        attributes = {name: getattr(info, name) for name in (
            'st_mode', 'st_file_attributes', 'st_nlink', 'st_dev', 'st_ino',
            'st_mtime_ns', 'st_ctime_ns', 'st_birthtime_ns') if hasattr(info, name)}
        attributes['st_size'] = 65536 if after[0] else 0
        return SimpleNamespace(**attributes)
    @contextmanager
    def represented_scandir(path):
        with original_scandir(path) as entries:
            yield entries
        if phase == 'during-scandir' and Path(path) == directory:
            after[0] = True
    def process():
        if phase == 'before-verify':
            after[0] = True
        yield fixture['process']
    monkeypatch.setattr(Path, 'lstat', represented_lstat)
    monkeypatch.setattr(os, 'scandir', represented_scandir)
    result = target.discover_target(fixture['plan'], steam_roots=[fixture['steam']], process_provider=process)
    assert after[0] is True
    assert result['ok'] is True, result
    assert result['processId'] == fixture['process'].process_id
    assert result['gameVersion'] == STAMP


def test_second_inventory_detects_new_executable_even_when_directory_mtime_is_restored(fixture):
    before = fixture['game'].stat()
    def changed():
        (fixture['game'] / 'Unexpected.exe').write_bytes(pe())
        os.utime(fixture['game'], ns=(before.st_atime_ns, before.st_mtime_ns))
        yield fixture['process']
    error(target.discover_target(fixture['plan'], steam_roots=[fixture['steam']], process_provider=changed),
          'INPUT_CHANGED')


def test_legitimate_selected_game_with_over_256_asset_directories_is_admitted(fixture):
    scenes = fixture['game'] / 'Data/StreamingAssets/scenes'
    scenes.mkdir(parents=True)
    for index in range(300):
        directory = scenes / f'scene-{index:04}'
        directory.mkdir()
        (directory / 'settings.txt').write_text('ordinary fictional scene metadata')
    result = discover(fixture)
    assert result['ok'] is True, result
    assert result['processId'] == fixture['process'].process_id
    assert result['gameVersion'] == STAMP


def test_legitimate_selected_game_with_over_256_dirs_and_20000_virtual_entries_is_admitted(fixture, monkeypatch):
    # Model cached directory-entry metadata, with no bulk asset writes or reads.
    assets = fixture['game'] / 'StreamingAssets'
    assets.mkdir()
    for index in range(270):
        (assets / f'scene-{index:04}').mkdir()
    ordinary_file_info = fixture['version'].stat()
    original_scandir = os.scandir
    visited = []
    class AssetEntry:
        def __init__(self, index):
            self.name = f'asset-{index:05}.dat'
        def stat(self, *, follow_symlinks):
            assert follow_symlinks is False
            return ordinary_file_info
    @contextmanager
    def virtual_scandir(path):
        if Path(path) == assets:
            visited.append(Path(path))
            with original_scandir(path) as ordinary_entries:
                def entries():
                    yield from ordinary_entries
                    yield from (AssetEntry(index) for index in range(20001))
                yield entries()
        else:
            with original_scandir(path) as entries:
                yield entries
    monkeypatch.setattr(os, 'scandir', virtual_scandir)
    result = discover(fixture)
    assert result['ok'] is True, result
    assert result['processId'] == fixture['process'].process_id
    assert len(visited) == 2  # Initial and final bounded admission inventories.


def test_configured_tiny_positive_total_budget_still_fails_closed(fixture, monkeypatch):
    monkeypatch.setattr(target, 'MAX_DISCOVERY_SECONDS', 1e-9)
    # The actual clock may not tick during discovery, especially on Windows.
    ticks = iter((0.0, 1e-6))
    monkeypatch.setattr(target, 'time', SimpleNamespace(monotonic=lambda: next(ticks, 1e-6)))
    error(discover(fixture), 'DISCOVERY_INCOMPLETE')


def _target_tool():
    import importlib.util
    path = Path(__file__).resolve().parents[1] / 'tools/trainer_target.py'
    spec = importlib.util.spec_from_file_location('trainer_target_tool', path)
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    return module


@pytest.mark.parametrize('stdin,rechecked', [('recheck\n', True), ('', False), ('recheck now\n', False),
                                             ('RECHECK\n', False)])
def test_cli_session_rebuilds_plan_and_target_freshly_only_on_the_fixed_recheck_line(
        monkeypatch, capsys, tmp_path, stdin, rechecked):
    import io
    from trainerctl import trainer_plan
    calls = []

    def fake_plan(root, title, variant):
        calls.append('plan')
        return {'ok': True, 'schemaVersion': 1, 'titleId': title, 'variantId': variant}

    def fake_target(plan):
        calls.append('target')
        return {'ok': True, 'schemaVersion': 1, 'snapshot': len(calls)}

    monkeypatch.setattr(trainer_plan, 'build_plan', fake_plan)
    monkeypatch.setattr(target, 'discover_target', fake_target)
    monkeypatch.setattr(sys, 'path', list(sys.path))
    monkeypatch.setattr(sys, 'stdin', io.StringIO(stdin))
    monkeypatch.setattr(sys, 'argv', ['trainer_target.py', '--root', str(tmp_path), '--title', 'fiction',
                                      '--variant', '20', '--session'])
    assert _target_tool().main() == 0
    lines = capsys.readouterr().out.splitlines()
    first = json.loads(lines[0])
    assert set(first) == {'plan', 'target'} and first['target']['snapshot'] == 2
    if rechecked:
        # A complete second plan + discovery, never the first snapshot again.
        assert calls == ['plan', 'target', 'plan', 'target']
        assert len(lines) == 2 and json.loads(lines[1]) == {'ok': True, 'schemaVersion': 1, 'snapshot': 4}
    else:
        assert calls == ['plan', 'target'] and len(lines) == 1


def test_cli_session_failed_first_snapshot_ends_without_reading_commands(tmp_path):
    tool = Path(__file__).resolve().parents[1] / 'tools/trainer_target.py'
    result = subprocess.run([sys.executable, '-I', str(tool), '--root', str(tmp_path), '--title', '../bad',
                             '--variant', '20', '--session'], input='recheck\n', cwd=tmp_path,
                            capture_output=True, text=True, timeout=SUBPROCESS_HANG_GUARD)
    assert result.returncode == 2, result.stderr
    [line] = result.stdout.splitlines()
    first = json.loads(line)
    assert first['plan']['error']['code'] == 'INVALID_ID' and first['target'] == first['plan']
