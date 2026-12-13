"""Recover a published catalog pair at its fixed SQLite and manifest paths."""
from __future__ import annotations

from contextlib import contextmanager, suppress
import hashlib
from itertools import islice
import json
import os
from pathlib import Path
import re
import shutil
import sqlite3
import stat
import tempfile
from uuid import uuid4

from .files import atomic_write_utf8, require_plain_path


LOCK_NAME = ".catalog-publish.lock"
JOURNAL_NAME = ".catalog-publication.json"
INDEX_NAME = "index.sqlite3"
MANIFEST_NAME = "manifest.json"
MAX_MANIFEST_BYTES = 1 << 20
LOCK_SIGNATURE = b"Tweakloom catalog publication v1\n"
PAGE_PARTIAL_EXIT = 4
GENERATION_ID = re.compile(r"[0-9a-f]{32}")
DIGEST = re.compile(r"[0-9a-f]{64}")
RECOVERY_MESSAGE = "catalog publication pending; run Refresh Library or mirror-index build to recover"
PAIR_REPAIR = "restore the matching catalog pair or rebuild in a fresh catalog directory"


class CatalogPublicationError(ValueError):
    pass


class CatalogPagePartialError(CatalogPublicationError):
    """The browser changed, but its companion dashboard could not be replaced."""


class CatalogIndexChanged(CatalogPublicationError):
    pass


def stat_signature(info: os.stat_result) -> tuple[int, ...]:
    # Windows Python versions differ on st_ctime; birth time is consistent.
    extra_time = getattr(info, "st_birthtime_ns", info.st_ctime_ns) if os.name == "nt" else info.st_ctime_ns
    return (info.st_dev, info.st_ino, info.st_size, info.st_mtime_ns, extra_time)


def sha256_file(path: Path) -> str:
    digest = hashlib.sha256()
    with path.open("rb") as stream:
        for block in iter(lambda: stream.read(1 << 20), b""):
            digest.update(block)
    return digest.hexdigest()


def _present(path: Path) -> bool:
    try:
        path.lstat()
    except FileNotFoundError:
        return False
    return True


def _manifest_signature(path: Path) -> tuple[int, ...] | None:
    try:
        return stat_signature(path.lstat())
    except FileNotFoundError:
        return None


def _ordinary_file(path: Path, *, single_link: bool = True) -> bool:
    try:
        require_plain_path(path)
        metadata = path.lstat()
    except FileNotFoundError:
        return False
    except ValueError as exc:
        raise CatalogPublicationError("catalog publication path is redirected; inspect the catalog directory") from exc
    if not stat.S_ISREG(metadata.st_mode) or (single_link and metadata.st_nlink != 1):
        raise CatalogPublicationError("catalog publication requires ordinary single-link files")
    return True


def _unique_keys(pairs: list[tuple[str, object]]) -> dict:
    value = {}
    for key, item in pairs:
        if key in value:
            raise ValueError
        value[key] = item
    return value


def _read_object(path: Path, limit: int, message: str) -> dict:
    if not _ordinary_file(path):
        raise CatalogPublicationError(message)
    try:
        with path.open("rb") as stream:
            data = stream.read(limit + 1)
        if len(data) > limit:
            raise ValueError
        value = json.loads(data, object_pairs_hook=_unique_keys)
        if type(value) is not dict:
            raise ValueError
        return value
    except (OSError, ValueError, RecursionError):
        raise CatalogPublicationError(message) from None


def _copy_synced(source: Path, target: Path) -> None:
    with source.open("rb") as original, target.open("xb") as copy:
        shutil.copyfileobj(original, copy)
        copy.flush()
        os.fsync(copy.fileno())


def _initialize_lock(path: Path) -> None:
    # A POSIX process can die after no-replace linking the sentinel and before
    # removing its temporary name. The verified sentinel is never written or removed.
    if _ordinary_file(path, single_link=False):
        return
    with tempfile.NamedTemporaryFile(dir=path.parent, prefix=".catalog-lock-", delete=False) as stream:
        temporary = Path(stream.name)
        stream.write(LOCK_SIGNATURE)
        stream.flush()
        os.fsync(stream.fileno())
    try:
        with suppress(FileExistsError):
            if os.name == "nt":
                temporary.rename(path)
            else:
                os.link(temporary, path)
    finally:
        temporary.unlink(missing_ok=True)


class CatalogPublication:
    def __init__(self, database: Path, manifest: Path | None = None, *, lock_name: str = LOCK_NAME):
        if not lock_name or lock_name in {".", ".."} or any(char in lock_name for char in "/\\:"):
            raise ValueError("publication lock name must be a single filename")
        self.directory = database.parent
        self.targets = (database, manifest if manifest is not None else self.directory / MANIFEST_NAME)
        self.lock = self.directory / lock_name
        self.journal = self.directory / JOURNAL_NAME

    def _check_lock(self) -> None:
        if _ordinary_file(self.lock, single_link=False):
            # On Windows a buffered read can reach past the header into the
            # byte range locked by the live publisher.
            with self.lock.open("rb", buffering=0) as stream:
                if (os.fstat(stream.fileno()).st_size == len(LOCK_SIGNATURE)
                        and stream.read(len(LOCK_SIGNATURE)) == LOCK_SIGNATURE):
                    return
            raise CatalogPublicationError("unrecognized catalog publication lock; preserve it and inspect the catalog directory")

    @contextmanager
    def locked(self):
        _initialize_lock(self.lock)
        self._check_lock()
        with self.lock.open("r+b", buffering=0) as stream:
            try:
                if os.name == "nt":
                    import msvcrt

                    stream.seek(len(LOCK_SIGNATURE))
                    msvcrt.locking(stream.fileno(), msvcrt.LK_NBLCK, 1)
                else:
                    import fcntl

                    fcntl.flock(stream, fcntl.LOCK_EX | fcntl.LOCK_NB)
            except OSError as exc:
                raise CatalogPublicationError("another catalog publication is in progress") from exc
            # Closing the descriptor releases the kernel lock, including on process exit.
            yield

    def check_readable(self) -> None:
        if _present(self.journal):
            raise CatalogPublicationError(RECOVERY_MESSAGE)
        self._check_lock()

    @contextmanager
    def read_index(self, stat_index=Path.stat):
        """Fence both paths while the caller opens and consumes a SQLite snapshot."""
        index, manifest = self.targets
        self.check_readable()
        before = stat_index(index)
        manifest_before = _manifest_signature(manifest)
        try:
            yield before
        finally:
            self.check_readable()
            # A publisher may have reconciled the journal during the query.
            # Replacement and rollback both install a different file.
            message = "catalog index changed while reading; retry with the current catalog"
            try:
                after = stat_index(index)
            except FileNotFoundError:
                raise CatalogIndexChanged(message) from None
            if stat_signature(before) != stat_signature(after):
                raise CatalogIndexChanged(message)
            if manifest_before != _manifest_signature(manifest):
                raise CatalogIndexChanged("catalog manifest changed while reading; retry with the current catalog")

    def validate_index(self, db: sqlite3.Connection, *, verify_digest: bool = False) -> dict | None:
        """Validate the success manifest against the open database inside read_index."""
        table = db.execute("SELECT type FROM sqlite_schema WHERE name = 'meta' COLLATE NOCASE"
                           " AND type IN ('table', 'view')").fetchone()
        if table is not None and table[0] != "table":
            raise sqlite3.DatabaseError("catalog metadata must be an ordinary table")
        rows = (db.execute("SELECT key, value FROM meta WHERE key IN ('generation_id', 'generated_utc') LIMIT 3")
                .fetchall() if table is not None else [])
        meta = dict(rows)
        if len(rows) != len(meta):
            raise sqlite3.DatabaseError("catalog metadata keys must be unique")
        modern = "generation_id" in meta
        if not modern and not _present(self.targets[1]):
            return None
        manifest = self.read_manifest()
        if (modern != ("generation_id" in manifest)
                or meta.get("generation_id") != manifest.get("generation_id")
                or meta.get("generated_utc") != manifest.get("generated_utc")):
            raise CatalogPublicationError(f"catalog index and manifest generations disagree; {PAIR_REPAIR}")
        if not modern or verify_digest:
            self.check_sidecars()
            if manifest["index_sha256"] != sha256_file(self.targets[0]):
                raise CatalogPublicationError(f"catalog index checksum differs from its manifest; {PAIR_REPAIR}")
        return manifest

    def read_manifest(self, path: Path | None = None) -> dict:
        message = f"catalog publication manifest is missing or invalid; {PAIR_REPAIR}"
        document = _read_object(path if path is not None else self.targets[1], MAX_MANIFEST_BYTES, message)
        checksum = document.get("index_sha256")
        identifier = document.get("generation_id")
        if (type(checksum) is not str or not DIGEST.fullmatch(checksum)
                or ("generation_id" in document and
                    (type(identifier) is not str or not GENERATION_ID.fullmatch(identifier)))):
            raise CatalogPublicationError(message)
        return document

    def check_sidecars(self) -> None:
        for suffix in ("-wal", "-shm", "-journal"):
            if _present(Path(str(self.targets[0]) + suffix)):
                raise CatalogPublicationError("catalog has SQLite sidecars; close other catalog writers before rebuilding")

    def _hashes(self) -> list[str | None]:
        return [sha256_file(path) if _ordinary_file(path) else None for path in self.targets]

    def _discard_snapshot(self, snapshot: Path, before: list[str | None]) -> None:
        for target, expected in zip(self.targets, before):
            if expected is not None:
                with suppress(OSError):
                    (snapshot / target.name).unlink(missing_ok=True)
        with suppress(OSError):
            snapshot.rmdir()

    def _finish(self, snapshot: Path, before: list[str | None]) -> None:
        self.journal.unlink()
        self._discard_snapshot(snapshot, before)

    def recover_pending(self) -> bool:
        """Reconcile this output directory without opening or validating any source."""
        if not _present(self.journal):
            return False
        with self.locked():
            return self.recover()

    def recover(self) -> bool:
        if not _present(self.journal):
            return False
        self.check_sidecars()
        message = "catalog publication state is uncertain; preserve it and inspect the catalog directory"
        document = _read_object(self.journal, 4096, message)
        if (set(document) != {"version", "token", "before", "after"}
                or type(document["version"]) is not int or document["version"] != 1):
            raise CatalogPublicationError(message)
        token, before, after = document["token"], document["before"], document["after"]
        if (type(token) is not str or not GENERATION_ID.fullmatch(token)
                or type(before) is not list or len(before) != len(self.targets)
                or type(after) is not list or len(after) != len(self.targets)
                or (before != [None, None] and
                    not all(type(value) is str and DIGEST.fullmatch(value) for value in before))
                or not all(type(value) is str and DIGEST.fullmatch(value) for value in after)):
            raise CatalogPublicationError(message)
        snapshot = self.directory / (".catalog-rollback-" + token)
        expected_names = {target.name for target, value in zip(self.targets, before) if value is not None}
        try:
            require_plain_path(snapshot)
            with os.scandir(snapshot) as entries:
                names = {entry.name for entry in islice(entries, len(expected_names) + 1)}
        except (OSError, ValueError):
            raise CatalogPublicationError(message) from None
        if names != expected_names:
            raise CatalogPublicationError(message)
        for target, expected in zip(self.targets, before):
            backup = snapshot / target.name
            if expected is not None and (not _ordinary_file(backup) or sha256_file(backup) != expected):
                raise CatalogPublicationError(message)

        current = self._hashes()
        if any(value not in (old, new) for value, old, new in zip(current, before, after)):
            raise CatalogPublicationError(message)
        if current != after and current != before:
            self._restore(snapshot, current, before)
        self._finish(snapshot, before)
        return True

    def _restore(self, snapshot: Path, current: list[str | None], before: list[str | None]) -> None:
        with tempfile.TemporaryDirectory(prefix=".catalog-restore-", dir=self.directory) as temporary:
            for target, found, expected in zip(self.targets, current, before):
                if found == expected:
                    continue
                if expected is None:
                    target.unlink()
                else:
                    restored = Path(temporary) / target.name
                    _copy_synced(snapshot / target.name, restored)
                    os.replace(restored, target)

    def publish(self, staged: Path) -> None:
        self.check_sidecars()
        before = self._hashes()
        if before != [None, None] and (None in before or self.read_manifest()["index_sha256"] != before[0]):
            raise CatalogPublicationError("catalog publication pair does not match; inspect the catalog directory")
        candidates = [staged / target.name for target in self.targets]
        manifest = self.read_manifest(candidates[1])
        for candidate in candidates:
            with candidate.open("r+b") as stream:
                os.fsync(stream.fileno())
        after = [sha256_file(candidate) for candidate in candidates]
        if manifest["index_sha256"] != after[0]:
            raise CatalogPublicationError("staged catalog manifest does not match the staged index")

        token = uuid4().hex
        snapshot = self.directory / (".catalog-rollback-" + token)
        snapshot.mkdir()
        try:
            for target, expected in zip(self.targets, before):
                if expected is not None:
                    backup = snapshot / target.name
                    _copy_synced(target, backup)
                    if sha256_file(backup) != expected:
                        raise CatalogPublicationError("catalog changed while preparing publication")
            self.check_sidecars()
            if self._hashes() != before:
                raise CatalogPublicationError("catalog changed while preparing publication")
            atomic_write_utf8(self.journal, json.dumps({
                "version": 1, "token": token, "before": before, "after": after,
            }))
        except BaseException:
            # The journal rename may have taken effect before the error surfaced.
            with suppress(OSError):
                if not _present(self.journal):
                    self._discard_snapshot(snapshot, before)
            raise
        try:
            for candidate, target in zip(candidates, self.targets):
                os.replace(candidate, target)
        except BaseException:
            self.recover()
            raise
        self._finish(snapshot, before)
