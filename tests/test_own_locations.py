"""Location editing for the owner's own mod: the same rules as the owner host,
stale-revision safe, atomic, and runnable at every step. Fictional files only."""
from __future__ import annotations

import hashlib
import json
from pathlib import Path

import pytest

from trainerctl import authoring
from trainerctl.own_locations import (LOCATIONS_NAME, OwnLocationsError, check_location, parse_locations,
                                      read_locations, save_location, sync_managed_bindings)

ROOT = Path(__file__).resolve().parents[1]
CASES = ROOT / 'apps/trainer-host/tests/fixtures/location-cases.json'
EMPTY = hashlib.sha256(b'').hexdigest()
TOGGLE = {'kind': 'toggle', 'default': False}
WHOLE = {'kind': 'number', 'default': 0, 'min': 0, 'max': 9999, 'step': 1}
GOLD = {'kind': 'value', 'type': 'i32', 'module': 'Game.exe', 'offset': '1A2B0', 'pointers': ['10']}
GOD = {'kind': 'patch', 'module': 'GameAssembly.dll', 'pattern': '89 41 ?? 48 8B', 'offset': '0',
       'original': '89 41 10', 'patched': '90 90 90'}


def control(identifier, value, bindings=()):
    return {'id': identifier, 'label': identifier.title(), 'description': '', 'required_benefits': [],
            'bindings': list(bindings), 'value': value}


def write_controls(directory: Path, document: dict) -> str:
    text = authoring.validate_controls_document(document)
    (directory / 'controls.json').write_bytes(text.encode('utf-8'))
    return hashlib.sha256(text.encode('utf-8')).hexdigest()


@pytest.fixture
def trainer(tmp_path):
    directory = tmp_path / 'trainer'
    directory.mkdir()
    revision = write_controls(directory, {'schema_version': 1, 'controls': [
        control('gold', WHOLE), control('god-mode', TOGGLE),
        control('choice', {'kind': 'select', 'default': 'a', 'options': [{'value': 'a', 'label': 'A'}]}),
        control('scripted', TOGGLE, ['shared'])], 'bindings': [{'id': 'shared', 'value': TOGGLE}]})
    return directory, revision


def document(directory: Path) -> dict:
    return authoring.parse_controls((directory / 'controls.json').read_bytes())


def save(directory, controls_revision, locations_revision, control_id, build, location):
    return save_location(directory, directory / 'controls.json', controls_revision, locations_revision,
                         control_id, build, location, game_id='example-game')


def test_the_editor_and_the_host_share_every_location_rule():
    cases = json.loads(CASES.read_text(encoding='utf-8'))
    assert len(cases) >= 30
    for case in cases:
        problem = check_location(case['location'], case['spec'])
        actual = 'valid' if problem is None else 'mismatch' if problem[0] == 'location_type_mismatch' else 'invalid'
        assert actual == case['result'], case['name']


def test_a_first_location_creates_the_control_binding_and_the_file(trainer):
    directory, controls_revision = trainer
    view = read_locations(directory, document(directory))
    assert (view['revision'], view['builds'], view['managed']) == (EMPTY, {}, {})
    assert view['hand_written'] == ['scripted']
    saved = save(directory, controls_revision, EMPTY, 'gold', '1690000000', GOLD)
    controls = document(directory)
    gold = next(item for item in controls['controls'] if item['id'] == 'gold')
    assert gold['bindings'] == ['gold']
    assert {'id': 'gold', 'value': WHOLE} in controls['bindings']
    assert saved['builds'] == {'1690000000': {'gold': GOLD}}
    assert saved['managed'] == {'gold': 'gold'}
    data = (directory / LOCATIONS_NAME).read_bytes()
    assert saved['revision'] == hashlib.sha256(data).hexdigest()
    assert saved['controls_revision'] == hashlib.sha256((directory / 'controls.json').read_bytes()).hexdigest()
    assert parse_locations(data)['game_id'] == 'example-game'
    # A second build and a pattern-only entry for any build.
    again = save(directory, saved['controls_revision'], saved['revision'], 'god-mode', 'any', GOD)
    assert again['builds']['any'] == {'god-mode': GOD}
    assert set(again['managed']) == {'gold', 'god-mode'}


def test_stale_revisions_and_refusals_change_nothing(trainer):
    directory, controls_revision = trainer
    saved = save(directory, controls_revision, EMPTY, 'gold', '7', GOLD)
    before = {name: (directory / name).read_bytes() for name in ('controls.json', LOCATIONS_NAME)}
    refusals = [
        ((controls_revision, saved['revision'], 'gold', '7', GOLD), 'CONTROLS_CHANGED', None),
        ((saved['controls_revision'], EMPTY, 'gold', '7', GOLD), 'LOCATIONS_CHANGED', None),
        ((saved['controls_revision'], saved['revision'], 'nope', '7', GOLD), 'CONTROL_UNKNOWN', None),
        ((saved['controls_revision'], saved['revision'], 'choice', '7', GOLD), 'CONTROL_UNSUPPORTED', None),
        ((saved['controls_revision'], saved['revision'], 'scripted', '7', GOD), 'HAND_WRITTEN', None),
        ((saved['controls_revision'], saved['revision'], 'gold', 'v1.2', GOLD), 'BUILD_INVALID', None),
        ((saved['controls_revision'], saved['revision'], 'gold', 'any', GOLD), 'BUILD_INVALID', None),
        ((saved['controls_revision'], saved['revision'], 'gold', '7', GOD), 'LOCATION_INVALID', 'type'),
        ((saved['controls_revision'], saved['revision'], 'gold', '7', {**GOLD, 'offset': '-10', 'pointers': []}),
         'LOCATION_INVALID', 'offset'),
    ]
    for arguments, code, field in refusals:
        with pytest.raises(OwnLocationsError) as raised:
            save(directory, *arguments)
        assert (raised.value.code, raised.value.field) == (code, field), arguments
    assert {name: (directory / name).read_bytes() for name in before} == before


def test_removing_the_last_location_removes_the_file_and_the_binding(trainer):
    directory, controls_revision = trainer
    saved = save(directory, controls_revision, EMPTY, 'gold', '7', GOLD)
    saved = save(directory, saved['controls_revision'], saved['revision'], 'gold', '8', GOLD)
    one = save(directory, saved['controls_revision'], saved['revision'], 'gold', '7', None)
    assert one['builds'] == {'8': {'gold': GOLD}}
    assert one['managed'] == {'gold': 'gold'}, 'another build still locates it'
    none = save(directory, one['controls_revision'], one['revision'], 'gold', '8', None)
    assert none['builds'] == {} and none['revision'] == EMPTY
    assert not (directory / LOCATIONS_NAME).exists()
    gold = next(item for item in document(directory)['controls'] if item['id'] == 'gold')
    assert gold['bindings'] == [] and all(binding['id'] != 'gold' for binding in document(directory)['bindings'])


def test_read_reports_orphaned_and_mismatched_locations_without_refusing(trainer):
    directory, controls_revision = trainer
    saved = save(directory, controls_revision, EMPTY, 'gold', '7', GOLD)
    file = json.loads((directory / LOCATIONS_NAME).read_text(encoding='utf-8'))
    file['builds']['7']['bindings']['ghost'] = GOLD
    file['builds']['7']['bindings']['shared'] = GOLD
    (directory / LOCATIONS_NAME).write_bytes(json.dumps(file).encode('utf-8'))
    view = read_locations(directory, document(directory))
    assert view['orphaned'] == ['ghost']
    assert view['problems'] == [{'build': '7', 'binding': 'shared', 'code': 'location_type_mismatch'}]
    assert view['revision'] != saved['revision']


def test_a_damaged_or_duplicated_file_is_reported_not_rewritten(trainer):
    directory, controls_revision = trainer
    for text in (b'{"schema_version":1,"game_id":"example-game","builds":{"7":{"bindings":{}},"7":{"bindings":{}}}}',
                 b'\xef\xbb\xbf{}', b'{"schema_version":2,"game_id":"example-game","builds":{}}'):
        (directory / LOCATIONS_NAME).write_bytes(text)
        with pytest.raises(OwnLocationsError) as raised:
            read_locations(directory, document(directory))
        assert raised.value.code == 'LOCATIONS_INVALID'
        with pytest.raises(OwnLocationsError):
            save(directory, controls_revision, hashlib.sha256(text).hexdigest(), 'gold', '7', GOLD)
        assert (directory / LOCATIONS_NAME).read_bytes() == text


def test_sync_keeps_managed_bindings_equal_to_their_controls():
    document = {'schema_version': 1, 'controls': [
        control('gold', {'kind': 'number', 'default': 5, 'min': 0, 'max': 50, 'step': 5}, ['gold']),
        control('scripted', TOGGLE, ['shared'])],
        'bindings': [{'id': 'gold', 'value': WHOLE}, {'id': 'shared', 'value': TOGGLE},
                     {'id': 'removed-control', 'value': TOGGLE}]}
    synced = sync_managed_bindings(document)
    assert synced['bindings'] == [{'id': 'gold', 'value': document['controls'][0]['value']},
                                  {'id': 'shared', 'value': TOGGLE}]
    assert document['bindings'][0]['value'] == WHOLE, 'the input is not modified'
    authoring.validate_controls_document(synced)
