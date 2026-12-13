"""Trainer manifest loading and validation tests."""
from __future__ import annotations

import textwrap
from pathlib import Path

import pytest

from trainerctl.manifests import (
    ManifestError,
    TrainerManifest,
    load_trainer_manifest,
)

VALID_TRAINER_TOML = textwrap.dedent(
    """\
    schema_version = 1

    [trainer]
    id = "demo-game-main"
    game_id = "demo-game"
    version = "0.1.0"
    runtime = "lua"
    entrypoint = "src/main.lua"

    [compatibility]
    platform = "steam"
    supported_builds = []
    """
)


@pytest.mark.parametrize("before,after", [
    ('version = "0.1.0"', "version = 1"),
    ('game_id = "demo-game"', 'game_id = "Bad Game"'),
    ("supported_builds = []", 'supported_builds = "build-100"'),
    ("supported_builds = []", "supported_builds = [100]"),
    ('entrypoint = "src/main.lua"', 'entrypoint = "../local/secret.lua"'),
    ('entrypoint = "src/main.lua"', 'entrypoint = "C:/install/game.lua"'),
    ('entrypoint = "src/main.lua"', 'entrypoint = "src/../local/secret.lua"'),
    ('entrypoint = "src/main.lua"', 'entrypoint = "research/main.lua"'),
    ('entrypoint = "src/main.lua"', 'entrypoint = "src/.env"'),
    ("schema_version = 1", 'schema_version = "1"'),
    ("schema_version = 1", "schema_version = true"),
    ('id = "demo-game-main"', "id = 1"),
])
def test_malformed_trainer_types_and_entrypoints_are_rejected(tmp_path, before, after):
    path = tmp_path / "manifest.toml"
    path.write_text(VALID_TRAINER_TOML.replace(before, after), encoding="utf-8")
    with pytest.raises(ManifestError):
        load_trainer_manifest(path)


@pytest.fixture
def trainer_toml(tmp_path: Path) -> Path:
    path = tmp_path / "manifest.toml"
    path.write_text(VALID_TRAINER_TOML, encoding="utf-8")
    return path


class TestLoadTrainerManifest:
    def test_valid_trainer_toml_parses(self, trainer_toml: Path):
        trainer = load_trainer_manifest(trainer_toml)
        assert isinstance(trainer, TrainerManifest)
        assert trainer.id == "demo-game-main"
        assert trainer.game_id == "demo-game"
        assert trainer.version == "0.1.0"
        assert trainer.runtime == "lua"
        assert trainer.entrypoint == "src/main.lua"
        assert trainer.supported_builds == []

    def test_missing_file_raises(self, tmp_path: Path):
        with pytest.raises(ManifestError, match="manifest not found"):
            load_trainer_manifest(tmp_path / "nope.toml")

    def test_invalid_toml_raises(self, tmp_path: Path):
        path = tmp_path / "manifest.toml"
        path.write_text("this is [ not toml", encoding="utf-8")
        with pytest.raises(ManifestError, match="invalid TOML"):
            load_trainer_manifest(path)

    def test_wrong_schema_version_rejected(self, trainer_toml: Path):
        text = trainer_toml.read_text(encoding="utf-8").replace(
            "schema_version = 1", "schema_version = 99"
        )
        trainer_toml.write_text(text, encoding="utf-8")
        with pytest.raises(ManifestError, match="unsupported schema_version"):
            load_trainer_manifest(trainer_toml)

    def test_uppercase_id_rejected(self, trainer_toml: Path):
        text = trainer_toml.read_text(encoding="utf-8").replace(
            '"demo-game-main"', '"Demo-Game-Main"'
        )
        trainer_toml.write_text(text, encoding="utf-8")
        with pytest.raises(ManifestError, match="not a valid slug"):
            load_trainer_manifest(trainer_toml)

    def test_non_semver_version_rejected(self, trainer_toml: Path):
        text = trainer_toml.read_text(encoding="utf-8").replace(
            '"0.1.0"', '"v0.1"'
        )
        trainer_toml.write_text(text, encoding="utf-8")
        with pytest.raises(ManifestError, match="semver"):
            load_trainer_manifest(trainer_toml)

    def test_missing_trainer_table_rejected(self, tmp_path: Path):
        path = tmp_path / "manifest.toml"
        path.write_text("schema_version = 1\n", encoding="utf-8")
        with pytest.raises(ManifestError, match=r"\[trainer\] table"):
            load_trainer_manifest(path)

    def test_missing_required_key_rejected(self, trainer_toml: Path):
        text = trainer_toml.read_text(encoding="utf-8").replace(
            'game_id = "demo-game"\n', ""
        )
        trainer_toml.write_text(text, encoding="utf-8")
        with pytest.raises(ManifestError, match="trainer.game_id is required"):
            load_trainer_manifest(trainer_toml)
