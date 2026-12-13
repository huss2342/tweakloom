"""PMTiles raster extraction: real v3 fixtures using the official writer."""
import gzip
import hashlib
import json
import os
import stat
import struct
import zlib
from pathlib import Path
from types import SimpleNamespace

import pytest
from pmtiles.tile import Compression, TileType, zxy_to_tileid
from pmtiles.writer import Writer

from trainerctl.mirror_map_tiles import MapTileError, extract_pmtiles


def png(rgb, size=256):
    def chunk(kind, data):
        return struct.pack(">I", len(data)) + kind + data + struct.pack(">I", zlib.crc32(kind + data))
    return (b"\x89PNG\r\n\x1a\n" + chunk(b"IHDR", struct.pack(">IIBBBBB", size, size, 8, 2, 0, 0, 0))
            + chunk(b"IDAT", zlib.compress((b"\0" + bytes(rgb) * size) * size)) + chunk(b"IEND", b""))


COLORS = {(0, 0): (210, 30, 40), (1, 0): (20, 180, 60),
          (0, 1): (30, 60, 210), (1, 1): (230, 180, 20)}


def archive_fixture(path, compression=Compression.NONE, tile_type=TileType.PNG, levels=1):
    path.parent.mkdir(parents=True, exist_ok=True)
    payloads = {(0, 0, 0): png((70, 80, 90))}
    payloads.update({(1, x, y): png(color) for (x, y), color in COLORS.items()})
    for z in range(2, levels + 1):
        payloads.update({(z, x, y): png((70, 80, 90)) for x in range(2 ** z) for y in range(2 ** z)})
    with path.open("wb") as handle:
        writer = Writer(handle)
        for coords, payload in sorted(payloads.items(), key=lambda row: zxy_to_tileid(*row[0])):
            writer.write_tile(zxy_to_tileid(*coords), gzip.compress(payload)
                              if compression == Compression.GZIP else payload)
        writer.finalize({"tile_type": tile_type, "tile_compression": compression}, {})
    # Writer 3.7 derives max_zoom from last run start; a deduplicated run can
    # cross zoom boundaries. Correct fixture header to its actual addressed range.
    with path.open("r+b") as handle:
        handle.seek(101)
        handle.write(bytes([levels]))
    return payloads


@pytest.mark.parametrize("compression", [Compression.NONE, Compression.GZIP])
def test_extracts_xyz_images_without_modifying_archive(tmp_path, compression):
    source = tmp_path / "map.pmtiles"
    payloads = archive_fixture(source, compression)
    before = hashlib.sha256(source.read_bytes()).digest()
    target, manifest = extract_pmtiles(source, tmp_path / "cache", 1, 1)
    assert set(manifest["tiles"]) == {"1/0/0", "1/1/0", "1/0/1", "1/1/1"}
    for key, relative in manifest["tiles"].items():
        assert (target / relative).read_bytes() == payloads[tuple(map(int, key.split("/")))]
    assert hashlib.sha256(source.read_bytes()).digest() == before
    assert (manifest["minZoom"], manifest["maxZoom"]) == (1, 1)


def test_complete_cache_is_reused_and_missing_tile_repaired(tmp_path):
    source = tmp_path / "map.pmtiles"
    archive_fixture(source)
    target, manifest = extract_pmtiles(source, tmp_path / "cache", 0, 1)
    tile = target / "0/0/0.png"
    timestamp = tile.stat().st_mtime_ns
    assert extract_pmtiles(source, tmp_path / "cache", 0, 1) == (target, manifest)
    assert tile.stat().st_mtime_ns == timestamp
    tile.unlink()
    assert extract_pmtiles(source, tmp_path / "cache", 0, 1) == (target, manifest)
    assert tile.exists()


@pytest.mark.parametrize("field,value", [
    ("minZoom", None), ("maxZoom", None), ("bytes", None),
    ("fingerprint", None), ("tiles", None), ("sizes", None),
    ("minZoom", True), ("maxZoom", 1.0), ("maxZoom", 2), ("minZoom", -1),
    ("bytes", 0), ("bytes", -1), ("bytes", True), ("bytes", 1.0),
    ("sizes", "extra"), ("sizes", "float"),
    ("tiles", []), ("tiles", ["0/0/0"]),
])
def test_malformed_cache_schema_is_rebuilt_from_archive(tmp_path, field, value):
    source = tmp_path / "map.pmtiles"
    payloads = archive_fixture(source)
    original = source.read_bytes()
    target, manifest = extract_pmtiles(source, tmp_path / "cache", 0, 1)
    damaged = json.loads((target / "manifest.json").read_text(encoding="utf-8"))
    if value is None:
        damaged.pop(field)
    elif value == "extra":
        damaged["sizes"]["1/0/99"] = 10
    elif value == "float":
        damaged["sizes"] = {key: float(size) for key, size in damaged["sizes"].items()}
    else:
        damaged[field] = value
    (target / "manifest.json").write_text(json.dumps(damaged), encoding="utf-8")
    assert extract_pmtiles(source, tmp_path / "cache", 0, 1) == (target, manifest)
    repaired = json.loads((target / "manifest.json").read_text(encoding="utf-8"))
    assert json.dumps(repaired, sort_keys=True) == json.dumps(manifest, sort_keys=True)
    for key, relative in manifest["tiles"].items():
        assert (target / relative).read_bytes() == payloads[tuple(map(int, key.split("/")))]
    assert source.read_bytes() == original


@pytest.mark.parametrize("limit,value", [("MAX_TILES", 0), ("MAX_TILE_BYTES", 1), ("MAX_EXTRACTED_BYTES", 1)])
def test_reused_cache_must_obey_current_extraction_limits(tmp_path, monkeypatch, limit, value):
    from trainerctl import mirror_map_tiles

    source = tmp_path / "map.pmtiles"
    archive_fixture(source)
    target, _ = extract_pmtiles(source, tmp_path / "cache", 0, 1)
    monkeypatch.setattr(mirror_map_tiles, limit, value)
    with pytest.raises(MapTileError, match="limit|invalid"):
        extract_pmtiles(source, tmp_path / "cache", 0, 1)
    assert not (target / "manifest.json").exists()


def test_archive_replacement_invalidates_cache(tmp_path):
    source = tmp_path / "map.pmtiles"
    archive_fixture(source)
    first, _ = extract_pmtiles(source, tmp_path / "cache", 0, 1)
    archive_fixture(source, Compression.GZIP)
    second, _ = extract_pmtiles(source, tmp_path / "cache", 0, 1)
    assert second != first


def test_vector_archives_get_explicit_unsupported_error(tmp_path):
    source = tmp_path / "map.pmtiles"
    archive_fixture(source, tile_type=TileType.MVT)
    with pytest.raises(MapTileError, match="not a supported raster"):
        extract_pmtiles(source, tmp_path / "cache", 0, 1)
    assert not (tmp_path / "cache").exists()


def test_truncated_archive_has_no_success_manifest(tmp_path):
    source = tmp_path / "map.pmtiles"
    archive_fixture(source)
    source.write_bytes(source.read_bytes()[:-20])
    with pytest.raises(MapTileError, match="truncated"):
        extract_pmtiles(source, tmp_path / "cache", 0, 1)
    assert not list((tmp_path / "cache").glob("*/manifest.json"))


def corrupt_gzip_fixture(source, component):
    """Valid gzip wrapper, reserved DEFLATE block type (raises zlib.error)."""
    from pmtiles.tile import deserialize_header
    archive_fixture(source, Compression.GZIP)
    data = bytearray(source.read_bytes())
    header = deserialize_header(data[:127])
    offset = header["root_offset" if component == "directory" else "tile_data_offset"]
    assert data[offset:offset + 3] == b"\x1f\x8b\x08"
    data[offset + 10] = 0x07
    source.write_bytes(data)


@pytest.mark.parametrize("component", ["directory", "tile"])
def test_invalid_deflate_is_wrapped_without_success_manifest(tmp_path, component):
    source = tmp_path / "map.pmtiles"
    corrupt_gzip_fixture(source, component)
    before = source.read_bytes()
    with pytest.raises(MapTileError, match="invalid or unavailable") as caught:
        extract_pmtiles(source, tmp_path / "cache", 0, 1)
    assert isinstance(caught.value.__cause__, zlib.error)
    assert source.read_bytes() == before
    assert not list((tmp_path / "cache").glob("*/manifest.json"))


def test_tile_limit_rejects_partial_cache(tmp_path, monkeypatch):
    """The lowest declared zoom alone (four z1 tiles) is over the limit."""
    from trainerctl import mirror_map_tiles
    source = tmp_path / "map.pmtiles"
    archive_fixture(source)
    monkeypatch.setattr(mirror_map_tiles, "MAX_TILES", 2)
    with pytest.raises(MapTileError, match="tile limit"):
        extract_pmtiles(source, tmp_path / "cache", 1, 1)
    assert not list((tmp_path / "cache").glob("*/manifest.json"))


def test_over_limit_archive_is_refused_before_writing_any_tile(tmp_path, monkeypatch):
    """A refresh must not rewrite thousands of tiles that can never be published."""
    from trainerctl import mirror_map_tiles
    source = tmp_path / "map.pmtiles"
    archive_fixture(source, levels=2)
    monkeypatch.setattr(mirror_map_tiles, "MAX_TILES", 3)  # z1 alone has four
    for _ in range(2):
        with pytest.raises(MapTileError, match="tile limit"):
            extract_pmtiles(source, tmp_path / "cache", 1, 2)
        assert [path for path in (tmp_path / "cache").rglob("*") if path.is_file()] == []


def zoom_keys(top, low=0):
    return {f"{z}/{x}/{y}" for z in range(low, top + 1) for x in range(2 ** z) for y in range(2 ** z)}


@pytest.mark.parametrize("limit,top", [(85, 3), (84, 2), (21, 2), (20, 1), (5, 1), (4, 0), (1, 0)])
def test_over_limit_archive_is_capped_at_the_highest_complete_zoom_that_fits(tmp_path, monkeypatch, limit, top):
    """z0..z3 hold 1 + 4 + 16 + 64 = 85 tiles; the limit itself is unchanged and inclusive."""
    from trainerctl import mirror_map_tiles
    source = tmp_path / "map.pmtiles"
    payloads = archive_fixture(source, levels=3)
    before = source.read_bytes()
    monkeypatch.setattr(mirror_map_tiles, "MAX_TILES", limit)
    target, manifest = extract_pmtiles(source, tmp_path / "cache", 0, 3)
    assert (manifest["minZoom"], manifest["maxZoom"]) == (0, top)
    assert set(manifest["tiles"]) == zoom_keys(top)
    for key, relative in manifest["tiles"].items():
        assert (target / relative).read_bytes() == payloads[tuple(map(int, key.split("/")))]
    # Nothing above the cap is written, and only the capped entry exists.
    written = {path.relative_to(tmp_path / "cache").as_posix()
               for path in (tmp_path / "cache").rglob("*") if path.is_file()}
    assert written == {f"{target.name}/{relative}" for relative in manifest["tiles"].values()} | {
        f"{target.name}/manifest.json"}
    assert source.read_bytes() == before


def test_capped_cache_is_reused_without_writing(tmp_path, monkeypatch):
    from trainerctl import mirror_map_tiles
    source = tmp_path / "map.pmtiles"
    archive_fixture(source, levels=3)
    monkeypatch.setattr(mirror_map_tiles, "MAX_TILES", 21)
    target, manifest = extract_pmtiles(source, tmp_path / "cache", 0, 3)

    def refuse(*args, **kwargs):
        raise AssertionError("a complete capped cache must be reused")

    monkeypatch.setattr(mirror_map_tiles, "_write_cache", refuse)
    monkeypatch.setattr(mirror_map_tiles, "_directory", refuse)
    assert extract_pmtiles(source, tmp_path / "cache", 0, 3) == (target, manifest)
    assert manifest["maxZoom"] == 2


def test_capped_cache_with_a_missing_tile_is_repaired(tmp_path, monkeypatch):
    from trainerctl import mirror_map_tiles
    source = tmp_path / "map.pmtiles"
    archive_fixture(source, levels=3)
    monkeypatch.setattr(mirror_map_tiles, "MAX_TILES", 21)
    target, manifest = extract_pmtiles(source, tmp_path / "cache", 0, 3)
    tile = target / manifest["tiles"]["2/3/3"]
    data = tile.read_bytes()
    tile.unlink()
    assert extract_pmtiles(source, tmp_path / "cache", 0, 3) == (target, manifest)
    assert tile.read_bytes() == data


def test_within_budget_ranges_keep_their_cache_identity(tmp_path, monkeypatch):
    """Capping never renames the cache of a range that already fits."""
    from trainerctl import mirror_map_tiles
    source = tmp_path / "map.pmtiles"
    archive_fixture(source, levels=3)
    full, manifest = extract_pmtiles(source, tmp_path / "cache", 0, 3)
    assert manifest["maxZoom"] == 3 and len(manifest["tiles"]) == 85
    monkeypatch.setattr(mirror_map_tiles, "MAX_TILES", 21)
    capped, _ = extract_pmtiles(source, tmp_path / "cache", 0, 3)
    declared, _ = extract_pmtiles(source, tmp_path / "cache", 0, 2)
    assert capped == declared != full


def test_verified_extraction_keeps_its_explicit_range_and_refuses(tmp_path, monkeypatch):
    from trainerctl import mirror_map_tiles
    source = tmp_path / "map.pmtiles"
    archive_fixture(source, levels=3)
    monkeypatch.setattr(mirror_map_tiles, "MAX_TILES", 21)
    with pytest.raises(MapTileError, match="tile limit"):
        extract_pmtiles(source, tmp_path / "cache", 0, 3, **verified_options(source), rebuild_verified=True)
    assert not list((tmp_path / "cache").rglob("manifest.json"))


def test_over_limit_map_page_declares_the_capped_zoom(tmp_path, monkeypatch):
    """The viewer's zoom range ends at the cap, so no zoom shows blank tiles."""
    from trainerctl import mirror_map_tiles, mirror_maps
    from trainerctl.mirror_catalog import MirrorCatalog
    from test_mirror_maps import data_payload, make_mirror, map_row

    root = make_mirror(tmp_path)
    archive_fixture(root / "maps/1/700/tiles/map.pmtiles", levels=3)
    catalog = MirrorCatalog(root, out_dir=tmp_path / "out", root=tmp_path)
    catalog.build(maps_mode="deep")
    row = map_row(catalog, "700")
    full = data_payload(mirror_maps.render_map_page(catalog, row, mirror_root=root))["map"]
    assert (full["minZoom"], full["maxZoom"], len(full["tileIndex"])) == (0, 3, 85)
    monkeypatch.setattr(mirror_map_tiles, "MAX_TILES", 21)
    html = mirror_maps.render_map_page(catalog, row, mirror_root=root)
    capped = data_payload(html)["map"]
    assert (capped["minZoom"], capped["maxZoom"]) == (0, 2)
    assert capped["rasterError"] is None
    assert set(capped["tileIndex"]) == zoom_keys(2)
    assert capped["tileBase"] != full["tileBase"]
    assert "Map background unavailable" not in html
    monkeypatch.setattr(mirror_map_tiles, "MAX_TILES", 4)  # z0 + z1 = 5 tiles
    capped = data_payload(mirror_maps.render_map_page(catalog, row, mirror_root=root))["map"]
    assert (capped["maxZoom"], set(capped["tileIndex"])) == (0, zoom_keys(0))


def test_damaged_directory_is_refused_not_capped(tmp_path, monkeypatch):
    """Only the tile limit narrows the range; damage keeps its refusal."""
    from pmtiles.tile import deserialize_header
    from trainerctl import mirror_map_tiles
    source = tmp_path / "map.pmtiles"
    archive_fixture(source, levels=3)
    data = bytearray(source.read_bytes())
    header = deserialize_header(bytes(data[:127]))
    assert header["root_offset"] == 127
    data[127:127 + header["root_length"]] = b"\xff" * header["root_length"]
    source.write_bytes(data)
    monkeypatch.setattr(mirror_map_tiles, "MAX_TILES", 21)
    with pytest.raises(MapTileError) as caught:
        extract_pmtiles(source, tmp_path / "cache", 0, 3)
    assert "tile limit" not in str(caught.value)
    assert not list((tmp_path / "cache").rglob("manifest.json"))


def test_earlier_tile_error_still_wins_over_a_later_tile_limit(tmp_path, monkeypatch):
    """Capped to z0, whose damaged tile still refuses before anything is written."""
    from trainerctl import mirror_map_tiles
    source = tmp_path / "map.pmtiles"
    corrupt_gzip_fixture(source, "tile")
    monkeypatch.setattr(mirror_map_tiles, "MAX_TILES", 2)
    with pytest.raises(MapTileError, match="invalid or unavailable") as caught:
        extract_pmtiles(source, tmp_path / "cache", 0, 1)
    assert isinstance(caught.value.__cause__, zlib.error)
    assert [path for path in (tmp_path / "cache").rglob("*") if path.is_file()] == []


def test_cache_reuse_inspects_each_tile_leaf_once(tmp_path, monkeypatch):
    source = tmp_path / "map.pmtiles"
    archive_fixture(source, levels=2)
    target, manifest = extract_pmtiles(source, tmp_path / "cache", 0, 2)
    leaves = {target / relative for relative in manifest["tiles"].values()}
    seen = []
    original_lstat = Path.lstat

    def lstat(path, *args, **kwargs):
        seen.append(Path(path))
        return original_lstat(path, *args, **kwargs)

    monkeypatch.setattr(Path, "lstat", lstat)
    assert extract_pmtiles(source, tmp_path / "cache", 0, 2) == (target, manifest)
    assert {path: seen.count(path) for path in leaves} == {path: 1 for path in leaves}


def test_uncompressed_directories_are_independent_of_raster_compression(tmp_path):
    from pmtiles.tile import deserialize_header, serialize_header
    source = tmp_path / "map.pmtiles"
    payloads = archive_fixture(source, Compression.GZIP)
    original = source.read_bytes()
    header = deserialize_header(original[:127])
    root = gzip.decompress(original[header["root_offset"]:header["metadata_offset"]])
    metadata = b"{}"
    tile_data = original[header["tile_data_offset"]:]
    header.update(internal_compression=Compression.NONE, root_length=len(root),
                  metadata_offset=127 + len(root), metadata_length=2,
                  leaf_directory_offset=129 + len(root), tile_data_offset=129 + len(root))
    source.write_bytes(serialize_header(header) + root + metadata + tile_data)
    target, _ = extract_pmtiles(source, tmp_path / "cache", 0, 1)
    assert (target / "1/0/1.png").read_bytes() == payloads[1, 0, 1]


@pytest.mark.parametrize("leaf", ["0/0/0.png", "manifest.json"])
@pytest.mark.parametrize("kind", ["multiple-links", "nonregular"])
def test_cache_repair_refuses_unsafe_leaf_metadata(tmp_path, monkeypatch, leaf, kind):
    """Mock unsafe metadata; never construct a link to another file."""
    source = tmp_path / "map.pmtiles"
    archive_fixture(source)
    target, _ = extract_pmtiles(source, tmp_path / "cache", 0, 1)
    (target / "manifest.json").write_text("{}", encoding="utf-8")
    guarded = target / leaf
    before = {path: path.read_bytes() for path in (source, guarded)}
    original_lstat = Path.lstat

    def lstat(path, *args, **kwargs):
        if path == guarded:
            return SimpleNamespace(st_mode=stat.S_IFREG if kind == "multiple-links" else stat.S_IFIFO,
                                   st_nlink=2 if kind == "multiple-links" else 1,
                                   st_file_attributes=0)
        return original_lstat(path, *args, **kwargs)

    monkeypatch.setattr(Path, "lstat", lstat)
    with pytest.raises(MapTileError, match="cache|ordinary|single-link"):
        extract_pmtiles(source, tmp_path / "cache", 0, 1)
    assert {path: path.read_bytes() for path in before} == before


def test_failed_tile_replacement_preserves_old_bytes_and_has_no_marker(tmp_path, monkeypatch):
    source = tmp_path / "map.pmtiles"
    archive_fixture(source)
    target, _ = extract_pmtiles(source, tmp_path / "cache", 0, 1)
    tile = target / "0/0/0.png"
    before = tile.read_bytes()
    (target / "manifest.json").write_text("{}", encoding="utf-8")
    original_replace = os.replace

    def replace(temporary, destination):
        if Path(destination) == tile:
            assert Path(temporary).parent == tile.parent
            assert Path(temporary).read_bytes() == before
            raise OSError("fictional replacement failure")
        return original_replace(temporary, destination)

    monkeypatch.setattr(os, "replace", replace)
    with pytest.raises(MapTileError):
        extract_pmtiles(source, tmp_path / "cache", 0, 1)
    assert tile.read_bytes() == before
    assert not (target / "manifest.json").exists()
    assert not list(target.rglob("*.tmp"))


def test_cache_marker_is_replaced_after_all_complete_tiles(tmp_path, monkeypatch):
    source = tmp_path / "map.pmtiles"
    archive_fixture(source)
    published = []
    original_replace = os.replace

    def replace(temporary, destination):
        temporary, destination = Path(temporary), Path(destination)
        assert temporary.parent == destination.parent
        assert temporary.stat().st_size > 0
        assert not destination.with_name("manifest.json").exists()
        published.append(destination)
        return original_replace(temporary, destination)

    monkeypatch.setattr(os, "replace", replace)
    target, manifest = extract_pmtiles(source, tmp_path / "cache", 0, 1)
    assert published[-1] == target / "manifest.json"
    assert set(published[:-1]) == {target / relative for relative in manifest["tiles"].values()}


def leaf_archive_fixture(path):
    """Two tiny, ordinary leaf directories sharing one fictional raster."""
    from pmtiles.tile import Entry, deserialize_header, serialize_directory, serialize_header

    archive_fixture(path)
    header = deserialize_header(path.read_bytes()[:127])
    tile = png((70, 80, 90), size=1)
    leaves = [serialize_directory([Entry(tile_id, 0, len(tile), 1)]) for tile_id in (0, 1)]
    root = serialize_directory([Entry(0, 0, len(leaves[0]), 0),
                                Entry(1, len(leaves[0]), len(leaves[1]), 0)])
    metadata = gzip.compress(b"{}")
    header.update(root_offset=127, root_length=len(root), metadata_offset=127 + len(root),
                  metadata_length=len(metadata), leaf_directory_offset=127 + len(root) + len(metadata),
                  leaf_directory_length=sum(map(len, leaves)),
                  tile_data_offset=127 + len(root) + len(metadata) + sum(map(len, leaves)),
                  tile_data_length=len(tile), tile_compression=Compression.NONE,
                  min_zoom=0, max_zoom=1)
    path.write_bytes(serialize_header(header) + root + metadata + b"".join(leaves) + tile)
    return sum(len(raw) + len(gzip.decompress(raw)) for raw in (root, leaves[0]))


def test_ordinary_leaf_directories_still_extract(tmp_path):
    source = tmp_path / "map.pmtiles"
    leaf_archive_fixture(source)
    target, manifest = extract_pmtiles(source, tmp_path / "cache", 0, 1)
    assert set(manifest["tiles"]) == {"0/0/0", "1/0/0"}
    assert all((target / relative).read_bytes() == png((70, 80, 90), size=1)
               for relative in manifest["tiles"].values())


@pytest.mark.parametrize("limit", ["MAX_DIRECTORIES", "MAX_DIRECTORY_ENTRIES", "MAX_DIRECTORY_BYTES"])
def test_directory_budgets_cover_the_whole_archive(tmp_path, monkeypatch, limit):
    from trainerctl import mirror_map_tiles

    source = tmp_path / "map.pmtiles"
    two_directories_bytes = leaf_archive_fixture(source)
    before = source.read_bytes()
    value = {"MAX_DIRECTORIES": 2, "MAX_DIRECTORY_ENTRIES": 3,
             "MAX_DIRECTORY_BYTES": two_directories_bytes}[limit]
    monkeypatch.setattr(mirror_map_tiles, limit, value, raising=False)
    with pytest.raises(MapTileError, match="directory.*limit"):
        extract_pmtiles(source, tmp_path / "cache", 0, 1)
    assert source.read_bytes() == before
    assert not list((tmp_path / "cache").glob("*/manifest.json"))


@pytest.mark.parametrize("limit", ["MAX_DIRECTORY_ENTRIES", "MAX_DIRECTORY_BYTES"])
def test_directory_limits_are_checked_before_official_decoder_allocates(tmp_path, monkeypatch, limit):
    import pmtiles.tile
    from trainerctl import mirror_map_tiles

    source = tmp_path / "map.pmtiles"
    archive_fixture(source)
    monkeypatch.setattr(mirror_map_tiles, limit, 1, raising=False)
    called = []
    original = pmtiles.tile.deserialize_directory

    def decode(raw):
        called.append(True)
        return original(raw)

    monkeypatch.setattr(pmtiles.tile, "deserialize_directory", decode)
    with pytest.raises(MapTileError, match="directory.*limit"):
        extract_pmtiles(source, tmp_path / "cache", 0, 1)
    assert called == []


@pytest.mark.parametrize("compressed", [True, False])
def test_small_ordinary_directory_obeys_expanded_byte_limit(monkeypatch, compressed):
    """Lower the budget below a normal 20-entry directory; no large payload."""
    import pmtiles.tile
    from trainerctl import mirror_map_tiles

    encoded = pmtiles.tile.serialize_directory([
        pmtiles.tile.Entry(tile_id, 0, 1, 1) for tile_id in range(20)])
    decoded = gzip.decompress(encoded)
    assert len(encoded) < len(decoded)
    called = []
    monkeypatch.setattr(pmtiles.tile, "deserialize_directory", lambda raw: called.append(raw))
    with pytest.raises(MapTileError, match="directory.*byte limit"):
        mirror_map_tiles._decode_directory(encoded if compressed else decoded,
                                           compressed=compressed, byte_limit=len(decoded) - 1,
                                           entry_limit=20)
    assert called == []


def test_unselected_runs_do_not_expand_or_consume_selected_tile_budget(tmp_path, monkeypatch):
    import pmtiles.tile
    from trainerctl import mirror_map_tiles

    source = tmp_path / "map.pmtiles"
    archive_fixture(source, levels=2)
    before = source.read_bytes()
    monkeypatch.setattr(mirror_map_tiles, "MAX_TILES", 1)
    converted = []
    original = pmtiles.tile.tileid_to_zxy

    def convert(tile_id):
        converted.append(tile_id)
        return original(tile_id)

    monkeypatch.setattr(pmtiles.tile, "tileid_to_zxy", convert)
    _, manifest = extract_pmtiles(source, tmp_path / "cache", 0, 0)
    assert set(manifest["tiles"]) == {"0/0/0"}
    assert converted == [0]
    assert source.read_bytes() == before


def verified_options(source, **extra):
    return {"verify_cache": True, "expected_source_sha256": hashlib.sha256(source.read_bytes()).hexdigest(),
            **extra}


def test_verified_scan_requires_source_pin_and_never_creates_a_missing_cache(tmp_path):
    source = tmp_path / "map.pmtiles"
    archive_fixture(source)
    cache = tmp_path / "cache"
    with pytest.raises(MapTileError, match="source SHA-256"):
        extract_pmtiles(source, cache, 0, 1, verify_cache=True)
    with pytest.raises(MapTileError, match="verified cache"):
        extract_pmtiles(source, cache, 0, 1, **verified_options(source))
    assert not cache.exists()


def test_verified_rebuild_is_separate_from_cheap_cache_and_scans_are_readonly(tmp_path):
    source = tmp_path / "map.pmtiles"
    archive_fixture(source)
    cheap, _ = extract_pmtiles(source, tmp_path / "cache", 0, 1)
    cheap_before = {path: path.read_bytes() for path in cheap.rglob("*") if path.is_file()}
    target, manifest = extract_pmtiles(source, tmp_path / "cache", 0, 1,
                                       **verified_options(source, rebuild_verified=True))
    assert target != cheap
    assert manifest["schema_version"] == 2
    assert manifest["source"] == {"sha256": verified_options(source)["expected_source_sha256"],
                                  "bytes": source.stat().st_size}
    assert manifest["tile_sha256"] == {
        key: hashlib.sha256((target / relative).read_bytes()).hexdigest()
        for key, relative in manifest["tiles"].items()}
    before = {path: (path.read_bytes(), path.stat().st_mtime_ns)
              for path in target.rglob("*") if path.is_file()}
    assert extract_pmtiles(source, tmp_path / "cache", 0, 1, **verified_options(source)) == (target, manifest)
    assert {path: (path.read_bytes(), path.stat().st_mtime_ns) for path in before} == before
    assert {path: path.read_bytes() for path in cheap_before} == cheap_before


def test_same_length_verified_tile_damage_refuses_then_explicitly_repairs(tmp_path):
    source = tmp_path / "map.pmtiles"
    archive_fixture(source)
    options = verified_options(source)
    target, original = extract_pmtiles(source, tmp_path / "cache", 0, 1,
                                      **options, rebuild_verified=True)
    tile = target / original["tiles"]["0/0/0"]
    tile.write_bytes(b"x" * tile.stat().st_size)
    extra = target / "unfamiliar.txt"
    extra.write_text("preserve", encoding="utf-8")
    damaged = {path: path.read_bytes() for path in target.rglob("*") if path.is_file()}
    with pytest.raises(MapTileError, match="verified cache"):
        extract_pmtiles(source, tmp_path / "cache", 0, 1, **options)
    assert {path: path.read_bytes() for path in damaged} == damaged
    _, repaired = extract_pmtiles(source, tmp_path / "cache", 0, 1,
                                 **options, rebuild_verified=True)
    assert repaired == original
    assert hashlib.sha256(tile.read_bytes()).hexdigest() == original["tile_sha256"]["0/0/0"]
    assert extra.read_text(encoding="utf-8") == "preserve"


def test_source_body_change_with_same_header_size_and_time_rejects_old_pin(tmp_path):
    source = tmp_path / "map.pmtiles"
    archive_fixture(source)
    options = verified_options(source)
    target, _ = extract_pmtiles(source, tmp_path / "cache", 0, 1,
                                **options, rebuild_verified=True)
    before = {path: path.read_bytes() for path in target.rglob("*") if path.is_file()}
    info = source.stat()
    original = source.read_bytes()
    source.write_bytes(original[:-1] + bytes([original[-1] ^ 1]))
    os.utime(source, ns=(info.st_atime_ns, info.st_mtime_ns))
    assert source.read_bytes()[:127] == original[:127]
    assert (source.stat().st_size, source.stat().st_mtime_ns) == (info.st_size, info.st_mtime_ns)
    with pytest.raises(MapTileError, match="source SHA-256"):
        extract_pmtiles(source, tmp_path / "cache", 0, 1, **options, rebuild_verified=True)
    assert {path: path.read_bytes() for path in before} == before


def test_unknown_verified_entry_is_never_claimed_or_discarded(tmp_path):
    source = tmp_path / "map.pmtiles"
    archive_fixture(source)
    options = verified_options(source)
    target, _ = extract_pmtiles(source, tmp_path / "cache", 0, 1,
                                **options, rebuild_verified=True)
    (target / "owner.json").unlink()
    before = {path: path.read_bytes() for path in target.rglob("*") if path.is_file()}
    with pytest.raises(MapTileError, match="owned|ownership|verified cache"):
        extract_pmtiles(source, tmp_path / "cache", 0, 1, **options, rebuild_verified=True)
    assert {path: path.read_bytes() for path in before} == before


@pytest.mark.parametrize("limit", ["MAX_VERIFIED_SOURCE_BYTES", "MAX_VERIFIED_RASTER_READ_BYTES"])
def test_verified_rebuild_byte_budgets_refuse_tiny_fixture_without_marker(tmp_path, monkeypatch, limit):
    from trainerctl import mirror_map_tiles

    source = tmp_path / "map.pmtiles"
    archive_fixture(source)
    options = verified_options(source)
    monkeypatch.setattr(mirror_map_tiles, limit, 1, raising=False)
    with pytest.raises(MapTileError, match="limit"):
        extract_pmtiles(source, tmp_path / "cache", 0, 1, **options, rebuild_verified=True)
    assert not list((tmp_path / "cache").rglob("manifest.json"))


def test_default_cache_does_not_hash_source_or_tiles(tmp_path, monkeypatch):
    from trainerctl import mirror_map_tiles

    source = tmp_path / "map.pmtiles"
    archive_fixture(source)
    expected = extract_pmtiles(source, tmp_path / "cache", 0, 1)

    def refuse(*args, **kwargs):
        pytest.fail("The default cache must not perform a full-file hash scan")

    monkeypatch.setattr(mirror_map_tiles, "_sha256_file", refuse, raising=False)
    assert extract_pmtiles(source, tmp_path / "cache", 0, 1) == expected


def test_warm_verified_scan_hashes_exact_source_and_derived_bytes(tmp_path, monkeypatch):
    from trainerctl import mirror_map_tiles

    source = tmp_path / "map.pmtiles"
    archive_fixture(source)
    options = verified_options(source)
    target, manifest = extract_pmtiles(source, tmp_path / "cache", 0, 1,
                                       **options, rebuild_verified=True)
    original_hash = mirror_map_tiles._sha256_file
    scanned = []

    def record(path, size, limit):
        scanned.append((path, size, limit))
        return original_hash(path, size, limit)

    monkeypatch.setattr(mirror_map_tiles, "_sha256_file", record)
    extract_pmtiles(source, tmp_path / "cache", 0, 1, **options)
    assert [path for path, _, _ in scanned].count(source) == 1
    assert {path for path, _, _ in scanned[1:]} == {
        target / relative for relative in manifest["tiles"].values()}
    assert sum(size for _, size, _ in scanned) == source.stat().st_size + manifest["bytes"]


def map_cache_tool(monkeypatch, root):
    import importlib.util

    tool_path = Path(__file__).parents[1] / "tools/verify_map_cache.py"
    spec = importlib.util.spec_from_file_location("verify_map_cache_fixture", tool_path)
    tool = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(tool)
    monkeypatch.setattr(tool, "ROOT", root)
    return tool


def test_local_verifier_tool_requires_rebuild_then_reports_fixed_redacted_results(tmp_path, monkeypatch, capsys):
    tool = map_cache_tool(monkeypatch, tmp_path)
    relative = "maps/fictional-title/fictional-map/tiles/map.pmtiles"
    source = tmp_path / "data/library" / relative
    archive_fixture(source)
    pin = verified_options(source)["expected_source_sha256"]
    argv = ["--archive", relative, "--source-sha256", pin, "--min-zoom", "0", "--max-zoom", "1"]
    assert tool.main(argv) == 2
    assert json.loads(capsys.readouterr().out) == {"ok": False, "code": "MAP_CACHE_REFUSED"}
    assert not (tmp_path / ".workbench").exists()
    assert tool.main(argv + ["--rebuild"]) == 0
    created = json.loads(capsys.readouterr().out)
    assert created == {"ok": True, "code": "MAP_CACHE_VERIFIED", "source_verified": True,
                       "derived_verified": True, "tiles": 5, "bytes": created["bytes"], "rebuilt": True}
    assert tool.main(argv) == 0
    checked = json.loads(capsys.readouterr().out)
    assert checked == {**created, "rebuilt": False}
    tile = next((tmp_path / ".workbench/verified-map-cache").rglob("*.png"))
    tile.write_bytes(b"x" * tile.stat().st_size)
    assert tool.main(argv) == 2
    refused = capsys.readouterr()
    assert json.loads(refused.out) == {"ok": False, "code": "MAP_CACHE_REFUSED"}
    assert refused.err == ""
    assert str(tmp_path) not in refused.out and relative not in refused.out and pin not in refused.out


@pytest.mark.parametrize("relative", ["../outside.pmtiles", "maps/a/b/tiles/other.pmtiles",
                                     "C:/private/map.pmtiles", "maps/a/../tiles/map.pmtiles"])
def test_local_verifier_rejects_out_of_scope_archive_arguments(tmp_path, monkeypatch, capsys, relative):
    tool = map_cache_tool(monkeypatch, tmp_path)
    assert tool.main(["--archive", relative, "--source-sha256", "0" * 64,
                      "--min-zoom", "0", "--max-zoom", "1", "--rebuild"]) == 2
    result = capsys.readouterr()
    assert json.loads(result.out) == {"ok": False, "code": "MAP_CACHE_REFUSED"}
    assert result.err == ""
    assert not (tmp_path / ".workbench").exists()


def test_verified_rebuild_accepts_exact_source_and_encoded_byte_limits(tmp_path, monkeypatch):
    from trainerctl import mirror_map_tiles

    source = tmp_path / "map.pmtiles"
    archive_fixture(source)
    _, cheap = extract_pmtiles(source, tmp_path / "cache", 0, 1)
    monkeypatch.setattr(mirror_map_tiles, "MAX_VERIFIED_SOURCE_BYTES", source.stat().st_size)
    # This ordinary fixture uses uncompressed, distinct raster payloads.
    monkeypatch.setattr(mirror_map_tiles, "MAX_VERIFIED_RASTER_READ_BYTES", cheap["bytes"])
    _, verified = extract_pmtiles(source, tmp_path / "cache", 0, 1,
                                  **verified_options(source, rebuild_verified=True))
    assert verified["bytes"] == cheap["bytes"]


def test_interrupted_verified_rebuild_keeps_ownership_for_retry(tmp_path, monkeypatch):
    source = tmp_path / "map.pmtiles"
    archive_fixture(source)
    options = verified_options(source)
    original_replace = os.replace

    def replace(temporary, target):
        if Path(target).name == "manifest.json":
            raise OSError("fictional completion failure")
        return original_replace(temporary, target)

    with monkeypatch.context() as patch:
        patch.setattr(os, "replace", replace)
        with pytest.raises(MapTileError):
            extract_pmtiles(source, tmp_path / "cache", 0, 1, **options, rebuild_verified=True)
    owner, = (tmp_path / "cache").rglob("owner.json")
    assert not (owner.parent / "manifest.json").exists()
    assert not list(owner.parent.rglob("*.tmp"))
    target, _ = extract_pmtiles(source, tmp_path / "cache", 0, 1, **options, rebuild_verified=True)
    assert target == owner.parent and (target / "manifest.json").is_file()


def test_verified_manifest_limit_prevents_publishing_marker(tmp_path, monkeypatch):
    from trainerctl import mirror_map_tiles

    source = tmp_path / "map.pmtiles"
    archive_fixture(source)
    monkeypatch.setattr(mirror_map_tiles, "MAX_VERIFIED_MANIFEST_BYTES", 1)
    with pytest.raises(MapTileError, match="manifest.*limit"):
        extract_pmtiles(source, tmp_path / "cache", 0, 1,
                        **verified_options(source, rebuild_verified=True))
    assert not list((tmp_path / "cache").rglob("manifest.json"))


def test_tool_preserves_sync_lock_and_reports_argument_errors_without_echo(tmp_path, monkeypatch, capsys):
    tool = map_cache_tool(monkeypatch, tmp_path)
    relative = "maps/fictional-title/fictional-map/tiles/map.pmtiles"
    source = tmp_path / "data/library" / relative
    archive_fixture(source)
    lock = tmp_path / "data/library/_meta/master-harvest.lock"
    lock.parent.mkdir()
    lock.write_text("fictional active writer", encoding="utf-8")
    argv = ["--archive", relative, "--source-sha256", verified_options(source)["expected_source_sha256"],
            "--min-zoom", "0", "--max-zoom", "1", "--rebuild"]
    for args in (argv, ["--unexpected-private-text", str(tmp_path)]):
        assert tool.main(args) == 2
        output = capsys.readouterr()
        assert json.loads(output.out) == {"ok": False, "code": "MAP_CACHE_REFUSED"}
        assert output.err == ""
    assert lock.read_text(encoding="utf-8") == "fictional active writer"
    assert not (tmp_path / ".workbench").exists()


def test_verified_refusal_keeps_existing_renderer_pins_only_fallback(tmp_path, monkeypatch):
    from trainerctl import mirror_maps
    from trainerctl.mirror_catalog import MirrorCatalog
    from test_mirror_maps import make_mirror, map_row, write_json

    root = make_mirror(tmp_path)
    directory = root / "maps/1/700"
    source = directory / "tiles/map.pmtiles"
    archive_fixture(source)
    write_json(directory / "pins.geojson", {"features": [{"geometry": None,
               "properties": {"title": "Fictional saved pin"}}]})
    catalog = MirrorCatalog(root, out_dir=tmp_path / "out", root=tmp_path)
    catalog.build(maps_mode="deep")
    options = verified_options(source)
    target, manifest = extract_pmtiles(source, catalog.out_dir / "map-tiles", 0, 3,
                                       **options, rebuild_verified=True)
    tile = target / manifest["tiles"]["0/0/0"]
    tile.write_bytes(b"x" * tile.stat().st_size)

    def verified(*args, **kwargs):
        return extract_pmtiles(*args, **kwargs, **options)

    monkeypatch.setattr(mirror_maps, "extract_pmtiles", verified)
    payload = mirror_maps._map_payload(catalog, map_row(catalog, "700"), root)
    assert payload["map"]["tileIndex"] == {}
    assert payload["map"]["tiles"] is None
    assert "verified cache" in payload["map"]["rasterError"]
    assert payload["pins"][0][2] == "Fictional saved pin"


@pytest.mark.parametrize("damage", ["source-size-type", "missing-digest", "schema-type", "owner-type"])
def test_verified_receipt_schema_refusals_leave_files_untouched(tmp_path, damage):
    source = tmp_path / "map.pmtiles"
    archive_fixture(source)
    options = verified_options(source)
    target, _ = extract_pmtiles(source, tmp_path / "cache", 0, 1,
                                **options, rebuild_verified=True)
    path = target / ("owner.json" if damage == "owner-type" else "manifest.json")
    record = json.loads(path.read_text(encoding="utf-8"))
    if damage == "source-size-type":
        record["source"]["bytes"] = float(record["source"]["bytes"])
    elif damage == "missing-digest":
        record["tile_sha256"].pop("0/0/0")
    elif damage == "schema-type":
        record["schema_version"] = 2.0
    else:
        record["minZoom"] = 0.0
    path.write_text(json.dumps(record), encoding="utf-8")
    before = {path: path.read_bytes() for path in target.rglob("*") if path.is_file()}
    with pytest.raises(MapTileError, match="verified cache"):
        extract_pmtiles(source, tmp_path / "cache", 0, 1, **options)
    assert {path: path.read_bytes() for path in before} == before
