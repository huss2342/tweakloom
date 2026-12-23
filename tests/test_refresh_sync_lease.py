"""Refresh Library waits for or refuses a running Sync Library (fictional fixtures)."""
import importlib.util
import json
from pathlib import Path
from types import SimpleNamespace

import pytest

from trainerctl.library_covers import SYNC_GUARD, SYNC_GUARD_MAX_BYTES, acquire_lease, lease_held


ROOT = Path(__file__).resolve().parents[1]
TOOL = ROOT / 'tools/refresh_library.py'
BUSY = 'Library sync or another refresh is running. Refresh Library after it finishes, or add --wait-for-sync.\n'


def load(tmp_path, monkeypatch, calls):
    spec = importlib.util.spec_from_file_location('refresh_library_lease', TOOL)
    refresh = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(refresh)
    monkeypatch.setattr(refresh, 'ROOT', tmp_path)
    (tmp_path / 'data/library/_meta').mkdir(parents=True)
    (tmp_path / 'data/library/titles').mkdir()

    def run(argv, **kwargs):
        calls.append((argv, lease_held(guard(tmp_path), max_bytes=SYNC_GUARD_MAX_BYTES)))
        return SimpleNamespace(returncode=0)

    monkeypatch.setattr(refresh.subprocess, 'run', run)
    return refresh


def guard(root):
    return root / 'data/library' / SYNC_GUARD


def hold_sync(root):
    """What Sync Library holds for its whole workflow."""
    lease = acquire_lease(guard(root), create=True, max_bytes=SYNC_GUARD_MAX_BYTES)
    assert lease is not None
    return lease


@pytest.mark.parametrize('argv,expected', [
    ([], BUSY),
    (['--json'], json.dumps({'ok': False, 'code': 'SYNC_ACTIVE'}) + '\n'),
    (['--local-only'], BUSY),
])
def test_refresh_refuses_while_sync_holds_its_lease_before_touching_the_catalog(
        tmp_path, monkeypatch, capsys, argv, expected):
    calls = []
    refresh = load(tmp_path, monkeypatch, calls)
    monkeypatch.setattr(refresh.CatalogPublication, 'recover_pending',
                        lambda self: pytest.fail('catalog publication touched during sync'))
    with hold_sync(tmp_path):
        assert refresh.main(argv) == 3
    assert capsys.readouterr().out == expected
    assert calls == []
    assert not (tmp_path / '.workbench').exists()


def test_wait_for_sync_polls_then_holds_the_lease_for_the_whole_rebuild(tmp_path, monkeypatch, capsys):
    calls, sleeps = [], []
    refresh = load(tmp_path, monkeypatch, calls)
    sync = hold_sync(tmp_path)

    def sleep(seconds):
        sleeps.append(seconds)
        if len(sleeps) == 2:
            sync.release()  # Sync Library exits.

    try:
        assert refresh.refresh(wait_for_sync=True, sleep=sleep) == 0
    finally:
        sync.release()
    out = capsys.readouterr().out
    assert out.count('Library sync or another refresh is running. Waiting for it to finish (Ctrl+C to stop).') == 1
    assert sleeps == [refresh.SYNC_POLL_SECONDS] * 2
    assert [held for _, held in calls] == [True, True], 'a sync started mid-refresh finds the lease taken'
    assert not lease_held(guard(tmp_path), max_bytes=SYNC_GUARD_MAX_BYTES), 'released after the refresh'


def test_wait_for_sync_option_is_accepted_and_json_stays_quiet(tmp_path, monkeypatch, capsys):
    calls = []
    refresh = load(tmp_path, monkeypatch, calls)
    hold_sync(tmp_path).release()  # A sync ran here before and finished.
    assert refresh.main(['--json', '--wait-for-sync']) == 0
    assert capsys.readouterr().out == '{"ok": true}\n'
    assert len(calls) == 2


def test_a_sync_starting_during_refresh_is_refused(tmp_path, monkeypatch):
    calls = []
    refresh = load(tmp_path, monkeypatch, calls)
    hold_sync(tmp_path).release()
    attempts = []

    def run(argv, **kwargs):
        attempts.append(acquire_lease(guard(tmp_path), create=True, max_bytes=SYNC_GUARD_MAX_BYTES))
        return SimpleNamespace(returncode=0)

    monkeypatch.setattr(refresh.subprocess, 'run', run)
    assert refresh.main([]) == 0
    assert attempts == [None, None]


def test_without_any_earlier_sync_refresh_creates_no_lease_marker(tmp_path, monkeypatch):
    calls = []
    refresh = load(tmp_path, monkeypatch, calls)
    assert refresh.main([]) == 0
    assert [held for _, held in calls] == [False, False]
    assert not guard(tmp_path).exists()


@pytest.mark.parametrize('bad', ['directory', 'large'])
def test_unverifiable_sync_lease_stops_refresh(tmp_path, monkeypatch, capsys, bad):
    calls = []
    refresh = load(tmp_path, monkeypatch, calls)
    if bad == 'directory':
        guard(tmp_path).mkdir()
    else:
        guard(tmp_path).write_bytes(b'xx')
    assert refresh.main([]) == 3
    assert capsys.readouterr().out == 'Cannot verify library sync state. Catalog rebuild stopped.\n'
    assert calls == []
