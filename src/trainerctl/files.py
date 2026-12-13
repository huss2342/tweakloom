"""Conservative package inventory shared by hashing and archive creation."""
from pathlib import Path, PurePosixPath
import os
import stat
import tempfile


EXCLUDED_DIR_NAMES = frozenset({
    "__pycache__", ".git", ".pytest_cache", "node_modules", ".workbench",
    "local", "artifacts", "research", "secrets", "keys", "logs", "dumps",
})
SOURCE_EXTENSIONS = frozenset({".lua", ".py", ".js", ".mjs", ".cjs", ".ts", ".json", ".toml", ".wasm"})
METADATA_FILES = frozenset({"manifest.toml", "controls.json", "README.md", "LICENSE", "LICENSE.txt"})


def reject_link(path: Path) -> None:
    """Reject symlinks and Windows reparse points, including junctions."""
    metadata = path.lstat()
    if stat.S_ISLNK(metadata.st_mode) or getattr(metadata, "st_file_attributes", 0) & 0x400:
        raise ValueError(f"links/junctions are not allowed: {path}")


def require_plain_path(path: Path) -> None:
    # Check ancestors before opening/traversing the final path.
    for ancestor in reversed(path.absolute().parents):
        reject_link(ancestor)
    reject_link(path)


class PlainDirectories:
    """require_plain_path for many directories of one quiescent pass, each ancestor checked once.

    Sibling directories share most of their ancestry; rechecking it for each
    one repeats the same filesystem calls (about 0.5 ms each on Windows)
    without a stronger concurrent-writer guarantee. Every directory not yet
    proven plain in this pass is still checked, top-down, before it is
    recorded. Use one instance per pass, never across passes.
    """

    def __init__(self):
        self.checked: set[Path] = set()

    def require(self, directory: Path) -> None:
        pending = []
        current = Path(directory).absolute()
        while current not in self.checked:
            pending.append(current)
            parent = current.parent
            if parent == current:
                break
            current = parent
        for path in reversed(pending):
            reject_link(path)
            self.checked.add(path)


def ensure_plain_directory(path: Path) -> None:
    """Create missing directory components only beneath checked plain parents."""
    missing = []
    directory = Path(path).absolute()
    while True:
        try:
            require_plain_path(directory)
            break
        except FileNotFoundError:
            if directory.parent == directory:
                raise
            missing.append(directory)
            directory = directory.parent
    if not directory.is_dir():
        raise ValueError(f"output parent must be an ordinary directory: {directory}")
    for directory in reversed(missing):
        directory.mkdir(exist_ok=True)
        require_plain_path(directory)


def atomic_write_utf8(path: Path, text: str) -> None:
    """Replace one ordinary text file only after its UTF-8 sibling is complete."""
    target = Path(path).absolute()
    ensure_plain_directory(target.parent)

    def guard_target():
        try:
            require_plain_path(target)
        except FileNotFoundError:
            return
        info = target.lstat()
        if not stat.S_ISREG(info.st_mode) or info.st_nlink != 1:
            raise ValueError(f"output must be an ordinary single-link file: {target}")

    guard_target()
    temporary = None
    try:
        with tempfile.NamedTemporaryFile(mode="w", encoding="utf-8", dir=target.parent,
                                         prefix=f".{target.name}.", suffix=".tmp", delete=False) as stream:
            temporary = Path(stream.name)
            stream.write(text)
            stream.flush()
            os.fsync(stream.fileno())
        guard_target()
        os.replace(temporary, target)
    finally:
        if temporary is not None:
            temporary.unlink(missing_ok=True)


def is_package_path(relative: str) -> bool:
    path = PurePosixPath(relative)
    if not relative or "\\" in relative or ":" in relative or path.is_absolute():
        return False
    parts = relative.split("/")
    if any(p in {"", ".", ".."} or p.startswith(".") for p in parts):
        return False
    if any(p.lower() in EXCLUDED_DIR_NAMES for p in parts):
        return False
    if path.name.lower().startswith(("secret", "credential", "id_rsa", "id_ed25519")):
        return False
    return relative in METADATA_FILES or (
        len(parts) > 1 and parts[0] == "src" and path.suffix.lower() in SOURCE_EXTENSIONS
    )


def plain_files(root: Path, *, package: bool = False) -> list[Path]:
    """Walk without following links, pruning private/generated directories."""
    root = Path(root)
    require_plain_path(root)
    if not root.is_dir():
        raise ValueError(f"not a directory: {root}")
    result = []

    def visit(directory):
        for path in sorted(directory.iterdir()):
            reject_link(path)
            relative = path.relative_to(root)
            if path.is_dir():
                if path.name.lower() in EXCLUDED_DIR_NAMES or path.name.startswith("."):
                    continue
                if package and directory == root and path.name != "src":
                    continue
                visit(path)
            elif path.is_file():
                if not package or is_package_path(relative.as_posix()):
                    result.append(path)
            else:
                raise ValueError(f"not a regular file: {path}")

    visit(root)
    # Path ordering is case-insensitive on Windows and case-sensitive on POSIX.
    # Canonical POSIX strings keep fingerprints and ZIP bytes identical across hosts.
    return sorted(result, key=lambda path: path.relative_to(root).as_posix())
