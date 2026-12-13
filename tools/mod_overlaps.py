"""Print likely memory overlaps between one game's trainers, before anything runs.

One JSON line: {ok, schemaVersion, titleId, build, overlaps, unchecked}.
Advisory only and read only: nothing is executed, loaded or written. The
desktop shows the result next to the trainers; it never blocks a start.
"""
from __future__ import annotations

import argparse
from pathlib import Path
import re
import sys

TOOLS = Path(__file__).resolve().parent
ROOT = TOOLS.parent
# Code roots are bound to this tool, never caller data root or working folder.
sys.path.insert(0, str(ROOT / 'src'))
sys.path.insert(0, str(TOOLS))

from trainerctl import lua_describe  # noqa: E402
from trainerctl.mod_overlaps import dumps, report  # noqa: E402
from trainerctl.mod_store import ModStoreError, list_mods, runnable  # noqa: E402

TITLE = re.compile(r'[a-z0-9]+(?:-[a-z0-9]+)*\Z')
BUILD = re.compile(r'(?:[0-9]{1,10}|any)\Z')


def overlaps(root: Path, title: str, build: str | None = None) -> dict:
    if not TITLE.fullmatch(title) or len(title) > 128 or (build is not None and not BUILD.fullmatch(build)):
        return {'ok': False, 'schemaVersion': 1, 'error': {'code': 'INVALID_ID'}}
    mods, unchecked = [], []
    try:
        summaries = list_mods(root, title)['mods']
    except ModStoreError:
        summaries = []
    for summary in summaries:
        try:
            # Nothing runs here, so the owner's run consent is not needed; the
            # files must still be exactly the ones recorded.
            info = runnable(root, title, summary['id'], require_acknowledged=False)
            mods.append((info['id'], info['format'], Path(info['folder']), info['entry']))
        except ModStoreError as error:
            unchecked.append({'modId': summary['id'], 'reason': 'changed' if error.code == 'MOD_CHANGED' else 'unreadable'})
    # Code-first Lua trainers are described by the shipped host, with no game.
    host = lua_describe.run_host(Path(root))
    result = report(root, title, build=build, mods=mods,
                    describe=lambda source: lua_describe.describe(source, run=host))
    result['unchecked'] = unchecked + result['unchecked']
    return result


def main() -> int:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('--title', required=True, help='Stable catalog title ID')
    parser.add_argument('--root', type=Path, default=ROOT, help='Project data root')
    parser.add_argument('--build', help='Compare only this game build (and pattern-only "any" locations)')
    args = parser.parse_args()
    result = overlaps(args.root, args.title, args.build)
    sys.stdout.write(dumps(result) + '\n')
    sys.stdout.flush()
    return 0 if result['ok'] else 2


if __name__ == '__main__':
    raise SystemExit(main())
