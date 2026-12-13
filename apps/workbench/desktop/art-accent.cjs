'use strict';

const fs = require('node:fs/promises');
const path = require('node:path');
const { constants } = require('node:fs');
const { randomUUID } = require('node:crypto');

// "Match game art": a game page's accent color, taken from that game's saved
// Steam art. The page names a title by stable ID only. This module picks the
// first saved file among fixed names whose size matches the cover index
// (written by Sync Library's .sync/tools/fetch_covers.py; the app itself never
// fetches art), decodes it with Electron's nativeImage (no Python
// image libraries), shrinks it, takes its most vivid hue and moves only the
// lightness until the color meets WCAG AA on every theme surface. Results are
// cached in the Workbench profile by file identity (name, size, mtime). Colors
// cross to the page; paths and errors never do. Anything doubtful yields null
// and the page keeps the theme accent.
// Best first: the hero is pure art; the tile covers often carry the title text.
const ART_FILES = Object.freeze(['library_hero.jpg', 'library_600x900.jpg', 'header.jpg', 'capsule_616x353.jpg']);
const COVER_INDEX = 'index.json';
const COVER_SOURCE = 'steam-store-cdn';
const CACHE_FILE = 'art-accent.json';
// Bump when the color recipe changes: older cached colors are then recomputed.
const CACHE_SCHEMA = 1;
const MAX_CACHE_BYTES = 256 * 1024;
const MAX_CACHE_ENTRIES = 1000;
const MAX_INDEX_BYTES = 64 << 20;   // .sync/tools/fetch_covers.py MAX_INDEX_BYTES
const MAX_ART_BYTES = 8 << 20;      // Steam heroes are well under 1 MB
const SAMPLE = 64;                  // longest side of the shrunken image
const STABLE_ID = /^[a-z0-9]+(?:-[a-z0-9]+)*$/;
const MAX_ID_LENGTH = 100;
const MIRROR_ROOT = /^[A-Za-z0-9._-]+(?:\/[A-Za-z0-9._-]+)*$/;
const HEX = /^#[0-9a-f]{6}$/;
const AA = 4.5;
// Every surface an accent sits on, per theme, copied from dashboard.css (bg,
// bg-sunken, surface, surface-2, surface-3; a test keeps them in step).
const SURFACES = Object.freeze({
  tweakloom: Object.freeze(['#0e1413', '#0a0f0e', '#141c1b', '#1b2524', '#22302e']),
  midnight: Object.freeze(['#000000', '#000000', '#0a0c0c', '#121515', '#1b1f1f']),
  ember: Object.freeze(['#15110f', '#0f0c0a', '#1c1714', '#241e1a', '#2e2621']),
  arctic: Object.freeze(['#0d131b', '#090e14', '#121a24', '#19222e', '#212c3a']),
  light: Object.freeze(['#eef2f0', '#e2e8e5', '#ffffff', '#f5f8f6', '#e5ece9']),
});
const DARK_THEMES = Object.freeze(['tweakloom', 'midnight', 'ember', 'arctic']);

function validStableId(value) {
  return typeof value === 'string' && value.length <= MAX_ID_LENGTH && STABLE_ID.test(value);
}

function plainObject(value) {
  return !!value && typeof value === 'object' && !Array.isArray(value) &&
    Object.getPrototypeOf(value) === Object.prototype;
}

// ------------------------------------------------------------------ color math

const rgbOf = (hex) => [1, 3, 5].map((at) => parseInt(hex.slice(at, at + 2), 16));
const hexOf = (rgb) => `#${rgb.map((v) => Math.round(v).toString(16).padStart(2, '0')).join('')}`;
const linear = (v) => { const c = v / 255; return c <= 0.04045 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4; };
const luminance = ([r, g, b]) => 0.2126 * linear(r) + 0.7152 * linear(g) + 0.0722 * linear(b);

function contrast(a, b) {
  const [high, low] = [luminance(a), luminance(b)].sort((x, y) => y - x);
  return (high + 0.05) / (low + 0.05);
}

/** CSS color-mix(in srgb, a share%, b). */
const mix = (a, b, share) => a.map((v, i) => Math.round(v * share + b[i] * (1 - share)));

function hslOf([r, g, b]) {
  const max = Math.max(r, g, b) / 255;
  const min = Math.min(r, g, b) / 255;
  const l = (max + min) / 2;
  const d = max - min;
  if (d === 0) return [0, 0, l];
  const s = d / (1 - Math.abs(2 * l - 1));
  let h;
  if (max === r / 255) h = ((g - b) / 255 / d) % 6;
  else if (max === g / 255) h = (b - r) / 255 / d + 2;
  else h = (r - g) / 255 / d + 4;
  return [(h * 60 + 360) % 360, s, l];
}

function rgbFromHsl(h, s, l) {
  const c = (1 - Math.abs(2 * l - 1)) * s;
  const x = c * (1 - Math.abs(((h / 60) % 2) - 1));
  const m = l - c / 2;
  const [r, g, b] = h < 60 ? [c, x, 0] : h < 120 ? [x, c, 0] : h < 180 ? [0, c, x]
    : h < 240 ? [0, x, c] : h < 300 ? [x, 0, c] : [c, 0, x];
  return [r, g, b].map((v) => Math.round((v + m) * 255));
}

/**
 * The art's most vivid hue as [r, g, b], or null for gray, dark or nearly
 * empty art. `bitmap` is nativeImage.toBitmap() output: BGRA, 4 bytes a pixel.
 */
function artColor(bitmap, width, height) {
  if (!Number.isSafeInteger(width) || !Number.isSafeInteger(height) || width < 1 || height < 1 ||
      !bitmap || bitmap.length !== width * height * 4) return null;
  const bins = Array.from({ length: 36 }, () => ({ weight: 0, r: 0, g: 0, b: 0 }));
  let opaque = 0;
  let vivid = 0;
  for (let i = 0; i < bitmap.length; i += 4) {
    const b = bitmap[i];
    const g = bitmap[i + 1];
    const r = bitmap[i + 2];
    if (bitmap[i + 3] < 128) continue;
    opaque += 1;
    const max = Math.max(r, g, b);
    const chroma = max - Math.min(r, g, b);
    const light = (max + max - chroma) / 510;
    if (chroma < 48 || light < 0.1 || light > 0.92) continue;
    vivid += 1;
    const [hue] = hslOf([r, g, b]);
    const bin = bins[Math.floor(hue / 10) % 36];
    const weight = (chroma / 255) ** 2;   // vivid pixels count for more than dull ones
    bin.weight += weight;
    bin.r += r * weight;
    bin.g += g * weight;
    bin.b += b * weight;
  }
  if (opaque < 64 || vivid < opaque * 0.04) return null;
  let best = 0;
  let bestScore = -1;
  for (let i = 0; i < 36; i += 1) {
    const score = bins[(i + 35) % 36].weight / 2 + bins[i].weight + bins[(i + 1) % 36].weight / 2;
    if (score > bestScore) { best = i; bestScore = score; }
  }
  const sum = { weight: 0, r: 0, g: 0, b: 0 };
  for (const offset of [35, 0, 1]) {
    const bin = bins[(best + offset) % 36];
    for (const key of Object.keys(sum)) sum[key] += bin[key];
  }
  return [sum.r, sum.g, sum.b].map((v) => Math.round(v / sum.weight));
}

/**
 * Accent tokens for dark and light themes from one art color: same hue, a
 * saturation kept between muted and neon, and the lightness nearest the art's
 * own that keeps 4.5:1 against every surface and the accent tint, with
 * 4.5:1 button text on the accent and its hover. Null if that cannot hold.
 */
function accentFromColor(rgb) {
  if (!Array.isArray(rgb) || rgb.length !== 3 || !rgb.every((v) => Number.isInteger(v) && v >= 0 && v <= 255))
    return null;
  const [h, rawS, baseL] = hslOf(rgb);
  const s = Math.min(Math.max(rawS, 0.35), 0.9);
  const passes = (warp, hover, ink, themes, tintShare, tintBase) => themes.every((theme) => {
    const surfaces = SURFACES[theme].map(rgbOf);
    const tint = mix(warp, surfaces[tintBase], tintShare);
    return [...surfaces, tint].every((surface) => contrast(warp, surface) >= AA) &&
      contrast(ink, warp) >= AA && contrast(ink, hover) >= AA;
  });
  const search = (dark) => {
    const ink = dark ? rgbFromHsl(h, Math.min(s, 0.6), 0.1) : [255, 255, 255];
    // Start at the art's own lightness (kept inside the usable range) and move away from the surfaces.
    const start = dark ? Math.min(Math.max(baseL, 0.3), 0.9) : Math.min(Math.max(baseL, 0.12), 0.6);
    for (let step = 0; step <= 100; step += 1) {
      const l = dark ? start + step * 0.01 : start - step * 0.01;
      if (l > 0.96 || l < 0.08) break;
      const warp = rgbFromHsl(h, s, l);
      const hover = rgbFromHsl(h, s, dark ? Math.min(l + 0.1, 0.97) : Math.max(l - 0.08, 0.05));
      // Dark themes tint on bg at 14%; the light theme on surface at 10% (dashboard.css).
      if (dark ? passes(warp, hover, ink, DARK_THEMES, 0.14, 0) : passes(warp, hover, ink, ['light'], 0.1, 2))
        return Object.freeze({ warp: hexOf(warp), hover: hexOf(hover), ink: hexOf(ink) });
    }
    return null;
  };
  const dark = search(true);
  const light = search(false);
  return dark && light ? Object.freeze({ dark, light }) : null;
}

function validAccent(value) {
  const tokens = (set) => plainObject(set) && Object.keys(set).sort().join(',') === 'hover,ink,warp' &&
    HEX.test(set.warp) && HEX.test(set.hover) && HEX.test(set.ink);
  return plainObject(value) && Object.keys(value).sort().join(',') === 'dark,light' &&
    tokens(value.dark) && tokens(value.light);
}

/** Decode, shrink and read one image; null when nativeImage cannot use it. */
function accentFromImage(nativeImage, bytes) {
  const image = nativeImage.createFromBuffer(bytes);
  if (!image || image.isEmpty()) return null;
  const { width, height } = image.getSize();
  if (!(width > 0 && height > 0)) return null;
  const scale = Math.min(1, SAMPLE / Math.max(width, height));
  const small = scale < 1 ? image.resize({ width: Math.max(1, Math.round(width * scale)),
    height: Math.max(1, Math.round(height * scale)), quality: 'good' }) : image;
  const size = small.getSize();
  return accentFromColor(artColor(small.toBitmap(), size.width, size.height));
}

// ------------------------------------------------------------------ files

/** <project>/<manifest mirror_root>/covers, or null when the manifest names no in-project library. */
function coversRootFrom(projectRoot, manifest) {
  const relative = plainObject(manifest) ? manifest.mirror_root : null;
  if (typeof relative !== 'string' || relative.length > 240 || !MIRROR_ROOT.test(relative)) return null;
  const parts = relative.split('/');
  if (parts.some((part) => part === '.' || part === '..')) return null;
  return path.join(path.resolve(projectRoot), ...parts, 'covers');
}

/** lstat of a plain, unredirected entry of the given kind, or null. */
async function plainEntry(target, directory) {
  try {
    const info = await fs.lstat(target);
    if (info.isSymbolicLink() || (directory ? !info.isDirectory() : !info.isFile())) return null;
    if (path.relative(target, await fs.realpath(target)) !== '') return null;
    return info;
  } catch {
    return null;
  }
}

async function readExact(file, size) {
  const handle = await fs.open(file, constants.O_RDONLY | (constants.O_NOFOLLOW || 0));
  try {
    const info = await handle.stat();
    if (!info.isFile() || info.size !== size) return null;
    const bytes = await handle.readFile();
    return bytes.length === size ? bytes : null;
  } finally {
    await handle.close();
  }
}

/** Saved sizes of the art files per stable ID, from a cover index document. */
function indexSizes(document) {
  if (!plainObject(document) || document.version !== 1 || document.source !== COVER_SOURCE ||
      !plainObject(document.titles)) return null;
  const sizes = new Map();
  for (const [id, entry] of Object.entries(document.titles)) {
    if (!validStableId(id) || !plainObject(entry) || !plainObject(entry.files)) continue;
    const files = {};
    for (const name of ART_FILES) {
      const bytes = plainObject(entry.files[name]) ? entry.files[name].bytes : null;
      if (Number.isSafeInteger(bytes) && bytes > 0 && bytes <= MAX_ART_BYTES) files[name] = bytes;
    }
    if (Object.keys(files).length) sizes.set(id, Object.freeze(files));
  }
  return sizes;
}

// ------------------------------------------------------------------ cache

function validEntry(value) {
  return plainObject(value) && Object.keys(value).sort().join(',') === 'accent,bytes,file,mtime' &&
    ART_FILES.includes(value.file) && Number.isSafeInteger(value.bytes) && value.bytes > 0 &&
    Number.isSafeInteger(value.mtime) && value.mtime >= 0 && (value.accent === null || validAccent(value.accent));
}

function createAccentCache(directory) {
  const absolute = path.resolve(directory);
  const filename = path.join(absolute, CACHE_FILE);
  const read = async () => {
    const entries = new Map();
    try {
      if (!await plainEntry(absolute, true)) return entries;
      const info = await plainEntry(filename, false);
      if (!info || info.size === 0 || info.size > MAX_CACHE_BYTES || info.nlink !== 1) return entries;
      const bytes = await readExact(filename, info.size);
      const document = bytes ? JSON.parse(bytes.toString('utf8')) : null;
      if (!plainObject(document) || document.schema !== CACHE_SCHEMA || !plainObject(document.entries))
        return entries;
      for (const [id, entry] of Object.entries(document.entries)) {
        if (entries.size >= MAX_CACHE_ENTRIES) break;
        if (validStableId(id) && validEntry(entry)) entries.set(id, Object.freeze({ ...entry }));
      }
    } catch { /* a damaged cache only costs a recompute */ }
    return entries;
  };
  const write = async (entries) => {
    if (!await plainEntry(absolute, true)) throw new Error('Art accent directory is unsafe');
    const existing = await fs.lstat(filename).catch((error) => (error.code === 'ENOENT' ? null : Promise.reject(error)));
    if (existing && (!existing.isFile() || existing.isSymbolicLink() || existing.nlink !== 1))
      throw new Error('Art accent cache is unsafe');
    const body = `${JSON.stringify({ schema: CACHE_SCHEMA, entries: Object.fromEntries(entries) })}\n`;
    if (Buffer.byteLength(body) > MAX_CACHE_BYTES) throw new Error('Art accent cache is too large');
    const temporary = path.join(absolute, `.art-accent-${randomUUID()}.tmp`);
    let handle;
    try {
      handle = await fs.open(temporary, 'wx', 0o600);
      await handle.writeFile(body, 'utf8');
      await handle.close();
      handle = null;
      await fs.rename(temporary, filename);
    } finally {
      await handle?.close().catch(() => {});
      await fs.unlink(temporary).catch(() => {});
    }
  };
  return Object.freeze({ file: filename, read, write });
}

// ------------------------------------------------------------------ service

/**
 * accentFor(id) resolves to { dark, light } accent tokens or null; it never
 * rejects. One decode runs at a time, each title is worked out once per file
 * version, and the cache file is rewritten after new results (coalesced).
 */
function createArtAccent({ nativeImage, getCoversRoot, cache, onError = () => {} }) {
  let entries = null;
  let index = null;            // { file, size, mtime, sizes }
  let decodes = Promise.resolve();
  const pending = new Map();
  let saving = null;
  let dirty = false;

  const loadEntries = async () => {
    if (!entries) entries = await cache.read().catch(() => new Map());
    return entries;
  };
  const save = () => {
    dirty = true;
    if (saving) return saving;
    saving = (async () => {
      while (dirty) {
        dirty = false;
        try { await cache.write(entries); } catch { onError('Workbench art accent cache could not be saved'); }
      }
    })().finally(() => { saving = null; });
    return saving;
  };
  const remember = (id, entry) => {
    entries.delete(id);
    entries.set(id, Object.freeze(entry));
    while (entries.size > MAX_CACHE_ENTRIES) entries.delete(entries.keys().next().value);
    save();
  };
  const sizesFor = async (coversRoot) => {
    const file = path.join(coversRoot, COVER_INDEX);
    const info = await plainEntry(file, false);
    if (!info || info.size === 0 || info.size > MAX_INDEX_BYTES) return null;
    const mtime = Math.trunc(info.mtimeMs);
    if (index && index.file === file && index.size === info.size && index.mtime === mtime) return index.sizes;
    const bytes = await readExact(file, info.size);
    const sizes = bytes ? indexSizes(JSON.parse(bytes.toString('utf8'))) : null;
    index = sizes ? { file, size: info.size, mtime, sizes } : null;
    return sizes;
  };
  /** The first saved art file whose size matches the index: { file, bytes, mtime, path }. */
  const savedArt = async (id) => {
    const coversRoot = await getCoversRoot();
    if (typeof coversRoot !== 'string' || !path.isAbsolute(coversRoot) || !await plainEntry(coversRoot, true))
      return null;
    const recorded = (await sizesFor(coversRoot))?.get(id);
    const folder = path.join(coversRoot, id);
    if (!recorded || !await plainEntry(folder, true)) return null;
    for (const name of ART_FILES) {
      if (!recorded[name]) continue;
      const file = path.join(folder, name);
      const info = await plainEntry(file, false);
      if (info && info.size === recorded[name])
        return { file: name, bytes: info.size, mtime: Math.trunc(info.mtimeMs), path: file };
    }
    return null;
  };
  const work = async (id) => {
    const known = await loadEntries();
    const art = await savedArt(id);
    if (!art) return null;
    const cached = known.get(id);
    if (cached && cached.file === art.file && cached.bytes === art.bytes && cached.mtime === art.mtime)
      return cached.accent;
    const decode = decodes.then(async () => {
      const bytes = await readExact(art.path, art.bytes);
      return bytes ? accentFromImage(nativeImage, bytes) : undefined;
    });
    decodes = decode.catch(() => {});
    const accent = await decode;
    if (accent === undefined) return null;   // the file changed under us; try again next time
    remember(id, { file: art.file, bytes: art.bytes, mtime: art.mtime, accent });
    return accent;
  };

  return Object.freeze({
    accentFor: (id) => {
      if (!validStableId(id)) return Promise.resolve(null);
      if (!pending.has(id)) {
        pending.set(id, work(id).catch(() => null).finally(() => pending.delete(id)));
      }
      return pending.get(id);
    },
    /** Wait for queued cache writes (tests and shutdown). */
    flush: async () => { while (saving) await saving; },
  });
}

module.exports = Object.freeze({
  createArtAccent, createAccentCache, coversRootFrom, accentFromColor, accentFromImage, artColor,
  validAccent, validStableId, contrast, rgbOf, mix, ART_FILES, CACHE_FILE, CACHE_SCHEMA, SURFACES,
  DARK_THEMES, MAX_CACHE_ENTRIES,
});
