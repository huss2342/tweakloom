"""Fictional Steam metadata fixtures; never inspect real installations."""
from pathlib import Path
import os
import subprocess
import sys
from types import SimpleNamespace

import pytest

from trainerctl import installed_games as discovery


def quote(value: str) -> str:
    return '"' + value.replace('\\', '\\\\').replace('"', '\\"') + '"'


def library(path: Path) -> Path:
    (path / 'steamapps' / 'common').mkdir(parents=True)
    return path


def manifest(root: Path, app_id='123', name='Fictional Game', installdir='Game', installed=True):
    path = root / 'steamapps' / f'appmanifest_{app_id}.acf'
    path.write_text('"AppState" { "appid" ' + quote(app_id) + ' "name" ' + quote(name)
                    + ' "installdir" ' + quote(installdir) + ' }', encoding='utf-8')
    if installed:
        (root / 'steamapps' / 'common' / installdir).mkdir(exist_ok=True)
    return path


def test_multiple_libraries_escaped_strings_duplicates_and_public_payload(tmp_path):
    first = library(tmp_path / 'Steam With Spaces')
    second = library(tmp_path / 'Other Library')
    manifest(first, name='Space "Quest" \\ Beyond')
    manifest(second, app_id='456', name='Outside Mod Catalog')
    manifest(second, name='Duplicate')
    (first / 'steamapps' / 'libraryfolders.vdf').write_text(
        '// comment\n"libraryfolders" { "0" { "path" ' + quote(str(first))
        + ' } "1" { "path" ' + quote(str(second)) + ' "apps" { "456" "1" } } }',
        encoding='utf-8')
    rows = discovery.discover_installed_games(steam_roots=iter([first, first]))
    assert {row['app_id']: row for row in rows} == {
        '123': {'app_id': '123', 'name': 'Space "Quest" \\ Beyond', 'store': 'Steam'},
        '456': {'app_id': '456', 'name': 'Outside Mod Catalog', 'store': 'Steam'},
    }


def test_legacy_library_format(tmp_path):
    first, second = library(tmp_path / 'a'), library(tmp_path / 'b')
    manifest(second)
    (first / 'steamapps' / 'libraryfolders.vdf').write_text(
        '"LibraryFolders" { "1" ' + quote(str(second)) + ' }', encoding='utf-8')
    assert len(discovery.discover_installed_games(steam_roots=[first])) == 1


@pytest.mark.parametrize('damaged', ['"AppState" {', '"AppState" { "name" "unterminated',
                                       '"AppState" { "appid" }', '}', '\x00'])
def test_damaged_metadata_does_not_hide_other_manifests(tmp_path, damaged):
    root = library(tmp_path / 'Steam')
    manifest(root)
    (root / 'steamapps' / 'appmanifest_999.acf').write_text(damaged, encoding='utf-8')
    (root / 'steamapps' / 'libraryfolders.vdf').write_text(damaged, encoding='utf-8')
    assert len(discovery.discover_installed_games(steam_roots=[root])) == 1


@pytest.mark.parametrize('dirname', ['../escape', '..\\escape', '/absolute', 'C:\\outside',
                                       'a/b', 'a\\b', '.', '..', 'Game:stream', 'Game.'])
def test_hostile_install_directory_rejected(tmp_path, dirname):
    root = library(tmp_path / 'Steam')
    manifest(root, installdir=dirname, installed=False)
    (tmp_path / 'escape').mkdir()
    assert discovery.discover_installed_games(steam_roots=[root]) == []


def test_missing_roots_uninstalled_and_mismatched_app_ids(tmp_path):
    root = library(tmp_path / 'Steam')
    manifest(root, installed=False)
    path = manifest(root, app_id='456', installdir='Other Game')
    path.write_text(path.read_text().replace('"456"', '"789"'), encoding='utf-8')
    assert discovery.discover_installed_games(steam_roots=[tmp_path / 'absent', root]) == []
    assert discovery.discover_installed_games(steam_roots=[]) == []


def link_directory(link, target):
    if os.name == 'nt':
        subprocess.run(['cmd', '/c', 'mklink', '/J', str(link), str(target)], check=True,
                       capture_output=True)
    else:
        link.symlink_to(target, target_is_directory=True)


@pytest.mark.parametrize('part', ['root', 'ancestor', 'steamapps', 'common', 'game'])
def test_symlinks_and_windows_junctions_rejected(tmp_path, part):
    target = library(tmp_path / 'target')
    manifest(target)
    root = tmp_path / 'Steam'
    if part == 'root':
        link_directory(root, target)
    elif part == 'ancestor':
        link_directory(tmp_path / 'linked', tmp_path / 'target')
        root = tmp_path / 'linked' / 'nested'
        library(target / 'nested')
        manifest(target / 'nested')
    else:
        root = library(root)
        manifest(root, installed=False)
        if part == 'steamapps':
            (root / 'steamapps' / 'common').rmdir()
            (root / 'steamapps' / 'appmanifest_123.acf').unlink()
            (root / 'steamapps').rmdir()
            link_directory(root / 'steamapps', target / 'steamapps')
        elif part == 'common':
            (root / 'steamapps' / 'common').rmdir()
            link_directory(root / 'steamapps' / 'common', target / 'steamapps' / 'common')
        else:
            link_directory(root / 'steamapps' / 'common' / 'Game',
                           target / 'steamapps' / 'common' / 'Game')
    assert discovery.discover_installed_games(steam_roots=[root]) == []


def test_bounds_and_deeply_nested_metadata(tmp_path, monkeypatch):
    root = library(tmp_path / 'Steam')
    path = manifest(root)
    monkeypatch.setattr(discovery, '_MAX_FILE_BYTES', 64)
    assert discovery.discover_installed_games(steam_roots=[root]) == []
    monkeypatch.setattr(discovery, '_MAX_FILE_BYTES', 4096)
    path.write_text('"x" {' * 100 + '}' * 100, encoding='utf-8')
    assert discovery.discover_installed_games(steam_roots=[root]) == []


def test_explicit_roots_never_consult_defaults(tmp_path, monkeypatch):
    def forbidden():
        raise AssertionError('Default discovery must not run')
    monkeypatch.setattr(discovery, '_default_steam_roots', forbidden)
    assert discovery.discover_installed_games(steam_roots=[tmp_path / 'missing']) == []


def test_parser_preserves_unknown_backslashes_and_handles_comments_braces():
    assert discovery._parse(r'''// header
        "root" { bare "C:\Games\New Folder" "quoted" "say \"hi\" {ok} \\" }
    ''') == {'root': {'bare': r'C:\Games\New Folder', 'quoted': 'say "hi" {ok} \\'}}
    assert discovery._parse(r'"escaped" "line\nnext\ttab\rreturn"') == {
        'escaped': 'line\nnext\ttab\rreturn'}


@pytest.mark.parametrize('source', ['"a" "1" "A" "2"', '"a" { "x" "1" } garbage',
                                    '"a" { "b" "c" } }', '"a" { "b" { }'])
def test_ambiguous_or_incomplete_keyvalues_rejected(source):
    with pytest.raises(ValueError):
        discovery._parse(source)


def test_manifest_and_root_count_limits(tmp_path, monkeypatch):
    first = library(tmp_path / 'first')
    second = library(tmp_path / 'second')
    manifest(first)
    manifest(first, app_id='456')
    manifest(second, app_id='789')
    monkeypatch.setattr(discovery, '_MAX_ROOTS', 1)
    monkeypatch.setattr(discovery, '_MAX_MANIFESTS', 1)
    assert len(discovery.discover_installed_games(steam_roots=[first, second])) == 1
    monkeypatch.setattr(discovery, '_MAX_TOTAL_BYTES', 1)
    assert discovery.discover_installed_games(steam_roots=[first]) == []


@pytest.mark.parametrize('filename', ['appmanifest_123.acf', 'libraryfolders.vdf'])
def test_reparse_metadata_files_not_opened(tmp_path, monkeypatch, filename):
    root = library(tmp_path / 'Steam')
    manifest(root)
    target = root / 'steamapps' / filename
    target.write_text('"AppState" {}', encoding='utf-8')
    original_lstat = Path.lstat

    def lstat(path, *args, **kwargs):
        result = original_lstat(path, *args, **kwargs)
        if path == target:
            return SimpleNamespace(st_mode=result.st_mode, st_file_attributes=0x400)
        return result

    monkeypatch.setattr(Path, 'lstat', lstat)
    assert discovery._metadata(target, [4096]) == {}


def test_windows_defaults_read_only_fixed_registry_keys(tmp_path, monkeypatch):
    if os.name != 'nt':
        assert discovery._default_steam_roots() == []
        return
    root = library(tmp_path / 'Registered Steam')
    manifest(root)
    calls = []

    class Key:
        def __enter__(self):
            return self

        def __exit__(self, *args):
            return None

    def open_key(hive, name, reserved, access):
        calls.append((hive, name))
        return Key()

    registry = SimpleNamespace(HKEY_CURRENT_USER=1, HKEY_LOCAL_MACHINE=2,
        KEY_WOW64_32KEY=32, KEY_WOW64_64KEY=64, KEY_READ=128, REG_SZ=1,
        OpenKey=open_key, QueryValueEx=lambda key, name: (str(root), 1))
    monkeypatch.setitem(sys.modules, 'winreg', registry)
    monkeypatch.setenv('ProgramFiles(x86)', str(tmp_path / 'Program Files (x86)'))
    assert discovery.discover_installed_games() == [
        {'app_id': '123', 'name': 'Fictional Game', 'store': 'Steam'}]
    assert len(calls) == 4
    assert {name for _, name in calls} == {r'Software\Valve\Steam'}


def test_plain_file_instead_of_game_directory_rejected(tmp_path):
    root = library(tmp_path / 'Steam')
    manifest(root, installed=False)
    (root / 'steamapps' / 'common' / 'Game').write_text('not a directory')
    assert discovery.discover_installed_games(steam_roots=[root]) == []


def test_invalid_utf8_and_directory_instead_of_metadata_ignored(tmp_path):
    root = library(tmp_path / 'Steam')
    path = manifest(root)
    path.write_bytes(b'\xff\xfe\xff')
    (root / 'steamapps' / 'libraryfolders.vdf').mkdir()
    assert discovery.discover_installed_games(steam_roots=[root]) == []


def _reference_install_component(value):
    # Verbatim pre-2026-11-30 implementation; the regex form must agree exactly.
    if not isinstance(value, str) or not value or len(value) > 255:
        return False
    if value in ('.', '..') or value[-1] in ' .' or any(
        ord(char) < 32 or char in '/\:<>"|?*' for char in value
    ):
        return False
    base = value.split('.')[0].upper()
    return base not in {'CON', 'PRN', 'AUX', 'NUL', *(f'COM{i}' for i in range(10)),
                        *(f'LPT{i}' for i in range(10))}


def test_install_component_matches_reference_for_every_bmp_character_and_edge_case():
    import random
    samples = [None, 1, b'Game', '', '.', '..', ' ', 'a' * 255, 'a' * 256, 'Game.exe', 'Game.exe.', 'Game ',
               'con', 'CON', 'Con.txt', 'con .txt', 'COM1', 'com9.log', 'COM10', 'LPT0', 'lpt5.dat', 'NUL.',
               'AUX.tar.gz', 'aux_', 'conx', 'ﬃ', 'ß', 'ǅ', 'COM\u00b9', 'İ', 'nu\u0131', 'stream:ads', 'a\x7f',
               'a\x1f', '\ud800', 'tab\there', 'name\n', 'Ünïcödé Gämé', '漢字', '😀.exe']
    samples += [chr(point) for point in range(0x10000)]
    samples += [prefix + chr(point) + suffix for point in range(0, 0x800)
                for prefix, suffix in (('Game', '.exe'), ('', 'x'))]
    generator = random.Random(20261130)
    alphabet = 'abcCONPRNAUXLPT0123456789. :/\<>"|?*\x00\x1f\x7f' + 'ßİıﬃǅ😀漢'
    samples += [''.join(generator.choice(alphabet) for _ in range(generator.randint(1, 12))) for _ in range(20000)]
    mismatches = [value for value in samples
                  if discovery._install_component(value) != _reference_install_component(value)]
    assert mismatches == []
