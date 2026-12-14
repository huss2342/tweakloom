"""Workbench retention tool: dry run by default, guarded apply, links never entered."""
import importlib.util
import json
import os
from pathlib import Path
import sqlite3
import sys
import time

import pytest

TOOLS = Path(__file__).resolve().parents[1] / 'tools'
spec = importlib.util.spec_from_file_location('prune_workbench', TOOLS / 'prune_workbench.py')
prune = importlib.util.module_from_spec(spec)
sys.modules[spec.name] = prune
spec.loader.exec_module(prune)

pytestmark = pytest.mark.skipif(sys.platform != 'win32', reason='junctions and Windows file locks')

BUILDS = [f'{n:08x}-0000-4000-8000-{n:012x}' for n in range(1, 7)]
PUBLICATIONS = [f'publication-{n:08x}-1111-4000-8000-{n:012x}' for n in range(1, 4)]
OUTER = [f'previous-outer-launcher-{n:08x}-2222-4000-8000-{n:012x}.exe' for n in range(1, 4)]


def junction(target, link):
    import _winapi
    _winapi.CreateJunction(str(target), str(link))


def aged(path, hours):
    moment = time.time() - hours * 3600
    os.utime(path, (moment, moment))  # Only ordinary files and folders are aged.
    return path


def write(path, data=b'fixture', hours=48):
    path.parent.mkdir(parents=True, exist_ok=True)
    path.write_bytes(data if isinstance(data, bytes) else data.encode())
    return aged(path, hours)


def workbench(tmp_path):
    root = tmp_path / 'Tweakloom'
    wb = root / '.workbench'
    write(root / 'apps/workbench/package.json', json.dumps({'devDependencies': {'electron': '44.11.5'}}))
    # Lock files a checkout already has after its first build.
    write(wb / 'build-tools/build.lock', b'')
    sqlite3.connect(wb / 'publication-lock.sqlite').close()
    builds = wb / 'workbench-build'
    for index, build in enumerate(BUILDS):  # BUILDS[0] oldest, BUILDS[5] newest
        hours = 100 - index * 10
        write(builds / build / 'Tweakloom Workbench-win32-x64/Tweakloom Workbench.exe', f'exe {build}', hours)
        write(builds / build / 'build.json', json.dumps({'build_id': build}), hours)
        aged(builds / build, hours)
    selected = BUILDS[3]  # The owner may select a build that is not the newest.
    junction(builds / selected, builds / 'current')
    write(builds / 'latest.json', json.dumps({'build_id': selected}))
    archive = wb / 'archive'
    # The oldest publication's rollback junction points at the selected build:
    # removing that publication must remove only its junction.
    for publication, target, hours in zip(PUBLICATIONS, (BUILDS[3], BUILDS[1], BUILDS[2]), (90, 80, 70)):
        write(archive / publication / 'committed.json', '{}', hours)
        write(archive / publication / 'previous-latest', json.dumps({'build_id': target}), hours)
        junction(builds / target, archive / publication / 'previous-current')
        aged(archive / publication, hours)
    for name, hours in zip(OUTER, (90, 80, 70)):
        write(archive / name, b'MZ outer', hours)
    write(archive / 'previous-runtime-aaaa/Tweakloom Workbench.exe')
    aged(archive / 'previous-runtime-aaaa', 48)
    write(archive / 'root-cleanup-unknown/notes.txt')
    write(wb / 'exports/workbench-old/app.exe')
    aged(wb / 'exports/workbench-old', 48)
    write(wb / 'exports/native-preflight-x/notes.txt')
    write(wb / 'staging/native-old/build.obj')
    aged(wb / 'staging/native-old', 48)
    write(wb / 'staging/workbench-stage-new/package.json', hours=1)
    aged(wb / 'staging/workbench-stage-new', 1)
    write(wb / 'staging/trainer-runtime/notes.txt')
    for index, key in enumerate('abc'):
        write(wb / 'native-cache' / (key * 64) / 'cache.json', '{}', 60 - index * 10)
        aged(wb / 'native-cache' / (key * 64), 60 - index * 10)
    write(wb / 'native-cache/.store-partial/cache.json')
    aged(wb / 'native-cache/.store-partial', 48)
    write(wb / 'electron-cache/pinned/electron-v44.11.5-win32-x64.zip')
    write(wb / 'electron-cache/old/electron-v44.7.2-win32-x64.zip')
    aged(wb / 'electron-cache/old', 48)
    catalog = wb / 'mirror-catalog'
    used, unused, fresh = '1' * 24, '2' * 24, '3' * 24
    write(catalog / 'maps/source/map-x.html', f'{{"tileBase":"../../map-tiles/{used}/"}}')
    for name, hours in ((used, 60), (unused, 60), (fresh, 26)):
        write(catalog / 'map-tiles' / name / '0/0/0.png', b'png', hours)
        aged(catalog / 'map-tiles' / name, hours)
    write(catalog / 'index.sqlite3', b'index', 30)
    write(catalog / 'browser.html', b'<!doctype html>', 30)
    for name, hours in (('.catalog-build-old', 40), ('.catalog-build-new', 26)):
        write(catalog / name / 'index.sqlite3', b'partial', hours)
        aged(catalog / name, hours)
    return root


def actions(plan):
    return {(item.category, item.path.name): item.action for item in plan.items}


def snapshot(root):
    found = []
    for directory, dirs, files in os.walk(root):
        for name in dirs + files:
            path = Path(directory) / name
            found.append((path.relative_to(root).as_posix(), prune._is_link(path.lstat())))
        dirs[:] = [name for name in dirs if not prune._is_link((Path(directory) / name).lstat())]
    return sorted(found)


EXPECTED_REMOVALS = {
    ('builds', BUILDS[0]), ('archive', PUBLICATIONS[0]), ('archive', OUTER[0]),
    ('archive', 'previous-runtime-aaaa'), ('exports', 'workbench-old'), ('staging', 'native-old'),
    ('native-cache', 'a' * 64), ('native-cache', '.store-partial'), ('electron-cache', 'old'),
    ('map-tiles', '2' * 24), ('catalog-staging', '.catalog-build-old'),
}


def test_dry_run_reports_the_plan_and_removes_nothing(tmp_path, capsys):
    root = workbench(tmp_path)
    before = snapshot(root)
    plan = prune.build_plan(root)
    planned = actions(plan)
    assert {key for key, action in planned.items() if action == 'remove'} == EXPECTED_REMOVALS
    for build in BUILDS[1:]:  # rollback targets, selected build, newest builds
        assert planned[('builds', build)] == 'keep'
    assert planned[('map-tiles', '1' * 24)] == 'keep'
    assert planned[('map-tiles', '3' * 24)] == 'keep'
    assert planned[('staging', 'workbench-stage-new')] == 'keep'
    assert planned[('archive', 'root-cleanup-unknown')] == 'untouched'
    assert planned[('exports', 'native-preflight-x')] == 'untouched'
    assert prune.main([], root=root, processes=lambda: []) == 0
    assert 'dry run; nothing removed' in capsys.readouterr().out
    assert snapshot(root) == before


def test_apply_removes_exactly_the_plan_and_never_enters_links(tmp_path, capsys):
    root = workbench(tmp_path)
    builds = root / '.workbench/workbench-build'
    kept = {build: (builds / build / 'Tweakloom Workbench-win32-x64/Tweakloom Workbench.exe').read_bytes()
            for build in BUILDS[1:]}
    before = snapshot(root)
    assert prune.main(['--apply'], root=root, processes=lambda: []) == 0
    after = {path for path, _ in snapshot(root)}
    parents = {'builds': 'workbench-build', 'catalog-staging': 'mirror-catalog', 'map-tiles': 'mirror-catalog/map-tiles'}
    expected = {f'.workbench/{parents.get(category, category)}/{name}' for category, name in EXPECTED_REMOVALS}
    removed = {path for path, _ in before} - after
    assert not expected & after
    assert all(any(path == top or path.startswith(top + '/') for top in expected) for path in removed)
    for build, data in kept.items():
        assert (builds / build / 'Tweakloom Workbench-win32-x64/Tweakloom Workbench.exe').read_bytes() == data
    assert prune._is_link((builds / 'current').lstat())
    assert os.path.realpath(builds / 'current') == os.path.realpath(builds / BUILDS[3])
    assert 'Removed:' in capsys.readouterr().out


@pytest.mark.parametrize('lock', ['build', 'publication', 'catalog'])
def test_apply_is_refused_while_a_build_publication_or_refresh_holds_its_lock(tmp_path, capsys, lock):
    root = workbench(tmp_path)
    wb = root / '.workbench'
    before = snapshot(root)
    if lock == 'build':
        holder = prune._BuildLock(wb / 'build-tools/build.lock')
    elif lock == 'publication':
        holder = prune._PublicationLock(wb / 'publication-lock.sqlite')
    else:
        sys.path.insert(0, str(TOOLS.parent / 'src'))
        from trainerctl.catalog_publication import CatalogPublication
        holder = CatalogPublication(wb / 'mirror-catalog/index.sqlite3').locked()
    with holder:
        state = snapshot(root)
        assert prune.main(['--apply'], root=root, processes=lambda: []) == prune.REFUSED
        assert snapshot(root) == state
    assert 'Refused, nothing removed' in capsys.readouterr().err
    assert {path for path, _ in before} <= {path for path, _ in snapshot(root)}


@pytest.mark.parametrize('running', ['app/Tweakloom Workbench.exe', 'Tweakloom.exe',
                                     '.workbench/workbench-build/current/Tweakloom Workbench-win32-x64/x.exe',
                                     'app/maintenance/node.exe'])
def test_apply_is_refused_while_tweakloom_or_its_helpers_run(tmp_path, capsys, running):
    root = workbench(tmp_path)
    before = snapshot(root)
    image = str(root / running).replace('/', os.sep).upper()  # Windows paths compare case-insensitively.
    assert prune.main(['--apply'], root=root, processes=lambda: [r'C:\Windows\explorer.exe', image]) == prune.REFUSED
    assert 'close Tweakloom' in capsys.readouterr().err
    assert snapshot(root) == before


def test_apply_is_refused_when_processes_cannot_be_listed_or_a_publication_is_pending(tmp_path, capsys):
    root = workbench(tmp_path)
    before = snapshot(root)
    def unavailable():
        raise OSError(5, 'fictional access denied')
    assert prune.main(['--apply'], root=root, processes=unavailable) == prune.REFUSED
    write(root / '.workbench/publication.pending.json', '{}')
    before = snapshot(root)
    assert prune.main(['--apply'], root=root, processes=lambda: []) == prune.REFUSED
    assert snapshot(root) == before
    assert 'pending' in capsys.readouterr().err


def test_keep_counts_and_recent_changes_are_honoured(tmp_path):
    root = workbench(tmp_path)
    plan = actions(prune.build_plan(root, prune.Options(keep_publications=3, min_age_hours=0)))
    assert plan[('archive', PUBLICATIONS[0])] == 'keep'
    assert plan[('builds', BUILDS[0])] == 'remove'
    assert plan[('staging', 'workbench-stage-new')] == 'remove'
    plan = actions(prune.build_plan(root, prune.Options(min_age_hours=1000)))
    assert 'remove' not in plan.values()
