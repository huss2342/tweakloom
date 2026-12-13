'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const { fixtureTempDirectory } = require('./fixture-temp.cjs');
const path = require('node:path');
const { createControlsStore, defaults, canonicalShortcut, canonicalControlShortcut, validateSnapshot,
  MAX_BYTES, MAX_ENTRIES } = require('../desktop/controls-store.cjs');

async function fixture(t) {
  const root = await fs.mkdtemp(path.join(fixtureTempDirectory(), 'tweakloom-controls-store-'));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  return { root, store: createControlsStore(root) };
}

test('preference snapshot starts at schema v1 defaults and persists bounded updates', async (t) => {
  const f = await fixture(t);
  assert.deepEqual(await f.store.preferences(), defaults());
  const first = await f.store.update({ kind: 'favorite', id: 'opaque|fixture', value: true });
  assert.equal(first.revision, 1);
  assert.deepEqual(first.favorites, ['opaque|fixture']);
  await f.store.update({ kind: 'shortcut', id: 'opaque|fixture', value: 'ctrl+shift+f8' });
  await f.store.update({ kind: 'variant', titleId: 'fixture-title', value: 'demo-variant' });
  const reopened = createControlsStore(f.root);
  const snapshot = await reopened.preferences();
  assert.deepEqual(snapshot.favorites, ['opaque|fixture']);
  assert.equal(snapshot.shortcuts['opaque|fixture'], 'Control+Shift+F8');
  assert.equal(snapshot.variants['fixture-title'], 'demo-variant');
  assert.equal(snapshot.revision, 3);
});

test('schema v1 preferences without edits load and retain their existing values', async (t) => {
  const f = await fixture(t);
  const legacy = {
    schema: 1, revision: 4, favorites: ['fixture|control'], shortcuts: { 'fixture|control': 'F8' },
    variants: { 'fixture-title': 'demo-variant' },
    overlay: { shortcut: 'Control+Shift+O', opacity: 0.8, alwaysOnTop: false, favoritesOnly: true },
  };
  const filename = path.join(f.root, 'library-preferences.json');
  const initial = JSON.stringify(legacy);
  await fs.writeFile(filename, initial);
  // Later optional fields load with defaults; saved values and per-control keys are kept.
  const added = { favoriteGames: [], edits: {}, modNames: {}, autoRepeat: {}, keyScheme: 'function', gameKeySchemes: {} };
  const overlayDefaults = { display: { mode: 'app' }, position: 'top-right', size: 'normal', autoShow: false };
  assert.deepEqual(await f.store.preferences(), { ...legacy, ...added, overlay: { ...legacy.overlay, ...overlayDefaults } });
  assert.equal(await fs.readFile(filename, 'utf8'), initial);

  const expected = { ...legacy, revision: 5, ...added,
    overlay: { ...legacy.overlay, ...overlayDefaults, opacity: 0.7 } };
  assert.deepEqual(await f.store.update({ kind: 'overlay', value: { opacity: 0.7 } }), expected);
  assert.deepEqual(await createControlsStore(f.root).preferences(), expected);
});

test('key schemes default to function keys, persist globally and per game, and leave saved keys alone', async (t) => {
  const f = await fixture(t);
  assert.equal((await f.store.preferences()).keyScheme, 'function');
  await f.store.update({ kind: 'shortcut', id: 'ref:1:god', value: 'Num5' });
  const global = await f.store.update({ kind: 'key-scheme', value: 'numpad' });
  assert.equal(global.keyScheme, 'numpad');
  await f.store.update({ kind: 'game-key-scheme', titleId: 'demo-game', value: 'trainer' });
  const game = await f.store.update({ kind: 'game-key-scheme', titleId: 'second-game', value: 'function' });
  assert.deepEqual(game.gameKeySchemes, { 'demo-game': 'trainer', 'second-game': 'function' });
  assert.deepEqual(game.shortcuts, { 'ref:1:god': 'Num5' });
  const reopened = await createControlsStore(f.root).preferences();
  assert.equal(reopened.keyScheme, 'numpad');
  assert.deepEqual(reopened.gameKeySchemes, { 'demo-game': 'trainer', 'second-game': 'function' });
  const reset = await f.store.update({ kind: 'game-key-scheme', titleId: 'demo-game', value: null });
  assert.deepEqual(reset.gameKeySchemes, { 'second-game': 'function' });
  for (const command of [
    { kind: 'key-scheme', value: 'arrows' }, { kind: 'key-scheme', value: null }, { kind: 'key-scheme' },
    { kind: 'key-scheme', value: 'numpad', extra: true },
    { kind: 'game-key-scheme', titleId: 'demo-game', value: 'Numpad' },
    { kind: 'game-key-scheme', titleId: 'Demo Game', value: 'numpad' },
    { kind: 'game-key-scheme', titleId: '__proto__', value: 'numpad' },
    { kind: 'game-key-scheme', titleId: 'demo-game' },
  ]) await assert.rejects(f.store.update(command), /scheme|Title ID|invalid/i, JSON.stringify(command));
  for (const patch of [{ keyScheme: 'fkeys' }, { keyScheme: 1 }, { gameKeySchemes: [] },
    { gameKeySchemes: { 'demo-game': 'all' } }, { gameKeySchemes: { 'Demo': 'numpad' } }])
    assert.throws(() => validateSnapshot({ ...defaults(), ...patch }), /scheme|Title ID|object/i, JSON.stringify(patch));
});

test('overlay display, position, size and auto-show validate strictly and merge into saved options', async (t) => {
  const f = await fixture(t);
  const fixed = { mode: 'fixed', id: 2779098405, label: 'Display 2 · Fixture panel · 2560×1440 · right',
    x: 1920, y: 0, width: 1707, height: 960 };
  const saved = await f.store.update({ kind: 'overlay', value: { display: fixed, position: 'bottom-left',
    size: 'large', autoShow: true } });
  assert.deepEqual(saved.overlay, { shortcut: 'Control+Shift+O', opacity: 0.92, alwaysOnTop: true, favoritesOnly: false,
    display: fixed, position: 'bottom-left', size: 'large', autoShow: true });
  const pointer = await f.store.update({ kind: 'overlay', value: { display: { mode: 'pointer' } } });
  assert.deepEqual(pointer.overlay.display, { mode: 'pointer' });
  assert.equal(pointer.overlay.size, 'large');
  for (const value of [
    { display: { mode: 'game' } }, { display: { mode: 'primary', id: 1 } }, { display: 'primary' },
    { display: { ...fixed, id: 1.5 } }, { display: { ...fixed, width: 0 } }, { display: { ...fixed, x: 1e7 } },
    { display: { ...fixed, label: '' } }, { display: { ...fixed, label: 'Display\n2' } },
    { display: { mode: 'fixed', id: 1 } }, { display: { ...fixed, path: 'C:\\display' } },
    { position: 'center' }, { size: 'huge' }, { autoShow: 'yes' }, { clickThrough: true },
  ]) await assert.rejects(f.store.update({ kind: 'overlay', value }), /Overlay|label|unknown/i, JSON.stringify(value));
  assert.deepEqual((await f.store.preferences()).overlay.display, { mode: 'pointer' });
});

test('auto-repeat intervals persist per control ID, replace, reset with null and keep other preferences', async (t) => {
  const f = await fixture(t);
  await f.store.update({ kind: 'favorite', id: 'ref:1:add-hp', value: true });
  const first = await f.store.update({ kind: 'auto-repeat', id: 'ref:1:add-hp', value: 1 });
  assert.deepEqual(first.autoRepeat, { 'ref:1:add-hp': 1 });
  await f.store.update({ kind: 'auto-repeat', id: 'ref:1:refill', value: 30 });
  const replaced = await f.store.update({ kind: 'auto-repeat', id: 'ref:1:add-hp', value: 5 });
  assert.deepEqual(replaced.autoRepeat, { 'ref:1:add-hp': 5, 'ref:1:refill': 30 });
  const reopened = await createControlsStore(f.root).preferences();
  assert.deepEqual(reopened.autoRepeat, { 'ref:1:add-hp': 5, 'ref:1:refill': 30 });
  assert.deepEqual(reopened.favorites, ['ref:1:add-hp']);
  const reset = await f.store.update({ kind: 'auto-repeat', id: 'ref:1:add-hp', value: null });
  assert.deepEqual(reset.autoRepeat, { 'ref:1:refill': 30 });
  assert.deepEqual((await f.store.update({ kind: 'auto-repeat', id: 'ref:1:absent', value: null })).autoRepeat,
    { 'ref:1:refill': 30 });
});

test('auto-repeat commands and snapshots reject unsupported intervals, keys and extra fields', async (t) => {
  const f = await fixture(t);
  for (const command of [
    { kind: 'auto-repeat', id: 'ref:1:add-hp', value: 3 },
    { kind: 'auto-repeat', id: 'ref:1:add-hp', value: '1' },
    { kind: 'auto-repeat', id: 'ref:1:add-hp', value: 0 },
    { kind: 'auto-repeat', id: 'ref:1:add-hp', value: 1.5 },
    { kind: 'auto-repeat', id: 'ref:1:add-hp' },
    { kind: 'auto-repeat', id: 'ref:1:add-hp', value: 1, extra: true },
    { kind: 'auto-repeat', id: '__proto__', value: 1 },
    { kind: 'auto-repeat', id: '', value: 1 },
  ]) await assert.rejects(f.store.update(command), /auto-repeat|ID|invalid|reserved/i, JSON.stringify(command));
  assert.deepEqual(await f.store.preferences(), defaults());
  for (const autoRepeat of [null, [], { 'ref:1:add-hp': 4 }, { 'ref:1:add-hp': '1' }, { constructor: 1 }])
    assert.throws(() => validateSnapshot({ ...defaults(), autoRepeat }), /auto-repeat|reserved|object/i);
  assert.throws(() => validateSnapshot({ ...defaults(), autoRepeat: Object.fromEntries(
    Array.from({ length: MAX_ENTRIES + 1 }, (_, index) => [`ref:1:control-${index}`, 1])) }), /limit/i);
});

test('favorite games persist by title ID, de-duplicate, and keep other preferences', async (t) => {
  const f = await fixture(t);
  await f.store.update({ kind: 'favorite', id: 'fixture|control', value: true });
  await f.store.update({ kind: 'favorite-game', titleId: 'demo-game', value: true });
  await f.store.update({ kind: 'favorite-game', titleId: 'second-game', value: true });
  const repeated = await f.store.update({ kind: 'favorite-game', titleId: 'demo-game', value: true });
  assert.deepEqual(repeated.favoriteGames, ['second-game', 'demo-game']);
  assert.deepEqual(repeated.favorites, ['fixture|control']);
  const reopened = createControlsStore(f.root);
  assert.deepEqual((await reopened.preferences()).favoriteGames, ['second-game', 'demo-game']);
  const removed = await reopened.update({ kind: 'favorite-game', titleId: 'second-game', value: false });
  assert.deepEqual(removed.favoriteGames, ['demo-game']);
  assert.equal(removed.revision, 5);
  const absent = await reopened.update({ kind: 'favorite-game', titleId: 'never-added', value: false });
  assert.deepEqual(absent.favoriteGames, ['demo-game']);
});

test('favorite game commands and snapshots reject malformed IDs, values and extra fields', async (t) => {
  const f = await fixture(t);
  for (const titleId of ['__proto__', 'Demo-Game', 'demo game', 'demo--game', '-demo', 'demo-', '', 'a'.repeat(129),
    'demo\ngame', 'C:\\games', 7, null])
    await assert.rejects(f.store.update({ kind: 'favorite-game', titleId, value: true }), /Title ID/);
  for (const command of [
    { kind: 'favorite-game', titleId: 'demo-game', value: 'true' },
    { kind: 'favorite-game', titleId: 'demo-game' },
    { kind: 'favorite-game', titleId: 'demo-game', value: true, path: 'C:\\secret' },
    { kind: 'favorite-game', id: 'demo-game', value: true },
  ]) await assert.rejects(f.store.update(command));
  for (const favoriteGames of [null, {}, 'demo-game', ['Demo'], ['demo-game', 'demo-game'], ['__proto__'], [1]])
    assert.throws(() => validateSnapshot({ ...defaults(), favoriteGames }), /favorite game/i);
  assert.throws(() => validateSnapshot({ ...defaults(),
    favoriteGames: Array.from({ length: MAX_ENTRIES + 1 }, (_, index) => `game-${index}`) }), /favorite games/i);
  assert.deepEqual(await f.store.preferences(), defaults());
});

test('favorite games obey the shared entry limit and can still be removed at capacity', async (t) => {
  const f = await fixture(t);
  const favoriteGames = Array.from({ length: MAX_ENTRIES }, (_, index) => `game-${index}`);
  await fs.writeFile(path.join(f.root, 'library-preferences.json'), JSON.stringify({ ...defaults(), favoriteGames }));
  await assert.rejects(f.store.update({ kind: 'favorite-game', titleId: 'one-more', value: true }), /limit/i);
  const readded = await f.store.update({ kind: 'favorite-game', titleId: 'game-0', value: true });
  assert.equal(readded.favoriteGames.length, MAX_ENTRIES);
  assert.equal(readded.favoriteGames.at(-1), 'game-0');
  const removed = await f.store.update({ kind: 'favorite-game', titleId: 'game-1', value: false });
  assert.equal(removed.favoriteGames.length, MAX_ENTRIES - 1);
});

test('setup name is stored once per game and can reset without touching control edits', async (t) => {
  const f = await fixture(t);
  await f.store.update({ kind: 'control-edit', id: 'ref:fixture', value: { name: 'Health', category: 'Player', hidden: false } });
  const command = { kind: 'mod-name', titleId: 'prototype', value: '  Project  ' };
  await f.store.update(command);
  const reopened = createControlsStore(f.root);
  assert.deepEqual((await reopened.preferences()).modNames, { prototype: 'Project' });
  await assert.rejects(reopened.update({ ...command, titleId: '__proto__' }), /Title ID/);
  for (const value of ['', ' ', 'Line\nBreak', 'x'.repeat(161), false]) {
    await assert.rejects(reopened.update({ ...command, value }), /Setup name/);
  }
  const restored = await reopened.update({ ...command, value: null });
  assert.deepEqual(restored.modNames, {});
  assert.equal(restored.edits['ref:fixture'].name, 'Health');
});

test('control edits persist trimmed labels and visibility, replace by ID, and reset with null', async (t) => {
  const f = await fixture(t);
  const id = 'fixture|control';
  assert.deepEqual((await f.store.preferences()).edits, {});
  await f.store.update({ kind: 'favorite', id, value: true });
  const first = await f.store.update({ kind: 'control-edit', id,
    value: { name: '  Health & Shields  ', category: '  Player  ', hidden: true } });
  assert.deepEqual(first.edits, { [id]: { name: 'Health & Shields', category: 'Player', hidden: true } });
  assert.deepEqual(await createControlsStore(f.root).preferences(), first);

  const value = { name: 'R', category: 'S', hidden: false };
  await f.store.update({ kind: 'control-edit', id, value });
  await f.store.update({ kind: 'control-edit', id: 'another-control', value });
  const reopened = createControlsStore(f.root);
  assert.deepEqual((await reopened.preferences()).edits, { [id]: value, 'another-control': value });
  const reset = await reopened.update({ kind: 'control-edit', id, value: null });
  assert.deepEqual(reset.edits, { 'another-control': value });
  assert.deepEqual(reset.favorites, [id]);
  assert.equal(reset.revision, 5);
  assert.deepEqual(await f.store.preferences(), reset);
});

test('control edit commands and snapshots reject malformed edits', async (t) => {
  const f = await fixture(t);
  const id = 'fixture|control';
  const value = { name: 'Health', category: 'Player', hidden: false };
  for (const invalid of [[], { name: 'Health', category: 'Player' }, { ...value, extra: true },
    { ...value, name: '   ' }, { ...value, name: 'x'.repeat(81) }, { ...value, name: 'a\nb' },
    { ...value, name: 1 }, { ...value, category: '' }, { ...value, category: 'x'.repeat(61) },
    { ...value, category: 'a\0b' }, { ...value, hidden: 'false' }]) {
    await assert.rejects(f.store.update({ kind: 'control-edit', id, value: invalid }));
    assert.throws(() => validateSnapshot({ ...defaults(), edits: { [id]: invalid } }));
  }
  for (const invalid of ['__proto__', 'constructor', 'prototype', '', 'x'.repeat(129), 'a\nb']) {
    await assert.rejects(f.store.update({ kind: 'control-edit', id: invalid, value }));
    assert.throws(() => validateSnapshot({ ...defaults(), edits: { [invalid]: value } }));
  }
  await assert.rejects(f.store.update({ kind: 'control-edit', id }));
  await assert.rejects(f.store.update({ kind: 'control-edit', id, value, extra: true }));
  for (const edits of [null, [], { [id]: null }])
    assert.throws(() => validateSnapshot({ ...defaults(), edits }));
  assert.deepEqual(await f.store.preferences(), defaults());
});

test('control edits obey the existing entry limit and can replace entries at capacity', async (t) => {
  const f = await fixture(t);
  const value = { name: 'N', category: 'C', hidden: true };
  const edits = Object.fromEntries(Array.from({ length: MAX_ENTRIES }, (_, index) => [`fixture-${index}`, value]));
  const filename = path.join(f.root, 'library-preferences.json');
  await fs.writeFile(filename, JSON.stringify({ ...defaults(), edits }));
  await assert.rejects(f.store.update({ kind: 'control-edit', id: 'new-control', value }), /limit/i);
  assert.throws(() => validateSnapshot({ ...defaults(), edits: { ...edits, 'new-control': value } }), /limit/i);
  const updated = await f.store.update({ kind: 'control-edit', id: 'fixture-0', value: { ...value, hidden: false } });
  assert.equal(Object.keys(updated.edits).length, MAX_ENTRIES);
  assert.equal(updated.edits['fixture-0'].hidden, false);
  assert.equal(updated.revision, 1);
});

test('control edits obey the snapshot byte limit and preserve saved bytes on overflow', async (t) => {
  const f = await fixture(t);
  const value = { name: 'n'.repeat(80), category: 'c'.repeat(60), hidden: false };
  const id = (index) => `fixture-${index.toString().padStart(4, '0')}`.padEnd(128, 'x');
  const edits = Object.fromEntries(Array.from({ length: 754 }, (_, index) => [id(index), value]));
  const filename = path.join(f.root, 'library-preferences.json');
  const snapshot = { ...defaults(), edits };
  const original = `${JSON.stringify(snapshot, null, 2)}\n`;
  assert.ok(Buffer.byteLength(original) <= MAX_BYTES);
  await fs.writeFile(filename, original);
  assert.deepEqual((await f.store.preferences()).edits[id(0)], value);
  await assert.rejects(f.store.update({ kind: 'control-edit', id: id(754), value }), /size limit/i);
  assert.equal(await fs.readFile(filename, 'utf8'), original);
  const reset = await f.store.update({ kind: 'control-edit', id: id(0), value: null });
  assert.equal(Object.hasOwn(reset.edits, id(0)), false);
  assert.equal(reset.revision, 1);
});

test('shortcut inputs canonicalize case and reject ambiguous or unsafe accelerators', () => {
  assert.equal(canonicalShortcut('shift+ctrl+O'), 'Control+Shift+O');
  assert.equal(canonicalShortcut(''), '');
  for (const value of ['Control+Control+O', 'O', 'Ctrl+Shift+', 'Ctrl+Alt+F25', 'Ctrl+Shift+Bad Key', 'Ctrl+Shift+O\n'])
    assert.throws(() => canonicalShortcut(value));
});

test('control shortcuts accept captured keys and canonicalize aliases without relaxing global shortcuts', async (t) => {
  assert.equal(canonicalControlShortcut('F1'), 'F1');
  assert.equal(canonicalControlShortcut('Num5'), 'Num5');
  assert.equal(canonicalControlShortcut('num0'), 'Num0');
  assert.equal(canonicalControlShortcut('Numpad9'), 'Num9');
  assert.equal(canonicalControlShortcut('ctrl+c'), 'Control+C');
  assert.equal(canonicalControlShortcut('cmd+alt+C'), 'Alt+Meta+C');
  assert.equal(canonicalControlShortcut(''), '');
  for (const key of ['C', '7', 'Space', 'PageDown', 'Left', 'Backspace'])
    assert.equal(canonicalControlShortcut(key), key);
  assert.equal(canonicalControlShortcut('Super+K'), 'Meta+K');
  assert.throws(() => canonicalShortcut('C'));
  assert.throws(() => canonicalControlShortcut('Ctrl+F25'));

  const f = await fixture(t);
  await f.store.update({ kind: 'shortcut', id: 'function-key', value: 'F1' });
  await f.store.update({ kind: 'shortcut', id: 'numpad-key', value: 'Num5' });
  const snapshot = await f.store.preferences();
  assert.equal(snapshot.shortcuts['function-key'], 'F1');
  assert.equal(snapshot.shortcuts['numpad-key'], 'Num5');
});

test('empty shortcut disables source default while null resets the override', async (t) => {
  const f = await fixture(t);
  await f.store.update({ kind: 'shortcut', id: 'fixture-control', value: '' });
  assert.equal((await f.store.preferences()).shortcuts['fixture-control'], '');
  await f.store.update({ kind: 'shortcut', id: 'fixture-control', value: 'ctrl+shift+f8' });
  assert.equal((await f.store.preferences()).shortcuts['fixture-control'], 'Control+Shift+F8');
  await f.store.update({ kind: 'shortcut', id: 'fixture-control', value: null });
  assert.equal(Object.hasOwn((await f.store.preferences()).shortcuts, 'fixture-control'), false);
});

test('updates reject extra fields, invalid types, prototype keys and overlong values', async (t) => {
  const f = await fixture(t);
  for (const command of [
    { kind: 'favorite', id: '__proto__', value: true },
    { kind: 'favorite', id: 'fixture', value: 'true' },
    { kind: 'favorite', id: 'fixture', value: true, path: 'C:\\secret' },
    { kind: 'shortcut', id: 'fixture', value: 'UnsupportedKey' },
    { kind: 'shortcut', id: 'fixture', value: 'ctrl+shift+o' },
    { kind: 'variant', titleId: 'fixture', value: '' },
    { kind: 'overlay', value: { opacity: 0.39 } },
    { kind: 'overlay', value: { alwaysOnTop: 1 } },
    { kind: 'overlay', value: { shortcut: 'O', extra: true } },
    { kind: 'mystery' },
  ]) await assert.rejects(f.store.update(command));
  assert.deepEqual(await f.store.preferences(), defaults());
});

test('writes serialize and concurrent changes retain every revision', async (t) => {
  const f = await fixture(t);
  const results = await Promise.all(Array.from({ length: 30 }, (_, index) =>
    f.store.update({ kind: 'favorite', id: `fixture-${index}`, value: true })));
  assert.equal((await f.store.preferences()).revision, 30);
  assert.equal(results.at(-1).favorites.length, 30);
});

test('malformed, linked and oversized stores fail closed without changing existing bytes', async (t) => {
  const f = await fixture(t);
  const filename = path.join(f.root, 'library-preferences.json');
  const original = '{ broken fixture bytes';
  await fs.writeFile(filename, original);
  const store = createControlsStore(f.root);
  await assert.rejects(store.preferences());
  await assert.rejects(store.update({ kind: 'favorite', id: 'fixture', value: true }));
  assert.equal(await fs.readFile(filename, 'utf8'), original);

  await fs.rm(filename);
  const target = path.join(f.root, 'linked-target.json');
  await fs.writeFile(target, 'protected target');
  await fs.link(target, filename);
  await assert.rejects(createControlsStore(f.root).update({ kind: 'favorite', id: 'fixture', value: true }));
  assert.equal(await fs.readFile(target, 'utf8'), 'protected target');

  await fs.rm(filename);
  await fs.writeFile(filename, 'x'.repeat(1024 * 1024 + 1));
  const oversized = await fs.readFile(filename);
  await assert.rejects(createControlsStore(f.root).preferences());
  await assert.deepEqual(await fs.readFile(filename), oversized);
});

test('failed atomic publication preserves previous preferences file bytes', async (t) => {
  const f = await fixture(t);
  const filename = path.join(f.root, 'library-preferences.json');
  const working = createControlsStore(f.root);
  await working.update({ kind: 'favorite', id: 'existing', value: true });
  const original = await fs.readFile(filename);
  const failing = createControlsStore(f.root, { replace: async () => { throw new Error('injected atomic replace failure'); } });
  await assert.rejects(failing.update({ kind: 'favorite', id: 'next', value: true }), /injected/);
  assert.deepEqual(await fs.readFile(filename), original);
});

test('forget-settings removes one game\'s customizations atomically and keeps everything else', async (t) => {
  const f = await fixture(t);
  const mine = 'ref:1:fixture-a', other = 'ref:2:fixture-b';
  for (const id of [mine, other]) {
    await f.store.update({ kind: 'favorite', id, value: true });
    await f.store.update({ kind: 'shortcut', id, value: id === mine ? 'F5' : 'F6' });
    await f.store.update({ kind: 'control-edit', id, value: { name: 'Renamed', category: 'Mine', hidden: true } });
    await f.store.update({ kind: 'auto-repeat', id, value: 5 });
  }
  await f.store.update({ kind: 'mod-name', titleId: 'fixture-game', value: 'My setup' });
  await f.store.update({ kind: 'mod-name', titleId: 'other-game', value: 'Other setup' });
  await f.store.update({ kind: 'game-key-scheme', titleId: 'fixture-game', value: 'numpad' });
  await f.store.update({ kind: 'variant', titleId: 'fixture-game', value: '1' });
  await f.store.update({ kind: 'favorite-game', titleId: 'fixture-game', value: true });
  const before = await f.store.preferences();
  const reset = await f.store.update({ kind: 'forget-settings', controls: [mine], titles: ['fixture-game'], library: false });
  assert.equal(reset.revision, before.revision + 1);
  assert.deepEqual(reset.favorites, [other]);
  assert.deepEqual(Object.keys(reset.shortcuts), [other]);
  assert.deepEqual(Object.keys(reset.edits), [other]);
  assert.deepEqual(Object.keys(reset.autoRepeat), [other]);
  assert.deepEqual(reset.modNames, { 'other-game': 'Other setup' });
  assert.deepEqual(reset.gameKeySchemes, {});
  // A game reset keeps the store choice and the favorite-game star.
  assert.deepEqual(reset.variants, { 'fixture-game': '1' });
  assert.deepEqual(reset.favoriteGames, ['fixture-game']);
  assert.deepEqual(await createControlsStore(f.root).preferences(), reset);

  // Library cleanup of a game that left the catalog also drops its store choice and star;
  // unknown IDs are accepted so a cleanup list can be computed from any snapshot.
  const cleaned = await f.store.update({ kind: 'forget-settings', controls: ['ref:9:gone'],
    titles: ['fixture-game', 'never-saved'], library: true });
  assert.deepEqual(cleaned.variants, {});
  assert.deepEqual(cleaned.favoriteGames, []);
  assert.deepEqual(cleaned.favorites, [other]);
});

test('forget-settings rejects malformed, empty, repeated or oversized requests without writing', async (t) => {
  const f = await fixture(t);
  await f.store.update({ kind: 'favorite', id: 'kept', value: true });
  const filename = path.join(f.root, 'library-preferences.json');
  const original = await fs.readFile(filename);
  const valid = { kind: 'forget-settings', controls: ['kept'], titles: [], library: false };
  for (const invalid of [
    { ...valid, library: 'false' }, { ...valid, controls: 'kept' }, { ...valid, titles: null },
    { ...valid, controls: [], titles: [] }, { ...valid, controls: ['kept', 'kept'] },
    { ...valid, controls: ['__proto__'] }, { ...valid, controls: ['a\nb'] }, { ...valid, controls: ['x'.repeat(129)] },
    { ...valid, titles: ['constructor'] }, { ...valid, extra: true },
    { kind: 'forget-settings', controls: ['kept'], titles: [] },
    { ...valid, controls: Array.from({ length: 4097 }, (_, index) => `id-${index}`) },
  ]) await assert.rejects(f.store.update(invalid));
  assert.deepEqual(await fs.readFile(filename), original);
  const removed = await f.store.update(valid);
  assert.deepEqual(removed.favorites, []);
});

const { createLayoutsStore, layoutDefaults, validateLayouts, LAYOUT_LIMITS } = require('../desktop/controls-store.cjs');

test('mod layouts live in their own file and leave preferences untouched', async (t) => {
  const f = await fixture(t);
  const layouts = createLayoutsStore(f.root);
  assert.deepEqual(await layouts.layouts(), layoutDefaults());
  const setup = { view: 'setup', sections: [
    { id: 's1', label: '  Survival  ', controls: [{ id: 'ref:1:health' }, { id: 'own:game:speed' }] },
    { id: 's2', label: 'Items', controls: [{ id: 'ref:30946:spawn' }] }] };
  const saved = await layouts.update({ kind: 'setup', titleId: 'fixture-game', value: setup });
  assert.equal(saved.revision, 1);
  assert.equal(saved.games['fixture-game'].setup.sections[0].label, 'Survival');
  const presets = await layouts.update({ kind: 'presets', titleId: 'fixture-game', id: 'ref:1:health',
    value: [{ label: ' 1K ', value: 1000 }, { label: 'Max', value: 99999.5 }] });
  assert.deepEqual(presets.games['fixture-game'].presets['ref:1:health'],
    [{ label: '1K', value: 1000 }, { label: 'Max', value: 99999.5 }]);
  const view = await layouts.update({ kind: 'setup-view', titleId: 'fixture-game', value: 'all' });
  assert.equal(view.games['fixture-game'].setup.view, 'all');
  assert.deepEqual(await createLayoutsStore(f.root).layouts(), view);
  await assert.rejects(fs.lstat(path.join(f.root, 'library-preferences.json')), { code: 'ENOENT' });
  const written = JSON.parse(await fs.readFile(path.join(f.root, 'mod-layouts.json'), 'utf8'));
  assert.equal(written.schema, 1);

  // Removing the setup keeps presets; removing the last preset removes the game.
  const noSetup = await layouts.update({ kind: 'setup', titleId: 'fixture-game', value: null });
  assert.deepEqual(Object.keys(noSetup.games['fixture-game']), ['presets']);
  const empty = await layouts.update({ kind: 'presets', titleId: 'fixture-game', id: 'ref:1:health', value: null });
  assert.deepEqual(empty.games, {});
});

test('mod layouts store stable IDs only and refuse origin or status fields', async (t) => {
  const f = await fixture(t);
  const layouts = createLayoutsStore(f.root);
  const section = { id: 's1', label: 'Mine', controls: [{ id: 'ref:1:health' }] };
  const many = (count, build) => Array.from({ length: count }, (_, index) => build(index));
  for (const invalid of [
    { view: 'setup', sections: [{ ...section, controls: [{ id: 'ref:1:health', origin: 'own' }] }] },
    { view: 'setup', sections: [{ ...section, controls: [{ id: 'ref:1:health', owned: true }] }] },
    { view: 'setup', sections: [{ ...section, reviewed: true }] },
    { view: 'setup', sections: [section], eligible: true },
    { view: 'setup', sections: [section, { id: 's2', label: 'Again', controls: [{ id: 'ref:1:health' }] }] },
    { view: 'setup', sections: [section, { ...section }] },
    { view: 'mine', sections: [] },
    { view: 'setup', sections: [{ ...section, id: 'section-1' }] },
    { view: 'setup', sections: [{ ...section, label: 'a\nb' }] },
    { view: 'setup', sections: [{ ...section, label: 'x'.repeat(61) }] },
    { view: 'setup', sections: [{ ...section, controls: [{ id: '__proto__' }] }] },
    { view: 'setup', sections: many(LAYOUT_LIMITS.sections + 1, (index) => ({ id: 's' + index, label: 'S', controls: [] })) },
    { view: 'setup', sections: [{ ...section, controls: many(LAYOUT_LIMITS.entries + 1, (index) => ({ id: 'c' + index })) }] },
  ]) await assert.rejects(layouts.update({ kind: 'setup', titleId: 'fixture-game', value: invalid }));
  for (const value of [[], [{ label: 'A', value: Infinity }], [{ label: 'A', value: '5' }], [{ label: '', value: 5 }],
    [{ label: 'A', value: 1 }, { label: 'A', value: 2 }], [{ label: 'A', value: 1, extra: true }], [{ label: 'A', value: 1e16 }],
    many(LAYOUT_LIMITS.presets + 1, (index) => ({ label: 'P' + index, value: index }))])
    await assert.rejects(layouts.update({ kind: 'presets', titleId: 'fixture-game', id: 'ref:1:health', value }));
  await assert.rejects(layouts.update({ kind: 'setup-view', titleId: 'fixture-game', value: 'all' }), /saved setup/);
  await assert.rejects(layouts.update({ kind: 'unknown' }));
  await assert.rejects(fs.lstat(path.join(f.root, 'mod-layouts.json')), { code: 'ENOENT' });
});

test('mod layouts from a newer Tweakloom or with unsafe bytes are never overwritten', async (t) => {
  const f = await fixture(t);
  const filename = path.join(f.root, 'mod-layouts.json');
  const newer = JSON.stringify({ schema: 2, revision: 7, games: {}, future: true }) + '\n';
  await fs.writeFile(filename, newer);
  const layouts = createLayoutsStore(f.root);
  const preset = { kind: 'presets', titleId: 'g', id: 'c', value: [{ label: 'A', value: 1 }] };
  await assert.rejects(layouts.layouts(), (error) => error.code === 'LAYOUTS_NEWER');
  await assert.rejects(layouts.update(preset), (error) => error.code === 'LAYOUTS_NEWER');
  assert.equal(await fs.readFile(filename, 'utf8'), newer);
  for (const bytes of ['{', JSON.stringify({ schema: 1, revision: -1, games: {} }),
    JSON.stringify({ schema: 1, revision: 0, games: { g: {} } })]) {
    await fs.writeFile(filename, bytes);
    await assert.rejects(layouts.update(preset));
    assert.equal(await fs.readFile(filename, 'utf8'), bytes);
  }
  assert.throws(() => validateLayouts({ ...layoutDefaults(), games: { g: { setup: { view: 'all', sections: [] }, extra: 1 } } }));
  const failing = createLayoutsStore(f.root, { replace: async () => { throw new Error('injected atomic replace failure'); } });
  await fs.writeFile(filename, JSON.stringify(layoutDefaults()));
  const before = await fs.readFile(filename);
  await assert.rejects(failing.update(preset), /injected/);
  assert.deepEqual(await fs.readFile(filename), before);
});

test('mod layout forget removes missing controls and games but keeps everything else', async (t) => {
  const f = await fixture(t);
  const layouts = createLayoutsStore(f.root);
  await layouts.update({ kind: 'setup', titleId: 'kept-game', value: { view: 'setup', sections: [
    { id: 's1', label: 'A', controls: [{ id: 'gone' }, { id: 'kept' }] }] } });
  await layouts.update({ kind: 'presets', titleId: 'kept-game', id: 'gone', value: [{ label: 'X', value: 1 }] });
  await layouts.update({ kind: 'presets', titleId: 'gone-game', id: 'other', value: [{ label: 'Y', value: 2 }] });
  const result = await layouts.update({ kind: 'forget', controls: ['gone'], titles: ['gone-game'] });
  assert.deepEqual(result.games, { 'kept-game': { setup: { view: 'setup', sections: [
    { id: 's1', label: 'A', controls: [{ id: 'kept' }] }] } } });
  await assert.rejects(layouts.update({ kind: 'forget', controls: [], titles: [] }));
});

const { validateSetupDocument, SETUP_MAX_BYTES } = require('../desktop/controls-store.cjs');
const setupFile = (extra = {}) => ({ format: 'tweakloom-setup', schema: 1,
  game: { id: 'fixture-game', name: 'Fixture Game' }, modName: ' Shared setup ',
  controls: { 'ref:1:health': { edit: { name: 'Keep health', category: 'Survival', hidden: false }, shortcut: 'ctrl+shift+h' },
    'own:fixture-game:speed': { shortcut: '' } },
  setup: { sections: [{ label: 'Run first', controls: ['ref:1:health', 'own:fixture-game:speed'] }] },
  presets: { 'ref:1:spawn': [{ label: 'Quad', value: 4 }] }, ...extra });

test('setup files carry stable IDs and display text only, normalized and bounded', () => {
  assert.equal(SETUP_MAX_BYTES, 256 * 1024);
  const document = validateSetupDocument(setupFile());
  assert.equal(document.modName, 'Shared setup');
  assert.equal(document.controls['ref:1:health'].shortcut, 'Control+Shift+H');
  assert.deepEqual(document.controls['own:fixture-game:speed'], { shortcut: '' });
  assert.deepEqual(document.setup, { sections: [{ label: 'Run first', controls: ['ref:1:health', 'own:fixture-game:speed'] }] });
  // Optional parts may be absent; game and controls may not.
  assert.deepEqual(validateSetupDocument({ format: 'tweakloom-setup', schema: 1, game: { id: 'fixture-game', name: 'F' }, controls: {} }),
    { format: 'tweakloom-setup', schema: 1, game: { id: 'fixture-game', name: 'F' }, controls: {} });
  const refused = [
    setupFile({ origin: 'mine' }), setupFile({ format: 'other' }), setupFile({ schema: 0 }),
    setupFile({ controls: { 'ref:1:health': { owned: true } } }),
    setupFile({ controls: { 'ref:1:health': { edit: { name: 'X', category: 'Y', hidden: false, reviewed: true } } } }),
    setupFile({ controls: { 'ref:1:health': {} } }), setupFile({ controls: { 'ref:1:health': { shortcut: 'ctrl+shift+notakey' } } }),
    setupFile({ controls: JSON.parse('{"__proto__": {"shortcut": ""}}') }),
    setupFile({ setup: { sections: [{ label: 'A', controls: ['x', 'x'] }] } }),
    setupFile({ setup: { view: 'all', sections: [] } }),
    setupFile({ setup: { sections: [{ id: 's1', label: 'A', controls: [] }] } }),
    setupFile({ presets: { x: [{ label: 'A', value: Infinity }] } }),
    setupFile({ presets: Object.fromEntries(Array.from({ length: 257 }, (_, index) => ['c' + index, [{ label: 'A', value: 1 }]])) }),
    setupFile({ game: { id: '../escape', name: 'X' } }), setupFile({ game: { id: 'fixture-game', name: 'Line\nbreak' } }),
    setupFile({ modName: 'x'.repeat(161) }),
    setupFile({ controls: Object.fromEntries(Array.from({ length: MAX_ENTRIES + 1 }, (_, index) => ['c' + index, { shortcut: '' }])) }),
  ];
  for (const value of refused) assert.throws(() => validateSetupDocument(value), TypeError);
  assert.throws(() => validateSetupDocument(setupFile({ schema: 2 })), (error) => error.code === 'SETUP_NEWER');
});

test('import-setup applies one game\'s names, sections, hidden state and keys in one write', async (t) => {
  const f = await fixture(t);
  await f.store.update({ kind: 'control-edit', id: 'kept', value: { name: 'Mine', category: 'Mine', hidden: true } });
  const result = await f.store.update({ kind: 'import-setup', titleId: 'fixture-game', modName: 'Shared setup',
    edits: { 'ref:1:health': { name: 'Keep health', category: 'Survival', hidden: false } },
    shortcuts: { 'ref:1:health': 'ctrl+shift+h', 'ref:1:spawn': '' } });
  assert.equal(result.revision, 2);
  assert.equal(result.modNames['fixture-game'], 'Shared setup');
  assert.deepEqual(result.edits, { kept: { name: 'Mine', category: 'Mine', hidden: true },
    'ref:1:health': { name: 'Keep health', category: 'Survival', hidden: false } });
  assert.deepEqual(result.shortcuts, { 'ref:1:health': 'Control+Shift+H', 'ref:1:spawn': '' });
  const filename = path.join(f.root, 'library-preferences.json');
  const before = await fs.readFile(filename);
  for (const command of [
    { kind: 'import-setup', titleId: 'fixture-game', modName: null, edits: {}, shortcuts: {} },
    { kind: 'import-setup', titleId: 'fixture-game', modName: null, edits: {}, shortcuts: { a: 'Control+Shift+O' } },
    { kind: 'import-setup', titleId: 'fixture-game', modName: null, edits: { a: { name: 'A', category: 'B' } }, shortcuts: {} },
    { kind: 'import-setup', titleId: 'Fixture Game', modName: 'X', edits: {}, shortcuts: {} },
    { kind: 'import-setup', titleId: 'fixture-game', modName: 'X', edits: {}, shortcuts: {}, origin: 'mine' },
  ]) await assert.rejects(f.store.update(command), TypeError);
  assert.deepEqual(await fs.readFile(filename), before);
});

test('layout import replaces a setup or keeps it, and merges saved values per control', async (t) => {
  const f = await fixture(t);
  const layouts = createLayoutsStore(f.root);
  await layouts.update({ kind: 'setup', titleId: 'fixture-game', value: { view: 'all', sections: [
    { id: 's1', label: 'Old', controls: [{ id: 'a' }] }] } });
  await layouts.update({ kind: 'presets', titleId: 'fixture-game', id: 'a', value: [{ label: 'Keep', value: 1 }] });
  let result = await layouts.update({ kind: 'import', titleId: 'fixture-game', setup: null,
    presets: { b: [{ label: 'New', value: 2 }] } });
  assert.deepEqual(result.games['fixture-game'], { setup: { view: 'all', sections: [{ id: 's1', label: 'Old', controls: [{ id: 'a' }] }] },
    presets: { a: [{ label: 'Keep', value: 1 }], b: [{ label: 'New', value: 2 }] } });
  result = await layouts.update({ kind: 'import', titleId: 'fixture-game', presets: {},
    setup: { view: 'setup', sections: [{ id: 's1', label: 'Shared', controls: [{ id: 'b' }] }] } });
  assert.deepEqual(result.games['fixture-game'].setup, { view: 'setup', sections: [{ id: 's1', label: 'Shared', controls: [{ id: 'b' }] }] });
  for (const command of [
    { kind: 'import', titleId: 'fixture-game', setup: null, presets: {} },
    { kind: 'import', titleId: 'fixture-game', setup: { view: 'setup', sections: [{ id: 's1', label: 'A', controls: [{ id: 'a', origin: 'mine' }] }] }, presets: {} },
    { kind: 'import', titleId: 'fixture-game', setup: null, presets: { a: [] } },
    { kind: 'import', titleId: 'fixture-game', setup: null },
  ]) await assert.rejects(layouts.update(command), TypeError);
});
