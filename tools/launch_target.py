"""Print the one program of a launch-only mod, checked, for the desktop to start.

One JSON line: {ok, name, program: {path, sha256, bytes}} or {ok: false, error}.
Read only: nothing is run here. The desktop starts the program beside the game
only on the owner's explicit Run, after the one-time warning (multi-mod E8).
Tweakloom cannot see or undo what such a program does; it is third-party,
unreviewed and never release-eligible.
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

MAX_PROGRAM_BYTES = 256 * 1024 * 1024
MOD_ID = re.compile(r'[a-z0-9]+(?:-[a-z0-9]+)*\Z')
TITLE = re.compile(r'[a-z0-9]+(?:-[a-z0-9]+)*\Z')


def _failure(code: str) -> dict:
    return {'ok': False, 'schemaVersion': 1, 'error': {'code': code}}


def _runnable(root: Path, title: str, mod_id: str) -> dict:
    from trainerctl.mod_store import runnable
    return runnable(root, title, mod_id)


def program(root: Path, title: str, mod_id: str, *, runnable=_runnable) -> dict:
    """The mod's program, its bytes hashed again against mod.json."""
    from trainerctl.mod_store import ModStoreError

    if (not isinstance(title, str) or len(title) > 128 or not TITLE.fullmatch(title)
            or not isinstance(mod_id, str) or len(mod_id) > 48 or not MOD_ID.fullmatch(mod_id)):
        return _failure('MOD_UNAVAILABLE')
    try:
        info = runnable(root, title, mod_id)
    except ModStoreError as error:
        return _failure(error.code if error.code in ('MOD_CHANGED', 'MOD_NOT_ACKNOWLEDGED') else 'MOD_UNAVAILABLE')
    if info.get('format') != 'launch-only':
        return _failure('MOD_FORMAT')
    entry = info['entry']
    if not isinstance(entry, str) or not entry.lower().endswith('.exe'):
        return _failure('MOD_FORMAT')
    path = Path(info['folder']) / entry
    digest, size = hashlib.sha256(), 0
    try:
        with path.open('rb') as stream:
            head = stream.read(2)
            digest.update(head)
            size = len(head)
            for chunk in iter(lambda: stream.read(1024 * 1024), b''):
                size += len(chunk)
                if size > MAX_PROGRAM_BYTES:
                    return _failure('MOD_UNAVAILABLE')
                digest.update(chunk)
    except OSError:
        return _failure('MOD_UNAVAILABLE')
    recorded = {row['path']: row['sha256'] for row in info['files']}
    if head != b'MZ' or recorded.get(entry) != digest.hexdigest():
        return _failure('MOD_CHANGED')
    try:
        relative = path.relative_to(Path(root).absolute()).as_posix()
    except ValueError:
        return _failure('MOD_UNAVAILABLE')
    return {'ok': True, 'schemaVersion': 1, 'name': info['name'],
            'program': {'path': relative, 'sha256': digest.hexdigest(), 'bytes': size}, 'releaseEligible': False}


def main() -> int:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('--title', required=True, help='Stable catalog title ID')
    parser.add_argument('--mod', required=True, help='The added launch-only trainer under Trainers/<title>/')
    parser.add_argument('--root', type=Path, default=ROOT, help='Project data root')
    args = parser.parse_args()
    result = program(args.root.absolute(), args.title, args.mod)
    sys.stdout.write(json.dumps(result, ensure_ascii=True, allow_nan=False, sort_keys=True,
                                separators=(',', ':')) + '\n')
    sys.stdout.flush()
    return 0 if result['ok'] else 2


if __name__ == '__main__':
    raise SystemExit(main())
