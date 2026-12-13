"""Stable control identity and store selection for the interactive library."""
from __future__ import annotations

from pathlib import Path

import pytest

from trainerctl.mirror_browser import render_browser
from trainerctl.mirror_catalog import IMPLEMENTATION_TWEAKLOOM, MirrorCatalog
from test_mirror_browser import data_payload
from test_mirror_catalog import make_mirror


@pytest.fixture
def catalog(tmp_path):
    result = MirrorCatalog(make_mirror(tmp_path), out_dir=tmp_path / 'out', root=tmp_path)
    result.build()
    return result


def controls(catalog):
    return data_payload(render_browser(catalog, installed_games=[]))


def test_controls_have_stable_ids_independent_of_sql_row_numbers(catalog):
    before = controls(catalog)
    rows = before['mods']['ark-survival-evolved']
    assert all(len(row) == 7 and row[6]['id'].startswith('ref:1:') for row in rows)
    identities = {row[0]: row[6]['id'] for row in rows}
    assert len(set(identities.values())) == len(rows)
    with catalog.connect() as connection:
        connection.execute('UPDATE cheats SET id = id + 1000')
        connection.execute("UPDATE trainers SET source_trainer_id='new-release' WHERE source_trainer_id='44872'")
        connection.execute("UPDATE cheats SET source_trainer_id='new-release' WHERE source_trainer_id='44872'")
    after = controls(catalog)
    assert {row[0]: row[6]['id'] for row in after['mods']['ark-survival-evolved']} == identities


def test_store_variants_keep_distinct_controls_and_preference_ids(catalog):
    with catalog.connect() as connection:
        connection.execute(
            "INSERT INTO trainers (source_trainer_id,source_game_id,source_title_id,stable_id,loader,source_path,gap)"
            " VALUES ('epic-trainer','30946','1','ark-survival-evolved','trainerlib','games/1/30946','saved')")
        connection.execute(
            "INSERT INTO cheats (source_trainer_id,stable_id,uuid,name,category,type,target,hotkeys,label)"
            " SELECT 'epic-trainer',stable_id,uuid,name,category,type,target,hotkeys,label FROM cheats")
    data = controls(catalog)
    health = [row for row in data['mods']['ark-survival-evolved'] if row[0] == 'Unlimited Health']
    assert {row[6]['variantId'] for row in health} == {'1', '30946'}
    assert len({row[6]['id'] for row in health}) == 2
    variants = data['variants']['ark-survival-evolved']
    assert {(row[0], row[4]) for row in variants} == {('steam', '1'), ('epic', '30946')}
    assert all(len(row) >= 8 for row in data['trainers']['ark-survival-evolved'])


def test_retired_owner_rows_in_an_index_are_not_shown(catalog):
    before = controls(catalog)['mods']['ark-survival-evolved']
    with catalog.connect() as connection:
        connection.execute(
            "INSERT INTO mods (stable_id,implementation,mod_id,name,category,type,target,label)"
            " VALUES ('ark-survival-evolved',?,'owner-health','Own Health','your controls','toggle','own_health','F3')",
            (IMPLEMENTATION_TWEAKLOOM,))
    rows = controls(catalog)['mods']['ark-survival-evolved']
    assert rows == before
    assert 'Own Health' not in {row[0] for row in rows}
    assert all(row[5] == 0 and not row[6]['id'].startswith('own:') for row in rows)


def test_source_shortcuts_retain_multiple_combinations(catalog):
    data = controls(catalog)
    spawn = next(row for row in data['mods']['ark-survival-evolved'] if row[0] == 'Item Spawn Multiplier')
    assert spawn[6]['defaultShortcuts'] == ['Ctrl+C', 'Alt+C']
    assert spawn[6]['hotkeys'] == [[17, 67], [18, 67]]


def test_browser_keeps_trainer_bindings_without_reading_the_raw_catalog(catalog, monkeypatch):
    source = catalog.mirror_root / '_meta/catalog_raw.json'
    open_path = Path.open

    def guarded_open(path, *args, **kwargs):
        assert path != source, 'browser rendering must use the built index'
        return open_path(path, *args, **kwargs)

    monkeypatch.setattr(Path, 'open', guarded_open)
    data = controls(catalog)
    assert 'credits' not in data
    assert {row[6]['trainerId'] for row in data['mods']['ark-survival-evolved']} == {'44872'}


def test_untrusted_or_missing_uuids_never_become_native_keys(catalog):
    with catalog.connect() as connection:
        connection.execute("UPDATE cheats SET uuid = ? WHERE name = 'Unlimited Health'", ('</script>\n__proto__',))
        connection.execute("UPDATE cheats SET uuid = '' WHERE name = 'Item Spawn Multiplier'")
    data = controls(catalog)
    ids = [row[6]['id'] for row in data['mods']['ark-survival-evolved']]
    assert len(set(ids)) == len(ids)
    assert all(len(value) < 160 and all(c.isalnum() or c in ':-_' for c in value) for value in ids)
    assert all(not any(c in value for c in '<>\n/') for value in ids)


def test_metadata_does_not_claim_a_connected_trainer(catalog):
    rows = controls(catalog)['mods']['ark-survival-evolved']
    assert all(row[6]['runtime'] == 'unavailable' for row in rows)
