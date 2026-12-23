#!/usr/bin/env python3
"""Reindex local metadata and manual controls, then regenerate offline pages.

A smart refresh reuses the published catalog index and map pages when nothing
they were built from changed since the last full refresh, and re-renders only
the library page and dashboard (map pages link one stylesheet that every
refresh rewrites). When only map-page code changed, the index is kept and the
map pages are re-rendered from it. Any doubt runs the full refresh; ``--full``
forces it.
"""
import ast
from contextlib import closing
import copy
import itertools
import hashlib
import json
import os
from pathlib import Path
import re
import sqlite3
import stat
import subprocess
import sys
import time


ROOT = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(ROOT / 'src'))

from trainerctl import mirror_config
from trainerctl.catalog_publication import (INDEX_NAME, MANIFEST_NAME, CatalogPublication,
                                            CatalogPublicationError, PAGE_PARTIAL_EXIT, sha256_file)
from trainerctl.files import atomic_write_utf8, require_plain_path
from trainerctl.library_covers import COVERS_DIR, SYNC_GUARD, SYNC_GUARD_MAX_BYTES, acquire_lease, lease_held
from trainerctl.library_layout import DATAPACK_STATE, HARVEST_LOCK, REFRESH_RECEIPT, SYNC_LEASE_ENV, TITLE_IDENTITY_REGISTRY
from trainerctl.local_games import read_games
from trainerctl.mirror_catalog import UNIT_CACHE_NAME, MirrorCatalog, library_has_inputs
from trainerctl.mirror_maps import (MAP_PAGES_KEY_ENV, MAP_PAGES_RESTAMP_ENV, MAX_RESTAMP_SOURCES,
                                   current_map_pages, map_page_path, map_rows_digest)
from trainerctl.progress import Progress


SYNC_POLL_SECONDS = 30.0
# Sync Library runs its own refresh steps with --after-sync while it holds its
# lease, and names itself here (as for its cover step).
SYNC_PARENT_ENV = SYNC_LEASE_ENV
RECEIPT = REFRESH_RECEIPT
RECEIPT_SCHEMA = 6
BUILD_OPTIONS = ('build', '--maps', 'deep', 'browse')
# The index generator and the map-page generator (see _generator_code). Map
# pages carry their own script from mirror_maps.py and link the shared map
# stylesheet, which every refresh rewrites, so no ui/ file is an input.
# mirror_browser also renders the library page, so only the definitions map
# pages reach count there.
INDEX_MODULES = ('mirror_catalog', 'mirror_config')
PAGE_MODULES = ('mirror_maps', 'mirror_config')
# What writes a map page's bytes: rendering it and writing it, and every
# definition those reach. Which pages a refresh writes, in what order, how many
# processes, and re-stamping (its output is a fresh render's; see tests) are not
# page inputs, so changing them keeps every page.
PAGE_ROOTS = (('mirror_maps', 'render_map_page'), ('mirror_maps', '_write_map'))
SPLIT_MODULES = frozenset({'mirror_browser'})
PACKAGE_FILES = ('__init__', '__main__')
# What a refresh runs in cli.py: dispatch, settings and catalog, then build
# (index) or browse (map pages), plus build_parser's global options and its
# mirror-index subcommand.
CLI_SHARED = ('main', 'cmd_mirror_index', '_workbench_root', '_mirror_settings', '_mirror_catalog')
INDEX_CLI_ENTRIES = CLI_SHARED + ('_mirror_build',)
PAGE_CLI_ENTRIES = CLI_SHARED + ('_mirror_browse',)
CLI_SUBCOMMAND = 'mirror-index'
# Lines the catalog commands print with their phase times (cli._PhaseTimes).
PHASE_TIMES_PREFIX = 'phase times: '
MAX_TREE_ENTRIES = 20_000
TILE_BASE = re.compile(rb'"tileBase":"[^"]*?map-tiles/([0-9a-f]{24})/"')


class SyncActive(Exception):
    """Sync Library holds its workflow lease."""


class SyncLeaseMissing(Exception):
    """--after-sync, but the parent process is not a Sync Library holding its lease."""


class Doubt(Exception):
    """Something cannot be fingerprinted with certainty: refresh fully."""


class NoCatalog(Exception):
    """No published catalog to render the library page from."""


def _listing(directory, *, skip=frozenset()):
    """Direct entries as [kind, size, mtime_ns]; links are recorded, never followed.

    Each entry is stat'ed itself: NTFS updates the copies kept in a directory
    listing lazily, so listing data can lag behind a just-written file.
    """
    try:
        require_plain_path(directory)
        with os.scandir(directory) as entries:
            found = {}
            for entry in entries:
                if entry.name in skip:
                    continue
                info = os.lstat(entry.path)
                if stat.S_ISLNK(info.st_mode) or getattr(info, 'st_file_attributes', 0) & 0x400:
                    kind = 'link'
                else:
                    kind = 'dir' if stat.S_ISDIR(info.st_mode) else 'file'
                found[entry.name] = [kind, info.st_size if kind == 'file' else 0, info.st_mtime_ns]
    except FileNotFoundError:
        return {}
    return dict(sorted(found.items()))


def _tree(directory):
    """Every entry below a small source tree; links are recorded, never entered."""
    found, pending = {}, [Path(directory)]
    while pending:
        current = pending.pop()
        for name, entry in _listing(current).items():
            found[(current / name).relative_to(directory).as_posix()] = entry
            if len(found) > MAX_TREE_ENTRIES:
                raise Doubt(f'too many files to fingerprint under {Path(directory).name}')
            if entry[0] == 'dir':
                pending.append(current / name)
    return dict(sorted(found.items()))


def _file_state(path):
    try:
        require_plain_path(path)
        info = path.lstat()
    except FileNotFoundError:
        return None
    return [info.st_size, info.st_mtime_ns]


def _sha256(data):
    return hashlib.sha256(data).hexdigest()


def _package_module(package, name):
    """Bytes and syntax tree of one package module; Doubt when it cannot be read."""
    path = package / f'{name}.py'
    try:
        require_plain_path(path)
        data = path.read_bytes()
        return data, ast.parse(data, filename=str(path))
    except FileNotFoundError:
        raise Doubt(f'generator module {name}.py is missing') from None
    except (SyntaxError, ValueError) as exc:
        raise Doubt(f'generator module {name}.py does not parse ({type(exc).__name__})') from None


def _bindings(package, node):
    """(local name, module, symbol) for each trainerctl import; symbol None means the whole module."""
    if isinstance(node, ast.Import):
        return [(alias.asname or 'trainerctl', alias.name.split('.')[1], None)
                for alias in node.names if alias.name.startswith('trainerctl.')]
    if not isinstance(node, ast.ImportFrom):
        return []
    if node.level == 1:
        base = node.module
    elif node.level == 0 and node.module and node.module.split('.')[0] == 'trainerctl':
        base = node.module.partition('.')[2] or None
    elif node.level == 0:
        return []  # The standard library or a pinned dependency.
    else:
        raise Doubt('generator imports from outside its package')
    found = []
    for alias in node.names:
        local = alias.asname or alias.name
        if base is not None:
            found.append((local, base.split('.')[0], alias.name))
        elif (package / f'{alias.name}.py').exists():
            found.append((local, alias.name, None))  # `from . import module`
        else:
            found.append((local, '__init__', alias.name))  # `from . import __version__`
    return found


def _split_definitions(module, tree):
    """Top-level statements of a split module: definitions by name, import bindings, the rest."""
    definitions, rest = {}, []
    for index, node in enumerate(tree.body):
        if isinstance(node, (ast.FunctionDef, ast.AsyncFunctionDef, ast.ClassDef)):
            definitions.setdefault(node.name, []).append(node)
        elif isinstance(node, (ast.Assign, ast.AnnAssign, ast.AugAssign)):
            targets = node.targets if isinstance(node, ast.Assign) else [node.target]
            names = {item.id for target in targets for item in ast.walk(target) if isinstance(item, ast.Name)}
            if not names:
                rest.append(node)
            for name in names:
                definitions.setdefault(name, []).append(node)
        elif isinstance(node, (ast.Import, ast.ImportFrom)):
            continue
        elif (index == 0 and isinstance(node, ast.Expr) and isinstance(node.value, ast.Constant)
              and isinstance(node.value.value, str)):
            continue  # The module docstring.
        else:
            rest.append(node)
    return definitions, rest


def _segment(lines, node):
    first = min([node.lineno] + [decorator.lineno for decorator in getattr(node, 'decorator_list', [])])
    return '\n'.join(lines[first - 1:node.end_lineno]).encode('utf-8')


def _generator_code(root, *, by_value=True, parsed=None, pages='render'):
    """Exactly the code that writes index and map-page bytes, one digest per file or definition.

    ``index``: what `mirror-index build` runs, per module; ``pages``: the
    definitions that render and write a map page (PAGE_ROOTS). A change only
    under ``pages`` keeps the index. By value (the receipt's form): docstrings,
    comments and annotations do not count, and a literal constant counts by its
    value, wherever it is defined (see _module_value). Earlier receipt forms:
    ``pages='modules'`` (schema 5: the browse command and mirror_maps whole) and
    ``by_value=False`` (schemas 3 and 4: that, as source bytes).
    """
    package = Path(root) / 'src' / 'trainerctl'
    parsed = {} if parsed is None else parsed
    index = _closure_code(package, parsed, INDEX_MODULES, INDEX_CLI_ENTRIES, by_value=by_value)
    if by_value and pages == 'render':
        pages = _definition_code(root, PAGE_ROOTS, parsed=parsed)
    else:
        pages = _closure_code(package, parsed, PAGE_MODULES, PAGE_CLI_ENTRIES, by_value=by_value)
    return {'index': index, 'pages': {key: value for key, value in pages.items() if key not in index}}


def _loader(package, parsed):
    def load(module):
        if module not in parsed:
            parsed[module] = _package_module(package, module)
        return parsed[module]
    return load


def _closure_code(package, parsed, modules, cli_entries, *, by_value=True):
    """One digest per file or definition for the code these modules and cli functions run.

    Whole modules for ``modules`` and everything they import (function-level
    imports included); in SPLIT_MODULES only the definitions those reach, and what
    those definitions use; in cli.py only ``cli_entries``, plus the options its
    parser gives the refresh commands; and the package's __init__ and __main__.
    Everything else in the package (ui/ included) shapes only the library page,
    the dashboard and the shared map stylesheet, which every refresh rewrites.
    By value, a constant imported from a constants-only module (library_layout)
    is part of the importer's digest instead of bringing in that module.
    """
    whole, split, pending = set(), {}, []
    load = _loader(package, parsed)

    def need(module, symbol):
        if module in ('cli', '__main__'):
            # The command line is covered by CLI_ENTRIES; generator code importing it is unreviewed.
            raise Doubt(f'generator code imports {module}.py')
        if module in PACKAGE_FILES:
            return  # Hashed whole below; its own imports only run module code.
        if by_value and symbol is not None and symbol in (_layout_constants(load, module) or {}):
            return  # Counted by value where it is imported.
        if module in SPLIT_MODULES and symbol is not None and module not in whole:
            if symbol not in split.setdefault(module, set()):
                split[module].add(symbol)
                pending.append((module, symbol))
        elif module not in whole:
            whole.add(module)
            pending.append((module, None))

    for module in modules:
        need(module, None)
    touched = set()
    while pending:
        module, symbol = pending.pop()
        data, tree = load(module)
        if symbol is None:
            for node in ast.walk(tree):
                for _, target, name in _bindings(package, node):
                    need(target, name)
            continue
        definitions, rest = _split_definitions(module, tree)
        bindings = {local: (target, name) for node in tree.body for local, target, name in _bindings(package, node)}
        if module not in touched:
            touched.add(module)
            if rest:  # Other statements run on import, so they always count.
                split[module].add('<module>')
                pending.append((module, '<module>'))
        if symbol == '<module>':
            nodes = rest
        elif symbol in definitions:
            nodes = definitions[symbol]
        elif symbol in bindings:
            need(*bindings[symbol])  # A name this module only re-exports.
            continue
        else:
            raise Doubt(f'{module}.py defines no {symbol}')
        for node in nodes:
            for item in ast.walk(node):
                if isinstance(item, (ast.Import, ast.ImportFrom)):
                    for _, target, imported in _bindings(package, item):
                        need(target, imported)
                elif isinstance(item, ast.Name):
                    if item.id in definitions:
                        need(module, item.id)
                    elif item.id in bindings:
                        need(*bindings[item.id])

    keys = [f'{module}.py' for module in sorted(whole | set(PACKAGE_FILES))]
    for module, symbols in split.items():
        if module not in whole:
            definitions, rest = _split_definitions(module, load(module)[1])
            keys += [f'{module}.py:{name}' for name in sorted(symbols)
                     if (rest if name == '<module>' else definitions.get(name))]
    keys += [f'cli.py:{name}' for name in cli_entries]
    keys += [f'cli.py:build_parser {name}' for name in ('global', CLI_SUBCOMMAND)]
    return {key: _entry_digest(package, parsed, key, by_value=by_value) for key in sorted(keys)}


def _entry_digest(package, parsed, key, *, by_value=True):
    """The digest of one fingerprint entry ('module.py', 'module.py:name' or a cli.py part)."""
    load = _loader(package, parsed)
    file, _, name = key.partition(':')
    module = file[:-len('.py')]
    data, tree = load(module)
    if not name:
        return _value_digest(_module_value(load, tree)) if by_value else _sha256(data)
    if module == 'cli':
        functions = {node.name: node for node in tree.body
                     if isinstance(node, (ast.FunctionDef, ast.AsyncFunctionDef))}
        if name.startswith('build_parser '):
            nodes = _parser_parts(functions)[name[len('build_parser '):]]
        elif name in functions:
            nodes = [functions[name]]
        else:
            raise Doubt(f'cli.py defines no {name}')
        imported = {}
    else:
        definitions, rest = _split_definitions(module, tree)
        nodes = rest if name == '<module>' else definitions.get(name)
        if not nodes:
            raise Doubt(f'{module}.py defines no {name}')
        imported = _imported_values(load, tree, nodes) if by_value else {}
    if not by_value:
        lines = data.decode('utf-8').splitlines()
        return _sha256(b'\n'.join(_segment(lines, node) for node in nodes))
    return _value_digest({'statements': _dumps(nodes), 'imported': imported})


def _value_digest(payload):
    return _sha256(json.dumps(payload, sort_keys=True, separators=(',', ':')).encode('utf-8'))


def _is_docstring(node):
    return isinstance(node, ast.Expr) and isinstance(node.value, ast.Constant) and isinstance(node.value.value, str)


def _dumps(nodes):
    """Statements as syntax only: positions, comments and docstrings left out."""
    dumped = []
    for node in nodes:
        node = copy.deepcopy(node)
        for item in ast.walk(node):
            body = getattr(item, 'body', None)
            if (isinstance(item, (ast.FunctionDef, ast.AsyncFunctionDef, ast.ClassDef))
                    and body and _is_docstring(body[0])):
                item.body = body[1:] or [ast.Pass()]
        dumped.append(ast.dump(node, include_attributes=False))
    return dumped


def _literal(node):
    """(name, [type, repr]) for `NAME = <literal>` (or annotated); otherwise None."""
    if isinstance(node, ast.Assign) and len(node.targets) == 1:
        target, value = node.targets[0], node.value
    elif isinstance(node, ast.AnnAssign) and node.value is not None and node.simple:
        target, value = node.target, node.value
    else:
        return None
    if not isinstance(target, ast.Name) or not isinstance(value, ast.Constant):
        return None
    return target.id, [type(value.value).__name__, repr(value.value)]


def _layout_constants(load, module):
    """{name: value} of a module that only binds literal constants (each once); else None."""
    try:
        _, tree = load(module)
    except Doubt:
        return None
    constants = {}
    for index, node in enumerate(tree.body):
        if index == 0 and _is_docstring(node):
            continue
        literal = _literal(node)
        if literal is None or literal[0] in constants:
            return None
        constants[literal[0]] = literal[1]
    return constants


def _layout_import(load, node):
    """The constants of the constants-only package module an ImportFrom reads from, or None."""
    if not isinstance(node, ast.ImportFrom) or not node.module:
        return None
    if node.level == 1:
        module = node.module
    elif node.level == 0 and node.module.split('.')[0] == 'trainerctl':
        module = node.module.partition('.')[2]
    else:
        return None
    if not module or '.' in module or module in PACKAGE_FILES + ('cli',):
        return None
    return _layout_constants(load, module)


def _bound_once(tree):
    """Module-level names bound exactly once and never declared global in a function."""
    counts, declared = {}, set()

    def bind(name):
        counts[name] = counts.get(name, 0) + 1

    def visit(node):
        if isinstance(node, (ast.FunctionDef, ast.AsyncFunctionDef, ast.ClassDef)):
            bind(node.name)  # Any def reached here binds a module-level name.
            for item in ast.walk(node):
                if isinstance(item, (ast.Global, ast.Nonlocal)):
                    declared.update(item.names)
            return
        if isinstance(node, (ast.Lambda, ast.ListComp, ast.SetComp, ast.DictComp, ast.GeneratorExp)):
            return
        if isinstance(node, (ast.Import, ast.ImportFrom)):
            for alias in node.names:
                bind(alias.asname or alias.name.split('.')[0])
            return
        if isinstance(node, ast.Name) and isinstance(node.ctx, (ast.Store, ast.Del)):
            bind(node.id)
        for child in ast.iter_child_nodes(node):
            visit(child)

    for statement in tree.body:
        visit(statement)
    return {name for name, count in counts.items() if count == 1 and name not in declared}


def _imported_values(load, tree, nodes):
    """Values of constants-only-module names these nodes use, wherever they were imported."""
    values = {}
    imports = [item for item in ast.walk(tree) if isinstance(item, ast.ImportFrom)]
    inside = {id(sub) for node in nodes for sub in ast.walk(node)}
    used = {item.id for node in nodes for item in ast.walk(node) if isinstance(item, ast.Name)}
    for item in imports:
        layout = _layout_import(load, item)
        for alias in item.names if layout else ():
            local = alias.asname or alias.name
            if alias.name in layout and (local in used or id(item) in inside):
                values[local] = layout[alias.name]
    return values


def _module_value(load, tree):
    """A whole module by value: its statements without docstrings, its literal constants as values.

    A module-level name bound once to a literal, or imported once from a
    constants-only module, counts by its value, so moving a constant between the
    two changes nothing. A constants-only module imported inside a function
    counts by the values of the names imported there.
    """
    once = _bound_once(tree)
    constants, kept = {}, []
    for index, node in enumerate(tree.body):
        if index == 0 and _is_docstring(node):
            continue
        literal = _literal(node)
        if literal is not None and literal[0] in once:
            constants[literal[0]] = literal[1]
            continue
        layout = _layout_import(load, node)
        if layout is not None:
            names = []
            for alias in node.names:
                local = alias.asname or alias.name
                if alias.name in layout and local in once:
                    constants[local] = layout[alias.name]
                else:
                    names.append(alias)
            if not names:
                continue
            node = ast.ImportFrom(module=node.module, names=names, level=node.level)
        kept.append(node)
    nested = {}
    for statement in kept:
        for item in ast.walk(statement):
            layout = _layout_import(load, item)
            for alias in item.names if layout else ():
                if alias.name in layout:
                    nested[f'{item.module}:{alias.name}'] = layout[alias.name]
    return {'constants': constants, 'statements': _dumps(kept), 'nested': nested}


def _parser_parts(functions):
    """build_parser's global options and its mirror-index subcommand, as statements.

    A subcommand runs from its sub.add_parser(...) statement to the next one.
    """
    parser = functions.get('build_parser')
    if parser is None:
        raise Doubt('cli.py defines no build_parser')

    def subcommand(statement):
        value = statement.value if isinstance(statement, (ast.Assign, ast.Expr)) else None
        if (isinstance(value, ast.Call) and isinstance(value.func, ast.Attribute) and value.func.attr == 'add_parser'
                and value.args and isinstance(value.args[0], ast.Constant)):
            return value.args[0].value
        return None
    body = parser.body
    starts = [index for index, statement in enumerate(body) if subcommand(statement) is not None]
    chosen = [index for index in starts if subcommand(body[index]) == CLI_SUBCOMMAND]
    if not starts or len(chosen) != 1:
        raise Doubt(f'cli.py build_parser has no single {CLI_SUBCOMMAND} subcommand')
    end = next((index for index in starts if index > chosen[0]), len(body))
    return {'global': body[:starts[0]], CLI_SUBCOMMAND: body[chosen[0]:end]}


def _package_version(name):
    from importlib import metadata
    try:
        return metadata.version(name)
    except metadata.PackageNotFoundError:
        return None


def refresh_inputs(root):
    """Everything a full refresh reads that can change between refreshes.

    Library content is written only by Sync Library, which also rewrites its
    _meta indexes, manifests, state database and completeness record;
    settings, runtime and generator code are read directly. Cover art is left
    out: only the library page reads covers/, and every refresh re-renders it.
    """
    return {'code': _generator_code(root), **_library_inputs(root)}


def _library_inputs(root):
    """The inputs library rows and map pages read besides code: runtime, settings and the library."""
    source = Path(root) / 'data' / 'library'
    settings = Path(root) / '.workbench' / 'mirror.toml'
    try:
        require_plain_path(settings)
        mirror_toml = hashlib.sha256(settings.read_bytes()).hexdigest()
    except FileNotFoundError:
        mirror_toml = None
    state = source / DATAPACK_STATE
    try:
        require_plain_path(state)
        info = state.stat()
        if not stat.S_ISREG(info.st_mode) or info.st_nlink != 1 or info.st_size > 32 << 20:
            raise Doubt('invalid installed datapack state')
        datapack_state = sha256_file(state)
    except FileNotFoundError:
        datapack_state = None
    return {
        'runtime': {'python': sys.version, 'executable': sys.executable,
                    'pmtiles': _package_version('pmtiles'), 'options': list(BUILD_OPTIONS)},
        'settings': mirror_toml,
        'library': {'top': _listing(source, skip={COVERS_DIR}),
                    'meta': _listing(source / '_meta', skip={Path(SYNC_GUARD).name}),
                    'datapack_state': datapack_state, 'local_games': read_games(Path(root))},
    }


PAGE_CHECK_THREADS = 16


def _page_states(paths):
    """[size, mtime_ns] of each plain, single-link regular file by name; None for anything else."""
    def state(path):
        try:
            info = os.lstat(path)
        except OSError:
            return path.name, None
        if (stat.S_ISLNK(info.st_mode) or getattr(info, 'st_file_attributes', 0) & 0x400
                or not stat.S_ISREG(info.st_mode) or info.st_nlink != 1):
            return path.name, None
        return path.name, [info.st_size, info.st_mtime_ns]
    from concurrent.futures import ThreadPoolExecutor
    paths = list(paths)
    if len(paths) < 2:
        return dict(map(state, paths))
    with ThreadPoolExecutor(max_workers=min(PAGE_CHECK_THREADS, len(paths))) as pool:
        return dict(pool.map(state, paths))


def published_catalog(root, out, *, caches=None, recorded_pages=None):
    """The published index, every map page it needs, and their tile caches.

    ``caches`` names the cache entries to check; None scans the pages for them.
    A page whose size and time still equal ``recorded_pages`` (the receipt's,
    taken right after a full check of that page) is not opened again; every
    other page is checked in full.
    """
    out = Path(out)
    index, manifest = out / INDEX_NAME, out / 'manifest.json'
    require_plain_path(index)
    require_plain_path(manifest)
    document = json.loads(manifest.read_bytes())
    generation, checksum = document.get('generation_id'), document.get('index_sha256')
    if not isinstance(generation, str) or not isinstance(checksum, str):
        raise Doubt('the catalog manifest has no generation')
    if sha256_file(index) != checksum:
        raise Doubt('the catalog index does not match its manifest')
    connection = sqlite3.connect(f'{index.absolute().as_uri()}?mode=ro', uri=True)
    try:
        meta = connection.execute("SELECT value FROM meta WHERE key = 'generation_id'").fetchone()
        maps = [row[0] for row in connection.execute(
            'SELECT source_map_id FROM maps WHERE coverage_kind IS NOT NULL ORDER BY source_map_id')]
    finally:
        connection.close()
    if meta is None or meta[0] != generation:
        raise Doubt('the catalog index and manifest disagree')
    targets = {source_map_id: map_page_path(out, source_map_id) for source_map_id in maps}
    if targets:
        require_plain_path(next(iter(targets.values())).parent)
    states = _page_states(targets.values())
    recorded_pages = recorded_pages if isinstance(recorded_pages, dict) else {}
    unverified = [source_map_id for source_map_id, target in targets.items()
                  if caches is None or states.get(target.name) is None
                  or states[target.name] != recorded_pages.get(target.name)]
    admitted = current_map_pages(out, generation, unverified, threads=PAGE_CHECK_THREADS)
    pages, referenced = {}, set()
    for source_map_id, page in targets.items():
        if source_map_id in admitted and admitted[source_map_id] is None:
            raise Doubt(f'map page for map {source_map_id} is missing or from another index')
        if source_map_id in admitted:
            info = page.lstat()
            pages[page.name] = [info.st_size, info.st_mtime_ns]
        else:
            pages[page.name] = states[page.name]
        if caches is None:
            referenced.update(match.decode('ascii') for match in TILE_BASE.findall(page.read_bytes()))
    names = sorted(referenced if caches is None else caches)
    return {
        'generation': generation, 'index_sha256': checksum, 'manifest': _file_state(manifest),
        'pages': pages,
        'caches': {name: _file_state(out / 'map-tiles' / name / 'manifest.json') for name in names},
        'identities': _file_state(Path(root).joinpath(*TITLE_IDENTITY_REGISTRY.split('/'))),
    }


MAX_NAMED_DIFFERENCES = 6


def _differences(recorded, current, where=''):
    """Every path at which two fingerprints differ, in sorted order."""
    if isinstance(recorded, dict) and isinstance(current, dict):
        found = []
        for key in sorted(set(recorded) | set(current)):
            found += _differences(recorded.get(key), current.get(key), f'{where}/{key}' if where else key)
        return found
    return [] if recorded == current else [where or 'receipt']


def _named(found):
    """Differing paths named for a person: the first few, then how many more."""
    named = ', '.join(found[:MAX_NAMED_DIFFERENCES])
    return named if len(found) <= MAX_NAMED_DIFFERENCES else f'{named} and {len(found) - MAX_NAMED_DIFFERENCES} more'


def _difference(recorded, current):
    """The differing paths, named for a person (the first few), or None."""
    found = _differences(recorded, current)
    return _named(found) if found else None


LEGACY_RECEIPT_SCHEMA = 2
# Schema 3 hashed one flat code dict, with the ui files map pages then embedded.
FLAT_CODE_SCHEMA = 3
# Schema 4 split the code into index and pages, still hashed as source bytes.
BYTES_CODE_SCHEMA = 4
# Schema 5 hashed by value, with the browse command and mirror_maps whole as map-page code.
MODULE_VALUE_SCHEMA = 5
# What map pages embedded before they linked the shared stylesheet (schemas 2 and 3).
LEGACY_MAP_PAGE_UI = frozenset({'ui/dashboard.css', 'ui/mirror-browser.css', 'ui/library-controls.css'})


def _receipt_schema(path):
    try:
        require_plain_path(path)
        document = json.loads(Path(path).read_text(encoding='utf-8'))
    except (OSError, ValueError):
        return None
    return document.get('schema') if isinstance(document, dict) else None


def legacy_generator_code(root):
    """The schema-2 code fingerprint: one hash over every package file but other ui assets.

    It has no per-file hashes, but when it still matches, no package file has
    changed since that receipt, so the precise schema-3 entries match as well.
    """
    package = Path(root) / 'src' / 'trainerctl'
    digest = hashlib.sha256()
    count = 0
    for relative, entry in _tree(package).items():
        parts = relative.split('/')
        if entry[0] == 'dir' or '__pycache__' in parts or (parts[0] == 'ui' and relative not in LEGACY_MAP_PAGE_UI):
            continue
        if entry[0] == 'link':
            raise Doubt(f'generator source {relative} is a link')
        digest.update(relative.encode('utf-8') + b'\0' + (package / relative).read_bytes() + b'\0')
        count += 1
    return {'sha256': digest.hexdigest(), 'files': count}


def _legacy_inputs_match(root, receipt, inputs):
    """Why a schema-2 receipt cannot stand for these schema-3 inputs, or None when it provably can."""
    recorded = receipt.get('inputs')
    if not isinstance(recorded, dict):
        return 'the refresh receipt is unreadable or from another version'
    others = {key: value for key, value in inputs.items() if key != 'code'}
    changed = _difference({key: value for key, value in recorded.items() if key != 'code'}, others)
    if changed:
        return f'input changed: {changed}'
    try:
        legacy = legacy_generator_code(root)
    except (Doubt, OSError, ValueError) as exc:
        return _unfingerprinted(exc)
    if recorded.get('code') != legacy:
        return ('the refresh receipt predates per-file code tracking and src/trainerctl changed since it '
                'was written, so the changed file cannot be named')
    return None


SMART, PAGES, FULL = 'smart', 'pages', 'full'
ONE_TIME_STYLESHEET = ('map pages move to one shared stylesheet, so they are re-rendered once; '
                       'later style edits re-render only the library page')


# How far back a schema-3/4 receipt's sources are looked for in the file's history.
HISTORY_DEPTH = 64


def _git(root, *args):
    """A git command's stdout bytes, or None."""
    try:
        result = subprocess.run(['git', *args], cwd=root, capture_output=True, timeout=60, check=False)
    except (OSError, subprocess.SubprocessError):
        return None
    data = getattr(result, 'stdout', None)
    return data if getattr(result, 'returncode', 1) == 0 and isinstance(data, bytes) else None


def _committed_versions(root, relative):
    """The file's distinct committed contents, newest first (HEAD, then its history)."""
    commits = _git(root, 'log', f'--max-count={HISTORY_DEPTH}', '--format=%H', 'HEAD', '--', relative)
    found = []
    for commit in ['HEAD'] + (commits.decode('ascii', 'replace').split() if commits else []):
        data = _git(root, 'show', f'{commit}:{relative}')
        if data is not None and data not in found:
            found.append(data)
    return found


def _committed_sources(root, file, blobs):
    """Each committed version of a package module, as (bytes, tree), both line endings (lazily)."""
    if file not in blobs:
        blobs[file] = _committed_versions(root, f'src/trainerctl/{file}')
    for blob in blobs[file]:
        for data in dict.fromkeys((blob, blob.replace(b'\r\n', b'\n').replace(b'\n', b'\r\n'))):
            try:
                yield data, ast.parse(data)
            except (SyntaxError, ValueError):
                continue


def _recorded_code_view(root, recorded_inputs, inputs, schema):
    """An older receipt's code, recomputed in today's form from the very sources it recorded.

    Each module the receipt fingerprinted is the current file when that still
    gives every recorded entry of it, or else a committed version (git history)
    that does. Today's digests are then computed over those sources. An entry
    is None (changed) when its module cannot be established, when only some
    definitions of it were recorded and it is not one of them, or when a
    recorded constants-only module changed (its values reached digests unseen).
    """
    view = dict(recorded_inputs)
    code = recorded_inputs.get('code')
    code = code if isinstance(code, dict) else {}
    if isinstance(code.get('index'), dict) and isinstance(code.get('pages'), dict):
        recorded = {**code['index'], **code['pages']}
    else:
        recorded = {key: value for key, value in code.items() if isinstance(value, (str, type(None)))}
    by_value = schema >= MODULE_VALUE_SCHEMA
    package = Path(root) / 'src' / 'trainerctl'
    current = {}
    load = _loader(package, current)
    files = {}
    for key in recorded:
        file = key.partition(':')[0]
        if file.endswith('.py') and '/' not in file:
            files.setdefault(file, []).append(key)
    sources, whole, verified, blobs = {}, set(), set(), {}
    layout_changed = False
    for file, keys in files.items():
        module = file[:-len('.py')]
        try:
            candidates = [load(module)]
        except Doubt:
            candidates = []
        found = None
        for candidate in itertools.chain(candidates, _committed_sources(root, file, blobs)):
            trial = dict(current)
            trial[module] = candidate
            try:
                if all(_entry_digest(package, trial, key, by_value=by_value) == recorded[key] for key in keys):
                    found = candidate
                    break
            except Doubt:
                continue
        if found is None:
            layout_changed = layout_changed or (file in recorded and _layout_constants(load, module) is not None)
            continue
        sources[module] = found
        if file in recorded:
            whole.add(module)
        else:
            verified.update(keys)
    try:
        today = _generator_code(root, parsed=dict(sources))
    except (Doubt, OSError, ValueError):
        today = {'index': {}, 'pages': {}}

    def known(key):
        return not layout_changed and (key.partition(':')[0][:-len('.py')] in whole or key in verified)
    view['code'] = {side: {key: (today[side].get(key) if known(key) else None) for key in inputs['code'][side]}
                    for side in ('index', 'pages')}
    return view


def _rekey_units(out, old_key, new_key):
    """Index units recorded under an older receipt's key stay usable when its code is equal by value."""
    if not old_key or not new_key or old_key == new_key:
        return
    path = Path(out) / UNIT_CACHE_NAME
    try:
        require_plain_path(path)
        with closing(sqlite3.connect(path)) as db:
            row = db.execute("SELECT value FROM meta WHERE key = 'key'").fetchone()
            stored = json.loads(row[0]) if row else None
            if isinstance(stored, list) and len(stored) == 5 and stored[1] == old_key:
                stored[1] = new_key
                db.execute("UPDATE meta SET value = ? WHERE key = 'key'", (json.dumps(stored),))
                db.commit()
    except (OSError, ValueError, sqlite3.Error):
        pass  # The units are then just not reused.


def refresh_plan(root, out, receipt_path, *, migrate=False):
    """Return (path, reason, inputs, outputs, library_unchanged, pages_unchanged) for the next refresh.

    ``smart``: nothing the index and map pages were built from changed; keep
    both. ``pages``: only map-page code changed; keep the verified index and
    re-render its map pages. ``full``: anything else, with the reason; then
    ``library_unchanged`` says the verified published index was built from
    this very library (only code changed), so the index build
    may reuse its library rows unchecked, and ``pages_unchanged`` adds that no
    map-page code changed either, so its pages may be re-stamped when the new
    index has the same map rows. A schema-2, -3 or -4 receipt still counts when
    it provably describes these inputs; with ``migrate`` a smart refresh then
    rewrites it as the current schema.
    """
    try:
        require_plain_path(receipt_path)
        receipt = json.loads(Path(receipt_path).read_text(encoding='utf-8'))
    except FileNotFoundError:
        receipt = None
    except (OSError, ValueError):
        receipt = False
    try:
        inputs = refresh_inputs(root)
    except (Doubt, OSError, ValueError) as exc:
        return FULL, _unfingerprinted(exc), None, None, False, False
    if receipt is None:
        return FULL, 'no receipt from an earlier full refresh', inputs, None, False, False
    schema = receipt.get('schema') if isinstance(receipt, dict) else None
    if schema not in (RECEIPT_SCHEMA, MODULE_VALUE_SCHEMA, BYTES_CODE_SCHEMA, FLAT_CODE_SCHEMA,
                      LEGACY_RECEIPT_SCHEMA):
        return FULL, 'the refresh receipt is unreadable or from another version', inputs, None, False, False
    path, reason, library_unchanged, pages_unchanged = SMART, None, False, False
    if schema == LEGACY_RECEIPT_SCHEMA:
        reason = _legacy_inputs_match(root, receipt, inputs)
        if reason:
            return FULL, reason, inputs, None, False, False
    else:
        recorded_inputs = receipt.get('inputs')
        if not isinstance(recorded_inputs, dict):
            return FULL, 'the refresh receipt is unreadable or from another version', inputs, None, False, False
        if schema in (FLAT_CODE_SCHEMA, BYTES_CODE_SCHEMA, MODULE_VALUE_SCHEMA):
            recorded_inputs = _recorded_code_view(root, recorded_inputs, inputs, schema)
        found = _differences(recorded_inputs, inputs)
        if (migrate and schema in (BYTES_CODE_SCHEMA, MODULE_VALUE_SCHEMA, RECEIPT_SCHEMA)
                and not any(item.startswith(('code/index/', 'runtime', 'settings')) for item in found)):
            # The index code is equal by value to that build's: units it recorded under the
            # older key (all index code) are valid under the current one.
            try:
                _rekey_units(out, _units_key_v1(receipt['inputs']), units_key(root, inputs))
            except (KeyError, TypeError, AttributeError):
                pass
        if any(not item.startswith('code/pages/') for item in found):
            path, reason = FULL, f'input changed: {_named(found)}'
            # 'labs' is the retired owner-project part of receipts written before it was
            # removed: its disappearance leaves the library as it was.
            library_unchanged = all(item.startswith(('labs/', 'labs', 'code/pages/', 'code/index/')) for item in found)
            pages_unchanged = library_unchanged and not any(item.startswith('code/pages/') for item in found)
            if not library_unchanged:
                return FULL, reason, inputs, None, False, False
        elif found:
            path, reason = PAGES, f'map page code changed: {_named(found)}'
    if path != FULL and schema == FLAT_CODE_SCHEMA and LEGACY_MAP_PAGE_UI & set(receipt['inputs'].get('code') or {}):
        # Map pages from that code embed their styles: re-render them once to link the shared stylesheet.
        path, reason = PAGES, f'{reason}; {ONE_TIME_STYLESHEET}' if reason else ONE_TIME_STYLESHEET
    recorded = receipt.get('outputs')
    try:
        if not isinstance(recorded, dict) or not isinstance(recorded.get('caches'), dict):
            raise Doubt('the refresh receipt lists no published catalog')
        outputs = published_catalog(root, out, caches=recorded['caches'], recorded_pages=recorded.get('pages'))
    except Doubt as exc:
        return FULL, reason if path == FULL else str(exc), inputs, None, False, False
    except (OSError, ValueError, TypeError, sqlite3.Error) as exc:
        return (FULL, reason if path == FULL else f'cannot verify the published catalog ({type(exc).__name__})',
                inputs, None, False, False)
    changed = _difference(recorded, outputs)
    if changed:
        return (FULL, reason if path == FULL else
                f'published catalog changed since the last full refresh: {changed}', inputs, None, False, False)
    if path == SMART and schema != RECEIPT_SCHEMA and migrate:
        try:
            atomic_write_utf8(receipt_path, json.dumps({'schema': RECEIPT_SCHEMA, 'inputs': inputs,
                                                        'outputs': outputs}, indent=1, sort_keys=True))
        except (OSError, ValueError):
            pass  # The older receipt stays, and the next refresh checks it the same way.
    return path, reason, inputs, outputs, library_unchanged, pages_unchanged


def smart_refresh_check(root, out, receipt_path, *, migrate=False):
    """Return (reason, inputs, outputs). No reason: the published catalog is reusable as is."""
    path, reason, inputs, outputs, *_ = refresh_plan(root, out, receipt_path, migrate=migrate)
    return (None if path == SMART else reason), inputs, outputs if path == SMART else None


# What a recorded index unit (one title's art, one games folder, one map) depends
# on in code: how the build names and feeds units (_build_*), their derivation,
# the unit bookkeeping, and everything those reach.
# Other index code (meta, roll-up, publication) can change and the
# recorded units stay reusable. The mirror root a catalog resolves is part of
# the key mirror_catalog stores (_unit_key), so __init__ need not be.
UNIT_ROOTS = tuple(('mirror_catalog', name) for name in (
    'MirrorCatalog._build_titles', 'MirrorCatalog._build_games', 'MirrorCatalog._build_maps',
    'MirrorCatalog._title_art', 'MirrorCatalog._games_folder',
    'MirrorCatalog._map_unit', 'MirrorCatalog._source_states', 'MirrorCatalog._sources_unchanged',
    'MirrorCatalog._previous_units', 'MirrorCatalog._write_units', 'MirrorCatalog._unit_key', '_Units'))


def _unit_code(root):
    """By-value digests of every definition UNIT_ROOTS reach (Doubt: no units are recorded or reused)."""
    return _definition_code(root, UNIT_ROOTS)


def _runtime_walk(node):
    """ast.walk without annotations: a name only used to annotate does not run as code here."""
    skipped = set()
    for item in ast.walk(node):
        annotations = []
        if isinstance(item, (ast.FunctionDef, ast.AsyncFunctionDef)):
            annotations.append(item.returns)
            arguments = item.args
            annotations += [argument.annotation for argument in (
                *arguments.posonlyargs, *arguments.args, *arguments.kwonlyargs, arguments.vararg, arguments.kwarg)
                if argument is not None]
        elif isinstance(item, ast.AnnAssign):
            annotations.append(item.annotation)
        for annotation in annotations:
            if annotation is not None:
                skipped.update(id(sub) for sub in ast.walk(annotation))
    return [item for item in ast.walk(node) if id(item) not in skipped]


def _definition_code(root, roots, *, parsed=None):
    """By-value digests of every definition the roots reach, across the package.

    Methods are followed through `self.name`; module-level names, imports and
    statements that run on import as for _closure_code; a class named outright
    counts whole; annotations are not followed. Any doubt raises Doubt.
    """
    package = Path(root) / 'src' / 'trainerctl'
    load = _loader(package, {} if parsed is None else parsed)
    found, pending, seen = {}, list(roots), set()

    def need(module, name):
        if module in ('cli', '__main__'):
            raise Doubt(f'traced code imports {module}.py')
        if name is not None and name in (_layout_constants(load, module) or {}):
            return  # Counted by value where it is used.
        if name is None:  # A whole module: every definition and its import-time code.
            definitions, _ = _split_definitions(module, load(module)[1])
            pending.extend((module, item) for item in definitions)
            name = '<module>'
        pending.append((module, name))

    while pending:
        module, name = pending.pop()
        if (module, name) in seen:
            continue
        seen.add((module, name))
        _, tree = load(module)
        definitions, rest = _split_definitions(module, tree)
        bindings = {local: (target, symbol) for node in tree.body for local, target, symbol in _bindings(package, node)}
        if rest:
            pending.append((module, '<module>'))
        if (module, '<imports>') not in seen:
            # Modules this one imports run their import-time statements too.
            seen.add((module, '<imports>'))
            for target, _ in set(bindings.values()):
                if target == '__main__':
                    raise Doubt(f'traced code imports {target}.py')
                if target not in ('cli',) and (target, '<module>') not in seen:
                    pending.append((target, '<module>'))
        owner, _, member = name.partition('.')
        methods = {}
        if member:
            classes = [node for node in definitions.get(owner, []) if isinstance(node, ast.ClassDef)]
            if len(classes) != 1:
                raise Doubt(f'{module}.py defines no class {owner}')
            methods = {node.name: node for node in classes[0].body
                       if isinstance(node, (ast.FunctionDef, ast.AsyncFunctionDef))}
            if member == '<class>':
                header = copy.copy(classes[0])
                header.body = [node for node in classes[0].body if node not in methods.values()] or [ast.Pass()]
                nodes = [header]
            elif member in methods:
                nodes = [methods[member]]
                pending.append((module, f'{owner}.<class>'))
            else:
                raise Doubt(f'{module}.py defines no {name}')
        elif name == '<module>':
            nodes = rest
        elif name in definitions:
            nodes = definitions[name]
        elif name in bindings:
            need(*bindings[name])  # A name this module only re-exports.
            continue
        else:
            raise Doubt(f'{module}.py defines no {name}')
        if not nodes:
            continue
        found[f'{module}.py:{name}'] = _value_digest({'statements': _dumps(nodes),
                                                     'imported': _imported_values(load, tree, nodes)})
        for node in nodes:
            for item in _runtime_walk(node):
                if isinstance(item, (ast.Import, ast.ImportFrom)):
                    for _, target, symbol in _bindings(package, item):
                        need(target, symbol)
                elif isinstance(item, ast.Name):
                    if item.id in definitions:
                        need(module, item.id)
                    elif item.id in bindings:
                        need(*bindings[item.id])
                elif (member and isinstance(item, ast.Attribute) and isinstance(item.value, ast.Name)
                      and item.value.id in ('self', 'cls') and item.attr in methods):
                    need(module, f'{owner}.{item.attr}')
    return dict(sorted(found.items()))


def units_key(root, inputs):
    """What an index build's recorded library units depend on besides their files; None if unknown."""
    if inputs is None:
        return None
    try:
        code = _unit_code(root)
    except (Doubt, OSError, ValueError):
        return None
    basis = {'units': code, 'runtime': inputs['runtime'], 'settings': inputs['settings']}
    return hashlib.sha256(json.dumps(basis, sort_keys=True).encode('utf-8')).hexdigest()


def pages_key(root, inputs):
    """What every recorded map page depends on besides its own row and files (mirror_maps.MAP_PAGES_KEY_ENV).

    The by-value page code (_page_code), runtime and settings; None if unknown.
    """
    if inputs is None:
        return None
    try:
        code = _page_code(root)
    except (Doubt, OSError, ValueError):
        return None
    return _digest({'pages': code, 'runtime': inputs['runtime'], 'settings': inputs['settings']})


def _units_key_v1(inputs):
    """The key builds used before UNIT_ROOTS: all index code (for re-keying their units once)."""
    basis = {'code': inputs['code']['index'], 'runtime': inputs['runtime'], 'settings': inputs['settings']}
    return hashlib.sha256(json.dumps(basis, sort_keys=True).encode('utf-8')).hexdigest()


def _map_rows_digest(out):
    """map_rows_digest of the published index, or None."""
    index = Path(out) / INDEX_NAME
    try:
        require_plain_path(index)
        with closing(sqlite3.connect(f'{index.absolute().as_uri()}?mode=ro', uri=True)) as db:
            return map_rows_digest(db)
    except (OSError, ValueError, sqlite3.Error):
        return None


def _published_generation(out):
    try:
        manifest = Path(out) / MANIFEST_NAME
        require_plain_path(manifest)
        return json.loads(manifest.read_bytes()).get('generation_id')
    except (OSError, ValueError, AttributeError):
        return None


def _unfingerprinted(exc):
    return f'cannot fingerprint the library inputs ({exc or type(exc).__name__})'


def write_receipt(root, out, receipt_path, inputs):
    """Record a completed full refresh; inputs changed meanwhile record nothing.

    Returns why nothing was recorded, naming the changed input, or None.
    """
    if inputs is None:
        return 'the library inputs could not be fingerprinted when the refresh started'
    try:
        try:
            changed = _difference(inputs, refresh_inputs(root))
        except (Doubt, OSError, ValueError) as exc:
            return _unfingerprinted(exc)
        if changed:
            return f'input changed during the refresh: {changed}'
        outputs = published_catalog(root, out)
    except Doubt as exc:
        return str(exc)
    except (OSError, ValueError, TypeError, sqlite3.Error) as exc:
        return f'cannot read the published catalog ({type(exc).__name__})'
    atomic_write_utf8(receipt_path, json.dumps({'schema': RECEIPT_SCHEMA, 'inputs': inputs,
                                                'outputs': outputs}, indent=1, sort_keys=True))
    return None


# Checkpoints: what a full refresh proves as it goes, recorded beside the catalog.
# The receipt proves a completed refresh as a whole. These prove its parts, so a
# receipt that is missing, outdated or was never recorded (a refresh that stopped,
# failed, or saw its inputs edited meanwhile) still lets the next full refresh
# reuse what provably did not change:
#   index: the published index's library units were read from these library
#     inputs (_library_inputs), so while those are unchanged they are reused
#     unchecked, as with a receipt that proves the library unchanged;
#   pages: the map pages stamped with a generation were rendered by this page
#     code from these library inputs and map rows, so a new index with the same
#     map rows re-stamps them instead of rendering them. An entry is recorded
#     before its pages are written, so the pages an interrupted refresh already
#     wrote count as well as those it had not reached yet.
# Each entry is compared with the inputs as they are now; anything malformed is
# dropped, and checkpoints that cannot be written only cost the next refresh time.
CHECKPOINTS_NAME = 'refresh-checkpoints.json'
CHECKPOINTS_SCHEMA = 1
MAX_CHECKPOINT_BYTES = 64 * 1024
MAX_PAGE_CHECKPOINTS = 3
GENERATION = re.compile(r'[0-9a-f]{32}')
DIGEST = re.compile(r'[0-9a-f]{64}')
PAGE_CHECKPOINT_KEYS = ('generation', 'code', 'basis', 'rows', 'complete')


def _digest(value):
    return _sha256(json.dumps(value, sort_keys=True).encode('utf-8'))


def _basis(inputs):
    """One digest of the library inputs (_library_inputs) within a set of refresh inputs."""
    return _digest({key: inputs[key] for key in ('runtime', 'settings', 'library')})


def _page_code(root):
    """By-value digest of every definition a map page's bytes come from (Doubt when untraceable).

    All of PAGE_ROOTS' closure, also the definitions refresh inputs count under code/index.
    """
    return _digest(_definition_code(root, PAGE_ROOTS))


def _matches(pattern, value):
    return isinstance(value, str) and pattern.fullmatch(value) is not None


def read_checkpoints(out):
    """The recorded checkpoints: {'index': entry or None, 'pages': [entries, newest first]}."""
    empty = {'index': None, 'pages': []}
    path = Path(out) / CHECKPOINTS_NAME
    try:
        require_plain_path(path)
        info = path.lstat()
        if not stat.S_ISREG(info.st_mode) or info.st_nlink != 1 or info.st_size > MAX_CHECKPOINT_BYTES:
            return empty
        document = json.loads(path.read_bytes())
    except (OSError, ValueError):
        return empty
    if not isinstance(document, dict) or document.get('schema') != CHECKPOINTS_SCHEMA:
        return empty
    index = document.get('index')
    index = ({'generation': index['generation'], 'basis': index['basis']}
             if isinstance(index, dict) and _matches(GENERATION, index.get('generation'))
             and _matches(DIGEST, index.get('basis')) else None)
    pages = []
    for entry in document.get('pages') if isinstance(document.get('pages'), list) else []:
        if (isinstance(entry, dict) and _matches(GENERATION, entry.get('generation'))
                and all(_matches(DIGEST, entry.get(key)) for key in ('code', 'basis', 'rows'))
                and isinstance(entry.get('complete'), bool)
                and all(entry['generation'] != page['generation'] for page in pages)):
            pages.append({key: entry[key] for key in PAGE_CHECKPOINT_KEYS})
    return {'index': index, 'pages': pages[:MAX_PAGE_CHECKPOINTS]}


def _write_checkpoints(out, checkpoints):
    try:
        require_plain_path(Path(out))
        atomic_write_utf8(Path(out) / CHECKPOINTS_NAME, json.dumps(
            {'schema': CHECKPOINTS_SCHEMA, 'index': checkpoints['index'],
             'pages': checkpoints['pages'][:MAX_PAGE_CHECKPOINTS]}, indent=1, sort_keys=True))
    except (OSError, ValueError):
        pass  # Checkpoints only save work: the next refresh then checks more itself.


def _units_generation(out):
    """The generation the index units file belongs to, or None."""
    path = Path(out) / UNIT_CACHE_NAME
    try:
        require_plain_path(path)
        with closing(sqlite3.connect(f'{path.absolute().as_uri()}?mode=ro', uri=True)) as db:
            row = db.execute("SELECT value FROM meta WHERE key = 'generation_id'").fetchone()
    except (OSError, ValueError, sqlite3.Error):
        return None
    return row[0] if row else None


def record_index_checkpoint(root, out, inputs):
    """After an index build: the units it recorded were read from the library inputs this refresh began with.

    Only when those inputs are still the same now (so the library held still
    throughout) and the units belong to the index the build published.
    """
    if inputs is None:
        return
    try:
        held_still = _basis(_library_inputs(root)) == _basis(inputs)
    except (Doubt, OSError, ValueError):
        return
    generation = _published_generation(out)
    if held_still and _matches(GENERATION, generation) and _units_generation(out) == generation:
        checkpoints = read_checkpoints(out)
        checkpoints['index'] = {'generation': generation, 'basis': _basis(inputs)}
        _write_checkpoints(out, checkpoints)


def index_checkpoint_holds(checkpoints, out, inputs):
    """The published index's units were read from these very library inputs."""
    entry = checkpoints['index']
    return (entry is not None and inputs is not None and entry['basis'] == _basis(inputs)
            and entry['generation'] == _published_generation(out))


def page_sources(checkpoints, inputs, code):
    """(generation, map rows digest) of recorded map pages rendered from these library inputs by this code."""
    if inputs is None or code is None:
        return []
    basis = _basis(inputs)
    return [(entry['generation'], entry['rows']) for entry in checkpoints['pages']
            if entry['basis'] == basis and entry['code'] == code]


def _pages_entry(root, generation, rows):
    """What the map pages written for this generation now are rendered from, or None when unknown."""
    if not _matches(GENERATION, generation) or not _matches(DIGEST, rows):
        return None
    try:
        return {'generation': generation, 'code': _page_code(root), 'basis': _basis(_library_inputs(root)),
                'rows': rows, 'complete': False}
    except (Doubt, OSError, ValueError):
        return None


def record_pages_started(out, entry, generation, *, rerender):
    """Before map pages are written for ``generation``: what they are rendered from.

    ``rerender`` (the index is kept, its pages rendered again by changed code):
    pages of that generation are then a mix until all are written, so none is
    described until they are.
    """
    checkpoints = read_checkpoints(out)
    checkpoints['pages'] = [page for page in checkpoints['pages'] if page['generation'] != generation]
    if entry is not None and not rerender:
        checkpoints['pages'].insert(0, entry)
    _write_checkpoints(out, checkpoints)


def backfill_checkpoints(root, out, inputs, outputs):
    """A smart refresh: the receipt proves the published index and its map pages were made from these inputs.

    Records that as checkpoints where they do not say it yet (catalogs from
    before checkpoints existed), so losing that receipt later still costs little.
    """
    generation, basis = outputs['generation'], _basis(inputs)
    checkpoints = read_checkpoints(out)
    index = {'generation': generation, 'basis': basis}
    write_index = checkpoints['index'] != index and _units_generation(out) == generation
    write_pages = not any(page['generation'] == generation and page['basis'] == basis and page['complete']
                          for page in checkpoints['pages'])
    if not (write_index or write_pages):
        return
    if write_index:
        checkpoints['index'] = index
    if write_pages:
        entry = _pages_entry(root, generation, _map_rows_digest(out))
        if entry is not None and entry['basis'] == basis:
            checkpoints['pages'] = [{**entry, 'complete': True}]  # the plan checked every page is for it
    _write_checkpoints(out, checkpoints)


def record_pages_done(root, out, entry):
    """Every map page is now written for ``entry``'s generation, from what it names if that still holds."""
    now = _pages_entry(root, entry['generation'], _map_rows_digest(out))
    checkpoints = read_checkpoints(out)
    if (now is not None and _published_generation(out) == entry['generation']
            and all(now[key] == entry[key] for key in ('code', 'basis', 'rows'))):
        checkpoints['pages'] = [{**entry, 'complete': True}]  # no page of another generation remains
    else:
        checkpoints['pages'] = [page for page in checkpoints['pages'] if page['generation'] != entry['generation']]
    _write_checkpoints(out, checkpoints)


# The last refreshes, how each began and ended, beside the catalog: a refresh
# that was stopped or killed keeps only its start, which is what explains a
# missing receipt or a slow next refresh afterwards. Best effort.
JOURNAL_NAME = 'refresh-journal.json'
MAX_JOURNAL_RUNS = 20
MAX_JOURNAL_BYTES = 256 * 1024


def _now():
    return time.strftime('%Y-%m-%dT%H:%M:%SZ', time.gmtime())


def journal(out, run):
    """Record (or update) one run in the journal; keeps the last MAX_JOURNAL_RUNS."""
    path = Path(out) / JOURNAL_NAME
    try:
        require_plain_path(Path(out))
        if not Path(out).is_dir():
            return
        try:
            require_plain_path(path)
            info = path.lstat()
            if not stat.S_ISREG(info.st_mode) or info.st_nlink != 1:
                return
            try:
                runs = json.loads(path.read_bytes()) if info.st_size <= MAX_JOURNAL_BYTES else []
            except ValueError:
                runs = []  # A damaged journal starts over.
        except FileNotFoundError:
            runs = []
        runs = [item for item in (runs if isinstance(runs, list) else [])
                if isinstance(item, dict) and item.get('run') != run['run']]
        runs = (runs + [dict(run)])[-MAX_JOURNAL_RUNS:]
        atomic_write_utf8(path, json.dumps(runs, indent=1))
    except (OSError, ValueError, TypeError):
        pass


def _step(quiet, message):
    """Announce a refresh step and return its start time (console runs only)."""
    if not quiet:
        print(f'{message}...', flush=True)
    return time.monotonic()


def _done(quiet, started):
    if not quiet:
        print(f'  done in {time.monotonic() - started:.1f}s', flush=True)


def hold_sync_lease(library, *, wait=False, quiet=False, sleep=time.sleep):
    """Take Sync Library's workflow lease for the whole refresh.

    Sync holds this OS lease across snapshot, harvest, audit, covers and its
    own page rebuild, not only the harvester's writer lock. Holding it here
    means a refresh never reads the library or publishes the catalog beside a
    sync, and a sync started meanwhile refuses. Returns None when no sync has
    run here (no marker yet); raises SyncActive unless ``wait``. Process exit
    releases the lease, so a crash never blocks either tool.
    """
    announced = False
    while True:
        try:
            lease = acquire_lease(library / SYNC_GUARD, create=False, max_bytes=SYNC_GUARD_MAX_BYTES)
        except FileNotFoundError:
            return None
        if lease is not None:
            return lease
        if not wait:
            raise SyncActive
        if not announced and not quiet:
            print('Library sync or another refresh is running. Waiting for it to finish (Ctrl+C to stop).', flush=True)
            announced = True
        sleep(SYNC_POLL_SECONDS)


def require_sync_parent(library):
    """--after-sync: the parent is Sync Library and holds its lease for this whole step.

    The refresh then takes no lease of its own (the parent's covers it) and
    never waits. Raises SyncLeaseMissing otherwise.
    """
    try:
        held = (os.environ.get(SYNC_PARENT_ENV) == str(os.getppid())
                and lease_held(library / SYNC_GUARD, max_bytes=SYNC_GUARD_MAX_BYTES))
    except (OSError, ValueError):
        held = False
    if not held:
        raise SyncLeaseMissing


def _sync_lease(*, after_sync, wait_for_sync, quiet, sleep):
    """The lease this refresh holds: none --after-sync (the parent's), else Sync Library's own."""
    library = ROOT / 'data/library'
    if after_sync:
        require_sync_parent(library)
        return None
    return hold_sync_lease(library, wait=wait_for_sync, quiet=quiet, sleep=sleep)


def refresh(*, quiet=False, force_local_only=False, wait_for_sync=False, full=False, after_sync=False,
            sleep=time.sleep):
    try:
        lease = _sync_lease(after_sync=after_sync, wait_for_sync=wait_for_sync, quiet=quiet, sleep=sleep)
    except (OSError, ValueError):
        if not quiet:
            print('Cannot verify library sync state. Catalog rebuild stopped.')
        return 3
    try:
        return _rebuild(quiet=quiet, force_local_only=force_local_only, full=full, after_sync=after_sync)
    finally:
        if lease is not None:
            lease.release()


class Timings:
    """Steps of one refresh and the phase times its catalog commands report."""

    def __init__(self, clock=time.monotonic):
        self.clock = clock
        self.started = clock()
        self.steps = []

    def add(self, label, seconds, phases=None):
        self.steps.append((label, seconds, phases))

    def summary(self, path, reason=None):
        lines = [f'Refresh summary ({path}{": " + reason if reason else ""}):']
        for label, seconds, phases in self.steps:
            lines.append(f'  {label:<38} {seconds:7.1f}s')
            if phases:
                lines.append(f'    {phases}')
        lines.append(f'  {"total":<38} {self.clock() - self.started:7.1f}s')
        return '\n'.join(lines)


def _run(commands, quiet, timings=None, environment=None):
    """Run catalog commands in order; a console run echoes their output and times them."""
    for label, command in commands:
        started = _step(quiet, label)
        phases = []
        try:
            if quiet:
                result = subprocess.run(command, cwd=ROOT, check=False, env=environment,
                                        stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
                returncode = result.returncode
            else:
                # Progress goes to stderr and stays live; the result lines arrive at the end anyway.
                child = {**(environment or os.environ), 'PYTHONIOENCODING': 'utf-8'}
                # Someone waits at this console: map pages may use the whole machine (mirror_maps).
                child.setdefault('TWEAKLOOM_MAP_PAGE_MODE', 'interactive')
                result = subprocess.run(command, cwd=ROOT, check=False, env=child, stdout=subprocess.PIPE,
                                        text=True, encoding='utf-8', errors='replace')
                for line in (getattr(result, 'stdout', None) or '').splitlines():
                    if line.startswith(PHASE_TIMES_PREFIX):
                        phases.append(line[len(PHASE_TIMES_PREFIX):].strip())
                    else:
                        print(line, flush=True)
                returncode = result.returncode
        except OSError:
            if not quiet:
                print('Cannot start the local catalog tool. Check the maintenance runtime.')
            return 3
        if returncode:
            return returncode
        _done(quiet, started)
        if timings is not None:
            timings.add(label, time.monotonic() - started, '; '.join(phases) or None)
    return 0


def _preflight(source, out, *, quiet, force_local_only):
    """Recover an interrupted publication and refuse beside a harvest.

    Returns (status, local_only); a status stops the refresh with that exit code.
    """
    try:
        recovered = CatalogPublication(out / INDEX_NAME).recover_pending()
    except CatalogPublicationError as exc:
        if not quiet:
            print(exc)
        return 3, None
    except OSError:
        if not quiet:
            print('Cannot recover the local catalog publication. Inspect the catalog directory.')
        return 3, None
    if recovered and not quiet:
        print('Recovered the interrupted catalog publication.')

    try:
        local_only = force_local_only or not library_has_inputs(source)
    except (OSError, ValueError):
        if not quiet:
            print('Cannot verify the local library directory. Catalog rebuild stopped.')
        return 3, None

    lock = source / HARVEST_LOCK
    try:
        require_plain_path(lock.parent)
        lock.lstat()
    except FileNotFoundError:
        pass
    except (OSError, ValueError):
        if not quiet:
            print('Cannot verify library sync state. Catalog rebuild stopped.')
        return 3, None
    else:
        if not quiet:
            print('Library sync lock exists. Wait for sync to finish before refreshing.')
        return 3, None
    return None, local_only


def _browse_library_page(source, out):
    return [sys.executable, '-m', 'trainerctl', '--root', str(ROOT), 'mirror-index', 'browse',
            '--output', str(out), '--mirror', str(source), '--maps', 'deep',
            '--library-only', '--page', str(out / 'browser.html')]


def library_page(*, quiet=False, wait_for_sync=False, after_sync=False, sleep=time.sleep):
    """Re-render only the library page and dashboard from the published catalog.

    For callers that changed nothing but library-page inputs, such as cover art:
    no fingerprint check, never the index or map pages, never a full refresh.
    Takes Sync Library's lease like a refresh (SyncActive when busy), or with
    ``after_sync`` relies on the parent Sync Library's (SyncLeaseMissing).
    """
    try:
        lease = _sync_lease(after_sync=after_sync, wait_for_sync=wait_for_sync, quiet=quiet, sleep=sleep)
    except (OSError, ValueError):
        if not quiet:
            print('Cannot verify library sync state. Library page not rendered.')
        return 3
    try:
        source = ROOT / 'data/library'
        out = ROOT / '.workbench/mirror-catalog'
        status, local_only = _preflight(source, out, quiet=quiet, force_local_only=False)
        if status is not None:
            return status
        if local_only:
            if not quiet:
                print('The local library is not available. Library page not rendered.')
            return 3
        try:
            for name in (INDEX_NAME, MANIFEST_NAME):
                require_plain_path(out / name)
                if not (out / name).is_file():
                    raise NoCatalog
        except (FileNotFoundError, NoCatalog):
            raise NoCatalog from None
        except (OSError, ValueError):
            if not quiet:
                print('Cannot verify the published catalog. Library page not rendered.')
            return 3
        if not quiet:
            print('Library page: keeping the published catalog index and map pages; '
                  're-rendering the library page and dashboard only.', flush=True)
        status = _run([('Rendering library page and dashboard', _browse_library_page(source, out))], quiet)
        if not status and not quiet:
            print('Library page refreshed. Press Ctrl+R in Tweakloom to reload the current view.')
        return status
    finally:
        if lease is not None:
            lease.release()


def _rebuild(*, quiet, force_local_only, full=False, after_sync=False):
    """Refresh the catalog (see _refresh_catalog); the journal records how the run began and ended."""
    out = ROOT / '.workbench/mirror-catalog'
    run = {'run': f'{os.getpid()}-{time.time_ns()}', 'started': _now(), 'pid': os.getpid(),
           'mode': 'json' if quiet else 'console',
           'options': [flag for flag, chosen in (('--full', full), ('--local-only', force_local_only),
                                                 ('--after-sync', after_sync)) if chosen]}
    status = None
    try:
        status = _refresh_catalog(run, out, quiet=quiet, force_local_only=force_local_only, full=full)
        return status
    finally:
        run.update(ended=_now(), status='stopped' if status is None else status)
        journal(out, run)


def _refresh_catalog(run, out, *, quiet, force_local_only, full):
    source = ROOT / 'data/library'
    status, local_only = _preflight(source, out, quiet=quiet, force_local_only=force_local_only)
    if status is not None:
        return status

    base = [sys.executable, '-m', 'trainerctl', '--root', str(ROOT), 'mirror-index']
    paths = ['--output', str(out)]
    receipt = ROOT / RECEIPT
    inputs = outputs = None
    timings = Timings()
    path, reason, library_unchanged, pages_unchanged = FULL, None, False, False
    # Which catalog index proves the library unchanged, and the (generation, map
    # rows) of pages that may be re-stamped instead of rendered again.
    proven_by, restamp = None, []
    if local_only:
        run.update(path='local-only')
    elif full:
        reason = 'requested with --full'
        try:
            inputs = refresh_inputs(ROOT)
        except (Doubt, OSError, ValueError) as exc:
            inputs = None
            if not quiet:
                print(f'No receipt will be recorded: {_unfingerprinted(exc)}.', flush=True)
        run.update(path=FULL, reason=reason)
    else:
        started = time.monotonic()
        upgrading = _receipt_schema(receipt) != RECEIPT_SCHEMA
        path, reason, inputs, outputs, library_unchanged, pages_unchanged = refresh_plan(
            ROOT, out, receipt, migrate=True)
        if path == SMART:
            backfill_checkpoints(ROOT, out, inputs, outputs)
        elif path == FULL:
            # What the receipt does not vouch for (none, outdated, or the library
            # changed since it), the checkpoints of earlier refreshes still may.
            checkpoints = read_checkpoints(out)
            if library_unchanged:
                proven_by = outputs['generation']
            elif index_checkpoint_holds(checkpoints, out, inputs):
                library_unchanged, proven_by = True, checkpoints['index']['generation']
            if pages_unchanged:
                rows = _map_rows_digest(out)
                if rows is not None:
                    restamp.append((outputs['generation'], rows))
            if checkpoints['pages'] and inputs is not None:
                try:
                    code = _page_code(ROOT)
                except (Doubt, OSError, ValueError):
                    code = None
                restamp += page_sources(checkpoints, inputs, code)
        timings.add('Checking what changed', time.monotonic() - started)
        run.update(path=path, reason=reason)
    journal(out, run)
    if path == SMART:
        if not quiet:
            print(f'Smart refresh: library inputs and index and map-page code are '
                  f'unchanged since the last full refresh. Keeping catalog index '
                  f'{outputs["generation"][:8]} and its {len(outputs["pages"])} map pages; '
                  f're-rendering the library page, dashboard and map stylesheet only. '
                  f'Use build.cmd --full-refresh to rebuild everything.', flush=True)
            if upgrading:
                print('Refresh receipt upgraded to the current format (none of its inputs changed '
                      'since it was written).' if _receipt_schema(receipt) == RECEIPT_SCHEMA else
                      'Could not upgrade the refresh receipt; the next refresh checks it the same way.',
                      flush=True)
        status = _run([('Rendering library page and dashboard', _browse_library_page(source, out))],
                      quiet, timings)
        if not status and not quiet:
            print(timings.summary('smart: library page only'))
            print('Library refreshed. Press Ctrl+R in Tweakloom to reload the current view.')
        return status
    if not quiet and not local_only:
        if path == PAGES:
            print(f'Map pages refresh: {reason}. Keeping catalog index {outputs["generation"][:8]}; '
                  f're-rendering its {len(outputs["pages"])} map pages, the library page and '
                  f'dashboard.', flush=True)
        else:
            print(f'Full refresh: {reason}.', flush=True)
            if library_unchanged:
                print(f'The library is unchanged since catalog index {proven_by[:8]}: its '
                      f'library rows are reused.', flush=True)
    # The previous receipt stays until a completed refresh replaces it: it names the
    # catalog it describes, and the plan checks that catalog before relying on it, so
    # a refresh that stops early leaves it either still true or plainly outdated.
    if local_only:
        started = _step(quiet, 'Writing the local catalog')
        try:
            settings = mirror_config.load_settings(ROOT, mirror=source, output=out, require_exists=False)
            MirrorCatalog(settings.mirror_root, out_dir=settings.catalog_dir, root=ROOT, local_only=True).build(
                preserve_library=not force_local_only, progress=None if quiet else Progress(),
            )
        except (OSError, ValueError, sqlite3.Error) as exc:
            if not quiet:
                print(f'Local catalog rebuild stopped. {exc}')
            return 3
        _done(quiet, started)
        timings.add('Writing the local catalog', time.monotonic() - started)
        paths += ['--local-only']
        commands = []
    else:
        paths += ['--mirror', str(source), '--maps', 'deep']
        key = units_key(ROOT, inputs)
        # Each build records its library units; any but --full reuses those whose files are unchanged.
        reuse = (['--units-key', key] + ([] if full else ['--reuse-units'])
                 + (['--trust-library'] if library_unchanged and not full else [])) if key else []
        commands = [] if path == PAGES else [('Indexing catalog and maps',
                                              base + ['build'] + paths + reuse)]
    status = _run(commands, quiet, timings)
    if status:
        return status
    browse_environment = {key: value for key, value in os.environ.items()
                          if key not in (MAP_PAGES_RESTAMP_ENV, MAP_PAGES_KEY_ENV)}
    pages_entry, checkpoint_seconds = None, 0.0
    if not local_only:
        started = time.monotonic()
        if path != PAGES:
            record_index_checkpoint(ROOT, out, inputs)
        generation, rows = _published_generation(out), _map_rows_digest(out)
        # Map pages rendered for an earlier index are re-stamped, not rendered again, when
        # nothing they are rendered from changed: library files and page code (the plan
        # or the checkpoints), and their map rows (compared across the index build).
        sources = list(dict.fromkeys(previous for previous, before in restamp
                                     if before == rows and previous != generation))[:MAX_RESTAMP_SOURCES]
        if sources:
            browse_environment[MAP_PAGES_RESTAMP_ENV] = ','.join(sources)
            if not quiet:
                print('Map pages: their library files, map rows and page code are unchanged; re-stamping them '
                      'for the new catalog index instead of rendering them again.', flush=True)
        key = pages_key(ROOT, inputs)
        if key:
            # Each map page whose own record still holds (its map row, the library files
            # it was rendered from and its bytes) is kept; the rest are rendered.
            browse_environment[MAP_PAGES_KEY_ENV] = key
        pages_entry = _pages_entry(ROOT, generation, rows)
        record_pages_started(out, pages_entry, generation, rerender=path == PAGES)
        checkpoint_seconds = time.monotonic() - started
    status = _run([('Rendering library pages', base + ['browse'] + paths + ['--page', str(out / 'browser.html')])],
                  quiet, timings, browse_environment)
    if status:
        return status
    if not local_only:
        started = time.monotonic()
        if pages_entry is not None:
            record_pages_done(ROOT, out, pages_entry)
        timings.add('Recording refresh checkpoints', checkpoint_seconds + time.monotonic() - started)
        started = time.monotonic()
        try:
            unrecorded = write_receipt(ROOT, out, receipt, inputs)
        except (OSError, ValueError) as exc:
            unrecorded = f'cannot write the refresh receipt ({type(exc).__name__})'
        timings.add('Recording the refresh receipt', time.monotonic() - started)
        run['receipt'] = unrecorded or 'recorded'
        if unrecorded and not quiet:
            print(f'The next refresh will also be full: {unrecorded}.')
    if not quiet:
        print(timings.summary('local projects only' if local_only else
                              'map pages, index kept' if path == PAGES else 'full', reason))
        print('Library reindexed. Press Ctrl+R in Tweakloom to reload the current view.')
    return 0


def main(argv=None):
    argv = argv or []
    options = set(argv)
    known = {'--json', '--local-only', '--wait-for-sync', '--full', '--library-page', '--after-sync'}
    if (len(options) != len(argv) or options - known
            or ('--library-page' in options and options & {'--local-only', '--full'})
            or ('--after-sync' in options and options & {'--local-only', '--wait-for-sync'})):
        print('Use Refresh Library with no arguments, --json, --local-only to switch to owned projects, '
              '--wait-for-sync to wait for a running Sync Library, or --full to rebuild the catalog '
              'even when its inputs are unchanged. --library-page re-renders only the library page '
              'and dashboard from the published catalog (with --json or --wait-for-sync). '
              '--after-sync is for Sync Library itself, which holds its lease meanwhile.')
        return 3
    quiet = '--json' in options
    try:
        after_sync = '--after-sync' in options
        if '--library-page' in options:
            status = library_page(quiet=quiet, wait_for_sync='--wait-for-sync' in options, after_sync=after_sync)
        else:
            status = refresh(quiet=quiet, force_local_only='--local-only' in options,
                             wait_for_sync='--wait-for-sync' in options, full='--full' in options,
                             after_sync=after_sync)
    except SyncLeaseMissing:
        print(json.dumps({'ok': False, 'code': 'SYNC_LEASE_MISSING'}) if quiet else
              '--after-sync is only for Sync Library, which runs it while holding its lease.')
        return 3
    except SyncActive:
        print(json.dumps({'ok': False, 'code': 'SYNC_ACTIVE'}) if quiet else
              'Library sync or another refresh is running. Refresh Library after it finishes, or add --wait-for-sync.')
        return 3
    except NoCatalog:
        print(json.dumps({'ok': False, 'code': 'NO_CATALOG'}) if quiet else
              'No published catalog yet. Run Refresh Library first.')
        return 3
    if quiet:
        code = 'REFRESH_PARTIAL' if status == PAGE_PARTIAL_EXIT else 'REFRESH_FAILED'
        print(json.dumps({'ok': False, 'code': code} if status else {'ok': True}))
    return status


if __name__ == '__main__':
    raise SystemExit(main(sys.argv[1:]))
