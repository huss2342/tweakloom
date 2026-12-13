"""Import an explicitly selected local native runtime into a portable library.

Copies data only. This tool never loads a DLL or launches a reference executable.
Imported binaries stay outside source Git and publication packages.
"""
from __future__ import annotations

import argparse
from datetime import datetime, timezone
import hashlib
import json
import os
from pathlib import Path
import re
import stat
import struct
import sys
import tempfile

PROJECT = Path(__file__).resolve().parents[1]
if str(PROJECT / 'src') not in sys.path:
    sys.path.insert(0, str(PROJECT / 'src'))
from trainerctl.files import atomic_write_utf8, require_plain_path

BASE = Path('data/library/_runtime/trainerlib')
MAX_DLL = 128 * 1024 * 1024
CORES = ('tophat_service', 'TrainerLibPlugin', 'TrainerLib', 'CELib')
ARCHES = {'x64': (0x8664, 0x20b), 'x86': (0x14c, 0x10b)}


def ensure_directory(path: Path) -> None:
    missing = []
    current = path.absolute()
    while not current.exists():
        missing.append(current)
        if current.parent == current:
            raise ValueError('runtime directory has no existing root')
        current = current.parent
    require_plain_path(current)
    if not current.is_dir():
        raise ValueError('runtime parent is not a directory')
    for current in reversed(missing):
        require_plain_path(current.parent)
        current.mkdir()
        require_plain_path(current)


def ordinary(path: Path):
    require_plain_path(path)
    info = path.stat()
    if not stat.S_ISREG(info.st_mode) or info.st_nlink != 1:
        raise ValueError('native runtime input must be an ordinary single-link file')
    if not 256 <= info.st_size <= MAX_DLL:
        raise ValueError('native runtime DLL size is invalid')
    return info


def inspect_header(handle, architecture: str) -> None:
    header = handle.read(4096)
    if header[:2] != b'MZ' or len(header) < 64:
        raise ValueError('native runtime architecture requires a PE DLL')
    offset, = struct.unpack_from('<I', header, 0x3c)
    if offset > 1024 * 1024:
        raise ValueError('native runtime PE header is out of bounds')
    handle.seek(offset)
    pe = handle.read(26)
    machine, magic = ARCHES[architecture]
    if (len(pe) != 26 or pe[:4] != b'PE\0\0' or
            struct.unpack_from('<H', pe, 4)[0] != machine or
            struct.unpack_from('<H', pe, 24)[0] != magic or
            not struct.unpack_from('<H', pe, 22)[0] & 0x2000):
        raise ValueError('native runtime architecture does not match its filename')
    handle.seek(0)


def copy_dependency(source: Path, destination: Path, architecture: str) -> dict:
    before = ordinary(source)
    digest = hashlib.sha256()
    count = 0
    with source.open('rb') as reader:
        opened = os.fstat(reader.fileno())
        if (opened.st_dev, opened.st_ino) != (before.st_dev, before.st_ino):
            raise ValueError('native runtime source identity changed')
        inspect_header(reader, architecture)
        with destination.open('xb') as writer:
            while block := reader.read(1024 * 1024):
                count += len(block)
                if count > MAX_DLL:
                    raise ValueError('native runtime DLL exceeds bound')
                digest.update(block)
                writer.write(block)
            writer.flush()
            os.fsync(writer.fileno())
        after = os.fstat(reader.fileno())
    if (after.st_size, after.st_mtime_ns, count) != (before.st_size, before.st_mtime_ns, before.st_size):
        raise ValueError('native runtime source changed during import')
    ordinary(source)
    return {'name': source.name, 'architecture': architecture, 'bytes': count, 'sha256': digest.hexdigest()}


def verify_bundle(project: Path, bundle: str) -> dict:
    if not isinstance(bundle, str) or not re.fullmatch(r'[a-f0-9]{64}', bundle):
        raise ValueError('native runtime bundle identity is invalid')
    manifest_path = project / BASE / bundle / 'manifest.json'
    require_plain_path(manifest_path)
    metadata = manifest_path.stat()
    if not stat.S_ISREG(metadata.st_mode) or metadata.st_nlink != 1 or metadata.st_size > 64 * 1024:
        raise ValueError('native runtime manifest size is invalid')
    manifest = json.loads(manifest_path.read_text(encoding='utf-8'))
    rows = manifest.get('files')
    expected = {f'{stem}_{arch}.dll' for stem in CORES for arch in ARCHES}
    if (manifest.get('schema') != 1 or manifest.get('bundle') != bundle or
            not isinstance(rows, list) or len(rows) != len(expected)):
        raise ValueError('native runtime manifest is invalid')
    content = []
    for row in rows:
        if not isinstance(row, dict) or row.get('name') not in expected:
            raise ValueError('native runtime manifest contains an unexpected dependency')
        expected.remove(row['name'])
        relative = (BASE / bundle / row['name']).as_posix()
        if (row.get('path') != relative or row.get('architecture') not in ARCHES or
                not re.fullmatch(r'[a-f0-9]{64}', str(row.get('sha256')))):
            raise ValueError('native runtime dependency path/hash is invalid')
        filename = project / relative
        info = ordinary(filename)
        with filename.open('rb') as handle:
            inspect_header(handle, row['architecture'])
            digest = hashlib.file_digest(handle, 'sha256').hexdigest()
        if info.st_size != row.get('bytes') or digest != row['sha256']:
            raise ValueError('native runtime dependency integrity mismatch')
        content.append({key: row[key] for key in ('name', 'architecture', 'bytes', 'sha256')})
    fingerprint = hashlib.sha256(json.dumps(content, sort_keys=True, separators=(',', ':')).encode()).hexdigest()
    if expected or fingerprint != bundle:
        raise ValueError('native runtime manifest integrity mismatch')
    return {'schema': 1, 'bundle': bundle, 'manifest': manifest_path.relative_to(project).as_posix()}


def verify_runtime(project_root: Path) -> dict:
    project = Path(project_root).absolute()
    pointer = project / BASE / 'current.json'
    require_plain_path(pointer)
    if pointer.stat().st_size > 1024 or pointer.stat().st_nlink != 1:
        raise ValueError('native runtime pointer is invalid')
    document = json.loads(pointer.read_text(encoding='utf-8'))
    if set(document) != {'schema', 'bundle'} or document['schema'] != 1:
        raise ValueError('native runtime pointer schema is invalid')
    return verify_bundle(project, document['bundle'])


def import_runtime(project_root: Path, source_directory: Path) -> dict:
    project = Path(project_root).absolute()
    source = Path(source_directory).absolute()
    require_plain_path(project)
    require_plain_path(source)
    destination = project / BASE
    # Refuse a redirected destination before creating a staging directory.
    existing = destination
    while not existing.exists():
        existing = existing.parent
    require_plain_path(existing)
    staging_parent = project / '.workbench/staging/trainer-runtime'
    ensure_directory(staging_parent)
    staging = Path(tempfile.mkdtemp(prefix='import-', dir=staging_parent))
    rows = []
    for stem in CORES:
        for arch in ARCHES:
            name = f'{stem}_{arch}.dll'
            rows.append(copy_dependency(source / name, staging / name, arch))
    bundle = hashlib.sha256(json.dumps(rows, sort_keys=True, separators=(',', ':')).encode()).hexdigest()
    for row in rows:
        row['path'] = (BASE / bundle / row['name']).as_posix()
    manifest = {'schema': 1, 'kind': 'local-trainerlib-runtime', 'bundle': bundle,
                'imported_utc': datetime.now(timezone.utc).isoformat(), 'files': rows}
    atomic_write_utf8(staging / 'manifest.json', json.dumps(manifest, indent=2) + '\n')
    ensure_directory(destination)
    final = destination / bundle
    if not final.exists():
        os.rename(staging, final)
    result = verify_bundle(project, bundle)
    atomic_write_utf8(destination / 'current.json', json.dumps({'schema': 1, 'bundle': bundle}) + '\n')
    if staging.exists():
        # Only our known duplicate files are removed after successful admission.
        # Failed stages remain available for diagnosis; unknown entries prevent rmdir.
        assert staging.resolve().is_relative_to(staging_parent.resolve())
        for name in [row['name'] for row in rows] + ['manifest.json']:
            candidate = staging / name
            require_plain_path(candidate)
            candidate.unlink()
        staging.rmdir()
    return result


def main(argv=None) -> int:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('--source', type=Path, help='Explicit installed native trainerlib directory to import')
    parser.add_argument('--root', type=Path, default=PROJECT)
    parser.add_argument('--verify', action='store_true')
    args = parser.parse_args(argv)
    if not args.verify and args.source is None:
        parser.error('--source is required to import a local runtime')
    result = verify_runtime(args.root) if args.verify else import_runtime(args.root, args.source)
    print(json.dumps(result))
    return 0


if __name__ == '__main__':
    raise SystemExit(main())
