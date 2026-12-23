"""Portable maintenance must use project files and preserve command failures."""
import importlib.util
import json
import os
from pathlib import Path
import subprocess
from types import SimpleNamespace

import pytest


ROOT = Path(__file__).resolve().parents[1]


def module(name):
    spec = importlib.util.spec_from_file_location(name, ROOT / 'tools' / f'{name}.py')
    result = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(result)
    return result


def test_refresh_reindexes_before_pages_and_preserves_failure(monkeypatch, tmp_path):
    refresh = module('refresh_library')
    monkeypatch.setattr(refresh, 'ROOT', tmp_path)
    (tmp_path / 'data/library/titles').mkdir(parents=True)
    calls = []

    def run(argv, **kwargs):
        calls.append((argv, kwargs))
        return SimpleNamespace(returncode=7)

    monkeypatch.setattr(refresh.subprocess, 'run', run)
    assert refresh.main([]) == 7
    assert len(calls) == 1
    assert 'build' in calls[0][0] and '--with-local' not in calls[0][0]
    assert str(tmp_path / 'data/library') in calls[0][0]


def test_refresh_generates_pages_only_after_success(monkeypatch, tmp_path):
    refresh = module('refresh_library')
    monkeypatch.setattr(refresh, 'ROOT', tmp_path)
    (tmp_path / 'data/library/titles').mkdir(parents=True)
    calls = []
    monkeypatch.setattr(refresh.subprocess, 'run', lambda argv, **kw:
                        calls.append(argv) or SimpleNamespace(returncode=0))
    assert refresh.main([]) == 0
    assert ['build' in args for args in calls] == [True, False]
    assert 'browse' in calls[1] and '--library-only' not in calls[1]


def test_refresh_json_preserves_partial_page_publication(monkeypatch, tmp_path, capsys):
    refresh = module('refresh_library')
    monkeypatch.setattr(refresh, 'ROOT', tmp_path)
    (tmp_path / 'data/library/titles').mkdir(parents=True)
    calls = []

    def run(argv, **kwargs):
        calls.append(argv)
        return SimpleNamespace(returncode=4 if 'browse' in argv else 0)

    monkeypatch.setattr(refresh.subprocess, 'run', run)
    assert refresh.main(['--json']) == 4
    assert len(calls) == 2 and 'browse' in calls[-1]
    assert json.loads(capsys.readouterr().out) == {'ok': False, 'code': 'REFRESH_PARTIAL'}


def test_refresh_absent_library_builds_an_empty_catalog_and_never_reads_labs(tmp_path, monkeypatch, capsys):
    from test_mirror_browser import data_payload
    from trainerctl import installed_games
    from trainerctl.cli import main

    refresh = module('refresh_library')
    monkeypatch.setattr(refresh, 'ROOT', tmp_path)
    monkeypatch.setattr(installed_games, 'discover_installed_games', lambda: [])
    monkeypatch.setattr(refresh.subprocess, 'run', lambda argv, **kwargs:
                        SimpleNamespace(returncode=main(argv[3:])))
    out = tmp_path / '.workbench/mirror-catalog'
    assert refresh.main([]) == 0
    assert data_payload((out / 'browser.html').read_text(encoding='utf-8'))['titles'] == []
    labs = tmp_path / 'Labs/Fictional Game'
    (labs / 'trainer').mkdir(parents=True)
    (labs / 'game.toml').write_text('schema_version = 1\n[game]\nid = "fictional-game"\n'
                                    'name = "Fictional Game"\n', encoding='utf-8')
    assert refresh.main([]) == 0
    manifest = json.loads((out / 'manifest.json').read_text(encoding='utf-8'))
    assert manifest['source'] == 'local-only'
    assert manifest['counts'].get('titles', 0) == 0
    assert 'local_controls' not in manifest['counts']
    assert data_payload((out / 'browser.html').read_text(encoding='utf-8'))['titles'] == []
    assert not (tmp_path / 'data').exists()


def test_refresh_preserves_library_generation_until_source_returns_or_transition_is_explicit(
        tmp_path, monkeypatch, capsys):
    from test_mirror_browser import data_payload
    from test_mirror_catalog import make_mirror
    from trainerctl import installed_games
    from trainerctl.cli import main

    refresh = module('refresh_library')
    monkeypatch.setattr(refresh, 'ROOT', tmp_path)
    monkeypatch.setattr(installed_games, 'discover_installed_games', lambda: [])
    monkeypatch.setattr(refresh.subprocess, 'run', lambda argv, **kwargs:
                        SimpleNamespace(returncode=main(argv[3:])))
    source = tmp_path / 'data/library'
    source.parent.mkdir()
    make_mirror(tmp_path).rename(source)
    out = tmp_path / '.workbench/mirror-catalog'
    browser = out / 'browser.html'
    manifest = out / 'manifest.json'
    assert refresh.main([]) == 0
    assert json.loads(manifest.read_bytes())['source'] == 'library'
    assert data_payload(browser.read_text(encoding='utf-8'))['titles']
    previous = {path: path.read_bytes() for path in (out / 'index.sqlite3', manifest, browser)}
    offline = tmp_path / 'offline-library'
    source.rename(offline)
    capsys.readouterr()

    assert refresh.main([]) == 3
    assert 'restore data/library' in capsys.readouterr().out.lower()
    assert {path: path.read_bytes() for path in previous} == previous

    offline.rename(source)
    assert refresh.main([]) == 0
    assert manifest.read_bytes() != previous[manifest]
    assert json.loads(manifest.read_bytes())['source'] == 'library'

    source.rename(offline)
    assert refresh.main(['--local-only']) == 0
    assert json.loads(manifest.read_bytes())['source'] == 'local-only'
    assert data_payload(browser.read_text(encoding='utf-8'))['titles'] == []
    assert offline.is_dir()


def test_local_only_refresh_recovers_interrupted_index_before_rendering(tmp_path, monkeypatch):
    from test_mirror_browser import data_payload
    from test_mirror_catalog import interrupt_catalog
    from trainerctl import installed_games
    from trainerctl.cli import main
    from trainerctl.mirror_catalog import MirrorCatalog, MirrorError

    source = tmp_path / 'data/library'
    out = tmp_path / '.workbench/mirror-catalog'
    catalog = MirrorCatalog(source, out, tmp_path, local_only=True)
    first = catalog.build()
    interrupt_catalog(catalog, 'manifest.json')
    with pytest.raises(MirrorError, match='publication pending'):
        catalog.status()

    refresh = module('refresh_library')
    monkeypatch.setattr(refresh, 'ROOT', tmp_path)
    monkeypatch.setattr(installed_games, 'discover_installed_games', lambda: [])
    monkeypatch.setattr(refresh.subprocess, 'run', lambda argv, **kwargs:
                        SimpleNamespace(returncode=main(argv[3:])))
    assert refresh.main([]) == 0
    assert not source.exists()
    assert not catalog.publication.journal.exists()
    assert catalog.status()['source'] == 'local-only'
    assert catalog.publication.read_manifest()['generation_id'] != first['generation_id']
    assert data_payload((out / 'browser.html').read_text(encoding='utf-8'))['titles'] == []


def test_refresh_incomplete_library_preserves_existing_output(tmp_path, monkeypatch):
    from trainerctl.cli import main

    refresh = module('refresh_library')
    monkeypatch.setattr(refresh, 'ROOT', tmp_path)
    library = tmp_path / 'data/library'
    library.mkdir(parents=True)
    original = library / 'keep.txt'
    original.write_text('incomplete data', encoding='utf-8')
    browser = tmp_path / '.workbench/mirror-catalog/browser.html'
    browser.parent.mkdir(parents=True)
    browser.write_text('previous browser', encoding='utf-8')

    def run(argv, **kwargs):
        assert '--local-only' not in argv
        with pytest.raises(SystemExit, match='mirror root is missing'):
            main(argv[3:])
        return SimpleNamespace(returncode=1)

    monkeypatch.setattr(refresh.subprocess, 'run', run)
    assert refresh.main([]) == 1
    assert list(library.iterdir()) == [original]
    assert browser.read_text(encoding='utf-8') == 'previous browser'


@pytest.mark.parametrize('boundary', ['index.sqlite3', 'manifest.json'])
def test_refresh_recovers_pending_publication_before_aborting_on_incomplete_source(tmp_path, monkeypatch, boundary):
    from test_mirror_catalog import interrupt_catalog, make_mirror
    from trainerctl.cli import main
    from trainerctl.mirror_catalog import MirrorCatalog, sha256_file

    refresh = module('refresh_library')
    monkeypatch.setattr(refresh, 'ROOT', tmp_path)
    source = tmp_path / 'data/library'
    source.parent.mkdir()
    make_mirror(tmp_path).rename(source)
    catalog = MirrorCatalog(source, root=tmp_path)
    original = catalog.build()
    browser = catalog.out_dir / 'browser.html'
    browser.write_text('previous browser', encoding='utf-8')
    interrupt_catalog(catalog, boundary)
    (source / 'games').rename(source / 'offline-games')

    def run(argv, **kwargs):
        assert 'build' in argv
        with pytest.raises(SystemExit, match='mirror root is missing games/'):
            main(argv[3:])
        return SimpleNamespace(returncode=1)

    monkeypatch.setattr(refresh.subprocess, 'run', run)
    assert refresh.main([]) == 1
    assert not catalog.publication.journal.exists()
    assert not list(catalog.out_dir.glob('.catalog-rollback-*'))
    recovered = catalog.publication.read_manifest()
    assert (recovered == original) is (boundary == 'index.sqlite3')
    assert recovered['index_sha256'] == sha256_file(catalog.db_path)
    assert browser.read_text(encoding='utf-8') == 'previous browser'


@pytest.mark.parametrize('browse_status', [0, 7])
def test_refresh_machine_mode_suppresses_paths_and_preserves_status(tmp_path, monkeypatch, capsys, browse_status):
    refresh = module('refresh_library')
    monkeypatch.setattr(refresh, 'ROOT', tmp_path)
    calls = []

    def run(argv, **kwargs):
        calls.append(argv)
        assert kwargs['stdout'] == kwargs['stderr'] == subprocess.DEVNULL
        return SimpleNamespace(returncode=browse_status if 'browse' in argv else 0)

    monkeypatch.setattr(refresh.subprocess, 'run', run)
    assert refresh.main(['--json']) == browse_status
    assert len(calls) == 1 and 'browse' in calls[0] and '--local-only' in calls[0]
    output = capsys.readouterr()
    result = {'ok': False, 'code': 'REFRESH_FAILED'} if browse_status else {'ok': True}
    assert json.loads(output.out) == result
    assert output.err == ''


def test_refresh_refuses_redirected_library_before_reindexing(tmp_path, monkeypatch, capsys):
    refresh = module('refresh_library')
    source = tmp_path / 'data/library'
    source.mkdir(parents=True)
    original_lstat = Path.lstat

    def lstat(path):
        result = original_lstat(path)
        if path == source:
            return SimpleNamespace(st_mode=result.st_mode, st_file_attributes=0x400)
        return result

    monkeypatch.setattr(refresh, 'ROOT', tmp_path)
    monkeypatch.setattr(Path, 'lstat', lstat)
    monkeypatch.setattr(refresh.subprocess, 'run', lambda *args, **kw:
                        pytest.fail('A redirected library must fail before catalog generation'))
    assert refresh.main(['--json']) == 3
    assert json.loads(capsys.readouterr().out) == {'ok': False, 'code': 'REFRESH_FAILED'}


def test_refresh_refuses_active_harvester_before_reindexing(tmp_path, monkeypatch, capsys):
    refresh = module('refresh_library')
    lock = tmp_path / 'data/library/_meta/master-harvest.lock'
    lock.parent.mkdir(parents=True)
    lock.write_text('{"pid":42}', encoding='utf-8')
    monkeypatch.setattr(refresh, 'ROOT', tmp_path)
    monkeypatch.setattr(refresh.subprocess, 'run', lambda *args, **kw:
                        pytest.fail('Active raw writer must prevent page/index generation'))
    assert refresh.main([]) == 3
    assert 'sync' in capsys.readouterr().out.lower()
    assert lock.is_file(), 'Refresh must never remove a writer lock'


def test_runtime_path_rejects_redirected_source(tmp_path):
    runtime = module('prepare_maintenance')
    source = tmp_path / 'source'
    source.write_bytes(b'fixture')
    # Symlink creation may require a Windows privilege; a fake reparse stat
    # exercises the same admission independently of that privilege.
    info = source.stat()
    assert runtime.is_redirected(SimpleNamespace(st_mode=info.st_mode,
                                                st_file_attributes=0x400))
    runtime.copy_plain(source, tmp_path / 'copy')
    assert (tmp_path / 'copy').read_bytes() == b'fixture'
    with pytest.raises(ValueError):
        runtime.inside(tmp_path, Path('../escape'))


def test_maintenance_copy_never_overwrites_an_existing_hardlink(tmp_path):
    runtime = module('prepare_maintenance')
    source = tmp_path / 'source'
    original = tmp_path / 'original'
    alias = tmp_path / 'alias'
    source.write_bytes(b'replacement')
    original.write_bytes(b'preserve')
    alias.hardlink_to(original)
    with pytest.raises(ValueError, match='single-link'):
        runtime.copy_plain(source, alias)
    assert original.read_bytes() == b'preserve'


def test_python_path_file_is_relative_and_ignores_machine_environment():
    runtime = module('prepare_maintenance')
    paths = runtime.python_paths('315').splitlines()
    assert paths == ['python315.zip', 'DLLs', '.', 'site-packages', '../../../src']
    assert 'import site' not in paths


@pytest.mark.parametrize('relative', ['/outside/file.py', 'C:outside/file.py', '\\outside\\file.py',
                                      'package/file.py:alternate'])
def test_maintenance_inside_rejects_all_windows_anchors_and_streams(tmp_path, relative):
    with pytest.raises(ValueError):
        module('prepare_maintenance').inside(tmp_path, Path(relative))


def test_copy_rejects_redirect_before_creating_any_child(tmp_path):
    runtime = module('prepare_maintenance')
    project = tmp_path / 'project'
    outside = tmp_path / 'outside'
    project.mkdir()
    outside.mkdir()
    alias = project / 'redirect'
    if os.name == 'nt':
        subprocess.run(['cmd', '/c', 'mklink', '/J', str(alias), str(outside)],
                       capture_output=True, check=True)
    else:
        alias.symlink_to(outside, target_is_directory=True)
    source = tmp_path / 'source'
    source.write_bytes(b'fixture')
    with pytest.raises(ValueError):
        runtime.copy_plain(source, alias / 'new-child/file')
    assert not (outside / 'new-child').exists()


def test_failed_maintenance_publication_restores_old_runtime(tmp_path, monkeypatch):
    runtime = module('prepare_maintenance')
    stage, target, archive = tmp_path / 'stage', tmp_path / 'maintenance', tmp_path / 'archive'
    stage.mkdir()
    target.mkdir()
    (stage / 'runtime').write_bytes(b'new')
    (target / 'runtime').write_bytes(b'old')
    rename = Path.rename

    def fail_publication(source, destination):
        if source == stage:
            raise OSError('fictional publication failure')
        return rename(source, destination)

    monkeypatch.setattr(Path, 'rename', fail_publication)
    with pytest.raises(OSError, match='fictional'):
        runtime.publish(stage, target, archive)
    assert (target / 'runtime').read_bytes() == b'old'
    assert (stage / 'runtime').read_bytes() == b'new'


def test_maintenance_can_prepare_unpublished_runtime_before_live_swap(tmp_path):
    runtime = module('prepare_maintenance')
    project = tmp_path / 'project'
    exported = project / '.workbench/exports/fixture'
    exported.mkdir(parents=True)
    live = project / 'app'
    live.mkdir()
    assert runtime.select_app(project, exported) == exported
    assert runtime.select_app(project, None) == live
    outside = tmp_path / 'outside'
    outside.mkdir()
    with pytest.raises(ValueError):
        runtime.select_app(project, outside)
    with pytest.raises(ValueError):
        runtime.select_app(project, project / '.workbench')


def test_stdlib_zip_carries_hash_bound_bytecode_that_zipimport_uses(tmp_path):
    # Fictional stdlib modules; nothing from a real installation is bundled.
    import sys
    import zipfile
    runtime = module('prepare_maintenance')
    lib = tmp_path / 'Lib'
    (lib / 'fictionpkg').mkdir(parents=True)
    (lib / 'fictionpkg/__init__.py').write_text('VALUE = "fiction"\n')
    (lib / 'broken.py').write_text('def broken(:\n')

    def build(name):
        target = tmp_path / name
        with zipfile.ZipFile(target, 'w', zipfile.ZIP_DEFLATED) as archive:
            for source in sorted(lib.rglob('*.py')):
                runtime.add_stdlib_module(archive, source, source.relative_to(lib).as_posix())
        return target

    first, second = build('first.zip'), build('second.zip')
    assert first.read_bytes() == second.read_bytes()  # Deterministic for identical sources.
    with zipfile.ZipFile(first) as archive:
        names = archive.namelist()
        source = archive.read('fictionpkg/__init__.py')
        compiled = archive.read('fictionpkg/__init__.pyc')
    # Uncompilable sources stay importable-as-source only; no bytecode is invented.
    assert names == ['broken.py', 'fictionpkg/__init__.py', 'fictionpkg/__init__.pyc']
    assert compiled[:4] == importlib.util.MAGIC_NUMBER
    assert int.from_bytes(compiled[4:8], 'little') == 0b01  # Hash-based, unchecked (PEP 552).
    assert compiled[8:16] == importlib.util.source_hash(source)
    probe = ('import sys; sys.path.insert(0, sys.argv[1]); import fictionpkg; '
             'print(fictionpkg.VALUE, fictionpkg.__spec__.loader.get_code("fictionpkg").co_filename)')
    result = subprocess.run([sys.executable, '-I', '-S', '-c', probe, str(first)], capture_output=True, text=True, check=True, timeout=30)
    # co_filename is the archive-relative name compiled in, proving bytecode was used.
    assert result.stdout.split() == ['fiction', 'fictionpkg/__init__.py']


def test_previous_bundle_bytecode_is_reused_only_for_identical_source_and_magic(tmp_path):
    runtime = module('prepare_maintenance')
    source = b'VALUE = "fiction"\n'
    fresh = runtime.stdlib_bytecode(source, 'fiction.py')
    assert runtime.stdlib_bytecode(source, 'fiction.py', fresh) is fresh
    marker = fresh[:16] + b'previous-bundle-body'
    assert runtime.stdlib_bytecode(source, 'fiction.py', marker) == marker
    changed = runtime.stdlib_bytecode(b'VALUE = "changed"\n', 'fiction.py', marker)
    assert changed != marker and changed[8:16] == importlib.util.source_hash(b'VALUE = "changed"\n')
    other_magic = b'\0\0\r\n' + fresh[4:]
    assert runtime.stdlib_bytecode(source, 'fiction.py', other_magic) == fresh
    # Reuse needs the previous receipt to name this exact interpreter build.
    import sys
    import zipfile
    home, app = tmp_path / 'home', tmp_path / 'app'
    (home).mkdir()
    (home / 'python.exe').write_bytes(b'fictional interpreter')
    (app / 'maintenance/python').mkdir(parents=True)
    assert runtime.previous_bytecode(app, home) == {}  # Nothing published yet.
    with zipfile.ZipFile(app / 'maintenance/python/python315.zip', 'w') as archive:
        archive.writestr('fiction.py', source)
        archive.writestr('fiction.pyc', marker)
    receipt = app / 'maintenance/runtime.json'
    exact = {'python': sys.version.split()[0], 'python_exe_sha256': runtime.sha256(home / 'python.exe')}
    receipt.write_text(json.dumps(exact), encoding='utf-8')
    assert runtime.previous_bytecode(app, home) == {'fiction.pyc': marker}
    for change in ({'python': '0.0.0'}, {'python_exe_sha256': '0' * 64}):
        receipt.write_text(json.dumps({**exact, **change}), encoding='utf-8')
        assert runtime.previous_bytecode(app, home) == {}
    receipt.write_text('not json', encoding='utf-8')
    assert runtime.previous_bytecode(app, home) == {}
