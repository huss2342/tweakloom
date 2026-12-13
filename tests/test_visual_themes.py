"""User themes and game-art integration in the generated library and dashboard pages."""
from __future__ import annotations

import hashlib
import re
from base64 import b64encode
from pathlib import Path

import pytest

from trainerctl import dashboard
from trainerctl.mirror_browser import SCRIPT, base_css, render_browser
from trainerctl.mirror_catalog import MirrorCatalog
from test_library_covers import add_steam_games, entry, save_cover, write_index
from test_mirror_browser import data_payload
from test_mirror_catalog import make_mirror

UI = Path(dashboard.__file__).resolve().parent / "ui"
THEMES = ("midnight", "light", "ember", "arctic")
ACCENTS = ("mint", "ice", "violet", "rose")
HEADER = b"\xff\xd8\xff\xe0fictional-header"
POSTER = b"\xff\xd8\xff\xe0fictional-portrait-capsule"


@pytest.fixture
def catalog(tmp_path: Path) -> MirrorCatalog:
    mirror = make_mirror(tmp_path)
    add_steam_games(mirror)
    built = MirrorCatalog(mirror, out_dir=tmp_path / "out", root=tmp_path)
    built.build()
    return built


def portraits(catalog: MirrorCatalog) -> dict:
    return data_payload(render_browser(catalog, installed_games=[]))["portraits"]


def sha(text: str) -> str:
    return b64encode(hashlib.sha256(text.encode("utf-8")).digest()).decode()


def test_verified_portrait_capsules_are_listed_by_stable_id_only(catalog):
    mirror = catalog.mirror_root
    save_cover(mirror, "ark-survival-evolved", "header.jpg", HEADER)
    save_cover(mirror, "ark-survival-evolved", "library_600x900.jpg", POSTER)
    write_index(mirror, {"ark-survival-evolved": entry(header_jpg=HEADER, library_600x900_jpg=POSTER)})
    assert portraits(catalog) == {"dir": "covers", "file": "library_600x900.jpg", "ids": ["ark-survival-evolved"]}


def test_without_covers_the_page_lists_no_portraits(catalog):
    assert portraits(catalog)["ids"] == []


@pytest.mark.parametrize("damage", ["size", "missing", "unindexed", "other-title", "no-tile", "directory"])
def test_doubtful_portraits_are_left_out(catalog, damage):
    mirror = catalog.mirror_root
    poster = POSTER
    files = {"header_jpg": HEADER, "library_600x900_jpg": POSTER}
    source = "1"
    if damage == "no-tile":
        files.pop("header_jpg")
    else:
        save_cover(mirror, "ark-survival-evolved", "header.jpg", HEADER)
    if damage == "size":
        poster = POSTER + b"changed"
    if damage == "unindexed":
        files.pop("library_600x900_jpg")
    if damage == "other-title":
        source = "7"
    if damage == "directory":
        (mirror / "covers" / "ark-survival-evolved" / "library_600x900.jpg").mkdir(parents=True)
    elif damage != "missing":
        save_cover(mirror, "ark-survival-evolved", "library_600x900.jpg", poster)
    write_index(mirror, {"ark-survival-evolved": entry(source, **files)})
    assert portraits(catalog)["ids"] == []


def test_library_navigation_gives_each_section_its_own_icon(catalog):
    html = render_browser(catalog, installed_games=[])
    icons = {}
    for fragment in ("my-games", "games", "maps", "my-maps"):
        link = re.search(rf'<a href="#{fragment}" data-nav>(<svg.*?</svg>)', html)
        assert link, fragment
        icons[fragment] = link.group(1)
    assert len(set(icons.values())) == 4, "Map Library and My Maps no longer share an icon"


def test_library_and_dashboard_carry_the_theme_picker_under_their_csp(catalog, tmp_path):
    # SCRIPT and dashboard._SCRIPT are read once at import, with their CSP hashes. Look for
    # stable picker lines rather than today's file, so an edit during a long run can't fail this.
    picker = ("const bridge = window.tweakloomAppearance;", "dialog.id = 'appearance-dialog';")
    assert all(line in (UI / "appearance.js").read_text(encoding="utf-8") for line in picker)
    html = render_browser(catalog, installed_games=[])
    assert all(line in SCRIPT for line in picker)
    csp = re.search(r'Content-Security-Policy" content="([^"]+)"', html).group(1)
    assert f"script-src 'sha256-{sha(SCRIPT)}'" in csp
    assert f"style-src 'sha256-{sha(base_css())}'" in csp
    assert '<div class="sidebar-bottom">' in html, "the picker mounts in the sidebar footer"

    page = dashboard.render_dashboard([], tmp_path)
    assert all(line in dashboard._SCRIPT for line in picker)
    assert f"<script>{dashboard._SCRIPT}</script>" in page
    assert f"script-src &#x27;sha256-{sha(dashboard._SCRIPT)}&#x27;" in page, "CSP attribute is HTML-escaped"


def test_every_generated_page_embeds_every_theme_and_accent():
    for css in (base_css(), dashboard._CSS):
        for theme in THEMES:
            assert f":root[data-tl-theme={theme}]" in css
        for accent in ACCENTS:
            assert f":root[data-tl-accent={accent}]" in css
            assert f":root[data-tl-theme=light][data-tl-accent={accent}]" in css
    # Map pages embed base_css() too; "Match game art" off only changes library art surfaces.
    assert ":root[data-tl-art=off] .hero-backdrop" in base_css()


def test_art_surfaces_honour_reduced_motion_and_forced_colors():
    css = (UI / "mirror-browser.css").read_text(encoding="utf-8")
    reduced = css[css.index("@media (prefers-reduced-motion:reduce)"):]
    for rule in (".tile-cell.is-shelf .tile-art", ".now-playing-label::before", ".skeleton-poster"):
        assert rule in reduced, rule
    forced = css[css.index("@media (forced-colors:active)"):]
    assert ".hero-backdrop" in forced
    assert ".hero-logo { display:none; }" in forced, "forced colours show the title text, not the logo"


LOGO = b"\x89PNG\r\n\x1a\nfictional-logo"


def library_art(catalog: MirrorCatalog) -> dict:
    return data_payload(render_browser(catalog, installed_games=[]))["library_art"]


def art_entry(source: str, **sizes: int) -> dict:
    return {"source_title_id": source, "files": {name: {"bytes": size, "sha256": "x"} for name, size in sizes.items()},
            "missing": []}


def test_saved_library_hero_and_logo_reach_the_page_as_ids_only(catalog):
    mirror = catalog.mirror_root
    save_cover(mirror, "ark-survival-evolved", "header.jpg", HEADER)
    save_cover(mirror, "ark-survival-evolved", "library_hero.jpg", POSTER)
    save_cover(mirror, "ark-survival-evolved", "logo.png", LOGO)
    save_cover(mirror, "demo-game", "library_hero.jpg", POSTER)
    write_index(mirror, {
        "ark-survival-evolved": art_entry("1", **{"header.jpg": len(HEADER), "library_hero.jpg": len(POSTER),
                                                  "logo.png": len(LOGO)}),
        # Steam has no logo for this one, and its hero changed size since it was indexed.
        "demo-game": art_entry("7", **{"library_hero.jpg": len(POSTER) + 1}),
    })
    assert library_art(catalog) == {"dir": "covers", "hero": "library_hero.jpg", "logo": "logo.png",
                                    "heroes": ["ark-survival-evolved"], "logos": ["ark-survival-evolved"]}


def test_without_library_art_the_page_keeps_the_current_banner(catalog):
    assert library_art(catalog) == {"dir": "covers", "hero": "library_hero.jpg", "logo": "logo.png",
                                    "heroes": [], "logos": []}


def test_the_banner_uses_saved_art_with_fallbacks_and_keeps_the_heading():
    script = (UI / "mirror-browser.js").read_text(encoding="utf-8")
    css = (UI / "mirror-browser.css").read_text(encoding="utf-8")
    # Paths come from fixed names only; payload strings never become paths.
    assert "'covers/' + id + '/library_hero.jpg'" in script and "'covers/' + id + '/logo.png'" in script
    assert "hero.classList.remove('has-hero'); blurred();" in script, "a broken hero falls back to the blur"
    assert "side.classList.remove('has-logo')" in script, "a broken logo brings the title back"
    assert ".hero-side.has-logo > h1 { position:absolute; width:1px; height:1px;" in css, "visually hidden, not removed"
    assert "logo.alt = '';" in script, "the heading, not the image, names the game"
