# README media

Screenshots and the demo used by the [README](../../README.md). Everything shown is made up for the docs: the games, trainers, controls, pictures and settings come from a fictional library. No real game, trainer, store page, user name or path appears.

## Regenerate

After a UI change, from the repository root:

```powershell
python tools/capture_docs_media.py --ffmpeg C:\path\to\ffmpeg.exe
```

The script runs [`apps/workbench/tests/e2e/docs-media.spec.ts`](../../apps/workbench/tests/e2e/docs-media.spec.ts) in headless Chromium. That spec renders the real library page over [`render-docs-media-fixture.py`](../../apps/workbench/tests/render-docs-media-fixture.py), which draws the pictures with Pillow, and uses fake desktop bridges, so nothing runs. The script then writes:

- `*.png`: the screenshots, saved as optimized PNG;
- `demo.gif`: the tour at 960 px wide and about 12 fps, kept under 8 MB;
- `demo.mp4`: the same tour at 1280×800 (H.264), kept only while it stays under 10 MB.

It needs Node with the workbench's npm packages, Python with Pillow, and ffmpeg (`--ffmpeg`, the `TWEAKLOOM_FFMPEG` variable, or `ffmpeg` on PATH). Normal test runs skip the spec unless `TWEAKLOOM_DOCS_MEDIA` is set.

Look at every image before committing it.

## Files

| File | Shows |
| --- | --- |
| `demo.gif`, `demo.mp4` | Search by a short name, open a game, start two of its trainers, Run both anyway, Arrange, the light theme |
| `library.png` | My Games, favorites first |
| `search-alt-name.png` | Search "dir": Dusk Isle Rescue found by its alt name DIR |
| `game-page.png` | A game page: banner, trainer status, the start of the Trainers section |
| `mods.png` | The Trainers section: store trainer, third-party Lua trainer, Cheat Engine table, launch-only program |
| `controls.png` | Running controls with keys, favorites, saved values and Freeze |
| `arrange.png` | Arrange mode |
| `add-mod.png` | + Add trainer after choosing a file: format detected, nothing runs |
| `run-both.png` | Two trainers changing one value: Run both anyway |
| `lua-problems.png` | A Lua trainer's problems with their line numbers |
| `appearance.png` | Themes and accent colors |
| `light-theme.png` | My Games in the light theme |
| `overlay.png` | The floating overlay |
