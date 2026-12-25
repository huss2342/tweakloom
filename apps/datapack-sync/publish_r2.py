"""Publish the author's explicit inventory to an R2 bucket via a supplied S3 client."""
from __future__ import annotations

import hashlib
import json
import os
import re
from contextlib import closing
from pathlib import Path
from tempfile import NamedTemporaryFile, TemporaryDirectory
from zipfile import ZipFile

from format import (
    CHUNK, END_RECORD, INVENTORY_NAME, MAX_CATALOG_BYTES, MAX_FILES, MAX_INVENTORY_BYTES, MAX_NUMBER, OPTIONAL_ROW_KEYS,
    canonical_json, immutable_path, ordinary_path, package_inventory, sign_catalog, validate_row, verify_catalog,
)
from package_writer import CachedPinImage, PACKAGE_FIELDS, file_entries, write_package
from publish import public_fingerprint


CATALOG = "catalog.json"
CATALOG_CACHE = "no-cache, max-age=0, must-revalidate"
PACK_CACHE = "public, max-age=31536000, immutable"
INPUT_FIELDS = (PACKAGE_FIELDS - {"version"}) | {"files"}
SHA256 = re.compile(r"[0-9a-f]{64}")


def _error_code(exc):
    response = getattr(exc, "response", {})
    return response.get("Error", {}).get("Code") if isinstance(response, dict) else None


def _remote_catalog(client, bucket, *, name=CATALOG):
    try:
        response = client.get_object(Bucket=bucket, Key=name)
    except Exception as exc:
        if _error_code(exc) in {"NoSuchKey", "NotFound", "404"}:
            return None, None
        raise ValueError("Could not read the current R2 catalog.") from exc

    try:
        with closing(response["Body"]) as body:
            raw = body.read(MAX_CATALOG_BYTES + 1)
        etag = response.get("ETag")
        if not isinstance(etag, str) or not re.fullmatch(r'"[^",\s]+"', etag):
            raise ValueError("R2 did not provide a catalog ETag.")
        return raw, etag
    except Exception as exc:
        raise ValueError("Could not read the current R2 catalog and ETag.") from exc


def _describe_inputs(packages):
    entries = {}
    for item in packages:
        if not isinstance(item, dict) or not INPUT_FIELDS <= item.keys() <= INPUT_FIELDS | OPTIONAL_ROW_KEYS:
            raise ValueError("Invalid R2 package specification.")
        metadata = {name: value for name, value in item.items() if name != "files"}
        identifier = metadata["id"]
        row = {**metadata, "version": 1, "bytes": END_RECORD.size, "expanded_bytes": 1, "sha256": "0" * 64,
               "path": immutable_path(identifier, 1, "0" * 64)}
        validate_row(row)
        files = item["files"]
        if (identifier in entries or not isinstance(files, dict) or not 1 <= len(files) < MAX_FILES
                or not all(isinstance(name, str) and (isinstance(source, Path) or (
                    isinstance(source, CachedPinImage) and name == f"map/assets/{source.path.name}"))
                    for name, source in files.items())):
            raise ValueError("Invalid or repeated R2 package inventory.")
        entries[identifier] = metadata, files
    return entries


def _content_digest(metadata, files):
    return hashlib.sha256(canonical_json({"metadata": metadata, "files": files})).hexdigest()


def _inventory_path(stage_parent, bucket, fingerprint):
    suffix = hashlib.sha256(canonical_json([bucket, fingerprint])).hexdigest()
    return stage_parent / f"inventory-{suffix}.json"


def _read_inventory(path):
    try:
        with ordinary_path(path).open("rb") as stream:
            raw = stream.read(MAX_CATALOG_BYTES + 1)
        if len(raw) > MAX_CATALOG_BYTES:
            return {}
        value = json.loads(raw)
        if (not isinstance(value, dict) or value.keys() != {"revision", "catalog_sha256", "archives"}
                or type(value["revision"]) is not int or not 1 <= value["revision"] <= MAX_NUMBER
                or not isinstance(value["catalog_sha256"], str) or not SHA256.fullmatch(value["catalog_sha256"])):
            return {}
        archives = value["archives"]
        if (not isinstance(archives, dict) or len(archives) > 10_000
                or any(not SHA256.fullmatch(key) or not isinstance(digest, str) or not SHA256.fullmatch(digest)
                       for key, digest in archives.items())):
            return {}
        return value
    except (OSError, ValueError, RecursionError):
        return {}


def _save_inventory(path, inventory):
    # Private cache and rollback checkpoint. The signed catalog remains authoritative.
    temporary = None
    try:
        if path.exists() or path.is_symlink():
            ordinary_path(path)
        with NamedTemporaryFile(dir=path.parent, prefix=".inventory-", delete=False) as stream:
            temporary = Path(stream.name)
            stream.write(canonical_json(inventory))
        os.replace(temporary, path)
    except (OSError, ValueError):
        pass
    finally:
        if temporary is not None:
            try:
                temporary.unlink(missing_ok=True)
            except OSError:
                pass


def _build_archive(stage, metadata, files, manifest):
    row = write_package(stage, metadata, files)
    with ZipFile(stage / row["path"]) as archive, archive.open(INVENTORY_NAME) as inventory:
        if inventory.read(MAX_INVENTORY_BYTES + 1) != canonical_json(manifest):
            raise ValueError("A source file changed during R2 publication staging.")
    return row


def _stage_packages(stage, entries, previous, receipt, revision):
    rows, new, next_receipt = [], [], {}
    for identifier, (metadata, files) in sorted(entries.items()):
        old = previous.get(identifier)
        if not old:
            # New packs have no cached content to compare. Use the hashes
            # already computed and checked by the ZIP writer.
            row = write_package(stage, {**metadata, "version": revision}, files)
            with ZipFile(stage / row["path"]) as archive:
                manifest = json.loads(archive.read(INVENTORY_NAME))
            next_receipt[row["sha256"]] = _content_digest(metadata, manifest["files"])
            rows.append(row)
            new.append(row)
            continue
        if any(old[name] != metadata[name] for name in ("game_id", "kind")):
            raise ValueError("An existing R2 package ID cannot change its game or content type.")
        version = old["version"]
        identity = {"schema": 1, "id": identifier, "game_id": metadata["game_id"],
                    "kind": metadata["kind"], "version": version}
        names = sorted(files)
        manifest = {**identity, "files": [{"path": name, "bytes": 1, "sha256": "0" * 64} for name in names]}
        package_inventory(manifest, {**metadata, "version": version})
        manifest["files"] = file_entries(files)
        digest = _content_digest(metadata, manifest["files"])

        row = None
        if all(old.get(name) == metadata.get(name) for name in (INPUT_FIELDS - {"files"}) | OPTIONAL_ROW_KEYS):
            recorded = receipt.get(old["sha256"])
            if recorded == digest:
                row = old
            elif recorded is None:
                candidate = _build_archive(stage, {**metadata, "version": version}, files, manifest)
                if candidate == old:
                    row = old

        if row is None:
            row = _build_archive(stage, {**metadata, "version": revision}, files, {**manifest, "version": revision})
            new.append(row)
        rows.append(row)
        next_receipt[row["sha256"]] = digest
    return rows, new, next_receipt


def _same_archive(client, bucket, row):
    response = client.get_object(Bucket=bucket, Key=row["path"])
    with closing(response["Body"]) as body:
        if response["ContentLength"] != row["bytes"]:
            return False
        remaining = row["bytes"]
        digest = hashlib.sha256()
        while remaining and (chunk := body.read(min(CHUNK, remaining))):
            remaining -= len(chunk)
            digest.update(chunk)
        return not remaining and not body.read(1) and digest.hexdigest() == row["sha256"]


def _upload_archive(client, bucket, stage, row):
    with ordinary_path(stage / row["path"]).open("rb") as body:
        try:
            client.put_object(Bucket=bucket, Key=row["path"], Body=body, ContentLength=row["bytes"],
                              ContentType="application/zip", CacheControl=PACK_CACHE, IfNoneMatch="*")
            return
        except Exception as exc:
            # A previous publication or an upload with a lost response may have committed.
            try:
                if _same_archive(client, bucket, row):
                    return
            except Exception:
                pass
            raise ValueError("Could not create or verify an immutable R2 archive.") from exc


def _promote_catalog(client, bucket, raw, etag, *, name=CATALOG, content_type="application/json"):
    condition = {"IfNoneMatch": "*"} if etag is None else {"IfMatch": etag}
    try:
        client.put_object(Bucket=bucket, Key=name, Body=raw, ContentLength=len(raw),
                          ContentType=content_type, CacheControl=CATALOG_CACHE, **condition)
    except Exception as exc:
        # A lost success and a genuine compare failure can look alike to the caller.
        try:
            current, _ = _remote_catalog(client, bucket, name=name)
            if current == raw:
                return
        except ValueError:
            pass
        raise ValueError("The R2 catalog changed or could not be committed. Rerun publication.") from exc

    current, _ = _remote_catalog(client, bucket, name=name)
    if current != raw:
        raise ValueError("The committed R2 catalog could not be verified. Rerun publication.")


def _projected_storage(client, bucket, archives, catalog_bytes, *, name=CATALOG):
    new_paths = {row["path"]: row["bytes"] for row in archives}
    total = catalog_bytes
    try:
        paginator = client.get_paginator("list_objects_v2")
        for page in paginator.paginate(Bucket=bucket):
            for item in page.get("Contents", ()):
                if item["Key"] != name:
                    total += item["Size"]
                new_paths.pop(item["Key"], None)
    except Exception as exc:
        raise ValueError("Could not measure the existing R2 bucket storage.") from exc
    return total + sum(new_paths.values())


def publish_inventory(client, bucket, publisher, packages, key, *, stage_parent, dry_run=False,
                      allow_withdrawals=False, allow_empty=False, storage_limit=None):
    """Stage an exact inventory, create changed archives, then conditionally promote the signed catalog.

    Packages contain the stable metadata fields from the local exporter without
    a version, plus a mapping from admitted payload paths to source Paths.
    Dry runs only read R2. Publishing an empty feed or withdrawing packages
    requires explicit operator intent.
    """
    if not isinstance(packages, list) or len(packages) > 10_000:
        raise ValueError("Invalid R2 package inventory.")
    if storage_limit is not None and (type(storage_limit) is not int or storage_limit < 1):
        raise ValueError("Invalid R2 storage limit.")
    if not packages and not dry_run and allow_empty is not True:
        raise ValueError("Refusing to publish an empty R2 inventory without explicit approval.")
    entries = _describe_inputs(packages)
    fingerprint = public_fingerprint(key)
    stage_parent = ordinary_path(Path(stage_parent), directory=True)
    receipt_path = _inventory_path(stage_parent, bucket, fingerprint)
    receipt = _read_inventory(receipt_path)
    raw, etag = _remote_catalog(client, bucket)
    previous, current_revision = {}, 0
    if raw is not None:
        catalog = verify_catalog(raw)
        if catalog["fingerprint"] != fingerprint:
            raise ValueError("The current R2 catalog uses a different signing key.")
        if catalog["publisher"] != publisher:
            raise ValueError("The current R2 catalog uses a different publisher name.")
        previous = {row["id"]: row for row in catalog["packages"]}
        current_revision = catalog["revision"]
        previous_revision = receipt.get("revision", 0)
        if current_revision < previous_revision:
            raise ValueError("The current R2 catalog is older than the last verified publication.")
        if current_revision == previous_revision and hashlib.sha256(raw).hexdigest() != receipt["catalog_sha256"]:
            raise ValueError("The current R2 catalog differs from the last verified copy of that revision.")
    else:
        if receipt:
            raise ValueError("The R2 catalog is missing after a verified publication. Restore the latest catalog before retrying.")
        sign_catalog({"schema": 1, "publisher": publisher, "revision": 1, "packages": []}, key)

    # A changed version always takes its publication revision. Reappearing IDs
    # therefore move past every version issued by this publisher before withdrawal.
    revision = max(current_revision, max((row["version"] for row in previous.values()), default=0)) + 1
    withdrawn = sorted(previous.keys() - entries.keys())
    if withdrawn and not dry_run and allow_withdrawals is not True:
        raise ValueError("This R2 inventory would withdraw published packs. Review it and explicitly allow withdrawals.")
    projected = None
    with TemporaryDirectory(prefix=".r2-publication-", dir=stage_parent) as scratch:
        stage = Path(scratch)
        rows, new, next_archives = _stage_packages(stage, entries, previous, receipt.get("archives", {}), revision)
        update = raw is None or bool(new or withdrawn)
        published_revision = revision if update else current_revision
        if update:
            candidate = sign_catalog({"schema": 1, "publisher": publisher, "revision": revision, "packages": rows}, key)
        if dry_run or (update and storage_limit is not None):
            projected = _projected_storage(client, bucket, new, len(candidate if update else raw))
        if update:
            if not dry_run and storage_limit is not None and projected > storage_limit:
                raise ValueError(f"R2 bucket would reach {projected:,} bytes, above the configured limit of {storage_limit:,}.")
            if not dry_run:
                for row in new:
                    _upload_archive(client, bucket, stage, row)
                _promote_catalog(client, bucket, candidate, etag)
                raw = candidate
        if not dry_run:
            next_receipt = {"revision": published_revision, "catalog_sha256": hashlib.sha256(raw).hexdigest(),
                            "archives": next_archives}
            if next_receipt != receipt:
                _save_inventory(receipt_path, next_receipt)

    return {"revision": published_revision, "fingerprint": fingerprint,
            "changed": [row["id"] for row in new], "withdrawn": withdrawn, "packages": len(rows),
            "download_bytes": sum(row["bytes"] for row in rows), "published": update and not dry_run,
            **({"projected_bucket_bytes": projected} if projected is not None else {})}
