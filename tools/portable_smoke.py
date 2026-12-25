#!/usr/bin/env python3
"""Explicit Windows QA of copied ordinary runtime, maintenance and project tools.

Copies only prepared application/source tools and fictional data. Keeps its
owned QA directory as evidence; never copies the bulk library or real trainers.
"""
import argparse
import ctypes
import hashlib
from datetime import datetime, timezone
import json
import os
from pathlib import Path
import shutil
import subprocess
import time
from uuid import uuid4


ROOT = Path(__file__).resolve().parents[1]


def run(outer=False):
    if os.name != 'nt':
        raise ValueError('Explicit portable smoke requires Windows')
    qa = ROOT / '.workbench/portable-qa'
    qa.mkdir(parents=True, exist_ok=True)
    staged_bundle = qa / f'{uuid4()} staged'
    moved_bundle = qa / f'{uuid4()} moved # project'
    for candidate in (staged_bundle, moved_bundle):
        if candidate.resolve().parent != qa.resolve():
            raise ValueError('QA directory escaped its root')
    staged = staged_bundle / 'Tweakloom' if outer else staged_bundle
    moved = moved_bundle / 'Tweakloom' if outer else moved_bundle
    staged.mkdir(parents=True)
    shutil.copytree(ROOT / 'app', staged / 'app')
    shutil.copytree(ROOT / 'src/trainerctl', staged / 'src/trainerctl',
                    ignore=shutil.ignore_patterns('__pycache__', '*.pyc'))
    companion = staged / 'apps/datapack-sync'
    companion.mkdir(parents=True)
    for name in ('format.py', 'main.py', 'planner.py', 'store.py', 'transport.py',
                 'torrent_feed.py', 'peer_runtime.py', 'peer_worker.py'):
        shutil.copy2(ROOT / 'apps/datapack-sync' / name, companion / name)
    (staged / 'tools').mkdir()
    # Every tool the desktop runs, so the moved-app QA covers them all.
    for name in ('refresh_library.py', 'trainer_plan.py', 'trainer_target.py',
                 'import_trainer_runtime.py', 'own_target.py', 'mod_store.py', 'mod_overlaps.py', 'ce_target.py',
                 'launch_target.py'):
        shutil.copy2(ROOT / 'tools' / name, staged / 'tools' / name)
    (staged / 'tools/commands').mkdir()
    for name in ('Tweakloom.exe', 'tools/commands/Refresh Library.cmd'):
        shutil.copy2(ROOT / name, staged / name)
    if outer:
        shutil.copy2(ROOT.parent / 'Tweakloom.exe', staged_bundle / 'Tweakloom.exe')
    library = staged / 'data/library'
    for directory in ('_meta', 'games', 'titles', 'maps'):
        (library / directory).mkdir(parents=True)
    (library / '_meta/catalog_raw.json').write_text(json.dumps({
        'titles': {'1': {'id': '1', 'name': 'Portable Fictional Game', 'slug': 'portable-game'}},
        'games': {}, 'maps': []}), encoding='utf-8')
    move_deadline = time.monotonic() + 5
    while True:
        try:
            staged_bundle.rename(moved_bundle)
            break
        except PermissionError as exc:
            # Windows can briefly hold a recently copied executable open.
            if exc.winerror not in (5, 32, 33) or time.monotonic() >= move_deadline:
                raise
            time.sleep(0.2)
    env = {key: value for key, value in os.environ.items()
           if not key.startswith(('PYTHON', 'TWEAKLOOM_'))}
    env['PATH'] = ''
    python = moved / 'app/maintenance/python/python.exe'
    node = moved / 'app/maintenance/node.exe'

    def checked(command):
        result = subprocess.run([str(part) for part in command], cwd=moved, env=env,
                                text=True, capture_output=True, timeout=120)
        if result.returncode:
            raise RuntimeError(result.stdout + result.stderr)
        return result.stdout

    checked([python, '-c', 'import sys,trainerctl,cryptography,sqlite3; assert sys.flags.isolated; '
             'assert "moved # project" in trainerctl.__file__'])
    checked([node, '--version'])
    response = subprocess.run([str(python), '-I', '-S', str(moved / 'apps/datapack-sync/main.py')],
                              input='{"operation":"sources"}', cwd=moved, env=env,
                              text=True, capture_output=True, timeout=30, check=True)
    assert json.loads(response.stdout) == {'ok': True, 'sources': []}
    checked([os.environ['COMSPEC'], '/d', '/c', 'call',
             moved / 'tools/commands/Refresh Library.cmd', '--json'])
    page = moved / '.workbench/mirror-catalog/browser.html'
    assert 'Portable Fictional Game' in page.read_text(encoding='utf-8')
    for tool in ('trainer_plan.py', 'trainer_target.py'):
        result = subprocess.run([str(python), '-I', '-S', str(moved / 'tools' / tool),
                                 '--title', 'missing-native-fixture', '--variant', '1'],
                                cwd=moved, env=env, text=True, capture_output=True, timeout=30)
        response = json.loads(result.stdout)
        assert result.returncode == 2 and response['ok'] is False
        assert response['error']['code'] == 'TITLE_NOT_FOUND'
        assert str(moved) not in result.stdout
    # The Lua-trainer tool answers {plan, project, target}; an unknown title fails at the plan.
    result = subprocess.run([str(python), '-I', '-S', str(moved / 'tools/own_target.py'),
                             '--title', 'missing-native-fixture', '--variant', '1', '--mod', 'missing-trainer'],
                            cwd=moved, env=env, text=True, capture_output=True, timeout=30)
    response = json.loads(result.stdout)
    assert result.returncode == 2 and response['plan']['ok'] is False
    assert response['plan']['error']['code'] == 'TITLE_NOT_FOUND'
    assert str(moved) not in result.stdout
    # Trainers people add: the store lists none here and refuses an unsafe title; the
    # overlap check only reads. Neither runs a trainer or echoes the install path.
    def mods_tool(*arguments):
        done = subprocess.run([str(python), '-I', '-S', *map(str, arguments)], cwd=moved, env=env, text=True,
                              capture_output=True, timeout=30)
        assert str(moved) not in done.stdout
        return done.returncode, json.loads(done.stdout)
    assert mods_tool(moved / 'tools/mod_store.py', 'list', '--title', 'portable-fictional-game') == (
        0, {'ok': True, 'mods': [], 'found': []})
    assert mods_tool(moved / 'tools/mod_store.py', 'list', '--title', '../escape') == (
        2, {'ok': False, 'code': 'MOD_TITLE_INVALID'})
    code, overlaps = mods_tool(moved / 'tools/mod_overlaps.py', '--title', 'portable-fictional-game')
    assert code == 0 and overlaps['ok'] is True and overlaps['overlaps'] == []
    # Packaged only when the build had the pinned Rust toolchain; then it must
    # be exactly what desktop/own-runtime.cjs admits.
    own = moved / 'app/native/own'
    if own.exists():
        assert not own.is_symlink() and sorted(path.name for path in own.iterdir()) == [
            'receipt.json', 'tweakloom-own-host.exe']
        host = own / 'tweakloom-own-host.exe'
        receipt = json.loads((own / 'receipt.json').read_text(encoding='utf-8'))
        assert host.is_file() and not host.is_symlink() and host.stat().st_nlink == 1
        assert receipt == {'schema': 1, 'filename': 'tweakloom-own-host.exe', 'adapter': 'windows-owner-v1',
                           'sha256': hashlib.sha256(host.read_bytes()).hexdigest()}
    for relative in ('x64/tweakloom-trainerlib-host-x64.exe', 'x86/tweakloom-trainerlib-host-x86.exe',
                     'input/trainer-input-x64.exe'):
        binary = moved / 'app/native' / relative
        receipt = json.loads((binary.parent / 'receipt.json').read_text(encoding='utf-8-sig'))
        assert binary.is_file() and not binary.is_symlink() and binary.stat().st_nlink == 1
        assert hashlib.sha256(binary.read_bytes()).hexdigest() == receipt['sha256']
        if relative.startswith(('x64/', 'x86/')):
            mode = receipt['in_process']
            bootstrap = binary.parent / mode['bootstrap_filename']
            assert bootstrap.is_file() and not bootstrap.is_symlink() and bootstrap.stat().st_nlink == 1
            assert bootstrap.stat().st_size == mode['bootstrap_bytes']
            assert hashlib.sha256(bootstrap.read_bytes()).hexdigest() == mode['bootstrap_sha256']
            assert mode['target_never_terminated'] and mode['target_never_job_member']
    for excluded in ('research-mirror', '.sync', '.recovery'):
        assert not (moved / excluded).exists()
        assert not (moved_bundle / excluded).exists()

    # Query ordinary top-level Windows handles; no debugger or renderer access.
    user32, kernel32 = ctypes.windll.user32, ctypes.windll.kernel32
    kernel32.OpenProcess.argtypes = [ctypes.c_uint32, ctypes.c_int, ctypes.c_uint32]
    kernel32.OpenProcess.restype = ctypes.c_void_p
    kernel32.QueryFullProcessImageNameW.argtypes = [ctypes.c_void_p, ctypes.c_uint32,
                                                  ctypes.c_wchar_p, ctypes.POINTER(ctypes.c_uint32)]
    kernel32.CloseHandle.argtypes = [ctypes.c_void_p]
    title = None
    handle = None
    observed = None
    runtime = os.path.normcase(str(moved / 'app/Tweakloom Workbench.exe'))
    callback_type = ctypes.WINFUNCTYPE(ctypes.c_int, ctypes.c_void_p, ctypes.c_void_p)
    user32.GetWindowThreadProcessId.argtypes = [ctypes.c_void_p, ctypes.POINTER(ctypes.c_uint32)]
    user32.GetWindowTextW.argtypes = [ctypes.c_void_p, ctypes.c_wchar_p, ctypes.c_int]
    user32.IsWindowVisible.argtypes = [ctypes.c_void_p]
    user32.EnumWindows.argtypes = [callback_type, ctypes.c_void_p]
    user32.PostMessageW.argtypes = [ctypes.c_void_p, ctypes.c_uint32, ctypes.c_size_t, ctypes.c_ssize_t]

    @callback_type
    def visit(window, _):
        nonlocal title, handle, observed
        pid = ctypes.c_uint32()
        user32.GetWindowThreadProcessId(window, ctypes.byref(pid))
        process = kernel32.OpenProcess(0x1000, False, pid.value)
        if not process:
            return 1
        try:
            filename = ctypes.create_unicode_buffer(32768)
            size = ctypes.c_uint32(len(filename))
            if not kernel32.QueryFullProcessImageNameW(process, 0, filename, ctypes.byref(size)):
                return 1
            if os.path.normcase(filename.value) != runtime:
                return 1
            text = ctypes.create_unicode_buffer(1024)
            user32.GetWindowTextW(window, text, len(text))
            if text.value and user32.IsWindowVisible(window):
                title, observed = text.value, window
                if title == 'My Games':
                    handle = window
                    return 0
        finally:
            kernel32.CloseHandle(process)
        return 1

    entry = subprocess.Popen([str(moved_bundle / 'Tweakloom.exe')], cwd=qa, env=env,
                             stdin=subprocess.DEVNULL)
    try:
        deadline = time.monotonic() + 45
        while not handle and time.monotonic() < deadline:
            user32.EnumWindows(visit, None)
            if not handle:
                time.sleep(0.2)
        if not handle:
            raise RuntimeError(f'Copied EXE did not open its My Games window. Last title: {title!r}')
        assert (moved / '.workbench/desktop-profile').is_dir()
        assert not (moved / '.workbench/build-tools').exists()
        report = {'success': True, 'utc': datetime.now(timezone.utc).isoformat(),
                  'copied_project': str(moved), 'window_title': title, 'path_empty': True,
                  'launcher_layout': 'outer' if outer else 'standalone',
                  'local_refresh_batch': True,
                  'local_refresh_completed': True,
                  'native_metadata_tools': True, 'native_helpers_present_and_hashed': True,
                  'excluded_siblings_absent': True,
                  'scope': 'Actual ordinary runtime, moved isolated Python/Node and offline refresh on this machine.'}
        receipt = 'outer-latest.json' if outer else 'latest.json'
        (qa / receipt).write_text(json.dumps(report, indent=2), encoding='utf-8')
        print(json.dumps(report))
    finally:
        if observed:
            user32.PostMessageW(ctypes.c_void_p(observed), 0x0010, 0, 0)
        try:
            entry.wait(timeout=15)
        except subprocess.TimeoutExpired:
            entry.terminate()
            entry.wait(timeout=15)


if __name__ == '__main__':
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('--outer', action='store_true', help='test a copy of the outer launcher and nested Tweakloom folder')
    run(outer=parser.parse_args().outer)
