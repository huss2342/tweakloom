"""Separate HTTPS companion. The desktop communicates with it over local stdin/stdout."""
from __future__ import annotations

from copy import deepcopy
import json
import os
from pathlib import Path
import re
import shutil
import subprocess
import sys
from tempfile import TemporaryDirectory

# The bundled interpreter already has the project source on its search path.
# Source development uses the same import locations without shell expansion.
PROJECT = Path(__file__).absolute().parents[2]
sys.path.insert(0, str(PROJECT / "src"))
sys.path.insert(0, str(Path(__file__).absolute().parent))

from trainerctl.files import ensure_plain_directory, require_plain_path
from trainerctl.library_covers import acquire_lease
from trainerctl.library_layout import HARVEST_LOCK, SYNC_GUARD, SYNC_GUARD_MAX_BYTES, SYNC_LEASE_ENV
from trainerctl.mod_store import ModStoreError

from format import extract_package, verify_catalog
from planner import plan
from store import (clear_refresh, digest, health, hex_id, managed_root, pending_refresh, publish_state,
                   queue_refresh, reclaim, source_pins, stage_object, state_at)
from transport import fetch_catalog, fetch_package, normalize_catalog_url

# Keep in step with datapack-ipc.cjs. A catalog can have 10,000 IDs of 64 bytes each.
MAX_REQUEST = 4 * 1024 * 1024
TRAINER_STAGING_BYTES = 65 * 1024 * 1024
CATALOG_READY = frozenset({"installed", "all", "custom"})
OFFICIAL_KEYS = {
    "https://tweakloom-datapacks.pages.dev/catalog.json":
        "0efd5318b19a1e62f699691267277c0a575e27ef16d904f1d3e06fb19fd0e7cd",
}
REQUEST_FIELDS = frozenset({"operation", "url", "fingerprint", "mode", "selected", "kinds",
                            "excluded_games", "excluded_packages",
                            "repairs", "removals", "verify", "steam_ids", "scan_complete", "token", "offline"})


class SyncError(ValueError):
    def __init__(self, code):
        self.code = code
        super().__init__(code)


def read_request(stream):
    data = stream.read(MAX_REQUEST + 1)
    if not data or len(data) > MAX_REQUEST:
        raise SyncError("BAD_REQUEST")
    value = json.loads(data)
    if not isinstance(value, dict) or value.keys() - REQUEST_FIELDS:
        raise SyncError("BAD_REQUEST")
    return value


def source_list(state):
    pins = source_pins(state)
    return [{"url": row["url"], "publisher": row["publisher"], "fingerprint": fingerprint,
             "active": pins.get(row["url"]) == [fingerprint],
             "installed": len(row["packages"])} for fingerprint, row in state["sources"].items()]


def get_catalog(request, read_catalog):
    try:
        url = normalize_catalog_url(request.get("url"))
    except (TypeError, ValueError) as exc:
        raise SyncError("BAD_URL") from exc
    try:
        raw = read_catalog(url)
    except (OSError, ValueError) as exc:
        raise SyncError("CATALOG_UNAVAILABLE") from exc
    try:
        return url, verify_catalog(raw)
    except (TypeError, ValueError) as exc:
        raise SyncError("CATALOG_INVALID") from exc


def _choices(request, name, default):
    value = request.get(name, default)
    if not isinstance(value, list) or len(value) > 10000 or any(not isinstance(item, str) or len(item) > 128 for item in value):
        raise SyncError("BAD_REQUEST")
    return value


def preview(root, before, url, catalog, request):
    fingerprint = catalog["fingerprint"]
    prior = before["sources"].get(fingerprint)
    if prior and (catalog["revision"] < prior["revision"]
                  or (catalog["revision"] == prior["revision"] and catalog["digest"] != prior["digest"])):
        raise SyncError("CATALOG_ROLLBACK")
    versions = prior.get("versions", {}) if prior else {}
    for row in catalog["packages"]:
        latest = versions.get(row["id"])
        if latest and (row["game_id"] != latest["game_id"] or row["kind"] != latest["kind"]
                       or row["version"] < latest["version"] or
                       (row["version"] == latest["version"] and row["sha256"] != latest["sha256"])):
            raise SyncError("CATALOG_ROLLBACK")
    claimed = request.get("fingerprint")
    if claimed not in (None, "") and (not hex_id(claimed) or claimed != fingerprint):
        raise SyncError("KEY_MISMATCH")
    active_keys = set(source_pins(before).get(url, ()))
    if not active_keys and url in OFFICIAL_KEYS:
        active_keys = {OFFICIAL_KEYS[url]}
    known_key = active_keys == {fingerprint}
    key_changed = bool(active_keys) and not known_key
    manually_verified = claimed == fingerprint
    verification_required = key_changed and not manually_verified
    mode = request.get("mode", "installed")
    verify = request.get("verify", False)
    scan_complete = request.get("scan_complete", False)
    if not isinstance(mode, str) or mode not in CATALOG_READY or type(verify) is not bool or type(scan_complete) is not bool:
        raise SyncError("BAD_REQUEST")
    ids = set(_choices(request, "steam_ids", []))
    if any(re.fullmatch(r"[1-9][0-9]{0,19}", item) is None for item in ids):
        raise SyncError("BAD_REQUEST")
    repairs = _choices(request, "repairs", [])
    removals = _choices(request, "removals", [])
    inspect = set(repairs) | set(removals)
    receipts = {key: {**row, "health": health(root, row, verify=verify or key in inspect)}
                for key, row in (prior["packages"].items() if prior else ())}
    try:
        result = plan(catalog, installed_steam_ids=ids, scan_complete=scan_complete, receipts=receipts,
                      mode=mode, selected=_choices(request, "selected", []),
                      kinds=_choices(request, "kinds", ["trainer", "map"]), repairs=repairs, removals=removals,
                      excluded_games=_choices(request, "excluded_games", []),
                      excluded_packages=_choices(request, "excluded_packages", []))
    except (TypeError, ValueError) as exc:
        raise SyncError("BAD_REQUEST") from exc
    # The portable trainer inside its outer package is expanded by the
    # offline store. Budget the importer's upper bound for that extra copy.
    result["disk_bytes"] += TRAINER_STAGING_BYTES * sum(
        entry["kind"] == "trainer" and entry["action"] != "remove" for entry in result["actions"]
    )
    result["refresh_pending"] = pending_refresh(root, before) is not None
    # The same catalog payload can be signed by a different key. Bind the
    # exact key and verification mode to the user's installation review.
    token = digest([url, fingerprint, catalog["digest"], manually_verified,
                    verification_required, before, result, sorted(ids)])
    return {**result, "publisher": catalog["publisher"], "fingerprint": fingerprint,
            "trusted": manually_verified or known_key, "key_changed": verification_required,
            "verification_required": verification_required, "token": token}


def refresh(project):
    env = {**os.environ, SYNC_LEASE_ENV: str(os.getpid())}
    process = subprocess.run(
        [sys.executable, "-I", "-S", str(project / "tools/refresh_library.py"), "--after-sync", "--json"],
        cwd=project, env=env, timeout=300, capture_output=True, check=False,
    )
    return process.returncode == 0


def settle_refresh(project, root, retired, run_refresh):
    try:
        refreshed = run_refresh(project)
    except (OSError, subprocess.TimeoutExpired):
        refreshed = False
    preserved = 0
    for receipt in retired:
        try:
            preserved += not refreshed or not reclaim(root, receipt)
        except OSError:
            preserved += 1
    if refreshed:
        clear_refresh(root)
    return refreshed, preserved


def apply(project, root, before, url, catalog, request, read_package, run_refresh):
    reviewed = preview(root, before, url, catalog, request)
    if reviewed["verification_required"]:
        raise SyncError("TRUST_REQUIRED")
    if not hex_id(request.get("token")) or request["token"] != reviewed["token"]:
        raise SyncError("PREVIEW_CHANGED")
    if not reviewed["actions"] and not reviewed["refresh_pending"]:
        return {"ok": True, "applied": 0, "preserved": 0, "refreshed": True}
    if catalog["fingerprint"] not in before["sources"] and len(before["sources"]) >= 64:
        raise SyncError("TOO_MANY_SOURCES")
    offline = request.get("offline", False)
    pins = source_pins(before)
    if not offline and url not in pins and len(pins) >= 64:
        raise SyncError("TOO_MANY_SOURCES")
    ensure_plain_directory(root / "staging")
    ensure_plain_directory((root.parent / SYNC_GUARD).parent)
    lease = acquire_lease(root.parent / SYNC_GUARD, create=True, max_bytes=SYNC_GUARD_MAX_BYTES)
    if lease is None:
        raise SyncError("LIBRARY_BUSY")
    with lease:
        try:
            require_plain_path(root.parent / HARVEST_LOCK)
        except FileNotFoundError:
            pass
        else:
            raise SyncError("LIBRARY_BUSY")
        if state_at(root) != before:
            raise SyncError("PREVIEW_CHANGED")
        waiting = pending_refresh(root, before)
        preserved = 0
        if waiting is not None:
            refreshed, preserved = settle_refresh(project, root, waiting, run_refresh)
            if not reviewed["actions"] or not refreshed:
                return {"ok": True, "applied": 0, "preserved": preserved, "refreshed": refreshed}
        # Space includes the archives and their full staged unpacking. Package
        # verification admits actual sizes before a result reaches library readers.
        if shutil.disk_usage(root).free < reviewed["download_bytes"] + reviewed["disk_bytes"]:
            raise SyncError("DISK_SPACE")
        state = deepcopy(before)
        fingerprint = catalog["fingerprint"]
        source = state["sources"].setdefault(fingerprint, {"packages": {}})
        source.update(url=url, publisher=catalog["publisher"], revision=catalog["revision"], digest=catalog["digest"])
        if not offline:
            # A second URL serving the same publisher can share the installed
            # receipts, while the original URL keeps its own remembered key.
            state["pins"] = {**pins, url: [fingerprint]}
        versions = source.setdefault("versions", {})
        version_fields = ("game_id", "kind", "version", "sha256")
        for key, receipt in source["packages"].items():
            versions.setdefault(key, {field: receipt[field] for field in version_fields})
        by_id = {row["id"]: row for row in catalog["packages"]}
        old, new = [], []
        try:
            with TemporaryDirectory(dir=root / "staging", prefix="sync-") as working:
                work = Path(working)
                for index, action in enumerate(reviewed["actions"]):
                    key = action["id"]
                    if key in source["packages"]:
                        old.append(source["packages"].pop(key))
                    if action["action"] == "remove":
                        continue
                    row = by_id[key]
                    archive, staged = work / f"{index}.zip", work / f"{index}-files"
                    try:
                        read_package(url, row, archive)
                        files = extract_package(archive, staged, row)
                        if row["kind"] == "trainer":
                            from trainerctl.mod_store import stage_managed_trainer
                            files = stage_managed_trainer(staged, fingerprint, row, files)
                    except (OSError, ValueError, ModStoreError) as exc:
                        raise SyncError("PACKAGE_INVALID") from exc
                    source["packages"][key] = stage_object(root, staged, row, files)
                    versions[key] = {field: row[field] for field in version_fields}
                    new.append(source["packages"][key])
                    archive.unlink()
            if len(versions) > 10000:
                raise SyncError("TOO_MANY_PACKAGES")
            queue_refresh(root, state, old)
            publish_state(root, state)
        except (OSError, ValueError):
            for receipt in new:
                try:
                    reclaim(root, receipt)
                except OSError:
                    pass  # An unreferenced staged object remains invisible to readers.
            raise

        refreshed, left = settle_refresh(project, root, old, run_refresh)
        return {"ok": True, "applied": len(reviewed["actions"]), "preserved": preserved + left, "refreshed": refreshed}


def execute(project, request, *, read_catalog=fetch_catalog, read_package=fetch_package, run_refresh=refresh):
    root = managed_root(project)
    before = state_at(root)
    operation = request.get("operation")
    if operation == "sources":
        return {"ok": True, "sources": source_list(before)}
    if operation not in ("preview", "apply"):
        raise SyncError("BAD_REQUEST")
    offline = request.get("offline", False)
    if type(offline) is not bool:
        raise SyncError("BAD_REQUEST")
    if offline:
        fingerprint = request.get("fingerprint")
        source = before["sources"].get(fingerprint) if hex_id(fingerprint) else None
        if source is None or request.get("repairs"):
            raise SyncError("BAD_REQUEST")
        url = source["url"]
        catalog = {**source, "fingerprint": fingerprint, "packages": []}
        request = {**request, "mode": "custom", "selected": [], "kinds": [],
                   "steam_ids": [], "scan_complete": False}
    else:
        url, catalog = get_catalog(request, read_catalog)
    if operation == "preview":
        return {"ok": True, **preview(root, before, url, catalog, request)}
    return apply(project, root, before, url, catalog, request, read_package, run_refresh)


def main():
    try:
        response = execute(PROJECT, read_request(sys.stdin.buffer))
    except SyncError as error:
        response = {"ok": False, "code": error.code}
    except (OSError, TypeError, ValueError, subprocess.SubprocessError):
        response = {"ok": False, "code": "SYNC_FAILED"}
    print(json.dumps(response, ensure_ascii=True, separators=(",", ":")), flush=True)
    return 0 if response["ok"] else 2


if __name__ == "__main__":
    sys.exit(main())
