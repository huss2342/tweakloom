"""Fictional managed packages compose into the ordinary offline library."""

import hashlib
import json
import re

import pytest

from trainerctl.datapacks import installed_packs, managed_trainers, steam_variant_id
from trainerctl.library_layout import DATAPACK_STATE, LIBRARY_ROOT
from trainerctl.mirror_browser import render_browser
from trainerctl.mirror_catalog import MirrorCatalog, MirrorError
from trainerctl.mirror_maps import render_map_page, write_map_pages
from trainerctl.trainer_plan import build_game_launch_plan
from test_mirror_map_tiles import archive_fixture
from test_mirror_maps import TINY_WEBP, data_payload, map_row, write_json


FINGERPRINT = "f" * 64
MAP = "ridge-map"
TRAINER = "ridge-trainer"


def installed(library, *, version="1", steam_ids=None, selected=True):
    """A small synthetic copy of the companion's active pointer and map."""
    object_id = hashlib.sha256(version.encode()).hexdigest()
    asset = library / "_datapacks" / "objects" / object_id / "map"
    row = {"id": MAP, "game_id": "ridge", "title": "Ridge Adventure",
           "steam_app_ids": ["101"] if steam_ids is None else steam_ids,
           "kind": "map", "object": object_id, "inventory": "a" * 64}
    source = {"url": "https://packs.example.test/catalog.json", "publisher": "Fictional Maps",
              "packages": {MAP: row} if selected else {}}
    write_json(library / DATAPACK_STATE, {"schema": 1, "sources": {FINGERPRINT: source}})
    write_json(asset / "metadata.json", {"name": "High Ridge", "slug": "high-ridge"})
    write_json(asset / "tile-manifest.json", {"coverage": {"kind": "xyz"}, "summary": {"available": 1}})
    write_json(asset / "content.json", {"mapData": {"metadata":
        {"tileSource": {"type": "xyz", "tileSize": 256, "scheme": "xyz"}}}})
    (asset / "tiles/0/0").mkdir(parents=True, exist_ok=True)
    (asset / "tiles/0/0/0.webp").write_bytes(TINY_WEBP)
    return asset


def installed_trainer(library, *, version="1", steam_ids=None, fingerprint=FINGERPRINT):
    state_path = library / DATAPACK_STATE
    state = json.loads(state_path.read_bytes()) if state_path.exists() else {"schema": 1, "sources": {}}
    source = state["sources"].setdefault(fingerprint, {"publisher": "Fictional Trainers", "packages": {}})
    object_id = hashlib.sha256(f'trainer:{version}'.encode()).hexdigest()
    trainer_id = 'dp-' + hashlib.sha256(f'{fingerprint}/{TRAINER}'.encode()).hexdigest()[:40]
    records = {f'trainer/{trainer_id}/mod.json': 'a' * 64}
    receipt = json.dumps(records, sort_keys=True, separators=(',', ':')).encode()
    folder = library / "_datapacks" / "objects" / object_id
    folder.mkdir(parents=True, exist_ok=True)
    (folder / ".receipt.json").write_bytes(receipt)
    source["packages"][TRAINER] = {
        "id": TRAINER, "game_id": "ridge", "title": "Ridge Adventure",
        "steam_app_ids": ["101"] if steam_ids is None else steam_ids,
        "kind": "trainer", "object": object_id, "inventory": hashlib.sha256(receipt).hexdigest(),
    }
    write_json(state_path, state)
    return records


def catalog_data(catalog, games):
    match = re.search(r'<script type="application/json" id="catalog-data">(.*?)</script>',
                      render_browser(catalog, installed_games=games), re.S)
    return json.loads(match[1])


def steam(app_id, name):
    return {"app_id": app_id, "name": name, "store": "Steam"}


def test_managed_only_library_matches_steam_by_id_and_renders_map(tmp_path):
    library = tmp_path / LIBRARY_ROOT
    asset = installed(library)
    pack, = installed_packs(library)
    catalog = MirrorCatalog(library, root=tmp_path)
    manifest = catalog.build(maps_mode="deep")
    assert manifest["counts"]["maps"] == 1
    write_map_pages(catalog)
    data = catalog_data(catalog, [steam("101", "Renamed game"), steam("102", "Ridge Adventure")])
    stable_id = data["titles"][0][0]
    assert data["datapack_titles"] == [stable_id]
    assert data["steam_app_ids"] == {stable_id: ["101"]}
    assert [game["stable_id"] for game in data["installed"]] == [stable_id, None]
    assert data["maps"][stable_id][0][:2] == ["High Ridge", "high-ridge"]
    assert data["maps"][stable_id][0][2]
    indexed = map_row(catalog, pack.map_key)
    assert indexed["source_path"] == asset.relative_to(library).as_posix()
    rendered = data_payload(render_map_page(catalog, indexed, mirror_root=library))
    assert rendered["map"]["tileIndex"] == {"0/0/0": "tiles/0/0/0.webp"}


def test_managed_map_pin_images_are_scoped_to_the_maps_own_assets(tmp_path):
    library = tmp_path / LIBRARY_ROOT
    asset = installed(library)
    (asset / "assets").mkdir()
    (asset / "assets/pin.webp").write_bytes(TINY_WEBP)
    (library / "other.webp").write_bytes(TINY_WEBP)
    paths = {"pin": "assets/pin.webp", "other": "other.webp", "escape": "assets/../../other.webp"}
    write_json(asset / "images.json", {"images": [{"url": f"/{name}.webp", "path": path, "available": True}
                                                   for name, path in paths.items()]})
    write_json(asset / "pins.geojson", {"features": [{"properties": {"title": name, "imagePath": f"/{name}.webp"}}
                                                        for name in paths]})
    pack, = installed_packs(library)
    catalog = MirrorCatalog(library, root=tmp_path)
    catalog.build(maps_mode="deep")
    rendered = data_payload(render_map_page(catalog, map_row(catalog, pack.map_key), mirror_root=library))
    assert [pin[6] for pin in rendered["pins"]] == [f"{asset.relative_to(library).as_posix()}/assets/pin.webp", None, None]


def test_managed_raster_pmtiles_uses_the_existing_offline_tile_cache(tmp_path):
    library = tmp_path / LIBRARY_ROOT
    asset = installed(library)
    archive_fixture(asset / "tiles/map.pmtiles")
    write_json(asset / "tile-manifest.json", {"coverage": {"kind": "pmtiles"}, "summary": {"available": 5}})
    write_json(asset / "content.json", {"mapData": {"metadata": {"tileSource": {"type": "pmtiles"}}}})
    pack, = installed_packs(library)
    catalog = MirrorCatalog(library, root=tmp_path)
    catalog.build(maps_mode="deep")
    rendered = data_payload(render_map_page(catalog, map_row(catalog, pack.map_key), mirror_root=library))
    assert rendered["map"]["coverage"] == "pmtiles"
    assert rendered["map"]["rasterError"] is None
    assert rendered["map"]["tileIndex"]["0/0/0"] == "0/0/0.png"


def test_datapacks_attach_to_exact_existing_steam_identity_and_preserve_legacy_bytes(tmp_path):
    library = tmp_path / LIBRARY_ROOT
    installed(library)
    (library / "games").mkdir()
    (library / "titles").mkdir()
    raw = library / "_meta/catalog_raw.json"
    write_json(raw, {"titles": {"7": {"name": "Ridge Adventure Legacy", "gameIds": [123]}},
                     "games": {"123": {"correlationIds": ["steam:101"], "platformId": "steam"}}})
    maps = library / "_meta/maps_index.json"
    write_json(maps, [{"id": "34", "titleId": "7", "name": "Independent Legacy Map"}])
    before = raw.read_bytes(), maps.read_bytes()
    catalog = MirrorCatalog(library, root=tmp_path)
    result = catalog.build(maps_mode="deep")
    assert (result["counts"]["titles"], result["counts"]["maps"]) == (1, 2)
    with catalog.connect() as db:
        assert {row[0] for row in db.execute("SELECT source_title_id FROM maps")} == {"7"}
    assert before == (raw.read_bytes(), maps.read_bytes())


def test_update_changes_object_but_keeps_map_id_and_removal_rebuilds_to_empty(tmp_path):
    library = tmp_path / LIBRARY_ROOT
    old_object = installed(library)
    first_packs = installed_packs(library)
    first = MirrorCatalog(library, root=tmp_path)
    first.build(maps_mode="deep")
    old = map_row(first, first_packs[0].map_key)
    new_object = installed(library, version="2")
    updated = MirrorCatalog(library, root=tmp_path)
    updated.build(maps_mode="deep")
    new = map_row(updated, first_packs[0].map_key)
    assert old["stable_id"] == new["stable_id"]
    assert old["source_path"] != new["source_path"] == new_object.relative_to(library).as_posix()
    installed(library, selected=False)
    empty = MirrorCatalog(library, root=tmp_path).build(maps_mode="deep")
    assert (empty["counts"]["titles"], empty["counts"]["maps"]) == (0, 0)
    assert old_object.is_dir()


def test_invalid_active_datapack_retains_the_previous_catalog(tmp_path):
    library = tmp_path / LIBRARY_ROOT
    installed(library)
    catalog = MirrorCatalog(library, root=tmp_path)
    catalog.build(maps_mode="deep")
    previous = catalog.manifest_path.read_bytes()
    installed(library, steam_ids=["4294967296"])
    with pytest.raises(MirrorError, match="installed datapack state"):
        MirrorCatalog(library, root=tmp_path)
    assert catalog.manifest_path.read_bytes() == previous


def test_trainer_only_library_has_a_steam_variant_and_checks_the_active_receipt(tmp_path):
    library = tmp_path / LIBRARY_ROOT
    records = installed_trainer(library)
    catalog = MirrorCatalog(library, root=tmp_path)
    catalog.build(maps_mode="skip")
    data = catalog_data(catalog, [steam("101", "Renamed game"), steam("103", "Ridge Adventure")])
    title_id, = data["datapack_trainers"]
    variant_id = steam_variant_id("101")
    assert data["datapack_variants"] == {variant_id: ["101"]}
    assert [game["stable_id"] for game in data["installed"]] == [title_id, None]
    launch = build_game_launch_plan(tmp_path, title_id, variant_id)
    assert launch["ok"] and launch["appIds"] == ["101"]
    old, = managed_trainers(tmp_path, title_id)
    assert old.inventory_files(library) == records
    assert managed_trainers(tmp_path, "unrelated") == ()
    (old.object_path(library) / ".receipt.json").write_text("{}", encoding="ascii")
    with pytest.raises(ValueError, match="receipt changed"):
        old.inventory_files(library)
    installed_trainer(library, version="2")
    assert managed_trainers(tmp_path, title_id) == ()
    assert not build_game_launch_plan(tmp_path, title_id, variant_id)["ok"]
    MirrorCatalog(library, root=tmp_path).build(maps_mode="skip")
    new, = managed_trainers(tmp_path, title_id)
    assert new.trainer_id == old.trainer_id
    assert new.object_id != old.object_id


def test_trainer_and_map_reuse_existing_canonical_steam_variant(tmp_path):
    library = tmp_path / LIBRARY_ROOT
    installed(library, steam_ids=["202"])
    installed_trainer(library, steam_ids=["101", "202"])
    raw = library / "_meta/catalog_raw.json"
    game = {"id": "123", "titleId": "7", "platformId": "steam", "correlationIds": ["steam:101"]}
    write_json(raw, {"titles": {"7": {"name": "Ridge Legacy", "gameIds": [123]}}, "games": {"123": game}})
    write_json(library / "games/7/123/game.json", game)
    (library / "titles").mkdir()
    catalog = MirrorCatalog(library, root=tmp_path)
    catalog.build(maps_mode="deep")
    data = catalog_data(catalog, [steam("101", "Renamed game")])
    title_id, = data["datapack_trainers"]
    assert [row[0] for row in data["titles"]] == [title_id]
    assert data["maps"][title_id][0][0] == "High Ridge"
    assert data["datapack_variants"] == {"123": ["101"], steam_variant_id("202"): ["202"]}
    assert build_game_launch_plan(tmp_path, title_id, "123")["appIds"] == ["101"]


def test_managed_publishers_share_one_exact_steam_identity_and_keep_it_after_removal(tmp_path):
    library = tmp_path / LIBRARY_ROOT
    installed(library)
    # An earlier refresh saw only the map publisher.
    catalog = MirrorCatalog(library, root=tmp_path)
    catalog.build(maps_mode="deep")
    title_id = catalog_data(catalog, [steam("101", "Game")])["titles"][0][0]
    installed_trainer(library, steam_ids=["101", "202"], fingerprint="e" * 64)
    catalog = MirrorCatalog(library, root=tmp_path)
    catalog.build(maps_mode="deep")
    data = catalog_data(catalog, [steam("101", "Game"), steam("202", "Game Edition")])
    assert [row[0] for row in data["titles"]] == [title_id]
    assert data["datapack_trainers"] == [title_id]
    assert data["maps"][title_id]
    assert [game["stable_id"] for game in data["installed"]] == [title_id, title_id]
    state_path = library / DATAPACK_STATE
    state = json.loads(state_path.read_bytes())
    del state["sources"][FINGERPRINT]
    write_json(state_path, state)
    catalog = MirrorCatalog(library, root=tmp_path)
    catalog.build(maps_mode="deep")
    assert catalog_data(catalog, [steam("101", "Game")])["datapack_trainers"] == [title_id]
