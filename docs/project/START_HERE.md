# Start Tweakloom

Double-click **Tweakloom.exe** at the project root. On a fresh checkout, run
**[build.cmd](../../build.cmd)** first (close Tweakloom while it builds). With no
library pages yet, choose **Start empty** or **Add a datapack**. On **My Games**,
choose **Add game** and open its page to add your own trainers. Open **View › Manage
downloads** any time to browse a datapack URL, review the selected games and sizes,
and install, reinstall, or remove content.

Choose **Open library folder** to open `data/library/`. Copy the contents of a
compatible library obtained separately into that folder, then choose **Build
local library**. The app opens **My Games** when the build finishes. A source
checkout starts without trainer packages, Cheat Engine tables, maps, or library
artwork.

## Where things are

Tweakloom has two features: **trainers** and **maps**.

- **My Games** lists games you add and installed Steam games that the library has
  trainers or maps for. **Trainers** lists every game in the library. **Map Library** and
  **My Maps** hold the offline maps.
- **A game page** has Trainers, Maps and Details tabs. The Trainers tab starts the
  store's trainer and every trainer you added; a game can have several. Its
  **Trainers** section has **+ Add trainer** and **Open Trainers folder**. Below
  are the controls: keys, favorites, saved values, **Arrange**, and
  **Show overlay** (Ctrl+Shift+O).
- **Details** shows the game's other names. In the app you can add your own
  under **Also known as**.

## Folders

| Folder | Holds | In Git |
| --- | --- | --- |
| `data/library/` | The library: downloaded trainers, maps and artwork (third-party) | No |
| `data/library/_datapacks/` | Companion-managed installs and their ownership receipts | No |
| `Trainers/<game ID>/game.json` | A game you add locally | No |
| `Trainers/<game ID>/<trainer ID>/` | Trainers you add with + Add trainer or copy into the Trainers folder | No |
| `.workbench/` | Settings, alt names, layouts, generated pages, caches and build output | No |
| `app/`, `Tweakloom.exe` | The built app | No |

A `Mods/` folder from an older version is moved to `Trainers/` once, the first
time the store is used; nothing already in `Trainers/` is overwritten.

Use **+ Add trainer** to import a file or folder. You can also choose **Open
Trainers folder**, copy a file or folder into the game's folder, and finish
with **Set up**. New trainers appear alongside the existing cards.

## Writing a Lua trainer

A Lua trainer's controls and memory locations are written in one Lua file. Add it
with **+ Add trainer**. To change a trainer, choose **Make my copy** on its card
(tagged **Editable · copy**) and **Show files**; the page updates when you save.
Use **Arrange** to change the order, sections and what is shown. See the
[authoring guide](../trainer-controls-authoring.md) and the
[Lua declarations](../owner-host-contract.md#code-first-lua-mods-multi-mod-e5d).

## After changes

- A Lua trainer's file: the page updates by itself while it is open.
- The library or app source: run `build.cmd` (`--no-refresh` rebuilds only the
  app; `--full-refresh` rebuilds the catalog and map pages from scratch).

## More

- [README](../../README.md): setup, safety and separately obtained library content.
- [Desktop app guide](../../apps/workbench/README.md): build, packaging and checks.
- [Tests](../testing.md), [project notes](../../notes.md) and [agent instructions](../../AGENTS.md).

For a standalone copy, use the staged Windows app layout. Keep `data/library/`
and `Trainers/` alongside the app on your PC. For bug reports, find the version
under **Help → About Workbench**. [Hosting and staging guide](DATAPACK_HOSTING.md)
