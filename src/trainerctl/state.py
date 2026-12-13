"""Local workbench state: releases, channels, QA evidence, audit log,
mirror promotions.

SQLite database under .workbench/ (never synchronized wholesale; local
only by design).
"""
from __future__ import annotations

import hashlib
import sqlite3
import uuid
from contextlib import contextmanager
from datetime import datetime, timezone
from pathlib import Path
from typing import Iterable, Iterator

SCHEMA = """
CREATE TABLE IF NOT EXISTS releases (
    release_id TEXT PRIMARY KEY,
    game_id TEXT NOT NULL,
    trainer_id TEXT NOT NULL,
    trainer_version TEXT NOT NULL,
    game_build TEXT NOT NULL,
    source_fingerprint TEXT NOT NULL,
    test_fingerprint TEXT NOT NULL,
    policy_revision TEXT NOT NULL,
    archive_sha256 TEXT NOT NULL,
    archive_path TEXT NOT NULL,
    manifest_json TEXT NOT NULL,
    signature_b64 TEXT NOT NULL,
    state TEXT NOT NULL,
    changelog TEXT NOT NULL DEFAULT '',
    created_utc TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS channels (
    game_id TEXT NOT NULL,
    channel TEXT NOT NULL,
    release_id TEXT NOT NULL,
    updated_utc TEXT NOT NULL,
    PRIMARY KEY (game_id, channel)
);

CREATE TABLE IF NOT EXISTS qa_evidence (
    game_id TEXT NOT NULL,
    game_build TEXT NOT NULL,
    source_fingerprint TEXT NOT NULL,
    evidence_sha256 TEXT NOT NULL,
    evidence_path TEXT NOT NULL,
    recorded_utc TEXT NOT NULL,
    PRIMARY KEY (game_id, game_build, source_fingerprint)
);

CREATE TABLE IF NOT EXISTS test_runs (
    game_id TEXT NOT NULL,
    source_fingerprint TEXT NOT NULL,
    test_fingerprint TEXT NOT NULL,
    ok INTEGER NOT NULL,
    summary TEXT NOT NULL,
    recorded_utc TEXT NOT NULL,
    PRIMARY KEY (game_id, source_fingerprint, test_fingerprint)
);

CREATE TABLE IF NOT EXISTS audit_log (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    recorded_utc TEXT NOT NULL,
    event TEXT NOT NULL,
    details TEXT NOT NULL
);

-- Preserve old evidence tables verbatim. Their incomplete bindings never
-- become modern attestations simply because the database was opened.
CREATE TABLE IF NOT EXISTS qa_attestations (
    qa_id TEXT PRIMARY KEY,
    game_id TEXT NOT NULL,
    game_build TEXT NOT NULL,
    trainer_version TEXT NOT NULL,
    source_fingerprint TEXT NOT NULL,
    test_fingerprint TEXT NOT NULL,
    policy_revision TEXT NOT NULL,
    evidence_sha256 TEXT NOT NULL,
    evidence_path TEXT NOT NULL,
    recorded_utc TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS test_attestations (
    run_id TEXT PRIMARY KEY,
    game_id TEXT NOT NULL,
    source_fingerprint TEXT NOT NULL,
    test_fingerprint TEXT NOT NULL,
    policy_revision TEXT NOT NULL,
    ok INTEGER NOT NULL,
    summary TEXT NOT NULL,
    recorded_utc TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS channel_events (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    game_id TEXT NOT NULL,
    channel TEXT NOT NULL,
    release_id TEXT NOT NULL,
    action TEXT NOT NULL,
    recorded_utc TEXT NOT NULL
);

-- Promotion work lives here, never in the regenerated mirror catalog index.
CREATE TABLE IF NOT EXISTS mirror_promotions (
    stable_id TEXT NOT NULL,
    mod_id TEXT NOT NULL,
    game_id TEXT,
    status TEXT NOT NULL,
    detail TEXT,
    recorded_utc TEXT NOT NULL,
    PRIMARY KEY (stable_id, mod_id)
);
CREATE INDEX IF NOT EXISTS idx_mirror_promotions_game ON mirror_promotions(game_id);
"""

VALID_STATES = frozenset(
    {"draft", "tested", "staged", "approved", "published", "revoked", "rolled_back"}
)

VALID_PROMOTION_STATUSES = frozenset(
    {"planned", "in-progress", "implemented", "abandoned"}
)


def utcnow_iso() -> str:
    return datetime.now(timezone.utc).isoformat(timespec="microseconds").replace("+00:00", "Z")


def sha256_file(path: Path) -> str:
    digest = hashlib.sha256()
    with open(path, "rb") as fh:
        for chunk in iter(lambda: fh.read(1024 * 1024), b""):
            digest.update(chunk)
    return digest.hexdigest()


class StateError(ValueError):
    """Raised when a state transition is not allowed."""


def _promotion_key(value: str, label: str) -> str:
    if not isinstance(value, str) or not value.strip():
        raise StateError(f"promotion {label} must be a non-empty string")
    return value.strip()


class WorkbenchState:
    """SQLite-backed local registry for one workbench root."""

    def __init__(self, db_path: Path):
        self.db_path = Path(db_path)

    @contextmanager
    def connect(self) -> Iterator[sqlite3.Connection]:
        self.db_path.parent.mkdir(parents=True, exist_ok=True)
        connection = sqlite3.connect(self.db_path)
        connection.row_factory = sqlite3.Row
        try:
            connection.executescript(SCHEMA)
            yield connection
            connection.commit()
        except BaseException:
            connection.rollback()
            raise
        finally:
            connection.close()

    # -- audit -----------------------------------------------------------

    def audit(self, event: str, details: str = "") -> None:
        with self.connect() as conn:
            self._audit(conn, event, details)

    @staticmethod
    def _audit(conn, event, details):
        conn.execute(
            "INSERT INTO audit_log (recorded_utc, event, details) VALUES (?, ?, ?)",
            (utcnow_iso(), event, details),
        )

    # -- QA evidence -------------------------------------------------------

    def record_qa_evidence(
        self,
        game_id: str,
        game_build: str,
        source_fingerprint: str,
        evidence_path: Path,
        *,
        test_fingerprint: str = "",
        policy_revision: str = "",
        trainer_version: str = "",
    ) -> str:
        evidence_path = Path(evidence_path).absolute()
        if not evidence_path.is_file():
            raise StateError(f"evidence file not found: {evidence_path}")
        evidence_sha256 = sha256_file(evidence_path)
        with self.connect() as conn:
            conn.execute(
                """INSERT OR REPLACE INTO qa_evidence
                   (game_id, game_build, source_fingerprint,
                    evidence_sha256, evidence_path, recorded_utc)
                   VALUES (?, ?, ?, ?, ?, ?)""",
                (
                    game_id,
                    game_build,
                    source_fingerprint,
                    evidence_sha256,
                    str(evidence_path),
                    utcnow_iso(),
                ),
            )
            conn.execute(
                "INSERT INTO qa_attestations VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
                (uuid.uuid4().hex, game_id, game_build, trainer_version,
                 source_fingerprint, test_fingerprint, policy_revision,
                 evidence_sha256, str(evidence_path), utcnow_iso()),
            )
            self._audit(conn, "qa_evidence_recorded",
                        f"{game_id} build={game_build} evidence_sha256={evidence_sha256}")
        return evidence_sha256

    def matching_qa(self, game_id, game_build, trainer_version, binding, qa_id=None):
        with self.connect() as conn:
            rows = conn.execute(
                "SELECT * FROM qa_attestations WHERE game_id=? AND game_build=? "
                "AND trainer_version=? AND source_fingerprint=? AND test_fingerprint=? "
                "AND policy_revision=? ORDER BY rowid DESC",
                (game_id, game_build, trainer_version, binding["source"], binding["tests"], binding["policy"]),
            ).fetchall()
        for row in rows:
            if qa_id is not None and row["qa_id"] != qa_id:
                continue
            try:
                if sha256_file(Path(row["evidence_path"])) == row["evidence_sha256"]:
                    return dict(row)
            except OSError:
                continue
        return None

    def has_qa_evidence(
        self, game_id: str, game_build: str, source_fingerprint: str
    ) -> bool:
        """Legacy existence query; never use this incomplete binding as a gate."""
        with self.connect() as conn:
            row = conn.execute(
                "SELECT 1 FROM qa_evidence WHERE game_id=? AND game_build=? "
                "AND source_fingerprint=?",
                (game_id, game_build, source_fingerprint),
            ).fetchone()
        return row is not None

    # -- test runs ---------------------------------------------------------

    def record_test_run(
        self,
        game_id: str,
        source_fingerprint: str,
        test_fingerprint: str,
        ok: bool,
        summary: str,
        *,
        policy_revision: str = "",
    ) -> str:
        run_id = uuid.uuid4().hex
        with self.connect() as conn:
            conn.execute(
                """INSERT OR REPLACE INTO test_runs
                   (game_id, source_fingerprint, test_fingerprint,
                    ok, summary, recorded_utc) VALUES (?, ?, ?, ?, ?, ?)""",
                (game_id, source_fingerprint, test_fingerprint, int(ok), summary, utcnow_iso()),
            )
            conn.execute(
                "INSERT INTO test_attestations VALUES (?, ?, ?, ?, ?, ?, ?, ?)",
                (run_id, game_id, source_fingerprint, test_fingerprint,
                 policy_revision, int(ok), summary, utcnow_iso()),
            )
        return run_id

    def matching_test(self, run_id, game_id, binding):
        with self.connect() as conn:
            exact = conn.execute(
                "SELECT * FROM test_attestations WHERE run_id=? AND game_id=? "
                "AND source_fingerprint=? AND test_fingerprint=? AND policy_revision=? AND ok=1",
                (run_id, game_id, binding["source"], binding["tests"], binding["policy"]),
            ).fetchone()
            latest = conn.execute(
                "SELECT ok FROM test_attestations WHERE game_id=? AND source_fingerprint=? "
                "AND test_fingerprint=? AND policy_revision=? ORDER BY rowid DESC LIMIT 1",
                (game_id, binding["source"], binding["tests"], binding["policy"]),
            ).fetchone()
        return dict(exact) if exact and latest and latest["ok"] == 1 else None

    def latest_test_run_ok(self, game_id: str, source_fingerprint: str,
                           test_fingerprint: str | None = None,
                           policy_revision: str | None = None) -> bool:
        with self.connect() as conn:
            if test_fingerprint is not None and policy_revision is not None:
                row = conn.execute(
                    "SELECT ok FROM test_attestations WHERE game_id=? AND source_fingerprint=? "
                    "AND test_fingerprint=? AND policy_revision=? ORDER BY rowid DESC LIMIT 1",
                    (game_id, source_fingerprint, test_fingerprint, policy_revision),
                ).fetchone()
            else:
                row = conn.execute(
                    "SELECT ok FROM test_runs WHERE game_id=? AND source_fingerprint=? "
                    "ORDER BY recorded_utc DESC LIMIT 1",
                    (game_id, source_fingerprint),
                ).fetchone()
        return bool(row and row["ok"])

    # -- releases ----------------------------------------------------------

    def create_release(self, release: dict) -> None:
        with self.connect() as conn:
            conn.execute(
                """INSERT INTO releases
                   (release_id, game_id, trainer_id, trainer_version, game_build,
                    source_fingerprint, test_fingerprint, policy_revision,
                    archive_sha256, archive_path, manifest_json, signature_b64,
                    state, changelog, created_utc)
                   VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)""",
                (
                    release["release_id"],
                    release["game_id"],
                    release["trainer_id"],
                    release["trainer_version"],
                    release["game_build"],
                    release["source_fingerprint"],
                    release["test_fingerprint"],
                    release["policy_revision"],
                    release["archive_sha256"],
                    release["archive_path"],
                    release["manifest_json"],
                    release["signature_b64"],
                    release["state"],
                    release.get("changelog", ""),
                    release["created_utc"],
                ),
            )
            self._audit(conn, "release_packaged", f"{release['release_id']} game={release['game_id']}")

    def get_release(self, release_id: str) -> dict | None:
        with self.connect() as conn:
            row = conn.execute(
                "SELECT * FROM releases WHERE release_id=?", (release_id,)
            ).fetchone()
        return dict(row) if row else None

    def list_releases(self, game_id: str | None = None) -> list[dict]:
        with self.connect() as conn:
            if game_id:
                rows = conn.execute(
                    "SELECT * FROM releases WHERE game_id=? "
                    "ORDER BY created_utc DESC",
                    (game_id,),
                ).fetchall()
            else:
                rows = conn.execute(
                    "SELECT * FROM releases ORDER BY created_utc DESC"
                ).fetchall()
        return [dict(row) for row in rows]

    def set_release_state(self, release_id: str, state: str, reason: str = "") -> None:
        if state not in VALID_STATES:
            raise StateError(f"unknown release state {state!r}")
        with self.connect() as conn:
            row = conn.execute(
                "SELECT state FROM releases WHERE release_id=?", (release_id,)
            ).fetchone()
            if row is None:
                raise StateError(f"unknown release {release_id!r}")
            conn.execute(
                "UPDATE releases SET state=? WHERE release_id=?", (state, release_id)
            )
            self._audit(conn, "release_state", f"{release_id} -> {state} {reason}".strip())

    # -- channels ----------------------------------------------------------

    def set_channel(self, game_id: str, channel: str, release_id: str) -> None:
        with self.connect() as conn:
            conn.execute("BEGIN IMMEDIATE")
            self._set_channel(conn, game_id, channel, release_id, "set")

    def _set_channel(self, conn, game_id, channel, release_id, action):
        if channel not in {"stable", "beta"}:
            raise StateError("channel must be stable or beta")
        release = conn.execute("SELECT game_id, state FROM releases WHERE release_id=?", (release_id,)).fetchone()
        if not release or release["game_id"] != game_id or release["state"] not in {"approved", "published"}:
            raise StateError("channel requires an approved release for the same game")
        conn.execute(
            "INSERT OR REPLACE INTO channels VALUES (?, ?, ?, ?)",
            (game_id, channel, release_id, utcnow_iso()),
        )
        conn.execute("INSERT INTO channel_events (game_id, channel, release_id, action, recorded_utc) VALUES (?, ?, ?, ?, ?)",
                     (game_id, channel, release_id, action, utcnow_iso()))
        self._audit(conn, "channel_set", f"{game_id}/{channel} -> {release_id} ({action})")

    @staticmethod
    def _require_unchanged(conn, expected):
        row = conn.execute("SELECT * FROM releases WHERE release_id=?", (expected["release_id"],)).fetchone()
        if not row or dict(row) != expected:
            raise StateError("release changed during validation; retry the operation")

    def stage_verified(self, release):
        with self.connect() as conn:
            conn.execute("BEGIN IMMEDIATE")
            self._require_unchanged(conn, release)
            conn.execute("UPDATE releases SET state='staged' WHERE release_id=?", (release["release_id"],))
            self._audit(conn, "release_state", f"{release['release_id']} -> staged")

    def approve_verified(self, release, channel):
        with self.connect() as conn:
            conn.execute("BEGIN IMMEDIATE")
            self._require_unchanged(conn, release)
            conn.execute("UPDATE releases SET state='approved' WHERE release_id=?", (release["release_id"],))
            self._audit(conn, "release_state", f"{release['release_id']} -> approved")
            self._set_channel(conn, release["game_id"], channel, release["release_id"], "approve")

    def rollback_verified(self, game_id, channel, current, previous):
        with self.connect() as conn:
            conn.execute("BEGIN IMMEDIATE")
            self._require_unchanged(conn, previous)
            head = conn.execute("SELECT release_id FROM channels WHERE game_id=? AND channel=?", (game_id, channel)).fetchone()
            if not head or head["release_id"] != current:
                raise StateError("channel changed during validation; retry rollback")
            recorded = conn.execute("SELECT 1 FROM channel_events WHERE game_id=? AND channel=? AND release_id=? AND action!='revoke'",
                                    (game_id, channel, previous["release_id"])).fetchone()
            if not recorded or previous["state"] not in {"approved", "published", "rolled_back"}:
                raise StateError("rollback requires a previously approved release on this channel")
            conn.execute("UPDATE releases SET state='approved' WHERE release_id=?", (previous["release_id"],))
            self._set_channel(conn, game_id, channel, previous["release_id"], "rollback")
            # A release can remain live on another channel after this rollback.
            if not conn.execute("SELECT 1 FROM channels WHERE release_id=?", (current,)).fetchone():
                conn.execute("UPDATE releases SET state='rolled_back' WHERE release_id=? AND state IN ('approved', 'published')", (current,))
            self._audit(conn, "release_rollback", f"{game_id}/{channel}: {current} -> {previous['release_id']}")

    def revoke_verified(self, release):
        with self.connect() as conn:
            conn.execute("BEGIN IMMEDIATE")
            self._require_unchanged(conn, release)
            rid = release["release_id"]
            heads = conn.execute("SELECT game_id, channel FROM channels WHERE release_id=?", (rid,)).fetchall()
            for head in heads:
                conn.execute("INSERT INTO channel_events (game_id, channel, release_id, action, recorded_utc) VALUES (?, ?, ?, 'revoke', ?)",
                             (head["game_id"], head["channel"], rid, utcnow_iso()))
            conn.execute("DELETE FROM channels WHERE release_id=?", (rid,))
            conn.execute("UPDATE releases SET state='revoked' WHERE release_id=?", (rid,))
            self._audit(conn, "release_revoked", f"{rid}; removed {len(heads)} channel pointer(s)")

    def get_channel(self, game_id: str, channel: str) -> str | None:
        with self.connect() as conn:
            row = conn.execute(
                "SELECT release_id FROM channels WHERE game_id=? AND channel=?",
                (game_id, channel),
            ).fetchone()
        return row["release_id"] if row else None

    def channel_history(self, game_id: str, channel: str) -> list[dict]:
        """Previously approved releases for a channel, newest first."""
        with self.connect() as conn:
            rows = conn.execute(
                "SELECT r.* FROM releases r JOIN (SELECT release_id, MAX(id) AS event_id "
                "FROM channel_events WHERE game_id=? AND channel=? AND action!='revoke' "
                "GROUP BY release_id) h ON r.release_id=h.release_id ORDER BY h.event_id DESC",
                (game_id, channel),
            ).fetchall()
        return [dict(row) for row in rows]

    def audit_trail(self, limit: int = 50) -> list[dict]:
        with self.connect() as conn:
            rows = conn.execute(
                "SELECT * FROM audit_log ORDER BY id DESC LIMIT ?", (limit,)
            ).fetchall()
        return [dict(row) for row in rows]

    # -- mirror promotions --------------------------------------------------

    def record_promotion(
        self,
        stable_id: str,
        mod_id: str,
        game_id: str | None = None,
        status: str = "planned",
        detail: str = "",
        recorded_utc: str | None = None,
    ) -> dict:
        """Keyed by (stable_id, mod_id): re-recording updates the row, never duplicates it."""
        stable_id = _promotion_key(stable_id, "stable_id")
        mod_id = _promotion_key(mod_id, "mod_id")
        if game_id is not None:
            game_id = _promotion_key(game_id, "game_id")
        if status not in VALID_PROMOTION_STATUSES:
            raise StateError(f"unknown promotion status {status!r}")
        with self.connect() as conn:
            conn.execute(
                """INSERT INTO mirror_promotions
                   (stable_id, mod_id, game_id, status, detail, recorded_utc)
                   VALUES (?, ?, ?, ?, ?, ?)
                   ON CONFLICT (stable_id, mod_id) DO UPDATE SET
                       game_id=excluded.game_id, status=excluded.status,
                       detail=excluded.detail, recorded_utc=excluded.recorded_utc""",
                (
                    stable_id,
                    mod_id,
                    game_id,
                    status,
                    detail,
                    recorded_utc or utcnow_iso(),
                ),
            )
            row = conn.execute(
                "SELECT * FROM mirror_promotions WHERE stable_id=? AND mod_id=?",
                (stable_id, mod_id),
            ).fetchone()
        return dict(row)

    def record_promotions(self, rows: Iterable[dict]) -> int:
        written = 0
        for row in rows:
            self.record_promotion(
                row["stable_id"],
                row["mod_id"],
                row.get("game_id"),
                row.get("status", "planned"),
                row.get("detail", ""),
                row.get("recorded_utc"),
            )
            written += 1
        return written

    @staticmethod
    def _promotion_filters(stable_id, game_id, status):
        conditions: list[str] = []
        params: list[str] = []
        for column, value in (("stable_id", stable_id), ("game_id", game_id),
                              ("status", status)):
            if value is not None:
                conditions.append(f"{column}=?")
                params.append(value)
        where = (" WHERE " + " AND ".join(conditions)) if conditions else ""
        return where, params

    def list_promotions(
        self,
        stable_id: str | None = None,
        game_id: str | None = None,
        status: str | None = None,
    ) -> list[dict]:
        where, params = self._promotion_filters(stable_id, game_id, status)
        with self.connect() as conn:
            rows = conn.execute(
                "SELECT * FROM mirror_promotions" + where + " ORDER BY stable_id, mod_id",
                params,
            ).fetchall()
        return [dict(row) for row in rows]

    def promotion_counts(
        self, stable_id: str | None = None, game_id: str | None = None
    ) -> dict[str, int]:
        """Status totals for the requested slice; absent statuses stay omitted."""
        where, params = self._promotion_filters(stable_id, game_id, None)
        with self.connect() as conn:
            rows = conn.execute(
                "SELECT status, COUNT(*) AS total FROM mirror_promotions" + where
                + " GROUP BY status",
                params,
            ).fetchall()
        return {row["status"]: int(row["total"]) for row in rows}

    def count_promotions(self) -> int:
        with self.connect() as conn:
            row = conn.execute(
                "SELECT COUNT(*) AS total FROM mirror_promotions"
            ).fetchone()
        return int(row["total"])
