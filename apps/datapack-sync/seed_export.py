"""Explicit owner opt-in. Project only approved immutable ZIPs into the read-only seed mount."""
import hashlib
import json
import os
from pathlib import Path
import sys
import tempfile
from zipfile import ZIP_DEFLATED, ZipFile, ZipInfo

from trainerctl.files import atomic_write_utf8, ensure_plain_directory
from trainerctl.sync_control import checkpoint
from format import MAX_CATALOG_BYTES, canonical_json, ordinary_path
from publish import public_fingerprint, read_key
from torrent_feed import FILENAME, verify_torrent, write_torrent


SHARE_FILENAME = "Tweakloom-datapack.zip"


def _write_share_kit(settings, catalog):
    """Bundle only the approved descriptor and public instructions, never a folder tree."""
    torrent = catalog["torrent"]
    magnet = f"magnet:?xt=urn:btih:{catalog['info_hash']}&dn=Tweakloom"
    rows = catalog["packages"]
    size = sum(row["bytes"] for row in rows)
    readme = f"""Tweakloom datapack, revision {catalog['revision']}
{len(rows):,} packs, {size / 1e9:.2f} GB for the full collection.

Install selected packs on Windows

1. Extract library.torrent. In Tweakloom, choose View > Manage downloads >
   Open .torrent file. Previewing a local file stays offline.
2. Confirm the publisher fingerprint through a separate trusted channel.
   Select a game for all of its packs, or expand the list to choose
   individual maps and trainers. Review the size and installation folder.
3. Joining the swarm exposes your connection's public IP address to peers.
   Tweakloom can upload pieces while downloading. It stops the transfer
   before installation and does not keep seeding in the background.

Optional seeding

To keep sharing, add library.torrent or the link in magnet.txt to a
BitTorrent client with DHT enabled. Choose a separate download folder.
This can download another copy. Pause or remove it in that client to stop.
Only share content you have permission to distribute.

The magnet identifies the swarm. Tweakloom needs the original signed
library.torrent for installation. Get a fresh file for each new release.
The publisher's VPN does not protect your own connection.

Publisher fingerprint (confirm independently)
{catalog['fingerprint']}

SHA-256 of library.torrent
{hashlib.sha256(torrent).hexdigest()}
"""
    directory = settings.parent / "datapack-share"
    ensure_plain_directory(directory)
    target = directory / SHARE_FILENAME
    if os.path.lexists(target):
        ordinary_path(target)
    with tempfile.TemporaryDirectory(dir=directory) as folder:
        pending = Path(folder) / SHARE_FILENAME
        with pending.open("xb") as stream:
            with ZipFile(stream, "w") as archive:
                for name, content in ((FILENAME, torrent), ("magnet.txt", (magnet + "\n").encode("ascii")),
                                      ("README.txt", readme.encode("ascii"))):
                    # Explicit names and fixed ZIP timestamps exclude local metadata.
                    archive.writestr(ZipInfo(name), content, compress_type=ZIP_DEFLATED)
            stream.flush()
            os.fsync(stream.fileno())
        os.replace(pending, target)
    return target


def rebuild_share_kit(settings, torrent):
    """Regenerate public files only for the currently approved, staged version."""
    catalog = verify_torrent(torrent)
    with ordinary_path(settings.parent / "datapack-seed" / FILENAME).open("rb") as stream:
        if stream.read(len(torrent) + 1) != torrent:
            raise ValueError("Current torrent is not staged.")
    if not _authorized(settings, catalog):
        raise ValueError("Current torrent is not approved.")
    return _write_share_kit(settings, catalog)


def permission(catalog):
    # Personal trainers require fresh approval whenever their contents change.
    return {"fingerprint": catalog["fingerprint"], "packages": {
        row["id"]: row["sha256"] if row["id"].startswith("owner-") else "updates"
        for row in catalog["packages"]}}


def _authorized(settings, catalog):
    if public_fingerprint(read_key(settings / "signing.key")) != catalog["fingerprint"]:
        raise ValueError("Unexpected seed publisher.")
    with ordinary_path(settings / "seed-approval.json").open("rb") as f:
        approved = json.loads(f.read(2 * 1024**2))
    wanted = permission(catalog)
    if (approved["fingerprint"] == wanted["fingerprint"] and
            wanted["packages"].items() <= approved["packages"].items()):
        return approved
    return None


def _copy(source, target, row):
    ensure_plain_directory(target.parent)
    if os.path.lexists(target):
        with ordinary_path(target).open("rb") as stream:
            digest = hashlib.sha256()
            while block := stream.read(1024 * 1024):
                checkpoint()
                digest.update(block)
            if digest.hexdigest() == row["sha256"]:
                return False
    with tempfile.TemporaryDirectory(dir=target.parent) as folder:
        temporary = Path(folder) / "archive"
        digest = hashlib.sha256()
        with ordinary_path(source).open("rb") as src, temporary.open("xb") as dst:
            if os.fstat(src.fileno()).st_size != row["bytes"]:
                raise ValueError("Seed archive size mismatch.")
            while block := src.read(1024 * 1024):
                checkpoint()
                digest.update(block)
                dst.write(block)
            dst.flush()
            os.fsync(dst.fileno())
        if digest.hexdigest() != row["sha256"]:
            raise ValueError("Seed archive hash mismatch.")
        os.replace(temporary, target)
    return True


def publish_metadata(client, bucket, torrent, limit):
    from publish_r2 import _projected_storage, _promote_catalog, _remote_catalog

    catalog = verify_torrent(torrent)
    previous, etag = _remote_catalog(client, bucket, name=FILENAME)
    if previous == torrent:
        return
    if previous is not None:
        old = verify_torrent(previous)
        if old["fingerprint"] != catalog["fingerprint"] or old["revision"] >= catalog["revision"]:
            raise ValueError("Cannot replace a newer, conflicting or foreign torrent.")
    if limit is not None and _projected_storage(client, bucket, [], len(torrent), name=FILENAME) > limit:
        raise ValueError("Insufficient R2 storage budget.")
    _promote_catalog(client, bucket, torrent, etag, name=FILENAME, content_type="application/x-bittorrent")


def stage_approved(settings, torrent, *, approve=None, publish=False):
    policy = settings / "seed-approval.json"
    if approve is None and not os.path.lexists(policy):
        return "off"
    catalog = verify_torrent(torrent)
    if approve is not None:
        if public_fingerprint(read_key(settings / "signing.key")) != catalog["fingerprint"]:
            raise ValueError("Unexpected seed publisher.")
        if approve != hashlib.sha256(torrent).hexdigest():
            raise ValueError("Review the current torrent digest before enabling export.")
        approved = {**permission(catalog), "publish_metadata": publish}
        atomic_write_utf8(policy, canonical_json(approved).decode())
    else:
        approved = _authorized(settings, catalog)
        if approved is None:
            return "approval required"
    directory = settings.parent / "datapack-seed"
    ensure_plain_directory(directory)
    changed = False
    for row in catalog["packages"]:
        checkpoint()
        if _copy(settings / "local-feed" / row["path"], directory / "tweakloom" / row["path"], row):
            changed = True
    # The watcher sees only complete, signed generations.
    checkpoint(force=True)
    # Replacing identical metadata would disconnect peers and recheck every piece.
    # A repaired ZIP still needs a reload even if its descriptor stayed identical.
    descriptor = directory / FILENAME
    if not changed and os.path.lexists(descriptor):
        with ordinary_path(descriptor).open("rb") as f:
            changed = f.read(len(torrent) + 1) != torrent
    if changed or not os.path.lexists(descriptor):
        write_torrent(directory, torrent)
    _write_share_kit(settings, catalog)
    if approved.get("publish_metadata") is True:
        from publish_owner import open_r2, publisher_settings
        config = publisher_settings(settings)
        client, _, limit = open_r2(settings, config)
        try:
            publish_metadata(client, config["bucket"], torrent, limit)
        finally:
            client.close()
        print("Published signed torrent metadata only.", file=sys.stderr)
    return "ready"


def main(args):
    from local_feed import feed_lock
    from publish_owner import SETTINGS

    with feed_lock(SETTINGS):
        if args == ["--disable"]:
            policy = SETTINGS / "seed-approval.json"
            if os.path.lexists(policy):
                ordinary_path(policy).unlink()
            print("Future exports disabled. Stop the seeder separately to stop sharing.")
            return
        with ordinary_path(SETTINGS / "local-feed" / FILENAME).open("rb") as f:
            raw = f.read(MAX_CATALOG_BYTES + 1)
        catalog = verify_torrent(raw)
        if not args:
            print("Publisher fingerprint:", catalog["fingerprint"])
            print("Torrent SHA-256:", hashlib.sha256(raw).hexdigest())
            print("Packages:", len(catalog["packages"]), "Personal trainers:",
                  sum(row["id"].startswith("owner-") for row in catalog["packages"]))
            print("No export performed. Check distribution rights before approving.")
        elif args == ["--share-kit"]:
            rebuild_share_kit(SETTINGS, raw)
            print(f"Approved sharing files ready in .workbench/datapack-share/{SHARE_FILENAME}")
        elif len(args) == 2 and args[0] in ("--approve", "--approve-and-publish-metadata"):
            print("Seed export:", stage_approved(SETTINGS, raw, approve=args[1],
                  publish=args[0] == "--approve-and-publish-metadata"))
        else:
            raise ValueError("Invalid seed export arguments.")


if __name__ == "__main__":
    try:
        main(sys.argv[1:])
    except (OSError, ValueError, TypeError, KeyError, AttributeError):
        sys.exit("Seed export unavailable. Check the signed feed, approval and disk space.")
