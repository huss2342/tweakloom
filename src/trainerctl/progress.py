"""Throttled progress lines for long local refreshes.

Progress is for a person watching a console. It goes to stderr so stdout keeps
only the command's result, and JSON/quiet callers simply do not create one.
"""
from __future__ import annotations

import sys
import time
from typing import Callable, TextIO

DEFAULT_INTERVAL = 2.0


class Progress:
    """Callable progress sink that prints at most one count line per interval.

    ``progress("maps 412/1013")`` is cheap to call for every item; only one line
    per ``interval`` seconds reaches the stream. ``phase()`` always prints, so a
    long silent step still announces itself when it starts.
    """

    def __init__(self, stream: TextIO | None = None, *, interval: float = DEFAULT_INTERVAL,
                 clock: Callable[[], float] = time.monotonic):
        self.stream = stream
        self.interval = interval
        self.clock = clock
        self.started = clock()
        self._last = self.started

    def _emit(self, message: str, now: float) -> None:
        stream = self.stream if self.stream is not None else sys.stderr
        try:
            stream.write(f"  [{now - self.started:5.0f}s] {message}\n")
            stream.flush()
        except (OSError, ValueError, UnicodeError):
            # A closed or unencodable console must never fail a refresh.
            pass
        self._last = now

    def __call__(self, message: str) -> None:
        now = self.clock()
        if now - self._last >= self.interval:
            self._emit(message, now)

    def phase(self, message: str) -> None:
        self._emit(message, self.clock())


def report(progress: Callable[[str], None] | None, message: str) -> None:
    """Forward to an optional progress sink."""
    if progress is not None:
        progress(message)
