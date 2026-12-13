"""Incremental catalog builds: reused library units give exactly the index a full
read gives, and any changed, added or vanished source file is read again."""
from contextlib import closing
import json
import os
from pathlib import Path
import sqlite3

import pytest

from trainerctl import mirror_catalog
from trainerctl.mirror_catalog import UNIT_CACHE_NAME, MirrorCatalog, MirrorError
from test_mirror_catalog import make_mirror, write_json

VOLATILE = {"generation_id", "generated_utc"}
UNITS = 6  # title:1, title:7, games:1, games:7 and two maps.


def contents(catalog):
    """Every row of every table in insertion order; meta without the per-build identity."""
    with closing(sqlite3.connect(catalog.db_path)) as db:
        tables = [row[0] for row in db.execute("SELECT name FROM sqlite_master WHERE type = 'table' ORDER BY name")]
        found = {table: db.execute(f'SELECT * FROM "{table}" ORDER BY rowid').fetchall() for table in tables}
    found["meta"] = [row for row in found["meta"] if row[0] not in VOLATILE]
    return found


def fresh(mirror, tmp_path, name):
    """A plain full read of the library as it is now, in its own workbench."""
    catalog = MirrorCatalog(mirror, out_dir=tmp_path / name / "out", root=tmp_path / name)
    catalog.build(maps_mode="deep")
    return contents(catalog)


@pytest.fixture
def mirror(tmp_path):
    return make_mirror(tmp_path)


@pytest.fixture
def catalog(mirror, tmp_path):
    return MirrorCatalog(mirror, out_dir=tmp_path / "work/out", root=tmp_path / "work")


def build(catalog, *, key="code-v1", reuse=True, trust=False, maps_mode="deep"):
    catalog.build(maps_mode=maps_mode, units_key=key, reuse_units=reuse, trust_library=trust)
    units = catalog.last_units
    return units.reused, units.derived


def test_recording_units_changes_nothing_and_an_unchanged_library_is_not_read_again(catalog, mirror, tmp_path):
    expected = fresh(mirror, tmp_path, "plain")
    assert build(catalog, reuse=False) == (0, UNITS)
    assert (catalog.out_dir / UNIT_CACHE_NAME).is_file()
    assert contents(catalog) == expected
    assert build(catalog) == (UNITS, 0)
    assert contents(catalog) == expected


def test_one_read_thread_and_many_build_the_same_index(mirror, tmp_path, monkeypatch):
    monkeypatch.setenv(mirror_catalog.READ_THREADS_ENV, "1")
    one = fresh(mirror, tmp_path, "one")
    monkeypatch.setenv(mirror_catalog.READ_THREADS_ENV, "8")
    assert fresh(mirror, tmp_path, "many") == one
    monkeypatch.setenv(mirror_catalog.READ_THREADS_ENV, "many")
    assert mirror_catalog.read_threads() == 1


def edit_trainer(mirror):
    path = mirror / "games/1/1/trainer.json"
    document = json.loads(path.read_text(encoding="utf-8"))
    document["blueprint"]["cheats"][0]["name"] = "Unlimited Stamina and Health"
    write_json(path, document)


def edit_same_size(mirror):
    """Same bytes count, other content, later time."""
    path = mirror / "games/1/30946/game.json"
    text = path.read_text(encoding="utf-8").replace('"epic"', '"xbox"')
    info = path.stat()
    path.write_text(text, encoding="utf-8")
    os.utime(path, ns=(info.st_atime_ns, info.st_mtime_ns + 1_000_000_000))


def drop_cover(mirror):
    (mirror / "_assets/images/aa/aaaa.webp").unlink()


def add_variant(mirror):
    write_json(mirror / "games/7/71/game.json", {"id": "71", "titleId": "7", "platformId": "gog", "trainer": {}})


def add_binaries(mirror):
    (mirror / "games/1/30946/binaries").mkdir()
    write_json(mirror / "games/1/30946/trainer.json", {"id": "9", "gameId": "30946", "blueprint": {"cheats": []}})


def empty_binaries(mirror):
    (mirror / "games/1/1/binaries/trainer.dll").unlink()


def edit_map(mirror):
    path = mirror / "maps/1/696/content.json"
    document = json.loads(path.read_text(encoding="utf-8"))
    document["mapData"]["geojson"]["features"].append({"type": "Feature"})
    write_json(path, document)


def add_thumbnail(mirror):
    (mirror / "maps/1/696/thumbnail.webp").write_bytes(b"webp")


def add_selection(mirror):
    write_json(mirror / "maps/1/696/tiles/source-selection.json", {"selected": "pmtiles"})


def drop_title_images(mirror):
    (mirror / "titles/1/images.json").unlink()


@pytest.mark.parametrize("change,rereads", [
    (edit_trainer, 1), (edit_same_size, 1), (drop_cover, 1), (add_variant, 1), (add_binaries, 1),
    (empty_binaries, 1), (edit_map, 1), (add_thumbnail, 1), (add_selection, 1), (drop_title_images, 1),
])
def test_a_changed_source_is_read_again_and_matches_a_full_read(catalog, mirror, tmp_path, change, rereads):
    build(catalog, reuse=False)
    before = contents(catalog)
    change(mirror)
    assert build(catalog) == (UNITS - rereads, rereads)
    after = contents(catalog)
    assert after == fresh(mirror, tmp_path, "plain")
    assert after != before or change in (add_selection,), "the change reached the index"


def test_a_catalog_record_change_rebuilds_that_map_from_its_files(catalog, mirror, tmp_path):
    build(catalog, reuse=False)
    index = mirror / "_meta/maps_index.json"
    records = json.loads(index.read_text(encoding="utf-8"))
    records[0]["name"] = "Kaifeng (renamed)"
    write_json(index, records)
    assert build(catalog) == (UNITS - 1, 1)
    assert contents(catalog) == fresh(mirror, tmp_path, "plain")


def test_trust_reuses_the_published_build_unchecked_and_only_that_build(catalog, mirror, tmp_path):
    build(catalog, reuse=False)
    published = contents(catalog)
    edit_trainer(mirror)  # Trust is the caller's proof that this cannot have happened.
    assert build(catalog, trust=True) == (UNITS, 0)
    assert catalog.last_units.trust
    assert contents(catalog) == published
    # A build without units publishes a new generation; the recorded units are no longer its.
    catalog.build(maps_mode="deep")
    assert build(catalog, trust=True) == (UNITS - 1, 1)
    assert not catalog.last_units.trust
    assert contents(catalog) == fresh(mirror, tmp_path, "plain")


def test_another_key_or_build_option_reuses_nothing(catalog):
    build(catalog, reuse=False)
    assert build(catalog, key="code-v2") == (0, UNITS)
    assert build(catalog, key="code-v2") == (UNITS, 0)
    assert build(catalog, key="code-v2", maps_mode="summary")[0] == 0


def test_an_unreadable_unit_record_is_ignored(catalog, mirror, tmp_path):
    build(catalog, reuse=False)
    (catalog.out_dir / UNIT_CACHE_NAME).write_bytes(b"not a database")
    assert build(catalog) == (0, UNITS)
    with closing(sqlite3.connect(catalog.out_dir / UNIT_CACHE_NAME)) as db:
        db.execute("UPDATE units SET fingerprint = 'not json' WHERE key = 'games:1'")
        db.execute("UPDATE units SET output = 'not json' WHERE key = 'title:1'")
        db.commit()
    assert build(catalog) == (UNITS - 2, 2)
    assert contents(catalog) == fresh(mirror, tmp_path, "plain")


def test_recorded_sources_never_leave_the_library(catalog, mirror):
    build(catalog, reuse=False)
    with closing(sqlite3.connect(catalog.out_dir / UNIT_CACHE_NAME)) as db:
        fingerprint = json.loads(db.execute("SELECT fingerprint FROM units WHERE key = 'games:1'").fetchone()[0])
        assert set(fingerprint["sources"]) >= {"games/1/", "games/1/1/trainer.json", "games/1/1/binaries"}
        fingerprint["sources"] = {"../outside.json": ["missing"]}
        db.execute("UPDATE units SET fingerprint = ? WHERE key = 'games:1'", (json.dumps(fingerprint),))
        db.commit()
    assert build(catalog) == (UNITS - 1, 1)


def test_a_linked_source_is_never_vouched_for(catalog, mirror, tmp_path):
    build(catalog, reuse=False)
    target = tmp_path / "elsewhere.json"
    target.write_text("{}", encoding="utf-8")
    images = mirror / "titles/7/images.json"
    images.unlink()
    try:
        os.symlink(target, images)
    except OSError:
        pytest.skip("symlinks are unavailable")
    assert catalog._path_state(images) is None
    reused, derived = build(catalog)
    assert derived == 1 and reused == UNITS - 1
    with closing(sqlite3.connect(catalog.out_dir / UNIT_CACHE_NAME)) as db:
        assert db.execute("SELECT fingerprint FROM units WHERE key = 'title:7'").fetchone()[0] is None
    assert build(catalog) == (UNITS - 1, 1), "a unit without a fingerprint is read every time"


def test_reuse_needs_a_key_and_trust_needs_reuse(catalog):
    with pytest.raises(MirrorError):
        catalog.build(maps_mode="deep", reuse_units=True)
    with pytest.raises(MirrorError):
        catalog.build(maps_mode="deep", units_key="k", trust_library=True)
