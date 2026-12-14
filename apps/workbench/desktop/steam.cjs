'use strict';

// Read fixed Steam metadata and immediate steamapps entries only. Never inspect
// game contents, Steam user profiles, executables or account/ownership records.
const fs = require('node:fs');
const path = require('node:path');
const { execFile } = require('node:child_process');
const { promisify } = require('node:util');

const MAX_FILE_BYTES = 1024 * 1024;
const MAX_TOTAL_BYTES = 32 * MAX_FILE_BYTES;
const MAX_ENTRIES = 20000;
const MAX_MANIFESTS = 4096;
const MANIFEST = /^appmanifest_([0-9]{1,10})\.acf$/i;
const run = promisify(execFile);

async function defaultSteamRoots() {
  if (process.platform !== 'win32') return { roots: [], fallback: null };
  const executable = path.join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'reg.exe');
  const queries = [];
  for (const hive of ['HKCU', 'HKLM']) {
    for (const view of ['32', '64']) {
      for (const name of ['InstallPath', 'SteamPath']) {
        queries.push(run(executable, ['query', `${hive}\\Software\\Valve\\Steam`, '/v', name, `/reg:${view}`],
          { windowsHide: true, timeout: 1500, maxBuffer: 64 * 1024, encoding: 'utf8' })
          .then(({ stdout }) => {
            const line = stdout.split(/\r?\n/).find(value =>
              new RegExp(`^\\s*${name}\\s+REG_SZ\\s+`, 'i').test(value));
            return line?.replace(new RegExp(`^\\s*${name}\\s+REG_SZ\\s+`, 'i'), '').trim();
          }, () => undefined));
      }
    }
  }
  const roots = (await Promise.all(queries)).filter(Boolean);
  const fallback = path.join(process.env['ProgramFiles(x86)'] || 'C:\\Program Files (x86)', 'Steam');
  return { roots, fallback };
}

async function plainPath(value, directory) {
  if (typeof value !== 'string' || !path.isAbsolute(value) || value.length > 4096 ||
      /[\x00-\x1f]/.test(value) || value.split(/[\\/]/).includes('..') ||
      (process.platform === 'win32' && !/^[A-Za-z]:[\\/]/.test(value))) return false;
  const absolute = path.resolve(value);
  const parts = [];
  for (let current = absolute; ; current = path.dirname(current)) {
    parts.push(current);
    if (path.dirname(current) === current) break;
  }
  try {
    for (const part of parts.reverse()) {
      const info = await fs.promises.lstat(part);
      if (info.isSymbolicLink() || (part !== absolute && !info.isDirectory())) return false;
      if (part === absolute && !(directory ? info.isDirectory() : info.isFile() && info.nlink === 1))
        return false;
    }
    return path.relative(absolute, await fs.promises.realpath(absolute)) === '';
  } catch { return false; }
}

function parseKeyValues(source) {
  if (source.includes('\0')) throw new Error('Invalid metadata');
  const stack = [Object.create(null)];
  let key = null;
  let index = 0;
  let count = 0;
  while (index < source.length) {
    if (/\s/.test(source[index])) { index++; continue; }
    if (source.startsWith('//', index)) {
      const end = source.indexOf('\n', index);
      index = end < 0 ? source.length : end + 1;
      continue;
    }
    if (++count > 100000) throw new Error('Metadata token limit');
    const char = source[index++];
    if (char === '{') {
      if (key === null || stack.length >= 32) throw new Error('Invalid metadata nesting');
      const child = Object.create(null);
      stack.at(-1)[key] = child;
      stack.push(child);
      key = null;
    } else if (char === '}') {
      if (key !== null || stack.length === 1) throw new Error('Invalid metadata brace');
      stack.pop();
    } else {
      let value = '';
      if (char === '"') {
        let closed = false;
        while (index < source.length) {
          const next = source[index++];
          if (next === '"') { closed = true; break; }
          if (next === '\\' && index < source.length) {
            const escapes = { '\\': '\\', '"': '"', n: '\n', r: '\r', t: '\t' };
            if (Object.hasOwn(escapes, source[index])) {
              value += escapes[source[index++]];
              continue;
            }
          }
          value += next;
        }
        if (!closed) throw new Error('Unclosed metadata string');
      } else {
        value = char;
        while (index < source.length && !/[\s{}"]/.test(source[index])) value += source[index++];
      }
      if (key === null) {
        key = value.toLowerCase();
        if (Object.hasOwn(stack.at(-1), key)) throw new Error('Duplicate metadata key');
      } else {
        stack.at(-1)[key] = value;
        key = null;
      }
    }
  }
  if (stack.length !== 1 || key !== null) throw new Error('Incomplete metadata');
  return stack[0];
}

function installComponent(value) {
  return typeof value === 'string' && value.length > 0 && value.length <= 255 &&
    !['.', '..'].includes(value) && !/[ .]$/.test(value) && !/[\\/:<>"|?*\x00-\x1f]/.test(value) &&
    !/^(?:CON|PRN|AUX|NUL|COM[0-9]|LPT[0-9])(?:\.|$)/i.test(value);
}

async function discoverInstalledGames({ steamRoots } = {}) {
  const { roots, fallback } = steamRoots === undefined ? await defaultSteamRoots() : { roots: steamRoots };
  const libraries = new Map();
  const games = new Map();
  let bytesLeft = MAX_TOTAL_BYTES;
  let entriesLeft = MAX_ENTRIES;
  let manifestsLeft = MAX_MANIFESTS;
  let complete = true;
  let scanned = 0;
  const deadline = Date.now() + 10000;
  const available = () => {
    if (bytesLeft > 0 && entriesLeft > 0 && manifestsLeft > 0 && Date.now() < deadline) return true;
    complete = false;
    return false;
  };
  const metadata = async (filename, optional = false) => {
    let handle;
    try {
      if (!available()) return {};
      if (!await plainPath(filename, false)) {
        if (!optional || await fs.promises.lstat(filename).then(() => true, () => false)) complete = false;
        return {};
      }
      handle = await fs.promises.open(filename, fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW || 0));
      const info = await handle.stat();
      const limit = Math.min(MAX_FILE_BYTES, bytesLeft);
      if (!info.isFile() || info.nlink !== 1 || info.size > limit) throw new Error('Metadata size limit');
      const buffer = Buffer.alloc(limit + 1);
      let offset = 0;
      while (offset < buffer.length) {
        const { bytesRead } = await handle.read(buffer, offset, buffer.length - offset, offset);
        if (!bytesRead) break;
        offset += bytesRead;
      }
      bytesLeft -= offset;
      if (offset > limit) throw new Error('Metadata grew beyond limit');
      return parseKeyValues(new TextDecoder('utf-8', { fatal: true }).decode(buffer.subarray(0, offset)));
    } catch {
      complete = false;
      return {};
    } finally { await handle?.close(); }
  };
  const add = async (root, required = true) => {
    if (typeof root !== 'string') { complete = false; return; }
    const key = process.platform === 'win32' ? root.toLowerCase() : root;
    const previous = libraries.get(key);
    if (previous) {
      previous.required ||= required;
      return;
    }
    if (libraries.size >= 64) { complete = false; return; }
    if (await plainPath(root, true)) libraries.set(key, { root: path.resolve(root), required });
    else if (required) complete = false;
  };
  if (!Array.isArray(roots)) throw new Error('Steam roots must be an array');
  if (roots.length > 32) complete = false;
  for (const root of roots.slice(0, 32)) await add(root);
  if (fallback) await add(fallback, false);
  // Only direct references from initial roots; never crawl VDF links recursively.
  for (const { root } of [...libraries.values()]) {
    const folders = (await metadata(path.join(root, 'steamapps/libraryfolders.vdf'), true)).libraryfolders;
    if (!folders || typeof folders !== 'object') continue;
    for (const [key, entry] of Object.entries(folders)) {
      if (!/^[0-9]+$/.test(key)) continue;
      const value = typeof entry === 'string' ? entry : entry?.path;
      if (typeof value === 'string' && value) await add(value);
    }
  }
  for (const { root, required } of libraries.values()) {
    if (!available()) break;
    const apps = path.join(root, 'steamapps');
    if (!await plainPath(apps, true)) {
      if (required) complete = false;
      continue;
    }
    try {
      const files = [];
      const directory = await fs.promises.opendir(apps);
      scanned++;
      for await (const entry of directory) {
        if (!available()) break;
        entriesLeft--;
        if (MANIFEST.test(entry.name)) {
          files.push(entry.name);
          if (files.length >= manifestsLeft) { complete = false; break; }
        }
      }
      for (const filename of files.sort()) {
        if (!available()) break;
        manifestsLeft--;
        const state = (await metadata(path.join(apps, filename))).appstate;
        if (!state || typeof state !== 'object') { complete = false; continue; }
        const id = state.appid;
        const name = state.name;
        if (typeof id !== 'string' || id !== MANIFEST.exec(filename)[1] ||
            !/^[0-9]{1,10}$/.test(id) || Number(id) <= 0 || Number(id) > 4294967295 ||
            typeof name !== 'string' || !name.trim() || name.length > 512 || /[\x00-\x1f\x7f]/.test(name) ||
            !installComponent(state.installdir)) { complete = false; continue; }
        if (await plainPath(path.join(apps, 'common', state.installdir), true)) {
          const canonical = String(Number(id));
          if (!games.has(canonical)) games.set(canonical, { app_id: canonical, name: name.trim(), store: 'Steam' });
        } else complete = false;
      }
    } catch { complete = false; }
  }
  complete = complete && scanned > 0;
  const result = { games: [...games.values()].sort((a, b) =>
    a.name.toLowerCase().localeCompare(b.name.toLowerCase()) || a.app_id.localeCompare(b.app_id)),
  checked_utc: new Date().toISOString(), complete };
  if (!complete) result.error = 'Some Steam installation metadata could not be read; results may be incomplete.';
  return result;
}

module.exports = Object.freeze({ discoverInstalledGames });
