// Local Workbench publication. All destinations are fixed to this checkout.
import { constants } from 'node:fs';
import { copyFile, lstat, mkdir, open, readFile, readdir, readlink, realpath, rename } from 'node:fs/promises';
import { createHash, randomUUID } from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';
import path from 'node:path';
import { BUILD_SUBDIRECTORY, INSTRUMENTED_BUILD_SUBDIRECTORY } from './inputs.mjs';

const JOURNAL = 'publication.pending.json';
const ARTIFACTS = {
  runtime: ['app', 'directory'],
  launcher: ['Tweakloom.exe', 'file'],
  current: [`.workbench/${BUILD_SUBDIRECTORY}/current`, 'junction'],
  latest: [`.workbench/${BUILD_SUBDIRECTORY}/latest.json`, 'file'],
  instrumented: [`.workbench/${INSTRUMENTED_BUILD_SUBDIRECTORY}/instrumented-latest.json`, 'file'],
};
const UUID = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/;
const SHA256 = /^[0-9a-f]{64}$/;
const hash = (bytes) => createHash('sha256').update(bytes).digest('hex');

export async function ordinary(filename, directory, optional = false) {
  try {
    const info = await lstat(filename, { bigint: true });
    if (info.isSymbolicLink() || path.relative(filename, await realpath(filename)) !== '' ||
        !(directory ? info.isDirectory() : info.isFile() && info.nlink === 1n))
      throw new Error(`Redirected or linked publication path denied: ${filename}`);
    return info;
  } catch (error) {
    if (optional && error.code === 'ENOENT') return null;
    throw error;
  }
}

export async function syncFile(file) {
  const handle = await open(file, 'r+');
  try { await handle.sync(); } finally { await handle.close(); }
}

export async function syncDirectory(directory) {
  // Node can fsync directory handles on POSIX. Windows file contents are
  // flushed separately and recovery treats unexpected on-disk state as a hold.
  if (process.platform === 'win32') return;
  const handle = await open(directory, 'r');
  try { await handle.sync(); } finally { await handle.close(); }
}

export async function syncRuntime(directory) {
  for (const entry of await readdir(directory, { withFileTypes: true })) {
    const file = path.join(directory, entry.name);
    await ordinary(file, entry.isDirectory());
    if (entry.isDirectory()) await syncRuntime(file);
    else await syncFile(file);
  }
  await syncDirectory(directory);
}

async function moveAndSync(move, source, target) {
  await move(source, target);
  await syncDirectory(path.dirname(target));
  if (path.dirname(source) !== path.dirname(target)) await syncDirectory(path.dirname(source));
}

async function writeIntent(file, journal) {
  const handle = await open(file, 'wx');
  try {
    await handle.writeFile(JSON.stringify(journal));
    await handle.sync();
  } finally {
    await handle.close();
  }
}

export async function withPublicationLock(root, operation) {
  await ordinary(root, true);
  const workbench = path.join(root, '.workbench');
  await mkdir(workbench, { recursive: true });
  await ordinary(workbench, true);
  const file = path.join(workbench, 'publication-lock.sqlite');
  const handle = await open(file, 'wx').catch((error) => {
    if (error.code !== 'EEXIST') throw error;
  });
  if (handle) await handle.close();
  await ordinary(file, false);
  // A write reservation, with no table writes, uses SQLite's OS file lock.
  // The OS releases ownership after process exit, including abrupt exit.
  const db = new DatabaseSync(file);
  try {
    try { db.exec('BEGIN IMMEDIATE'); } catch (error) {
      if (error.errcode !== 5) throw error;
      throw Object.assign(new Error('Workbench publication is busy. Retry after it finishes.', { cause: error }),
        { code: 'EBUSY' });
    }
    await recoverPublication(root);
    return await operation();
  } finally {
    db.close();
  }
}

export async function assertPublicationReadable(root) {
  if (await ordinary(path.join(root, '.workbench', JOURNAL), false, true))
    throw new Error('Workbench publication is pending. Retry or run package:windows to recover.');
}

function locations(root, directory, name) {
  const [relative, kind] = ARTIFACTS[name];
  return {
    kind,
    live: path.join(root, relative),
    staged: path.join(directory, `staged-${name}`),
    backup: path.join(directory, `previous-${name}`),
    failed: path.join(directory, `failed-${name}`),
  };
}

async function fingerprint(filename, kind, root) {
  let info;
  let content = null;
  if (kind === 'junction') {
    info = await lstat(filename, { bigint: true }).catch((error) => {
      if (error.code !== 'ENOENT') throw error;
      return null;
    });
    if (!info) return null;
    if (!info.isSymbolicLink()) throw new Error(`Expected a build junction: ${filename}`);
    content = await readlink(filename);
    const target = path.resolve(path.dirname(filename), content);
    const buildRoot = path.join(root, '.workbench', BUILD_SUBDIRECTORY);
    if (!path.isAbsolute(content) || path.relative(buildRoot, path.dirname(target)) !== '' ||
        path.basename(target).toLowerCase() === 'current')
      throw new Error(`Unexpected build junction target: ${filename}`);
    await ordinary(target, true, true);
  } else {
    info = await ordinary(filename, kind === 'directory', true);
    if (!info) return null;
    const marker = kind === 'file' ? filename : path.join(filename, 'portable-manifest.json');
    if (kind === 'file' || await ordinary(marker, false, true)) content = hash(await readFile(marker));
  }
  return { dev: String(info.dev), ino: String(info.ino), content };
}

function same(left, right) {
  return left === null || right === null ? left === right :
    left.dev === right.dev && left.ino === right.ino && left.content === right.content;
}

function validFingerprint(value, kind) {
  return value && typeof value.dev === 'string' && /^\d+$/.test(value.dev) &&
    typeof value.ino === 'string' && /^\d+$/.test(value.ino) &&
    (kind === 'junction' ? typeof value.content === 'string' :
      (kind === 'directory' && value.content === null) ||
      (typeof value.content === 'string' && SHA256.test(value.content)));
}

function journalDirectory(root, id) {
  return path.join(root, '.workbench', 'archive', `publication-${id}`);
}

async function snapshot(root, names) {
  const result = {};
  for (const filename of [names.live, names.staged, names.backup, names.failed])
    result[filename] = await fingerprint(filename, names.kind, root);
  return result;
}

// Preflight the entire set before touching anything. A missing backup or a
// foreign destination stops recovery while every remaining candidate survives.
async function rollbackPlan(root, directory, entry) {
  const names = locations(root, directory, entry.name);
  await ordinary(path.dirname(names.live), true);
  const state = await snapshot(root, names);
  const live = state[names.live];
  const staged = state[names.staged];
  const backup = state[names.backup];
  const failed = state[names.failed];
  const installed = live !== null && same(live, entry.next);
  const restored = same(live, entry.prior) || (entry.backup !== null && same(live, entry.backup));
  const missing = live === null;
  const archived = failed !== null &&
    (same(failed, entry.next) || (names.kind === 'file' && failed.content === entry.next.content));
  if ((!restored && !installed && !missing) ||
      (staged && !same(staged, entry.next)) || (failed && !archived) ||
      (backup && !same(backup, entry.backup)) ||
      (!restored && entry.prior && !backup) ||
      (!installed && !staged && !archived))
    throw new Error(`Publication recovery requires inspection: ${names.live}`);
  return { names, installed, staged, backedUp: backup !== null, restored, archived };
}

async function rollback(root, journal, directory, pending) {
  const entries = [...journal.entries].reverse();
  for (const entry of entries) await rollbackPlan(root, directory, entry);
  for (const entry of entries) {
    const { names, installed, staged, backedUp, restored, archived } = await rollbackPlan(root, directory, entry);
    if (installed && names.kind === 'file' && backedUp) {
      if (!archived) {
        const temporary = path.join(directory, `failed-copy-${randomUUID()}`);
        await copyFile(names.live, temporary, constants.COPYFILE_EXCL);
        await syncFile(temporary);
        await moveAndSync(rename, temporary, names.failed);
      }
    } else if (installed) {
      await moveAndSync(rename, names.live, names.failed);
    }
    if (!restored && backedUp) await moveAndSync(rename, names.backup, names.live);
    if (staged) await moveAndSync(rename, names.staged, names.failed);
  }
  await moveAndSync(rename, pending, path.join(directory, 'rolled-back.json'));
}

async function recoverPublication(root) {
  const pending = path.join(root, '.workbench', JOURNAL);
  if (!await ordinary(pending, false, true)) return;
  const journal = JSON.parse(await readFile(pending, 'utf8'));
  if (journal?.schema_version !== 1 || typeof journal.id !== 'string' || !UUID.test(journal.id) ||
      !Array.isArray(journal.entries) || journal.entries.length === 0 ||
      new Set(journal.entries.map((entry) => entry?.name)).size !== journal.entries.length ||
      !journal.entries.every((entry) => {
        if (!entry || !Object.hasOwn(ARTIFACTS, entry.name)) return false;
        const [, kind] = ARTIFACTS[entry.name];
        return validFingerprint(entry.next, kind) &&
          (entry.prior === null ? entry.backup === null :
            validFingerprint(entry.prior, kind) && validFingerprint(entry.backup, kind));
      }))
    throw new Error(`Unrecognized publication journal: ${pending}`);
  const directory = journalDirectory(root, journal.id);
  await ordinary(directory, true);
  await rollback(root, journal, directory, pending);
}

// Invoke under withPublicationLock. Candidates are complete ordinary files or
// directories (except the build junction), using fresh checkout-local paths.
export async function publishGeneration(root, candidates, { move = rename } = {}) {
  const id = randomUUID();
  const directory = journalDirectory(root, id);
  const archive = path.dirname(directory);
  await mkdir(archive, { recursive: true });
  await ordinary(archive, true);
  await mkdir(directory);
  await syncDirectory(archive);
  const journal = { schema_version: 1, id, entries: [] };
  for (const [name, source] of Object.entries(candidates)) {
    const names = locations(root, directory, name);
    const relative = path.relative(path.join(root, '.workbench'), source);
    if (!relative || relative === '..' || relative.startsWith(`..${path.sep}`) || path.isAbsolute(relative))
      throw new Error('Publication candidate escapes .workbench');
    await ordinary(path.dirname(source), true);
    await ordinary(path.dirname(names.live), true);
    const next = await fingerprint(source, names.kind, root);
    if (!next) throw new Error(`Missing publication candidate: ${source}`);
    if (names.kind === 'file') await syncFile(source);
    if (names.kind === 'directory') await syncRuntime(source);
    await moveAndSync(rename, source, names.staged);
    const prior = await fingerprint(names.live, names.kind, root);
    let backup = prior;
    if (prior && names.kind === 'file') {
      await copyFile(names.live, names.backup, constants.COPYFILE_EXCL);
      await syncFile(names.backup);
      backup = await fingerprint(names.backup, names.kind, root);
      if (backup.content !== prior.content) throw new Error('Previous publication file changed during backup');
    }
    journal.entries.push({ name, next, prior, backup });
  }
  const pending = path.join(root, '.workbench', JOURNAL);
  const intent = path.join(directory, 'intent.json');
  await writeIntent(intent, journal);
  await moveAndSync(rename, intent, pending);
  try {
    for (const entry of journal.entries) {
      const names = locations(root, directory, entry.name);
      if (!same(await fingerprint(names.live, names.kind, root), entry.prior))
        throw new Error(`Publication target changed: ${names.live}`);
      if (!same(await fingerprint(names.staged, names.kind, root), entry.next))
        throw new Error(`Publication candidate changed: ${names.staged}`);
      if (entry.prior && names.kind !== 'file') await moveAndSync(move, names.live, names.backup);
      await moveAndSync(move, names.staged, names.live);
    }
    await moveAndSync(move, pending, path.join(directory, 'committed.json'));
  } catch (error) {
    // Once the commit rename succeeded there is no pending transaction.
    if (!await ordinary(pending, false, true)) throw error;
    try {
      await rollback(root, journal, directory, pending);
    } catch (recoveryError) {
      throw new AggregateError([error, recoveryError],
        `Publication failed and recovery requires inspection: ${directory}`);
    }
    throw error;
  }
}
