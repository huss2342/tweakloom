"""Fictional signed feeds and bounded ZIP inventories."""
from __future__ import annotations

import base64
import hashlib
import importlib.util
import json
import os
import stat
import sys
from pathlib import Path
from unittest.mock import patch
from zipfile import ZIP_DEFLATED, ZipFile, ZipInfo

import pytest
from cryptography.hazmat.primitives.asymmetric.ed25519 import Ed25519PrivateKey
from cryptography.hazmat.primitives.serialization import Encoding, PublicFormat
from pmtiles.tile import TileType

from test_mirror_map_tiles import archive_fixture as pmtiles_fixture

COMPANION = Path(__file__).resolve().parents[1] / "apps" / "datapack-sync"


def load_module(name, filename):
    spec = importlib.util.spec_from_file_location(name, COMPANION / filename)
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    return module


pack_format = load_module("test_datapack_format", "format.py")
with patch.dict(sys.modules, {"format": pack_format}):
    sys.modules["package_writer"] = load_module("test_package_writer", "package_writer.py")
    publish = load_module("test_datapack_publish", "publish.py")


@pytest.fixture
def signing_key():
    return Ed25519PrivateKey.from_private_bytes(bytes(range(32)))


def metadata(kind="map"):
    return {
        "id": f"sample-{kind}", "game_id": "sample", "title": "Fictional Game",
        "steam_app_ids": ["987654"], "kind": kind, "version": 1,
    }


def catalog_payload(rows):
    return {"schema": 1, "publisher": "Fictional Publisher", "revision": 1, "packages": rows}


def row_for(zip_path, expanded, kind="map"):
    digest = hashlib.sha256(zip_path.read_bytes()).hexdigest()
    fields = metadata(kind)
    return {**fields, "bytes": zip_path.stat().st_size, "expanded_bytes": expanded,
            "sha256": digest, "path": pack_format.immutable_path(fields["id"], fields["version"], digest)}


def draft_spec(tmp_path):
    (tmp_path / "map.json").write_bytes(b'{"name":"Fictional map","slug":"fictional-map"}')
    (tmp_path / "sample.mod").write_bytes(b"Fictional portable trainer fixture")
    return catalog_payload([
        {**metadata(), "files": {"map/metadata.json": "map.json"}},
        {**metadata("trainer"), "files": {"trainers/trainer.tweakloom-mod": "sample.mod"}},
    ])


def test_exporter_creates_reproducible_feed_and_exact_sizes(tmp_path, signing_key):
    spec = draft_spec(tmp_path)
    one, two = tmp_path / "first-feed", tmp_path / "second-feed"
    result = publish.write_feed(one, spec, signing_key, source_root=tmp_path)
    publish.write_feed(two, spec, signing_key, source_root=tmp_path)
    raw = (one / "catalog.json").read_bytes()
    assert raw == (two / "catalog.json").read_bytes()
    catalog = pack_format.verify_catalog(raw)
    assert catalog["publisher"] == "Fictional Publisher"
    assert catalog["fingerprint"] == result["fingerprint"]
    assert catalog["revision"] == 1
    assert result["download_bytes"] == sum(row["bytes"] for row in catalog["packages"])
    for row in catalog["packages"]:
        path = one / row["path"]
        assert path.stat().st_size == row["bytes"]
        assert path.read_bytes() == (two / row["path"]).read_bytes()
        destination = tmp_path / f'{row["id"]}-stage'
        files = pack_format.extract_package(path, destination, row)
        package = next(item for item in spec["packages"] if item["id"] == row["id"])
        assert set(files) == {"pack.json", *package["files"]}
        assert sum((destination / name).stat().st_size for name in files) == row["expanded_bytes"]
        for name, expected in files.items():
            assert hashlib.sha256((destination / name).read_bytes()).hexdigest() == expected


def test_signature_protects_catalog_and_canonical_encoding(signing_key):
    raw = pack_format.sign_catalog(catalog_payload([]), signing_key)
    document = json.loads(raw)
    payload = json.loads(base64.b64decode(document["catalog"]))
    payload["publisher"] = "Different Publisher"
    document["catalog"] = base64.b64encode(pack_format.canonical_json(payload)).decode()
    with pytest.raises(ValueError, match="signature"):
        pack_format.verify_catalog(pack_format.canonical_json(document))
    with pytest.raises(ValueError, match="canonical"):
        pack_format.verify_catalog(raw + b"\n")
    with pytest.raises(ValueError, match="size"):
        pack_format.verify_catalog(b" " * (pack_format.MAX_CATALOG_BYTES + 1))


@pytest.mark.parametrize("field,value", [
    ("id", "con"),
    ("game_id", "Path/Other"),
    ("steam_app_ids", ["987654", "987654"]),
    ("steam_app_ids", ["0"]),
    ("steam_app_ids", ["4294967296"]),
    ("kind", "program"),
    ("version", True),
    ("path", "https://outside.example/archive.zip"),
])
def test_signed_malformed_catalog_is_rejected(tmp_path, signing_key, field, value):
    zip_path = tmp_path / "sample.zip"
    zip_path.write_bytes(b"a" * 22)
    row = {**row_for(zip_path, 999), field: value}
    signed = pack_format.canonical_json(catalog_payload([row]))
    outer = {
        "schema": 1, "catalog": base64.b64encode(signed).decode(),
        "public_key": signing_key.public_key().public_bytes(Encoding.Raw, PublicFormat.Raw).hex(),
        "signature": signing_key.sign(signed).hex(),
    }
    with pytest.raises(ValueError, match="Invalid catalog"):
        pack_format.verify_catalog(pack_format.canonical_json(outer))


def archive_fixture(path, payload, *, links=(), omit=(), extras=None):
    files = [
        {"path": name, "bytes": len(raw), "sha256": hashlib.sha256(raw).hexdigest()}
        for name, raw in payload.items()
    ]
    manifest = {**{key: value for key, value in metadata().items() if key in
                   {"id", "game_id", "kind", "version"}}, "schema": 1, "files": files}
    entries = {"pack.json": pack_format.canonical_json(manifest), **{
        name: raw for name, raw in payload.items() if name not in omit
    }, **(extras or {})}
    with ZipFile(path, "w", compression=ZIP_DEFLATED) as archive:
        for name, raw in entries.items():
            member = ZipInfo(name)
            member.create_system = 3
            member.external_attr = ((stat.S_IFLNK if name in links else stat.S_IFREG) | 0o644) << 16
            archive.writestr(member, raw)
    return row_for(path, sum(map(len, entries.values())))


@pytest.mark.parametrize("raw", [
    b"not JSON", b"[]", b"{}", b'{"name":"  "}', b'{"name":42}',
    b'{"name":"bad\\u0001"}', b'{"name":"bad\\u0080"}', b'{"name":"bad\\ud800"}',
    b'{"name":"' + b"x" * 257 + b'"}',
    b'{"name":"Fictional map"}' + b" " * pack_format.MAP_METADATA_MAX_BYTES,
])
def test_invalid_map_metadata_cannot_be_published_or_installed(tmp_path, signing_key, raw):
    spec = draft_spec(tmp_path)
    (tmp_path / "map.json").write_bytes(raw)
    with pytest.raises(ValueError, match="map metadata"):
        publish.write_feed(tmp_path / "feed", spec, signing_key, source_root=tmp_path)
    assert not (tmp_path / "feed").exists()

    archive = tmp_path / "sample.zip"
    row = archive_fixture(archive, {"map/metadata.json": raw})
    signed = pack_format.sign_catalog(catalog_payload([row]), signing_key)
    verified_row = pack_format.verify_catalog(signed)["packages"][0]
    with pytest.raises(ValueError, match="map metadata"):
        pack_format.extract_package(archive, tmp_path / "stage", verified_row)
    if len(raw) > pack_format.MAP_METADATA_MAX_BYTES:
        assert not (tmp_path / "stage").exists()


@pytest.mark.parametrize("name", ["map/content.json", "map/pins.geojson"])
def test_optional_map_documents_have_a_bounded_declared_size(name):
    row = metadata()
    document = {"schema": 1, **{key: row[key] for key in ("id", "game_id", "kind", "version")},
                "files": [
                    {"path": "map/metadata.json", "sha256": "0" * 64, "bytes": 20},
                    {"path": name, "sha256": "1" * 64, "bytes": pack_format.MAP_JSON_MAX_BYTES},
                ]}
    assert name in pack_format.package_inventory(document, row)
    document["files"][1]["bytes"] += 1
    with pytest.raises(ValueError, match="inventory"):
        pack_format.package_inventory(document, row)


def test_raster_pmtiles_can_be_published_and_verified_at_its_fixed_path(tmp_path, signing_key):
    source = tmp_path / "map.pmtiles"
    pmtiles_fixture(source)
    spec = draft_spec(tmp_path)
    spec["packages"][0]["files"][pack_format.MAP_PMTILES_NAME] = source.name
    feed = tmp_path / "feed"
    publish.write_feed(feed, spec, signing_key, source_root=tmp_path)
    row = pack_format.verify_catalog((feed / "catalog.json").read_bytes())["packages"][0]
    stage = tmp_path / "stage"
    hashes = pack_format.extract_package(feed / row["path"], stage, row)
    assert (stage / pack_format.MAP_PMTILES_NAME).read_bytes() == source.read_bytes()
    assert hashes[pack_format.MAP_PMTILES_NAME] == hashlib.sha256(source.read_bytes()).hexdigest()


@pytest.mark.parametrize("damage", ["vector", "bad magic", "overlap", "out of bounds", "too short"])
def test_invalid_pmtiles_cannot_be_published_or_installed(tmp_path, signing_key, damage):
    source = tmp_path / "map.pmtiles"
    tile_type = TileType.MVT if damage == "vector" else TileType.PNG
    pmtiles_fixture(source, tile_type=tile_type)
    raw = bytearray(source.read_bytes())
    if damage == "bad magic":
        raw[0] = 0
    elif damage == "overlap":
        raw[56:64] = raw[8:16]  # Tile payload points into the root directory.
    elif damage == "out of bounds":
        raw[56:64] = len(raw).to_bytes(8, "little")
    elif damage == "too short":
        raw = raw[:80]
    source.write_bytes(raw)
    spec = draft_spec(tmp_path)
    spec["packages"][0]["files"][pack_format.MAP_PMTILES_NAME] = source.name
    with pytest.raises(ValueError, match="PMTiles"):
        publish.write_feed(tmp_path / "feed", spec, signing_key, source_root=tmp_path)
    assert not (tmp_path / "feed").exists()
    archive = tmp_path / "sample.zip"
    row = archive_fixture(archive, {"map/metadata.json": b'{"name":"Fictional map"}',
                                    pack_format.MAP_PMTILES_NAME: bytes(raw)})
    signed = pack_format.sign_catalog(catalog_payload([row]), signing_key)
    verified_row = pack_format.verify_catalog(signed)["packages"][0]
    with pytest.raises(ValueError, match="PMTiles"):
        pack_format.extract_package(archive, tmp_path / "stage", verified_row)
    assert not (tmp_path / "stage").exists()


@pytest.mark.parametrize("name", [
    "map/assets/theme.html",
    "map/assets/image.svg",
    "map/assets/aux.png",
    "map/assets/case./tile.png",
    "map/assets/../tile.png",
    "map/assets/drive:thing.png",
    "map/assets/map.pmtiles",
    "map/tiles/Other.pmtiles",
    "map/tiles/nested/map.pmtiles",
])
def test_unsupported_files_are_rejected_before_staging(tmp_path, name):
    archive = tmp_path / "sample.zip"
    row = archive_fixture(archive, {"map/metadata.json": b"{}", name: b"fixture"})
    with pytest.raises(ValueError, match="unsupported"):
        pack_format.extract_package(archive, tmp_path / "stage", row)
    assert not (tmp_path / "stage").exists()


def test_package_rejects_case_collisions_and_zip_links(tmp_path):
    archive = tmp_path / "sample.zip"
    content = {"map/metadata.json": b"{}", "map/tiles/A/one.png": b"a", "map/tiles/a/two.png": b"b"}
    row = archive_fixture(archive, content)
    with pytest.raises(ValueError, match="collide"):
        pack_format.extract_package(archive, tmp_path / "stage", row)
    content.pop("map/tiles/a/two.png")
    row = archive_fixture(archive, content, links={"map/tiles/A/one.png"})
    with pytest.raises(ValueError, match="unsupported"):
        pack_format.extract_package(archive, tmp_path / "stage", row)


def test_package_rejects_misreported_zip_file_count(tmp_path):
    archive = tmp_path / "sample.zip"
    row = archive_fixture(archive, {"map/metadata.json": b"{}", "map/tiles/one.png": b"one",
                                    "map/tiles/two.png": b"two"})
    with archive.open("r+b") as stream:
        # Report two records in the directory while the archive has four.
        stream.seek(-14, os.SEEK_END)
        stream.write(b"\x02\x00\x02\x00")
    row = row_for(archive, row["expanded_bytes"])
    with pytest.raises(ValueError, match="more files"):
        pack_format.extract_package(archive, tmp_path / "stage", row)


@pytest.mark.parametrize("change", ["extra", "missing", "hash", "expanded"])
def test_package_requires_exact_inventory_and_bytes(tmp_path, change):
    archive = tmp_path / "sample.zip"
    payload = {"map/metadata.json": b"{}", "map/tiles/one.png": b"abc"}
    if change == "extra":
        row = archive_fixture(archive, payload, extras={"map/tiles/two.png": b"fixture"})
    elif change == "missing":
        row = archive_fixture(archive, payload, omit={"map/tiles/one.png"})
    elif change == "hash":
        row = archive_fixture(archive, payload, extras={"map/tiles/one.png": b"xyz"})
    else:
        row = archive_fixture(archive, payload)
        row["expanded_bytes"] += 1
    with pytest.raises(ValueError, match="inventory|size|integrity"):
        pack_format.extract_package(archive, tmp_path / "stage", row)


def test_wrong_archive_digest_or_existing_stage_leaves_local_files(tmp_path, signing_key):
    feed = tmp_path / "feed"
    publish.write_feed(feed, draft_spec(tmp_path), signing_key, source_root=tmp_path)
    row = pack_format.verify_catalog((feed / "catalog.json").read_bytes())["packages"][0]
    archive = feed / row["path"]
    destination = tmp_path / "stage"
    with archive.open("r+b") as stream:
        first_byte = stream.read(1)
        stream.seek(0)
        stream.write(b"X")
    with pytest.raises(ValueError, match="digest"):
        pack_format.extract_package(archive, destination, row)
    assert not destination.exists()
    with archive.open("r+b") as stream:
        stream.write(first_byte)
    destination.mkdir()
    preserved = destination / "personal.txt"
    preserved.write_bytes(b"keep")
    with pytest.raises(ValueError, match="staged"):
        pack_format.extract_package(archive, destination, row)
    assert list(destination.iterdir()) == [preserved]
    assert preserved.read_bytes() == b"keep"


def test_publisher_rejects_hardlinked_inputs_and_preserves_existing_output(tmp_path, signing_key):
    spec = draft_spec(tmp_path)
    output = tmp_path / "feed"
    output.mkdir()
    existing = output / "keep.txt"
    existing.write_bytes(b"keep")
    with pytest.raises(ValueError, match="already exists"):
        publish.write_feed(output, spec, signing_key, source_root=tmp_path)
    assert existing.read_bytes() == b"keep"
    new_output = tmp_path / "fresh"
    try:
        os.link(tmp_path / "map.json", tmp_path / "linked.json")
    except OSError:
        pytest.skip("Filesystem does not support hard links.")
    with pytest.raises(ValueError, match="linked"):
        publish.write_feed(new_output, spec, signing_key, source_root=tmp_path)
    assert not new_output.exists()
