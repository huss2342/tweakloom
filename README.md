<h1 align="center">Tweakloom</h1>

<p align="center">
  <strong>Trainers, maps and your own game mods.</strong><br>
  Trainer controls and offline maps on Windows. A portable workspace for your game mods and tools on Linux.
</p>

<p align="center">
  <a href="LICENSE"><img alt="License: MIT" src="https://img.shields.io/badge/license-MIT-2ea44f"></a>
  <img alt="Platform: Windows" src="https://img.shields.io/badge/platform-Windows-0078D6">
  <img alt="Platform: Linux" src="https://img.shields.io/badge/platform-Linux-52705E">
</p>

<p align="center">
  <img src="docs/media/demo.gif" width="960" alt="Tweakloom demo: searching the library by a short name, opening a game, running two of its trainers together, answering Run both anyway, arranging controls and switching to the light theme">
</p>
<p align="center"><sub>Every game, trainer and picture in these images is made up for the docs. <a href="docs/media/demo.mp4">Full-size video (MP4)</a></sub></p>

## What it does on Windows

- **Your games in one library.** My Games lists the Steam games on this PC that have trainers or maps in your library. Search finds a game by its name or a short name: "dir" finds *Dusk Isle Rescue*. You can add your own alt names too.
- **Several trainers per game, running together.** DLL trainer packages, Cheat Engine tables, Lua trainers and programs sit side by side on the game page. If two trainers would change the same value, Tweakloom asks you first.
- **Keys, favorites, saved values and an overlay.** Change any control's key, star favorites, save one-click values and freeze values. A floating overlay stays on top of the game (Ctrl+Shift+O) and can repeat one-shot actions for you.
- **Arrange.** Reorder controls, start your own sections and hide what you don't use, without touching any trainer's files.
- **Write trainers in Lua.** One Lua file declares a trainer's controls and memory locations. Problems show with their line numbers, and the game page updates when you save.
- **Cheat Engine tables run in your own Cheat Engine.** Tweakloom never ships, downloads or changes Cheat Engine.
- **Offline.** Tweakloom uses files on your PC. Get library data separately and refresh the local pages when it changes.
- **Maps and themes.** Offline maps for games in your library, five themes, accent colors, and game pages that can take their colors from the game's art.

## Screenshots

<table>
  <tr>
    <td width="50%"><img src="docs/media/game-page.png" alt="A game page with its banner, poster, trainer status and the Trainers section"><br><sub><b>Game page.</b> Start the store's trainer or any trainer you added.</sub></td>
    <td width="50%"><img src="docs/media/search-alt-name.png" alt="My Games filtered by the search dir: Dusk Isle Rescue first, labelled Matched alt name: DIR"><br><sub><b>Search by short name.</b> Best match first, with the alt name that matched.</sub></td>
  </tr>
  <tr>
    <td><img src="docs/media/mods.png" alt="The Trainers section: the store's DLL trainer, a third-party Lua trainer, a Cheat Engine table and a launch-only program"><br><sub><b>Trainers.</b> Several per game, each labelled with whose it is.</sub></td>
    <td><img src="docs/media/controls.png" alt="Controls grouped by section, with keys, favorite stars, On and Off switches, Freeze buttons and saved values"><br><sub><b>Controls.</b> Keys, favorites, saved values and Freeze.</sub></td>
  </tr>
  <tr>
    <td><img src="docs/media/add-mod.png" alt="The Add a trainer dialog after choosing a file: Lua trainer, third-party, unreviewed, three controls, and a note that nothing runs"><br><sub><b>+ Add trainer.</b> The format is detected from the files. Nothing runs.</sub></td>
    <td><img src="docs/media/run-both.png" alt="A prompt under God mode: also changed by the store's trainer, with Turn that off and use this, Run both anyway and Cancel"><br><sub><b>Two trainers, one value.</b> You choose: turn the other off, or run both anyway.</sub></td>
  </tr>
  <tr>
    <td><img src="docs/media/arrange.png" alt="Arrange mode: drag handles, sections, show or hide eyes, New section buttons, Setup name, Restore original order and Done"><br><sub><b>Arrange.</b> Drag or use the arrow keys; sections and hiding.</sub></td>
    <td><img src="docs/media/lua-problems.png" alt="A Lua trainer card listing its problems with line numbers, and Start disabled until they are fixed"><br><sub><b>Lua problems.</b> Listed by line; Start waits for a fix.</sub></td>
  </tr>
  <tr>
    <td><img src="docs/media/appearance.png" alt="The Appearance dialog with five themes, accent colors and Match game art"><br><sub><b>Appearance.</b> Themes, accents, and colors from the game's art.</sub></td>
    <td><img src="docs/media/light-theme.png" alt="My Games in the light theme"><br><sub><b>Light theme.</b></sub></td>
  </tr>
  <tr>
    <td><img src="docs/media/overlay.png" width="300" alt="The floating overlay: switches, keys, a repeating one-shot action and a value"><br><sub><b>Overlay.</b> Stays on top of the game; Ctrl+Shift+O shows or hides it.</sub></td>
    <td><img src="docs/media/library.png" alt="My Games: a grid of game posters with favorites first"><br><sub><b>My Games.</b> Favorites first.</sub></td>
  </tr>
</table>

## Quick start on Windows

1. **Download the app.** Run `Tweakloom-Setup-windows-x64.exe` to install Tweakloom. To repair an existing copy, close the app and run Setup again in the same folder. **Repair** replaces program files and keeps your trainers, library and settings. A portable ZIP is also available. [GitHub Releases](https://github.com/huss2342/tweakloom/releases)
2. **Choose how to start.** Select **Start empty** to use your own games and trainers or **Add a datapack** to browse a hosted catalog. If you already have a library, choose **Open library folder**, copy your files into `data/library/` beside `Tweakloom.exe`, then choose **Build local library**.
3. **Open a game.** **My Games** shows games you add and installed Steam games with trainers or maps. Choose **Add game** to create a local entry, then open its **Trainers** tab to import your own files. **Trainers** lists games in the full library, and **Maps** on a game page shows its available maps.

A fresh checkout starts with an empty library. Tweakloom reads your files locally. If you already use the separate Sync tool, it can populate or update the library outside the app.

### Optional datapacks

Windows also accepts signed Tweakloom torrents. Choose **Open .torrent file** or paste its HTTPS link. Check the fingerprint with the publisher before your first download. Opening a local file previews it offline. Peers can see your IP address and receive pieces while you download. Peer transfers require confirmation each time and stop before installation.

**Seeding after download is optional.** To keep sharing, open the signed torrent or the supplied magnet in your own BitTorrent client. This can download another copy. Use the original signed `library.torrent` to install packs in Tweakloom. Magnets do not carry the signed catalog.

Open **View › Manage downloads** any time. For an HTTPS catalog, paste the publisher’s URL and select **Browse datapack**. The signed catalog opens on **Choose games** with nothing selected. Check a game for all its packs, or expand the pack list and check individual trainers or maps. **Installed Steam games** and **All games in this datapack** are optional shortcuts. **Review changes** shows the download size, destination and free space needed. Confirm the folder before installing.

Use **Sync** to preview updates, reinstall content, or remove downloads. If the publisher’s site is unavailable, select its saved source and choose **Manage installed packs offline**. Your local library files and manually added trainers stay in place. Each downloaded trainer still needs your approval before it can run. [Datapack format and hosting guide](docs/project/DATAPACK_HOSTING.md)

For one broken download, open its signed torrent or catalog, expand the game’s pack list and select **Reinstall only this trainer** or **Reinstall only this map**. Review the single replacement before applying it. Tweakloom keeps the existing copy active until it verifies the replacement.

## Quick start on Linux

The Linux x64 download is `Tweakloom-linux-x64.tar.gz`. Extract the archive to a writable folder and open `Tweakloom` inside it, or run `./Tweakloom` from that folder. [GitHub Releases](https://github.com/huss2342/tweakloom/releases)

Enter a game name and select **Add game**. Choose **Add mod** to copy a file into that game's `Trainers/` folder. **Open mods folder** shows those copies in your file manager. A compatible Linux x64 executable has a **Run** button and asks before it starts. Windows trainer runtimes, Steam discovery, maps and online datapacks remain Windows features.

## Adding trainers

On Windows, choose **+ Add trainer** on a game page and drop a file or folder on the dialog, or choose one. You can also drop a file anywhere on the game page. Tweakloom reads the files to work out what they are; it doesn't trust the extension. You see the format, the controls and any warnings before anything is copied. **Nothing runs when you add a trainer.**

| You add | Tweakloom treats it as |
| --- | --- |
| A `.lua` file that calls `tweakloom.mod { … }` (`mod.lua`, or a folder's only `.lua`) | Lua trainer (code-first) |
| A folder with `manifest.toml` and `controls.json` | Lua trainer (older project layout) |
| A folder with `trainer.json` and exactly one trainer DLL in `binaries/` | DLL trainer |
| A `.CT` file | Cheat Engine table, run in your own Cheat Engine |
| An `.exe` | Program (launch only): Tweakloom can open it but can't see or undo what it does |
| A `.tweakloom-mod` file | Any of the above, shared by someone |

Tweakloom refuses a DLL on its own, a folder that mixes formats, anything with links or junctions, and anything over 64 MB or 256 files.

Added trainers live in `Trainers/<game ID>/<trainer ID>/` beside `Tweakloom.exe`. Each has a `mod.json` with the file hashes. Use **Open Trainers folder** to open the game's folder. Copy in a file or folder, then choose **Set up** on its card. Each trainer gets its own card alongside the library trainer and any trainers you already added. The first use of the store migrates trainers from the older `Mods/` folder, leaving any conflicting entries in place.

**Whose it is.** Every trainer card says so:

- **third-party · unreviewed**: the library's trainers and any trainer you add, whatever its files claim. Tweakloom asks before it runs an added trainer for the first time in this copy of the app, and asks again when the files change. Approvals stay with your local app settings. Older approvals stored in trainer folders require a fresh confirmation.
- **Editable · copy**: a copy you made with **Make my copy**. You can change its files and its title; it still names the trainer it came from, and it stays third-party code.

## Running trainers together

- **Start and stop each trainer on its own card.** **Start trainer** runs the library's trainer; every trainer you added has its own **Start**.
- **Two trainers, one value.** If a change would write memory that another running trainer already changed, Tweakloom stops and asks: **Turn that off and use this**, **Run both anyway**, or **Cancel**. Tick **Don't ask again for these two** and Run both anyway applies next time without asking.
- **Stopping undoes that trainer's changes.** For Lua trainers and Cheat Engine tables, stopping a trainer puts back what it changed, as long as the game's memory still holds the trainer's value. Anything Tweakloom could not put back is reported, and restarting the game undoes it. A program that runs on its own can't be undone by Tweakloom.
- **Two DLL trainers** can't be checked against each other, so Tweakloom asks before running a second one.
- **Freeze** holds a value in place, for Lua trainers and for Cheat Engine value entries.
- **Arrange** (above a game's controls) reorders every control on the page, from every trainer: drag the handle, or focus it and press the arrow keys. **New section** starts a section; the eye hides a control from the page and the overlay. **Restore original order** keeps your saved values. Arranging never changes a trainer's files.

## Writing a Lua trainer

A Lua trainer is one Lua file. It declares its controls and where their values live in memory, and Tweakloom builds the game page from it:

```lua
local mod = tweakloom.mod { name = "Field Kit", game = "example-game" }

-- Each control is a row on the game page and in the overlay.
mod.toggle("god-mode", { label = "God mode", bindings = { "god" } })
mod.number("gold", { label = "Gold", min = 0, max = 9999, step = 1 })

-- Where each value lives, per game build.
mod.location("god", { build = "555", type = "bool", module = "Game.exe", offset = 0x20 })
mod.location("gold", { build = "555", type = "i32", module = "Game.exe", offset = 0x10 })

return mod.program()
```

- **Controls:** `mod.toggle`, `mod.number`, `mod.slider`, `mod.select` and `mod.text`, each with a `label` and an optional `description`. A control writes to the binding with its own ID unless you list `bindings`.
- **Memory:** `mod.location` declares a value at a module offset or through `pointers`; `mod.patch` declares a byte patch. Both are per game build (`build = "any"` for every build).
- **Behavior:** without `on_set`, a change writes the control's value to each of its bindings. Define `function mod.on_set(id, value) … end` (and `mod.on_start`, `mod.on_stop`) to decide yourself.
- **Feedback:** problems come back with their line numbers on the trainer's card. Saving the file updates the page; a running trainer keeps the version it started with until you stop and start it again.

**Where it lives.** Hand the `.lua` file to **+ Add trainer** on the game's page; Tweakloom copies it into `Trainers/<game ID>/<trainer ID>/`. To change a trainer you added, use **Make my copy** and **Show files**: the copy is tagged **Editable · copy**, and saving its Lua file updates the page.

The full declaration reference, with limits and error codes, is in [Code-first Lua trainers](docs/owner-host-contract.md#code-first-lua-mods-multi-mod-e5d). The [authoring guide](docs/trainer-controls-authoring.md) covers adding trainers, Arrange, and updating a Lua trainer after a game patch.

## Sharing trainers

- **Export…** on a trainer card's **⋯** menu saves the trainer as one `.tweakloom-mod` file. On another PC, choose **+ Add trainer** and pick that file.
- A shared trainer is always third-party on the PC that adds it, whoever shared it. It says which trainer it was based on.
- **Make my copy** turns a Lua trainer or Cheat Engine table into an **Editable · copy** you can change. **Show files** opens it.

## Safety

- **Use trainers only in single-player games, or in private sessions where everyone has agreed.** Don't use them to affect other players.
- **Tweakloom does not bypass anti-cheat** and is not built to hide from it. If a game has anti-cheat, don't use trainers in its online modes.
- **Third-party trainers are code nobody has reviewed.** They run with your permissions on your PC. Tweakloom checks their files against what you added and asks before their first run, but it can't tell you what they do. Run only what you trust.
- **Programs that run on their own** (launch-only trainers) are outside Tweakloom's control. Close them and restart the game to undo what they did.
- **If Windows Security quarantines a trainer, leave it quarantined.** Check Protection History for the detection and contact the trainer's publisher for a verified replacement. Publishers can submit suspected false positives for [Microsoft analysis](https://www.microsoft.com/en-us/wdsi/filesubmission).

## Library content

This repository ships the app source, documentation, and fictional test fixtures. Downloaded trainer DLLs, Cheat Engine tables, maps, and artwork stay in your local library or Trainers folder. Obtain free-to-use content directly from its source. The original authors' terms apply, including any separate permission needed to redistribute their files.

## Privacy and offline use

- Tweakloom, its library pages, the library refresh and its native helpers make **no network requests**. A test suite (`tests/test_offline.py`) enforces this.
- **Manage downloads** launches a separate companion for HTTPS requests and approved BitTorrent transfers. The owner Sync tool follows [`library-contract.json`](library-contract.json) to keep added trainers and settings outside its write scope.
- Your settings, alt names, layouts and added trainers stay in this folder (`.workbench/` and `Trainers/`).

## Build from source

You need, on Windows x64:

- Node.js 24.22.3 x64 with npm;
- CPython 3.15 x64 (with the GIL);
- MSVC 14.37 x64/x86 build tools and a Windows SDK;
- Rust 1.99.0 (pinned in [`apps/trainer-host/rust-toolchain.toml`](apps/trainer-host/rust-toolchain.toml)) for the Lua trainer host. Without it the app builds, but Lua trainers and Cheat Engine tables can't run.

Then, from the repository root (close Tweakloom first):

```powershell
.\.venv\Scripts\python.exe apps/datapack-sync/prepare_peer.py  # once for BitTorrent support
.\build.cmd                 # refresh the library pages, then build the app
.\build.cmd --no-refresh    # rebuild the app only
.\build.cmd --full-refresh  # also rebuild the catalog and map pages from scratch
.\Tweakloom.exe
```

`build.cmd` reuses whatever didn't change since the last build, so a normal rebuild is quick. Build output, caches and logs go to `.workbench/`. The prepared app goes to `app/` and `Tweakloom.exe`; both are ignored by Git.

**Tests** use made-up fixtures only. See [docs/testing.md](docs/testing.md), and for the desktop app run `npm test` in `apps/workbench`. The README images come from `python tools/capture_docs_media.py` ([details](docs/media/README.md)).

## Project layout

```text
Tweakloom/
├── build.cmd                # refresh the library pages, then build the app
├── apps/workbench/          # desktop app (Electron): window, bridges, trainer runtime, tests
├── apps/trainer-host/       # Rust host for Lua trainers: engine, memory broker, Cheat Engine pipe relay
├── apps/trainer-input/      # native shortcut helper
├── apps/trainerlib-host/    # native host for DLL trainers
├── src/trainerctl/          # Python: library index, pages, trainer store, CLI
├── tools/                   # helpers the app and build call
├── tests/                   # Python tests (fixtures only)
├── docs/                    # guides and contracts
└── library-contract.json    # what Sync may write, and the user data it must never touch
```

Machine-local and never in Git: `data/library/` (the library), `Trainers/` (trainers you add), `.workbench/` (settings, caches, build output), `app/` and `Tweakloom.exe` (the built app).

## Documentation

- [Start here](docs/project/START_HERE.md): the app's views and folders, in short.
- [Desktop app guide](apps/workbench/README.md): build, packaging, bridges and checks.
- [Authoring guide](docs/trainer-controls-authoring.md): add trainers, Arrange, write and update a Lua trainer.
- [Lua trainer host and code-first Lua](docs/owner-host-contract.md) and [Cheat Engine tables](docs/cheat-engine-bridge.md).
- [Project notes](notes.md) and [instructions for AI agents](AGENTS.md).
