import importlib.util
import json
import os
from pathlib import Path
import struct
import subprocess

import pytest


def module():
    path = Path(__file__).resolve().parents[1] / 'tools/import_trainer_runtime.py'
    spec = importlib.util.spec_from_file_location('import_trainer_runtime', path)
    result = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(result)
    return result


def fixture(tmp_path):
    project = tmp_path / 'project'
    project.mkdir()
    source = tmp_path / 'installed engine'
    source.mkdir()
    for stem in ('tophat_service', 'TrainerLibPlugin', 'TrainerLib', 'CELib'):
        for arch, machine, magic in [('x64', 0x8664, 0x20b), ('x86', 0x14c, 0x10b)]:
            image = bytearray(512)
            image[:2] = b'MZ'
            struct.pack_into('<I', image, 0x3c, 0x80)
            image[0x80:0x84] = b'PE\0\0'
            struct.pack_into('<H', image, 0x84, machine)
            struct.pack_into('<H', image, 0x96, 0x2000)
            struct.pack_into('<H', image, 0x98, magic)
            image[256:256 + len(stem)] = stem.encode()
            (source / f'{stem}_{arch}.dll').write_bytes(image)
    return project, source


def test_import_is_self_contained_and_idempotent(tmp_path):
    tool = module()
    project, source = fixture(tmp_path)
    result = tool.import_runtime(project, source)
    pointer = project / 'data/library/_runtime/trainerlib/current.json'
    assert json.loads(pointer.read_text())['bundle'] == result['bundle']
    manifest = project / result['manifest']
    assert len(json.loads(manifest.read_text())['files']) == 8
    assert tool.import_runtime(project, source) == result
    source.rename(tmp_path / 'original unavailable')
    moved = tmp_path / 'moved # project'
    project.rename(moved)
    assert tool.verify_runtime(moved)['bundle'] == result['bundle']
    assert all(not Path(row['path']).is_absolute() for row in
               json.loads((moved / result['manifest']).read_text())['files'])


def test_invalid_architecture_never_replaces_previous_runtime(tmp_path):
    tool = module()
    project, source = fixture(tmp_path)
    tool.import_runtime(project, source)
    pointer = project / 'data/library/_runtime/trainerlib/current.json'
    before = pointer.read_bytes()
    (source / 'TrainerLib_x64.dll').write_bytes((source / 'TrainerLib_x86.dll').read_bytes())
    with pytest.raises(ValueError, match='architecture'):
        tool.import_runtime(project, source)
    assert pointer.read_bytes() == before


def test_modified_imported_dependency_is_refused(tmp_path):
    tool = module()
    project, source = fixture(tmp_path)
    result = tool.import_runtime(project, source)
    manifest = json.loads((project / result['manifest']).read_text())
    dependency = project / manifest['files'][0]['path']
    dependency.write_bytes(dependency.read_bytes() + b'changed')
    with pytest.raises(ValueError, match='integrity'):
        tool.verify_runtime(project)


def test_source_hardlink_rejected(tmp_path):
    tool = module()
    project, source = fixture(tmp_path)
    (source / 'alias.dll').hardlink_to(source / 'TrainerLib_x64.dll')
    with pytest.raises(ValueError, match='single-link'):
        tool.import_runtime(project, source)
    assert not (project / 'data/library/_runtime/trainerlib/current.json').exists()


def test_redirected_destination_rejected_before_staging(tmp_path):
    tool = module()
    project, source = fixture(tmp_path)
    outside = tmp_path / 'outside'
    outside.mkdir()
    link = project / 'data'
    if os.name == 'nt':
        subprocess.run(['cmd', '/d', '/c', 'mklink', '/J', str(link), str(outside)], check=True,
                       capture_output=True)
    else:
        link.symlink_to(outside, target_is_directory=True)
    with pytest.raises(ValueError, match='link|junction'):
        tool.import_runtime(project, source)
    assert list(outside.iterdir()) == []
    assert not (project / '.workbench/staging').exists()


def test_failed_pointer_publication_preserves_previous_runtime(tmp_path, monkeypatch):
    tool = module()
    project, source = fixture(tmp_path)
    result = tool.import_runtime(project, source)
    pointer = project / 'data/library/_runtime/trainerlib/current.json'
    before = pointer.read_bytes()
    image = source / 'TrainerLib_x64.dll'
    image.write_bytes(image.read_bytes() + b'new version')
    real = tool.atomic_write_utf8
    def fail_pointer(path, text):
        if path == pointer:
            raise OSError('injected pointer publication failure')
        return real(path, text)
    monkeypatch.setattr(tool, 'atomic_write_utf8', fail_pointer)
    with pytest.raises(OSError, match='injected'):
        tool.import_runtime(project, source)
    assert pointer.read_bytes() == before
    assert tool.verify_runtime(project)['bundle'] == result['bundle']
