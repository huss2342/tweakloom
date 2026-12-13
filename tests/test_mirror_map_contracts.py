"""Canonical acquisition jobs, source selection and decoded map coordinates."""
import hashlib
import io
import json

import pytest
from PIL import Image

from trainerctl.mirror_catalog import MirrorCatalog
from trainerctl.mirror_maps import _map_payload
from test_mirror_map_tiles import COLORS, png
from test_mirror_maps import make_mirror, map_row, write_json


@pytest.mark.parametrize("kind", ["legacy-xyz", "legacy-tms", "explicit-xyz", "explicit-tms", "explicit-yx"])
@pytest.mark.parametrize("include_job_key", [True, False], ids=["jobs", "old-url-log"])
def test_loose_pixels_follow_selected_source_contract(tmp_path, kind, include_job_key):
    root = make_mirror(tmp_path)
    directory = root / "maps/1/696"
    legacy = kind.startswith("legacy")
    tms = kind.endswith("tms")
    extension = "webp" if legacy else "png"
    template = ("https://maps-cdn.mirror.invalid/fictional/{z}/{y}/{x}"
                if kind in ("legacy-xyz", "explicit-yx") else
                "https://maps-cdn.mirror.invalid/fictional/{z}/{x}/{y}") + f".{extension}"
    metadata = {"minZoom": 1, "maxZoom": 1, "tmsEnabled": tms if legacy else not tms,
                "baseTilePath": "https://maps-cdn.mirror.invalid/fictional"}
    if not legacy:
        metadata["tileSource"] = {"type": "xyz", "urlTemplate": template}
        if tms:
            metadata["tileSource"]["scheme"] = "tms"
    write_json(directory / "content.json", {"mapData": {"metadata": metadata}})
    records = []
    for (x, screen_y), color in COLORS.items():
        y = 1 - screen_y if tms else screen_y
        key = f"1/{x}/{y}"
        relative = f"tiles/{key}.{extension}"
        path = directory / relative
        path.parent.mkdir(parents=True, exist_ok=True)
        if legacy:
            Image.new("RGB", (256, 256), color).save(path, format="WEBP", lossless=True)
        else:
            path.write_bytes(png(color))
        url = template.replace("{z}", "1").replace("{x}", str(x)).replace("{y}", str(y))
        record = {"url": url, "relativePath": relative, "state": "available"}
        if include_job_key:
            record["key"] = key
        records.append(record)
    write_json(directory / "tile-manifest.json", {"coverage": {"kind": "xyz"}, "tiles": records})
    before = {p: hashlib.sha256(p.read_bytes()).digest() for p in directory.rglob("*") if p.is_file()}
    catalog = MirrorCatalog(root, out_dir=tmp_path / "out", root=tmp_path)
    catalog.build(maps_mode="deep")
    row = map_row(catalog, "696")
    payload = _map_payload(catalog, row, root)["map"]
    assert set(payload["tileIndex"]) == {f"1/{x}/{y}" for x, y in COLORS}
    for key, relative in payload["tileIndex"].items():
        _, x, y = map(int, key.split("/"))
        with Image.open(io.BytesIO((directory / relative).read_bytes())) as image:
            assert image.getpixel((128, 128)) == COLORS[x, y], (kind, key, relative)
    assert payload["tms"] is tms
    assert bool(row["tms"]) is payload["tms"], "catalog and renderer must share the selected scheme"
    assert {p: hashlib.sha256(p.read_bytes()).digest() for p in before} == before


def test_pin_image_references_match_acquisition_and_stay_local(tmp_path):
    from trainerctl.mirror_maps import _image_index, _pin_rows
    PIN_CDN = "https://images.mirror.invalid"  # any host: images are keyed by path only

    root = tmp_path / "library"
    directory = root / "images"
    directory.mkdir(parents=True)
    relative = "images/pin.png"
    (root / relative).write_bytes(png((10, 20, 30)))
    (tmp_path / "outside.png").write_bytes(png((30, 20, 10)))
    cases = [
        ({"imageId": "pin-42"}, PIN_CDN + "/game_map_pin/pin-42/750.webp"),
        ({"imageId": 42}, PIN_CDN + "/game_map_pin/42/1920.webp"),
        ({"imagePath": PIN_CDN + "/game_map_pin/42/{size}.webp"}, PIN_CDN + "/game_map_pin/42/50.webp"),
        ({"imagePath": "https://media.mirror.invalid/fictional/pin.png"}, "https://media.mirror.invalid/fictional/pin.png"),
        ({"imagePath": "https://images.mirror.invalid/Ab42.png#view"}, "https://other.mirror.invalid/Ab42.png"),
        ({"imagePath": "https://api-cdn.mirror.invalid:443/photos/é.png"}, PIN_CDN + "/photos/%C3%A9.png"),
        ({"imagePath": "/game_map_pin/42/750.webp", "imageId": "fallback"}, PIN_CDN + "/game_map_pin/fallback/750.webp"),
    ]
    for properties, url in cases:
        images = _image_index({"images": [{"url": url, "path": relative, "available": True}]})
        assert _pin_rows({"features": [{"properties": properties}]}, images, root)[0][6] == relative
    for properties, url in cases:
        for local in ("../outside.png", str(root / relative)):
            images = {url: local}
            assert _pin_rows({"features": [{"properties": properties}]}, images, root)[0][6] is None


def test_incomplete_pmtiles_cache_is_rebuilt_before_viewer_consumes_it(tmp_path):
    from test_mirror_map_tiles import archive_fixture
    from trainerctl.mirror_map_tiles import extract_pmtiles

    root = make_mirror(tmp_path)
    archive = root / "maps/1/700/tiles/map.pmtiles"
    archive_fixture(archive)
    catalog = MirrorCatalog(root, out_dir=tmp_path / "out", root=tmp_path)
    catalog.build(maps_mode="deep")
    cache, manifest = extract_pmtiles(archive, catalog.out_dir / "map-tiles", 0, 3)
    manifest.pop("maxZoom")
    write_json(cache / "manifest.json", manifest)
    row = map_row(catalog, "700")
    payload = _map_payload(catalog, row, root)["map"]
    assert row["coverage_kind"] == payload["coverage"]
    assert (payload["minZoom"], payload["maxZoom"]) == (0, 1)
    assert payload["rasterError"] is None
    assert len(payload["tileIndex"]) == 5


@pytest.mark.parametrize("selection", [None, True, False, "stale"])
def test_saved_source_selection_controls_fallback_scheme_and_zoom(tmp_path, selection):
    root = make_mirror(tmp_path)
    directory = root / "maps/1/700"
    primary = "https://maps-cdn.mirror.invalid/fictional/primary.pmtiles"
    metadata = {"minZoom": 0, "maxZoom": 3, "tmsEnabled": False,
                "tileSource": {"type": "pmtiles", "url": primary, "fallback": {
                    "type": "xyz", "scheme": "tms", "minZoom": 1, "maxZoom": 1,
                    "tileSize": 512, "urlTemplate": "https://maps-cdn.mirror.invalid/fallback/{z}/{x}/{y}.png"}}}
    write_json(directory / "content.json", {"mapData": {"metadata": metadata}})
    if selection is not None:
        write_json(directory / "tiles/source-selection.json", {
            "primaryUrl": "https://maps-cdn.mirror.invalid/stale.pmtiles" if selection == "stale" else primary,
            "fallback": selection is True, "httpStatus": 404 if selection is True else 200})
    tile = directory / "tiles/1/0/1.png"
    tile.parent.mkdir(parents=True, exist_ok=True)
    tile.write_bytes(png(COLORS[0, 0]))
    write_json(directory / "tile-manifest.json", {"coverage": {"kind": "xyz"}, "tiles": [{
        "key": "1/0/1", "url": "https://maps-cdn.mirror.invalid/fallback/1/0/1.png",
        "relativePath": "tiles/1/0/1.png", "state": "available"}]})
    catalog = MirrorCatalog(root, out_dir=tmp_path / "out", root=tmp_path)
    catalog.build(maps_mode="deep")
    row = map_row(catalog, "700")
    payload = _map_payload(catalog, row, root)["map"]
    assert row["coverage_kind"] == payload["coverage"], "catalog and renderer must share source selection"
    if selection is False:
        assert payload["coverage"] == "pmtiles"
        assert payload["tileIndex"] == {}
        assert payload["rasterError"]
    else:
        # A stale selection record cannot override the manifest's selected kind.
        assert payload["coverage"] == "xyz"
        assert payload["tileIndex"] == {"1/0/0": "tiles/1/0/1.png"}
        assert (payload["minZoom"], payload["maxZoom"], payload["tileSize"], payload["tms"]) == (1, 1, 512, True)
        assert payload["rasterError"] is None
