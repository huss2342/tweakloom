'use strict';

const fs = require('node:fs/promises');
const { constants } = require('node:fs');
const path = require('node:path');
const { createHash, randomUUID } = require('node:crypto');
const { spawn: spawnProgram } = require('node:child_process');

const GAME_ID = /^linux-game-[a-f0-9]{32}$/;
const MOD_ID = /^mod-[a-f0-9]{32}$/;
const SHA = /^[a-f0-9]{64}$/;
const MAX_FILE_BYTES = 512 * 1024 * 1024;
const MAX_GAME_NAME = 100;
const MAX_GAMES = 512;
const MAX_MODS = 512;
const MAX_LIST_ENTRIES = 8192;
const ELF_LENGTH = 64;
const ELF_IDENT = Buffer.from([0x7f, 0x45, 0x4c, 0x46, 2, 1, 1]);

class LinuxStoreError extends Error {
  constructor(code) {
    super(code);
    this.code = code;
  }
}

function reject(code) { throw new LinuxStoreError(code); }
function identity(prefix) { return `${prefix}-${randomUUID().replaceAll('-', '')}`; }
function validId(value, pattern) { return typeof value === 'string' && pattern.test(value); }
function displayText(value, maxBytes) {
  return typeof value === 'string' && value.trim() && Buffer.byteLength(value) <= maxBytes &&
    !/[\p{C}\p{Zl}\p{Zp}]/u.test(value);
}
function fileName(value) {
  return displayText(value, 240) && !/[\\/]/.test(value) && value !== '.' && value !== '..';
}
function gameName(value) {
  return typeof value === 'string' && value.length <= MAX_GAME_NAME && displayText(value, MAX_GAME_NAME * 4);
}
function sameFile(before, after) {
  return before.dev === after.dev && before.ino === after.ino && before.size === after.size &&
    before.mtimeMs === after.mtimeMs && before.ctimeMs === after.ctimeMs;
}

async function ordinaryDirectory(folder, create = false) {
  let info;
  try { info = await fs.lstat(folder); }
  catch (error) {
    if (!create || error.code !== 'ENOENT') throw error;
    await ordinaryDirectory(path.dirname(folder));
    try { await fs.mkdir(folder, { mode: 0o700 }); }
    catch (mkdirError) { if (mkdirError.code !== 'EEXIST') throw mkdirError; }
    info = await fs.lstat(folder);
  }
  if (!info.isDirectory() || info.isSymbolicLink() || await fs.realpath(folder) !== folder) reject('UNSAFE_PATH');
  return folder;
}

async function ordinaryFile(file) {
  await ordinaryDirectory(path.dirname(file));
  const info = await fs.lstat(file);
  if (!info.isFile() || info.nlink !== 1) reject('UNSAFE_PATH');
  const handle = await fs.open(file, constants.O_RDONLY | (constants.O_NOFOLLOW || 0) | (constants.O_NONBLOCK || 0));
  try {
    const current = await handle.stat();
    if (!current.isFile() || current.nlink !== 1 || !sameFile(info, current)) reject('UNSAFE_PATH');
    return { handle, info: current };
  } catch (error) {
    await handle.close();
    throw error;
  }
}

async function metadata(file) {
  const { handle, info } = await ordinaryFile(file);
  try {
    if (info.size > 4096) reject('UNSAFE_PATH');
    const data = Buffer.alloc(info.size + 1);
    const { bytesRead } = await handle.read(data, 0, data.length, 0);
    if (bytesRead !== info.size || !sameFile(info, await handle.stat())) reject('UNSAFE_PATH');
    return JSON.parse(data.subarray(0, bytesRead).toString('utf8'));
  } finally { await handle.close(); }
}

function writeMetadata(file, value) {
  return fs.writeFile(file, `${JSON.stringify(value)}\n`, { flag: 'wx', mode: 0o600 });
}

async function recognizedFolders(parent, pattern) {
  const directory = await fs.opendir(parent);
  const found = [];
  let scanned = 0;
  for await (const entry of directory) {
    if (++scanned > MAX_LIST_ENTRIES) reject('STORE_LIMIT');
    if (entry.isDirectory() && pattern.test(entry.name)) found.push(entry.name);
  }
  return found;
}

async function isNativeProgram(handle, size) {
  if (size < ELF_LENGTH) return false;
  const header = Buffer.alloc(ELF_LENGTH);
  const { bytesRead } = await handle.read(header, 0, header.length, 0);
  if (bytesRead !== header.length || !header.subarray(0, ELF_IDENT.length).equals(ELF_IDENT) ||
      header.readUInt16LE(18) !== 62 || header.readUInt32LE(20) !== 1 || header.readUInt16LE(52) !== ELF_LENGTH) return false;
  const kind = header.readUInt16LE(16);
  const entry = header.readBigUInt64LE(24);
  const first = header.readBigUInt64LE(32);
  const count = header.readUInt16LE(56);
  if ((kind !== 2 && kind !== 3) || entry === 0n || first < 64n || header.readUInt16LE(54) !== 56 ||
      count === 0 || count > 1024 || first + BigInt(count * 56) > BigInt(size)) return false;
  const segments = Buffer.alloc(count * 56);
  if ((await handle.read(segments, 0, segments.length, Number(first))).bytesRead !== segments.length) return false;
  for (let offset = 0; offset < segments.length; offset += 56) {
    const type = segments.readUInt32LE(offset);
    const flags = segments.readUInt32LE(offset + 4);
    const address = segments.readBigUInt64LE(offset + 16);
    const length = segments.readBigUInt64LE(offset + 40);
    if (type === 1 && (flags & 1) && entry >= address && entry - address < length) return true;
  }
  return false;
}

async function copyChecked(source, destination, mode = 0o600) {
  const { handle, info } = await ordinaryFile(source);
  try {
    if (info.size === 0) reject('EMPTY_FILE');
    if (info.size > MAX_FILE_BYTES) reject('FILE_TOO_LARGE');
    const native = await isNativeProgram(handle, info.size);
    const output = await fs.open(destination, 'wx', mode);
    try {
      const buffer = Buffer.allocUnsafe(1024 * 1024);
      const hash = createHash('sha256');
      let copied = 0;
      while (copied < info.size) {
        const { bytesRead } = await handle.read(buffer, 0, Math.min(info.size - copied, buffer.length), copied);
        if (!bytesRead) reject('MOD_CHANGED');
        hash.update(buffer.subarray(0, bytesRead));
        let written = 0;
        while (written < bytesRead) {
          const { bytesWritten } = await output.write(buffer, written, bytesRead - written);
          if (!bytesWritten) reject('STORE_FAILED');
          written += bytesWritten;
        }
        copied += bytesRead;
      }
      if (!sameFile(info, await handle.stat())) reject('MOD_CHANGED');
      await output.sync();
      return { sha256: hash.digest('hex'), native };
    } finally { await output.close(); }
  } finally { await handle.close(); }
}

function childEnvironment() {
  const env = { PATH: '/usr/local/bin:/usr/bin:/bin' };
  for (const key of ['HOME', 'USER', 'LANG', 'LC_ALL', 'DISPLAY', 'WAYLAND_DISPLAY', 'XDG_RUNTIME_DIR',
    'XDG_SESSION_TYPE', 'DBUS_SESSION_BUS_ADDRESS', 'XAUTHORITY']) {
    if (process.env[key] !== undefined) env[key] = process.env[key];
  }
  return env;
}

function runNative(file, folder) {
  return new Promise((resolve, rejectLaunch) => {
    const child = spawnProgram('/proc/self/fd/3', [], {
      cwd: folder,
      env: childEnvironment(),
      detached: true,
      stdio: ['ignore', 'ignore', 'ignore', file.fd],
    });
    child.once('error', rejectLaunch);
    child.once('spawn', () => { child.unref(); resolve(); });
  });
}

function createLinuxStore(root, { runProgram = runNative } = {}) {
  const trainers = path.join(root, 'Trainers');
  const summary = ({ id, name, native }) => ({ id, name, launchable: native });

  async function readGame(gameId) {
    if (!validId(gameId, GAME_ID)) reject('BAD_REQUEST');
    const folder = path.join(trainers, gameId);
    try {
      const { id, name } = (await metadata(path.join(folder, 'game.json'))) || {};
      if (id !== gameId || !gameName(name)) reject('GAME_NOT_FOUND');
      return { id, name, folder };
    } catch (error) {
      if (error.code === 'ENOENT' || error instanceof SyntaxError) reject('GAME_NOT_FOUND');
      throw error;
    }
  }

  async function readMod(game, modId) {
    if (!validId(modId, MOD_ID)) reject('BAD_REQUEST');
    const folder = path.join(game.folder, modId);
    try {
      const { id, name, sha256, native } = (await metadata(path.join(folder, 'mod.json'))) || {};
      if (id !== modId || !fileName(name) || !validId(sha256, SHA) || typeof native !== 'boolean') reject('MOD_NOT_FOUND');
      return { id, name, sha256, native, folder, file: path.join(folder, 'files', name) };
    } catch (error) {
      if (error.code === 'ENOENT' || error instanceof SyntaxError) reject('MOD_NOT_FOUND');
      throw error;
    }
  }

  async function readGames() {
    try { await ordinaryDirectory(trainers); }
    catch (error) { if (error.code === 'ENOENT') return []; throw error; }
    const ids = await recognizedFolders(trainers, GAME_ID);
    if (ids.length > MAX_GAMES) reject('STORE_LIMIT');
    const games = [];
    for (const id of ids) {
      try { games.push(await readGame(id)); }
      catch (error) { if (!['GAME_NOT_FOUND', 'UNSAFE_PATH'].includes(error.code)) throw error; }
    }
    return games.sort((a, b) => a.name.localeCompare(b.name) || a.id.localeCompare(b.id));
  }

  async function readMods(game) {
    const ids = await recognizedFolders(game.folder, MOD_ID);
    if (ids.length > MAX_MODS) reject('STORE_LIMIT');
    const mods = [];
    for (const id of ids) {
      try { mods.push(await readMod(game, id)); }
      catch (error) { if (!['MOD_NOT_FOUND', 'UNSAFE_PATH'].includes(error.code)) throw error; }
    }
    return mods.sort((a, b) => a.name.localeCompare(b.name) || a.id.localeCompare(b.id));
  }

  async function list() {
    const games = [];
    for (const game of await readGames()) {
      games.push({ id: game.id, name: game.name, mods: (await readMods(game)).map(summary) });
    }
    return { ok: true, games };
  }

  async function addGame(value) {
    const name = typeof value === 'string' ? value.trim().normalize('NFC') : '';
    if (!gameName(name)) reject('INVALID_NAME');
    const games = await readGames();
    if (games.some(game => game.name.toLowerCase() === name.toLowerCase())) reject('GAME_NAME_TAKEN');
    if (games.length >= MAX_GAMES) reject('STORE_LIMIT');
    const id = identity('linux-game');
    await ordinaryDirectory(trainers, true);
    const folder = path.join(trainers, id);
    await fs.mkdir(folder, { mode: 0o700 });
    try { await writeMetadata(path.join(folder, 'game.json'), { id, name }); }
    catch (error) { await fs.rmdir(folder).catch(() => {}); throw error; }
    return { ok: true, id };
  }

  async function importMod(gameId, source) {
    const game = await readGame(gameId);
    if (typeof source !== 'string' || !path.isAbsolute(source) || /[\0\r\n]/.test(source) ||
        source.length > 4096 || path.normalize(source) !== source) reject('UNSAFE_PATH');
    const name = path.basename(source);
    if (!fileName(name)) reject('UNSAFE_PATH');
    const installed = await readMods(game);
    if (installed.length >= MAX_MODS) reject('STORE_LIMIT');
    const id = identity('mod');
    const destination = path.join(game.folder, id);
    const temporary = await fs.mkdtemp(path.join(game.folder, '.import-'));
    const content = path.join(temporary, 'files');
    const file = path.join(content, name);
    try {
      await fs.mkdir(content, { mode: 0o700 });
      const { sha256, native } = await copyChecked(source, file);
      if (installed.some(mod => mod.name === name && mod.sha256 === sha256)) return { ok: true };
      await writeMetadata(path.join(temporary, 'mod.json'), { id, name, sha256, native });
      await fs.rename(temporary, destination);
      return { ok: true };
    } finally {
      await fs.unlink(file).catch(() => {});
      await fs.unlink(path.join(temporary, 'mod.json')).catch(() => {});
      await fs.rmdir(content).catch(() => {});
      await fs.rmdir(temporary).catch(() => {});
    }
  }

  async function launchMod(gameId, modId, confirm) {
    const game = await readGame(gameId);
    const mod = await readMod(game, modId);
    if (!mod.native) reject('MOD_NOT_LAUNCHABLE');
    if (!await confirm(mod.name, mod.sha256)) return { ok: true, canceled: true };
    await ordinaryDirectory(mod.folder);
    const temporary = await fs.mkdtemp(path.join(mod.folder, '.run-'));
    const binary = path.join(temporary, 'program');
    try {
      const { sha256, native } = await copyChecked(mod.file, binary, 0o500);
      if (!native || sha256 !== mod.sha256) reject('MOD_CHANGED');
      const { handle } = await ordinaryFile(binary);
      try {
        // The open descriptor keeps these verified bytes available after unlinking.
        // The child never resolves a mutable mod filename or invokes a shell.
        await fs.unlink(binary);
        try { await runProgram(handle, path.dirname(mod.file)); }
        catch { reject('LAUNCH_FAILED'); }
      } finally { await handle.close(); }
      return { ok: true };
    } finally {
      await fs.unlink(binary).catch(() => {});
      await fs.rmdir(temporary).catch(() => {});
    }
  }

  async function gameFolder(gameId) { return (await readGame(gameId)).folder; }
  return Object.freeze({ list, addGame, importMod, launchMod, gameFolder });
}

module.exports = Object.freeze({ createLinuxStore, LinuxStoreError });
