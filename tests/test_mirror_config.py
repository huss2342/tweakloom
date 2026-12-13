"""Tests for the machine-local mirror settings under .workbench/mirror.toml."""
from __future__ import annotations

from pathlib import Path

import pytest

from test_mirror_catalog import make_mirror
from trainerctl.mirror_catalog import (
    MirrorError,
    default_catalog_dir,
    default_mirror_root,
)
from trainerctl.mirror_config import (
    SETTINGS_FILENAME,
    describe,
    load_settings,
    settings_path,
    write_settings,
)

DESCRIBE_KEYS = {
    "mirror_root", "catalog_dir", "enabled", "source", "settings_path", "mirror_exists",
}


@pytest.fixture
def mirror(tmp_path: Path) -> Path:
    return make_mirror(tmp_path)


def write_raw(root: Path, body: str) -> Path:
    path = settings_path(root)
    path.parent.mkdir(parents=True, exist_ok=True)
    path.write_text(body, encoding="utf-8")
    return path


# ------------------------------------------------------------------- defaults


def test_defaults_apply_when_nothing_is_configured(tmp_path: Path, mirror: Path):
    settings = load_settings(tmp_path)
    assert settings.source == "default"
    assert settings.mirror_root == default_mirror_root(tmp_path)
    assert settings.catalog_dir == default_catalog_dir(tmp_path)
    assert settings.enabled is True
    assert settings.mirror_root == tmp_path / 'data' / 'library'
    # A source-only checkout has no provisioned local dataset yet.
    assert describe(settings)["mirror_exists"] is False


def test_describe_shape_is_json_safe(tmp_path: Path, mirror: Path):
    payload = describe(load_settings(tmp_path, mirror=mirror, output=tmp_path / "out"))
    assert set(payload) == DESCRIBE_KEYS
    assert payload["source"] == "flag"
    assert payload["mirror_exists"] is True
    assert payload["mirror_root"] == mirror.resolve().as_posix()
    assert payload["catalog_dir"] == (tmp_path / "out").resolve().as_posix()
    assert payload["settings_path"].endswith(SETTINGS_FILENAME)


# ------------------------------------------------------------------ precedence


def test_local_file_beats_the_default(tmp_path: Path, mirror: Path):
    write_settings(tmp_path, mirror)
    settings = load_settings(tmp_path)
    assert settings.source == "local-config"
    assert settings.mirror_root == mirror.resolve()
    assert settings.catalog_dir == default_catalog_dir(tmp_path)


def test_flags_beat_the_local_file(tmp_path: Path, mirror: Path):
    other = tmp_path / "other_mirror"
    other.mkdir()
    write_settings(tmp_path, mirror, catalog_dir=tmp_path / "from-file")
    settings = load_settings(tmp_path, mirror=other, output=tmp_path / "from-flag")
    assert settings.source == "flag"
    assert settings.mirror_root == other.resolve()
    assert settings.catalog_dir == (tmp_path / "from-flag").resolve()


def test_a_flag_alone_still_marks_the_source(tmp_path: Path, mirror: Path):
    settings = load_settings(tmp_path, mirror=mirror)
    assert settings.source == "flag"
    assert settings.catalog_dir == default_catalog_dir(tmp_path)


# ------------------------------------------------------------------ the file


def test_written_file_lives_in_the_ignored_workbench_dir(tmp_path: Path, mirror: Path):
    path = write_settings(tmp_path, mirror)
    assert path == tmp_path / ".workbench" / SETTINGS_FILENAME
    assert path.is_file()
    assert path.read_text(encoding="utf-8").startswith("#")


def test_settings_round_trip_is_byte_stable(tmp_path: Path, mirror: Path):
    first = write_settings(tmp_path, mirror, catalog_dir=tmp_path / "cat", enabled=False)
    text = first.read_text(encoding="utf-8")
    settings = load_settings(tmp_path)
    again = write_settings(tmp_path, settings.mirror_root, settings.catalog_dir, settings.enabled)
    assert again == first
    assert again.read_text(encoding="utf-8") == text
    assert settings.enabled is False
    assert settings.catalog_dir == (tmp_path / "cat").resolve()


def test_internal_settings_survive_copying_to_another_root(tmp_path):
    import shutil
    source = tmp_path / 'source'
    library = source / 'data' / 'library'
    library.mkdir(parents=True)
    written = write_settings(source, library)
    assert 'root = "data/library"' in written.read_text(encoding='utf-8')
    target = tmp_path / 'copied folder #2'
    shutil.copytree(source, target)
    assert load_settings(target).mirror_root == target / 'data' / 'library'
    assert load_settings(target).catalog_dir == target / '.workbench' / 'mirror-catalog'


def test_relative_paths_in_the_file_resolve_against_the_root(tmp_path: Path, mirror: Path):
    write_raw(tmp_path, '[mirror]\nroot = "research_mirror"\ncatalog_dir = "out/catalog"\n')
    settings = load_settings(tmp_path)
    assert settings.mirror_root == mirror.resolve()
    assert settings.catalog_dir == (tmp_path / "out" / "catalog").resolve()


# -------------------------------------------------------------------- guards


def test_configured_mirror_must_be_a_directory(tmp_path: Path):
    with pytest.raises(MirrorError, match="does not exist"):
        load_settings(tmp_path, mirror=tmp_path / "gone")
    write_raw(tmp_path, '[mirror]\nroot = "gone"\n')
    with pytest.raises(MirrorError, match="does not exist"):
        load_settings(tmp_path)


def test_a_file_is_not_a_mirror_directory(tmp_path: Path):
    decoy = tmp_path / "not-a-dir"
    decoy.write_text("x", encoding="utf-8")
    with pytest.raises(MirrorError, match="does not exist"):
        load_settings(tmp_path, mirror=decoy)


def test_broken_toml_is_refused(tmp_path: Path):
    write_raw(tmp_path, "[mirror\nroot = \n")
    with pytest.raises(MirrorError, match="invalid TOML"):
        load_settings(tmp_path)


def test_non_boolean_enabled_is_refused(tmp_path: Path, mirror: Path):
    write_raw(tmp_path, f'[mirror]\nroot = "{mirror.as_posix()}"\nenabled = "yes"\n')
    with pytest.raises(MirrorError, match="enabled must be a boolean"):
        load_settings(tmp_path)


def test_unknown_mirror_keys_are_ignored(tmp_path: Path, mirror: Path):
    write_raw(tmp_path, '[mirror]\nroot = "{}"\ntheme = "dark"\nrefresh_minutes = 30\n'
                'api_token = "leaked-while-parsing"\n'.format(mirror.as_posix()))
    settings = load_settings(tmp_path)
    assert settings.mirror_root == mirror.resolve()
    assert settings.source == "local-config"
    values = describe(settings)
    assert not [value for value in values.values() if "leaked" in str(value)]


def test_writing_never_stores_credential_shaped_paths(tmp_path: Path, mirror: Path):
    with pytest.raises(MirrorError, match="credential-shaped"):
        write_settings(tmp_path, mirror, catalog_dir=tmp_path / "session_token")
    with pytest.raises(MirrorError, match="credential-shaped"):
        write_settings(tmp_path, tmp_path / "mirror_with_password")
    assert not (tmp_path / ".workbench" / SETTINGS_FILENAME).exists()
