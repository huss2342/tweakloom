import hashlib
import json
from pathlib import Path
import sys

import pytest

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))
try:
    import local_feed
    import owner_inventory
    import publish_owner
    from format import verify_catalog
    from local_feed import build_local
    from publish import create_key
finally:
    sys.path.pop(0)


def test_local_compression_reuses_repairs_and_replaces_archives(tmp_path):
    create_key(tmp_path / "signing.key")
    source = tmp_path / "metadata.json"
    source.write_text('{"name":"Station"}')
    package = {"id": "station-map", "game_id": "station", "title": "Station",
               "kind": "map", "steam_app_ids": ["42"], "files": {"map/metadata.json": source}}
    output = tmp_path / "local-feed"
    catalog = output / "catalog.json"

    def build():
        return build_local(tmp_path, "Fixture", [package], {"packages": 1})

    report = build()
    assert report == json.loads((tmp_path / "compression.json").read_bytes())
    first = catalog.read_bytes()
    row, = verify_catalog(first)["packages"]
    archive = output / row["path"]
    original = archive.read_bytes()
    assert report["total_bytes"] == len(first) + len(original)
    assert report["archive_bytes"] == {"map": len(original), "trainer": 0}
    assert report["archive_count"] == {"map": 1, "trainer": 0}
    assert report["expanded_bytes"] == row["expanded_bytes"]
    assert report["largest_archive_bytes"] == len(original)
    assert report["catalog_sha256"] == hashlib.sha256(first).hexdigest()
    modified = archive.stat().st_mtime_ns
    assert build()["changed"] == 0
    assert archive.stat().st_mtime_ns == modified
    archive.write_bytes(b"x" * len(original))
    assert build()["revision"] == 1
    assert archive.read_bytes() == original
    archive.unlink()
    assert build()["revision"] == 1
    assert archive.read_bytes() == original
    source.write_text("invalid")
    with pytest.raises(ValueError):
        build()
    assert catalog.read_bytes() == first
    source.write_text('{"name":"Platform"}')
    assert build()["revision"] == 2
    assert verify_catalog(catalog.read_bytes())["packages"][0]["version"] == 2
    assert archive.read_bytes() == original
    with pytest.raises(ValueError, match="empty"):
        build_local(tmp_path, "Fixture", [], {})


def test_local_total_excludes_old_versions_and_checks_sizes_before_commit(tmp_path, monkeypatch):
    create_key(tmp_path / "signing.key")
    source = tmp_path / "metadata.json"
    source.write_text('{"name":"Station"}')
    package = {"id": "station-map", "game_id": "station", "title": "Station",
               "kind": "map", "steam_app_ids": ["42"], "files": {"map/metadata.json": source}}
    feed = tmp_path / "local-feed"
    catalog = feed / "catalog.json"
    build_local(tmp_path, "Fixture", [package, {**package, "id": "platform-map"}], {})
    report = build_local(tmp_path, "Fixture", [package], {})
    previous = catalog.read_bytes()
    row, = verify_catalog(previous)["packages"]
    assert report["revision"] == 2 and report["changed"] == 0
    assert report["total_bytes"] == len(previous) + row["bytes"]
    assert len(list(feed.rglob("*.zip"))) == 2
    stage = local_feed._stage_local

    def truncate(*args):
        rows, changed, digests = stage(*args)
        (feed / rows[0]["path"]).write_bytes(b"short")
        return rows, changed, digests

    monkeypatch.setattr(local_feed, "_stage_local", truncate)
    source.write_text('{"name":"Next station"}')
    with pytest.raises(ValueError, match="Archive size"):
        build_local(tmp_path, "Fixture", [package], {})
    assert catalog.read_bytes() == previous
    assert json.loads((tmp_path / "compression.json").read_bytes()) == report


def test_local_command_uses_all_eligible_games_without_cloud_access(tmp_path, monkeypatch, capsys):
    settings = tmp_path / "private"
    settings.mkdir()
    create_key(settings / "signing.key")
    (settings / "publisher.json").write_text(json.dumps({
        "publisher": "Fixture", "bucket": "unused", "endpoint": "unused",
        "max_storage_bytes": "1", "steam_app_ids": ["66"],
    }))
    (tmp_path / "data/library/_meta").mkdir(parents=True)
    monkeypatch.setattr(publish_owner, "ROOT", tmp_path)
    monkeypatch.setattr(publish_owner, "SETTINGS", settings)
    monkeypatch.setattr(publish_owner, "open_r2", lambda *args: pytest.fail("Unexpected cloud access"))

    def collect(root, stage, *, steam_app_ids):
        assert root == tmp_path and steam_app_ids is None
        with pytest.raises(ValueError, match="already running"), publish_owner.source_lease(root):
            pytest.fail("The command did not hold the library lease")
        source = stage / "map.json"
        source.write_text('{"name":"Station"}')
        return [{"id": "station-map", "game_id": "station", "title": "Station",
                 "kind": "map", "steam_app_ids": ["42"], "files": {"map/metadata.json": source}}], {"packages": 1}

    monkeypatch.setattr(owner_inventory, "collect_inventory", collect)
    assert local_feed.main() == 0
    output = capsys.readouterr().out
    report = json.loads((settings / "compression.json").read_bytes())
    assert f"{report['total_bytes']:,} bytes" in output and "No uploads." in output
    with publish_owner.source_lease(tmp_path):
        assert verify_catalog((settings / "local-feed/catalog.json").read_bytes())["revision"] == 1
