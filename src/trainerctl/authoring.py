"""Static checks for a trainer's controls document and Lua source."""
from __future__ import annotations

import json
import re
import unicodedata
from pathlib import Path

from .files import require_plain_path
from .manifests import TrainerManifest, require_trainer_entrypoint

#: A trainer's controls document (the trainer-host v1 schema).
OWNER_CONTROLS_NAME = "controls.json"


class AuthoringError(ValueError):
    """Local source or its input failed an authoring check."""


MAX_DOCUMENT_BYTES = 128 * 1024
MAX_ENTRIES = 128
MAX_LUA_BYTES = 64 * 1024
CONTROL_ID = re.compile(r"[a-z0-9]+(?:-[a-z0-9]+)*")
# Match the desktop's Windows path policy for ASCII folder IDs.
RESERVED_FOLDER = re.compile(r"con|prn|aux|nul|(?:com|lpt)[0-9]")
LUA_EXECUTION_ABI = "tweakloom-lua54-v1"
STARTER_LUA = (
    "-- Edit the control declarations in controls.json. This starter has no effects.\n"
    "return {\n    on_set = function(control_id, value, snapshot)\n        return {}\n    end,\n}\n"
)


def _require(ok: bool, field: str, message: str) -> None:
    if not ok:
        raise AuthoringError(f"{field}: {message}")


def _fields(value, field: str, *keys: str) -> None:
    _require(isinstance(value, dict) and value.keys() == set(keys), field,
             f"expected exactly {', '.join(keys)}")


def _array(value, field: str, maximum: int, minimum: int = 0) -> list:
    _require(isinstance(value, list) and minimum <= len(value) <= maximum, field,
             f"expected an array of {minimum} to {maximum} entries")
    return value


def _id(value, field: str) -> None:
    _require(isinstance(value, str) and len(value) <= 64 and CONTROL_ID.fullmatch(value) is not None,
             field, "expected a lowercase kebab-case ID of 1 to 64 ASCII characters")


def _add_id(value, field: str, seen: set[str]) -> None:
    _id(value, field)
    _require(value not in seen, field, "duplicate ID")
    seen.add(value)


def _ids(value, field: str, maximum: int) -> set[str]:
    seen: set[str] = set()
    for index, item in enumerate(_array(value, field, maximum)):
        _add_id(item, f"{field}[{index}]", seen)
    return seen


def _text(value, field: str, minimum: int, maximum: int, *, trimmed: bool = True) -> None:
    _require(isinstance(value, str) and minimum <= len(value) <= maximum
             and (not trimmed or value == value.strip())
             and all(unicodedata.category(char) not in ("Cc", "Cs") for char in value),
             field, f"expected {'trimmed ' if trimmed else ''}text of {minimum} to {maximum} characters")


def _value_spec(value, field: str) -> None:
    kind = value.get("kind") if isinstance(value, dict) else None
    if kind == "toggle":
        _fields(value, field, "kind", "default")
        _require(type(value["default"]) is bool, f"{field}.default", "expected a boolean")
    elif kind in ("number", "slider"):
        _fields(value, field, "kind", "default", "min", "max", "step")
        default, minimum, maximum, step = (value[key] for key in ("default", "min", "max", "step"))
        _require(all(type(number) in (int, float) for number in (default, minimum, maximum, step))
                 and -1e6 <= minimum <= default <= maximum <= 1e6 and 1e-6 <= step <= 2e6,
                 field, "expected a bounded numeric range and positive step")
        delta = default - minimum
        _require(abs(delta - round(delta / step) * step) <= max(1e-10, step * 1e-9),
                 f"{field}.default", "must align with min and step")
    elif kind == "select":
        _fields(value, field, "kind", "default", "options")
        seen: set[str] = set()
        for index, choice in enumerate(_array(value["options"], f"{field}.options", 64, 1)):
            option = f"{field}.options[{index}]"
            _fields(choice, option, "value", "label")
            _add_id(choice["value"], f"{option}.value", seen)
            _text(choice["label"], f"{option}.label", 1, 80)
        _id(value["default"], f"{field}.default")
        _require(value["default"] in seen, f"{field}.default", "must match an option value")
    elif kind == "text":
        _fields(value, field, "kind", "default", "max_length")
        maximum = value["max_length"]
        _require(type(maximum) is int and 1 <= maximum <= 256, f"{field}.max_length",
                 "expected an integer between 1 and 256")
        _text(value["default"], f"{field}.default", 0, maximum, trimmed=False)
    else:
        raise AuthoringError(f"{field}.kind: expected toggle, number, slider, select or text")


def _validate_document(document: dict) -> None:
    # Keep draft checks aligned with trainer-host model.rs and admission limits.
    _fields(document, OWNER_CONTROLS_NAME, "schema_version", "controls", "bindings")
    version = document["schema_version"]
    _require(type(version) is int and version == 1, "schema_version", "expected integer 1")
    binding_ids: set[str] = set()
    for index, binding in enumerate(_array(document["bindings"], "bindings", MAX_ENTRIES)):
        field = f"bindings[{index}]"
        _fields(binding, field, "id", "value")
        _add_id(binding["id"], f"{field}.id", binding_ids)
        _value_spec(binding["value"], f"{field}.value")

    control_ids: set[str] = set()
    for index, control in enumerate(_array(document["controls"], "controls", MAX_ENTRIES, 1)):
        field = f"controls[{index}]"
        _fields(control, field, "id", "label", "description", "required_benefits", "bindings", "value")
        _add_id(control["id"], f"{field}.id", control_ids)
        _text(control["label"], f"{field}.label", 1, 80)
        _text(control["description"], f"{field}.description", 0, 240)
        _ids(control["required_benefits"], f"{field}.required_benefits", 16)
        refs = _ids(control["bindings"], f"{field}.bindings", 64)
        _require(refs <= binding_ids, f"{field}.bindings", "references an undeclared binding")
        _value_spec(control["value"], f"{field}.value")

    pending = [document]
    count = 0
    while pending:
        count += 1
        _require(count <= 10_000, OWNER_CONTROLS_NAME, "document exceeds 10000 JSON values")
        item = pending.pop()
        if isinstance(item, dict):
            pending.extend(item.values())
        elif isinstance(item, list):
            pending.extend(item)


def _unique_keys(pairs: list[tuple[str, object]]) -> dict:
    result: dict = {}
    for key, value in pairs:
        _require(key not in result, OWNER_CONTROLS_NAME, "duplicate JSON key")
        result[key] = value
    return result


def _reject_constant(_value: str) -> None:
    raise AuthoringError(f"{OWNER_CONTROLS_NAME}: expected finite JSON numbers")


def _plain_file(path: Path) -> None:
    try:
        require_plain_path(path)
    except ValueError as exc:
        raise AuthoringError(str(exc)) from exc
    _require(path.is_file(), path.name, "expected an ordinary file")


def read_controls(path: Path, *, single_link: bool = False) -> dict:
    """Validate an editable document without loading or running any source."""
    try:
        _plain_file(path)
        if single_link:
            _require(path.stat().st_nlink == 1, OWNER_CONTROLS_NAME, "expected an ordinary single-link file")
        with path.open("rb") as stream:
            data = stream.read(MAX_DOCUMENT_BYTES + 1)
    except FileNotFoundError as exc:
        raise AuthoringError(f"{OWNER_CONTROLS_NAME} is missing.") from exc
    return parse_controls(data)


def parse_controls(data: bytes) -> dict:
    """Validate controls.json bytes already read from one ordinary file."""
    _require(len(data) <= MAX_DOCUMENT_BYTES, OWNER_CONTROLS_NAME, "document exceeds 128 KiB")
    try:
        document = json.loads(data.decode("utf-8"), object_pairs_hook=_unique_keys,
                              parse_constant=_reject_constant)
    except AuthoringError:
        raise
    except json.JSONDecodeError as exc:
        raise AuthoringError(f"{OWNER_CONTROLS_NAME}: invalid JSON at line {exc.lineno}, "
                             f"column {exc.colno}") from exc
    except (ValueError, RecursionError) as exc:
        raise AuthoringError(f"{OWNER_CONTROLS_NAME}: expected a bounded UTF-8 JSON document") from exc
    _validate_document(document)
    return document


def validate_controls_document(document: dict) -> str:
    """Check a whole v1 document and return its canonical file text."""
    _validate_document(document)
    text = json.dumps(document, indent=2) + "\n"
    _require(len(text.encode("utf-8")) <= MAX_DOCUMENT_BYTES, OWNER_CONTROLS_NAME, "document exceeds 128 KiB")
    return text


def starter_trainer_manifest(game_id: str, *, platform: str | None = None,
                             trainer_id: str | None = None, code_first: bool = False) -> str:
    """A code-first project declares its controls in its Lua file, so it names no
    controls.json in an [execution] table."""
    compatibility_platform = f'platform = "{platform}"\n' if platform else ""
    execution = '' if code_first else (
        f'\n[execution]\nabi = "{LUA_EXECUTION_ABI}"\ncontrols = "{OWNER_CONTROLS_NAME}"\n')
    return (
        'schema_version = 1\n\n[trainer]\n'
        f'id = "{trainer_id or game_id}"\ngame_id = "{game_id}"\n'
        'version = "0.1.0"\nruntime = "lua"\nentrypoint = "src/main.lua"\n'
        '\n[compatibility]\n'
        f'{compatibility_platform}supported_builds = []\n'
        f'{execution}'
    )


def check_lua_entrypoint(trainer: TrainerManifest) -> None:
    """Check the static Lua source envelope without parsing or running Lua."""
    _require(trainer.runtime == "lua" and trainer.entrypoint.endswith(".lua"),
             "trainer entry point", "expected a Lua source path")
    path = trainer.path.parent / trainer.entrypoint
    try:
        require_trainer_entrypoint(trainer)
        _require(path.stat().st_nlink == 1, "trainer entry point", "expected an ordinary single-link file")
        with path.open("rb") as stream:
            data = stream.read(MAX_LUA_BYTES + 1)
        data.decode("utf-8")
    except (OSError, ValueError) as exc:
        raise AuthoringError("trainer entry point: expected an ordinary UTF-8 Lua source file") from exc
    _require(bool(data.strip()) and len(data) <= MAX_LUA_BYTES and b"\0" not in data
             and not data.startswith(b"\x1b"), "trainer entry point", "expected Lua source within 64 KiB")
