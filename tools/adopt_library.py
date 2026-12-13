"""Resume a same-volume library move without copying millions of tile files.

Existing partial destinations are merged using directory renames. Any colliding
files are preserved in recovery before adopting the original. No recursive
deletion or binary execution occurs.
"""
from pathlib import Path
import argparse
import json
import os
import stat
from uuid import uuid4


def adopt(source: Path, target: Path, recovery: Path) -> dict:
    source, target, recovery = (Path(os.path.abspath(p)) for p in (source, target, recovery))
    if len({source.anchor.casefold(), target.anchor.casefold(), recovery.anchor.casefold()}) != 1:
        raise ValueError('Adoption requires one volume')
    for first, second in ((source, target), (source, recovery), (target, recovery)):
        if first == second or first in second.parents or second in first.parents:
            raise ValueError('Migration directories must be disjoint')
    for selected in (source, target, recovery):
        for component in (selected, *selected.parents):
            if os.path.lexists(component):
                info = component.lstat()
                if stat.S_ISLNK(info.st_mode) or getattr(info, 'st_file_attributes', 0) & 0x400:
                    raise ValueError('Redirected migration path refused')
    recovery.mkdir(parents=True, exist_ok=True)
    journal = recovery / ('adoption-' + str(uuid4()) + '.json')
    result = {'source': str(source), 'target': str(target), 'status': 'in-progress',
              'directory_renames': 0, 'file_renames': 0, 'collisions': []}
    journal.write_text(json.dumps(result, indent=2), encoding='utf-8')

    def move(old: Path, new: Path):
        info = old.lstat()
        if stat.S_ISLNK(info.st_mode) or getattr(info, 'st_file_attributes', 0) & 0x400:
            raise ValueError('Redirected entry refused')
        if not os.path.lexists(new):
            os.rename(old, new)
            result['directory_renames' if stat.S_ISDIR(info.st_mode) else 'file_renames'] += 1
            return
        other = new.lstat()
        if stat.S_ISLNK(other.st_mode) or getattr(other, 'st_file_attributes', 0) & 0x400:
            raise ValueError('Redirected destination refused')
        if stat.S_ISDIR(info.st_mode) and stat.S_ISDIR(other.st_mode):
            for entry in list(old.iterdir()):
                move(entry, new / entry.name)
            old.rmdir()  # Empty only; never recursively delete source data.
        else:
            saved = recovery / ('collision-' + str(uuid4()) + '-' + new.name)
            os.rename(new, saved)
            result['collisions'].append({'original_destination': str(new), 'saved': str(saved)})
            journal.write_text(json.dumps(result, indent=2), encoding='utf-8')
            os.rename(old, new)
            result['file_renames'] += 1

    target.parent.mkdir(parents=True, exist_ok=True)
    move(source, target)
    result['status'] = 'complete'
    journal.write_text(json.dumps(result, indent=2), encoding='utf-8')
    return result


if __name__ == '__main__':
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('source', type=Path)
    parser.add_argument('target', type=Path)
    parser.add_argument('recovery', type=Path)
    options = parser.parse_args()
    print(json.dumps(adopt(options.source, options.target, options.recovery), indent=2))
