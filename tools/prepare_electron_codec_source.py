"""Assemble bounded, pinned codec source inputs. Offline; never run source code.

Default invocation only describes the plan. --build needs caller-selected local
archives and a new output directory. This is not a complete Chromium checkout or
proof of binary reproduction. See docs/electron-codec-source.md for provenance.
"""
from __future__ import annotations

import argparse
import hashlib
import io
import json
from pathlib import Path
import re
import stat
import tarfile
import zipfile


ELECTRON = "70a742c4541d13ad71d4258720b5bb89b9b78710"
CHROMIUM = "92a6f15143569cf59b340472d0b5030465d95722"
FFMPEG = "2b68d2babae73714846961fb0ee47e3b3d2e39a9"
VENDOR_PIN = {
    "version": "44.11.5", "archive": "electron-v44.11.5-win32-x64.zip",
    "sha256": "2938040ee81382bb8a99954425a316fee17f23d55f5be0ef413275f7e793c8af",
    "bytes": 158322092, "dll_bytes": 3113472,
    "dll_sha256": "797dee858331dd0bbe3cfebdf3f7d3b129927665b780ae2f341ef6e275710dcd",
}
SOURCE_PINS = {
    "electron": {
        "bytes": 21996164,
        "commit": ELECTRON, "tree": "725ab47e537833a84b8948b1bd31236ac38a756d",
        "sha256": "403b0eab3344d10e83051f58c7af1f53aeb69d32b0c9ba3ea713d149a21c0908",
        "strip": f"electron-{ELECTRON}",
        "url": f"https://codeload.github.com/electron/electron/tar.gz/{ELECTRON}",
    },
    "ffmpeg": {
        "bytes": 18820151,
        "commit": FFMPEG, "tree": "c60e6b597c312801ce91d81110442d40fbf4d672",
        "sha256": "2ba406aaaedacdc3434b1e55bfb255814893aa00d71daad5f2695f53e15ae5ea",
        "strip": "", "url": f"https://chromium.googlesource.com/chromium/third_party/ffmpeg/+archive/{FFMPEG}.tar.gz",
    },
    "opus": {
        "bytes": 4258735,
        "commit": CHROMIUM, "tree": "3c15a5719ecbcbbe1178633e7ef0d85677b1c2b2",
        "sha256": "c692e6c7b8315a7a027838d2e75896ce7dcd7297b54e339c40e9a62990e17e83",
        "strip": "", "url": f"https://chromium.googlesource.com/chromium/src/+archive/{CHROMIUM}/third_party/opus.tar.gz",
    },
    "chromium_build": {
        "bytes": 1924729,
        "commit": CHROMIUM, "tree": "9f0de54ea904b8016003de9821025cbbb03304f1",
        "sha256": "22faa6884428e4000ead07e5b794c9bd0b6d28f1822dd44197ca5e90e3c4deed",
        "strip": "", "url": f"https://chromium.googlesource.com/chromium/src/+archive/{CHROMIUM}/build.tar.gz",
    },
    "generate_stubs": {
        "bytes": 15200,
        "commit": CHROMIUM, "tree": "91d98296a6b8da9796d0ae112fd216a584fa7bb6",
        "sha256": "a59e277fa7b9c08d43e4cdd74f46151ee44ab760ec8aa4387411c329b97705ca",
        "strip": "", "url": f"https://chromium.googlesource.com/chromium/src/+archive/{CHROMIUM}/tools/generate_stubs.tar.gz",
    },
}
DEPS_SHA256 = "a4ff0cc771d64b1951767c7d54301d643cfb59df122b3e7e9904169547216704"
RELEASE_PIN_PATH = Path(__file__).with_name("electron-windows-release.mjs")
MAX_ARCHIVE = 100 * 1024**2
MAX_EXPANDED = 256 * 1024**2
MAX_FILE = 64 * 1024**2
MAX_FILES = 30000
STATUS = {"effective_ffmpeg_source": "reproduced", "build_input_closure": "unresolved",
          "binary_rebuilt": False, "vendor_binary_correspondence": "source-lineage-only"}
GAPS = [
    "Effective GN args, Ninja target/dependency/object closure and compile/link commands were not captured.",
    "Chromium build subtree is the unpatched base. Full Electron Chromium patch series is included, not applied to a complete Chromium tree.",
    "Remaining Chromium root/buildtools/third_party/tool dependencies (including NASM and LLVM), Windows SDK/toolchain and PGO bytes are absent.",
    "No vendor DLL was rebuilt or compared with a rebuilt DLL. Source lineage is not proof of binary equivalence.",
]


def sha256(body: bytes) -> str:
    return hashlib.sha256(body).hexdigest()


def json_bytes(value) -> bytes:
    return (json.dumps(value, indent=2, sort_keys=True) + "\n").encode()


def safe_path(name: str) -> str:
    """Closed portable relative path, also safe for Windows extraction later."""
    if not name or "\\" in name or any(ord(c) < 32 for c in name):
        raise ValueError(f"Unsafe archive path: {name!r}")
    for part in name.split("/"):
        if (part in ("", ".", "..") or part.endswith((" ", "."))
                or any(c in part for c in ':*?"<>|')
                or re.fullmatch(r"(?i:con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\..*)?", part)):
            raise ValueError(f"Unsafe archive path: {name!r}")
    return name


def regular_path(path: Path) -> Path:
    path = Path(path).absolute()
    for parent in (path, *path.parents):
        # Junctions and other Windows reparse points are links for this contract.
        info = parent.lstat()
        if stat.S_ISLNK(info.st_mode) or getattr(info, "st_file_attributes", 0) & 0x400:
            raise ValueError("Local input/output path contains a link or reparse point")
    if not path.is_file():
        raise ValueError("Local input must be a regular file")
    return path


def checked_bytes(path: Path, expected: str, limit: int = MAX_ARCHIVE) -> bytes:
    path = regular_path(path)
    if path.stat().st_size > limit:
        raise ValueError("Input size limit exceeded")
    with path.open("rb") as stream:
        body = stream.read(limit + 1)
    if len(body) > limit:
        raise ValueError("Input size limit exceeded")
    if sha256(body) != expected:
        raise ValueError(f"SHA-256 mismatch for {path.name}")
    return body


def git_object(kind: str, body: bytes) -> bytes:
    return hashlib.sha1(kind.encode() + b" " + str(len(body)).encode() + b"\0" + body).digest()


def git_tree(files: dict[str, tuple[int, bytes]]) -> str:
    root = {}
    for name, entry in files.items():
        node = root
        parts = safe_path(name).split("/")
        for part in parts[:-1]:
            node = node.setdefault(part, {})
        node[parts[-1]] = entry

    def tree(node):
        chunks = []
        for name, value in sorted(node.items(), key=lambda item: (item[0] + ("/" if isinstance(item[1], dict) else "")).encode()):
            mode, oid = (0o40000, tree(value)) if isinstance(value, dict) else (value[0], git_object("blob", value[1]))
            chunks.append(f"{mode:o} ".encode() + name.encode() + b"\0" + oid)
        return git_object("tree", b"".join(chunks))
    return tree(root).hex()


def claim_path(name: str, directory: bool, seen: dict):
    parts = safe_path(name).split("/")
    for index in range(len(parts)):
        prefix = "/".join(parts[:index + 1])
        leaf = index == len(parts) - 1
        desired_dir = not leaf or directory
        previous = seen.get(prefix.casefold())
        if previous:
            old_name, old_dir, explicit = previous
            if old_name != prefix or (leaf and explicit):
                raise ValueError("Duplicate or case-colliding archive path")
            if not old_dir or not desired_dir:
                raise ValueError("Archive file/directory path collision")
        seen[prefix.casefold()] = (prefix, desired_dir, leaf or bool(previous and previous[2]))


def read_archive(path: Path, pin: dict) -> dict[str, tuple[int, bytes]]:
    body = checked_bytes(path, pin["sha256"])
    if "bytes" in pin and len(body) != pin["bytes"]:
        raise ValueError("Source archive size mismatch")
    files, seen = {}, {}
    total = 0
    prefix = pin.get("strip", "")
    with tarfile.open(fileobj=io.BytesIO(body), mode="r:gz") as archive:
        for index, member in enumerate(archive):
            if index >= MAX_FILES:
                raise ValueError("Archive member count limit exceeded")
            if not (member.isdir() or member.isfile()) or member.issparse():
                raise ValueError("Archive requires regular files/directories; links and special types rejected")
            name = member.name.rstrip("/") if member.isdir() else member.name
            safe_path(name)
            claim_path(name, member.isdir(), seen)
            if prefix:
                if name == prefix and member.isdir():
                    continue
                if not name.startswith(prefix + "/"):
                    raise ValueError("Archive prefix mismatch")
                name = name[len(prefix) + 1:]
            if member.isdir():
                continue
            total += member.size
            if member.size > MAX_FILE or total > MAX_EXPANDED:
                raise ValueError("Archive expansion limit exceeded")
            data = archive.extractfile(member).read(MAX_FILE + 1)
            if len(data) != member.size:
                raise ValueError("Archive file length mismatch")
            files[name] = (0o100755 if member.mode & 0o111 else 0o100644, data)
    if not files:
        raise ValueError("Empty source archive")
    if pin.get("tree") and git_tree(files) != pin["tree"]:
        raise ValueError("Git tree mismatch")
    return files


def read_vendor(path: Path, pin: dict) -> dict[str, bytes]:
    body = checked_bytes(path, pin["sha256"], 200 * 1024**2)
    if len(body) != pin["bytes"]:
        raise ValueError("Vendor ZIP size mismatch")
    selected, seen = {}, {}
    total = 0
    with zipfile.ZipFile(io.BytesIO(body)) as archive:
        for member in archive.infolist():
            name = member.filename.rstrip("/") if member.is_dir() else member.filename
            claim_path(name, member.is_dir(), seen)
            mode = member.external_attr >> 16
            if stat.S_IFMT(mode) not in (0, stat.S_IFREG, stat.S_IFDIR) or member.flag_bits & 1:
                raise ValueError("Vendor ZIP contains link/special/encrypted member")
            total += member.file_size
            if len(seen) > MAX_FILES or member.file_size > 512 * 1024**2 or total > 1024**3:
                raise ValueError("Vendor ZIP expansion limit exceeded")
            if name in ("version", "ffmpeg.dll", "LICENSE", "LICENSES.chromium.html"):
                selected[name] = archive.read(member)
    if selected.get("version", b"").decode().strip() != pin["version"]:
        raise ValueError("Vendor version mismatch")
    dll = selected.get("ffmpeg.dll", b"")
    if len(dll) != pin["dll_bytes"] or sha256(dll) != pin["dll_sha256"]:
        raise ValueError("Vendor ffmpeg.dll mismatch")
    if not all(selected.get(name) for name in ("LICENSE", "LICENSES.chromium.html")):
        raise ValueError("Vendor notices missing")
    return selected


def apply_patch(files: dict[str, tuple[int, bytes]], patch: bytes) -> list[dict]:
    """Apply only existing-file unified diffs, exact unique context, no fuzz.

    Relocated exact hunks are allowed (upstream's ordered patches use offsets).
    No shell, Git config, filters, downloaded scripts or patch programs run.
    """
    lines = patch.splitlines(keepends=True)
    index, receipts = 0, []
    while index < len(lines):
        if not lines[index].startswith(b"diff --git "):
            index += 1
            continue
        header = re.fullmatch(rb"diff --git a/(\S+) b/(\S+)\n", lines[index])
        if not header or header[1] != header[2]:
            raise ValueError("Unsupported patch path/rename")
        name = safe_path(header[1].decode("utf-8"))
        if name not in files:
            raise ValueError("Patch target absent")
        mode, before = files[name]
        source = before.splitlines(keepends=True)
        index += 1
        while index < len(lines) and not lines[index].startswith((b"@@ ", b"diff --git ")):
            if lines[index].startswith((b"--- ", b"+++ ")):
                expected = (b"--- a/" if lines[index].startswith(b"--- ") else b"+++ b/") + name.encode() + b"\n"
                if lines[index] != expected:
                    raise ValueError("Patch file header mismatch")
            elif not lines[index].startswith(b"index "):
                raise ValueError("Unsupported patch metadata")
            index += 1
        hunks, floor = [], 0
        while index < len(lines) and lines[index].startswith(b"@@ "):
            match = re.match(rb"@@ -(\d+)(?:,(\d+))? \+(\d+)(?:,(\d+))? @@", lines[index])
            if not match:
                raise ValueError("Invalid patch hunk")
            old_count, new_count = int(match[2] or b"1"), int(match[4] or b"1")
            index += 1
            old, new = [], []
            while index < len(lines) and lines[index][:1] in (b" ", b"+", b"-"):
                line = lines[index]
                if line[:1] in (b" ", b"-"):
                    old.append(line[1:])
                if line[:1] in (b" ", b"+"):
                    new.append(line[1:])
                index += 1
            if len(old) != old_count or len(new) != new_count or not old:
                raise ValueError("Patch hunk count mismatch or unsupported empty context")
            positions = [i for i in range(floor, len(source) - len(old) + 1) if source[i:i + len(old)] == old]
            if len(positions) != 1:
                raise ValueError("Patch context absent or ambiguous")
            position = positions[0]
            source[position:position + len(old)] = new
            floor = position + len(new)
            hunks.append({"line": position + 1, "declared_old_line": int(match[1])})
        if not hunks:
            raise ValueError("Patch has no supported hunks")
        after = b"".join(source)
        files[name] = mode, after
        receipts.append({"path": name, "before_sha256": sha256(before), "after_sha256": sha256(after), "hunks": hunks})
    if not receipts:
        raise ValueError("Patch has no supported file changes")
    return receipts


def check_release_pin():
    body = regular_path(RELEASE_PIN_PATH).read_bytes()
    text = body.decode("utf-8")
    match = re.search(r"export const windowsElectronRelease = Object\.freeze\(\{(.*?)\}\);", text, re.S)
    if not match:
        raise ValueError("Cannot read current shared Electron release pin")
    for key in ("version", "archive", "sha256"):
        value = re.findall(rf"\b{key}:\s*'([^']+)'", match[1])
        if value != [VENDOR_PIN[key]]:
            raise ValueError("Current shared Electron release pin drifted")
    return body


def recipe() -> bytes:
    return (f"""# Electron {VENDOR_PIN['version']} standard Windows x64 codec source candidate

Status: effective FFmpeg source reproduced locally from the pinned base and the
ordered Electron FFmpeg patch series. Build input closure remains unresolved.
No vendor binary rebuild or binary-equivalence proof has been performed.

Layout:
- src/third_party/ffmpeg: complete pinned FFmpeg tree with ordered Electron patches.
- src/third_party/opus: complete pinned Chromium Opus subtree, with its notices.
- src/electron: selected pinned patch/build/script/workflow/development text inputs.
- base/chromium-build: complete UNPATCHED Chromium build subtree.
- src/tools/generate_stubs: pinned Windows ffmpeg.def export generator sources.
- inputs/chromium-DEPS: exact pinned Chromium dependency declarations.
- notices/: selected supplier runtime notices. No vendor DLL/executable included.
- INPUTS.json, FILES.json: lineage/patch receipts and raw byte/mode inventory.
- assembly/: exact offline assembler and selected shared vendor pin. To assemble
  again, supply the same raw archives and Chromium DEPS via a local path map:
  python -B assembly/prepare_electron_codec_source.py --build --inputs paths.json
    --output NEW_EXISTING_PARENT/new-candidate

Source/build recipe (record only; assembler executes none of these steps):
1. In a separate complete checkout, select Electron {ELECTRON}, Chromium
   {CHROMIUM}, FFmpeg {FFMPEG}. Use the supplied DEPS and ordered patches/config.json
   with Electron's script/apply_all_patches.py. Do not patch the already-patched
   FFmpeg tree again. Apply the complete relevant Chromium dependency patches.
2. The pinned vendor workflow imports release for win/x64, initializes out/Default
   with --import release --target-cpu x64 --remote-build siso and builds
   electron:release_build. Inspect the included workflow/actions for exact commands.
   Standard release uses Chrome branding, proprietary_codecs=true,
   is_component_ffmpeg=true, is_component_build=false and is_official_build=true.
   The separate ffmpeg.gn/Chromium-branded release is a different DLL.
3. Supply the missing pinned build-tools/depot_tools, GN/Ninja/siso, NASM, LLVM,
   Windows SDK/toolchain, PGO and other dependency bytes; resolve the effective GN
   target //third_party/ffmpeg:ffmpeg and its Opus, assembly and export dependencies.
   Generate/retain args.gn, gn desc source/dependency output, Ninja commands and
   effective patches before calling any candidate build complete.
4. Build ffmpeg in that configured target graph. Preserve resulting ffmpeg.dll,
   its raw SHA-256, compiler/linker/object inventory and all comparison results.
   For an owned replacement experiment, stop the test app, preserve its original
   ffmpeg.dll, place the same-architecture replacement beside its executable, then
   test codec loading. Existing signed package/update proofs must be regenerated.

Known pins from retained primary source:
- Electron build-tools 3bf7c9f543348c03b7a0f2e265dd352d0f61c1ab.
- GN 641ace93dd9560e75e7add0d08f77b446fbb3b78; NASM 525a09a813be0f75b646ee93fc2a31c27b87d722.
- Historical source audit records Clang llvmorg-23-init-19482-g53d18800-1,
  Windows toolchain e66617bc68, SDK 10.0.26100.0; compiler script bytes are absent.
- Included exact Electron win-x64.pgo.txt is authoritative for profile name/hash.

Remaining technical gaps:
""" + "".join(f"- {gap}\n" for gap in GAPS)).encode()


def build(inputs: dict, output: Path) -> dict:
    if set(inputs) != set(SOURCE_PINS) | {"vendor_zip", "chromium_deps"}:
        raise ValueError("Input map must contain exactly the PLAN input keys")
    output = Path(output).absolute()
    if output.exists() or output.is_symlink():
        raise FileExistsError("Output must be a new directory")
    # Require an existing ordinary parent; never follow a junction to write.
    regular_path_parent = output.parent
    for parent in (regular_path_parent, *regular_path_parent.parents):
        info = parent.lstat()
        if not stat.S_ISDIR(info.st_mode) or getattr(info, "st_file_attributes", 0) & 0x400:
            raise ValueError("Output parent must be an existing ordinary directory")
    release_pin = check_release_pin()
    assembler = regular_path(Path(__file__)).read_bytes()
    vendor = read_vendor(Path(inputs["vendor_zip"]), VENDOR_PIN)
    components = {name: read_archive(Path(inputs[name]), pin) for name, pin in SOURCE_PINS.items()}
    deps = checked_bytes(Path(inputs["chromium_deps"]), DEPS_SHA256)
    electron, ffmpeg = components["electron"], components["ffmpeg"]
    series = electron["patches/ffmpeg/.patches"][1].decode().splitlines()
    patches = []
    for name in series:
        if not name or "/" in safe_path(name):
            raise ValueError("Invalid FFmpeg patch series")
        body = electron[f"patches/ffmpeg/{name}"][1]
        patches.append({"file": name, "sha256": sha256(body), "changes": apply_patch(ffmpeg, body)})
    if not patches or len(set(series)) != len(series):
        raise ValueError("Empty or duplicate FFmpeg patch series")
    files = {}
    for key, prefix in (("ffmpeg", "src/third_party/ffmpeg"), ("opus", "src/third_party/opus"),
                        ("chromium_build", "base/chromium-build"), ("generate_stubs", "src/tools/generate_stubs")):
        files.update({f"{prefix}/{name}": value for name, value in components[key].items()})
    omitted = []
    for name, value in electron.items():
        if name in ("LICENSE", "DEPS", "BUILD.gn", "electron.gni", ".gn") or name.startswith(
                ("patches/", "build/", "script/", ".github/", "docs/development/")):
            try:
                value[1].decode("utf-8")
                if b"\0" in value[1]:
                    raise ValueError("binary")
            except (UnicodeDecodeError, ValueError):
                omitted.append(name)
                continue
            files[f"src/electron/{name}"] = value
    files["inputs/chromium-DEPS"] = 0o100644, deps
    for name in ("LICENSE", "LICENSES.chromium.html"):
        files[f"notices/electron-{name}"] = 0o100644, vendor[name]
    files["assembly/prepare_electron_codec_source.py"] = 0o100644, assembler
    files["assembly/electron-windows-release.mjs"] = 0o100644, release_pin
    receipt = {"schema": 1, "vendor": VENDOR_PIN, "sources": SOURCE_PINS,
               "assembler_sha256": sha256(assembler), "release_pin_sha256": sha256(release_pin),
               "chromium_deps_sha256": DEPS_SHA256, "patches": patches,
               "effective_ffmpeg_tree": git_tree(ffmpeg), "status": STATUS,
               "gaps": GAPS, "electron_nontext_inputs_omitted": sorted(omitted)}
    files["INPUTS.json"] = 0o100644, json_bytes(receipt)
    files["RECIPE.md"] = 0o100644, recipe()
    inventory = {name: {"mode": f"{mode:o}", "bytes": len(body), "sha256": sha256(body)}
                 for name, (mode, body) in sorted(files.items())}
    files["FILES.json"] = 0o100644, json_bytes(inventory)
    output.mkdir()  # Validation above has no filesystem writes.
    filename = f"electron-{VENDOR_PIN['version']}-codec-source-candidate.zip"
    with zipfile.ZipFile(output / filename, "x", compression=zipfile.ZIP_DEFLATED, compresslevel=9) as archive:
        for name, (mode, body) in sorted(files.items()):
            info = zipfile.ZipInfo(safe_path(name), (1980, 1, 1, 0, 0, 0))
            info.create_system = 3
            info.external_attr = mode << 16
            info.compress_type = zipfile.ZIP_DEFLATED
            archive.writestr(info, body)
    bundle = (output / filename).read_bytes()
    manifest = {**receipt, "bundle": {"file": filename, "bytes": len(bundle), "sha256": sha256(bundle)},
                "inventory": {"file": "FILES.json", "sha256": sha256(files["FILES.json"][1]),
                              "files": len(files), "covers": "All ZIP members except FILES.json itself"}}
    with (output / "manifest.json").open("xb") as stream:
        stream.write(json_bytes(manifest))
    return manifest


def main(argv=None) -> int:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--build", action="store_true", help="Verify local inputs and create a new source candidate")
    parser.add_argument("--inputs", type=Path, help="JSON object mapping PLAN input keys to local paths")
    parser.add_argument("--output", type=Path, help="New directory beneath an existing ordinary parent")
    args = parser.parse_args(argv)
    if not args.build:
        print(json_bytes({"mode": "plan", "vendor": VENDOR_PIN, "sources": SOURCE_PINS,
                          "input_keys": sorted(set(SOURCE_PINS) | {"vendor_zip", "chromium_deps"}),
                          "binary_rebuilt": False, "network": False, "writes": False,
                          "gaps": GAPS}).decode(), end="")
        return 0
    if args.inputs is None or args.output is None:
        parser.error("--build requires --inputs and --output")
    try:
        path = regular_path(args.inputs)
        if path.stat().st_size > 65536:
            raise ValueError("Input map size limit exceeded")
        inputs = json.loads(path.read_text(encoding="utf-8"))
        if not isinstance(inputs, dict) or not all(isinstance(v, str) and v for v in inputs.values()):
            raise ValueError("Input map must be an object of nonempty local path strings")
        print(json_bytes(build(inputs, args.output)).decode(), end="")
    except (ValueError, OSError, KeyError, tarfile.TarError, zipfile.BadZipFile) as error:
        parser.exit(1, f"Source assembly failed: {error}\n")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
