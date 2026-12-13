"""Persistent catalog aliases over disposable fictional libraries."""
from contextlib import closing
import json
import sqlite3

import pytest

from trainerctl.catalog_publication import sha256_file
from trainerctl.mirror_catalog import INDEX_SQL, MirrorCatalog, MirrorError
from trainerctl.mod_project import export_mod_projects
from trainerctl.title_identity import TitleIdentities, identity_path
from trainerctl.trainer_plan import build_game_launch_plan, build_plan


def write_titles(path, titles):
    path.write_text(json.dumps({'titles': {key: {'id': key, 'name': name} for key, name in titles.items()}}),
                    encoding='utf-8')


@pytest.fixture
def library(tmp_path):
    source = tmp_path / 'fictional-library'
    for name in ('_meta', 'games', 'titles'):
        (source / name).mkdir(parents=True)
    raw = source / '_meta/catalog_raw.json'
    write_titles(raw, {'50': 'Lantern Valley'})
    return raw, MirrorCatalog(source, root=tmp_path)


def aliases(catalog, name):
    return {row['stable_id']: catalog.detail(row['stable_id'])['title']['source_title_id']
            for row in catalog.search(name)}


def test_alias_survives_insertion_rename_and_absence(library):
    raw, catalog = library
    catalog.build()
    assert aliases(catalog, 'Lantern Valley') == {'lantern-valley': '50'}

    write_titles(raw, {'10': 'Lantern Valley', '50': 'Lantern Valley'})
    catalog.build()
    found = aliases(catalog, 'Lantern Valley')
    assert found['lantern-valley'] == '50'
    competitor, = [alias for alias, source in found.items() if source == '10']

    write_titles(raw, {'10': 'Lantern Valley', '50': 'Starlit Orchard'})
    catalog.build()
    assert catalog.detail('lantern-valley')['title']['name'] == 'Starlit Orchard'
    assert aliases(catalog, 'Lantern Valley') == {competitor: '10'}

    write_titles(raw, {'10': 'Lantern Valley'})
    catalog.build()
    assert 'lantern-valley' not in aliases(catalog, 'Lantern Valley')

    write_titles(raw, {'10': 'Lantern Valley', '50': 'Renamed Again'})
    catalog.build()
    assert catalog.detail('lantern-valley')['title']['name'] == 'Renamed Again'
    assert catalog.detail(competitor)['title']['source_title_id'] == '10'


def test_retired_owner_aliases_stay_reserved(library):
    _, catalog = library
    TitleIdentities(owners={'old-project': 'lantern-valley'},
                    legacy_attachments={'old-project': None}).save(catalog.root)
    catalog.build()
    alias, = aliases(catalog, 'Lantern Valley')
    assert alias != 'lantern-valley'
    stored = TitleIdentities.load(catalog.root)
    assert stored.owners == {'old-project': 'lantern-valley'}
    assert stored.legacy_attachments == {'old-project': None}
    assert stored.references == {'50': alias}
    with pytest.raises(MirrorError):
        catalog.detail('lantern-valley')


def old_index(catalog, *rows):
    """A sealed index from before the identity registry, holding the given title rows."""
    catalog.out_dir.mkdir(parents=True, exist_ok=True)
    generation = 'a' * 32
    with closing(sqlite3.connect(catalog.db_path)) as db, db:
        db.executescript(INDEX_SQL)
        db.execute("INSERT INTO meta VALUES ('generation_id', ?)", (generation,))
        db.executemany("INSERT INTO titles (stable_id, source_title_id, name, slug, genre_ids, gap, source_path)"
                       " VALUES (?, ?, ?, '', '[]', 'saved', ?)", rows)
    catalog.manifest_path.write_text(json.dumps({
        'generation_id': generation, 'index_sha256': sha256_file(catalog.db_path)}), encoding='utf-8')


def test_owner_rows_of_an_old_index_keep_their_alias_reserved(library):
    _, catalog = library
    old_index(catalog, ('lantern-valley', 'owner:old-project', 'Old Project', 'Labs/Old Project'))
    catalog.build()
    assert TitleIdentities.load(catalog.root).owners == {'old-project': 'lantern-valley'}
    found = aliases(catalog, 'Lantern Valley')
    assert list(found.values()) == ['50'] and 'lantern-valley' not in found
    assert not catalog.search('Old Project'), 'the retired project is not rebuilt'


def test_an_old_index_with_a_malformed_owner_row_is_refused(library):
    _, catalog = library
    old_index(catalog, ('lantern-valley', 'owner:Not A Key', 'Old Project', 'Labs/Old Project'))
    before = catalog.db_path.read_bytes(), catalog.manifest_path.read_bytes()
    with pytest.raises(MirrorError, match='identity'):
        catalog.build()
    assert before == (catalog.db_path.read_bytes(), catalog.manifest_path.read_bytes())
    assert not identity_path(catalog.root).exists()


@pytest.mark.parametrize('source_path, sealed', [('titles/50', True), ('titles/99', True), ('titles/50', False)],
                         ids=['matching-source-key', 'mismatched-source-key', 'wrong-index-digest'])
def test_legacy_alias_migration_requires_verified_source_key(library, source_path, sealed):
    _, catalog = library
    catalog.out_dir.mkdir(parents=True)
    generation = 'a' * 32
    with closing(sqlite3.connect(catalog.db_path)) as db, db:
        db.executescript(INDEX_SQL)
        db.execute("INSERT INTO meta VALUES ('generation_id', ?)", (generation,))
        db.execute("INSERT INTO titles (stable_id, source_title_id, name, slug, genre_ids, gap, source_path)"
                   " VALUES ('historic-route', '50', 'Old Label', '', '[]', 'saved', ?)", (source_path,))
    catalog.manifest_path.write_text(json.dumps({
        'generation_id': generation, 'index_sha256': sha256_file(catalog.db_path) if sealed else '0' * 64,
    }), encoding='utf-8')
    before = catalog.db_path.read_bytes(), catalog.manifest_path.read_bytes()

    if source_path != 'titles/50' or not sealed:
        with pytest.raises(MirrorError, match='identity'):
            catalog.build()
        assert before == (catalog.db_path.read_bytes(), catalog.manifest_path.read_bytes())
        assert not identity_path(catalog.root).exists()
    else:
        catalog.build()
        assert catalog.detail('historic-route')['title']['source_title_id'] == '50'


def test_modern_catalog_holds_if_identity_registry_disappears(library):
    _, catalog = library
    catalog.build()
    path = identity_path(catalog.root)
    original = path.read_bytes()
    before = catalog.db_path.read_bytes(), catalog.manifest_path.read_bytes()
    path.unlink()

    with pytest.raises(MirrorError, match='identity registry is missing'):
        catalog.build()
    assert before == (catalog.db_path.read_bytes(), catalog.manifest_path.read_bytes())

    path.write_bytes(original)
    catalog.build()
    assert catalog.detail('lantern-valley')['title']['source_title_id'] == '50'


def test_authority_consumers_reject_same_generation_index_with_wrong_digest(library):
    _, catalog = library
    catalog.build()
    with closing(sqlite3.connect(catalog.db_path)) as db, db:
        db.execute("UPDATE titles SET name = 'Different Label' WHERE stable_id = 'lantern-valley'")

    assert catalog.detail('lantern-valley')['title']['name'] == 'Different Label'
    with pytest.raises(MirrorError, match='checksum differs'):
        export_mod_projects(catalog.db_path)
    for plan in (build_plan, build_game_launch_plan):
        assert plan(catalog.root, 'lantern-valley', '1')['error']['code'] == 'INDEX_UNAVAILABLE'
