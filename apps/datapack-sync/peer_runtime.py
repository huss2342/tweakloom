"""Pinned Windows sidecar. No installs, dependency resolution or PATH lookups at runtime."""
import hashlib
from io import BytesIO
import json
import os
from pathlib import Path
import subprocess
import sys
import threading
from zipfile import ZipFile


ARTIFACTS = {
    "py.zip": "9e35319bffedab8b36ad44d8f377cb4f1733bcec257a0b6d04d94f01486ddb38",
    "lt.zip": "1c281deb5049370c7d5f0e0c09ebaa736644db8be003878bb2f1314ef3b33e37",
    "libtorrent-LICENSE.txt": "77d319baf9b855d3f41e7a8a05ce90d407be1396b16a362bea2351bff7e3ce46",
}


class Cancelled(Exception):
    """The desktop closed the transfer pipe before the worker exited."""


def peer_blocked(project):
    # Installed and portable copies need not contain the owner's signing key.
    paths = [project / ".workbench/datapack-publisher/signing.key",
             project / ".workbench/block-peer-downloads"]
    local = os.environ.get("LOCALAPPDATA")
    if local and Path(local).is_absolute():
        paths.append(Path(local) / "Tweakloom/.workbench/block-peer-downloads")
    for marker in paths:
        try:
            marker.lstat()
        except FileNotFoundError:
            continue
        except OSError:
            return True
        return True
    return False


def unpack(source, target):
    from format import ordinary_path

    target.mkdir()
    for name, digest in ARTIFACTS.items():
        with ordinary_path(source / name).open("rb") as stream:
            raw = stream.read(24 * 1024**2)
            if stream.read(1) or hashlib.sha256(raw).hexdigest() != digest:
                raise ValueError("Incorrect peer runtime.")
        if name.endswith(".zip"):
            with ZipFile(BytesIO(raw)) as archive:
                archive.extractall(target)
    return target / "python.exe"


def download_selected(project, work, catalog, selected):
    from format import ordinary_path

    runtime = work / "engine"
    python = unpack(project / "app/maintenance/peer", runtime)
    worker = ordinary_path(Path(__file__).absolute().with_name("peer_worker.py"))
    # Only the fixed, signed metainfo and selected indices cross this pipe.
    indexes = [catalog["indexes"][identifier] for identifier in selected]
    job = json.dumps(indexes).encode() + b"\n" + catalog["torrent"]
    env = {k: os.environ[k] for k in ("SystemRoot", "WINDIR") if k in os.environ}
    env.update(PATH="", TEMP=str(runtime), TMP=str(runtime))
    interactive = sys.argv[1:] == ["--peer-channel"]
    stopped = threading.Event()
    with subprocess.Popen([python, "-I", "-S", worker], cwd=work, env=env, stdin=subprocess.PIPE,
                          stdout=subprocess.DEVNULL, stderr=None if interactive else subprocess.DEVNULL) as child:
        if interactive:
            def watch():
                # The desktop owns stdin until cancel, quit or loss of the IPC connection.
                # Only the peer child is interrupted. Library commits never run there.
                try:
                    os.read(0, 1)
                finally:
                    if child.poll() is None:
                        stopped.set()
                        child.kill()
            threading.Thread(target=watch, daemon=True).start()
        try:
            child.communicate(input=job, timeout=48 * 3600)
        except BaseException:
            child.kill()
            child.wait()
            raise
        if stopped.is_set():
            raise Cancelled
        if child.returncode:
            raise subprocess.CalledProcessError(child.returncode, "peer")
        if interactive:
            print("peer done", file=sys.stderr, flush=True)
