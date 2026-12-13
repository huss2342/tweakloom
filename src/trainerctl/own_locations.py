"""Where the owner's own controls live in memory: ``trainer/locations.json``.

This module owns every rule for that file on the Python side and mirrors the
owner host's parser (``apps/trainer-host/src/locations.rs``) exactly; one shared
case file (``apps/trainer-host/tests/fixtures/location-cases.json``) keeps the
two in step. The in-app editor calls only ``read_locations``, ``save_location``
and ``sync_managed_bindings``.

A control is *managed* when its only binding has the control's own ID; the
editor creates that binding the first time a location is saved, so no Lua is
needed. Controls with other bindings are *hand-written* and edited as files.

Two files change together without a transaction, so writes are ordered to be
runnable at every step: adding writes ``controls.json`` first, removing writes
``locations.json`` first. The host ignores locations of undeclared bindings and
treats declared bindings without a location as unavailable.
"""
from __future__ import annotations

import hashlib
import json
import math
import os
import re
import struct
import tempfile
from pathlib import Path

from . import authoring
from .files import require_plain_path

LOCATIONS_NAME = 'locations.json'
SCHEMA_VERSION = 1
ANY_BUILD = 'any'
MAX_FILE_BYTES = 512 * 1024
MAX_BUILDS = 256
MAX_POINTERS = 16
MAX_PATTERN = 128
MIN_PATTERN_BYTES = 4
MAX_PATCH = 64
MAX_MODULE = 255
MAX_HEX_DIGITS = 16
I64_MAX = (1 << 63) - 1
_BUILD_KEY = re.compile(r'(?:[0-9]{1,10}|any)\Z')
_HEX = re.compile(r'[0-9A-Fa-f]+\Z')
_BYTE = re.compile(r'[0-9A-Fa-f]{2}\Z')
VALUE_TYPES = ('bool', 'i8', 'u8', 'i16', 'u16', 'i32', 'u32', 'f32', 'f64')
_INTEGER_RANGE = {'i8': (-128, 127), 'u8': (0, 255), 'i16': (-32768, 32767), 'u16': (0, 65535),
                  'i32': (-2147483648, 2147483647), 'u32': (0, 4294967295)}
_VALUE_FIELDS = {'kind', 'type', 'module', 'offset', 'pattern', 'pointers'}
_PATCH_FIELDS = {'kind', 'module', 'offset', 'pattern', 'original', 'patched'}


class OwnLocationsError(Exception):
    """A fixed code, plus the owner's binding ID or the offending field when known."""

    def __init__(self, code: str, binding: str | None = None, field: str | None = None):
        super().__init__(code)
        self.code = code
        self.binding = binding
        self.field = field


def _signed_hex(text):
    if not isinstance(text, str) or not text:
        return None
    negative, digits = False, text
    if digits[0] in '+-':
        negative, digits = digits[0] == '-', digits[1:]
    if digits[:2] in ('0x', '0X'):
        digits = digits[2:]
    if not digits or len(digits) > MAX_HEX_DIGITS or not _HEX.fullmatch(digits):
        return None
    magnitude = int(digits, 16)
    if negative:
        return -magnitude if magnitude <= I64_MAX + 1 else None
    return magnitude if magnitude <= I64_MAX else None


def _pattern(text):
    if not isinstance(text, str):
        return None
    tokens = [token for token in text.split(' ') if token]
    if not tokens or len(tokens) > MAX_PATTERN:
        return None
    values = []
    for token in tokens:
        if token in ('?', '??'):
            values.append(None)
        elif _BYTE.fullmatch(token):
            values.append(int(token, 16))
        else:
            return None
    concrete = sum(value is not None for value in values)
    return values if concrete >= MIN_PATTERN_BYTES and values[0] is not None and values[-1] is not None else None


def _bytes(text):
    if not isinstance(text, str):
        return None
    tokens = [token for token in text.split(' ') if token]
    if not tokens or len(tokens) > MAX_PATCH or not all(_BYTE.fullmatch(token) for token in tokens):
        return None
    return bytes(int(token, 16) for token in tokens)


def _module(text):
    return (isinstance(text, str) and 0 < len(text) <= MAX_MODULE and text.strip() == text and '.' in text
            and not any(ord(c) < 32 or 0x7f <= ord(c) < 0xa0 or c in '/\\:' for c in text))


def _build_key(text):
    return (isinstance(text, str) and 0 < len(text) <= 128 and text.strip() == text
            and not any(ord(c) < 32 or 0x7f <= ord(c) < 0xa0 for c in text))


def _exact(value_type, number):
    if not isinstance(number, (int, float)) or isinstance(number, bool) or not math.isfinite(number):
        return False
    if value_type == 'f64':
        return True
    if value_type == 'f32':
        try:
            narrow = struct.unpack('<f', struct.pack('<f', number))[0]
        except OverflowError:
            return False
        return struct.pack('<d', narrow) == struct.pack('<d', float(number))
    low, high = _INTEGER_RANGE[value_type]
    return float(number).is_integer() and low <= number <= high


def check_location(location, value_spec=None):
    """``None`` when ``location`` is valid (and fits ``value_spec`` when given),
    else ``(code, field)`` with the host's codes."""
    if not isinstance(location, dict) or location.get('kind') not in ('value', 'patch'):
        return 'location_invalid', 'kind'
    kind = location['kind']
    if set(location) - (_VALUE_FIELDS if kind == 'value' else _PATCH_FIELDS):
        return 'location_invalid', 'kind'
    if kind == 'value' and location.get('type') not in VALUE_TYPES:
        return 'location_invalid', 'type'
    if not _module(location.get('module')):
        return 'location_invalid', 'module'
    if 'pattern' in location and location['pattern'] is not None:
        if _pattern(location['pattern']) is None:
            return 'location_invalid', 'pattern'
        if location.get('offset') is not None and _signed_hex(location['offset']) is None:
            return 'location_invalid', 'offset'
    elif location.get('offset') is None:
        return 'location_invalid', 'offset'
    else:
        offset = _signed_hex(location['offset'])
        if offset is None or offset < 0:
            return 'location_invalid', 'offset'
    if kind == 'value':
        pointers = location.get('pointers', [])
        if (not isinstance(pointers, list) or len(pointers) > MAX_POINTERS
                or any(_signed_hex(pointer) is None for pointer in pointers)):
            return 'location_invalid', 'pointers'
    else:
        original, patched = _bytes(location.get('original')), _bytes(location.get('patched'))
        if original is None:
            return 'location_invalid', 'original'
        if patched is None or len(patched) != len(original) or patched == original:
            return 'location_invalid', 'patched'
    if value_spec is not None and not _fits(location, value_spec):
        return 'location_type_mismatch', 'type'
    return None


def _fits(location, spec):
    kind = spec.get('kind') if isinstance(spec, dict) else None
    if location['kind'] == 'patch' or location.get('type') == 'bool':
        return kind == 'toggle'
    if kind not in ('number', 'slider'):
        return False
    value_type = location['type']
    if value_type in _INTEGER_RANGE and not float(spec.get('step', 0)).is_integer():
        return False
    return all(_exact(value_type, spec.get(field)) for field in ('default', 'min', 'max'))


def _pattern_only(location):
    return location.get('pattern') is not None and not location.get('pointers')


def _unique(pairs):
    result = {}
    for key, value in pairs:
        if key in result:
            raise ValueError('duplicate key')
        result[key] = value
    return result


def parse_locations(data: bytes) -> dict:
    """The whole file, checked exactly as the host checks it before selecting a build."""
    if not data or len(data) > MAX_FILE_BYTES or data.startswith(b'\xef\xbb\xbf'):
        raise OwnLocationsError('LOCATIONS_INVALID')
    try:
        file = json.loads(data.decode('utf-8'), object_pairs_hook=_unique,
                          parse_constant=lambda _: (_ for _ in ()).throw(ValueError()))
    except (ValueError, UnicodeDecodeError, RecursionError) as error:
        raise OwnLocationsError('LOCATIONS_INVALID') from error
    if (not isinstance(file, dict) or set(file) != {'schema_version', 'game_id', 'builds'}
            or type(file['schema_version']) is not int or file['schema_version'] != SCHEMA_VERSION
            or not isinstance(file['game_id'], str) or not isinstance(file['builds'], dict)
            or not file['builds'] or len(file['builds']) > MAX_BUILDS):
        raise OwnLocationsError('LOCATIONS_INVALID')
    for key, entry in file['builds'].items():
        if not _build_key(key) or not isinstance(entry, dict) or set(entry) != {'bindings'} \
                or not isinstance(entry['bindings'], dict):
            raise OwnLocationsError('LOCATIONS_INVALID')
        for binding, location in entry['bindings'].items():
            if not authoring.CONTROL_ID.fullmatch(binding) or len(binding) > 64:
                raise OwnLocationsError('LOCATIONS_INVALID', binding=binding)
            problem = check_location(location)
            if problem:
                raise OwnLocationsError('LOCATIONS_INVALID', binding=binding, field=problem[1])
            if key == ANY_BUILD and not _pattern_only(location):
                raise OwnLocationsError('LOCATIONS_INVALID', binding=binding, field='pattern')
    return file


def _revision(data: bytes) -> str:
    return hashlib.sha256(data).hexdigest()


def _read(path: Path, maximum: int) -> bytes:
    try:
        require_plain_path(path)
    except FileNotFoundError:
        return b''
    except ValueError as error:
        raise OwnLocationsError('WRITE_FAILED') from error
    if not path.exists():
        return b''
    if not path.is_file() or path.stat().st_nlink != 1:
        raise OwnLocationsError('WRITE_FAILED')
    with path.open('rb') as stream:
        data = stream.read(maximum + 1)
    if len(data) > maximum:
        raise OwnLocationsError('LOCATIONS_INVALID')
    return data


def _managed(document: dict) -> tuple[dict, list]:
    declared = {binding['id'] for binding in document['bindings']}
    managed, hand_written = {}, []
    for control in document['controls']:
        if control['bindings'] == [control['id']] and control['id'] in declared:
            managed[control['id']] = control['id']
        elif control['bindings']:
            hand_written.append(control['id'])
    return managed, hand_written


def _view(document: dict, data: bytes) -> dict:
    file = parse_locations(data) if data else None
    builds = {key: dict(entry['bindings']) for key, entry in (file or {}).get('builds', {}).items()}
    managed, hand_written = _managed(document)
    specs = {binding['id']: binding['value'] for binding in document['bindings']}
    orphaned, problems = set(), []
    for key, bindings in builds.items():
        for binding, location in bindings.items():
            if binding not in specs:
                orphaned.add(binding)
                continue
            problem = check_location(location, specs[binding])
            if problem:
                problems.append({'build': key, 'binding': binding, 'code': problem[0]})
    return {'revision': _revision(data), 'builds': builds, 'managed': managed, 'hand_written': hand_written,
            'orphaned': sorted(orphaned), 'problems': problems}


def read_locations(directory, controls_document: dict) -> dict:
    """The editor's view of one source directory's locations against its controls."""
    return _view(controls_document, _read(Path(directory) / LOCATIONS_NAME, MAX_FILE_BYTES))


def sync_managed_bindings(document: dict) -> dict:
    """Keep each managed binding's value equal to its control's value and drop
    bindings no control references (they can never be read or written)."""
    result = json.loads(json.dumps(document))
    controls = {control['id']: control for control in result['controls']}
    referenced = {binding for control in result['controls'] for binding in control['bindings']}
    bindings = []
    for binding in result['bindings']:
        if binding['id'] not in referenced:
            continue
        control = controls.get(binding['id'])
        if control is not None and control['bindings'] == [binding['id']]:
            binding = {'id': binding['id'], 'value': control['value']}
        bindings.append(binding)
    result['bindings'] = bindings
    return result


def _replace(path: Path, data: bytes | None) -> None:
    """Atomic replace (or removal when ``data`` is None) of one ordinary file."""
    try:
        if data is None:
            if path.exists():
                path.unlink()
            return
        handle, temporary = tempfile.mkstemp(prefix='.' + path.name + '.', suffix='.tmp', dir=path.parent)
        try:
            with os.fdopen(handle, 'wb') as stream:
                stream.write(data)
                stream.flush()
                os.fsync(stream.fileno())
            os.replace(temporary, path)
        except BaseException:
            try:
                os.unlink(temporary)
            except FileNotFoundError:
                pass
            raise
    except OSError as error:
        raise OwnLocationsError('WRITE_FAILED') from error


def _locations_bytes(file: dict) -> bytes | None:
    if not file['builds']:
        return None
    return (json.dumps(file, indent=2, ensure_ascii=False) + '\n').encode('utf-8')


def save_location(directory, controls_path, controls_revision: str, locations_revision: str, control_id: str,
                  build_key: str, location: dict | None, *, game_id: str) -> dict:
    """Set (or with ``None`` remove) one managed control's location for one build.

    Both revisions must still match the files on disk. Adding creates the
    control's own binding in ``controls.json`` first; removing the last location
    of a binding removes it from ``locations.json`` first and then the binding.
    """
    directory, controls_path = Path(directory), Path(controls_path)
    locations_path = directory / LOCATIONS_NAME
    controls_data = _read(controls_path, authoring.MAX_DOCUMENT_BYTES)
    if not controls_data or _revision(controls_data) != controls_revision:
        raise OwnLocationsError('CONTROLS_CHANGED')
    locations_data = _read(locations_path, MAX_FILE_BYTES)
    if _revision(locations_data) != locations_revision:
        raise OwnLocationsError('LOCATIONS_CHANGED')
    try:
        document = authoring.parse_controls(controls_data)
    except authoring.AuthoringError as error:
        raise OwnLocationsError('CONTROLS_CHANGED') from error
    control = next((item for item in document['controls'] if item['id'] == control_id), None)
    if control is None:
        raise OwnLocationsError('CONTROL_UNKNOWN')
    if control['value']['kind'] not in ('toggle', 'number', 'slider'):
        raise OwnLocationsError('CONTROL_UNSUPPORTED')
    if control['bindings'] not in ([], [control_id]):
        raise OwnLocationsError('HAND_WRITTEN')
    if not isinstance(build_key, str) or not _BUILD_KEY.fullmatch(build_key):
        raise OwnLocationsError('BUILD_INVALID')
    if location is not None:
        problem = check_location(location, control['value'])
        if problem:
            raise OwnLocationsError('LOCATION_INVALID', field=problem[1])
        if build_key == ANY_BUILD and not _pattern_only(location):
            raise OwnLocationsError('BUILD_INVALID')
    file = parse_locations(locations_data) if locations_data else {
        'schema_version': SCHEMA_VERSION, 'game_id': game_id, 'builds': {}}
    if file['game_id'] != game_id:
        raise OwnLocationsError('LOCATIONS_INVALID')
    builds = file['builds']
    if location is None:
        builds.get(build_key, {}).get('bindings', {}).pop(control_id, None)
    else:
        builds.setdefault(build_key, {'bindings': {}})['bindings'][control_id] = location
    file['builds'] = {key: entry for key, entry in builds.items() if entry['bindings']}
    still_used = any(control_id in entry['bindings'] for entry in file['builds'].values())
    updated = json.loads(json.dumps(document))
    target = next(item for item in updated['controls'] if item['id'] == control_id)
    target['bindings'] = [control_id] if still_used else []
    if still_used and not any(binding['id'] == control_id for binding in updated['bindings']):
        updated['bindings'].append({'id': control_id, 'value': control['value']})
    updated = sync_managed_bindings(updated)
    try:
        controls_text = authoring.validate_controls_document(updated).encode('utf-8')
    except authoring.AuthoringError as error:
        raise OwnLocationsError('LOCATIONS_INVALID', binding=control_id) from error
    new_locations = _locations_bytes(file)
    if new_locations is not None:
        parse_locations(new_locations)  # Never write what the host would refuse.

    def unchanged(path, revision, maximum):
        if _revision(_read(path, maximum)) != revision:
            raise OwnLocationsError('CONTROLS_CHANGED' if path == controls_path else 'LOCATIONS_CHANGED')

    # Re-check immediately before each replace; order keeps every step runnable.
    steps = [(controls_path, controls_text, controls_revision, authoring.MAX_DOCUMENT_BYTES),
             (locations_path, new_locations, locations_revision, MAX_FILE_BYTES)]
    if location is None:
        steps.reverse()
    for path, data, revision, maximum in steps:
        unchanged(path, revision, maximum)
        if path == controls_path and data == controls_data:
            continue
        _replace(path, data)
    view = _view(updated, b'' if new_locations is None else new_locations)
    view['controls_revision'] = _revision(controls_text if controls_text != controls_data else controls_data)
    return view
