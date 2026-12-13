"""Read-only Steam target snapshots for trusted canonical ``build_plan`` results.

The CLI accepts catalog IDs only. Absolute paths and PIDs returned here are for
native main, never renderer data. A snapshot is NOT sustained target custody:
the native owner must immediately revalidate image, birth identity and inputs
before startup, then retain its own handle. No memory, modules, windows, command
lines, process writes, launches, privilege changes or native game calls occur.
"""
from __future__ import annotations

from collections.abc import Callable, Iterable
from contextlib import contextmanager
import ctypes
from dataclasses import dataclass
import os
from pathlib import Path
import re
import stat
import struct
import time

from .installed_games import _default_steam_roots, _install_component, _parse

MAX_ROOTS = 32
MAX_LIBRARIES = 64
MAX_METADATA_BYTES = 1024 * 1024
MAX_TOTAL_METADATA_BYTES = 8 * 1024 * 1024
MAX_GAME_DIRECTORIES = 4096
MAX_GAME_ENTRIES = 200000
MAX_GAME_DEPTH = 12
MAX_GAME_EXECUTABLES = 256
MAX_PROCESSES = 16384
# Both inventory passes and final checks share this deadline. Measured ordinary
# Rain World metadata requires roughly 4.1-5.2 seconds; allow finite headroom
# within the caller's 20-second tool / 30-second startup deadlines.
MAX_DISCOVERY_SECONDS = 10.0
MAX_PE_HEADER_OFFSET = 1024 * 1024
MAX_PE_FILE_BYTES = 4 * 1024 * 1024 * 1024
PROCESS_ACCESS = 0x1000 | 0x100000  # QUERY_LIMITED_INFORMATION | SYNCHRONIZE only.
_MESSAGES = {
    'INVALID_PLAN': 'A successful canonical trainer plan is required.',
    'PLATFORM_UNSUPPORTED': 'Automatic target discovery currently supports Steam only.',
    'UNSAFE_PATH': 'A selected installation path is unsafe or contains linked files.',
    'STEAM_UNAVAILABLE': 'No ordinary Steam installation metadata root was found.',
    'STEAM_METADATA_INVALID': 'Selected Steam metadata is malformed, ambiguous or too large.',
    'DISCOVERY_INCOMPLETE': 'Installation discovery exceeded its bounded read budget.',
    'GAME_NOT_INSTALLED': 'The selected Steam app has no admitted installed directory.',
    'INSTALL_AMBIGUOUS': 'Multiple installations match this selected Steam variant.',
    'GAME_NOT_RUNNING': 'Start the selected installed game, then try again.',
    'PROCESS_AMBIGUOUS': 'Multiple game processes match; close extra instances and try again.',
    'PROCESS_ENUMERATION_INCOMPLETE': 'Process discovery could not establish a complete identity snapshot.',
    'GAME_EXECUTABLE_INVALID': 'The selected running executable has invalid or unreadable PE headers.',
    'PROCESS_ARCHITECTURE_UNSUPPORTED': 'The selected process executable architecture is unsupported.',
    'GAME_VERSION_UNAVAILABLE': 'The exact selected game version cannot be established.',
    'GAME_VERSION_UNSUPPORTED': 'This selected trainer does not support the exact installed game version.',
    'INPUT_CHANGED': 'A selected discovery input changed; retry discovery before startup.',
}


class TargetDiscoveryError(Exception):
    """Fixed public error code; messages never contain process paths or PIDs."""
    def __init__(self, code: str):
        self.code = code
        super().__init__(_MESSAGES[code])


def _fail(code):
    raise TargetDiscoveryError(code)


@dataclass(frozen=True)
class ProcessIdentity:
    process_id: int
    creation_time: str
    executable: str
    running: bool = True


def _bounded(values, limit, code):
    iterator = iter(values)
    try:
        for index, value in enumerate(iterator):
            if index >= limit:
                _fail(code)
            yield value
    finally:
        close = getattr(iterator, 'close', None)
        if close:
            close()


def _absolute(value) -> Path:
    if not isinstance(value, (str, Path)):
        _fail('UNSAFE_PATH')
    raw = str(value)
    if (not raw or len(raw) > 32767 or raw.startswith(('\\\\', '//'))
            or any(ord(c) < 32 for c in raw)):
        _fail('UNSAFE_PATH')
    pieces = re.split(r'[/\\]', raw)
    if any(p in ('.', '..') for p in pieces):
        _fail('UNSAFE_PATH')
    path = Path(raw)
    if not path.is_absolute():
        _fail('UNSAFE_PATH')
    if any(not _install_component(part) for part in path.parts[1:]):
        _fail('UNSAFE_PATH')
    return path


def _relative(value) -> Path:
    if not isinstance(value, str) or not value or len(value) > 1024:
        _fail('UNSAFE_PATH')
    parts = re.split(r'[/\\]', value)
    if any(not _install_component(p) for p in parts):
        _fail('UNSAFE_PATH')
    return Path(*parts)


def _signature(info):
    extra = getattr(info, 'st_birthtime_ns', info.st_ctime_ns) if os.name == 'nt' else info.st_ctime_ns
    return info.st_dev, info.st_ino, info.st_size, info.st_mtime_ns, extra


def _directory_signature(info):
    # Windows can report directory st_size as 0 or an allocation-sized value
    # across scandir without any identity, entry or timestamp change. Keep all
    # other guards; regular-file signatures deliberately still include size.
    device, inode, _size, modified, extra = _signature(info)
    return device, inode, modified, extra


class _Tracker:
    def __init__(self):
        self.deadline = time.monotonic() + MAX_DISCOVERY_SECONDS
        self.metadata_remaining = MAX_TOTAL_METADATA_BYTES
        self.paths = {}
        self.inventories = {}
        self.executable_inventories = {}
        # Directories whose complete ancestry was admitted during the current
        # pass. Each pass (discovery, then verify) starts empty, so every
        # recorded path is still re-lstat'ed at least once per pass.
        self.checked = set()

    def budget(self):
        if time.monotonic() > self.deadline:
            _fail('DISCOVERY_INCOMPLETE')

    def new_pass(self):
        self.checked = set()

    def plain(self, path, *, directory):
        self.budget()
        # lstat every ancestor before touching the final file, including
        # junctions. An admitted directory implies its whole ancestry was
        # admitted earlier in this pass, so stop at the first such ancestor;
        # the final path itself is always inspected. verify() repeats the
        # whole ancestry once in a fresh pass, so replacements still reject.
        pending = []
        for part in path.parents:
            if part in self.checked:
                break
            pending.append(part)
        for part in (*reversed(pending), path):
            info = part.lstat()
            is_directory = part is not path or directory
            if (stat.S_ISLNK(info.st_mode) or getattr(info, 'st_file_attributes', 0) & 0x400
                    or (is_directory and not stat.S_ISDIR(info.st_mode))
                    or (not is_directory and (not stat.S_ISREG(info.st_mode) or info.st_nlink != 1))):
                _fail('UNSAFE_PATH')
            signature = (info.st_dev, info.st_ino) if is_directory else _signature(info)
            prior = self.paths.get(part)
            if prior is not None and prior != (is_directory, signature):
                _fail('INPUT_CHANGED')
            self.paths[part] = is_directory, signature
            if is_directory:
                self.checked.add(part)
        return info

    def verify(self):
        # Recheck the actual admission set rather than relying on directory
        # bookkeeping alone (mtime can be cached or restored). Both passes use
        # the same finite limits, no-follow checks and total elapsed budget.
        self.new_pass()
        for root, admitted in tuple(self.executable_inventories.items()):
            if _game_executables(root, self, record_inventory=False) != admitted:
                _fail('INPUT_CHANGED')
        for path, (directory, _) in tuple(self.paths.items()):
            # Inventory directories receive the same full ancestry/identity
            # check, plus their timestamp check, in the following loop. Avoid
            # repeating that filesystem walk for large ordinary asset trees.
            if directory and path in self.inventories:
                continue
            try:
                self.plain(path, directory=directory)
            except OSError:
                _fail('INPUT_CHANGED')
        for path, signature in self.inventories.items():
            try:
                info = self.plain(path, directory=True)
            except OSError:
                _fail('INPUT_CHANGED')
            if _directory_signature(info) != signature:
                _fail('INPUT_CHANGED')
        self.budget()


@contextmanager
def _checked_file(path, tracker, unavailable):
    try:
        before = tracker.plain(path, directory=False)
        flags = os.O_RDONLY | getattr(os, 'O_BINARY', 0) | getattr(os, 'O_NOFOLLOW', 0)
        with os.fdopen(os.open(path, flags), 'rb') as stream:
            opened = os.fstat(stream.fileno())
            if (not stat.S_ISREG(opened.st_mode) or opened.st_nlink != 1
                    or _signature(before) != _signature(opened)):
                _fail('INPUT_CHANGED')
            yield stream, opened
            if _signature(opened) != _signature(os.fstat(stream.fileno())):
                _fail('INPUT_CHANGED')
        tracker.plain(path, directory=False)
    except OSError:
        _fail(unavailable)


def _metadata(path, tracker):
    try:
        tracker.plain(path, directory=False)
    except FileNotFoundError:
        return None
    except OSError:
        _fail('STEAM_METADATA_INVALID')
    with _checked_file(path, tracker, 'STEAM_METADATA_INVALID') as (stream, info):
        if info.st_size > MAX_METADATA_BYTES:
            _fail('STEAM_METADATA_INVALID')
        if info.st_size > tracker.metadata_remaining:
            _fail('DISCOVERY_INCOMPLETE')
        raw = stream.read(min(MAX_METADATA_BYTES, tracker.metadata_remaining) + 1)
        if len(raw) != info.st_size:
            _fail('INPUT_CHANGED')
        tracker.metadata_remaining -= len(raw)
    try:
        return _parse(raw.decode('utf-8-sig'))
    except (ValueError, UnicodeError, RecursionError):
        _fail('STEAM_METADATA_INVALID')


def _libraries(roots, tracker):
    libraries, seen = [], set()

    def add(value):
        path = _absolute(value)
        try:
            tracker.plain(path, directory=True)
        except FileNotFoundError:
            return
        except OSError:
            _fail('STEAM_METADATA_INVALID')
        if path not in seen:
            if len(libraries) >= MAX_LIBRARIES:
                _fail('DISCOVERY_INCOMPLETE')
            seen.add(path)
            libraries.append(path)

    for root in _bounded(roots, MAX_ROOTS, 'DISCOVERY_INCOMPLETE'):
        add(root)
    # Read libraryfolders only at initial roots, never recursively at references.
    for root in tuple(libraries):
        metadata = _metadata(root / 'steamapps/libraryfolders.vdf', tracker)
        if metadata is None:
            continue
        folders = metadata.get('libraryfolders')
        if not isinstance(folders, dict):
            _fail('STEAM_METADATA_INVALID')
        refs = set()
        for key, value in folders.items():
            if not key.isascii() or not key.isdecimal():
                continue
            path = _absolute(value.get('path') if isinstance(value, dict) else value)
            if path in refs:
                _fail('STEAM_METADATA_INVALID')
            refs.add(path)
            add(path)
    if not libraries:
        _fail('STEAM_UNAVAILABLE')
    return libraries


def _installation(app_ids, libraries, tracker):
    found = []
    for root in libraries:
        for app_id in app_ids:
            metadata = _metadata(root / 'steamapps' / f'appmanifest_{app_id}.acf', tracker)
            if metadata is None:
                continue
            state = metadata.get('appstate')
            if not isinstance(state, dict) or state.get('appid') != app_id:
                _fail('STEAM_METADATA_INVALID')
            directory = state.get('installdir')
            if not _install_component(directory):
                _fail('UNSAFE_PATH')
            game = root / 'steamapps/common' / directory
            try:
                tracker.plain(game, directory=True)
            except FileNotFoundError:
                continue
            except OSError:
                _fail('STEAM_METADATA_INVALID')
            found.append((app_id, game))
    if not found:
        _fail('GAME_NOT_INSTALLED')
    if len(found) != 1:
        _fail('INSTALL_AMBIGUOUS')
    return found[0]


def _helper(relative):
    name = relative.stem.casefold()
    helper_dirs = {'crashreporter', 'crashpad', 'helpers', 'services', '_commonredist', 'redist'}
    return ('crash' in name or name.startswith(('unins', 'installer'))
            or name.endswith(('helper', 'service', 'updater', 'launcher'))
            or name in {'setup', 'reporter', 'install'}
            or bool(helper_dirs.intersection(p.casefold() for p in relative.parts[:-1])))


def _valid_identity(record):
    return (isinstance(record, ProcessIdentity) and type(record.process_id) is int
            and 1 <= record.process_id <= 0xFFFFFFFF and type(record.running) is bool
            and isinstance(record.creation_time, str)
            and re.fullmatch(r'[1-9][0-9]{0,19}', record.creation_time) is not None
            and int(record.creation_time) <= 0xFFFFFFFFFFFFFFFF)


def _game_executables(install_root, tracker, *, record_inventory=True):
    """Admit executable paths using only this game's bounded directory metadata.

    Complete basename evidence allows Toolhelp to rule out unrelated protected
    names *before* querying handles. It is never proof that a same-name process
    has the admitted image path. No file contents are read by this inventory.
    """
    pending, executables = [(install_root, 0)], set()
    directories, entries = 1, 0
    try:
        while pending:
            directory, depth = pending.pop()
            before = tracker.plain(directory, directory=True)
            if directories > MAX_GAME_DIRECTORIES:
                _fail('DISCOVERY_INCOMPLETE')
            with os.scandir(directory) as children:
                for entry in children:
                    tracker.budget()
                    entries += 1
                    if entries > MAX_GAME_ENTRIES:
                        _fail('DISCOVERY_INCOMPLETE')
                    name = entry.name
                    if not _install_component(name):
                        _fail('UNSAFE_PATH')
                    info = entry.stat(follow_symlinks=False)
                    if stat.S_ISLNK(info.st_mode) or getattr(info, 'st_file_attributes', 0) & 0x400:
                        _fail('UNSAFE_PATH')
                    is_directory = stat.S_ISDIR(info.st_mode)
                    if not is_directory and not stat.S_ISREG(info.st_mode):
                        _fail('UNSAFE_PATH')
                    # Ordinary non-executable assets need no Path objects; the
                    # suffix rule below still decides for every .exe name.
                    if not is_directory and not name.casefold().endswith('.exe'):
                        continue
                    path = directory / name
                    relative = path.relative_to(install_root)
                    if is_directory:
                        if _helper(relative / '__candidate__.exe'):
                            continue
                        if depth + 1 > MAX_GAME_DEPTH:
                            _fail('DISCOVERY_INCOMPLETE')
                        directories += 1
                        if directories > MAX_GAME_DIRECTORIES:
                            _fail('DISCOVERY_INCOMPLETE')
                        pending.append((path, depth + 1))
                    elif path.suffix.casefold() == '.exe' and not _helper(relative):
                        tracker.plain(path, directory=False)
                        executables.add(path)
                        if len(executables) > MAX_GAME_EXECUTABLES:
                            _fail('DISCOVERY_INCOMPLETE')
            after = tracker.plain(directory, directory=True)
            if _directory_signature(before) != _directory_signature(after):
                _fail('INPUT_CHANGED')
            if record_inventory:
                tracker.inventories[directory] = _directory_signature(after)
    except FileNotFoundError:
        _fail('INPUT_CHANGED')
    except OSError:
        _fail('DISCOVERY_INCOMPLETE')
    tracker.budget()
    result = frozenset(executables)
    if record_inventory:
        tracker.executable_inventories[install_root] = result
    return result


def _process(provider, install_root, admitted_executables, tracker):
    candidates, seen = [], set()
    try:
        records = provider()
        for record in _bounded(records, MAX_PROCESSES, 'PROCESS_ENUMERATION_INCOMPLETE'):
            tracker.budget()
            if not _valid_identity(record) or record.process_id in seen:
                _fail('PROCESS_ENUMERATION_INCOMPLETE')
            seen.add(record.process_id)
            try:
                image = _absolute(record.executable)
            except TargetDiscoveryError:
                _fail('PROCESS_ENUMERATION_INCOMPLETE')
            if not record.running or image.suffix.casefold() != '.exe':
                continue
            try:
                relative = image.relative_to(install_root)
            except ValueError:
                continue
            if image in admitted_executables and not _helper(relative):
                candidates.append((record, image))
    except (OSError, ValueError, TypeError, RuntimeError):
        _fail('PROCESS_ENUMERATION_INCOMPLETE')
    tracker.budget()
    if not candidates:
        _fail('GAME_NOT_RUNNING')
    if len(candidates) != 1:
        _fail('PROCESS_AMBIGUOUS')
    return candidates[0]


def _pe(path, tracker, *, executable):
    code = 'GAME_EXECUTABLE_INVALID' if executable else 'GAME_VERSION_UNAVAILABLE'
    with _checked_file(path, tracker, code) as (stream, info):
        if info.st_size < 64 or info.st_size > MAX_PE_FILE_BYTES:
            _fail(code)
        dos = stream.read(64)
        if len(dos) != 64 or dos[:2] != b'MZ':
            _fail(code)
        offset = struct.unpack_from('<I', dos, 0x3C)[0]
        if not 64 <= offset <= MAX_PE_HEADER_OFFSET or offset + 24 > info.st_size:
            _fail(code)
        stream.seek(offset)
        coff = stream.read(24)
        if len(coff) != 24 or coff[:4] != b'PE\0\0':
            _fail(code)
        machine, sections, timestamp, _, _, optional_size, flags = struct.unpack_from('<HHIIIHH', coff, 4)
        if (not flags & 0x2 or not 1 <= sections <= 96 or optional_size < 2
                or offset + 24 + optional_size + sections * 40 > info.st_size
                or (executable and flags & 0x2000)):
            _fail(code)
        magic = stream.read(2)
        if len(magic) != 2:
            _fail(code)
        magic = struct.unpack('<H', magic)[0]
        if machine == 0x8664 and magic == 0x20B and optional_size >= 240:
            architecture = 'x64'
        elif machine == 0x14C and magic == 0x10B and optional_size >= 224:
            architecture = 'x86'
        else:
            _fail('PROCESS_ARCHITECTURE_UNSUPPORTED' if executable else code)
    return architecture, timestamp


def _plan(plan):
    if (not isinstance(plan, dict) or plan.get('ok') is not True
            or type(plan.get('schemaVersion')) is not int or plan['schemaVersion'] != 1
            or plan.get('loader') not in ('trainerlib', 'own')
            or not isinstance(plan.get('titleId'), str)
            or not re.fullmatch(r'[a-z0-9]+(?:-[a-z0-9]+)*', plan['titleId'], re.ASCII)
            or len(plan['titleId']) > 128
            or not isinstance(plan.get('variantId'), str)
            or not re.fullmatch(r'[1-9][0-9]{0,19}', plan['variantId'], re.ASCII)):
        _fail('INVALID_PLAN')
    if plan.get('platform') != 'steam':
        _fail('PLATFORM_UNSUPPORTED')
    ids = plan.get('correlationIds')
    if (not isinstance(ids, list) or not 1 <= len(ids) <= 32
            or any(not isinstance(i, str) or not re.fullmatch(r'steam:[1-9][0-9]{0,9}', i, re.ASCII)
                   or int(i[6:]) > 0xFFFFFFFF for i in ids) or len(ids) != len(set(ids))):
        _fail('INVALID_PLAN')
    version = plan.get('version')
    supported = version.get('supportedVersions') if isinstance(version, dict) else None
    # An owner's own mod has no supported list: its locations file is keyed by
    # the build observed here. A catalog trainerlib plan always carries its
    # list; a trainer package the owner added may name none (any build).
    added = (plan['loader'] == 'trainerlib' and isinstance(plan.get('modId'), str)
             and re.fullmatch(r'[a-z0-9]+(?:-[a-z0-9]+)*', plan['modId'], re.ASCII) is not None
             and len(plan['modId']) <= 48)
    if plan['loader'] == 'own' or (added and supported is None):
        if not isinstance(version, dict) or supported is not None:
            _fail('INVALID_PLAN')
    elif (not isinstance(supported, list) or len(supported) > 4096
            or any(type(v) is not int or not 0 <= v <= 0xFFFFFFFF for v in supported)
            or len(supported) != len(set(supported))):
        _fail('INVALID_PLAN')
    version_path = None if plan.get('versionPath') is None else _relative(plan['versionPath'])
    if version_path is not None and (version_path.suffix.casefold() not in {'.dll', '.exe'}
                                    or version.get('algorithm') != 'pe-coff-timestamp'):
        _fail('GAME_VERSION_UNAVAILABLE')
    return [i[6:] for i in ids], version_path, supported


def discover_target(plan: dict, *, steam_roots: Iterable[Path] | None = None,
                    process_provider: Callable[[], Iterable[ProcessIdentity]] | None = None) -> dict:
    """Discover one supported running target, or return a fixed-code error envelope.

    ``plan`` must come from canonical build_plan inside the trusted caller.
    Injection hooks are internal test seams, never CLI/renderer inputs. No file
    or process handles escape. Limits fail explicitly rather than truncate.
    """
    try:
        app_ids, version_path, supported = _plan(plan)
        tracker = _Tracker()
        roots = _default_steam_roots() if steam_roots is None else steam_roots
        libraries = _libraries(roots, tracker)
        app_id, install_root = _installation(app_ids, libraries, tracker)
        admitted_executables = _game_executables(install_root, tracker)
        names = frozenset(path.name.casefold() for path in admitted_executables)
        provider = process_provider if process_provider is not None else lambda: windows_processes(candidate_names=names)
        process, executable = _process(provider, install_root, admitted_executables, tracker)
        architecture, exe_timestamp = _pe(executable, tracker, executable=True)
        game_version = exe_timestamp if version_path is None else _pe(install_root / version_path, tracker, executable=False)[1]
        if game_version in (0, 0xFFFFFFFF):
            _fail('GAME_VERSION_UNAVAILABLE')
        if supported is not None and game_version not in supported:
            _fail('GAME_VERSION_UNSUPPORTED')
        tracker.verify()
        return {'ok': True, 'schemaVersion': 1, 'titleId': plan['titleId'], 'variantId': plan['variantId'],
                'platform': 'steam', 'appId': app_id, 'processId': process.process_id,
                'creationTime': process.creation_time, 'executable': str(executable),
                'installRoot': str(install_root), 'architecture': architecture, 'gameVersion': game_version,
                # None for an own plan: no list was checked, only observed.
                'supportedVersion': True if supported is not None else None,
                'identity': 'snapshot', 'requiresRevalidation': True}
    except TargetDiscoveryError as error:
        return {'ok': False, 'schemaVersion': 1, 'error': {'code': error.code, 'message': str(error)}}


class _ProcessEntry(ctypes.Structure):
    _fields_ = [('dwSize', ctypes.c_uint32), ('cntUsage', ctypes.c_uint32),
                ('th32ProcessID', ctypes.c_uint32), ('th32DefaultHeapID', ctypes.c_size_t),
                ('th32ModuleID', ctypes.c_uint32), ('cntThreads', ctypes.c_uint32),
                ('th32ParentProcessID', ctypes.c_uint32), ('pcPriClassBase', ctypes.c_int32),
                ('dwFlags', ctypes.c_uint32), ('szExeFile', ctypes.c_wchar * 260)]


class _FileTime(ctypes.Structure):
    _fields_ = [('low', ctypes.c_uint32), ('high', ctypes.c_uint32)]


class _Win32:
    def __init__(self):
        if os.name != 'nt':
            _fail('PROCESS_ENUMERATION_INCOMPLETE')
        dll = ctypes.WinDLL('kernel32', use_last_error=True)
        declarations = [
            ('snapshot', 'CreateToolhelp32Snapshot', [ctypes.c_uint32, ctypes.c_uint32], ctypes.c_void_p),
            ('first', 'Process32FirstW', [ctypes.c_void_p, ctypes.POINTER(_ProcessEntry)], ctypes.c_int32),
            ('next', 'Process32NextW', [ctypes.c_void_p, ctypes.POINTER(_ProcessEntry)], ctypes.c_int32),
            ('open', 'OpenProcess', [ctypes.c_uint32, ctypes.c_int32, ctypes.c_uint32], ctypes.c_void_p),
            ('image', 'QueryFullProcessImageNameW', [ctypes.c_void_p, ctypes.c_uint32, ctypes.c_wchar_p,
                                                  ctypes.POINTER(ctypes.c_uint32)], ctypes.c_int32),
            ('times', 'GetProcessTimes', [ctypes.c_void_p, *([ctypes.POINTER(_FileTime)] * 4)], ctypes.c_int32),
            ('wait', 'WaitForSingleObject', [ctypes.c_void_p, ctypes.c_uint32], ctypes.c_uint32),
            ('close', 'CloseHandle', [ctypes.c_void_p], ctypes.c_int32),
        ]
        for alias, name, args, result in declarations:
            function = getattr(dll, name)
            function.argtypes, function.restype = args, result
            setattr(self, alias, function)
        self.last_error = ctypes.get_last_error


def query_process_identity(process_id: int, *, _api=None) -> ProcessIdentity | None:
    """Query one process with read-only identity rights; close its handle always.

    None means gone/exited. An unreadable live identity is an explicit incomplete
    failure, not permission to assume the inaccessible PID is unrelated.
    """
    if type(process_id) is not int or not 1 <= process_id <= 0xFFFFFFFF:
        _fail('PROCESS_ENUMERATION_INCOMPLETE')
    api = _api if _api is not None else _Win32()
    handle = api.open(PROCESS_ACCESS, False, process_id)
    if not handle:
        if api.last_error() == 87:  # ERROR_INVALID_PARAMETER: process no longer exists.
            return None
        _fail('PROCESS_ENUMERATION_INCOMPLETE')
    try:
        status = api.wait(handle, 0)
        if status == 0:
            return None
        if status != 258:
            _fail('PROCESS_ENUMERATION_INCOMPLETE')
        buffer = ctypes.create_unicode_buffer(32768)
        size = ctypes.c_uint32(len(buffer))
        if not api.image(handle, 0, buffer, ctypes.byref(size)) or not 0 < size.value < len(buffer):
            _fail('PROCESS_ENUMERATION_INCOMPLETE')
        creation, exit_time, kernel, user = (_FileTime() for _ in range(4))
        if not api.times(handle, ctypes.byref(creation), ctypes.byref(exit_time), ctypes.byref(kernel), ctypes.byref(user)):
            _fail('PROCESS_ENUMERATION_INCOMPLETE')
        status = api.wait(handle, 0)
        if status == 0:
            return None
        if status != 258:
            _fail('PROCESS_ENUMERATION_INCOMPLETE')
        born = (creation.high << 32) | creation.low
        if not born or len(buffer.value) != size.value:
            _fail('PROCESS_ENUMERATION_INCOMPLETE')
        return ProcessIdentity(process_id, str(born), buffer.value)
    finally:
        if not api.close(handle):
            _fail('PROCESS_ENUMERATION_INCOMPLETE')


def windows_processes(*, candidate_names: frozenset[str] | None = None, _api=None) -> tuple[ProcessIdentity, ...]:
    """Fully enumerate Toolhelp, query identities only for admitted basenames.

    Production passes names from the complete selected-game metadata inventory.
    An unreadable matching name is incomplete, even if it belongs to a system
    process elsewhere. None retains the strict unfiltered internal diagnostic.
    """
    if candidate_names is not None:
        if (not isinstance(candidate_names, frozenset) or len(candidate_names) > MAX_GAME_EXECUTABLES
                or any(not _install_component(n) or not n.casefold().endswith('.exe') for n in candidate_names)):
            _fail('PROCESS_ENUMERATION_INCOMPLETE')
        candidate_names = frozenset(n.casefold() for n in candidate_names)
    api = _api if _api is not None else _Win32()
    deadline = time.monotonic() + MAX_DISCOVERY_SECONDS
    invalid = ctypes.c_void_p(-1).value
    snapshot = invalid
    for _ in range(3):
        snapshot = api.snapshot(0x2, 0)  # TH32CS_SNAPPROCESS; no modules or memory.
        if snapshot not in (None, 0, invalid):
            break
        if api.last_error() != 24:  # ERROR_BAD_LENGTH retry, bounded.
            _fail('PROCESS_ENUMERATION_INCOMPLETE')
    else:
        _fail('PROCESS_ENUMERATION_INCOMPLETE')
    records, seen = [], set()
    try:
        entry = _ProcessEntry()
        entry.dwSize = ctypes.sizeof(entry)
        success = api.first(snapshot, ctypes.byref(entry))
        while success:
            if len(seen) >= MAX_PROCESSES or time.monotonic() > deadline or entry.th32ProcessID in seen:
                _fail('PROCESS_ENUMERATION_INCOMPLETE')
            process_id = entry.th32ProcessID
            seen.add(process_id)
            name = entry.szExeFile
            if not _install_component(name):
                _fail('PROCESS_ENUMERATION_INCOMPLETE')
            # Toolhelp's kernel pseudo-processes have no .exe image. They cannot
            # match this slice's required running .exe under a Steam install.
            if (process_id not in (0, 4) and name.casefold().endswith('.exe')
                    and (candidate_names is None or name.casefold() in candidate_names)):
                record = query_process_identity(process_id, _api=api)
                if record is not None:
                    if Path(record.executable).name.casefold() != name.casefold():
                        _fail('PROCESS_ENUMERATION_INCOMPLETE')
                    records.append(record)
            success = api.next(snapshot, ctypes.byref(entry))
        if api.last_error() != 18 or time.monotonic() > deadline:  # ERROR_NO_MORE_FILES only.
            _fail('PROCESS_ENUMERATION_INCOMPLETE')
    finally:
        if not api.close(snapshot):
            _fail('PROCESS_ENUMERATION_INCOMPLETE')
    return tuple(records)
