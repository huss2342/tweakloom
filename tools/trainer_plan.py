"""Print a read-only native trainer plan selected by catalog IDs."""
from __future__ import annotations

import argparse
import json
from pathlib import Path
import sys


def main() -> int:
    project = Path(__file__).resolve().parents[1]
    # The code root comes from this tool, never from the caller-selected data
    # root. Works with isolated/bundled Python and arbitrary working directories.
    sys.path.insert(0, str(project / 'src'))
    from trainerctl.trainer_plan import build_plan, build_game_launch_plan

    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('--title', required=True, help='Stable catalog title ID')
    parser.add_argument('--variant', required=True, help='Source game ID for the selected store')
    parser.add_argument('--root', type=Path, default=project, help='Project root (defaults beside this tool)')
    parser.add_argument('--game-launch', action='store_true', help='Resolve store launch identity without trainer requirements')
    args = parser.parse_args()
    result = (build_game_launch_plan if args.game_launch else build_plan)(args.root, args.title, args.variant)
    print(json.dumps(result, ensure_ascii=True, allow_nan=False, sort_keys=True, separators=(',', ':')))
    return 0 if result['ok'] else 2


if __name__ == '__main__':
    raise SystemExit(main())
