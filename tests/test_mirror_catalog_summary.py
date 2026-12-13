"""Tests for the read-only dashboard surface of the generated catalog."""
from __future__ import annotations

import os
import sqlite3
from pathlib import Path

import pytest

from test_mirror_catalog import make_mirror
from trainerctl.mirror_catalog import (
    BROWSER_NAME,
    CATALOG_SCHEMA_VERSION,
    INDEX_NAME,
    MirrorCatalog,
)

PRESENT_KEYS = {
    "exists", "index_path", "browser_path", "mirror_root", "generated_utc", "age_hours",
    "mirror_changed_since_index", "schema_version", "maps_mode", "counts", "gaps", "top",
}
COUNT_KEYS = {
    "titles", "title_variants", "trainers", "cheats", "maps", "assets", "assets_available",
}

def build(tmp_path: Path, **kwargs):
    mirror = make_mirror(tmp_path)
    catalog = MirrorCatalog(mirror, out_dir=tmp_path / "out", root=tmp_path)
    return mirror, catalog, catalog.build(**kwargs)


def snapshot(*paths: Path) -> dict:
    return {path: (path.stat().st_size, path.stat().st_mtime_ns) for path in paths if path.is_file()}


# ------------------------------------------------------------------- no index


def test_summary_without_an_index_reports_rather_than_raising(tmp_path: Path):
    mirror = make_mirror(tmp_path)
    catalog = MirrorCatalog(mirror, out_dir=tmp_path / "out", root=tmp_path)
    summary = catalog.summary()
    assert set(summary) == {"exists", "index_path", "catalog_dir", "commands"}
    assert summary["exists"] is False
    assert summary["index_path"] == f"out/{INDEX_NAME}"
    assert summary["catalog_dir"] == "out"
    assert summary["commands"]["build"] == "trainerctl mirror-index build"
    assert summary["commands"]["browse"] == "trainerctl mirror-index browse"


def test_summary_of_a_missing_index_creates_nothing(tmp_path: Path):
    mirror = make_mirror(tmp_path)
    catalog = MirrorCatalog(mirror, out_dir=tmp_path / "out", root=tmp_path)
    catalog.summary(top=3)
    assert not (tmp_path / "out").exists()


# -------------------------------------------------------------------- present


def test_summary_counts_match_the_build(tmp_path: Path):
    _, catalog, manifest = build(tmp_path)
    summary = catalog.summary()
    assert set(summary) == PRESENT_KEYS
    assert summary["exists"] is True
    assert set(summary["counts"]) == COUNT_KEYS
    for key in COUNT_KEYS:
        assert summary["counts"][key] == manifest["counts"][key]
    assert summary["counts"]["titles"] == 2
    assert summary["counts"]["cheats"] == 2
    assert summary["schema_version"] == CATALOG_SCHEMA_VERSION
    assert summary["maps_mode"] == "summary"
    assert summary["mirror_changed_since_index"] is False
    assert isinstance(summary["age_hours"], float) and summary["age_hours"] >= 0.0
    assert summary["generated_utc"].endswith("Z")


def test_summary_paths_are_portable(tmp_path: Path):
    _, catalog, _ = build(tmp_path)
    summary = catalog.summary()
    assert summary["index_path"] == f"out/{INDEX_NAME}"
    assert summary["browser_path"] == f"out/{BROWSER_NAME}"
    assert summary["mirror_root"] == "research_mirror"
    for key in ("index_path", "browser_path", "mirror_root"):
        assert "\\" not in summary[key]
        assert ":" not in summary[key]


def test_summary_outside_the_workbench_falls_back_to_absolute_posix(tmp_path: Path):
    mirror = make_mirror(tmp_path)
    root = tmp_path / "workbench"
    root.mkdir()
    catalog = MirrorCatalog(mirror, out_dir=root / "out", root=root)
    catalog.build()
    summary = catalog.summary()
    assert summary["mirror_root"] == mirror.resolve().as_posix()
    assert summary["index_path"] == "out/index.sqlite3"


def test_summary_gaps_omit_zero_values(tmp_path: Path):
    _, catalog, manifest = build(tmp_path)
    gaps = catalog.summary()["gaps"]
    assert gaps == {key: value for key, value in manifest["counts"]["gaps"].items() if value}
    assert 0 not in gaps.values()


def test_summary_top_is_ordered_by_mod_count(tmp_path: Path):
    _, catalog, _ = build(tmp_path)
    top = catalog.summary(top=2)["top"]
    assert [row["stable_id"] for row in top] == ["ark-survival-evolved", "demo-game"]
    assert top[0] == {"stable_id": "ark-survival-evolved", "name": "ARK: Survival Evolved",
                      "mods": 2, "maps": 1}
    assert set(top[1]) == {"stable_id", "name", "mods", "maps"}


def test_summary_flags_a_mirror_touched_after_the_index(tmp_path: Path):
    mirror, catalog, _ = build(tmp_path)
    assert catalog.summary()["mirror_changed_since_index"] is False
    target = mirror / "_meta" / "maps_index.json"
    stamp = target.stat().st_mtime + 3600
    os.utime(target, (stamp, stamp))
    assert catalog.summary()["mirror_changed_since_index"] is True


# ------------------------------------------------------------------ read only


def test_summary_and_titles_for_leave_index_and_mirror_untouched(tmp_path: Path):
    mirror, catalog, _ = build(tmp_path)
    index = catalog.db_path
    mirror_files = sorted(path for path in mirror.rglob("*") if path.is_file())
    before_mirror = snapshot(*mirror_files)
    out_dir = catalog.out_dir
    before_paths = set(out_dir.iterdir())
    before_output = snapshot(*before_paths)

    for _ in range(2):
        catalog.summary(top=4)
        catalog.titles_for(["ark-survival-evolved", "demo-game"])

    assert set(out_dir.iterdir()) == before_paths
    assert snapshot(*before_paths) == before_output
    assert snapshot(*mirror_files) == before_mirror
    sidecars = [path.name for suffix in ("-wal", "-shm", "-journal")
                for path in [Path(str(index) + suffix)] if path.exists()]
    assert sidecars == []


def test_the_read_only_connection_cannot_write(tmp_path: Path):
    _, catalog, _ = build(tmp_path)
    connection = catalog._connect_readonly()
    try:
        with pytest.raises(sqlite3.OperationalError):
            connection.execute("DELETE FROM titles")
    finally:
        connection.close()
