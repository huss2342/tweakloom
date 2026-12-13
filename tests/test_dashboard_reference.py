"""Reference catalog section: third-party inventory rendering, escaping and boundaries."""
from __future__ import annotations

import base64
import hashlib
from html.parser import HTMLParser
from pathlib import Path

from trainerctl.dashboard import render_dashboard


class Document(HTMLParser):
    def __init__(self, source: str):
        super().__init__()
        self.elements: list[tuple[str, dict]] = []
        self.visible: list[str] = []
        self.blocks: dict[str, list[str]] = {"script": [], "style": []}
        self.block: str | None = None
        self.feed(source)

    def handle_starttag(self, tag, attrs):
        self.elements.append((tag, dict(attrs)))
        if tag in self.blocks:
            self.block = tag

    def handle_endtag(self, tag):
        if tag == self.block:
            self.block = None

    def handle_data(self, data):
        if self.block:
            self.blocks[self.block].append(data)
        else:
            self.visible.append(data)

    @property
    def text(self):
        return " ".join(self.visible)


LOCAL_LIBRARY = "Third-party entries remain in your local library."
COMPATIBILITY_BOUNDARY = "Game compatibility remains unverified until the trainer is tested on that build."


def absent_catalog(**overrides) -> dict:
    payload = {
        "exists": False,
        "index_path": ".workbench/mirror-catalog/index.sqlite3",
        "catalog_dir": ".workbench/mirror-catalog",
        "commands": {"build": "trainerctl mirror-index build",
                     "browse": "trainerctl mirror-index browse"},
    }
    payload.update(overrides)
    return payload


def built_catalog(**overrides) -> dict:
    payload = {
        "exists": True,
        "index_path": ".workbench/mirror-catalog/index.sqlite3",
        "browser_path": ".workbench/mirror-catalog/browser.html",
        "mirror_root": "E:/mirror",
        "generated_utc": "2026-11-05T09:00:00Z",
        "age_hours": 2.5,
        "mirror_changed_since_index": False,
        "schema_version": 1,
        "maps_mode": "summary",
        "counts": {"titles": 3652, "title_variants": 6473, "trainers": 4597, "cheats": 64102,
                   "maps": 995, "assets": 77556, "assets_available": 76556},
        "gaps": {"not-yet-tested": 4597, "not-collected": 1903, "upstream-missing": 1000,
                 "unresolved-title": 7},
        "matches": [{"stable_id": "phasmophobia", "source": "promoted", "name": "Phasmophobia",
                     "mirror_mods": 41, "mirror_trainers": 6, "maps": 12, "promoted": 3,
                     "implemented_promotions": 1}],
        "top": [{"stable_id": "elden-ring", "name": "Elden Ring", "mods": 128, "maps": 3},
                {"stable_id": "phasmophobia", "name": "Phasmophobia", "mods": 41, "maps": 12}],
    }
    payload.update(overrides)
    return payload


def render(rows=None, platform=None, catalog=absent_catalog()):
    return render_dashboard(rows or [], Path("workbench"), platform, None, catalog=catalog)


def test_missing_index_shows_the_empty_state_and_library_refresh_command():
    document = Document(render(catalog=absent_catalog()))
    assert "Library unavailable" in document.text
    assert "Refresh Library.cmd" in document.text
    assert not any(attrs.get("href", "").startswith("mirror-catalog/")
                   for tag, attrs in document.elements if tag == "a")
    assert "64,102" not in document.text


def test_absent_catalog_is_none_without_invented_paths_and_demo_mode_still_claims_nothing():
    document = Document(render(catalog=None))
    assert "Library unavailable" in document.text
    assert "Refresh Library.cmd" in document.text
    assert "index.sqlite3" not in document.text
    assert "Catalog mods" not in document.text
    demo = Document(render_dashboard([], Path("workbench"), {"demo": True}, None, catalog=None))
    assert "Demo preview" in demo.text
    assert "Library unavailable" in demo.text
    assert "Catalog mods" not in demo.text
    assert "3,652" not in demo.text


def test_built_catalog_renders_counts_matches_and_gaps():
    document = Document(render(catalog=built_catalog()))
    for expected in ("3,652", "4,597", "64,102", "Reference catalog", "Phasmophobia", "elden-ring",
                     "not-yet-tested", "unresolved-title", "Catalog matches",
                     "2026-11-05T09:00:00Z", "Browse trainers"):
        assert expected in document.text
    assert "Catalog mods" in document.text
    assert any(attrs.get("href") == "mirror-catalog/browser.html#games"
               for tag, attrs in document.elements if tag == "a")
    assert sum(tag == "tr" for tag, _ in document.elements) >= 2


def test_catalog_labels_the_mod_count_as_third_party_data():
    document = Document(render(catalog=built_catalog()))
    assert "Catalog mods" in document.text
    assert "Third-party entries, reference only" in document.text
    assert any(attrs.get("href") == "#reference" for tag, attrs in document.elements if tag == "a")
    absent = Document(render(catalog=absent_catalog()))
    assert "Catalog mods" not in absent.text


def test_stale_mirror_and_aged_index_are_reported_honestly():
    stale = Document(render(catalog=built_catalog(mirror_changed_since_index=True)))
    assert "Library update available" in stale.text
    assert any("warn" in attrs.get("class", "") for _, attrs in stale.elements)
    aged = Document(render(catalog=built_catalog(age_hours=73.4)))
    assert "73 hours old" in aged.text
    assert "Library update available" not in aged.text
    fresh = Document(render(catalog=built_catalog(age_hours=0.5)))
    assert "Index generated 2026-11-05T09:00:00Z." in fresh.text
    assert "hours old" not in fresh.text


def test_catalog_entries_show_research_and_compatibility_boundaries():
    document = Document(render(catalog=built_catalog()))
    assert LOCAL_LIBRARY in document.text
    assert COMPATIBILITY_BOUNDARY in document.text


def test_hostile_catalog_strings_stay_escaped_text():
    attack = '\"><img src=x onerror=alert(1)><script>bad()</script>'
    catalog = built_catalog(
        mirror_root=attack, browser_path=attack, browser_href=attack, generated_utc=attack,
        matches=[{"stable_id": attack, "name": attack, "mirror_mods": 1, "mirror_trainers": 1,
                  "promoted": attack, "maps": attack}],
        top=[{"stable_id": attack, "name": attack, "mods": attack, "maps": attack}],
        gaps={attack: 3, "not-yet-tested": attack})
    document = Document(render_dashboard([{"game_id": "demo", "name": "Demo"}], Path("workbench"),
                                         None, None, catalog=catalog))
    assert attack in document.text
    assert sum(tag == "script" for tag, _ in document.elements) == 1
    assert not any(tag in {"img", "iframe", "object"} for tag, _ in document.elements)
    assert not any(key.startswith("on") for _, attrs in document.elements for key in attrs)
    assert all("bad()" not in block for block in document.blocks["script"])


def test_csp_hashes_still_match_the_inlined_blocks_after_css_additions():
    source = render(catalog=built_catalog())
    document = Document(source)
    policy = next(attrs["content"] for tag, attrs in document.elements
                  if tag == "meta" and attrs.get("http-equiv") == "Content-Security-Policy")
    assert "img-src 'none'" in policy
    assert "unsafe-inline" not in policy
    for tag in ("script", "style"):
        content = "".join(document.blocks[tag])
        digest = base64.b64encode(hashlib.sha256(content.encode()).digest()).decode()
        assert f"'sha256-{digest}'" in policy
    assert sum(tag == "script" for tag, _ in document.elements) == 1


def test_reference_navigation_matches_a_rendered_section():
    document = Document(render(catalog=built_catalog()))
    destinations = {attrs["href"][1:] for tag, attrs in document.elements if tag == "a" and "data-nav" in attrs}
    pages = {attrs["id"] for tag, attrs in document.elements
             if "data-page" in attrs and "id" in attrs}
    assert "reference" in destinations
    assert destinations == pages
    reference = next(attrs for tag, attrs in document.elements
                     if attrs.get("id") == "reference" and tag == "section")
    assert reference["data-title"] == "Reference catalog"
