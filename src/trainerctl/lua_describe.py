"""Code-first Lua mods: what a mod's own Lua file declares (multi-mod E5/D).

A code-first mod declares its controls and memory locations in its Lua file
(``tweakloom.mod``; see docs/owner-host-contract.md). Only the owner host can
run Lua, so ``describe`` hands the text to ``tweakloom-own-host --describe``,
which runs it once in the same sandbox the mod later runs in, with no game
attached and no write path, and reports the controls document and locations,
or every problem with its line number. The host image is the shipped one,
checked against its receipt and run from a private copy (never the replaceable
app/ path), exactly as the desktop does.

The reply is checked again here with the same rules as hand-written files
(``authoring.parse_controls``, ``own_locations.parse_locations``).
"""
from __future__ import annotations

import hashlib
import json
import subprocess
import uuid
from pathlib import Path

from . import authoring
from .files import require_plain_path
from .own_locations import OwnLocationsError, parse_locations

HOST_DIRECTORY = Path('app/native/own')
HOST_NAME = 'tweakloom-own-host.exe'
MAX_HOST_BYTES = 32 * 1024 * 1024
MAX_SOURCE_BYTES = 65536
MAX_REPLY_BYTES = 1024 * 1024
MAX_PROBLEMS = 64
TIMEOUT_SECONDS = 10
#: The call that makes a Lua file code-first.
MARKER = 'tweakloom.mod'


class DescribeError(Exception):
    def __init__(self, code: str, problems: list[dict] | None = None):
        super().__init__(code)
        self.code = code
        self.problems = problems or []


def is_code_first(source: str) -> bool:
    return MARKER in source


def _host(root: Path) -> bytes:
    """The shipped host image, verified against its receipt."""
    directory = Path(root) / HOST_DIRECTORY
    try:
        require_plain_path(directory / 'receipt.json')
        receipt = json.loads((directory / 'receipt.json').read_text(encoding='utf-8-sig'))
        require_plain_path(directory / HOST_NAME)
        image = (directory / HOST_NAME).read_bytes()
    except (OSError, ValueError) as error:
        raise DescribeError('HOST_MISSING') from error
    if (not isinstance(receipt, dict) or receipt.get('schema') != 1 or receipt.get('filename') != HOST_NAME
            or receipt.get('adapter') != 'windows-owner-v1' or len(image) > MAX_HOST_BYTES
            or hashlib.sha256(image).hexdigest() != receipt.get('sha256')):
        raise DescribeError('HOST_INVALID')
    return image


def _run(root: Path, flag: str, payload: bytes) -> dict:
    """One host reply, from a private verified copy of the shipped host."""
    image = _host(root)
    folder = Path(root) / '.workbench' / 'describe'
    folder.mkdir(parents=True, exist_ok=True)
    require_plain_path(folder)
    copy = folder / f'{uuid.uuid4().hex}.exe'
    try:
        copy.write_bytes(image)
        if hashlib.sha256(copy.read_bytes()).hexdigest() != hashlib.sha256(image).hexdigest():
            raise DescribeError('HOST_INVALID')
        completed = subprocess.run([str(copy), flag], input=payload, capture_output=True,
                                   timeout=TIMEOUT_SECONDS, check=False,
                                   creationflags=getattr(subprocess, 'CREATE_NO_WINDOW', 0))
    except subprocess.TimeoutExpired as error:
        raise DescribeError('DESCRIBE_FAILED') from error
    except OSError as error:
        raise DescribeError('DESCRIBE_FAILED') from error
    finally:
        try:
            copy.unlink()
        except OSError:
            pass
    if completed.returncode != 0 or len(completed.stdout) > MAX_REPLY_BYTES:
        raise DescribeError('DESCRIBE_FAILED')
    try:
        return json.loads(completed.stdout.decode('utf-8'))
    except (UnicodeDecodeError, ValueError) as error:
        raise DescribeError('DESCRIBE_FAILED') from error


def run_host(root: Path):
    """A runner that describes through a private verified copy of the host."""
    return lambda source: _run(root, '--describe', source.encode('utf-8'))


def _problems(reply: dict) -> list[dict]:
    rows = []
    for problem in reply.get('problems') or []:
        if not isinstance(problem, dict):
            continue
        line = problem.get('line')
        message = problem.get('message')
        code = problem.get('code')
        rows.append({'line': line if type(line) is int and 0 < line < 1_000_000 else None,
                     'code': code if isinstance(code, str) and code.replace('_', '').isalpha() and len(code) <= 40
                     else 'problem',
                     'message': message[:200] if isinstance(message, str) else ''})
        if len(rows) >= MAX_PROBLEMS:
            break
    return rows or [{'line': None, 'code': 'problem', 'message': ''}]


def describe(source: str, *, run) -> dict:
    """``{document, locations (text or None), name, game, lines}`` for a code-first
    file; ``DescribeError('LUA_PROBLEMS', problems)`` when it has problems."""
    if not isinstance(source, str) or not source or len(source.encode('utf-8')) > MAX_SOURCE_BYTES:
        raise DescribeError('LUA_PROBLEMS', [{'line': None, 'code': 'source_invalid',
                                               'message': 'the file must be text of at most 64 KiB'}])
    reply = run(source)
    if not isinstance(reply, dict):
        raise DescribeError('DESCRIBE_FAILED')
    if reply.get('ok') is not True:
        raise DescribeError('LUA_PROBLEMS', _problems(reply))
    try:
        document = authoring.parse_controls(json.dumps(reply.get('document')).encode('utf-8'))
    except authoring.AuthoringError as error:
        raise DescribeError('DESCRIBE_FAILED') from error
    locations = reply.get('locations')
    if locations is not None:
        if not isinstance(locations, str):
            raise DescribeError('DESCRIBE_FAILED')
        try:
            parse_locations(locations.encode('utf-8'))
        except OwnLocationsError as error:
            raise DescribeError('DESCRIBE_FAILED') from error
    name, game = reply.get('name'), reply.get('game')
    lines = {row['control']: row['line'] for row in reply.get('lines') or []
             if isinstance(row, dict) and isinstance(row.get('control'), str) and type(row.get('line')) is int}
    return {'document': document, 'locations': locations, 'name': name if isinstance(name, str) else None,
            'game': game if isinstance(game, str) else None, 'lines': lines}
