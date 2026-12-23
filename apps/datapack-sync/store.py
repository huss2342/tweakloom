"""Receipt-owned datapack state and immutable package objects."""
from __future__ import annotations

import hashlib
import json
import os
from pathlib import Path, PurePosixPath
import re
import stat
from uuid import uuid4

from trainerctl.files import atomic_write_utf8, ensure_plain_directory, reject_link, require_plain_path

STATE_LIMIT = 32 * 1024 * 1024
INVENTORY_LIMIT = 16 * 1024 * 1024
HEX = re.compile(r"[0-9a-f]{64}")
PACKAGE_ID = re.compile(r"[a-z0-9]+(?:-[a-z0-9]+)*")
RECEIPT = ".receipt.json"


def encoded(value):
    return json.dumps(value, ensure_ascii=True, sort_keys=True, separators=(",", ":")).encode("ascii")


def digest(value):
    return hashlib.sha256(encoded(value)).hexdigest()


def text_file(path, limit):
    require_plain_path(path)
    info = path.lstat()
    if not stat.S_ISREG(info.st_mode) or info.st_nlink != 1 or not 0 < info.st_size <= limit:
        raise ValueError("Invalid local datapack file")
    with path.open("rb") as stream:
        raw = stream.read(limit + 1)
    if len(raw) > limit:
        raise ValueError("Local datapack file is too large")
    return raw


def hex_id(value):
    return isinstance(value, str) and HEX.fullmatch(value) is not None


def managed_root(project):
    return Path(project) / "data/library/_datapacks"


def source_pins(state):
    if "pins" in state:
        return state["pins"]
    # Older receipt files implicitly associated a key with its latest URL.
    # Retain ambiguous legacy bindings until the user confirms the right key.
    pins = {}
    for fingerprint, source in state["sources"].items():
        pins.setdefault(source["url"], []).append(fingerprint)
    return pins


def state_at(root):
    try:
        raw = text_file(root / "installed.json", STATE_LIMIT)
    except FileNotFoundError:
        return {"schema": 1, "sources": {}}
    state = json.loads(raw)
    if (not isinstance(state, dict) or set(state) - {"schema", "sources", "pins"} or state.get("schema") != 1
            or not isinstance(state.get("sources"), dict) or len(state["sources"]) > 64):
        raise ValueError("Invalid datapack state")
    pins = state.get("pins", {})
    if (not isinstance(pins, dict) or len(pins) > 64 or any(
            not isinstance(keys, list) or not 1 <= len(keys) <= 64
            or any(not hex_id(key) or key not in state["sources"] for key in keys)
            for keys in pins.values())):
        raise ValueError("Invalid datapack key bindings")
    objects = set()
    for fingerprint, source in state["sources"].items():
        if (not hex_id(fingerprint) or not isinstance(source, dict)
                or set(source) - {"url", "publisher", "revision", "digest", "packages", "versions"}
                or not {"url", "publisher", "revision", "digest", "packages"} <= source.keys()
                or not hex_id(source["digest"]) or type(source["revision"]) is not int
                or source["revision"] < 1 or not isinstance(source["url"], str)
                or not isinstance(source["publisher"], str) or not isinstance(source["packages"], dict)):
            raise ValueError("Invalid datapack source record")
        versions = source.get("versions", {})
        if (not isinstance(versions, dict) or len(versions) > 10000 or any(
                not isinstance(row, dict) or set(row) != {"version", "sha256", "game_id", "kind"}
                or type(row["version"]) is not int or row["version"] < 1 or not hex_id(row["sha256"])
                or not isinstance(row["game_id"], str) or row["kind"] not in ("map", "trainer")
                for row in versions.values())):
            raise ValueError("Invalid datapack version history")
        for package_id, receipt in source["packages"].items():
            if (not isinstance(receipt, dict) or PACKAGE_ID.fullmatch(package_id) is None
                    or receipt.get("id") != package_id or not all(hex_id(receipt.get(field))
                        for field in ("sha256", "object", "inventory"))
                    or receipt["object"] in objects):
                raise ValueError("Invalid datapack package record")
            objects.add(receipt["object"])
    return state


def publish_state(root, state):
    if len(state["sources"]) > 64:
        raise ValueError("Too many datapack sources")
    raw = encoded(state)
    if len(raw) + 1 > STATE_LIMIT:
        raise ValueError("Too many installed datapacks")
    atomic_write_utf8(root / "installed.json", raw.decode("ascii") + "\n")


def queue_refresh(root, state, retired):
    record = {"state": digest(state), "retired": [{key: row[key] for key in ("object", "inventory")} for row in retired]}
    atomic_write_utf8(root / "refresh-pending.json", encoded(record).decode("ascii") + "\n")


def pending_refresh(root, state):
    try:
        record = json.loads(text_file(root / "refresh-pending.json", STATE_LIMIT))
    except FileNotFoundError:
        return None
    if (not isinstance(record, dict) or set(record) != {"state", "retired"} or not hex_id(record["state"])
            or not isinstance(record["retired"], list) or len(record["retired"]) > 10000
            or any(not isinstance(row, dict) or set(row) != {"object", "inventory"}
                   or not all(hex_id(value) for value in row.values()) for row in record["retired"])):
        raise ValueError("Invalid datapack refresh record")
    if record["state"] != digest(state):
        return None  # Interrupted before the new state became active.
    active = {row["object"] for source in state["sources"].values() for row in source["packages"].values()}
    if any(row["object"] in active for row in record["retired"]):
        raise ValueError("An active datapack cannot be retired")
    return record["retired"]


def clear_refresh(root):
    marker = root / "refresh-pending.json"
    text_file(marker, STATE_LIMIT)
    marker.unlink()


def object_path(root, receipt):
    name = receipt.get("object")
    if not hex_id(name):
        raise ValueError("Invalid datapack object ID")
    return root / "objects" / name


def inventory_path(path):
    item = PurePosixPath(path)
    return (item.as_posix() == path and not item.is_absolute() and ".." not in item.parts
            and "." not in item.parts and ":" not in path and "\\" not in path
            and path != RECEIPT and bool(item.parts))


def _inventory(root, receipt, folder=None):
    if folder is None:
        folder = object_path(root, receipt)
    raw = text_file(folder / RECEIPT, INVENTORY_LIMIT)
    if hashlib.sha256(raw).hexdigest() != receipt["inventory"]:
        raise ValueError("Datapack file record changed")
    files = json.loads(raw)
    if not isinstance(files, dict) or not files or any(not inventory_path(k) or not hex_id(v) for k, v in files.items()):
        raise ValueError("Invalid datapack file record")
    return folder, files


def _hash(path):
    with path.open("rb") as stream:
        return hashlib.file_digest(stream, "sha256").hexdigest()


def _audit(root, receipt, *, verify, folder=None):
    folder, files = _inventory(root, receipt, folder)
    if not verify:
        return folder, files
    files_seen = set()
    parents = {PurePosixPath(member).parent.as_posix() for member in files}
    parents |= {path.as_posix() for member in parents for path in PurePosixPath(member).parents}
    pending = [folder]
    while pending:
        here = pending.pop()
        with os.scandir(here) as children:
            for item in children:
                path = Path(item.path)
                reject_link(path)
                name = path.relative_to(folder).as_posix()
                # Windows DirEntry.stat() may report zero for the link count.
                info = path.lstat()
                if stat.S_ISDIR(info.st_mode) and name in parents:
                    pending.append(path)
                elif (stat.S_ISREG(info.st_mode) and info.st_nlink == 1
                      and (name == RECEIPT or (name in files and _hash(path) == files[name]))):
                    files_seen.add(name)
                else:
                    raise ValueError("Managed datapack has local changes")
    if files_seen != files.keys() | {RECEIPT}:
        raise FileNotFoundError("Managed datapack file missing")
    return folder, files


def health(root, receipt, *, verify=False):
    try:
        _audit(root, receipt, verify=verify)
    except FileNotFoundError:
        return "missing"
    except (OSError, ValueError):
        return "changed"
    return "ok"


def stage_object(root, staged, package, files):
    # The extraction directory belongs to this operation. Publish an independently
    # named object so a reinstall never overwrites bytes referenced by older pages.
    info = encoded(files)
    if len(info) > INVENTORY_LIMIT:
        raise ValueError("Datapack contains too many files")
    receipt = {**package, "object": uuid4().hex + uuid4().hex,
               "inventory": hashlib.sha256(info).hexdigest()}
    with (staged / RECEIPT).open("xb") as stream:
        stream.write(info)
        stream.flush()
        os.fsync(stream.fileno())
    destination = object_path(root, receipt)
    ensure_plain_directory(destination.parent)
    if destination.exists():
        raise ValueError("Datapack object already exists")
    staged.rename(destination)
    return receipt


def reclaim(root, receipt):
    """Reclaim an inactive object only when the entire recorded tree still matches."""
    try:
        prior, files = _audit(root, receipt, verify=True)
    except (OSError, ValueError):
        return False
    trash = root / "retired" / receipt["object"]
    ensure_plain_directory(trash.parent)
    if trash.exists():
        return False
    prior.rename(trash)
    try:
        _audit(root, receipt, verify=True, folder=trash)
    except (OSError, ValueError):
        if not prior.exists():
            trash.rename(prior)
        return False
    directories = set()
    for name in files.keys() | {RECEIPT}:
        member = trash.joinpath(*PurePosixPath(name).parts)
        require_plain_path(member)
        expected = receipt["inventory"] if name == RECEIPT else files[name]
        info = member.lstat()
        if not stat.S_ISREG(info.st_mode) or info.st_nlink != 1 or _hash(member) != expected:
            return False
        member.unlink()
        directories.update(parent for parent in member.parents if parent.is_relative_to(trash))
    for directory in sorted(directories, key=lambda path: len(path.parts), reverse=True):
        directory.rmdir()
    return True
