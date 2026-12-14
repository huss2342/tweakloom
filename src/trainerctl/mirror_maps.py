"""One offline interactive map page per mirrored map.

Same posture as the reference browser: a single page with a sha256-pinned
script (its styles come from one stylesheet beside the pages, written on
every refresh), third-party strings reaching the DOM only through
textContent, and no network at all. Tiles resolve as ``file://`` URLs into the
read-only mirror, so a recorded 404 is coverage data rather than an error.

Inventory, never evidence: a drawn pin is a mirrored claim, not a tested one.
"""
from __future__ import annotations

import functools
import hashlib
import json
import math
import re
import sqlite3
import stat
import os
from contextlib import closing
from pathlib import Path
from urllib.parse import quote, unquote, urljoin, urlsplit, urlunsplit
from uuid import uuid4

from .catalog_publication import sha256_file
from .datapacks import MAP_JSON_MAX_BYTES
from .files import PlainDirectories, atomic_write_utf8, reject_link, require_plain_path
from .library_layout import DATAPACK_DIR
from .mirror_browser import DASHBOARD_CSS, STYLE as LIBRARY_STYLE, _file_base, _relative_link, _script_hash
from .mirror_map_tiles import MapTileError, effective_tile_source, extract_pmtiles
from .mirror_catalog import (
    BROWSER_NAME,
    COVERAGE_PMTILES,
    DEFAULT_TILE_SIZE,
    HEX_COLOR_RE,
    MAPS_DIRNAME,
    SECRET_NAME_RE,
    UNDEFINED_TOKEN,
    MirrorCatalog,
    MirrorError,
)

TILES_DIRNAME = "tiles"
PINS_NAME = "pins.geojson"
CATEGORIES_NAME = "categories.json"
IMAGES_NAME = "images.json"
PMTILES_ARCHIVE = f"{TILES_DIRNAME}/map.pmtiles"

# The mirror bounds every file these pages read; these caps exist so that one
# pathological source file cannot produce a page nobody can open.
MAX_JSON_BYTES = MAP_JSON_MAX_BYTES
MAX_PINS = 20000
MAX_CATEGORIES = 400
MAX_ZOOM = 26

PIN_IMAGE_SIZES = (750, 1920, 50)
PIN_IMAGE_EXTENSION = re.compile(r"\.(?:avif|gif|ico|jpe?g|png|svg|webp)$", re.I)

# Pin rows are compact arrays; these positions are the contract shared with the
# inline script below, which redeclares them as its own constants.
PIN_LNG, PIN_LAT, PIN_TITLE, PIN_DESCRIPTION, PIN_CATEGORY, PIN_SUBCATEGORY, PIN_IMAGE, \
    PIN_GAME = range(8)
UNKNOWN_CATEGORY = ""

MAP_COLUMNS = (
    "source_map_id", "source_title_id", "stable_id", "name", "slug", "min_zoom", "max_zoom",
    "initial_zoom", "tms", "tile_size", "coverage_kind", "background", "thumbnail",
    "pins_with_coords", "pins_with_image", "pin_count", "category_count", "tile_available",
    "tile_missing", "source_path",
)
_MAP_SELECT = ", ".join(f"m.{column}" for column in MAP_COLUMNS) + ", t.name AS title_name"
_MAP_FROM = " FROM maps m LEFT JOIN titles t ON t.source_title_id = m.source_title_id"


def tile_path(z: int, sx: int, sy: int, tms: bool) -> str:
    """Mirror-relative path of one 256px tile, given screen column and row."""
    z, sx, sy = int(z), int(sx), int(sy)
    if tms:
        # TMS rows count up from the south. Verified against the map's own
        # thumbnail; the inversion is load-bearing, not a simplification.
        return f"{TILES_DIRNAME}/{z}/{sx}/{(2 ** z - 1) - sy}.webp"
    return f"{TILES_DIRNAME}/{z}/{sy}/{sx}.webp"


SCRIPT = r"""
(() => {
const D = JSON.parse(document.getElementById('map-data').textContent);
const M = D.map;
const LNG = 0, LAT = 1, TITLE = 2, DESC = 3, CAT = 4, SUB = 5, IMAGE = 6, GAME = 7;
const MAX_TILES = 1024;
// Browser layout can cap the layer's used dimensions at very large zooms.
const MAX_PERCENT_WORLD = 2 ** 24;
const viewport = document.getElementById('map-viewport');
const tiles = document.getElementById('tile-layer');
const markers = document.getElementById('pin-layer');
const panel = document.getElementById('pin-panel');
const sidebar = document.getElementById('category-list');
const unlocatedSection = document.getElementById('unlocated-section');
const unlocatedList = document.getElementById('unlocated-list');
const search = document.getElementById('pin-search');
const level = document.getElementById('zoom-level');
const slider = document.getElementById('zoom-slider');
const pinLocations = M.tileSize * 2 ** M.maxZoom > MAX_PERCENT_WORLD ? new Map() : null;
let pinWorld = 0;

const el = (tag, cls, text) => {
  const node = document.createElement(tag);
  if (cls) node.className = cls;
  if (text !== undefined) node.textContent = String(text);
  return node;
};
const clamp = (value, low, high) => value < low ? low : (value > high ? high : value);
const asset = (rel) => rel ? D.base + rel.split('/').map(encodeURIComponent).join('/') : '';
const tileAsset = (rel) => M.tileBase + rel.split('/').map(encodeURIComponent).join('/');
const span = () => Math.pow(2, zoom);
const size = () => M.tileSize * span();

const CATS = new Map();
D.categories.forEach((row) => CATS.set(row.id, row));
const enabled = new Set();

document.getElementById('map-name').textContent = M.name;
document.getElementById('map-subtitle').textContent = [
  M.titleName,
  M.tileMissing ? 'Partial map' : '',
].filter(Boolean).join(' · ');
if (M.background) viewport.style.background = M.background;
if (M.thumbnail) {
  const thumb = document.getElementById('map-thumb');
  thumb.addEventListener('error', () => { thumb.hidden = true; });
  thumb.src = asset(M.thumbnail);
  thumb.hidden = false;
}

function tilePath(z, sx, sy) {
  return M.tms
    ? 'tiles/' + z + '/' + sx + '/' + (Math.pow(2, z) - 1 - sy) + '.webp'
    : 'tiles/' + z + '/' + sy + '/' + sx + '.webp';
}

function project(lng, lat, world) {
  const mercator = clamp(lat, -85.0511287798066, 85.0511287798066) * Math.PI / 360;
  return [(lng + 180) / 360 * world,
          (1 - Math.log(Math.tan(Math.PI / 4 + mercator)) / Math.PI) / 2 * world];
}

function initialZoom() {
  if (M.initialZoom !== null) return clamp(M.initialZoom, M.minZoom, M.maxZoom);
  const bounds = M.viewBounds || [0, 0, 1, 1];
  const width = Math.max(1, viewport.clientWidth - 48);
  const height = Math.max(1, viewport.clientHeight - 48);
  const fit = Math.floor(Math.log2(Math.min(width / (M.tileSize * (bounds[2] - bounds[0])),
                                         height / (M.tileSize * (bounds[3] - bounds[1])))));
  return clamp(fit, M.minZoom, M.maxZoom);
}
let zoom = initialZoom();

function recentre(z) {
  const world = M.tileSize * Math.pow(2, z);
  if (M.viewBounds) {
    const b = M.viewBounds;
    return [(b[0] + b[2]) * world / 2, (b[1] + b[3]) * world / 2];
  }
  const points = D.pins.filter((pin) => pin[LNG] !== null)
    .map((pin) => project(pin[LNG], pin[LAT], world));
  if (!points.length) return [world / 2, world / 2];
  return [(Math.min(...points.map(p => p[0])) + Math.max(...points.map(p => p[0]))) / 2,
          (Math.min(...points.map(p => p[1])) + Math.max(...points.map(p => p[1]))) / 2];
}

let centre = recentre(zoom);

function place() {
  const shift = 'translate3d(' + Math.round(viewport.clientWidth / 2 - centre[0]) + 'px,'
    + Math.round(viewport.clientHeight / 2 - centre[1]) + 'px,0)';
  if (tiles) tiles.style.transform = shift;
  markers.style.transform = shift;
}

function drawTiles() {
  if (!tiles) return;
  tiles.textContent = '';
  const world = size();
  tiles.style.width = world + 'px';
  tiles.style.height = world + 'px';
  const dx = viewport.clientWidth / 2 - centre[0];
  const dy = viewport.clientHeight / 2 - centre[1];
  const left = Math.max(0, Math.floor(-dx / M.tileSize));
  const right = Math.min(span() - 1, Math.ceil((viewport.clientWidth - dx) / M.tileSize));
  const top = Math.max(0, Math.floor(-dy / M.tileSize));
  const bottom = Math.min(span() - 1, Math.ceil((viewport.clientHeight - dy) / M.tileSize));
  if (right < left || bottom < top) return;
  if ((right - left + 1) * (bottom - top + 1) > MAX_TILES) return;
  const fragment = document.createDocumentFragment();
  for (let row = top; row <= bottom; row++) {
    for (let column = left; column <= right; column++) {
      const key = zoom + '/' + column + '/' + row;
      const relative = M.tileIndex === null ? tilePath(zoom, column, row) : M.tileIndex[key];
      // Never request recorded gaps or invent paths for unavailable downloads.
      if (!relative) continue;
      const tile = el('img', 'map-tile');
      tile.alt = '';
      tile.draggable = false;
      tile.style.width = M.tileSize + 'px';
      tile.style.height = M.tileSize + 'px';
      tile.style.left = (column * M.tileSize) + 'px';
      tile.style.top = (row * M.tileSize) + 'px';
      // A missing tile is recorded coverage, so it is hidden instead of reported.
      tile.addEventListener('error', () => { tile.hidden = true; });
      tile.src = tileAsset(relative);
      fragment.append(tile);
    }
  }
  tiles.append(fragment);
}

function drawPins() {
  markers.textContent = '';
  unlocatedList.textContent = '';
  pinLocations?.clear();
  const query = search.value.trim().toLowerCase();
  const fragment = document.createDocumentFragment();
  D.pins.forEach((pin) => {
    if (!enabled.has(pin[CAT])) return;
    const title = pin[TITLE] || '';
    if (query && !title.toLowerCase().includes(query)) return;
    if (pin[LNG] === null) {
      const item = el('li');
      const button = el('button', 'unlocated-pin', title || 'Untitled pin');
      button.type = 'button';
      button.setAttribute('aria-controls', 'pin-panel');
      button.addEventListener('click', () => openPin(pin));
      item.append(button);
      unlocatedList.append(item);
      return;
    }
    const marker = el('button', 'pin');
    marker.type = 'button';
    positionPin(marker, pin, pinWorld);
    pinLocations?.set(marker, pin);
    const colour = (CATS.get(pin[CAT]) || {}).color;
    if (colour) marker.style.background = colour;
    marker.setAttribute('aria-label', title || 'Untitled pin');
    marker.addEventListener('click', () => openPin(pin));
    fragment.append(marker);
  });
  markers.append(fragment);
  unlocatedSection.hidden = unlocatedList.childElementCount === 0;
}

function positionPin(marker, pin, world) {
  const usePixels = world > MAX_PERCENT_WORLD;
  const [x, y] = project(pin[LNG], pin[LAT], usePixels ? world : 100);
  const unit = usePixels ? 'px' : '%';
  marker.style.left = x + unit;
  marker.style.top = y + unit;
}

function resizePins(world) {
  if (world === pinWorld) return;
  markers.style.width = markers.style.height = world + 'px';
  if (pinLocations && (world > MAX_PERCENT_WORLD || pinWorld > MAX_PERCENT_WORLD)) {
    for (const [marker, pin] of pinLocations) positionPin(marker, pin, world);
  }
  pinWorld = world;
}

function openPin(pin) {
  panel.textContent = '';
  panel.hidden = false;
  const head = el('div', 'panel-head');
  head.append(el('h3', '', pin[TITLE] || 'Untitled pin'));
  const close = el('button', 'reset');
  close.type = 'button';
  close.textContent = 'Close';
  close.addEventListener('click', () => { panel.hidden = true; });
  head.append(close);
  panel.append(head);
  if (pin[DESC]) panel.append(el('p', 'pin-desc', pin[DESC]));
  const category = CATS.get(pin[CAT]) || {};
  const subcategory = D.subcategories[pin[SUB]] || null;
  const facts = el('dl', 'pin-facts');
  const fact = (label, value) => {
    const row = el('div');
    row.append(el('dt', '', label), el('dd', '', value));
    facts.append(row);
  };
  if (category.title) fact('Category', category.title);
  if (subcategory && subcategory.title) fact('Subcategory', subcategory.title);
  if (pin[LNG] !== null) fact('Web Mercator', pin[LNG].toFixed(5) + ', ' + pin[LAT].toFixed(5));
  else fact('Map position', 'Unavailable');
  if (pin[GAME]) fact('Game coordinates', pin[GAME]);
  if (category.description) fact('Category note', category.description);
  panel.append(facts);
  if (pin[IMAGE]) {
    const image = el('img', 'pin-image');
    image.alt = pin[TITLE] || '';
    image.loading = 'lazy';
    // The image is the evidence; its mirror path means nothing to a reader.
    image.addEventListener('error', () => { image.hidden = true; fact('Image', 'Unavailable offline'); });
    image.src = asset(pin[IMAGE]);
    panel.append(image);
  }
}

function buildSidebar() {
  sidebar.textContent = '';
  const counts = new Map();
  D.pins.forEach((pin) => counts.set(pin[CAT], (counts.get(pin[CAT]) || 0) + 1));
  D.categories.forEach((category) => {
    const row = el('label', 'cat-row');
    const box = el('input');
    box.type = 'checkbox';
    box.addEventListener('change', () => {
      if (box.checked) enabled.add(category.id);
      else enabled.delete(category.id);
      drawPins();
    });
    const swatch = el('span', 'cat-swatch');
    if (category.color) swatch.style.background = category.color;
    row.append(box, swatch, el('span', 'cat-title', category.title),
               el('span', 'cat-count', counts.get(category.id) || 0));
    if (category.description) row.title = category.description;
    sidebar.append(row);
  });
}

function render() {
  const world = size();
  centre = [clamp(centre[0], 0, world), clamp(centre[1], 0, world)];
  place();
  drawTiles();
  resizePins(world);
  slider.value = zoom;
  level.textContent = 'zoom ' + zoom + ' of ' + M.minZoom + '\u2013' + M.maxZoom;
}

function setZoom(value, offsetX = 0, offsetY = 0) {
  const next = clamp(value, M.minZoom, M.maxZoom);
  if (next === zoom) return;
  const scale = Math.pow(2, next - zoom);
  centre = [(centre[0] + offsetX) * scale - offsetX,
            (centre[1] + offsetY) * scale - offsetY];
  zoom = next;
  render();
}

slider.min = M.minZoom;
slider.max = M.maxZoom;
slider.disabled = M.minZoom === M.maxZoom;
slider.addEventListener('input', () => setZoom(slider.valueAsNumber));
document.getElementById('zoom-in').addEventListener('click', () => setZoom(zoom + 1));
document.getElementById('zoom-out').addEventListener('click', () => setZoom(zoom - 1));
document.getElementById('zoom-reset').addEventListener('click', () => {
  zoom = initialZoom();
  centre = recentre(zoom);
  render();
});
search.addEventListener('input', drawPins);
window.addEventListener('resize', render);
if (typeof ResizeObserver !== 'undefined') new ResizeObserver(render).observe(viewport);
document.addEventListener('keydown', (event) => {
  const tag = (event.target && event.target.tagName) || '';
  if (tag === 'INPUT' || tag === 'SELECT' || tag === 'TEXTAREA') return;
  if (event.key === '+' || event.key === '=') setZoom(zoom + 1);
  else if (event.key === '-' || event.key === '_') setZoom(zoom - 1);
  else return;
  event.preventDefault();
});

let wheelDelta = 0;
let lastWheelTime = -Infinity;
viewport.addEventListener('wheel', (event) => {
  const mode = event.deltaMode;
  if (event.ctrlKey || event.metaKey || !event.deltaY) return;
  event.preventDefault();
  const delta = event.deltaY * (mode === 1 ? 16 : mode === 2 ? viewport.clientHeight : 1);
  // Accumulate small trackpad deltas before changing the raster level.
  if (event.timeStamp - lastWheelTime > 200 || wheelDelta * delta < 0) wheelDelta = 0;
  lastWheelTime = event.timeStamp;
  wheelDelta += delta;
  if (Math.abs(wheelDelta) < 40) return;
  const step = wheelDelta < 0 ? 1 : -1;
  wheelDelta = 0;
  const rect = viewport.getBoundingClientRect();
  const offsetX = event.clientX - rect.left - viewport.clientLeft - viewport.clientWidth / 2;
  const offsetY = event.clientY - rect.top - viewport.clientTop - viewport.clientHeight / 2;
  setZoom(zoom + step, offsetX, offsetY);
}, { passive: false });

let drag = null;
viewport.addEventListener('pointerdown', (event) => {
  if (event.button !== 0) return;
  drag = {x: event.clientX, y: event.clientY, ox: event.clientX, oy: event.clientY,
          id: event.pointerId, far: false};
  viewport.classList.add('dragging');
});
viewport.addEventListener('pointermove', (event) => {
  if (!drag) return;
  if (!drag.far && Math.abs(event.clientX - drag.ox) + Math.abs(event.clientY - drag.oy) > 3) {
    drag.far = true;
    // Captured only once the gesture is really a pan: capturing on pointerdown
    // retargets the click to the viewport and markers stop opening.
    viewport.setPointerCapture(drag.id);
  }
  if (!drag.far) return;
  centre = [centre[0] - (event.clientX - drag.x), centre[1] - (event.clientY - drag.y)];
  drag.x = event.clientX;
  drag.y = event.clientY;
  place();
});
const release = () => {
  if (!drag) return;
  const moved = drag.far;
  drag = null;
  viewport.classList.remove('dragging');
  if (moved) render();
};
viewport.addEventListener('pointerup', release);
viewport.addEventListener('pointercancel', release);

buildSidebar();
render();
drawPins();
})();
"""

# The viewer layout, after the shared base (dashboard.css). Generated pages link
# both through one stylesheet beside them (write_map_stylesheet), so a style edit
# never re-renders a map page.
VIEWER_CSS = Path(__file__).resolve().parent / "ui" / "map-viewer.css"
MAP_STYLESHEET = "map-pages.css"


def _number(value: object) -> float | None:
    if isinstance(value, (int, float)) and not isinstance(value, bool):
        return float(value) if math.isfinite(value) else None
    return None


def _zoom(value: object, fallback: int) -> int:
    number = _number(value)
    return int(number) if number is not None and 0 <= number <= MAX_ZOOM else int(fallback)


def _colour(value: object) -> str | None:
    """Only a literal hex colour may reach generated CSS; anything else is dropped."""
    text = str(value or "").strip()
    return text if HEX_COLOR_RE.fullmatch(text) else None


def _text(value: object, limit: int = 2000) -> str:
    return str(value or "").strip()[:limit]


def _unsafe(*values: object) -> bool:
    """Credential-shaped and recorded-defect references never reach a generated page."""
    texts = [str(value or "") for value in values]
    return any(SECRET_NAME_RE.search(text)
               or UNDEFINED_TOKEN.search(Path(text.replace("\\", "/")).name)
               for text in texts if text)


def _plain_file(path: Path) -> bool:
    try:
        require_plain_path(path)
        return path.is_file()
    except (OSError, ValueError):
        return False


def _read_json(path: Path, touched: list | None = None):
    """Mirror JSON is untrusted input: bounded, plain files only, and never fatal.

    ``touched`` collects the path; a read error that may pass (anything but a
    missing file) adds None, so the page that saw it is not recorded as current.
    """
    if touched is not None:
        touched.append(path)
    try:
        require_plain_path(path)
        if path.stat().st_size > MAX_JSON_BYTES:
            return None
        with open(path, "rb") as handle:
            return json.load(handle)
    except FileNotFoundError:
        return None
    except (OSError, ValueError, TypeError, RecursionError) as error:
        if touched is not None and isinstance(error, OSError):
            touched.append(None)
        return None


def _map_directory(mirror_root: Path, row: dict, touched: list | None = None) -> Path | None:
    """The map's own directory, or None when the index points outside the mirror."""
    root = Path(mirror_root)
    relative = str(row.get("source_path") or "").replace("\\", "/").strip("/")
    candidate = (root / relative) if relative else (
        root / MAPS_DIRNAME / str(row.get("source_title_id") or "")
        / str(row.get("source_map_id") or ""))
    if touched is not None:
        touched.append(candidate)
    try:
        require_plain_path(candidate)
        resolved = candidate.resolve()
        resolved.relative_to(root.resolve())
        require_plain_path(resolved)
    except (OSError, ValueError):
        return None
    return resolved


def _pin_image_path(value: object) -> str | None:
    """Canonicalize an image reference to a path; the host is never consulted."""
    if (not isinstance(value, str) or _unsafe(value)
            or re.search(r"[\x00-\x20\\{}]|%7[bd]", value, re.I)):
        return None
    try:
        url = urlsplit(urljoin("https://mirror.invalid", value))
        if url.username or url.password or not PIN_IMAGE_EXTENSION.search(url.path):
            return None
        if any(re.fullmatch(r"(?:undefined|null|nan)(?:\.[a-z0-9]+)?", part, re.I)
               for part in unquote(url.path).split("/")):
            return None
        path = quote(url.path, safe="/%:@!$&'()*+,;=-._~")
        query = quote(url.query, safe="%/:?@!$&()*+,;=-._~")
        if not path.startswith("/"):
            return None
        return path + (("?" + query) if query else "")
    except ValueError:
        return None


def _image_index(payload: object, *, package_dir: str = '') -> dict[str, str]:
    """The map's own download log: image path -> mirror-relative local path."""
    records = payload.get("images") if isinstance(payload, dict) else payload
    index: dict[str, str] = {}
    for record in records if isinstance(records, list) else ():
        if not isinstance(record, dict) or not record.get("available"):
            continue
        key = _pin_image_path(record.get("url"))
        local = _text(record.get("path"), 600)
        if not key or not local or _unsafe(key, local):
            continue
        if package_dir:
            if not local.startswith('assets/') or not PIN_IMAGE_EXTENSION.search(local):
                continue
            local = f'{package_dir}/{local}'
        index.setdefault(key, local)
    return index


def _pin_image(properties: dict, images: dict[str, str], mirror_root: Path, *, lookup=None) -> str | None:
    """Resolve path/URL/ID references through downloaded local images."""
    templates = [_text(properties.get("imagePath"), 600)]
    image_id = properties.get("imageId")
    if (isinstance(image_id, (str, int)) and not isinstance(image_id, bool)
            and re.fullmatch(r"[A-Za-z0-9_-]+", str(image_id))):
        templates.append(f"/game_map_pin/{image_id}/{{size}}.webp")
    for template in templates:
        if not template or _unsafe(template):
            continue
        sizes: tuple = PIN_IMAGE_SIZES if "{size}" in template else (None,)
        if "{size}" in template:
            probe = _pin_image_path(template.replace("{size}", str(PIN_IMAGE_SIZES[0])))
            if not probe or not probe.split("?")[0].startswith("/game_map_pin/"):
                continue
        for size in sizes:
            key = _pin_image_path(template.replace("{size}", str(size)) if size else template)
            local = images.get(key) if key else None
            if not local:
                continue
            if lookup is not None:
                if found := lookup(local):
                    return found
                continue
            parts = local.split("/")
            if (local.startswith("/") or "\\" in local or ":" in local
                    or any(part in ("", ".", "..") for part in parts)):
                continue
            candidate = Path(mirror_root).joinpath(*parts)
            if _plain_file(candidate):
                return local
    return None


def _game_coords(value: object) -> str | None:
    if value is None or isinstance(value, bool):
        return None
    if isinstance(value, (dict, list)):
        return json.dumps(value, separators=(",", ":"), sort_keys=True)[:200]
    return _text(value, 200) or None


def _pin_rows(payload: object, images: dict[str, str], mirror_root: Path,
              touched: list | None = None) -> list[list]:
    """Every feature, keeping pins whose coordinates never arrived.

    ``touched`` collects each image folder consulted: a page names an image
    only by path, so the folder's entries (its time) are all it depends on.
    """
    features = payload.get("features") if isinstance(payload, dict) else None
    rows: list[list] = []
    # One page observes a quiescent library. Validate each parent once and use
    # cached directory-entry metadata to reject every redirected/non-file leaf.
    # No cache survives this page, so a later moved/replaced directory is checked.
    parents: dict[Path, set[str]] = {}
    root = Path(mirror_root)

    def lookup(local):
        parts = local.split('/')
        if local.startswith('/') or '\\' in local or ':' in local or any(part in ('', '.', '..') for part in parts):
            return None
        candidate = root.joinpath(*parts)
        try:
            if candidate.parent not in parents:
                if touched is not None:
                    touched.append(candidate.parent)
                require_plain_path(candidate.parent)
                names = set()
                with os.scandir(candidate.parent) as entries:
                    for entry in entries:
                        info = entry.stat(follow_symlinks=False)
                        if stat.S_ISREG(info.st_mode) and not getattr(info, 'st_file_attributes', 0) & 0x400:
                            names.add(os.path.normcase(entry.name))
                parents[candidate.parent] = names
            return local if os.path.normcase(candidate.name) in parents[candidate.parent] else None
        except (OSError, ValueError) as error:
            if touched is not None and isinstance(error, OSError) and not isinstance(error, FileNotFoundError):
                touched.append(None)
            return None
    for feature in features if isinstance(features, list) else ():
        if not isinstance(feature, dict):
            continue
        geometry = feature.get("geometry")
        points = geometry.get("coordinates") if isinstance(geometry, dict) else None
        lng = lat = None
        if isinstance(points, list) and len(points) >= 2:
            lng, lat = _number(points[0]), _number(points[1])
            if lng is None or lat is None:
                lng = lat = None
        properties = feature.get("properties")
        properties = properties if isinstance(properties, dict) else {}
        rows.append([
            lng, lat,
            _text(properties.get("title"), 300),
            _text(properties.get("description")),
            _text(properties.get("externalId"), 120),
            _text(properties.get("subcategoryExternalId"), 120),
            _pin_image(properties, images, mirror_root, lookup=lookup),
            _game_coords(properties.get("gameCoords")),
        ])
        if len(rows) >= MAX_PINS:
            break
    return rows


def _category_rows(payload: object, pins: list[list]) -> tuple[list[dict], dict[str, dict]]:
    """Sidebar rows and subcategory lookups; pins are re-pointed at a real bucket."""
    entries = payload.get("categories") if isinstance(payload, dict) else None
    ordered: list[tuple[float, dict]] = []
    for entry in entries if isinstance(entries, list) else ():
        if not isinstance(entry, dict):
            continue
        external = _text(entry.get("externalId"), 120)
        if not external:
            continue
        order = _number(entry.get("displayOrder"))
        ordered.append((order if order is not None else 0.0, {
            "id": external,
            "title": _text(entry.get("title"), 160) or external,
            "color": _colour(entry.get("color")),
            "visible": bool(entry.get("visibleByDefault")),
            "description": _text(entry.get("description"), 400) or None,
        }))
    ordered.sort(key=lambda item: (item[0], item[1]["title"].lower()))
    rows = [row for _, row in ordered][:MAX_CATEGORIES]
    known = {row["id"] for row in rows}

    sub_entries = payload.get("subcategories") if isinstance(payload, dict) else None
    subs: dict[str, dict] = {}
    for entry in sub_entries if isinstance(sub_entries, list) else ():
        if not isinstance(entry, dict):
            continue
        external = _text(entry.get("externalId"), 120)
        if not external:
            continue
        subs[external] = {"title": _text(entry.get("title"), 160) or external,
                          "category": _text(entry.get("categoryExternalId"), 120)}

    # Real pin externalId is a pin identity. Modern maps bind categories
    # through subcategoryExternalId; retain the older direct-category contract
    # only when it actually matches a known category.
    for pin in pins:
        if pin[PIN_CATEGORY] not in known:
            category = subs.get(pin[PIN_SUBCATEGORY], {}).get("category")
            if category in known:
                pin[PIN_CATEGORY] = category

    # A pin whose category never arrived still has to be reachable, so it gets
    # one honest bucket instead of disappearing from the map.
    if any(pin[PIN_CATEGORY] not in known for pin in pins):
        rows.append({"id": UNKNOWN_CATEGORY, "title": "Uncategorised", "color": None,
                     "visible": True, "description": None})
        for pin in pins:
            if pin[PIN_CATEGORY] not in known:
                pin[PIN_CATEGORY] = UNKNOWN_CATEGORY
    return rows, subs


def _loose_tiles(directory: Path, tms: bool, source: dict | None = None,
                 manifest: object = None, touched: list | None = None) -> dict[str, str]:
    """Map acquisition job coordinates to screen XYZ, independent of storage.

    Job keys are z/x/y in the selected source's scheme. Older logs without keys
    are decoded using that source's URL template, including legacy z/y/x XYZ.
    ``touched`` collects every tile folder listed (the index depends on their
    entries only, never on tile bytes).
    """
    source = source or {"legacy": True}
    if manifest is None:
        if touched is not None:
            touched.append(directory / "tile-manifest.json")
        manifest = _read_json(directory / "tile-manifest.json")
    entries = manifest.get("tiles") if isinstance(manifest, dict) else None
    index = {}
    parents: dict[Path, set[str]] = {}
    plain = PlainDirectories()
    template = source.get("urlTemplate")
    url_pattern = None
    if isinstance(template, str) and all("{" + axis + "}" in template for axis in "zxy"):
        seen = set()
        pieces = []
        for piece in re.split(r"(\{[zxy]\})", template):
            if re.fullmatch(r"\{[zxy]\}", piece):
                axis = piece[1]
                pieces.append(f"(?P={axis})" if axis in seen else f"(?P<{axis}>[0-9]+)")
                seen.add(axis)
            else:
                pieces.append(re.escape(piece))
        url_pattern = re.compile("".join(pieces))

    def job_coords(entry):
        key = entry.get("key")
        if key is not None:
            if isinstance(key, str) and re.fullmatch(r"[0-9]+/[0-9]+/[0-9]+", key):
                return tuple(map(int, key.split("/")))
            return None
        url = str(entry.get("url") or "")
        if url_pattern is not None:
            match = url_pattern.fullmatch(url)
            return tuple(int(match[axis]) for axis in "zxy") if match else None
        # Legacy logs predate saved templates. Their URL order is known; an
        # explicit source without a template retains ordinary z/x/y semantics.
        try:
            match = re.search(r"/([0-9]+)/([0-9]+)/([0-9]+)\.(?:webp|png|jpg|jpeg|avif)$",
                              urlsplit(url).path)
        except ValueError:
            return None
        if not match:
            return None
        z, a, b = map(int, match.groups())
        return (z, b, a) if source.get("legacy") and not tms else (z, a, b)

    def raster_file(path: Path) -> bool:
        # One generation observes a quiescent library. Reuse validated parent
        # directories for sibling tiles, but inspect every leaf for redirects.
        # Rewalking all ancestors per tile multiplies millions of filesystem
        # calls without adding a stronger concurrent-writer guarantee; sibling
        # tile directories also share their ancestry (PlainDirectories).
        try:
            if path.parent not in parents:
                if touched is not None:
                    touched.append(path.parent)
                plain.require(path.parent)
                names = set()
                with os.scandir(path.parent) as entries:
                    for entry in entries:
                        info = entry.stat(follow_symlinks=False)
                        if stat.S_ISREG(info.st_mode) and not getattr(info, 'st_file_attributes', 0) & 0x400:
                            names.add(os.path.normcase(entry.name))
                parents[path.parent] = names
            return os.path.normcase(path.name) in parents[path.parent]
        except (OSError, ValueError) as error:
            if touched is not None and isinstance(error, OSError) and not isinstance(error, FileNotFoundError):
                touched.append(None)
            return False
    if isinstance(entries, list) and entries:
        for entry in entries:
            if not isinstance(entry, dict) or entry.get("state") != "available":
                continue
            relative = str(entry.get("relativePath") or "")
            if not re.fullmatch(r"tiles/\d+/\d+/\d+\.(?:webp|png|jpg|jpeg|avif)", relative):
                continue
            try:
                coords = job_coords(entry)
            except ValueError:
                continue
            if coords is None:
                continue
            z, x, y = coords
            if not 0 <= z <= MAX_ZOOM or not (0 <= x < 2 ** z and 0 <= y < 2 ** z):
                continue
            if tms:
                y = 2 ** z - 1 - y
            if raster_file(directory / relative):
                index[f"{z}/{x}/{y}"] = relative
        return index
    # Older mirrors can lack a download log. Inventory only plain raster files
    # at the exact z/a/b depth, using the documented legacy storage contract.
    tiles = directory / TILES_DIRNAME
    if touched is not None:
        touched.append(tiles)
    try:
        require_plain_path(tiles)
        for zoom_dir in tiles.iterdir():
            if not zoom_dir.name.isdigit() or not 0 <= int(zoom_dir.name) <= MAX_ZOOM:
                continue
            if touched is not None:
                touched.append(zoom_dir)
            require_plain_path(zoom_dir)
            if not zoom_dir.is_dir():
                continue
            z = int(zoom_dir.name)
            for axis_dir in zoom_dir.iterdir():
                if not axis_dir.name.isdigit():
                    continue
                if touched is not None:
                    touched.append(axis_dir)
                require_plain_path(axis_dir)
                if not axis_dir.is_dir():
                    continue
                for path in axis_dir.iterdir():
                    if path.suffix.lower() not in (".webp", ".png", ".jpg", ".jpeg", ".avif"):
                        continue
                    if not path.stem.isdigit() or not raster_file(path):
                        continue
                    a, b = int(axis_dir.name), int(path.stem)
                    x, y = (b, a) if source.get("legacy") else (a, b)
                    if tms:
                        x, y = a, 2 ** z - 1 - b
                    if 0 <= x < 2 ** z and 0 <= y < 2 ** z:
                        index[f"{z}/{x}/{y}"] = path.relative_to(directory).as_posix()
    except (OSError, ValueError) as error:
        if touched is not None and isinstance(error, OSError) and not isinstance(error, FileNotFoundError):
            touched.append(None)
    return index


def _view_bounds(index: dict[str, str]) -> list[float] | None:
    if not index:
        return None
    coordinates = [tuple(map(int, key.split("/"))) for key in index]
    low = min(point[0] for point in coordinates)
    points = [(x, y) for z, x, y in coordinates if z == low]
    n = 2 ** low
    return [min(x for x, _ in points) / n, min(y for _, y in points) / n,
            (max(x for x, _ in points) + 1) / n, (max(y for _, y in points) + 1) / n]


def _map_payload(catalog: MirrorCatalog, row: dict, mirror_root: Path,
                 page_dir: Path | None = None, touched: list | None = None) -> dict:
    """The page's data. ``touched`` collects every library path it consulted (see _page_record)."""
    root = Path(mirror_root)
    directory = _map_directory(root, row, touched)

    def read(name):
        return _read_json(directory / name, touched) if directory else None

    relative = ""
    if directory is not None:
        try:
            relative = directory.resolve().relative_to(root.resolve()).as_posix()
        except (OSError, ValueError):
            relative = ""
    reads = {name: read(name) for name in (PINS_NAME, CATEGORIES_NAME, IMAGES_NAME)}
    package_dir = relative if relative.startswith(DATAPACK_DIR + '/objects/') else ''
    pins = _pin_rows(reads[PINS_NAME], _image_index(reads[IMAGES_NAME], package_dir=package_dir), root, touched)
    categories, subcategories = _category_rows(reads[CATEGORIES_NAME], pins)
    coverage = str(row.get("coverage_kind") or "")
    manifest = read("tile-manifest.json")
    content = read("content.json")
    map_data = content.get("mapData") if isinstance(content, dict) else None
    metadata = map_data.get("metadata") if isinstance(map_data, dict) else None
    saved_coverage = manifest.get("coverage") if isinstance(manifest, dict) else None
    saved_kind = saved_coverage.get("kind") if isinstance(saved_coverage, dict) else None
    selection = read("tiles/source-selection.json")
    source = effective_tile_source(metadata, saved_kind or coverage, selection)
    coverage = source.get("type") or coverage
    pmtiles = coverage == COVERAGE_PMTILES
    zoom_low = _zoom(row.get("min_zoom"), 0)
    zoom_high = max(zoom_low, _zoom(row.get("max_zoom"), zoom_low + 4))
    zoom_low = _zoom(source.get("minZoom"), zoom_low)
    zoom_high = max(zoom_low, _zoom(source.get("maxZoom"), zoom_high))
    initial = _zoom(row.get("initial_zoom"), zoom_low)
    tile_size = _number(source.get("tileSize") or row.get("tile_size"))
    tile_size = int(tile_size) if tile_size is not None and 1 <= tile_size <= 8192 else DEFAULT_TILE_SIZE
    tms = source.get("scheme") == "tms" if source else bool(row.get("tms"))
    tile_index = _loose_tiles(directory, tms, source, manifest, touched) if directory and not pmtiles else {}
    tile_base = _file_base(directory, page_dir) if directory else ""
    raster_error = None
    if pmtiles and directory:
        if touched is not None:
            touched.append(directory / PMTILES_ARCHIVE)
        try:
            cache_dir, extracted = extract_pmtiles(directory / PMTILES_ARCHIVE,
                                                   catalog.out_dir / "map-tiles",
                                                   zoom_low, zoom_high)
            tile_index = extracted["tiles"]
            tile_base = _file_base(cache_dir, page_dir)
            zoom_low, zoom_high = extracted["minZoom"], extracted["maxZoom"]
        except MapTileError as exc:
            raster_error = str(exc)
            if touched is not None:
                touched.append(None)  # A tile error may pass (a cache write): render this page again.
    return {
        "base": _file_base(root, page_dir),
        "map": {
            "name": _text(row.get("name"), 200) or _text(row.get("slug"), 200)
                    or str(row.get("source_map_id") or "Untitled map"),
            "titleName": _title_name(catalog, row),
            "stableId": row.get("stable_id"),
            "slug": _text(row.get("slug"), 200),
            "sourcePath": relative,
            "minZoom": zoom_low,
            "maxZoom": zoom_high,
            "initialZoom": initial if row.get("initial_zoom") is not None else None,
            "tms": tms,
            "tileSize": tile_size,
            "coverage": coverage or None,
            "background": _colour(row.get("background")),
            "tiles": (f"{relative}/" if relative else "") if tile_index else None,
            "tileBase": tile_base,
            "tileIndex": tile_index,
            "viewBounds": _view_bounds(tile_index),
            "rasterError": raster_error,
            "thumbnail": _text(row.get("thumbnail"), 600) or None,
            "tileAvailable": len(tile_index),
            "tileMissing": row.get("tile_missing"),
            "pinCount": row.get("pin_count"),
            "categoryCount": row.get("category_count"),
        },
        "categories": categories,
        "subcategories": subcategories,
        "pins": pins,
    }


def _title_name(catalog: MirrorCatalog, row: dict) -> str:
    if row.get("title_name"):
        return str(row["title_name"])
    connection = catalog.connect()
    try:
        found = connection.execute("SELECT name FROM titles WHERE source_title_id = ?",
                                   (str(row.get("source_title_id") or ""),)).fetchone()
    finally:
        connection.close()
    return str(found["name"]) if found else ""


def render_map_page(catalog: MirrorCatalog, map_row: dict, *, mirror_root: Path,
                    page_dir: Path | None = None, generation: str | None = None,
                    touched: list | None = None) -> str:
    """Render one map; every third-party string is JSON-encoded, never interpolated.

    The page links the catalog's shared map stylesheet (write_map_stylesheet).
    ``touched`` collects the library paths the page was rendered from.
    """
    payload = _map_payload(catalog, dict(map_row), Path(mirror_root), page_dir, touched)
    canonical = map_page_path(catalog.out_dir, map_row["source_map_id"])
    here = page_dir or canonical.parent
    receipt = _page_receipt(generation, canonical) if generation is not None else ""
    stylesheet = _relative_link(here, map_stylesheet_path(catalog.out_dir))
    if stylesheet is None:
        raise MirrorError("A map page and the catalog's map stylesheet must be on the same drive")
    return render_map_document(payload, _relative_link(here, catalog.out_dir / BROWSER_NAME), receipt,
                               stylesheet=stylesheet)


def map_stylesheet_css() -> str:
    """Every rule a map page uses: dashboard.css and mirror-browser.css, then the viewer layout.

    library-controls.css (the rest of base_css) is left out: every one of its
    rules is scoped to game-page and editor classes no map page has.
    """
    shared = DASHBOARD_CSS.read_text(encoding="utf-8") if DASHBOARD_CSS.is_file() else ""
    return "\n".join((shared, LIBRARY_STYLE)) + "\n\n" + VIEWER_CSS.read_text(encoding="utf-8")


def map_stylesheet_path(base: Path) -> Path:
    """The shared stylesheet, beside the canonical map pages."""
    return Path(base) / MAPS_DIRNAME / "source" / MAP_STYLESHEET


def write_map_stylesheet(catalog: MirrorCatalog) -> Path:
    """Write the stylesheet every generated map page links; unchanged bytes stay untouched.

    Every refresh writes it, the library-page-only one included, so a style edit
    reaches existing map pages without re-rendering them.
    """
    target = map_stylesheet_path(catalog.out_dir)
    _guard_within(catalog.out_dir, target)
    css = map_stylesheet_css()
    try:
        require_plain_path(target)
        current = target.read_text(encoding="utf-8") if target.is_file() else None
    except FileNotFoundError:
        current = None
    if current != css:
        atomic_write_utf8(target, css)
    return target


def render_map_document(payload: dict, browser: str | None, receipt: str = "", *,
                        stylesheet: str | None = None) -> str:
    """Render the viewer around saved map data without reading tile assets.

    ``stylesheet`` is the page-relative link to the shared map stylesheet; the
    CSP then admits local stylesheets ('self' on a file: page) and still no
    inline style. A standalone document (None) embeds the same CSS under its hash.
    """
    embedded = json.dumps(payload, separators=(",", ":")).replace("<", "\\u003c")
    if stylesheet is None:
        css = map_stylesheet_css()
        style_source, style = f"'sha256-{_script_hash(css)}'", f"<style>{css}</style>"
    else:
        style_source, style = "'self'", f'<link rel="stylesheet" href="{stylesheet}">'
    csp = ("default-src 'none'; script-src 'sha256-%s'; style-src %s; "
           "img-src file:; connect-src 'none'; base-uri 'none'; form-action 'none'; "
           "object-src 'none'") % (_script_hash(SCRIPT), style_source)
    notice = ""
    if payload["map"]["rasterError"] or not payload["map"]["tiles"]:
        notice = '<p class="map-notice" role="note">Map background unavailable. You can still browse pins.</p>'
    tile_layer = '<div class="tile-layer" id="tile-layer"></div>' if payload["map"]["tiles"] else ""
    stable_id = payload["map"]["stableId"]
    fragment = f"game:{quote(str(stable_id), safe='')}:maps" if stable_id else "maps"
    label = "Back to game maps" if stable_id else "Back to Map Library"
    back = f'<a class="back linkish" href="{browser}#{fragment}">{label}</a>' if browser else ""
    return f"""<!DOCTYPE html>
{receipt}<html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">
<meta name="color-scheme" content="dark"><meta http-equiv="Content-Security-Policy" content="{csp}">
<title>Tweakloom — Map</title>{style}</head><body class="mapview">
<a class="skip" href="#main">Skip to content</a><div class="app"><div class="shell">
<main id="main" class="map-app" tabindex="-1"><header class="map-head">{back}<div class="map-heading">
<h1 id="map-name" tabindex="-1"></h1>
<p id="map-subtitle"></p>
</div></header>
{notice}
<div class="map-layout">
<aside class="map-side" aria-label="Pin filters"><div class="map-side-body">
<div class="field"><label for="pin-search">Find a pin</label>
<div class="input-wrap"><input type="search" id="pin-search" placeholder="Search pin titles" autocomplete="off"></div></div>
<h2 class="side-heading" id="category-heading">Categories</h2>
<div class="cat-list" id="category-list" role="group" aria-labelledby="category-heading"></div>
<section id="unlocated-section" aria-labelledby="unlocated-heading" hidden>
<h2 class="side-heading" id="unlocated-heading">Unlocated pins</h2>
<ul class="unlocated-list" id="unlocated-list"></ul></section>
</div><p class="map-hint">Drag to pan. Scroll over the map or use <kbd>+</kbd> and <kbd>-</kbd> to zoom.</p></aside>
<div class="map-stage">
<div class="map-viewport" id="map-viewport">{tile_layer}<div class="pin-layer" id="pin-layer"></div></div>
<img class="map-thumb" id="map-thumb" alt="Map thumbnail" hidden>
<div class="map-controls" role="group" aria-label="Zoom">
<button class="map-tool" type="button" id="zoom-in" aria-label="Zoom in (+)">+</button>
<button class="map-tool" type="button" id="zoom-out" aria-label="Zoom out (-)">&minus;</button>
<input class="zoom-slider" type="range" id="zoom-slider" aria-label="Map zoom" step="1">
<span class="zoom-level" id="zoom-level"></span>
<button class="map-tool text" type="button" id="zoom-reset">Reset view</button></div>
<aside class="pin-panel" id="pin-panel" hidden aria-live="polite" aria-label="Pin details"></aside>
</div></div>
<noscript><p class="no-js">Enable JavaScript to view this map.</p></noscript>
</main>
</div></div>
<script type="application/json" id="map-data">{embedded}</script>
<script>{SCRIPT}</script></body></html>"""


def _map_rows(connection, stable_id: str | None) -> list[dict]:
    sql = f"SELECT {_MAP_SELECT}{_MAP_FROM}"
    params: tuple = ()
    if stable_id:
        sql += " WHERE m.stable_id = ?"
        params = (stable_id,)
    return [dict(row) for row in connection.execute(
        sql + " ORDER BY m.stable_id, m.name, m.source_map_id", params)]


def _map_row(connection, stable_id: str, key: str) -> dict:
    rows = connection.execute(
        f"SELECT {_MAP_SELECT}{_MAP_FROM} WHERE m.stable_id = ?"
        " AND (m.name = ? OR m.slug = ? OR m.source_map_id = ?)",
        (stable_id, key, key, key),
    ).fetchall()
    for row in rows:
        if row["source_map_id"] == key:
            return dict(row)
    if len(rows) == 1:
        return dict(rows[0])
    if rows:
        raise MirrorError(f"ambiguous catalog map {key!r} under title {stable_id!r}; use its source map ID")
    raise MirrorError(f"no catalog map {key!r} under title {stable_id!r}")


def map_page_path(base: Path, source_map_id: str) -> Path:
    """Use the global source-map key in a portable, offline viewer route."""
    digest = hashlib.sha256(source_map_id.encode("utf-8")).hexdigest()
    return base / MAPS_DIRNAME / "source" / f"map-{digest}.html"


def map_page_generation(catalog: MirrorCatalog, connection) -> str:
    """Bind pages to the selected index, including an admitted pre-generation index."""
    row = connection.execute("SELECT value FROM meta WHERE key = 'generation_id'").fetchone()
    return row[0] if row is not None else "legacy-" + sha256_file(catalog.db_path)


def _page_receipt(generation: str, target: Path) -> str:
    return f"<!-- tweakloom-map-page {generation} {target.stem} -->\n"


def current_map_page(base: Path, generation: str, source_map_id: str) -> Path | None:
    """Admit only a plain viewer carrying the current map and index identity."""
    target = map_page_path(base, source_map_id)
    try:
        require_plain_path(target.parent)
    except (OSError, ValueError):
        return None
    return _admit_page(target, generation)


def current_map_pages(base: Path, generation: str, source_map_ids, *, threads: int = 16) -> dict:
    """current_map_page for many maps: their shared folder is checked once, pages read in parallel.

    Each page is admitted by the same rules; on a spinning disk the parallel
    reads let the drive order them instead of one seek per page.
    """
    ids = list(dict.fromkeys(source_map_ids))
    found: dict[str, Path | None] = {source_map_id: None for source_map_id in ids}
    try:
        require_plain_path(map_page_path(Path(base), "").parent)
    except (OSError, ValueError):
        return found

    def admit(source_map_id):
        return source_map_id, _admit_page(map_page_path(Path(base), source_map_id), generation)

    if threads <= 1 or len(ids) < 2:
        found.update(map(admit, ids))
    else:
        from concurrent.futures import ThreadPoolExecutor
        with ThreadPoolExecutor(max_workers=min(threads, len(ids)), thread_name_prefix="map-page-check") as pool:
            found.update(pool.map(admit, ids))
    return found


def _admit_page(target: Path, generation: str) -> Path | None:
    """A plain, single-link regular file whose first two lines are the doctype and this receipt.

    The caller has checked every ancestor of the page's folder.
    """
    expected = _page_receipt(generation, target).rstrip("\n").encode("ascii")
    try:
        info = target.lstat()
        if (stat.S_ISLNK(info.st_mode) or getattr(info, "st_file_attributes", 0) & 0x400
                or not stat.S_ISREG(info.st_mode) or info.st_nlink != 1):
            return None
        with target.open("rb") as stream:
            if (stream.readline(32).rstrip(b"\r\n") == b"<!DOCTYPE html>"
                    and stream.readline(len(expected) + 2).rstrip(b"\r\n") == expected):
                return target
    except (OSError, ValueError):
        pass
    return None


def _guard_within(base: Path, target: Path) -> None:
    """Refuse a resolved page path that leaves the generated catalog directory."""
    try:
        Path(target).resolve().relative_to(Path(base).resolve())
    except (OSError, ValueError) as error:
        raise MirrorError(f"map page path escapes the catalog directory: {error}") from error


def write_map_page(catalog: MirrorCatalog, stable_id: str, map_name_or_slug: str,
                   output: Path | str | None = None) -> Path:
    """Write one map page, defaulting to its canonical source-map route."""
    with catalog.reading() as connection:
        row = _map_row(connection, stable_id, map_name_or_slug)
        target = Path(output) if output else map_page_path(catalog.out_dir, row["source_map_id"])
        generation = map_page_generation(catalog, connection) if row.get("coverage_kind") else None
        write_map_stylesheet(catalog)
        _write_map(catalog, row, target, generation)
        return target


def _write_map(catalog: MirrorCatalog, row: dict, target: Path, generation: str | None,
               touched: list | None = None) -> str:
    _guard_within(catalog.out_dir, target)
    html = render_map_page(catalog, row, mirror_root=catalog.mirror_root, page_dir=target.parent,
                           generation=generation, touched=touched)
    atomic_write_utf8(target, html)
    return html


def _write_recorded_map(catalog: MirrorCatalog, row: dict, target: Path, generation: str) -> dict | None:
    """_write_map, then the page's record (_page_record), or None when it cannot vouch for the page."""
    touched: list = []
    html = _write_map(catalog, row, target, generation, touched)
    return _page_record(catalog, row, target, generation, html, touched)


def write_map_pages(catalog: MirrorCatalog, stable_id: str | None = None,
                    output_dir: Path | str | None = None, *, progress=None,
                    workers: int | None = None, restamp_from: str | tuple[str, ...] | None = None,
                    pages_key: str | None = None, summary: dict | None = None) -> list[Path]:
    """Write a page for every map that was actually opened during the index build.

    A row with no ``coverage_kind`` was never read in deep mode, so there is no
    tile geometry and no pin data behind it; an empty page would look like a
    broken map rather than an unindexed one. ``workers`` overrides
    map_page_workers(); either way the pages and their bytes are the same.

    ``restamp_from`` names the index generations existing pages were rendered
    for (one, or several when an interrupted refresh left pages of two), when the
    caller has proved that nothing a page is rendered from changed since (library
    files, map rows, page code): each page still current for one of them, with its
    tile cache in place, only gets this index's receipt line, the bytes a fresh
    render would write. Any other page is rendered.

    ``pages_key`` (the caller's fingerprint of the page code, runtime and
    settings) also keeps each page whose own record still holds (see
    PAGE_RECORDS_NAME), when every map's page is written to its canonical place.
    ``summary`` receives how many pages were kept, re-stamped and rendered.
    """
    base = catalog.out_dir if output_dir is None else Path(output_dir)
    write_map_stylesheet(catalog)
    recording = pages_key is not None and stable_id is None and output_dir is None
    with catalog.reading() as connection:
        generation = map_page_generation(catalog, connection)
        rows = [row for row in _map_rows(connection, stable_id) if row.get("coverage_kind")]
        sources = (restamp_from,) if isinstance(restamp_from, str) else tuple(restamp_from or ())
        sources = tuple(dict.fromkeys(source for source in sources if source != generation))
        restamped = (_restamp_pages(base, sources, generation, rows, progress,
                                    caches=catalog.out_dir / "map-tiles") if sources else set())
        previous = _read_page_records(catalog, _records_key(catalog, pages_key)) if recording else {}
        records = {source_map_id: {**previous[source_map_id], "generation": generation}
                   for source_map_id in restamped if source_map_id in previous}
        if recording:
            # One pass over a quiescent library: each folder's ancestry is checked once (as in a build).
            catalog._plain_directories = set()
        try:
            kept = _keep_recorded_pages(catalog, base, generation,
                                        [row for row in rows if row["source_map_id"] not in restamped],
                                        previous, progress) if previous else {}
            records.update(kept)
            pending = [row for row in rows if row["source_map_id"] not in restamped
                       and row["source_map_id"] not in kept]
            groups = _page_groups(catalog, pending)
            count = map_page_workers(len(pending), len(groups)) if workers is None else max(1, int(workers))
            rendered = {} if recording else None
            if count > 1 and len(groups) > 1:
                _write_pages_parallel(catalog, pending, groups, base, generation, count, progress,
                                      records=rendered)
            else:
                for done, row in enumerate(pending, 1):
                    target = map_page_path(base, row["source_map_id"])
                    if recording:
                        rendered[row["source_map_id"]] = _write_recorded_map(catalog, row, target, generation)
                    else:
                        _write_map(catalog, row, target, generation)
                    if progress is not None:
                        progress(f"map pages {done}/{len(pending)}")
        finally:
            if recording:
                catalog._plain_directories = None
        if recording:
            records.update((source_map_id, {**record, "generation": generation})
                           for source_map_id, record in rendered.items() if record is not None)
            _write_page_records(catalog, _records_key(catalog, pages_key), records)
        if summary is not None:
            summary.update(kept=len(kept), restamped=len(restamped), rendered=len(pending))
    return [map_page_path(base, row["source_map_id"]) for row in rows]


# tools/refresh_library.py sets this for `mirror-index browse` when it proved the
# pages rendered for those generations (comma-separated) still match their inputs
# (see write_map_pages).
MAP_PAGES_RESTAMP_ENV = "TWEAKLOOM_MAP_PAGES_RESTAMP_FROM"
MAX_RESTAMP_SOURCES = 4
# A page's tile cache, as its payload names it (mirror_map_tiles.extract_pmtiles).
_PAGE_TILE_CACHE = re.compile(rb'"tileBase":"[^"]*?map-tiles/((?:verified-v2/)?[0-9a-f]{24})/"')


def restamp_generation() -> tuple[str, ...] | None:
    """The generations the existing map pages may be re-stamped from, or None (any doubt: none)."""
    values = tuple(dict.fromkeys(value.strip() for value in os.environ.get(MAP_PAGES_RESTAMP_ENV, "").split(",")))
    if len(values) > MAX_RESTAMP_SOURCES or not all(re.fullmatch(r"[0-9a-f]{32}", value) for value in values):
        return None
    return values


def map_rows_digest(connection) -> str:
    """Every index value a map page is rendered from (its map row and title name), as one digest."""
    digest = hashlib.sha256()
    for row in connection.execute(f"SELECT {_MAP_SELECT}{_MAP_FROM} ORDER BY m.source_map_id, m.stable_id, m.name"):
        digest.update(repr(tuple(row)).encode("utf-8"))
    return digest.hexdigest()


def _restamp_pages(base: Path, previous: str | tuple[str, ...], generation: str, rows: list[dict], progress=None,
                   *, threads: int = 16, caches: Path | None = None) -> set[str]:
    """Give pages still current for a ``previous`` generation this one's receipt; their source map IDs.

    Only the receipt line changes, so a page ends with the bytes a fresh render
    of the same inputs writes. A page that is not plainly current for one of
    ``previous`` (or holds a lone carriage return), or whose tile cache under
    ``caches`` lost its manifest, is left for rendering (which rebuilds the cache).
    """
    sources = (previous,) if isinstance(previous, str) else tuple(previous)
    try:
        require_plain_path(map_page_path(Path(base), "").parent)
    except (OSError, ValueError):
        return set()
    present: dict[bytes, bool] = {}

    def cache_present(name: bytes) -> bool:
        if name not in present:
            manifest = Path(caches).joinpath(*name.decode("ascii").split("/"), "manifest.json")
            try:
                require_plain_path(manifest)
                info = manifest.lstat()
                present[name] = stat.S_ISREG(info.st_mode) and info.st_nlink == 1
            except (OSError, ValueError):
                present[name] = False
        return present[name]

    def restamp(row):
        target = map_page_path(Path(base), row["source_map_id"])
        source = next((source for source in sources if _admit_page(target, source) is not None), None)
        if source is None:
            return None
        try:
            data = target.read_bytes()
            if data.count(b"\r") != data.count(b"\r\n"):
                return None
            if caches is not None and not all(map(cache_present, _PAGE_TILE_CACHE.findall(data))):
                return None
            text = data.decode("utf-8").replace("\r\n", "\n")
            head = "<!DOCTYPE html>\n" + _page_receipt(source, target)
            if not text.startswith(head):
                return None
            atomic_write_utf8(target, "<!DOCTYPE html>\n" + _page_receipt(generation, target) + text[len(head):])
        except (OSError, ValueError, UnicodeDecodeError):
            return None
        return row["source_map_id"]

    from concurrent.futures import ThreadPoolExecutor
    done: set[str] = set()
    if not rows:
        return done
    with ThreadPoolExecutor(max_workers=max(1, min(threads, len(rows))), thread_name_prefix="map-page-restamp") as pool:
        for source_map_id in pool.map(restamp, rows):
            if source_map_id is not None:
                done.add(source_map_id)
                if progress is not None:
                    progress(f"restamping map pages {len(done)}/{len(rows)}")
    return done


# Per-map page records, in PAGE_RECORDS_NAME beside the index. A recorded render
# keeps, for each page, the digest of its map row (title name included), the
# state of every library path the render consulted (_map_payload's ``touched``:
# the map folder, its JSON files and tile archive, and each tile and image folder
# it listed) and the digest of the page below its receipt line. A later pass with
# the same key (the page code, runtime and settings that tools/refresh_library.py
# passes in MAP_PAGES_KEY_ENV, and the library and catalog folders) keeps a page
# whose row, consulted paths and bytes all still match and whose tile cache still
# has its manifest, as _restamp_pages does: it only gets the new index's receipt
# line, the bytes a fresh render writes. Every other page is rendered, with every
# check a render makes. A render that met a read error that may pass (anything
# but a missing file) records nothing, so its page is rendered again next time.
MAP_PAGES_KEY_ENV = "TWEAKLOOM_MAP_PAGES_KEY"
PAGE_RECORDS_NAME = "map-pages.sqlite3"
PAGE_RECORDS_FORMAT = 1
_RECORDED_GENERATION = re.compile(r"(?:legacy-)?[0-9a-f]{32,64}")
_HEX64 = re.compile(r"[0-9a-f]{64}")


def recorded_pages_key() -> str | None:
    """The page key MAP_PAGES_KEY_ENV names, or None (any doubt: no page is kept by its record)."""
    value = os.environ.get(MAP_PAGES_KEY_ENV, "").strip()
    return value if _HEX64.fullmatch(value) else None


def _records_key(catalog: MirrorCatalog, pages_key: str | None) -> str:
    return json.dumps([PAGE_RECORDS_FORMAT, pages_key, str(catalog.mirror_root), str(catalog.out_dir)])


def _row_digest(row: dict) -> str:
    """Every index value a page is rendered from: its map row and title name."""
    encoded = json.dumps(row, sort_keys=True, separators=(",", ":"), default=repr)
    return hashlib.sha256(encoded.encode("utf-8")).hexdigest()


def _page_head(generation: str, target: Path) -> str:
    return "<!DOCTYPE html>\n" + _page_receipt(generation, target)


@functools.lru_cache(maxsize=8)
def _resolved(path: str) -> Path:
    return Path(path).resolve()


def _page_sources(catalog: MirrorCatalog, touched: list) -> dict | None:
    """The state of each consulted path (MirrorCatalog._source_states); None when one cannot vouch for content."""
    root = Path(catalog.mirror_root)
    paths = []
    for path in dict.fromkeys(touched):
        for base in (root, _resolved(str(root))):
            try:
                paths.append(root / Path(path).relative_to(base))
                break
            except ValueError:
                continue
        else:
            return None
    return catalog._source_states(paths)


def _page_record(catalog: MirrorCatalog, row: dict, target: Path, generation: str, html: str,
                 touched: list) -> dict | None:
    """What the page just rendered from ``touched`` is made of, or None when that cannot be vouched for."""
    head = _page_head(generation, target)
    if any(path is None for path in touched) or not html.startswith(head):
        return None
    sources = _page_sources(catalog, touched)
    if sources is None:
        return None
    return {"row": _row_digest(row), "sources": sources,
            "body": hashlib.sha256(html[len(head):].encode("utf-8")).hexdigest()}


def _read_page_records(catalog: MirrorCatalog, key: str) -> dict[str, dict]:
    """The records a pass wrote under ``key`` ({source_map_id: record and its generation}); {} on any doubt."""
    path = catalog.out_dir / PAGE_RECORDS_NAME
    try:
        require_plain_path(path)
        with closing(sqlite3.connect(f"{path.absolute().as_uri()}?mode=ro", uri=True)) as db:
            meta = dict(db.execute("SELECT key, value FROM meta").fetchall())
            if meta.get("key") != key:
                return {}
            stored = db.execute("SELECT source_map_id, generation, record FROM pages").fetchall()
    except (OSError, ValueError, sqlite3.Error):
        return {}
    records = {}
    for source_map_id, generation, encoded in stored:
        try:
            record = json.loads(encoded)
        except (TypeError, ValueError):
            continue
        if (isinstance(source_map_id, str) and isinstance(generation, str)
                and _RECORDED_GENERATION.fullmatch(generation) and isinstance(record, dict)
                and isinstance(record.get("sources"), dict)
                and all(isinstance(record.get(name), str) and _HEX64.fullmatch(record[name])
                        for name in ("row", "body"))):
            records[source_map_id] = {"row": record["row"], "sources": record["sources"],
                                      "body": record["body"], "generation": generation}
    return records


def _write_page_records(catalog: MirrorCatalog, key: str, records: dict[str, dict]) -> None:
    """Replace the records file. A failure only costs time: pages without a record are rendered."""
    target = catalog.out_dir / PAGE_RECORDS_NAME
    staged = catalog.out_dir / f".{PAGE_RECORDS_NAME}.{os.getpid()}.{uuid4().hex}.tmp"
    try:
        require_plain_path(catalog.out_dir)
        with closing(sqlite3.connect(staged)) as db:
            db.execute("PRAGMA journal_mode = OFF")
            db.execute("PRAGMA synchronous = OFF")
            db.executescript("CREATE TABLE meta (key TEXT PRIMARY KEY, value TEXT NOT NULL);"
                             "CREATE TABLE pages (source_map_id TEXT PRIMARY KEY, generation TEXT NOT NULL,"
                             " record TEXT NOT NULL);")
            db.execute("INSERT INTO meta (key, value) VALUES ('key', ?)", (key,))
            db.executemany("INSERT INTO pages (source_map_id, generation, record) VALUES (?, ?, ?)",
                           ((source_map_id, record["generation"], json.dumps(
                               {name: record[name] for name in ("row", "sources", "body")},
                               sort_keys=True, separators=(",", ":")))
                            for source_map_id, record in sorted(records.items())))
            db.commit()
        try:
            reject_link(target)
        except FileNotFoundError:
            pass
        os.replace(staged, target)
    except (OSError, ValueError, sqlite3.Error):
        try:
            staged.unlink()
        except OSError:
            pass


def _keep_recorded_pages(catalog: MirrorCatalog, base: Path, generation: str, rows: list[dict],
                         records: dict[str, dict], progress=None, *, threads: int = 16) -> dict[str, dict]:
    """Keep each page whose record still holds, with this index's receipt line: {source_map_id: record}.

    A record holds when the page's map row and every library path its render
    consulted are as recorded, the page (a plain, single-link file current for
    the recorded or this generation) is the recorded bytes below its receipt
    line, and its tile cache still has its manifest.
    """
    try:
        require_plain_path(map_page_path(Path(base), "").parent)
    except (OSError, ValueError):
        return {}
    caches = catalog.out_dir / "map-tiles"
    present: dict[bytes, bool] = {}

    def cache_present(name: bytes) -> bool:
        if name not in present:
            manifest = caches.joinpath(*name.decode("ascii").split("/"), "manifest.json")
            try:
                require_plain_path(manifest)
                info = manifest.lstat()
                present[name] = stat.S_ISREG(info.st_mode) and info.st_nlink == 1
            except (OSError, ValueError):
                present[name] = False
        return present[name]

    def keep(row):
        source_map_id = row["source_map_id"]
        record = records.get(source_map_id)
        if record is None or record["row"] != _row_digest(row):
            return None
        target = map_page_path(Path(base), source_map_id)
        try:
            if not catalog._sources_unchanged(record["sources"]):
                return None
            current = _admit_page(target, generation) is not None
            stamped = generation if current else record["generation"]
            if not current and _admit_page(target, stamped) is None:
                return None
            data = target.read_bytes()
            if data.count(b"\r") != data.count(b"\r\n"):
                return None
            if not all(map(cache_present, _PAGE_TILE_CACHE.findall(data))):
                return None
            text = data.decode("utf-8").replace("\r\n", "\n")
            head = _page_head(stamped, target)
            body = text[len(head):]
            if not text.startswith(head) or hashlib.sha256(body.encode("utf-8")).hexdigest() != record["body"]:
                return None
            if not current:
                atomic_write_utf8(target, _page_head(generation, target) + body)
        except (OSError, ValueError, UnicodeDecodeError):
            return None
        return source_map_id, {**record, "generation": generation}

    from concurrent.futures import ThreadPoolExecutor
    kept: dict[str, dict] = {}
    if not rows:
        return kept
    with ThreadPoolExecutor(max_workers=max(1, min(threads, len(rows))), thread_name_prefix="map-page-keep") as pool:
        for checked, result in enumerate(pool.map(keep, rows), 1):
            if result is not None:
                kept[result[0]] = result[1]
            if progress is not None:
                progress(f"checking unchanged map pages {checked}/{len(rows)}")
    return kept


# Parallel page rendering. Pages are independent: each worker renders whole
# groups of rows that share a map directory, and a tile cache entry is keyed by
# its archive's own path, so no cache entry is ever written by two processes.
# Every page is written atomically by the process that rendered it, and the
# parent returns the pages in row order, so the result never depends on timing.
# Measured on the owner's machine (1007 pages): 424 s sequential, 67.5 s with
# 8 workers, identical bytes.
MAP_PAGE_WORKERS_ENV = "TWEAKLOOM_MAP_PAGE_WORKERS"
MAX_MAP_PAGE_WORKERS = 8
# Each worker is a fresh interpreter; below this many pages one process is quicker.
MIN_PARALLEL_PAGES = 32
MAP_PAGE_WORKER_MEMORY_ENV = "TWEAKLOOM_MAP_PAGE_WORKER_MEMORY_MB"
MAP_PAGE_WORKER_MEMORY_MB = 2048
# Workers restart after this many groups, so memory a worker holds on to stays bounded too.
MAP_PAGE_GROUPS_PER_WORKER = 64
BELOW_NORMAL_PRIORITY_CLASS = 0x4000
# A refresh someone waits for at the console (build.cmd) sets this to
# "interactive": workers then run at normal priority and scale with the machine
# (all CPUs but INTERACTIVE_SPARE_CPUS, as many as free memory allows at the
# per-worker cap). Background refreshes keep min(CPUs - 2, 8) below normal.
MAP_PAGE_MODE_ENV = "TWEAKLOOM_MAP_PAGE_MODE"
INTERACTIVE = "interactive"
INTERACTIVE_SPARE_CPUS = 4
MAX_INTERACTIVE_WORKERS = 32


class MapPageWorkerFailure(Exception):
    """A page worker could not finish its group; the parent renders it instead."""


def interactive_pages() -> bool:
    return os.environ.get(MAP_PAGE_MODE_ENV, "").strip() == INTERACTIVE


def _worker_memory_mb() -> int:
    try:
        return max(64, int(os.environ.get(MAP_PAGE_WORKER_MEMORY_ENV, "") or MAP_PAGE_WORKER_MEMORY_MB))
    except ValueError:
        return MAP_PAGE_WORKER_MEMORY_MB


def available_memory_mb() -> int | None:
    """Physical memory free right now, or None when it cannot be read."""
    try:
        if os.name == "nt":
            import ctypes
            from ctypes import wintypes

            class MemoryStatus(ctypes.Structure):
                _fields_ = [("dwLength", wintypes.DWORD), ("dwMemoryLoad", wintypes.DWORD),
                            ("ullTotalPhys", ctypes.c_ulonglong), ("ullAvailPhys", ctypes.c_ulonglong),
                            ("ullTotalPageFile", ctypes.c_ulonglong), ("ullAvailPageFile", ctypes.c_ulonglong),
                            ("ullTotalVirtual", ctypes.c_ulonglong), ("ullAvailVirtual", ctypes.c_ulonglong),
                            ("ullAvailExtendedVirtual", ctypes.c_ulonglong)]

            status = MemoryStatus()
            status.dwLength = ctypes.sizeof(status)
            if not ctypes.WinDLL("kernel32").GlobalMemoryStatusEx(ctypes.byref(status)):
                return None
            return int(status.ullAvailPhys >> 20)
        return int(os.sysconf("SC_AVPHYS_PAGES") * os.sysconf("SC_PAGE_SIZE") >> 20)
    except (AttributeError, OSError, ValueError):
        return None


def map_page_workers(page_count: int, group_count: int | None = None) -> int:
    """Worker processes for this many pages, never more than the groups.

    Background: min(CPUs - 2, 8). Interactive (MAP_PAGE_MODE_ENV): all CPUs but
    INTERACTIVE_SPARE_CPUS, bounded by free memory at the per-worker cap.
    TWEAKLOOM_MAP_PAGE_WORKERS overrides the count (1 renders in this process);
    an unreadable value renders in this process too.
    """
    groups = page_count if group_count is None else group_count
    configured = os.environ.get(MAP_PAGE_WORKERS_ENV, "").strip()
    cpus = os.cpu_count() or 1
    if configured:
        try:
            count = int(configured)
        except ValueError:
            count = 1
    elif page_count < MIN_PARALLEL_PAGES:
        count = 1
    elif interactive_pages():
        memory = available_memory_mb()
        by_memory = memory // _worker_memory_mb() if memory is not None else MAX_MAP_PAGE_WORKERS
        count = min(cpus - INTERACTIVE_SPARE_CPUS, by_memory, MAX_INTERACTIVE_WORKERS)
    else:
        count = min(cpus - 2, MAX_MAP_PAGE_WORKERS)
    return max(1, min(count, groups, 64))


def _page_groups(catalog: MirrorCatalog, rows: list[dict]) -> list[list[int]]:
    """Row positions grouped by the map directory they read, in first-row order."""
    groups: dict[str, list[int]] = {}
    for index, row in enumerate(rows):
        directory = _map_directory(Path(catalog.mirror_root), row)
        key = os.path.normcase(str(directory)) if directory is not None else f"\0row {index}"
        groups.setdefault(key, []).append(index)
    return list(groups.values())


_WORKER_CATALOG: MirrorCatalog | None = None
_WORKER_JOB = None


def _limit_page_worker() -> None:
    """Cap this worker's memory (a job object on Windows); below normal priority unless interactive."""
    global _WORKER_JOB
    limit = _worker_memory_mb() << 20
    lower = not interactive_pages()
    if os.name != "nt":
        import resource
        if lower:
            os.nice(10)
        resource.setrlimit(resource.RLIMIT_AS, (limit, limit))
        return
    import ctypes
    from ctypes import wintypes

    class IoCounters(ctypes.Structure):
        _fields_ = [(name, ctypes.c_ulonglong) for name in (
            "ReadOperationCount", "WriteOperationCount", "OtherOperationCount",
            "ReadTransferCount", "WriteTransferCount", "OtherTransferCount")]

    class BasicLimits(ctypes.Structure):
        _fields_ = [("PerProcessUserTimeLimit", ctypes.c_int64), ("PerJobUserTimeLimit", ctypes.c_int64),
                    ("LimitFlags", wintypes.DWORD), ("MinimumWorkingSetSize", ctypes.c_size_t),
                    ("MaximumWorkingSetSize", ctypes.c_size_t), ("ActiveProcessLimit", wintypes.DWORD),
                    ("Affinity", ctypes.c_size_t), ("PriorityClass", wintypes.DWORD),
                    ("SchedulingClass", wintypes.DWORD)]

    class ExtendedLimits(ctypes.Structure):
        _fields_ = [("BasicLimitInformation", BasicLimits), ("IoInfo", IoCounters),
                    ("ProcessMemoryLimit", ctypes.c_size_t), ("JobMemoryLimit", ctypes.c_size_t),
                    ("PeakProcessMemoryUsed", ctypes.c_size_t), ("PeakJobMemoryUsed", ctypes.c_size_t)]

    kernel32 = ctypes.WinDLL("kernel32", use_last_error=True)
    kernel32.GetCurrentProcess.restype = wintypes.HANDLE
    kernel32.SetPriorityClass.argtypes = [wintypes.HANDLE, wintypes.DWORD]
    kernel32.CreateJobObjectW.restype = wintypes.HANDLE
    kernel32.CreateJobObjectW.argtypes = [ctypes.c_void_p, wintypes.LPCWSTR]
    kernel32.SetInformationJobObject.argtypes = [wintypes.HANDLE, ctypes.c_int, ctypes.c_void_p, wintypes.DWORD]
    kernel32.AssignProcessToJobObject.argtypes = [wintypes.HANDLE, wintypes.HANDLE]
    process = kernel32.GetCurrentProcess()
    if lower and not kernel32.SetPriorityClass(process, BELOW_NORMAL_PRIORITY_CLASS):
        raise OSError(ctypes.get_last_error(), "cannot lower the map page worker priority")
    limits = ExtendedLimits()
    limits.BasicLimitInformation.LimitFlags = 0x100  # JOB_OBJECT_LIMIT_PROCESS_MEMORY
    limits.ProcessMemoryLimit = limit
    job = kernel32.CreateJobObjectW(None, None)
    if not job or not kernel32.SetInformationJobObject(job, 9, ctypes.byref(limits), ctypes.sizeof(limits)) \
            or not kernel32.AssignProcessToJobObject(job, process):
        raise OSError(ctypes.get_last_error(), "cannot bound the map page worker memory")
    _WORKER_JOB = job  # Held for the worker's lifetime; the job ends with the process.


def _init_page_worker(mirror_root: str, out_dir: str, root: str, local_only: bool) -> None:
    global _WORKER_CATALOG
    _limit_page_worker()
    _WORKER_CATALOG = MirrorCatalog(Path(mirror_root), out_dir=Path(out_dir), root=Path(root),
                                    local_only=local_only)
    # A worker lives within one pass over a quiescent library (see write_map_pages).
    _WORKER_CATALOG._plain_directories = set()


def _render_page_group(rows: list[dict], base: str, generation: str, record: bool = False) -> list:
    """Render and atomically write one group's pages in a worker; their paths in order.

    With ``record``, each entry is [path, the page's record or None].
    """
    catalog = _WORKER_CATALOG
    if catalog is None:
        raise MapPageWorkerFailure("map page worker was not initialized")
    written = []
    try:
        for row in rows:
            target = map_page_path(Path(base), row["source_map_id"])
            if record:
                written.append([str(target), _write_recorded_map(catalog, row, target, generation)])
            else:
                _write_map(catalog, row, target, generation)
                written.append(str(target))
    except MemoryError as error:
        raise MapPageWorkerFailure(f"map page worker ran out of memory: {error}") from None
    return written


def _write_pages_parallel(catalog: MirrorCatalog, rows: list[dict], groups: list[list[int]], base: Path,
                          generation: str, workers: int, progress=None, *, render=_render_page_group,
                          records: dict | None = None) -> list[Path]:
    """Render groups in worker processes; a failed worker's groups render here instead.

    A page error raised by a worker propagates exactly as it would in order: the
    earliest failing group's error wins once running groups have finished.
    Workers are spawned, so a caller run as a plain script must guard its entry
    point (`python -m trainerctl` is safe); otherwise every worker fails and this
    process renders all pages itself: the same bytes, without the speedup.
    ``records`` (when given) receives each rendered page's record by source map ID.
    """
    import multiprocessing
    import sys
    from concurrent.futures import ProcessPoolExecutor, as_completed
    from concurrent.futures.process import BrokenProcessPool

    pages: list[Path | None] = [None] * len(rows)
    remaining = set(range(len(groups)))
    errors: dict[int, BaseException] = {}
    failure: BaseException | None = None
    done = 0
    try:
        pool = ProcessPoolExecutor(max_workers=workers, initializer=_init_page_worker,
                                   initargs=(str(catalog.mirror_root), str(catalog.out_dir), str(catalog.root),
                                             bool(catalog.local_only)),
                                   max_tasks_per_child=MAP_PAGE_GROUPS_PER_WORKER,
                                   mp_context=multiprocessing.get_context("spawn"))
    except (OSError, ValueError) as error:
        pool, failure = None, error
    futures = {}
    if pool is not None:
        try:
            extra = () if records is None else (True,)
            for number, group in enumerate(groups):
                try:
                    futures[pool.submit(render, [rows[index] for index in group], str(base), generation,
                                        *extra)] = number
                except BrokenProcessPool as error:
                    failure = failure or error
                    break
            for future in as_completed(futures):
                number = futures[future]
                try:
                    paths = future.result()
                except (BrokenProcessPool, MapPageWorkerFailure, MemoryError) as error:
                    failure = failure or error
                    continue
                except Exception as error:  # A page error, as the sequential path would raise it.
                    errors[number] = error
                    break
                if len(paths) != len(groups[number]):
                    failure = failure or MapPageWorkerFailure("map page worker returned an incomplete group")
                    continue
                if records is not None:
                    for index, (_, record) in zip(groups[number], paths):
                        records[rows[index]["source_map_id"]] = record
                    paths = [path for path, _ in paths]
                for index, path in zip(groups[number], paths):
                    pages[index] = Path(path)
                remaining.discard(number)
                done += len(paths)
                if progress is not None:
                    progress(f"map pages {done}/{len(rows)}")
        finally:
            pool.shutdown(wait=True, cancel_futures=True)
        for future, number in futures.items():
            if number not in errors and future.done() and not future.cancelled() and future.exception():
                error = future.exception()
                if not isinstance(error, (BrokenProcessPool, MapPageWorkerFailure, MemoryError)):
                    errors[number] = error
        if errors:
            raise errors[min(errors)]
    if remaining:
        count = sum(len(groups[number]) for number in remaining)
        print(f"Map page workers stopped ({failure or 'unavailable'}); rendering the remaining {count} "
              f"pages one at a time.", file=sys.stderr, flush=True)
        for number in sorted(remaining):
            for index in groups[number]:
                target = map_page_path(base, rows[index]["source_map_id"])
                if records is not None:
                    records[rows[index]["source_map_id"]] = _write_recorded_map(
                        catalog, rows[index], target, generation)
                else:
                    _write_map(catalog, rows[index], target, generation)
                pages[index] = target
                done += 1
                if progress is not None:
                    progress(f"map pages {done}/{len(rows)}")
    return [page for page in pages if page is not None]
