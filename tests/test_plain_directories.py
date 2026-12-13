"""PlainDirectories: require_plain_path for many directories, each ancestor checked once per pass."""
import os
import subprocess
from pathlib import Path

import pytest

from trainerctl import files
from trainerctl.files import PlainDirectories, require_plain_path


def _tree(tmp_path):
    for z in range(3):
        for x in range(4):
            (tmp_path / 'maps' / 'title' / 'map' / 'tiles' / str(z) / str(x)).mkdir(parents=True)
    return tmp_path / 'maps' / 'title' / 'map' / 'tiles'


def test_each_ancestor_is_checked_once_and_every_new_directory_is_checked(tmp_path, monkeypatch):
    tiles = _tree(tmp_path)
    seen = []
    real = files.reject_link
    monkeypatch.setattr(files, 'reject_link', lambda path: (seen.append(Path(path)), real(path))[1])
    plain = PlainDirectories()
    directories = [tiles / str(z) / str(x) for z in range(3) for x in range(4)]
    for directory in directories:
        plain.require(directory)
    assert len(seen) == len(set(seen)), 'an ancestor was checked twice'
    for directory in directories:
        expected = [*reversed(directory.absolute().parents), directory.absolute()]
        assert set(expected) <= set(seen)
    # Top-down: a directory is only checked after all of its ancestors.
    order = {path: number for number, path in enumerate(seen)}
    for path in seen:
        if path.parent != path:
            assert order[path.parent] < order[path]


def test_same_checks_as_require_plain_path(tmp_path):
    tiles = _tree(tmp_path)
    plain = PlainDirectories()
    with pytest.raises(FileNotFoundError):
        plain.require(tiles / '9' / '9')
    with pytest.raises(FileNotFoundError):
        require_plain_path(tiles / '9' / '9')
    # A failed check records nothing below the missing directory.
    assert (tiles / '9').absolute() not in plain.checked


@pytest.mark.skipif(os.name != 'nt', reason='directory junctions are Windows reparse points')
def test_junction_in_the_ancestry_is_rejected(tmp_path):
    tiles = _tree(tmp_path)
    junction = tmp_path / 'linked'
    result = subprocess.run(['cmd', '/c', 'mklink', '/J', str(junction), str(tiles.parent)],
                            capture_output=True, text=True)
    if result.returncode:
        pytest.skip('cannot create a junction here')
    plain = PlainDirectories()
    plain.require(tiles / '0' / '0')   # the plain path is accepted
    with pytest.raises(ValueError):
        plain.require(junction / 'tiles' / '0' / '0')
    with pytest.raises(ValueError):
        require_plain_path(junction / 'tiles' / '0' / '0')
