"""Tests for the offline per-map pages generated over the mirror catalog."""
from __future__ import annotations

import hashlib
import json
import os
import re
from base64 import b64encode
from pathlib import Path

import pytest

from trainerctl import mirror_maps
from trainerctl.mirror_browser import render_browser
from trainerctl.mirror_catalog import MirrorCatalog, MirrorError
from trainerctl.mirror_maps import (
    MAPS_DIRNAME,
    map_stylesheet_css,
    render_map_document,
    render_map_page,
    tile_path,
    write_map_page,
    write_map_pages,
    write_map_stylesheet,
)

UI = Path(__file__).resolve().parents[1] / "src/trainerctl/ui"
HOSTILE_TITLE = '<script>alert(1)</script> Vault'
TINY_WEBP = b"RIFF\x14\x00\x00\x00WEBPVP8 \x08\x00\x00\x00\x2f\x00\x00\x00\x00\x00"

FEATURES = [
    {"type": "Feature",
     "geometry": {"type": "Point", "coordinates": [113.26, 23.13]},
     "properties": {"externalId": "cat-loot", "subcategoryExternalId": "sub-gold",
                    "title": HOSTILE_TITLE, "description": "A third-party description.",
                    "imageId": 42, "imagePath": "/game_map_pin/42/{size}.webp",
                    "gameCoords": {"x": 10, "y": -20}}},
    {"type": "Feature",
     "geometry": {"type": "Point", "coordinates": [-3.70, 40.41]},
     "properties": {"externalId": "cat-boss", "title": "Sand King", "description": "",
                    "imageId": None, "imagePath": ""}},
    # A pin whose image was never downloaded: it must render without one.
    {"type": "Feature",
     "geometry": {"type": "Point", "coordinates": [10.0, -20.0]},
     "properties": {"externalId": "cat-loot", "title": "Unresolved chest",
                    "imagePath": "/game_map_pin/99/{size}.webp"}},
]

CATEGORIES = {
    "categories": [
        {"externalId": "cat-loot", "title": "Loot", "color": "#f2c14e", "visibleByDefault": True,
         "displayOrder": 2, "excludeFromChecklists": False, "description": "Pickups and caches."},
        {"externalId": "cat-boss", "title": "Bosses", "color": "#e0524f",
         "visibleByDefault": False, "displayOrder": 1, "excludeFromChecklists": True,
         "description": ""},
    ],
    "subcategories": [
        {"externalId": "sub-gold", "categoryExternalId": "cat-loot", "title": "Gold",
         "icon": "coin"},
    ],
}


def write_json(path: Path, payload) -> None:
    path.parent.mkdir(parents=True, exist_ok=True)
    path.write_text(json.dumps(payload), encoding="utf-8")


def make_mirror(tmp_path: Path) -> Path:
    """One title, one deep XYZ/TMS map, one PMTiles map, one never-indexed map."""
    root = tmp_path / "research_mirror"
    (root / "games").mkdir(parents=True)
    (root / "titles" / "1").mkdir(parents=True)
    write_json(root / "_meta" / "catalog_raw.json", {
        "titles": {"1": {"id": "1", "name": "Demo Game", "slug": "demo-game", "gameIds": ["10"]}},
    })
    write_json(root / "_meta" / "maps_index.json", [
        {"id": "696", "titleId": "1", "name": "Kaifeng", "slug": "kaifeng", "externalId": "abc"},
        {"id": "700", "titleId": "1", "name": "Archive Hall", "slug": "archive-hall"},
        # Declared but never collected: no directory, so no coverage kind.
        {"id": "701", "titleId": "1", "name": "Shallow Map", "slug": "shallow-map"},
    ])
    write_json(root / "titles" / "1" / "title.json",
               {"id": "1", "name": "Demo Game", "slug": "demo-game"})

    tiles = root / "maps" / "1" / "696" / "tiles"
    for column in (0, 1):
        for row in (0, 1):
            (tiles / "1" / str(column)).mkdir(parents=True, exist_ok=True)
            (tiles / "1" / str(column) / f"{row}.webp").write_bytes(TINY_WEBP)
    (tiles / "0" / "0").mkdir(parents=True, exist_ok=True)
    (tiles / "0" / "0" / "0.webp").write_bytes(TINY_WEBP)

    xyz = root / "maps" / "1" / "696"
    write_json(xyz / "tile-manifest.json", {
        "summary": {"available": 5, "missing": 0, "failed": 0, "pending": 0},
        "coverage": {"kind": "xyz"},
        "tiles": [],
    })
    write_json(xyz / "content.json", {
        "mapInfo": [{"id": "696", "titleId": "1", "name": "Kaifeng", "slug": "kaifeng"}],
        "mapData": {
            "metadata": {"minZoom": 1, "maxZoom": 2, "initialZoom": None, "tmsEnabled": True,
                         "backgroundColor": "#1b2430", "name": "Kaifeng",
                         "tileSource": {"type": "xyz", "tileSize": 256, "scheme": "tms",
                                        "urlTemplate": "https://example.test/{z}/{x}/{y}.webp"}},
            "geojson": {"type": "FeatureCollection", "features": FEATURES},
        },
        "provenance": {"sourceSha256": "1d91d0ea0fc701893b84f9a074d608d2"
                                       "00d6f1b4bb28589986468c043c1ab0b7"},
    })
    write_json(xyz / "pins.geojson", {"type": "FeatureCollection", "features": FEATURES})
    write_json(xyz / "categories.json", CATEGORIES)
    write_json(xyz / "images.json", {"images": [
        {"url": "https://api-cdn.mirror.invalid/game_map_pin/42/750.webp",
         "path": "maps/1/696/images/42-750.webp", "available": True},
        {"url": "https://api-cdn.mirror.invalid/game_map_pin/99/750.webp",
         "path": "maps/1/696/images/99-750.webp", "available": False},
    ]})
    (xyz / "images").mkdir(parents=True, exist_ok=True)
    (xyz / "images" / "42-750.webp").write_bytes(TINY_WEBP)
    (xyz / "thumbnail.webp").write_bytes(TINY_WEBP)

    archive = root / "maps" / "1" / "700"
    write_json(archive / "content.json", {
        "mapData": {
            "metadata": {"minZoom": 0, "maxZoom": 3, "initialZoom": 2, "tmsEnabled": False,
                         "backgroundColor": None, "name": "Archive Hall",
                         "tileSource": {"type": "pmtiles", "tileSize": 256}},
            "geojson": {"type": "FeatureCollection", "features": FEATURES[:1]},
        },
    })
    (archive / "tiles").mkdir(parents=True, exist_ok=True)
    (archive / "tiles" / "map.pmtiles").write_bytes(b"PMTILES\x01")
    (archive / "thumbnail.webp").write_bytes(TINY_WEBP)
    return root


@pytest.fixture
def catalog(tmp_path: Path) -> MirrorCatalog:
    built = MirrorCatalog(make_mirror(tmp_path), out_dir=tmp_path / "out", root=tmp_path)
    built.build(maps_mode="deep")
    return built


def map_row(catalog: MirrorCatalog, source_map_id: str) -> dict:
    connection = catalog.connect()
    try:
        row = connection.execute("SELECT * FROM maps WHERE source_map_id = ?",
                                 (source_map_id,)).fetchone()
    finally:
        connection.close()
    assert row is not None, source_map_id
    return dict(row)


def render(catalog: MirrorCatalog, source_map_id: str = "696") -> str:
    return render_map_page(catalog, map_row(catalog, source_map_id),
                           mirror_root=catalog.mirror_root)


def data_payload(html: str) -> dict:
    match = re.search(r'<script type="application/json" id="map-data">(.*?)</script>', html, re.S)
    assert match, "embedded map data is missing"
    return json.loads(match.group(1).replace("\\u003c", "<"))

# ------------------------------------------------------------------ tile maths


def test_tile_path_covers_both_row_orders():
    assert tile_path(1, 0, 0, False) == "tiles/1/0/0.webp"
    assert tile_path(1, 1, 0, False) == "tiles/1/0/1.webp"
    assert tile_path(1, 0, 1, False) == "tiles/1/1/0.webp"
    # TMS counts rows up from the south, so screen row 1 is stored as row 0.
    assert tile_path(1, 0, 0, True) == "tiles/1/0/1.webp"
    assert tile_path(1, 0, 1, True) == "tiles/1/0/0.webp"
    assert tile_path(3, 5, 2, True) == "tiles/3/5/5.webp"
    assert tile_path(3, 5, 2, False) == "tiles/3/2/5.webp"


def test_the_index_carries_the_verified_tile_contract(catalog: MirrorCatalog):
    row = map_row(catalog, "696")
    assert (row["coverage_kind"], row["tms"], row["tile_size"]) == ("xyz", 1, 256)
    assert (row["min_zoom"], row["max_zoom"], row["initial_zoom"]) == (1, 2, None)
    assert row["background"] == "#1b2430"
    assert row["source_path"] == "maps/1/696"
    assert row["pin_count"] == 3 and row["category_count"] == 2
    assert map_row(catalog, "700")["coverage_kind"] == "pmtiles"
    assert map_row(catalog, "701")["coverage_kind"] is None


# ------------------------------------------------------------------ the page


def csp_sources(html: str) -> dict:
    declared = re.search(r'Content-Security-Policy" content="([^"]+)"', html).group(1)
    return {part.split()[0]: part.split()[1:] for part in declared.split("; ")}


def sha(payload: str) -> str:
    return "'sha256-" + b64encode(hashlib.sha256(payload.encode("utf-8")).digest()).decode() + "'"


def test_csp_pins_the_script_and_admits_only_the_linked_stylesheet(catalog: MirrorCatalog):
    html = render(catalog)
    sources = csp_sources(html)
    script = re.search(r"<script>(.*?)</script>", html, re.S).group(1)
    assert sources["script-src"] == [sha(script)]
    # Local stylesheets only ('self' on a file: page): no inline <style> and no style attributes.
    assert sources["style-src"] == ["'self'"]
    assert "<style" not in html and " style=" not in html
    assert html.count("<link ") == 1 and '<link rel="stylesheet" href="map-pages.css">' in html
    for directive, value in (("default-src", "'none'"), ("connect-src", "'none'"), ("base-uri", "'none'"),
                             ("form-action", "'none'"), ("object-src", "'none'"), ("img-src", "file:")):
        assert sources[directive] == [value]


def test_a_standalone_document_embeds_the_same_styles_under_their_hash():
    html = render_map_document({"base": "", "map": {"name": "Fictional", "stableId": None, "tiles": None,
                                                    "rasterError": None}, "pins": [], "categories": [],
                                "subcategories": {}}, None)
    style = re.search(r"<style>(.*?)</style>", html, re.S).group(1)
    assert style == map_stylesheet_css()
    assert csp_sources(html)["style-src"] == [sha(style)]
    assert "<link " not in html


def test_the_page_never_reaches_the_network_or_uses_innerhtml(catalog: MirrorCatalog):
    html = render(catalog)
    assert "https://" not in html and "http://" not in html
    assert "innerHTML" not in html
    assert "fetch(" not in html and "XMLHttpRequest" not in html
    base = data_payload(html)["base"]
    assert base.startswith("file:///")
    assert "#" not in base, "an unencoded '#' truncates the file URL"


def test_the_shared_design_system_is_reused(catalog: MirrorCatalog):
    css = map_stylesheet_css()
    shared = (UI / "dashboard.css").read_text(encoding="utf-8")
    assert css.startswith(shared), "the shared base (dashboard tokens and primitives) comes first"
    assert (UI / "mirror-browser.css").read_text(encoding="utf-8") in css
    assert "--tl-warp:#8bdbc0" in css, "dashboard tokens must carry over"
    assert ".map-viewport" in css and ".pin {" in css, "map-specific rules are appended"
    page = write_map_page(catalog, 'demo-game', '696')
    sheet = page.parent / 'map-pages.css'
    assert sheet.read_text(encoding='utf-8') == css
    assert "--tl-warp" not in page.read_text(encoding='utf-8'), "pages link the styles, never embed them"


def css_selectors(css: str) -> list[str]:
    """Every comma-separated selector of a stylesheet, nested at-rules included."""
    css = re.sub(r"/\*.*?\*/", "", css, flags=re.S)
    found, buffer = [], ""
    for character in css:
        if character in "{}":
            if character == "{" and buffer.strip() and not buffer.strip().startswith("@"):
                part, depth = "", 0
                for letter in buffer + ",":
                    depth += {"(": 1, ")": -1}.get(letter, 0)
                    if letter == "," and depth == 0:
                        found += [part.strip()] if part.strip() else []
                        part = ""
                    else:
                        part += letter
            buffer = ""
        else:
            buffer += character
    return found


def split_top_level(text: str) -> list[str]:
    parts, part, depth = [], "", 0
    for letter in text + ",":
        depth += {"(": 1, ")": -1}.get(letter, 0)
        if letter == "," and depth == 0:
            parts.append(part.strip())
            part = ""
        else:
            part += letter
    return parts


def cannot_match(selector: str, present) -> bool:
    """True when the selector requires a class or id absent from the page.

    Names inside :not()/:has() arguments are not required; an :is()/:where()
    group blocks a match only when none of its alternatives can match.
    """
    outside, groups, position = "", [], 0
    for found in re.finditer(r":(is|where|not|has)\(", selector):
        if found.start() < position:
            continue
        depth, end = 1, found.end()
        while depth:
            depth += {"(": 1, ")": -1}.get(selector[end], 0)
            end += 1
        outside += selector[position:found.start()]
        if found.group(1) in ("is", "where"):
            groups.append(selector[found.end():end - 1])
        position = end
    outside += selector[position:]
    if any(not present(name) for name in re.findall(r"[.#]([A-Za-z_][\w-]*)", re.sub(r"\([^()]*\)", "", outside))):
        return True
    return any(all(cannot_match(option, present) for option in split_top_level(group)) for group in groups)


def test_map_pages_leave_out_library_controls_because_none_of_its_rules_can_match(catalog: MirrorCatalog):
    """Each selector there requires a class or id the map page and its script never use."""
    controls = (UI / "library-controls.css").read_text(encoding="utf-8")
    assert controls not in map_stylesheet_css()
    page = render(catalog) + mirror_maps.SCRIPT
    selectors = css_selectors(controls)
    assert len(selectors) > 100

    def present(name):
        return re.search(rf'(?<![\w-]){re.escape(name)}(?![\w-])', page) is not None

    for selector in selectors:
        assert cannot_match(selector, present), selector
    assert not re.search(r"(^|[}\s]):root|--[\w-]+\s*:", re.sub(r"/\*.*?\*/", "", controls, flags=re.S)), \
        "library-controls.css defines no tokens map pages could inherit"


def test_the_stylesheet_is_rewritten_only_when_it_changes(catalog: MirrorCatalog, monkeypatch):
    sheet = write_map_stylesheet(catalog)
    assert sheet == catalog.out_dir / 'maps/source/map-pages.css'
    os.utime(sheet, ns=(1_000_000_000, 1_000_000_000))
    assert write_map_stylesheet(catalog) == sheet and sheet.stat().st_mtime_ns == 1_000_000_000
    monkeypatch.setattr(mirror_maps, 'map_stylesheet_css', lambda: '/* edited */')
    write_map_stylesheet(catalog)
    assert sheet.read_text(encoding='utf-8') == '/* edited */'
    link = catalog.out_dir / 'maps/source/elsewhere.css'
    link.write_text('x', encoding='utf-8')
    sheet.unlink()
    try:
        os.symlink(link, sheet)
    except OSError:
        pytest.skip('symlinks are unavailable')
    with pytest.raises((OSError, ValueError)):
        write_map_stylesheet(catalog)


def test_map_returns_to_its_game_with_a_page_relative_link(catalog: MirrorCatalog):
    page = write_map_page(catalog, 'demo-game', '696')
    assert 'href="../../browser.html#game:demo-game:maps"' in page.read_text(encoding='utf-8')
    custom = catalog.out_dir / 'preview.html'
    write_map_page(catalog, 'demo-game', '696', output=custom)
    html = custom.read_text(encoding='utf-8')
    assert 'href="browser.html#game:demo-game:maps"' in html
    assert '<link rel="stylesheet" href="maps/source/map-pages.css">' in html


def test_payload_carries_pins_categories_and_the_map_contract(catalog: MirrorCatalog):
    payload = data_payload(render(catalog))
    assert len(payload["pins"]) == 3
    assert payload["categories"] == [
        {"id": "cat-boss", "title": "Bosses", "color": "#e0524f", "visible": False,
         "description": None},
        {"id": "cat-loot", "title": "Loot", "color": "#f2c14e", "visible": True,
         "description": "Pickups and caches."},
    ], "Sidebar order follows displayOrder. The payload preserves source visibility metadata."
    assert payload["subcategories"]["sub-gold"] == {"title": "Gold", "category": "cat-loot"}
    assert payload["map"]["tiles"] == "maps/1/696/"
    assert payload["map"]["thumbnail"] == "maps/1/696/thumbnail.webp"
    assert payload["map"]["background"] == "#1b2430"
    assert payload["map"]["initialZoom"] is None
    assert payload["map"]["tms"] is True
    assert payload["map"]["titleName"] == "Demo Game"
    assert payload["map"]["name"] == "Kaifeng"


def test_a_pin_image_resolves_only_through_the_mirrors_own_download_log(catalog: MirrorCatalog):
    pins = data_payload(render(catalog))["pins"]
    assert pins[0][6] == "maps/1/696/images/42-750.webp"
    assert pins[1][6] is None and pins[2][6] is None
    assert pins[0][7] == '{"x":10,"y":-20}'


def test_pin_image_inventory_rejects_traversal_and_rechecks_redirected_parents(tmp_path):
    from trainerctl.mirror_maps import _pin_rows
    from test_installed_games import link_directory
    root = tmp_path / 'library'
    directory = root / 'photos'
    directory.mkdir(parents=True)
    (directory / 'photo.webp').write_bytes(b'inert image fixture')
    outside = tmp_path / 'outside'
    outside.mkdir()
    (outside / 'photo.webp').write_bytes(b'outside image fixture')
    images = {'/game_map_pin/1/750.webp': 'photos/photo.webp',
              '/game_map_pin/2/750.webp': '../outside/photo.webp'}
    payload = {'features': [{'properties': {'imagePath': f'/game_map_pin/{number}/{{size}}.webp'}}
                            for number in (1, 2)]}
    assert [row[6] for row in _pin_rows(payload, images, root)] == ['photos/photo.webp', None]
    directory.rename(root / 'saved-photos')
    link_directory(directory, outside)
    assert [row[6] for row in _pin_rows(payload, images, root)] == [None, None]


def test_a_hostile_pin_title_stays_inside_the_data_island(catalog: MirrorCatalog):
    html = render(catalog)
    island = html.split('<script type="application/json" id="map-data">')[1].split("</script>")[0]
    assert "<" not in island, "no raw markup may survive inside the data island"
    assert html.count("</script>") == 2, "a pin title must not open a third script tag"
    assert "\\u003cscript>" in island and HOSTILE_TITLE in data_payload(html)["pins"][0][2]


def test_invalid_pmtiles_maps_get_an_honest_notice_and_no_tile_layer(catalog: MirrorCatalog):
    html = render(catalog, "700")
    assert "Map background unavailable" in html
    assert "invalid PMTiles" in html
    assert 'id="tile-layer"' not in html
    assert data_payload(html)["map"]["tiles"] is None
    assert data_payload(html)["map"]["coverage"] == "pmtiles"
    assert data_payload(html)["map"]["initialZoom"] == 2


@pytest.mark.parametrize("component", ["directory", "tile"])
def test_corrupt_gzip_pmtiles_preserves_pins_only_fallback(catalog, component):
    from test_mirror_map_tiles import corrupt_gzip_fixture
    source = catalog.mirror_root / "maps/1/700/tiles/map.pmtiles"
    corrupt_gzip_fixture(source, component)
    write_json(source.parent.parent / "pins.geojson", {"features": FEATURES[:1]})
    before = source.read_bytes()
    html = render(catalog, "700")
    assert "Map background unavailable" in html
    assert "invalid or unavailable PMTiles raster archive" in html
    assert 'id="tile-layer"' not in html
    assert data_payload(html)["map"]["tiles"] is None
    assert len(data_payload(html)["pins"]) == 1
    assert source.read_bytes() == before
    assert not list((catalog.out_dir / "map-tiles").glob("*/manifest.json"))


def test_a_map_without_pins_geojson_renders_zero_pins_without_raising(tmp_path: Path):
    root = make_mirror(tmp_path)
    (root / "maps" / "1" / "696" / "pins.geojson").unlink()
    built = MirrorCatalog(root, out_dir=tmp_path / "out", root=tmp_path)
    built.build(maps_mode="deep")
    payload = data_payload(render_map_page(built, map_row(built, "696"), mirror_root=root))
    assert payload["pins"] == []
    assert [row["id"] for row in payload["categories"]] == ["cat-boss", "cat-loot"]


def test_a_malformed_category_file_degrades_to_one_honest_bucket(tmp_path: Path):
    root = make_mirror(tmp_path)
    (root / "maps" / "1" / "696" / "categories.json").write_text("{not json", encoding="utf-8")
    built = MirrorCatalog(root, out_dir=tmp_path / "out", root=tmp_path)
    built.build(maps_mode="deep")
    payload = data_payload(render_map_page(built, map_row(built, "696"), mirror_root=root))
    assert len(payload["pins"]) == 3, "pins survive even when their categories do not"
    # Three pins whose category never arrived share one bucket rather than vanishing.
    assert payload["categories"] == [{"id": "", "title": "Uncategorised", "color": None,
                                      "visible": True, "description": None}]
    assert all(pin[4] == "" for pin in payload["pins"])
    assert payload["pins"][0][6] == "maps/1/696/images/42-750.webp"


def test_non_array_map_sections_degrade_without_losing_the_map(catalog):
    directory = catalog.mirror_root / "maps" / "1" / "696"
    write_json(directory / "pins.geojson", {"features": 3})
    write_json(directory / "categories.json", {"categories": True, "subcategories": 4})
    write_json(directory / "images.json", {"images": 5})

    payload = data_payload(render(catalog))
    assert payload["map"]["name"] == "Kaifeng"
    assert payload["pins"] == []
    assert payload["categories"] == []

    write_json(directory / "pins.geojson", {"features": FEATURES[:1]})
    payload = data_payload(render(catalog))
    assert len(payload["pins"]) == 1
    assert payload["pins"][0][6] is None
    assert [row["title"] for row in payload["categories"]] == ["Uncategorised"]


def test_an_oversized_mirror_file_is_refused_not_read(tmp_path: Path, monkeypatch):
    monkeypatch.setattr(mirror_maps, "MAX_JSON_BYTES", 32)
    root = make_mirror(tmp_path)
    built = MirrorCatalog(root, out_dir=tmp_path / "out", root=tmp_path)
    built.build(maps_mode="deep")
    payload = data_payload(render_map_page(built, map_row(built, "696"), mirror_root=root))
    assert payload["pins"] == [] and payload["categories"] == []
    assert payload["map"]["name"] == "Kaifeng", "the indexed row still describes the map"


def test_a_missing_background_falls_back_to_the_neutral_viewport_colour(catalog: MirrorCatalog):
    assert data_payload(render(catalog, "700"))["map"]["background"] is None
    assert "background:#10151c" in map_stylesheet_css()


def test_the_inline_tile_formula_matches_the_python_one(catalog: MirrorCatalog):
    """Two implementations of one addressing scheme must not drift apart."""
    html = render(catalog)
    assert "'tiles/' + z + '/' + sx + '/' + (Math.pow(2, z) - 1 - sy) + '.webp'" in html
    assert "'tiles/' + z + '/' + sy + '/' + sx + '.webp'" in html


def test_a_marker_click_is_not_swallowed_by_the_pan_gesture(catalog: MirrorCatalog):
    """Capturing the pointer on pointerdown retargets the click to the viewport."""
    html = render(catalog)
    before_move = html.split("viewport.addEventListener('pointermove'")[0]
    assert "setPointerCapture" not in before_move
    assert "viewport.setPointerCapture(drag.id)" in html


def test_the_page_takes_the_full_width_without_a_navigation_sidebar(catalog: MirrorCatalog):
    """.app reserves a 224px first column for a sidebar this page does not have."""
    assert ".app { grid-template-columns:minmax(0,1fr); }" in map_stylesheet_css()


# ------------------------------------------------------------------ writing


def test_write_map_page_names_the_file_from_source_identity(catalog: MirrorCatalog):
    target = write_map_page(catalog, "demo-game", "Kaifeng")
    assert target == catalog.out_dir / MAPS_DIRNAME / "source" / f"map-{hashlib.sha256(b'696').hexdigest()}.html"
    assert target.is_file()
    assert "<!DOCTYPE html>" in target.read_text(encoding="utf-8")
    by_slug = write_map_page(catalog, "demo-game", "kaifeng")
    assert by_slug == target


def test_source_map_ids_keep_case_and_punctuation_out_of_the_route(tmp_path):
    source_ids = ("Case", "case", "map id", "map-id", "CON", "a/b", "é" * 200)
    targets = [mirror_maps.map_page_path(tmp_path, source_id) for source_id in source_ids]
    assert len(set(targets)) == len(source_ids)
    for target in targets:
        assert re.fullmatch(r"maps/source/map-[0-9a-f]{64}\.html", target.relative_to(tmp_path).as_posix())


@pytest.mark.parametrize("slugs", [
    ("same-map", "same-map"),
    ("same map", "same-map"),
    ("m" * 64 + "-east", "m" * 64 + "-west"),
])
def test_browser_links_each_colliding_slug_to_its_source_map(catalog: MirrorCatalog, slugs):
    from test_mirror_browser import data_payload as browser_payload

    with catalog.connect() as connection:
        connection.executemany("UPDATE maps SET slug = ? WHERE source_map_id = ?",
                               zip(slugs, ("696", "700")))

    written = write_map_pages(catalog)
    assert len(set(written)) == 2
    maps = browser_payload(render_browser(catalog, installed_games=[]))["maps"]["demo-game"]
    linked = {row[0]: catalog.out_dir / row[2] for row in maps if row[2]}
    assert set(linked.values()) == set(written)
    for name, source_id in [("Kaifeng", "696"), ("Archive Hall", "700")]:
        payload = data_payload(linked[name].read_text(encoding="utf-8"))["map"]
        assert payload["name"] == name
        assert payload["sourcePath"] == f"maps/1/{source_id}"
    if slugs[0] == slugs[1]:
        with pytest.raises(MirrorError, match="use its source map ID"):
            write_map_page(catalog, "demo-game", slugs[0])
        assert write_map_page(catalog, "demo-game", "696") == linked["Kaifeng"]


def test_map_path_survives_title_and_map_display_renames(catalog: MirrorCatalog):
    old = write_map_page(catalog, "demo-game", "696")
    with catalog.connect() as connection:
        connection.execute("UPDATE titles SET name = 'New Title', stable_id = 'new-title' WHERE source_title_id = '1'")
        connection.execute("UPDATE maps SET stable_id = 'new-title', name = 'New Map', slug = 'new-map'"
                           " WHERE source_map_id = '696'")
    target = write_map_page(catalog, "new-title", "new-map")
    assert target == old
    payload = data_payload(target.read_text(encoding="utf-8"))["map"]
    assert (payload["titleName"], payload["name"]) == ("New Title", "New Map")


def test_write_map_pages_skips_rows_that_were_never_indexed_deep(catalog: MirrorCatalog):
    written = write_map_pages(catalog)
    assert written == [
        mirror_maps.map_page_path(catalog.out_dir, "700"),
        mirror_maps.map_page_path(catalog.out_dir, "696"),
    ]
    assert all(path.is_file() for path in written)
    assert not mirror_maps.map_page_path(catalog.out_dir, "701").exists()
    assert write_map_pages(catalog, stable_id="demo-game") == written
    assert write_map_pages(catalog, stable_id="no-such-title") == []


def test_pages_refuse_to_leave_the_catalog_directory(catalog: MirrorCatalog, tmp_path: Path):
    with pytest.raises(MirrorError):
        write_map_pages(catalog, output_dir=tmp_path / "elsewhere")
    with pytest.raises(MirrorError):
        write_map_page(catalog, "demo-game", "Kaifeng", output=tmp_path / "escaped.html")
    with pytest.raises(MirrorError):
        write_map_page(catalog, "demo-game", "Kaifeng",
                       output=catalog.out_dir / "maps" / ".." / ".." / "escaped.html")
    assert not (tmp_path / "elsewhere").exists()
    assert not (tmp_path / "escaped.html").exists()


def test_an_unknown_map_names_the_problem(catalog: MirrorCatalog):
    with pytest.raises(MirrorError, match="no catalog map"):
        write_map_page(catalog, "demo-game", "Atlantis")


def test_tile_size_512_survives_without_using_zoom_validation(catalog):
    content_path = catalog.mirror_root / 'maps/1/696/content.json'
    content = json.loads(content_path.read_text(encoding='utf-8'))
    content['mapData']['metadata']['tileSource']['tileSize'] = 512
    write_json(content_path, content)
    catalog.build(maps_mode='deep')
    row = map_row(catalog, "696")
    assert row['tile_size'] == 512
    assert data_payload(render_map_page(catalog, row, mirror_root=catalog.mirror_root))["map"]["tileSize"] == 512


def test_manifest_urls_determine_screen_coordinates_and_skip_missing(catalog):
    directory = catalog.mirror_root / "maps/1/696"
    write_json(directory / "tile-manifest.json", {"tiles": [
        {"url": "https://example.test/1/0/1.webp", "relativePath": "tiles/1/1/0.webp", "state": "available"},
        {"url": "https://example.test/1/1/0.webp", "relativePath": "tiles/1/0/1.webp", "state": "missing"},
    ]})
    payload = data_payload(render(catalog))
    # TMS URL row 1 becomes screen row 0; physical harvest path is independent.
    assert payload["map"]["tileIndex"] == {"1/0/0": "tiles/1/1/0.webp"}


def test_generated_map_uses_page_relative_asset_bases(catalog):
    page = write_map_page(catalog, "demo-game", "696")
    payload = data_payload(page.read_text(encoding="utf-8"))
    assert not payload["base"].startswith("file:")
    assert (page.parent / payload["base"]).resolve() == catalog.mirror_root.resolve()


def test_actual_pin_ids_resolve_categories_through_subcategory(catalog):
    directory = catalog.mirror_root / "maps/1/696"
    features = json.loads((directory / "pins.geojson").read_text())["features"]
    # Actual archives give each pin its own externalId; category lives on subcategory.
    features[0]["properties"]["externalId"] = "unique-pin-id"
    write_json(directory / "pins.geojson", {"features": features})
    payload = data_payload(render(catalog))
    assert payload["pins"][0][4] == "cat-loot"


def test_nonfinite_pin_coordinates_do_not_break_json_parse(catalog):
    directory = catalog.mirror_root / "maps/1/696"
    write_json(directory / "pins.geojson", {"features": [
        {"geometry": {"coordinates": [float("nan"), float("inf")]}, "properties": {"title": "Bad"}}
    ]})
    assert data_payload(render(catalog))["pins"][0][:2] == [None, None]


def test_null_coordinates_preserve_pin_details_without_inventing_position(catalog):
    directory = catalog.mirror_root / "maps/1/696"
    feature = {"geometry": None, "properties": {
        **FEATURES[0]["properties"], "title": "Unlocated cache"}}
    write_json(directory / "pins.geojson", {"features": [FEATURES[0], feature]})
    pins = data_payload(render(catalog))["pins"]
    assert pins[0][:2] == [113.26, 23.13]
    assert pins[1][:2] == [None, None]
    assert pins[1][2:] == ["Unlocated cache", "A third-party description.",
                           "cat-loot", "sub-gold", "maps/1/696/images/42-750.webp",
                           '{"x":10,"y":-20}']
