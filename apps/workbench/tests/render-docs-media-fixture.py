"""Render a made-up library for the README screenshots and demo (docs/media).

Run: python render-docs-media-fixture.py <target folder>

Every game, trainer, control and picture here is invented for the docs: no real game,
trainer, store page, user name or path appears in the published media. The page is
the real renderer (mirror_browser.write_browser) over a fictional mirror; the cover,
poster, banner and logo images are drawn here with Pillow from fixed seeds, so the
same input gives the same pictures. tools/capture_docs_media.py runs this through
tests/e2e/docs-media.spec.ts.
"""
from __future__ import annotations

import json
import math
import random
import re
import sys
from pathlib import Path

try:
    from PIL import Image, ImageDraw, ImageFilter, ImageFont
except ImportError:  # pragma: no cover - a clear message instead of a traceback
    sys.exit("render-docs-media-fixture.py needs Pillow: python -m pip install pillow")

repo = Path(__file__).resolve().parents[3]
sys.path[:0] = [str(repo / "src")]
from trainerctl.mirror_browser import write_browser  # noqa: E402
from trainerctl.mirror_catalog import MirrorCatalog  # noqa: E402

# id, name, genre, palette (sky top, sky bottom, sun, ridge), night sky, font, cheats.
# Cheats: (name, category, type, hotkeys as Windows virtual-key codes).
F = {n: 111 + n for n in range(1, 13)}  # F1..F12
CTRL, SHIFT, ALT = 17, 16, 18
MAIN = "starfall-outpost"
GAMES = [
    (MAIN, "Starfall Outpost", "Survival", ("#0b1530", "#5a3b7a", "#ffd9a0", "#120d24"), True, "bahnschrift.ttf", [
        ("Unlimited health", "player", "toggle", [[F[1]]]),
        ("Unlimited oxygen", "player", "toggle", [[F[2]]]),
        ("Jetpack fuel never drains", "player", "toggle", [[F[3]]]),
        ("Resource multiplier", "items", "value", [[CTRL, F[4]]]),
        ("Add 1,000 credits", "items", "button", [[F[5]]]),
        ("Free crafting", "items", "toggle", [[F[6]]]),
        ("Game speed", "world", "slider", [[CTRL, F[7]]]),
        ("Freeze day and night", "world", "toggle", [[F[8]]]),
    ]),
    ("dusk-isle-rescue", "Dusk Isle Rescue", "Adventure", ("#2b1b4a", "#f08a4b", "#ffe6a8", "#3a1d2e"), False,
     "georgiab.ttf", [("Unlimited stamina", "player", "toggle", [[F[1]]]), ("Fast boat", "world", "toggle", [[F[2]]]),
                      ("Rope never breaks", "items", "toggle", [[F[3]]])]),
    ("dirtroad-derby", "Dirtroad Derby", "Racing", ("#3d6fa8", "#f2c46d", "#fff1c1", "#5a3a1e"), False, "impact.ttf",
     [("Perfect grip", "car", "toggle", [[F[1]]]), ("Nitro never runs out", "car", "toggle", [[F[2]]])]),
    ("iron-harbor-tactics-v", "Iron Harbor Tactics V", "Strategy", ("#1b2a38", "#6f8aa1", "#e9f0f5", "#0f1820"), False,
     "segoeuib.ttf", [("Instant build", "base", "toggle", [[F[1]]]), ("Add 500 steel", "base", "button", [[F[2]]]),
                      ("Fog of war off", "map", "toggle", [[F[3]]])]),
    ("copper-engine-ii", "Copper Engine II", "Simulation", ("#2a1a12", "#c06a35", "#ffd2a6", "#1c110b"), False,
     "trebucbd.ttf", [("No overheating", "engine", "toggle", [[F[1]]]), ("Money", "economy", "value", [[F[2]]])]),
    ("lunar-signal-rescue", "Lunar Signal Rescue", "Adventure", ("#05070f", "#27355a", "#dfe7ff", "#0a0e1c"), True,
     "bahnschrift.ttf", [("Low gravity", "player", "toggle", [[F[1]]]), ("Unlimited battery", "items", "toggle", [[F[2]]])]),
    ("glasswing-rally", "Glasswing Rally", "Racing", ("#13385a", "#e86fa6", "#fff0f7", "#1a1430"), False, "impact.ttf",
     [("Boost on demand", "car", "toggle", [[F[1]]]), ("Ghost mode", "car", "toggle", [[F[2]]])]),
    ("moss-mortar", "Moss & Mortar", "Simulation", ("#21402c", "#9cc07a", "#f4ffd6", "#13261a"), False,
     "georgiab.ttf", [("Plants grow instantly", "garden", "toggle", [[F[1]]]), ("Add 100 stone", "garden", "button", [[F[2]]])]),
    ("the-quiet-lighthouse", "The Quiet Lighthouse", "Puzzle", ("#0e1d3a", "#3d6a9a", "#ffe38a", "#0a1328"), True,
     "cambriab.ttf", [("Show hints", "puzzles", "toggle", [[F[1]]]), ("Skip puzzle", "puzzles", "button", [[F[2]]])]),
    ("velvet-circuit", "Velvet Circuit", "Action", ("#1a0b26", "#a12d6b", "#ffc2e2", "#14081d"), True, "seguibl.ttf",
     [("Unlimited energy", "player", "toggle", [[F[1]]]), ("One-hit takedowns", "combat", "toggle", [[F[2]]])]),
    ("saltmarsh-chronicles", "Saltmarsh Chronicles", "RPG", ("#183a3a", "#7fb0a2", "#f3fff4", "#0f2424"), False,
     "cambriab.ttf", [("Unlimited health", "player", "toggle", [[F[1]]]), ("Experience multiplier", "player", "value", [[F[2]]])]),
    ("frostline-freight", "Frostline Freight", "Simulation", ("#1f3550", "#bcd7ea", "#ffffff", "#2a4058"), False,
     "segoeuib.ttf", [("No fuel use", "truck", "toggle", [[F[1]]]), ("Never slip on ice", "truck", "toggle", [[F[2]]])]),
    ("hollow-dirge", "Hollow Dirge", "Action", ("#120708", "#6d1f24", "#ffb199", "#0b0405"), True, "seguibl.ttf",
     [("Unlimited health", "player", "toggle", [[F[1]]]), ("Unlimited ammo", "combat", "toggle", [[F[2]]])]),
    ("pixel-orchard", "Pixel Orchard", "Puzzle", ("#7cc2e8", "#f8e3a3", "#fffbe6", "#4f8a3f"), False, "consolab.ttf",
     [("Unlimited moves", "puzzles", "toggle", [[F[1]]])]),
    ("ember-hollow-keep", "Ember Hollow Keep", "RPG", ("#1d0d06", "#b2461c", "#ffd08a", "#170904"), True, "georgiab.ttf",
     [("Unlimited mana", "player", "toggle", [[F[1]]]), ("Gold", "items", "value", [[F[2]]])]),
    ("deep-rail-survey", "Deep Rail Survey", "Simulation", ("#0c1416", "#3b5a58", "#c9fff2", "#061012"), True,
     "bahnschrift.ttf", [("No breakdowns", "train", "toggle", [[F[1]]])]),
]
# Shown under My Games; the rest stay in the full Trainers catalog.
INSTALLED = [MAIN, "dusk-isle-rescue", "dirtroad-derby", "iron-harbor-tactics-v", "copper-engine-ii",
             "lunar-signal-rescue", "glasswing-rally", "moss-mortar", "the-quiet-lighthouse",
             "saltmarsh-chronicles", "hollow-dirge", "ember-hollow-keep"]
# Scenes over water instead of hills.
WATER = {"dusk-isle-rescue", "iron-harbor-tactics-v", "saltmarsh-chronicles", "the-quiet-lighthouse"}


def write_json(path: Path, value) -> None:
    path.parent.mkdir(parents=True, exist_ok=True)
    path.write_text(json.dumps(value, indent=1), encoding="utf-8")


def make_mirror(root: Path) -> Path:
    mirror = root / "research_mirror"
    genres = sorted({genre for _, _, genre, *_ in GAMES})
    genre_ids = {genre: str(index + 1) for index, genre in enumerate(genres)}
    write_json(mirror / "_meta" / "genres.json", {genre_ids[name]: {"name": name} for name in genres})
    titles = {}
    for index, (slug, name, genre, _palette, _night, _font, cheats) in enumerate(GAMES):
        title_id, game_id = str(100 + index), str(5000 + index)
        titles[title_id] = {"id": title_id, "name": name, "slug": slug, "genreIds": [genre_ids[genre]],
                            "gameIds": [game_id]}
        game = mirror / "games" / title_id / game_id
        write_json(game / "game.json", {"id": game_id, "titleId": title_id, "platformId": "steam",
                                        "updatedAt": "2026-11-20T12:00:00Z",
                                        "trainer": {"cheatCount": len(cheats)}})
        write_json(game / "trainer.json", {
            "id": str(90000 + index), "gameId": game_id, "titleId": title_id, "releasedAt": "2026-11-20T12:00:00Z",
            "loader": "trainerlib", "loaderArgs": {}, "supportedVersions": [{"v": "1"}],
            "blueprint": {"notes": "", "cheats": [
                {"uuid": f"c{index:02d}{number:02d}", "name": cheat, "category": category, "type": kind,
                 "target": re.sub(r"[^a-z0-9]+", "_", cheat.lower()).strip("_"), "hotkeys": hotkeys}
                for number, (cheat, category, kind, hotkeys) in enumerate(cheats)]},
        })
        write_json(mirror / "titles" / title_id / "title.json", {"id": title_id, "slug": slug, "name": name})
        write_json(mirror / "titles" / title_id / "images.json", {"titleId": title_id, "images": []})
    write_json(mirror / "_meta" / "catalog_raw.json", {"titles": titles, "maps": []})
    write_json(mirror / "_meta" / "maps_index.json", [])
    return mirror


# ------------------------------------------------------------------ pictures

def rgb(value: str) -> tuple[int, int, int]:
    return tuple(int(value[i:i + 2], 16) for i in (1, 3, 5))


def mix(a, b, t: float):
    return tuple(round(x + (y - x) * t) for x, y in zip(a, b))


def font(name: str, size: int):
    for candidate in (Path("C:/Windows/Fonts") / name, Path("C:/Windows/Fonts/segoeuib.ttf")):
        try:
            face = ImageFont.truetype(str(candidate), size)
            if name == "bahnschrift.ttf":
                try:
                    face.set_variation_by_name("Bold")
                except (OSError, ValueError):
                    pass
            return face
        except OSError:
            continue
    return ImageFont.load_default(size)


def scene(slug: str, width: int, height: int, palette, night: bool) -> Image.Image:
    """Sky gradient, a glowing sun or moon, stars at night and layered ridges."""
    top, bottom, sun, ridge = (rgb(value) for value in palette)
    rng = random.Random(slug)
    image = Image.new("RGB", (width, height), top)
    pixels = ImageDraw.Draw(image)
    for y in range(height):
        pixels.line([(0, y), (width, y)], fill=mix(top, bottom, (y / height) ** 1.4))
    if night:
        for _ in range(int(width * height / 1800)):
            x, y = rng.randrange(width), rng.randrange(int(height * 0.7))
            shade = rng.randint(150, 255)
            pixels.point((x, y), fill=(shade, shade, min(255, shade + 20)))
    radius = max(10, int(min(width, height) * rng.uniform(0.11, 0.16)))
    cx, cy = int(width * rng.uniform(0.74, 0.88)), int(height * rng.uniform(0.2, 0.32))
    glow = Image.new("L", (width, height), 0)
    ImageDraw.Draw(glow).ellipse((cx - radius * 2.2, cy - radius * 2.2, cx + radius * 2.2, cy + radius * 2.2), fill=110)
    glow = glow.filter(ImageFilter.GaussianBlur(radius * 0.9))
    image = Image.composite(Image.new("RGB", (width, height), sun), image, glow)
    pixels = ImageDraw.Draw(image)
    pixels.ellipse((cx - radius, cy - radius, cx + radius, cy + radius), fill=sun)
    water = slug.split("/")[0] in WATER
    layers = 2 if water else 4
    for layer in range(layers):
        t = (layer + 1) / 4
        color = mix(mix(bottom, ridge, 0.35), ridge, t)
        base = height * ((0.5 + 0.07 * layer) if water else (0.55 + 0.12 * layer))
        rough = height * ((0.08 - 0.02 * layer) if water else (0.16 - 0.025 * layer))
        points, x, y = [(0, height)], 0.0, base + rng.uniform(-rough, rough)
        step = max(4, width // 60)
        phase = rng.uniform(0, math.tau)
        while x <= width + step:
            y += rng.uniform(-rough, rough) * 0.35
            y = min(max(y, base - rough), base + rough * 0.6)
            points.append((x, y + math.sin(x / width * math.tau * (1 + layer) + phase) * rough * 0.3))
            x += step
        points.append((width, height))
        pixels.polygon(points, fill=color)
    if water:
        horizon = int(height * 0.64)
        deep, near = mix(bottom, ridge, 0.55), ridge
        for y in range(horizon, height):
            pixels.line([(0, y), (width, y)], fill=mix(deep, near, (y - horizon) / (height - horizon)))
        # The sun's path on the water: short bright strokes that thin out toward the viewer.
        for y in range(horizon + 2, height, max(2, height // 70)):
            depth = (y - horizon) / (height - horizon)
            half = radius * (0.5 + depth * 1.6) * rng.uniform(0.4, 1.0)
            pixels.line([(cx - half, y), (cx + half, y)], fill=mix(sun, near, 0.25 + depth * 0.6),
                        width=max(1, height // 220))
    return image


def lettered(image: Image.Image, name: str, face_name: str, *, area: float, anchor_y: float) -> Image.Image:
    """The game's name across the picture, with a soft shadow, wrapped to fit."""
    width, height = image.size
    size = int(height * area)
    words, lines = name.split(), []
    face = font(face_name, size)
    while True:
        lines, line = [], ""
        for word in words:
            trial = (line + " " + word).strip()
            if line and face.getlength(trial) > width * 0.86:
                lines.append(line)
                line = word
            else:
                line = trial
        lines.append(line)
        if max(face.getlength(text) for text in lines) <= width * 0.86 or size < 10:
            break
        size = int(size * 0.9)
        face = font(face_name, size)
    shadow = Image.new("L", image.size, 0)
    ink = ImageDraw.Draw(shadow)
    total = len(lines) * size * 1.1
    y0 = height * anchor_y - total / 2
    for number, text in enumerate(lines):
        x = (width - face.getlength(text)) / 2
        ink.text((x, y0 + number * size * 1.1), text, font=face, fill=255)
    blurred = shadow.filter(ImageFilter.GaussianBlur(max(2, size // 10)))
    image = Image.composite(Image.new("RGB", image.size, (0, 0, 0)), image, blurred.point(lambda v: int(v * 0.75)))
    draw = ImageDraw.Draw(image)
    for number, text in enumerate(lines):
        x = (width - face.getlength(text)) / 2
        draw.text((x, y0 + number * size * 1.1), text, font=face, fill=(250, 248, 240))
    return image


def logo(name: str, face_name: str) -> Image.Image:
    """A transparent 640x360 logo, as the library banner expects."""
    canvas = Image.new("RGBA", (640, 360), (0, 0, 0, 0))
    mask = lettered(Image.new("RGB", (640, 360), (0, 0, 0)), name.upper(), face_name, area=0.22, anchor_y=0.5)
    alpha = mask.convert("L").point(lambda v: 255 if v > 200 else int(v * 0.9))
    fill = Image.new("RGBA", (640, 360), (255, 246, 228, 255))
    canvas.paste(fill, (0, 0), alpha)
    return canvas


def draw_art(mirror: Path, slug: str, name: str, palette, night: bool, face_name: str, *, hero: bool) -> None:
    folder = mirror / "covers" / slug
    folder.mkdir(parents=True, exist_ok=True)
    header = lettered(scene(slug, 460, 215, palette, night), name, face_name, area=0.2, anchor_y=0.42)
    header.save(folder / "header.jpg", quality=90)
    poster = lettered(scene(slug + "/poster", 600, 900, palette, night), name, face_name, area=0.085, anchor_y=0.8)
    poster.save(folder / "library_600x900.jpg", quality=88)
    if hero:
        scene(slug + "/hero", 1920, 620, palette, night).save(folder / "library_hero.jpg", quality=86)
        logo(name, face_name).save(folder / "logo.png", optimize=True)


# ------------------------------------------------------------------ page

def main() -> None:
    target = Path(sys.argv[1]).resolve()
    target.mkdir(parents=True, exist_ok=True)
    mirror = make_mirror(target)
    catalog = MirrorCatalog(mirror, out_dir=target / ".workbench" / "mirror-catalog", root=target)
    catalog.build()
    names = {slug: name for slug, name, *_ in GAMES}
    write_browser(catalog, installed_games=[
        {"app_id": str(7000 + index), "name": names[slug], "store": "Steam"} for index, slug in enumerate(INSTALLED)])

    heroes = sorted(INSTALLED)
    for slug, name, _genre, palette, night, face_name, _cheats in GAMES:
        draw_art(mirror, slug, name, palette, night, face_name, hero=slug in heroes)
    # Point the page at the pictures, the way a library with saved Steam art reads (the
    # generator only lists art it verified, which needs the Sync cover index).
    page = target / ".workbench" / "mirror-catalog" / "browser.html"
    html = page.read_bytes().decode("utf-8")
    pattern = re.compile(r'(<script type="application/json" id="catalog-data">)(.*?)(</script>)', re.S)
    match = pattern.search(html)
    if not match:
        sys.exit("catalog data not found in the rendered page")
    data = json.loads(match.group(2))
    for row in data["titles"]:
        if row[0] in names:
            row[2] = f"covers/{row[0]}/header.jpg"
    data["portraits"] = {"dir": "covers", "file": "library_600x900.jpg", "ids": sorted(names)}
    data["library_art"] = {"dir": "covers", "hero": "library_hero.jpg", "logo": "logo.png",
                           "heroes": heroes, "logos": [MAIN]}
    embedded = json.dumps(data, separators=(",", ":")).replace("<", "\\u003c")
    html = html[:match.start(2)] + embedded + html[match.end(2):]
    page.write_bytes(html.encode("utf-8"))
    print(page)


if __name__ == "__main__":
    main()
