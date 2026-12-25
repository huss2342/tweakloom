import hashlib
import json
from pathlib import Path
import struct
import sys
from zipfile import ZIP_DEFLATED, ZIP_STORED, ZipFile

import pytest
from pmtiles.tile import Compression, TileType
from pmtiles.writer import Writer

from trainerctl import mod_store

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))
try:
    import owner_inventory
    from format import extract_package
    from owner_inventory import collect_inventory
    from publish import write_package
finally:
    sys.path.pop(0)


def save(path, value):
    path.parent.mkdir(parents=True, exist_ok=True)
    path.write_bytes(value if isinstance(value, bytes) else json.dumps(value).encode())


def fake_dll():
    raw = bytearray(384)
    raw[:2] = b'MZ'
    struct.pack_into('<I', raw, 0x3c, 64)
    raw[64:68] = b'PE\0\0'
    struct.pack_into('<HH', raw, 68, 0x8664, 1)
    struct.pack_into('<HH', raw, 84, 240, 0x2000)
    struct.pack_into('<H', raw, 88, 0x20b)
    return bytes(raw)


def raw_game(game_id='10', platform='steam', app_id='42'):
    return {'id': game_id, 'titleId': '1', 'platformId': platform,
            'correlationIds': [f'{platform}:{app_id}'], 'trainer': {'cheatCount': 1}}


@pytest.fixture
def library(tmp_path):
    data = tmp_path / 'data/library'
    catalog = {'titles': {'1': {'id': '1', 'name': 'Quarry Quest', 'slug': 'quarry-quest'}},
               'games': {'10': raw_game()}, 'maps': [{'id': '8', 'titleId': '1', 'name': 'Quarry'}]}
    catalog_path = data / '_meta/catalog_raw.json'
    save(catalog_path, catalog)
    stage = tmp_path / 'stage'
    stage.mkdir()
    return tmp_path, data, stage, catalog, catalog_path


def standard_trainer(data, game):
    trainer_root = data / 'games/1' / game['id']
    raw = fake_dll()
    digest = hashlib.sha256(raw).hexdigest()
    native = {'id': '3', 'titleId': '1', 'gameId': game['id'], 'loader': 'trainerlib',
              'loaderArgs': {'trainerId': '3', 'binaryHash': digest, 'binaryUrl': 'private.example'},
              'blueprint': {'cheats': [{'name': 'More stones', 'type': 'toggle', 'target': 'stones',
                                       'defaultValue': False, 'args': {'step': 1, 'private': 'discard'}}],
                            'notes': 'private', 'config': {'activate': {'flags': 0}, 'private': 1}},
              'supportedVersions': [42], 'pinnedMods': [{'private': 'discard'}]}
    save(trainer_root / 'game.json', game)
    save(trainer_root / 'trainer.json', native)
    path = trainer_root / f'binaries/Trainer_3_{digest[:10]}.dll'
    save(path, raw)
    save(trainer_root / 'binaries/unrelated.exe', b'ignored')
    return path, digest


def owner_trainer(root):
    folder = root / 'Trainers/quarry-quest/field-kit'
    raw = b'<?xml version="1.0"?><CheatTable><CheatEntries /></CheatTable>\n'
    save(folder / 'field.CT', raw)
    save(folder / 'mod.json', {'schema': mod_store.SCHEMA, 'version': mod_store.VERSION,
                              'id': 'field-kit', 'titleId': 'quarry-quest', 'name': 'Field kit',
                              'format': 'cheat-engine-table', 'entry': 'field.CT',
                              'files': [{'path': 'field.CT', 'bytes': len(raw),
                                         'sha256': hashlib.sha256(raw).hexdigest()}],
                              'runAcknowledged': {'local-private-consent': True}})
    save(folder / 'local-settings.json', b'private')
    return folder


def game_map(data):
    directory = data / 'maps/1/8'
    save(directory / 'metadata.json', {'id': '8', 'titleId': '1', 'name': 'Quarry',
                                       'slug': 'quarry', 'private': 'discard'})
    save(directory / 'content.json', {'mapData': {'metadata': {'tmsEnabled': True, 'minZoom': 1}},
                                      'mapConfig': {'sessionUuid': 'private'}})
    save(directory / 'tile-manifest.json', {'tiles': [{'key': '1/0/0', 'state': 'available',
                                                       'relativePath': 'tiles/1/0/0.png', 'url': 'private'}]})
    save(directory / 'tiles/1/0/0.png', b'\x89PNG\r\n\x1a\nexample')
    save(directory / 'tiles/1/0/other.exe', b'ignored')
    save(directory / 'pins.geojson', {'type': 'FeatureCollection', 'features': []})
    return directory


def unzip(package, temporary):
    archive = package['files'][mod_store.MANAGED_PACKAGE]
    folder, manifest = mod_store._extract_package(archive, destination=temporary)
    description = mod_store._managed_description(mod_store._inventory(folder), manifest['format'])
    assert description['entry'] == manifest['entry']
    return folder, manifest


def test_orders_stable_game_packs_and_exports_no_local_consent(library):
    root, data, stage, catalog, catalog_path = library
    catalog['games']['11'] = raw_game('11', app_id='44')
    catalog['games']['12'] = raw_game('12', 'epic', 'quarry')
    save(catalog_path, catalog)
    for game in catalog['games'].values():
        standard_trainer(data, game)
    owner_trainer(root)
    game_map(data)

    packages, counts = collect_inventory(root, stage)
    assert [pack['id'] for pack in packages] == ['map-1-8', 'owner-1-field-kit', 'trainer-1-3']
    assert [pack['name'] for pack in packages] == ['Quarry', 'Field kit', 'Quarry Quest trainer']
    assert all(pack['steam_app_ids'] == ['42', '44'] and pack['game_id'] == 'title-1'
               and pack['title'] == 'Quarry Quest' for pack in packages)
    assert counts['trainers'] == {'candidate': 3, 'unsupported_store': 1, 'duplicate': 1, 'included': 1}
    for package in packages:
        row = write_package(stage, {**{key: value for key, value in package.items() if key != 'files'}, 'version': 1},
                            package['files'])
        target = stage / f"check-{package['id']}"
        assert set(extract_package(stage / row['path'], target, row)) == {'pack.json', *package['files']}
        with ZipFile(stage / row['path']) as archive:
            methods = {member.filename: member.compress_type for member in archive.infolist()}
            assert methods['pack.json'] == ZIP_DEFLATED
            if package['kind'] == 'map':
                assert methods['map/metadata.json'] == ZIP_DEFLATED
                assert methods['map/tiles/1/0/0.png'] == ZIP_STORED
            else:
                assert methods[mod_store.MANAGED_PACKAGE] == ZIP_DEFLATED

    map_files = packages[0]['files']
    assert 'map/tiles/1/0/0.png' in map_files and all(not name.endswith('.exe') for name in map_files)
    assert json.loads(map_files['map/tile-manifest.json'].read_bytes())['tiles'] == [
        {'key': '1/0/1', 'relativePath': 'tiles/1/0/0.png', 'state': 'available'},
    ]
    assert json.loads(map_files['map/metadata.json'].read_bytes()) == {'name': 'Quarry', 'slug': 'quarry'}
    assert 'sessionUuid' not in map_files['map/content.json'].read_text()

    folder, manifest = unzip(packages[1], stage / 'owner-readback')
    assert manifest['origin'] == mod_store.ORIGIN_THIRD_PARTY
    assert not (folder / 'mod.json').exists()
    assert [item['path'] for item in manifest['files']] == ['field.CT']

    folder, manifest = unzip(packages[2], stage / 'trainer-readback')
    assert len(manifest['files']) == 2
    metadata = json.loads((folder / 'trainer.json').read_bytes())
    assert metadata['supportedVersions'] == [42]
    assert metadata['blueprint']['cheats'][0]['args'] == {'step': 1}
    assert b'private' not in (folder / 'trainer.json').read_bytes()
    with ZipFile(packages[2]['files'][mod_store.MANAGED_PACKAGE]) as archive:
        assert all(member.date_time == (1980, 1, 1, 0, 0, 0) for member in archive.infolist())

    second = root / 'repeat-stage'
    second.mkdir()
    again, _ = collect_inventory(root, second)
    for before, after in zip(packages, again):
        assert set(before['files']) == set(after['files'])
        assert all(source.read_bytes() == after['files'][name].read_bytes() for name, source in before['files'].items())


def test_linked_thumbnail_is_optional_but_linked_tiles_are_rejected(library):
    root, data, stage, _, _ = library
    directory = game_map(data)
    preview = root / 'preview.webp'
    preview.write_bytes(b'private preview')
    (directory / 'thumbnail.webp').hardlink_to(preview)
    packages, counts = collect_inventory(root, stage)
    assert counts['maps']['included'] == 1
    assert 'map/thumbnail.webp' not in packages[0]['files']
    (root / 'linked.png').hardlink_to(directory / 'tiles/1/0/0.png')
    second = root / 'second'
    second.mkdir()
    packages, counts = collect_inventory(root, second)
    assert not packages and counts['maps']['unsafe_file'] == 1


@pytest.mark.parametrize('limit', ['count', 'bytes'])
def test_large_maps_keep_all_tiles_and_the_renderers_preferred_pin_images(library, monkeypatch, limit):
    root, data, stage, _, _ = library
    directory = game_map(data)
    images = []
    for pin, size in [('a', 50), ('a', 1920), ('a', 750), ('b', 50), ('b', 1920)]:
        relative = f'assets/{pin}-{size}.webp'
        save(directory / relative, b'fixture image')
        images.append({'available': True, 'url': f'/game_map_pin/{pin}/{size}.webp', 'path': relative})
    save(directory / 'images.json', {'images': images})
    save(directory / 'pins.geojson', {'features': [
        {'properties': {'imageId': 'a'}}, {'properties': {'imagePath': '/game_map_pin/b/{size}.webp'}},
    ]})
    if limit == 'count':
        monkeypatch.setattr(owner_inventory, 'MAX_FILES', 12)
    else:
        (directory / 'assets/a-1920.webp').write_bytes(b'x' * 4096)
        monkeypatch.setattr(owner_inventory, 'MAX_PACKAGE_BYTES', 4096)
    packages, counts = collect_inventory(root, stage)
    assert counts['maps']['included'] == 1
    files = packages[0]['files']
    assert 'map/tiles/1/0/0.png' in files
    assert {key for key in files if key.startswith('map/assets/')} == {
        'map/assets/a-750.webp', 'map/assets/b-1920.webp',
    }
    assert json.loads(files['map/images.json'].read_bytes())['images'] == [images[2], images[4]]
    (root / 'link.webp').hardlink_to(files['map/assets/a-750.webp'])
    second = root / 'second'
    second.mkdir()
    packages, counts = collect_inventory(root, second)
    assert not packages and counts['maps']['unsafe_file'] == 1


def test_only_matching_sync_image_pair_can_share_a_pin_file(library, monkeypatch):
    import package_writer
    root, data, stage, _, _ = library
    directory = game_map(data)
    url = 'https://fixture.invalid/game_map_pin/a/750.webp'
    digest = hashlib.sha256(url.encode()).hexdigest()
    relative = f'assets/{digest}.webp'
    asset = directory / relative
    save(asset, b'webp pin')
    save(directory / 'images.json', {'images': [{'url': url, 'path': relative, 'available': True}]})
    cache = data / '_assets/images' / digest[:2] / asset.name
    cache.parent.mkdir(parents=True)
    cache.hardlink_to(asset)
    packages, counts = collect_inventory(root, stage)
    assert counts['maps']['included'] == 1
    package, = packages
    metadata = {k: v for k, v in package.items() if k != 'files'}
    row = write_package(stage, {**metadata, 'version': 1}, package['files'])
    with ZipFile(stage / row['path']) as archive:
        assert archive.read('map/' + relative) == b'webp pin'
        assert b'fixture.invalid' not in archive.read('map/images.json')
    monkeypatch.setattr(package_writer, 'RASTER_CACHE_BYTES', 0)
    second_stage = root / 'stream'
    second_stage.mkdir()
    assert write_package(second_stage, {**metadata, 'version': 1},
                         dict(reversed(package['files'].items()))) == row
    part = asset.with_name(asset.name + '.master-123-00000000-0000-4000-8000-000000000001.part')
    part.hardlink_to(asset)
    with_part = root / 'with-part'
    with_part.mkdir()
    assert write_package(with_part, {**metadata, 'version': 1}, package['files']) == row
    assert part.is_file()
    part.unlink()
    # An unknown third name, or a second link outside the cache with an unrelated
    # file at the expected cache path, must fail even after inventory.
    (root / 'other.webp').hardlink_to(asset)
    with pytest.raises(ValueError, match='Unsafe raster'):
        write_package(stage, {**metadata, 'version': 2}, package['files'])
    cache.unlink()
    cache.write_bytes(b'webp pin')
    with pytest.raises(ValueError, match='cache entry'):
        write_package(stage, {**metadata, 'version': 2}, package['files'])
    second = root / 'second'
    second.mkdir()
    packages, counts = collect_inventory(root, second)
    assert not packages and counts['maps']['unsafe_file'] == 1


def test_skip_blocked_and_changed_sources_without_touching_them(library):
    root, data, stage, catalog, catalog_path = library
    catalog['games']['11'] = raw_game('11', app_id='44')
    save(catalog_path, catalog)
    path, digest = standard_trainer(data, catalog['games']['10'])
    other, _ = standard_trainer(data, catalog['games']['11'])
    save(data / '_meta/os-blocked-artifacts.json', {'entries': [{'path': path.relative_to(data).as_posix()}]})
    other.write_bytes(fake_dll() + b'changed')
    owner = owner_trainer(root)
    (owner / 'field.CT').write_bytes(b'changed')
    map_dir = game_map(data)
    (map_dir / 'tiles/1/0/0.png').unlink()

    packs, counts = collect_inventory(root, stage)
    assert packs == []
    assert counts['trainers']['quarantined'] == counts['trainers']['hash_mismatch'] == 1
    assert counts['owner_trainers']['source_changed'] == counts['maps']['missing_raster'] == 1
    assert hashlib.sha256(path.read_bytes()).hexdigest() == digest
    assert other.read_bytes().endswith(b'changed')


def test_refuses_invalid_catalog_and_standalone_non_steam_maps(library):
    root, data, stage, catalog, path = library
    catalog['games']['10'] = raw_game(platform='standalone', app_id='quarry')
    save(path, catalog)
    game_map(data)
    packages, counts = collect_inventory(root, stage)
    assert packages == []
    assert counts['maps']['unsupported_store'] == counts['trainers']['unsupported_store'] == 1

    save(path, {})
    with pytest.raises(ValueError, match='missing a recognized inventory'):
        collect_inventory(root, stage)


def test_excludes_game_executable_disguised_as_a_trainer(library):
    root, data, stage, catalog, _ = library
    path, _ = standard_trainer(data, catalog['games']['10'])
    raw = bytearray(path.read_bytes())
    struct.pack_into('<H', raw, 86, 0x0002)
    path.write_bytes(raw)
    packages, counts = collect_inventory(root, stage)
    assert packages == []
    assert counts['trainers']['unsupported_format'] == 1


def test_uses_local_pmtiles_selection_and_strips_image_source_secrets(library):
    root, data, stage, _, _ = library
    directory = game_map(data)
    save(directory / 'content.json', {'mapData': {'metadata': {
        'tileSource': {'type': 'pmtiles', 'url': 'https://host.invalid/asset?token=private'},
    }}})
    with (directory / 'tiles/map.pmtiles').open('wb') as out:
        writer = Writer(out)
        writer.write_tile(0, b'\x89PNG\r\n\x1a\nexample')
        writer.finalize({'tile_type': TileType.PNG, 'tile_compression': Compression.NONE}, {})
    save(directory / 'images.json', {'images': [{'available': True, 'path': 'maps/1/8/assets/photo.png',
                                                'url': 'https://host.invalid/photo.png?token=secret'}]})
    save(directory / 'assets/photo.png', b'\x89PNG\r\n\x1a\nexample')

    packages, counts = collect_inventory(root, stage)
    assert counts['maps']['included'] == 1
    files = packages[0]['files']
    assert 'map/tiles/map.pmtiles' in files and 'map/tiles/1/0/0.png' not in files
    assert json.loads(files['map/images.json'].read_bytes())['images'] == [
        {'available': True, 'path': 'assets/photo.png', 'url': '/photo.png'},
    ]
    assert 'private' not in files['map/content.json'].read_text()
    row = write_package(stage, {**{key: value for key, value in packages[0].items() if key != 'files'}, 'version': 1},
                        files)
    archive_path = stage / row['path']
    with ZipFile(archive_path) as archive:
        assert archive.getinfo('map/tiles/map.pmtiles').compress_type == ZIP_STORED
        assert archive.getinfo('map/assets/photo.png').compress_type == ZIP_STORED
    assert 'map/tiles/map.pmtiles' in extract_package(archive_path, stage / 'pmtiles-check', row)


def test_exports_typed_map_and_trainer_fields_without_nested_source_values(library):
    root, data, stage, catalog, _ = library
    private = {'sessionToken': 'must-not-export'}
    directory = game_map(data)
    save(directory / 'content.json', {'mapData': {'metadata': {
        'minZoom': 1, 'maxZoom': private, 'initialZoom': 2, 'backgroundColor': private,
        'tileSource': {'type': 'xyz', 'minZoom': 1, 'maxZoom': 3, 'tileSize': private},
    }}})
    save(directory / 'pins.geojson', {'features': [
        {'properties': {'title': 'Water', 'description': private, 'imageId': [private],
                        'gameCoords': {'x': 10, 'y': -20.25, 'z': 30, 'metadata': private}},
         'geometry': {'coordinates': [0.5, -0.25, private]}},
        {'properties': {'title': 'Marker', 'description': 'See https://user:must-not-export@map.invalid/help',
                        'gameCoords': [10, private, 30]},
         'geometry': {'coordinates': [private, 0]}},
    ]})
    save(directory / 'categories.json', {'categories': [
        {'externalId': 4, 'title': 'Quarry', 'description': [private], 'color': private,
         'visibleByDefault': private, 'displayOrder': 1},
        {'externalId': '5', 'title': 'Lake', 'description': 'See C:\\Users\\must-not-export',
         'color': '#fff', 'visibleByDefault': True},
    ], 'subcategories': [{'externalId': '6', 'categoryExternalId': '5', 'title': 'Dock', 'metadata': private}]})

    path, _ = standard_trainer(data, catalog['games']['10'])
    native_path = path.parent.parent / 'trainer.json'
    native = json.loads(native_path.read_bytes())
    native['blueprint']['cheats'][0].update({'metadata': private, 'args': {'step': 1, 'metadata': private},
                                            'hotkeys': [[16, 32]]})
    native['blueprint']['config']['activate'].update({'metadata': private, 'flags': 16})
    save(native_path, native)

    packages, _ = collect_inventory(root, stage)
    map_pack, trainer_pack = packages
    files = map_pack['files']
    content = json.loads(files['map/content.json'].read_bytes())
    assert content == {'mapData': {'metadata': {'minZoom': 1, 'initialZoom': 2,
                       'tileSource': {'minZoom': 1, 'maxZoom': 3, 'type': 'xyz', 'scheme': 'xyz'}}}}
    pins = json.loads(files['map/pins.geojson'].read_bytes())['features']
    assert pins[0]['properties'] == {'title': 'Water', 'gameCoords': {'x': 10, 'y': -20.25, 'z': 30}}
    assert pins[0]['geometry']['coordinates'] == [0.5, -0.25]
    assert pins[1]['properties'] == {'title': 'Marker'} and pins[1]['geometry'] is None
    categories = json.loads(files['map/categories.json'].read_bytes())
    assert categories['categories'] == [{'externalId': '4', 'title': 'Quarry', 'displayOrder': 1},
                                      {'externalId': '5', 'title': 'Lake', 'color': '#fff', 'visibleByDefault': True}]
    assert categories['subcategories'] == [{'externalId': '6', 'categoryExternalId': '5', 'title': 'Dock'}]
    folder, _ = unzip(trainer_pack, stage / 'typed-trainer')
    normalized = (folder / 'trainer.json').read_bytes()
    blueprint = json.loads(normalized)['blueprint']
    assert blueprint['cheats'][0]['hotkeys'] == [[16, 32]]
    assert blueprint['cheats'][0]['args'] == {'step': 1}
    assert blueprint['config'] == {'activate': {'flags': 16}}
    assert b'must-not-export' not in normalized
    assert all(b'must-not-export' not in file.read_bytes() for name, file in files.items()
               if name.endswith(('.json', '.geojson')))


def test_rejects_nested_values_in_runtime_control_fields(library):
    root, data, stage, catalog, _ = library
    path, _ = standard_trainer(data, catalog['games']['10'])
    native_path = path.parent.parent / 'trainer.json'
    native = json.loads(native_path.read_bytes())
    native['blueprint']['cheats'][0]['hotkeys'] = [[{'sessionToken': 'must-not-export'}]]
    save(native_path, native)

    packages, counts = collect_inventory(root, stage)
    assert packages == []
    assert counts['trainers']['unsupported_blueprint'] == 1


def test_scoped_inventory_reads_only_selected_titles_and_keeps_matching_variants(library, monkeypatch):
    root, data, stage, catalog, catalog_path = library
    catalog['titles']['2'] = {'id': '2', 'name': 'Other game', 'slug': 'other-game'}
    catalog['games']['11'] = raw_game('11', app_id='44')
    catalog['games']['12'] = {**raw_game('12', app_id='84'), 'titleId': '2'}
    catalog['maps'].append({'id': '9', 'titleId': '2'})
    save(catalog_path, catalog)
    standard_trainer(data, catalog['games']['10'])
    standard_trainer(data, catalog['games']['11'])
    owner_trainer(root)
    game_map(data)
    (root / 'Trainers/other-game/another-trainer').mkdir(parents=True)
    read_json = owner_inventory._json

    def guard(path, limit):
        relative = path.relative_to(root).as_posix()
        assert not relative.startswith(('data/library/games/2/', 'data/library/maps/2/', 'Trainers/other-game/'))
        return read_json(path, limit)

    monkeypatch.setattr(owner_inventory, '_json', guard)
    packs, summary = collect_inventory(root, stage, steam_app_ids=['44'])
    assert [pack['id'] for pack in packs] == ['map-1-8', 'owner-1-field-kit', 'trainer-1-3']
    assert all(pack['steam_app_ids'] == ['42', '44'] for pack in packs)
    assert summary['steam_app_ids'] == ['44'] and summary['selected_titles'] == 1
    assert summary['maps']['candidate'] == 1 and summary['trainers']['candidate'] == 2


@pytest.mark.parametrize(('scope', 'message'), [([], 'Enter 1 to'), (['42', '42'], 'repeats an ID'),
                                                (['4294967296'], '32-bit'), (['007'], '32-bit'),
                                                (['84'], 'absent from the local catalog'),
                                                (['42'], 'No eligible local packages')])
def test_scope_rejects_invalid_unknown_and_unusable_games(library, scope, message):
    root, _, stage, _, _ = library
    with pytest.raises(ValueError, match=message):
        collect_inventory(root, stage, steam_app_ids=scope)
