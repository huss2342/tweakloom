"""Run the real trainerctl command surface in a subprocess, for CLI tests."""
from __future__ import annotations

import os
import subprocess
import sys
from pathlib import Path

REPO_ROOT = Path(__file__).resolve().parent.parent
SRC = REPO_ROOT / "src"


def run_cli(
    root: Path, *args: str, expect: int | None = None
) -> subprocess.CompletedProcess:
    env = dict(os.environ)
    env["PYTHONPATH"] = str(SRC) + os.pathsep + env.get("PYTHONPATH", "")
    completed = subprocess.run(
        [sys.executable, "-m", "trainerctl", *args],
        capture_output=True,
        text=True,
        cwd=str(root),
        env=env,
        timeout=300,
    )
    if expect is not None:
        assert completed.returncode == expect, (
            f"trainerctl {' '.join(args)} exited {completed.returncode}:\n"
            f"stdout: {completed.stdout}\nstderr: {completed.stderr}"
        )
    return completed
