'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const fsSync = require('node:fs');
const path = require('node:path');
const { fixtureTempDirectory } = require('./fixture-temp.cjs');
const { createArtAccent, createAccentCache, coversRootFrom, accentFromColor, accentFromImage, artColor,
  validAccent, contrast, rgbOf, mix, ART_FILES, CACHE_FILE, SURFACES, DARK_THEMES, MAX_CACHE_ENTRIES } =
  require('../desktop/art-accent.cjs');
const { installAppearance, CHANNELS } = require('../desktop/appearance.cjs');

const REPO = path.resolve(__dirname, '..', '..', '..');
const read = (relative) => fsSync.readFileSync(path.join(REPO, relative), 'utf8');
const PAGE = 'file:///C:/fixture/.workbench/mirror-catalog/browser.html';

async function tempDirectory(t, prefix) {
  const directory = await fs.mkdtemp(path.join(fixtureTempDirectory(), prefix));
  t.after(() => fs.rm(directory, { recursive: true, force: true }));
  return directory;
}

// ---- A stand-in for Electron's nativeImage: "TLIMG", width, height (uint16 LE), then BGRA.
function encodeImage(width, height, pixel) {
  const bytes = Buffer.alloc(9 + width * height * 4);
  bytes.write('TLIMG', 0, 'latin1');
  bytes.writeUInt16LE(width, 5);
  bytes.writeUInt16LE(height, 7);
  for (let y = 0; y < height; y += 1) for (let x = 0; x < width; x += 1) {
    const [r, g, b, a = 255] = pixel(x, y);
    bytes.set([b, g, r, a], 9 + (y * width + x) * 4);
  }
  return bytes;
}

function fakeNativeImage() {
  const calls = { decodes: 0 };
  const image = (width, height, bitmap) => ({
    isEmpty: () => width === 0,
    getSize: () => ({ width, height }),
    toBitmap: () => Buffer.from(bitmap),
    resize: ({ width: w, height: h }) => {
      const out = Buffer.alloc(w * h * 4);
      for (let y = 0; y < h; y += 1) for (let x = 0; x < w; x += 1) {
        const from = (Math.floor(y * height / h) * width + Math.floor(x * width / w)) * 4;
        bitmap.copy(out, (y * w + x) * 4, from, from + 4);
      }
      return image(w, h, out);
    },
  });
  return {
    calls,
    createFromBuffer: (bytes) => {
      calls.decodes += 1;
      if (bytes.length < 9 || bytes.toString('latin1', 0, 5) !== 'TLIMG') return image(0, 0, Buffer.alloc(0));
      return image(bytes.readUInt16LE(5), bytes.readUInt16LE(7), bytes.subarray(9));
    },
  };
}

const ORANGE = (x, y) => (x + y) % 5 === 0 ? [40, 40, 44] : [232, 120, 36];
const GRAY = (x) => [x * 2, x * 2, x * 2];

async function library(t) {
  const root = await tempDirectory(t, 'tweakloom-art-accent-');
  const covers = path.join(root, 'data', 'library', 'covers');
  const titles = {};
  const save = async (id, name, bytes, recorded = bytes.length) => {
    await fs.mkdir(path.join(covers, id), { recursive: true });
    await fs.writeFile(path.join(covers, id, name), bytes);
    titles[id] ??= { source_title_id: `fixture:${id}`, files: {}, missing: [] };
    titles[id].files[name] = { bytes: recorded, sha256: 'x' };
    await fs.writeFile(path.join(covers, 'index.json'),
      JSON.stringify({ version: 1, source: 'steam-store-cdn', titles }));
  };
  const profile = path.join(root, 'profile');
  await fs.mkdir(profile);
  const service = (nativeImage = fakeNativeImage(), errors = []) => ({ nativeImage, errors,
    accent: createArtAccent({ nativeImage, cache: createAccentCache(profile), getCoversRoot: async () => covers,
      onError: (message) => errors.push(message) }) });
  return { root, covers, profile, save, service };
}

// ---- Color recipe

test('every art color becomes an accent that keeps WCAG AA on every theme', () => {
  const failures = [];
  let checked = 0;
  for (let r = 0; r <= 255; r += 51) for (let g = 0; g <= 255; g += 51) for (let b = 0; b <= 255; b += 51) {
    const accent = accentFromColor([r, g, b]);
    assert.ok(accent && validAccent(accent), `${r},${g},${b}`);
    checked += 1;
    for (const [scheme, themes, share, base] of [['dark', DARK_THEMES, 0.14, 0], ['light', ['light'], 0.1, 2]]) {
      const { warp, hover, ink } = accent[scheme];
      const check = (label, ratio, minimum) => { if (ratio < minimum) failures.push(`${r},${g},${b} ${label} ${ratio}`); };
      for (const theme of themes) {
        const surfaces = SURFACES[theme].map(rgbOf);
        for (const surface of surfaces) check(`${theme} warp`, contrast(rgbOf(warp), surface), 4.5);
        check(`${theme} warp on tint`, contrast(rgbOf(warp), mix(rgbOf(warp), surfaces[base], share)), 4.5);
        check(`${theme} focus`, contrast(rgbOf(hover), surfaces[0]), 3);
      }
      check(`${scheme} button text`, contrast(rgbOf(ink), rgbOf(warp)), 4.5);
      check(`${scheme} hover text`, contrast(rgbOf(ink), rgbOf(hover)), 4.5);
    }
  }
  assert.equal(checked, 216);
  assert.deepEqual(failures, []);
});

test('the accent keeps the art hue', () => {
  const hue = (hex) => {
    const [r, g, b] = rgbOf(hex);
    const max = Math.max(r, g, b);
    if (max === r) return 'red-ish';
    return max === g ? 'green-ish' : 'blue-ish';
  };
  for (const [color, expected] of [[[200, 30, 30], 'red-ish'], [[30, 160, 40], 'green-ish'], [[40, 60, 220], 'blue-ish']]) {
    const accent = accentFromColor(color);
    assert.equal(hue(accent.dark.warp), expected, `${color} dark`);
    assert.equal(hue(accent.light.warp), expected, `${color} light`);
  }
  for (const bad of [null, [1, 2], [1, 2, 300], [1.5, 2, 3], '#ff0000']) assert.equal(accentFromColor(bad), null);
});

test('the art color is the most vivid hue, read as BGRA, and gray or empty art gives none', () => {
  const bitmap = (width, height, pixel) => encodeImage(width, height, pixel).subarray(9);
  const [r, g, b] = artColor(bitmap(32, 32, ORANGE), 32, 32);
  assert.ok(r > 200 && g > 100 && g < 140 && b < 60, `orange, got ${[r, g, b]}`);
  // A pure red bitmap is bytes 0,0,255,255 per pixel (Electron's toBitmap order on Windows).
  assert.deepEqual(artColor(Buffer.from(Array(64).fill([0, 0, 255, 255]).flat()), 8, 8), [255, 0, 0]);
  // Mostly dull blue with a few vivid green pixels: weight favors vivid, but coverage wins here.
  const mostly = artColor(bitmap(20, 20, (x) => x < 16 ? [60, 80, 200] : [0, 255, 0]), 20, 20);
  assert.ok(mostly[2] > mostly[1], `blue dominates, got ${mostly}`);
  assert.equal(artColor(bitmap(32, 32, GRAY), 32, 32), null, 'gray art');
  assert.equal(artColor(bitmap(32, 32, (x, y) => x === 0 && y === 0 ? [255, 0, 0] : [90, 90, 90]), 32, 32), null,
    'one vivid speck');
  assert.equal(artColor(bitmap(32, 32, () => [255, 0, 0, 0]), 32, 32), null, 'transparent');
  assert.equal(artColor(bitmap(4, 4, ORANGE), 4, 4), null, 'too few pixels');
  assert.equal(artColor(Buffer.alloc(10), 2, 2), null, 'wrong length');
  assert.equal(artColor(Buffer.alloc(16), 0, 4), null);
});

test('decoding shrinks big art and rejects what nativeImage cannot read', () => {
  const nativeImage = fakeNativeImage();
  assert.ok(validAccent(accentFromImage(nativeImage, encodeImage(400, 130, ORANGE))));
  assert.equal(accentFromImage(nativeImage, Buffer.from('not an image')), null);
  assert.equal(accentFromImage(nativeImage, encodeImage(40, 40, GRAY)), null);
});

test('the theme surfaces match dashboard.css', () => {
  const css = read('src/trainerctl/ui/dashboard.css');
  const block = (selector) => {
    const start = css.indexOf(`${selector} {`);
    assert.ok(start >= 0, selector);
    const body = css.slice(start, css.indexOf('}', start));
    return Object.fromEntries([...body.matchAll(/(--tl-[\w-]+)\s*:\s*([^;]+);/g)].map(([, k, v]) => [k, v.trim()]));
  };
  const base = block(':root');
  for (const theme of Object.keys(SURFACES)) {
    const tokens = theme === 'tweakloom' ? base : { ...base, ...block(`:root[data-tl-theme=${theme}]`) };
    assert.deepEqual([...SURFACES[theme]], ['--tl-bg', '--tl-bg-sunken', '--tl-surface', '--tl-surface-2',
      '--tl-surface-3'].map((name) => tokens[name]), theme);
  }
  assert.deepEqual([...DARK_THEMES, 'light'].sort(), Object.keys(SURFACES).sort());
  // The page mixes the tint the same way the recipe checks it.
  const page = read('src/trainerctl/ui/mirror-browser.css');
  assert.match(page, /:root\[data-tl-game-accent\] \{\s*--tl-warp-soft:color-mix\(in srgb,var\(--tl-warp\) 14%,var\(--tl-bg\)\);/);
  assert.match(page, /:root\[data-tl-theme=light\]\[data-tl-game-accent\] \{ --tl-warp-soft:color-mix\(in srgb,var\(--tl-warp\) 10%,var\(--tl-surface\)\); \}/);
});

// ---- Files

test('the covers folder comes only from an in-project library named by the catalog manifest', () => {
  const project = path.resolve('C:/fixture/project');
  assert.equal(coversRootFrom(project, { mirror_root: 'data/library' }), path.join(project, 'data', 'library', 'covers'));
  for (const bad of [null, [], {}, { mirror_root: '' }, { mirror_root: '../library' }, { mirror_root: 'data/../x' },
    { mirror_root: './data' }, { mirror_root: 'C:/library' }, { mirror_root: '/library' }, { mirror_root: 'data\\library' },
    { mirror_root: 'data//library' }, { mirror_root: 7 }, { mirror_root: 'x'.repeat(241) }])
    assert.equal(coversRootFrom(project, bad), null, JSON.stringify(bad));
});

test('the best saved file wins, sizes must match the index, and nothing else is read', async (t) => {
  const fixture = await library(t);
  await fixture.save('lantern-coast', 'header.jpg', encodeImage(46, 21, () => [40, 60, 220]));
  await fixture.save('lantern-coast', 'library_hero.jpg', encodeImage(192, 62, ORANGE));
  await fixture.save('hollow-foundry', 'library_hero.jpg', encodeImage(192, 62, ORANGE), 5);   // changed since indexed
  await fixture.save('hollow-foundry', 'header.jpg', encodeImage(46, 21, () => [40, 60, 220]));
  await fixture.save('quiet-orbit', 'header.jpg', encodeImage(46, 21, GRAY));
  await fs.mkdir(path.join(fixture.covers, 'not-indexed'));
  await fs.writeFile(path.join(fixture.covers, 'not-indexed', 'library_hero.jpg'), encodeImage(46, 21, ORANGE));
  const { accent, nativeImage } = fixture.service();
  const orange = await accent.accentFor('lantern-coast');
  const blue = await accent.accentFor('hollow-foundry');
  assert.ok(validAccent(orange) && validAccent(blue));
  const [r, , b] = rgbOf(orange.dark.warp);
  assert.ok(r > b, 'the hero (orange) beats the header (blue)');
  const [r2, , b2] = rgbOf(blue.dark.warp);
  assert.ok(b2 > r2, 'a hero whose size no longer matches is skipped');
  assert.equal(await accent.accentFor('quiet-orbit'), null, 'gray art keeps the theme accent');
  assert.equal(await accent.accentFor('not-indexed'), null);
  assert.equal(await accent.accentFor('no-such-title'), null);
  for (const bad of ['../covers', 'Lantern-Coast', 'a/b', '', 'x'.repeat(101), 7, null])
    assert.equal(await accent.accentFor(bad), null, String(bad));
  assert.equal(nativeImage.calls.decodes, 3);
  assert.deepEqual([...ART_FILES], ['library_hero.jpg', 'library_600x900.jpg', 'header.jpg', 'capsule_616x353.jpg']);
});

test('results are cached by file identity across restarts and redone when the art changes', async (t) => {
  const fixture = await library(t);
  await fixture.save('lantern-coast', 'library_hero.jpg', encodeImage(192, 62, ORANGE));
  await fixture.save('quiet-orbit', 'header.jpg', encodeImage(46, 21, GRAY));
  const first = fixture.service();
  const [a, b] = await Promise.all([first.accent.accentFor('lantern-coast'), first.accent.accentFor('lantern-coast')]);
  assert.deepEqual(a, b);
  assert.equal(await first.accent.accentFor('quiet-orbit'), null);
  assert.equal(await first.accent.accentFor('lantern-coast'), a);
  assert.equal(first.nativeImage.calls.decodes, 2, 'once per title, even when asked twice at once');
  await first.accent.flush();
  const saved = JSON.parse(await fs.readFile(path.join(fixture.profile, CACHE_FILE), 'utf8'));
  assert.equal(saved.schema, 1);
  assert.deepEqual(Object.keys(saved.entries).sort(), ['lantern-coast', 'quiet-orbit']);
  assert.doesNotMatch(JSON.stringify(saved), /covers|[\\/]/i, 'file names only, no paths');

  const restarted = fixture.service();
  assert.deepEqual(await restarted.accent.accentFor('lantern-coast'), a);
  assert.equal(await restarted.accent.accentFor('quiet-orbit'), null);
  assert.equal(restarted.nativeImage.calls.decodes, 0, 'read from the profile cache');

  await fixture.save('lantern-coast', 'library_hero.jpg', encodeImage(190, 62, () => [40, 60, 220]));
  const changed = await restarted.accent.accentFor('lantern-coast');
  assert.equal(restarted.nativeImage.calls.decodes, 1);
  assert.notDeepEqual(changed, a);
});

test('a damaged, redirected or oversized cache only costs a recompute', async (t) => {
  const fixture = await library(t);
  await fixture.save('lantern-coast', 'library_hero.jpg', encodeImage(192, 62, ORANGE));
  const cacheFile = path.join(fixture.profile, CACHE_FILE);
  for (const body of ['not json', JSON.stringify({ schema: 2, entries: {} }),
    JSON.stringify({ schema: 1, entries: { 'lantern-coast': { file: '../x.jpg', bytes: 1, mtime: 1, accent: null } } }),
    JSON.stringify({ schema: 1, entries: { 'lantern-coast': { file: 'library_hero.jpg', bytes: 1, mtime: 1,
      accent: { dark: { warp: 'red', hover: '#000000', ink: '#000000' }, light: {} } } } })]) {
    await fs.writeFile(cacheFile, body);
    const { accent, nativeImage } = fixture.service();
    assert.ok(validAccent(await accent.accentFor('lantern-coast')), body);
    assert.equal(nativeImage.calls.decodes, 1, body);
    await accent.flush();
  }
  // A cache file that is a link elsewhere is neither read nor replaced.
  const elsewhere = path.join(fixture.root, 'elsewhere.json');
  await fs.writeFile(elsewhere, 'keep');
  await fs.rm(cacheFile);
  await fs.link(elsewhere, cacheFile);
  const { accent, errors } = fixture.service();
  assert.ok(validAccent(await accent.accentFor('lantern-coast')));
  await accent.flush();
  assert.equal(await fs.readFile(elsewhere, 'utf8'), 'keep');
  assert.deepEqual(errors, ['Workbench art accent cache could not be saved']);
  assert.ok(MAX_CACHE_ENTRIES >= 500);
});

test('a redirected covers or title folder is never read', async (t) => {
  const fixture = await library(t);
  await fixture.save('lantern-coast', 'library_hero.jpg', encodeImage(192, 62, ORANGE));
  const outside = path.join(fixture.root, 'outside');
  await fs.rename(path.join(fixture.covers, 'lantern-coast'), outside);
  await fs.symlink(outside, path.join(fixture.covers, 'lantern-coast'), 'junction');
  const { accent, nativeImage } = fixture.service();
  assert.equal(await accent.accentFor('lantern-coast'), null);
  assert.equal(nativeImage.calls.decodes, 0);
  const viaJunction = createArtAccent({ nativeImage, cache: createAccentCache(fixture.profile),
    getCoversRoot: async () => path.join(fixture.root, 'covers-link') });
  await fs.symlink(fixture.covers, path.join(fixture.root, 'covers-link'), 'junction');
  assert.equal(await viaJunction.accentFor('lantern-coast'), null);
  const relative = createArtAccent({ nativeImage, cache: createAccentCache(fixture.profile),
    getCoversRoot: async () => 'data/library/covers' });
  assert.equal(await relative.accentFor('lantern-coast'), null);
  const failing = createArtAccent({ nativeImage, cache: createAccentCache(fixture.profile),
    getCoversRoot: async () => { throw new Error(fixture.covers); } });
  assert.equal(await failing.accentFor('lantern-coast'), null, 'errors never reach the page');
});

// ---- IPC

function installWith(t, artAccent, choice = { theme: 'tweakloom', accent: 'theme', matchArt: true }) {
  const frame = { url: `${PAGE}#game%3Alantern-coast` };
  const contents = { mainFrame: frame, isDestroyed: () => false, send: () => {} };
  const main = { webContents: contents, isDestroyed: () => false };
  const handlers = new Map();
  const appearance = installAppearance({
    ipcMain: { handle: (id, handler) => handlers.set(id, handler), on: () => {} },
    store: { read: async () => choice, write: async (value) => value },
    getMainWindow: () => main, isAllowedPage: (url) => url.startsWith(PAGE), artAccent, platform: 'linux' });
  const ask = (event, ...args) => handlers.get(CHANNELS.artAccent)(event, ...args);
  return { appearance, ask, event: { sender: contents, senderFrame: frame }, contents };
}

test('only the main window page may ask, with one stable ID, and only while the art accent is wanted', async (t) => {
  const asked = [];
  const colors = accentFromColor([232, 120, 36]);
  const artAccent = { accentFor: async (id) => { asked.push(id); return colors; } };
  const { appearance, ask, event, contents } = installWith(t, artAccent);
  await appearance.load();
  assert.deepEqual(await ask(event, 'lantern-coast'), colors);
  await assert.rejects(ask(event, 'lantern-coast', 'extra'), /invalid/);
  await assert.rejects(ask(event, '../covers'), /invalid/);
  await assert.rejects(ask(event, { id: 'lantern-coast' }), /invalid/);
  await assert.rejects(ask({ sender: contents, senderFrame: { url: PAGE } }, 'lantern-coast'), /denied/, 'subframe');
  await assert.rejects(ask({ sender: {}, senderFrame: contents.mainFrame }, 'lantern-coast'), /denied/);
  contents.mainFrame.url = 'https://example.invalid/';
  await assert.rejects(ask(event, 'lantern-coast'), /denied/, 'navigated away');
  assert.deepEqual(asked, ['lantern-coast']);

  for (const choice of [{ theme: 'light', accent: 'violet', matchArt: true }, { theme: 'light', accent: 'theme', matchArt: false }]) {
    const other = installWith(t, artAccent, choice);
    await other.appearance.load();
    assert.equal(await other.ask(other.event, 'lantern-coast'), null, JSON.stringify(choice));
  }
  assert.deepEqual(asked, ['lantern-coast'], 'no decode when the page would not use it');
  const failing = installWith(t, { accentFor: async () => { throw new Error('C:\\secret\\path'); } });
  await failing.appearance.load();
  assert.equal(await failing.ask(failing.event, 'lantern-coast'), null);
  const none = installWith(t, null);
  await none.appearance.load();
  assert.equal(await none.ask(none.event, 'lantern-coast'), null);
});

test('the preload, page and main process agree on the art accent channel and shape', () => {
  const preload = read('apps/workbench/desktop/preload.cjs');
  assert.ok(preload.includes(`artAccent: '${CHANNELS.artAccent}'`));
  assert.match(preload, /artAccent: \(id, \.\.\.args\) => \{/);
  const page = read('src/trainerctl/ui/mirror-browser.js');
  assert.ok(page.includes("Object.keys(value).sort().join(',') === 'dark,light'"));
  assert.ok(page.includes("Object.keys(value).sort().join(',') === 'hover,ink,warp'"));
  assert.match(page, /root\.getAttribute\('data-tl-accent'\) \|\| 'theme'\) === 'theme'/, 'a chosen accent wins');
  assert.doesNotMatch(page, /artAccent\([^)]*(?:covers|\.jpg)/, 'the page sends an ID, never a path');
  assert.ok(read('apps/workbench/scripts/inputs.mjs').includes("'desktop/art-accent.cjs'"));
});
