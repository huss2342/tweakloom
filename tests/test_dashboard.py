"""Dashboard content, trust boundaries, and extensible catalog presentation."""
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


def test_page_is_self_contained_and_csp_hashes_match_executable_blocks():
    document = Document(render_dashboard([], Path("workbench")))
    policy = next(attrs["content"] for tag, attrs in document.elements
                  if tag == "meta" and attrs.get("http-equiv") == "Content-Security-Policy")
    assert "default-src 'none'" in policy
    assert "connect-src 'none'" in policy
    assert "unsafe-inline" not in policy
    for tag in ("script", "style"):
        content = "".join(document.blocks[tag])
        digest = base64.b64encode(hashlib.sha256(content.encode()).digest()).decode()
        assert f"'sha256-{digest}'" in policy
    assert not any("src" in attrs or tag == "link" for tag, attrs in document.elements)


def test_demo_preview_is_explicit_and_keeps_its_refresh_command_in_demo_mode():
    document = Document(render_dashboard([], Path("workbench"), {"demo": True}))
    assert "Demo preview" in document.text
    assert "Sample dashboard" in document.text
    assert "trainerctl dashboard --demo" in document.text
    normal = Document(render_dashboard([], Path("workbench")))
    assert "Demo preview" not in normal.text
    assert "trainerctl dashboard --demo" not in normal.text


def test_navigation_destinations_exist_and_work_without_javascript():
    rows = [{"name": "Private workspace"}]
    policy = {"plans": [{"name": "Legacy membership"}]}
    audit = [{"event": "Legacy release activity"}]
    document = Document(render_dashboard(rows, Path("workbench"), policy, audit))
    ids = {attrs["id"] for _, attrs in document.elements if "id" in attrs}
    destinations = {attrs["href"][1:] for tag, attrs in document.elements
                    if tag == "a" and "data-nav" in attrs}
    assert destinations == {"reference", "maps"}
    assert destinations <= ids
    assert ids.isdisjoint({"workspaces", "membership", "library", "activity", "guide"})
    assert all(value not in document.text for value in ("Private workspace", "Legacy membership",
                                                        "Legacy release activity"))
    assert not any("hidden" in attrs for _, attrs in document.elements if "data-page" in attrs)


def catalog(**overrides) -> dict:
    payload = {
        "exists": True, "counts": {"titles": 4, "trainers": 2, "cheats": 20, "maps": 13,
                                   "local_mods": 1, "local_controls": 3},
        "matches": [], "gaps": {}, "top": [], "commands": {},
        "catalog_dir": ".workbench/mirror-catalog",
        "map_pages": {"phasmophobia": ["mirror-catalog/maps/phasmophobia/sunny-meadows.html"]},
        "map_groups": [{"stable_id": "phasmophobia", "name": "Phasmophobia", "mirror": False,
                        "maps": [{"name": "Sunny Meadows",
                                  "href": "mirror-catalog/maps/phasmophobia/sunny-meadows.html"}]}],
    }
    payload.update(overrides)
    return payload


def test_maps_page_groups_titles_and_links_every_generated_viewer_page():
    document = Document(render_dashboard([], Path("workbench"), catalog=catalog()))
    assert "Maps" in document.text
    assert "Sunny Meadows" in document.text
    hrefs = [attrs["href"] for tag, attrs in document.elements
             if tag == "a" and attrs.get("class") == "map-chip"]
    assert hrefs == ["mirror-catalog/maps/phasmophobia/sunny-meadows.html"]
    library_links = [attrs["href"] for tag, attrs in document.elements
                     if tag == "a" and attrs.get("class") == "button primary"]
    assert "mirror-catalog/browser.html#games" in library_links
    assert "mirror-catalog/browser.html#maps" in library_links
    assert any(attrs.get("href") == "mirror-catalog/browser.html#game%3Aphasmophobia"
               for tag, attrs in document.elements if tag == "a")


def test_maps_page_explains_an_absent_or_unbuilt_index():
    document = Document(render_dashboard([], Path("workbench"), {}, [], None))
    assert "Library unavailable" in document.text
    empty = Document(render_dashboard([], Path("workbench"), {}, [], catalog(map_pages={}, map_groups=[])))
    assert "No map pages in this index" in empty.text
