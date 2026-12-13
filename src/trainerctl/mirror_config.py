"""Portable local-library settings: ``<root>/.workbench/mirror.toml``.

The file is Git-ignored and per-machine, like everything under ``.workbench/``.
It records the location of the local library and its generated catalog.
"""
from __future__ import annotations

import tomllib
import json
from dataclasses import dataclass
from pathlib import Path

from .files import require_plain_path
from .mirror_catalog import (
    SECRET_NAME_RE,
    MirrorError,
    default_catalog_dir,
    default_mirror_root,
)

SETTINGS_FILENAME = "mirror.toml"

SOURCE_FLAG = "flag"
SOURCE_LOCAL = "local-config"
SOURCE_DEFAULT = "default"

HEADER = (
    "# Tweakloom local library settings; internal paths travel with this folder.\n"
    "# Lives under .workbench/ (Git-ignored), machine-local like the rest of that folder.\n"
    "# Keep this file local and never store tokens or other credentials here.\n"
)


@dataclass
class MirrorSettings:
    """Resolved mirror location plus the precedence level that produced it."""

    mirror_root: Path
    catalog_dir: Path
    enabled: bool
    source: str
    settings_path: Path | None = None


def settings_path(root: Path) -> Path:
    return Path(root).resolve() / ".workbench" / SETTINGS_FILENAME


def _resolve(root: Path, value: object) -> Path | None:
    if value is None or (isinstance(value, str) and not value.strip()):
        return None
    if not isinstance(value, (str, Path)):
        raise MirrorError(f"[mirror] expected a path, got {type(value).__name__}")
    path = Path(str(value)).expanduser()
    return path.resolve() if path.is_absolute() else (root / path).resolve()


def _read_local(root: Path) -> dict:
    path = settings_path(root)
    if not path.is_file():
        return {}
    try:
        require_plain_path(path)
        with open(path, "rb") as handle:
            raw = tomllib.load(handle)
    except tomllib.TOMLDecodeError as exc:
        raise MirrorError(f"invalid TOML in {path}: {exc}") from exc
    except (OSError, ValueError) as exc:
        raise MirrorError(f"cannot read {path}: {exc}") from exc
    table = raw.get("mirror", {})
    if not isinstance(table, dict):
        raise MirrorError(f"{path}: [mirror] must be a table")
    return table


def load_settings(root: Path, mirror: str | Path | None = None,
                  output: str | Path | None = None, *,
                  require_exists: bool = True) -> MirrorSettings:
    """Flags win, then the Git-ignored local file, then the generated defaults.

    ``require_exists=False`` is the repair path used by ``mirror-index config``:
    a stale setting must stay readable so it can be pointed somewhere valid.
    """
    root = Path(root).resolve()
    # Unknown keys inside [mirror] are ignored: this file is inventory, not policy.
    table = _read_local(root)
    flag_root = _resolve(root, mirror)
    flag_catalog = _resolve(root, output)
    local_root = _resolve(root, table.get("root"))
    local_catalog = _resolve(root, table.get("catalog_dir"))

    enabled = table.get("enabled", True)
    if not isinstance(enabled, bool):
        raise MirrorError("[mirror] enabled must be a boolean")

    if flag_root is not None or flag_catalog is not None:
        source = SOURCE_FLAG
    elif local_root is not None or local_catalog is not None:
        source = SOURCE_LOCAL
    else:
        source = SOURCE_DEFAULT

    mirror_root = flag_root or local_root or default_mirror_root(root)
    if require_exists and (flag_root or local_root) and not mirror_root.is_dir():
        # A path someone configured is a promise; a silent fallback would hide it.
        raise MirrorError(f"mirror root does not exist: {mirror_root}")
    return MirrorSettings(mirror_root, flag_catalog or local_catalog or default_catalog_dir(root),
                          enabled, source, settings_path(root))


def write_settings(root: Path, mirror_root: Path, catalog_dir: Path | None = None,
                   enabled: bool = True) -> Path:
    root = Path(root).resolve()
    mirror = _resolve(root, mirror_root)
    catalog = _resolve(root, catalog_dir) if catalog_dir else default_catalog_dir(root)
    if mirror is None:
        raise MirrorError("mirror root is required")
    for label, value in (("mirror root", mirror), ("catalog dir", catalog)):
        if SECRET_NAME_RE.search(str(value)):
            raise MirrorError(f"refusing to store a credential-shaped {label}: {value}")
    if not mirror.is_dir():
        raise MirrorError(f"mirror root does not exist: {mirror}")

    path = settings_path(root)
    path.parent.mkdir(parents=True, exist_ok=True)
    require_plain_path(path.parent)
    def portable(value: Path) -> str:
        return value.relative_to(root).as_posix() if value.is_relative_to(root) else value.as_posix()
    lines = [HEADER, "[mirror]", f'root = {json.dumps(portable(mirror))}',
             f'catalog_dir = {json.dumps(portable(catalog))}', f"enabled = {'true' if enabled else 'false'}"]
    path.write_text("\n".join(lines) + "\n", encoding="utf-8")
    return path


def describe(settings: MirrorSettings) -> dict:
    """JSON-safe view of the resolution; the mirror may legitimately be absent."""
    return {
        "mirror_root": settings.mirror_root.as_posix(),
        "catalog_dir": settings.catalog_dir.as_posix(),
        "enabled": settings.enabled,
        "source": settings.source,
        "settings_path": (settings.settings_path.as_posix() if settings.settings_path else None),
        "mirror_exists": settings.mirror_root.is_dir(),
    }
