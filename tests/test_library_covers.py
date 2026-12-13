"""Generated catalog pages prefer locally saved Steam covers and carry Steam app IDs."""
from __future__ import annotations

import json
import os
from pathlib import Path

import pytest

from trainerctl.library_covers import (COVER_LEASE, COVER_LEASE_MAX_BYTES, SYNC_GUARD_MAX_BYTES,
                                       acquire_lease, lease_held, steam_app_ids,
                                       steam_app_ids_by_source, tile_covers, validate_index)
from trainerctl.mirror_browser import render_browser
from trainerctl.mirror_catalog import MirrorCatalog
from test_mirror_browser import data_payload
from test_mirror_catalog import make_mirror, write_json

HEADER = b"\xff\xd8\xff\xe0fictional-header"
CAPSULE = b"\xff\xd8\xff\xe0fictional-capsule-art"
ORIGINAL_ART = "_assets/images/aa/aaaa.webp"


def add_steam_games(mirror: Path) -> None:
    raw_path = mirror / "_meta" / "catalog_raw.json"
    raw = json.loads(raw_path.read_text(encoding="utf-8"))
    raw["games"] = {
        # Catalog order lists the Epic variant first; the Steam store entry still wins.
        "30946": {"id": "30946", "titleId": "1", "platformId": "epic",
                  "correlationIds": ["epic:fictional", "steam:777"]},
        "1": {"id": "1", "titleId": "1", "platformId": "steam",
              "correlationIds": ["steam:346110", "steam:346110", "steam:not-a-number"]},
        "70": {"id": "70", "titleId": "7", "platformId": "steam", "correlationIds": []},
    }
    raw_path.write_text(json.dumps(raw), encoding="utf-8")


@pytest.fixture
def catalog(tmp_path: Path) -> MirrorCatalog:
    mirror = make_mirror(tmp_path)
    add_steam_games(mirror)
    built = MirrorCatalog(mirror, out_dir=tmp_path / "out", root=tmp_path)
    built.build()
    return built


def save_cover(mirror: Path, stable_id: str, name: str, data: bytes) -> None:
    path = mirror / "covers" / stable_id / name
    path.parent.mkdir(parents=True, exist_ok=True)
    path.write_bytes(data)


def write_index(mirror: Path, titles: dict, **overrides) -> None:
    write_json(mirror / "covers" / "index.json",
               {"version": 1, "source": "steam-store-cdn", "titles": titles, **overrides})


def entry(source_title_id: str = "1", **files: bytes) -> dict:
    return {"source_title_id": source_title_id, "appid": "346110",
            "files": {name.replace("_jpg", ".jpg"): {"bytes": len(data), "sha256": "x"}
                      for name, data in files.items()},
            "missing": []}


def title_art(catalog: MirrorCatalog) -> dict:
    payload = data_payload(render_browser(catalog, installed_games=[]))
    return {row[0]: row[2] for row in payload["titles"]}


def test_without_local_covers_the_mirrored_art_is_kept(catalog):
    assert title_art(catalog)["ark-survival-evolved"] == ORIGINAL_ART


def test_saved_header_is_preferred_for_tiles_and_hero(catalog):
    mirror = catalog.mirror_root
    save_cover(mirror, "ark-survival-evolved", "header.jpg", HEADER)
    save_cover(mirror, "ark-survival-evolved", "capsule_616x353.jpg", CAPSULE)
    write_index(mirror, {"ark-survival-evolved": entry(header_jpg=HEADER, capsule_616x353_jpg=CAPSULE)})
    art = title_art(catalog)
    assert art["ark-survival-evolved"] == "covers/ark-survival-evolved/header.jpg"
    assert art["demo-game"] is None, "titles without covers keep their previous value"


def test_capsule_is_used_when_the_store_has_no_header(catalog):
    mirror = catalog.mirror_root
    save_cover(mirror, "ark-survival-evolved", "capsule_616x353.jpg", CAPSULE)
    write_index(mirror, {"ark-survival-evolved": entry(capsule_616x353_jpg=CAPSULE)})
    assert title_art(catalog)["ark-survival-evolved"] == "covers/ark-survival-evolved/capsule_616x353.jpg"


@pytest.mark.parametrize("damage", ["missing-file", "size-mismatch", "other-title", "bad-index",
                                    "wrong-source", "portrait-only"])
def test_untrusted_or_incomplete_covers_fall_back_to_mirrored_art(catalog, damage):
    mirror = catalog.mirror_root
    record = entry(header_jpg=HEADER)
    if damage != "missing-file":
        save_cover(mirror, "ark-survival-evolved", "header.jpg",
                   HEADER + b"!" if damage == "size-mismatch" else HEADER)
    if damage == "other-title":
        record = entry("7", header_jpg=HEADER)  # A stale alias must not borrow art.
    if damage == "portrait-only":
        save_cover(mirror, "ark-survival-evolved", "library_600x900.jpg", HEADER)
        record = entry(library_600x900_jpg=HEADER)
    if damage == "bad-index":
        write_index(mirror, {"ark-survival-evolved": record}, version=2)
    elif damage == "wrong-source":
        write_index(mirror, {"ark-survival-evolved": record}, source="elsewhere")
    else:
        write_index(mirror, {"ark-survival-evolved": record})
    assert title_art(catalog)["ark-survival-evolved"] == ORIGINAL_ART


def test_unparseable_index_falls_back(catalog):
    path = catalog.mirror_root / "covers" / "index.json"
    path.parent.mkdir(parents=True)
    path.write_text("{not json", encoding="utf-8")
    assert title_art(catalog)["ark-survival-evolved"] == ORIGINAL_ART


def test_steam_app_ids_are_emitted_per_stable_id(catalog):
    payload = data_payload(render_browser(catalog, installed_games=[]))
    assert payload["steam_app_ids"] == {"ark-survival-evolved": ["346110", "777"]}


def test_steam_app_ids_are_empty_without_raw_games(tmp_path):
    built = MirrorCatalog(make_mirror(tmp_path), out_dir=tmp_path / "out", root=tmp_path)
    built.build()
    assert data_payload(render_browser(built, installed_games=[]))["steam_app_ids"] == {}


def test_steam_app_ids_respect_the_title_cap(catalog):
    payload = data_payload(render_browser(catalog, installed_games=[], limit=1))
    assert set(payload["steam_app_ids"]) <= {row[0] for row in payload["titles"]}


def test_helpers_reject_malformed_inputs(tmp_path):
    assert steam_app_ids_by_source(None) == {}
    assert steam_app_ids_by_source({"titles": [], "games": {}}) == {}
    assert steam_app_ids_by_source({"titles": {"1": {"gameIds": [True, None, "9"]}},
                                    "games": {"9": {"correlationIds": ["steam:0", "steam:12"]}}}) == {"1": ["12"]}
    assert steam_app_ids(tmp_path / "absent", {"a": "1"}) == {}
    assert tile_covers(tmp_path / "absent", {"a": "1"}) == {}
    with pytest.raises(ValueError):
        validate_index({"version": True, "source": "steam-store-cdn", "titles": {}})


def test_os_lease_excludes_a_second_holder_and_ends_with_its_holder(tmp_path):
    marker = tmp_path / "covers" / COVER_LEASE
    marker.parent.mkdir()
    first = acquire_lease(marker, create=True, max_bytes=COVER_LEASE_MAX_BYTES)
    assert first is not None and marker.is_file()
    assert acquire_lease(marker, create=True, max_bytes=COVER_LEASE_MAX_BYTES) is None
    assert lease_held(marker, max_bytes=COVER_LEASE_MAX_BYTES)
    first.release()
    first.release()  # Idempotent.
    assert not lease_held(marker, max_bytes=COVER_LEASE_MAX_BYTES)
    assert marker.is_file(), "markers are inert and never deleted"


def test_stale_marker_from_a_crashed_run_never_blocks(tmp_path):
    marker = tmp_path / COVER_LEASE
    marker.write_text("4242 2026-01-01T00:00:00Z\n", encoding="utf-8")  # Earlier file-existence lock.
    with acquire_lease(marker, create=True, max_bytes=COVER_LEASE_MAX_BYTES) as lease:
        assert lease is not None
    assert marker.read_text(encoding="utf-8") == "4242 2026-01-01T00:00:00Z\n"


def test_probe_never_creates_or_writes_another_tools_marker(tmp_path):
    guard = tmp_path / "_meta" / "library-sync.guard"
    guard.parent.mkdir()
    assert not lease_held(guard, max_bytes=SYNC_GUARD_MAX_BYTES)
    assert not guard.exists()
    with pytest.raises(FileNotFoundError):
        acquire_lease(guard, create=False, max_bytes=SYNC_GUARD_MAX_BYTES)
    guard.write_bytes(b"\0")
    before = guard.stat()
    with acquire_lease(guard, create=False, max_bytes=SYNC_GUARD_MAX_BYTES) as lease:
        assert lease is not None
    after = guard.stat()
    assert guard.read_bytes() == b"\0" and after.st_mtime_ns == before.st_mtime_ns


@pytest.mark.parametrize("problem", ["directory", "oversize", "hardlink"])
def test_lease_markers_must_be_small_plain_files(tmp_path, problem):
    marker = tmp_path / COVER_LEASE
    if problem == "directory":
        marker.mkdir()
    elif problem == "oversize":
        marker.write_bytes(b"x" * (COVER_LEASE_MAX_BYTES + 1))
    else:
        (tmp_path / "other").write_bytes(b"x")
        os.link(tmp_path / "other", marker)
    with pytest.raises(ValueError):
        acquire_lease(marker, create=True, max_bytes=COVER_LEASE_MAX_BYTES)


def test_title_art_lists_only_saved_hero_and_logo_files(tmp_path):
    from trainerctl.library_covers import title_art
    mirror = tmp_path / "library"
    logo = b"\x89PNG\r\n\x1a\nfictional-logo"
    save_cover(mirror, "alpha", "library_hero.jpg", HEADER)
    save_cover(mirror, "alpha", "logo.png", logo)
    save_cover(mirror, "beta", "logo.png", logo)
    save_cover(mirror, "gamma", "library_hero.jpg", HEADER)
    save_cover(mirror, "delta", "header.jpg", HEADER)

    def art(source_title_id, **sizes):
        return {"source_title_id": source_title_id, "appid": "346110",
                "files": {name: {"bytes": size, "sha256": "x"} for name, size in sizes.items()}}

    write_index(mirror, {
        "alpha": art("1", **{"library_hero.jpg": len(HEADER), "logo.png": len(logo) + 1}),  # logo changed size
        "beta": art("2", **{"logo.png": len(logo)}),                                       # Steam has no hero
        "gamma": art("9", **{"library_hero.jpg": len(HEADER)}),                            # stale alias
        "delta": art("4", **{"header.jpg": len(HEADER)}),                                  # not installed
    })
    assert title_art(mirror, {"alpha": "1", "beta": "2", "gamma": "3", "delta": "4"}) == {
        "alpha": {"hero": "covers/alpha/library_hero.jpg"},
        "beta": {"logo": "covers/beta/logo.png"},
    }
    assert title_art(tmp_path / "nowhere", {"alpha": "1"}) == {}
