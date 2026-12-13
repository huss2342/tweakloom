"""Regenerate the README screenshots and demo in docs/media/.

    python tools/capture_docs_media.py [--ffmpeg PATH]

Runs apps/workbench/tests/e2e/docs-media.spec.ts (headless Chromium over a made-up
library, see apps/workbench/tests/render-docs-media-fixture.py), then writes:

- docs/media/<name>.png  screenshots, re-saved as optimized PNG;
- docs/media/demo.gif    the tour, 960 px wide, about 12 fps, kept under 8 MB;
- docs/media/demo.mp4    the same tour at full size (H.264), kept only under 10 MB.

Needs Node with the workbench's npm packages and Playwright's Chromium, Python with
Pillow, and ffmpeg (--ffmpeg, the TWEAKLOOM_FFMPEG variable, or ffmpeg on PATH).
Nothing here touches the network, the real library or Tweakloom's settings. Look
at every image before committing it.
"""
from __future__ import annotations

import argparse
import json
import os
import shutil
import subprocess
import sys
import uuid
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
WORKBENCH = ROOT / "apps" / "workbench"
MEDIA = ROOT / "docs" / "media"
SHOTS = ("library", "search-alt-name", "game-page", "mods", "controls", "arrange", "add-mod", "run-both",
         "lua-problems", "appearance", "light-theme", "overlay")
GIF_LIMIT = 8 * 1024 * 1024
VIDEO_LIMIT = 10 * 1024 * 1024
# fps, palette size: the first attempt that fits under GIF_LIMIT is kept.
GIF_ATTEMPTS = ((12, 128), (10, 112), (8, 96))


def find_ffmpeg(given: str | None) -> str:
    for candidate in (given, os.environ.get("TWEAKLOOM_FFMPEG"), shutil.which("ffmpeg")):
        if candidate and Path(candidate).is_file():
            return str(candidate)
    sys.exit("ffmpeg not found: pass --ffmpeg PATH or set TWEAKLOOM_FFMPEG")


def run(command: list[str], **options) -> None:
    result = subprocess.run(command, **options)
    if result.returncode:
        sys.exit(f"failed ({result.returncode}): {' '.join(command[:3])} ...")


def capture(staging: Path) -> None:
    npx = shutil.which("npx") or sys.exit("npx not found: install Node.js")
    env = {**os.environ, "TWEAKLOOM_DOCS_MEDIA": str(staging)}
    run([npx, "playwright", "test", "tests/e2e/docs-media.spec.ts"], cwd=WORKBENCH, env=env)


def save_png(source: Path, target: Path) -> None:
    from PIL import Image

    with Image.open(source) as image:
        image.load()
        # Screenshots carry no metadata worth keeping; drop it with the alpha channel.
        image.convert("RGB").save(target, optimize=True)


def make_gif(ffmpeg: str, video: Path, span: dict, target: Path) -> tuple[int, int]:
    for fps, colors in GIF_ATTEMPTS:
        graph = (f"fps={fps},scale=960:-1:flags=lanczos,mpdecimate=hi=64*24:lo=64*8:frac=0.5,split[a][b];"
                 f"[a]palettegen=max_colors={colors}:stats_mode=diff[p];"
                 "[b][p]paletteuse=dither=bayer:bayer_scale=5:diff_mode=rectangle")
        run([ffmpeg, "-hide_banner", "-loglevel", "error", "-y", "-ss", f"{span['start']:.2f}",
             "-to", f"{span['end']:.2f}", "-i", str(video), "-vf", graph, "-fps_mode", "vfr", str(target)])
        if target.stat().st_size <= GIF_LIMIT:
            return fps, colors
    sys.exit(f"demo.gif is still over {GIF_LIMIT // 1048576} MB; shorten the tour in docs-media.spec.ts")


def make_mp4(ffmpeg: str, video: Path, span: dict, target: Path) -> bool:
    run([ffmpeg, "-hide_banner", "-loglevel", "error", "-y", "-ss", f"{span['start']:.2f}",
         "-to", f"{span['end']:.2f}", "-i", str(video), "-c:v", "libx264", "-preset", "slow", "-crf", "26",
         "-pix_fmt", "yuv420p", "-movflags", "+faststart", "-an", str(target)])
    if target.stat().st_size > VIDEO_LIMIT:
        target.unlink()
        return False
    return True


def main() -> None:
    parser = argparse.ArgumentParser(description=__doc__.splitlines()[0])
    parser.add_argument("--ffmpeg", help="path to ffmpeg (default: TWEAKLOOM_FFMPEG or PATH)")
    args = parser.parse_args()
    ffmpeg = find_ffmpeg(args.ffmpeg)
    try:
        import PIL  # noqa: F401
    except ImportError:
        sys.exit("Pillow is required: python -m pip install pillow")

    staging = ROOT / ".workbench" / "docs-media" / uuid.uuid4().hex
    staging.mkdir(parents=True)
    try:
        capture(staging)
        missing = [name for name in SHOTS if not (staging / f"{name}.png").is_file()]
        if missing or not (staging / "demo.webm").is_file():
            sys.exit(f"capture incomplete: missing {', '.join(missing) or 'demo.webm'}")
        span = json.loads((staging / "demo.json").read_text(encoding="utf-8"))
        MEDIA.mkdir(parents=True, exist_ok=True)
        for name in SHOTS:
            save_png(staging / f"{name}.png", MEDIA / f"{name}.png")
        fps, colors = make_gif(ffmpeg, staging / "demo.webm", span, MEDIA / "demo.gif")
        kept = make_mp4(ffmpeg, staging / "demo.webm", span, MEDIA / "demo.mp4")
    finally:
        shutil.rmtree(staging, ignore_errors=True)
    print(f"demo.gif: {fps} fps, {colors} colors; demo.mp4 {'kept' if kept else 'over 10 MB, not kept'}")
    for file in sorted(MEDIA.iterdir()):
        if file.suffix in (".png", ".gif", ".mp4"):
            print(f"{file.stat().st_size / 1024:9.0f} KB  {file.relative_to(ROOT).as_posix()}")


if __name__ == "__main__":
    main()
