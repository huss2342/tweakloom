"""Exercise the automated release decision in a local, isolated Git history."""
from pathlib import Path
import runpy
import subprocess

import pytest


planner = runpy.run_path(str(Path(__file__).parents[1] / ".github/scripts/release_version.py"))


def git(*args):
    return subprocess.check_output(
        ["git", "-c", "user.name=Fixture", "-c", "user.email=fixture@localhost",
         "-c", "commit.gpgsign=false", "-c", "tag.gpgsign=false", *args], text=True,
    ).strip()


def change(path):
    file = Path(path)
    file.parent.mkdir(parents=True, exist_ok=True)
    file.write_text("sample\n")
    git("add", path)
    git("commit", "-qm", "Fixture")
    return git("rev-parse", "HEAD")


@pytest.fixture
def baseline(tmp_path, monkeypatch):
    monkeypatch.chdir(tmp_path)
    git("init", "-q")
    sha = change("README.md")
    git("tag", "v1.4.9")
    return sha


def test_release_uses_last_published_tree_even_if_a_push_was_skipped(baseline):
    plan = planner["automatic_tag"]
    assert plan("v1.4.9", baseline, baseline) == ""
    app = change("apps/datapack-sync/peer_worker.py")
    head = change("site/index.html")
    assert plan("v1.4.9", app, head) == ""
    assert plan("v1.4.9", head, head) == "v1.4.10"
    git("tag", "v1.4.10")
    assert plan("v1.4.10", head, head) == ""
    with pytest.raises(ValueError, match="already exists"):
        plan("v1.4.9", head, head)
    with pytest.raises(subprocess.CalledProcessError):
        plan("v1.4.10", baseline, baseline)


def test_docs_ci_website_and_test_only_updates_do_not_release(baseline):
    for path in ("docs/guide.md", ".github/workflows/pages.yml", "site/styles.css",
                 "tests/test_helper.py", "apps/workbench/tests/smoke.js"):
        head = change(path)
    assert planner["automatic_tag"]("v1.4.9", head, head) == ""
    head = change("tools/setup_windows.py")
    assert planner["automatic_tag"]("v1.4.9", head, head) == "v1.4.10"


@pytest.mark.parametrize("tag", ["v0.1", "v01.2.3", "v1.2.3-rc1", "v1.2.3\nextra=1", "--help", "v1.2." + "3"*28])
def test_release_rejects_invalid_versions(tag):
    with pytest.raises(ValueError):
        planner["validate"](tag)
