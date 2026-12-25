"""The Tweakloom <-> Sync library contract: one explicit, versioned agreement.

Tweakloom publishes it, generated from this module, as ``library-contract.json``
at the checkout root (``python tools/library_contract.py --write``; a test fails
when the committed file differs). Sync reads it instead of hard-coding paths:

- ``library`` names the library root and every path each Sync writer may write
  (an allow-list: everything else under the checkout is off limits);
- ``protected`` names the user- and app-owned zones Sync must never write or
  delete, for clear refusals and tests;
- ``app_reads`` names what Tweakloom reads from the library and who produces it;
- ``leases`` describes the OS lease protocol; ``after_sync`` the one refresh
  entry Sync runs under its lease; ``runtimes`` the maintenance interpreters;
- ``network``: Tweakloom makes no network requests; downloads happen only
  through Sync (.sync).

Versioning: a **major** bump is anything Sync must actively understand (a moved
library root, a new lease mechanism, a changed entry protocol, a changed schema
of a file Sync writes); Sync refuses an unknown major before taking its lease.
A **minor** bump only adds (a new protected zone, a new read, an optional
field); an older Sync honors new zones because they are plain patterns.

Pattern syntax (``PATTERN_SYNTAX``): paths are ``/``-separated and relative to
the checkout root (``library`` patterns: to the library root). ``*`` is one path
segment, ``**`` is one or more segments, and ``{name}`` is a placeholder from
``PLACEHOLDERS``. Everything else is literal.
"""
from __future__ import annotations

import json
import re
from functools import lru_cache

from .library_layout import (COVER_INDEX, COVER_LEASE, COVER_LEASE_MAX_BYTES, COVERS_DIR, DATAPACK_DIR, DATAPACK_STATE, GAME_RECORD,
                             HARVEST_LOCK, LIBRARY_ROOT, MOD_CONSENT_DIR, RAW_CATALOG_PATH, REFRESH_RECEIPT,
                             SYNC_GUARD, SYNC_GUARD_MAX_BYTES, SYNC_LEASE_ENV, TITLE_IDENTITY_REGISTRY,
                             TRAINER_RECORD, TRAINERLIB_RUNTIME)

CONTRACT_NAME = 'tweakloom-library-sync'
VERSION = '1.7'  # 1.7: owner-side guard for peer downloads
# 1.6: optional companion-owned datapacks
# 1.5: run approvals are stored outside the trainer files
# 1.4: added trainers live in Trainers/ and the Labs store is retired
# 1.3: scrub stage writes _meta/scrub-ledger.json and its report
# 1.2: .workbench/cheat-engine.json is protected
# 1.1: leases state max_bytes (the cover lease marker may hold up to 4096)
CONTRACT_FILE = 'library-contract.json'
LAYOUT_VERSION = 1

PLACEHOLDERS = {
    'id': '[A-Za-z0-9_-]{1,128}',
    'tag': '(?:[0-9A-Fa-f]{10}|unknown)',
    'hex2': '[0-9a-f]{2}',
    'sha256': '[0-9a-f]{64}',
    'ext': '[a-z0-9]{1,8}',
}
PATTERN_SYNTAX = ("'/'-separated relative paths; '*' = one segment, '**' = one or more segments, "
                  "'{id}','{tag}','{hex2}','{sha256}','{ext}' = placeholders (see placeholders); all else literal")

# Library paths (relative to LIBRARY_ROOT) each Sync writer may create or replace.
# 'harvest' = .sync/tools/library_sync.py and its Node harvester; 'covers' = .sync/tools/fetch_covers.py.
SYNC_WRITES = (
    ('harvest', RAW_CATALOG_PATH),
    ('harvest', '_meta/images_index.json'),
    ('harvest', '_meta/map_images_index.json'),
    ('harvest', '_meta/maps_index.json'),
    ('harvest', '_meta/cheats_all.csv'),
    ('harvest', '_meta/cheats_selected.csv'),
    ('harvest', '_meta/master-state.sqlite'),
    ('harvest', '_meta/master-state.sqlite-wal'),
    ('harvest', '_meta/master-state.sqlite-shm'),
    ('harvest', '_meta/master-state.sqlite-journal'),
    ('harvest', '_meta/master-manifest.json'),
    ('harvest', '_meta/master-failures.json'),
    ('harvest', '_meta/master-interrupted.json'),
    ('harvest', '_meta/master-runs/*'),
    ('harvest', HARVEST_LOCK),
    ('harvest', '_meta/art-sync-latest.json'),
    ('harvest', SYNC_GUARD),
    ('harvest', '_meta/library-sync-completeness.json'),
    ('harvest', '_meta/library-sync-before.json'),
    ('harvest', '_meta/library-sync-audit.json'),
    ('harvest', '_meta/scrub-ledger.json'),
    ('harvest', '_meta/scrub-report.json'),
    ('harvest', 'games/{id}/{id}/' + GAME_RECORD),
    ('harvest', 'games/{id}/{id}/' + TRAINER_RECORD),
    ('harvest', 'games/{id}/{id}/blueprint.json'),
    ('harvest', 'games/{id}/{id}/images.json'),
    ('harvest', 'games/{id}/{id}/cheats.csv'),
    ('harvest', 'games/{id}/{id}/binaries/Trainer_{id}_{tag}.dll'),
    ('harvest', 'games/{id}/{id}/lua/Artifact_{id}_{tag}.wlc'),
    ('harvest', 'titles/{id}/images.json'),
    ('harvest', 'maps/{id}/{id}/metadata.json'),
    ('harvest', 'maps/{id}/{id}/content.json'),
    ('harvest', 'maps/{id}/{id}/categories.json'),
    ('harvest', 'maps/{id}/{id}/tile-manifest.json'),
    ('harvest', 'maps/{id}/{id}/images.json'),
    ('harvest', 'maps/{id}/{id}/pins.geojson'),
    ('harvest', 'maps/{id}/{id}/thumbnail.webp'),
    ('harvest', 'maps/{id}/{id}/assets/*'),
    ('harvest', 'maps/{id}/{id}/tiles/**'),
    ('harvest', '_assets/images/{hex2}/{sha256}.{ext}'),
    ('covers', f'{COVERS_DIR}/{COVER_INDEX}'),
    ('covers', f'{COVERS_DIR}/{COVER_LEASE}'),
    ('covers', COVERS_DIR + '/{id}/*'),
)
# Directories the harvest writer may create (empty) before its first files exist.
SYNC_DIRECTORIES = ('games', 'maps', 'titles', '_meta')

# Zones Sync must never write or delete (checkout-relative). The allow-list
# already excludes them; listing them names the owner in a refusal and lets
# tests prove that no store lies inside a Sync-writable path.
PROTECTED = (
    (f'{LIBRARY_ROOT}/_runtime/**', 'trainerlib runtime, imported by tools/import_trainer_runtime.py'),
    (f'{LIBRARY_ROOT}/_meta/os-blocked-artifacts.json', 'owner policy: artifacts Windows blocked (Sync reads it only)'),
    (f'{LIBRARY_ROOT}/{DATAPACK_DIR}/**', 'optional datapack companion; legacy Sync must leave it alone'),
    ('Trainers/**', 'trainers people add with + Add trainer'),
    ('.workbench/**', 'app state: settings, favorites, layouts, aliases, sessions, staging, generated catalog'),
    ('app/**', 'the prepared app runtime'),
    ('src/**', 'Tweakloom source'),
    ('tools/**', 'Tweakloom tools'),
    ('apps/**', 'Tweakloom app sources'),
    ('docs/**', 'Tweakloom documentation'),
    ('tests/**', 'Tweakloom tests'),
    ('Tweakloom.exe', 'the app launcher'),
    (CONTRACT_FILE, 'this contract'),
)

# Persistent user and app stores (checkout-relative), each inside a protected
# zone. A new store in the desktop app or trainerctl must be registered here;
# tests/test_library_contract.py fails for an unregistered file name.
USER_STORES = (
    ('.workbench/library-preferences.json', 'favorites, hidden controls and saved values (controls-store.cjs)'),
    ('.workbench/mod-layouts.json', 'control order and layouts (controls-store.cjs)'),
    ('.workbench/desktop-profile/appearance.json', 'theme and appearance (appearance.cjs)'),
    ('.workbench/desktop-profile/window-chrome.json', 'window size and pin state (window-chrome.cjs)'),
    ('.workbench/desktop-profile/art-accent.json', 'cached art accent colors (art-accent.cjs)'),
    ('.workbench/desktop-profile/game-aliases.json', 'alternative game names, plus game-aliases.damaged-*.json copies'),
    ('.workbench/desktop-profile/**', 'the Electron profile (cookies off, local storage)'),
    ('.workbench/linux-profile/**', 'portable Linux app profile'),
    ('.workbench/native-sessions/current.json', 'trainer session restore journal'),
    ('.workbench/native-sessions/start-timings.json', 'trainer start timings'),
    ('.workbench/cheat-engine.json', "where the owner's Cheat Engine is (mods-ipc.cjs)"),
    ('.workbench/block-peer-downloads', 'owner policy preventing peer downloads outside the VPN seeder'),
    (TITLE_IDENTITY_REGISTRY, 'stable title IDs that favorites and covers depend on'),
    ('.workbench/mirror.toml', 'machine-local library settings'),
    ('.workbench/state.sqlite3', 'port intent records'),
    (REFRESH_RECEIPT, 'refresh receipt (smart refresh)'),
    ('.workbench/mirror-catalog/**', 'generated catalog and pages (written only by Refresh Library)'),
    ('.workbench/authoring-staging/**', 'in-app authoring staging'),
    ('.workbench/mod-staging/**', '+ Add trainer staging'),
    (MOD_CONSENT_DIR + '/**', 'local trainer run approvals bound to exact bytes'),
    (f'{LIBRARY_ROOT}/{DATAPACK_STATE}', 'installed datapack sources and selected packages'),
    ('Trainers/*/game.json', 'user-created Linux game names and IDs'),
    ('Trainers/**', 'user-added trainers and the Linux game and mod workspace'),
)

# What Tweakloom reads from the library (library-relative) and who produces it:
# 'harvest' or 'covers' (Sync writers), 'app' (Tweakloom tools) or 'owner'.
APP_READS = (
    (RAW_CATALOG_PATH, 'harvest', 'catalog index (mirror_catalog)'),
    (DATAPACK_STATE, 'datapack', 'installed datapack package paths and game IDs'),
    (DATAPACK_DIR + '/objects/{sha256}/.receipt.json', 'datapack', 'installed datapack file hashes'),
    (DATAPACK_DIR + '/objects/{sha256}/map/**', 'datapack', 'verified datapack map files'),
    (DATAPACK_DIR + '/objects/{sha256}/trainer/**', 'datapack', 'verified trainer files used with explicit run approval'),
    ('_meta/scrub-ledger.json', 'harvest', 'scrub ledger: upstream<->scrubbed hashes, per authorisation'),
    ('_meta/maps_index.json', 'harvest', 'map list (mirror_catalog)'),
    ('_meta/images_index.json', 'harvest', 'artwork index (mirror_catalog)'),
    (HARVEST_LOCK, 'harvest', 'a harvest is writing: refresh refuses'),
    (SYNC_GUARD, 'harvest', 'the sync lease'),
    ('titles/{id}/images.json', 'harvest', 'title artwork'),
    ('games/{id}/{id}/' + GAME_RECORD, 'harvest', 'game identity; native trainer start needs it'),
    ('games/{id}/{id}/' + TRAINER_RECORD, 'harvest', 'trainer metadata and controls'),
    ('games/{id}/{id}/images.json', 'harvest', 'game artwork'),
    ('games/{id}/{id}/binaries/Trainer_{id}_{tag}.dll', 'harvest', 'trainer package for the trainerlib runtime'),
    ('maps/{id}/{id}/tile-manifest.json', 'harvest', 'map tiles'),
    ('maps/{id}/{id}/content.json', 'harvest', 'map content'),
    ('maps/{id}/{id}/categories.json', 'harvest', 'map categories'),
    ('maps/{id}/{id}/images.json', 'harvest', 'map pin images'),
    ('maps/{id}/{id}/thumbnail.webp', 'harvest', 'map thumbnail'),
    ('maps/{id}/{id}/assets/*', 'harvest', 'map pin and label images'),
    ('maps/{id}/{id}/tiles/**', 'harvest', 'map tiles'),
    ('_assets/images/{hex2}/{sha256}.{ext}', 'harvest', 'shared artwork'),
    (f'{COVERS_DIR}/{COVER_INDEX}', 'covers', 'saved Steam art'),
    (COVERS_DIR + '/{id}/*', 'covers', 'Steam covers, hero and logo'),
    (TRAINERLIB_RUNTIME + '/**', 'app', 'trainerlib runtime'),
    ('_meta/os-blocked-artifacts.json', 'owner', 'artifacts Windows blocked'),
    # Legacy files from the original harvest: optional, each read falls back to the catalog.
    ('titles/{id}/title.json', 'legacy', 'titles no longer in the catalog (optional)'),
    ('_meta/genres.json', 'legacy', 'genre names (optional)'),
)
PRODUCERS = ('harvest', 'covers', 'app', 'owner', 'legacy', 'datapack')

LEASES = {
    'library_sync': {
        'path': f'{LIBRARY_ROOT}/{SYNC_GUARD}', 'lock': 'os-byte-0', 'max_bytes': SYNC_GUARD_MAX_BYTES,
        'created_by': 'harvest', 'deleted': 'never', 'child_env': SYNC_LEASE_ENV,
        'held_by': 'Sync for its whole workflow; Refresh Library and a standalone cover fetch take it too',
    },
    'cover_fetch': {
        'path': f'{LIBRARY_ROOT}/{COVERS_DIR}/{COVER_LEASE}', 'lock': 'os-byte-0', 'max_bytes': COVER_LEASE_MAX_BYTES,
        'created_by': 'covers', 'deleted': 'never', 'harvest': 'probe only; refuse while held',
    },
    'harvest_writer': {
        'path': f'{LIBRARY_ROOT}/{HARVEST_LOCK}', 'lock': 'exclusive-create', 'created_by': 'harvest',
        'deleted': 'by its owner only (nonce checked)', 'refresh': 'refuses while present',
    },
}

AFTER_SYNC = {
    'python': 'app/maintenance/python/python.exe',
    'pythonpath': 'src',
    'lease_env': SYNC_LEASE_ENV,
    'refresh': {'tool': 'tools/refresh_library.py', 'args': ['--after-sync', '--json']},
    'library_page': {'tool': 'tools/refresh_library.py', 'args': ['--after-sync', '--library-page', '--json']},
    'order': ['refresh', 'covers', 'library_page when covers changed'],
    'result': 'one JSON line on stdout: {"ok": true} or {"ok": false, "code": CODE}',
    'exit_codes': {'0': 'ok', '3': 'stopped (SYNC_LEASE_MISSING, SYNC_ACTIVE, NO_CATALOG, REFRESH_FAILED)',
                   '4': 'partial (REFRESH_PARTIAL)'},
}

RUNTIMES = {'python': 'app/maintenance/python/python.exe', 'node': 'app/maintenance/node.exe', 'pythonpath': 'src'}

NETWORK = 'Tweakloom makes no network requests; downloads happen only through Sync (.sync).'


def contract() -> dict:
    """The contract as published, in a stable order."""
    return {
        'contract': CONTRACT_NAME,
        'version': VERSION,
        'generated_by': 'trainerctl.library_contract',
        'network': NETWORK,
        'pattern_syntax': PATTERN_SYNTAX,
        'placeholders': dict(PLACEHOLDERS),
        'library': {
            'root': LIBRARY_ROOT,
            'layout_versions': [LAYOUT_VERSION],
            'sync_writes': [{'writer': writer, 'pattern': pattern} for writer, pattern in SYNC_WRITES],
            'sync_directories': list(SYNC_DIRECTORIES),
            'temporary_files': 'a writer may create *.part files beside an allowed destination and removes them',
            'change_marker': '_meta/library-sync-completeness.json',
            'deletes': f'Sync deletes only its own temporary files and its own {HARVEST_LOCK}',
        },
        'protected': [{'pattern': pattern, 'owner': owner} for pattern, owner in PROTECTED],
        'datapacks': {
            'root': f'{LIBRARY_ROOT}/{DATAPACK_DIR}',
            'writer': 'optional datapack companion',
            'writes': [f'{DATAPACK_DIR}/**', SYNC_GUARD],
            'lock': f'{LIBRARY_ROOT}/{SYNC_GUARD}',
            'deletes': 'Only receipt-owned unmodified package files after confirmed removal or replacement.',
        },
        'user_stores': [{'pattern': pattern, 'what': what} for pattern, what in USER_STORES],
        'app_reads': [{'pattern': pattern, 'producer': producer, 'what': what} for pattern, producer, what in APP_READS],
        'leases': LEASES,
        'after_sync': AFTER_SYNC,
        'runtimes': RUNTIMES,
    }


def render() -> str:
    """The committed file's exact text."""
    return json.dumps(contract(), indent=2, ensure_ascii=False) + '\n'


@lru_cache(maxsize=None)
def compile_pattern(pattern: str) -> re.Pattern:
    """A full-match regex for one contract pattern (see PATTERN_SYNTAX)."""
    parts = []
    for segment in pattern.split('/'):
        if segment == '**':
            parts.append('[^/]+(?:/[^/]+)*')
            continue
        if segment == '*':
            parts.append('[^/]+')
            continue
        out, position = [], 0
        for match in re.finditer(r'\{([a-z0-9]+)\}', segment):
            out.append(re.escape(segment[position:match.start()]))
            out.append(PLACEHOLDERS[match.group(1)])
            position = match.end()
        out.append(re.escape(segment[position:]))
        parts.append(''.join(out))
    return re.compile('/'.join(parts))


def matches(pattern: str, relative: str) -> bool:
    return compile_pattern(pattern).fullmatch(relative) is not None


def sync_may_write(writer: str, relative: str) -> bool:
    """Whether ``writer`` ('harvest' or 'covers') may write this library-relative path."""
    return any(owner == writer and matches(pattern, relative) for owner, pattern in SYNC_WRITES)
