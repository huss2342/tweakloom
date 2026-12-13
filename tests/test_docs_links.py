"""Relative links and images in the public docs point at files and headings that exist.

Covers the README and the guides a new reader follows from it. Web links are not
fetched (Tweakloom's checks stay offline); GitHub routes such as ``../../issues``
are left to GitHub.
"""
from __future__ import annotations

import re
import unicodedata
from pathlib import Path
from urllib.parse import unquote

import pytest

ROOT = Path(__file__).resolve().parents[1]
DOCS = [
    "README.md",
    "docs/project/START_HERE.md",
    "docs/media/README.md",
    "apps/workbench/README.md",
    "docs/trainer-controls-authoring.md",
]
MARKDOWN_LINK = re.compile(r"!?\[[^\]]*\]\(([^)\s]+)(?:\s+\"[^\"]*\")?\)")
HTML_LINK = re.compile(r"""<(?:a|img)\b[^>]*?\b(?:href|src)=["']([^"']+)["']""", re.I)
FENCE = re.compile(r"^(```|~~~).*?^\1", re.S | re.M)
GITHUB_ROUTE = re.compile(r"^(?:\.\./)+(?:issues|pulls|releases|discussions)(?:/|$)")


def links(text: str) -> list[str]:
    text = FENCE.sub("", text)
    text = re.sub(r"`[^`\n]*`", "", text)
    return MARKDOWN_LINK.findall(text) + HTML_LINK.findall(text)


def slug(heading: str) -> str:
    """GitHub's heading anchor: lowercase, punctuation dropped, spaces to hyphens."""
    text = re.sub(r"[`*_]|<[^>]+>", "", heading.strip()).lower()
    kept = "".join(ch for ch in text if ch in " -" or unicodedata.category(ch)[0] in "LN")
    return kept.replace(" ", "-")


def anchors(path: Path) -> set[str]:
    found: dict[str, int] = {}
    result = set()
    for line in FENCE.sub("", path.read_text(encoding="utf-8")).splitlines():
        match = re.match(r"#{1,6}\s+(.+?)\s*#*\s*$", line)
        if not match:
            continue
        base = slug(match.group(1))
        count = found.get(base, 0)
        found[base] = count + 1
        result.add(base if count == 0 else f"{base}-{count}")
    return result


@pytest.mark.parametrize("doc", DOCS)
def test_relative_links_resolve(doc):
    source = ROOT / doc
    problems = []
    for link in links(source.read_text(encoding="utf-8")):
        if re.match(r"^[a-z][a-z0-9+.-]*:", link, re.I) or GITHUB_ROUTE.match(link):
            continue
        target, _, fragment = link.partition("#")
        path = (source.parent / unquote(target)).resolve() if target else source
        try:
            path.relative_to(ROOT)
        except ValueError:
            problems.append(f"{link}: outside the repository")
            continue
        if not path.exists():
            problems.append(f"{link}: no such file")
        elif fragment and path.suffix == ".md" and unquote(fragment) not in anchors(path):
            problems.append(f"{link}: no heading #{fragment}")
    assert problems == [], f"{doc}: " + "; ".join(problems)


def test_readme_media_exists_and_stays_small():
    readme = (ROOT / "README.md").read_text(encoding="utf-8")
    media = [link for link in links(readme) if link.startswith("docs/media/")]
    assert "docs/media/demo.gif" in media
    for link in media:
        file = ROOT / link
        assert file.is_file(), link
        limit = 8 if file.suffix == ".gif" else 10 if file.suffix == ".mp4" else 1
        assert file.stat().st_size <= limit * 1024 * 1024, f"{link} is over {limit} MB"


def test_slug_matches_github():
    assert slug("Code-first Lua mods (multi-mod E5/D)") == "code-first-lua-mods-multi-mod-e5d"
    assert slug("Moving a form-made project to code-first (multi-mod phase F)") == \
        "moving-a-form-made-project-to-code-first-multi-mod-phase-f"
    assert slug("The author's own mod: Phasmophobia") == "the-authors-own-mod-phasmophobia"
    assert slug("Write your mod's code") == "write-your-mods-code"
