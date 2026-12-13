"""Tests for the generated application catalog over a research mirror."""
from __future__ import annotations

import json
import os
import re
import sqlite3
import subprocess
import sys
from pathlib import Path
from types import SimpleNamespace

import pytest

from trainerctl import mirror_catalog
from trainerctl import catalog_publication
from trainerctl.mirror_catalog import (
    GAP_MALFORMED_SOURCE,
    GAP_NOT_TESTED,
    GAP_UNRESOLVED_TITLE,
    GAP_UPSTREAM_MISSING,
    MirrorCatalog,
    MirrorError,
    default_mirror_root,
    effective_tile_source,
    format_hotkeys,
    read_ct_labels,
    reserve_stable_id,
    slugify,
)
from trainerctl.mirror_browser import render_browser


def write_json(path: Path, payload) -> None:
    path.parent.mkdir(parents=True, exist_ok=True)
    path.write_text(json.dumps(payload), encoding="utf-8")


def make_mirror(tmp_path: Path) -> Path:
    """A tiny mirror with one titled trainer, one map, and the known edge cases."""
    root = tmp_path / "research_mirror"
    write_json(root / "_meta" / "catalog_raw.json", {
        "titles": {
            "1": {"id": "1", "name": "ARK: Survival Evolved", "slug": "ark-survival-evolved",
                  "genreIds": ["1", "2"], "gameIds": ["1", "30946"]},
            "7": {"id": "7", "name": "Demo Game", "slug": "demo-game", "gameIds": ["70"]},
        },
        "maps": [
            {"id": "696", "titleId": "1", "externalId": "abc", "name": "Kaifeng",
             "slug": "kaifeng", "supportsTeleport": True, "isChecklistPublished": False,
             "isInActiveDevelopment": True},
            # The guide's known gap: a map whose title is absent from the catalog.
            {"id": "999", "titleId": "40404", "externalId": "zzz", "name": "Orphan Map"},
        ],
    })

    game = root / "games" / "1" / "1"
    (game / "binaries").mkdir(parents=True)
    (game / "binaries" / "trainer.dll").write_bytes(b"not-executed")
    write_json(game / "game.json", {
        "id": "1", "titleId": "1", "platformId": "steam",
        "versionPath": "ShooterGame\\Binaries\\Win64\\ShooterGame.exe",
        "updatedAt": "2025-09-01T17:08:13Z",
        "trainer": {"cheatCount": 2, "players": 180913, "rank": 613,
                    "supportedVersions": [{"v": "1"}, {"v": "2"}]},
    })
    write_json(game / "trainer.json", {
        "id": "44872", "gameId": "1", "titleId": "1", "releasedAt": "2025-09-01T17:08:13Z",
        "loader": "trainerlib", "loaderArgs": {
            "trainerId": "44872",
            "binaryUrl": "https://cdn.example/trainers/bin/1.bin",
            "binaryHash": "724bc648ed61a46c47d0b0ef040f16af3ab91ddcdcdf783d8120f58bfff00000",
        },
        "supportedVersions": [{"v": "1"}],
        "blueprint": {
            "notes": "Launch without anti-cheat.",
            "cheats": [
                {"uuid": "40scrv4q", "name": "Unlimited Health", "category": "player",
                 "type": "toggle", "target": "unlimited_health", "hotkeys": [[112]]},
                {"uuid": "51tk2w9r", "name": "Item Spawn Multiplier", "category": "items",
                 "type": "value", "target": "spawn", "hotkeys": [[17, 67], [18, 67]]},
            ],
        },
    })
    write_json(game / "images.json", {
        "titleId": "1", "gameId": "1",
        "images": [
            {"key": "image:aa", "url": "https://cdn.example/title_thumbnails/1/1.webp",
             "path": "_assets/images/aa/aaaa.webp", "kind": "title-thumbnail", "available": True},
            # The guide's malformed-source case.
            {"url": "https://cdn.example/undefined.png", "path": "_assets/images/bb/undefined.png",
             "kind": "other", "available": True},
            # A credential-shaped reference must never be indexed.
            {"url": "https://cdn.example/session_token.png",
             "path": "_assets/images/cc/session_token.png", "kind": "other", "available": True},
            {"url": "https://cdn.example/gone.webp", "path": "_assets/images/dd/gone.webp",
             "kind": "other", "available": False},
        ],
    })

    # A second variant with no trainer at all (map-only style entry).
    write_json(root / "games" / "1" / "30946" / "game.json",
               {"id": "30946", "titleId": "1", "platformId": "epic", "trainer": {}})
    # Declared by the catalog but never collected: the guide's not-collected case.
    write_json(root / "games" / "7" / "70" / "game.json",
               {"id": "70", "titleId": "7", "platformId": "steam", "trainer": {}})

    write_json(root / "titles" / "1" / "title.json",
               {"id": "1", "slug": "ark-survival-evolved", "name": "ARK: Survival Evolved"})
    write_json(root / "titles" / "1" / "images.json", {
        "titleId": "1",
        "images": [{"url": "https://cdn.example/title_thumbnails/1/1.webp",
                    "path": "_assets/images/aa/aaaa.webp", "kind": "title-thumbnail",
                    "available": True}],
    })
    write_json(root / "titles" / "7" / "images.json", {"titleId": "7", "images": []})

    map_dir = root / "maps" / "1" / "696"
    write_json(map_dir / "tile-manifest.json",
               {"summary": {"available": 2336, "missing": 3124, "failed": 0, "pending": 0},
                "tiles": []})
    write_json(map_dir / "categories.json", {"categories": [{"title": "Collectibles"}]})
    write_json(map_dir / "content.json", {
        "mapInfo": [{"id": "696", "titleId": "1", "name": "Kaifeng", "slug": "kaifeng",
                     "externalId": "abc", "hasGameCoordinates": False}],
        "mapData": {"geojson": {"features": [{"type": "Feature"}, {"type": "Feature"}]}},
        "provenance": {"sourceSha256": "1d91d0ea0fc701893b84f9a074d608d200d6f1b4bb28589986468c043c1ab0b7"},
    })
    write_json(root / "_meta" / "maps_index.json", [
        {"id": "696", "titleId": "1", "name": "Kaifeng", "externalId": "abc"},
        {"id": "999", "titleId": "40404", "name": "Orphan Map"},
    ])

    (root / "_assets" / "images" / "aa").mkdir(parents=True)
    (root / "_assets" / "images" / "aa" / "aaaa.webp").write_bytes(b"webp")
    return root


@pytest.fixture
def mirror(tmp_path: Path) -> Path:
    return make_mirror(tmp_path)


def test_title_cover_prefers_largest_available_thumbnail(mirror, tmp_path):
    images = []
    for size, available in ((40, True), (260, True), (460, False)):
        relative = f'_assets/images/fixture/{size}.webp'
        target = mirror / relative
        target.parent.mkdir(parents=True, exist_ok=True)
        if available:
            target.write_bytes(b'inert artwork fixture')
        images.append({'kind': 'title-thumbnail', 'url': f'https://api-cdn.mirror.invalid/title_thumbnails/1/2/{size}/1/thumbnail.webp',
                       'path': relative, 'available': available})
    write_json(mirror / 'titles/1/images.json', {'images': images})
    catalog = MirrorCatalog(mirror, tmp_path / 'catalog')
    catalog.build()
    with sqlite3.connect(catalog.db_path) as connection:
        assert connection.execute("SELECT artwork_path FROM titles WHERE source_title_id='1'").fetchone()[0] == '_assets/images/fixture/260.webp'


# ------------------------------------------------------------------ slugs


def test_slugify_strips_punctuation_and_cases():
    assert slugify("ARK: Survival Evolved") == "ark-survival-evolved"
    assert slugify("Counter-Strike 2") == "counter-strike-2"
    assert slugify("Ωmega Ω") == "mega"  # non-ASCII folds away, edges strip
    assert slugify("x" * 80) == "x" * 63


STABLE_RE = re.compile(r"^[a-z][a-z0-9-]{1,62}$")


def test_reserve_stable_id_is_unique_and_valid():
    used: set[str] = set()
    first = reserve_stable_id("Demo Game", "7", used)
    second = reserve_stable_id("Demo Game", "8", used)
    assert first == "demo-game"
    assert second != first
    assert all(STABLE_RE.fullmatch(value) for value in (first, second))


# ------------------------------------------------------------------ build


def test_build_counts_and_stable_ids(mirror: Path, tmp_path: Path):
    catalog = MirrorCatalog(mirror, out_dir=tmp_path / "out", root=tmp_path)
    manifest = catalog.build()

    assert manifest["catalog_schema_version"] == 3
    counts = manifest["counts"]
    assert counts["titles"] == 2
    assert counts["title_variants"] == 3
    assert counts["trainers"] == 1
    assert counts["cheats"] == 2
    assert counts["maps"] == 2
    assert manifest["index_sha256"]
    assert (tmp_path / "out" / "manifest.json").is_file()

    status = catalog.status()
    assert status["counts"]["trainers_with_binaries"] == 1
    # A compiled trainer present but never executed is not 'saved' evidence.
    assert status["gaps"][GAP_NOT_TESTED] == 1
    assert status["gaps"][GAP_UNRESOLVED_TITLE] == 1
    assert status["gaps"][GAP_MALFORMED_SOURCE] == 1
    assert status["gaps"][GAP_UPSTREAM_MISSING] == 1


def test_build_is_read_only_over_the_mirror(mirror: Path, tmp_path: Path):
    before = {path: path.stat().st_mtime_ns for path in mirror.rglob("*") if path.is_file()}
    MirrorCatalog(mirror, out_dir=tmp_path / "out", root=tmp_path).build()
    after = {path: path.stat().st_mtime_ns for path in mirror.rglob("*") if path.is_file()}
    assert before == after


def test_saved_catalog_restores_variants_and_their_trainer_binding(mirror, tmp_path):
    source = mirror / "_meta" / "catalog_raw.json"
    raw = json.loads(source.read_text(encoding="utf-8"))
    raw["titles"]["1"]["gameIds"].extend(["33", "44", "55"])
    raw["games"] = {
        "1": {"id": "1", "titleId": "1", "platformId": "steam", "versionPath": "Saved.exe",
              "trainer": {"cheatCount": 2, "supportedVersions": [{"v": "1"}]}},
        "30946": {"id": "30946", "titleId": "1", "platformId": "stale"},
        "33": {"id": "33", "titleId": "1", "platformId": "epic"},
        "44": {"id": "other-id", "titleId": "1", "platformId": "epic"},
        "55": {"id": "55", "titleId": "missing-title", "platformId": "epic"},
    }
    write_json(source, raw)
    (mirror / "games" / "1" / "1" / "game.json").unlink()
    catalog = MirrorCatalog(mirror, out_dir=tmp_path / "out", root=tmp_path)

    manifest = catalog.build()

    with catalog.connect() as connection:
        variants = {row["source_game_id"]: dict(row) for row in connection.execute(
            "SELECT * FROM variants WHERE stable_id = 'ark-survival-evolved'")}
        joined = connection.execute(
            "SELECT COUNT(*) FROM cheats c JOIN trainers tr USING (source_trainer_id, stable_id)"
            " JOIN variants v USING (source_game_id, source_title_id, stable_id)").fetchone()[0]
    assert set(variants) == {"1", "30946", "33"}
    assert variants["1"]["version_path"] == "Saved.exe"
    assert variants["1"]["supported_count"] == 1
    assert variants["1"]["source_path"] == "_meta/catalog_raw.json"
    assert variants["30946"]["platform"] == "epic"
    assert variants["30946"]["source_path"] == "games/1/30946"
    assert joined == 2
    assert manifest["counts"]["title_variants"] == 4
    assert catalog.detail("ark-survival-evolved")["title"]["variant_count"] == 3
    assert (mirror / "games" / "1" / "1" / "binaries" / "trainer.dll").is_file()


def test_secret_named_assets_are_never_indexed(mirror: Path, tmp_path: Path):
    catalog = MirrorCatalog(mirror, out_dir=tmp_path / "out", root=tmp_path)
    catalog.build()
    connection = catalog.connect()
    try:
        paths = [row["local_path"] for row in connection.execute("SELECT local_path FROM assets")]
        urls = [row["source_url"] for row in connection.execute("SELECT source_url FROM assets")]
    finally:
        connection.close()
    assert not [value for value in paths + urls if value and "token" in value.lower()]


def test_deep_maps_mode_reads_tiles_pins_and_provenance(mirror: Path, tmp_path: Path):
    catalog = MirrorCatalog(mirror, out_dir=tmp_path / "out", root=tmp_path)
    catalog.build(maps_mode="deep")
    detail = catalog.detail("ark-survival-evolved")
    kaifeng = next(item for item in detail["maps"] if item["source_map_id"] == "696")
    assert kaifeng["tile_available"] == 2336
    assert kaifeng["tile_missing"] == 3124
    assert kaifeng["pin_count"] == 2
    assert kaifeng["category_count"] == 1
    assert kaifeng["game_coords"] == 0
    assert kaifeng["source_sha"].startswith("1d91d0ea")


def test_summary_maps_mode_skips_heavy_files(mirror: Path, tmp_path: Path):
    catalog = MirrorCatalog(mirror, out_dir=tmp_path / "out", root=tmp_path)
    catalog.build(maps_mode="summary")
    maps = catalog.detail("ark-survival-evolved")["maps"]
    assert [item["source_map_id"] for item in maps] == ["696"]
    assert maps[0]["tile_available"] is None
    assert maps[0]["pin_count"] is None


# ------------------------------------------------------------------ queries


def test_search_ranks_by_mod_content(mirror: Path, tmp_path: Path):
    catalog = MirrorCatalog(mirror, out_dir=tmp_path / "out", root=tmp_path)
    catalog.build()
    assert [row["stable_id"] for row in catalog.search("ark")] == ["ark-survival-evolved"]
    top = catalog.search()
    assert top[0]["stable_id"] == "ark-survival-evolved"
    assert top[0]["cheat_count"] == 2
    # Demo Game has no trainer, so the default listing excludes it.
    assert "demo-game" not in [row["stable_id"] for row in top]


def test_detail_exposes_hotkeys_and_source_bindings(mirror: Path, tmp_path: Path):
    catalog = MirrorCatalog(mirror, out_dir=tmp_path / "out", root=tmp_path)
    catalog.build()
    detail = catalog.detail("ark-survival-evolved")
    assert detail["title"]["source_title_id"] == "1"
    assert detail["title"]["artwork_path"] == "_assets/images/aa/aaaa.webp"
    trainer = detail["trainers"][0]
    assert trainer["source_trainer_id"] == "44872"
    assert trainer["binary_sha"] == "724bc648ed61a46c47d0b0ef040f16af3ab91ddcdcdf783d8120f58bfff00000"
    health = next(item for item in detail["cheats"] if item["name"] == "Unlimited Health")
    assert health["label"] == "F1"
    assert json.loads(health["hotkeys"]) == [[112]]
    assert health["source_trainer_id"] == "44872"
    spawn = next(item for item in detail["cheats"] if item["name"] == "Item Spawn Multiplier")
    assert spawn["label"] == "Ctrl+C / Alt+C"


def test_format_hotkeys_decodes_virtual_key_codes():
    assert format_hotkeys("[[112]]") == "F1"
    assert format_hotkeys("[[123]]") == "F12"
    assert format_hotkeys("[[17, 18, 67]]") == "Ctrl+Alt+C"
    # Modifiers are ordered canonically whatever the source order was.
    assert format_hotkeys("[[16, 17, 81]]") == "Ctrl+Shift+Q"
    assert format_hotkeys("[[190]]") == "."
    assert format_hotkeys("[[96]]") == "Num0"
    assert format_hotkeys("[[17, 112], [18, 112]]") == "Ctrl+F1 / Alt+F1"
    assert format_hotkeys("[[]]") == ""
    assert format_hotkeys("[]") == ""
    assert format_hotkeys("not json") == ""
    assert format_hotkeys(None) == ""
    assert format_hotkeys("[[999]]") == "vk999"


def test_detail_unknown_title_raises(mirror: Path, tmp_path: Path):
    catalog = MirrorCatalog(mirror, out_dir=tmp_path / "out", root=tmp_path)
    catalog.build()
    with pytest.raises(MirrorError):
        catalog.detail("no-such-title")


# ------------------------------------------------------------------ swapping


DEMO_TABLE = """<?xml version="1.0" encoding="utf-8"?>
<CheatTable CheatEngineTableVersion="46">
  <CheatEntries>
    <CheatEntry>
      <ID>9000</ID>
      <Description>"NAVI | PRIVATE GAME CONTROLS"</Description>
      <GroupHeader>1</GroupHeader>
      <CheatEntries>
        <CheatEntry>
          <ID>8</ID>
          <Description>"Ghost / world controls"</Description>
          <VariableType>Auto Assembler Script</VariableType>
          <AssemblerScript>SENTINEL_SCRIPT_BODY 0xDEADBEEF</AssemblerScript>
        </CheatEntry>
        <CheatEntry>
          <ID>10</ID>
          <Description>"Player edits"</Description>
          <VariableType>Auto Assembler Script</VariableType>
        </CheatEntry>
      </CheatEntries>
    </CheatEntry>
  </CheatEntries>
</CheatTable>
"""


def test_a_table_with_a_dtd_is_refused_not_parsed(tmp_path: Path):
    table = tmp_path / "Evil.CT"
    table.write_text('<?xml version="1.0"?><!DOCTYPE CheatTable [<!ENTITY x "y">]>'
                     "<CheatTable><CheatEntries><CheatEntry><ID>1</ID>"
                     "<Description>&x;</Description></CheatEntry></CheatEntries></CheatTable>",
                     encoding="utf-8")
    assert read_ct_labels(table) == []


def test_table_labels_skip_group_headers_and_script_bodies(tmp_path: Path):
    table = tmp_path / "Demo_Table.CT"
    table.write_text(DEMO_TABLE, encoding="utf-8")
    rows = read_ct_labels(table)
    assert [row["mod_id"] for row in rows] == ["demo-table-8", "demo-table-10"]
    assert [row["name"] for row in rows] == ["Ghost / world controls", "Player edits"]
    assert {row["type"] for row in rows} == {"Auto Assembler Script"}
    assert {row["category"] for row in rows} == {mirror_catalog.TABLE_CATEGORY}
    assert "SENTINEL_SCRIPT_BODY" not in json.dumps(rows)


def test_a_malformed_table_reads_as_no_labels(tmp_path: Path):
    table = tmp_path / "Broken.CT"
    table.write_text("<CheatTable><CheatEntry>", encoding="utf-8")
    assert read_ct_labels(table) == []


def test_credential_shaped_table_labels_are_dropped(tmp_path: Path):
    table = tmp_path / "demo.ct"
    table.write_text(DEMO_TABLE.replace('"Player edits"', '"Read session token"'), encoding="utf-8")
    assert [row["mod_id"] for row in read_ct_labels(table)] == ["demo-8"]


def test_build_writes_no_mods_rows_and_never_reads_labs(mirror, tmp_path, monkeypatch):
    labs = tmp_path / "Labs" / "Demo Game"
    (labs / "trainer").mkdir(parents=True)
    (labs / "game.toml").write_text('[game]\nid = "demo-game"\n', encoding="utf-8")
    original = Path.iterdir

    def iterdir(path):
        assert path != tmp_path / "Labs", "the retired Labs folder must not be read"
        return original(path)

    monkeypatch.setattr(Path, "iterdir", iterdir)
    catalog = MirrorCatalog(mirror, out_dir=tmp_path / "out", root=tmp_path)
    manifest = catalog.build()
    assert "local_discovery" not in manifest
    assert "local_mods" not in manifest["counts"]
    connection = catalog.connect()
    try:
        assert connection.execute("SELECT COUNT(*) FROM mods").fetchone()[0] == 0
        assert connection.execute(
            "SELECT COUNT(*) FROM titles WHERE local_mod IS NOT NULL").fetchone()[0] == 0
    finally:
        connection.close()


# ------------------------------------------------------------------ guards


def test_title_absent_from_catalog_index_is_still_indexed(mirror: Path, tmp_path: Path):
    """A title on disk but missing from catalog_raw must not vanish from the catalog."""
    write_json(mirror / "titles" / "555" / "title.json",
               {"id": "555", "slug": "fantasy-world-manager", "name": "Fantasy World Manager",
                "gameIds": ["5550"]})
    write_json(mirror / "games" / "555" / "5550" / "game.json",
               {"id": "5550", "titleId": "555", "platformId": "steam",
                "trainer": {"cheatCount": 1}})
    write_json(mirror / "games" / "555" / "5550" / "trainer.json", {
        "id": "9001", "gameId": "5550", "titleId": "555", "loader": "trainerlib",
        "loaderArgs": {}, "supportedVersions": [],
        "blueprint": {"cheats": [{"uuid": "zz", "name": "Extra Build Points",
                                  "category": "player", "type": "toggle", "hotkeys": [[17, 116]]}]},
    })
    catalog = MirrorCatalog(mirror, out_dir=tmp_path / "out", root=tmp_path)
    manifest = catalog.build()

    counts = manifest["counts"]
    assert counts["titles"] == 3
    assert counts["unlisted_titles"] == 1
    assert counts["trainers"] == 2
    assert counts["cheats"] == 3
    detail = catalog.detail("fantasy-world-manager")
    assert detail["title"]["gap"] == GAP_UNRESOLVED_TITLE
    assert detail["cheats"][0]["name"] == "Extra Build Points"


def test_missing_mirror_root_is_rejected(tmp_path: Path):
    with pytest.raises(MirrorError):
        MirrorCatalog(tmp_path / "nowhere")


def test_partial_mirror_root_names_the_missing_directory(tmp_path: Path):
    (tmp_path / "_meta").mkdir()
    with pytest.raises(MirrorError, match="missing games/"):
        MirrorCatalog(tmp_path)


def test_unknown_maps_mode_is_rejected(mirror: Path, tmp_path: Path):
    catalog = MirrorCatalog(mirror, out_dir=tmp_path / "out", root=tmp_path)
    with pytest.raises(MirrorError, match="unknown maps mode"):
        catalog.build(maps_mode="everything")


def test_querying_before_build_explains_the_next_step(tmp_path: Path, mirror: Path):
    catalog = MirrorCatalog(mirror, out_dir=tmp_path / "out", root=tmp_path)
    with pytest.raises(MirrorError, match="mirror-index build"):
        catalog.status()


def test_rebuild_replaces_the_previous_index(mirror: Path, tmp_path: Path):
    catalog = MirrorCatalog(mirror, out_dir=tmp_path / "out", root=tmp_path)
    catalog.build()
    first = int(catalog.status()["counts"]["cheats"])
    catalog.build()
    connection = sqlite3.connect(catalog.db_path)
    try:
        assert connection.execute("SELECT COUNT(*) FROM cheats").fetchone()[0] == first
    finally:
        connection.close()


def test_failed_rebuild_preserves_last_successful_generation(mirror, tmp_path):
    catalog = MirrorCatalog(mirror, tmp_path / "out", root=tmp_path)
    catalog.build()
    browser = catalog.out_dir / "browser.html"
    browser.write_text("last successful browser", encoding="utf-8")
    before = {path: path.read_bytes() for path in (catalog.db_path, catalog.manifest_path, browser)}
    (mirror / "_meta" / "catalog_raw.json").write_text("{broken", encoding="utf-8")

    with pytest.raises(MirrorError, match="catalog_raw"):
        catalog.build()

    assert {path: path.read_bytes() for path in before} == before
    assert catalog.detail("ark-survival-evolved")["cheats"]
    assert {path.name for path in catalog.out_dir.iterdir()} == {
        "index.sqlite3", "manifest.json", "browser.html", catalog_publication.LOCK_NAME}


@pytest.mark.parametrize("phase", ["rows", "hash", "manifest-write", "index-replace", "manifest-replace"])
def test_rebuild_io_failure_preserves_published_pair(mirror, tmp_path, monkeypatch, phase):
    catalog = MirrorCatalog(mirror, tmp_path / "out", root=tmp_path)
    catalog.build()
    paths = (catalog.db_path, catalog.manifest_path)
    before = {path: path.read_bytes() for path in paths}
    write_json(mirror / "titles" / "555" / "title.json", {"name": "New Fictional Title"})

    def fail(*args, **kwargs):
        raise OSError("injected catalog failure")

    if phase == "rows":
        monkeypatch.setattr(catalog, "_build_games", fail)
    elif phase == "hash":
        monkeypatch.setattr(mirror_catalog, "sha256_file", fail)
    elif phase == "manifest-write":
        original = Path.write_text

        def write(path, *args, **kwargs):
            if path.name == "manifest.json":
                fail()
            return original(path, *args, **kwargs)

        monkeypatch.setattr(Path, "write_text", write)
    else:
        original = catalog_publication.os.replace
        target = catalog.db_path if phase == "index-replace" else catalog.manifest_path

        def replace(source, destination):
            if Path(destination) == target:
                fail()
            return original(source, destination)

        monkeypatch.setattr(catalog_publication.os, "replace", replace)

    with pytest.raises(OSError, match="injected catalog failure"):
        catalog.build()

    assert {path: path.read_bytes() for path in paths} == before
    assert catalog.status()["counts"]["titles"] == 2
    assert {path.name for path in catalog.out_dir.iterdir()} == {
        "index.sqlite3", "manifest.json", catalog_publication.LOCK_NAME}


def test_failed_initial_publication_leaves_no_partial_index(mirror, tmp_path, monkeypatch):
    catalog = MirrorCatalog(mirror, tmp_path / "out", root=tmp_path)
    original = catalog_publication.os.replace

    def replace(source, destination):
        if Path(destination) == catalog.manifest_path:
            raise OSError("injected manifest replacement failure")
        return original(source, destination)

    monkeypatch.setattr(catalog_publication.os, "replace", replace)
    with pytest.raises(OSError, match="manifest replacement"):
        catalog.build()
    assert {path.name for path in catalog.out_dir.iterdir()} == {catalog_publication.LOCK_NAME}


@pytest.mark.parametrize("phase", ["copy", "verify", "journal-write", "journal-installed"])
def test_snapshot_cleanup_depends_on_whether_journal_was_installed(mirror, tmp_path, monkeypatch, phase):
    catalog = MirrorCatalog(mirror, tmp_path / "out", root=tmp_path)
    before = catalog.build()
    unrelated = catalog.out_dir / ".catalog-rollback-unrelated" / "keep.txt"
    unrelated.parent.mkdir()
    unrelated.write_text("keep", encoding="utf-8")
    copy_synced = catalog_publication._copy_synced
    sha256_file = catalog_publication.sha256_file
    write_journal = catalog_publication.atomic_write_utf8

    def copy(source, target):
        if phase == "copy" and source == catalog.manifest_path:
            target.write_bytes(b"partial fixture")
            raise OSError("injected copy failure")
        return copy_synced(source, target)

    def digest(path):
        if phase == "verify" and path.name == "manifest.json" and path.parent.name.startswith(".catalog-rollback-"):
            return "0" * 64
        return sha256_file(path)

    def write(path, contents):
        if phase == "journal-installed":
            write_journal(path, contents)
        raise OSError("injected journal failure")

    with monkeypatch.context() as patch:
        patch.setattr(catalog_publication, "_copy_synced", copy)
        patch.setattr(catalog_publication, "sha256_file", digest)
        patch.setattr(catalog_publication, "atomic_write_utf8", write)
        error = MirrorError if phase == "verify" else OSError
        message = "changed while preparing" if phase == "verify" else "injected .* failure"
        with pytest.raises(error, match=message):
            catalog.build()

    assert json.loads(catalog.manifest_path.read_text(encoding="utf-8")) == before
    assert sha256_file(catalog.db_path) == before["index_sha256"]
    snapshots = set(catalog.out_dir.glob(".catalog-rollback-*")) - {unrelated.parent}
    if phase == "journal-installed":
        assert catalog.publication.journal.is_file()
        snapshot, = snapshots
        assert sha256_file(snapshot / catalog.db_path.name) == before["index_sha256"]
        assert (snapshot / catalog.manifest_path.name).read_bytes() == catalog.manifest_path.read_bytes()
        catalog.build()
        assert not snapshot.exists()
    else:
        assert not snapshots
    assert not catalog.publication.journal.exists()
    assert unrelated.read_text(encoding="utf-8") == "keep"


@pytest.mark.parametrize("failure", ["size", "checksum"])
def test_invalid_staged_manifest_never_starts_publication(mirror, tmp_path, monkeypatch, failure):
    catalog = MirrorCatalog(mirror, tmp_path / "out", root=tmp_path)
    before = catalog.build()
    write_manifest = catalog._write_manifest

    def write(*args, destination, **kwargs):
        result = write_manifest(*args, destination=destination, **kwargs)
        if failure == "size":
            result["oversized"] = "x" * (1 << 20)
        else:
            result["index_sha256"] = "0" * 64
        write_json(destination, result)
        return result

    monkeypatch.setattr(catalog, "_write_manifest", write)
    with pytest.raises(MirrorError, match="manifest"):
        catalog.build()
    assert catalog.publication.read_manifest() == before
    assert mirror_catalog.sha256_file(catalog.db_path) == before["index_sha256"]
    assert not catalog.publication.journal.exists()
    assert not list(catalog.out_dir.glob(".catalog-rollback-*"))


def test_rebuild_never_deletes_live_sqlite_sidecars(mirror, tmp_path):
    catalog = MirrorCatalog(mirror, tmp_path / "out", root=tmp_path)
    catalog.build()
    connection = catalog.connect()
    try:
        connection.execute("PRAGMA journal_mode=WAL")
        connection.execute("UPDATE titles SET name = 'Current Writer' WHERE source_title_id = '1'")
        connection.commit()
        paths = [catalog.db_path, catalog.manifest_path, Path(str(catalog.db_path) + "-wal"),
                 Path(str(catalog.db_path) + "-shm")]
        before = {path: path.read_bytes() for path in paths}
        with pytest.raises(MirrorError, match="sidecars"):
            catalog.build()
        assert {path: path.read_bytes() for path in paths} == before
        assert connection.execute("SELECT name FROM titles WHERE source_title_id='1'").fetchone()[0] == "Current Writer"
    finally:
        connection.close()


def test_concurrent_publication_is_rejected_without_touching_live_pair(mirror, tmp_path, monkeypatch):
    catalog = MirrorCatalog(mirror, tmp_path / "out", root=tmp_path)
    catalog.build()
    second = MirrorCatalog(mirror, catalog.out_dir, root=tmp_path)
    before = {path: path.read_bytes() for path in (catalog.db_path, catalog.manifest_path)}
    original = catalog_publication.os.replace
    attempted = False
    build_games = catalog._build_games

    def read_while_preparing(*args, **kwargs):
        assert second.status()["counts"]["titles"] == 2
        return build_games(*args, **kwargs)

    def replace(source, destination):
        nonlocal attempted
        if Path(destination) == catalog.db_path and not attempted:
            attempted = True
            with pytest.raises(MirrorError, match="publication"):
                second.build()
            with pytest.raises(MirrorError, match="publication pending"):
                second.status()
            assert {path: path.read_bytes() for path in before} == before
        return original(source, destination)

    monkeypatch.setattr(catalog_publication.os, "replace", replace)
    monkeypatch.setattr(catalog, "_build_games", read_while_preparing)
    manifest = catalog.build()
    assert attempted
    assert manifest == json.loads(catalog.manifest_path.read_text(encoding="utf-8"))
    assert manifest["index_sha256"] == mirror_catalog.sha256_file(catalog.db_path)
    assert catalog.status()["generated_utc"] == manifest["generated_utc"]
    assert {path.name for path in catalog.out_dir.iterdir()} == {
        "index.sqlite3", "manifest.json", catalog_publication.LOCK_NAME}


def interrupt_catalog(catalog, boundary):
    """Exit a fictional writer process immediately after one confirmed rename."""
    script = """
import os
from pathlib import Path
import sys
from trainerctl.mirror_catalog import MirrorCatalog

root, source, output, boundary, local_only = sys.argv[1:]
catalog = MirrorCatalog(Path(source), Path(output), Path(root), local_only=local_only == 'True')
replace = os.replace
def stop_after_replace(source, destination):
    replace(source, destination)
    if Path(destination) == Path(output) / boundary:
        os._exit(73)
os.replace = stop_after_replace
catalog.build()
"""
    source_path = Path(__file__).resolve().parents[1] / "src"
    result = subprocess.run(
        [sys.executable, "-c", script, str(catalog.root), str(catalog.mirror_root),
         str(catalog.out_dir), boundary, str(catalog.local_only)],
        env={**os.environ, "PYTHONPATH": str(source_path)},
        capture_output=True, text=True, timeout=30, check=False,
    )
    assert result.returncode == 73, result.stderr


@pytest.mark.parametrize("boundary, committed", [
    (catalog_publication.JOURNAL_NAME, False),
    ("index.sqlite3", False),
    ("manifest.json", True),
])
def test_build_recovers_publication_after_process_exit(mirror, tmp_path, boundary, committed):
    from trainerctl.mod_project import export_mod_projects
    from trainerctl.trainer_plan import build_game_launch_plan, build_plan

    catalog = MirrorCatalog(mirror, root=tmp_path)
    previous = catalog.build()
    write_json(mirror / "titles" / "555" / "title.json", {"name": "New Fictional Title"})
    interrupt_catalog(catalog, boundary)
    assert catalog.publication.journal.is_file()
    for read in (catalog.connect, catalog.summary):
        with pytest.raises(MirrorError, match="publication pending.*Refresh Library"):
            read()
    with pytest.raises(MirrorError, match="publication pending"):
        export_mod_projects(catalog.db_path)
    for plan in (build_plan, build_game_launch_plan):
        assert plan(tmp_path, "ark-survival-evolved", "1")["error"]["code"] == "INDEX_UNAVAILABLE"

    # Recovery happens before taking a new source snapshot, even if that build fails.
    (mirror / "_meta" / "catalog_raw.json").write_text("{broken", encoding="utf-8")
    with pytest.raises(MirrorError, match="catalog_raw"):
        catalog.build()
    manifest = json.loads(catalog.manifest_path.read_text(encoding="utf-8"))
    assert (manifest["generation_id"] != previous["generation_id"]) is committed
    assert manifest["index_sha256"] == mirror_catalog.sha256_file(catalog.db_path)
    assert not catalog.publication.journal.exists()
    assert not list(catalog.out_dir.glob(".catalog-rollback-*"))
    assert bool(catalog.search("New Fictional Title")) is committed


def test_interrupted_first_install_with_uncertain_sidecar_is_preserved(mirror, tmp_path):
    catalog = MirrorCatalog(mirror, tmp_path / "out", root=tmp_path)
    interrupt_catalog(catalog, "index.sqlite3")
    sidecar = Path(str(catalog.db_path) + "-journal")
    sidecar.write_bytes(b"fictional unknown sidecar")
    paths = (catalog.db_path, catalog.publication.journal, sidecar)
    previous = {path: path.read_bytes() for path in paths}
    assert not catalog.manifest_path.exists()
    with pytest.raises(MirrorError, match="sidecars"):
        catalog.build()
    assert {path: path.read_bytes() for path in paths} == previous
    sidecar.unlink()  # The fixture owns this marker.
    assert catalog.build()["index_sha256"] == mirror_catalog.sha256_file(catalog.db_path)
    assert not catalog.publication.journal.exists()


def test_process_exit_during_recovery_keeps_original_snapshot_for_retry(mirror, tmp_path):
    catalog = MirrorCatalog(mirror, tmp_path / "out", root=tmp_path)
    previous = catalog.build()
    interrupt_catalog(catalog, "index.sqlite3")
    interrupt_catalog(catalog, "index.sqlite3")  # This replacement is the rollback.
    assert catalog.publication.journal.is_file()
    assert mirror_catalog.sha256_file(catalog.db_path) == previous["index_sha256"]
    assert catalog.build()["index_sha256"] == mirror_catalog.sha256_file(catalog.db_path)
    assert not catalog.publication.journal.exists()


@pytest.mark.parametrize("case", ["legacy-lock", "unknown-journal", "unexpected-live-file"])
def test_build_preserves_uncertain_interrupted_state(mirror, tmp_path, case):
    catalog = MirrorCatalog(mirror, tmp_path / "out", root=tmp_path)
    catalog.build()
    if case == "legacy-lock":
        catalog.publication.lock.write_bytes(b"")
    elif case == "unknown-journal":
        catalog.publication.journal.write_text('{"unknown":"state"}', encoding="utf-8")
    else:
        interrupt_catalog(catalog, "index.sqlite3")
        catalog.manifest_path.write_text('{"unrecognized":"manifest"}', encoding="utf-8")
    paths = (catalog.db_path, catalog.manifest_path, catalog.publication.lock, catalog.publication.journal)
    previous = {path: path.read_bytes() for path in paths if path.exists()}
    with pytest.raises(MirrorError, match="inspect the catalog directory"):
        catalog.build()
    assert {path: path.read_bytes() for path in paths if path.exists()} == previous


def test_reader_detects_a_split_pair_without_journal_and_admits_old_format(mirror, tmp_path):
    catalog = MirrorCatalog(mirror, tmp_path / "out", root=tmp_path)
    legacy = catalog.build()
    with sqlite3.connect(catalog.db_path) as db:
        db.execute("DELETE FROM meta WHERE key='generation_id'")
    db.close()
    del legacy["generation_id"]
    legacy["index_sha256"] = mirror_catalog.sha256_file(catalog.db_path)
    write_json(catalog.manifest_path, legacy)
    catalog.publication.lock.unlink()
    assert catalog.status()["counts"]["titles"] == 2
    catalog.build()
    write_json(catalog.manifest_path, legacy)
    with pytest.raises(MirrorError, match="generations disagree"):
        catalog.connect()
    with pytest.raises(MirrorError, match="generations disagree"):
        catalog.summary()


@pytest.mark.parametrize("split", ["new-index", "new-manifest", "missing-manifest"])
def test_modern_catalog_pair_required_by_all_readers(mirror, tmp_path, split):
    from trainerctl.mirror_browser import render_browser
    from trainerctl.mod_project import export_mod_projects
    from trainerctl.trainer_plan import build_game_launch_plan, build_plan

    catalog = MirrorCatalog(mirror, root=tmp_path)
    catalog.build()
    old_db = catalog.db_path.read_bytes()
    old_manifest = catalog.manifest_path.read_bytes()
    catalog.build()
    assert catalog.status()["counts"]["titles"] == 2
    assert "demo-game" in export_mod_projects(catalog.db_path)
    assert "demo-game" in render_browser(catalog, installed_games=[])

    if split == "new-index":
        catalog.manifest_path.write_bytes(old_manifest)
    elif split == "new-manifest":
        catalog.db_path.write_bytes(old_db)
    else:
        catalog.manifest_path.unlink()
    for read in (catalog.status, lambda: render_browser(catalog, installed_games=[]),
                 lambda: export_mod_projects(catalog.db_path)):
        with pytest.raises(MirrorError, match="manifest"):
            read()
    for plan in (build_plan, build_game_launch_plan):
        assert plan(tmp_path, "ark-survival-evolved", "1")["error"]["code"] == "INDEX_UNAVAILABLE"


def test_browser_rejects_manifest_replaced_during_materialized_read(mirror, tmp_path, monkeypatch):
    from trainerctl import mirror_browser

    catalog = MirrorCatalog(mirror, root=tmp_path)
    catalog.build()
    read_projects = mirror_browser.read_catalog_project_rows
    replacement = catalog.out_dir / "identical-manifest.json"
    replacement.write_bytes(catalog.manifest_path.read_bytes())

    def replace_during_read(*args, **kwargs):
        rows = read_projects(*args, **kwargs)
        replacement.replace(catalog.manifest_path)
        return rows

    monkeypatch.setattr(mirror_browser, "read_catalog_project_rows", replace_during_read)
    with pytest.raises(MirrorError, match="manifest changed"):
        mirror_browser.render_browser(catalog, installed_games=[])


@pytest.mark.parametrize("consumer", ["trainer-plan", "game-plan"])
def test_catalog_planning_detects_manifest_change(mirror, tmp_path, monkeypatch, consumer):
    from trainerctl.trainer_plan import build_game_launch_plan, build_plan

    catalog = MirrorCatalog(mirror, root=tmp_path)
    catalog.build()
    replacement = catalog.out_dir / "identical-manifest.json"
    replacement.write_bytes(catalog.manifest_path.read_bytes())
    validate = catalog_publication.CatalogPublication.validate_index

    def replace_after_validation(publication, db, **options):
        result = validate(publication, db, **options)
        replacement.replace(catalog.manifest_path)
        return result

    monkeypatch.setattr(catalog_publication.CatalogPublication, "validate_index", replace_after_validation)
    plan = build_plan if consumer == "trainer-plan" else build_game_launch_plan
    assert plan(tmp_path, "ark-survival-evolved", "1")["error"]["code"] == "INPUT_CHANGED"
    assert not replacement.exists()


@pytest.mark.parametrize("metadata,coverage,expected", [
    ({"tileSource": {"type": "xyz", "scheme": "tms", "minZoom": 5, "maxZoom": 6,
                     "tileSize": 512}}, {"kind": "xyz"}, ("xyz", 5, 6, 1, 512)),
    ({"minZoom": 0, "maxZoom": 3, "tmsEnabled": False,
      "tileSource": {"type": "pmtiles", "tileSize": 256,
                     "fallback": {"type": "xyz", "scheme": "tms", "minZoom": 5,
                                  "maxZoom": 7, "tileSize": 512}}},
     {"kind": "xyz", "chosen": "fallback"}, ("xyz", 5, 7, 1, 512)),
])
def test_map_rows_use_effective_selected_source(mirror, tmp_path, metadata, coverage, expected):
    directory = mirror / "maps" / "1" / "696"
    write_json(directory / "content.json", {"mapData": {"metadata": metadata}})
    write_json(directory / "tile-manifest.json", {"coverage": coverage})
    catalog = MirrorCatalog(mirror, tmp_path / "out", root=tmp_path)
    catalog.build(maps_mode="deep")
    row = catalog.detail("ark-survival-evolved")["maps"][0]
    assert tuple(row[key] for key in ("coverage_kind", "min_zoom", "max_zoom", "tms", "tile_size")) == expected


@pytest.mark.parametrize("fallback", [False, True])
def test_bound_source_selection_wins_over_old_coverage(mirror, tmp_path, fallback):
    directory = mirror / "maps" / "1" / "696"
    source = {"type": "pmtiles", "url": "https://example.invalid/primary.pmtiles",
              "minZoom": 1, "maxZoom": 3, "tileSize": 256,
              "fallback": {"type": "xyz", "scheme": "tms", "minZoom": 5,
                           "maxZoom": 7, "tileSize": 512}}
    write_json(directory / "content.json", {"mapData": {"metadata": {"tileSource": source}}})
    write_json(directory / "tile-manifest.json", {"coverage": {"kind": "pmtiles" if fallback else "xyz"}})
    write_json(directory / "tiles" / "source-selection.json", {"primaryUrl": source["url"], "fallback": fallback})
    catalog = MirrorCatalog(mirror, tmp_path / "out", root=tmp_path)
    catalog.build(maps_mode="deep")
    row = catalog.detail("ark-survival-evolved")["maps"][0]
    expected = ("xyz", 5, 7, 512) if fallback else ("pmtiles", 1, 3, 256)
    assert tuple(row[key] for key in ("coverage_kind", "min_zoom", "max_zoom", "tile_size")) == expected


def test_effective_source_selects_fallback_without_mutating_input():
    metadata = {"tileSource": {"type": "pmtiles", "tileSize": 256,
                               "fallback": {"type": "xyz", "url": "https://example.invalid/{z}/{x}/{y}.webp",
                                            "minZoom": 5, "maxZoom": 7, "scheme": "xyz", "tileSize": 512}}}
    before = json.dumps(metadata)
    source = effective_tile_source(metadata, "xyz")
    assert source == {**metadata["tileSource"]["fallback"], "legacy": False}
    source["type"] = "changed by caller"
    assert json.dumps(metadata) == before


def test_shared_resolver_keeps_legacy_contract_and_rejects_stale_selection():
    source = {"type": "pmtiles", "url": "https://example.invalid/current.pmtiles",
              "fallback": {"type": "xyz", "scheme": "tms", "minZoom": 5, "maxZoom": 8}}
    chosen = effective_tile_source({"tileSource": source}, "xyz", {
        "primaryUrl": "https://example.invalid/old.pmtiles", "fallback": False})
    assert chosen == {**source["fallback"], "legacy": False}
    legacy = effective_tile_source({"tmsEnabled": False, "baseTilePath": "https://example.invalid/tiles"}, "xyz")
    assert legacy["legacy"] is True
    assert legacy["urlTemplate"] == "https://example.invalid/tiles/{z}/{y}/{x}.webp"


@pytest.mark.parametrize("kind", ["parent", "absolute", "backslash", "colon", "dot"])
def test_cover_requires_portable_contained_path(mirror, tmp_path, kind):
    outside = tmp_path / "outside" / "cover.webp"
    outside.parent.mkdir()
    outside.write_bytes(b"inert fictional image")
    path = {"parent": "../outside/cover.webp", "absolute": outside.as_posix(),
            "backslash": "_assets\\images\\aa\\aaaa.webp", "colon": "C:/cover.webp",
            "dot": "_assets/images/aa/./aaaa.webp"}[kind]
    catalog = MirrorCatalog(mirror, tmp_path / "out", root=tmp_path)
    assert catalog._first_available_image([
        {"available": True, "path": path, "kind": "title-thumbnail"},
        {"available": True, "path": "_assets/images/aa/aaaa.webp"},
    ])[0] == "_assets/images/aa/aaaa.webp"


@pytest.mark.parametrize("redirected", ["parent", "leaf"])
def test_cover_rejects_reparse_ancestors_and_leaves(mirror, tmp_path, monkeypatch, redirected):
    catalog = MirrorCatalog(mirror, tmp_path / "out", root=tmp_path)
    target = mirror / "_assets" / "images" / "aa"
    if redirected == "leaf":
        target /= "aaaa.webp"
    original = Path.lstat

    def lstat(path, *args, **kwargs):
        info = original(path, *args, **kwargs)
        if path == target:
            return SimpleNamespace(st_mode=info.st_mode, st_file_attributes=0x400)
        return info

    monkeypatch.setattr(Path, "lstat", lstat)
    assert catalog._first_available_image([
        {"path": "_assets/images/aa/aaaa.webp", "available": True}]) is None


def test_cover_rejects_a_real_redirected_directory(mirror, tmp_path):
    outside = tmp_path / "outside"
    outside.mkdir()
    (outside / "cover.webp").write_bytes(b"inert fictional image")
    link = mirror / "_assets" / "redirected"
    if os.name == "nt":
        result = subprocess.run([
            "powershell", "-NoProfile", "-Command",
            "$null = New-Item -ItemType Junction -Path $env:CATALOG_LINK_PATH -Target $env:CATALOG_LINK_TARGET"],
            env={**os.environ, "CATALOG_LINK_PATH": str(link), "CATALOG_LINK_TARGET": str(outside)},
            capture_output=True, text=True)
        assert result.returncode == 0, result.stderr
    else:
        link.symlink_to(outside, target_is_directory=True)
    try:
        catalog = MirrorCatalog(mirror, tmp_path / "out", root=tmp_path)
        assert catalog._first_available_image([
            {"available": True, "path": "_assets/redirected/cover.webp"}]) is None
    finally:
        if os.name == "nt":
            link.rmdir()
        else:
            link.unlink()
    assert (outside / "cover.webp").read_bytes() == b"inert fictional image"
