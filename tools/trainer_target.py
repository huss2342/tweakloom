"""Print a private, read-only target snapshot selected by canonical catalog IDs."""
from __future__ import annotations

import argparse
import json
from pathlib import Path
import sys


def _emit(value) -> None:
    sys.stdout.write(json.dumps(value, ensure_ascii=True, allow_nan=False, sort_keys=True,
                                separators=(',', ':')) + '\n')
    sys.stdout.flush()


def main() -> int:
    project = Path(__file__).resolve().parents[1]
    # Code root is bound to this tool, never caller data root or working folder.
    sys.path.insert(0, str(project / 'src'))
    from trainerctl.trainer_plan import build_added_plan, build_plan
    from trainerctl.trainer_target import discover_target

    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('--title', required=True, help='Stable catalog title ID')
    parser.add_argument('--variant', required=True, help='Selected source game ID')
    parser.add_argument('--root', type=Path, default=project, help='Project data root')
    parser.add_argument('--mod', help='A trainer package the owner added under Trainers/<title>/')
    parser.add_argument('--session', action='store_true',
                        help='Print {plan,target}; then, only on the fixed stdin line "recheck",'
                             ' rebuild both from scratch and print the fresh target')
    args = parser.parse_args()

    def snapshot():
        # Every snapshot is complete and fresh: canonical plan, then discovery.
        plan = (build_plan(args.root, args.title, args.variant) if args.mod is None
                else build_added_plan(args.root, args.title, args.variant, args.mod))
        return plan, (discover_target(plan) if plan['ok'] else plan)

    plan, result = snapshot()
    if not args.session:
        _emit(result)
        return 0 if result['ok'] else 2
    # One interpreter per trainer start: the native owner reads this line, runs
    # its own checks, then requests the pre-spawn revalidation. Nothing from the
    # first snapshot is reused by the recheck.
    _emit({'plan': plan, 'target': result})
    if not (plan['ok'] and result['ok']):
        return 2
    if sys.stdin.readline(16) != 'recheck\n':
        return 0
    _, latest = snapshot()
    _emit(latest)
    return 0 if latest['ok'] else 2


if __name__ == '__main__':
    raise SystemExit(main())
