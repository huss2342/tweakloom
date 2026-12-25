# Tweakloom desktop app

Local Electron library and native trainer interface. Open the prepared app through
**Tweakloom.exe** at the project root. Build first when the app files are missing.
[build.cmd](../../build.cmd)

## Navigation

The app's features are trainers and maps. It opens **My Games**. **Trainers**,
**Map Library**, and **My Maps** are separate destinations. The native title matches the active library tab.
Game cards show installed status and manual-control counts. Game details have
keyboard-accessible Trainers, Maps and Details tabs. Search matches titles, short
names worked out from them, the built-in list in `src/trainerctl/ui/game-aliases.json`
and the user's own alt names (Details › Also known as, `desktop/game-aliases.cjs`).
The developer dashboard remains in the native View menu. Shortcuts Ctrl+1 through
Ctrl+4 open the library views; Ctrl+5 opens the dashboard.

My Games scans Steam's fixed registry/library metadata inside the app. Copied
generated installation claims are discarded before display; current local
discovery supplies My Games, My Maps and installed badges. My Games shows only
matched titles with trainers or maps. Matching uses
exact normalized names, so different editions are not silently merged. My Maps
contains maps for detected installations. Other launchers are not scanned.
Missing Steam is an empty library; incomplete or unreadable metadata clears
installed claims and shows a discovery error. No game contents are inspected.
Choose **Rescan installed games**, native **View > Refresh installed games**, or
**View > Reload** to discover local changes without Python or Node on PATH.
Native refresh/reload preserves the current validated file, route and title.

## Trainers, controls and overlay

A game page lists every trainer for the game in its **Trainers** section: the
store's trainer from the library, and trainers added with **+ Add trainer** or
copied into `Trainers/<game>/<trainer>/` (Git-ignored; an older `Mods/` folder is
moved there once, never overwriting). **Make my copy** makes an
**Editable · copy** of a Lua trainer or Cheat Engine table. Several trainers run
together; a write to memory another running trainer changed is asked first (Run
both anyway), and stopping a trainer undoes only its own changes. Lua trainers
are code-first Lua files, and **Arrange** sets the order, sections and hidden
controls without touching any trainer's files. Internal names still say `mod`
(`tweakloom:mods:*`, `tweakloomMods`, `modId`, `mod:` keys, `mod.json`). See the
[authoring guide](../../docs/trainer-controls-authoring.md) and the
[root README](../../README.md#running-trainers-together).

Game store selects one reference variant instead of merging duplicate controls.
Favorite controls individually; edit, unbind or reset their shortcut assignments;
save one-click values; freeze values of Lua trainers and Cheat Engine value entries.
Show overlay opens an owned floating window for the game's controls.
Ctrl+Shift+O then toggles it; overlay options change shortcut, opacity,
always-on-top and favorites filtering, and one-shot actions can auto-repeat.
Settings are workspace-local at `.workbench/library-preferences.json`; order,
sections and saved values at `.workbench/mod-layouts.json`. Both survive moving
the folder.

Main-process modules behind the game page:

| Module | Role |
| --- | --- |
| `trainer-group.cjs` | Several trainers on one game, one lane per trainer; stop one or all |
| `own-runtime.cjs`, `own-session.cjs` | Added Lua trainers on one shared own host per game process |
| `trainerlib-session.cjs` | DLL trainers |
| `ce-runtime.cjs`, `ce-session.cjs`, `ce-bridge.cjs`, `ce-bridge.lua` | Cheat Engine tables through the owner's own Cheat Engine ([bridge](../../docs/cheat-engine-bridge.md)) |
| `launch-only.cjs` | Programs that run on their own |
| `mods-ipc.cjs` | + Add trainer, the Trainers folder, sharing, copies and titles (through `tools/mod_store.py`) |
| `lua-watch.cjs` | Live reload of saved Lua |
| `process-fence.cjs` | One cleanup record per engine session and game process |
| `game-aliases.cjs`, `appearance.cjs`, `art-accent.cjs` | Alt names, themes, and accent colors from saved game art |
| `offline.cjs` | Refuses every network request in every session |

The sandboxed preload exposes `window.tweakloomLibrary`, `tweakloomControls`,
`tweakloomTrainer`, `tweakloomMods`, `tweakloomAliases` and `tweakloomAppearance`
(the setup page gets `tweakloomStartup`, and the overlay's own preload exposes `tweakloomOverlay`). Commands and payloads are
bounded and validated in the main process; the renderer receives no filesystem API
and never sends a path. `window.tweakloomTrainer` exposes fixed start/state/set/stop
operations using catalog control IDs. Choose Start game next to the game artwork to open the selected
installed Steam game through Steam, then choose Start trainer once it is open.
The additive startGame({titleId, variantId}) method accepts catalog IDs only;
launch does not require trainer files or activate a trainer. Other stores are
currently unsupported for automatic game launch.
Native readiness and correlated acknowledgements drive switches and overlay;
unknown and pending values never become optimistic On states. Foreground-only
shortcuts use a source-owned helper, preserve other applications' keys, and retire
with the session. Exact game version, trainer hash and process birth are checked.

## Setup and refresh

For a source build, use Windows x64 CPython 3.15 with the GIL, official Node 24.22.3 x64
with npm, MSVC 14.37 x64/x86 C++ tools and a Windows SDK. Run the commands from
the repository root. The developer CLI alone supports Python 3.11 or newer.

```powershell
& '.\build.cmd'
& '.\Tweakloom.exe'
```

A source checkout starts with an empty library. Put a compatible library you obtain
separately into `data/library/`. Choose **Build local library** or run
`build.cmd` to build its pages. The CLI also supports these steps:

```powershell
python -m trainerctl mirror-index config --set-root data/library
python -m trainerctl mirror-index build --maps deep
python -m trainerctl mirror-index browse
```

Choose **Start empty** on first launch to open My Games and add your own games.
Choose **Add a datapack** or **View › Manage downloads** to open a signed
torrent or browse an HTTPS catalog. Expand a game to choose individual maps
and trainers. Review the destination and download size before installing.
The separate `apps/datapack-sync/` companion handles HTTPS and approved peer
transfers. Opening a local torrent stays offline until you confirm the transfer.
The desktop and local refresh continue to use local files. [Datapack hosting guide](../../docs/project/DATAPACK_HOSTING.md)

The full browse command builds offline map pages and can take minutes on a large
index. `build.cmd` at the root refreshes the library pages (reusing unchanged index
units and map pages) and then rebuilds the app; `--no-refresh` and `--full-refresh`
skip or force the refresh. **Refresh Library.cmd** refreshes source catalog and
control metadata using the prepared maintenance runtime. [Refresh Library.cmd](../../tools/commands/Refresh%20Library.cmd)

Installation rescans run inside Electron. Press Ctrl+R to reload generated
pages while preserving the current destination.

When you have an independent archive hash, you can check the bytes of one local
PMTiles archive and its derived raster cache. [Verified map cache](../../docs/verified-map-cache.md)

The generated catalog keeps a permanent `.catalog-publish.lock` file. The OS
holds it while a build prepares and publishes the index and releases it when
the publisher exits.

Rerun **Refresh Library** after an interruption. A recognized journal lets the
refresh restore or complete the recorded catalog update. When recovery requests
inspection, keep the journal and existing catalog files.

Browsing stays offline; explicit trainer startup uses bundled Python for bounded
metadata/target checks, then source-owned native helpers and the imported engine.
Library data is owned in `data/library/`; the original research mirror location is not consulted at runtime. Missing generated pages
show setup guidance. Native arguments support `--workbench=<absolute directory>`
and `--view=catalog|my-games|maps|my-maps|dashboard`.
`TWEAKLOOM_WORKBENCH_USER_DATA_DIR` supplies an isolated absolute QA profile.
Source-only tests may set `TWEAKLOOM_WORKBENCH_TEST_STEAM_ROOTS` to a JSON array
of absolute fictional Steam roots. Packaged apps ignore this test override.
Default desktop profile and instance lock live inside `.workbench/desktop-profile/`,
so two copied workspaces open independently under the same Windows account.

## Build and portable export

Native helpers require the installed pinned MSVC 14.37 Windows toolchain for
development builds. Prepared copies include their helpers and need no compiler.

Run these from `apps/workbench`:

```powershell
npm run package:windows
npm run smoke:hardened
```

Builds live under ignored `.workbench/workbench-build/<uuid>/`. A development-only `current` junction remains available. Portable startup uses ordinary files in `app/` and does not depend on that junction. `latest.json` records hashes,
checkout-relative executable path and verified fuse settings; complete receipts
are published atomically. The build also prepares `app/` and compiles root
`Tweakloom.exe`; it remains unsigned. Preparation writes inside this checkout
only, archives previous runtime/launcher files, and never creates or replaces a
parent-folder executable. The launcher uses its own folder, regardless of the
checkout name or an unrelated child named `workbench`.

Portable preparation invokes `tools/prepare_maintenance.py` inside the unpublished
runtime. That builder requires Windows CPython 3.15, official Node 24.22.3 x64 and the pinned
`tools/maintenance-requirements.txt` dependencies. A missing verified desktop
build fails before replacing the current runtime or its maintenance tools.
Maintenance dependency failures also preserve the live app and launcher. Caught
publication failures archive failed output and restore the prior runnable pair.
Portable preparation binds the exact desktop receipt. Each checkout serializes
desktop selection, portable runtime replacement, and outer launcher replacement.
The next publisher checks any interrupted replacement and restores only the
recorded generation. Keep the journal and archive if recovery requests inspection.
Native preparation compiles `apps/trainerlib-host/` and `apps/trainer-input/`
inside that unpublished runtime. Only reviewed helper programs, own bootstrap
DLLs and receipts enter `app/native/`; fixture DLLs and original engine files
never enter that directory.

Check relocated startup with fictional data, an empty PATH, and the bundled
runtime and maintenance tools.

```powershell
python tools/portable_smoke.py
```

### Export runtime files

From the repository root:

```powershell
node apps/workbench/scripts/local-output.mjs export
```

This developer command exports the **runtime only**. It creates `.workbench/exports/workbench-<uuid>/` containing the reviewed
Electron runtime, executable, app ASAR, a launcher and a relative hash manifest.
Keep this folder together. A viewer copy needs a separately generated local
library supplied through `--workbench`. For a standalone copy, keep
`Tweakloom.exe`, `app/`, `src/`, and `tools/` together. With your own copies,
you can move your local settings and data too. Leave the library and added
trainers out of any public source or app package.

## Local output organization

Logs, builds, test evidence and exports belong in `.workbench/`. Reviewed old
logs, scratch and staging directories can be archived without deletion:

```powershell
node apps/workbench/scripts/local-output.mjs plan old.log
# Review the printed manifest, then apply its UUID filename:
node apps/workbench/scripts/local-output.mjs apply <uuid>.json
```

Only explicitly named top-level logs, `scratch-*` and `workbench-stage-*` qualify.
State, catalogs, profiles, caches and build trees are excluded. Apply rechecks
hashes and running processes, then moves selected entries into
`.workbench/archive/<uuid>/` with an in-progress/completed manifest. If interrupted,
inspect that manifest before retrying. Restore by moving an archived entry back
only when its original destination is absent.

## Checks and packaging boundary

```powershell
npm test
npm run test:portable
npm run test:ui
npm run smoke
npm run smoke:hardened
node --test tests/launch.integration.test.mjs
```

Tests use fictional fixtures; `smoke` checks the actual local catalog and map
assets. Hardened smoke checks the real executable externally with isolated
profiles and closes only its own child process. Instrumented builds are test-only
and never become `current`.

The unit command runs test files serially to keep unrelated fixture processes
from competing with short timing checks. Concurrency tests still run inside
their owning test files.

Windows CI builds the desktop candidate with `npm run package:windows -- --desktop-only`
in its scratch checkout. This skips the separate portable `app/` preparation.
The hardened smoke accepts an absolute fixture `.workbench` path after `--`.

The renderer is sandboxed with Node integration disabled and context isolation
enabled. A main-frame-only preload exposes `window.tweakloomLibrary` with two
fixed methods. `installedGames()` returns `{games, checked_utc, complete, error?}`.
`onInstalledGamesChanged(callback, onPending?)` returns an unsubscribe function.
The optional callback announces scan start with no arguments. Native menu refresh
updates a subscribed catalog in place and reloads older catalog pages. Game
rows contain only `app_id`, `name`, `store`; no paths or IPC event objects cross
the bridge. Discovery accepts no arguments; main validates sender, frame and
current generated browser file before serving each request. Concurrent scans
coalesce. Network, arbitrary navigation,
popups, subframes, downloads and permissions are denied. Packaging includes only
`desktop/main.cjs`, `desktop/policy.cjs`, `desktop/steam.cjs`,
`desktop/library-ipc.cjs`, the reviewed controls/native-trainer modules and preload,
allowlisted overlay assets, `shell/missing.html` and written package metadata.
The exact ASAR inputs live in `scripts/inputs.mjs`. No catalog, mirror, research,
tests, original DLLs or Node dependencies enter the ASAR.
Fuses disable Node/inspect bypasses and require ASAR loading.
Windows PE ASAR integrity is not independently verified.

## Current self-contained data contract

Raw data lives in `data/library/`. Settings and generated asset URLs are relative.
Local browsing and refresh read files from `data/library/` directly. A
separate local Sync tool can update the library if you already have it.
PMTiles raster archives become derived local tiles; legacy XYZ/TMS, explicit source
templates, category matching, initial view, resize and 512-pixel tile indexing have
regression coverage.
