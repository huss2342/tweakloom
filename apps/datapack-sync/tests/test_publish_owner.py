from pathlib import Path
import os
import sys

import pytest

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))
try:
    import owner_inventory
    import publish_owner
    from trainerctl.library_covers import acquire_lease
    from trainerctl.library_layout import LIBRARY_ROOT, SYNC_GUARD, SYNC_GUARD_MAX_BYTES
finally:
    sys.path.pop(0)


def test_owner_inventory_runs_without_creating_an_r2_client(tmp_path, monkeypatch):
    settings = tmp_path / 'settings'
    settings.mkdir()
    (tmp_path / LIBRARY_ROOT / SYNC_GUARD).parent.mkdir(parents=True)

    def forbidden_client(*args):
        pytest.fail('An inventory-only run must remain offline.')

    monkeypatch.setattr(publish_owner, 'open_r2', forbidden_client)
    monkeypatch.setattr(owner_inventory, 'collect_inventory', lambda root, stage: ([], {'packages': 0}))
    assert publish_owner.run(tmp_path, settings, inventory_only=True, dry_run=False) == {
        'inventory': {'packages': 0},
    }


def test_author_publisher_waits_for_an_exclusive_workflow_lease(tmp_path):
    marker = tmp_path / LIBRARY_ROOT / SYNC_GUARD
    marker.parent.mkdir(parents=True)
    lease = acquire_lease(marker, create=True, max_bytes=SYNC_GUARD_MAX_BYTES)
    assert lease is not None
    try:
        with pytest.raises(ValueError, match='already running'):
            with publish_owner.source_lease(tmp_path):
                pytest.fail('A stand-alone publisher must not read during another sync.')
    finally:
        lease.release()
    with publish_owner.source_lease(tmp_path):
        assert marker.is_file()


@pytest.mark.skipif(os.name != 'nt', reason='The owner sync launcher is a Windows batch file')
def test_owner_sync_runs_the_real_batch_entry_and_checks_its_exit(tmp_path):
    checkout = tmp_path / 'Project with spaces'
    checkout.mkdir()
    sibling = tmp_path / '.sync'
    sibling.mkdir()
    launcher = sibling / 'Sync Library.cmd'
    launcher.write_text('@echo off\necho ok> marker.txt\nexit /b 0\n', encoding='ascii')
    publish_owner.sync_library(checkout)
    assert (sibling / 'marker.txt').read_text().strip() == 'ok'
    launcher.write_text('@exit /b 7\n', encoding='ascii')
    with pytest.raises(ValueError, match='Publication was skipped'):
        publish_owner.sync_library(checkout)


def test_owner_settings_reject_repeated_keys(tmp_path):
    settings = tmp_path / 'publisher.json'
    settings.write_text('{"bucket":"one","bucket":"two"}', encoding='utf-8')
    with pytest.raises(ValueError, match='settings JSON'):
        publish_owner.local_settings(settings, {'bucket'})


def test_failed_owner_sync_never_starts_publication(tmp_path, monkeypatch):
    def failed_sync(root):
        raise ValueError('Local library sync did not finish successfully.')

    def forbidden_client(*args):
        pytest.fail('A failed sync must leave the current feed in place.')

    monkeypatch.setattr(publish_owner, 'sync_library', failed_sync)
    monkeypatch.setattr(publish_owner, 'open_r2', forbidden_client)
    with pytest.raises(ValueError, match='did not finish successfully'):
        publish_owner.run(tmp_path, tmp_path, inventory_only=False, dry_run=False, with_sync=True)
