"""The Tweakloom <-> Sync library contract stays complete and current.

A new user store, a new library read or a changed lease that is not in
trainerctl.library_contract fails here, so a future feature cannot quietly
become something a sync overwrites.
"""
from __future__ import annotations

import ast
import json
from pathlib import Path
import re
import subprocess
import sys

import pytest

from trainerctl import library_contract as lc
from trainerctl import library_covers, mirror_catalog, title_identity, trainer_plan
from trainerctl import library_layout as layout

ROOT = Path(__file__).resolve().parents[1]
SAMPLES = {'id': '1', 'tag': '0123456789', 'hex2': 'ab', 'sha256': 'ab' * 32, 'ext': 'webp'}


def example(pattern: str) -> str:
    """One concrete path for a contract pattern."""
    path = pattern.replace('**', 'deep/file.bin').replace('*', 'file.bin')
    for name, value in SAMPLES.items():
        path = path.replace('{' + name + '}', value)
    assert lc.matches(pattern, path), (pattern, path)
    return path


def library_relative(path: str) -> str | None:
    prefix = lc.LIBRARY_ROOT + '/'
    return path[len(prefix):] if path.startswith(prefix) else None


def writable_by_sync(path: str) -> bool:
    inside = library_relative(path)
    return inside is not None and any(lc.sync_may_write(writer, inside) for writer in ('harvest', 'covers'))


def protected(path: str) -> bool:
    return any(lc.matches(pattern, path) for pattern, _ in lc.PROTECTED)


def test_committed_contract_is_current():
    committed = (ROOT / lc.CONTRACT_FILE).read_bytes().decode('utf-8').replace('\r\n', '\n')
    assert committed == lc.render(), 'run: python tools/library_contract.py --write'
    document = json.loads(committed)
    assert document['contract'] == lc.CONTRACT_NAME and re.fullmatch(r'\d+\.\d+', document['version'])
    assert document['network'] == 'Tweakloom makes no network requests; downloads happen only through Sync (.sync).'


def test_contract_tool_checks_and_prints():
    run = lambda *args: subprocess.run([sys.executable, str(ROOT / 'tools/library_contract.py'), *args],
                                       capture_output=True, text=True, timeout=120)
    assert run('--check').returncode == 0
    printed = run()
    assert printed.returncode == 0 and json.loads(printed.stdout) == lc.contract()


@pytest.mark.parametrize('writer,path,allowed', [
    ('harvest', '_meta/catalog_raw.json', True),
    ('harvest', 'games/12/345/game.json', True),
    ('harvest', 'games/12/345/binaries/Trainer_abc_0123456789.dll', True),
    ('harvest', 'games/12/345/binaries/Trainer_abc_unknown.dll', True),
    ('harvest', 'maps/1/2/tiles/3/4/5.webp', True),
    ('harvest', '_assets/images/ab/' + 'ab' * 32 + '.webp', True),
    ('harvest', 'covers/index.json', False),
    ('harvest', '_runtime/trainerlib/current.json', False),
    ('harvest', '_meta/os-blocked-artifacts.json', False),
    ('harvest', 'games/12/345/../../../Trainers/x.json', False),
    ('harvest', 'games/12/345/notes.txt', False),
    ('harvest', 'mods/my-mod/mod.json', False),
    ('covers', 'covers/index.json', True),
    ('covers', 'covers/lantern-drift/library_hero.jpg', True),
    ('covers', '_meta/catalog_raw.json', False),
    ('covers', 'covers/a/b/c.jpg', False),
])
def test_each_sync_writer_has_exactly_its_paths(writer, path, allowed):
    assert lc.sync_may_write(writer, path) is allowed


def test_no_user_store_or_protected_zone_is_writable_by_sync():
    for pattern, _ in (*lc.USER_STORES, *lc.PROTECTED):
        path = example(pattern)
        assert protected(path), f'{pattern} lies outside every protected zone'
        assert not writable_by_sync(path), f'{pattern} lies inside a Sync-writable path'
    for pattern, producer, _ in lc.APP_READS:
        assert producer in lc.PRODUCERS
        path = example(pattern)
        if producer in ('harvest', 'covers'):
            assert lc.sync_may_write(producer, path), f'Tweakloom reads {pattern}, but {producer} never writes it'
        else:
            assert not writable_by_sync(lc.LIBRARY_ROOT + '/' + path), f'{pattern} ({producer}) must not be Sync-writable'


# File names the desktop app opens that are reads, not stores it writes.
DESKTOP_READS = {
    'index.json': 'covers index (data/library/covers)',
    'manifest.json': 'trainerlib runtime and generated catalog manifests',
    'manifest.toml': "a Lua trainer's manifest",
    'controls.json': "a Lua trainer's controls",
    'receipt.json': 'prepared native helper receipts in app/',
    'package.json': 'app metadata',
    'current.json': 'trainerlib runtime pointer (data/library/_runtime); the session journal is registered',
    'mod.json': "an added trainer's record in Trainers/<title>/<mod>/ (tools/mod_store.py writes it); the desktop only "
                'opens it in a text editor, where a copy you made keeps its title',
}


def test_every_desktop_store_is_registered():
    names = set()
    for path in (ROOT / 'apps/workbench/desktop').glob('*.cjs'):
        names.update(re.findall(r"['\"`](?:[^'\"`]*/)?([A-Za-z0-9_.-]+\.(?:json|sqlite3?|toml))['\"`]",
                                path.read_text(encoding='utf-8')))
    registered = {pattern.rsplit('/', 1)[-1] for pattern, _ in lc.USER_STORES}
    unknown = sorted(name for name in names if name not in registered and name not in DESKTOP_READS)
    assert unknown == [], 'register new stores in trainerctl.library_contract.USER_STORES'


def test_no_tweakloom_store_is_placed_inside_the_library():
    # Anything Tweakloom code names under data/library is an app read or an app-owned zone.
    sources = [*(ROOT / 'src/trainerctl').rglob('*.py'), *(ROOT / 'tools').glob('*.py'),
               *(ROOT / 'apps/workbench/desktop').glob('*.cjs')]
    found = set()
    for path in sources:
        if '__pycache__' in path.parts:
            continue
        found.update(re.findall(r"['\"`]data/library/([A-Za-z0-9_./{}-]+)['\"`]", path.read_text(encoding='utf-8')))
    for inside in found:
        if inside.startswith('{'):
            continue  # a computed prefix (f-string), checked by the reader's own test below
        concrete = re.sub(r'\{[^}]*\}', '1', inside)
        reads = any(lc.matches(pattern, concrete) or lc.matches(pattern, concrete + '/x')
                    for pattern, _, _ in lc.APP_READS)
        assert reads or protected(f'{lc.LIBRARY_ROOT}/{concrete}'), f'data/library/{inside} is not in the contract'


def test_readers_use_the_layout_constants_the_contract_publishes():
    # One definition each (trainerctl.library_layout): readers import it, the contract publishes it.
    for module, names in ((library_covers, ('COVERS_DIR', 'COVER_INDEX', 'COVER_LEASE', 'COVER_LEASE_MAX_BYTES',
                                            'SYNC_GUARD', 'SYNC_GUARD_MAX_BYTES', 'RAW_CATALOG_PATH')),
                          (mirror_catalog, ('RAW_CATALOG_PATH',)),
                          (trainer_plan, ('LIBRARY_ROOT', 'GAME_RECORD', 'TRAINER_RECORD')),
                          (lc, ('LIBRARY_ROOT', 'SYNC_GUARD', 'COVER_LEASE', 'HARVEST_LOCK', 'REFRESH_RECEIPT'))):
        for name in names:
            assert getattr(module, name) is getattr(layout, name), f'{module.__name__}.{name}'
    assert title_identity.identity_path(Path('.')).as_posix() == layout.TITLE_IDENTITY_REGISTRY
    leases = lc.LEASES
    assert leases['library_sync']['path'] == f'{layout.LIBRARY_ROOT}/{layout.SYNC_GUARD}'
    assert leases['library_sync']['max_bytes'] == layout.SYNC_GUARD_MAX_BYTES
    assert leases['cover_fetch']['path'] == f'{layout.LIBRARY_ROOT}/{layout.COVERS_DIR}/{layout.COVER_LEASE}'
    assert leases['cover_fetch']['max_bytes'] == layout.COVER_LEASE_MAX_BYTES
    assert leases['harvest_writer']['path'] == f'{layout.LIBRARY_ROOT}/{layout.HARVEST_LOCK}'
    assert any(pattern == layout.RAW_CATALOG_PATH for pattern, _, _ in lc.APP_READS)
    assert {layout.TITLE_IDENTITY_REGISTRY, layout.REFRESH_RECEIPT} <= {pattern for pattern, _ in lc.USER_STORES}
    assert lc.AFTER_SYNC['lease_env'] == layout.SYNC_LEASE_ENV
    refresh = (ROOT / lc.AFTER_SYNC['refresh']['tool']).read_text(encoding='utf-8')
    assert "'--after-sync'" in refresh and "'--library-page'" in refresh and 'SYNC_LEASE_MISSING' in refresh
    for line in ('RECEIPT = REFRESH_RECEIPT', 'SYNC_PARENT_ENV = SYNC_LEASE_ENV', 'lock = source / HARVEST_LOCK'):
        assert line in refresh, line
    for path in ('app/maintenance/python/python.exe', 'app/maintenance/node.exe'):
        assert path in lc.RUNTIMES.values()


def test_library_layout_imports_nothing_and_no_reader_keeps_a_private_copy():
    # The catalog generator imports library_layout, so it stays constants-only (refresh fingerprint).
    # The fingerprint compares it by value only while it is a docstring plus literal NAME = value lines.
    tree = ast.parse((ROOT / 'src/trainerctl/library_layout.py').read_text(encoding='utf-8'))
    names = []
    for number, node in enumerate(tree.body):
        if number == 0 and isinstance(node, ast.Expr) and isinstance(node.value, ast.Constant):
            continue
        assert (isinstance(node, ast.Assign) and len(node.targets) == 1 and isinstance(node.targets[0], ast.Name)
                and isinstance(node.value, ast.Constant)), f'library_layout.py line {node.lineno}: literal NAME = value only'
        names.append(node.targets[0].id)
    assert len(names) == len(set(names)), 'each name once'
    values = (layout.SYNC_GUARD, layout.RAW_CATALOG_PATH, layout.REFRESH_RECEIPT, layout.HARVEST_LOCK,
              layout.COVER_LEASE, layout.SYNC_LEASE_ENV, 'title-identities')
    exempt = {'src/trainerctl/library_layout.py': 'the definitions',
              'tools/portable_smoke.py': 'standalone smoke of a staged app; imports no trainerctl',
              # Its function body stays literal so the refresh fingerprint can prove it unchanged;
              # the readers test pins identity_path to TITLE_IDENTITY_REGISTRY by value.
              'src/trainerctl/title_identity.py': 'identity_path kept literal (smart refresh)'}
    copies = []
    for path in [*(ROOT / 'src/trainerctl').rglob('*.py'), *(ROOT / 'tools').glob('*.py')]:
        relative = path.relative_to(ROOT).as_posix()
        if '__pycache__' in path.parts or relative in exempt:
            continue
        text = path.read_text(encoding='utf-8')
        copies += [f'{relative}: {value}' for value in values
                   if re.search(r'''['"]''' + re.escape(value) + r'''['"]''', text)]
    assert copies == [], 'import these names from trainerctl.library_layout'


def test_trainer_start_reads_the_game_record_sync_writes():
    source = (ROOT / 'src/trainerctl/trainer_plan.py').read_text(encoding='utf-8')
    assert 'GAME_RECORD' in source and layout.GAME_RECORD == 'game.json'
    assert lc.sync_may_write('harvest', f'games/1/2/{layout.GAME_RECORD}')
