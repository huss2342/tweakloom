"""Portable mod project export from fictional catalog fixtures."""
from __future__ import annotations

import json
from pathlib import Path
import sqlite3

import pytest

from trainerctl import mirror_config, mod_project
from trainerctl.catalog_publication import sha256_file
from trainerctl.cli import main
from trainerctl.mirror_browser import render_browser
from trainerctl.mirror_catalog import MirrorCatalog
from test_mirror_browser import data_payload
from test_mirror_catalog import make_mirror, write_json


@pytest.fixture
def export_args(tmp_path: Path) -> list[str]:
    return ['--root', str(tmp_path), 'export-mod-project', '--catalog-dir', 'index # fixture']


@pytest.fixture
def catalog(tmp_path: Path) -> MirrorCatalog:
    mirror = make_mirror(tmp_path)
    source = mirror / '_meta' / 'catalog_raw.json'
    raw = json.loads(source.read_text(encoding='utf-8'))
    raw['titles']['8'] = {'id': '8', 'name': 'Empty Game'}
    raw['games'] = {'33': {'id': '33', 'titleId': '1', 'platformId': 'gog'}}
    write_json(source, raw)
    write_json(mirror / 'games' / '1' / '44' / 'trainer.json', {
        'id': 'another-trainer', 'gameId': '44', 'loader': 'trainerlib',
        'blueprint': {'cheats': [{'name': 'Other Control', 'type': 'toggle'}]},
    })
    result = MirrorCatalog(mirror, out_dir=tmp_path / 'index # fixture', root=tmp_path)
    result.build()
    return result


def test_export_reuses_browser_ids_and_records_source_availability(catalog, export_args, capsys):
    browser = data_payload(render_browser(catalog, installed_games=[]))
    assert main([*export_args, '--all']) == 0
    output = capsys.readouterr().out
    assert len(output.splitlines()) == 1
    document = json.loads(output)
    assert document['schema_version'] == 1
    projects = {project['title']['id']: project for project in document['projects']}
    assert list(projects) == sorted(row[0] for row in browser['titles'])
    for title_id, project in projects.items():
        assert [(control['id'], control['variant_id'], control['trainer_id'])
                for control in project['controls']] == [
                    (row[6]['id'], row[6]['variantId'], row[6]['trainerId'])
                    for row in browser['mods'].get(title_id, [])]
        store_ids = [row[4] for row in browser['variants'].get(title_id, [])]
        assert [variant['id'] for variant in project['variants'][:len(store_ids)]] == store_ids
    ark = projects['ark-survival-evolved']
    assert ark['title']['name'] == 'ARK: Survival Evolved'
    variants = {variant['id']: variant for variant in ark['variants']}
    assert set(variants) == {'1', '30946', '33', '44'}
    assert variants['1']['source_availability']['game_metadata'] == 'local-record'
    assert variants['1']['trainers'][0]['source_availability']['binary_present_at_index_time'] is True
    assert variants['33']['source_availability']['game_metadata'] == 'catalog-record'
    assert variants['30946']['source_availability']['trainer_metadata_indexed'] is False
    assert variants['44']['source_availability']['game_metadata'] == 'not-indexed'
    assert variants['44']['trainers'][0]['source_availability']['binary_present_at_index_time'] is False
    assert projects['empty-game']['source_availability'] == {'reference_trainer_metadata_indexed': False}
    assert projects['empty-game']['variants'] == projects['empty-game']['controls'] == []
    assert {control['origin'] for project in projects.values() for control in project['controls']} == {
        'mirror-reference'}
    health = next(control for control in ark['controls'] if control['name'] == 'Unlimited Health')
    assert health['default_shortcuts'] == ['F1']
    assert health['hotkeys'] == [[112]]
    assert health['target'] == 'unlimited_health'
    assert all(marker not in output for marker in (
        'trainer.dll', 'not-executed', 'cdn.example', 'version_path', 'ShooterGame',
        'SENTINEL_SCRIPT_BODY', 'Launch without anti-cheat', 'source_path',
        json.dumps(str(catalog.root))[1:-1]))


def test_single_project_and_create_new_output_work_without_library(catalog, export_args, tmp_path, capsys):
    assert main([*export_args, '--all']) == 0
    projects = json.loads(capsys.readouterr().out)['projects']
    mirror_config.write_settings(tmp_path, catalog.mirror_root, catalog.out_dir)
    catalog.mirror_root.rename(tmp_path / 'offline library')
    target = tmp_path / 'project.json'
    command = [*export_args[:3], 'demo-game', '--output', str(target)]

    assert main(command) == 0
    assert capsys.readouterr().out == ''
    original = target.read_bytes()
    assert original.startswith(b'{\n  "schema_version"')
    assert json.loads(original) == {
        'schema_version': 1, 'projects': [project for project in projects if project['title']['id'] == 'demo-game'],
    }
    assert main(command) == 1
    assert 'already exists' in capsys.readouterr().err
    assert target.read_bytes() == original
    assert list(tmp_path.glob('*.tmp')) == []


def test_export_accepts_a_pre_journal_index_without_manifest(catalog, export_args, capsys):
    with sqlite3.connect(catalog.db_path) as db:
        db.execute("DELETE FROM meta WHERE key = 'generation_id'")
    db.close()
    catalog.manifest_path.unlink()
    catalog.publication.lock.unlink()
    assert main([*export_args, 'demo-game']) == 0
    assert json.loads(capsys.readouterr().out)['projects'][0]['title']['id'] == 'demo-game'
    assert not catalog.publication.lock.exists()


def test_export_rejects_index_replaced_during_read(catalog, export_args, monkeypatch, capsys):
    connect = mod_project.sqlite3.connect

    def replace_before_open(*args, **kwargs):
        monkeypatch.setattr(mod_project.sqlite3, 'connect', connect)
        catalog.build()
        return connect(*args, **kwargs)

    monkeypatch.setattr(mod_project.sqlite3, 'connect', replace_before_open)
    assert main([*export_args, '--all']) == 1
    result = capsys.readouterr()
    assert 'catalog index changed' in result.err
    assert result.out == ''


def test_export_rejects_manifest_replaced_during_read(catalog, export_args, monkeypatch, capsys):
    read_projects = mod_project.read_catalog_project_rows
    replacement = catalog.out_dir / 'identical-manifest.json'
    replacement.write_bytes(catalog.manifest_path.read_bytes())

    def replace_during_read(*args, **kwargs):
        rows = read_projects(*args, **kwargs)
        replacement.replace(catalog.manifest_path)
        return rows

    monkeypatch.setattr(mod_project, 'read_catalog_project_rows', replace_during_read)
    assert main([*export_args, '--all']) == 1
    result = capsys.readouterr()
    assert 'catalog manifest changed' in result.err
    assert result.out == ''


def test_unknown_title_and_missing_index_fail_without_writing(export_args, catalog, tmp_path, capsys):
    target = tmp_path / 'project.json'
    assert main([*export_args, 'unknown-title', '--output', str(target)]) == 1
    assert 'no catalog title' in capsys.readouterr().err
    assert not target.exists()

    catalog.db_path.unlink()
    assert main([*export_args, '--all', '--output', str(target)]) == 1
    assert 'mirror-index build' in capsys.readouterr().err
    assert not target.exists()


def test_export_omits_path_shaped_labels_and_keeps_fallback_variant_id(catalog, export_args, capsys):
    with catalog.connect() as connection:
        connection.execute("UPDATE trainers SET source_game_id = '', loader = ? WHERE source_trainer_id = ?",
                           ('file:///private/trainer.dll', 'another-trainer'))
        connection.execute('UPDATE cheats SET target = ?, category = ? WHERE name = ?', (
            r'C:\private\game.exe', 'Read from /var/private/category', 'Other Control'))
        connection.execute('UPDATE titles SET name = ? WHERE stable_id = ?', (
            r'\\server\private\title', 'ark-survival-evolved'))
        connection.executemany('UPDATE cheats SET name = ? WHERE name = ?', [
            ('God Mode  /Ignore Hits', 'Unlimited Health'),
            ('Adjust Play Time (+/- Minutes)', 'Item Spawn Multiplier'),
        ])
    connection.close()
    manifest = catalog.publication.read_manifest()
    manifest['index_sha256'] = sha256_file(catalog.db_path)
    write_json(catalog.manifest_path, manifest)
    browser = data_payload(render_browser(catalog, installed_games=[]))

    assert main([*export_args, 'ark-survival-evolved']) == 0
    output = capsys.readouterr().out
    project, = json.loads(output)['projects']
    assert project['title']['name'] == 'ark-survival-evolved'
    names = {control['name'] for control in project['controls']}
    assert 'God Mode  /Ignore Hits' in names
    assert 'Adjust Play Time (+/- Minutes)' in names
    control = next(control for control in project['controls'] if control['name'] == 'Other Control')
    projected = next(row[6] for row in browser['mods']['ark-survival-evolved'] if row[0] == 'Other Control')
    assert control['id'] == projected['id']
    assert control['variant_id'] == projected['variantId'] == 'trainer-another-trainer'
    assert control['target'] is None and control['category'] is None
    assert 'private' not in output


@pytest.mark.parametrize('selection', [[], ['--all', 'demo-game']])
def test_export_requires_exactly_one_selection(selection, export_args):
    with pytest.raises(SystemExit) as error:
        main([*export_args, *selection])
    assert error.value.code == 2
