"""Trainer manifest loading and validation (trainer/manifest.toml)."""
from __future__ import annotations

import re
import tomllib
from dataclasses import dataclass
from pathlib import Path
from typing import Any
from .files import is_package_path, require_plain_path

GAME_ID_RE = re.compile(r"^[a-z][a-z0-9-]{1,62}$")
SEMVER_RE = re.compile(r"^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?$")
SUPPORTED_SCHEMA_VERSION = 1


class ManifestError(ValueError):
    """Raised when a trainer manifest is invalid."""


def _load_toml(path: Path) -> dict[str, Any]:
    try:
        require_plain_path(Path(path))
        with open(path, "rb") as fh:
            return tomllib.load(fh)
    except FileNotFoundError as exc:
        raise ManifestError(f"manifest not found: {path}") from exc
    except tomllib.TOMLDecodeError as exc:
        raise ManifestError(f"invalid TOML in {path}: {exc}") from exc
    except (OSError, ValueError) as exc:
        raise ManifestError(f"cannot read manifest {path}: {exc}") from exc


def _table(raw, name, path, *, required=False):
    value = raw.get(name, {} if not required else None)
    if not isinstance(value, dict):
        raise ManifestError(f"{path}: missing or invalid [{name}] table")
    return value


def _strings(table, key, path):
    value = table.get(key, [])
    if not isinstance(value, list) or any(not isinstance(v, str) or not v.strip() for v in value):
        raise ManifestError(f"{path}: {key} must be a list of nonempty strings")


def _text(table, key, path, *, required=False):
    value = table.get(key, "")
    if not isinstance(value, str) or (required and not value.strip()):
        raise ManifestError(f"{path}: {key} is required and must be a string")


def _schema(raw, path):
    value = raw.get("schema_version")
    if type(value) is not int or value != SUPPORTED_SCHEMA_VERSION:
        raise ManifestError(f"{path}: unsupported schema_version {value!r}")


@dataclass
class TrainerManifest:
    """Validated view of a trainer's trainer/manifest.toml."""

    raw: dict[str, Any]
    path: Path

    @property
    def schema_version(self) -> int:
        return int(self.raw.get("schema_version", -1))

    @property
    def id(self) -> str:
        return self.raw["trainer"]["id"]

    @property
    def game_id(self) -> str:
        return self.raw["trainer"]["game_id"]

    @property
    def version(self) -> str:
        return self.raw["trainer"]["version"]

    @property
    def runtime(self) -> str:
        return self.raw["trainer"].get("runtime", "lua")

    @property
    def entrypoint(self) -> str:
        return self.raw["trainer"].get("entrypoint", "src/main.lua")

    @property
    def supported_builds(self) -> list[str]:
        return list(self.raw.get("compatibility", {}).get("supported_builds", []))


def load_trainer_manifest(path: Path) -> TrainerManifest:
    return parse_trainer_manifest(_load_toml(path), path)


def parse_trainer_manifest(raw: dict[str, Any], path: Path) -> TrainerManifest:
    """Validate already-parsed metadata without opening or extracting files."""
    _schema(raw, path)
    trainer = _table(raw, "trainer", path, required=True)
    for key in ("id", "game_id", "version"):
        if not isinstance(trainer.get(key), str) or not trainer[key].strip():
            raise ManifestError(f"{path}: trainer.{key} is required")
    if not GAME_ID_RE.fullmatch(trainer["id"]):
        raise ManifestError(f"{path}: trainer.id {trainer['id']!r} is not a valid slug")
    if not GAME_ID_RE.fullmatch(trainer["game_id"]):
        raise ManifestError(f"{path}: trainer.game_id must be a valid slug")
    if not SEMVER_RE.fullmatch(trainer["version"]):
        raise ManifestError(
            f"{path}: trainer.version {trainer['version']!r} is not valid semver"
        )
    _text(trainer, "runtime", path)
    entrypoint = trainer.get("entrypoint", "src/main.lua")
    if not isinstance(entrypoint, str) or not is_package_path(entrypoint) or not entrypoint.startswith("src/"):
        raise ManifestError(f"{path}: unsafe or unsupported trainer.entrypoint")
    compatibility = _table(raw, "compatibility", path)
    _strings(compatibility, "supported_builds", path)
    _text(compatibility, "platform", path)
    return TrainerManifest(raw=raw, path=path)


def require_trainer_entrypoint(trainer: TrainerManifest) -> None:
    """Require the declared entry point to be an ordinary trainer source file."""
    path = trainer.path.parent / trainer.entrypoint
    require_plain_path(path)
    if not path.is_file():
        raise ManifestError(f"trainer entrypoint does not exist: {trainer.entrypoint}")
