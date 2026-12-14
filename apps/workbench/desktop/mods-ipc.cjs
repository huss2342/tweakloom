'use strict';

// Trainers people add to a game ("+ Add trainer"): Trainers/<titleId>/<modId>/ beside
// Tweakloom.exe. Main runs tools/mod_store.py, which only reads and copies files;
// nothing here starts a mod. The page never sends a path for an add: a pick or a
// drop is detected first, and only the returned one-time token can add those
// exact bytes. Replies carry fixed codes and validated fields only.

const path = require('node:path');
const fs = require('node:fs/promises');
const { randomUUID } = require('node:crypto');
const policy = require('./policy.cjs');

const CHANNELS = Object.freeze({
  list: 'tweakloom:mods:list', pick: 'tweakloom:mods:pick', detectPath: 'tweakloom:mods:detect-path',
  add: 'tweakloom:mods:add', setup: 'tweakloom:mods:setup', rename: 'tweakloom:mods:rename',
  remove: 'tweakloom:mods:remove', openFolder: 'tweakloom:mods:open-folder',
  review: 'tweakloom:mods:review', acknowledge: 'tweakloom:mods:acknowledge',
  overlaps: 'tweakloom:mods:overlaps', chooseCheatEngine: 'tweakloom:mods:choose-cheat-engine',
  launch: 'tweakloom:mods:launch', exportMod: 'tweakloom:mods:export', copy: 'tweakloom:mods:copy',
  watch: 'tweakloom:mods:watch', unwatch: 'tweakloom:mods:unwatch', changed: 'tweakloom:mods:changed',
  openModFile: 'tweakloom:mods:open-mod-file',
});
const MOD_FILE = 'mod.json';
// A launch-only program's start: fixed codes from desktop/launch-only.cjs.
const LAUNCH_CODES = Object.freeze(['LAUNCH_NOT_ACKNOWLEDGED', 'LAUNCH_CHANGED', 'LAUNCH_UNAVAILABLE', 'LAUNCH_FAILED',
  'TOOL_FAILED']);
// The owner's own Cheat Engine main program; Tweakloom never ships it.
const CHEAT_ENGINE = /^cheatengine-(?:x86_64|i386)[^\\/]*\.exe$/i;
const OVERLAP_KINDS = Object.freeze(['same', 'overlap']);
const CERTAINTY = Object.freeze(['exact', 'likely']);
const UNCHECKED = Object.freeze(['opaque', 'runtime-entries', 'changed', 'unreadable', 'approval-required']);
const MODS_DIR = 'Trainers';
const FORMATS = Object.freeze(['tweakloom-lua', 'trainerlib', 'cheat-engine-table', 'launch-only']);
const STATUSES = Object.freeze(['ok', 'changed', 'damaged', 'problems']);
// A code-first Lua mod's problems from the describe pass: line, a short code, a message.
const problemsOf = (value) => (Array.isArray(value) && value.length <= 64 && value.every(row => record(row) &&
  (row.line === null || (Number.isSafeInteger(row.line) && row.line > 0)) && typeof row.code === 'string' &&
  /^[A-Za-z_]{1,40}$/.test(row.code) && typeof row.message === 'string' && row.message.length <= 200 &&
  !/[\x00-\x08\x0b-\x1f\x7f]/.test(row.message))
  ? value.map(({ line, code, message }) => ({ line, code, message })) : null);
// A DLL trainer runs beside the game ('external') or inside it ('game'); others have none.
// A damaged DLL trainer's hosting is unknown (null).
const HOSTING = Object.freeze(['external', 'game']);
const hostingOf = (format, value) => value === null || value === undefined
  || (format === 'trainerlib' && HOSTING.includes(value));
const WARNINGS = Object.freeze(['DLL_UNREVIEWED', 'CT_SCRIPTS', 'CT_RUNTIME_ENTRIES', 'LAUNCH_ONLY', 'LUA_DEFAULT_SCRIPT']);
const CODES = Object.freeze(['MOD_TITLE_INVALID', 'MOD_PATH_INVALID', 'MOD_PATH_UNSAFE', 'MOD_NOT_FOUND',
  'MOD_TOO_LARGE', 'MOD_TOO_MANY_FILES', 'MOD_TOO_DEEP', 'MOD_FILE_NAME_INVALID', 'MOD_UNRECOGNISED', 'MOD_MIXED',
  'MOD_DLL_ALONE', 'MOD_LUA_NEEDS_PROJECT', 'MOD_CONTROLS_INVALID', 'MOD_MANIFEST_INVALID', 'MOD_TABLE_INVALID',
  'MOD_TRAINER_INVALID', 'MOD_CHANGED', 'MOD_LIMIT', 'MOD_EXISTS', 'MOD_UNKNOWN', 'MOD_WRITE_FAILED',
  'MOD_DISPLAY_NAME_INVALID', 'MOD_JSON_INVALID', 'MOD_NEWER', 'MOD_NOT_ACKNOWLEDGED', 'MOD_PACKAGE_INVALID',
  'MOD_COPY_UNSUPPORTED', 'MOD_LUA_PROBLEMS', 'MOD_LUA_HOST_MISSING', 'MOD_LUA_UNREADABLE', 'MOD_FAILED']);
const LIMITS = Object.freeze({ mods: 32, found: 64, controls: 512, name: 80, entry: 120, path: 1024, tokens: 8,
  tokenMs: 10 * 60 * 1000 });
const TITLE = /^[a-z0-9]+(?:-[a-z0-9]+)*$/;
const MOD_ID = /^[a-z0-9]+(?:-[a-z0-9]+)*$/;
const CONTROL_ID = /^mod:[A-Za-z0-9_-]{1,80}:[0-9a-f]{24}$/;
const RESERVED = /^(?:con|prn|aux|nul|(?:com|lpt)[0-9])(?:\..*)?$/i;

const record = (value) => !!value && typeof value === 'object' && !Array.isArray(value);
const plainText = (value, maximum) => typeof value === 'string' && value.length >= 1 && value.length <= maximum &&
  !/[\x00-\x1f\x7f]/.test(value);
const titleId = (value) => typeof value === 'string' && value.length <= 128 && TITLE.test(value) && !RESERVED.test(value);
const modId = (value) => typeof value === 'string' && value.length <= 48 && MOD_ID.test(value) && !RESERVED.test(value);
const displayName = (value) => typeof value === 'string' && plainText(value.trim(), LIMITS.name);
const entryName = (value) => plainText(value, LIMITS.entry) && !/[<>:"/\\|?*]/.test(value) &&
  !value.startsWith('.') && !/[ .]$/.test(value) && !RESERVED.test(value);
const finite = (value) => typeof value === 'number' && Number.isFinite(value);
const failure = (code) => ({ ok: false, code: CODES.includes(code) ? code : 'MOD_FAILED' });
const UNAVAILABLE = Object.freeze({ ok: false, code: 'MODS_UNAVAILABLE' });

// A local absolute file path from a native dialog or a drop (never UNC or device paths).
function localPath(value) {
  return typeof value === 'string' && value.length >= 3 && value.length <= LIMITS.path && !value.includes('\0') &&
    /^[A-Za-z]:[\\/]/.test(value) && !/^[\\/]{2}/.test(value) && path.win32.isAbsolute(value);
}

function controlsOf(value, withIds) {
  if (!Array.isArray(value) || value.length > LIMITS.controls) return null;
  const rows = [];
  for (const row of value) {
    if (!record(row) || !plainText(row.name, 256) || !plainText(row.kind, 64)) return null;
    if (withIds ? !(typeof row.id === 'string' && CONTROL_ID.test(row.id)) : row.id !== undefined) return null;
    const out = { name: row.name, kind: row.kind };
    if (withIds) out.id = row.id;
    if (row.category !== undefined) { if (!plainText(row.category, 128)) return null; out.category = row.category; }
    for (const key of ['min', 'max', 'step']) {
      if (row[key] === undefined) continue;
      if (!finite(row[key])) return null;
      out[key] = row[key];
    }
    rows.push(out);
  }
  if (withIds && new Set(rows.map(row => row.id)).size !== rows.length) return null;
  return rows;
}

const warningsOf = (value) => Array.isArray(value) && value.length <= WARNINGS.length &&
  value.every(item => WARNINGS.includes(item)) ? [...new Set(value)] : null;

// Which mod a copy was made from: shown on the card, never a reason to trust it.
const derivedOf = (value) => (value === undefined || value === null ? null
  : record(value) && modId(value.modId) && displayName(value.name) ? { modId: value.modId, name: value.name.trim() }
    : undefined);

function modOf(value) {
  const derivedFrom = derivedOf(value?.derived_from);
  if (derivedFrom === undefined) return null;
  if (!record(value) || !modId(value.id) || !displayName(value.name) || !FORMATS.includes(value.format) ||
      value.origin !== 'third-party' || !STATUSES.includes(value.status) ||
      !Number.isSafeInteger(value.file_count) || value.file_count < 1 || value.file_count > 256 ||
      !Number.isSafeInteger(value.bytes) || value.bytes < 0 || typeof value.acknowledged !== 'boolean' ||
      !hostingOf(value.format, value.hosting) ||
      !(value.managed === undefined || (value.managed === true && /^dp-[a-f0-9]{40}$/.test(value.id))) ||
      !(value.copied_here === undefined || typeof value.copied_here === 'boolean') ||
      !(value.problems === undefined || problemsOf(value.problems))) return null;
  const controls = controlsOf(value.controls, true);
  const warnings = warningsOf(value.warnings);
  if (!controls || !warnings) return null;
  return { id: value.id, name: value.name.trim(), format: value.format, origin: 'third-party', status: value.status,
    fileCount: value.file_count, bytes: value.bytes, controls, warnings, acknowledged: value.acknowledged,
    hosting: value.hosting ?? null, derivedFrom, copiedHere: value.copied_here === true,
    ...(value.managed ? { managed: true } : {}),
    problems: value.problems === undefined ? [] : problemsOf(value.problems) };
}

function foundOf(value) {
  if (!record(value) || !plainText(value.entry, LIMITS.entry)) return null;
  if (value.code !== undefined) return CODES.includes(value.code) ? { entry: value.entry, code: value.code } : null;
  if (!FORMATS.includes(value.format) || !displayName(value.name)) return null;
  return { entry: value.entry, format: value.format, name: value.name.trim() };
}

function previewOf(value) {
  if (!record(value) || !FORMATS.includes(value.format) || !displayName(value.name) || value.origin !== 'third-party' ||
      !Number.isSafeInteger(value.file_count) || value.file_count < 1 || value.file_count > 256 ||
      !Number.isSafeInteger(value.bytes) || value.bytes < 0 ||
      typeof value.sha256 !== 'string' || !/^[0-9a-f]{64}$/.test(value.sha256) ||
      !hostingOf(value.format, value.hosting) ||
      !(value.shared === undefined || typeof value.shared === 'boolean') ||
      !(value.based_on === undefined || value.based_on === null || displayName(value.based_on))) return null;
  const controls = controlsOf(value.controls, false);
  const warnings = warningsOf(value.warnings);
  if (!controls || !warnings) return null;
  return { format: value.format, name: value.name.trim(), origin: 'third-party', controls,
    fileCount: value.file_count, bytes: value.bytes, sha256: value.sha256, warnings,
    hosting: value.hosting ?? null, shared: value.shared === true,
    basedOn: typeof value.based_on === 'string' ? value.based_on.trim() : null };
}

// What the run warning shows: the mod's current combined hash, and whether its
// files still match what was added and whether the warning was accepted.
function reviewOf(value, id) {
  if (!record(value) || value.id !== id || !displayName(value.name) || !FORMATS.includes(value.format) ||
      typeof value.sha256 !== 'string' || !/^[0-9a-f]{64}$/.test(value.sha256) ||
      typeof value.changed !== 'boolean' || typeof value.acknowledged !== 'boolean' ||
      !hostingOf(value.format, value.hosting)) return null;
  const warnings = warningsOf(value.warnings);
  if (!warnings) return null;
  return { id, name: value.name.trim(), format: value.format, sha256: value.sha256, changed: value.changed,
    acknowledged: value.acknowledged, warnings, hosting: value.hosting ?? null };
}

function installModsIpc({ ipcMain, root, projectRoot, getMainWindow, getCurrentFile, runTool, showOpenDialog,
  createWatcher = null, openInEditor = null,
  openPath, validateCatalog = null, verifyCheatEngine = null, launchProgram = null, showSaveDialog = null,
  documentsPath = () => projectRoot, now = () => Date.now() }) {
  const catalog = path.join(root, policy.view('catalog').relative);
  const modsRoot = path.join(projectRoot, MODS_DIR);
  const mainAllowed = (event) => {
    const window = getMainWindow();
    if (!window || window.isDestroyed() || window.webContents.isDestroyed()) return false;
    const contents = window.webContents;
    return event.sender === contents && event.senderFrame === contents.mainFrame &&
      getCurrentFile() === catalog && policy.isAllowedNavigation(catalog, event.senderFrame?.url);
  };
  const validate = async (event) => {
    if (!mainAllowed(event)) throw new Error('Trainers request denied');
    let valid = false;
    try {
      valid = validateCatalog ? await validateCatalog() : await policy.viewFile(root, 'catalog') === catalog;
    } catch { valid = false; }
    if (!valid || !mainAllowed(event)) throw new Error('Trainers request denied');
  };
  // One mods operation at a time: adds, setups and removals never interleave.
  let queue = Promise.resolve();
  const serialized = (operation) => {
    const result = queue.then(operation, operation);
    queue = result.catch(() => {});
    return result;
  };
  const tool = async (args, timeout = 20000, name = 'mod_store.py') => {
    try { return await runTool(name, args, { timeout }); }
    catch { return null; }
  };
  const replyFailure = (result) => {
    if (result?.ok !== false || typeof result.code !== 'string') return UNAVAILABLE;
    // Code-first Lua: say where each problem is.
    const problems = result.code === 'MOD_LUA_PROBLEMS' ? problemsOf(result.problems) : null;
    return problems ? { ...failure(result.code), problems } : failure(result.code);
  };

  // Detected sources waiting for "Add": token -> exact path, title and bytes.
  const tokens = new Map();
  const prune = () => {
    for (const [token, entry] of tokens) if (entry.expires <= now()) tokens.delete(token);
    while (tokens.size >= LIMITS.tokens) tokens.delete(tokens.keys().next().value);
  };
  const detect = async (title, source) => {
    const result = await tool(['detect', '--title', title, '--path', source], 60000);
    if (result?.ok !== true) return replyFailure(result);
    const preview = previewOf(result.preview);
    if (!preview) return UNAVAILABLE;
    prune();
    const token = randomUUID();
    tokens.set(token, { title, source, sha256: preview.sha256, expires: now() + LIMITS.tokenMs });
    return { ok: true, token, preview };
  };

  const handle = (channel, check, operation) => {
    ipcMain.handle(channel, async (event, ...args) => {
      if (!check(...args)) throw new Error('Invalid mods request');
      await validate(event);
      const result = await serialized(() => operation(...args));
      await validate(event);
      return result;
    });
  };

  handle(CHANNELS.list, (title, ...extra) => !extra.length && titleId(title), async (title) => {
    const result = await tool(['list', '--title', title]);
    if (result?.ok !== true) return replyFailure(result);
    if (!Array.isArray(result.mods) || result.mods.length > LIMITS.mods ||
        !Array.isArray(result.found) || result.found.length > LIMITS.found) return UNAVAILABLE;
    const mods = result.mods.map(modOf);
    const found = result.found.map(foundOf);
    if (mods.includes(null) || found.includes(null)) return UNAVAILABLE;
    return { ok: true, mods, found };
  });

  handle(CHANNELS.pick, (title, kind, ...extra) => !extra.length && titleId(title) && ['file', 'folder'].includes(kind),
    async (title, kind) => {
      const window = getMainWindow();
      let choice;
      try {
        choice = await showOpenDialog(window, {
          title: kind === 'folder' ? 'Choose a trainer folder' : 'Choose a trainer file',
          properties: [kind === 'folder' ? 'openDirectory' : 'openFile', 'dontAddToRecent'],
          filters: kind === 'folder' ? undefined : [
            { name: 'Trainers (Cheat Engine table, program, shared trainer)', extensions: ['ct', 'exe', 'tweakloom-mod'] },
            { name: 'All files', extensions: ['*'] }],
        });
      } catch { return UNAVAILABLE; }
      if (!choice || choice.canceled || !Array.isArray(choice.filePaths) || choice.filePaths.length !== 1)
        return { ok: false, code: 'CANCELLED' };
      const [source] = choice.filePaths;
      if (!localPath(source)) return failure('MOD_PATH_INVALID');
      return detect(title, source);
    });

  // A file or folder dropped on the game page: the preload resolves its path.
  handle(CHANNELS.detectPath, (title, source, ...extra) => !extra.length && titleId(title) && localPath(source),
    (title, source) => detect(title, source));

  handle(CHANNELS.add, (token, name, ...extra) => !extra.length && typeof token === 'string' &&
    /^[0-9a-f-]{36}$/.test(token) && displayName(name), async (token, name) => {
    prune();
    const entry = tokens.get(token);
    tokens.delete(token);
    if (!entry) return failure('MOD_CHANGED');
    const result = await tool(['add', '--title', entry.title, '--path', entry.source, '--name', name.trim(),
      '--expect', entry.sha256], 120000);
    if (result?.ok !== true) return replyFailure(result);
    const mod = modOf(result.mod);
    return mod ? { ok: true, titleId: entry.title, mod } : UNAVAILABLE;
  });

  handle(CHANNELS.setup, (title, entry, ...extra) => !extra.length && titleId(title) && entryName(entry),
    async (title, entry) => {
      const result = await tool(['setup', '--title', title, '--entry', entry], 120000);
      if (result?.ok !== true) return replyFailure(result);
      const mod = modOf(result.mod);
      return mod ? { ok: true, mod } : UNAVAILABLE;
    });

  handle(CHANNELS.rename, (title, id, name, ...extra) => !extra.length && titleId(title) && modId(id) &&
    displayName(name), async (title, id, name) => {
    // --name=: a name may start with "-".
    const result = await tool(['rename', '--title', title, '--mod', id, `--name=${name.trim()}`]);
    if (result?.ok !== true) return replyFailure(result);
    const mod = modOf(result.mod);
    return mod ? { ok: true, mod } : UNAVAILABLE;
  });

  handle(CHANNELS.remove, (title, id, ...extra) => !extra.length && titleId(title) && modId(id),
    async (title, id) => {
      const result = await tool(['remove', '--title', title, '--mod', id], 60000);
      if (result?.ok !== true) return replyFailure(result);
      return result.id === id ? { ok: true, id } : UNAVAILABLE;
    });

  // The run warning: review shows the exact bytes, acknowledge accepts only those.
  handle(CHANNELS.review, (title, id, ...extra) => !extra.length && titleId(title) && modId(id),
    async (title, id) => {
      const result = await tool(['review', '--title', title, '--mod', id], 60000);
      if (result?.ok !== true) return replyFailure(result);
      const review = reviewOf(result.review, id);
      return review ? { ok: true, review } : UNAVAILABLE;
    });
  handle(CHANNELS.acknowledge, (title, id, sha256, ...extra) => !extra.length && titleId(title) && modId(id) &&
    typeof sha256 === 'string' && /^[0-9a-f]{64}$/.test(sha256), async (title, id, sha256) => {
    const result = await tool(['acknowledge', '--title', title, '--mod', id, '--expect', sha256], 60000);
    if (result?.ok !== true) return replyFailure(result);
    const mod = modOf(result.mod);
    return mod && mod.id === id ? { ok: true, mod } : UNAVAILABLE;
  });

  // Advisory, read only: controls of different mods that may change the same value.
  const overlapSide = (value) => record(value) && modId(value.modId) && typeof value.controlId === 'string' &&
    /^(?:ref|own|mod):[A-Za-z0-9:_-]{1,150}$/.test(value.controlId) && plainText(value.name, 256)
    ? { modId: value.modId, controlId: value.controlId, name: value.name } : null;
  handle(CHANNELS.overlaps, (title, ...extra) => !extra.length && titleId(title), async (title) => {
    const result = await tool(['--title', title], 60000, 'mod_overlaps.py');
    if (result?.ok !== true || result.schemaVersion !== 1 || result.titleId !== title ||
        !Array.isArray(result.overlaps) || result.overlaps.length > 256 ||
        !Array.isArray(result.unchecked) || result.unchecked.length > 64) return UNAVAILABLE;
    const overlaps = result.overlaps.map(row => (record(row) && OVERLAP_KINDS.includes(row.kind) &&
      CERTAINTY.includes(row.certainty) && overlapSide(row.a) && overlapSide(row.b)
      ? { kind: row.kind, certainty: row.certainty, a: overlapSide(row.a), b: overlapSide(row.b) } : null));
    const unchecked = result.unchecked.map(row => (record(row) && modId(row.modId) && UNCHECKED.includes(row.reason)
      ? { modId: row.modId, reason: row.reason } : null));
    if (overlaps.includes(null) || unchecked.includes(null)) return UNAVAILABLE;
    return { ok: true, overlaps, unchecked };
  });

  // Where the owner's Cheat Engine is: chosen in a native dialog, checked, and
  // kept main-side in .workbench/cheat-engine.json. The page never sees the path.
  const cheatEngineFile = path.join(root, 'cheat-engine.json');
  const cheatEnginePath = async () => {
    try {
      const info = await fs.lstat(cheatEngineFile);
      if (!info.isFile() || info.size > 4096) return undefined;
      const value = JSON.parse(await fs.readFile(cheatEngineFile, 'utf8'));
      return record(value) && localPath(value.path) && CHEAT_ENGINE.test(path.win32.basename(value.path))
        ? value.path : undefined;
    } catch { return undefined; }
  };
  handle(CHANNELS.chooseCheatEngine, (...extra) => !extra.length, async () => {
    let choice;
    try {
      choice = await showOpenDialog(getMainWindow(), { title: 'Choose Cheat Engine',
        properties: ['openFile', 'dontAddToRecent'], filters: [{ name: 'Cheat Engine', extensions: ['exe'] }] });
    } catch { return UNAVAILABLE; }
    if (!choice || choice.canceled || !Array.isArray(choice.filePaths) || choice.filePaths.length !== 1)
      return { ok: false, code: 'CANCELLED' };
    const [file] = choice.filePaths;
    if (!localPath(file) || !CHEAT_ENGINE.test(path.win32.basename(file))) return { ok: false, code: 'CE_MISSING' };
    let found = null;
    try { found = verifyCheatEngine ? await verifyCheatEngine(file) : null; } catch { found = null; }
    if (found?.ok !== true || !localPath(found.path)) return { ok: false, code: 'CE_MISSING' };
    const temporary = `${cheatEngineFile}.${randomUUID()}.tmp`;
    try {
      await fs.writeFile(temporary, JSON.stringify({ path: found.path }), { flag: 'wx' });
      await fs.rename(temporary, cheatEngineFile);
    } catch {
      await fs.unlink(temporary).catch(() => {});
      return { ok: false, code: 'MOD_WRITE_FAILED' };
    }
    return { ok: true };
  });

  // Starts a launch-only program beside the game (after its run warning was accepted
  // for its exact bytes). Tweakloom cannot see or undo what it does.
  handle(CHANNELS.launch, (title, id, ...extra) => !extra.length && titleId(title) && modId(id), async (title, id) => {
    if (typeof launchProgram !== 'function') return UNAVAILABLE;
    try {
      const result = await launchProgram(title, id);
      return result?.ok === true && ['direct', 'shell'].includes(result.method)
        ? { ok: true, method: result.method } : { ok: false, code: 'LAUNCH_FAILED' };
    } catch (error) {
      return { ok: false, code: LAUNCH_CODES.includes(error?.code) ? error.code : 'LAUNCH_FAILED' };
    }
  });

  // Export…: one .tweakloom-mod file where the person chooses (native dialog). It
  // carries the files and their hashes, never the run consent, and says third-party.
  handle(CHANNELS.exportMod, (title, id, ...extra) => !extra.length && titleId(title) && modId(id), async (title, id) => {
    if (typeof showSaveDialog !== 'function') return UNAVAILABLE;
    let choice;
    try {
      choice = await showSaveDialog(getMainWindow(), { title: 'Export trainer',
        defaultPath: path.join(documentsPath(), `${id}.tweakloom-mod`),
        filters: [{ name: 'Tweakloom trainer', extensions: ['tweakloom-mod'] }],
        properties: ['showOverwriteConfirmation', 'dontAddToRecent'] });
    } catch { return UNAVAILABLE; }
    if (!choice || choice.canceled || typeof choice.filePath !== 'string') return { ok: false, code: 'CANCELLED' };
    if (!localPath(choice.filePath) || !/\.tweakloom-mod$/i.test(choice.filePath)) return failure('MOD_PATH_INVALID');
    const result = await tool(['export', '--title', title, '--mod', id, '--path', choice.filePath], 120000);
    if (result?.ok !== true) return replyFailure(result);
    return result.id === id && displayName(result.name) ? { ok: true, name: result.name.trim() } : UNAVAILABLE;
  });

  // Make my copy: an editable copy of a Lua project or Cheat Engine table, still third-party.
  handle(CHANNELS.copy, (title, id, ...extra) => !extra.length && titleId(title) && modId(id), async (title, id) => {
    const result = await tool(['copy', '--title', title, '--mod', id], 120000);
    if (result?.ok !== true) return replyFailure(result);
    const mod = modOf(result.mod);
    return mod ? { ok: true, mod } : UNAVAILABLE;
  });

  // Opens Trainers/<titleId>/ (created beneath ordinary folders only) or one mod's own folder.
  handle(CHANNELS.openFolder, (title, id, ...extra) => !extra.length && titleId(title) && (id === undefined || modId(id)),
    async (title, id) => {
    const folder = path.join(modsRoot, title);
    try {
      if (id !== undefined) {
        const own = path.join(folder, id);
        for (const directory of [projectRoot, modsRoot, folder, own]) {
          const info = await fs.lstat(directory);
          if (!info.isDirectory() || info.isSymbolicLink()) return failure('MOD_PATH_UNSAFE');
        }
        return await openPath(own) ? UNAVAILABLE : { ok: true };
      }
      for (const directory of [projectRoot, modsRoot, folder]) {
        let info;
        try { info = await fs.lstat(directory); }
        catch (error) {
          if (error?.code !== 'ENOENT' || directory === projectRoot) throw error;
          await fs.mkdir(directory);
          info = await fs.lstat(directory);
        }
        if (!info.isDirectory() || info.isSymbolicLink()) return failure('MOD_PATH_UNSAFE');
      }
      const message = await openPath(folder);
      return message ? UNAVAILABLE : { ok: true };
    } catch { return UNAVAILABLE; }
  });

  // Code-first Lua: watch the open game's Lua mod folders; a save tells the page to
  // read the mod again. Main names the folders; a running mod is never hot-swapped.
  const tellPage = ({ titleId: title, modId: id } = {}) => {
    const window = getMainWindow();
    if (window && !window.isDestroyed() && !window.webContents.isDestroyed() && getCurrentFile() === catalog &&
        policy.isAllowedNavigation(catalog, window.webContents.getURL()) && titleId(title) && modId(id))
      window.webContents.send(CHANNELS.changed, { titleId: title, modId: id });
  };
  const watcher = typeof createWatcher === 'function' ? createWatcher({ onChange: tellPage, onLost: tellPage }) : null;
  handle(CHANNELS.watch, (title, ...extra) => !extra.length && titleId(title), async (title) => {
    if (!watcher) return UNAVAILABLE;
    watcher.unwatch({});
    const result = await tool(['list', '--title', title]);
    if (result?.ok !== true || !Array.isArray(result.mods)) return replyFailure(result);
    let watched = 0;
    for (const mod of result.mods.slice(0, LIMITS.mods)) {
      // Lua mods, and copies made here: their title lives in their mod.json.
      if (!record(mod) || mod.managed === true
          || (mod.format !== 'tweakloom-lua' && mod.copied_here !== true) || !modId(mod.id)) continue;
      try {
        watcher.watchMod({ titleId: title, modId: mod.id, directory: path.join(modsRoot, title, mod.id) });
        watched += 1;
      } catch { /* A folder that cannot be watched is simply read again on the next visit. */ }
    }
    return { ok: true, watched };
  });
  handle(CHANNELS.unwatch, (...extra) => !extra.length, async () => {
    watcher?.unwatch({});
    return { ok: true };
  });

  // Opens an added mod's mod.json, where its title is kept, in a text editor (never
  // through a file association). Ordinary folders and an ordinary single-link file only.
  handle(CHANNELS.openModFile, (title, id, ...extra) => !extra.length && titleId(title) && modId(id),
    async (title, id) => {
      if (typeof openInEditor !== 'function') return UNAVAILABLE;
      const folder = path.join(modsRoot, title, id);
      const file = path.join(folder, MOD_FILE);
      try {
        for (const directory of [projectRoot, modsRoot, path.join(modsRoot, title), folder]) {
          const info = await fs.lstat(directory);
          if (!info.isDirectory() || info.isSymbolicLink()) return failure('MOD_PATH_UNSAFE');
        }
        const info = await fs.lstat(file);
        if (!info.isFile() || info.isSymbolicLink() || info.nlink !== 1) return failure('MOD_PATH_UNSAFE');
      } catch { return failure('MOD_UNKNOWN'); }
      try { return (await openInEditor(file))?.ok === true ? { ok: true } : UNAVAILABLE; }
      catch { return UNAVAILABLE; }
    });

  return Object.freeze({ channels: CHANNELS, cheatEnginePath, close: () => watcher?.close() });
}

module.exports = Object.freeze({ installModsIpc, CHANNELS, localPath });
