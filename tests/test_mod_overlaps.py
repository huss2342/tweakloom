"""Advisory overlap report between a game's trainers (multi-mod E7). Fictional files only."""
from __future__ import annotations

import hashlib
import json

from trainerctl import lua_describe, mod_store
from trainerctl.authoring import starter_trainer_manifest
from trainerctl.mod_overlaps import Site, compare, lua_targets, report, table_targets
from tools import mod_overlaps as tool

TOGGLE = {'kind': 'toggle', 'default': False}
FLOAT = {'kind': 'number', 'default': 100, 'min': 0, 'max': 1000, 'step': 0.5}
WHOLE = {'kind': 'number', 'default': 0, 'min': 0, 'max': 9999, 'step': 1}
CONTROLS = {'schema_version': 1, 'controls': [
    {'id': 'gold', 'label': 'Gold', 'description': '', 'required_benefits': [], 'bindings': ['gold'], 'value': WHOLE},
    {'id': 'health', 'label': 'Health', 'description': '', 'required_benefits': [], 'bindings': ['health'],
     'value': FLOAT},
    {'id': 'god-mode', 'label': 'God mode', 'description': '', 'required_benefits': [], 'bindings': ['god'],
     'value': TOGGLE},
], 'bindings': [{'id': 'gold', 'value': WHOLE}, {'id': 'health', 'value': FLOAT}, {'id': 'god', 'value': TOGGLE}]}
LOCATIONS = {'schema_version': 1, 'game_id': 'example-game', 'builds': {
    '555': {'bindings': {
        'gold': {'kind': 'value', 'type': 'i32', 'module': 'Game.exe', 'offset': '0x10'},
        'health': {'kind': 'value', 'type': 'f32', 'module': 'Game.exe', 'offset': '0x200', 'pointers': ['0x8', '0x18']},
        'god': {'kind': 'patch', 'module': 'Game.exe', 'pattern': '48 8B 05 ?? ?? ?? ?? 89',
                'original': '48 8B 05', 'patched': '90 90 90'},
    }},
    '556': {'bindings': {'gold': {'kind': 'value', 'type': 'i32', 'module': 'Game.exe', 'offset': '0x40'}}},
}}
TABLE = '''<?xml version="1.0" encoding="utf-8"?>
<CheatTable CheatEngineTableVersion="45">
  <CheatEntries>
    <CheatEntry><ID>1</ID><Description>"Gold"</Description><VariableType>4 Bytes</VariableType>
      <Address>"Game.exe"+10</Address></CheatEntry>
    <CheatEntry><ID>2</ID><Description>"Health"</Description><VariableType>Float</VariableType>
      <Address>"Game.exe"+200</Address><Offsets><Offset>18</Offset><Offset>8</Offset></Offsets></CheatEntry>
    <CheatEntry><ID>3</ID><Description>"God mode"</Description><VariableType>Auto Assembler Script</VariableType>
      <AssemblerScript>[ENABLE]
aobscanmodule(INJECT,Game.exe,48 8B 05 ?? ?? ?? ?? 89)
alloc(newmem,$1000)
newmem:
  nop
INJECT:
  jmp newmem
[DISABLE]
"Game.exe"+999:
  db 48 8B 05
</AssemblerScript></CheatEntry>
    <CheatEntry><ID>4</ID><Description>"Ammo"</Description><VariableType>4 Bytes</VariableType>
      <Address>PlayerBase</Address></CheatEntry>
  </CheatEntries>
</CheatTable>
'''


def lua_folder(path, locations=LOCATIONS):
    (path / 'src').mkdir(parents=True)
    (path / 'manifest.toml').write_text(starter_trainer_manifest('example-game', trainer_id=path.name.lower()
                                                                .replace(' ', '-')), encoding='utf-8')
    (path / 'controls.json').write_text(json.dumps(CONTROLS), encoding='utf-8')
    (path / 'locations.json').write_text(json.dumps(locations), encoding='utf-8')
    (path / 'src/main.lua').write_text('return {}\n', encoding='utf-8')
    return path


def table_file(tmp_path, text=TABLE):
    path = tmp_path / 'Field Kit.CT'
    path.write_text(text, encoding='utf-8')
    return path


def test_sites_compare_only_within_a_module_and_only_identical_chains_or_patterns():
    gold = Site('game.exe', ('offset', 0x10), (), 4)
    assert compare(gold, Site('game.exe', ('offset', 0x10), (), 4)) == ('same', 'exact')
    assert compare(gold, Site('game.exe', ('offset', 0x12), (), 1)) == ('overlap', 'exact')
    assert compare(gold, Site('game.exe', ('offset', 0x14), (), 4)) is None
    assert compare(gold, Site('other.dll', ('offset', 0x10), (), 4)) is None
    chain = Site('game.exe', ('offset', 0x200), (8, 0x18), 4)
    assert compare(chain, Site('game.exe', ('offset', 0x200), (8, 0x18), 4)) == ('same', 'exact')
    assert compare(chain, Site('game.exe', ('offset', 0x200), (8, 0x20), 4)) is None, 'may or may not meet at run time'
    assert compare(chain, Site('game.exe', ('offset', 0x200), (), 4)) is None
    pattern = Site('game.exe', ('pattern', (1, None, 2), 0), (), 3)
    assert compare(pattern, Site('game.exe', ('pattern', (1, None, 2), 2), (), None, False)) == ('overlap', 'likely')
    assert compare(pattern, Site('game.exe', ('pattern', (1, None, 3), 0), (), 3)) is None
    assert compare(pattern, gold) is None


def test_lua_targets_follow_controls_and_builds(tmp_path):
    folder = lua_folder(tmp_path / 'my')
    key = lambda identity: f'mod:fiction:{identity}'  # noqa: E731
    every = lua_targets('my-kit', folder, key, build=None)
    assert sorted((t.control_id, t.build) for t in every) == [
        ('mod:fiction:god-mode', '555'), ('mod:fiction:gold', '555'), ('mod:fiction:gold', '556'),
        ('mod:fiction:health', '555')]
    only = lua_targets('my-kit', folder, key, build='556')
    assert [(t.control_id, t.site.anchor) for t in only] == [('mod:fiction:gold', ('offset', 0x40))]


def test_managed_code_first_overlap_rechecks_the_source_it_passes_to_the_host(tmp_path):
    original = b'local mod = tweakloom.mod { name = "Fixture" }\nreturn mod.program()\n'
    source = tmp_path / 'mod.lua'
    source.write_bytes(original)
    approved = {'fixture': ('mod.lua', hashlib.sha256(original).hexdigest())}
    observed = []

    def describe(program):
        observed.append(program)
        return {'document': CONTROLS, 'locations': json.dumps(LOCATIONS)}

    mods = [('fixture', 'tweakloom-lua', tmp_path, 'mod.lua')]
    result = report(tmp_path, 'fiction', mods=mods, describe=describe, approved_sources=approved)
    assert not result['unchecked'] and observed == [original.decode()]
    source.write_bytes(original.replace(b'Fixture', b'Altered'))
    result = report(tmp_path, 'fiction', mods=mods, describe=describe, approved_sources=approved)
    assert result['unchecked'] == [{'modId': 'fixture', 'reason': 'unreadable'}]
    assert observed == [original.decode()]


def test_a_code_first_trainer_gives_the_same_targets_as_its_form_made_twin(tmp_path):
    key = lambda identity: f'mod:fiction:{identity}'  # noqa: E731
    form = lua_folder(tmp_path / 'form')
    code = lua_folder(tmp_path / 'code')
    (code / 'controls.json').unlink()
    (code / 'locations.json').unlink()
    (code / 'src/main.lua').write_text('local mod = tweakloom.mod { game = "example-game" }\nreturn mod.program()\n',
                                       encoding='utf-8')
    seen = []

    def describe(source):
        seen.append(source)
        return {'document': CONTROLS, 'locations': json.dumps(LOCATIONS)}
    targets = lambda folder: sorted((t.control_id, repr(t.site), t.build)  # noqa: E731
                                    for t in lua_targets('code-kit', folder, key, build=None, describe=describe))
    assert targets(code) == targets(form) and len(seen) == 1, 'the form-made twin is never described'
    twin = ('twin', 'tweakloom-lua', form, None)
    result = report(tmp_path, 'fiction', mods=[('code-kit', 'tweakloom-lua', code, None), twin], describe=describe)
    twins = report(tmp_path, 'fiction', mods=[('form-kit', 'tweakloom-lua', form, None), twin])
    assert len(result['overlaps']) == len(twins['overlaps']) == 3 and result['unchecked'] == []
    # Without a describer, or when the Lua has problems, the trainer is reported unchecked, never guessed.
    coded = [('code-kit', 'tweakloom-lua', code, None)]
    assert report(tmp_path, 'fiction', mods=coded)['unchecked'] == [{'modId': 'code-kit', 'reason': 'unreadable'}]

    def broken(source):
        raise lua_describe.DescribeError('LUA_PROBLEMS', [{'line': 1, 'code': 'script_failed', 'message': ''}])
    assert report(tmp_path, 'fiction', mods=coded, describe=broken)['unchecked'] == [
        {'modId': 'code-kit', 'reason': 'unreadable'}]


def test_table_entries_give_exact_addresses_and_guessed_injection_sites(tmp_path):
    targets, partial = table_targets('field-kit', table_file(tmp_path), lambda identity: f'mod:x:{identity}')
    sites = {t.name: t.site for t in targets}
    assert sites['Gold'] == Site('game.exe', ('offset', 0x10), (), 4, True)
    assert sites['Health'] == Site('game.exe', ('offset', 0x200), (8, 0x18), 4, False), 'offsets listed last link first'
    assert sites['God mode'].anchor[0] == 'pattern' and sites['God mode'].exact is False
    assert all(site.anchor != ('offset', 0x999) for site in sites.values()), '[DISABLE] is not where it writes'
    assert 'Ammo' not in sites and partial is True, 'a symbol address is known only at run time'
    assert {t.control_id for t in targets} >= {'mod:x:field-kit-1', 'mod:x:field-kit-2', 'mod:x:field-kit-3'}


def test_a_table_with_a_dtd_is_not_read(tmp_path):
    hostile = '<?xml version="1.0"?><!DOCTYPE x [<!ENTITY a "b">]><CheatTable/>'
    assert table_targets('t', table_file(tmp_path, hostile), str) == ([], True)


def test_report_pairs_added_lua_trainers_and_a_table(tmp_path):
    mine = lua_folder(tmp_path / 'library')
    other = lua_folder(tmp_path / 'other', {**LOCATIONS, 'builds': {'555': {'bindings': {
        'gold': {'kind': 'value', 'type': 'u8', 'module': 'game.EXE', 'offset': '0x11'}}}}})
    table_dir = tmp_path / 'table'
    table_dir.mkdir()
    table_file(table_dir)
    result = report(tmp_path, 'fiction',
                    mods=[('my-kit', 'tweakloom-lua', mine, None),
                          ('other-kit', 'tweakloom-lua', other, None), ('field-kit', 'cheat-engine-table', table_dir,
                                                                       'Field Kit.CT'),
                          ('community', 'trainerlib', tmp_path, 'binaries/x.dll')])
    assert result['ok'] and result['titleId'] == 'fiction'
    found = {(o['a']['modId'], o['a']['name'], o['b']['modId'], o['b']['name']): (o['kind'], o['certainty'])
             for o in result['overlaps']}
    assert found[('field-kit', 'Gold', 'my-kit', 'Gold')] == ('same', 'exact')
    assert found[('field-kit', 'Health', 'my-kit', 'Health')] == ('same', 'likely')
    assert found[('field-kit', 'God mode', 'my-kit', 'God mode')] == ('overlap', 'likely')
    assert found[('my-kit', 'Gold', 'other-kit', 'Gold')] == ('overlap', 'exact'), 'modules compare case-blind'
    my_gold = mod_store.control_key('fiction', 'my-kit', 'gold')
    assert any(o['b']['controlId'] == my_gold or o['a']['controlId'] == my_gold for o in result['overlaps'])
    assert {u['modId']: u['reason'] for u in result['unchecked']} == {'field-kit': 'runtime-entries',
                                                                     'community': 'opaque'}
    same_mod = [o for o in result['overlaps'] if o['a']['modId'] == o['b']['modId']]
    assert same_mod == [], 'a mod is never compared with itself'
    json.dumps(result, allow_nan=False)


def test_different_builds_never_pair_but_pattern_only_any_builds_do(tmp_path):
    mine = ('my-kit', 'tweakloom-lua', lua_folder(tmp_path / 'library'), None)
    later = lua_folder(tmp_path / 'later', {**LOCATIONS, 'builds': {'556': {'bindings': {
        'gold': {'kind': 'value', 'type': 'i32', 'module': 'Game.exe', 'offset': '0x10'}}}}})
    result = report(tmp_path, 'fiction', mods=[mine, ('later', 'tweakloom-lua', later, None)])
    assert result['overlaps'] == [], 'build 556 puts gold elsewhere in the other trainer'
    anywhere = lua_folder(tmp_path / 'any', {**LOCATIONS, 'builds': {'any': {'bindings': {
        'god': {'kind': 'patch', 'module': 'Game.exe', 'pattern': '48 8B 05 ?? ?? ?? ?? 89',
                'original': '48 8B 05', 'patched': 'C3 90 90'}}}}})
    result = report(tmp_path, 'fiction', mods=[mine, ('anywhere', 'tweakloom-lua', anywhere, None)])
    assert [(o['kind'], o['certainty']) for o in result['overlaps']] == [('same', 'exact')]
    assert report(tmp_path, 'fiction', build='556',
                  mods=[mine, ('anywhere', 'tweakloom-lua', anywhere, None)])['overlaps'] == []


def test_the_tool_reads_added_mods_through_the_store_without_needing_run_consent(tmp_path):
    lua = lua_folder(tmp_path / 'src-lua' / 'Other Kit')
    preview = mod_store.detect(lua)
    other = mod_store.add(tmp_path, 'fiction', lua, 'Other Kit', preview['sha256'])['id']
    table_dir = tmp_path / 'src-table'
    table_dir.mkdir()
    table = table_file(table_dir)
    preview = mod_store.detect(table)
    kit = mod_store.add(tmp_path, 'fiction', table, 'Field Kit', preview['sha256'])['id']
    result = tool.overlaps(tmp_path, 'fiction')
    assert result['ok'], result
    pairs = {(o['a']['modId'], o['b']['modId'], o['a']['name']) for o in result['overlaps']}
    assert (kit, other, 'Gold') in pairs or (other, kit, 'Gold') in pairs
    gold = next(o for o in result['overlaps'] if o['a']['name'] == 'Gold')
    assert {gold['a']['controlId'], gold['b']['controlId']} >= {mod_store.control_key('fiction', other, 'gold')}
    # A changed mod is listed, never read.
    (tmp_path / 'Trainers/fiction' / other / 'locations.json').write_text('{}', encoding='utf-8')
    changed = tool.overlaps(tmp_path, 'fiction')
    assert {'modId': other, 'reason': 'changed'} in changed['unchecked']
    assert all(other not in (o['a']['modId'], o['b']['modId']) for o in changed['overlaps'])
    assert tool.overlaps(tmp_path, 'Bad Title')['error']['code'] == 'INVALID_ID'
    assert tool.overlaps(tmp_path, 'fiction', 'x')['error']['code'] == 'INVALID_ID'
