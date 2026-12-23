#!/usr/bin/env python3
"""Manage trainers people add to a game."""
import argparse
import json
from pathlib import Path
import sys

ROOT = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(ROOT / 'src'))

from trainerctl import local_games, mod_store  # noqa: E402
from trainerctl.mod_store import ModStoreError  # noqa: E402

MAX_SOURCE_PATH = 1024


def _source(value: str) -> Path:
    # The desktop sends only absolute local paths it validated; check again here.
    if (not isinstance(value, str) or not 3 <= len(value) <= MAX_SOURCE_PATH or '\0' in value
            or value.startswith(('\\\\', '//')) or not Path(value).is_absolute()):
        raise ModStoreError('MOD_PATH_INVALID')
    return Path(value)


def run(argv: list[str] | None = None, root: Path = ROOT) -> dict:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('command', choices=('add-game', 'list', 'detect', 'add', 'setup', 'rename', 'remove', 'review',
                                            'acknowledge', 'export', 'copy'))
    parser.add_argument('--title')
    parser.add_argument('--path')
    parser.add_argument('--name')
    parser.add_argument('--expect')
    parser.add_argument('--mod')
    parser.add_argument('--entry')
    args = parser.parse_args(argv)
    needs = {'add-game': ('name',), 'list': (), 'detect': ('path',), 'add': ('path', 'name', 'expect'), 'setup': ('entry',),
             'rename': ('mod', 'name'), 'remove': ('mod',), 'review': ('mod',),
             'acknowledge': ('mod', 'expect'), 'export': ('mod', 'path'), 'copy': ('mod',)}[args.command]
    if args.command != 'add-game':
        needs += ('title',)
    extra = [key for key in ('path', 'name', 'expect', 'mod', 'entry')
             if getattr(args, key) is not None and key not in needs]
    if args.title is not None and 'title' not in needs:
        extra.append('title')
    if extra or any(getattr(args, key) is None for key in needs):
        parser.error('wrong options for ' + args.command)
    if args.command == 'add-game':
        try:
            name = local_games.normalized_name(args.name)
        except ValueError:
            raise ModStoreError('GAME_NAME_INVALID') from None
        return {'ok': True, 'id': local_games.add_game(root, name)}
    title = mod_store.check_title(args.title)
    if args.command in ('detect', 'add', 'setup', 'list', 'review', 'acknowledge', 'copy', 'export'):
        mod_store.configure(root)  # Code-first Lua: described by this copy's own host.
    if args.command == 'list':
        return {'ok': True, **mod_store.list_mods(root, title)}
    if args.command == 'detect':
        preview = mod_store.detect(_source(args.path))
        try:
            return {'ok': True, 'preview': mod_store.public_preview(title, preview)}
        finally:
            mod_store.release(preview)
    if args.command == 'export':
        return {'ok': True, **mod_store.export_mod(root, title, args.mod, _source(args.path))}
    if args.command == 'copy':
        return {'ok': True, 'mod': mod_store.copy_mod(root, title, args.mod)}
    if args.command == 'add':
        return {'ok': True, 'mod': mod_store.add(root, title, _source(args.path), args.name, args.expect)}
    if args.command == 'setup':
        return {'ok': True, 'mod': mod_store.setup(root, title, args.entry)}
    if args.command == 'review':
        return {'ok': True, 'review': mod_store.review(root, title, args.mod)}
    if args.command == 'acknowledge':
        return {'ok': True, 'mod': mod_store.acknowledge(root, title, args.mod, args.expect)}
    if args.command == 'rename':
        return {'ok': True, 'mod': mod_store.rename(root, title, args.mod, args.name)}
    return {'ok': True, **mod_store.remove(root, title, args.mod)}


def main(argv: list[str] | None = None, root: Path = ROOT) -> int:
    try:
        result = run(argv, root)
    except ModStoreError as error:
        result = {'ok': False, 'code': error.code}
        if error.problems:
            result['problems'] = error.problems
    except (OSError, ValueError):
        result = {'ok': False, 'code': 'MOD_FAILED'}
    print(json.dumps(result, ensure_ascii=True))
    return 0 if result['ok'] else 2


if __name__ == '__main__':
    raise SystemExit(main())
