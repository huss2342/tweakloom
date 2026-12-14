"""Likely memory overlaps between one game's trainers, before anything runs.

Advisory only: the page shows "these two change the same thing" so the owner
can decide; nothing here blocks a start (multi-mod phase B, E7). The running
host still asks before one trainer writes over another's change.

Read only. Nothing is executed, loaded or written, and no file is trusted
beyond its own parse. What can be compared:

- added Lua trainers: every location in ``locations.json``
  (module + offset, pattern + offset, pointer links, patches), per build;
- added Cheat Engine tables: address entries (``"module"+hex`` with offsets)
  exactly, and auto-assembler injection sites (``aobscanmodule``, ``define``,
  ``"module"+hex:``) as a best-effort guess;
- trainer packages, launch-only programs and anything unreadable: nothing; they
  are listed as unchecked so the page can say so.

Two sites are compared only within one module. Pointer chains match only when
the whole chain is identical; a pattern matches only an identical pattern. A
site whose width is unknown (an injection point) is taken as five bytes.
"""
from __future__ import annotations

from dataclasses import dataclass
import hashlib
import json
from pathlib import Path
import re
from xml.etree import ElementTree

from . import authoring, lua_describe
from .files import require_plain_path
from .mirror_catalog import read_ct_labels, slugify
from .own_locations import ANY_BUILD, OwnLocationsError, _pattern, _signed_hex, parse_locations

MAX_CT_BYTES = 8 * 1024 * 1024
MAX_SCRIPT_BYTES = 256 * 1024
MAX_SITES = 4096
#: An injection point's width when the script does not say: a near jump.
INJECTION_WIDTH = 5
WIDTHS = {'bool': 1, 'i8': 1, 'u8': 1, 'i16': 2, 'u16': 2, 'i32': 4, 'u32': 4, 'f32': 4, 'f64': 8}
CE_WIDTHS = {'byte': 1, '2 bytes': 2, '4 bytes': 4, '8 bytes': 8, 'float': 4, 'double': 8, 'binary': 1}
_CE_ADDRESS = re.compile(r'"?([A-Za-z0-9_.\- ]{1,120}\.(?:exe|dll))"?\s*\+\s*(?:0x)?([0-9A-Fa-f]{1,16})\Z', re.I)
_AOB = re.compile(r'aobscan(?:module)?\(\s*([A-Za-z_]\w{0,63})\s*,\s*(?:"?([A-Za-z0-9_.\- ]{1,120}\.(?:exe|dll))"?\s*,\s*)?'
                  r'([0-9A-Fa-f?* ]{2,1024})\)', re.I)
_DEFINE = re.compile(r'define\(\s*([A-Za-z_]\w{0,63})\s*,\s*"?([A-Za-z0-9_.\- ]{1,120}\.(?:exe|dll))"?\s*\+\s*'
                     r'(?:0x)?([0-9A-Fa-f]{1,16})\s*\)', re.I)
_SITE_LINE = re.compile(r'^\s*(?:"?([A-Za-z0-9_.\- ]{1,120}\.(?:exe|dll))"?\s*\+\s*(?:0x)?([0-9A-Fa-f]{1,16})|'
                        r'([A-Za-z_]\w{0,63})(?:\s*\+\s*(?:0x)?([0-9A-Fa-f]{1,8}))?)\s*:\s*$', re.I | re.M)


@dataclass(frozen=True)
class Site:
    module: str
    #: ('offset', n) or ('pattern', bytes-with-None, n)
    anchor: tuple
    pointers: tuple = ()
    width: int | None = None
    exact: bool = True


@dataclass(frozen=True)
class Target:
    mod_id: str
    control_id: str
    name: str
    site: Site
    build: str | None  # None: any build (a table names none)


def compare(a: Site, b: Site):
    """``None``, or ``('same'|'overlap', 'exact'|'likely')``."""
    if a.module != b.module:
        return None
    if a.pointers or b.pointers:
        if a.pointers != b.pointers or a.anchor != b.anchor:
            return None  # Different chains may or may not meet at run time.
        same = a.width == b.width
        return ('same' if same else 'overlap', 'exact' if a.exact and b.exact and same else 'likely')
    if a.anchor[0] != b.anchor[0]:
        return None
    if a.anchor[0] == 'pattern' and a.anchor[1] != b.anchor[1]:
        return None
    start_a, start_b = a.anchor[-1], b.anchor[-1]
    width_a, width_b = a.width or INJECTION_WIDTH, b.width or INJECTION_WIDTH
    if not (start_a < start_b + width_b and start_b < start_a + width_a):
        return None
    same = start_a == start_b and width_a == width_b
    exact = a.exact and b.exact and a.width is not None and b.width is not None
    return ('same' if same else 'overlap', 'exact' if exact else 'likely')


def _location_site(location: dict) -> Site:
    module = location['module'].lower()
    if location.get('pattern') is not None:
        offset = _signed_hex(location['offset']) if location.get('offset') is not None else 0
        anchor = ('pattern', tuple(_pattern(location['pattern'])), offset)
    else:
        anchor = ('offset', _signed_hex(location['offset']))
    if location['kind'] == 'patch':
        return Site(module, anchor, (), len(location['original'].split()))
    return Site(module, anchor, tuple(_signed_hex(p) for p in location.get('pointers', [])),
                WIDTHS[location['type']])


def _code_first_entry(directory: Path) -> Path | None:
    """A code-first project's Lua file: the manifest's entry point, else
    ``mod.lua``, else the folder's only top-level Lua file."""
    manifest = directory / 'manifest.toml'
    if manifest.exists():
        import tomllib
        require_plain_path(manifest)
        trainer = tomllib.loads(manifest.read_text(encoding='utf-8')).get('trainer', {})
        entry = trainer.get('entrypoint', 'src/main.lua') if isinstance(trainer, dict) else None
        return directory / entry if isinstance(entry, str) and entry.endswith('.lua') and '..' not in entry else None
    if (directory / 'mod.lua').exists():
        return directory / 'mod.lua'
    scripts = [path for path in directory.glob('*.lua') if path.is_file()]
    return scripts[0] if len(scripts) == 1 else None


def lua_targets(mod_id: str, directory: Path, key, *, build: str | None, describe=None,
                approved_source: tuple[str, str] | None = None) -> list[Target]:
    """One target per (control, binding, build) declared by a Lua project folder:
    its controls.json and locations.json, or (code-first, no controls.json) the
    declarations in its Lua file as ``describe`` reports them."""
    path = directory / 'locations.json'
    if (directory / authoring.OWNER_CONTROLS_NAME).exists() or describe is None:
        controls = authoring.read_controls(directory / authoring.OWNER_CONTROLS_NAME, single_link=True)
        locations = None
    else:
        entry = directory / approved_source[0] if approved_source else _code_first_entry(directory)
        if entry is None:
            raise ValueError('no Lua file')
        require_plain_path(entry)
        with entry.open('rb') as stream:
            raw = stream.read(authoring.MAX_LUA_BYTES + 1)
        if (approved_source is not None
                and (entry.relative_to(directory).as_posix(), hashlib.sha256(raw).hexdigest()) != approved_source):
            raise ValueError('approved Lua source changed')
        source = raw.decode('utf-8')
        if not lua_describe.is_code_first(source):
            raise ValueError('not code-first')
        described = describe(source)
        controls, locations = described['document'], described['locations']
    if locations is None:
        require_plain_path(path)
        locations = path.read_bytes()
    else:
        locations = locations.encode('utf-8')
    file = parse_locations(locations)
    owners: dict[str, list[dict]] = {}
    for control in controls['controls']:
        for binding in control['bindings']:
            owners.setdefault(binding, []).append(control)
    targets = []
    for build_key, entry in file['builds'].items():
        if build is not None and build_key not in (build, ANY_BUILD):
            continue
        for binding, location in entry['bindings'].items():
            site = _location_site(location)
            for control in owners.get(binding, []):
                targets.append(Target(mod_id, key(slugify(control['id']) or control['id']), control['label'],
                                      site, None if build_key == ANY_BUILD else build_key))
    return targets


def _ce_width(entry) -> int | None:
    kind = (entry.findtext('VariableType') or '').strip().lower()
    if kind in CE_WIDTHS:
        return CE_WIDTHS[kind]
    field = {'string': 'Length', 'array of byte': 'ByteLength'}.get(kind)
    if field and (entry.findtext(field) or '').strip().isdigit():
        return int(entry.findtext(field).strip()) or None
    return None


def _script_sites(script: str) -> list[Site]:
    """Best effort: where an auto-assembler [ENABLE] section writes."""
    enable = re.split(r'\[\s*DISABLE\s*\]', script, maxsplit=1, flags=re.I)[0][:MAX_SCRIPT_BYTES]
    labels: dict[str, tuple] = {}
    for name, module, pattern in _AOB.findall(enable):
        values = _pattern(' '.join('??' if token.strip('?*') == '' else token
                                   for token in pattern.replace('*', '?').split()))
        if module and values is not None:
            labels[name.lower()] = (module.lower(), ('pattern', tuple(values)))
    for name, module, offset in _DEFINE.findall(enable):
        labels[name.lower()] = (module.lower(), ('offset', int(offset, 16)))
    sites = []
    for module, offset, label, extra in _SITE_LINE.findall(enable):
        if module:
            sites.append(Site(module.lower(), ('offset', int(offset, 16)), (), None, False))
        elif label and label.lower() in labels:
            where, anchor = labels[label.lower()]
            shift = int(extra, 16) if extra else 0
            anchor = ('offset', anchor[1] + shift) if anchor[0] == 'offset' else ('pattern', anchor[1], shift)
            sites.append(Site(where, anchor, (), None, False))
    return sites


def table_entries(table: Path, raw: bytes | None = None):
    """``(entry, identity, name)`` for each labelled entry of a Cheat Engine table, in
    table order, with the same identities the mod store gives its controls; ``None``
    for a table that must not be parsed (too large, or declaring a DTD)."""
    require_plain_path(table)
    raw = table.read_bytes() if raw is None else raw
    if len(raw) > MAX_CT_BYTES or re.search(rb'<!(DOCTYPE|ENTITY)', raw, re.I):
        return None
    labels = {row['mod_id']: row for row in read_ct_labels(table)}
    root = ElementTree.fromstring(raw.decode('utf-8', 'replace'))
    stem = slugify(table.stem) or table.stem.lower()
    rows = []
    for entry in root.iter('CheatEntry'):
        if (entry.findtext('GroupHeader') or '').strip() == '1':
            continue
        entry_id = (entry.findtext('ID') or '').strip()
        row = labels.get(slugify(f'{stem}-{entry_id}') or f'{stem}-{entry_id}') if entry_id else None
        if row is not None:
            rows.append((entry, row['mod_id'], row['name']))
    return rows


def table_targets(mod_id: str, table: Path, key) -> tuple[list[Target], bool]:
    """Targets of a Cheat Engine table's entries, and whether any entry could not be read statically."""
    rows = table_entries(table)
    if rows is None:
        return [], True
    targets, partial = [], False
    for entry, identity, name in rows:
        control_id = key(identity)
        kind = (entry.findtext('VariableType') or '').strip().lower()
        if kind == 'auto assembler script':
            sites = _script_sites(entry.findtext('AssemblerScript') or '')
            partial |= not sites
        else:
            match = _CE_ADDRESS.fullmatch((entry.findtext('Address') or '').strip())
            if not match:
                partial = True  # A symbol or an address its Lua computes: known only at run time.
                continue
            # Cheat Engine lists a pointer's offsets last link first.
            offsets = [(node.text or '').strip() for node in entry.iterfind('Offsets/Offset')]
            pointers = tuple(reversed([int(text, 16) for text in offsets if re.fullmatch(r'[0-9A-Fa-f]{1,16}', text)]))
            sites = [Site(match.group(1).lower(), ('offset', int(match.group(2), 16)), pointers, _ce_width(entry),
                          not pointers)]
        targets.extend(Target(mod_id, control_id, name, site, None) for site in sites)
        if len(targets) > MAX_SITES:
            break
    return targets, partial


def overlaps(targets: list[Target]) -> list[dict]:
    """Strongest finding per pair of controls in different mods."""
    rank = {('same', 'exact'): 3, ('overlap', 'exact'): 2, ('same', 'likely'): 1, ('overlap', 'likely'): 0}
    found: dict[tuple, tuple] = {}
    for index, a in enumerate(targets):
        for b in targets[index + 1:]:
            if a.mod_id == b.mod_id or (a.build and b.build and a.build != b.build):
                continue
            result = compare(a.site, b.site)
            if result is None:
                continue
            first, second = sorted([a, b], key=lambda t: (t.mod_id, t.control_id))
            pair = (first.mod_id, first.control_id, second.mod_id, second.control_id)
            if pair not in found or rank[result] > rank[found[pair][0]]:
                found[pair] = (result, first, second)
    return [{'kind': kind, 'certainty': certainty,
             'a': {'modId': first.mod_id, 'controlId': first.control_id, 'name': first.name},
             'b': {'modId': second.mod_id, 'controlId': second.control_id, 'name': second.name}}
            for (kind, certainty), first, second in (found[pair] for pair in sorted(found))]


def report(root: Path, title: str, *, build: str | None = None, mods=None, describe=None,
           approved_sources: dict[str, tuple[str, str]] | None = None) -> dict:
    """Every comparable trainer of one title, compared pairwise.

    ``mods``: the added trainers as ``[(mod_id, format, folder, entry)]``. The
    tool supplies them, and ``describe`` for code-first Lua trainers
    (``lua_describe.describe`` through the host).
    """
    targets: list[Target] = []
    unchecked: list[dict] = []
    approved_sources = approved_sources or {}
    from .mod_store import control_key
    for mod_id, fmt, folder, entry in mods or []:
        key = (lambda m: lambda identity: control_key(title, m, identity))(mod_id)
        try:
            if fmt == 'tweakloom-lua':
                targets += lua_targets(mod_id, folder, key, build=build, describe=describe,
                                       approved_source=approved_sources.get(mod_id))
            elif fmt == 'cheat-engine-table':
                found, partial = table_targets(mod_id, folder / entry, key)
                targets += found
                if partial:
                    unchecked.append({'modId': mod_id, 'reason': 'runtime-entries'})
            else:
                unchecked.append({'modId': mod_id, 'reason': 'opaque'})
        except (OSError, ValueError, OwnLocationsError, authoring.AuthoringError, ElementTree.ParseError,
                lua_describe.DescribeError):
            unchecked.append({'modId': mod_id, 'reason': 'unreadable'})
    return {'ok': True, 'schemaVersion': 1, 'titleId': title, 'build': build,
            'overlaps': overlaps(targets[:MAX_SITES]), 'unchecked': unchecked}


def dumps(value: dict) -> str:
    return json.dumps(value, ensure_ascii=True, allow_nan=False, sort_keys=True, separators=(',', ':'))
