'use strict';

const fs = require('node:fs/promises');
const path = require('node:path');
const { constants } = require('node:fs');
const { randomUUID } = require('node:crypto');
const { KEY_SCHEMES, DEFAULT_KEY_SCHEME } = require('./key-scheme.cjs');

const FILE = 'library-preferences.json';
const MAX_BYTES = 256 * 1024;
const MAX_ENTRIES = 1000;
// One-shot controls may repeat on these intervals (seconds); see control-repeat.cjs.
const AUTO_REPEAT_SECONDS = Object.freeze([1, 2, 5, 10, 30]);
const MAX_MOD_NAMES = 4096;
const MAX_ID = 128;
const MAX_TEXT = 256;
const FORBIDDEN_KEYS = new Set(['__proto__', 'prototype', 'constructor']);
// Overlay fields after favoritesOnly are optional in stored files: older
// snapshots load with these defaults (Tweakloom's screen, top right, normal size).
const OVERLAY_REQUIRED = Object.freeze(['shortcut', 'opacity', 'alwaysOnTop', 'favoritesOnly']);
const OVERLAY_FIELDS = Object.freeze([...OVERLAY_REQUIRED, 'display', 'position', 'size', 'autoShow']);
const OVERLAY_DISPLAY_MODES = Object.freeze(['app', 'pointer', 'primary', 'fixed']);
const OVERLAY_POSITIONS = Object.freeze(['top-right', 'top-left', 'bottom-right', 'bottom-left']);
const OVERLAY_SIZES = Object.freeze(['compact', 'normal', 'large']);
const DEFAULT_OVERLAY = Object.freeze({
  shortcut: 'Control+Shift+O', opacity: 0.92, alwaysOnTop: true, favoritesOnly: false,
  display: Object.freeze({ mode: 'app' }), position: 'top-right', size: 'normal', autoShow: false,
});
const MAX_DISPLAY_COORDINATE = 1000000;

function defaults() {
  return { schema: 1, revision: 0, favorites: [], favoriteGames: [], shortcuts: {}, variants: {}, edits: {},
    modNames: {}, autoRepeat: {}, keyScheme: DEFAULT_KEY_SCHEME, gameKeySchemes: {},
    overlay: { ...DEFAULT_OVERLAY, display: { ...DEFAULT_OVERLAY.display } } };
}

function plainRecord(value, allowedKeys, label) {
  if (!value || typeof value !== 'object' || Array.isArray(value) ||
      (Object.getPrototypeOf(value) !== Object.prototype && Object.getPrototypeOf(value) !== null))
    throw new TypeError(`${label} must be an object`);
  const keys = Object.keys(value);
  if (allowedKeys && keys.some((key) => !allowedKeys.includes(key)))
    throw new TypeError(`${label} has unknown fields`);
  return keys;
}

function boundedText(value, label, maximum = MAX_TEXT, allowEmpty = false) {
  if (typeof value !== 'string' || value.length > maximum || (!allowEmpty && value.length === 0) ||
      /[\x00-\x1f\x7f]/.test(value)) throw new TypeError(`${label} is invalid`);
  return value;
}

function trimmedText(value, label, maximum) {
  return boundedText(typeof value === 'string' ? value.trim() : value, label, maximum);
}

function stableId(value, label = 'ID') {
  const id = boundedText(value, label, MAX_ID);
  if (FORBIDDEN_KEYS.has(id)) throw new TypeError(`${label} is reserved`);
  return id;
}

function modTitleId(value, label = 'Title ID') {
  const id = boundedText(value, label, MAX_ID);
  if (!/^[a-z0-9]+(?:-[a-z0-9]+)*$/.test(id)) throw new TypeError(`${label} is invalid`);
  return id;
}

const MODIFIERS = new Map([
  ['control', 'Control'], ['ctrl', 'Control'], ['shift', 'Shift'],
  ['alt', 'Alt'], ['option', 'Alt'], ['meta', 'Meta'], ['super', 'Meta'], ['command', 'Meta'], ['cmd', 'Meta'],
]);
const KEYS = new Map([
  ['escape', 'Esc'], ['esc', 'Esc'], ['space', 'Space'], ['enter', 'Enter'], ['return', 'Enter'],
  ['tab', 'Tab'], ['backspace', 'Backspace'], ['delete', 'Delete'], ['insert', 'Insert'],
  ['home', 'Home'], ['end', 'End'], ['pageup', 'PageUp'], ['pagedown', 'PageDown'],
  ['up', 'Up'], ['down', 'Down'], ['left', 'Left'], ['right', 'Right'],
]);

function canonicalKey(token) {
  const lower = token.toLowerCase();
  if (/^[a-z]$/i.test(token)) return token.toUpperCase();
  if (/^\d$/.test(token)) return token;
  if (/^f(?:[1-9]|1\d|2[0-4])$/i.test(token)) return token.toUpperCase();
  const numpad = /^num(?:pad)?([0-9])$/i.exec(token);
  if (numpad) return `Num${numpad[1]}`;
  return KEYS.get(lower) ?? null;
}

function canonicalShortcut(value) {
  boundedText(value, 'Shortcut', 128, true);
  if (value === '') return '';
  const tokens = value.split('+');
  if (tokens.length < 2 || tokens.length > 5 || tokens.some((token) => token.trim() !== token || !token))
    throw new TypeError('Shortcut must include a modifier and key');
  const modifiers = new Set();
  let key = null;
  for (const token of tokens) {
    const lower = token.toLowerCase();
    const modifier = MODIFIERS.get(lower);
    if (modifier) {
      if (modifiers.has(modifier)) throw new TypeError('Shortcut repeats a modifier');
      modifiers.add(modifier);
      continue;
    }
    if (key !== null) throw new TypeError('Shortcut must contain one key');
    key = canonicalKey(token);
    if (!key) throw new TypeError('Shortcut contains an unsupported key');
  }
  if (!key || modifiers.size === 0) throw new TypeError('Shortcut must include a modifier and key');
  return [...['Control', 'Alt', 'Shift', 'Meta'].filter((name) => modifiers.has(name)), key].join('+');
}

function canonicalControlShortcut(value) {
  boundedText(value, 'Control shortcut', 128, true);
  if (value === '') return '';
  if (!value.includes('+')) {
    const key = canonicalKey(value);
    if (key) return key;
  }
  return canonicalShortcut(value);
}

function keySchemeValue(value) {
  if (!KEY_SCHEMES.includes(value)) throw new TypeError('Key scheme is invalid');
  return value;
}

const displayInteger = (value, minimum) => Number.isSafeInteger(value) && value >= minimum &&
  value <= MAX_DISPLAY_COORDINATE;

// A fixed display keeps Electron's display ID plus its last bounds and label,
// so a renumbered monitor can still be matched and a missing one can be named.
function validateOverlayDisplay(value) {
  const keys = plainRecord(value, ['mode', 'id', 'label', 'x', 'y', 'width', 'height'], 'Overlay display');
  if (!OVERLAY_DISPLAY_MODES.includes(value.mode)) throw new TypeError('Overlay display is invalid');
  if (value.mode !== 'fixed') {
    if (keys.length !== 1) throw new TypeError('Overlay display is invalid');
    return { mode: value.mode };
  }
  if (keys.length !== 7 || !Number.isSafeInteger(value.id) || !displayInteger(value.x, -MAX_DISPLAY_COORDINATE) ||
      !displayInteger(value.y, -MAX_DISPLAY_COORDINATE) || !displayInteger(value.width, 1) ||
      !displayInteger(value.height, 1)) throw new TypeError('Overlay display is invalid');
  return { mode: 'fixed', id: value.id, label: trimmedText(value.label, 'Overlay display label', 120),
    x: value.x, y: value.y, width: value.width, height: value.height };
}

function validateOverlay(value, base = DEFAULT_OVERLAY, partial = false) {
  const keys = plainRecord(value, OVERLAY_FIELDS, 'Overlay options');
  if (!partial && OVERLAY_REQUIRED.some((key) => !keys.includes(key)))
    throw new TypeError('Overlay options are incomplete');
  const result = { ...DEFAULT_OVERLAY, ...base };
  result.display = { ...result.display };
  for (const key of keys) {
    if (key === 'shortcut') result.shortcut = canonicalShortcut(value.shortcut);
    else if (key === 'opacity') {
      if (typeof value.opacity !== 'number' || !Number.isFinite(value.opacity) || value.opacity < 0.4 || value.opacity > 1)
        throw new TypeError('Overlay opacity must be between 0.4 and 1');
      result.opacity = value.opacity;
    } else if (key === 'display') result.display = validateOverlayDisplay(value.display);
    else if (key === 'position') {
      if (!OVERLAY_POSITIONS.includes(value.position)) throw new TypeError('Overlay position is invalid');
      result.position = value.position;
    } else if (key === 'size') {
      if (!OVERLAY_SIZES.includes(value.size)) throw new TypeError('Overlay size is invalid');
      result.size = value.size;
    } else {
      if (typeof value[key] !== 'boolean') throw new TypeError(`Overlay ${key} must be boolean`);
      result[key] = value[key];
    }
  }
  return result;
}

function validateControlEdit(value) {
  const keys = plainRecord(value, ['name', 'category', 'hidden'], 'Control edit');
  if (keys.length !== 3 || typeof value.hidden !== 'boolean') throw new TypeError('Control edit is invalid');
  return {
    name: trimmedText(value.name, 'Control name', 80),
    category: trimmedText(value.category, 'Control category', 60),
    hidden: value.hidden,
  };
}

function validateSnapshot(value) {
  const required = ['schema', 'revision', 'favorites', 'shortcuts', 'variants', 'overlay'];
  const keys = plainRecord(value, [...required, 'favoriteGames', 'edits', 'modNames', 'autoRepeat', 'keyScheme',
    'gameKeySchemes'], 'Preferences');
  if (required.some((key) => !keys.includes(key)) || value.schema !== 1 ||
      !Number.isSafeInteger(value.revision) || value.revision < 0)
    throw new TypeError('Preferences schema or revision is invalid');
  if (!Array.isArray(value.favorites) || value.favorites.length > MAX_ENTRIES)
    throw new TypeError('Preferences favorites are invalid');
  const favorites = value.favorites.map((id) => stableId(id, 'Favorite ID'));
  if (new Set(favorites).size !== favorites.length) throw new TypeError('Preferences favorites repeat');
  // Optional since favorite games were added; older files load as no favorite games.
  if (keys.includes('favoriteGames') && (!Array.isArray(value.favoriteGames) ||
      value.favoriteGames.length > MAX_ENTRIES)) throw new TypeError('Preferences favorite games are invalid');
  const favoriteGames = keys.includes('favoriteGames')
    ? value.favoriteGames.map((id) => modTitleId(id, 'Favorite game ID')) : [];
  if (new Set(favoriteGames).size !== favoriteGames.length) throw new TypeError('Preferences favorite games repeat');
  const record = (source, label, readValue, readKey = stableId, limit = MAX_ENTRIES) => {
    const names = plainRecord(source, null, label);
    if (names.length > limit) throw new TypeError(`${label} exceed limit`);
    const output = {};
    for (const key of names) {
      readKey(key, `${label} key`);
      output[key] = readValue(source[key]);
    }
    return output;
  };
  const shortcuts = record(value.shortcuts, 'Shortcuts', canonicalControlShortcut);
  const variants = record(value.variants, 'Variants', (entry) => boundedText(entry, 'Variant', MAX_ID));
  const edits = keys.includes('edits') ? record(value.edits, 'Control edits', validateControlEdit) : {};
  const modNames = keys.includes('modNames') ? record(value.modNames, 'Setup names',
    (entry) => trimmedText(entry, 'Setup name', 160), modTitleId, MAX_MOD_NAMES) : {};
  // Optional since auto-repeat was added; older files load with nothing repeating.
  const autoRepeat = keys.includes('autoRepeat') ? record(value.autoRepeat, 'Auto-repeat', autoRepeatSeconds) : {};
  // Optional since key schemes were added; older files load with function keys.
  const keyScheme = keys.includes('keyScheme') ? keySchemeValue(value.keyScheme) : DEFAULT_KEY_SCHEME;
  const gameKeySchemes = keys.includes('gameKeySchemes')
    ? record(value.gameKeySchemes, 'Game key schemes', keySchemeValue, modTitleId) : {};
  const overlay = validateOverlay(value.overlay);
  if (overlay.shortcut && Object.values(shortcuts).includes(overlay.shortcut))
    throw new TypeError('Overlay shortcut conflicts with a control shortcut');
  return { schema: 1, revision: value.revision, favorites, favoriteGames, shortcuts, variants, edits, modNames,
    autoRepeat, keyScheme, gameKeySchemes, overlay };
}

// One atomic removal of saved settings: a game's "Reset changes" and the
// cleanup of settings whose controls or games left the library. Control IDs
// lose their favorite, key, edit and auto-repeat; titles lose their mod name
// and key scheme, plus store choice and favorite-game star when `library`.
const MAX_FORGET = 4096;
function forgetList(value, label, readId) {
  if (!Array.isArray(value) || value.length > MAX_FORGET) throw new TypeError(`${label} are invalid`);
  const ids = value.map((id) => readId(id, label));
  if (new Set(ids).size !== ids.length) throw new TypeError(`${label} repeat`);
  return new Set(ids);
}

function forgetSettings(command, current) {
  const keys = plainRecord(command, ['kind', 'controls', 'titles', 'library'], 'Forget settings command');
  if (keys.length !== 4 || typeof command.library !== 'boolean') throw new TypeError('Forget settings command is invalid');
  const controls = forgetList(command.controls, 'Forget control IDs', stableId);
  const titles = forgetList(command.titles, 'Forget title IDs', stableId);
  if (controls.size + titles.size === 0) throw new TypeError('Forget settings command is empty');
  const without = (record, ids) => Object.fromEntries(Object.entries(record).filter(([key]) => !ids.has(key)));
  const next = { ...current,
    favorites: current.favorites.filter((id) => !controls.has(id)),
    shortcuts: without(current.shortcuts, controls), edits: without(current.edits, controls),
    autoRepeat: without(current.autoRepeat, controls),
    modNames: without(current.modNames, titles), gameKeySchemes: without(current.gameKeySchemes, titles) };
  if (command.library) {
    next.variants = without(current.variants, titles);
    next.favoriteGames = current.favoriteGames.filter((id) => !titles.has(id));
  }
  return next;
}

// Edit mod › Import setup: one game's display choices from a setup file, in
// one write. The page decides which entries to apply (fill or replace); every
// value is validated exactly as its single-item command would be.
function importSetup(command, current) {
  const keys = plainRecord(command, ['kind', 'titleId', 'modName', 'edits', 'shortcuts'], 'Import setup command');
  if (keys.length !== 5) throw new TypeError('Import setup command is invalid');
  const titleId = modTitleId(command.titleId);
  const editIds = plainRecord(command.edits, null, 'Imported control edits');
  const keyIds = plainRecord(command.shortcuts, null, 'Imported shortcuts');
  if (editIds.length > MAX_ENTRIES || keyIds.length > MAX_ENTRIES) throw new TypeError('Import setup exceeds its limit');
  if (command.modName === null && !editIds.length && !keyIds.length) throw new TypeError('Import setup command is empty');
  const modNames = { ...current.modNames };
  if (command.modName !== null) modNames[titleId] = trimmedText(command.modName, 'Setup name', 160);
  const edits = { ...current.edits };
  for (const id of editIds) edits[stableId(id)] = validateControlEdit(command.edits[id]);
  const shortcuts = { ...current.shortcuts };
  for (const id of keyIds) {
    const value = canonicalControlShortcut(command.shortcuts[id]);
    if (value && value === current.overlay.shortcut) throw new TypeError('Shortcut conflicts with the overlay shortcut');
    shortcuts[stableId(id)] = value;
  }
  if (Object.keys(shortcuts).length > MAX_ENTRIES || Object.keys(edits).length > MAX_ENTRIES)
    throw new TypeError('Import setup limit reached');
  return { ...current, modNames, edits, shortcuts };
}

function autoRepeatSeconds(value) {
  if (!AUTO_REPEAT_SECONDS.includes(value)) throw new TypeError('Auto-repeat interval is invalid');
  return value;
}

function validateCommand(command, current) {
  if (!command || typeof command !== 'object' || Array.isArray(command)) throw new TypeError('Update command is invalid');
  if (command.kind === 'favorite') {
    plainRecord(command, ['kind', 'id', 'value'], 'Favorite command');
    if (Object.keys(command).length !== 3 || typeof command.value !== 'boolean') throw new TypeError('Favorite command is invalid');
    const id = stableId(command.id);
    const favorites = current.favorites.filter((entry) => entry !== id);
    if (command.value) favorites.push(id);
    if (favorites.length > MAX_ENTRIES) throw new TypeError('Favorite limit reached');
    return { ...current, favorites };
  }
  if (command.kind === 'favorite-game') {
    plainRecord(command, ['kind', 'titleId', 'value'], 'Favorite game command');
    if (Object.keys(command).length !== 3 || typeof command.value !== 'boolean')
      throw new TypeError('Favorite game command is invalid');
    const titleId = modTitleId(command.titleId);
    const favoriteGames = current.favoriteGames.filter((entry) => entry !== titleId);
    if (command.value) favoriteGames.push(titleId);
    if (favoriteGames.length > MAX_ENTRIES) throw new TypeError('Favorite game limit reached');
    return { ...current, favoriteGames };
  }
  if (command.kind === 'shortcut') {
    plainRecord(command, ['kind', 'id', 'value'], 'Shortcut command');
    if (Object.keys(command).length !== 3 || !(typeof command.value === 'string' || command.value === null))
      throw new TypeError('Shortcut command is invalid');
    const id = stableId(command.id);
    const shortcuts = { ...current.shortcuts };
    if (command.value === null) delete shortcuts[id];
    else {
      const value = canonicalControlShortcut(command.value);
      if (value && value === current.overlay.shortcut)
        throw new TypeError('Shortcut conflicts with the overlay shortcut');
      shortcuts[id] = value;
    }
    if (Object.keys(shortcuts).length > MAX_ENTRIES) throw new TypeError('Shortcut limit reached');
    return { ...current, shortcuts };
  }
  if (command.kind === 'variant') {
    plainRecord(command, ['kind', 'titleId', 'value'], 'Variant command');
    if (Object.keys(command).length !== 3) throw new TypeError('Variant command is invalid');
    const titleId = stableId(command.titleId, 'Title ID');
    const variant = boundedText(command.value, 'Variant', MAX_ID);
    const variants = { ...current.variants, [titleId]: variant };
    if (Object.keys(variants).length > MAX_ENTRIES) throw new TypeError('Variant limit reached');
    return { ...current, variants };
  }
  if (command.kind === 'control-edit') {
    const keys = plainRecord(command, ['kind', 'id', 'value'], 'Control edit command');
    if (keys.length !== 3) throw new TypeError('Control edit command is invalid');
    const id = stableId(command.id);
    const edits = { ...current.edits };
    if (command.value === null) delete edits[id];
    else edits[id] = command.value;
    return { ...current, edits };
  }
  if (command.kind === 'mod-name') {
    const keys = plainRecord(command, ['kind', 'titleId', 'value'], 'Setup name command');
    if (keys.length !== 3) throw new TypeError('Setup name command is invalid');
    const titleId = modTitleId(command.titleId);
    const modNames = { ...current.modNames };
    if (command.value === null) delete modNames[titleId];
    else modNames[titleId] = command.value;
    return { ...current, modNames };
  }
  if (command.kind === 'auto-repeat') {
    const keys = plainRecord(command, ['kind', 'id', 'value'], 'Auto-repeat command');
    if (keys.length !== 3) throw new TypeError('Auto-repeat command is invalid');
    const id = stableId(command.id);
    const autoRepeat = { ...current.autoRepeat };
    if (command.value === null) delete autoRepeat[id];
    else autoRepeat[id] = autoRepeatSeconds(command.value);
    if (Object.keys(autoRepeat).length > MAX_ENTRIES) throw new TypeError('Auto-repeat limit reached');
    return { ...current, autoRepeat };
  }
  if (command.kind === 'key-scheme') {
    const keys = plainRecord(command, ['kind', 'value'], 'Key scheme command');
    if (keys.length !== 2) throw new TypeError('Key scheme command is invalid');
    return { ...current, keyScheme: keySchemeValue(command.value) };
  }
  if (command.kind === 'game-key-scheme') {
    const keys = plainRecord(command, ['kind', 'titleId', 'value'], 'Game key scheme command');
    if (keys.length !== 3) throw new TypeError('Game key scheme command is invalid');
    const titleId = modTitleId(command.titleId);
    const gameKeySchemes = { ...current.gameKeySchemes };
    if (command.value === null) delete gameKeySchemes[titleId];
    else gameKeySchemes[titleId] = keySchemeValue(command.value);
    if (Object.keys(gameKeySchemes).length > MAX_ENTRIES) throw new TypeError('Game key scheme limit reached');
    return { ...current, gameKeySchemes };
  }
  if (command.kind === 'overlay') {
    plainRecord(command, ['kind', 'value'], 'Overlay command');
    if (Object.keys(command).length !== 2) throw new TypeError('Overlay command is invalid');
    const overlay = validateOverlay(command.value, current.overlay, true);
    if (overlay.shortcut && Object.values(current.shortcuts).includes(overlay.shortcut))
      throw new TypeError('Overlay shortcut conflicts with a control shortcut');
    return { ...current, overlay };
  }
  if (command.kind === 'forget-settings') return forgetSettings(command, current);
  if (command.kind === 'import-setup') return importSetup(command, current);
  throw new TypeError('Unknown preferences update kind');
}

async function ensureRoot(root) {
  const info = await fs.lstat(root);
  if (!info.isDirectory() || info.isSymbolicLink() || path.relative(root, await fs.realpath(root)) !== '')
    throw new Error('Preferences root is unsafe');
}

const PREFERENCES_FILE = Object.freeze({ maximum: MAX_BYTES, empty: defaults, validate: (value) => validateSnapshot(value),
  temporary: '.library-preferences-' });

async function readExisting(root, filename, kind = PREFERENCES_FILE) {
  await ensureRoot(root);
  let info;
  try { info = await fs.lstat(filename); }
  catch (error) { if (error.code === 'ENOENT') return kind.empty(); throw error; }
  if (!info.isFile() || info.isSymbolicLink() || info.nlink !== 1 || info.size === 0 || info.size > kind.maximum ||
      path.relative(filename, await fs.realpath(filename)) !== '') throw new Error('Preferences file is unsafe');
  const handle = await fs.open(filename, constants.O_RDONLY | (constants.O_NOFOLLOW || 0));
  try {
    const bytes = await handle.readFile();
    if (bytes.length === 0 || bytes.length > kind.maximum) throw new Error('Preferences file size is invalid');
    return kind.validate(JSON.parse(bytes.toString('utf8')));
  } finally { await handle.close(); }
}

async function atomicWrite(root, filename, snapshot, replace, kind = PREFERENCES_FILE) {
  const bytes = Buffer.from(`${JSON.stringify(snapshot, null, 2)}\n`, 'utf8');
  if (bytes.length > kind.maximum) throw new Error('Preferences exceed size limit');
  await ensureRoot(root);
  try {
    const existing = await fs.lstat(filename);
    if (!existing.isFile() || existing.isSymbolicLink() || existing.nlink !== 1 ||
        path.relative(filename, await fs.realpath(filename)) !== '') throw new Error('Preferences file is unsafe');
  } catch (error) { if (error.code !== 'ENOENT') throw error; }
  const temporary = path.join(root, `${kind.temporary}${randomUUID()}.tmp`);
  let handle;
  try {
    handle = await fs.open(temporary, 'wx', 0o600);
    await handle.writeFile(bytes);
    await handle.sync();
    await handle.close();
    handle = null;
    await ensureRoot(root);
    // Recheck the destination immediately before replacement.
    try {
      const latest = await fs.lstat(filename);
      if (!latest.isFile() || latest.isSymbolicLink() || latest.nlink !== 1)
        throw new Error('Preferences file changed unsafely');
    } catch (error) { if (error.code !== 'ENOENT') throw error; }
    await replace(temporary, filename);
  } finally {
    await handle?.close().catch(() => {});
    await fs.unlink(temporary).catch((error) => { if (error.code !== 'ENOENT') throw error; });
  }
}

function clone(snapshot) { return JSON.parse(JSON.stringify(snapshot)); }

function createControlsStore(root, options = {}) {
  const absoluteRoot = path.resolve(root);
  const filename = path.join(absoluteRoot, FILE);
  const replace = options.replace ?? fs.rename;
  if (typeof replace !== 'function') throw new TypeError('Preferences replace operation is invalid');
  let queue = Promise.resolve();
  const serialize = (operation) => {
    const next = queue.then(operation);
    queue = next.catch(() => {});
    return next;
  };
  return Object.freeze({
    preferences: () => serialize(async () => clone(await readExisting(absoluteRoot, filename))),
    update: (command, beforeCommit) => serialize(async () => {
      const current = await readExisting(absoluteRoot, filename);
      const candidate = validateSnapshot(validateCommand(command, current));
      if (candidate.revision >= Number.MAX_SAFE_INTEGER) throw new Error('Preferences revision exhausted');
      candidate.revision++;
      if (beforeCommit !== undefined) {
        if (typeof beforeCommit !== 'function') throw new TypeError('Preferences commit guard is invalid');
        await beforeCommit();
      }
      await atomicWrite(absoluteRoot, filename, candidate, replace);
      return clone(candidate);
    }),
  });
}

// ---------------------------------------------------------------------------
// Mod layouts: `.workbench/mod-layouts.json`, separate from preferences so an
// older Tweakloom keeps reading its preferences. Per game: an optional "My
// setup" (ordered sections of control IDs) and value presets per control.
// Entries hold stable IDs only. Origin, review status and runtime
// availability are never stored here; the library derives them from the
// catalog each time, so arranging controls cannot relabel third-party code.
// IDs that disappear after a library sync stay until the user removes them.
const LAYOUTS_FILE_NAME = 'mod-layouts.json';
const LAYOUTS_SCHEMA = 1;
const LAYOUT_LIMITS = Object.freeze({ bytes: 512 * 1024, games: 512, sections: 32, entries: 512, presets: 8,
  presetControls: 256, sectionLabel: 60, presetLabel: 40, value: 1e15 });
const LAYOUT_VIEWS = Object.freeze(['setup', 'all']);

function layoutDefaults() { return { schema: LAYOUTS_SCHEMA, revision: 0, games: {} }; }

function layoutError(code, message) { return Object.assign(new Error(message), { code }); }

function presetList(value, label = 'Presets') {
  if (!Array.isArray(value) || value.length === 0 || value.length > LAYOUT_LIMITS.presets)
    throw new TypeError(`${label} are invalid`);
  const seen = new Set();
  return value.map((preset) => {
    plainRecord(preset, ['label', 'value'], 'Preset');
    if (Object.keys(preset).length !== 2 || typeof preset.value !== 'number' || !Number.isFinite(preset.value) ||
        Math.abs(preset.value) > LAYOUT_LIMITS.value) throw new TypeError('Preset is invalid');
    const text = trimmedText(preset.label, 'Preset label', LAYOUT_LIMITS.presetLabel);
    if (seen.has(text)) throw new TypeError('Preset labels repeat');
    seen.add(text);
    return { label: text, value: Object.is(preset.value, -0) ? 0 : preset.value };
  });
}

function setupValue(value) {
  plainRecord(value, ['view', 'sections'], 'Setup');
  if (Object.keys(value).length !== 2 || !LAYOUT_VIEWS.includes(value.view) || !Array.isArray(value.sections) ||
      value.sections.length > LAYOUT_LIMITS.sections) throw new TypeError('Setup is invalid');
  const sectionIds = new Set();
  const controls = new Set();
  const sections = value.sections.map((section) => {
    plainRecord(section, ['id', 'label', 'controls'], 'Setup section');
    if (Object.keys(section).length !== 3 || typeof section.id !== 'string' || !/^s[0-9]{1,6}$/.test(section.id) ||
        sectionIds.has(section.id) || !Array.isArray(section.controls)) throw new TypeError('Setup section is invalid');
    sectionIds.add(section.id);
    const entries = section.controls.map((entry) => {
      plainRecord(entry, ['id'], 'Setup control');
      if (Object.keys(entry).length !== 1) throw new TypeError('Setup control is invalid');
      const id = stableId(entry.id, 'Setup control ID');
      if (controls.has(id)) throw new TypeError('Setup control repeats');
      controls.add(id);
      return { id };
    });
    if (controls.size > LAYOUT_LIMITS.entries) throw new TypeError('Setup exceeds its control limit');
    return { id: section.id, label: trimmedText(section.label, 'Setup section label', LAYOUT_LIMITS.sectionLabel),
      controls: entries };
  });
  return { view: value.view, sections };
}

function validateGameLayout(value) {
  const keys = plainRecord(value, ['setup', 'presets'], 'Game layout');
  if (keys.length === 0) throw new TypeError('Game layout is empty');
  const game = {};
  if (keys.includes('setup')) game.setup = setupValue(value.setup);
  if (keys.includes('presets')) {
    const names = plainRecord(value.presets, null, 'Game presets');
    if (names.length === 0 || names.length > LAYOUT_LIMITS.presetControls) throw new TypeError('Game presets are invalid');
    game.presets = {};
    for (const id of names) game.presets[stableId(id, 'Preset control ID')] = presetList(value.presets[id]);
  }
  return game;
}

function validateLayouts(value) {
  if (value && typeof value === 'object' && Number.isSafeInteger(value.schema) && value.schema > LAYOUTS_SCHEMA)
    throw layoutError('LAYOUTS_NEWER', 'Saved layouts come from a newer Tweakloom');
  const keys = plainRecord(value, ['schema', 'revision', 'games'], 'Layouts');
  if (keys.length !== 3 || value.schema !== LAYOUTS_SCHEMA || !Number.isSafeInteger(value.revision) || value.revision < 0)
    throw new TypeError('Layouts schema or revision is invalid');
  const titles = plainRecord(value.games, null, 'Layout games');
  if (titles.length > LAYOUT_LIMITS.games) throw new TypeError('Layout games exceed limit');
  const games = {};
  for (const titleId of titles) games[stableId(titleId, 'Layout title ID')] = validateGameLayout(value.games[titleId]);
  return { schema: LAYOUTS_SCHEMA, revision: value.revision, games };
}

function withGame(current, titleId, change) {
  const games = { ...current.games };
  const next = change(games[titleId] ? { ...games[titleId] } : {});
  if (Object.keys(next).length) games[titleId] = next;
  else delete games[titleId];
  return { ...current, games };
}

function validateLayoutCommand(command, current) {
  if (!command || typeof command !== 'object' || Array.isArray(command)) throw new TypeError('Layout command is invalid');
  if (command.kind === 'setup') {
    const keys = plainRecord(command, ['kind', 'titleId', 'value'], 'Setup command');
    if (keys.length !== 3) throw new TypeError('Setup command is invalid');
    const titleId = stableId(command.titleId, 'Title ID');
    const value = command.value === null ? null : setupValue(command.value);
    return withGame(current, titleId, (game) => {
      if (value === null) delete game.setup;
      else game.setup = value;
      return game;
    });
  }
  if (command.kind === 'setup-view') {
    const keys = plainRecord(command, ['kind', 'titleId', 'value'], 'Setup view command');
    if (keys.length !== 3 || !LAYOUT_VIEWS.includes(command.value)) throw new TypeError('Setup view command is invalid');
    const titleId = stableId(command.titleId, 'Title ID');
    if (!current.games[titleId]?.setup) throw new TypeError('Setup view needs a saved setup');
    return withGame(current, titleId, (game) => ({ ...game, setup: { ...game.setup, view: command.value } }));
  }
  if (command.kind === 'presets') {
    const keys = plainRecord(command, ['kind', 'titleId', 'id', 'value'], 'Presets command');
    if (keys.length !== 4) throw new TypeError('Presets command is invalid');
    const titleId = stableId(command.titleId, 'Title ID');
    const id = stableId(command.id, 'Preset control ID');
    const value = command.value === null ? null : presetList(command.value);
    return withGame(current, titleId, (game) => {
      const presets = { ...game.presets };
      if (value === null) delete presets[id];
      else presets[id] = value;
      if (Object.keys(presets).length) game.presets = presets;
      else delete game.presets;
      return game;
    });
  }
  if (command.kind === 'forget') {
    const keys = plainRecord(command, ['kind', 'controls', 'titles'], 'Forget layouts command');
    if (keys.length !== 3) throw new TypeError('Forget layouts command is invalid');
    const controls = forgetList(command.controls, 'Forget control IDs', stableId);
    const titles = forgetList(command.titles, 'Forget title IDs', stableId);
    if (controls.size + titles.size === 0) throw new TypeError('Forget layouts command is empty');
    const games = {};
    for (const [titleId, game] of Object.entries(current.games)) {
      if (titles.has(titleId)) continue;
      const next = {};
      if (game.setup) next.setup = { ...game.setup, sections: game.setup.sections.map((section) => ({
        ...section, controls: section.controls.filter((entry) => !controls.has(entry.id)) })) };
      const presets = Object.fromEntries(Object.entries(game.presets ?? {}).filter(([id]) => !controls.has(id)));
      if (Object.keys(presets).length) next.presets = presets;
      if (Object.keys(next).length) games[titleId] = next;
    }
    return { ...current, games };
  }
  if (command.kind === 'import') {
    // Edit mod › Import setup: a whole setup (or null to keep yours) plus saved values per control.
    const keys = plainRecord(command, ['kind', 'titleId', 'setup', 'presets'], 'Import layouts command');
    if (keys.length !== 4) throw new TypeError('Import layouts command is invalid');
    const titleId = stableId(command.titleId, 'Title ID');
    const setup = command.setup === null ? null : setupValue(command.setup);
    const ids = plainRecord(command.presets, null, 'Imported presets');
    if (ids.length > LAYOUT_LIMITS.presetControls) throw new TypeError('Imported presets exceed limit');
    if (setup === null && !ids.length) throw new TypeError('Import layouts command is empty');
    const presets = {};
    for (const id of ids) presets[stableId(id, 'Preset control ID')] = presetList(command.presets[id]);
    return withGame(current, titleId, (game) => {
      if (setup) game.setup = setup;
      if (ids.length) game.presets = { ...game.presets, ...presets };
      return game;
    });
  }
  throw new TypeError('Unknown layout update kind');
}

// ---------------------------------------------------------------------------
// Setup files (Edit mod › Export setup / Import setup): one game's display
// choices for sharing. Only stable control IDs and display text travel: mod
// name, per-control name/section/hidden and key, My setup sections and saved
// values. No code, paths, store choice, origin or review status, so a shared
// file can never make third-party controls look like anyone's own.
const SETUP_FORMAT = 'tweakloom-setup';
const SETUP_SCHEMA = 1;
const SETUP_MAX_BYTES = 256 * 1024;

function validateSetupDocument(value) {
  if (value && typeof value === 'object' && value.format === SETUP_FORMAT && Number.isSafeInteger(value.schema) &&
      value.schema > SETUP_SCHEMA) throw layoutError('SETUP_NEWER', 'Setup file comes from a newer Tweakloom');
  const keys = plainRecord(value, ['format', 'schema', 'game', 'modName', 'controls', 'setup', 'presets'], 'Setup file');
  if (value.format !== SETUP_FORMAT || value.schema !== SETUP_SCHEMA || !keys.includes('game') || !keys.includes('controls'))
    throw new TypeError('Setup file is invalid');
  plainRecord(value.game, ['id', 'name'], 'Setup game');
  if (Object.keys(value.game).length !== 2) throw new TypeError('Setup game is invalid');
  const document = { format: SETUP_FORMAT, schema: SETUP_SCHEMA,
    game: { id: modTitleId(value.game.id, 'Setup game ID'), name: trimmedText(value.game.name, 'Setup game name', MAX_TEXT) },
    controls: {} };
  if (keys.includes('modName')) document.modName = trimmedText(value.modName, 'Setup name', 160);
  const ids = plainRecord(value.controls, null, 'Setup controls');
  if (ids.length > MAX_ENTRIES) throw new TypeError('Setup controls exceed limit');
  for (const id of ids) {
    const entry = value.controls[id];
    const fields = plainRecord(entry, ['edit', 'shortcut'], 'Setup control');
    if (!fields.length) throw new TypeError('Setup control is empty');
    const control = {};
    if (fields.includes('edit')) control.edit = validateControlEdit(entry.edit);
    if (fields.includes('shortcut')) control.shortcut = canonicalControlShortcut(entry.shortcut);
    document.controls[stableId(id, 'Setup control ID')] = control;
  }
  if (keys.includes('setup')) {
    plainRecord(value.setup, ['sections'], 'Setup layout');
    if (Object.keys(value.setup).length !== 1 || !Array.isArray(value.setup.sections) ||
        value.setup.sections.length > LAYOUT_LIMITS.sections) throw new TypeError('Setup layout is invalid');
    const seen = new Set();
    document.setup = { sections: value.setup.sections.map((section) => {
      plainRecord(section, ['label', 'controls'], 'Setup section');
      if (Object.keys(section).length !== 2 || !Array.isArray(section.controls)) throw new TypeError('Setup section is invalid');
      const controls = section.controls.map((id) => {
        const control = stableId(id, 'Setup control ID');
        if (seen.has(control)) throw new TypeError('Setup control repeats');
        seen.add(control);
        return control;
      });
      if (seen.size > LAYOUT_LIMITS.entries) throw new TypeError('Setup exceeds its control limit');
      return { label: trimmedText(section.label, 'Setup section label', LAYOUT_LIMITS.sectionLabel), controls };
    }) };
  }
  if (keys.includes('presets')) {
    const names = plainRecord(value.presets, null, 'Setup presets');
    if (names.length > LAYOUT_LIMITS.presetControls) throw new TypeError('Setup presets exceed limit');
    document.presets = {};
    for (const id of names) document.presets[stableId(id, 'Preset control ID')] = presetList(value.presets[id]);
  }
  return document;
}

const LAYOUTS_FILE = Object.freeze({ maximum: LAYOUT_LIMITS.bytes, empty: layoutDefaults,
  validate: (value) => validateLayouts(value), temporary: '.mod-layouts-' });

function createLayoutsStore(root, options = {}) {
  const absoluteRoot = path.resolve(root);
  const filename = path.join(absoluteRoot, LAYOUTS_FILE_NAME);
  const replace = options.replace ?? fs.rename;
  if (typeof replace !== 'function') throw new TypeError('Layouts replace operation is invalid');
  let queue = Promise.resolve();
  const serialize = (operation) => {
    const next = queue.then(operation);
    queue = next.catch(() => {});
    return next;
  };
  return Object.freeze({
    layouts: () => serialize(async () => clone(await readExisting(absoluteRoot, filename, LAYOUTS_FILE))),
    // A newer-schema or unreadable file is never overwritten: reading it fails first.
    update: (command) => serialize(async () => {
      const current = await readExisting(absoluteRoot, filename, LAYOUTS_FILE);
      const candidate = validateLayouts(validateLayoutCommand(command, current));
      if (candidate.revision >= Number.MAX_SAFE_INTEGER) throw new Error('Layouts revision exhausted');
      candidate.revision++;
      await atomicWrite(absoluteRoot, filename, candidate, replace, LAYOUTS_FILE);
      return clone(candidate);
    }),
  });
}

module.exports = Object.freeze({ createControlsStore, defaults, canonicalShortcut, canonicalControlShortcut, validateSnapshot,
  MAX_BYTES, MAX_ENTRIES, DEFAULT_OVERLAY, OVERLAY_POSITIONS, OVERLAY_SIZES,
  createLayoutsStore, layoutDefaults, validateLayouts, LAYOUT_LIMITS, LAYOUTS_FILE_NAME,
  validateSetupDocument, SETUP_FORMAT, SETUP_MAX_BYTES });
