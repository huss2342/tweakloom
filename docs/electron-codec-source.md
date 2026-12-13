# Electron 44.11.5 codec source candidate

`tools/prepare_electron_codec_source.py` assembles local source inputs for the
**standard Electron 44.11.5 Windows x64** `ffmpeg.dll`. Default invocation prints
a JSON plan and performs no input reads, network requests or writes. Explicit
build mode verifies local bytes and creates a new output directory. It never
downloads, installs, compiles, runs downloaded scripts or starts Electron.

The result reproduces the effective FFmpeg source tree from the pinned base and
all five ordered Electron FFmpeg patches. It includes known build inputs and a
recipe. **The candidate is not a standalone buildable Chromium checkout.** The
complete effective build graph, toolchain/profile bytes and binary rebuild remain
unresolved. The manifest records these distinctions; source lineage does not
establish that a rebuilt DLL matches the vendor DLL.

## Exact binary and source bindings

| Input | Exact identity |
| --- | --- |
| Standard vendor ZIP | `electron-v44.11.5-win32-x64.zip`, 158,322,092 bytes; SHA-256 `2938040ee81382bb8a99954425a316fee17f23d55f5be0ef413275f7e793c8af` |
| Selected `ffmpeg.dll` | 3,113,472 bytes; SHA-256 `797dee858331dd0bbe3cfebdf3f7d3b129927665b780ae2f341ef6e275710dcd` |
| Electron commit | `70a742c4541d13ad71d4258720b5bb89b9b78710`; tree `725ab47e537833a84b8948b1bd31236ac38a756d` |
| Chromium commit | `92a6f15143569cf59b340472d0b5030465d95722` (`152.0.7977.169`) |
| FFmpeg base commit | `2b68d2babae73714846961fb0ee47e3b3d2e39a9`; tree `c60e6b597c312801ce91d81110442d40fbf4d672` |
| Effective patched FFmpeg tree | `d5b29e9d4fb006a2ddf41987b22dcc384304f1e1` |
| Chromium Opus subtree | `3c15a5719ecbcbbe1178633e7ef0d85677b1c2b2` at the Chromium commit above |
| Chromium `build/` base subtree | `9f0de54ea904b8016003de9821025cbbb03304f1` |
| Chromium `tools/generate_stubs/` subtree | `91d98296a6b8da9796d0ae112fd216a584fa7bb6` |

Primary evidence: [Electron commit/tree](https://api.github.com/repos/electron/electron/git/commits/70a742c4541d13ad71d4258720b5bb89b9b78710),
[Electron DEPS](https://github.com/electron/electron/blob/70a742c4541d13ad71d4258720b5bb89b9b78710/DEPS),
[Chromium DEPS](https://chromium.googlesource.com/chromium/src/+/92a6f15143569cf59b340472d0b5030465d95722/DEPS),
[FFmpeg base](https://chromium.googlesource.com/chromium/third_party/ffmpeg/+/2b68d2babae73714846961fb0ee47e3b3d2e39a9),
[ordered patches](https://github.com/electron/electron/blob/70a742c4541d13ad71d4258720b5bb89b9b78710/patches/ffmpeg/.patches),
[Chromium build tree](https://chromium.googlesource.com/chromium/src/+/92a6f15143569cf59b340472d0b5030465d95722/build/?format=JSON),
[export-generator tree](https://chromium.googlesource.com/chromium/src/+/92a6f15143569cf59b340472d0b5030465d95722/tools/generate_stubs/?format=JSON).
The prior supplier review independently verified the standard ZIP's Sigstore
attestation. This assembler verifies archive/DLL bytes; it does not repeat that
signature verification.

Historical 44.11.4 evidence supplies the same FFmpeg and Opus base archives. Its
Electron snapshot and four-patch result do not represent 44.11.5. This tool uses
the new Electron snapshot, including `cherry-pick-42a2a7a2b2ce.patch` (SHA-256
`b12751781fd75accd298bb60b0fa8e0cd165d6926b39ae67c808f84183bfb4a9`).
The separately released Chromium-branded FFmpeg archive is a different binary.

## Offline use

```powershell
python -B tools/prepare_electron_codec_source.py
python -B tools/prepare_electron_codec_source.py --build --inputs .workbench/codec-inputs.json --output .workbench/codec-candidate-UNIQUE
```

Input map contains exactly these keys, each pointing to an existing ordinary local
file. Relative paths resolve against the process working directory. Keep this
machine-local map ignored; its paths are never copied into the output manifest.

```json
{
  "vendor_zip": "LOCAL/electron-v44.11.5-win32-x64.zip",
  "electron": "LOCAL/electron.tar.gz",
  "ffmpeg": "LOCAL/ffmpeg.tar.gz",
  "opus": "LOCAL/chromium-opus.tar.gz",
  "chromium_build": "LOCAL/chromium-build.tar.gz",
  "generate_stubs": "LOCAL/chromium-generate-stubs.tar.gz",
  "chromium_deps": "LOCAL/chromium-DEPS"
}
```

PLAN lists source URLs, compressed sizes, raw SHA-256 values and expected Git tree
IDs. These pins identify the retained archive bytes; a newly generated archive
with identical source but different compression metadata intentionally fails the
raw digest check. Reconcile its custody before changing pins. No network option
exists. Read already-retained supplier archives instead of downloading them again.

BUILD also reads the shared `tools/electron-windows-release.mjs` pin as text and
rejects version/archive/digest drift. Source archive hashes and reconstructed Git
trees bind every patch byte. Hunks require complete, unique matching context;
offsets are recorded, and fuzzy context matching is unsupported. Archive members
are read into bounded memory without filesystem extraction. Links, reparse-point
input paths, special files, duplicate/case-colliding paths, traversal and unsafe
Windows names are rejected. Source archives are capped at 100 MiB compressed,
256 MiB expanded and 30,000 members each. The existing supplier ZIP has a separate
200 MiB compressed read limit.

Output parent must already exist and contain no links/reparse points. Output
directory must be new. Validation failures precede directory creation. An I/O
failure during ZIP writing may leave a partial directory; preserve its evidence
and select another new output name. Existing outputs are never overwritten.

Outputs:

- `electron-44.11.5-codec-source-candidate.zip`: deterministic member order,
  timestamps and modes. Byte identity assumes the same Python/zlib implementation.
- `manifest.json`: schema 1; exact vendor ZIP/DLL pins, source hashes/trees/sizes,
  ordered patch receipts, effective FFmpeg tree, assembler/shared-pin hashes,
  explicit status/gaps, and `bundle.{file,bytes,sha256}`.

ZIP includes complete patched FFmpeg and Opus source, selected Electron patch,
build, script, workflow and development text inputs, unpatched Chromium `build/`,
export-generator source, exact Chromium DEPS and vendor notices. It also carries
the offline assembler and selected shared vendor pin, `RECIPE.md`, `INPUTS.json`
and `FILES.json`. `FILES.json` hashes and records modes/sizes of every other ZIP
member. Source scripts are included as bytes and never executed. The supplier's
DLL/executables and Electron test binary fixtures are excluded from the candidate.

## Caller verification and remaining build evidence

Before integrating locally, hash the raw external manifest, compare its vendor
ZIP/DLL pins with the actual selected runtime, then check the bundle's raw size
and SHA-256. Within the ZIP, verify `FILES.json` against
`manifest.inventory.sha256`, reject unsafe/unexpected paths and compare every
listed member's raw bytes, size and mode. Check no unlisted members exist except
`FILES.json`. `INPUTS.json` must agree with the external manifest's source, vendor,
patch, tree and status fields. Keep the resulting source ZIP and manifest together.

The pinned standard recipe imports `release` for Windows x64, uses Chrome branding,
proprietary codecs and component FFmpeg, and builds `electron:release_build`.
The included FFmpeg BUILD.gn selects generated Chrome/win/x64 configurations,
uses Opus and NASM, and generates Windows exports with `generate_stubs.py`.
[Standard recipe](https://github.com/electron/electron/blob/70a742c4541d13ad71d4258720b5bb89b9b78710/build/args/release.gn),
[common args](https://github.com/electron/electron/blob/70a742c4541d13ad71d4258720b5bb89b9b78710/build/args/all.gn),
[vendor Windows workflow](https://github.com/electron/electron/blob/70a742c4541d13ad71d4258720b5bb89b9b78710/.github/workflows/windows-publish.yml),
[FFmpeg build](https://chromium.googlesource.com/chromium/third_party/ffmpeg/+/2b68d2babae73714846961fb0ee47e3b3d2e39a9/BUILD.gn).

Missing technical artifacts remain explicit:

- Complete relevant Chromium patch application and effective GN/Ninja/object
  closure, including generated `args.gn` and compiler/linker commands.
- Remaining root/buildtools/third_party/tool sources, compiler/toolchain/SDK and
  exact PGO bytes. The recipe records known pins and includes the exact Electron
  PGO state file; it does not supply those absent bytes.
- An actual rebuilt DLL and comparison against the selected vendor DLL.

The retained vendor Actions inventory lists `generated_artifacts_win_x64` at
520,106,202 bytes, above this task's 100 MiB/archive budget; its contents were not
downloaded or inferred. No complete-corresponding-source or binary-equivalence
claim is made. Packaging, source-access-link integration and publication remain
the parent task's responsibility.

Focused verification uses fictional sources only:

```powershell
python -B -m pytest tests/test_electron_codec_source.py -q -p no:cacheprovider --basetemp=.workbench/codec-tests-UNIQUE
```
