---
name: tweakloom-platform-development
description: Develop Tweakloom's offline Windows app for trainers and maps, local library refresh, trainer store, and supporting CLI.
---

# Tweakloom platform development

Read [AGENTS.md](../../../AGENTS.md), [notes.md](../../../notes.md), the [desktop guide](../../../apps/workbench/README.md), and [testing.md](../../../docs/testing.md). Check the current source and commands before relying on historical notes.

## Keep the app and its data separate

- The app reads a separately obtained library from `data/library/`. New source checkouts start without that library.
- Users add trainers through **+ Add trainer** or **Open Trainers folder**. Keep the local `Trainers/<game>/<trainer>/` store and existing `Mods/` migration working without overwriting user files.
- Preserve stable game, trainer and control identifiers. Internal identifiers such as `tweakloom:mods:*`, `modId` and `mod.json` are part of the compatibility contract.
- Keep downloaded DLLs, real Cheat Engine tables, maps, artwork, and private working files outside source commits and app packages. Preserve them locally. Follow the owner's approval rules for remote changes.
- Keep the app, local pages, refresh and native hosts offline. Any separate Sync tool follows `library-contract.json` and must leave user files alone.

## Verify with fixtures

Use the existing checks in [testing.md](../../../docs/testing.md). Do not inventory or execute a real trainer or load a real game or library as a fixture. Keep third-party trainer consent tied to the hashes of the exact files and preserve the signed, allowlisted, or otherwise verified runtime inputs required by the code.

For trainer store work, cover format detection, add and Explorer setup, migration collision handling, and export and import. For a distribution change, check startup in a relocated source or app copy with fictional data and verify its file inventory. Record the checks you ran and any remaining limits in the project notes when relevant.
