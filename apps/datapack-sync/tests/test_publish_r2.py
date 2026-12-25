from io import BytesIO
from pathlib import Path
import sys

import pytest
from cryptography.hazmat.primitives.asymmetric.ed25519 import Ed25519PrivateKey

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))
try:
    import publish_r2
    from format import verify_catalog
    from publish_r2 import publish_inventory
finally:
    sys.path.pop(0)


class RemoteError(Exception):
    def __init__(self, code):
        self.response = {"Error": {"Code": code}}


class Bucket:
    def __init__(self):
        self.objects = {}
        self.puts = []
        self.lose_reply_for = None
        self.reject_catalog = False

    def put_object(self, *, Bucket, Key, Body, ContentLength, **options):
        current = self.objects.get(Key)
        catalog = Key in ("catalog.json", "library.torrent")
        expected = {"catalog.json": "application/json", "library.torrent": "application/x-bittorrent"}
        assert options["ContentType"] == expected.get(Key, "application/zip")
        assert ("no-cache" if catalog else "immutable") in options["CacheControl"]
        self.puts.append((Key, options))
        if (options.get("IfNoneMatch") == "*" and current is not None
                or "IfMatch" in options and (current is None or options["IfMatch"] != current[1])
                or catalog and self.reject_catalog):
            raise RemoteError("PreconditionFailed")
        value = Body if isinstance(Body, bytes) else Body.read()
        assert len(value) == ContentLength
        self.objects[Key] = (value, f'"generation-{len(self.puts)}"')
        if self.lose_reply_for == ("catalog" if catalog else "package"):
            self.lose_reply_for = None
            raise OSError("lost response")

    def get_object(self, *, Bucket, Key):
        if Key not in self.objects:
            raise RemoteError("NoSuchKey")
        raw, etag = self.objects[Key]
        return {"Body": BytesIO(raw), "ContentLength": len(raw), "ETag": etag}

    def get_paginator(self, operation):
        assert operation == "list_objects_v2"
        return self

    def paginate(self, *, Bucket):
        yield {"Contents": [{"Key": key, "Size": len(value)} for key, (value, _) in self.objects.items()]}

    def catalog(self):
        return verify_catalog(self.objects["catalog.json"][0])


def test_torrent_metadata_promotion_never_uploads_archives_or_overwrites_catalog(tmp_path):
    from test_torrent_feed import fixture
    from seed_export import publish_metadata

    client = Bucket()
    client.objects["catalog.json"] = (b"retained", '"old"')
    torrent = fixture(tmp_path)
    with pytest.raises(ValueError, match="storage"):
        publish_metadata(client, "fixture", torrent, len(torrent))
    publish_metadata(client, "fixture", torrent, len(torrent) + 8)
    publish_metadata(client, "fixture", torrent, len(torrent) + 8)
    assert [put[0] for put in client.puts] == ["library.torrent"]
    assert client.objects["catalog.json"] == (b"retained", '"old"')
    with pytest.raises(ValueError, match="foreign"):
        publish_metadata(client, "fixture", fixture(tmp_path / "second"), None)


@pytest.fixture
def feed(tmp_path):
    client = Bucket()
    key = Ed25519PrivateKey.generate()
    source = tmp_path / "source"
    source.mkdir()
    stage = tmp_path / "stage"
    stage.mkdir()

    def package(suffix, *, name=None):
        title = name or suffix.title()
        metadata = source / f"{suffix}.json"
        metadata.write_text(f'{{"name":"{title}"}}', encoding="utf-8")
        return {"id": f"{suffix}-map", "game_id": suffix, "title": title, "steam_app_ids": ["42"],
                "kind": "map", "files": {"map/metadata.json": metadata}}

    def publish(*packages, **opts):
        return publish_inventory(client, "fixture", "Fixture Publisher", list(packages), key,
                                 stage_parent=stage, **opts)

    return client, package, publish, stage


def test_keeps_unchanged_archives_and_uploads_catalog_last(feed, monkeypatch):
    client, package, publish, _ = feed
    quarry, grove = package("quarry"), package("grove")
    first = publish(quarry, grove)
    assert first["published"] and first["changed"] == ["grove-map", "quarry-map"]
    initial = {row["id"]: row for row in client.catalog()["packages"]}
    assert [key for key, _ in client.puts] == [initial["grove-map"]["path"], initial["quarry-map"]["path"], "catalog.json"]
    assert all(options["IfNoneMatch"] == "*" for _, options in client.puts)
    prior_etag = client.objects["catalog.json"][1]
    client.puts.clear()

    def unexpected_archive(*args, **kwargs):
        pytest.fail("An unchanged package must reuse its cached archive.")

    with monkeypatch.context() as context:
        context.setattr(publish_r2, "write_package", unexpected_archive)
        assert not publish(grove, quarry)["published"]
    assert not client.puts

    updated = package("quarry", name="Second Quarry")
    assert publish(updated, grove, dry_run=True)["changed"] == ["quarry-map"]
    assert not client.puts
    result = publish(updated, grove)
    current = {row["id"]: row for row in client.catalog()["packages"]}
    assert result["revision"] > first["revision"]
    assert current["grove-map"] == initial["grove-map"]
    assert current["quarry-map"]["version"] > initial["quarry-map"]["version"]
    assert [key for key, _ in client.puts] == [current["quarry-map"]["path"], "catalog.json"]
    assert client.puts[-1][1]["IfMatch"] == prior_etag


def test_rebuilds_unchanged_identity_without_a_local_receipt(feed):
    client, package, publish, stage = feed
    quarry = package("quarry")
    publish(quarry)
    client.puts.clear()
    for receipt in stage.glob("*.json"):
        receipt.unlink()
    assert not publish(quarry)["published"]
    assert not client.puts


def test_optional_pack_label_is_signed_and_changes_without_renaming_the_game(feed):
    client, package, publish, _ = feed
    quarry = package("quarry")
    first = publish({**quarry, "name": "Upper quarry"})
    row, = client.catalog()["packages"]
    assert (row["title"], row["name"]) == ("Quarry", "Upper quarry")
    assert not publish({**quarry, "name": "Upper quarry"})["published"]
    assert publish(quarry)["revision"] > first["revision"]
    unnamed, = client.catalog()["packages"]
    assert unnamed["title"] == "Quarry" and "name" not in unnamed


def test_uncapped_dry_run_reports_storage_before_and_after_publish(feed):
    client, package, publish, _ = feed
    packs = [package("quarry"), package("grove")]
    estimate = publish(*packs, dry_run=True)["projected_bucket_bytes"]
    assert not client.puts
    assert publish(*packs)["published"]
    assert estimate == sum(len(value) for value, _ in client.objects.values())
    client.puts.clear()
    assert publish(*packs, dry_run=True)["projected_bucket_bytes"] == estimate
    assert not client.puts


def test_storage_limit_accounts_for_retained_archives_and_stops_before_upload(feed):
    client, package, publish, _ = feed
    publish(package("quarry"))
    client.puts.clear()
    updated = package("quarry", name="Second Quarry")
    review = publish(updated, dry_run=True, storage_limit=1)
    projected = review["projected_bucket_bytes"]
    assert projected > review["download_bytes"] + sum(len(value) for key, (value, _) in client.objects.items()
                                                        if key != "catalog.json")
    with pytest.raises(ValueError, match="above the configured limit"):
        publish(updated, storage_limit=projected - 1)
    assert not client.puts
    assert publish(updated, storage_limit=projected)["published"]


def test_withdrawal_and_reappearance_preserve_archive_and_increment_version(feed):
    client, package, publish, _ = feed
    quarry, grove = package("quarry"), package("grove")
    publish(quarry, grove)
    original = next(row for row in client.catalog()["packages"] if row["id"] == "quarry-map")
    client.puts.clear()
    with pytest.raises(ValueError, match="empty"):
        publish()
    with pytest.raises(ValueError, match="withdraw"):
        publish(grove)
    assert publish(grove, dry_run=True)["withdrawn"] == ["quarry-map"]
    assert not client.puts
    assert publish(grove, allow_withdrawals=True)["withdrawn"] == ["quarry-map"]
    assert original["path"] in client.objects
    assert publish(quarry, grove)["changed"] == ["quarry-map"]
    current = next(row for row in client.catalog()["packages"] if row["id"] == "quarry-map")
    assert current["version"] > original["version"]


def test_recovers_committed_puts_with_lost_replies(feed):
    client, package, publish, _ = feed
    client.lose_reply_for = "package"
    assert publish(package("quarry"))["published"]
    client.lose_reply_for = "catalog"
    assert publish(package("quarry", name="Updated Quarry"))["published"]


def test_never_overwrites_rejected_catalog_and_reuses_verified_orphans(feed):
    client, package, publish, _ = feed
    quarry = package("quarry")
    publish(quarry)
    original = client.catalog()
    client.reject_catalog = True
    changed = package("quarry", name="Updated Quarry")
    with pytest.raises(ValueError, match="catalog"):
        publish(changed)
    assert client.catalog() == original
    key, _ = client.puts[-2]
    raw, etag = client.objects[key]
    client.objects[key] = (b"corrupted orphan", etag)
    client.reject_catalog = False
    with pytest.raises(ValueError, match="archive"):
        publish(changed)
    assert client.catalog() == original
    client.objects[key] = (raw, etag)
    assert publish(changed)["published"]


def test_refuses_an_unexpected_signing_identity_before_writing(feed):
    client, package, publish, stage = feed
    quarry = package("quarry")
    publish(quarry)
    client.puts.clear()
    with pytest.raises(ValueError, match="signing key"):
        publish_inventory(client, "fixture", "Fixture Publisher", [quarry], Ed25519PrivateKey.generate(),
                          stage_parent=stage)
    assert not client.puts


def test_tracks_metadata_only_updates_and_refuses_missing_configured_sources(feed):
    client, package, publish, _ = feed
    quarry, grove = package("quarry"), package("grove")
    initial = publish(quarry, grove)
    renamed = {**quarry, "title": "Quarry Renamed"}
    result = publish(renamed, grove)
    assert result["changed"] == ["quarry-map"] and result["revision"] > initial["revision"]
    current = client.catalog()

    missing = {**grove, "files": {"map/metadata.json": grove["files"]["map/metadata.json"].with_name("missing.json")}}
    client.puts.clear()
    with pytest.raises(OSError):
        publish(renamed, missing)
    assert not client.puts and client.catalog() == current


def test_remembered_catalog_cannot_be_replayed_or_recreated_as_revision_one(feed):
    client, package, publish, _ = feed
    publish(package("quarry"))
    original = client.objects["catalog.json"]
    updated = package("quarry", name="Updated Quarry")
    publish(updated)
    client.puts.clear()

    client.objects["catalog.json"] = original
    with pytest.raises(ValueError, match="older"):
        publish(updated)
    del client.objects["catalog.json"]
    with pytest.raises(ValueError, match="missing"):
        publish(updated)
    assert not client.puts
