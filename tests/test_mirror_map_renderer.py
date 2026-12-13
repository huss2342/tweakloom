"""Real offline Chromium decoding, orientation, pin alignment and portability."""
import json
import math
import shutil
import subprocess
from pathlib import Path

import pytest

from trainerctl.mirror_catalog import MirrorCatalog
from trainerctl.mirror_maps import render_map_document, write_map_page
from test_mirror_map_tiles import COLORS, archive_fixture, png
from test_mirror_maps import CATEGORIES, make_mirror, write_json


def test_pin_stays_aligned_with_raster_beyond_browser_layer_size(tmp_path):
    repo = Path(__file__).resolve().parents[1]
    if not shutil.which('node') or not (repo / 'apps/workbench/node_modules/playwright').exists():
        pytest.skip("requires workbench's installed Playwright and Chromium")
    (tmp_path / 'tile.png').write_bytes(png((60, 80, 100)))
    # The landmark sits on a tile corner near the top-left at every zoom.
    lat = math.degrees(math.atan(math.sinh(3 * math.pi / 4)))
    payload = {
        'base': './',
        'map': {'name': 'Large fictional map', 'stableId': None, 'tileSize': 256,
                'minZoom': 16, 'maxZoom': 18, 'initialZoom': 16, 'rasterError': None,
                'tiles': './', 'tileBase': './', 'tileIndex': {
                    '16/8192/8192': 'tile.png', '17/16384/16384': 'tile.png',
                    '18/32768/32768': 'tile.png'},
                'viewBounds': [0.125, 0.125, 0.125, 0.125]},
        'pins': [[-135, lat, 'Raster origin', '', 'landmark', '', None, None]],
        'categories': [{'id': 'landmark', 'title': 'Landmark'}], 'subcategories': {},
    }
    page = tmp_path / 'map.html'
    page.write_text(render_map_document(payload, None), encoding='utf-8')
    result = subprocess.run(['node', str(repo / 'tests/map_renderer.cjs'), str(page), '--large-world'],
                            capture_output=True, text=True, timeout=30)
    assert result.returncode == 0, result.stdout + result.stderr


@pytest.mark.parametrize("kind", ["xyz", "tms", "explicit-xyz", "explicit-tms", "explicit-yx", "pmtiles"])
def test_file_renderer_decodes_oriented_tiles_after_portable_move(tmp_path, kind):
    repo = Path(__file__).resolve().parents[1]
    if not shutil.which("node") or not (repo / "apps/workbench/node_modules/playwright").exists():
        pytest.skip("requires workbench's installed Playwright and Chromium")
    original = tmp_path / "original # library"
    root = make_mirror(original)
    directory = root / "maps/1/700"
    tms = kind in ("tms", "explicit-tms")
    legacy = kind in ("xyz", "tms")
    extension = "webp" if legacy else "png"
    template = ("https://maps-cdn.mirror.invalid/fictional/{z}/{y}/{x}" if kind in ("xyz", "explicit-yx")
                else "https://maps-cdn.mirror.invalid/fictional/{z}/{x}/{y}") + f".{extension}"
    metadata = {"minZoom": 0, "maxZoom": 3, "initialZoom": None,
                "tmsEnabled": tms if legacy else not tms,
                "baseTilePath": "https://maps-cdn.mirror.invalid/fictional"}
    if not legacy:
        metadata["tileSource"] = {"type": "pmtiles" if kind == "pmtiles" else "xyz",
                                  "urlTemplate": template, "tileSize": 256,
                                  "scheme": "tms" if tms else "xyz"}
    write_json(directory / "content.json", {"mapData": {"metadata": metadata}})
    write_json(directory / "categories.json", CATEGORIES)
    write_json(directory / "pins.geojson", {"features": [{"geometry": {"coordinates": [0, 0]},
               "properties": {"title": "Equator", "externalId": "cat-loot"}},
               {"geometry": None, "properties": {"title": "Unlocated <cache>",
                "externalId": "cat-loot", "description": "Saved clue without map position",
                "gameCoords": {"x": 10, "y": -20}}},
               {"geometry": None, "properties": {"title": "Orphan clue", "externalId": "unknown"}}]})
    # Remove invalid legacy image fixture: all requested raster assets must decode.
    (directory / "thumbnail.webp").unlink()
    if kind == "pmtiles":
        archive_fixture(directory / "tiles/map.pmtiles", levels=3)
    else:
        records = []
        def save_tile(z, x, y, color, missing=False):
            stored_y = 2 ** z - 1 - y if tms else y
            key = f"{z}/{x}/{stored_y}"
            relative = f"tiles/{key}.{extension}"
            if not missing:
                path = directory / relative
                path.parent.mkdir(parents=True, exist_ok=True)
                if legacy:
                    from PIL import Image
                    Image.new("RGB", (256, 256), color).save(path, format="WEBP", lossless=True)
                else:
                    path.write_bytes(png(color))
            url = template.replace("{z}", str(z)).replace("{x}", str(x)).replace("{y}", str(stored_y))
            records.append({"key": key, "url": url, "relativePath": relative,
                            "state": "missing" if missing else "available"})
        for (x, y), color in COLORS.items():
            save_tile(1, x, y, color)
        for z in (2, 3):
            for x in range(2 ** z):
                for y in range(2 ** z):
                    save_tile(z, x, y, (70, 80, 90), missing=z == 3 and x == 3 and y == 3)
        records.append({"url": "https://example.test/4/0/0.png",
                        "relativePath": "tiles/4/0/0.png", "state": "missing"})
        write_json(directory / "tile-manifest.json", {"coverage": {"kind": "xyz"},
                   "summary": {"available": 4}, "tiles": records})
    catalog = MirrorCatalog(root, out_dir=original / "generated", root=original)
    catalog.build(maps_mode="deep")
    page = write_map_page(catalog, "demo-game", "700")
    relative_page = page.relative_to(original)
    moved = tmp_path / "moved # portable"
    original.rename(moved)
    screenshot = tmp_path / f"{kind}.png"
    result = subprocess.run(["node", str(repo / "tests/map_renderer.cjs"), str(moved / relative_page),
                             str(screenshot)], capture_output=True, text=True, timeout=45)
    assert result.returncode == 0, result.stdout + result.stderr
    observed = json.loads(result.stdout)
    # Actual painted quadrant colors detect transposition and TMS inversion,
    # which equal-size/symmetric URL assertions alone cannot catch.
    from PIL import Image
    image = Image.open(screenshot).convert("RGB")
    for tile in observed["initial"]["tiles"]:
        x, y = int(float(tile["left"].removesuffix("px"))) // 256, int(float(tile["top"].removesuffix("px"))) // 256
        assert image.getpixel((round(tile["x"]), round(tile["y"]))) == COLORS[x, y]
