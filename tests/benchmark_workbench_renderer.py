"""Generate offline fictional pages for the opt-in Workbench Chromium benchmark.

Run with PYTHONPATH=src and the Workbench Playwright dependencies installed:
    python tests/benchmark_workbench_renderer.py --scale 1 2
"""

import argparse
import json
from base64 import b64decode
from contextlib import closing
from pathlib import Path
import sqlite3
import subprocess
from tempfile import TemporaryDirectory

from trainerctl import mirror_browser, mirror_maps
from trainerctl.mirror_catalog import COVERAGE_XYZ, INDEX_SQL, MirrorCatalog
from trainerctl.mirror_maps import _page_receipt, map_page_generation, map_page_path, render_map_document


def write_viewer(viewer, scale, browser=None, receipt=''):
    categories = [{'id': str(i), 'title': f'Discovery {i + 1}', 'color': '#64b5ef'} for i in range(24)]
    pins = [[(i % 180) - 90, (i * 19 % 130) - 65, f'Discovery {i:05}', 'Fictional point of interest',
             str(i % len(categories)), '', None, None] for i in range(3000 * scale)]
    viewer.write_text(render_map_document({
        'base': '', 'map': {'name': 'Amber Route 0000', 'titleName': 'Amber Expedition 00000',
                            'stableId': 'fixture-00000', 'tiles': None, 'rasterError': None,
                            'tileSize': 256, 'minZoom': 1, 'maxZoom': 5, 'initialZoom': 2},
        'pins': pins, 'categories': categories, 'subcategories': {},
    }, browser, receipt), encoding='utf-8')


def make_pages(root, scale, baseline_script):
    library = root / 'fictional library'
    for directory in ('_meta', 'games', 'titles'):
        (library / directory).mkdir(parents=True)
    (library / 'cover.png').write_bytes(b64decode(
        'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVQIHWP4z8DwHwAFgAI/ScLbtAAAAABJRU5ErkJggg=='))
    out = root / 'offline # pages'
    out.mkdir()
    catalog = MirrorCatalog(library, out_dir=out, root=root)
    titles = 3677 * scale
    controls = 64974 * scale
    maps = 1002 * scale
    installed = []
    groups = ['Amber', 'Cobalt', 'Fern', 'Ochre', 'Violet']
    installed_count = 80 * scale
    controlled_titles = titles * 9 // 10
    ordinary_count, extra = divmod(controls - 160, controlled_titles - 1)

    with closing(sqlite3.connect(catalog.db_path)) as db, db:
        db.executescript(INDEX_SQL)
        db.executemany('INSERT INTO meta VALUES (?, ?)', [
            ('genres_json', json.dumps({str(i): f'Genre {i:02}' for i in range(40)})),
            ('count_cheats', str(controls)),
        ])
        for i in range(titles):
            title_id = f'fixture-{i:05}'
            name = f'{groups[i % len(groups)]} Expedition {i:05}'
            count = 0
            if i == 0:
                count = 160
            elif i < controlled_titles:
                count = ordinary_count + (i <= extra)
            stores = ['steam'] if count else []
            if count and i % 3 != 1:
                stores.append('gog')
            db.execute('INSERT INTO titles (stable_id, source_title_id, name, slug, artwork_path, genre_ids,'
                       ' variant_count, trainer_count, cheat_count, gap, source_path)'
                       ' VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)',
                       (title_id, title_id, name, title_id, 'cover.png' if i % 7 else None,
                        json.dumps([str(i % 40), str((i + 7) % 40)]), len(stores), len(stores), count,
                        'saved', 'fixture'))
            if i < installed_count:
                installed.append({'app_id': str(i + 1), 'name': name, 'store': 'Steam'})
            for rank, store in enumerate(stores):
                variant = trainer = f'{title_id}-{store}'
                size = count if len(stores) == 1 else (count * 2 // 3 if rank == 0 else count - count * 2 // 3)
                db.execute('INSERT INTO variants (source_game_id, source_title_id, stable_id, platform, rank,'
                           ' cheat_count, source_path) VALUES (?, ?, ?, ?, ?, ?, ?)',
                           (variant, title_id, title_id, store, rank, size, 'fixture'))
                db.execute('INSERT INTO trainers (source_trainer_id, source_game_id, source_title_id, stable_id,'
                           ' cheat_count, gap, source_path) VALUES (?, ?, ?, ?, ?, ?, ?)',
                           (trainer, variant, title_id, title_id, size, 'saved', 'fixture'))
                db.executemany('INSERT INTO cheats (source_trainer_id, stable_id, name, category, type, target,'
                               ' hotkeys, label) VALUES (?, ?, ?, ?, ?, ?, ?, ?)', (
                    (trainer, title_id, f'Fixture control {j:03}', groups[j % len(groups)], 'toggle',
                     f'fixture.control.{j}', '[[18,113]]' if j % 6 == 0 else '[]', 'Alt+F2' if j % 6 == 0 else None)
                    for j in range(size)
                ))
        for i in range(maps):
            title_id = f'fixture-{1 + (i - 60) % (230 * scale):05}' if i >= 60 else 'fixture-00000'
            stable_id = title_id if i % 121 != 120 else None
            db.execute('INSERT INTO maps (source_map_id, source_title_id, stable_id, name, slug, thumbnail,'
                       ' pin_count, tile_available, tile_missing, coverage_kind, gap)'
                       ' VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)',
                       (f'fixture-map-{i}', title_id, stable_id, f'{groups[i % len(groups)]} Route {i:04}',
                        f'route-{i:04}', 'cover.png' if i % 4 else None, 400 + i % 1000, 1, i % 2,
                        COVERAGE_XYZ, 'saved'))
    viewer = map_page_path(out, 'fixture-map-0')
    viewer.parent.mkdir(parents=True)
    with catalog.reading() as db:
        receipt = _page_receipt(map_page_generation(catalog, db), viewer)
    write_viewer(viewer, scale, '../../browser.html', receipt)
    page = mirror_browser.write_browser(catalog, output=out / 'browser.html', installed_games=installed)
    baseline = None
    if baseline_script is not None:
        current_script = mirror_browser.SCRIPT
        try:
            mirror_browser.SCRIPT = baseline_script
            baseline = mirror_browser.write_browser(catalog, output=out / 'baseline.html', installed_games=installed)
        finally:
            mirror_browser.SCRIPT = current_script
    return page, viewer, baseline


def make_viewer_pair(root, scale, baseline_script):
    viewer, baseline = root / 'map.html', root / 'baseline-map.html'
    write_viewer(viewer, scale)
    current_script = mirror_maps.SCRIPT
    try:
        mirror_maps.SCRIPT = baseline_script
        write_viewer(baseline, scale)
    finally:
        mirror_maps.SCRIPT = current_script
    return viewer, baseline


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('--scale', type=int, nargs='+', choices=(1, 2), default=[1])
    parser.add_argument('--rounds', type=int, default=7)
    baseline_options = parser.add_mutually_exclusive_group()
    baseline_options.add_argument('--renderer-dir', type=Path, help='Interleave catalog runs against saved UI scripts')
    baseline_options.add_argument('--map-viewer-baseline', type=Path,
                                  help='Interleave map-only runs against a saved map viewer script')
    args = parser.parse_args()
    if args.rounds < 1:
        parser.error('--rounds must be positive')
    baseline_script = None
    if args.renderer_dir:
        baseline_script = '\n'.join((args.renderer_dir / file).read_text(encoding='utf-8')
                                    for file in ('library-controls.js', 'mirror-browser.js'))
    for scale in args.scale:
        with TemporaryDirectory(prefix='fictional-workbench-') as work:
            if args.map_viewer_baseline:
                viewer, baseline = make_viewer_pair(Path(work), scale,
                                                   args.map_viewer_baseline.read_text(encoding='utf-8'))
                paths = ['', str(viewer), str(scale), str(args.rounds), '', str(baseline)]
            else:
                page, viewer, baseline = make_pages(Path(work), scale, baseline_script)
                paths = [str(page), str(viewer), str(scale), str(args.rounds), str(baseline or '')]
            subprocess.run(['node', str(Path(__file__).with_name('browser_workbench_perf.cjs')), *paths], check=True)


if __name__ == '__main__':
    main()
