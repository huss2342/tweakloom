# Add, arrange and write trainers

Tweakloom has two features: **trainers** and **maps**. This guide covers
trainers: adding them to a game, arranging their controls, writing a Lua
trainer, and updating one after a game patch. A game can have several trainers.

## Add a trainer to a game

The game page's **Trainers** section lists the game's trainers as cards:

- the library trainer, when available from your separately obtained library;
- trainers you add.

**Adding a trainer.** Choose **+ Add trainer**, then drop a file or folder on
the dialog, or choose one. You can also drop a file anywhere on the game page.
Tweakloom reads the files to find out what they are; it does not trust the file
extension. It recognises these kinds of trainer:

| Trainer | What to add |
| --- | --- |
| Cheat Engine table | a `.CT` file |
| DLL trainer | a folder holding `trainer.json` and exactly one trainer DLL in `binaries/` |
| Lua trainer (code-first) | a `.lua` file that calls `tweakloom.mod { … }`: `mod.lua`, or the only top-level `.lua` of a folder |
| Lua trainer (older project layout) | a folder with `manifest.toml` and `controls.json` |
| Program | an `.exe` (launch only) |
| Shared trainer | a `.tweakloom-mod` file made with **Export…** |

Tweakloom refuses:

- a DLL on its own;
- a Lua file that does not declare itself with `tweakloom.mod` (or a folder with
  several such files and no `mod.lua`);
- a code-first Lua file with problems (each one is listed with its line);
- a folder that mixes formats;
- anything with links or junctions;
- anything over 64 MB or 256 files.

Before you add the trainer, you see its format, its controls and any warnings,
and you can name it. **Add trainer** copies exactly the bytes that were checked.

**Where added trainers live.** Each one is stored in
`Trainers/<game ID>/<trainer ID>/`, beside `Tweakloom.exe`, with a `mod.json`
that records the hash of every file. The folder is Git-ignored, and refresh and
Sync never write to it. A `Mods/` folder from an older version is moved to
`Trainers/` once, the first time the store is used. Nothing already in
`Trainers/` is overwritten: a clash is left where it is and reported, and an
empty `Mods/` is removed.

**Adding trainers with Explorer.** **Open Trainers folder** opens that game's
folder. A file or folder you copy there shows on the game page as "Found in
your Trainers folder". **Set up** records it the same way; a loose file gets its
own folder. Additional trainers appear alongside those already added.

**What you can do with an added trainer:**

- rename it or remove it from its card's **⋯** menu;
- **Make my copy** (Lua trainers and Cheat Engine tables): an **Editable · copy**
  you can change, which still names the trainer it came from;
- **Export…**: save it as one `.tweakloom-mod` file to add on another PC;
- favorite, rename, hide and arrange its controls like any other control. They
  have their own section, named after the trainer.

**Favorites can come from different trainers.** Use **Favorite controls only**
to see them together.

**Running an added trainer.** Choose **Start** on its card. The first run of
each trainer shows a warning that it is third-party code nobody has reviewed;
**Run** is your consent for those exact files, and the warning comes back if
they change. Lua trainers run in Tweakloom's own host, DLL trainers in the
trainer host, Cheat Engine tables in your own installed Cheat Engine
([how](cheat-engine-bridge.md)), and a program opens on its own. Several
trainers can run at once: when one would change a value another running trainer
changed, Tweakloom asks first (**Turn that off and use this**, **Run both
anyway**, or **Cancel**). Stopping a trainer undoes only its own changes; a
program that runs on its own can't be undone. Added controls join favorites and
the overlay.

**Safety.** Added trainers are always labelled third-party and unreviewed, even
when a file claims otherwise. A copy made with **Make my copy** stays
third-party code too. Nothing runs when a trainer is added. Obtain trainers
from sources you trust and use them only in single-player or consenting
private sessions. Added trainers stay in your local store.

## Export a game's controls (CLI)

```powershell
python -m trainerctl export-mod-project example-game --output .workbench/example-game.mod.json
python -m trainerctl export-mod-project --all --output .workbench/mod-projects.json
```

The UTF-8 JSON format has `schema_version: 1` and a `projects` array. Each
project contains a title, its store variants, and its controls from the catalog
index. Keep title, variant, and control IDs stable. `source_availability`
records which metadata and compiled references the index found. The index
leaves `editable_source` as `unknown`. The export contains no DLLs or effect
code. Workbench display edits remain in local preferences. Single-game exports
are indented for editing. `--output` creates a new file.

## Arrange a game page

Choose **Arrange** above a game's controls. The page's own list switches to
arranging, in place: every control on the game page, from every trainer, in
the page's order. Hidden controls stay in the list while you arrange.

- Drag a control's handle (⠿), or focus it and press the up and down arrow keys,
  to move it. Past a section's edge it joins the next section. Dropped on a
  section's name, it goes first in that section.
- **New section** starts a section with that control; name it in place. Choose
  a section's name to rename it. Escape keeps the old name.
- The eye hides a control from the game page and the overlay, or shows it again.
- **Setup name** names this game's arrangement ("<game> setup" until you
  change it).
- **⋯** opens the control's own settings: its name, section, hiding and saved
  values (one-click values).

**Restore original order** goes back to the library's order and keeps saved
values. **Export setup…** and **Import setup…** share this game's names, keys,
order and saved values. **Reset my changes…** clears them. **Done** returns to
the page. Favorites stay on each row's star.

Arranging never changes a trainer's files, and third-party controls stay
third-party. Names and hiding are saved in local preferences. Order, sections
and saved values are saved in `mod-layouts.json`. The first move saves the
whole list as your order. Controls your order does not name, such as new ones
after a trainer update, show after it.

## Write a Lua trainer

A Lua trainer is one Lua file. Its controls, their memory locations and their
effects are written in that file; Tweakloom has no forms for them.

```lua
local mod = tweakloom.mod { name = "Field Kit", game = "example-game" }

mod.toggle("god-mode", { label = "God mode", bindings = { "god" } })
mod.number("gold", { label = "Gold", min = 0, max = 9999, step = 1 })

mod.location("god", { build = "555", type = "bool", module = "Game.exe", offset = 0x20 })
mod.location("gold", { build = "555", type = "i32", module = "Game.exe", offset = 0x10 })

return mod.program()
```

1. Write the file anywhere, then choose **+ Add trainer** on the game's page and
   pick it. Problems are listed with their line numbers before anything is
   copied.
2. To keep working on it, choose **Make my copy** on its card. The copy is
   tagged **Editable · copy**; **Show files** opens its folder in
   `Trainers/<game ID>/<trainer ID>/`.
3. Save the Lua file. While the game page is open, Tweakloom watches its Lua
   trainers and reads the file again; problems show on the card with their
   lines. A running trainer keeps the version it started with until you stop
   and start it again.

**Titles.** A copy's title is kept in its `mod.json`: select the title on its
card to change it, or choose **Open file** beside it to edit `mod.json` by hand.
Other added trainers keep their files as added: **Rename** on their **⋯** menu
changes only the name Tweakloom shows.

The declarations, with every field, limit and error code, are in
[Code-first Lua mods](owner-host-contract.md#code-first-lua-mods-multi-mod-e5d).

**Older project layout.** A Lua trainer made before code-first keeps its
controls in `controls.json`, its memory locations in `locations.json` and its
program under `src/`, with a `manifest.toml`. It still runs as it is. The v1
control fields and value specifications are defined in
[the trainer-host model](../apps/trainer-host/src/model.rs), and the locations
format in [the host contract](owner-host-contract.md#locations-file).

## Update a trainer after a game patch

1. Note the exact new build, store or edition and the affected controls. To
   report a compatibility issue in Tweakloom, use **Report a game update** in
   GitHub Issues. When a Lua trainer has no location for the build it sees, its card
   names that build.
2. Change your **Editable · copy** (**Show files**): add `mod.location` and
   `mod.patch` entries with `build = "<new build>"`, or use a pattern-only
   location with `build = "any"` where that is enough. Keep control IDs stable
   so keys, favorites and saved values carry over. Save; the page reads the
   file again.
3. Stop and start the trainer, then check the affected controls on that exact
   build in single-player or a consenting private session. Real-game checks are
   done by a person and recorded as such.
4. To share the update, choose **Export…** on its card. A shared trainer is
   third-party on every PC that adds it.
