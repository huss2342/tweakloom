"""Actual Chromium: copied installation snapshots never impersonate local state."""
from pathlib import Path
import json
import subprocess

from trainerctl.mirror_browser import write_browser
from trainerctl.mirror_catalog import MirrorCatalog
from test_mirror_catalog import make_mirror


def test_live_bridge_replaces_copied_snapshot_and_handles_rescan_failure(tmp_path):
    repo = Path(__file__).resolve().parents[1]
    catalog = MirrorCatalog(make_mirror(tmp_path), out_dir=tmp_path / 'out', root=tmp_path)
    catalog.build()
    page = write_browser(catalog, installed_games=[
        {'app_id': '346110', 'name': 'ARK: Survival Evolved', 'store': 'Steam'}])
    result = subprocess.run(['node', str(repo / 'tests/browser_live_library.cjs'), str(page)],
                            timeout=60, capture_output=True, text=True)
    assert result.returncode == 0, result.stdout + result.stderr


def test_game_and_map_pages_in_chromium(tmp_path):
    repo = Path(__file__).resolve().parents[1]
    catalog = MirrorCatalog(make_mirror(tmp_path), out_dir=tmp_path / 'out', root=tmp_path)
    catalog.build()
    titles = [(f'pagination-{i:02}', f'Pagination Game {i:02}') for i in range(1, 62)]
    maps = [(f'page-map-{i:02}', titles[0 if i <= 49 else 1][0],
             f'Pagination Map {i:02}' + (' Trail' if i <= 48 else ''))
            for i in range(1, 52)]
    with catalog.connect() as connection:
        connection.executemany(
            "INSERT INTO titles (stable_id, source_title_id, name, slug, genre_ids, cheat_count, gap, source_path)"
            " VALUES (?, ?, ?, ?, '[]', 1, 'saved', 'fixture')",
            [(stable_id, stable_id, name, stable_id) for stable_id, name in titles],
        )
        connection.execute(
            "INSERT INTO titles (stable_id, source_title_id, name, slug, genre_ids, gap, source_path)"
            " VALUES ('constructor', 'constructor', 'Constructor', 'constructor', '[]', 'saved', 'fixture')",
        )
        connection.execute("UPDATE meta SET value=? WHERE key='genres_json'",
                           (json.dumps({'fixture': 'Fixture genre'}),))
        connection.execute("UPDATE titles SET genre_ids=? WHERE stable_id IN ('pagination-60', 'pagination-61')",
                           (json.dumps(['fixture']),))
        connection.executemany(
            "INSERT INTO maps (source_map_id, source_title_id, stable_id, name, gap) VALUES (?, ?, ?, ?, 'saved')",
            [(map_id, stable_id, stable_id, name) for map_id, stable_id, name in maps],
        )
    installed = [{'app_id': str(i), 'name': name, 'store': 'Steam'}
                 for i, (_, name) in enumerate(titles, 1)]
    installed.append({'app_id': '999', 'name': 'Constructor', 'store': 'Steam'})
    page = write_browser(catalog, installed_games=installed)
    result = subprocess.run(['node', str(repo / 'tests/browser_live_library.cjs'), str(page), 'pages'],
                            timeout=60, capture_output=True, text=True)
    assert result.returncode == 0, result.stdout + result.stderr
