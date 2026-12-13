"""Generated page publication must preserve the last complete ordinary file."""
import io
import os
import subprocess
from pathlib import Path
from types import SimpleNamespace

import pytest

from trainerctl import files, mirror_browser, mirror_maps
from trainerctl.mirror_catalog import MirrorCatalog
from test_mirror_maps import make_mirror


HTML = "<!doctype html><html><body>Fictional map — π</body></html>\n"


@pytest.fixture
def catalog(tmp_path, monkeypatch):
    catalog = MirrorCatalog(make_mirror(tmp_path), out_dir=tmp_path / "out", root=tmp_path)
    catalog.build(maps_mode="deep")
    # Exercise real title/map selection and public writer entry points. Rendering
    # itself is covered elsewhere; a fixed result isolates publication failures.
    monkeypatch.setattr(mirror_browser, "render_browser", lambda *args, **kwargs: HTML)
    monkeypatch.setattr(mirror_maps, "render_map_page", lambda *args, **kwargs: HTML)
    return catalog


def publication(catalog, kind):
    if kind == "browser":
        return catalog.out_dir / "browser.html", lambda: mirror_browser.write_browser(catalog)
    if kind == "map":
        return (mirror_maps.map_page_path(catalog.out_dir, "696"),
                lambda: mirror_maps.write_map_page(catalog, "demo-game", "kaifeng"))
    # Archive Hall sorts first; a failure there must stop the batch before its
    # later pages are published. Atomicity is per page, not per generation.
    return (mirror_maps.map_page_path(catalog.out_dir, "700"),
            lambda: mirror_maps.write_map_pages(catalog))


def fail_during_text_write(monkeypatch):
    original = io.open

    class PartialWriter:
        def __init__(self, stream):
            self.stream = stream

        def __enter__(self):
            return self

        def __exit__(self, *args):
            return self.stream.__exit__(*args)

        def __getattr__(self, name):
            return getattr(self.stream, name)

        def write(self, text):
            self.stream.write(text[:17])
            self.stream.flush()
            raise OSError("injected partial page write")

    def open_file(file, mode="r", *args, **kwargs):
        stream = original(file, mode, *args, **kwargs)
        return PartialWriter(stream) if mode == "w" else stream

    monkeypatch.setattr(io, "open", open_file)


@pytest.mark.parametrize("kind", ["browser", "map", "maps"])
@pytest.mark.parametrize("existing", [False, True], ids=["first-page", "last-good-page"])
@pytest.mark.parametrize("failure", ["write", "replace"])
def test_page_io_failure_preserves_old_file_or_absence(catalog, monkeypatch, kind, existing, failure):
    target, publish = publication(catalog, kind)
    target.parent.mkdir(parents=True, exist_ok=True)
    unrelated = target.parent / "unrelated.part"
    unrelated.write_bytes(b"preserve unrelated temporary-looking file")
    old = b"last good complete page\x00sentinel"
    if existing:
        target.write_bytes(old)
    before = {path.name: path.read_bytes() for path in target.parent.iterdir() if path.is_file()}
    if failure == "write":
        fail_during_text_write(monkeypatch)
    else:
        def replace(*args, **kwargs):
            raise OSError("injected page replacement failure")

        monkeypatch.setattr(os, "replace", replace)

    with pytest.raises(OSError, match="injected"):
        publish()

    assert target.read_bytes() == old if existing else not target.exists()
    assert {path.name: path.read_bytes() for path in target.parent.iterdir() if path.is_file()} == before


@pytest.mark.parametrize("kind", ["browser", "map", "maps"])
def test_successful_publication_returns_existing_paths_and_utf8(catalog, kind):
    target, publish = publication(catalog, kind)
    result = publish()
    assert target in result if isinstance(result, list) else result == target
    assert target.read_text(encoding="utf-8") == HTML
    assert not list(target.parent.glob("*.tmp"))


@pytest.mark.parametrize("kind", ["browser", "map", "maps"])
def test_pages_reject_reparse_leaf_without_changing_it(catalog, monkeypatch, kind):
    target, publish = publication(catalog, kind)
    target.parent.mkdir(parents=True, exist_ok=True)
    target.write_bytes(b"last good ordinary page")
    original = Path.lstat

    def lstat(path, *args, **kwargs):
        info = original(path, *args, **kwargs)
        if path == target:
            return SimpleNamespace(st_mode=info.st_mode, st_file_attributes=0x400)
        return info

    monkeypatch.setattr(Path, "lstat", lstat)
    with pytest.raises(ValueError, match="links/junctions"):
        publish()
    assert target.read_bytes() == b"last good ordinary page"


@pytest.mark.parametrize("kind", ["browser", "map", "maps"])
def test_pages_reject_hardlinked_output_without_touching_other_name(catalog, kind):
    target, publish = publication(catalog, kind)
    target.parent.mkdir(parents=True, exist_ok=True)
    original = catalog.out_dir / "retained-original.html"
    original.write_bytes(b"retained original page")
    target.hardlink_to(original)
    with pytest.raises(ValueError, match="single-link"):
        publish()
    assert original.read_bytes() == target.read_bytes() == b"retained original page"


@pytest.mark.parametrize("kind", ["browser", "map", "maps"])
def test_pages_reject_junction_before_creating_descendants(catalog, kind):
    destination = catalog.out_dir / "ordinary-destination"
    destination.mkdir()
    sentinel = destination / "unrelated.txt"
    sentinel.write_bytes(b"preserve destination")
    link = catalog.out_dir / "redirected"
    if os.name == "nt":
        result = subprocess.run([
            "powershell", "-NoProfile", "-Command",
            "$null = New-Item -ItemType Junction -Path $env:PAGE_LINK_PATH -Target $env:PAGE_LINK_TARGET"],
            env={**os.environ, "PAGE_LINK_PATH": str(link), "PAGE_LINK_TARGET": str(destination)},
            capture_output=True, text=True)
        assert result.returncode == 0, result.stderr
    else:
        link.symlink_to(destination, target_is_directory=True)
    try:
        # The redirect remains within the catalog so the map containment check
        # alone cannot admit it. It must fail before even creating new folders.
        if kind == "browser":
            publish = lambda: mirror_browser.write_browser(catalog, output=link / "new/browser.html")
        elif kind == "map":
            publish = lambda: mirror_maps.write_map_page(catalog, "demo-game", "kaifeng", link / "new/map.html")
        else:
            publish = lambda: mirror_maps.write_map_pages(catalog, output_dir=link / "new")
        with pytest.raises(ValueError, match="links/junctions"):
            publish()
        assert not (destination / "new").exists()
        assert sentinel.read_bytes() == b"preserve destination"
    finally:
        if os.name == "nt":
            link.rmdir()
        else:
            link.unlink()


def test_atomic_writer_reports_unavailable_root_without_looping(tmp_path, monkeypatch):
    checked = set()

    def missing(path):
        assert path not in checked, "parent search revisited an unavailable filesystem root"
        checked.add(path)
        raise FileNotFoundError("fictional unavailable output root")

    monkeypatch.setattr(files, "require_plain_path", missing)
    with pytest.raises(FileNotFoundError, match="unavailable output root"):
        files.atomic_write_utf8(tmp_path / "new/page.html", HTML)
    assert not (tmp_path / "new").exists()
