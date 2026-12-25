"""Cooperative owner scan controls. Only read markers inside this run's scratch directory."""
import os
from pathlib import Path
import time


class ScanControl:
    def __init__(self, directory):
        self.directory = Path(directory) if directory else None
        self.next_check = 0

    def checkpoint(self, *, force=False):
        if self.directory is None:
            return
        now = time.monotonic()
        if not force and now < self.next_check:
            return
        while True:
            if (self.directory / "stop").exists() or not self.directory.is_dir():
                raise KeyboardInterrupt
            if not (self.directory / "pause").exists():
                self.next_check = time.monotonic() + 0.15
                return
            time.sleep(.15)


checkpoint = ScanControl(os.environ.get("TL_SCAN_CONTROL")).checkpoint
