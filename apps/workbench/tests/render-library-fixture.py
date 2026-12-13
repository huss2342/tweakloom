"""Generate the real renderer over fictional data for Electron UI checks."""
from pathlib import Path
import json
import sys

root = Path(__file__).resolve().parents[3]
sys.path[:0] = [str(root / "src"), str(root / "tests")]
from test_mirror_catalog import make_mirror
from trainerctl.mirror_catalog import MirrorCatalog
from trainerctl.mirror_browser import write_browser

target = Path(sys.argv[1])
target.mkdir(parents=True, exist_ok=True)
mirror = make_mirror(target)
# Demo Game gets a fictional store trainer with two controls (nothing in it runs).
demo = mirror / "games" / "7" / "70"
(demo / "binaries").mkdir(parents=True, exist_ok=True)
(demo / "binaries" / "trainer.dll").write_bytes(b"not-executed")
(demo / "game.json").write_text(json.dumps({
    "id": "70", "titleId": "7", "platformId": "steam",
    "trainer": {"cheatCount": 2, "players": 1, "rank": 1, "supportedVersions": [{"v": "1"}]},
}), encoding="utf-8")
(demo / "trainer.json").write_text(json.dumps({
    "id": "70700", "gameId": "70", "titleId": "7", "releasedAt": "2025-09-01T17:08:13Z",
    "loader": "trainerlib", "loaderArgs": {
        "trainerId": "70700",
        "binaryUrl": "https://cdn.example/trainers/bin/70.bin",
        "binaryHash": "0" * 64,
    },
    "supportedVersions": [{"v": "1"}],
    "blueprint": {"cheats": [
        {"uuid": "demo0001", "name": "Movement speed", "category": "player",
         "type": "toggle", "target": "speed", "hotkeys": [[112]]},
        {"uuid": "demo0002", "name": "Unlimited stamina", "category": "player",
         "type": "toggle", "target": "stamina", "hotkeys": [[113]]},
    ]},
}), encoding="utf-8")
catalog = MirrorCatalog(mirror, out_dir=target / ".workbench" / "mirror-catalog", root=target)
catalog.build()
with catalog.connect() as connection:
    connection.execute(
        "INSERT INTO titles (stable_id, source_title_id, name, slug, genre_ids, gap, source_path)"
        " VALUES (?, ?, ?, ?, ?, ?, ?)",
        ("empty-game", "fixture:empty", "Empty Fixture Game", "empty-game", "[]",
         "not-collected", "fixture"),
    )
    connection.execute(
        "INSERT INTO titles (stable_id, source_title_id, name, slug, genre_ids, map_count, gap, source_path)"
        " VALUES (?, ?, ?, ?, ?, ?, ?, ?)",
        ("map-only-game", "fixture:map-only", "Map Only Fixture Game", "map-only-game", "[]", 1,
         "not-collected", "fixture"),
    )
    connection.execute(
        "INSERT INTO maps (source_map_id, source_title_id, stable_id, name, slug, tile_available,"
        " tile_missing, pin_count, min_zoom, max_zoom, teleport, checklist, game_coords, gap, source_path)"
        " VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
        ("fixture-map", "fixture:map-only", "map-only-game", "Fixture Map", "fixture-map", 0,
         0, 0, 0, 0, 0, 0, 0, "not-collected", "fixture"),
    )
    connection.execute("UPDATE titles SET artwork_path = NULL")
    connection.execute("UPDATE maps SET thumbnail = NULL")
write_browser(catalog, installed_games=[] if '--empty-installed' in sys.argv else [
    {"app_id": "1", "name": "Demo Game", "store": "Steam"},
    {"app_id": "2", "name": "ARK: Survival Evolved", "store": "Steam"},
    {"app_id": "3", "name": "Unlisted Adventure", "store": "Steam"},
    {"app_id": "4", "name": "Empty Fixture Game", "store": "Steam"},
])
