"""Parallel map pages: the same pages, bytes and tile caches as one process, and
safe fallbacks when a worker fails (fictional mirror, real worker processes)."""
import json
import os
from pathlib import Path
import shutil
import sqlite3
import subprocess
import sys

import pytest

from trainerctl import mirror_maps
from trainerctl.mirror_catalog import MirrorCatalog, MirrorError

from test_mirror_map_tiles import archive_fixture
from test_mirror_maps import make_mirror

ROOT = Path(__file__).resolve().parents[1]


@pytest.fixture
def catalog(tmp_path):
    mirror = make_mirror(tmp_path)
    archive_fixture(mirror / 'maps/1/700/tiles/map.pmtiles', levels=2)
    built = MirrorCatalog(mirror, out_dir=tmp_path / 'out', root=tmp_path)
    built.build(maps_mode='deep')
    return built


def outputs(catalog):
    """Every page and tile-cache file the renderer wrote, by relative path (not the shared stylesheet)."""
    found = {}
    for folder in ('maps/source', 'map-tiles'):
        base = catalog.out_dir / folder
        for path in sorted(base.rglob('*')) if base.exists() else []:
            if path.is_file() and path.name != mirror_maps.MAP_STYLESHEET:
                found[path.relative_to(catalog.out_dir).as_posix()] = path.read_bytes()
    return found


def clear(catalog):
    for folder in ('maps/source', 'map-tiles'):
        shutil.rmtree(catalog.out_dir / folder, ignore_errors=True)


def rows_and_groups(catalog):
    with catalog.reading() as connection:
        generation = mirror_maps.map_page_generation(catalog, connection)
        rows = [row for row in mirror_maps._map_rows(connection, None) if row.get('coverage_kind')]
    return rows, mirror_maps._page_groups(catalog, rows), generation


def one_process(catalog):
    written = mirror_maps.write_map_pages(catalog, workers=1)
    result = outputs(catalog)
    clear(catalog)
    return written, result


def test_parallel_pages_and_tile_caches_equal_one_process(catalog, capsys):
    written, expected = one_process(catalog)
    assert len(written) == 2 and any(name.startswith('map-tiles/') for name in expected)
    progress = []
    assert mirror_maps.write_map_pages(catalog, workers=2, progress=progress.append) == written
    assert outputs(catalog) == expected  # Tile caches were extracted again, by the workers.
    assert progress[-1] == 'map pages 2/2'
    assert 'Map page workers stopped' not in capsys.readouterr().err  # No silent fallback.


# Worker stand-ins; module level, so spawned workers import them from this file.
def crash_on_archive_map(rows, base, generation):
    if rows[0]['source_map_id'] == '700':
        os._exit(3)  # The worker process dies mid-run.
    return mirror_maps._render_page_group(rows, base, generation)


def out_of_memory(rows, base, generation):
    raise MemoryError('fictional exhaustion')


@pytest.mark.parametrize('render', [crash_on_archive_map, out_of_memory])
def test_a_failed_worker_falls_back_to_this_process_and_says_so(catalog, capsys, render):
    written, expected = one_process(catalog)
    rows, groups, generation = rows_and_groups(catalog)
    assert len(groups) == 2
    result = mirror_maps._write_pages_parallel(catalog, rows, groups, catalog.out_dir, generation, 2,
                                               render=render)
    assert result == written
    assert outputs(catalog) == expected
    err = capsys.readouterr().err
    assert 'Map page workers stopped (' in err and 'pages one at a time.' in err


def test_a_page_error_propagates_as_it_does_in_one_process(catalog, tmp_path):
    outside = tmp_path / 'elsewhere'
    with pytest.raises(MirrorError) as single:
        mirror_maps.write_map_pages(catalog, output_dir=outside, workers=1)
    with pytest.raises(MirrorError) as parallel:
        mirror_maps.write_map_pages(catalog, output_dir=outside, workers=2)
    assert str(parallel.value) == str(single.value)
    assert 'map page path escapes the catalog directory' in str(parallel.value)


@pytest.mark.parametrize('cpus,pages,setting,expected', [
    (32, 1007, '', 8), (10, 1007, '', 8), (6, 1007, '', 4), (3, 1007, '', 1), (None, 1007, '', 1),
    (32, 31, '', 1), (32, 1007, '1', 1), (32, 10, '3', 3), (32, 1007, 'many', 1), (32, 1007, '0', 1),
])
def test_worker_count_keeps_two_cpus_free_and_honours_the_override(monkeypatch, cpus, pages, setting, expected):
    monkeypatch.setattr(mirror_maps.os, 'cpu_count', lambda: cpus)
    monkeypatch.delenv(mirror_maps.MAP_PAGE_MODE_ENV, raising=False)
    monkeypatch.setenv(mirror_maps.MAP_PAGE_WORKERS_ENV, setting)
    assert mirror_maps.map_page_workers(pages) == expected
    assert mirror_maps.map_page_workers(pages, 2) == min(expected, 2)


@pytest.mark.parametrize('cpus,memory,cap,pages,expected', [
    (32, 45_000, '', 1007, 21),     # free memory at the 2 GB cap bounds it before the CPUs do
    (32, 200_000, '', 1007, 28),    # all CPUs but four
    (64, 500_000, '', 1007, 32),    # never more than MAX_INTERACTIVE_WORKERS
    (32, None, '', 1007, 8),        # unknown free memory: the background count
    (32, 45_000, '1024', 1007, 28),
    (32, 3_000, '', 1007, 1),
    (6, 45_000, '', 1007, 2),
    (32, 45_000, '', 31, 1),        # small refreshes stay in one process
])
def test_an_interactive_refresh_scales_workers_to_the_machine(monkeypatch, cpus, memory, cap, pages, expected):
    monkeypatch.setattr(mirror_maps.os, 'cpu_count', lambda: cpus)
    monkeypatch.setattr(mirror_maps, 'available_memory_mb', lambda: memory)
    monkeypatch.setenv(mirror_maps.MAP_PAGE_MODE_ENV, mirror_maps.INTERACTIVE)
    monkeypatch.setenv(mirror_maps.MAP_PAGE_WORKER_MEMORY_ENV, cap)
    monkeypatch.delenv(mirror_maps.MAP_PAGE_WORKERS_ENV, raising=False)
    assert mirror_maps.map_page_workers(pages) == expected
    assert mirror_maps.map_page_workers(pages, 3) == min(expected, 3)
    monkeypatch.setenv(mirror_maps.MAP_PAGE_WORKERS_ENV, '5')
    assert mirror_maps.map_page_workers(pages) == 5  # the override still wins


def test_free_memory_is_read_from_the_system():
    memory = mirror_maps.available_memory_mb()
    assert memory is None or memory > 0


@pytest.mark.skipif(sys.platform != 'win32', reason='Windows job objects and priority classes')
@pytest.mark.parametrize('mode,priority', [('', 'BELOW_NORMAL_PRIORITY_CLASS'), ('interactive', 'NORMAL')])
def test_interactive_workers_keep_normal_priority_and_the_memory_cap(mode, priority):
    probe = (
        'import ctypes\n'
        'from trainerctl import mirror_maps\n'
        'kernel32 = ctypes.WinDLL("kernel32")\n'
        'kernel32.GetCurrentProcess.restype = ctypes.c_void_p\n'
        'kernel32.GetPriorityClass.argtypes = [ctypes.c_void_p]\n'
        'kernel32.SetPriorityClass.argtypes = [ctypes.c_void_p, ctypes.c_uint32]\n'
        'kernel32.SetPriorityClass(kernel32.GetCurrentProcess(), 0x20)\n'
        'mirror_maps._limit_page_worker()\n'
        'try:\n'
        '    bytearray(512 << 20)\n'
        '    capped = False\n'
        'except MemoryError:\n'
        '    capped = True\n'
        'print(kernel32.GetPriorityClass(kernel32.GetCurrentProcess()), capped)\n')
    environment = {**os.environ, 'PYTHONPATH': str(ROOT / 'src'), mirror_maps.MAP_PAGE_WORKER_MEMORY_ENV: '256',
                   mirror_maps.MAP_PAGE_MODE_ENV: mode}
    result = subprocess.run([sys.executable, '-c', probe], env=environment, capture_output=True, text=True,
                            timeout=120, check=True)
    expected = mirror_maps.BELOW_NORMAL_PRIORITY_CLASS if priority != 'NORMAL' else 0x20
    assert result.stdout.split() == [str(expected), 'True']


@pytest.mark.skipif(sys.platform != 'win32', reason='Windows job objects and priority classes')
def test_workers_run_below_normal_inside_a_memory_cap():
    probe = (
        'import ctypes\n'
        'from trainerctl import mirror_maps\n'
        'mirror_maps._limit_page_worker()\n'
        'kernel32 = ctypes.WinDLL("kernel32")\n'
        'kernel32.GetCurrentProcess.restype = ctypes.c_void_p\n'
        'kernel32.GetPriorityClass.argtypes = [ctypes.c_void_p]\n'
        'small = len(bytearray(16 << 20))\n'
        'try:\n'
        '    bytearray(512 << 20)\n'
        '    capped = False\n'
        'except MemoryError:\n'
        '    capped = True\n'
        'print(kernel32.GetPriorityClass(kernel32.GetCurrentProcess()), small, capped)\n')
    environment = {**os.environ, 'PYTHONPATH': str(ROOT / 'src'), mirror_maps.MAP_PAGE_WORKER_MEMORY_ENV: '256'}
    result = subprocess.run([sys.executable, '-c', probe], env=environment, capture_output=True, text=True,
                            timeout=120, check=True)
    assert result.stdout.split() == [str(mirror_maps.BELOW_NORMAL_PRIORITY_CLASS), str(16 << 20), 'True']


def test_browse_renders_the_same_pages_with_workers_through_the_command_line(catalog):
    """Spawned workers start under `python -m trainerctl`, as a refresh runs them."""
    pages = {}
    for count in ('1', '2'):
        clear(catalog)
        environment = {**os.environ, 'PYTHONPATH': str(ROOT / 'src'), mirror_maps.MAP_PAGE_WORKERS_ENV: count}
        result = subprocess.run([sys.executable, '-m', 'trainerctl', '--root', str(catalog.root), 'mirror-index',
                                 'browse', '--output', str(catalog.out_dir), '--mirror', str(catalog.mirror_root),
                                 '--maps', 'deep', '--page', str(catalog.out_dir / 'browser.html'), '--json'],
                                env=environment, check=True, capture_output=True, timeout=600)
        assert b'Map page workers stopped' not in result.stderr  # The workers really rendered.
        pages[count] = outputs(catalog)
        stylesheet = mirror_maps.map_stylesheet_path(catalog.out_dir)
        assert stylesheet.read_text(encoding='utf-8') == mirror_maps.map_stylesheet_css()
    assert len([name for name in pages['1'] if name.startswith('maps/source/')]) == 2
    assert pages['2'] == pages['1']


def test_many_pages_are_admitted_exactly_as_one_at_a_time(catalog):
    written = mirror_maps.write_map_pages(catalog, workers=1)
    rows, _, generation = rows_and_groups(catalog)
    ids = [row['source_map_id'] for row in rows] + ['never-rendered']
    one = {source: mirror_maps.current_map_page(catalog.out_dir, generation, source) for source in ids}
    assert one['never-rendered'] is None and sorted(page for page in one.values() if page) == sorted(written)
    assert mirror_maps.current_map_pages(catalog.out_dir, generation, ids) == one
    assert mirror_maps.current_map_pages(catalog.out_dir, generation, ids, threads=1) == one
    other = mirror_maps.current_map_pages(catalog.out_dir, 'f' * 32, ids)
    assert set(other) == set(ids) and not any(other.values())
    damaged = written[0]
    damaged.write_text(damaged.read_text(encoding='utf-8').replace(generation, 'e' * 32), encoding='utf-8')
    batch = mirror_maps.current_map_pages(catalog.out_dir, generation, ids)
    assert batch == {source: mirror_maps.current_map_page(catalog.out_dir, generation, source) for source in ids}
    assert sum(page is not None for page in batch.values()) == len(written) - 1


def test_restamped_pages_are_what_a_fresh_render_writes(catalog, monkeypatch):
    written = mirror_maps.write_map_pages(catalog, workers=1)
    rows, _, generation = rows_and_groups(catalog)
    damaged = written[1]
    damaged.write_text(damaged.read_text(encoding='utf-8').replace(generation, 'e' * 32), encoding='utf-8')
    # The index is built again (a new generation); nothing a page is rendered from changed.
    catalog.build(maps_mode='deep')
    assert rows_and_groups(catalog)[2] != generation
    calls = []
    real = mirror_maps._write_map
    monkeypatch.setattr(mirror_maps, '_write_map', lambda *args: (calls.append(args[2].name), real(*args)))
    assert mirror_maps.write_map_pages(catalog, workers=1, restamp_from=generation) == written
    assert calls == [damaged.name], 'only the page that was not current for that generation is rendered'
    restamped = outputs(catalog)
    calls.clear()
    clear(catalog)
    mirror_maps.write_map_pages(catalog, workers=1)
    assert outputs(catalog) == restamped, 'restamping writes exactly the bytes of a fresh render'


@pytest.mark.parametrize('value,expected', [
    ('f' * 32, ('f' * 32,)), ('', None), ('F' * 32, None), ('x', None),
    ('f' * 32 + ',' + 'e' * 32, ('f' * 32, 'e' * 32)), ('f' * 32 + ', ' + 'f' * 32, ('f' * 32,)),
    ('f' * 32 + ',', None), ('f' * 32 + ',x', None), (','.join(c * 32 for c in 'abcde'), None)])
def test_the_restamp_generations_come_only_from_their_variable(monkeypatch, value, expected):
    monkeypatch.setenv(mirror_maps.MAP_PAGES_RESTAMP_ENV, value)
    assert mirror_maps.restamp_generation() == expected


def test_pages_left_by_an_interrupted_refresh_are_restamped_from_either_generation(catalog, monkeypatch):
    written = mirror_maps.write_map_pages(catalog, workers=1)
    first = rows_and_groups(catalog)[2]
    catalog.build(maps_mode='deep')
    second = rows_and_groups(catalog)[2]
    # The interrupted refresh re-stamped one page for its index, then stopped.
    rows = rows_and_groups(catalog)[0]
    assert mirror_maps._restamp_pages(catalog.out_dir, first, second, rows[:1]) == {rows[0]['source_map_id']}
    catalog.build(maps_mode='deep')
    third = rows_and_groups(catalog)[2]
    calls = []
    real = mirror_maps._write_map
    monkeypatch.setattr(mirror_maps, '_write_map', lambda *args: (calls.append(args[2].name), real(*args)))
    assert mirror_maps.write_map_pages(catalog, workers=1, restamp_from=(first, second)) == written
    assert calls == [], 'pages current for either earlier generation are re-stamped'
    restamped = outputs(catalog)
    assert all(third in page.read_text(encoding='utf-8').splitlines()[1] for page in written)
    clear(catalog)
    mirror_maps.write_map_pages(catalog, workers=1)
    assert outputs(catalog) == restamped


def test_a_page_whose_tile_cache_is_gone_is_rendered_not_restamped(catalog, monkeypatch):
    written = mirror_maps.write_map_pages(catalog, workers=1)
    generation = rows_and_groups(catalog)[2]
    expected = outputs(catalog)
    caches = [path for path in (catalog.out_dir / 'map-tiles').rglob('manifest.json')]
    assert caches, 'the fixture has a PMTiles map with an extracted tile cache'
    shutil.rmtree(caches[0].parent)
    catalog.build(maps_mode='deep')
    calls = []
    real = mirror_maps._write_map
    monkeypatch.setattr(mirror_maps, '_write_map', lambda *args: (calls.append(args[2].name), real(*args)))
    assert mirror_maps.write_map_pages(catalog, workers=1, restamp_from=generation) == written
    assert len(calls) == 1, 'only the page whose tile cache is gone is rendered, which extracts it again'
    assert {name for name in outputs(catalog) if name.startswith('map-tiles/')} == {
        name for name in expected if name.startswith('map-tiles/')}


# Per-map page records: a page is kept when its own row, library files and bytes hold.
KEY = 'a' * 64


def spy_renders(monkeypatch):
    """The names of the pages rendered in this process from now on."""
    calls = []
    real = mirror_maps._write_map

    def spy(*args):
        calls.append(args[2].name)
        return real(*args)

    monkeypatch.setattr(mirror_maps, '_write_map', spy)
    return calls


def page_name(catalog, source_map_id):
    return mirror_maps.map_page_path(catalog.out_dir, source_map_id).name


def test_recorded_pages_whose_files_hold_are_kept_with_the_bytes_of_a_fresh_render(catalog, monkeypatch):
    written = mirror_maps.write_map_pages(catalog, workers=1, pages_key=KEY)
    assert (catalog.out_dir / mirror_maps.PAGE_RECORDS_NAME).is_file()
    first = rows_and_groups(catalog)[2]
    catalog.build(maps_mode='deep')  # A new index generation; nothing a page is rendered from changed.
    generation = rows_and_groups(catalog)[2]
    assert generation != first
    calls, summary = spy_renders(monkeypatch), {}
    assert mirror_maps.write_map_pages(catalog, workers=1, pages_key=KEY, summary=summary) == written
    assert calls == [] and summary == {'kept': 2, 'restamped': 0, 'rendered': 0}
    assert all(generation in page.read_text(encoding='utf-8').splitlines()[1] for page in written)
    kept = outputs(catalog)
    clear(catalog)
    mirror_maps.write_map_pages(catalog, workers=1)
    assert outputs(catalog) == kept, 'a kept page is exactly what a fresh render writes'


CHANGES_TO_ONE_MAP = {
    'pin file': lambda mirror: (mirror / 'maps/1/696/pins.geojson').write_text(
        json.dumps({'type': 'FeatureCollection', 'features': []}), encoding='utf-8'),
    'pin image removed': lambda mirror: (mirror / 'maps/1/696/images/42-750.webp').unlink(),
    'tile added': lambda mirror: (mirror / 'maps/1/696/tiles/0/0/1.webp').write_bytes(b'tile'),
    'categories': lambda mirror: (mirror / 'maps/1/696/categories.json').write_text('{}', encoding='utf-8'),
    'map folder entry': lambda mirror: (mirror / 'maps/1/696/notes.txt').write_text('new', encoding='utf-8'),
}


@pytest.mark.parametrize('change', CHANGES_TO_ONE_MAP)
def test_a_page_whose_own_library_files_changed_is_rendered_and_the_rest_kept(catalog, monkeypatch, change):
    mirror_maps.write_map_pages(catalog, workers=1, pages_key=KEY)
    CHANGES_TO_ONE_MAP[change](catalog.mirror_root)
    calls, summary = spy_renders(monkeypatch), {}
    mirror_maps.write_map_pages(catalog, workers=1, pages_key=KEY, summary=summary)
    assert calls == [page_name(catalog, '696')]
    assert summary == {'kept': 1, 'restamped': 0, 'rendered': 1}
    result = outputs(catalog)
    clear(catalog)
    mirror_maps.write_map_pages(catalog, workers=1)
    assert outputs(catalog) == result


def test_a_changed_map_row_renders_its_page(catalog, monkeypatch):
    mirror_maps.write_map_pages(catalog, workers=1, pages_key=KEY)
    index = catalog.mirror_root / '_meta/maps_index.json'
    index.write_text(index.read_text(encoding='utf-8').replace('Kaifeng', 'Kaifeng Old Town'), encoding='utf-8')
    catalog.build(maps_mode='deep')
    calls = spy_renders(monkeypatch)
    mirror_maps.write_map_pages(catalog, workers=1, pages_key=KEY)
    assert calls == [page_name(catalog, '696')]
    assert 'Kaifeng Old Town' in (catalog.out_dir / 'maps/source' / calls[0]).read_text(encoding='utf-8')


def test_an_edited_page_a_lost_tile_cache_another_key_or_no_key_renders_again(catalog, monkeypatch):
    written = mirror_maps.write_map_pages(catalog, workers=1, pages_key=KEY)
    expected = outputs(catalog)
    edited = mirror_maps.map_page_path(catalog.out_dir, '696')
    edited.write_text(edited.read_text(encoding='utf-8').replace('Kaifeng', 'Elsewhere'), encoding='utf-8')
    shutil.rmtree(next((catalog.out_dir / 'map-tiles').rglob('manifest.json')).parent)
    calls = spy_renders(monkeypatch)
    mirror_maps.write_map_pages(catalog, workers=1, pages_key=KEY)
    assert sorted(calls) == sorted(page.name for page in written), 'an edited page and a lost cache are rendered'
    assert outputs(catalog) == expected
    for key in ('b' * 64, None):
        calls.clear()
        mirror_maps.write_map_pages(catalog, workers=1, pages_key=key)
        assert len(calls) == 2
    calls.clear()
    mirror_maps.write_map_pages(catalog, workers=1, pages_key='b' * 64)
    assert calls == [], 'the records follow the key of the pass that wrote them'


def test_a_page_whose_tiles_could_not_be_read_is_not_recorded(catalog, monkeypatch):
    archive = catalog.mirror_root / 'maps/1/700/tiles/map.pmtiles'
    archive.write_bytes(b'not an archive')
    mirror_maps.write_map_pages(catalog, workers=1, pages_key=KEY)
    assert 'Map background unavailable' in mirror_maps.map_page_path(catalog.out_dir, '700').read_text(
        encoding='utf-8')
    calls = spy_renders(monkeypatch)
    mirror_maps.write_map_pages(catalog, workers=1, pages_key=KEY)
    assert calls == [page_name(catalog, '700')], 'a tile error may pass, so that page is rendered each time'


def test_parallel_workers_record_their_pages(catalog):
    written = mirror_maps.write_map_pages(catalog, workers=2, pages_key=KEY)
    catalog.build(maps_mode='deep')
    summary = {}
    assert mirror_maps.write_map_pages(catalog, workers=2, pages_key=KEY, summary=summary) == written
    assert summary == {'kept': 2, 'restamped': 0, 'rendered': 0}


@pytest.mark.parametrize('value,expected', [('a' * 64, 'a' * 64), (' ' + 'a' * 64 + ' ', 'a' * 64), ('', None),
                                            ('A' * 64, None), ('a' * 63, None), ('a' * 65, None)])
def test_the_page_key_comes_only_from_its_variable(monkeypatch, value, expected):
    monkeypatch.setenv(mirror_maps.MAP_PAGES_KEY_ENV, value)
    assert mirror_maps.recorded_pages_key() == expected


def test_unreadable_records_keep_nothing(catalog, monkeypatch):
    mirror_maps.write_map_pages(catalog, workers=1, pages_key=KEY)
    (catalog.out_dir / mirror_maps.PAGE_RECORDS_NAME).write_bytes(b'not a database')
    calls = spy_renders(monkeypatch)
    mirror_maps.write_map_pages(catalog, workers=1, pages_key=KEY)
    assert len(calls) == 2
    db = sqlite3.connect(catalog.out_dir / mirror_maps.PAGE_RECORDS_NAME)
    try:
        db.execute('UPDATE pages SET record = ?', ('{"row": "x"}',))
        db.commit()
    finally:
        db.close()
    calls.clear()
    mirror_maps.write_map_pages(catalog, workers=1, pages_key=KEY)
    assert len(calls) == 2
