"""Build a private, incremental feed without contacting a hosting provider."""
import hashlib
import json
import os
import sys
from pathlib import Path
from tempfile import TemporaryDirectory
from zipfile import BadZipFile, LargeZipFile

from trainerctl.files import atomic_write_utf8, ensure_plain_directory
from trainerctl.library_covers import acquire_lease
from trainerctl.sync_control import checkpoint
from format import MAX_CATALOG_BYTES, canonical_json, ordinary_path, sign_catalog, verify_catalog
from publish import public_fingerprint, read_key
from publish_r2 import _describe_inputs, _read_inventory, _save_inventory, _stage_packages
from torrent_feed import check_archive, make_torrent, write_torrent
from seed_export import stage_approved


def _stage_local(stage, output, entries, previous, hashes, revision, pieces):
    rows, changed, digests = [], [], {}
    # One writer keeps the memory budget bounded even on large tile sets.
    for index, identifier in enumerate(sorted(entries)):
        checkpoint()
        last = index == len(entries) - 1
        recorded = {}
        old = previous.get(identifier)
        verified = None
        if old:
            try:
                verified = check_archive(output / old["path"], old, last=last, checkpoint=checkpoint)
            except (FileNotFoundError, ValueError):
                pass
            else:
                recorded = hashes
        batch, new, saved = _stage_packages(stage, {identifier: entries[identifier]}, previous, recorded, revision)
        row, = batch
        # Install immutable objects as they finish. Only the final catalog
        # replacement makes the complete revision visible to readers.
        target = output / row["path"]
        source = stage / row["path"]
        if source.exists():
            ensure_plain_directory(target.parent)
            if os.path.lexists(target):
                ordinary_path(target)
            os.replace(source, target)
            verified = None
        pieces.extend(verified or check_archive(target, row, last=last, checkpoint=checkpoint))
        rows.append(row)
        changed.extend(new)
        digests.update(saved)
        if len(rows) % 250 == 0:
            print(f"Compressed or verified {len(rows)}/{len(entries)} packs", file=sys.stderr, flush=True)
    return rows, changed, digests


def _finish_local(settings, publisher, key, revision, rows, digests, summary, changed, pieces):
    output = settings / "local-feed"
    raw = sign_catalog({"schema": 1, "publisher": publisher, "revision": revision, "packages": rows}, key)
    digest = hashlib.sha256(raw).hexdigest()
    sizes = {"map": 0, "trainer": 0}
    counts = dict.fromkeys(sizes, 0)
    for row in verify_catalog(raw)["packages"]:
        checkpoint()
        size = ordinary_path(output / row["path"]).stat().st_size
        if size != row["bytes"]:
            raise ValueError("Archive size differs from the signed catalog.")
        sizes[row["kind"]] += size
        counts[row["kind"]] += 1
    report = {"inventory": summary, "revision": revision, "changed": changed,
              "games": len({row["game_id"] for row in rows}), "archive_bytes": sizes,
              "archive_count": counts, "largest_archive_bytes": max(row["bytes"] for row in rows),
              "expanded_bytes": sum(row["expanded_bytes"] for row in rows),
              "catalog_sha256": digest, "catalog_bytes": len(raw), "total_bytes": sum(sizes.values()) + len(raw)}
    torrent = make_torrent(raw, key, pieces)
    report["torrent_bytes"] = len(torrent)
    report["torrent_sha256"] = hashlib.sha256(torrent).hexdigest()
    # The single torrent embeds its own signed catalog and is switched last.
    checkpoint(force=True)
    atomic_write_utf8(settings / "compression.json", canonical_json(report).decode("utf-8"))
    atomic_write_utf8(output / "catalog.json", raw.decode("utf-8"))
    _save_inventory(settings / "local-inventory.json",
                    {"revision": revision, "catalog_sha256": digest, "archives": digests})
    write_torrent(output, torrent)
    status = stage_approved(settings, torrent)
    if status != "off":
        print(f"Seed export: {status}", file=sys.stderr, flush=True)
        if status != "ready":
            raise ValueError("Seed approval required.")
    return report


def build_local(settings, publisher, packages, summary):
    if not packages:
        raise ValueError("Refusing to replace local feed with an empty collection.")
    key = read_key(settings / "signing.key")
    output = settings / "local-feed"
    ensure_plain_directory(output)
    ensure_plain_directory(output / "packs")
    catalog = output / "catalog.json"
    cache = settings / "local-inventory.json"
    previous, hashes, revision = {}, {}, 0
    if os.path.lexists(catalog):
        with ordinary_path(catalog).open("rb") as stream:
            raw = stream.read(MAX_CATALOG_BYTES + 1)
        prior = verify_catalog(raw)
        if prior["fingerprint"] != public_fingerprint(key) or prior["publisher"] != publisher:
            raise ValueError("Local feed publisher changed.")
        revision = prior["revision"]
        previous = {row["id"]: row for row in prior["packages"]}
        receipt = _read_inventory(cache)
        if receipt.get("catalog_sha256") == hashlib.sha256(raw).hexdigest():
            hashes = receipt["archives"]

    entries = _describe_inputs(packages)
    with TemporaryDirectory(dir=settings, prefix="compress-") as scratch:
        stage = Path(scratch)
        pieces = bytearray()
        rows, changed, digests = _stage_local(stage, output, entries, previous, hashes, revision + 1, pieces)
        if changed or previous.keys() != entries.keys():
            revision += 1
    return _finish_local(settings, publisher, key, revision, rows, digests, summary, len(changed), pieces)


def rebuild_torrent(settings, publisher):
    """Recover metadata without another source traversal or recompression."""
    output = settings / "local-feed"
    key = read_key(settings / "signing.key")
    with ordinary_path(output / "catalog.json").open("rb") as f:
        raw = f.read(MAX_CATALOG_BYTES + 1)
    catalog = verify_catalog(raw)
    if catalog["fingerprint"] != public_fingerprint(key) or catalog["publisher"] != publisher:
        raise ValueError("Local feed publisher changed.")
    rows = catalog["packages"]
    pieces = bytearray()
    total = 0
    for index, row in enumerate(rows, 1):
        pieces.extend(check_archive(output / row["path"], row, last=index == len(rows), checkpoint=checkpoint))
        total += row["bytes"]
        if index % 100 == 0:
            print(f"Checked {index}/{len(rows)} ZIPs ({total / 1e9:.2f} GB)", file=sys.stderr, flush=True)
    torrent = make_torrent(raw, key, pieces)
    # A full sync may finish while the immutable prior generation is read.
    # Only commit if its signed catalog is still current.
    checkpoint(force=True)
    with feed_lock(settings):
        with ordinary_path(output / "catalog.json").open("rb") as f:
            if f.read(MAX_CATALOG_BYTES + 1) != raw:
                raise ValueError("Newer feed already installed.")
        write_torrent(output, torrent)
        record_torrent_size(settings, raw, torrent)
    print(f"Verified {len(rows)} ZIPs, {total:,} bytes. Torrent: {len(torrent):,} bytes. No uploads.")


def record_torrent_size(settings, raw, torrent):
    report = settings / "compression.json"
    if not os.path.lexists(report):
        return
    with ordinary_path(report).open("rb") as f:
        saved = json.loads(f.read(MAX_CATALOG_BYTES))
    if saved.get("catalog_sha256") == hashlib.sha256(raw).hexdigest():
        saved.update(torrent_bytes=len(torrent), torrent_sha256=hashlib.sha256(torrent).hexdigest())
        atomic_write_utf8(report, canonical_json(saved).decode("utf-8"))


def feed_lock(settings):
    lease = acquire_lease(settings / "feed.guard", create=True, max_bytes=1)
    if lease is None:
        raise ValueError("Another process is committing the feed.")
    return lease


def main(args=()):
    from owner_inventory import collect_inventory
    from publish_owner import ROOT, SETTINGS, publisher_settings, source_lease

    try:
        checkpoint(force=True)
        settings = publisher_settings(SETTINGS)
        if not settings:
            raise ValueError("Missing publisher.json.")
        if args == ["--torrent-only"]:
            rebuild_torrent(SETTINGS, settings["publisher"])
            return 0
        if args:
            raise ValueError("Unknown arguments.")
        with source_lease(ROOT), TemporaryDirectory(dir=SETTINGS, prefix="inventory-") as scratch:
            print("Checking local trainer and map files...", file=sys.stderr, flush=True)
            packages, summary = collect_inventory(ROOT, Path(scratch), steam_app_ids=None)
            print(f"Preparing {len(packages):,} local ZIPs...", file=sys.stderr, flush=True)
            with feed_lock(SETTINGS):
                report = build_local(SETTINGS, settings["publisher"], packages, summary)
    except KeyboardInterrupt:
        print("Datapack operation stopped.", file=sys.stderr)
        return 130
    except (ValueError, OSError, BadZipFile, LargeZipFile) as exc:
        print(f"Local datapack build failed ({type(exc).__name__}).", file=sys.stderr)
        return 1
    print(canonical_json(report).decode("utf-8"))
    for kind, label in (("map", "Maps"), ("trainer", "Trainers")):
        print(f"{label}: {report['archive_count'][kind]:,} ZIPs, {report['archive_bytes'][kind] / 1e9:.3f} GB")
    note = " No uploads." if not os.path.lexists(SETTINGS / "seed-approval.json") else ""
    print(f"Total including catalog: {report['total_bytes']:,} bytes "
          f"({report['total_bytes'] / 1e9:.3f} GB).{note}")
    print(f"Signed torrent: {report['torrent_bytes']:,} bytes.")
    return 0


if __name__ == "__main__":
    raise SystemExit(main(sys.argv[1:]))
