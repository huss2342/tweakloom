#!/usr/bin/env python3
"""Explicit, bounded byte verification for one project-local PMTiles cache."""
import argparse
import json
from pathlib import Path
import re
import stat
import sys


ROOT = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(ROOT / "src"))

from trainerctl.files import require_plain_path
from trainerctl.library_layout import HARVEST_LOCK
from trainerctl.mirror_map_tiles import MapTileError, extract_pmtiles


class InputError(ValueError):
    pass


class Parser(argparse.ArgumentParser):
    def error(self, message):
        # argparse normally reflects arbitrary argument/path text to stderr.
        raise InputError("invalid arguments")


def main(argv=None):
    parser = Parser(description=__doc__, allow_abbrev=False)
    parser.add_argument("--archive", required=True,
                        help="Library-relative maps/<title>/<map>/tiles/map.pmtiles")
    parser.add_argument("--source-sha256", required=True, help="Independent expected source SHA-256")
    parser.add_argument("--min-zoom", type=int, required=True)
    parser.add_argument("--max-zoom", type=int, required=True)
    parser.add_argument("--rebuild", action="store_true", help="Explicitly create or repair an owned verified entry")
    try:
        args = parser.parse_args(argv)
        if (not re.fullmatch(r"maps/[A-Za-z0-9_-]{1,128}/[A-Za-z0-9_-]{1,128}/tiles/map\.pmtiles", args.archive)
                or not re.fullmatch(r"[0-9a-fA-F]{64}", args.source_sha256)
                or not 0 <= args.min_zoom <= args.max_zoom <= 26):
            raise InputError("invalid map scope")
        require_plain_path(ROOT)
        library = ROOT / "data/library"
        source = library / args.archive
        require_plain_path(source)
        info = source.lstat()
        if not stat.S_ISREG(info.st_mode) or info.st_nlink != 1:
            raise InputError("source must be ordinary")
        # Existence is enough to refuse; never read or remove a sync lock.
        lock = library / HARVEST_LOCK
        try:
            require_plain_path(lock.parent)
            lock.lstat()
        except FileNotFoundError:
            pass
        else:
            raise InputError("library sync lock exists")
        cache = ROOT / ".workbench/verified-map-cache"
        _, manifest = extract_pmtiles(source, cache, args.min_zoom, args.max_zoom,
                                     verify_cache=True, expected_source_sha256=args.source_sha256,
                                     rebuild_verified=args.rebuild)
        result = {"ok": True, "code": "MAP_CACHE_VERIFIED", "source_verified": True,
                  "derived_verified": True, "tiles": len(manifest["tiles"]),
                  "bytes": manifest["bytes"], "rebuilt": args.rebuild}
        status = 0
    except KeyboardInterrupt:
        result, status = {"ok": False, "code": "MAP_CACHE_INTERRUPTED"}, 130
    except (InputError, MapTileError, OSError, ValueError, TypeError, RecursionError):
        result, status = {"ok": False, "code": "MAP_CACHE_REFUSED"}, 2
    print(json.dumps(result, separators=(",", ":")))
    return status


if __name__ == "__main__":
    raise SystemExit(main())
