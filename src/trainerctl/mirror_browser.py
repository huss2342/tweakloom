"""Offline catalog browser: every game, its trainers and its maps in one HTML page.

A single self-contained file over the generated catalog index. The data island
holds compact arrays, routing and filtering happen client-side, artwork and map
thumbnails resolve through the mirror's own asset cache, and each map card links
to the viewer page generated beside this file. Nothing here is a customer
surface — it reads research data only.
"""
from __future__ import annotations

import hashlib
import json
import os
import stat
import unicodedata
from base64 import b64encode
from pathlib import Path
from urllib.parse import quote

from . import __version__
from .dashboard import _icon, _mark
from .files import atomic_write_utf8
from .library_covers import (ART_FILES, COVER_INDEX, COVERS_DIR, MAX_INDEX_BYTES, read_json_file,
                             steam_app_ids, tile_covers, title_art, validate_index)
from .mirror_catalog import BROWSER_NAME, MirrorCatalog
from .mod_project import _control_key as _control_key  # Used by trainer_plan.
from .mod_project import read_catalog_project_rows

NO_LIMIT = -1
DASHBOARD_CSS = Path(__file__).resolve().parent / "ui" / "dashboard.css"

BOUNDARY = ("Local research data — inventory, not verification. Nothing here was executed, "
            "and it ships in no release package.")


def base_css() -> str:
    """Reuse the workbench design system so this view is not a second look-and-feel."""
    shared = DASHBOARD_CSS.read_text(encoding="utf-8") if DASHBOARD_CSS.is_file() else ""
    controls = CONTROLS_CSS.read_text(encoding="utf-8") if CONTROLS_CSS.is_file() else ""
    return "\n".join((shared, STYLE, controls))


def _file_base(mirror_root: Path, page_dir: Path | None = None) -> str:
    """A portable asset prefix, or a file URI when no page context is supplied."""
    if page_dir is not None:
        relative = _relative_link(page_dir, mirror_root)
        if relative is None:
            raise ValueError("Library data and generated pages must be on the same drive")
        return relative.rstrip('/') + '/'
    posix = str(Path(mirror_root).resolve()).replace("\\", "/")
    return "file:///" + quote(posix.lstrip("/"), safe="/:").rstrip("/") + "/"


def _load_rows(connection, sql: str, params: tuple = ()) -> list:
    return [tuple(row) for row in connection.execute(sql, params)]


def _relative_link(page_dir: Path, target: Path) -> str | None:
    """A page-relative href, or None when the target is on another drive."""
    try:
        relative = Path(os.path.relpath(target, page_dir))
    except ValueError:
        return None
    return "/".join(quote(part, safe="") for part in relative.parts)


SCRIPT = ((DASHBOARD_CSS.parent / "library-controls.js").read_text(encoding="utf-8") + "\n"
          + (DASHBOARD_CSS.parent / "mirror-browser.js").read_text(encoding="utf-8") + "\n"
          + (DASHBOARD_CSS.parent / "appearance.js").read_text(encoding="utf-8"))
STYLE = (DASHBOARD_CSS.parent / "mirror-browser.css").read_text(encoding="utf-8")
CONTROLS_CSS = DASHBOARD_CSS.parent / "library-controls.css"


# Steam's portrait library capsule (600x900), shown on the My Games shelf and the game hero.
PORTRAIT_FILE = "library_600x900.jpg"


def _portrait_ids(mirror_root: Path, page_ids: dict[str, str], tiles: dict[str, str]) -> list[str]:
    """Stable IDs whose verified local cover folder also holds the portrait capsule.

    Only folders that already supplied this title's tile art qualify (the same
    source-title and link checks); the portrait itself must be a plain, unlinked
    file whose size matches the cover index. Any doubt leaves the title out.
    """
    covers_root = Path(mirror_root) / COVERS_DIR
    try:
        titles = validate_index(read_json_file(covers_root / COVER_INDEX, MAX_INDEX_BYTES))
    except (OSError, ValueError, TypeError, AttributeError):
        return []
    found = []
    for stable_id, tile in tiles.items():
        entry = titles.get(stable_id)
        if (not tile.startswith(f"{COVERS_DIR}/{stable_id}/") or not isinstance(entry, dict)
                or entry.get("source_title_id") != page_ids.get(stable_id)
                or not isinstance(entry.get("files"), dict)):
            continue
        record = entry["files"].get(PORTRAIT_FILE)
        size = record.get("bytes") if isinstance(record, dict) else None
        if type(size) is not int or size <= 0:
            continue
        try:
            info = (covers_root / stable_id / PORTRAIT_FILE).lstat()
        except OSError:
            continue
        if (stat.S_ISREG(info.st_mode) and info.st_size == size
                and not getattr(info, "st_file_attributes", 0) & 0x400):
            found.append(stable_id)
    return sorted(found)


def _script_hash(payload: str) -> str:
    return b64encode(hashlib.sha256(payload.encode("utf-8")).digest()).decode()


def _promotion_rows(promotions: dict[str, object] | None) -> dict:
    """Compact [planned, in-progress, implemented] rows; absent means no port queue."""
    rows = {}
    for stable_id, value in (promotions or {}).items():
        counts = value if isinstance(value, dict) else {}
        rows[stable_id] = [
            int(counts.get("planned", 0) or 0),
            int(counts.get("in-progress", 0) or 0),
            int(counts.get("implemented", 0) or 0),
        ]
    return rows


def _genre_names(raw: str) -> dict:
    try:
        parsed = json.loads(raw) if raw else {}
    except ValueError:
        return {}
    return {str(key): str(value) for key, value in parsed.items()} if isinstance(parsed, dict) else {}


GAME_ALIASES = DASHBOARD_CSS.parent / "game-aliases.json"


def builtin_aliases(path: Path = GAME_ALIASES) -> dict[str, list[str]]:
    """Built-in short names for games ("CoD"), keyed by folded title start, for search.

    Committed data. An unreadable file or a doubtful entry is left out: the page still
    searches titles and the short names it works out from them. Keys are lower-case
    letters and digits in single-space words, numbers in digits (a later all-i/v/x word
    would read as a Roman numeral and never match).
    """
    try:
        data = json.loads(path.read_text(encoding="utf-8"))
    except (OSError, ValueError):
        return {}
    entries = data.get("aliases") if isinstance(data, dict) and data.get("version") == 1 else None
    if not isinstance(entries, dict):
        return {}
    allowed = set("abcdefghijklmnopqrstuvwxyz0123456789")
    aliases: dict[str, list[str]] = {}
    for key, names in list(entries.items())[:2000]:
        words = key.split(" ") if isinstance(key, str) and len(key) <= 120 else [""]
        if (not all(word and set(word) <= allowed for word in words)
                or any(set(word) <= set("ivx") for word in words[1:])
                or not isinstance(names, list) or not 1 <= len(names) <= 8
                or not all(isinstance(name, str) and 1 <= len(name) <= 32 and name.isprintable()
                           and sum(char.isalnum() for char in name) >= 2 for name in names)):
            continue
        aliases[key] = list(names)
    return aliases


def _metadata_dict(meta: dict, key: str) -> dict:
    try:
        value = json.loads(meta.get(key, "{}"))
    except ValueError:
        return {}
    return {name: ids for name, ids in value.items()
            if isinstance(ids, list) and all(isinstance(app_id, str) for app_id in ids)} if isinstance(value, dict) else {}


def render_browser(catalog: MirrorCatalog, *, include_mods: bool = True, limit: int = 0,
                   promotions: dict[str, object] | None = None,
                   page_dir: Path | None = None,
                   installed_games: list[dict] | None = None) -> str:
    """Render the catalog page; every string is JSON-encoded, never interpolated."""
    # The map renderer reuses the browser's offline asset and style helpers.
    from .mirror_maps import current_map_pages, map_page_generation

    here = Path(page_dir) if page_dir else catalog.out_dir
    with catalog.reading() as connection:
        meta = {row["key"]: row["value"] for row in connection.execute("SELECT key, value FROM meta")}
        managed_trainers = ([row[0] for row in connection.execute(
            "SELECT DISTINCT stable_id FROM datapack_trainers ORDER BY stable_id")]
            if "datapack_trainer_variants" in meta else [])
        generated = meta.get("generated_utc", "")
        mirror_root = str(catalog.mirror_root)
        counts = {key[len("count_"):]: int(value) for key, value in meta.items()
                  if key.startswith("count_") and value.isdigit()}
        sql_limit = int(limit) if limit and limit > 0 else NO_LIMIT
        projects = read_catalog_project_rows(connection, include_controls=include_mods, limit=sql_limit)
        source_ids = {str(stable_id): str(source_id) for stable_id, source_id in
                      connection.execute("SELECT stable_id, source_title_id FROM titles")
                      if stable_id is not None and source_id is not None}
        map_rows = _load_rows(connection,
            "SELECT stable_id, source_map_id, name, slug, thumbnail, tile_available, tile_missing,"
            " pin_count, pins_with_image, min_zoom, max_zoom, teleport, checklist, game_coords, coverage_kind"
            " FROM maps ORDER BY stable_id, name")
        generation = map_page_generation(catalog, connection)
        # One folder check and parallel reads: one page at a time is a seek each on a spinning disk.
        map_pages = current_map_pages(catalog.out_dir, generation, [
            source_map_id for stable_id, source_map_id, *_, coverage in map_rows
            if stable_id is not None and source_map_id and coverage])
    titles = projects.titles
    local_games = {row[0] for row in titles if row[-1] == f'Trainers/{row[0]}/game.json'
                   and source_ids.get(row[0]) == f'owner:{row[0]}'}
    # Locally fetched Steam art wins over the mirrored thumbnail; never fetched here.
    page_ids = {row[0]: source_ids.get(row[0]) for row in titles}
    page_ids = {stable_id: source_id for stable_id, source_id in page_ids.items() if source_id}
    covers = tile_covers(Path(mirror_root), page_ids)
    portraits = _portrait_ids(Path(mirror_root), page_ids, covers) if covers else []
    # Steam library hero and logo, saved for installed games only (title_art verifies them).
    art = title_art(Path(mirror_root), page_ids)

    def art_ids(kind: str) -> list[str]:
        """IDs only: the page rebuilds each path from the fixed folder and file name."""
        return sorted(stable_id for stable_id, files in art.items()
                      if files.get(kind) == f"{COVERS_DIR}/{stable_id}/{ART_FILES[kind]}")

    library_art = {"dir": COVERS_DIR, **ART_FILES, "heroes": art_ids("hero"), "logos": art_ids("logo")}
    title_rows = []
    for row in titles:
        values = list(row[:-2])  # Omit the coverage gap and source folder.
        values[2] = covers.get(values[0], values[2])
        title_rows.append(values)
    stores = {stable_id: [list(row[1:-1]) for row in rows] for stable_id, rows in projects.variants.items()}
    trainers = {stable_id: [list(row[1:]) for row in rows] for stable_id, rows in projects.trainers.items()}
    maps: dict = {}
    unmatched_maps = []
    for (stable_id, source_map_id, name, slug, thumbnail, tiles, missing, pins,
         pin_images, min_zoom, max_zoom, teleport, checklist, coords, _coverage) in map_rows:
        target = map_pages.get(source_map_id)
        page = _relative_link(here, target) if target is not None else None
        row = [name, slug, page, thumbnail, tiles, missing, pins, pin_images,
               min_zoom, max_zoom, teleport, checklist, coords]
        if stable_id is None:
            unmatched_maps.append([*row, 'Source game metadata unavailable; library sync required'])
        else:
            maps.setdefault(stable_id, []).append(row)
    mods = projects.controls

    # Managed packages use their explicit Steam app IDs. Legacy catalog names
    # retain exact normalized matching, with no matching by partial title.
    def title_key(name: str) -> str:
        return "".join(c for c in unicodedata.normalize("NFKC", name).casefold() if c.isalnum())

    names: dict[str, list[str]] = {}
    managed_ids = _metadata_dict(meta, "datapack_steam_app_ids")
    managed_titles = {}
    ids_by_title = steam_app_ids(Path(mirror_root), page_ids)
    for stable_id, ids in managed_ids.items():
        combined = list(dict.fromkeys([*ids_by_title.get(stable_id, []), *ids]))
        ids_by_title[stable_id] = combined
        for app_id in combined:
            managed_titles.setdefault(app_id, set()).add(stable_id)
    for row in titles:
        if row[0] not in managed_ids and row[0] not in local_games:
            names.setdefault(title_key(row[1]), []).append(row[0])
    if installed_games is None:
        from .installed_games import discover_installed_games
        installed_games = discover_installed_games()
    installed = []
    for game in installed_games:
        matches = list(managed_titles.get(game["app_id"], names.get(title_key(game["name"]), [])))
        installed.append({"app_id": game["app_id"], "name": game["name"], "store": game["store"],
                          "stable_id": matches[0] if len(matches) == 1 else None})

    payload = {
        "base": _file_base(Path(mirror_root), page_dir=here),
        "generated": generated,
        "boundary": BOUNDARY,
        "counts": {**counts, "mods": counts.get("cheats", 0)},
        "genres": _genre_names(meta.get("genres_json", "")),
        "titles": title_rows,
        "local_game_ids": sorted(local_games),
        "steam_app_ids": ids_by_title,
        "datapack_titles": list(managed_ids),
        "datapack_trainers": managed_trainers,
        "datapack_variants": _metadata_dict(meta, "datapack_trainer_variants"),
        "portraits": {"dir": COVERS_DIR, "file": PORTRAIT_FILE, "ids": portraits},
        "library_art": library_art,
        "aliases": builtin_aliases(),
        "variants": stores,
        "trainers": trainers,
        "mods": mods,
        "maps": maps,
        "unmatched_maps": unmatched_maps,
        "installed": installed,
        "promotions": _promotion_rows(promotions),
    }
    embedded = json.dumps(payload, separators=(",", ":")).replace("<", "\\u003c")
    css = base_css()
    csp = ("default-src 'none'; script-src 'sha256-%s'; style-src 'sha256-%s'; "
           "img-src file:; connect-src 'none'; base-uri 'none'; form-action 'none'; "
           "object-src 'none'") % (_script_hash(SCRIPT), _script_hash(css))
    installed_ids = {game["stable_id"] for game in installed}
    eligible_ids = {row[0] for row in titles if row[6] or maps.get(row[0])}
    my_games = len(local_games | (installed_ids & eligible_ids))
    my_maps = sum(len(maps.get(stable_id, [])) for stable_id in installed_ids)
    nav = "".join(
        f'<a href="#{fragment}" data-nav>{_icon(icon)}<span>{label}</span>'
        f'<span class="nav-count">{count:,}</span></a>'
        for fragment, icon, label, count in (
            ("my-games", "games", "My Games", my_games),
            ("games", "tweaks", "Trainers", len(titles)),
            ("maps", "maps", "Map Library", sum(map(len, maps.values())) + len(unmatched_maps)),
            ("my-maps", "pin", "My Maps", my_maps)))
    return f"""<!DOCTYPE html>
<html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">
<meta name="color-scheme" content="dark"><meta http-equiv="Content-Security-Policy" content="{csp}">
<title>My Games — Tweakloom</title><style>{css}</style></head><body>
<a class="skip" href="#main">Skip to content</a><div class="app"><aside class="sidebar" aria-label="Library navigation">
<a class="brand" href="#my-games" aria-label="Tweakloom My Games">{_mark()}<span>tweakloom</span></a>
<nav class="nav" aria-label="Library sections">{nav}</nav>
<div class="sidebar-bottom"><span class="catalog-version">Workbench v{__version__}</span></div></aside><div class="shell">
<header class="topbar"><div class="breadcrumb">Library <span aria-hidden="true">/</span> <strong id="breadcrumb-current">My Games</strong></div></header>
<main id="main" class="content" tabindex="-1"><div class="page-header">
<h1 id="page-title" tabindex="-1">My Games</h1></div>
<noscript><p class="no-js">Enable JavaScript to search and browse your library.</p></noscript>
<div id="view"></div></main>
</div></div>
<script type="application/json" id="catalog-data">{embedded}</script>
<script>{SCRIPT}</script></body></html>"""


def write_browser(catalog: MirrorCatalog, *, output: Path | None = None,
                  include_mods: bool = True, limit: int = 0,
                  promotions: dict[str, object] | None = None,
                  installed_games: list[dict] | None = None) -> Path:
    target = Path(output) if output else catalog.out_dir / BROWSER_NAME
    html = render_browser(catalog, include_mods=include_mods, limit=limit,
                          promotions=promotions, page_dir=target.parent, installed_games=installed_games)
    atomic_write_utf8(target, html)
    return target
