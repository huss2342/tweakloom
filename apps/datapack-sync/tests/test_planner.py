from pathlib import Path
import sys

import pytest

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))
try:
    from planner import plan
finally:
    sys.path.pop(0)


def package(game, *, kind="trainer", steam_id="100", version=1, size=101):
    package_id = f"{game}-{kind}"
    digest = f"{version:064x}"
    return {
        "id": package_id, "game_id": game, "title": game.capitalize(), "kind": kind,
        "steam_app_ids": [steam_id], "version": version, "bytes": size, "expanded_bytes": 2 * size,
        "sha256": digest, "path": f"packs/{package_id}/{version}/{digest}.zip",
    }


def preview(*rows, **options):
    args = {
        "installed_steam_ids": {"100"}, "scan_complete": True, "receipts": {}, "mode": "installed",
        "selected": [], "kinds": ["trainer", "map"], "repairs": [], "removals": [],
    }
    return plan({"packages": rows}, **{**args, **options})


def test_default_all_and_custom_modes_show_exact_totals():
    trainer = package("quarry")
    map_pack = package("quarry", kind="map", size=500)
    other = package("grove", steam_id="101", size=250)
    default = preview(trainer, map_pack, other, kinds=["trainer"])
    assert default["download_bytes"] == 101
    assert default["disk_bytes"] == 202
    assert [(row["id"], row["action"]) for row in default["actions"]] == [("quarry-trainer", "install")]
    all_games = preview(trainer, map_pack, other, mode="all")
    assert all_games["download_bytes"] == 851 and len(all_games["actions"]) == 3
    custom = preview(trainer, map_pack, other, mode="custom", selected=["grove"])
    assert custom["download_bytes"] == 250 and custom["actions"][0]["id"] == "grove-trainer"


def test_installed_games_allow_individual_game_and_package_exclusions():
    trainer = package("quarry")
    map_pack = package("quarry", kind="map", size=500)
    other = package("grove", steam_id="101", size=250)
    result = preview(trainer, map_pack, other, installed_steam_ids={"100", "101"},
                     excluded_games=["grove"], excluded_packages=["quarry-map"])
    assert [row["id"] for row in result["actions"]] == ["quarry-trainer"]
    assert [row["id"] for row in result["packages"] if row["selected"]] == ["quarry-trainer"]
    assert result["download_bytes"] == 101 and result["disk_bytes"] == 202


def test_installed_games_include_maps_and_compatible_trainers_for_the_whole_game():
    trainer = package("quarry")
    alternate = {
        **package("quarry", steam_id="101"),
        "id": "quarry-trainer-alt",
        "path": f"packs/quarry-trainer-alt/1/{1:064x}.zip",
    }
    map_pack = package("quarry", kind="map", steam_id="101", size=500)
    rows = (trainer, alternate, map_pack)
    result = preview(*rows)
    assert {row["id"] for row in result["actions"]} == {trainer["id"], map_pack["id"]}
    assert result["download_bytes"] == 601
    assert {row["id"] for row in result["packages"] if not row["matched"]} == {alternate["id"]}
    assert preview(*rows, excluded_games=["quarry"])["actions"] == []
    assert len(preview(*rows, mode="custom", selected=["quarry"])["actions"]) == len(rows)

    installed_map = preview(*rows, receipts={map_pack["id"]: map_pack})
    assert installed_map["removal_suggestions"] == []


def test_pack_label_stays_with_game_name_in_the_picker_and_plan():
    result = preview({**package("quarry", kind="map"), "name": "Upper quarry"})
    for section in ("packages", "actions"):
        assert (result[section][0]["title"], result[section][0]["name"]) == ("Quarry", "Upper quarry")


def test_updates_missing_and_modified_managed_content():
    trainer = package("quarry")
    map_pack = package("quarry", kind="map")
    other = package("grove", steam_id="101")
    receipts = {
        trainer["id"]: trainer,
        map_pack["id"]: dict(map_pack, health="missing"),
        other["id"]: dict(other, health="changed"),
    }
    newer = package("quarry", version=2, size=110)
    result = preview(newer, map_pack, other, mode="all", receipts=receipts)
    assert {row["id"]: row["status"] for row in result["packages"]} == {
        "quarry-trainer": "update", "quarry-map": "missing", "grove-trainer": "changed",
    }
    assert {row["id"]: row["action"] for row in result["actions"]} == {
        "quarry-trainer": "update", "quarry-map": "reinstall",
    }
    explicit = preview(newer, map_pack, other, receipts=receipts, repairs=[other["id"]])
    assert any(row["id"] == other["id"] and row["action"] == "reinstall" for row in explicit["actions"])


def test_unchanged_and_withdrawn_managed_content_never_change_implicitly():
    trainer = package("quarry")
    retired = package("grove", steam_id="101")
    receipts = {row["id"]: row for row in (trainer, retired)}
    result = preview(trainer, receipts=receipts)
    assert result["actions"] == []
    assert result["download_bytes"] == result["disk_bytes"] == 0
    assert result["removal_suggestions"] == [retired["id"]]
    assert result["packages"][0]["status"] == "unavailable"
    partial = preview(trainer, receipts=receipts, scan_complete=False)
    assert partial["removal_suggestions"] == []
    explicit = preview(trainer, receipts=receipts, scan_complete=False, removals=[retired["id"]])
    assert [(row["id"], row["action"]) for row in explicit["actions"]] == [(retired["id"], "remove")]


def test_changed_scan_only_uses_positive_steam_matches():
    trainer = package("quarry")
    other = package("grove", steam_id="101")
    receipts = {trainer["id"]: trainer}
    result = preview(trainer, other, receipts=receipts, installed_steam_ids={"101"}, scan_complete=False)
    assert [(row["id"], row["action"]) for row in result["actions"]] == [(other["id"], "install")]
    assert result["removal_suggestions"] == []


def test_explicit_removal_takes_precedence_over_all_mode():
    trainer = package("quarry")
    result = preview(package("quarry", version=2), mode="all", receipts={trainer["id"]: trainer},
                     removals=[trainer["id"]])
    assert result["actions"] == [{
        "id": trainer["id"], "action": "remove", "title": "Quarry", "kind": "trainer",
        "version": 1, "bytes": 0, "expanded_bytes": 0,
    }]


@pytest.mark.parametrize("selection", [
    {"selected": ["unknown-game"]}, {"kinds": ["trainer", "trainer"]}, {"mode": "everything"},
    {"repairs": ["quarry-trainer"]}, {"removals": ["quarry-trainer"]},
    {"excluded_games": ["unknown-game"]}, {"excluded_packages": ["unknown-package"]},
    {"excluded_packages": ["quarry-trainer", "quarry-trainer"]},
])
def test_invalid_choices_cannot_address_unmanaged_packages(selection):
    with pytest.raises(ValueError):
        preview(package("quarry"), **selection)


def test_conflicting_repairs_and_removals_are_rejected():
    trainer = package("quarry")
    with pytest.raises(ValueError, match="reinstalled and removed"):
        preview(trainer, receipts={trainer["id"]: trainer}, repairs=[trainer["id"]], removals=[trainer["id"]])


@pytest.mark.parametrize("change", [
    {"sha256": "3" * 64}, {"bytes": 5}, {"version": 0}, {"game_id": "another-game"}, {"kind": "map"},
])
def test_republished_or_repurposed_package_is_rejected(change):
    trainer = package("quarry")
    with pytest.raises(ValueError):
        preview(dict(trainer, **change), receipts={trainer["id"]: trainer})
