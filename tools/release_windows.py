#!/usr/bin/env python3
"""Assemble a Windows release ZIP from a freshly prepared portable checkout."""
from __future__ import annotations

import argparse
import csv
import json
import os
from pathlib import Path, PurePosixPath, PureWindowsPath
import re
import stat
import subprocess
from tempfile import TemporaryDirectory
from zipfile import ZIP_DEFLATED, ZipFile

from prepare_maintenance import PACKAGES, PEER_FILES, ROOT, plain, sha256
from prepare_native import CACHE_FILES, OWN_FILES


ASSET_NAME = 'Tweakloom-windows-x64.zip'
ASSET_LIMIT = 2 * 1024**3
COMPANION = ('format.py', 'main.py', 'planner.py', 'store.py', 'transport.py',
             'torrent_feed.py', 'peer_runtime.py', 'peer_worker.py')
TOOL_FILES = (
    'ce_target.py', 'commands/Refresh Library.cmd', 'import_trainer_runtime.py',
    'launch_target.py', 'mod_overlaps.py', 'mod_store.py', 'own_target.py',
    'refresh_library.py', 'trainer_plan.py', 'trainer_target.py',
)
ROOT_FILES = ('LICENSE', 'Tweakloom.exe')
APP_FILES = ('portable-location.json', 'portable-manifest.json')
ELECTRON_FILES = frozenset({
    'Tweakloom Workbench.exe', 'LICENSE', 'LICENSES.chromium.html', 'chrome_100_percent.pak',
    'chrome_200_percent.pak', 'd3dcompiler_47.dll', 'ffmpeg.dll', 'icudtl.dat', 'resources.pak',
    'v8_context_snapshot.bin', 'vk_swiftshader.dll', 'vk_swiftshader_icd.json', 'vulkan-1.dll',
    'resources/app.asar', 'dxcompiler.dll', 'dxil.dll', 'snapshot_blob.bin', 'version', 'locales/en-US.pak',
})
PYTHON_FILES = ('LICENSE.txt', 'python.exe', 'python3.dll', 'python315.dll', 'python315.zip', 'python315._pth')
MAINTENANCE_FILES = ('node-LICENSE.txt', 'node.exe', 'runtime.json', *(f'peer/{name}' for name in PEER_FILES))


def safe_name(name):
    windows = PureWindowsPath(name)
    return (bool(name) and PurePosixPath(name).as_posix() == name and not windows.anchor
            and all(part not in ('.', '..') for part in windows.parts)
            and not any(character in name for character in ('\\', ':', '\0')))


def release_file(root, name):
    if not safe_name(name):
        raise ValueError(f'Unexpected archive path: {name}')
    path = plain(root / name)
    info = path.lstat()
    if not stat.S_ISREG(info.st_mode) or info.st_nlink != 1:
        raise ValueError(f'Release input must be an ordinary single-link file: {name}')
    return path


def tracked_trainerctl(root):
    raw = subprocess.check_output(['git', 'ls-files', '-z', '--', 'src/trainerctl'], cwd=root)
    files = raw.decode('utf-8').rstrip('\0').split('\0')
    if 'src/trainerctl/__init__.py' not in files:
        raise ValueError('Expected the tracked trainerctl runtime')
    for name in files:
        if re.fullmatch(r'src/trainerctl/(?:ui/)?[A-Za-z0-9_-]+\.(?:py|js|css|json)', name) is None:
            raise ValueError(f'Unreviewed trainerctl release input: {name}')
    return files


def electron_files(root):
    with release_file(root, 'app/portable-manifest.json').open(encoding='utf-8') as stream:
        receipt = json.load(stream)
    if receipt.get('schema_version') != 1 or receipt.get('kind') != 'unsigned-developer-viewer-portable':
        raise ValueError('Expected the verified portable Electron runtime')
    accepted = []
    for entry in receipt['files']:
        relative = entry['path']
        if relative not in ELECTRON_FILES and re.fullmatch(r'locales/[A-Za-z0-9_-]+\.pak', relative) is None:
            raise ValueError(f'Unreviewed portable runtime entry: {relative}')
        name = f'app/{relative}'
        path = release_file(root, name)
        if path.stat().st_size != entry['size'] or sha256(path) != entry['sha256']:
            raise ValueError(f'Portable runtime changed after staging: {name}')
        accepted.append(name)
    if not {f'app/{name}' for name in ELECTRON_FILES} <= set(accepted):
        raise ValueError('Portable Electron runtime is incomplete')
    return accepted


def wheel_files(root, site, name, version):
    distribution = f'{name}-{version}.dist-info'
    with release_file(root, f'{site}/{distribution}/RECORD').open(newline='', encoding='utf-8') as stream:
        for relative, _, _ in csv.reader(stream):
            if not safe_name(relative):
                # Installed wheel scripts may live outside site-packages.
                continue
            parts = PurePosixPath(relative).parts
            if '__pycache__' in parts or relative.endswith('.pyc') or parts[0] == 'test':
                continue
            if parts[0] not in (name, distribution) and not (
                    len(parts) == 1 and name == 'cffi' and re.fullmatch(r'_cffi_backend[\w.-]*\.pyd', relative)):
                raise ValueError(f'Unreviewed wheel release entry: {relative}')
            yield f'{site}/{relative}'


def maintenance_files(root):
    prefix = 'app/maintenance'
    python = f'{prefix}/python'
    with release_file(root, f'{prefix}/runtime.json').open(encoding='utf-8') as stream:
        receipt = json.load(stream)
    if receipt.get('schema_version') != 1 or receipt.get('packages') != PACKAGES:
        raise ValueError('Expected the pinned maintenance runtime')
    for relative, expected in [('node.exe', receipt['node_exe_sha256']),
                               ('python/python.exe', receipt['python_exe_sha256'])]:
        if sha256(release_file(root, f'{prefix}/{relative}')) != expected:
            raise ValueError(f'Maintenance runtime changed after staging: {relative}')
    for name, expected in PEER_FILES.items():
        if sha256(release_file(root, f'{prefix}/peer/{name}')) != expected:
            raise ValueError('Peer runtime changed after staging')
    yield from (f'{prefix}/{name}' for name in MAINTENANCE_FILES)
    yield from (f'{python}/{name}' for name in PYTHON_FILES)
    for path in plain(root / python).iterdir():
        if re.fullmatch(r'(?:python3t|vcruntime[0-9]+(?:_[0-9]+)?)\.dll', path.name, re.IGNORECASE):
            yield f'{python}/{path.name}'
    for path in plain(root / python / 'DLLs').iterdir():
        if path.suffix.lower() in ('.dll', '.pyd') and not path.name.startswith(('_test', '_tkinter')):
            yield f'{python}/DLLs/{path.name}'
    for name, version in PACKAGES.items():
        yield from wheel_files(root, f'{python}/site-packages', name, version)


def package_windows(root, destination):
    """Build and verify an archive using only approved paths and runtime receipts."""
    if destination.name != ASSET_NAME:
        raise ValueError(f'The site expects an asset named {ASSET_NAME}')
    if destination.exists():
        raise FileExistsError(f'Existing release archive retained at {destination}')
    names = [*ROOT_FILES, *(f'app/{name}' for name in APP_FILES), *electron_files(root),
             *maintenance_files(root), *(f'app/native/{name}' for name in CACHE_FILES),
             *(f'app/native/own/{name}' for name in OWN_FILES), *tracked_trainerctl(root),
             *(f'tools/{name}' for name in TOOL_FILES), *(f'apps/datapack-sync/{name}' for name in COMPANION)]
    if len({name.casefold() for name in names}) != len(names):
        raise ValueError('Archive paths must be unique on Windows')

    inputs = [(name, release_file(root, name)) for name in sorted(names)]
    with TemporaryDirectory(prefix='tweakloom-zip-', dir=plain(destination.parent)) as directory:
        staged = Path(directory) / ASSET_NAME
        with ZipFile(staged, 'x', compression=ZIP_DEFLATED, compresslevel=1) as archive:
            for name, path in inputs:
                archive.write(path, name)
        if staged.stat().st_size >= ASSET_LIMIT:
            raise ValueError('Windows release asset exceeds the GitHub Releases limit')
        with ZipFile(staged) as archive:
            if archive.namelist() != [name for name, _ in inputs] or archive.testzip() is not None:
                raise ValueError('Archive verification failed')
        os.link(staged, destination)
    print(f'Verified {destination.name} ({len(inputs)} files)')


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('destination', type=Path)
    args = parser.parse_args()
    package_windows(ROOT, args.destination)


if __name__ == '__main__':
    main()
