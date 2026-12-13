"""Offline source assembly: fictional bytes only, including hostile archives."""
import hashlib
import importlib.util
import io
import json
from pathlib import Path
import socket
import tarfile
import zipfile

import pytest


ROOT = Path(__file__).resolve().parents[1]


@pytest.fixture
def codec():
    spec = importlib.util.spec_from_file_location(
        "codec_source", ROOT / "tools/prepare_electron_codec_source.py")
    result = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(result)
    return result


def digest(body):
    return hashlib.sha256(body).hexdigest()


def tar_bytes(entries):
    output = io.BytesIO()
    with tarfile.open(fileobj=output, mode="w:gz") as archive:
        for name, body, kind in entries:
            info = tarfile.TarInfo(name)
            info.mode = 0o644
            info.type = kind
            if kind == tarfile.REGTYPE:
                info.size = len(body)
                archive.addfile(info, io.BytesIO(body))
            else:
                info.linkname = "../../outside"
                archive.addfile(info)
    return output.getvalue()


def zip_bytes(entries):
    output = io.BytesIO()
    with zipfile.ZipFile(output, "w") as archive:
        for name, body, mode in entries:
            info = zipfile.ZipInfo(name)
            info.create_system = 3
            info.external_attr = mode << 16
            archive.writestr(info, body)
    return output.getvalue()


def test_default_plan_never_reads_inputs_writes_or_connects(codec, tmp_path, monkeypatch, capsys):
    monkeypatch.chdir(tmp_path)
    monkeypatch.setattr(socket, "socket", lambda *a, **kw: pytest.fail("network"))
    assert codec.main([]) == 0
    result = json.loads(capsys.readouterr().out)
    assert result["mode"] == "plan"
    assert result["vendor"]["version"] == "44.11.5"
    assert result["binary_rebuilt"] is False
    assert list(tmp_path.iterdir()) == []
    assert codec.main(["--inputs", "missing.json", "--output", "absent"]) == 0
    assert list(tmp_path.iterdir()) == []


@pytest.mark.parametrize("name", ["../escape", "/escape", "a\\b", "C:/escape",
                                    "a//b", "./a", "a/../b", "a:ads", "NUL.txt",
                                    "a. ", "a\x00b"])
def test_closed_archive_paths(codec, name):
    with pytest.raises(ValueError):
        codec.safe_path(name)


@pytest.mark.parametrize("kind", [tarfile.SYMTYPE, tarfile.LNKTYPE, tarfile.FIFOTYPE])
def test_tar_links_and_special_files_rejected(codec, tmp_path, kind):
    path = tmp_path / "input.tar.gz"
    path.write_bytes(tar_bytes([("link", b"", kind)]))
    with pytest.raises(ValueError, match="regular|type|link"):
        codec.read_archive(path, {"sha256": digest(path.read_bytes()), "strip": ""})


@pytest.mark.parametrize("names", [["../escape"], ["a", "a"], ["A", "a"], ["a", "a/b"],
                                    ["A/first", "a/second"], ["a/b", "a"]])
def test_tar_traversal_duplicates_collisions_rejected(codec, tmp_path, names):
    path = tmp_path / "bad.tar.gz"
    path.write_bytes(tar_bytes([(n, b"x", tarfile.REGTYPE) for n in names]))
    with pytest.raises(ValueError):
        codec.read_archive(path, {"sha256": digest(path.read_bytes()), "strip": ""})
    assert not (tmp_path.parent / "escape").exists()


def test_archive_hash_tree_and_expansion_bounds(codec, tmp_path, monkeypatch):
    path = tmp_path / "input.tar.gz"
    path.write_bytes(tar_bytes([("a", b"abc", tarfile.REGTYPE)]))
    pin = {"sha256": "0" * 64, "strip": ""}
    with pytest.raises(ValueError, match="SHA-256"):
        codec.read_archive(path, pin)
    pin.update(sha256=digest(path.read_bytes()), tree="0" * 40)
    with pytest.raises(ValueError, match="tree"):
        codec.read_archive(path, pin)
    pin.pop("tree")
    monkeypatch.setattr(codec, "MAX_EXPANDED", 2)
    with pytest.raises(ValueError, match="limit"):
        codec.read_archive(path, pin)


def test_git_tree_uses_git_modes_names_and_blob_bytes(codec):
    # git hash-object -t tree of one 100644 blob named hello, containing hello\n.
    assert codec.git_tree({"hello": (0o100644, b"hello\n")}) == "b4d01e9b0c4a9356736dfddf8830ba9a54f5271c"
    assert codec.git_tree({"hello": (0o100755, b"hello\n")}) != codec.git_tree(
        {"hello": (0o100644, b"hello\n")})


PATCH = b"""diff --git a/a.c b/a.c
index 1111111..2222222 100644
--- a/a.c
+++ b/a.c
@@ -1,2 +1,2 @@
 one
-two
+fixed
"""


def test_patch_applies_exact_context_and_rejects_drift(codec):
    files = {"a.c": (0o100644, b"one\ntwo\n")}
    receipt = codec.apply_patch(files, PATCH)
    assert files["a.c"][1] == b"one\nfixed\n"
    assert receipt[0]["path"] == "a.c"
    with pytest.raises(ValueError, match="context"):
        codec.apply_patch(files, PATCH)
    with pytest.raises(ValueError):
        codec.apply_patch({"a.c": (0o100644, b"one\ntwo\n")}, PATCH.replace(b"@@ -1,2", b"@@ -1,3"))
    with pytest.raises(ValueError):
        codec.apply_patch(files, PATCH.replace(b"a/a.c", b"a/../escape"))


@pytest.mark.parametrize("entries", [
    [("../escape", b"x", 0o100644)],
    [("link", b"outside", 0o120777)],
    [("A", b"x", 0o100644), ("a", b"x", 0o100644)],
])
def test_vendor_zip_rejects_unsafe_members(codec, tmp_path, entries):
    path = tmp_path / "vendor.zip"
    path.write_bytes(zip_bytes(entries))
    with pytest.raises(ValueError):
        codec.read_vendor(path, {"sha256": digest(path.read_bytes()), "bytes": path.stat().st_size})


def fixture_inputs(codec, tmp_path, monkeypatch):
    patches = {"patches/ffmpeg/.patches": b"fix.patch\n", "patches/ffmpeg/fix.patch": PATCH,
               "LICENSE": b"fictional license\n", "DEPS": b"fictional pins\n",
               "build/args/release.gn": b"fictional release\n"}
    sources = {"electron": patches, "ffmpeg": {"a.c": b"one\ntwo\n", "LICENSE": b"fixture\n"},
               "opus": {"COPYING": b"fixture opus\n"}, "chromium_build": {"BUILD.gn": b"fixture\n"},
               "generate_stubs": {"generate_stubs.py": b"raise RuntimeError('must not run')\n"}}
    pins, inputs = {}, {}
    for key, bodies in sources.items():
        path = tmp_path / (key + ".tar.gz")
        path.write_bytes(tar_bytes([(n, b, tarfile.REGTYPE) for n, b in bodies.items()]))
        pins[key] = {"sha256": digest(path.read_bytes()), "tree": codec.git_tree(
            {n: (0o100644, b) for n, b in bodies.items()}), "strip": "", "url": "https://example.invalid/fixture"}
        inputs[key] = str(path)
    dll = b"fictional DLL: never execute"
    path = tmp_path / "vendor.zip"
    path.write_bytes(zip_bytes([("version", b"fixture", 0o100644), ("ffmpeg.dll", dll, 0o100644),
                                ("LICENSE", b"fictional", 0o100644),
                                ("LICENSES.chromium.html", b"fictional credits", 0o100644)]))
    monkeypatch.setattr(codec, "SOURCE_PINS", pins)
    monkeypatch.setattr(codec, "VENDOR_PIN", {"version": "fixture", "archive": "fixture.zip", "sha256": digest(path.read_bytes()),
                        "bytes": path.stat().st_size, "dll_sha256": digest(dll), "dll_bytes": len(dll)})
    release_pin = tmp_path / "release.mjs"
    release_pin.write_text("export const windowsElectronRelease = Object.freeze({" +
                           ",".join(f"{k}: '{codec.VENDOR_PIN[k]}'" for k in ("version", "archive", "sha256")) + "});")
    monkeypatch.setattr(codec, "RELEASE_PIN_PATH", release_pin)
    deps = tmp_path / "DEPS"
    deps.write_bytes(b"fictional chromium deps\n")
    monkeypatch.setattr(codec, "DEPS_SHA256", digest(deps.read_bytes()))
    inputs.update(vendor_zip=str(path), chromium_deps=str(deps))
    return inputs


def test_assembly_is_deterministic_bound_and_honest(codec, tmp_path, monkeypatch):
    inputs = fixture_inputs(codec, tmp_path, monkeypatch)
    first = codec.build(inputs, tmp_path / "one")
    second = codec.build(inputs, tmp_path / "two")
    assert first == second
    assert first["vendor"]["dll_sha256"] == codec.VENDOR_PIN["dll_sha256"]
    assert first["status"]["effective_ffmpeg_source"] == "reproduced"
    assert first["status"]["build_input_closure"] == "unresolved"
    assert first["status"]["binary_rebuilt"] is False
    with zipfile.ZipFile(tmp_path / "one" / first["bundle"]["file"]) as bundle:
        assert bundle.read("src/third_party/ffmpeg/a.c") == b"one\nfixed\n"
        assert bundle.read("src/third_party/opus/COPYING") == b"fixture opus\n"
        assert "RECIPE.md" in bundle.namelist()
        inventory = json.loads(bundle.read("FILES.json"))
        assert inventory["src/third_party/ffmpeg/a.c"]["sha256"] == digest(b"one\nfixed\n")
        assert all("ffmpeg.dll" != n for n in bundle.namelist())
    with pytest.raises(FileExistsError):
        codec.build(inputs, tmp_path / "one")


def test_bad_input_or_patch_does_not_create_output(codec, tmp_path, monkeypatch):
    inputs = fixture_inputs(codec, tmp_path, monkeypatch)
    path = Path(inputs["ffmpeg"])
    path.write_bytes(b"tampered")
    with pytest.raises(ValueError):
        codec.build(inputs, tmp_path / "absent")
    assert not (tmp_path / "absent").exists()


def test_local_inputs_must_be_regular_files(codec, tmp_path):
    with pytest.raises(ValueError):
        codec.checked_bytes(tmp_path, "0" * 64)


def test_changed_current_release_pin_blocks_assembly(codec, tmp_path, monkeypatch):
    inputs = fixture_inputs(codec, tmp_path, monkeypatch)
    codec.RELEASE_PIN_PATH.write_text(codec.RELEASE_PIN_PATH.read_text().replace("fixture.zip", "other.zip"))
    with pytest.raises(ValueError, match="drifted"):
        codec.build(inputs, tmp_path / "absent")
    assert not (tmp_path / "absent").exists()


def test_pinned_patch_bytes_and_effective_context_both_matter(codec, tmp_path, monkeypatch):
    inputs = fixture_inputs(codec, tmp_path, monkeypatch)
    path = Path(inputs["electron"])
    path.write_bytes(tar_bytes([("patches/ffmpeg/.patches", b"fix.patch\n", tarfile.REGTYPE),
        ("patches/ffmpeg/fix.patch", PATCH.replace(b"two", b"drifted"), tarfile.REGTYPE)]))
    # Even when a fictional supplier repins the new patch archive, context must match.
    codec.SOURCE_PINS["electron"].update(sha256=digest(path.read_bytes()), tree=codec.git_tree({
        "patches/ffmpeg/.patches": (0o100644, b"fix.patch\n"),
        "patches/ffmpeg/fix.patch": (0o100644, PATCH.replace(b"two", b"drifted"))}))
    with pytest.raises(ValueError, match="context"):
        codec.build(inputs, tmp_path / "absent")
    assert not (tmp_path / "absent").exists()


def test_vendor_dll_digest_must_match_even_when_archive_is_repinned(codec, tmp_path, monkeypatch):
    inputs = fixture_inputs(codec, tmp_path, monkeypatch)
    codec.VENDOR_PIN["dll_sha256"] = "0" * 64
    with pytest.raises(ValueError, match="ffmpeg.dll"):
        codec.build(inputs, tmp_path / "absent")
    assert not (tmp_path / "absent").exists()


def test_archive_rejects_wrong_root_prefix(codec, tmp_path):
    path = tmp_path / "wrong.tar.gz"
    path.write_bytes(tar_bytes([("other/a", b"x", tarfile.REGTYPE)]))
    with pytest.raises(ValueError, match="prefix"):
        codec.read_archive(path, {"sha256": digest(path.read_bytes()), "strip": "expected"})
