"""Tests for the mirror-to-promotion bridge: plans and records."""
from __future__ import annotations

import json
from pathlib import Path

import pytest

from test_mirror_catalog import make_mirror, write_json

from trainerctl.mirror_catalog import MirrorCatalog, MirrorError
from trainerctl.mirror_promote import (
    plan,
    progress,
    record,
)


BINARY_SHA = "724bc648ed61a46c47d0b0ef040f16af3ab91ddcdcdf783d8120f58bfff00000"


def cheat(mod_id, name, category, kind="toggle", target="some_target", label="F1"):
    return {
        "uuid": mod_id, "name": name, "category": category, "type": kind,
        "target": target, "hotkeys": "[[112]]", "label": label,
        "source_trainer_id": "44872",
    }


# Rows that must survive: labelled, unlabelled-category, and no-target cases included.
KEPT = (
    cheat("7kq2mz8v", "Unlimited Health", "player", target="unlimited_health"),
    cheat("40scrv4q", "Item Spawn Multiplier", "items", kind="value",
          target="spawn", label="Ctrl+C / Alt+C"),
    cheat("3b9xw2pl", "Nudge Gravity", "player", kind="action", target=""),
    cheat("2n8mvd6t", "Walk Anywhere", "", target="walk"),
)
# Rows that must be dropped: credentials, evasion wording, a raw offset, no stable ID.
DROPPED = (
    cheat("9zt4rk1s", "Session Token Dumper", "account", target="token_dump"),
    cheat("6hd0qy3w", "Aim Assist", "anti-cheat bypass"),
    cheat("5gr1sz7a", "Ban Guard Idle", "online", target="idle"),
    cheat("1fq8ne2c", "Set Position", "player", kind="value", target="0x1405a3b0"),
    cheat("", "Nameless Row", "player"),
)


def detail_of(cheats, *, stable_id="demo-game", name="Demo Game", source_title_id="7"):
    return {
        "title": {"name": name, "stable_id": stable_id, "source_title_id": source_title_id,
                  "source_path": f"titles/{source_title_id}", "local_mod": None},
        "trainers": [
            {"source_trainer_id": "44872", "loader": "trainerlib", "supported_count": 1,
             "cheat_count": len(cheats), "has_binaries": 1, "binary_sha": BINARY_SHA,
             "updated_utc": "2025-09-01T17:08:13Z"},
        ],
        "cheats": list(cheats),
        "maps": [],
        "assets": [],
        "mods": [],
    }


class StubCatalog:
    """Stands in for MirrorCatalog.detail() with rows in a deliberately messy order."""

    def __init__(self, **titles):
        self.titles = titles

    def detail(self, stable_id: str) -> dict:
        if stable_id not in self.titles:
            raise MirrorError(f"no catalog title {stable_id!r}")
        return self.titles[stable_id]


def stub_catalog(cheats=KEPT + DROPPED, **overrides) -> StubCatalog:
    return StubCatalog(**{overrides.get("stable_id", "demo-game"):
                          detail_of(cheats, **overrides)})


def sample_plan(*cheats, limit: int | None = None, **overrides) -> dict:
    stable_id = overrides.get("stable_id", "demo-game")
    return plan(stub_catalog(cheats or KEPT + DROPPED, **overrides), stable_id, limit=limit)


class FakeState:
    def __init__(self, counts=None):
        self.calls: list[tuple] = []
        self.counts = counts

    def record_promotion(self, stable_id, mod_id, game_id=None, status="planned",
                         detail="", recorded_utc=None):
        self.calls.append((stable_id, mod_id, game_id, status))
        return {"stable_id": stable_id, "mod_id": mod_id, "status": status}

    def promotion_counts(self, stable_id=None, game_id=None):
        return dict(self.counts or {})


class EmptyState:
    pass


@pytest.fixture
def real_catalog(tmp_path: Path) -> MirrorCatalog:
    """The shared catalog fixture, plus a title whose mods include forbidden shapes."""
    mirror = make_mirror(tmp_path)
    write_json(mirror / "games" / "7" / "70" / "trainer.json", {
        "id": "90001", "gameId": "70", "titleId": "7", "loader": "trainerlib",
        "loaderArgs": {"binaryHash": BINARY_SHA}, "supportedVersions": [{"v": "1"}],
        "blueprint": {"notes": "Launch with anti-cheat disabled.", "cheats": [
            {"uuid": "aa11bb22", "name": "Infinite Stamina", "category": "player",
             "type": "toggle", "target": "stamina", "hotkeys": [[112]]},
            {"uuid": "cc33dd44", "name": "Password Reader", "category": "account",
             "type": "toggle", "target": "creds", "hotkeys": []},
            {"uuid": "ee55ff66", "name": "Evasion Mode", "category": "online",
             "type": "toggle", "target": "hide", "hotkeys": []},
            {"uuid": "gg77hh88", "name": "Pointer Value", "category": "player",
             "type": "value", "target": "0x7ff000118", "hotkeys": []},
        ]},
    })
    catalog = MirrorCatalog(mirror, out_dir=tmp_path / "out", root=tmp_path)
    catalog.build()
    return catalog


def kept_ids(result: dict) -> set[str]:
    return {mod["mod_id"] for group in result["groups"] for mod in group["mods"]}


def snapshot(mirror: Path) -> dict:
    """Size and mtime of every mirror file, to prove the read-only boundary."""
    return {path: (path.stat().st_size, path.stat().st_mtime_ns)
            for path in mirror.rglob("*") if path.is_file()}


# ----------------------------------------------------------------------- plan


def test_plan_groups_and_sorts_categories():
    result = sample_plan()
    assert [group["category"] for group in result["groups"]] == [
        "items", "player", "uncategorised",
    ]
    assert [mod["mod_id"] for mod in result["groups"][1]["mods"]] == ["7kq2mz8v", "3b9xw2pl"]
    assert result["counts"] == {"mods": 4, "categories": 3, "trainers": 1}
    assert result["stable_id"] == "demo-game"
    assert result["title"] == "Demo Game"
    assert result["source_title_id"] == "7"
    assert "executab" in result["boundary"].lower()


def test_plan_mod_row_shape_and_portability():
    mods = {mod["mod_id"]: mod
            for group in sample_plan()["groups"] for mod in group["mods"]}
    assert mods["40scrv4q"] == {
        "mod_id": "40scrv4q", "name": "Item Spawn Multiplier", "type": "value",
        "target": "spawn", "hotkey": "Ctrl+C / Alt+C", "portable": True,
    }
    assert mods["3b9xw2pl"]["portable"] is False  # empty target
    assert mods["2n8mvd6t"]["portable"] is False  # category absent in the source row


def test_plan_drops_credential_evasion_and_offset_rows():
    result = sample_plan()
    assert kept_ids(result) == {row["uuid"] for row in KEPT}
    assert {row["uuid"] for row in DROPPED if row["uuid"]} & kept_ids(result) == set()
    assert "0x" not in json.dumps(result)


def test_plan_never_carries_trainer_binaries_or_hashes():
    result = sample_plan()
    assert result["trainers"] == [
        {"source_trainer_id": "44872", "loader": "trainerlib", "supported_count": 1,
         "cheat_count": 9, "has_binaries": True},
    ]
    assert BINARY_SHA not in json.dumps(result)


def test_plan_limit_caps_mods():
    result = sample_plan(limit=2)
    assert result["counts"]["mods"] == 2
    assert [group["category"] for group in result["groups"]] == ["items", "player"]
    assert sample_plan(limit=0)["counts"]["mods"] == 0


def test_plan_is_deterministic():
    assert sample_plan() == sample_plan()


def test_plan_unknown_stable_id_raises(real_catalog: MirrorCatalog):
    with pytest.raises(MirrorError):
        plan(StubCatalog(), "no-such-title")
    with pytest.raises(MirrorError):
        plan(real_catalog, "no-such-title")


def test_plan_over_the_generated_catalog(real_catalog: MirrorCatalog):
    assert kept_ids(plan(real_catalog, "demo-game")) == {"aa11bb22"}
    ark = plan(real_catalog, "ark-survival-evolved")
    assert ark["counts"] == {"mods": 2, "categories": 2, "trainers": 1}
    assert [group["category"] for group in ark["groups"]] == ["items", "player"]
    assert ark["trainers"][0]["source_trainer_id"] == "44872"


def test_plan_leaves_the_fixture_mirror_untouched(real_catalog: MirrorCatalog):
    mirror = real_catalog.mirror_root
    before = snapshot(mirror)
    plan(real_catalog, "ark-survival-evolved")
    assert before == snapshot(mirror)
    assert (mirror / "games" / "1" / "1" / "binaries" / "trainer.dll").read_bytes() == b"not-executed"


# -------------------------------------------------------------------- records


def test_record_calls_the_state_once_per_mod():
    result = sample_plan()
    state = FakeState()
    assert record(state, result, game_id="demo-game") == result["counts"]["mods"]
    assert len(state.calls) == 4
    assert state.calls[0] == ("demo-game", "40scrv4q", "demo-game", "planned")
    assert {call[3] for call in state.calls} == {"planned"}
    assert record(state, result, game_id="demo-game", status="in-progress") == 4
    assert {call[3] for call in state.calls} == {"planned", "in-progress"}


def test_record_without_a_promotion_recorder_raises():
    with pytest.raises(MirrorError, match="record_promotion"):
        record(EmptyState(), sample_plan(), game_id="demo-game")


def test_record_of_an_empty_plan_records_nothing():
    state = FakeState()
    result = sample_plan(limit=0)
    assert record(state, result, game_id="demo-game") == 0
    assert state.calls == []


def test_progress_zero_fills_missing_statuses():
    assert progress(FakeState({"planned": 3}), "demo-game") == {
        "planned": 3, "in-progress": 0, "implemented": 0, "abandoned": 0,
    }
    assert progress(FakeState({"implemented": "2", "mystery": 7}), "demo-game") == {
        "planned": 0, "in-progress": 0, "implemented": 2, "abandoned": 0,
    }
    assert progress(FakeState(), "demo-game") == {
        "planned": 0, "in-progress": 0, "implemented": 0, "abandoned": 0,
    }


def test_progress_without_a_counter_raises():
    with pytest.raises(MirrorError, match="promotion_counts"):
        progress(EmptyState(), "demo-game")


def test_progress_rejects_an_unexpected_counter_shape():
    state = FakeState()
    state.promotion_counts = lambda stable_id=None: 7
    with pytest.raises(MirrorError, match="mapping"):
        progress(state, "demo-game")
