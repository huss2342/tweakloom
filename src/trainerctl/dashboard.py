"""Read-only dashboard for the offline trainer and map library."""
from __future__ import annotations

import base64
import hashlib
import os
from datetime import datetime, timezone
from html import escape
from importlib.resources import files
from pathlib import Path
from urllib.parse import quote

from . import __version__

# dashboard.css is the shared base (tokens and primitives) the library and map pages also
# embed; dashboard-page.css lays out this page on top of it.
_CSS = "\n".join(files("trainerctl").joinpath(f"ui/{name}").read_text(encoding="utf-8")
                 for name in ("dashboard.css", "dashboard-page.css"))
_SCRIPT = (files("trainerctl").joinpath("ui/dashboard.js").read_text(encoding="utf-8") + "\n"
           + files("trainerctl").joinpath("ui/appearance.js").read_text(encoding="utf-8"))

_ICONS = {
    "alert": '<circle cx="12" cy="12" r="9"/><path d="M12 7v6m0 3h.01"/>',
    "games": '<path d="M7 7h10a3 3 0 0 1 3 2.5l1 7a2 2 0 0 1-3.4 1.7L15 16H9l-2.6 2.2A2 2 0 0 1 3 16.5l1-7A3 3 0 0 1 7 7Z"/><path d="M8 10v4m-2-2h4m6-1h.01M18 13h.01"/>',
    "reference": '<path d="m12 3 9 5-9 5-9-5 9-5Z"/><path d="m3 12 9 5 9-5M3 17l9 5 9-5"/>',
    "maps": '<path d="M9 4 3 6v14l6-2 6 2 6-2V4l-6 2-6-2Zm0 0v14m6-12v14"/>',
    "tweaks": '<path d="M4 6h9m4 0h3M4 12h3m4 0h9M4 18h11m4 0h1"/><circle cx="15" cy="6" r="2"/><circle cx="9" cy="12" r="2"/><circle cx="17" cy="18" r="2"/>',
    "pin": '<path d="M12 21s-6.5-5.6-6.5-11a6.5 6.5 0 0 1 13 0c0 5.4-6.5 11-6.5 11Z"/><circle cx="12" cy="10" r="2.4"/>',
}

_REFRESH_LIBRARY_COMMAND = "tools/commands/Refresh Library.cmd"

# Visible boundary copy for the reference catalog; every entry is third-party data.
_REFERENCE_BOUNDARIES = (
    "Third-party entries remain in your local library.",
    "Game compatibility remains unverified until the trainer is tested on that build.",
)


def _icon(name: str) -> str:
    return ('<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.5" '
            'stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">' + _ICONS[name] + '</svg>')


def _mark(css: str = "brand-mark") -> str:
    return f'<svg class="{css}" viewBox="0 0 40 48" fill="none" aria-hidden="true"><path d="M7 5h10v10h16v9H17v11a4 4 0 0 0 4 4h12v9H21C12 48 7 43 7 35V24H0v-9h7V5Z" fill="currentColor"/><path d="M23 0h10v9H23z" fill="currentColor"/></svg>'


def _e(value: object) -> str:
    return escape("" if value is None else str(value), quote=True)


def _hash(content: str) -> str:
    return base64.b64encode(hashlib.sha256(content.encode("utf-8")).digest()).decode("ascii")


def _empty(title: str, description: str, command: str, icon: str) -> str:
    command_html = f"<code>{_e(command)}</code>" if command else ""
    return f'<div class="empty">{_icon(icon)}<h3>{_e(title)}</h3><p>{_e(description)}</p>{command_html}</div>'


def _monogram(name: str) -> str:
    initials = "".join(part[0] for part in name.split()[:2]) or "?"
    return f'<span class="game-monogram" aria-hidden="true">{_e(initials.upper())}</span>'


def _page_relative(page_path: Path, target: Path) -> str | None:
    """A page-relative href, or None when the target is on another drive."""
    try:
        relative = Path(os.path.relpath(target, page_path.parent))
    except ValueError:
        return None
    return "/".join(quote(part, safe="") for part in relative.parts)


def _section_heading(title: str, description: str, extra: str = "") -> str:
    return f'<div class="section-heading"><div><h2>{title}</h2><p>{description}</p></div>{extra}</div>'


def _metrics(items, label: str) -> str:
    """A compact tally: label, tabular figure, optional one-line detail."""
    body = "".join(
        f'<div class="metric"><p class="metric-label">{name}</p><strong>{value}</strong>'
        + (f'<small>{detail}</small>' if detail else '') + '</div>'
        for name, value, detail in items)
    return f'<div class="metrics" role="group" aria-label="{_e(label)}">{body}</div>'


def _n(value: object) -> str:
    """Catalog figures with thousands separators; anything else stays escaped text."""
    try:
        return f"{int(value):,}"
    except (TypeError, ValueError):
        return _e(value)


def _reference_boundaries() -> str:
    return "".join(f'<p class="footnote">{_e(line)}</p>' for line in _REFERENCE_BOUNDARIES)


def _reference_absent() -> str:
    return (
        _empty("Library unavailable",
               "Refresh your library to see mods and maps.", _REFRESH_LIBRARY_COMMAND, "reference"))


def _reference_staleness(catalog: dict) -> tuple[str, str]:
    stale = catalog.get("mirror_changed_since_index") is True
    badge = '<span class="badge warn">Library update available</span>' if stale else ""
    generated = _e(catalog.get("generated_utc") or "unknown")
    try:
        age = float(catalog.get("age_hours"))
    except (TypeError, ValueError):
        age = None
    note = (f'<p class="muted">Index generated {generated} — {_n(int(age))} hours old. Refresh the library to pick up updates.</p>'
            if age is not None and age >= 24 else
            f'<p class="muted">Index generated {generated}.</p>')
    return badge, note


def _reference_matches(matches: list) -> str:
    if not matches:
        return ('<p class="muted">No promotion is recorded yet. Plan one with '
                '<code>trainerctl mirror-index promote</code>.</p>')
    body = "".join(
        f'<tr><th scope="row">{_e(match.get("name"))}</th><td><code>{_e(match.get("stable_id"))}</code></td>'
        f'<td>{_n(match.get("mirror_mods"))}</td><td>{_n(match.get("mirror_trainers"))}</td>'
        f'<td>{_n(match.get("promoted") or 0)}</td><td>{_n(match.get("maps"))}</td></tr>' for match in matches)
    return (f'<div class="table-scroll" tabindex="0" role="region" aria-label="Catalog matches">'
            f'<table><caption>Catalog entries with recorded promotions.</caption>'
            f'<thead><tr><th scope="col">Game</th><th scope="col">Stable ID</th><th scope="col">Catalog mods</th>'
            f'<th scope="col">Catalog trainers</th><th scope="col">Promoted</th>'
            f'<th scope="col">Maps</th></tr></thead><tbody>{body}</tbody></table></div>')


def _reference_gaps(gaps: dict) -> str:
    if not gaps:
        return '<p class="muted">No coverage gaps recorded in this index.</p>'
    return ('<dl class="gap-list">'
            + "".join(f'<div><dt>{_e(label)}</dt><dd>{_n(count)}</dd></div>' for label, count in gaps.items()) + '</dl>')


def _reference_top(top: list) -> str:
    if not top:
        return '<p class="muted">No catalog titles yet.</p>'
    return ('<div class="panel">' + "".join(
        f'<div class="workspace-row">{_monogram(str(item.get("name") or ""))}<span class="row-name">'
        f'<strong>{_e(item.get("name"))}</strong><small>{_e(item.get("stable_id"))} · {_n(item.get("mods"))} catalog mods'
        f' · {_n(item.get("maps"))} maps</small></span></div>' for item in top) + '</div>')


def _reference(catalog: dict | None) -> str:
    if not catalog or catalog.get("exists") is not True:
        return _reference_absent()
    counts = catalog.get("counts") or {}
    badge, staleness = _reference_staleness(catalog)
    metrics = _metrics((
        ("Titles", _n(counts.get("titles")), "Games in your library"),
        ("Trainers", _n(counts.get("trainers")), "Trainer entries"),
        ("Catalog mods", _n(counts.get("cheats")), "Third-party entries, reference only"),
        ("Maps", _n(counts.get("maps")), "Offline map viewers")), "Library summary")
    browser = catalog.get("browser_href")
    browse = f'<a class="button primary" href="{_e(browser)}#games">Browse trainers</a>' if browser else ""
    return f'''{_section_heading('Catalog summary',
    'Games, trainers and maps indexed from your local library.', badge + browse)}
{metrics}{staleness}
<div class="ref-grid"><section class="ref-block ref-wide"><h3 class="sub">Catalog matches</h3>
<div class="panel">{_reference_matches(catalog.get("matches") or [])}</div></section>
<section class="ref-block"><h3 class="sub">Most catalog mods</h3>{_reference_top(catalog.get("top") or [])}</section>
<section class="ref-block"><h3 class="sub">Coverage gaps in this index</h3>
<div class="panel gap-panel">{_reference_gaps(catalog.get("gaps") or {})}</div></section></div>
{_reference_boundaries()}'''


def _maps(catalog: dict | None) -> str:
    """The Maps destination: every generated map viewer page, grouped by title."""
    browser = (catalog or {}).get("browser_href")
    open_all = (f'<a class="button primary" href="{_e(browser)}#maps">{_icon("maps")}Browse Map Library</a>'
                if browser else "")
    if not catalog or catalog.get("exists") is not True:
        return (_section_heading("Map pages by game", "Open available maps offline.", open_all)
                + _reference_absent())
    groups = [group for group in catalog.get("map_groups") or [] if group.get("maps")]
    if not groups:
        return (_section_heading("Map pages by game", "Open available maps offline.", open_all)
                + _empty("No map pages in this index",
                         "Refresh the library to prepare map pages.",
                         _REFRESH_LIBRARY_COMMAND, "maps"))
    body = ""
    for group in groups:
        chips = ""
        for item in group["maps"]:
            href = item.get("href") or (f"{browser}#maps" if browser else None)
            label = str(item.get("name") or item.get("file") or "Map")
            chips += (f'<a class="map-chip" href="{_e(href)}">{_icon("maps")}{_e(label)}</a>'
                      if href else f'<span class="map-chip muted">{_e(label)}</span>')
        head = (f'<a class="group-title" href="{_e(browser)}#game%3A{_e(quote(str(group.get("stable_id") or ""), safe=""))}">'
                f'{_e(group.get("name"))}</a>' if browser
                else f'<span class="group-title">{_e(group.get("name"))}</span>')
        body += (f'<section class="map-group"><div class="group-head">{head}'
                 f'<span class="chip subtle">{_n(len(group["maps"]))} map{"" if len(group["maps"]) == 1 else "s"}</span></div>'
                 f'<div class="map-chips">{chips}</div></section>')
    return (_section_heading("Map pages by game", "Open available maps offline.", open_all)
            + f'<div class="map-groups">{body}</div>')


def _catalog_browser_href(catalog: dict | None, page_path: Path, root: Path) -> str | None:
    """browser.html reachable from this page, whether or not it was written yet."""
    if not catalog or catalog.get("exists") is not True:
        return None
    for key in ("browser_path", "catalog_dir"):
        value = catalog.get(key)
        if value:
            target = Path(str(value))
            if key == "catalog_dir":
                target /= "browser.html"
            return _page_relative(page_path, target if target.is_absolute() else root / target)
    return None


def render_dashboard(rows: list[dict], root: Path, platform: dict | None = None, audit: list[dict] | None = None,
                     catalog: dict | None = None, page_path: Path | None = None) -> str:
    """Render the offline catalog, retaining the legacy fixture call signature."""
    page = Path(page_path) if page_path else root / ".workbench" / "dashboard.html"
    demo = (platform or {}).get("demo") is True
    refresh_command = "trainerctl dashboard --demo" if demo else "trainerctl dashboard"
    browser_href = _catalog_browser_href(catalog, page, root)
    if browser_href:
        catalog = {**catalog, "browser_href": browser_href}
    map_groups = (catalog or {}).get("map_groups") or []
    maps_total = sum(len(group.get("maps") or []) for group in map_groups)
    generated = datetime.now(timezone.utc).strftime("%Y-%m-%d %H:%M UTC")
    notice = (f'<p class="demo-notice" role="note">{_icon("alert")}<span><strong>Demo preview</strong>. '
              'Sample dashboard.</span></p>') if demo else ""
    nav = "".join(f'<a href="#{key}" data-nav>{_icon(icon)}<span>{label}</span>' +
                  (f'<span class="nav-count">{count}</span>' if count is not None else '') + '</a>'
                  for key, icon, label, count in (
                      ("reference", "reference", "Reference catalog", None),
                      ("maps", "maps", "Maps", maps_total or None)))
    csp = (f"default-src 'none'; script-src 'sha256-{_hash(_SCRIPT)}'; style-src 'sha256-{_hash(_CSS)}'; "
           "connect-src 'none'; img-src 'none'; base-uri 'none'; form-action 'none'; object-src 'none'")
    return f'''<!DOCTYPE html>
<html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">
<meta name="color-scheme" content="dark"><meta http-equiv="Content-Security-Policy" content="{_e(csp)}">
<title>Library dashboard — Tweakloom</title><style>{_CSS}</style></head><body class="dash">
<a class="skip" href="#main">Skip to content</a><div class="app"><aside class="sidebar" aria-label="Dashboard navigation">
<a class="brand" href="#reference" aria-label="Tweakloom reference catalog">{_mark()}<span>tweakloom</span></a>
<nav class="nav" aria-label="Dashboard sections">{nav}</nav>
<div class="sidebar-bottom"><p class="local-line"><span class="status-dot" aria-hidden="true"></span>Local only</p>
<small>trainerctl {_e(__version__)}</small></div></aside><div class="shell">
<main id="main" class="content" tabindex="-1"><div class="page-header"><h1 id="page-title" tabindex="-1">Reference catalog</h1></div>
{notice}
<section class="section" id="reference" data-page data-title="Reference catalog" aria-label="Reference catalog">{_reference(catalog)}</section>
<section class="section" id="maps" data-page data-title="Maps" aria-label="Maps">{_maps(catalog)}</section></main>
<footer class="footer"><div><p>Offline library snapshot</p><small>Refresh: <code>{refresh_command}</code></small></div>
<div><p>Generated <time>{generated}</time></p></div></footer></div></div>
<script>{_SCRIPT}</script></body></html>'''
