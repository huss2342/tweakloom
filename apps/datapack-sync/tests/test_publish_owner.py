import json
from pathlib import Path
import os
import sys

import pytest

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))
try:
    import owner_inventory
    import publish_owner
    import publish_r2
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
    def collect(root, stage, *, steam_app_ids):
        assert steam_app_ids is None
        return [], {'packages': 0}

    monkeypatch.setattr(owner_inventory, 'collect_inventory', collect)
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


@pytest.mark.parametrize(('inventory_only', 'dry_run', 'with_sync'), [
    (True, False, False), (False, True, False), (False, False, False), (False, False, True),
])
def test_owner_scope_config_and_switches_are_cumulative(tmp_path, monkeypatch, inventory_only, dry_run, with_sync):
    (tmp_path / LIBRARY_ROOT / SYNC_GUARD).parent.mkdir(parents=True)
    settings = {'publisher': 'Example Publisher', 'bucket': 'example', 'endpoint': 'unused',
                'steam_app_ids': ['42', '44']}
    (tmp_path / 'publisher.json').write_text(json.dumps(settings))
    calls = []

    def sync(root):
        calls.append('sync')

    def connect(stage_parent, options):
        assert options == settings
        calls.append('connect')
        return 'r2', 'test-key', 10_000

    def collect(root, stage, *, steam_app_ids):
        assert steam_app_ids == ['42', '44', '46']
        calls.append('collect')
        return [{'id': 'test-packet'}], {'packages': 1}

    def publish(r2, bucket, publisher, packages, key, **options):
        assert packages == [{'id': 'test-packet'}]
        assert options['dry_run'] == dry_run and 'allow_withdrawals' not in options
        calls.append('publish')
        return {'published': not dry_run}

    monkeypatch.setattr(publish_owner, 'sync_library', sync)
    monkeypatch.setattr(publish_owner, 'open_r2', connect)
    monkeypatch.setattr(owner_inventory, 'collect_inventory', collect)
    monkeypatch.setattr(publish_r2, 'publish_inventory', publish)
    result = publish_owner.run(tmp_path, tmp_path, inventory_only=inventory_only, dry_run=dry_run, with_sync=with_sync,
                               steam_app_ids=['44', '46'])
    assert result['inventory'] == {'packages': 1}
    assert calls == (['sync'] if with_sync else []) + (['collect'] if inventory_only else ['connect', 'collect', 'publish'])


def test_empty_configured_scope_is_rejected_before_sync(tmp_path, monkeypatch):
    settings = {'publisher': 'Example Publisher', 'bucket': 'example', 'endpoint': 'unused', 'steam_app_ids': []}
    (tmp_path / 'publisher.json').write_text(json.dumps(settings))

    def invalid_sync(root):
        pytest.fail('An explicitly empty source scope must be rejected before sync.')

    monkeypatch.setattr(publish_owner, 'sync_library', invalid_sync)
    with pytest.raises(ValueError, match='Enter 1 to'):
        publish_owner.run(tmp_path, tmp_path, inventory_only=False, dry_run=False, with_sync=True)
