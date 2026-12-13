# Explicit local PMTiles cache verification

This developer tool checks one ordinary archive under this project's
`data/library/maps/<title>/<map>/tiles/map.pmtiles`. Obtain its expected SHA-256
from an independent acquisition or audit receipt and set `$receiptHash` to that
64-character value. No network, game execution,
release approval, content-rights claim or catalog refresh occurs.

From the project root, use the prepared Python runtime (or an installed project
development environment):

```powershell
app/maintenance/python/python.exe tools/verify_map_cache.py --archive maps/fictional-title/fictional-map/tiles/map.pmtiles --source-sha256 $receiptHash --min-zoom 0 --max-zoom 3 --rebuild
app/maintenance/python/python.exe tools/verify_map_cache.py --archive maps/fictional-title/fictional-map/tiles/map.pmtiles --source-sha256 $receiptHash --min-zoom 0 --max-zoom 3
```

The first command explicitly creates or repairs a derived verified entry. The
second is a read-only scan. Both require an exact caller-supplied source pin.
Absolute paths, traversal, redirected/multiply-linked inputs and active or stale
library sync locks are refused. The source archive is always opened read-only.

Output is fixed JSON with no paths, hashes, source text or exception details.
Exit `0` reports `MAP_CACHE_VERIFIED` with separate `source_verified` and
`derived_verified` booleans, tile/byte counts and `rebuilt`. Exit `2` reports
`MAP_CACHE_REFUSED`; exit `130` reports `MAP_CACHE_INTERRUPTED`. Missing caches
require explicit `--rebuild`. A mismatch never silently repairs during a scan.

Verified entries live under `.workbench/verified-map-cache/verified-v2/`, keyed
by source content hash and effective zoom range. They have an exact `owner.json`
binding and a schema-2 `manifest.json` containing existing geometry/path/size
fields plus `source = {sha256, bytes}` and `tile_sha256 = {tile_key: sha256}`.
The immutable ownership marker survives an interrupted rebuild so it can be
retried. An existing directory without matching ownership is refused. Rebuilds
replace only the reserved completion marker and canonical raster destinations
for that source; unfamiliar extra files are preserved. No recursive discard or
cleanup runs. The completion marker is replaced only after successful tile
writeback verification. Single-link checks and atomic sibling replacements
apply to generated files.

The Python API is additive:

```python
extract_pmtiles(archive, cache_root, min_zoom, max_zoom,
               verify_cache=True, expected_source_sha256=receipt_hash,
               rebuild_verified=False)
```

`MapTileError` signals refusal. A renderer opting into this mode can use its
existing pins-only fallback. Ordinary map rendering and its cheap, size-based
cache namespace remain unchanged; this tool does not switch generated pages to
verified tiles or treat historical default caches as verified.

## Cost and limits

- Source scan: at most 4 GiB, one SHA-256 pass per explicit call.
- Derived scan/writeback: at most 2 GiB and 200,000 tiles; at most 32 MiB each.
- Rebuild encoded raster reads: at most 2 GiB in aggregate, including repeated
  reads of deduplicated raster entries.
- Directory work: at most 4,096 directories, 200,000 entries and 64 MiB combined
  encoded/expanded bytes. Directory integer fields are bounded before decoding.
- Verified manifest: at most 64 MiB; ownership record: at most 4 KiB.
- Hash scan buffer: 1 MiB, alongside the existing bounded extraction buffers.

A warm scan reads source + derived bytes (up to 6 GiB) plus bounded metadata and
per-file filesystem checks. A rebuild reads up to 8 GiB across source hashing,
encoded rasters and output readback, writes up to 2 GiB of raster data, and pays
bounded directory/decompression work. Hashing cost is linear in these bytes;
no wall-time estimate is established. First rebuild consumes a second cache's
disk space; the old cheap cache remains untouched.

Operate on a quiescent local library/cache. Identity/size/time checks detect
ordinary concurrent replacement and writes; this is not hostile concurrent
filesystem isolation or a power-loss durability guarantee. Local cache receipts
are not signed release evidence. No real-library verification is established
by fictional regression fixtures.
