'use strict';

const fs = require('node:fs/promises');
const path = require('node:path');
const { constants } = require('node:fs');
const { randomUUID } = require('node:crypto');

// The user's own alt names for games ("gta" for a title), searched by the library page beside
// the built-in short names. One small file in the Workbench profile; Sync Library treats it as
// a protected user file. Pages never receive a path: an allowed page in the main window reads
// every game's names and replaces one game's list at a time. A damaged file reads as no names
// and is kept beside the new one on the next save; a redirected or linked file is never
// written.
const CHANNELS = Object.freeze({
  read: 'tweakloom:aliases:read',
  set: 'tweakloom:aliases:set',
});
const STATE_FILE = 'game-aliases.json';
const SCHEMA = 1;
const STABLE_ID = /^[a-z0-9]+(?:-[a-z0-9]+)*$/;
const MAX_ID = 100;
const MAX_GAMES = 2000;
const MAX_NAMES = 12;
const MAX_NAME = 40;
const MAX_STATE_BYTES = 512 * 1024;

function plainObject(value) {
  return !!value && typeof value === 'object' && !Array.isArray(value) &&
    Object.getPrototypeOf(value) === Object.prototype;
}

const validId = (id) => typeof id === 'string' && id.length <= MAX_ID && STABLE_ID.test(id);

/** One alt name as it will be shown, or null: 1-40 characters with a letter or digit. */
function cleanName(value) {
  if (typeof value !== 'string' || value.length > MAX_NAME * 4) return null;
  const name = value.normalize('NFC').replace(/\s+/gu, ' ').trim();
  if (!name || name.length > MAX_NAME || /[\p{Cc}\p{Cf}\p{Co}\p{Cn}]/u.test(name) || !/[\p{L}\p{N}]/u.test(name))
    return null;
  return name;
}

// Two names are the same when they fold to the same letters and digits ("GTA V" = "gta-v").
const nameKey = (name) => name.normalize('NFKD').replace(/\p{M}+/gu, '').toLowerCase().replace(/[^\p{L}\p{N}]+/gu, '');

/** A game's list, cleaned and without repeats, or null when anything in it is invalid. */
function validateNames(value) {
  if (!Array.isArray(value) || value.length > MAX_NAMES) return null;
  const names = [];
  const seen = new Set();
  for (const item of value) {
    const name = cleanName(item);
    if (!name) return null;
    const key = nameKey(name);
    if (!key || seen.has(key)) continue;
    seen.add(key);
    names.push(name);
  }
  return Object.freeze(names);
}

/** The stored document (schema 1) as a sorted, frozen { id: names } snapshot, or null. */
function validateStored(value) {
  if (!plainObject(value) || Object.keys(value).sort().join(',') !== 'aliases,schema' || value.schema !== SCHEMA ||
      !plainObject(value.aliases)) return null;
  const ids = Object.keys(value.aliases);
  if (ids.length > MAX_GAMES) return null;
  const snapshot = {};
  for (const id of ids.sort()) {
    const names = validId(id) ? validateNames(value.aliases[id]) : null;
    if (!names || !names.length || names.length !== value.aliases[id].length) return null;
    snapshot[id] = names;
  }
  return Object.freeze(snapshot);
}

const EMPTY = Object.freeze({});

async function ensureDirectory(directory) {
  const info = await fs.lstat(directory);
  if (!info.isDirectory() || info.isSymbolicLink() || path.relative(directory, await fs.realpath(directory)) !== '')
    throw new Error('Alt names directory is unsafe');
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

function createAliasStore(directory) {
  const absolute = path.resolve(directory);
  const filename = path.join(absolute, STATE_FILE);
  let damaged = false;
  let queue = Promise.resolve();
  const serialize = (operation) => {
    const next = queue.then(operation);
    queue = next.catch(() => {});
    return next;
  };
  const read = async () => {
    damaged = false;
    try {
      await ensureDirectory(absolute);
      const info = await regularFile(filename);
      if (!info) return EMPTY;
      if (info === 'unsafe') return EMPTY;
      if (info.size === 0 || info.size > MAX_STATE_BYTES) { damaged = true; return EMPTY; }
      const handle = await fs.open(filename, constants.O_RDONLY | (constants.O_NOFOLLOW || 0));
      let bytes;
      try { bytes = await handle.readFile(); } finally { await handle.close(); }
      const stored = bytes.length > 0 && bytes.length <= MAX_STATE_BYTES
        ? validateStored(JSON.parse(bytes.toString('utf8'))) : null;
      if (!stored) damaged = true;
      return stored || EMPTY;
    } catch {
      damaged = true;
      return EMPTY;
    }
  };
  const write = async (snapshot) => {
    const document = validateStored({ schema: SCHEMA, aliases: snapshot });
    if (!document) throw new TypeError('Alt names are invalid');
    await ensureDirectory(absolute);
    if (await regularFile(filename) === 'unsafe') throw new Error('Alt names file is unsafe');
    const temporary = path.join(absolute, `.game-aliases-${randomUUID()}.tmp`);
    let handle;
    try {
      handle = await fs.open(temporary, 'wx', 0o600);
      await handle.writeFile(`${JSON.stringify({ schema: SCHEMA, aliases: document }, null, 1)}\n`, 'utf8');
      await handle.sync();
      await handle.close();
      handle = null;
      await ensureDirectory(absolute);
      if (await regularFile(filename) === 'unsafe') throw new Error('Alt names file changed unsafely');
      // A file that could not be read is kept, never silently replaced.
      if (damaged && await regularFile(filename)) {
        await fs.rename(filename, path.join(absolute, `game-aliases.damaged-${Date.now()}.json`));
      }
      await fs.rename(temporary, filename);
      damaged = false;
    } finally {
      await handle?.close().catch(() => {});
      await fs.unlink(temporary).catch(() => {});
    }
    return document;
  };
  return Object.freeze({
    file: filename,
    read: () => serialize(read),
    write: (snapshot) => serialize(() => write(snapshot)),
  });
}

/**
 * Guarded IPC for the main window's main frame on a page the main process loaded. `set`
 * replaces one game's names (an empty list removes them) and answers with every game's names.
 */
function installGameAliases({ ipcMain, store, getMainWindow, isAllowedPage,
  onError = (message) => console.error(message) }) {
  let names = EMPTY;
  const loaded = store.read().then((value) => { names = value || EMPTY; }, () => { names = EMPTY; });
  const live = (window) => !!window && !window.isDestroyed?.() && !!window.webContents &&
    !window.webContents.isDestroyed?.();
  const pageAllowed = (url) => {
    try { return typeof url === 'string' && isAllowedPage(url) === true; } catch { return false; }
  };
  const fromMain = (event) => {
    const window = getMainWindow();
    return live(window) && !!event && event.sender === window.webContents && !!event.senderFrame &&
      event.senderFrame === window.webContents.mainFrame && pageAllowed(event.senderFrame.url);
  };

  ipcMain.handle(CHANNELS.read, async (event, ...args) => {
    if (args.length) throw new Error('Alt names request is invalid');
    if (!fromMain(event)) throw new Error('Alt names request denied');
    await loaded;
    return names;
  });
  let writes = Promise.resolve();
  ipcMain.handle(CHANNELS.set, async (event, id, list, ...args) => {
    const next = !args.length && validId(id) ? validateNames(list) : null;
    if (!next) throw new Error('Alt names request is invalid');
    if (!fromMain(event)) throw new Error('Alt names request denied');
    const operation = writes.then(async () => {
      await loaded;
      const snapshot = { ...names };
      if (next.length) snapshot[id] = next;
      else delete snapshot[id];
      if (Object.keys(snapshot).length > MAX_GAMES) throw new Error('Too many games have alt names');
      try {
        names = await store.write(snapshot);
      } catch {
        onError('Workbench alt names could not be saved');
        throw new Error('Alt names could not be saved');
      }
      return names;
    });
    writes = operation.catch(() => {});
    return operation;
  });
  return Object.freeze({ current: () => names, loaded: () => loaded });
}

module.exports = Object.freeze({ installGameAliases, createAliasStore, validateNames, validateStored, cleanName,
  CHANNELS, STATE_FILE, SCHEMA, MAX_GAMES, MAX_NAMES, MAX_NAME });
