'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const { KEY_SCHEMES, DEFAULT_KEY_SCHEME, SEQUENCES, comboKey, resolveKeyScheme, assignSchemeKeys, schemeShortcuts,
  displayShortcut } = require('../desktop/key-scheme.cjs');
const { canonicalControlShortcut } = require('../desktop/controls-store.cjs');

const control = (id, name, category = 'Player', type = 'toggle', group) => ({ id: `ref:7:${id}`, name, category, type,
  ...(group === undefined ? {} : { group }) });
const keys = (map) => Object.fromEntries([...map].map(([id, key]) => [id.slice(6), key]));

test('schemes default to function keys and their sequences skip reserved keys', () => {
  assert.deepEqual(KEY_SCHEMES, ['function', 'numpad', 'trainer']);
  assert.equal(DEFAULT_KEY_SCHEME, 'function');
  assert.deepEqual(SEQUENCES.function.slice(0, 11),
    ['F1', 'F2', 'F3', 'F4', 'F5', 'F6', 'F7', 'F8', 'F9', 'F10', 'Shift+F1']);
  assert.equal(SEQUENCES.function.length, 46);
  assert.ok(!SEQUENCES.function.includes('F11') && !SEQUENCES.function.includes('F12'));
  assert.ok(SEQUENCES.function.includes('Shift+F11') && SEQUENCES.function.includes('Control+Shift+F12'));
  assert.deepEqual(SEQUENCES.numpad.slice(0, 11),
    ['Num1', 'Num2', 'Num3', 'Num4', 'Num5', 'Num6', 'Num7', 'Num8', 'Num9', 'Num0', 'Control+Num1']);
  assert.equal(SEQUENCES.numpad.length, 30);
  assert.equal(SEQUENCES.numpad.at(-1), 'Control+Alt+Num0');
  // Every scheme key is already in the store's canonical form, so saved and default keys compare exactly.
  for (const key of [...SEQUENCES.function, ...SEQUENCES.numpad]) assert.equal(canonicalControlShortcut(key), key);
  // Tweakloom's own accelerators and the default overlay key never appear.
  for (const reserved of ['F11', 'Control+Shift+T', 'Control+1', 'Control+5', 'Control+Shift+O', 'Alt+F4'])
    assert.ok(![...SEQUENCES.function, ...SEQUENCES.numpad].some(key => comboKey(key) === comboKey(reserved)), reserved);
});

test('keys follow category size, then name, then ID, and ignore input order', () => {
  const controls = [
    control('zeta', 'Zeta'), control('alpha', 'Alpha'), control('speed', 'Speed', 'Player', 'slider'),
    control('ammo', 'Ammo', 'Weapons', 'button'), control('bolt', 'Bolt', 'Weapons'),
    control('gold', 'Gold', 'Economy'), control('own', 'Owner draft', 'Player'),
    { id: 'own:demo:000000000000000000000001', name: 'Aardvark', category: 'Player', type: 'toggle' },
    control('alpha-2', 'Alpha'),
  ];
  const expected = { alpha: 'F1', 'alpha-2': 'F2', own: 'F3', zeta: 'F4', ammo: 'F5', bolt: 'F6', gold: 'F7' };
  assert.deepEqual(keys(assignSchemeKeys({ scheme: 'function', controls })), expected);
  for (let round = 0; round < 5; round++) {
    const shuffled = [...controls].sort(() => Math.random() - 0.5);
    assert.deepEqual(keys(assignSchemeKeys({ scheme: 'function', controls: shuffled })), expected);
  }
  assert.equal(assignSchemeKeys({ scheme: 'trainer', controls }), null);
  assert.equal(assignSchemeKeys({ scheme: 'toString', controls }), null);
});

test('saved keys win, keep their slot, and only the colliding control moves past the block', () => {
  const controls = ['a', 'b', 'c', 'd'].map(name => control(name, name.toUpperCase()));
  const overrides = { 'ref:7:c': 'F1', 'ref:7:d': '' };
  assert.deepEqual(keys(assignSchemeKeys({ scheme: 'function', controls, overrides })), { a: 'F5', b: 'F2' });
  // The overlay key is never assigned; the control that would have it takes the next free key.
  const many = Array.from({ length: 12 }, (_, index) => control(`c${String(index).padStart(2, '0')}`, `C${String(index).padStart(2, '0')}`));
  const assigned = keys(assignSchemeKeys({ scheme: 'function', controls: many, reserved: ['shift+f1'] }));
  assert.equal(assigned.c10, 'Shift+F3');
  assert.equal(assigned.c11, 'Shift+F2');
  assert.ok(!Object.values(assigned).includes('Shift+F1'));
  // Saved keys in another spelling still collide.
  assert.deepEqual(keys(assignSchemeKeys({ scheme: 'numpad', controls,
    overrides: { 'ref:7:d': 'NumPad1' } })), { a: 'Num5', b: 'Num2', c: 'Num3' });
});

test('a scheme that runs out leaves the remaining controls unbound', () => {
  const controls = Array.from({ length: 33 }, (_, index) => control(`n${String(index).padStart(2, '0')}`, `N${String(index).padStart(2, '0')}`));
  const assigned = keys(assignSchemeKeys({ scheme: 'numpad', controls }));
  assert.equal(assigned.n29, 'Control+Alt+Num0');
  assert.deepEqual([assigned.n30, assigned.n31, assigned.n32], ['', '', '']);
});

test('each catalog trainer group is assigned separately, as a single-trainer plan', () => {
  const controls = [control('a', 'A', 'Player', 'toggle', '11'), control('b', 'B', 'Player', 'toggle', '11'),
    control('c', 'C', 'Player', 'toggle', '12'), control('d', 'D', 'Player', 'toggle', '12')];
  assert.deepEqual(keys(assignSchemeKeys({ scheme: 'function', controls })), { a: 'F1', b: 'F2', c: 'F1', d: 'F2' });
  const plan = keys(assignSchemeKeys({ scheme: 'function', controls: controls.slice(2).map(({ group, ...rest }) => rest) }));
  assert.deepEqual(plan, { c: 'F1', d: 'F2' });
});

test('scheme resolution: game choice, then global, then legacy trainer keys; getters never run', () => {
  assert.equal(resolveKeyScheme({ keyScheme: 'numpad', gameKeySchemes: { demo: 'function' } }, 'demo'), 'function');
  assert.equal(resolveKeyScheme({ keyScheme: 'numpad', gameKeySchemes: { other: 'function' } }, 'demo'), 'numpad');
  assert.equal(resolveKeyScheme({ keyScheme: 'numpad', gameKeySchemes: { demo: 'arrows' } }, 'demo'), 'numpad');
  assert.equal(resolveKeyScheme({}, 'demo'), 'trainer');
  assert.equal(resolveKeyScheme(null, 'demo'), 'trainer');
  assert.equal(resolveKeyScheme({ keyScheme: 'numpad', gameKeySchemes: { demo: 'trainer' } }, '__proto__'), 'numpad');
  let reads = 0;
  const hostile = Object.defineProperty({}, 'keyScheme', { enumerable: true, get() { reads++; return 'numpad'; } });
  assert.equal(resolveKeyScheme(hostile, 'demo'), 'trainer');
  assert.equal(reads, 0);
  assert.equal(resolveKeyScheme(Object.create({ keyScheme: 'numpad' }), 'demo'), 'trainer');
  const result = schemeShortcuts({ keyScheme: 'function', shortcuts: {}, overlay: { shortcut: 'Control+Shift+O' } },
    'demo', [control('a', 'A')]);
  assert.equal(result.scheme, 'function');
  assert.equal(result.keys.get('ref:7:a'), 'F1');
  assert.equal(displayShortcut('Control+Alt+Num3'), 'Ctrl+Alt+Num3');
});

test('the library page mirror assigns exactly the keys the native side binds', () => {
  const source = fs.readFileSync(path.join(__dirname, '../../../src/trainerctl/ui/library-controls.js'), 'utf8');
  const sandbox = vm.createContext({ window: {} });
  vm.runInContext(source, sandbox);
  // Page data arrives as plain objects of the page's own realm.
  const pageCopy = vm.runInContext('(text) => JSON.parse(text)', sandbox);
  const mirror = sandbox.window.TweakloomKeyScheme;
  assert.equal(typeof mirror?.shortcuts, 'function');
  assert.deepEqual([...mirror.SCHEMES], KEY_SCHEMES);
  let seed = 20261130;
  const random = () => ((seed = (seed * 1103515245 + 12345) % 2147483648) / 2147483648);
  const pick = list => list[Math.floor(random() * list.length)];
  const categories = ['Player', 'Weapons', '', 'player', 'Économie', 'Zeta'];
  const names = ['Health', 'health', 'Ammo', 'Ünlimited', 'Speed', '', 'God mode', 'Zoom'];
  for (let round = 0; round < 300; round++) {
    const count = 1 + Math.floor(random() * 60);
    const controls = Array.from({ length: count }, (_, index) => ({
      id: random() < 0.95 ? `ref:3:${Math.floor(random() * 1e6).toString(36)}${index}` : `own:demo:${index}`,
      name: pick(names), category: pick(categories), type: pick(['toggle', 'button', 'slider', 'number', 'toggle']),
      ...(random() < 0.3 ? { group: pick(['41', '42']) } : {}),
    }));
    const shortcuts = {};
    for (const row of controls) if (random() < 0.15) shortcuts[row.id] = pick(['F1', 'F3', 'Num2', '', 'Shift+F1', 'Control+Num1']);
    const preferences = { keyScheme: pick(['function', 'numpad', 'trainer']),
      gameKeySchemes: random() < 0.3 ? { demo: pick(['function', 'numpad', 'trainer']) } : {},
      shortcuts, overlay: { shortcut: pick(['Control+Shift+O', 'Shift+F2', 'Control+Num3']) } };
    const native = schemeShortcuts(preferences, 'demo', controls);
    const page = mirror.shortcuts(pageCopy(JSON.stringify(preferences)), 'demo', pageCopy(JSON.stringify(controls)));
    assert.equal(page.scheme, native.scheme, `round ${round}`);
    assert.deepEqual(page.keys === null ? null : Object.fromEntries(page.keys),
      native.keys === null ? null : Object.fromEntries(native.keys), `round ${round}`);
  }
});

test('added trainer controls use the same keys in the catalog and the native plan', () => {
  const catalog = [
    control('health', 'Health', 'Player', 'toggle', '41'), control('ammo', 'Ammo', 'Player', 'toggle', '41'),
    { id: 'mod:demo_field-kit:000000000000000000000001', name: 'God mode', category: 'Field Kit', type: 'toggle' },
    { id: 'mod:demo_field-kit:000000000000000000000002', name: 'Gold', category: 'Field Kit', type: 'number' },
    { id: 'mod:demo_field-kit:000000000000000000000003', name: 'Fly', category: 'Field Kit', type: 'toggle' },
  ];
  const library = assignSchemeKeys({ scheme: 'function', controls: catalog });
  assert.equal(library.get('ref:7:ammo'), 'F1');
  assert.equal(library.get('ref:7:health'), 'F2');
  assert.equal(library.get('mod:demo_field-kit:000000000000000000000003'), 'F1', 'Fly sorts first in Field Kit');
  assert.equal(library.get('mod:demo_field-kit:000000000000000000000001'), 'F2');
  assert.ok(!library.has('mod:demo_field-kit:000000000000000000000002'), 'numbers keep their own display');
  const plan = catalog.filter(row => row.id.startsWith('mod:'));
  const native = assignSchemeKeys({ scheme: 'function', controls: plan });
  for (const [id, key] of native) assert.equal(library.get(id), key, id);
});
