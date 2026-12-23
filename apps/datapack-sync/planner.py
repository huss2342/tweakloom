"""Build a download preview using local Steam IDs and managed install receipts."""
from __future__ import annotations


_MODES = ("installed", "all", "custom")
_KINDS = ("trainer", "map")
_PREVIEW_FIELDS = ("id", "game_id", "title", "kind", "version", "bytes", "expanded_bytes")


def _choices(value: list[str], allowed, label: str) -> set[str]:
    if (not isinstance(value, list) or any(not isinstance(item, str) or item not in allowed for item in value)
            or len(set(value)) != len(value)):
        raise ValueError(f"Invalid {label} selection.")
    return set(value)


def _status(row: dict | None, prior: dict | None) -> str:
    if row is None:
        return "unavailable"
    if prior is None:
        return "available"
    if row["game_id"] != prior["game_id"] or row["kind"] != prior["kind"]:
        raise ValueError("The datapack reused an installed package ID for different content.")
    if row["version"] < prior["version"]:
        raise ValueError("The datapack offers an older version of an installed package.")
    if row["version"] == prior["version"] and any(
        row[key] != prior[key] for key in ("sha256", "bytes", "expanded_bytes", "path")
    ):
        raise ValueError("The datapack changed the bytes of a published package version.")
    health = prior.get("health", "ok")
    if health != "ok":
        if health not in ("missing", "changed"):
            raise ValueError("Invalid installed package status.")
        return health
    return "update" if row["version"] > prior["version"] else "installed"


def plan(
    catalog: dict,
    *,
    installed_steam_ids: set[str],
    scan_complete: bool,
    receipts: dict[str, dict],
    mode: str,
    selected: list[str],
    kinds: list[str],
    repairs: list[str],
    removals: list[str],
    excluded_games: list[str] | None = None,
    excluded_packages: list[str] | None = None,
) -> dict:
    """Preview work. Explicit repair/removal operates only on managed packages."""
    if mode not in _MODES or type(scan_complete) is not bool:
        raise ValueError("Invalid datapack selection mode.")
    current = {row["id"]: row for row in catalog["packages"]}
    all_rows = {**receipts, **current}
    game_ids = {row["game_id"] for row in all_rows.values()}
    installed_games = {
        row["game_id"] for row in all_rows.values() if not installed_steam_ids.isdisjoint(row["steam_app_ids"])
    }
    chosen_games = _choices(selected, game_ids, "game")
    chosen_kinds = _choices(kinds, _KINDS, "content type")
    excluded_game_ids = _choices([] if excluded_games is None else excluded_games, game_ids, "excluded game")
    excluded_package_ids = _choices([] if excluded_packages is None else excluded_packages, current, "excluded package")
    repair_ids = _choices(repairs, current.keys() & receipts.keys(), "reinstall")
    remove_ids = _choices(removals, receipts, "removal")
    if repair_ids & remove_ids:
        raise ValueError("A package cannot be reinstalled and removed together.")

    actions, packages, suggestions = [], [], []
    for package_id, candidate in sorted(
        all_rows.items(), key=lambda item: (item[1]["title"].casefold(), item[1]["kind"], item[0])
    ):
        row, prior = current.get(package_id), receipts.get(package_id)
        status = _status(row, prior)
        game_installed = candidate["game_id"] in installed_games
        # Maps follow the game, while trainers follow their own Steam app IDs.
        matched = (
            game_installed if candidate["kind"] == "map"
            else not installed_steam_ids.isdisjoint(candidate["steam_app_ids"])
        )
        follows_mode = (mode == "all" or (mode == "installed" and matched)
                        or (mode == "custom" and candidate["game_id"] in chosen_games))
        chosen = (row is not None and follows_mode and candidate["kind"] in chosen_kinds
                  and candidate["game_id"] not in excluded_game_ids and package_id not in excluded_package_ids)
        selected_here = package_id in repair_ids or (chosen and package_id not in remove_ids)
        packages.append({
            **{key: candidate[key] for key in _PREVIEW_FIELDS},
            **({"name": candidate["name"]} if "name" in candidate else {}),
            "matched": matched,
            "managed": prior is not None,
            "selected": selected_here,
            "status": status,
        })
        if scan_complete and prior is not None and prior["steam_app_ids"] and not game_installed:
            suggestions.append(package_id)
        if package_id in remove_ids:
            actions.append(_action(prior, "remove"))
        elif package_id in repair_ids:
            actions.append(_action(row, "reinstall"))
        elif chosen and status in ("available", "update", "missing"):
            actions.append(_action(row, {"available": "install", "update": "update", "missing": "reinstall"}[status]))

    return {
        "actions": actions,
        "packages": packages,
        "download_bytes": sum(row["bytes"] for row in actions),
        "disk_bytes": sum(row["expanded_bytes"] for row in actions),
        "removal_suggestions": suggestions,
        "scan_complete": scan_complete,
    }


def _action(row: dict, action: str) -> dict:
    removing = action == "remove"
    return {
        "id": row["id"], "action": action, "title": row["title"], "kind": row["kind"],
        **({"name": row["name"]} if "name" in row else {}),
        "version": row["version"], "bytes": 0 if removing else row["bytes"],
        "expanded_bytes": 0 if removing else row["expanded_bytes"],
    }
