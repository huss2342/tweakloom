"""Convert the owner's recognized local Steam trainers and maps into feed inputs."""
from __future__ import annotations

from collections import Counter, defaultdict
import hashlib
import json
import os
from pathlib import Path, PurePosixPath
import re
from sys import float_info
from urllib.parse import unquote, urlsplit
from zipfile import ZIP_STORED, ZipFile, ZipInfo

from trainerctl import mod_store, trainer_plan
from trainerctl.datapacks import parse_map_label
from trainerctl.files import PlainDirectories
from trainerctl.library_layout import LIBRARY_ROOT, RAW_CATALOG_PATH
from trainerctl.mirror_map_tiles import effective_tile_source
from trainerctl.mirror_maps import MAX_ZOOM, _colour, _image_index, _loose_tiles, _pin_image, _pin_image_path, _unsafe

from format import (CHUNK, MAP_JSON_MAX_BYTES, MAP_METADATA_MAX_BYTES, MAP_METADATA_NAME,
                    MAP_PMTILES_NAME, MAX_FILES, MAX_PACKAGE_BYTES, PMTILES_HEADER_BYTES,
                    _label, _payload_path, canonical_json, ordinary_path, payload_file_limit,
                    validate_pmtiles_header)
from package_writer import CachedPinImage, raster_info
from trainerctl.sync_control import checkpoint


CATALOG_LIMIT = 64 << 20
SOURCE_ID = re.compile(r'[1-9][0-9]{0,19}')
STEAM_APP_ID = re.compile(r'[1-9][0-9]{0,9}')
MAX_SELECTED_APPS = 512
SHA256 = re.compile(r'[0-9a-fA-F]{64}')
TILE = re.compile(r'map/tiles/[0-9]{1,2}/[0-9]{1,8}/[0-9]{1,8}\.(?:png|webp|jpg|jpeg|avif)')
PRIVATE_REFERENCE = re.compile(
    r'(?i)\b[a-z][a-z0-9+.-]*://|\b[a-z]:[\\/]|\\\\|(?:^|[?&\s])'
    r'(?:access[_-]?key|api[_-]?key|token|password|secret)\s*='
)
BLOCKED_MARKERS = ('.quarantine', '.quarantined', '.blocked')


class Skipped(ValueError):
    """An identified source is ineligible. The code is safe for aggregate reporting."""


def _json(path: Path, limit: int) -> dict:
    with ordinary_path(path).open('rb') as source:
        raw = source.read(limit + 1)
    if not 1 <= len(raw) <= limit:
        raise Skipped('size_limit')
    try:
        value = json.loads(raw.decode('utf-8-sig'))
    except (ValueError, RecursionError) as exc:
        raise Skipped('invalid_metadata') from exc
    if not isinstance(value, dict):
        raise Skipped('invalid_metadata')
    return value


def _object(value: object) -> dict:
    return value if isinstance(value, dict) else {}


def _text_fields(record: dict, limits: dict[str, int]) -> dict[str, str]:
    text = {}
    for key, limit in limits.items():
        value = record.get(key)
        if isinstance(value, str) and not PRIVATE_REFERENCE.search(unquote(value)):
            text[key] = ''.join(char for char in value[:limit] if char.isprintable() or char in '\n\t')
        elif type(value) is int and key.endswith('Id') and 0 <= value <= 2**64 - 1:
            text[key] = str(value)
    return text


def _finite(value: object) -> bool:
    return type(value) in (int, float) and -float_info.max <= value <= float_info.max


def _source_id(value: object) -> bool:
    return isinstance(value, str) and SOURCE_ID.fullmatch(value) is not None


def _steam_app_id(value: object) -> bool:
    return isinstance(value, str) and STEAM_APP_ID.fullmatch(value) is not None and int(value) <= 0xffffffff


def validate_steam_scope(value: object) -> set[str] | None:
    if value is None:
        return None
    if (not isinstance(value, list) or not 1 <= len(value) <= MAX_SELECTED_APPS
            or not all(_steam_app_id(item) for item in value)):
        raise ValueError(f'Enter 1 to {MAX_SELECTED_APPS} Steam app IDs as positive 32-bit numeric strings.')
    if len(set(value)) != len(value):
        raise ValueError('The owner Steam app selection repeats an ID.')
    return set(value)


def _steam_ids(record: dict) -> list[str]:
    correlations = record.get('correlationIds')
    if record.get('platformId') != 'steam' or not isinstance(correlations, list):
        return []
    ids = set()
    for correlation in correlations:
        if isinstance(correlation, str) and correlation.startswith('steam:') and _steam_app_id(correlation[6:]):
            ids.add(correlation[6:])
    return sorted(ids, key=int)


def _label_text(value: object, limit: int, fallback: str) -> str:
    if not isinstance(value, str) or PRIVATE_REFERENCE.search(unquote(value)):
        return fallback
    clean = ' '.join(''.join(char if char.isprintable() else ' ' for char in value).split())
    return clean[:limit].strip() or fallback


def _package(package_id: str, title_id: str, title: str, name: str, ids: list[str], kind: str, files: dict) -> dict:
    if not 1 <= len(ids) <= 32:
        raise Skipped('unsupported_steam_ids')
    return {'id': package_id, 'game_id': f'title-{title_id}', 'title': title, 'name': name,
            'steam_app_ids': ids, 'kind': kind, 'files': files}


def _blocked_artifacts(library: Path) -> tuple[set[str], set[str]]:
    try:
        settings = _json(library / '_meta/os-blocked-artifacts.json', 1 << 20)
    except FileNotFoundError:
        return set(), set()
    entries = settings.get('entries')
    if not isinstance(entries, list) or any(not isinstance(row, dict) for row in entries):
        raise ValueError('The owner blocked-artifact policy is invalid.')
    return ({row['path'].replace('\\', '/').casefold() for row in entries if isinstance(row.get('path'), str)},
            {row['sha256'].lower() for row in entries if isinstance(row.get('sha256'), str)
             and SHA256.fullmatch(row['sha256'])})


def _check_blocked(path: Path, library: Path, digest: str, blocked: tuple[set[str], set[str]]) -> None:
    names, hashes = blocked
    if (digest in hashes or path.relative_to(library).as_posix().casefold() in names
            or any(os.path.lexists(f'{path}{suffix}') for suffix in BLOCKED_MARKERS)):
        raise Skipped('quarantined')


def _normalized_trainer(document: dict, game_id: str) -> bytes:
    blueprint = document.get('blueprint')
    controls, _ = trainer_plan._controls(blueprint, game_id)
    hosting = trainer_plan._hosting(blueprint)
    cheats = []
    for control in controls:
        entry = {key: control[key] for key in ('name', 'category', 'type', 'target', 'uuid', 'hotkeys', 'flags')}
        if control['hasDefaultValue']:
            entry['defaultValue'] = control['defaultValue']
        args = {key: control[key] for key in ('min', 'max', 'step') if key in control}
        if args:
            entry['args'] = args
        cheats.append(entry)
    normalized = {'blueprint': {'cheats': cheats, 'config': {'activate': {'flags': hosting['activationFlags']}}}}
    if document.get('supportedVersions') is not None:
        normalized['supportedVersions'] = trainer_plan._versions(document['supportedVersions'])
    return canonical_json(normalized)


def _trainer_archive(path: Path, name: str, format_name: str, entry: str,
                     payload: dict[str, tuple[Path | bytes, str | None]]) -> None:
    files = []
    total = 0
    # Stored entries are deterministic and avoid the importer's expansion-ratio limit.
    with ZipFile(path, 'x', compression=ZIP_STORED, allowZip64=False) as archive:
        for relative, (source, expected) in sorted(payload.items()):
            member = ZipInfo(f'files/{relative}')
            if isinstance(source, bytes):
                archive.writestr(member, source)
                size = len(source)
                digest = hashlib.sha256(source).hexdigest()
            else:
                hashed = hashlib.sha256()
                size = 0
                with ordinary_path(source).open('rb') as stream, archive.open(member, 'w') as out:
                    before = os.fstat(stream.fileno())
                    while chunk := stream.read(CHUNK):
                        size += len(chunk)
                        if total + size >= mod_store.MAX_BYTES:
                            raise Skipped('size_limit')
                        out.write(chunk)
                        hashed.update(chunk)
                    after = os.fstat(stream.fileno())
                digest = hashed.hexdigest()
                if size != before.st_size or before.st_mtime_ns != after.st_mtime_ns:
                    raise Skipped('source_changed')
            if expected is not None and digest != expected:
                raise Skipped('hash_mismatch')
            total += size
            files.append({'path': relative, 'bytes': size, 'sha256': digest})
        manifest = canonical_json({'schema': mod_store.PACKAGE_SCHEMA, 'version': mod_store.PACKAGE_VERSION,
                                   'name': mod_store.check_display_name(name), 'format': format_name,
                                   'entry': entry, 'files': files, 'origin': mod_store.ORIGIN_THIRD_PARTY,
                                   'derivedFrom': None, 'exported': {'utc': '1970-01-01T00:00:00Z'}})
        archive.writestr(ZipInfo(mod_store.PACKAGE_MANIFEST), manifest)
    if path.stat().st_size > mod_store.MAX_BYTES:
        raise Skipped('size_limit')


def _trainer_source(library: Path, title_id: str, game_id: str, ids: list[str], blocked: tuple):
    directory = library / 'games' / title_id / game_id
    native = _json(directory / 'trainer.json', mod_store.MAX_TRAINER_JSON)
    local_game = _json(directory / 'game.json', mod_store.MAX_TRAINER_JSON)
    trainer_id = native.get('id')
    args = native.get('loaderArgs')
    if (not _source_id(trainer_id) or not isinstance(args, dict) or args.get('trainerId') != trainer_id
            or native.get('gameId') != game_id or native.get('titleId') != title_id
            or local_game.get('id') != game_id or local_game.get('titleId') != title_id
            or _steam_ids(local_game) != ids):
        raise Skipped('identity_mismatch')
    if native.get('loader') != 'trainerlib':
        raise Skipped('unsupported_format')
    if native.get('quarantined') or native.get('status') == 'quarantined':
        raise Skipped('quarantined')
    if native.get('brokenCheatUuids') or native.get('broken') or native.get('status') == 'broken':
        raise Skipped('broken')
    digest = args.get('binaryHash')
    if not isinstance(digest, str) or not SHA256.fullmatch(digest):
        raise Skipped('hash_unavailable')
    digest = digest.lower()
    entry = f'binaries/Trainer_{trainer_id}_{digest[:10]}.dll'
    source = directory / entry
    _check_blocked(source, library, digest, blocked)
    with ordinary_path(source).open('rb') as stream:
        size = os.fstat(stream.fileno()).st_size
        head = stream.read(4096)
    if not 1 <= size < mod_store.MAX_BYTES:
        raise Skipped('size_limit')
    if mod_store._pe_kind(head) != 'dll':
        raise Skipped('unsupported_format')
    trainer_plan._pe_architecture(head)
    return trainer_id, digest, entry, source, _normalized_trainer(native, game_id)


def _owner_source(directory: Path, title_id: str, folder_title: str, blocked: tuple):
    document = _json(directory / mod_store.MOD_FILE, mod_store.MAX_MOD_JSON)
    mod_id = mod_store.check_mod_id(directory.name)
    if (document.get('schema') != mod_store.SCHEMA or type(document.get('version')) is not int
            or document['version'] != mod_store.VERSION):
        raise Skipped('invalid_metadata')
    if document.get('id') != mod_id or document.get('titleId') not in (folder_title, title_id):
        raise Skipped('identity_mismatch')
    name = mod_store.check_display_name(document.get('name'))
    entry, format_name = document.get('entry'), document.get('format')
    rows = document.get('files')
    if not isinstance(rows, list) or not 1 <= len(rows) <= mod_store.MAX_FILES:
        raise Skipped('invalid_metadata')
    # Match only supported runtime layouts, with no owner document, consent or helper EXEs.
    paths = {}
    decoded = []
    for row in rows:
        relative = row.get('path') if isinstance(row, dict) else None
        if (not isinstance(relative, str) or len(relative) > 512 or '\\' in relative
                or not all(mod_store._portable_part(part) for part in relative.split('/'))
                or len(relative.split('/')) > mod_store.MAX_DEPTH or relative.casefold() in paths):
            raise Skipped('invalid_metadata')
        paths[relative.casefold()] = relative
        decoded.append((relative, row))
    suffix = PurePosixPath(entry).suffix.lower() if isinstance(entry, str) else ''
    if format_name == 'cheat-engine-table' and suffix == '.ct' and len(decoded) == 1:
        allowed = {entry}
    elif format_name == 'trainerlib' and isinstance(entry, str) and re.fullmatch(r'binaries/[^/]+\.dll', entry, re.I):
        allowed = {'trainer.json', entry}
    elif format_name == 'tweakloom-lua' and isinstance(entry, str):
        allowed = {relative for relative, _ in decoded if relative.endswith('.lua') and
                   (('/' not in relative) or relative.startswith('src/'))}
        allowed.update({'manifest.toml', mod_store.authoring.OWNER_CONTROLS_NAME} & set(paths.values()))
    else:
        raise Skipped('unsupported_format')
    if entry not in allowed or allowed != set(paths.values()):
        raise Skipped('unsupported_format')

    payload = {}
    files = []
    total = 0
    for relative, row in decoded:
        source = directory / relative
        digest = row.get('sha256')
        if not isinstance(digest, str) or not SHA256.fullmatch(digest):
            raise Skipped('hash_unavailable')
        digest = digest.lower()
        if digest in blocked[1] or any(os.path.lexists(f'{source}{suffix}') for suffix in BLOCKED_MARKERS):
            raise Skipped('quarantined')
        size = ordinary_path(source).stat().st_size
        if size != row.get('bytes'):
            raise Skipped('source_changed')
        total += size
        if not 0 < size or total >= mod_store.MAX_BYTES:
            raise Skipped('size_limit')
        payload[relative] = (source, digest)
        files.append(mod_store._File(relative, source, size))
    description = mod_store._managed_description(mod_store._Inventory(directory, files), format_name)
    if description['entry'] != entry:
        raise Skipped('identity_mismatch')
    if format_name == 'trainerlib':
        source, expected = payload['trainer.json']
        raw = ordinary_path(source).read_bytes()
        if hashlib.sha256(raw).hexdigest() != expected:
            raise Skipped('hash_mismatch')
        payload['trainer.json'] = (_normalized_trainer(json.loads(raw), title_id), None)
    return mod_id, name, format_name, entry, payload


def _raster_source(directory: Path, name: str, plain: PlainDirectories, image_url: str | None):
    path = directory / name.removeprefix('map/')
    try:
        return path, raster_info(path, plain).st_size
    except ValueError:
        if not image_url:
            raise Skipped('unsafe_file') from None
    # Sync uses SHA-256 of the original URL for both filenames. Verify
    # the exact cache entry and account for all links before reading.
    digest = hashlib.sha256(image_url.encode()).hexdigest()
    if name != f'map/assets/{digest}.webp':
        raise Skipped('unsafe_file')
    cache = directory.parents[2] / '_assets/images' / digest[:2] / path.name
    pair = CachedPinImage(path, cache)
    try:
        return pair, raster_info(pair, plain).st_size
    except (ValueError, FileNotFoundError):
        raise Skipped('unsafe_file') from None


def _image_reference(value: object) -> str | None:
    if not isinstance(value, str) or len(value) > 1200:
        return None
    try:
        url = urlsplit(value)
    except ValueError:
        return None
    path = url.path if url.path.startswith('/') else f'/{url.path}'
    decoded = unquote(path)
    if (url.scheme not in ('', 'https', 'http') or url.username or url.password or ':' in decoded
            or _unsafe(decoded) or _pin_image_path(path.replace('{size}', '256')) is None):
        return None
    return path


def _game_coordinates(value: object) -> dict | list | str | None:
    if isinstance(value, dict):
        axes = {key: number for key in ('x', 'y', 'z') if _finite(number := value.get(key))}
        return axes if 'x' in axes and 'y' in axes else None
    if isinstance(value, list) and 2 <= len(value) <= 3 and all(_finite(number) for number in value):
        return value
    if isinstance(value, str) and len(value) <= 200 and re.fullmatch(r'[0-9eE.,+;\s-]+', value):
        return value.strip() or None
    return None


def _pin_records(document: dict) -> dict:
    features = document.get('features')
    if not isinstance(features, list):
        raise Skipped('invalid_metadata')
    records = []
    for feature in features:
        if not isinstance(feature, dict):
            continue
        source = _object(feature.get('properties'))
        props = _text_fields(source, {'title': 300, 'description': 2_000, 'externalId': 120,
                                      'subcategoryExternalId': 120, 'imageId': 120})
        if (image := _image_reference(source.get('imagePath'))) is not None:
            props['imagePath'] = image
        if (coords := _game_coordinates(source.get('gameCoords'))) is not None:
            props['gameCoords'] = coords
        points = _object(feature.get('geometry')).get('coordinates')
        geometry = None
        if isinstance(points, list) and len(points) >= 2 and all(_finite(point) for point in points[:2]):
            geometry = {'type': 'Point', 'coordinates': points[:2]}
        records.append({'type': 'Feature', 'geometry': geometry, 'properties': props})
    return {'type': 'FeatureCollection', 'features': records}


def _category_records(document: dict) -> dict:
    records = {}
    for key, limits in (
        ('categories', {'externalId': 120, 'title': 160, 'description': 400}),
        ('subcategories', {'externalId': 120, 'categoryExternalId': 120, 'title': 160}),
    ):
        rows = document.get(key)
        if not isinstance(rows, list):
            continue
        records[key] = []
        for row in rows:
            if not isinstance(row, dict):
                continue
            record = _text_fields(row, limits)
            if 'externalId' not in record:
                continue
            if key == 'categories':
                if _finite(order := row.get('displayOrder')):
                    record['displayOrder'] = order
                if isinstance(visible := row.get('visibleByDefault'), bool):
                    record['visibleByDefault'] = visible
                if isinstance(color := row.get('color'), str) and (color := _colour(color)) is not None:
                    record['color'] = color
            records[key].append(record)
    return records


def _zooms(metadata: object) -> dict:
    values = _object(metadata)
    return {key: value for key in ('minZoom', 'maxZoom', 'initialZoom')
            if _finite(value := values.get(key)) and 0 <= value <= MAX_ZOOM}


def _displayed_images(images: list[dict], pins: dict, directory: Path) -> list[dict]:
    # The source may keep several resolutions for every pin. Reuse the
    # offline renderer's exact URL/ID and resolution preference. Selected
    # files still pass the same path and size checks as every other asset.
    index = _image_index(images)
    selected = {_pin_image(pin['properties'], index, directory, lookup=lambda path: path)
                for pin in pins['features']}
    return [row for row in images if row['path'] in selected]


def _map_files(directory: Path, work: Path, title_id: str, row: dict) -> tuple[str, dict, int]:
    source_label = _json(directory / 'metadata.json', MAP_METADATA_MAX_BYTES)
    if (source_label.get('id', row['id']) != row['id']
            or source_label.get('titleId', title_id) != title_id):
        raise Skipped('identity_mismatch')
    label_data = _text_fields(source_label, {'name': 256, 'slug': 128})
    label = parse_map_label(canonical_json(label_data))
    manifest, content, selection, images = {}, {}, {}, {}
    for name, destination in (('tile-manifest.json', manifest), ('content.json', content),
                              ('tiles/source-selection.json', selection), ('images.json', images)):
        try:
            destination.update(_json(directory / name, MAP_JSON_MAX_BYTES))
        except FileNotFoundError:
            pass

    coverage = _object(manifest.get('coverage')).get('kind')
    metadata = _object(content.get('mapData')).get('metadata')
    source = effective_tile_source(metadata, coverage, selection)
    offline_source = _zooms(source)
    if type(tile_size := source.get('tileSize')) is int and 1 <= tile_size <= 8192:
        offline_source['tileSize'] = tile_size
    offline_metadata = _zooms(metadata)
    background = _object(metadata).get('backgroundColor')
    if isinstance(background, str) and (background := _colour(background)) is not None:
        offline_metadata['backgroundColor'] = background
    files = {}
    total = 0
    plain = PlainDirectories()

    def include(name: str, source=None) -> None:
        nonlocal total
        if not _payload_path('map', name) or name in files:
            raise Skipped('invalid_metadata')
        path, size = source or _raster_source(directory, name, plain, None)
        if not 1 <= size <= payload_file_limit(name) or len(files) >= MAX_FILES - 8:
            raise Skipped('size_limit')
        files[name] = path
        total += size

    pmtiles = directory / 'tiles/map.pmtiles'
    has_pmtiles = os.path.lexists(pmtiles)
    if has_pmtiles and (source.get('type') == 'pmtiles' or not source):
        include(MAP_PMTILES_NAME)
        with ordinary_path(pmtiles).open('rb') as stream:
            validate_pmtiles_header(stream.read(PMTILES_HEADER_BYTES), os.fstat(stream.fileno()).st_size)
        offline_source['type'] = 'pmtiles'
        offline_tiles = []
    else:
        if source.get('type') == 'pmtiles':
            raise Skipped('missing_raster')
        index = _loose_tiles(directory, source.get('scheme') == 'tms', source, manifest)
        listed = manifest.get('tiles')
        if isinstance(listed, list):
            expected = {entry.get('relativePath') for entry in listed if isinstance(entry, dict)
                        and entry.get('state') == 'available' and isinstance(entry.get('relativePath'), str)
                        and TILE.fullmatch('map/' + entry['relativePath'])}
            if expected - set(index.values()):
                raise Skipped('missing_raster')
        offline_tiles = []
        for key, relative in sorted(index.items()):
            name = f'map/{relative}'
            if not TILE.fullmatch(name):
                raise Skipped('invalid_metadata')
            include(name)
            offline_tiles.append({'key': key, 'relativePath': relative, 'state': 'available'})
        offline_source.update(type='xyz', scheme='xyz')

    local_images = []
    image_sources = {}
    image_rows = images.get('images')
    for record in image_rows if isinstance(image_rows, list) else ():
        if not isinstance(record, dict) or not record.get('available'):
            continue
        relative, url = record.get('path'), _image_reference(record.get('url'))
        if isinstance(relative, str) and relative.startswith(f'maps/{title_id}/{row["id"]}/'):
            relative = relative.split('/', 3)[3]
        if (isinstance(relative, str) and relative.startswith('assets/') and _payload_path('map', 'map/' + relative)
                and not _unsafe(unquote(relative)) and url is not None):
            local_images.append({'path': relative, 'url': url, 'available': True})
            if relative not in image_sources:
                image_sources[relative] = _raster_source(directory, 'map/' + relative, plain, record['url'])
    try:
        pins = _pin_records(_json(directory / 'pins.geojson', MAP_JSON_MAX_BYTES))
    except FileNotFoundError:
        pins = None
    asset_bytes = sum(size for _, size in image_sources.values())
    if pins and (len(files) + len(image_sources) >= MAX_FILES - 8 or total + asset_bytes >= MAX_PACKAGE_BYTES):
        local_images = _displayed_images(local_images, pins, directory)
    for image in local_images:
        name = 'map/' + image['path']
        if name not in files:
            include(name, image_sources[image['path']])
    try:
        include('map/thumbnail.webp')
    except FileNotFoundError:
        pass
    except Skipped as exc:
        # Sync may hard-link the optional preview to its artwork cache.
        # Leave linked files out of exports without losing the offline map.
        if str(exc) != 'unsafe_file':
            raise
    if not (offline_tiles or MAP_PMTILES_NAME in files or pins and pins['features']):
        raise Skipped('missing_raster')

    records = {MAP_METADATA_NAME: label, 'map/content.json': {
        'mapData': {'metadata': {**offline_metadata, 'tileSource': offline_source}},
    }, 'map/tile-manifest.json': {'coverage': {'kind': offline_source['type']}, 'tiles': offline_tiles,
                                 'summary': {'available': len(offline_tiles)}},
        'map/images.json': {'images': local_images}}
    if pins is not None:
        records['map/pins.geojson'] = pins
    try:
        categories = _json(directory / 'categories.json', MAP_JSON_MAX_BYTES)
    except FileNotFoundError:
        pass
    else:
        records['map/categories.json'] = _category_records(categories)
    if total >= MAX_PACKAGE_BYTES:
        # Raster assets are already compressed; the ZIP and record overhead still need room.
        raise Skipped('size_limit')
    for name, document in records.items():
        raw = canonical_json(document)
        if len(raw) > payload_file_limit(name):
            raise Skipped('size_limit')
        total += len(raw)
        staged = work / PurePosixPath(name).name
        with staged.open('xb') as destination:
            destination.write(raw)
        files[name] = staged
    return label['name'], files, total


def _stage_trainer(stage: Path, package_id: str, title_id: str, title: str, ids: list[str], name: str,
                   format_name: str, entry: str, payload: dict) -> dict:
    artifact = stage / f'{package_id}.tweakloom-mod'
    package = _package(package_id, title_id, title, name, ids, 'trainer', {mod_store.MANAGED_PACKAGE: artifact})
    _trainer_archive(artifact, name, format_name, entry, payload)
    return package


def _reason(summary: Counter, exc: Exception) -> None:
    if isinstance(exc, Skipped):
        summary[str(exc)] += 1
    elif isinstance(exc, FileNotFoundError):
        summary['missing'] += 1
    elif isinstance(exc, trainer_plan._PlanError):
        summary['unsupported_blueprint'] += 1
    elif isinstance(exc, OSError):
        summary['unreadable'] += 1
    else:
        summary['invalid_or_unsafe'] += 1


SOURCE_ERRORS = (OSError, ValueError, RecursionError, trainer_plan._PlanError, mod_store.ModStoreError)


def collect_inventory(root: Path, stage: Path, *, steam_app_ids: list[str] | None = None) -> tuple[list[dict], dict]:
    """Return packages and aggregate omissions from one quiescent owner Sync snapshot."""
    selected_apps = validate_steam_scope(steam_app_ids)
    library = ordinary_path(root / LIBRARY_ROOT, directory=True)
    stage = ordinary_path(stage, directory=True)
    raw = _json(library / RAW_CATALOG_PATH, CATALOG_LIMIT)
    titles, games, maps = (raw.get(key) for key in ('titles', 'games', 'maps'))
    if (not isinstance(titles, dict) or not titles or not isinstance(games, dict) or not games
            or not isinstance(maps, list) or any(len(section) > 50_000 for section in (titles, games, maps))):
        raise ValueError('The local catalog is missing a recognized inventory.')
    titles = {key: title for key, title in titles.items() if _source_id(key) and isinstance(title, dict)
              and title.get('id') == key}
    title_ids_by_slug = defaultdict(list)
    for key, title in titles.items():
        slug = title.get('slug')
        if isinstance(slug, str):
            title_ids_by_slug[slug].append(key)
    steam_titles = defaultdict(set)
    trainers, local, map_counts = Counter(), Counter(), Counter()
    variants = []
    for key, game in sorted(games.items()):
        if not _source_id(key) or not isinstance(game, dict) or game.get('id') != key:
            trainers['invalid_identity'] += 1
            continue
        title_id = game.get('titleId')
        ids = _steam_ids(game)
        if not _source_id(title_id) or title_id not in titles:
            trainers['invalid_identity'] += 1
            continue
        if ids:
            steam_titles[title_id].update(ids)
        if isinstance(game.get('trainer'), dict):
            variants.append((title_id, key, ids))

    selected_titles = None
    if selected_apps is not None:
        selected_titles = {title_id for title_id, ids in steam_titles.items() if ids & selected_apps}
        matched = {app_id for title_id in selected_titles for app_id in steam_titles[title_id]}
        if unknown := sorted(selected_apps - matched, key=int):
            raise ValueError(f'Steam app IDs absent from the local catalog: {", ".join(unknown)}.')

    blocked = _blocked_artifacts(library)
    groups = defaultdict(list)
    for title_id, key, ids in variants:
        checkpoint()
        if selected_titles is not None and title_id not in selected_titles:
            continue
        trainers['candidate'] += 1
        if not ids:
            trainers['unsupported_store'] += 1
            continue
        try:
            candidate = _trainer_source(library, title_id, key, ids, blocked)
        except SOURCE_ERRORS as exc:
            _reason(trainers, exc)
            continue
        groups[(title_id, candidate[0])].append((ids, candidate))

    def title_name(title_id: str) -> str:
        return _label_text(titles[title_id].get('name'), 150, f'Game {title_id}')

    packages = []
    payload_bytes = 0
    for (title_id, trainer_id), candidates in sorted(groups.items()):
        checkpoint()
        ids, (_, digest, entry, source, normalized) = candidates[0]
        if any((candidate[1], candidate[-1]) != (digest, normalized) for _, candidate in candidates[1:]):
            trainers['conflicting_identity'] += len(candidates)
            continue
        ids = sorted({app_id for variant, _ in candidates for app_id in variant}, key=int)
        trainers['duplicate'] += len(candidates) - 1
        game = title_name(title_id)
        try:
            package = _stage_trainer(stage, f'trainer-{title_id}-{trainer_id}', title_id,
                                     game, ids, _label_text(f'{game} trainer', 80, 'Trainer'),
                                     'trainerlib', entry, {'trainer.json': (normalized, None), entry: (source, digest)})
        except SOURCE_ERRORS as exc:
            _reason(trainers, exc)
            continue
        packages.append(package)
        trainers['included'] += 1
        payload_bytes += package['files'][mod_store.MANAGED_PACKAGE].stat().st_size

    manual = root / 'Trainers'
    if os.path.lexists(manual):
        ordinary_path(manual, directory=True)
        for title_folder in sorted(manual.iterdir()):
            matches = [title_folder.name] if title_folder.name in titles else title_ids_by_slug[title_folder.name]
            if selected_titles is not None and not selected_titles.intersection(matches):
                continue
            if not title_folder.is_dir():
                continue
            try:
                ordinary_path(title_folder, directory=True)
            except SOURCE_ERRORS as exc:
                _reason(local, exc)
                continue
            for directory in sorted(title_folder.iterdir()):
                if not directory.is_dir():
                    continue
                local['candidate'] += 1
                if len(matches) != 1 or not steam_titles.get(matches[0]):
                    local['unsupported_store'] += 1
                    continue
                title_id = matches[0]
                ids = sorted(steam_titles[title_id], key=int)
                try:
                    mod_id, name, format_name, entry, payload = _owner_source(directory, title_id,
                                                                            title_folder.name, blocked)
                    package_id = f'owner-{title_id}-{mod_id}'
                    if len(package_id) > 64:
                        package_id = 'owner-' + hashlib.sha256(package_id.encode('ascii')).hexdigest()[:48]
                    if any(package['id'] == package_id for package in packages):
                        raise Skipped('duplicate')
                    package = _stage_trainer(stage, package_id, title_id, title_name(title_id),
                                             ids, name, format_name, entry, payload)
                except SOURCE_ERRORS as exc:
                    _reason(local, exc)
                    continue
                packages.append(package)
                local['included'] += 1
                payload_bytes += package['files'][mod_store.MANAGED_PACKAGE].stat().st_size

    seen = set()
    for row in maps:
        checkpoint()
        if not isinstance(row, dict) or not _source_id(row.get('id')) or not _source_id(row.get('titleId')):
            map_counts['candidate'] += 1
            map_counts['invalid_identity'] += 1
            continue
        title_id, map_id = row['titleId'], row['id']
        if selected_titles is not None and title_id not in selected_titles:
            continue
        map_counts['candidate'] += 1
        key = (title_id, map_id)
        if key in seen:
            map_counts['duplicate'] += 1
            continue
        seen.add(key)
        ids = sorted(steam_titles[title_id], key=int)
        if not ids:
            map_counts['unsupported_store'] += 1
            continue
        package_id = f'map-{title_id}-{map_id}'
        work = stage / package_id
        work.mkdir()
        try:
            label, files, size = _map_files(library / 'maps' / title_id / map_id, work, title_id, row)
            label = _label_text(label, 96, 'Map')
            packages.append(_package(package_id, title_id, title_name(title_id), label, ids, 'map', files))
        except SOURCE_ERRORS as exc:
            _reason(map_counts, exc)
            continue
        map_counts['included'] += 1
        payload_bytes += size

    if any(not _label(package[field], 150) for package in packages for field in ('title', 'name')):
        raise ValueError('A package has an invalid display title.')
    scope = {}
    if selected_apps is not None:
        available = {app_id for package in packages for app_id in package['steam_app_ids']}
        if unavailable := sorted(selected_apps - available, key=int):
            raise ValueError(f'No eligible local packages for Steam app IDs: {", ".join(unavailable)}.')
        scope = {'steam_app_ids': sorted(selected_apps, key=int), 'selected_titles': len(selected_titles)}
    return sorted(packages, key=lambda entry: entry['id']), {
        'maps': dict(map_counts), 'trainers': dict(trainers), 'owner_trainers': dict(local), 'packages': len(packages),
        'source_payload_bytes': payload_bytes, **scope,
    }
