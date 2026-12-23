"""Smart Refresh Library: reuse the published catalog only when nothing it was
built from changed (fictional library, real build and browse subprocesses)."""
import hashlib
import importlib.util
import json
import os
from pathlib import Path
import re
import shutil
import sqlite3
import subprocess
import sys

import pytest

from test_mirror_map_tiles import archive_fixture
from test_mirror_maps import make_mirror


ROOT = Path(__file__).resolve().parents[1]
TOOL = ROOT / 'tools/refresh_library.py'

# A fictional package shaped like trainerctl: index and map-page generator
# modules, a mirror_browser that mixes map-page helpers with the library page,
# a command line, and modules only the library page or other commands use.
FICTIONAL_PACKAGE = {
    '__init__.py': '__version__ = "0"\n',
    '__main__.py': 'from .cli import main\n',
    'files.py': 'def plain(path):\n    return path\n',
    # The index generator, with the unit derivation the units key covers (UNIT_ROOTS).
    'mirror_catalog.py': (
        'from .files import plain\n\n'
        'CATALOG = 1\n\n\n'
        'def _read_ahead():\n    return plain(CATALOG)\n\n\n'
        'class _Units:\n    def evaluate(self):\n        return _read_ahead()\n\n\n'
        'class MirrorCatalog:\n'
        '    def _build_titles(self):\n        return self._title_art()\n\n'
        '    def _build_games(self):\n        return self._games_folder()\n\n'
        '    def _build_maps(self):\n        return self._map_unit()\n\n'
        '    def _title_art(self):\n        return self._read()\n\n'
        "    def _games_folder(self):\n        return 'games'\n\n"
        "    def _map_unit(self):\n        return 'map'\n\n"
        '    def _source_states(self):\n        return {}\n\n'
        '    def _sources_unchanged(self):\n        return True\n\n'
        '    def _previous_units(self):\n        return {}\n\n'
        '    def _write_units(self):\n        return None\n\n'
        "    def _unit_key(self):\n        return 'key'\n\n"
        "    def _read(self):\n        return 'read'\n\n"
        "    def _write_meta(self):\n        return 'meta'\n"),
    'mirror_config.py': 'CONFIG = 1\n',
    'library_layout.py': '"""Layout names."""\nCATALOG_FILE = \'catalog.json\'\nUNUSED = \'spare\'\n',
    # Map pages: rendering and writing a page (PAGE_ROOTS), and orchestration around them.
    'mirror_maps.py': (
        'from .mirror_browser import base_css\n\n'
        'GENERATOR = 1\n\n\n'
        'def render_map_page():\n    return base_css() + str(GENERATOR)\n\n\n'
        'def _write_map():\n    return render_map_page()\n\n\n'
        'def write_map_pages():\n    return [_write_map()]\n'),
    'mirror_browser.py': (
        '"""Library page and map-page helpers."""\n'
        'from .dashboard import render_card\n\n'
        "STYLE = 'style'\n"
        "SCRIPT = 'library page script'\n\n\n"
        'def base_css():\n    return STYLE\n\n\n'
        'def render_browser():\n    return render_card() + SCRIPT\n'),
    'dashboard.py': "def render_card():\n    return 'card'\n",
    'own_locations.py': 'LOCATIONS = 1\n',
    # The code-first reader: added trainers only, never the index.
    'lua_describe.py': 'DESCRIBE = 1\n\n\ndef describe(source):\n    return source + str(DESCRIBE)\n',
    'cli.py': (
        'def _workbench_root(args):\n    return args.root\n\n\n'
        'def _mirror_settings(args):\n    return args\n\n\n'
        'def _mirror_catalog(args):\n    return _mirror_settings(args)\n\n\n'
        "def _mirror_build(args, catalog):\n    return 'build'\n\n\n"
        "def _mirror_browse(args, catalog):\n    return 'browse'\n\n\n"
        "def _mirror_status(args, catalog):\n    return 'status'\n\n\n"
        'def cmd_mirror_index(args):\n    return _mirror_build(args, _mirror_catalog(args))\n\n\n'
        'def build_parser():\n'
        '    parser = object()\n'
        "    parser.add_argument('--root')\n"
        '    sub = parser.add_subparsers()\n'
        "    sub.add_parser('list')\n"
        "    p = sub.add_parser('mirror-index')\n"
        "    p.add_argument('--maps', default='summary')\n"
        "    p = sub.add_parser('dashboard')\n"
        "    p.add_argument('--demo')\n"
        '    return parser\n\n\n'
        'def main(argv=None):\n    return cmd_mirror_index(build_parser())\n'),
}


@pytest.fixture
def library(tmp_path, monkeypatch):
    """A fictional checkout: library, a retired Labs folder, generator sources, settings."""
    made = make_mirror(tmp_path)
    (tmp_path / 'data').mkdir()
    shutil.move(str(made), str(tmp_path / 'data/library'))
    archive_fixture(tmp_path / 'data/library/maps/1/700/tiles/map.pmtiles', levels=2)
    # The retired per-game workspaces: no refresh input, whatever changes in them.
    workspace = tmp_path / 'Labs/Fictional'
    (workspace / 'mods').mkdir(parents=True)
    (workspace / 'mods/fictional.CT').write_text('<CheatTable/>', encoding='utf-8')
    (workspace / 'notes.md').write_text('research notes', encoding='utf-8')
    # The fingerprinted generator tree; the subprocesses import the real package.
    package = tmp_path / 'src/trainerctl'
    (package / 'ui').mkdir(parents=True)
    for name, text in FICTIONAL_PACKAGE.items():
        (package / name).write_text(text, encoding='utf-8')
    for name in ('dashboard.css', 'mirror-browser.css', 'library-controls.css', 'mirror-browser.js'):
        (package / 'ui' / name).write_text(f'/* {name} */\n', encoding='utf-8')
    monkeypatch.setenv('PYTHONPATH', str(ROOT / 'src'))
    spec = importlib.util.spec_from_file_location('refresh_library_smart', TOOL)
    refresh = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(refresh)
    monkeypatch.setattr(refresh, 'ROOT', tmp_path)
    calls = []
    real_run = subprocess.run

    def run(argv, **kwargs):
        if 'mirror-index' in argv:
            calls.append(argv[argv.index('mirror-index') + 1:])
        return real_run(argv, **kwargs)

    monkeypatch.setattr(refresh.subprocess, 'run', run)
    refresh.calls = calls
    return tmp_path, refresh


def catalog(root):
    return root / '.workbench/mirror-catalog'


def pages(root):
    return {path.name: (path.read_bytes(), path.stat().st_mtime_ns)
            for path in sorted((catalog(root) / 'maps/source').glob('*.html'))}


def check(root, refresh):
    return refresh.smart_refresh_check(root, catalog(root), root / refresh.RECEIPT)[0]


def full_then_smart_ready(root, refresh, capsys):
    assert refresh.main([]) == 0
    assert 'Full refresh: no receipt from an earlier full refresh.' in capsys.readouterr().out
    assert (root / refresh.RECEIPT).is_file()
    assert check(root, refresh) is None


def test_unchanged_inputs_reuse_the_index_and_map_pages_and_rerender_the_library_page(library, capsys):
    root, refresh = library
    full_then_smart_ready(root, refresh, capsys)
    index = catalog(root) / 'index.sqlite3'
    kept_index = (index.read_bytes(), index.stat().st_mtime_ns)
    kept_pages = pages(root)
    assert len(kept_pages) == 2
    browser = catalog(root) / 'browser.html'
    full_browser = browser.read_bytes()
    os.utime(browser, ns=(1, 1))
    refresh.calls.clear()
    assert refresh.main([]) == 0
    out = capsys.readouterr().out
    assert 'Smart refresh:' in out and 'its 2 map pages' in out and 'Full refresh' not in out
    assert refresh.calls == [['browse', '--output', str(catalog(root)), '--mirror', str(root / 'data/library'),
                              '--maps', 'deep', '--library-only', '--page', str(browser)]]
    assert (index.read_bytes(), index.stat().st_mtime_ns) == kept_index
    assert pages(root) == kept_pages
    assert browser.stat().st_mtime_ns != 1  # re-rendered,
    assert browser.read_bytes() == full_browser  # and identical to the full refresh's page
    assert check(root, refresh) is None  # the receipt still describes the catalog


def test_adding_a_local_game_reindexes_an_existing_library(library, capsys):
    from trainerctl.local_games import add_game

    root, refresh = library
    full_then_smart_ready(root, refresh, capsys)
    identifier = add_game(root, 'Fictional Local Game')
    assert check(root, refresh) is not None
    assert refresh.main([]) == 0
    assert identifier in (catalog(root) / 'browser.html').read_text(encoding='utf-8')
    assert check(root, refresh) is None


def table_rows(index):
    connection = sqlite3.connect(f'{index.as_uri()}?mode=ro', uri=True)
    try:
        tables = [row[0] for row in connection.execute("SELECT name FROM sqlite_master WHERE type = 'table'")]
        return {table: sorted(map(repr, connection.execute(f'SELECT * FROM "{table}"')))
                for table in tables}
    finally:
        connection.close()


def test_reused_catalog_equals_a_full_rebuild_apart_from_its_generation(library, capsys):
    root, refresh = library
    full_then_smart_ready(root, refresh, capsys)
    assert refresh.main([]) == 0
    assert 'Smart refresh:' in capsys.readouterr().out
    index = catalog(root) / 'index.sqlite3'
    reused, reused_pages = table_rows(index), pages(root)
    old_generation = json.loads((catalog(root) / 'manifest.json').read_text(encoding='utf-8'))['generation_id']
    assert refresh.main(['--full']) == 0
    assert 'Full refresh: requested with --full.' in capsys.readouterr().out
    rebuilt, rebuilt_pages = table_rows(index), pages(root)
    new_generation = json.loads((catalog(root) / 'manifest.json').read_text(encoding='utf-8'))['generation_id']
    assert new_generation != old_generation
    volatile = {'generation_id', 'generated_utc'}
    for rows in (reused, rebuilt):
        rows['meta'] = [row for row in rows['meta'] if not any(f"'{key}'" in row for key in volatile)]
    assert reused == rebuilt
    assert reused_pages.keys() == rebuilt_pages.keys()
    for name, (data, _) in reused_pages.items():
        assert data.replace(old_generation.encode(), b'G') == rebuilt_pages[name][0].replace(new_generation.encode(), b'G')
    assert check(root, refresh) is None  # --full records a fresh receipt


def edit(path, text='changed'):
    path.parent.mkdir(parents=True, exist_ok=True)
    with open(path, 'a', encoding='utf-8') as stream:
        stream.write(text)


# change: (mutate, named input, refresh path, library rows reusable unchecked)
CHANGES = {
    'library metadata': (lambda root: edit(root / 'data/library/_meta/maps_index.json', ' '),
                         'library/meta/maps_index.json', 'full', False),
    'sync completeness': (lambda root: edit(root / 'data/library/_meta/library-sync-completeness.json', '{}'),
                          'library/meta/library-sync-completeness.json', 'full', False),
    'new library folder': (lambda root: (root / 'data/library/creators').mkdir(), 'library/top/creators', 'full', False),
    'map page code': (lambda root: replace(root / 'src/trainerctl/mirror_maps.py', 'GENERATOR = 1', 'GENERATOR = 2'),
                      'code/pages/mirror_maps.py:GENERATOR', 'pages', False),
    'module the index imports': (lambda root: edit(root / 'src/trainerctl/files.py', 'EDITED = 1\n'), 'code/index/files.py',
                                 'full', True),
    'map-page helper': (lambda root: replace(root / 'src/trainerctl/mirror_browser.py', 'return STYLE',
                                             "return STYLE + ''"), 'code/pages/mirror_browser.py:base_css', 'pages', False),
    'constant a map-page helper reads': (lambda root: replace(root / 'src/trainerctl/mirror_browser.py',
                                                              "STYLE = 'style'", "STYLE = 'restyled'"),
                                         'code/pages/mirror_browser.py:STYLE', 'pages', False),
    'index command': (lambda root: replace(root / 'src/trainerctl/cli.py', "return 'build'", "return 'built'"),
                      'code/index/cli.py:_mirror_build', 'full', True),
    'refresh option default': (lambda root: replace(root / 'src/trainerctl/cli.py', "default='summary'",
                                                    "default='deep'"), 'code/index/cli.py:build_parser mirror-index',
                               'full', True),
    'new module the index imports': (lambda root: (
        (root / 'src/trainerctl/extra.py').write_text('def extra():\n    return 1\n', encoding='utf-8'),
        replace(root / 'src/trainerctl/mirror_catalog.py', 'from .files import plain',
                'from .files import plain\nfrom .extra import extra')),
        'code/index/extra.py, code/index/mirror_catalog.py', 'full', True),
    'library settings': (lambda root: edit(root / '.workbench/mirror.toml', '# settings\n'), 'settings', 'full', False),
}


def replace(path, old, new):
    text = path.read_text(encoding='utf-8')
    assert text.count(old) == 1, old
    path.write_text(text.replace(old, new), encoding='utf-8')


def plan(root, refresh):
    return refresh.refresh_plan(root, catalog(root), root / refresh.RECEIPT)


@pytest.mark.parametrize('change', CHANGES)
def test_any_changed_input_runs_the_full_or_map_pages_refresh(library, capsys, change):
    root, refresh = library
    full_then_smart_ready(root, refresh, capsys)
    mutate, where, expected_path, library_unchanged = CHANGES[change]
    mutate(root)
    path, reason, _, outputs, unchanged, pages_unchanged = plan(root, refresh)
    assert (path, unchanged) == (expected_path, library_unchanged)
    assert pages_unchanged == (library_unchanged and 'code/pages/' not in reason)
    prefix = 'input changed: ' if path == 'full' else 'map page code changed: '
    assert reason.startswith(prefix) and where in reason
    assert check(root, refresh) == reason
    assert (outputs is not None) == (path == 'pages' or library_unchanged), 'reuse needs the verified catalog'
    if change in ('library metadata', 'map page code', 'module the index imports'):
        refresh.calls.clear()
        assert refresh.main([]) == 0
        out = capsys.readouterr().out
        if path == 'pages':
            assert f'Map pages refresh: {reason}. Keeping catalog index' in out
            assert refresh.calls == [['browse', '--output', str(catalog(root)), '--mirror',
                                      str(root / 'data/library'), '--maps', 'deep', '--page',
                                      str(catalog(root) / 'browser.html')]]
        else:
            assert f'Full refresh: {reason}.' in out
            assert [call[0] for call in refresh.calls] == ['build', 'browse']
            build = refresh.calls[0]
            key = build[build.index('--units-key') + 1]
            assert key == refresh.units_key(root, refresh.refresh_inputs(root)) and '--reuse-units' in build
            assert ('--trust-library' in build) == library_unchanged
            assert ('library rows are reused' in out) == library_unchanged
        assert 'Refresh summary (' in out and 'phase times' not in out
        assert check(root, refresh) is None


LIBRARY_PAGE_ONLY = {
    # Which pages browse writes and how: not what a page's bytes are.
    'map page command': lambda root: replace(root / 'src/trainerctl/cli.py', "return 'browse'", "return 'browsed'"),
    'map page orchestration': lambda root: replace(root / 'src/trainerctl/mirror_maps.py', 'return [_write_map()]',
                                                   'return list(map(lambda _: _write_map(), [0]))'),
    'unused map page constant': lambda root: edit(root / 'src/trainerctl/mirror_maps.py', 'EDITED = 1\n'),
    'library page script': lambda root: edit(root / 'src/trainerctl/ui/mirror-browser.js', '// edit\n'),
    # Map pages link the shared stylesheet, which every refresh rewrites.
    'map page styles': lambda root: edit(root / 'src/trainerctl/ui/mirror-browser.css', 'a{}'),
    'editor styles': lambda root: edit(root / 'src/trainerctl/ui/library-controls.css', 'b{}'),
    'shared styles': lambda root: edit(root / 'src/trainerctl/ui/dashboard.css', 'c{}'),
    'research notes': lambda root: edit(root / 'Labs/Fictional/notes.md'),
    # The retired per-game workspaces are not read by the index any more.
    'retired Labs table': lambda root: edit(root / 'Labs/Fictional/mods/fictional.CT', ' '),
    'retired Labs manifest': lambda root: edit(root / 'Labs/Fictional/game.toml', '#'),
    'retired Labs trainer': lambda root: edit(root / 'Labs/Fictional/trainer/controls.json', '{}'),
    'new retired Labs folder': lambda root: (root / 'Labs/Second').mkdir(),
    'code-first reader': lambda root: replace(root / 'src/trainerctl/lua_describe.py', 'DESCRIBE = 1', 'DESCRIBE = 2'),
    'library page code': lambda root: replace(root / 'src/trainerctl/mirror_browser.py',
                                              'return render_card() + SCRIPT', 'return render_card()'),
    'library page constant': lambda root: replace(root / 'src/trainerctl/mirror_browser.py',
                                                  "SCRIPT = 'library page script'", "SCRIPT = 'new script'"),
    'dashboard code': lambda root: edit(root / 'src/trainerctl/dashboard.py', '# edit\n'),
    'unrelated module': lambda root: edit(root / 'src/trainerctl/own_locations.py', '# edit\n'),
    'new unrelated module': lambda root: (root / 'src/trainerctl/own_target_extra.py').write_text('X = 1\n',
                                                                                                encoding='utf-8'),
    'other command': lambda root: replace(root / 'src/trainerctl/cli.py', "return 'status'", "return 'state'"),
    'other command option': lambda root: replace(root / 'src/trainerctl/cli.py', "p.add_argument('--demo')",
                                                 "p.add_argument('--demo', default=True)"),
}


@pytest.mark.parametrize('change', LIBRARY_PAGE_ONLY)
def test_changes_that_only_shape_the_library_page_keep_the_smart_path(library, capsys, change):
    root, refresh = library
    full_then_smart_ready(root, refresh, capsys)
    LIBRARY_PAGE_ONLY[change](root)
    assert check(root, refresh) is None


@pytest.mark.parametrize('defect', ['syntax error', 'generator imports the command line', 'missing generator module',
                                    'missing refresh command', 'no mirror-index options'])
def test_generator_code_that_cannot_be_analysed_runs_the_full_refresh(library, capsys, defect):
    root, refresh = library
    full_then_smart_ready(root, refresh, capsys)
    package = root / 'src/trainerctl'
    if defect == 'syntax error':
        edit(package / 'mirror_maps.py', 'def broken(:\n')
    elif defect == 'generator imports the command line':
        replace(package / 'mirror_maps.py', 'def render_map_page():\n',
                'def render_map_page():\n    from .cli import main\n')
    elif defect == 'missing generator module':
        (package / 'mirror_config.py').unlink()
    elif defect == 'missing refresh command':
        replace(package / 'cli.py', 'def _mirror_build(', 'def _mirror_make(')
    else:
        replace(package / 'cli.py', "sub.add_parser('mirror-index')", "sub.add_parser('catalog')")
    reason = check(root, refresh)
    assert reason is not None and reason.startswith('cannot fingerprint the library inputs (')


# The index reads no trainer: the Lua helper, lua_describe and own_locations serve
# added trainers only, so a rebuilt helper is never an index input.
REVIEWED_INDEX = {
    '__init__.py', '__main__.py', 'catalog_publication.py', 'datapacks.py', 'files.py', 'library_covers.py',
    'local_games.py', 'manifests.py', 'mirror_catalog.py', 'mirror_config.py', 'mirror_map_tiles.py',
    'title_identity.py',
    'cli.py:main', 'cli.py:cmd_mirror_index', 'cli.py:_workbench_root', 'cli.py:_mirror_settings',
    'cli.py:_mirror_catalog', 'cli.py:_mirror_build', 'cli.py:build_parser global',
    'cli.py:build_parser mirror-index',
}
# What renders and writes a map page (PAGE_ROOTS), definition by definition.
REVIEWED_PAGES = {
    'datapacks.py:MAP_JSON_MAX_BYTES',
    'files.py:PlainDirectories',
    'files.py:atomic_write_utf8',
    'files.py:ensure_plain_directory',
    'files.py:reject_link',
    'files.py:require_plain_path',
    'mirror_browser.py:DASHBOARD_CSS',
    'mirror_browser.py:STYLE',
    'mirror_browser.py:_file_base',
    'mirror_browser.py:_relative_link',
    'mirror_browser.py:_script_hash',
    'mirror_catalog.py:BROWSER_NAME',
    'mirror_catalog.py:COVERAGE_PMTILES',
    'mirror_catalog.py:DEFAULT_TILE_SIZE',
    'mirror_catalog.py:HEX_COLOR_RE',
    'mirror_catalog.py:MAPS_DIRNAME',
    'mirror_catalog.py:MirrorError',
    'mirror_catalog.py:SECRET_NAME_RE',
    'mirror_catalog.py:UNDEFINED_TOKEN',
    'mirror_map_tiles.py:CACHE_VERSION',
    'mirror_map_tiles.py:HASH_CHUNK_BYTES',
    'mirror_map_tiles.py:MAX_DIRECTORIES',
    'mirror_map_tiles.py:MAX_DIRECTORY_BYTES',
    'mirror_map_tiles.py:MAX_DIRECTORY_ENTRIES',
    'mirror_map_tiles.py:MAX_EXTRACTED_BYTES',
    'mirror_map_tiles.py:MAX_TILES',
    'mirror_map_tiles.py:MAX_TILE_BYTES',
    'mirror_map_tiles.py:MAX_VERIFIED_MANIFEST_BYTES',
    'mirror_map_tiles.py:MAX_VERIFIED_RASTER_READ_BYTES',
    'mirror_map_tiles.py:MAX_VERIFIED_SOURCE_BYTES',
    'mirror_map_tiles.py:MapTileError',
    'mirror_map_tiles.py:_TileLimit',
    'mirror_map_tiles.py:_cache_leaf',
    'mirror_map_tiles.py:_cached_size',
    'mirror_map_tiles.py:_decode_directory',
    'mirror_map_tiles.py:_directory',
    'mirror_map_tiles.py:_identity',
    'mirror_map_tiles.py:_metadata',
    'mirror_map_tiles.py:_sha256_file',
    'mirror_map_tiles.py:_valid_cache',
    'mirror_map_tiles.py:_verified_json',
    'mirror_map_tiles.py:_verified_owner',
    'mirror_map_tiles.py:_verify_tiles',
    'mirror_map_tiles.py:_write_cache',
    'mirror_map_tiles.py:effective_tile_source',
    'mirror_map_tiles.py:extract_pmtiles',
    'mirror_maps.py:CATEGORIES_NAME',
    'mirror_maps.py:IMAGES_NAME',
    'mirror_maps.py:MAP_STYLESHEET',
    'mirror_maps.py:MAX_CATEGORIES',
    'mirror_maps.py:MAX_JSON_BYTES',
    'mirror_maps.py:MAX_PINS',
    'mirror_maps.py:MAX_ZOOM',
    'mirror_maps.py:PINS_NAME',
    'mirror_maps.py:PIN_CATEGORY',
    'mirror_maps.py:PIN_DESCRIPTION',
    'mirror_maps.py:PIN_GAME',
    'mirror_maps.py:PIN_IMAGE',
    'mirror_maps.py:PIN_IMAGE_EXTENSION',
    'mirror_maps.py:PIN_IMAGE_SIZES',
    'mirror_maps.py:PIN_LAT',
    'mirror_maps.py:PIN_LNG',
    'mirror_maps.py:PIN_SUBCATEGORY',
    'mirror_maps.py:PIN_TITLE',
    'mirror_maps.py:PMTILES_ARCHIVE',
    'mirror_maps.py:SCRIPT',
    'mirror_maps.py:TILES_DIRNAME',
    'mirror_maps.py:UNKNOWN_CATEGORY',
    'mirror_maps.py:VIEWER_CSS',
    'mirror_maps.py:_category_rows',
    'mirror_maps.py:_colour',
    'mirror_maps.py:_game_coords',
    'mirror_maps.py:_guard_within',
    'mirror_maps.py:_image_index',
    'mirror_maps.py:_loose_tiles',
    'mirror_maps.py:_map_directory',
    'mirror_maps.py:_map_payload',
    'mirror_maps.py:_number',
    'mirror_maps.py:_page_receipt',
    'mirror_maps.py:_pin_image',
    'mirror_maps.py:_pin_image_path',
    'mirror_maps.py:_pin_rows',
    'mirror_maps.py:_plain_file',
    'mirror_maps.py:_read_json',
    'mirror_maps.py:_text',
    'mirror_maps.py:_title_name',
    'mirror_maps.py:_unsafe',
    'mirror_maps.py:_view_bounds',
    'mirror_maps.py:_write_map',
    'mirror_maps.py:_zoom',
    'mirror_maps.py:map_page_path',
    'mirror_maps.py:map_stylesheet_css',
    'mirror_maps.py:map_stylesheet_path',
    'mirror_maps.py:render_map_document',
    'mirror_maps.py:render_map_page',
}


def test_the_real_generator_closure_is_the_reviewed_one():
    """Fails when the index or map-page code reaches a new module or definition.

    The refresh follows the new closure on its own; this makes a person look at
    it: does that code really shape index or map-page bytes, and is anything it
    reads at run time (beyond its source) fingerprinted?
    """
    spec = importlib.util.spec_from_file_location('refresh_library_closure', TOOL)
    refresh = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(refresh)
    code = refresh._generator_code(ROOT)
    assert (set(code['index']), set(code['pages'])) == (REVIEWED_INDEX, REVIEWED_PAGES)
    # library_layout counts by the values the generator imports, not as a module.
    layout = refresh._layout_constants(refresh._loader(ROOT / 'src/trainerctl', {}), 'library_layout')
    assert layout is not None and 'RAW_CATALOG_PATH' in layout
    assert not any(key.startswith('ui/') for key in code['index'] | code['pages']), 'map pages link their styles'


def test_cover_art_changes_rerender_only_the_library_page(library, capsys):
    """Only the library page reads covers/: new art must not rebuild the index or map pages."""
    root, refresh = library
    full_then_smart_ready(root, refresh, capsys)
    index = catalog(root) / 'index.sqlite3'
    kept_index = (index.read_bytes(), index.stat().st_mtime_ns)
    kept_pages = pages(root)
    connection = sqlite3.connect(f'{index.as_uri()}?mode=ro', uri=True)
    try:
        stable_id, source_id = connection.execute(
            'SELECT stable_id, source_title_id FROM titles WHERE stable_id IS NOT NULL'
            ' AND source_title_id IS NOT NULL ORDER BY stable_id').fetchone()
    finally:
        connection.close()
    tile = f'covers/{stable_id}/header.jpg'
    browser = catalog(root) / 'browser.html'
    assert tile not in browser.read_text(encoding='utf-8')
    covers = root / 'data/library/covers'
    (covers / stable_id).mkdir(parents=True)
    art = {name: b'JPEG ' + name.encode() for name in ('header.jpg', 'library_hero.jpg', 'logo.png')}
    for name, data in art.items():
        (covers / stable_id / name).write_bytes(data)
    (covers / '.fetch.lock').write_bytes(b'')
    (covers / 'index.json').write_text(json.dumps({
        'version': 1, 'source': 'steam-store-cdn',
        'titles': {stable_id: {'source_title_id': str(source_id),
                               'files': {name: {'bytes': len(data)} for name, data in art.items()}}}}),
        encoding='utf-8')
    assert check(root, refresh) is None
    refresh.calls.clear()
    assert refresh.main([]) == 0
    assert 'Smart refresh:' in capsys.readouterr().out
    assert [call[0] for call in refresh.calls] == ['browse'] and '--library-only' in refresh.calls[0]
    assert (index.read_bytes(), index.stat().st_mtime_ns) == kept_index
    assert pages(root) == kept_pages
    assert tile in browser.read_text(encoding='utf-8')  # the new art shows


def first_page(root):
    return sorted((catalog(root) / 'maps/source').glob('*.html'))[0]


def tile_cache_manifest(root):
    manifests = list((catalog(root) / 'map-tiles').glob('*/manifest.json'))
    assert len(manifests) == 1
    return manifests[0]


DAMAGE = {
    'map page removed': (lambda root: first_page(root).unlink(), 'missing or from another index'),
    'map page edited': (lambda root: edit(first_page(root), ' '), 'published catalog changed since the last full refresh: pages/'),
    'index replaced': (lambda root: edit(catalog(root) / 'index.sqlite3', 'x'), 'does not match its manifest'),
    'tile cache rebuilt': (lambda root: edit(tile_cache_manifest(root), ' '),
                           'published catalog changed since the last full refresh: caches/'),
    'tile cache removed': (lambda root: shutil.rmtree(tile_cache_manifest(root).parent),
                           'published catalog changed since the last full refresh: caches/'),
    'identity registry changed': (lambda root: edit(root / '.workbench/title-identities/registry.json', ' '),
                                  'published catalog changed since the last full refresh: identities'),
    'receipt damaged': (lambda root: (root / '.workbench/library-refresh.json').write_text('{', encoding='utf-8'),
                        'unreadable or from another version'),
    'receipt removed': (lambda root: (root / '.workbench/library-refresh.json').unlink(), 'no receipt'),
}


@pytest.mark.parametrize('damage', DAMAGE)
def test_a_changed_or_damaged_published_catalog_runs_the_full_refresh(library, capsys, damage):
    root, refresh = library
    full_then_smart_ready(root, refresh, capsys)
    mutate, expected = DAMAGE[damage]
    mutate(root)
    reason = check(root, refresh)
    assert reason is not None and expected in reason
    if damage in ('map page removed', 'tile cache removed'):
        assert refresh.main([]) == 0
        assert f'Full refresh: {reason}.' in capsys.readouterr().out
        assert check(root, refresh) is None
        assert len(pages(root)) == 2


def test_inputs_changing_during_a_full_refresh_record_no_receipt(library, capsys, monkeypatch):
    root, refresh = library
    real_run = refresh.subprocess.run

    def run(argv, **kwargs):
        result = real_run(argv, **kwargs)
        if 'build' in argv:
            edit(root / 'data/library/_meta/catalog_raw.json', ' ')  # a sync wrote meanwhile
        return result

    monkeypatch.setattr(refresh.subprocess, 'run', run)
    assert refresh.main([]) == 0
    assert ('The next refresh will also be full: input changed during the refresh: '
            'library/meta/catalog_raw.json.') in capsys.readouterr().out
    assert not (root / refresh.RECEIPT).exists()


def test_a_retired_labs_folder_edited_during_a_full_refresh_changes_nothing(library, capsys, monkeypatch):
    root, refresh = library
    real_run = refresh.subprocess.run

    def run(argv, **kwargs):
        result = real_run(argv, **kwargs)
        if 'build' in argv:
            edit(root / 'Labs/Fictional/game.toml', '#')  # a leftover project file changed meanwhile
        return result

    monkeypatch.setattr(refresh.subprocess, 'run', run)
    assert refresh.main(['--full']) == 0
    assert 'The next refresh will also be full' not in capsys.readouterr().out
    assert (root / refresh.RECEIPT).is_file()
    assert 'labs' not in json.loads((root / refresh.RECEIPT).read_text(encoding='utf-8'))['inputs']
    assert check(root, refresh) is None


def test_a_receipt_from_before_labs_was_retired_reuses_the_library_rows(library, capsys):
    root, refresh = library
    full_then_smart_ready(root, refresh, capsys)
    receipt = root / refresh.RECEIPT
    document = json.loads(receipt.read_text(encoding='utf-8'))
    document['inputs']['labs'] = {'Fictional': {'game.toml': '0' * 64}}
    receipt.write_text(json.dumps(document), encoding='utf-8')
    path, reason, _, _, library_unchanged, pages_unchanged = plan(root, refresh)
    assert (path, library_unchanged, pages_unchanged) == ('full', True, True), reason
    assert reason.startswith('input changed: labs')


def test_inputs_that_cannot_be_fingerprinted_say_so_and_record_no_receipt(library, capsys, monkeypatch):
    root, refresh = library

    def unlistable(directory, *, skip=frozenset()):
        raise PermissionError(f'cannot list {Path(directory).name}')

    monkeypatch.setattr(refresh, '_listing', unlistable)
    assert refresh.main([]) == 0
    out = capsys.readouterr().out
    assert 'Full refresh: cannot fingerprint the library inputs (cannot list library)' in out
    assert ('The next refresh will also be full: the library inputs could not be fingerprinted '
            'when the refresh started.') in out
    assert refresh.main(['--full']) == 0
    out = capsys.readouterr().out
    assert 'No receipt will be recorded: cannot fingerprint the library inputs (' in out
    assert not (root / refresh.RECEIPT).exists()


def test_json_mode_prints_only_its_result_on_both_paths(library, capsys):
    root, refresh = library
    for _ in range(2):
        assert refresh.main(['--json']) == 0
        assert capsys.readouterr().out == '{"ok": true}\n'
    assert [call[0] for call in refresh.calls] == ['build', 'browse', 'browse']
    assert '--library-only' in refresh.calls[-1]


def test_a_failed_full_refresh_keeps_the_receipt_which_holds_only_while_the_catalog_is_unchanged(
        library, capsys, monkeypatch):
    root, refresh = library
    full_then_smart_ready(root, refresh, capsys)
    real_run = refresh.subprocess.run
    monkeypatch.setattr(refresh.subprocess, 'run',
                        lambda argv, **kwargs: subprocess.CompletedProcess(argv, 4))
    assert refresh.main(['--full']) == 4
    assert (root / refresh.RECEIPT).is_file()
    assert check(root, refresh) is None, 'nothing was published: the receipt still describes the catalog'
    monkeypatch.setattr(refresh.subprocess, 'run', lambda argv, **kwargs: (
        subprocess.CompletedProcess(argv, 4) if 'browse' in argv else real_run(argv, **kwargs)))
    assert refresh.main(['--full']) == 4
    assert (root / refresh.RECEIPT).is_file()
    assert check(root, refresh) is not None, 'its index was replaced: the kept receipt no longer allows a smart refresh'


RENDER_MAP_PAGE = '''
import sys
from pathlib import Path
from trainerctl.mirror_catalog import MirrorCatalog
from trainerctl.mirror_maps import render_map_page, write_map_stylesheet
mirror, out, root, target = map(Path, sys.argv[1:5])
catalog = MirrorCatalog(mirror, out_dir=out, root=root)
connection = catalog.connect()
try:
    row = dict(connection.execute("SELECT * FROM maps WHERE source_map_id = '696'").fetchone())
finally:
    connection.close()
target.write_text(render_map_page(catalog, row, mirror_root=catalog.mirror_root), encoding='utf-8', newline='')
write_map_stylesheet(catalog)
'''


def test_map_pages_embed_no_ui_file_and_link_the_stylesheet_that_carries_them(tmp_path, monkeypatch):
    """No ui file is a refresh input because none reaches a map page's own bytes.

    mirror_browser reads some ui files once at import, so the page is rendered
    by a fresh interpreter, and only a render with no ui edit around it counts.
    """
    from trainerctl.mirror_catalog import MirrorCatalog
    from trainerctl.mirror_maps import map_stylesheet_path

    mirror, out = make_mirror(tmp_path), tmp_path / 'out'
    built = MirrorCatalog(mirror, out_dir=out, root=tmp_path)
    built.build(maps_mode='deep')
    monkeypatch.setenv('PYTHONPATH', str(ROOT / 'src'))
    target = out / 'maps/source/page.html'
    target.parent.mkdir(parents=True)
    ui = ROOT / 'src/trainerctl/ui'

    def ui_texts():
        return {path.name: path.read_text(encoding='utf-8').replace('\r\n', '\n').strip()
                for path in sorted(ui.iterdir()) if path.is_file()}

    for _ in range(5):
        texts = ui_texts()
        subprocess.run([sys.executable, '-c', RENDER_MAP_PAGE, str(mirror), str(out), str(tmp_path), str(target)],
                       check=True, timeout=600)
        stylesheet = map_stylesheet_path(out).read_text(encoding='utf-8')
        if ui_texts() == texts:
            break
    else:
        pytest.fail('ui files kept changing while the map page was rendered')
    page = target.read_text(encoding='utf-8')
    assert '<link rel="stylesheet" href="map-pages.css">' in page
    for name, text in texts.items():
        if len(text) > 80:
            middle = len(text) // 2
            assert text[middle:middle + 80] not in page, name
    for name in ('dashboard.css', 'mirror-browser.css', 'map-viewer.css'):
        assert texts[name] in stylesheet, name
    assert texts['library-controls.css'] not in stylesheet  # no rule of it can match a map page


def add_cover(root):
    """Fetched art for the first indexed title, as fetch_covers records it."""
    index = catalog(root) / 'index.sqlite3'
    connection = sqlite3.connect(f'{index.as_uri()}?mode=ro', uri=True)
    try:
        stable_id, source_id = connection.execute(
            'SELECT stable_id, source_title_id FROM titles WHERE stable_id IS NOT NULL'
            ' AND source_title_id IS NOT NULL ORDER BY stable_id').fetchone()
    finally:
        connection.close()
    covers = root / 'data/library/covers'
    (covers / stable_id).mkdir(parents=True)
    (covers / stable_id / 'header.jpg').write_bytes(b'JPEG header')
    (covers / 'index.json').write_text(json.dumps({
        'version': 1, 'source': 'steam-store-cdn',
        'titles': {stable_id: {'source_title_id': str(source_id), 'files': {'header.jpg': {'bytes': 11}}}}}),
        encoding='utf-8')
    return f'covers/{stable_id}/header.jpg'


def test_library_page_flag_rerenders_only_the_library_page_without_a_fingerprint_check(library, capsys):
    root, refresh = library
    full_then_smart_ready(root, refresh, capsys)
    index = catalog(root) / 'index.sqlite3'
    kept_index = (index.read_bytes(), index.stat().st_mtime_ns)
    kept_pages = pages(root)
    receipt = (root / refresh.RECEIPT).read_bytes()
    tile = add_cover(root)
    replace(root / 'src/trainerctl/mirror_maps.py', 'GENERATOR = 1', 'GENERATOR = 2')  # would re-render map pages
    refresh.calls.clear()
    assert refresh.main(['--library-page']) == 0
    out = capsys.readouterr().out
    assert 'Library page:' in out and 'Full refresh' not in out and 'Smart refresh' not in out
    browser = catalog(root) / 'browser.html'
    assert refresh.calls == [['browse', '--output', str(catalog(root)), '--mirror', str(root / 'data/library'),
                              '--maps', 'deep', '--library-only', '--page', str(browser)]]
    assert (index.read_bytes(), index.stat().st_mtime_ns) == kept_index
    assert pages(root) == kept_pages
    assert tile in browser.read_text(encoding='utf-8')
    assert (root / refresh.RECEIPT).read_bytes() == receipt  # untouched: the next plain refresh decides
    assert 'code/pages/mirror_maps.py' in check(root, refresh)
    assert refresh.main(['--library-page', '--json']) == 0
    assert capsys.readouterr().out == '{"ok": true}\n'


def test_library_page_flag_needs_a_published_catalog(library, capsys):
    root, refresh = library
    assert refresh.main(['--library-page', '--json']) == 3
    assert capsys.readouterr().out == '{"ok": false, "code": "NO_CATALOG"}\n'
    assert refresh.main(['--library-page']) == 3
    assert 'No published catalog yet.' in capsys.readouterr().out
    assert refresh.calls == []


def test_library_page_flag_refuses_while_sync_holds_its_lease(library, capsys):
    from trainerctl.library_covers import SYNC_GUARD, SYNC_GUARD_MAX_BYTES, acquire_lease
    root, refresh = library
    full_then_smart_ready(root, refresh, capsys)
    refresh.calls.clear()
    lease = acquire_lease(root / 'data/library' / SYNC_GUARD, create=True, max_bytes=SYNC_GUARD_MAX_BYTES)
    assert lease is not None
    with lease:
        assert refresh.main(['--library-page', '--json']) == 3
    assert capsys.readouterr().out == '{"ok": false, "code": "SYNC_ACTIVE"}\n'
    assert refresh.calls == []


@pytest.mark.parametrize('argv', [['--library-page', '--full'], ['--library-page', '--local-only'],
                                  ['--library-page', '--library-page']])
def test_library_page_flag_rejects_other_refresh_modes(library, capsys, argv):
    root, refresh = library
    assert refresh.main(argv) == 3
    assert '--library-page re-renders only' in capsys.readouterr().out
    assert refresh.calls == []


# Schema-2 receipts (one hash over the whole package) migrate when provably still valid.

def schema_2_code(root, map_page_ui):
    """The schema-2 code fingerprint, re-implemented here as an independent reference."""
    package = root / 'src/trainerctl'
    digest = hashlib.sha256()
    names = []
    for path in package.rglob('*'):
        relative = path.relative_to(package).as_posix()
        parts = relative.split('/')
        if path.is_dir() or '__pycache__' in parts or (parts[0] == 'ui' and relative not in map_page_ui):
            continue
        names.append(relative)
    for relative in sorted(names):
        digest.update(relative.encode('utf-8') + b'\0' + (package / relative).read_bytes() + b'\0')
    return {'sha256': digest.hexdigest(), 'files': len(names)}


def as_schema_2(root, refresh):
    """The receipt the same full refresh wrote before per-file code tracking."""
    path = root / refresh.RECEIPT
    receipt = json.loads(path.read_text(encoding='utf-8'))
    receipt['schema'] = 2
    receipt['inputs']['code'] = schema_2_code(root, refresh.LEGACY_MAP_PAGE_UI)
    path.write_text(json.dumps(receipt), encoding='utf-8')
    return receipt


def test_the_legacy_code_fingerprint_is_the_schema_2_one(library):
    root, refresh = library
    edit(root / 'src/trainerctl/ui/mirror-browser.js', '// not hashed by schema 2\n')
    (root / 'src/trainerctl/__pycache__').mkdir()
    (root / 'src/trainerctl/__pycache__/cli.cpython-315.pyc').write_bytes(b'generated')
    assert refresh.legacy_generator_code(root) == schema_2_code(root, refresh.LEGACY_MAP_PAGE_UI)


def test_a_still_valid_schema_2_receipt_is_upgraded_without_a_full_refresh(library, capsys):
    root, refresh = library
    full_then_smart_ready(root, refresh, capsys)
    current = json.loads((root / refresh.RECEIPT).read_text(encoding='utf-8'))
    index = catalog(root) / 'index.sqlite3'
    kept_index = (index.read_bytes(), index.stat().st_mtime_ns)
    kept_pages = pages(root)
    legacy = as_schema_2(root, refresh)
    assert check(root, refresh) is None  # A check alone never rewrites the receipt.
    assert json.loads((root / refresh.RECEIPT).read_text(encoding='utf-8')) == legacy
    refresh.calls.clear()
    assert refresh.main([]) == 0
    out = capsys.readouterr().out
    assert 'Smart refresh:' in out and 'Refresh receipt upgraded to the current format' in out
    assert 'Full refresh' not in out
    assert [call[0] for call in refresh.calls] == ['browse'] and '--library-only' in refresh.calls[0]
    assert (index.read_bytes(), index.stat().st_mtime_ns) == kept_index
    assert pages(root) == kept_pages
    assert json.loads((root / refresh.RECEIPT).read_text(encoding='utf-8')) == current
    # Precise from now on: an unrelated module no longer forces a full refresh.
    edit(root / 'src/trainerctl/own_locations.py', '# edit\n')
    assert check(root, refresh) is None


def test_a_schema_2_receipt_after_any_source_edit_keeps_one_full_refresh(library, capsys):
    root, refresh = library
    full_then_smart_ready(root, refresh, capsys)
    as_schema_2(root, refresh)
    edit(root / 'src/trainerctl/own_locations.py', '# edit\n')  # Schema 2 cannot tell this file apart.
    reason = check(root, refresh)
    assert reason == ('the refresh receipt predates per-file code tracking and src/trainerctl changed since it '
                      'was written, so the changed file cannot be named')
    refresh.calls.clear()
    assert refresh.main([]) == 0
    assert f'Full refresh: {reason}.' in capsys.readouterr().out
    assert [call[0] for call in refresh.calls] == ['build', 'browse']
    assert json.loads((root / refresh.RECEIPT).read_text(encoding='utf-8'))['schema'] == refresh.RECEIPT_SCHEMA
    assert check(root, refresh) is None


@pytest.mark.parametrize('change', ['library metadata', 'map page removed', 'unreadable code'])
def test_a_schema_2_receipt_is_never_upgraded_past_other_changes(library, capsys, change):
    root, refresh = library
    full_then_smart_ready(root, refresh, capsys)
    legacy = as_schema_2(root, refresh)
    if change == 'library metadata':
        edit(root / 'data/library/_meta/maps_index.json', ' ')
        expected = 'input changed: library/meta/maps_index.json'
    elif change == 'map page removed':
        first_page(root).unlink()
        expected = 'missing or from another index'
    else:
        (root / 'src/trainerctl/mirror_maps.py').write_text('def broken(:\n', encoding='utf-8')
        expected = 'cannot fingerprint the library inputs ('
    assert expected in refresh.smart_refresh_check(root, catalog(root), root / refresh.RECEIPT, migrate=True)[0]
    assert json.loads((root / refresh.RECEIPT).read_text(encoding='utf-8')) == legacy


def test_json_mode_stays_quiet_while_upgrading_a_schema_2_receipt(library, capsys):
    root, refresh = library
    full_then_smart_ready(root, refresh, capsys)
    as_schema_2(root, refresh)
    assert refresh.main(['--json']) == 0
    assert capsys.readouterr().out == '{"ok": true}\n'
    assert json.loads((root / refresh.RECEIPT).read_text(encoding='utf-8'))['schema'] == refresh.RECEIPT_SCHEMA


# Schema-3 receipts (one flat code dict, ui files included) and the shared map stylesheet.

def as_schema_3(root, refresh, *, ui=True):
    """The receipt a schema-3 refresh wrote: flat code hashes, map-page ui files among them."""
    path = root / refresh.RECEIPT
    receipt = json.loads(path.read_text(encoding='utf-8'))
    code = refresh._generator_code(root, by_value=False)
    flat = {**code['index'], **code['pages']}
    if ui:
        flat.update({name: '0' * 64 for name in refresh.LEGACY_MAP_PAGE_UI})
    receipt['schema'] = 3
    receipt['inputs']['code'] = flat
    path.write_text(json.dumps(receipt), encoding='utf-8')
    return receipt


def test_a_schema_3_receipt_re_renders_map_pages_once_and_keeps_the_index(library, capsys):
    root, refresh = library
    full_then_smart_ready(root, refresh, capsys)
    index = catalog(root) / 'index.sqlite3'
    kept_index = (index.read_bytes(), index.stat().st_mtime_ns)
    as_schema_3(root, refresh)
    path, reason, *_ = plan(root, refresh)
    assert (path, reason) == ('pages', refresh.ONE_TIME_STYLESHEET)
    refresh.calls.clear()
    assert refresh.main([]) == 0
    out = capsys.readouterr().out
    assert f'Map pages refresh: {refresh.ONE_TIME_STYLESHEET}.' in out
    assert [call[0] for call in refresh.calls] == ['browse'] and '--library-only' not in refresh.calls[0]
    assert (index.read_bytes(), index.stat().st_mtime_ns) == kept_index
    assert json.loads((root / refresh.RECEIPT).read_text(encoding='utf-8'))['schema'] == refresh.RECEIPT_SCHEMA
    assert check(root, refresh) is None


def test_a_schema_3_receipt_names_page_code_changes_and_still_catches_index_ones(library, capsys):
    root, refresh = library
    full_then_smart_ready(root, refresh, capsys)
    as_schema_3(root, refresh, ui=False)
    assert plan(root, refresh)[:2] == ('smart', None)
    replace(root / 'src/trainerctl/mirror_maps.py', 'GENERATOR = 1', 'GENERATOR = 2')
    path, reason, *_ = plan(root, refresh)
    # A schema-3 receipt hashed mirror_maps whole; without its committed source no definition is proven.
    assert path == 'pages' and reason.startswith('map page code changed: code/pages/mirror_maps.py:')
    edit(root / 'src/trainerctl/files.py', 'EDITED = 1\n')
    path, reason, *_ = plan(root, refresh)
    assert path == 'full' and reason.startswith('input changed: code/index/files.py, code/pages/mirror_maps.py:')


def test_a_still_valid_schema_3_receipt_without_embedded_styles_is_upgraded(library, capsys):
    root, refresh = library
    full_then_smart_ready(root, refresh, capsys)
    current = json.loads((root / refresh.RECEIPT).read_text(encoding='utf-8'))
    as_schema_3(root, refresh, ui=False)
    assert refresh.main([]) == 0
    out = capsys.readouterr().out
    assert 'Smart refresh:' in out and 'Refresh receipt upgraded to the current format' in out
    assert json.loads((root / refresh.RECEIPT).read_text(encoding='utf-8')) == current


def test_every_refresh_rewrites_the_map_stylesheet(library, capsys):
    from trainerctl.mirror_maps import map_stylesheet_path
    root, refresh = library
    full_then_smart_ready(root, refresh, capsys)
    sheet = map_stylesheet_path(catalog(root))
    assert sheet.is_file()
    sheet.write_text('/* stale */', encoding='utf-8')
    assert refresh.main([]) == 0
    assert 'Smart refresh:' in capsys.readouterr().out
    assert sheet.read_text(encoding='utf-8') != '/* stale */'
    sheet.write_text('/* stale */', encoding='utf-8')
    assert refresh.main(['--library-page', '--json']) == 0
    assert sheet.read_text(encoding='utf-8') != '/* stale */'


def test_the_summary_names_the_path_and_times_each_step(library, capsys):
    root, refresh = library
    assert refresh.main([]) == 0
    out = capsys.readouterr().out
    summary = out[out.index('Refresh summary (full: no receipt from an earlier full refresh):'):]
    for label in ('Indexing catalog and maps', 'Rendering library pages',
                  'Recording the refresh receipt', 'total'):
        assert f'  {label}' in summary, label
    assert 'titles ' in summary and 'map pages ' in summary  # the commands' own phase times
    assert refresh.main([]) == 0
    out = capsys.readouterr().out
    assert 'Refresh summary (smart: library page only):' in out and 'Checking what changed' in out


# --after-sync: Sync Library's own steps, under the lease it already holds.

class HeldBySync:
    """A Sync Library stand-in: holds the sync lease and names itself as the refresh's parent."""

    def __init__(self, root, monkeypatch, *, pid=None):
        from trainerctl.library_covers import SYNC_GUARD, SYNC_GUARD_MAX_BYTES
        self.guard = root / 'data/library' / SYNC_GUARD
        self.guard.parent.mkdir(parents=True, exist_ok=True)
        self.guard.write_bytes(b'1')
        self.max_bytes = SYNC_GUARD_MAX_BYTES
        monkeypatch.setenv('TWEAKLOOM_SYNC_LEASE_PID', str(os.getppid() if pid is None else pid))
        self.holder = None

    def __enter__(self):
        code = ('import sys, time\n'
                'from pathlib import Path\n'
                'from trainerctl.library_covers import acquire_lease\n'
                f'lease = acquire_lease(Path(sys.argv[1]), create=False, max_bytes={self.max_bytes})\n'
                'print("held" if lease else "busy", flush=True)\n'
                'sys.stdin.read()\n')
        self.holder = subprocess.Popen([sys.executable, '-c', code, str(self.guard)], stdin=subprocess.PIPE,
                                       stdout=subprocess.PIPE, text=True)
        assert self.holder.stdout.readline().strip() == 'held'
        return self

    def __exit__(self, *exc):
        self.holder.stdin.close()
        self.holder.wait(timeout=60)


def test_after_sync_runs_under_the_parents_lease_and_records_a_receipt(library, capsys, monkeypatch):
    root, refresh = library
    with HeldBySync(root, monkeypatch):
        assert refresh.main(['--after-sync', '--json']) == 0
        assert capsys.readouterr().out == '{"ok": true}\n'
        assert [call[0] for call in refresh.calls] == ['build', 'browse']
        assert check(root, refresh) is None  # a sync now leaves a valid receipt
        refresh.calls.clear()
        assert refresh.main(['--after-sync', '--library-page', '--json']) == 0
        assert capsys.readouterr().out == '{"ok": true}\n'
        assert refresh.calls == [['browse', '--output', str(catalog(root)), '--mirror', str(root / 'data/library'),
                                  '--maps', 'deep', '--library-only', '--page', str(catalog(root) / 'browser.html')]]
        # Without --after-sync the same refresh refuses: the lease is the running sync's.
        assert refresh.main(['--json']) == 3
        assert capsys.readouterr().out == '{"ok": false, "code": "SYNC_ACTIVE"}\n'


@pytest.mark.parametrize('case', ['no lease', 'not the parent', 'no parent named'])
def test_after_sync_refuses_without_the_parents_lease(library, capsys, monkeypatch, case):
    root, refresh = library
    if case == 'no lease':
        HeldBySync(root, monkeypatch)  # names the parent, holds nothing
    elif case == 'not the parent':
        held = HeldBySync(root, monkeypatch, pid=os.getppid() + 1)
    else:
        monkeypatch.delenv('TWEAKLOOM_SYNC_LEASE_PID', raising=False)
    for argv in (['--after-sync', '--json'], ['--after-sync', '--library-page', '--json']):
        if case == 'not the parent':
            with held:
                assert refresh.main(argv) == 3
        else:
            assert refresh.main(argv) == 3
        assert capsys.readouterr().out == '{"ok": false, "code": "SYNC_LEASE_MISSING"}\n'
    assert refresh.calls == []
    assert refresh.main(['--after-sync']) == 3
    assert '--after-sync is only for Sync Library' in capsys.readouterr().out


@pytest.mark.parametrize('argv', [['--after-sync', '--wait-for-sync'], ['--after-sync', '--local-only']])
def test_after_sync_rejects_waiting_and_local_only(library, capsys, argv):
    root, refresh = library
    assert refresh.main(argv) == 3
    assert '--after-sync is for Sync Library itself' in capsys.readouterr().out
    assert refresh.calls == []


def test_the_smart_check_reopens_only_pages_whose_state_changed(library, capsys, monkeypatch):
    root, refresh = library
    full_then_smart_ready(root, refresh, capsys)
    opened = []
    real = refresh.current_map_pages

    def counting(base, generation, ids, **kwargs):
        ids = list(ids)
        opened.extend(ids)
        return real(base, generation, ids, **kwargs)

    monkeypatch.setattr(refresh, 'current_map_pages', counting)
    assert check(root, refresh) is None
    assert opened == []  # every page still has the size and time the receipt recorded after checking it
    page = first_page(root)
    info = page.stat()
    os.utime(page, ns=(info.st_atime_ns, info.st_mtime_ns + 1_000_000_000))
    reason = check(root, refresh)
    assert len(opened) == 1 and reason.startswith('published catalog changed since the last full refresh: pages/')


# By value: what code means, not its bytes.

def move_catalog_constant(root, value='1'):
    replace(root / 'src/trainerctl/mirror_catalog.py', 'CATALOG = 1', 'from .library_layout import CATALOG')
    edit(root / 'src/trainerctl/library_layout.py', f'CATALOG = {value}\n')


def test_a_constant_moved_to_the_layout_module_keeps_smart_until_its_value_changes(library, capsys):
    root, refresh = library
    full_then_smart_ready(root, refresh, capsys)
    move_catalog_constant(root)
    assert check(root, refresh) is None
    replace(root / 'src/trainerctl/library_layout.py', "UNUSED = 'spare'", "UNUSED = 'changed'")
    assert check(root, refresh) is None  # a layout value nothing imports
    replace(root / 'src/trainerctl/library_layout.py', 'CATALOG = 1', 'CATALOG = 2')
    path, reason, *_ = plan(root, refresh)
    assert (path, reason) == ('full', 'input changed: code/index/mirror_catalog.py')
    replace(root / 'src/trainerctl/library_layout.py', 'CATALOG = 2', 'CATALOG = 1')
    replace(root / 'src/trainerctl/library_layout.py', "UNUSED = 'changed'", 'def helper():\n    return 1\n')
    path, reason, *_ = plan(root, refresh)
    # No longer constants only: the module counts whole, and the importer changed shape.
    assert path == 'full' and 'code/index/library_layout.py' in reason


def test_comments_docstrings_and_layout_keep_smart(library, capsys):
    root, refresh = library
    full_then_smart_ready(root, refresh, capsys)
    package = root / 'src/trainerctl'
    edit(package / 'mirror_catalog.py', '# a comment\n')
    replace(package / 'mirror_catalog.py', 'from .files import plain', '"""Catalog."""\nfrom .files import plain')
    replace(package / 'mirror_browser.py', 'def base_css():\n    return STYLE',
            'def base_css():\n    """Shared base."""\n\n    return STYLE  # as before')
    assert check(root, refresh) is None
    replace(package / 'mirror_catalog.py', 'CATALOG = 1', 'CATALOG = 1\nCATALOG += 1')
    assert 'code/index/mirror_catalog.py' in check(root, refresh), 'a rebound name is not a constant'


def as_schema_4(root, refresh):
    """The receipt a schema-4 refresh wrote: the same split, code hashed as source bytes."""
    path = root / refresh.RECEIPT
    receipt = json.loads(path.read_text(encoding='utf-8'))
    receipt['schema'] = 4
    receipt['inputs']['code'] = refresh._generator_code(root, by_value=False)
    path.write_text(json.dumps(receipt), encoding='utf-8')
    return receipt


def units_key_in(root):
    from trainerctl.mirror_catalog import UNIT_CACHE_NAME
    with sqlite3.connect(catalog(root) / UNIT_CACHE_NAME) as db:
        return json.loads(db.execute("SELECT value FROM meta WHERE key = 'key'").fetchone()[0])


def test_a_schema_4_receipt_is_upgraded_and_its_index_units_rekeyed(library, capsys):
    root, refresh = library
    full_then_smart_ready(root, refresh, capsys)
    current = json.loads((root / refresh.RECEIPT).read_text(encoding='utf-8'))
    legacy = as_schema_4(root, refresh)
    stored = units_key_in(root)
    assert stored[1] == refresh.units_key(root, current['inputs'])
    with sqlite3.connect(catalog(root) / 'index-units.sqlite3') as db:
        db.execute("UPDATE meta SET value = ? WHERE key = 'key'",
                   (json.dumps([stored[0], refresh._units_key_v1(legacy['inputs'])] + stored[2:]),))
    refresh.calls.clear()
    assert refresh.main([]) == 0
    out = capsys.readouterr().out
    assert 'Smart refresh:' in out and 'Refresh receipt upgraded to the current format' in out
    assert json.loads((root / refresh.RECEIPT).read_text(encoding='utf-8')) == current
    assert units_key_in(root) == stored, 'units recorded under the byte-form key stay usable'


def test_a_schema_4_receipt_cannot_prove_a_moved_constant_without_its_committed_source(library, capsys):
    root, refresh = library
    full_then_smart_ready(root, refresh, capsys)
    as_schema_4(root, refresh)
    move_catalog_constant(root)
    path, reason, *_ = plan(root, refresh)
    assert (path, reason) == ('full', 'input changed: code/index/mirror_catalog.py')


@pytest.mark.skipif(shutil.which('git') is None, reason='needs git')
def test_a_schema_4_receipt_proves_a_moved_constant_against_the_committed_source(library, capsys):
    root, refresh = library
    full_then_smart_ready(root, refresh, capsys)
    git = ['git', '-c', 'core.autocrlf=false', '-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.invalid']
    subprocess.run(git + ['init', '-q'], cwd=root, check=True)
    subprocess.run(git + ['add', 'src'], cwd=root, check=True)
    subprocess.run(git + ['commit', '-q', '-m', 'fixture'], cwd=root, check=True)
    as_schema_4(root, refresh)
    move_catalog_constant(root)
    edit(root / 'src/trainerctl/mirror_catalog.py', '# moved to the layout module\n')
    assert plan(root, refresh)[:2] == ('smart', None)
    # Committing the move puts the recorded source behind HEAD: it is still found in history.
    subprocess.run(git + ['commit', '-q', '-am', 'move'], cwd=root, check=True)
    subprocess.run(git + ['add', 'src'], cwd=root, check=True)
    subprocess.run(git + ['commit', '-q', '-m', 'layout'], cwd=root, check=False)
    assert plan(root, refresh)[:2] == ('smart', None)
    # Line endings converted on checkout change no digest.
    for path in (root / 'src/trainerctl').glob('*.py'):
        path.write_bytes(path.read_bytes().replace(b'\r\n', b'\n').replace(b'\n', b'\r\n'))
    assert plan(root, refresh)[:2] == ('smart', None)
    replace(root / 'src/trainerctl/library_layout.py', 'CATALOG = 1', 'CATALOG = 3')
    path, reason, *_ = plan(root, refresh)
    assert (path, reason) == ('full', 'input changed: code/index/mirror_catalog.py')


# The units key covers only what a recorded index unit depends on.

REVIEWED_UNITS = {
    'datapacks.py:MAP_JSON_MAX_BYTES',
    'files.py:reject_link',
    'files.py:require_plain_path',
    'mirror_catalog.py:BuildStats',
    'mirror_catalog.py:COVERAGE_PMTILES',
    'mirror_catalog.py:COVERAGE_XYZ',
    'mirror_catalog.py:DEFAULT_TILE_SIZE',
    'mirror_catalog.py:GAP_LABELS',
    'mirror_catalog.py:GAP_MALFORMED_SOURCE',
    'mirror_catalog.py:GAP_NOT_COLLECTED',
    'mirror_catalog.py:GAP_NOT_TESTED',
    'mirror_catalog.py:GAP_SAVED',
    'mirror_catalog.py:GAP_UNRESOLVED_TITLE',
    'mirror_catalog.py:GAP_UPSTREAM_MISSING',
    'mirror_catalog.py:HEX64_RE',
    'mirror_catalog.py:HEX_COLOR_RE',
    'mirror_catalog.py:MAPS_DEEP',
    'mirror_catalog.py:MAPS_SKIP',
    'mirror_catalog.py:MODIFIER_ORDER',
    'mirror_catalog.py:MirrorCatalog.<class>',
    'mirror_catalog.py:MirrorCatalog._build_games',
    'mirror_catalog.py:MirrorCatalog._build_maps',
    'mirror_catalog.py:MirrorCatalog._build_titles',
    'mirror_catalog.py:MirrorCatalog._collect_assets',
    'mirror_catalog.py:MirrorCatalog._first_available_image',
    'mirror_catalog.py:MirrorCatalog._games_folder',
    'mirror_catalog.py:MirrorCatalog._insert_maps',
    'mirror_catalog.py:MirrorCatalog._listing_state',
    'mirror_catalog.py:MirrorCatalog._map_unit',
    'mirror_catalog.py:MirrorCatalog._path_state',
    'mirror_catalog.py:MirrorCatalog._previous_units',
    'mirror_catalog.py:MirrorCatalog._read',
    'mirror_catalog.py:MirrorCatalog._read_trainer',
    'mirror_catalog.py:MirrorCatalog._read_variant',
    'mirror_catalog.py:MirrorCatalog._recover_unlisted_titles',
    'mirror_catalog.py:MirrorCatalog._reference_alias',
    'mirror_catalog.py:MirrorCatalog._render_payload',
    'mirror_catalog.py:MirrorCatalog._require_plain_source',
    'mirror_catalog.py:MirrorCatalog._source_states',
    'mirror_catalog.py:MirrorCatalog._sources_unchanged',
    'mirror_catalog.py:MirrorCatalog._title_art',
    'mirror_catalog.py:MirrorCatalog._unit_key',
    'mirror_catalog.py:MirrorCatalog._variant_row',
    'mirror_catalog.py:MirrorCatalog._write_units',
    'mirror_catalog.py:MirrorCatalog.relative',
    'mirror_catalog.py:SECRET_NAME_RE',
    'mirror_catalog.py:STABLE_ID_RE',
    'mirror_catalog.py:UNDEFINED_TOKEN',
    'mirror_catalog.py:UNIT_CACHE_FORMAT',
    'mirror_catalog.py:UNIT_CACHE_NAME',
    'mirror_catalog.py:VK_MODIFIERS',
    'mirror_catalog.py:VK_NAMES',
    'mirror_catalog.py:_EMPTY_RENDER',
    'mirror_catalog.py:_Listing',
    'mirror_catalog.py:_Units',
    'mirror_catalog.py:_as_color',
    'mirror_catalog.py:_as_flag',
    'mirror_catalog.py:_as_int',
    'mirror_catalog.py:_asset_identity',
    'mirror_catalog.py:_is_malformed_reference',
    'mirror_catalog.py:_is_number',
    'mirror_catalog.py:_is_secret_reference',
    'mirror_catalog.py:_merge_stats',
    'mirror_catalog.py:_read_ahead',
    'mirror_catalog.py:_staged_writes',
    'mirror_catalog.py:_stats_delta',
    'mirror_catalog.py:format_hotkeys',
    'mirror_catalog.py:reserve_stable_id',
    'mirror_catalog.py:slugify',
    'mirror_catalog.py:vk_name',
    'mirror_map_tiles.py:effective_tile_source',
    'title_identity.py:IDENTITY_REPAIR',
    'title_identity.py:REFERENCE_ID',
    'title_identity.py:TitleIdentityError',
}


def test_the_real_unit_closure_is_the_reviewed_one():
    """Fails when the unit derivation reaches new code: does it shape a unit's output?"""
    spec = importlib.util.spec_from_file_location('refresh_library_units', TOOL)
    refresh = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(refresh)
    code = refresh._unit_code(ROOT)
    assert set(code) == REVIEWED_UNITS
    assert not any(name.startswith(('catalog_publication.py', 'mirror_catalog.py:MirrorCatalog._write_meta',
                                    'mirror_catalog.py:MirrorCatalog._bind_local_mods')) for name in code)


def test_index_units_stay_reusable_across_other_index_code_changes(library, capsys):
    root, refresh = library
    full_then_smart_ready(root, refresh, capsys)
    package = root / 'src/trainerctl'
    key = refresh.units_key(root, refresh.refresh_inputs(root))
    assert key is not None
    replace(package / 'mirror_catalog.py', "return 'meta'", "return 'meta v2'")
    path, reason, *_ = plan(root, refresh)
    assert (path, reason) == ('full', 'input changed: code/index/mirror_catalog.py')
    assert refresh.units_key(root, refresh.refresh_inputs(root)) == key
    refresh.calls.clear()
    assert refresh.main([]) == 0
    build = refresh.calls[0]
    assert build[build.index('--units-key') + 1] == key and '--reuse-units' in build
    for old, new in (("return 'read'", "return 'read v2'"), ('CATALOG = 1', 'CATALOG = 2'),
                     ("return 'games'", "return 'games v2'")):
        replace(package / 'mirror_catalog.py', old, new)
        changed = refresh.units_key(root, refresh.refresh_inputs(root))
        assert changed != key, old
        key = changed


def test_unit_code_that_cannot_be_traced_records_no_units(library, capsys):
    root, refresh = library
    full_then_smart_ready(root, refresh, capsys)
    replace(root / 'src/trainerctl/mirror_catalog.py', 'def _map_unit(self):', 'def _map_units(self):')
    assert refresh.units_key(root, refresh.refresh_inputs(root)) is None
    refresh.calls.clear()
    assert refresh.main([]) == 0
    assert '--units-key' not in refresh.calls[0]


def test_units_recorded_under_the_older_all_code_key_are_rekeyed(library, capsys):
    root, refresh = library
    full_then_smart_ready(root, refresh, capsys)
    receipt = json.loads((root / refresh.RECEIPT).read_text(encoding='utf-8'))
    stored = units_key_in(root)
    with sqlite3.connect(catalog(root) / 'index-units.sqlite3') as db:
        db.execute("UPDATE meta SET value = ? WHERE key = 'key'",
                   (json.dumps([stored[0], refresh._units_key_v1(receipt['inputs'])] + stored[2:]),))
    assert refresh.main([]) == 0
    assert 'Smart refresh:' in capsys.readouterr().out
    assert units_key_in(root) == stored


# Map pages are re-stamped, not re-rendered, when only the index around them changed.

def fresh_pages(root, generation):
    """What rendering every map page for this generation writes, by file name."""
    from trainerctl.mirror_catalog import MirrorCatalog
    from trainerctl.mirror_maps import _map_rows, map_page_path, render_map_page
    built = MirrorCatalog(root / 'data/library', out_dir=catalog(root), root=root)
    with built.reading() as connection:
        rows = [row for row in _map_rows(connection, None) if row.get('coverage_kind')]
    pages = {}
    for row in rows:
        target = map_page_path(built.out_dir, row['source_map_id'])
        pages[target.name] = render_map_page(built, row, mirror_root=built.mirror_root, page_dir=target.parent,
                                             generation=generation)
    return pages


def generation_of(root):
    return json.loads((catalog(root) / 'manifest.json').read_text(encoding='utf-8'))['generation_id']


def test_index_code_changes_restamp_map_pages_instead_of_rendering_them(library, capsys):
    root, refresh = library
    full_then_smart_ready(root, refresh, capsys)
    before = generation_of(root)
    edit(root / 'src/trainerctl/files.py', 'EDITED = 1\n')
    assert refresh.main([]) == 0
    out = capsys.readouterr().out
    assert 'Full refresh: input changed: code/index/files.py' in out
    assert 'library rows are reused' in out
    after = generation_of(root)
    assert after != before
    assert 're-stamping them for the new catalog index' in out and 'restamping map pages' in out
    rendered = fresh_pages(root, after)
    assert rendered and {name: (catalog(root) / 'maps/source' / name).read_text(encoding='utf-8')
                         for name in rendered} == rendered
    assert check(root, refresh) is None



def test_a_rebuilt_lua_helper_is_not_a_refresh_input(library, capsys):
    """Every app build rewrites the Lua helper; the index never runs it."""
    root, refresh = library
    full_then_smart_ready(root, refresh, capsys)
    helper = root / 'app/native/own'
    helper.mkdir(parents=True)
    image = b'fictional helper, build 2'
    (helper / 'tweakloom-own-host.exe').write_bytes(image)
    (helper / 'receipt.json').write_text(json.dumps({
        'schema': 1, 'filename': 'tweakloom-own-host.exe', 'adapter': 'fictional',
        'sha256': hashlib.sha256(image).hexdigest()}), encoding='utf-8')
    assert check(root, refresh) is None


def written_pages(root, names):
    return {name: (catalog(root) / 'maps/source' / name).read_text(encoding='utf-8') for name in names}


def test_a_library_change_keeps_the_map_pages_whose_own_files_held(library, capsys):
    root, refresh = library
    full_then_smart_ready(root, refresh, capsys)
    edit(root / 'data/library/_meta/maps_index.json', ' ')  # Sync rewrote its indexes; no map changed.
    assert refresh.main([]) == 0
    out = capsys.readouterr().out
    assert 're-stamping' not in out and 'restamping map pages' not in out
    assert '2 offline map viewer pages (2 unchanged and kept, 0 rendered)' in out
    rendered = fresh_pages(root, generation_of(root))
    assert written_pages(root, rendered) == rendered
    edit(root / 'data/library/maps/1/696/notes.txt')  # Sync changed one map's own folder,
    edit(root / 'data/library/_meta/maps_index.json', ' ')  # and rewrote its indexes again.
    assert refresh.main([]) == 0
    out = capsys.readouterr().out
    assert '2 offline map viewer pages (1 unchanged and kept, 1 rendered)' in out
    rendered = fresh_pages(root, generation_of(root))
    assert written_pages(root, rendered) == rendered
    assert check(root, refresh) is None


def test_a_map_page_code_change_renders_every_map_page(library, capsys):
    root, refresh = library
    full_then_smart_ready(root, refresh, capsys)
    replace(root / 'src/trainerctl/mirror_maps.py', 'GENERATOR = 1', 'GENERATOR = 2')
    edit(root / 'data/library/_meta/maps_index.json', ' ')
    assert refresh.main([]) == 0
    out = capsys.readouterr().out
    assert '2 offline map viewer pages' in out and 'unchanged and kept' not in out
    rendered = fresh_pages(root, generation_of(root))
    assert written_pages(root, rendered) == rendered


# Map pages count only the code that renders and writes them.

def test_page_orchestration_keeps_smart_and_rendering_code_does_not(library, capsys):
    root, refresh = library
    full_then_smart_ready(root, refresh, capsys)
    package = root / 'src/trainerctl'
    replace(package / 'mirror_maps.py', 'return [_write_map()]', 'return [_write_map() for _ in range(1)]')
    edit(package / 'mirror_maps.py', 'def _restamp_pages():\n    return set()\n')
    assert check(root, refresh) is None
    replace(package / 'mirror_maps.py', 'def _write_map():\n    return render_map_page()',
            'def _write_map():\n    return render_map_page() or None')
    path, reason, *_ = plan(root, refresh)
    assert (path, reason) == ('pages', 'map page code changed: code/pages/mirror_maps.py:_write_map')


def as_schema_5(root, refresh):
    """The receipt a schema-5 refresh wrote: by value, map-page code as the browse command and mirror_maps whole."""
    path = root / refresh.RECEIPT
    receipt = json.loads(path.read_text(encoding='utf-8'))
    receipt['schema'] = 5
    receipt['inputs']['code'] = refresh._generator_code(root, pages='modules')
    path.write_text(json.dumps(receipt), encoding='utf-8')
    return receipt


def test_a_schema_5_receipt_keeps_map_pages_when_only_orchestration_changed(library, capsys):
    root, refresh = library
    full_then_smart_ready(root, refresh, capsys)
    current = json.loads((root / refresh.RECEIPT).read_text(encoding='utf-8'))
    as_schema_5(root, refresh)
    assert plan(root, refresh)[:2] == ('smart', None)  # unchanged: proven from the current files
    replace(root / 'src/trainerctl/mirror_maps.py', 'return [_write_map()]', 'return [_write_map() for _ in range(1)]')
    path, reason, *_ = plan(root, refresh)
    assert path == 'pages', 'without the recorded source, mirror_maps cannot be split into its definitions'
    if shutil.which('git') is None:
        return
    replace(root / 'src/trainerctl/mirror_maps.py', 'return [_write_map() for _ in range(1)]', 'return [_write_map()]')
    git = ['git', '-c', 'core.autocrlf=false', '-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.invalid']
    subprocess.run(git + ['init', '-q'], cwd=root, check=True)
    subprocess.run(git + ['add', 'src'], cwd=root, check=True)
    subprocess.run(git + ['commit', '-q', '-m', 'fixture'], cwd=root, check=True)
    replace(root / 'src/trainerctl/mirror_maps.py', 'return [_write_map()]', 'return [_write_map() for _ in range(1)]')
    subprocess.run(git + ['commit', '-q', '-am', 'orchestration'], cwd=root, check=True)
    assert plan(root, refresh)[:2] == ('smart', None)  # proven against the committed source it recorded
    refresh.calls.clear()
    assert refresh.main([]) == 0
    assert 'Smart refresh:' in capsys.readouterr().out
    assert json.loads((root / refresh.RECEIPT).read_text(encoding='utf-8'))['inputs'] == refresh.refresh_inputs(root)
    replace(root / 'src/trainerctl/mirror_maps.py', 'GENERATOR = 1', 'GENERATOR = 3')
    path, reason, *_ = plan(root, refresh)
    assert (path, reason) == ('pages', 'map page code changed: code/pages/mirror_maps.py:GENERATOR')


# A receipt that is missing, outdated or never recorded (a refresh that was
# stopped, failed or saw its inputs edited): the checkpoints earlier refreshes
# left still prove the library rows and map pages that did not change.

def page_texts(root, names):
    return {name: (catalog(root) / 'maps/source' / name).read_text(encoding='utf-8') for name in names}


def map_page_phases(out):
    """The browse command's phase times in the refresh summary."""
    return next(line.strip() for line in out.splitlines() if line.strip().startswith('writing offline map pages'))


def rendered_any(out):
    return re.search(r'(?:^|, )map pages [0-9.]+s', map_page_phases(out)) is not None


def runs(root, refresh):
    return json.loads((catalog(root) / refresh.JOURNAL_NAME).read_text(encoding='utf-8'))


@pytest.mark.parametrize('argv', [[], ['--json']])
def test_a_lost_receipt_still_reuses_the_library_rows_and_restamps_the_map_pages(library, capsys, argv):
    root, refresh = library
    full_then_smart_ready(root, refresh, capsys)
    before = generation_of(root)
    (root / refresh.RECEIPT).unlink()
    refresh.calls.clear()
    assert refresh.main(argv) == 0
    out = capsys.readouterr().out
    assert '--trust-library' in refresh.calls[0], 'the index checkpoint proves the library unchanged'
    after = generation_of(root)
    assert after != before
    rendered = fresh_pages(root, after)
    assert rendered and page_texts(root, rendered) == rendered
    assert check(root, refresh) is None, 'the receipt is recorded again: the next refresh is smart'
    assert runs(root, refresh)[-1]['reason'] == 'no receipt from an earlier full refresh'
    if argv:
        assert out == '{"ok": true}\n'
        return
    assert 'Full refresh: no receipt from an earlier full refresh.' in out
    assert f'The library is unchanged since catalog index {before[:8]}: its library rows are reused' in out
    assert 'library units (unchanged library); read 0' in out
    assert 're-stamping them for the new catalog index' in out
    assert 'restamping map pages' in map_page_phases(out) and not rendered_any(out)


def test_a_smart_refresh_records_the_checkpoints_its_receipt_proves(library, capsys):
    root, refresh = library
    full_then_smart_ready(root, refresh, capsys)
    (catalog(root) / refresh.CHECKPOINTS_NAME).unlink()  # a catalog from before checkpoints existed
    kept = pages(root)
    assert refresh.main([]) == 0
    assert 'Smart refresh:' in capsys.readouterr().out
    assert pages(root) == kept
    recorded = refresh.read_checkpoints(catalog(root))
    assert recorded['index']['generation'] == generation_of(root)
    assert [(page['generation'], page['complete']) for page in recorded['pages']] == [(generation_of(root), True)]
    (root / refresh.RECEIPT).unlink()
    refresh.calls.clear()
    assert refresh.main([]) == 0
    out = capsys.readouterr().out
    assert '--trust-library' in refresh.calls[0]
    assert 'restamping map pages' in map_page_phases(out) and not rendered_any(out)


def stop_before(refresh, monkeypatch, command):
    """Stop the refresh where it starts ``command``, as Ctrl+C or a closing app does."""
    real_run = refresh.subprocess.run

    def run(argv, **kwargs):
        if command in argv:
            raise KeyboardInterrupt
        return real_run(argv, **kwargs)

    monkeypatch.setattr(refresh.subprocess, 'run', run)
    return real_run


@pytest.mark.parametrize('progress', ['before its map pages', 'midway through its map pages'])
def test_a_refresh_stopped_after_publishing_its_index_leaves_what_the_next_one_reuses(
        library, capsys, monkeypatch, progress):
    root, refresh = library
    full_then_smart_ready(root, refresh, capsys)
    first = generation_of(root)
    edit(root / 'src/trainerctl/files.py', 'EDITED = 1\n')  # index code changed: a full refresh
    real_run = stop_before(refresh, monkeypatch, 'browse')
    with pytest.raises(KeyboardInterrupt):
        refresh.main([])
    capsys.readouterr()
    stopped = generation_of(root)
    assert stopped != first, 'the stopped refresh published its index'
    assert (root / refresh.RECEIPT).is_file(), 'the previous receipt is kept'
    assert plan(root, refresh)[0] == 'full', 'but it no longer vouches for the catalog'
    assert runs(root, refresh)[-1]['status'] == 'stopped' and 'receipt' not in runs(root, refresh)[-1]
    if progress == 'midway through its map pages':
        from trainerctl.mirror_maps import _restamp_pages
        db = sqlite3.connect(f"{(catalog(root) / 'index.sqlite3').as_uri()}?mode=ro", uri=True)
        try:
            first_map = db.execute('SELECT source_map_id FROM maps WHERE coverage_kind IS NOT NULL '
                                   'ORDER BY source_map_id').fetchone()[0]
        finally:
            db.close()
        assert _restamp_pages(catalog(root), first, stopped, [{'source_map_id': first_map}]) == {first_map}
    monkeypatch.setattr(refresh.subprocess, 'run', real_run)
    refresh.calls.clear()
    assert refresh.main([]) == 0
    out = capsys.readouterr().out
    assert f'The library is unchanged since catalog index {stopped[:8]}: its library rows are reused' in out
    assert '--trust-library' in refresh.calls[0]
    assert 'restamping map pages' in map_page_phases(out) and not rendered_any(out), \
        'pages of both the earlier and the stopped refresh are re-stamped'
    rendered = fresh_pages(root, generation_of(root))
    assert page_texts(root, rendered) == rendered
    assert check(root, refresh) is None
    assert runs(root, refresh)[-1]['receipt'] == 'recorded'


@pytest.mark.parametrize('change', ['library metadata', 'library settings', 'map page code'])
def test_without_a_receipt_real_changes_are_still_rebuilt(library, capsys, change):
    root, refresh = library
    full_then_smart_ready(root, refresh, capsys)
    (root / refresh.RECEIPT).unlink()
    mutate, _, _, library_rows_reusable = CHANGES[change]
    mutate(root)
    refresh.calls.clear()
    assert refresh.main([]) == 0
    out = capsys.readouterr().out
    assert 'Full refresh: no receipt from an earlier full refresh.' in out
    assert ('--trust-library' in refresh.calls[0]) is (change == 'map page code')
    assert 're-stamping' not in out and 'restamping map pages' not in out
    rendered = fresh_pages(root, generation_of(root))
    assert page_texts(root, rendered) == rendered
    assert check(root, refresh) is None


def damage_checkpoints(root, refresh, damage):
    path = catalog(root) / refresh.CHECKPOINTS_NAME
    document = json.loads(path.read_text(encoding='utf-8'))
    if damage == 'unreadable':
        path.write_text('{"schema": 1, "index": ', encoding='utf-8')
        return
    if damage == 'other schema':
        document['schema'] = 2
    elif damage == 'other index':
        document['index']['generation'] = 'f' * 32
        document['pages'] = [{**page, 'generation': 'f' * 32} for page in document['pages']]
    elif damage == 'other library':
        document['index']['basis'] = 'e' * 64
        document['pages'] = [{**page, 'basis': 'e' * 64} for page in document['pages']]
    path.write_text(json.dumps(document), encoding='utf-8')


@pytest.mark.parametrize('damage', ['unreadable', 'other schema', 'other index', 'other library'])
def test_checkpoints_that_do_not_plainly_hold_are_not_used(library, capsys, damage):
    root, refresh = library
    full_then_smart_ready(root, refresh, capsys)
    (root / refresh.RECEIPT).unlink()
    damage_checkpoints(root, refresh, damage)
    (catalog(root) / 'map-pages.sqlite3').unlink()  # Each page's own record would keep it otherwise.
    refresh.calls.clear()
    assert refresh.main([]) == 0
    out = capsys.readouterr().out
    assert '--trust-library' not in refresh.calls[0] and 'library rows are reused' not in out
    assert 'restamping map pages' not in map_page_phases(out) and rendered_any(out)
    rendered = fresh_pages(root, generation_of(root))
    assert page_texts(root, rendered) == rendered
    assert check(root, refresh) is None
    assert refresh.read_checkpoints(catalog(root))['index']['generation'] == generation_of(root)


def test_the_journal_records_how_each_refresh_began_and_ended(library, capsys, monkeypatch):
    root, refresh = library
    assert refresh.main(['--json']) == 0
    assert refresh.main([]) == 0
    capsys.readouterr()
    real_run = refresh.subprocess.run
    monkeypatch.setattr(refresh.subprocess, 'run', lambda argv, **kwargs: (
        subprocess.CompletedProcess(argv, 4) if 'build' in argv else real_run(argv, **kwargs)))
    assert refresh.main(['--full']) == 4
    found = runs(root, refresh)
    assert [(run['mode'], run['options'], run['path'], run['status']) for run in found] == [
        ('json', [], 'full', 0), ('console', [], 'smart', 0), ('console', ['--full'], 'full', 4)]
    assert found[0]['reason'] == 'no receipt from an earlier full refresh' and found[0]['receipt'] == 'recorded'
    assert all(run['started'] <= run['ended'] for run in found)
    for _ in range(refresh.MAX_JOURNAL_RUNS):
        refresh.journal(catalog(root), {'run': os.urandom(4).hex()})
    assert len(runs(root, refresh)) == refresh.MAX_JOURNAL_RUNS
