"""Print a Cheat Engine table's controls and a read-only target snapshot.

One JSON line: {plan, project, target}. ``plan`` is the selected store's
identity (no trainer, no supported list), ``project`` the local or managed table
with one control per labelled entry, ``target`` the exact
running instance. Read only: nothing is executed, loaded or written. The
table runs only later, in the owner's own Cheat Engine, after Cheat Engine
itself asks the owner (multi-mod C1).
"""
from __future__ import annotations

import argparse
import hashlib
import json
from pathlib import Path
import re
import sys

TOOLS = Path(__file__).resolve().parent
ROOT = TOOLS.parent
# Code roots are bound to this tool, never caller data root or working folder.
sys.path.insert(0, str(ROOT / 'src'))

from trainerctl.mod_overlaps import table_entries  # noqa: E402
from trainerctl.trainer_plan import build_own_plan  # noqa: E402
from trainerctl.trainer_target import discover_target  # noqa: E402

MAX_TABLE_BYTES = 8 * 1024 * 1024
MOD_ID = re.compile(r'[a-z0-9]+(?:-[a-z0-9]+)*\Z')


def _failure(code: str) -> dict:
    return {'ok': False, 'schemaVersion': 1, 'error': {'code': code}}


def _runnable(root: Path, title: str, mod_id: str) -> dict:
    from trainerctl.mod_store import runnable
    return runnable(root, title, mod_id)


def project(root: Path, title: str, mod_id: str, *, runnable=_runnable) -> dict:
    """The added table, checked against mod.json as it is read, and its controls."""
    from trainerctl.mod_store import ModStoreError, control_key

    if not isinstance(mod_id, str) or len(mod_id) > 48 or not MOD_ID.fullmatch(mod_id):
        return _failure('MOD_UNAVAILABLE')
    try:
        info = runnable(root, title, mod_id)
    except ModStoreError as error:
        return _failure(error.code if error.code in ('MOD_CHANGED', 'MOD_NOT_ACKNOWLEDGED', 'MOD_VARIANT')
                        else 'MOD_UNAVAILABLE')
    if info.get('format') != 'cheat-engine-table':
        return _failure('MOD_FORMAT')
    folder, entry = Path(info['folder']), info['entry']
    recorded = {row['path']: row['sha256'] for row in info['files']}
    table = folder / entry
    try:
        raw = table.read_bytes()
    except OSError:
        return _failure('MOD_UNAVAILABLE')
    digest = hashlib.sha256(raw).hexdigest()
    if len(raw) > MAX_TABLE_BYTES or recorded.get(entry) != digest:
        return _failure('MOD_CHANGED')
    try:
        rows = table_entries(table, raw)
    except (OSError, ValueError, SyntaxError):
        rows = None
    if rows is None:
        return _failure('MOD_TABLE_INVALID')
    controls, seen = [], set()
    for element, identity, name in rows:
        key = (element.findtext('ID') or '').strip()
        if not re.fullmatch(r'[0-9]{1,9}', key) or key in seen:
            continue  # Cheat Engine addresses entries by their numeric ID.
        seen.add(key)
        script = (element.findtext('VariableType') or '').strip().lower() == 'auto assembler script'
        controls.append({'id': control_key(title, mod_id, identity), 'key': key, 'name': name[:160] or key,
                         'type': 'toggle' if script else 'number', 'category': info['name']})
    if not controls:
        return _failure('MOD_CONTROLS_UNAVAILABLE')
    try:
        relative = table.relative_to(Path(root).absolute()).as_posix()
    except ValueError:
        return _failure('MOD_UNAVAILABLE')
    return {'ok': True, 'name': info['name'], 'table': {'path': relative, 'sha256': digest, 'bytes': len(raw)},
            'controls': controls[:128], 'releaseEligible': False}


def snapshot(root: Path, title: str, variant: str, mod_id: str, *, discover=discover_target,
             runnable=_runnable) -> dict:
    from trainerctl.mod_store import restrict_trainer_correlations

    plan = build_own_plan(root, title, variant)
    if not plan['ok']:
        return {'plan': plan, 'project': plan, 'target': plan}

    def table_for_variant(*args):
        info = runnable(*args)
        if 'steam_app_ids' in info:
            plan['correlationIds'] = restrict_trainer_correlations(info, plan['correlationIds'])
        return info

    mod = project(Path(root).absolute(), title, mod_id, runnable=table_for_variant)
    return {'plan': plan, 'project': mod, 'target': discover(plan) if mod['ok'] else mod}


def main() -> int:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('--title', required=True, help='Stable catalog title ID')
    parser.add_argument('--variant', required=True, help='Selected source game ID')
    parser.add_argument('--root', type=Path, default=ROOT, help='Project data root')
    parser.add_argument('--mod', required=True, help='The local or managed table ID')
    args = parser.parse_args()
    result = snapshot(args.root, args.title, args.variant, args.mod)
    sys.stdout.write(json.dumps(result, ensure_ascii=True, allow_nan=False, sort_keys=True,
                                separators=(',', ':')) + '\n')
    sys.stdout.flush()
    return 0 if result['project']['ok'] and result['target']['ok'] else 2


if __name__ == '__main__':
    raise SystemExit(main())
