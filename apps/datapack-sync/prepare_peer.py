"""Explicit developer dependency fetch. Normal builds only read the pinned cache."""
import hashlib
from pathlib import Path
import sys
import tempfile
from urllib.request import urlopen

sys.path.insert(0, str(Path(__file__).resolve().parents[2] / "src"))

from peer_runtime import ARTIFACTS
from trainerctl.files import ensure_plain_directory
from format import ordinary_path


SOURCES = {
    "py.zip": "https://www.python.org/ftp/python/3.13.17/python-3.13.17-embed-amd64.zip",
    "lt.zip": ("https://files.pythonhosted.org/packages/3f/9e/"
               "76a7f60686c985e25f3483766aa9e3df68d3408551f058fe96669496e85b/"
               "libtorrent-2.1.3-cp313-cp313-win_amd64.whl"),
    "libtorrent-LICENSE.txt": "https://raw.githubusercontent.com/arvidn/libtorrent/v2.1.3/LICENSE",
}


def prepare(cache):
    ensure_plain_directory(cache)
    for name, digest in ARTIFACTS.items():
        target = cache / name
        if target.exists():
            with ordinary_path(target).open("rb") as f:
                if hashlib.file_digest(f, "sha256").hexdigest() == digest:
                    continue
        with urlopen(SOURCES[name], timeout=60) as response:
            data = response.read(24 * 1024**2)
            if response.read(1) or hashlib.sha256(data).hexdigest() != digest:
                raise ValueError("Unexpected download. Check the pinned peer dependencies.")
        with tempfile.TemporaryDirectory(dir=cache) as folder:
            source = Path(folder) / name
            source.write_bytes(data)
            source.replace(target)


if __name__ == "__main__":
    prepare(Path(__file__).resolve().parents[2] / ".workbench/peer-build")
