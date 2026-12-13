"""Built-in game short names (ui/game-aliases.json) reach the library page, checked."""
from __future__ import annotations

import json
from pathlib import Path

import pytest

from trainerctl.mirror_browser import GAME_ALIASES, builtin_aliases, render_browser
from trainerctl.mirror_catalog import MirrorCatalog
from test_mirror_browser import data_payload
from test_mirror_catalog import make_mirror


def test_every_committed_entry_passes_the_loader():
    data = json.loads(GAME_ALIASES.read_text(encoding="utf-8"))
    assert data["version"] == 1
    assert builtin_aliases() == data["aliases"], "a committed entry the loader drops never reaches the page"
    assert 20 <= len(data["aliases"]) <= 300, "a small, curated list"
    shorts = [name.lower() for names in data["aliases"].values() for name in names]
    assert all(len(name) <= 32 for name in shorts)


@pytest.mark.parametrize("entry", [
    {"Grand Theft Auto": ["GTA"]},          # not folded
    {"call  of duty": ["CoD"]},             # double space
    {"final fantasy vii": ["FF7"]},         # Roman numeral word: the page reads it as 7
    {"civilization": "Civ"},                # not a list
    {"civilization": []},
    {"civilization": ["C"]},                # one letter
    {"civilization": ["x" * 33]},
    {"civilization": ["Ci\nv"]},
    {"x" * 121: ["Long"]},
])
def test_doubtful_entries_are_left_out(tmp_path: Path, entry):
    path = tmp_path / "game-aliases.json"
    path.write_text(json.dumps({"version": 1, "aliases": {**entry, "battlefield": ["BF"]}}), encoding="utf-8")
    assert builtin_aliases(path) == {"battlefield": ["BF"]}


@pytest.mark.parametrize("text", ["", "not json", '{"version": 2, "aliases": {"battlefield": ["BF"]}}', '[]',
                                  '{"version": 1, "aliases": []}'])
def test_an_unreadable_or_unknown_file_gives_no_built_in_names(tmp_path: Path, text):
    path = tmp_path / "game-aliases.json"
    path.write_text(text, encoding="utf-8")
    assert builtin_aliases(path) == {}
    assert builtin_aliases(tmp_path / "missing.json") == {}


def test_the_library_page_carries_the_built_in_names(tmp_path: Path):
    catalog = MirrorCatalog(make_mirror(tmp_path), out_dir=tmp_path / "out", root=tmp_path)
    catalog.build()
    assert data_payload(render_browser(catalog, installed_games=[]))["aliases"] == builtin_aliases()
