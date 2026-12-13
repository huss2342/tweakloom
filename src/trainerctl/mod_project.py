"""Shared library projection and portable, metadata-only mod projects."""
from __future__ import annotations

import hashlib
import json
import os
import re
import sqlite3
import tempfile
from collections.abc import Iterable
from contextlib import closing
from dataclasses import dataclass
from pathlib import Path

from .catalog_publication import CatalogPublication, CatalogPublicationError
from .mirror_catalog import IMPLEMENTATION_MIRROR, RAW_CATALOG_PATH, MirrorError, format_hotkeys


@dataclass
class CatalogProjectRows:
    titles: list[sqlite3.Row]
    variants: dict[str, list[sqlite3.Row]]
    trainers: dict[str, list[sqlite3.Row]]
    controls: dict[str, list[list]]


def _group_by_title(rows: Iterable[sqlite3.Row]) -> dict[str, list[sqlite3.Row]]:
    grouped: dict[str, list[sqlite3.Row]] = {}
    for row in rows:
        grouped.setdefault(row['stable_id'], []).append(row)
    return grouped


def _control_key(kind: str, scope: str, identity: object) -> str:
    """Preference identity survives index rebuilds and trainer release changes."""
    scope = str(scope or 'unknown')
    if len(scope) > 80 or not all(c.isascii() and (c.isalnum() or c in '-_') for c in scope):
        scope = hashlib.sha256(scope.encode('utf-8')).hexdigest()[:24]
    encoded = json.dumps(identity, ensure_ascii=True, separators=(',', ':'))
    return f'{kind}:{scope}:{hashlib.sha256(encoded.encode("utf-8")).hexdigest()[:24]}'


def _shortcut_groups(raw: object) -> list[list[int]]:
    try:
        value = json.loads(raw) if isinstance(raw, str) and len(raw) <= 4096 else raw
    except (ValueError, TypeError):
        return []
    if not isinstance(value, list) or len(value) > 16:
        return []
    groups = [group if isinstance(group, list) else [group] for group in value]
    if any(not group or len(group) > 8 or any(type(code) is not int or not 0 <= code <= 255
                                             for code in group) for group in groups):
        return []
    return groups


def _variant_id(game_id: str | None, trainer_id: str) -> str:
    return game_id or f'trainer-{trainer_id}'


def _read_controls(connection: sqlite3.Connection, title_id: str | None) -> dict[str, list[list]]:
    """Each store trainer's listed controls as page rows:
    ``[name, category, kind, target, label, 0, metadata]`` (the sixth slot,
    once the retired owner-project flag, is always 0)."""
    controls: dict[str, list[list]] = {}
    reference_filter = '' if title_id is None else ' WHERE c.stable_id = ?'
    params = () if title_id is None else (title_id,)
    reference_rows = connection.execute(
        'SELECT c.stable_id, c.name, c.category, c.type, c.target, c.label, c.uuid, c.hotkeys,'
        ' c.source_trainer_id, t.source_game_id FROM cheats c'
        ' LEFT JOIN trainers t ON t.source_trainer_id=c.source_trainer_id'
        f'{reference_filter} ORDER BY c.stable_id, c.category, c.name', params)
    for stable_id, name, category, kind, target, label, uuid, hotkeys, tid, game_id in reference_rows:
        variant_id = _variant_id(game_id, tid)
        identity = uuid or [target, kind, category, name]
        groups = _shortcut_groups(hotkeys)
        defaults = list(dict.fromkeys(text for group in groups if (text := format_hotkeys([group]))))
        metadata = {'id': _control_key('ref', variant_id, identity), 'variantId': variant_id,
                    'trainerId': tid, 'hotkeys': groups, 'defaultShortcuts': defaults,
                    'runtime': 'unavailable'}
        controls.setdefault(stable_id, []).append([name, category, kind, target, label, 0, metadata])
    return controls


def read_catalog_project_rows(connection: sqlite3.Connection, *, title_id: str | None = None,
                              include_controls: bool = True, limit: int = -1) -> CatalogProjectRows:
    """Read the catalog rows used for game projects and the offline browser."""
    where = '' if title_id is None else ' WHERE stable_id = ?'
    params = () if title_id is None else (title_id,)
    titles = list(connection.execute(
        'SELECT stable_id, name, artwork_path, genre_ids, variant_count, trainer_count,'
        ' cheat_count, map_count, local_mod, gap, source_path'
        f' FROM titles{where} ORDER BY trainer_count DESC, cheat_count DESC, name LIMIT ?',
        (*params, limit)))
    variants = _group_by_title(connection.execute(
        'SELECT stable_id, platform, updated_utc, supported_count, cheat_count, source_game_id,'
        f' version_path, source_path FROM variants{where}'
        ' ORDER BY stable_id, COALESCE(rank, 999), platform', params))
    trainers = _group_by_title(connection.execute(
        'SELECT stable_id, source_trainer_id, loader, supported_count, cheat_count,'
        ' updated_utc, has_binaries, gap, source_game_id'
        f' FROM trainers{where} ORDER BY stable_id, updated_utc DESC', params))
    controls = _read_controls(connection, title_id) if include_controls else {}
    return CatalogProjectRows(titles, variants, trainers, controls)


_PATH_IN_TEXT = re.compile(
    r'\b(?:file:|[a-z]:[/\\])|\\\\|(?<!\w)(?://\S|/[^/\s]+/[^/\s]+)',
    re.IGNORECASE,
)


def _portable_text(value: str | None) -> str | None:
    # Display fields may contain pasted paths even though the export has no path fields.
    if value and (_PATH_IN_TEXT.search(value) or value.lstrip().startswith(('/', '\\'))):
        return None
    return value


def _portable_id(value: str | None) -> str | None:
    if value is not None and _portable_text(value) is None:
        raise MirrorError('catalog contains a path-like project ID')
    return value


def _project(title: sqlite3.Row, rows: CatalogProjectRows) -> dict:
    stable_id = title['stable_id']
    stores = {row['source_game_id']: row for row in rows.variants.get(stable_id, [])}
    trainer_rows = rows.trainers.get(stable_id, [])
    trainers: dict[str, list[dict]] = {}
    for row in trainer_rows:
        variant_id = _variant_id(row['source_game_id'], row['source_trainer_id'])
        trainers.setdefault(variant_id, []).append({
            'id': _portable_id(row['source_trainer_id']),
            'loader': _portable_text(row['loader']),
            'supported_version_claims': row['supported_count'],
            'source_availability': {
                'metadata_coverage': _portable_text(row['gap']),
                'binary_present_at_index_time': bool(row['has_binaries']),
            },
        })

    controls = []
    for name, category, kind, target, _, _, metadata in rows.controls.get(stable_id, []):
        controls.append({
            'id': metadata['id'],
            'name': _portable_text(name),
            'category': _portable_text(category),
            'type': _portable_text(kind),
            'target': _portable_text(target),
            'origin': IMPLEMENTATION_MIRROR,
            'variant_id': _portable_id(metadata['variantId']),
            'trainer_id': _portable_id(metadata['trainerId']),
            'hotkeys': metadata['hotkeys'],
            'default_shortcuts': [label for text in metadata['defaultShortcuts']
                                  if (label := _portable_text(text))],
        })

    variants = []
    variant_ids = dict.fromkeys((*stores, *trainers, *(control['variant_id'] for control in controls)))
    for variant_id in variant_ids:
        if variant_id is None:
            continue
        store = stores.get(variant_id)
        variant_trainers = trainers.get(variant_id, [])
        availability = 'not-indexed'
        if store is not None:
            availability = 'catalog-record' if store['source_path'] == RAW_CATALOG_PATH else 'local-record'
        variants.append({
            'id': _portable_id(variant_id),
            'platform': _portable_text(store['platform']) if store is not None else None,
            'supported_version_claims': store['supported_count'] if store is not None else None,
            'source_availability': {
                'game_metadata': availability,
                'trainer_metadata_indexed': bool(variant_trainers),
            },
            'trainers': variant_trainers,
        })

    return {
        'title': {'id': _portable_id(stable_id), 'name': _portable_text(title['name']) or stable_id},
        'source_availability': {
            'reference_trainer_metadata_indexed': bool(trainer_rows),
        },
        'variants': variants,
        'controls': controls,
    }


def export_mod_projects(index: Path, *, title_id: str | None = None) -> str:
    """Serialize one or all projects from a read-only snapshot of the generated index."""
    publication = CatalogPublication(index)
    try:
        with publication.read_index():
            if not index.is_file():
                raise FileNotFoundError(index)
            with closing(sqlite3.connect(f'{index.resolve().as_uri()}?mode=ro', uri=True)) as connection:
                connection.row_factory = sqlite3.Row
                connection.execute('BEGIN')
                publication.validate_index(connection, verify_digest=True)
                rows = read_catalog_project_rows(connection, title_id=title_id)
    except FileNotFoundError as exc:
        raise MirrorError(f'no generated catalog at {index}; run mirror-index build first') from exc
    except CatalogPublicationError as exc:
        raise MirrorError(str(exc)) from exc
    if title_id is not None and not rows.titles:
        raise MirrorError(f'no catalog title {title_id!r}')
    projects = [_project(title, rows) for title in sorted(rows.titles, key=lambda row: row['stable_id'])]
    document = {'schema_version': 1, 'projects': projects}
    if title_id is not None:
        return json.dumps(document, indent=2) + '\n'
    return json.dumps(document, separators=(',', ':')) + '\n'


def write_mod_project_export(path: Path, content: str) -> None:
    """Publish a complete UTF-8 file with a same-directory no-replace operation."""
    temporary = None
    try:
        with tempfile.NamedTemporaryFile(mode='w', encoding='utf-8', newline='\n', dir=path.parent,
                                         prefix='.mod-project-', suffix='.tmp', delete=False) as stream:
            temporary = Path(stream.name)
            stream.write(content)
        if os.name == 'nt':
            temporary.rename(path)  # Windows rename refuses an existing destination.
        else:
            os.link(temporary, path)
    except FileExistsError as exc:
        raise MirrorError(f'output already exists: {path}') from exc
    finally:
        if temporary is not None:
            temporary.unlink(missing_ok=True)
