"""Print an added Lua trainer and a read-only target snapshot for one catalog title.

One JSON line: {plan, project, target}. ``plan`` is the store identity and
game-version source, ``project`` the local or managed trainer's controls, Lua
and locations (verified against its mod.json and the owner's consent),
``target`` the exact running instance. Nothing is executed
or written. The desktop's own-host preparation is the only caller; the
owner-local host re-validates everything before attaching.
"""
from __future__ import annotations

import argparse
import json
from pathlib import Path
import sys

TOOLS = Path(__file__).resolve().parent
ROOT = TOOLS.parent
# Code roots are bound to this tool, never caller data root or working folder.
sys.path.insert(0, str(ROOT / 'src'))
sys.path.insert(0, str(TOOLS))

from trainerctl import lua_describe  # noqa: E402
from trainerctl.own_project import OwnProjectError, added_project  # noqa: E402
from trainerctl.trainer_plan import build_own_plan  # noqa: E402
from trainerctl.trainer_target import discover_target  # noqa: E402


def _failure(code: str, problems: list[dict] | None = None) -> dict:
    error = {'code': code}
    if problems:
        # Code-first Lua: each problem with its line, for the owner to fix.
        error['problems'] = problems
    return {'ok': False, 'schemaVersion': 1, 'error': error}


def _describer(root: Path):
    """Code-first trainers are described by the shipped host, with no game."""
    run = lua_describe.run_host(Path(root))
    return lambda source: lua_describe.describe(source, run=run)


def _runnable(root: Path, title: str, mod_id: str) -> dict:
    # Imported here: the store verifies every file against mod.json and the
    # owner's one-time consent to run it.
    from trainerctl.mod_store import runnable
    return runnable(root, title, mod_id)


def mod_snapshot(root: Path, title: str, variant: str, mod_id: str, *, discover=discover_target,
                 runnable=_runnable, describe=None) -> dict:
    """Plan, trainer and discovery for a local or managed Lua trainer;
    each later part runs only after the earlier succeeded."""
    from trainerctl.mod_store import restrict_trainer_correlations

    plan = build_own_plan(root, title, variant)
    if not plan['ok']:
        return {'plan': plan, 'project': plan, 'target': plan}
    try:
        info = runnable(root, title, mod_id)
        if info.get('format') != 'tweakloom-lua':
            raise OwnProjectError('MOD_FORMAT')
        if 'steam_app_ids' in info:
            plan['correlationIds'] = restrict_trainer_correlations(info, plan['correlationIds'])
        mod = added_project(Path(info['folder']), title, mod_id, info['name'], info['files'],
                            describe=describe or _describer(root))
    except OwnProjectError as error:
        mod = _failure(error.code, error.problems)
    except Exception as error:  # The store's own refusals keep their fixed codes.
        code = getattr(error, 'code', None)
        mod = _failure(code if isinstance(code, str) and code.startswith('MOD_') and len(code) <= 64
                       and code.replace('_', '').isalnum() and code.isupper() else 'SOURCE_UNAVAILABLE')
    return {'plan': plan, 'project': mod, 'target': discover(plan) if mod['ok'] else mod}


def build_only(root: Path, title: str, variant: str, *, discover=discover_target) -> dict:
    """The running game's build key: discovery only, so it works before any
    locations file exists."""
    plan = build_own_plan(root, title, variant)
    if not plan['ok']:
        return {'ok': False, 'code': plan['error']['code']}
    target = discover(plan)
    if not target['ok']:
        return {'ok': False, 'code': target['error']['code']}
    return {'ok': True, 'build': str(target['gameVersion'])}


def main() -> int:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('--title', required=True, help='Stable catalog title ID')
    parser.add_argument('--variant', required=True, help='Selected source game ID')
    parser.add_argument('--root', type=Path, default=ROOT, help='Project data root')
    parser.add_argument('--mod', help='The local or managed Lua trainer ID')
    parser.add_argument('--build-only', action='store_true',
                        help='Print only {ok, build} for the running game (read-only discovery)')
    args = parser.parse_args()
    if not args.build_only and args.mod is None:
        parser.error('--mod is required unless --build-only is given')
    if args.build_only:
        result = build_only(args.root, args.title, args.variant)
    else:
        result = mod_snapshot(args.root, args.title, args.variant, args.mod)
    sys.stdout.write(json.dumps(result, ensure_ascii=True, allow_nan=False, sort_keys=True,
                                separators=(',', ':')) + '\n')
    sys.stdout.flush()
    if args.build_only:
        return 0 if result['ok'] else 2
    return 0 if result['project']['ok'] and result['target']['ok'] else 2


if __name__ == '__main__':
    raise SystemExit(main())
