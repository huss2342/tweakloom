'use strict';

const fs = require('node:fs/promises');
const path = require('node:path');
const { constants } = require('node:fs');
const { randomUUID } = require('node:crypto');

// App-wide appearance (theme, accent, game-art tint). One small file in the
// Workbench profile beside window-chrome.json, not the shared library
// preferences: an older Workbench ignores it and a damaged, redirected or
// unknown file reads as the default theme. Pages never receive a path or a
// store; the preloads read the saved choice synchronously from memory, set
// data-tl-* attributes on <html> before first paint, and only an allowed page
// in the main window may change it. Colors live in src/trainerctl/ui/dashboard.css.
const CHANNELS = Object.freeze({
  read: 'tweakloom:appearance:read',
  set: 'tweakloom:appearance:set',
  changed: 'tweakloom:appearance:changed',
  artAccent: 'tweakloom:appearance:art-accent',
});
const STABLE_ID = /^[a-z0-9]+(?:-[a-z0-9]+)*$/;
const STATE_FILE = 'appearance.json';
const MAX_STATE_BYTES = 1024;
const THEMES = Object.freeze(['tweakloom', 'midnight', 'light', 'ember', 'arctic']);
const ACCENTS = Object.freeze(['theme', 'mint', 'ice', 'violet', 'rose']);
const DEFAULTS = Object.freeze({ theme: 'tweakloom', accent: 'theme', matchArt: true });
// Native window colors per theme, copied from dashboard.css: --tl-bg (first
// paint), --tl-bg-sunken (caption strip) and --tl-ink-2 (caption symbols).
const CHROME = Object.freeze({
  tweakloom: Object.freeze({ background: '#0e1413', color: '#0a0f0e', symbolColor: '#aebdb8' }),
  midnight: Object.freeze({ background: '#000000', color: '#000000', symbolColor: '#b0bbb7' }),
  light: Object.freeze({ background: '#eef2f0', color: '#e2e8e5', symbolColor: '#3b4a45' }),
  ember: Object.freeze({ background: '#15110f', color: '#0f0c0a', symbolColor: '#c4b5aa' }),
  arctic: Object.freeze({ background: '#0d131b', color: '#090e14', symbolColor: '#aebccc' }),
});

function plainObject(value) {
  return !!value && typeof value === 'object' && !Array.isArray(value) &&
    Object.getPrototypeOf(value) === Object.prototype;
}

/** The exact page-facing choice, or null. */
function validateChoice(value) {
  if (!plainObject(value) || Object.keys(value).sort().join(',') !== 'accent,matchArt,theme') return null;
  if (!THEMES.includes(value.theme) || !ACCENTS.includes(value.accent) || typeof value.matchArt !== 'boolean')
    return null;
  return Object.freeze({ theme: value.theme, accent: value.accent, matchArt: value.matchArt });
}

/** The stored document (schema 1), or null. */
function validateStored(value) {
  if (!plainObject(value) || Object.keys(value).sort().join(',') !== 'accent,matchArt,schema,theme' ||
      value.schema !== 1) return null;
  const { schema: _schema, ...choice } = value;
  return validateChoice(choice);
}

function windowColors(choice) {
  return CHROME[validateChoice(choice)?.theme || DEFAULTS.theme];
}

async function ensureDirectory(directory) {
  const info = await fs.lstat(directory);
  if (!info.isDirectory() || info.isSymbolicLink() || path.relative(directory, await fs.realpath(directory)) !== '')
    throw new Error('Appearance directory is unsafe');
}

async function regularFile(filename) {
  try {
    const info = await fs.lstat(filename);
    if (!info.isFile() || info.isSymbolicLink() || info.nlink !== 1) return 'unsafe';
    return info;
  } catch (error) {
    if (error.code === 'ENOENT') return null;
    throw error;
  }
}

function createAppearanceStore(directory) {
  const absolute = path.resolve(directory);
  const filename = path.join(absolute, STATE_FILE);
  let queue = Promise.resolve();
  const serialize = (operation) => {
    const next = queue.then(operation);
    queue = next.catch(() => {});
    return next;
  };
  const read = async () => {
    try {
      await ensureDirectory(absolute);
      const info = await regularFile(filename);
      if (!info || info === 'unsafe' || info.size === 0 || info.size > MAX_STATE_BYTES) return DEFAULTS;
      const handle = await fs.open(filename, constants.O_RDONLY | (constants.O_NOFOLLOW || 0));
      let bytes;
      try { bytes = await handle.readFile(); } finally { await handle.close(); }
      if (bytes.length === 0 || bytes.length > MAX_STATE_BYTES) return DEFAULTS;
      return validateStored(JSON.parse(bytes.toString('utf8'))) || DEFAULTS;
    } catch {
      return DEFAULTS;
    }
  };
  const write = async (value) => {
    const choice = validateChoice(value);
    if (!choice) throw new TypeError('Appearance is invalid');
    await ensureDirectory(absolute);
    if (await regularFile(filename) === 'unsafe') throw new Error('Appearance file is unsafe');
    const temporary = path.join(absolute, `.appearance-${randomUUID()}.tmp`);
    let handle;
    try {
      handle = await fs.open(temporary, 'wx', 0o600);
      await handle.writeFile(`${JSON.stringify({ schema: 1, ...choice })}\n`, 'utf8');
      await handle.sync();
      await handle.close();
      handle = null;
      await ensureDirectory(absolute);
      if (await regularFile(filename) === 'unsafe') throw new Error('Appearance file changed unsafely');
      await fs.rename(temporary, filename);
    } finally {
      await handle?.close().catch(() => {});
      await fs.unlink(temporary).catch(() => {});
    }
    return choice;
  };
  return Object.freeze({
    file: filename,
    read: () => serialize(read),
    write: (value) => serialize(() => write(value)),
  });
}

/**
 * Guarded IPC. Reads come from memory (sync, for the preloads' first paint) and
 * are allowed for the main window's main frame on a page the main process
 * loaded, and for the overlay window's main frame. Only the main window may
 * change the choice; every live window then receives the new snapshot.
 * With "Match game art" on and the theme's own accent, a main-window page may
 * ask for one title's art accent by stable ID (art-accent.cjs); it gets colors or null.
 */
function installAppearance({ ipcMain, store, getMainWindow, getOverlayWindow = () => null, isAllowedPage,
  artAccent = null, platform = process.platform, onError = (message) => console.error(message) }) {
  let choice = DEFAULTS;
  let loaded = false;
  const live = (window) => !!window && !window.isDestroyed?.() && !!window.webContents &&
    !window.webContents.isDestroyed?.();
  const pageAllowed = (url) => {
    try { return typeof url === 'string' && isAllowedPage(url) === true; } catch { return false; }
  };
  const mainFrameOf = (event, window) => live(window) && !!event && event.sender === window.webContents &&
    !!event.senderFrame && event.senderFrame === window.webContents.mainFrame;
  const fromMain = (event) => mainFrameOf(event, getMainWindow()) && pageAllowed(event.senderFrame.url);
  const fromOverlay = (event) => mainFrameOf(event, getOverlayWindow());
  const paintChrome = () => {
    const window = getMainWindow();
    if (platform !== 'win32' || !live(window) || typeof window.setTitleBarOverlay !== 'function') return;
    const { color, symbolColor } = windowColors(choice);
    try { window.setTitleBarOverlay({ color, symbolColor }); } catch { /* caption keeps its colors */ }
  };
  const publish = () => {
    for (const window of [getMainWindow(), getOverlayWindow()]) {
      if (live(window)) window.webContents.send(CHANNELS.changed, choice);
    }
    const main = getMainWindow();
    if (live(main) && typeof main.setBackgroundColor === 'function') main.setBackgroundColor(windowColors(choice).background);
    paintChrome();
  };

  ipcMain.on(CHANNELS.read, (event, ...args) => {
    event.returnValue = !args.length && loaded && (fromMain(event) || fromOverlay(event)) ? choice : null;
  });
  let writes = Promise.resolve();
  ipcMain.handle(CHANNELS.set, async (event, value, ...args) => {
    const next = args.length ? null : validateChoice(value);
    if (!next) throw new Error('Appearance request is invalid');
    if (!fromMain(event)) throw new Error('Appearance request denied');
    const operation = writes.then(async () => {
      try {
        await store.write(next);
      } catch {
        onError('Workbench appearance could not be saved');
        throw new Error('Appearance could not be saved');
      }
      choice = next;
      publish();
      return choice;
    });
    writes = operation.catch(() => {});
    return operation;
  });
  ipcMain.handle(CHANNELS.artAccent, async (event, id, ...args) => {
    if (args.length || typeof id !== 'string' || id.length > 100 || !STABLE_ID.test(id))
      throw new Error('Art accent request is invalid');
    if (!fromMain(event)) throw new Error('Art accent request denied');
    if (!artAccent || !choice.matchArt || choice.accent !== 'theme') return null;
    try { return await artAccent.accentFor(id); } catch { return null; }
  });

  return Object.freeze({
    /** Read the saved choice once at startup, before any window loads a page. */
    load: async () => {
      try { choice = (await store.read()) || DEFAULTS; } catch { choice = DEFAULTS; }
      loaded = true;
      return choice;
    },
    current: () => choice,
    windowColors: () => windowColors(choice),
    backgroundColor: () => windowColors(choice).background,
    /** Apply native colors to a window created after load(). */
    paintChrome,
  });
}

module.exports = Object.freeze({ installAppearance, createAppearanceStore, validateChoice, validateStored,
  windowColors, CHANNELS, STATE_FILE, THEMES, ACCENTS, DEFAULTS, CHROME });
