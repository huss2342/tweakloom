"""Generated catalog and local settings stay out of trainer packages and Git."""
from __future__ import annotations

import shutil
import subprocess
from pathlib import Path

import pytest

from trainerctl.files import is_package_path, plain_files
from trainerctl.mirror_catalog import CATALOG_DIRNAME

ROOT = Path(__file__).resolve().parents[1]


def test_catalog_artifacts_are_never_package_paths():
    for relative in (
        f".workbench/{CATALOG_DIRNAME}/index.sqlite3",
        f".workbench/{CATALOG_DIRNAME}/browser.html",
        f".workbench/{CATALOG_DIRNAME}/manifest.json",
        f"{CATALOG_DIRNAME}/browser.html",
        ".workbench/mirror.toml",
        "research/findings/mirror-elden-ring.md",
        "trainer/research/findings/mirror-elden-ring.md",
        "notes.md",
    ):
        assert not is_package_path(relative), relative


def test_trainer_inputs_stay_packageable():
    # Guards the test above from passing by breaking packaging altogether.
    assert is_package_path("src/main.lua")
    assert is_package_path("manifest.toml")
    assert is_package_path("controls.json")


def test_trainer_walk_skips_catalog_research_and_local_files(tmp_path):
    trainer = tmp_path / "trainer"
    (trainer / "src").mkdir(parents=True)
    (trainer / "src" / "main.lua").write_text("-- entry\n", encoding="utf-8")
    (trainer / "manifest.toml").write_text("schema_version = 1\n", encoding="utf-8")
    for unwanted in (
        f"{CATALOG_DIRNAME}/browser.html",
        "research/findings/mirror-elden-ring.md",
        "local/paths.toml",
        "artifacts/mirror-catalog-deep/index.sqlite3",
    ):
        path = trainer / unwanted
        path.parent.mkdir(parents=True, exist_ok=True)
        path.write_text("x", encoding="utf-8")
    packaged = {path.relative_to(trainer).as_posix() for path in plain_files(trainer, package=True)}
    assert packaged == {"manifest.toml", "src/main.lua"}


def test_generated_catalog_and_local_settings_are_git_ignored():
    if shutil.which("git") is None:
        pytest.skip("git is not available")
    for relative in (
        f".workbench/{CATALOG_DIRNAME}/index.sqlite3",
        f".workbench/{CATALOG_DIRNAME}/browser.html",
        ".workbench/mirror.toml",
    ):
        result = subprocess.run(
            ["git", "check-ignore", "-q", "--", relative],
            cwd=ROOT, capture_output=True, text=True, check=False,
        )
        assert result.returncode == 0, f"{relative} must stay out of Git"


def test_promotion_state_lives_in_local_state_not_the_rebuildable_index():
    schema = (ROOT / "src" / "trainerctl" / "state.py").read_text(encoding="utf-8")
    assert "mirror_promotions" in schema
    assert "mirror_promotions" not in (ROOT / "src" / "trainerctl" / "mirror_catalog.py"
                                       ).read_text(encoding="utf-8")
