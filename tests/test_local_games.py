import json

import pytest

from trainerctl import local_games, mod_store
from trainerctl.mirror_browser import render_browser
from trainerctl.mirror_catalog import MirrorCatalog, MirrorError
from test_mirror_browser import data_payload
from test_mirror_catalog import make_mirror


def test_empty_library_and_local_game_keep_the_same_identity_after_import(tmp_path):
    source = tmp_path / 'data/library'
    source.mkdir(parents=True)
    out = tmp_path / '.workbench/mirror-catalog'
    catalog = MirrorCatalog(source, out, tmp_path, local_only=True)
    catalog.build()
    assert data_payload(render_browser(catalog, installed_games=[]))['titles'] == []

    identifier = local_games.add_game(tmp_path, '  Fictional Local Game  ')
    assert local_games.add_game(tmp_path, 'fiCTional local game') == identifier
    record = tmp_path / 'Trainers' / identifier / 'game.json'
    assert json.loads(record.read_bytes()) == {'id': identifier, 'name': 'Fictional Local Game'}
    assert mod_store.list_mods(tmp_path, identifier) == {'mods': [], 'found': []}
    catalog.build()
    payload = data_payload(render_browser(catalog, installed_games=[]))
    assert payload['local_game_ids'] == [identifier]
    assert payload['titles'][0][:2] == [identifier, 'Fictional Local Game']

    imported = MirrorCatalog(make_mirror(tmp_path), out, tmp_path)
    imported.build()
    payload = data_payload(render_browser(imported, installed_games=[]))
    assert payload['local_game_ids'] == [identifier]
    assert {row[0] for row in payload['titles']} == {identifier, 'ark-survival-evolved', 'demo-game'}
    assert record.is_file()


def test_local_only_refuses_a_nonempty_library_without_replacing_it(tmp_path):
    library = tmp_path / 'data/library'
    library.mkdir(parents=True)
    existing = library / 'keep.txt'
    existing.write_text('Personal local fixture', encoding='utf-8')
    with pytest.raises(MirrorError, match='empty or absent library'):
        MirrorCatalog(library, tmp_path / 'output', tmp_path, local_only=True)
    assert existing.read_text(encoding='utf-8') == 'Personal local fixture'


def test_abandoned_datapack_staging_is_ignored_until_an_install_is_committed(tmp_path):
    library = tmp_path / 'data/library'
    stage = library / '_datapacks/staging'
    stage.mkdir(parents=True)
    scratch = stage / 'partial.zip'
    scratch.write_bytes(b'fictional interrupted transfer')
    marker = library / '_meta/library-sync.guard'
    marker.parent.mkdir()
    marker.touch()
    catalog = MirrorCatalog(library, tmp_path / 'output', tmp_path, local_only=True)
    catalog.build()
    assert scratch.read_bytes() == b'fictional interrupted transfer'
    assert marker.is_file()
    (stage.parent / 'installed.json').write_text('{"schema":1,"sources":{}}', encoding='utf-8')
    with pytest.raises(MirrorError, match='empty or absent library'):
        MirrorCatalog(library, tmp_path / 'output', tmp_path, local_only=True)


def test_invalid_local_name_leaves_no_record(tmp_path):
    with pytest.raises(ValueError, match='Enter a game name'):
        local_games.add_game(tmp_path, 'Fictional\u202e name')
    assert not (tmp_path / 'Trainers').exists()
