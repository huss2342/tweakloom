#!/usr/bin/env python3
"""Bundle installed Windows Python/Node for project-local refresh and sync.

Development-only: install tools/maintenance-requirements.txt first. No downloads,
installation, game files or credentials are involved. Python's relative _pth
isolates imports from the host registry, environment and site customization.
"""
from datetime import datetime, timezone
import argparse
import hashlib
import importlib.metadata
import importlib.util
import json
import marshal
import os
import runpy
from pathlib import Path, PureWindowsPath
import shutil
import stat
import subprocess
import sys
import tempfile
from uuid import uuid4
import zipfile


ROOT = Path(__file__).resolve().parents[1]
PEER_FILES = runpy.run_path(str(ROOT / 'apps/datapack-sync/peer_runtime.py'))['ARTIFACTS']
PACKAGES = {'cryptography': '50.0.2', 'cffi': '2.1.1',
            'pycparser': '3.11', 'pmtiles': '3.7.0'}
NODE_VERSION = 'v24.22.3'
# Published Windows x64 EXE and LICENSE from the matching verified Windows ZIP.
NODE_EXE_SHA256 = '86fc4785327db5f5c7558dc6156c543b433c313e813a222e088086222ab4afa6'
NODE_LICENSE_SHA256 = 'ed34dd8e3f0a78dbaf00d0444ce8e285b015b765379c2e17880455f70370f8e9'


def is_redirected(info):
    return stat.S_ISLNK(info.st_mode) or bool(getattr(info, 'st_file_attributes', 0) & 0x400)


def plain(path):
    path = Path(os.path.abspath(path))
    for ancestor in [*reversed(path.parents), path]:
        info = ancestor.lstat()
        if is_redirected(info):
            raise ValueError('Redirected maintenance input/output denied')
    return path


def inside(root, relative):
    relative = Path(relative)
    windows = PureWindowsPath(relative)
    if windows.anchor or '..' in windows.parts or any(':' in part for part in windows.parts):
        raise ValueError('Maintenance paths must stay inside their root')
    return root / relative


def mkdir_plain(directory):
    """Validate existing ancestors before creating any missing directory."""
    directory = Path(os.path.abspath(directory))
    missing = []
    ancestor = directory
    while True:
        try:
            ancestor.lstat()
            break
        except FileNotFoundError:
            missing.append(ancestor)
            ancestor = ancestor.parent
    plain(ancestor)
    if not ancestor.is_dir():
        raise ValueError('Maintenance parent must be an ordinary directory')
    for component in reversed(missing):
        component.mkdir()
        plain(component)
    return directory


def copy_plain(source, target):
    plain(source)
    if not stat.S_ISREG(source.lstat().st_mode):
        raise ValueError('Maintenance inputs must be ordinary files')
    mkdir_plain(target.parent)
    try:
        info = target.lstat()
    except FileNotFoundError:
        info = None
    if info is not None:
        plain(target)
        if not stat.S_ISREG(info.st_mode) or info.st_nlink != 1:
            raise ValueError('Maintenance output must be an ordinary single-link file')
    shutil.copy2(source, target)


def python_paths(version):
    return '\n'.join([f'python{version}.zip', 'DLLs', '.', 'site-packages', '../../../src', ''])


def sha256(path):
    with path.open('rb') as handle:
        return hashlib.file_digest(handle, 'sha256').hexdigest()


def publish(stage, target, archive):
    """Retain the old runtime at its live path if new publication fails."""
    plain(stage)
    plain(target.parent)
    backup = None
    try:
        target.lstat()
    except FileNotFoundError:
        pass
    else:
        plain(target)
        mkdir_plain(archive)
        backup = archive / f'previous-maintenance-{uuid4()}'
        target.rename(backup)
    try:
        stage.rename(target)
    except OSError:
        if backup is not None:
            try:
                backup.rename(target)
            except OSError as error:
                raise RuntimeError(f'Maintenance recovery preserved at {backup}') from error
        raise


def stdlib_bytecode(source, arcname, previous=None):
    """Return an unchecked hash-based pyc (PEP 552) for exactly these source bytes.

    zipimport cannot write a bytecode cache, so a source-only stdlib zip makes
    every maintenance/trainer tool spawn recompile its imports (~2 s measured
    on 2026-11-30). The archive is immutable once published, so bytecode built
    here from the same bytes never goes stale; the hash still binds it to them.
    Runs under the bundled interpreter's own version (build() requires 3.15).
    ``previous`` is this module's bytecode from the prior published bundle; it
    is reused only when its magic number and source hash match these bytes.
    """
    header = (importlib.util.MAGIC_NUMBER + (0b01).to_bytes(4, 'little')
              + importlib.util.source_hash(source))
    if previous is not None and len(previous) > len(header) and previous.startswith(header):
        return previous
    try:
        code = compile(source, arcname, 'exec', dont_inherit=True, optimize=0)
    except (SyntaxError, ValueError):
        return None  # zipimport falls back to the source entry.
    return header + marshal.dumps(code)


def previous_bytecode(app, home):
    """Bytecode entries of the currently published stdlib zip, or none.

    Compiling the stdlib adds ~4.5 s per build; unchanged modules reuse their
    previous bytes (stdlib_bytecode still checks magic and source hash). A
    patch release can change the compiler without a new magic number, so the
    previous receipt must name this exact interpreter build as well.
    """
    try:
        receipt = json.loads(plain(app / 'maintenance/runtime.json').read_text(encoding='utf-8'))
        if (not isinstance(receipt, dict) or receipt.get('python') != sys.version.split()[0]
                or receipt.get('python_exe_sha256') != sha256(plain(home / 'python.exe'))):
            return {}
        archive_path = plain(app / 'maintenance/python/python315.zip')
        with zipfile.ZipFile(archive_path) as archive:
            return {name: archive.read(name) for name in archive.namelist() if name.endswith('.pyc')}
    except (OSError, ValueError, UnicodeError, zipfile.BadZipFile):
        return {}


def add_stdlib_module(archive, source, arcname, previous=None):
    """Store a stdlib source and, beside it, bytecode compiled from those bytes."""
    data = source.read_bytes()
    info = zipfile.ZipInfo.from_file(source, arcname)
    info.compress_type = zipfile.ZIP_DEFLATED
    archive.writestr(info, data)
    bytecode = stdlib_bytecode(data, arcname, (previous or {}).get(arcname + 'c'))
    if bytecode is not None:
        compiled = zipfile.ZipInfo(arcname + 'c', info.date_time)
        compiled.compress_type = zipfile.ZIP_DEFLATED
        compiled.external_attr = info.external_attr
        archive.writestr(compiled, bytecode)


def select_app(project, app_dir):
    """Admit the live runtime or a guarded unpublished export in this project."""
    project = plain(project)
    app = plain(Path(os.path.abspath(app_dir)) if app_dir is not None else project / 'app')
    if app != project / 'app':
        exports = project / '.workbench/exports'
        if app.parent != exports:
            raise ValueError('Maintenance runtime must be the project app or an immediate exported runtime')
        plain(exports)
    if not app.is_dir():
        raise ValueError('Maintenance app target must be an ordinary directory')
    return app


def stage_peer(project, stage):
    cache = project / '.workbench/peer-build'
    if not cache.exists():
        print('HTTPS only. Run apps/datapack-sync/prepare_peer.py before building a release.')
        return
    for name, expected in PEER_FILES.items():
        target = stage / 'peer' / name
        copy_plain(cache / name, target)
        if sha256(target) != expected:
            raise ValueError('Peer runtime hash mismatch')


def build(project=ROOT, app_dir=None):
    if os.name != 'nt' or sys.version_info[:2] != (3, 15):
        raise ValueError('Prepare with Windows CPython 3.15 and pinned maintenance dependencies')
    project = plain(project)
    app = select_app(project, app_dir)
    node_path = shutil.which('node')
    if not node_path:
        raise ValueError(f'Prepare with Node {NODE_VERSION} on PATH')
    node = plain(node_path)
    node_info = node.lstat()
    if (not stat.S_ISREG(node_info.st_mode) or node_info.st_size > 250 * 1024 * 1024
            or sha256(node) != NODE_EXE_SHA256):
        raise ValueError(f'Prepare with official Windows x64 Node {NODE_VERSION}')
    home = plain(Path(sys.base_prefix))
    versions = {name: importlib.metadata.version(name) for name in PACKAGES}
    if versions != PACKAGES:
        raise ValueError('Install tools/maintenance-requirements.txt before preparing maintenance')
    license_file = ROOT / 'tools/maintenance-licenses/node-LICENSE.txt'
    if sha256(license_file) != NODE_LICENSE_SHA256:
        raise ValueError('Pinned Node license is missing or changed')
    stage_root = project / '.workbench/staging'
    mkdir_plain(stage_root)
    stage = Path(tempfile.mkdtemp(prefix='maintenance-', dir=stage_root))
    stage_peer(project, stage)
    python = stage / 'python'
    python.mkdir()
    for name in ['python.exe', 'python3.dll', 'python315.dll', 'LICENSE.txt']:
        copy_plain(home / name, python / name)
    for source in home.glob('vcruntime*.dll'):
        copy_plain(source, python / source.name)
    # CPython 3.15's official ABI compatibility shim is required by abi3t
    # extension wheels even in a GIL build. Keep it beside the embedded EXE.
    for source in (home / 'abi3t-compat').glob('*.dll'):
        copy_plain(source, python / source.name)
    for source in (home / 'DLLs').iterdir():
        if source.suffix.lower() in ('.pyd', '.dll') and not source.name.startswith('_tkinter'):
            copy_plain(source, python / 'DLLs' / source.name)
    excluded = {'site-packages', '__pycache__', 'test', 'tests', 'tkinter', 'idlelib', 'ensurepip'}
    reusable = previous_bytecode(app, home)
    with zipfile.ZipFile(python / 'python315.zip', 'w', zipfile.ZIP_DEFLATED) as archive:
        for directory, dirs, files in os.walk(home / 'Lib', followlinks=False):
            dirs[:] = sorted(name for name in dirs if name not in excluded)
            plain(directory)
            for name in sorted(files):
                source = Path(directory) / name
                if source.suffix.lower() == '.py':
                    plain(source)
                    add_stdlib_module(archive, source, source.relative_to(home / 'Lib').as_posix(), reusable)
    for name in PACKAGES:
        distribution = importlib.metadata.distribution(name)
        for relative in distribution.files or []:
            if '..' in relative.parts or '__pycache__' in relative.parts or relative.suffix == '.pyc':
                continue  # Wheel scripts outside site-packages are not runtime dependencies.
            copy_plain(distribution.locate_file(relative), inside(python / 'site-packages', relative))
    (python / 'python315._pth').write_text(python_paths('315'), encoding='utf-8')
    copy_plain(node, stage / 'node.exe')
    copy_plain(license_file, stage / 'node-LICENSE.txt')
    node_digest = sha256(stage / 'node.exe')
    if node_digest != NODE_EXE_SHA256 or sha256(stage / 'node-LICENSE.txt') != NODE_LICENSE_SHA256:
        raise ValueError('Pinned Node runtime or license changed during preparation')
    # Test before publication, with hostile environment imports deliberately ignored.
    env = {**os.environ, 'PYTHONPATH': str(stage / 'absent'), 'PATH': ''}
    subprocess.run([str(python / 'python.exe'), '-c',
                    'import sqlite3,ssl,cryptography,cffi,pmtiles; '
                    'from cryptography.hazmat.primitives.asymmetric.ed25519 import Ed25519PrivateKey; '
                    'Ed25519PrivateKey.generate(); print("maintenance imports verified")'],
                   env=env, check=True)
    receipt = {'schema_version': 1, 'prepared_utc': datetime.now(timezone.utc).isoformat(),
               'python': sys.version.split()[0], 'node': NODE_VERSION, 'packages': versions,
               'python_exe_sha256': sha256(python / 'python.exe'),
               'node_exe_sha256': node_digest,
               'external_runtime_required': False}
    (stage / 'runtime.json').write_text(json.dumps(receipt, indent=2), encoding='utf-8')
    target = app / 'maintenance'
    publish(stage, target, project / '.workbench/archive')
    print('Portable refresh/sync runtime ready: app/maintenance/.')
    return receipt


if __name__ == '__main__':
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('--project-root', type=Path, default=ROOT)
    parser.add_argument('--app-dir', type=Path, help='Prepare an unpublished project export before swapping the live app')
    args = parser.parse_args()
    build(args.project_root, args.app_dir)
