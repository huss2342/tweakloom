"""Personal game names stored beside their user-added trainers."""

from __future__ import annotations

from contextlib import suppress
import json
import os
from pathlib import Path
import re
import unicodedata
from uuid import uuid4

from .catalog_publication import CatalogPublication, CatalogPublicationError, _read_object
from .files import atomic_write_utf8, ensure_plain_directory, require_plain_path
from .title_identity import identity_path


GAMES_DIR = 'Trainers'
GAME_FILE = 'game.json'
LOCAL_GAME_ID = re.compile(r'(?:local|linux)-game-[a-f0-9]{32}')
MAX_NAME = 100
MAX_GAMES = 512
MAX_ENTRIES = 8192


def normalized_name(value: object) -> str:
    name = unicodedata.normalize('NFC', value.strip()) if isinstance(value, str) else ''
    if (not 1 <= len(name) <= MAX_NAME or
            any(unicodedata.category(char)[0] == 'C' or unicodedata.category(char) in ('Zl', 'Zp')
                for char in name)):
        raise ValueError('Enter a game name, up to 100 characters.')
    return name


def read_games(root: Path) -> dict[str, str]:
    directory = root / GAMES_DIR
    try:
        require_plain_path(directory)
    except FileNotFoundError:
        return {}
    games = {}
    with os.scandir(directory) as entries:
        for count, entry in enumerate(entries, 1):
            if count > MAX_ENTRIES:
                raise ValueError('The Trainers folder has too many entries.')
            if not LOCAL_GAME_ID.fullmatch(entry.name) or not entry.is_dir(follow_symlinks=False):
                continue
            try:
                game = _read_object(Path(entry.path) / GAME_FILE, 4096, 'Invalid local game record.')
                if game.keys() == {'id', 'name'} and game['id'] == entry.name:
                    games[entry.name] = normalized_name(game['name'])
            except (CatalogPublicationError, ValueError):
                continue
    return games


def add_game(root: Path, value: object) -> str:
    name = normalized_name(value)
    identities = identity_path(root)
    ensure_plain_directory(identities.parent)
    # The catalog holds this lock while reserving title IDs and reading game names.
    with CatalogPublication(identities).locked():
        games = read_games(root)
        for identifier, existing in games.items():
            if existing.casefold() == name.casefold():
                return identifier
        if len(games) >= MAX_GAMES:
            raise ValueError('Too many local games.')
        identifier = f'local-game-{uuid4().hex}'
        trainers = root / GAMES_DIR
        ensure_plain_directory(trainers)
        target = trainers / identifier
        target.mkdir()
        try:
            atomic_write_utf8(target / GAME_FILE, json.dumps({'id': identifier, 'name': name}) + '\n')
        except (OSError, ValueError):
            with suppress(OSError):
                target.rmdir()
            raise
    return identifier
