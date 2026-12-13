"""Read-only Steam metadata discovery, independent of Tweakloom's mod catalog.

Only fixed metadata files and immediate steamapps entries are read. Directory
checks never enumerate game contents. Missing, unsafe or damaged inputs are
ignored. Bounds can truncate unusually large libraries. Filesystem checks are
best effort against concurrent changes, not a sandbox against a hostile writer.
"""
from __future__ import annotations

from collections.abc import Iterable, Iterator
from itertools import islice
import os
from pathlib import Path
import re
import stat

_MAX_ROOTS = 32
_MAX_LIBRARIES = 64
_MAX_ENTRIES = 20000
_MAX_MANIFESTS = 4096
_MAX_FILE_BYTES = 1024 * 1024
_MAX_TOTAL_BYTES = 32 * 1024 * 1024
_MAX_TOKENS = 100000
_MAX_DEPTH = 32
_MANIFEST = re.compile(r'appmanifest_([0-9]{1,10})\.acf', re.IGNORECASE)
_REPARSE = getattr(stat, 'FILE_ATTRIBUTE_REPARSE_POINT', 0x400)


def _default_steam_roots() -> list[Path]:
    roots: list[Path] = []
    if os.name != 'nt':
        return roots
    import winreg

    # Fixed keys/values only: no registry enumeration or arbitrary env overrides.
    for hive in (winreg.HKEY_CURRENT_USER, winreg.HKEY_LOCAL_MACHINE):
        for view in (winreg.KEY_WOW64_32KEY, winreg.KEY_WOW64_64KEY):
            try:
                with winreg.OpenKey(hive, r'Software\Valve\Steam', 0,
                                    winreg.KEY_READ | view) as key:
                    for name in ('InstallPath', 'SteamPath'):
                        try:
                            value, kind = winreg.QueryValueEx(key, name)
                            if kind == winreg.REG_SZ and isinstance(value, str) and value:
                                roots.append(Path(value))
                        except OSError:
                            pass
            except OSError:
                pass
    program_files = os.environ.get('ProgramFiles(x86)')
    roots.append(Path(program_files or r'C:\Program Files (x86)') / 'Steam')
    return roots


def _plain_path(path: Path, *, directory: bool) -> bool:
    """Use lstat on every component so parent junctions cannot hide traversal."""
    try:
        if not path.is_absolute() or '..' in path.parts:
            return False
        if os.name == 'nt' and str(path).startswith(('\\\\', '//')):
            return False
        for part in (*reversed(path.parents), path):
            info = part.lstat()
            if stat.S_ISLNK(info.st_mode) or getattr(info, 'st_file_attributes', 0) & _REPARSE:
                return False
            if part != path and not stat.S_ISDIR(info.st_mode):
                return False
        return stat.S_ISDIR(info.st_mode) if directory else stat.S_ISREG(info.st_mode)
    except (OSError, ValueError):
        return False


def _tokens(source: str) -> Iterator[tuple[str, str]]:
    index = count = 0
    while index < len(source):
        char = source[index]
        if char.isspace():
            index += 1
            continue
        if source.startswith('//', index):
            end = source.find('\n', index)
            index = len(source) if end < 0 else end + 1
            continue
        count += 1
        if count > _MAX_TOKENS:
            raise ValueError('Too many KeyValues tokens')
        if char in '{}':
            yield char, char
            index += 1
        elif char == '"':
            index += 1
            value: list[str] = []
            while index < len(source) and source[index] != '"':
                char = source[index]
                if char == '\\' and index + 1 < len(source):
                    following = source[index + 1]
                    escapes = {'\\': '\\', '"': '"', 'n': '\n', 'r': '\r', 't': '\t'}
                    if following in escapes:
                        value.append(escapes[following])
                        index += 2
                        continue
                    # Preserve unknown escapes, including ordinary Windows paths.
                value.append(char)
                index += 1
            if index == len(source):
                raise ValueError('Unclosed KeyValues string')
            index += 1
            yield 'text', ''.join(value)
        else:
            start = index
            while index < len(source) and not source[index].isspace() and source[index] not in '{}"':
                index += 1
            yield 'text', source[start:index]


def _parse(source: str) -> dict:
    if '\x00' in source:
        raise ValueError('NUL in metadata')
    stack: list[dict] = [{}]
    pending: str | None = None
    for kind, value in _tokens(source):
        if kind == '{':
            if pending is None or len(stack) >= _MAX_DEPTH:
                raise ValueError('Invalid KeyValues nesting')
            child: dict = {}
            if pending in stack[-1]:
                raise ValueError('Duplicate KeyValues key')
            stack[-1][pending] = child
            stack.append(child)
            pending = None
        elif kind == '}':
            if pending is not None or len(stack) == 1:
                raise ValueError('Unexpected KeyValues closing brace')
            stack.pop()
        elif pending is None:
            pending = value.casefold()
        else:
            if pending in stack[-1]:
                raise ValueError('Duplicate KeyValues key')
            stack[-1][pending] = value
            pending = None
    if len(stack) != 1 or pending is not None:
        raise ValueError('Incomplete KeyValues document')
    return stack[0]


def _metadata(path: Path, budget: list[int]) -> dict:
    if budget[0] <= 0 or not _plain_path(path, directory=False):
        return {}
    try:
        flags = os.O_RDONLY | getattr(os, 'O_BINARY', 0) | getattr(os, 'O_NOFOLLOW', 0)
        with os.fdopen(os.open(path, flags), 'rb') as stream:
            info = os.fstat(stream.fileno())
            limit = min(_MAX_FILE_BYTES, budget[0])
            if not stat.S_ISREG(info.st_mode) or info.st_size > limit:
                return {}
            raw = stream.read(limit + 1)
        budget[0] -= len(raw)
        if len(raw) > limit:
            return {}
        return _parse(raw.decode('utf-8-sig'))
    except (OSError, ValueError, UnicodeError):
        return {}


_UNSAFE_COMPONENT_CHARACTER = re.compile(r'[\x00-\x1f/\\:<>"|?*]')
_RESERVED_COMPONENTS = frozenset({'CON', 'PRN', 'AUX', 'NUL', *(f'COM{i}' for i in range(10)),
                                  *(f'LPT{i}' for i in range(10))})


def _install_component(value: object) -> bool:
    # Hot path: trainer target discovery checks every entry of a game install.
    if not isinstance(value, str) or not value or len(value) > 255:
        return False
    # One portable directory component; reject Windows device names and ADS too.
    if value in ('.', '..') or value[-1] in ' .' or _UNSAFE_COMPONENT_CHARACTER.search(value):
        return False
    return value.split('.')[0].upper() not in _RESERVED_COMPONENTS


def discover_installed_games(*, steam_roots: Iterable[Path] | None = None) -> list[dict]:
    """Return unique installed Steam apps as app_id/name/store dictionaries.

    Explicit roots replace Windows defaults, including an empty iterable. First
    valid manifest wins duplicate app IDs; results sort by name then app ID.
    Installation means a plain common/installdir directory exists, not verified
    game content, ownership, compatibility or a runnable executable.
    """
    roots = _default_steam_roots() if steam_roots is None else steam_roots
    libraries: list[Path] = []
    seen: set[Path] = set()
    budget = [_MAX_TOTAL_BYTES]

    def add(path: Path) -> None:
        if len(libraries) < _MAX_LIBRARIES and path not in seen and _plain_path(path, directory=True):
            seen.add(path)
            libraries.append(path)

    for root in islice(roots, _MAX_ROOTS):
        add(Path(root))
    # Only direct library references from supplied/default roots; no recursive VDF crawl.
    for root in tuple(libraries):
        folders = _metadata(root / 'steamapps' / 'libraryfolders.vdf', budget).get('libraryfolders', {})
        if not isinstance(folders, dict):
            continue
        for key, entry in folders.items():
            if not key.isascii() or not key.isdecimal():
                continue
            value = entry.get('path') if isinstance(entry, dict) else entry
            if isinstance(value, str) and value:
                add(Path(value))

    games: dict[str, dict] = {}
    remaining_entries, remaining_manifests = _MAX_ENTRIES, _MAX_MANIFESTS
    for root in libraries:
        if remaining_entries <= 0 or remaining_manifests <= 0 or budget[0] <= 0:
            break
        apps = root / 'steamapps'
        if not _plain_path(apps, directory=True):
            continue
        try:
            with os.scandir(apps) as entries:
                paths = []
                for entry in islice(entries, remaining_entries):
                    remaining_entries -= 1
                    if _MANIFEST.fullmatch(entry.name):
                        paths.append(apps / entry.name)
                        if len(paths) >= remaining_manifests:
                            break
            for path in sorted(paths):
                if remaining_manifests <= 0:
                    break
                remaining_manifests -= 1
                state = _metadata(path, budget).get('appstate', {})
                if not isinstance(state, dict):
                    continue
                app_id, name, directory = state.get('appid'), state.get('name'), state.get('installdir')
                match = _MANIFEST.fullmatch(path.name)
                if (not isinstance(app_id, str) or not match or app_id != match[1]
                        or int(app_id) <= 0 or int(app_id) > 4294967295
                        or not isinstance(name, str) or not name.strip() or len(name) > 512
                        or any(ord(char) < 32 for char in name) or not _install_component(directory)):
                    continue
                if _plain_path(apps / 'common' / directory, directory=True):
                    canonical_id = str(int(app_id))
                    games.setdefault(canonical_id, {'app_id': canonical_id, 'name': name.strip(), 'store': 'Steam'})
        except (OSError, ValueError):
            continue
    return sorted(games.values(), key=lambda row: (row['name'].casefold(), row['app_id']))
