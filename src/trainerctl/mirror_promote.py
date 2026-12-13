"""Human-in-the-loop bridge from a mirrored third-party title to Tweakloom promotions.

The generated catalog is the only input: this module turns one mirror title into a
port plan and planned promotion records. Labels and semantics only — never a binary,
an offset, an anti-cheat technique, or anything executable. A recorded promotion means "planned"; it never
means something was implemented, tested, or is release-eligible.
"""
from __future__ import annotations

import re
from typing import Any

from .mirror_catalog import MirrorError, SECRET_NAME_RE

STATUS_KEYS = ("planned", "in-progress", "implemented", "abandoned")
UNCATEGORISED = "uncategorised"
MAX_FIELD_CHARS = 160

BOUNDARY = (
    "Mirror labels and semantics only: nothing listed here is executable, verified, "
    "or an implementation."
)

# SECRET_NAME_RE already covers credential wording; mirror rows also carry the
# publisher's own anti-cheat/evasion vocabulary and raw memory offsets, which can
# never be rendered as a portable label, so both extra shapes are dropped too.
EXCLUDED_SHAPE_RE = re.compile(
    r"anti.?cheat|ban.?guard|evasion|0x[0-9a-f]{2,}|\b[0-9a-f]{8,}\b", re.I
)


def _text(value: object) -> str:
    return "" if value is None else " ".join(str(value).split())


def _field(value: object) -> str:
    return _text(value)[:MAX_FIELD_CHARS]


def _excluded(*values: str) -> bool:
    return any(SECRET_NAME_RE.search(value) or EXCLUDED_SHAPE_RE.search(value)
               for value in values if value)


def plan(catalog: Any, stable_id: str, limit: int | None = None) -> dict:
    """Read-only port plan over one catalog title; the mirror is never touched."""
    detail = catalog.detail(stable_id)
    title = detail.get("title") or {}
    trainers = [
        {
            "source_trainer_id": _field(trainer.get("source_trainer_id")),
            "loader": _field(trainer.get("loader")),
            "supported_count": int(trainer.get("supported_count") or 0),
            "cheat_count": int(trainer.get("cheat_count") or 0),
            "has_binaries": bool(trainer.get("has_binaries")),
        }
        for trainer in detail.get("trainers") or []
    ]

    grouped: dict[str, list[dict]] = {}
    kept = 0
    for cheat in detail.get("cheats") or []:
        mod_id = _field(cheat.get("uuid"))
        name = _field(cheat.get("name"))
        category = _field(cheat.get("category"))
        kind = _field(cheat.get("type"))
        target = _field(cheat.get("target"))
        if not mod_id or _excluded(name, category, kind, target):
            # A row with no ID cannot be promoted, and no forbidden shape is portable.
            continue
        if limit is not None and kept >= limit:
            break
        grouped.setdefault(category or UNCATEGORISED, []).append({
            "mod_id": mod_id,
            "name": name,
            "type": kind,
            "target": target,
            "hotkey": _field(cheat.get("label")),
            "portable": bool(name and category and target),
        })
        kept += 1

    groups = [{"category": key, "mods": grouped[key]} for key in sorted(grouped)]
    return {
        "stable_id": _field(title.get("stable_id")) or _field(stable_id),
        "title": _field(title.get("name")) or _field(stable_id),
        "source_title_id": _field(title.get("source_title_id")),
        "trainers": trainers,
        "groups": groups,
        "counts": {
            "mods": sum(len(group["mods"]) for group in groups),
            "categories": len(groups),
            "trainers": len(trainers),
        },
        "boundary": BOUNDARY,
    }


# ------------------------------------------------------------------- records


def record(state: Any, plan_dict: dict, *, game_id: str, status: str = "planned") -> int:
    """Record one planned promotion per mod in the plan; nothing is implemented."""
    recorder = getattr(state, "record_promotion", None)
    if not callable(recorder):
        raise MirrorError(
            "state has no record_promotion(); update trainerctl.state before promoting"
        )
    stable_id = _field(plan_dict.get("stable_id"))
    recorded = 0
    for group in plan_dict.get("groups") or []:
        for mod in group.get("mods") or []:
            recorder(stable_id, _field(mod.get("mod_id")), game_id=game_id, status=status)
            recorded += 1
    return recorded


def progress(state: Any, stable_id: str) -> dict:
    """Promotion counts for one title, zero-filled; absence of a row is not progress."""
    counter = getattr(state, "promotion_counts", None)
    if not callable(counter):
        raise MirrorError(
            "state has no promotion_counts(); update trainerctl.state before promoting"
        )
    counts = counter(stable_id) or {}
    if not isinstance(counts, dict):
        raise MirrorError("promotion_counts() must return a {status: count} mapping")
    return {key: int(counts.get(key) or 0) for key in STATUS_KEYS}
