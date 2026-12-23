"""Publish an owner-approved library to R2 after a successful author sync."""
from __future__ import annotations

import argparse
from contextlib import contextmanager
import json
import os
from pathlib import Path
import re
import subprocess
import sys
from tempfile import TemporaryDirectory

from trainerctl.library_covers import acquire_lease
from trainerctl.library_layout import LIBRARY_ROOT, SYNC_GUARD, SYNC_GUARD_MAX_BYTES

from format import canonical_json, ordinary_path
from publish import _unique_fields, read_key


ROOT = Path(__file__).resolve().parents[2]
SETTINGS = ROOT / '.workbench/datapack-publisher'


def local_settings(path: Path, fields: set[str], *, optional: dict[str, type] | None = None) -> dict:
    with ordinary_path(path).open('rb') as file:
        raw = file.read(8193)
    if not 1 <= len(raw) <= 8192:
        raise ValueError('Invalid publisher settings file size.')
    try:
        settings = json.loads(raw, object_pairs_hook=_unique_fields)
    except (ValueError, RecursionError) as exc:
        raise ValueError('Invalid publisher settings JSON.') from exc
    optional = optional or {}
    if (not isinstance(settings, dict) or not fields <= settings.keys() <= fields | optional.keys()
            or any(not isinstance(value, optional.get(name, str))
                   or isinstance(value, str) and (not value or value.strip() != value)
                   for name, value in settings.items())):
        raise ValueError('Invalid publisher settings fields.')
    return settings


@contextmanager
def source_lease(root: Path):
    marker = root / LIBRARY_ROOT / SYNC_GUARD
    try:
        lease = acquire_lease(marker, create=True, max_bytes=SYNC_GUARD_MAX_BYTES)
    except (OSError, ValueError) as exc:
        raise ValueError('The library workflow lease could not be acquired.') from exc
    if lease is None:
        raise ValueError('Library sync or a publication is already running.')
    try:
        yield
    finally:
        lease.release()


def sync_library(root: Path) -> None:
    if os.name != 'nt':
        raise ValueError('The owner Sync Library launcher runs on Windows.')
    launcher = ordinary_path(root.parent / '.sync' / 'Sync Library.cmd')
    command = Path(os.environ['SystemRoot']) / 'System32/cmd.exe'
    if any(re.search(r'["%\r\n&|<>^!]', str(path)) for path in (command, launcher)):
        raise ValueError('The local Sync Library path contains unsupported shell characters.')
    invocation = f'"{command}" /d /s /c ""{launcher}""'
    if subprocess.run(invocation, executable=str(command), cwd=launcher.parent, check=False).returncode:
        raise ValueError('Local library sync did not finish successfully. Publication was skipped.')


def publisher_settings(stage_parent: Path) -> dict:
    try:
        return local_settings(stage_parent / 'publisher.json', {'publisher', 'bucket', 'endpoint'},
                              optional={'max_storage_bytes': str, 'steam_app_ids': list})
    except FileNotFoundError:
        return {}


def open_r2(stage_parent: Path, settings: dict):
    if not settings:
        raise ValueError('Private publisher.json settings are required for R2.')
    from boto3 import client
    from botocore.config import Config

    if not re.fullmatch(r'https://[0-9a-f]{32}\.r2\.cloudflarestorage\.com', settings['endpoint']):
        raise ValueError('The publisher needs a Cloudflare R2 S3 endpoint.')
    if not re.fullmatch(r'[a-z0-9][a-z0-9-]{1,61}[a-z0-9]', settings['bucket']):
        raise ValueError('Invalid R2 bucket name.')
    limit = settings.get('max_storage_bytes')
    if limit is not None and not re.fullmatch(r'[1-9][0-9]{0,17}', limit):
        raise ValueError('Enter max_storage_bytes as a positive byte count.')
    credentials = local_settings(stage_parent / 'r2-credentials.json', {'access_key_id', 'secret_access_key'})
    r2 = client('s3', endpoint_url=settings['endpoint'], region_name='auto',
                aws_access_key_id=credentials['access_key_id'], aws_secret_access_key=credentials['secret_access_key'],
                config=Config(s3={'addressing_style': 'path'}, request_checksum_calculation='when_required',
                              response_checksum_validation='when_required', retries={'mode': 'standard'}))
    return r2, read_key(stage_parent / 'signing.key'), int(limit) if limit is not None else None


def run(root: Path, settings_path: Path, *, inventory_only: bool, dry_run: bool, with_sync: bool = False,
        steam_app_ids: list[str] | None = None) -> dict:
    from owner_inventory import collect_inventory, validate_steam_scope
    from publish_r2 import publish_inventory
    stage_parent = ordinary_path(settings_path, directory=True)
    settings = publisher_settings(stage_parent)
    configured = validate_steam_scope(settings.get('steam_app_ids'))
    extra = validate_steam_scope(steam_app_ids)
    selection = None
    if configured is not None or extra is not None:
        selection = sorted((configured or set()) | (extra or set()), key=int)
        validate_steam_scope(selection)
    if with_sync:
        sync_library(root)
    connection = None if inventory_only else open_r2(stage_parent, settings)
    with source_lease(root):
        with TemporaryDirectory(prefix='owner-inventory-', dir=stage_parent) as scratch:
            packages, summary = collect_inventory(root, Path(scratch), steam_app_ids=selection)
            result = {'inventory': summary}
            if inventory_only:
                return result

            r2, key, limit = connection
            return {**result, **publish_inventory(r2, settings['bucket'], settings['publisher'], packages, key,
                                                  stage_parent=stage_parent, dry_run=dry_run, storage_limit=limit)}


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('--settings', type=Path, default=SETTINGS, help='private settings directory')
    parser.add_argument('--steam-app-id', action='append', dest='steam_app_ids',
                        help='add a Steam game to the configured source selection (repeatable)')
    mode = parser.add_mutually_exclusive_group()
    mode.add_argument('--sync', action='store_true', help='run the existing owner Sync Library launcher first')
    mode.add_argument('--inventory', action='store_true', help='inspect and validate available local packs')
    mode.add_argument('--dry-run', action='store_true', help='compare with the signed R2 catalog without uploading')
    args = parser.parse_args(argv)
    try:
        result = run(ROOT, args.settings, inventory_only=args.inventory, dry_run=args.dry_run, with_sync=args.sync,
                     steam_app_ids=args.steam_app_ids)
    except ImportError:
        print('Datapack publication needs the owner publishing tools and boto3.', file=sys.stderr)
        return 1
    except ValueError as exc:
        print(f'Datapack publication stopped. {exc}', file=sys.stderr)
        return 1
    except OSError:
        print('Datapack publication could not access a required local file or connection.', file=sys.stderr)
        return 1
    print(canonical_json(result).decode('utf-8'))
    return 0


if __name__ == '__main__':
    raise SystemExit(main())
