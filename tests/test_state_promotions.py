"""Durable mirror-promotion state: additive schema, upsert key, read surfaces."""
from __future__ import annotations

import sqlite3

import pytest

from trainerctl.state import (
    SCHEMA,
    StateError,
    VALID_PROMOTION_STATUSES,
    WorkbenchState,
    utcnow_iso,
)

# The schema exactly as it stood before mirror_promotions was added. Reopening a
# database built from it must add the new table without touching recorded history.
LEGACY_SCHEMA = """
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

CREATE TABLE IF NOT EXISTS audit_log (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    recorded_utc TEXT NOT NULL,
    event TEXT NOT NULL,
    details TEXT NOT NULL
);
"""

LEGACY_RELEASE = {
    "release_id": "release-1",
    "game_id": "demo-game",
    "trainer_id": "demo-game-main",
    "trainer_version": "0.1.0",
    "game_build": "build-100",
    "source_fingerprint": "s" * 64,
    "test_fingerprint": "t" * 64,
    "policy_revision": "p" * 64,
    "archive_sha256": "a" * 64,
    "archive_path": "artifacts/release-1.zip",
    "manifest_json": "{}",
    "signature_b64": "sig",
    "state": "staged",
    "changelog": "",
    "created_utc": "2026-11-01T00:00:00.000000Z",
}


@pytest.fixture
def state(tmp_path) -> WorkbenchState:
    return WorkbenchState(tmp_path / ".workbench" / "state.sqlite3")


class TestRecordPromotion:
    def test_record_returns_the_stored_row(self, state):
        row = state.record_promotion("demo-game", "mod-1", game_id="demo-game")
        assert row == {
            "stable_id": "demo-game",
            "mod_id": "mod-1",
            "game_id": "demo-game",
            "status": "planned",
            "detail": "",
            "recorded_utc": row["recorded_utc"],
        }
        assert row["recorded_utc"].startswith(utcnow_iso()[:10])
        assert row["recorded_utc"].endswith("Z")
        assert state.list_promotions() == [row]

    def test_unbound_game_id_stays_null(self, state):
        assert state.record_promotion("demo-game", "mod-1")["game_id"] is None

    def test_explicit_timestamp_is_kept(self, state):
        row = state.record_promotion(
            "demo-game", "mod-1", status="implemented",
            detail="ported 2026-11-02", recorded_utc="2026-11-02T09:00:00.000000Z",
        )
        assert row["recorded_utc"] == "2026-11-02T09:00:00.000000Z"
        assert row["detail"] == "ported 2026-11-02"

    @pytest.mark.parametrize("status", sorted(VALID_PROMOTION_STATUSES))
    def test_documented_statuses_are_accepted(self, state, status):
        assert state.record_promotion("demo-game", "mod-1", status=status)["status"] == status

    @pytest.mark.parametrize("status", ["done", "PLANNED", "", "shipped"])
    def test_unknown_status_rejected(self, state, status):
        with pytest.raises(StateError, match="unknown promotion status"):
            state.record_promotion("demo-game", "mod-1", status=status)

    @pytest.mark.parametrize("value", ["", "   ", None, 7])
    def test_blank_or_non_string_ids_rejected(self, state, value):
        with pytest.raises(StateError, match="must be a non-empty string"):
            state.record_promotion(value, "mod-1")
        with pytest.raises(StateError, match="must be a non-empty string"):
            state.record_promotion("demo-game", value)
        assert state.count_promotions() == 0

    def test_blank_game_id_rejected(self, state):
        with pytest.raises(StateError, match="promotion game_id"):
            state.record_promotion("demo-game", "mod-1", game_id="  ")

    def test_ids_are_stripped_of_surrounding_space(self, state):
        row = state.record_promotion(" demo-game ", " mod-1 ")
        assert (row["stable_id"], row["mod_id"]) == ("demo-game", "mod-1")
        assert state.count_promotions() == 1


class TestUpsertAndBatch:
    def test_rerecord_updates_in_place(self, state):
        first = state.record_promotion("demo-game", "mod-1", status="planned")
        second = state.record_promotion(
            "demo-game", "mod-1", game_id="demo-game", status="implemented",
            detail="trainer parity",
        )
        assert state.count_promotions() == 1
        assert second["status"] == "implemented"
        assert second["detail"] == "trainer parity"
        assert second["game_id"] == "demo-game"
        assert second["recorded_utc"] >= first["recorded_utc"]
        assert state.list_promotions() == [second]

    def test_distinct_mod_ids_under_one_title_are_kept_apart(self, state):
        state.record_promotion("demo-game", "mod-1")
        state.record_promotion("demo-game", "mod-2")
        assert [row["mod_id"] for row in state.list_promotions()] == ["mod-1", "mod-2"]

    def test_record_promotions_writes_every_row(self, state):
        written = state.record_promotions([
            {"stable_id": "demo-game", "mod_id": "mod-1", "status": "in-progress"},
            {"stable_id": "other-game", "mod_id": "mod-9", "game_id": "other-game"},
        ])
        assert written == 2
        assert state.count_promotions() == 2


class TestQueries:
    @pytest.fixture
    def seeded(self, state):
        state.record_promotions([
            {"stable_id": "zeta", "mod_id": "m2", "game_id": "game-b", "status": "planned"},
            {"stable_id": "alpha", "mod_id": "m9", "game_id": "game-a", "status": "implemented"},
            {"stable_id": "alpha", "mod_id": "m1", "game_id": "game-a", "status": "planned"},
            {"stable_id": "alpha", "mod_id": "m2", "status": "abandoned"},
        ])
        return state

    def test_list_is_ordered_by_stable_id_then_mod_id(self, seeded):
        assert [
            (row["stable_id"], row["mod_id"]) for row in seeded.list_promotions()
        ] == [("alpha", "m1"), ("alpha", "m2"), ("alpha", "m9"), ("zeta", "m2")]

    def test_filter_by_stable_id_game_id_and_status(self, seeded):
        assert [row["mod_id"] for row in seeded.list_promotions(game_id="game-a")] == ["m1", "m9"]
        assert [row["mod_id"] for row in seeded.list_promotions(status="planned")] == ["m1", "m2"]
        assert seeded.list_promotions(stable_id="alpha", game_id="game-a", status="planned") == [
            seeded.list_promotions()[0]
        ]
        assert seeded.list_promotions(game_id="missing") == []

    def test_counts_report_only_non_zero_statuses(self, seeded):
        assert seeded.promotion_counts() == {"planned": 2, "implemented": 1, "abandoned": 1}
        assert seeded.promotion_counts(game_id="game-a") == {"planned": 1, "implemented": 1}
        assert seeded.promotion_counts(stable_id="zeta") == {"planned": 1}
        assert "in-progress" not in seeded.promotion_counts()

    def test_count_promotions_totals_rows(self, seeded):
        assert seeded.count_promotions() == 4


class TestAdditiveUpgrade:
    def test_schema_declares_the_table_additively(self):
        assert "CREATE TABLE IF NOT EXISTS mirror_promotions" in SCHEMA
        assert "CREATE INDEX IF NOT EXISTS idx_mirror_promotions_game" in SCHEMA

    def test_existing_database_gains_the_table_and_keeps_history(self, tmp_path):
        database = tmp_path / ".workbench" / "state.sqlite3"
        database.parent.mkdir(parents=True)
        connection = sqlite3.connect(database)
        try:
            connection.executescript(LEGACY_SCHEMA)
            connection.execute(
                "INSERT INTO releases VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
                tuple(LEGACY_RELEASE[key] for key in LEGACY_RELEASE),
            )
            connection.execute(
                "INSERT INTO audit_log (recorded_utc, event, details) VALUES (?, ?, ?)",
                ("2026-11-01T00:00:00.000000Z", "release_packaged", "release-1 game=demo-game"),
            )
            connection.commit()
        finally:
            connection.close()

        state = WorkbenchState(database)
        row = state.record_promotion("demo-game", "mod-1", game_id="demo-game", status="planned")

        assert state.list_promotions() == [row]
        assert state.get_release("release-1") == LEGACY_RELEASE
        assert [(item["event"], item["details"]) for item in state.audit_trail()] == [
            ("release_packaged", "release-1 game=demo-game")
        ]
