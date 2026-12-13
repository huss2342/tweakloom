'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const fsSync = require('node:fs');
const path = require('node:path');
const { fixtureTempDirectory } = require('./fixture-temp.cjs');
const { installAppearance, createAppearanceStore, validateChoice, validateStored, windowColors, CHANNELS,
  STATE_FILE, THEMES, ACCENTS, DEFAULTS, CHROME } = require('../desktop/appearance.cjs');

const PAGE = 'file:///C:/fixture/.workbench/mirror-catalog/browser.html';
const REPO = path.resolve(__dirname, '..', '..', '..');
const read = (relative) => fsSync.readFileSync(path.join(REPO, relative), 'utf8');

async function profile(t) {
  const directory = await fs.mkdtemp(path.join(fixtureTempDirectory(), 'tweakloom-appearance-'));
  t.after(() => fs.rm(directory, { recursive: true, force: true }));
  return directory;
}

function fakeWindow(url = `${PAGE}#my-games`) {
  const frame = { url };
  const contents = { mainFrame: frame, destroyed: false, sent: [],
    isDestroyed: () => contents.destroyed, send: (...args) => contents.sent.push(args) };
  const window = { webContents: contents, destroyed: false, overlays: [], backgrounds: [],
    isDestroyed: () => window.destroyed,
    setTitleBarOverlay: (options) => window.overlays.push(options),
    setBackgroundColor: (color) => window.backgrounds.push(color) };
  return window;
}

function install(t, directory, options = {}) {
  const main = fakeWindow();
  const overlay = fakeWindow('file:///C:/app/shell/overlay.html');
  const handlers = new Map();
  const listeners = new Map();
  const errors = [];
  const store = options.store ?? createAppearanceStore(directory);
  const appearance = installAppearance({
    ipcMain: { handle: (id, handler) => handlers.set(id, handler), on: (id, listener) => listeners.set(id, listener) },
    store, getMainWindow: () => main, getOverlayWindow: () => options.noOverlay ? null : overlay,
    isAllowedPage: (url) => url.startsWith(PAGE), platform: options.platform ?? 'win32',
    onError: (message) => errors.push(message),
  });
  const event = (window, frame = window.webContents.mainFrame) => ({ sender: window.webContents, senderFrame: frame });
  const readSync = (sender, ...args) => {
    const value = { returnValue: undefined, ...sender };
    listeners.get(CHANNELS.read)(value, ...args);
    return value.returnValue;
  };
  const set = (sender, ...args) => handlers.get(CHANNELS.set)(sender, ...args);
  return { appearance, main, overlay, event, readSync, set, errors, store };
}

test('choices are exact: known theme, known accent, boolean art tint, no extra keys', () => {
  assert.deepEqual(validateChoice({ theme: 'light', accent: 'rose', matchArt: false }),
    { theme: 'light', accent: 'rose', matchArt: false });
  for (const bad of [null, [], 'light', { theme: 'light', accent: 'rose' },
    { theme: 'sepia', accent: 'theme', matchArt: true }, { theme: 'light', accent: 'teal', matchArt: true },
    { theme: 'light', accent: 'theme', matchArt: 'yes' }, { theme: 'light', accent: 'theme', matchArt: true, extra: 1 },
    Object.assign(Object.create({ polluted: true }), { theme: 'light', accent: 'theme', matchArt: true })])
    assert.equal(validateChoice(bad), null, JSON.stringify(bad));
  assert.deepEqual(validateStored({ schema: 1, theme: 'ember', accent: 'theme', matchArt: true }),
    { theme: 'ember', accent: 'theme', matchArt: true });
  assert.equal(validateStored({ schema: 2, theme: 'ember', accent: 'theme', matchArt: true }), null);
  assert.equal(validateStored({ theme: 'ember', accent: 'theme', matchArt: true }), null);
  assert.deepEqual(DEFAULTS, { theme: 'tweakloom', accent: 'theme', matchArt: true });
});

test('the store survives restarts and reads anything doubtful as the default theme', async (t) => {
  const directory = await profile(t);
  const store = createAppearanceStore(directory);
  assert.deepEqual(await store.read(), DEFAULTS, 'no file yet');
  await store.write({ theme: 'midnight', accent: 'violet', matchArt: false });
  assert.deepEqual(JSON.parse(await fs.readFile(path.join(directory, STATE_FILE), 'utf8')),
    { schema: 1, theme: 'midnight', accent: 'violet', matchArt: false });
  assert.deepEqual(await createAppearanceStore(directory).read(), { theme: 'midnight', accent: 'violet', matchArt: false });
  await assert.rejects(store.write({ theme: 'midnight', accent: 'violet' }), /invalid/);
  for (const damaged of ['{', '[]', '{"schema":1,"theme":"neon","accent":"theme","matchArt":true}',
    JSON.stringify({ schema: 1, theme: 'light', accent: 'theme', matchArt: true, path: 'C:/x' }), ' '.repeat(2048)]) {
    await fs.writeFile(path.join(directory, STATE_FILE), damaged);
    assert.deepEqual(await store.read(), DEFAULTS, damaged.slice(0, 40));
  }
  const leftovers = (await fs.readdir(directory)).filter((name) => name.endsWith('.tmp'));
  assert.deepEqual(leftovers, []);
});

test('a redirected appearance file is never read or replaced', async (t) => {
  const directory = await profile(t);
  const elsewhere = path.join(directory, 'elsewhere.json');
  await fs.writeFile(elsewhere, JSON.stringify({ schema: 1, theme: 'light', accent: 'theme', matchArt: true }));
  try {
    await fs.symlink(elsewhere, path.join(directory, STATE_FILE));
  } catch {
    t.diagnostic('symlink creation unavailable; redirected-file case skipped');
    return;
  }
  const store = createAppearanceStore(directory);
  assert.deepEqual(await store.read(), DEFAULTS);
  await assert.rejects(store.write({ theme: 'ember', accent: 'theme', matchArt: true }), /unsafe/);
  assert.match(await fs.readFile(elsewhere, 'utf8'), /"light"/);
});

test('the preloads read from memory: main window pages the app loaded and the overlay only', async (t) => {
  const directory = await profile(t);
  await createAppearanceStore(directory).write({ theme: 'arctic', accent: 'ice', matchArt: true });
  const { appearance, main, overlay, event, readSync } = install(t, directory);
  assert.equal(readSync(event(main)), null, 'nothing is answered before load');
  assert.deepEqual(await appearance.load(), { theme: 'arctic', accent: 'ice', matchArt: true });
  assert.deepEqual(readSync(event(main)), { theme: 'arctic', accent: 'ice', matchArt: true });
  assert.deepEqual(readSync(event(overlay)), { theme: 'arctic', accent: 'ice', matchArt: true });
  assert.equal(readSync(event(main), 'extra'), null);
  assert.equal(readSync(event(main, { url: PAGE })), null, 'subframes get nothing');
  assert.equal(readSync({ sender: {}, senderFrame: main.webContents.mainFrame }), null, 'other web contents');
  main.webContents.mainFrame.url = 'file:///C:/elsewhere/page.html';
  assert.equal(readSync(event(main)), null, 'a page the main process did not load');
});

test('only the main window may change the theme; every window repaints and the file is saved', async (t) => {
  const directory = await profile(t);
  const { appearance, main, overlay, event, set } = install(t, directory);
  await appearance.load();
  const next = { theme: 'light', accent: 'rose', matchArt: false };
  await assert.rejects(set(event(overlay), next), /denied/);
  await assert.rejects(set(event(main, { url: PAGE }), next), /denied/);
  await assert.rejects(set(event(main), next, 'extra'), /invalid/);
  await assert.rejects(set(event(main), { ...next, theme: 'neon' }), /invalid/);
  assert.equal(main.webContents.sent.length, 0);
  assert.deepEqual(await set(event(main), next), next);
  assert.deepEqual(appearance.current(), next);
  assert.deepEqual(main.webContents.sent, [[CHANNELS.changed, next]]);
  assert.deepEqual(overlay.webContents.sent, [[CHANNELS.changed, next]]);
  assert.deepEqual(main.overlays.at(-1), { color: CHROME.light.color, symbolColor: CHROME.light.symbolColor });
  assert.equal(main.backgrounds.at(-1), CHROME.light.background);
  assert.deepEqual(await createAppearanceStore(directory).read(), next);
});

test('a failed save keeps the previous theme, tells nobody and reports a path-free error', async (t) => {
  const directory = await profile(t);
  const store = { read: async () => ({ theme: 'ember', accent: 'theme', matchArt: true }),
    write: async () => { throw new Error(`EACCES ${directory}`); } };
  const { appearance, main, event, set, errors } = install(t, directory, { store });
  await appearance.load();
  await assert.rejects(set(event(main), { theme: 'light', accent: 'theme', matchArt: true }), (error) => {
    assert.equal(error.message, 'Appearance could not be saved');
    return true;
  });
  assert.deepEqual(appearance.current(), { theme: 'ember', accent: 'theme', matchArt: true });
  assert.deepEqual(main.webContents.sent, []);
  assert.deepEqual(errors, ['Workbench appearance could not be saved']);
});

test('rapid changes are saved in order and the last one wins', async (t) => {
  const directory = await profile(t);
  const { appearance, main, event, set } = install(t, directory);
  await appearance.load();
  const choices = THEMES.map((theme, index) => ({ theme, accent: ACCENTS[index], matchArt: index % 2 === 0 }));
  await Promise.all(choices.map((choice) => set(event(main), choice)));
  assert.deepEqual(appearance.current(), choices.at(-1));
  assert.deepEqual(await createAppearanceStore(directory).read(), choices.at(-1));
  assert.deepEqual(main.webContents.sent.map(([, value]) => value.theme), THEMES);
});

test('native window colors follow the theme; other platforms leave the caption alone', async (t) => {
  const directory = await profile(t);
  const { appearance, main, event, set } = install(t, directory, { platform: 'linux', noOverlay: true });
  await appearance.load();
  assert.equal(appearance.backgroundColor(), CHROME.tweakloom.background);
  await set(event(main), { theme: 'midnight', accent: 'theme', matchArt: true });
  assert.deepEqual(main.overlays, []);
  assert.equal(main.backgrounds.at(-1), '#000000');
  assert.deepEqual(windowColors({ theme: 'nope' }), CHROME.tweakloom);
});

// ---- One palette everywhere: dashboard.css is the source; the shell copy, the native
// colors and every allow-list must match it, and each preset must stay WCAG AA.
function tokenBlocks(css) {
  const blocks = new Map();
  for (const match of css.matchAll(/(:root(?:\[[^\]]+\]|:is\([^)]*\))*)\s*\{([^}]*)\}/g)) {
    const declarations = blocks.get(match[1]) ?? {};
    for (const [, name, value] of match[2].matchAll(/(--tl-[\w-]+)\s*:\s*([^;]+);/g))
      declarations[name] = value.trim();
    blocks.set(match[1], declarations);
  }
  return blocks;
}

function palette(blocks, theme) {
  return { ...blocks.get(':root'), ...(blocks.get(`:root[data-tl-theme=${theme}]`) ?? {}) };
}

function luminance(hex) {
  const channel = (value) => {
    const c = value / 255;
    return c <= 0.03928 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4;
  };
  const [r, g, b] = [1, 3, 5].map((index) => channel(parseInt(hex.slice(index, index + 2), 16)));
  return 0.2126 * r + 0.7152 * g + 0.0722 * b;
}

function contrast(a, b) {
  const [high, low] = [luminance(a), luminance(b)].sort((x, y) => y - x);
  return (high + 0.05) / (low + 0.05);
}

test('the shell theme copy is identical to the page tokens', () => {
  const page = tokenBlocks(read('src/trainerctl/ui/dashboard.css'));
  const shell = tokenBlocks(read('apps/workbench/shell/theme.css'));
  for (const [selector, declarations] of shell) assert.deepEqual(declarations, page.get(selector), selector);
  for (const theme of THEMES.filter((name) => name !== 'tweakloom'))
    assert.ok(shell.has(`:root[data-tl-theme=${theme}]`), theme);
  for (const accent of ACCENTS.filter((name) => name !== 'theme'))
    assert.ok(shell.has(`:root[data-tl-accent=${accent}]`), accent);
});

test('native colors, allow-lists and the picker agree with the CSS themes', () => {
  const blocks = tokenBlocks(read('src/trainerctl/ui/dashboard.css'));
  for (const theme of THEMES) {
    const colors = palette(blocks, theme);
    assert.deepEqual(CHROME[theme], { background: colors['--tl-bg'], color: colors['--tl-bg-sunken'],
      symbolColor: colors['--tl-ink-2'] }, theme);
  }
  const list = (source, name) => JSON.parse(new RegExp(`${name}\\s*=\\s*Object\\.freeze\\((\\[[^\\]]*\\])\\)`)
    .exec(source)[1].replace(/'/g, '"'));
  const preload = read('apps/workbench/desktop/preload.cjs');
  const overlay = read('apps/workbench/desktop/overlay-preload.cjs');
  assert.deepEqual(list(preload, 'APPEARANCE_THEMES'), [...THEMES]);
  assert.deepEqual(list(preload, 'APPEARANCE_ACCENTS'), [...ACCENTS]);
  assert.deepEqual(list(overlay, 'THEMES'), [...THEMES]);
  assert.deepEqual(list(overlay, 'ACCENTS'), [...ACCENTS]);
  const picker = read('src/trainerctl/ui/appearance.js');
  assert.deepEqual([...picker.matchAll(/^ {2}\['([a-z]+)', '[^']+', '[^']+'\],$/gm)].map((match) => match[1]), [...THEMES]);
  assert.deepEqual(JSON.parse(/const ACCENTS = (\[.*\]);/.exec(picker)[1].replace(/'/g, '"')).map(([id]) => id),
    [...ACCENTS]);
  assert.doesNotMatch(picker, /innerHTML|outerHTML|insertAdjacentHTML/);
});

test('every theme keeps WCAG AA text and 3:1 controls and focus', () => {
  const blocks = tokenBlocks(read('src/trainerctl/ui/dashboard.css'));
  const failures = [];
  const check = (label, fg, bg, minimum) => {
    const ratio = contrast(fg, bg);
    if (ratio < minimum) failures.push(`${label}: ${ratio.toFixed(2)} < ${minimum}`);
  };
  for (const theme of THEMES) {
    const c = palette(blocks, theme);
    for (const surface of ['--tl-bg', '--tl-bg-sunken', '--tl-surface', '--tl-surface-2', '--tl-surface-3'])
      for (const ink of ['--tl-ink', '--tl-ink-2', '--tl-ink-3', '--tl-warp', '--tl-weft', '--tl-madder'])
        check(`${theme} ${ink} on ${surface}`, c[ink], c[surface], 4.5);
    check(`${theme} button text`, c['--tl-warp-ink'], c['--tl-warp'], 4.5);
    check(`${theme} button hover text`, c['--tl-warp-ink'], c['--tl-warp-hover'], 4.5);
    check(`${theme} warp on soft`, c['--tl-warp'], c['--tl-warp-soft'], 4.5);
    check(`${theme} weft on soft`, c['--tl-weft'], c['--tl-weft-soft'], 4.5);
    check(`${theme} madder on soft`, c['--tl-madder'], c['--tl-madder-soft'], 4.5);
    check(`${theme} input line`, c['--tl-line-input'], c['--tl-surface'], 3);
    check(`${theme} focus`, c['--tl-focus'], c['--tl-bg'], 3);
    check(`${theme} focus on raised`, c['--tl-focus'], c['--tl-surface-2'], 3);
    for (const accent of ACCENTS.filter((name) => name !== 'theme')) {
      const light = blocks.get(`:root[data-tl-theme=light][data-tl-accent=${accent}]`);
      const swatch = theme === 'light' ? light : blocks.get(`:root[data-tl-accent=${accent}]`);
      for (const surface of ['--tl-bg', '--tl-surface', '--tl-surface-2', '--tl-surface-3'])
        check(`${theme}+${accent} warp on ${surface}`, swatch['--tl-warp'], c[surface], 4.5);
      check(`${theme}+${accent} button text`, swatch['--tl-warp-ink'], swatch['--tl-warp'], 4.5);
      check(`${theme}+${accent} hover text`, swatch['--tl-warp-ink'], swatch['--tl-warp-hover'], 4.5);
      check(`${theme}+${accent} focus`, swatch['--tl-warp-hover'], c['--tl-bg'], 3);
    }
  }
  assert.deepEqual(failures, []);
});
