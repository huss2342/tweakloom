#!/usr/bin/env python3
"""Report, and only on request remove, stale local output under .workbench/.

Dry run by default: prints every candidate with the reason it would be removed
or kept, and removes nothing. ``--apply`` removes exactly that plan, recomputed
while holding the desktop build lock, the workbench publication lock and the
catalog publication lock, and only when no Tweakloom process runs from this
checkout and no publication is pending.

Never removed: the selected desktop build (``current`` / ``latest.json``), any
build a kept publication can roll back to, the newest builds, kept outer
launcher restore points, map tile caches used by a current map page, and
anything changed recently. Links (junctions) are deleted themselves; what they
point to is never entered. Unknown names are reported and left untouched.
"""
from __future__ import annotations

import argparse
from dataclasses import dataclass, field
import json
import os
from pathlib import Path
import re
import sqlite3
import stat
import sys
import time

ROOT = Path(__file__).resolve().parents[1]
UUID = r'[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}'
BUILD_NAME = re.compile(UUID)
PUBLICATION_NAME = re.compile(f'publication-{UUID}')
OUTER_LAUNCHER_NAME = re.compile(f'previous-outer-launcher-{UUID}\\.exe')
SUPERSEDED_ARCHIVE = ('previous-runtime-', 'previous-launcher-', 'previous-maintenance-',
                      'failed-runtime-', 'failed-launcher-')
STAGING_SCRATCH = ('workbench-stage-', 'build-selection-', 'native-', 'maintenance-', 'Tweakloom-',
                   'outer-launcher-', 'outer-backup-')
NATIVE_CACHE_KEY = re.compile(r'[0-9a-f]{64}')
TILE_CACHE_NAME = re.compile(r'[0-9a-f]{24}')
TILE_REFERENCE = re.compile(r'"tileBase":"\.\./\.\./map-tiles/([0-9a-f]{24})/"')
ELECTRON_ZIP = re.compile(r'electron-v(\d+\.\d+\.\d+)-win32-x64\.zip')
REPARSE_POINT = 0x400
REFUSED = 2


class Refused(RuntimeError):
    """Apply is unsafe right now; nothing was removed."""


@dataclass
class Item:
    category: str
    path: Path
    action: str  # 'remove', 'keep' or 'untouched'
    reason: str
    size: int | None = None


@dataclass
class Options:
    keep_builds: int = 2
    keep_publications: int = 2
    keep_outer_launchers: int = 2
    keep_native_cache: int = 2
    min_age_hours: float = 24.0
    sizes: bool = True


@dataclass
class Plan:
    items: list[Item] = field(default_factory=list)

    def add(self, category, path, action, reason):
        self.items.append(Item(category, path, action, reason))

    @property
    def removals(self):
        return [item for item in self.items if item.action == 'remove']


def _lstat(path):
    try:
        return path.lstat()
    except FileNotFoundError:
        return None


def _is_link(info):
    return stat.S_ISLNK(info.st_mode) or bool(getattr(info, 'st_file_attributes', 0) & REPARSE_POINT)


def _children(directory):
    info = _lstat(directory)
    if info is None or _is_link(info) or not stat.S_ISDIR(info.st_mode):
        return []
    with os.scandir(directory) as listing:
        return sorted((Path(entry.path) for entry in listing), key=lambda path: path.name)


def _mtime(path):
    info = _lstat(path)
    return info.st_mtime if info is not None else 0.0


def _same(path):
    """Canonical identity for comparing a build with a link target."""
    return os.path.normcase(os.path.realpath(path))


def _json(path):
    info = _lstat(path)
    if info is None or _is_link(info) or not stat.S_ISREG(info.st_mode) or info.st_size > 1024 * 1024:
        return None
    try:
        return json.loads(path.read_text(encoding='utf-8-sig'))
    except (OSError, ValueError):
        return None


def _size(path):
    """Bytes under a path without following links (a link counts as zero)."""
    info = _lstat(path)
    if info is None or _is_link(info):
        return 0
    if not stat.S_ISDIR(info.st_mode):
        return info.st_size
    total = 0
    pending = [path]
    while pending:
        with os.scandir(pending.pop()) as listing:
            for entry in listing:
                entry_info = entry.stat(follow_symlinks=False)
                if _is_link(entry_info):
                    continue
                if stat.S_ISDIR(entry_info.st_mode):
                    pending.append(Path(entry.path))
                else:
                    total += entry_info.st_size
    return total


def _pinned_electron(root):
    try:
        package = json.loads((root / 'apps/workbench/package.json').read_text(encoding='utf-8'))
        return str(package['devDependencies']['electron'])
    except (OSError, ValueError, KeyError, TypeError):
        return None


def _plan_builds(plan, workbench, options):
    builds = workbench / 'workbench-build'
    archive = workbench / 'archive'
    protected = {}

    def protect(path, reason):
        protected.setdefault(_same(path), reason)

    if _lstat(builds / 'current') is not None:
        protect(builds / 'current', 'selected build (current)')
    latest = _json(builds / 'latest.json')
    if isinstance(latest, dict) and BUILD_NAME.fullmatch(str(latest.get('build_id', ''))):
        protect(builds / latest['build_id'], 'selected build (latest.json)')
    publications = sorted((path for path in _children(archive) if PUBLICATION_NAME.fullmatch(path.name)),
                          key=_mtime, reverse=True)
    for publication in publications[:options.keep_publications]:
        if _lstat(publication / 'previous-current') is not None:
            protect(publication / 'previous-current', f'rollback build of kept {publication.name}')
        previous = _json(publication / 'previous-latest')
        if isinstance(previous, dict) and BUILD_NAME.fullmatch(str(previous.get('build_id', ''))):
            protect(builds / previous['build_id'], f'rollback build of kept {publication.name}')
    candidates = []
    for path in _children(builds):
        info = _lstat(path)
        if not BUILD_NAME.fullmatch(path.name) or info is None:
            if path.name not in ('current', 'latest.json'):
                plan.add('builds', path, 'untouched', 'not a build folder')
            continue
        if _is_link(info) or not stat.S_ISDIR(info.st_mode):
            plan.add('builds', path, 'untouched', 'link or file where a build folder belongs')
            continue
        candidates.append(path)
    newest = set(sorted(candidates, key=lambda path: _mtime(path / 'build.json') or _mtime(path),
                        reverse=True)[:options.keep_builds])
    for path in candidates:
        reason = protected.get(_same(path))
        if reason:
            plan.add('builds', path, 'keep', reason)
        elif path in newest:
            plan.add('builds', path, 'keep', f'one of the newest {options.keep_builds} builds')
        else:
            plan.add('builds', path, 'remove', 'not selected and no kept publication rolls back to it')
    return protected, publications


def _plan_archive(plan, workbench, publications, options):
    kept = set(publications[:options.keep_publications])
    outer = sorted((path for path in _children(workbench / 'archive') if OUTER_LAUNCHER_NAME.fullmatch(path.name)),
                   key=_mtime, reverse=True)
    for path in _children(workbench / 'archive'):
        if path in kept:
            plan.add('archive', path, 'keep', f'one of the newest {options.keep_publications} publications (rollback record)')
        elif PUBLICATION_NAME.fullmatch(path.name):
            plan.add('archive', path, 'remove', 'older publication record')
        elif path in outer[:options.keep_outer_launchers]:
            plan.add('archive', path, 'keep', 'outer launcher restore point (publish:outer --restore)')
        elif OUTER_LAUNCHER_NAME.fullmatch(path.name):
            plan.add('archive', path, 'remove', 'older outer launcher restore point')
        elif path.name.startswith(SUPERSEDED_ARCHIVE):
            plan.add('archive', path, 'remove', 'superseded runtime/launcher backup')
        else:
            plan.add('archive', path, 'untouched', 'unknown kind')


def _plan_scratch(plan, workbench, root, options):
    for path in _children(workbench / 'exports'):
        if path.name.startswith('workbench-'):
            plan.add('exports', path, 'remove', 'unpublished portable export')
        else:
            plan.add('exports', path, 'untouched', 'unknown kind')
    for path in _children(workbench / 'staging'):
        if path.name.startswith(STAGING_SCRATCH):
            plan.add('staging', path, 'remove', 'build scratch')
        else:
            plan.add('staging', path, 'untouched', 'unknown kind')
    keys = sorted((path for path in _children(workbench / 'native-cache') if NATIVE_CACHE_KEY.fullmatch(path.name)),
                  key=_mtime, reverse=True)
    for path in _children(workbench / 'native-cache'):
        if path in keys[:options.keep_native_cache]:
            plan.add('native-cache', path, 'keep', f'one of the newest {options.keep_native_cache} verified native builds')
        elif path in keys or path.name.startswith(('.store-', '.stale-')):
            plan.add('native-cache', path, 'remove', 'older or refused native build cache')
        else:
            plan.add('native-cache', path, 'untouched', 'unknown kind')
    pinned = _pinned_electron(root)
    for path in _children(workbench / 'electron-cache'):
        files = _children(path)
        versions = [ELECTRON_ZIP.fullmatch(file.name) for file in files]
        if not files or not all(versions) or pinned is None:
            plan.add('electron-cache', path, 'untouched', 'unknown content')
        elif any(match.group(1) == pinned for match in versions):
            plan.add('electron-cache', path, 'keep', f'pinned Electron {pinned}')
        else:
            plan.add('electron-cache', path, 'remove', 'Electron download no longer pinned')


def _plan_catalog(plan, workbench):
    catalog = workbench / 'mirror-catalog'
    pages = catalog / 'maps' / 'source'
    used = set()
    for page in _children(pages):
        if page.suffix == '.html' and not _is_link(page.lstat()):
            with page.open('r', encoding='utf-8', errors='replace') as stream:
                used.update(TILE_REFERENCE.findall(stream.read()))
    refreshed = _mtime(catalog / 'browser.html')
    for path in _children(catalog / 'map-tiles'):
        if not TILE_CACHE_NAME.fullmatch(path.name):
            plan.add('map-tiles', path, 'untouched', 'not a tile cache folder')
        elif path.name in used:
            plan.add('map-tiles', path, 'keep', 'used by a current map page')
        elif not refreshed or _mtime(path) >= refreshed:
            plan.add('map-tiles', path, 'keep', 'newer than the last page refresh')
        else:
            plan.add('map-tiles', path, 'remove', 'no current map page uses it')
    published = _mtime(catalog / 'index.sqlite3')
    for path in _children(catalog):
        if path.name.startswith('.catalog-build-'):
            if published and _mtime(path) < published:
                plan.add('catalog-staging', path, 'remove', 'staging left by an interrupted catalog build')
            else:
                plan.add('catalog-staging', path, 'keep', 'not older than the published index')


def build_plan(root, options=Options(), now=None):
    root = Path(root).absolute()
    workbench = root / '.workbench'
    plan = Plan()
    protected, publications = _plan_builds(plan, workbench, options)
    _plan_archive(plan, workbench, publications, options)
    _plan_scratch(plan, workbench, root, options)
    _plan_catalog(plan, workbench)
    now = time.time() if now is None else now
    for item in plan.removals:
        if now - _mtime(item.path) < options.min_age_hours * 3600:
            item.action, item.reason = 'keep', f'changed within {options.min_age_hours:g} h'
        elif _same(item.path) in protected:  # Defence in depth: never a protected build.
            item.action, item.reason = 'keep', protected[_same(item.path)]
    if options.sizes:
        for item in plan.removals:
            item.size = _size(item.path)
    return plan


def remove_tree(path):
    """Delete a file, link or folder; a link is removed itself and never entered."""
    info = path.lstat()
    if _is_link(info):
        if stat.S_ISDIR(info.st_mode) or getattr(info, 'st_file_attributes', 0) & stat.FILE_ATTRIBUTE_DIRECTORY:
            os.rmdir(path)
        else:
            os.unlink(path)
        return
    if stat.S_ISDIR(info.st_mode):
        for child in _children(path):
            remove_tree(child)
        os.rmdir(path)
        return
    try:
        os.unlink(path)
    except PermissionError:
        os.chmod(path, stat.S_IWRITE)
        os.unlink(path)


def process_images():
    """Full image paths of processes this user can query (Windows)."""
    import ctypes
    from ctypes import wintypes

    kernel32 = ctypes.WinDLL('kernel32', use_last_error=True)
    kernel32.OpenProcess.restype = wintypes.HANDLE
    capacity = 4096
    while True:
        ids = (wintypes.DWORD * capacity)()
        needed = wintypes.DWORD()
        if not kernel32.K32EnumProcesses(ids, ctypes.sizeof(ids), ctypes.byref(needed)):
            raise OSError(ctypes.get_last_error(), 'process enumeration failed')
        if needed.value < ctypes.sizeof(ids):
            break
        capacity *= 2
    images = []
    for pid in ids[:needed.value // ctypes.sizeof(wintypes.DWORD)]:
        if pid == os.getpid():  # This tool may itself run from app/maintenance.
            continue
        handle = kernel32.OpenProcess(0x1000, False, pid)  # PROCESS_QUERY_LIMITED_INFORMATION
        if not handle:
            continue
        try:
            buffer = ctypes.create_unicode_buffer(32768)
            size = wintypes.DWORD(len(buffer))
            if kernel32.QueryFullProcessImageNameW(handle, 0, buffer, ctypes.byref(size)):
                images.append(buffer.value)
        finally:
            kernel32.CloseHandle(handle)
    return images


def _check_quiet(root, processes):
    workbench = root / '.workbench'
    for journal in (workbench / 'publication.pending.json', workbench / 'mirror-catalog/.catalog-publication.json'):
        if _lstat(journal) is not None:
            raise Refused(f'a publication is pending ({journal.name}); let Tweakloom recover it first')
    try:
        images = processes()
    except OSError as error:
        raise Refused(f'cannot list running processes ({error})') from error
    owned = [os.path.normcase(os.path.abspath(path)) + os.sep for path in (root / 'app', workbench)]
    launcher = os.path.normcase(os.path.abspath(root / 'Tweakloom.exe'))
    running = sorted({image for image in images if os.path.normcase(image) == launcher
                      or any(os.path.normcase(image).startswith(prefix) for prefix in owned)})
    if running:
        raise Refused('close Tweakloom and let any library sync finish first: ' + ', '.join(running))


class _BuildLock:
    """The desktop build's own lock: build.lock opened with no sharing."""

    def __init__(self, path):
        self.path = path
        self.handle = None

    def __enter__(self):
        import ctypes
        from ctypes import wintypes

        self.path.parent.mkdir(parents=True, exist_ok=True)
        kernel32 = ctypes.WinDLL('kernel32', use_last_error=True)
        kernel32.CreateFileW.restype = wintypes.HANDLE
        handle = kernel32.CreateFileW(str(self.path), 0xC0000000, 0, None, 4, 0x80, None)  # RW, no share, OPEN_ALWAYS
        if handle in (None, wintypes.HANDLE(-1).value):
            raise Refused('a desktop build is running (build.lock is held)')
        self.handle, self.kernel32 = handle, kernel32
        return self

    def __exit__(self, *_):
        self.kernel32.CloseHandle(self.handle)


class _PublicationLock:
    """The workbench publication lock: a SQLite write reservation, as publication.mjs takes it."""

    def __init__(self, path):
        self.path = path
        self.connection = None

    def __enter__(self):
        self.connection = sqlite3.connect(self.path, timeout=0, isolation_level=None)
        try:
            self.connection.execute('BEGIN IMMEDIATE')
        except sqlite3.OperationalError as error:
            self.connection.close()
            raise Refused('a workbench publication is running (publication lock is held)') from error
        return self

    def __exit__(self, *_):
        self.connection.close()


def _catalog_lock(root):
    sys.path.insert(0, str(ROOT / 'src'))
    from contextlib import nullcontext
    from trainerctl.catalog_publication import CatalogPublication, CatalogPublicationError

    catalog = root / '.workbench' / 'mirror-catalog'
    if _lstat(catalog) is None:
        return nullcontext()

    class Lock:
        def __enter__(self):
            self.context = CatalogPublication(catalog / 'index.sqlite3').locked()
            try:
                self.context.__enter__()
            except CatalogPublicationError as error:
                raise Refused(f'a library refresh is running ({error})') from error
            return self

        def __exit__(self, *details):
            return self.context.__exit__(*details)

    return Lock()


def apply_plan(root, options=Options(), *, processes=process_images, report=print):
    """Remove the plan under every lock; returns the plan that was applied."""
    if os.name != 'nt':
        raise Refused('--apply is supported on Windows only')
    root = Path(root).absolute()
    workbench = root / '.workbench'
    _check_quiet(root, processes)
    with _BuildLock(workbench / 'build-tools' / 'build.lock'), \
            _PublicationLock(workbench / 'publication-lock.sqlite'), _catalog_lock(root):
        _check_quiet(root, processes)
        plan = build_plan(root, options)
        allowed = {_same(workbench / name) for name in (
            'workbench-build', 'archive', 'exports', 'staging', 'native-cache', 'electron-cache',
            'mirror-catalog', 'mirror-catalog/map-tiles')}
        for item in plan.removals:
            if _same(item.path.parent) not in allowed or _lstat(item.path.parent) is None:
                raise Refused(f'unexpected location {item.path}')
        for item in plan.removals:
            remove_tree(item.path)
            report(f'removed {item.category}: {item.path.name}')
    return plan


def _human(size):
    if size is None:
        return ''
    for unit in ('B', 'KB', 'MB', 'GB'):
        if size < 1024 or unit == 'GB':
            return f'{size:.0f} {unit}' if unit == 'B' else f'{size:.1f} {unit}'
        size /= 1024


def render(plan, applied):
    lines = ['Removed:' if applied else 'Workbench retention plan (dry run; nothing removed). Use --apply to remove.']
    for category in dict.fromkeys(item.category for item in plan.items):
        items = [item for item in plan.items if item.category == category]
        removing = [item for item in items if item.action == 'remove']
        total = sum(item.size or 0 for item in removing)
        lines.append(f'\n{category}: remove {len(removing)}'
                     + (f' ({_human(total)})' if removing and removing[0].size is not None else '')
                     + f', keep {sum(item.action == "keep" for item in items)}'
                     + f', untouched {sum(item.action == "untouched" for item in items)}')
        for item in items:
            size = f'  {_human(item.size)}' if item.size is not None else ''
            lines.append(f'  {item.action:9} {item.path.name}{size}  - {item.reason}')
    removals = plan.removals
    total = sum(item.size or 0 for item in removals)
    lines.append(f'\nTotal: {"removed" if applied else "would remove"} {len(removals)} items'
                 + (f', {_human(total)}' if removals and removals[0].size is not None else ''))
    return '\n'.join(lines)


def main(argv=None, *, root=ROOT, processes=process_images):
    parser = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    parser.add_argument('--apply', action='store_true', help='remove the planned items (default: dry run)')
    parser.add_argument('--keep-builds', type=int, default=2)
    parser.add_argument('--keep-publications', type=int, default=2)
    parser.add_argument('--keep-outer-launchers', type=int, default=2)
    parser.add_argument('--keep-native-cache', type=int, default=2)
    parser.add_argument('--min-age-hours', type=float, default=24.0)
    parser.add_argument('--no-sizes', action='store_true', help='skip measuring folder sizes')
    parser.add_argument('--json', action='store_true')
    args = parser.parse_args(argv)
    counts = (args.keep_builds, args.keep_publications, args.keep_outer_launchers, args.keep_native_cache)
    if min(counts) < 1 or args.min_age_hours < 0:
        parser.error('keep counts must be at least 1 and --min-age-hours not negative')
    options = Options(*counts, min_age_hours=args.min_age_hours, sizes=not args.no_sizes)
    try:
        plan = (apply_plan(root, options, processes=processes, report=lambda line: None) if args.apply
                else build_plan(root, options))
    except Refused as refusal:
        print(f'Refused, nothing removed: {refusal}', file=sys.stderr)
        return REFUSED
    if args.json:
        print(json.dumps({'applied': args.apply, 'items': [
            {'category': item.category, 'path': str(item.path), 'action': item.action,
             'reason': item.reason, 'bytes': item.size} for item in plan.items]}, indent=1))
    else:
        print(render(plan, args.apply))
    return 0


if __name__ == '__main__':
    sys.exit(main())
