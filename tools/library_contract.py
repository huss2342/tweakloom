#!/usr/bin/env python3
"""Print, write or check the Tweakloom <-> Sync library contract.

  python tools/library_contract.py           print the contract
  python tools/library_contract.py --write   write library-contract.json at the checkout root
  python tools/library_contract.py --check   exit 1 when the committed file differs

The contract is generated from src/trainerctl/library_contract.py; Sync reads
the committed file. See that module for its versioning rules.
"""
from __future__ import annotations

import argparse
import os
from pathlib import Path
import sys
import tempfile

ROOT = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(ROOT / 'src'))

from trainerctl.library_contract import CONTRACT_FILE, render  # noqa: E402


def main(argv=None) -> int:
    parser = argparse.ArgumentParser(description=__doc__.splitlines()[0])
    action = parser.add_mutually_exclusive_group()
    action.add_argument('--write', action='store_true', help=f'write {CONTRACT_FILE} at the checkout root')
    action.add_argument('--check', action='store_true', help=f'exit 1 when {CONTRACT_FILE} is out of date')
    args = parser.parse_args(argv)
    text, target = render(), ROOT / CONTRACT_FILE
    if args.check:
        try:
            current = target.read_bytes().decode('utf-8').replace('\r\n', '\n')  # a CRLF checkout is current too
        except FileNotFoundError:
            current = None
        if current != text:
            print(f'{CONTRACT_FILE} is out of date: run python tools/library_contract.py --write')
            return 1
        print(f'{CONTRACT_FILE} is current.')
        return 0
    if args.write:
        with tempfile.NamedTemporaryFile('wb', dir=target.parent, prefix='.library-contract-', suffix='.part',
                                         delete=False) as handle:
            handle.write(text.encode('utf-8'))
            temporary = Path(handle.name)
        try:
            os.replace(temporary, target)
        finally:
            temporary.unlink(missing_ok=True)
        print(f'Wrote {CONTRACT_FILE}.')
        return 0
    sys.stdout.write(text)
    return 0


if __name__ == '__main__':
    raise SystemExit(main())
