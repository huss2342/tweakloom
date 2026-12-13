'use strict';

// Default keys for trainer controls that have no saved per-control key.
//
// Pure and dependency-free. The main process uses it for native shortcut
// bindings (trainer-shortcuts.cjs) and the floating overlay; the library page
// mirrors the same rules in src/trainerctl/ui/library-controls.js for display,
// and tests/key-scheme.test.cjs checks that both assign identical keys.
//
// Mapping:
// - Only runnable one-shot and toggle controls (ref: and mod:) receive keys.
// - Order: categories with more controls first (ties A-Z), then control name
//   A-Z, then stable ID. Starring, renaming or hiding a control never moves a key.
// - Function keys: F1-F12, then Shift+, Control+, Control+Shift+ F1-F12.
//   Numpad: Num1-Num9, Num0, then Control+ and Control+Alt+ the same keys.
// - Never assigned: F11 (Tweakloom full screen), F12 (Steam's default
//   screenshot key) and the overlay shortcut.
// - A saved per-control key always wins. The control whose default key equals
//   a saved key, or the overlay key, gets the next unused key after the
//   positional block, so other controls keep their keys.

const KEY_SCHEMES = Object.freeze(['function', 'numpad', 'trainer']);
const DEFAULT_KEY_SCHEME = 'function';
const RESERVED = Object.freeze(['F11', 'F12']);
const FUNCTION_KEYS = Object.freeze(Array.from({ length: 12 }, (_, index) => `F${index + 1}`));
const NUMPAD_KEYS = Object.freeze(['Num1', 'Num2', 'Num3', 'Num4', 'Num5', 'Num6', 'Num7', 'Num8', 'Num9', 'Num0']);
const TIERS = Object.freeze({
  function: Object.freeze(['', 'Shift', 'Control', 'Control+Shift']),
  numpad: Object.freeze(['', 'Control', 'Control+Alt']),
});
const ALIASES = new Map([['ctrl', 'control'], ['commandorcontrol', 'control'], ['option', 'alt'],
  ['cmd', 'meta'], ['command', 'meta'], ['super', 'meta'], ['win', 'meta'], ['windows', 'meta'],
  ['escape', 'esc'], ['return', 'enter']]);

function comboKey(value) {
  if (typeof value !== 'string' || !value || value.length > 128) return null;
  const tokens = value.split('+');
  if (tokens.some((token) => !token || token.trim() !== token)) return null;
  return tokens.map((token) => {
    const lower = token.toLowerCase();
    const numpad = /^num(?:pad)?([0-9])$/.exec(lower);
    return numpad ? `num${numpad[1]}` : ALIASES.get(lower) ?? lower;
  }).sort().join('+');
}

const reservedKeys = new Set(RESERVED.map(comboKey));
function buildSequence(tiers, keys) {
  const output = [];
  for (const tier of tiers) for (const key of keys) {
    const shortcut = tier ? `${tier}+${key}` : key;
    if (!reservedKeys.has(comboKey(shortcut))) output.push(shortcut);
  }
  return Object.freeze(output);
}
const SEQUENCES = Object.freeze({
  function: buildSequence(TIERS.function, FUNCTION_KEYS),
  numpad: buildSequence(TIERS.numpad, NUMPAD_KEYS),
});

// Own data properties of plain records only: never runs getters or reads
// inherited values from preference snapshots or plan records.
function ownValue(value, key) {
  if (!value || typeof value !== 'object' || Array.isArray(value) || typeof key !== 'string') return undefined;
  try {
    const prototype = Object.getPrototypeOf(value);
    if (prototype !== Object.prototype && prototype !== null) return undefined;
    const descriptor = Object.getOwnPropertyDescriptor(value, key);
    return descriptor && Object.hasOwn(descriptor, 'value') ? descriptor.value : undefined;
  } catch { return undefined; }
}

// Snapshots from the preference store always carry keyScheme (default
// "function"). A record without one predates key schemes and keeps the
// trainer's own keys.
function resolveKeyScheme(preferences, titleId) {
  const game = ownValue(ownValue(preferences, 'gameKeySchemes'), titleId);
  if (KEY_SCHEMES.includes(game)) return game;
  const global = ownValue(preferences, 'keyScheme');
  return KEY_SCHEMES.includes(global) ? global : 'trainer';
}

const text = (value) => (typeof value === 'string' ? value : '');
const compare = (left, right) => (left < right ? -1 : left > right ? 1 : 0);
const reference = (control) => typeof ownValue(control, 'id') === 'string' && /^(?:ref|mod):/.test(control.id);
const bindable = (control) => ['toggle', 'button'].includes(ownValue(control, 'type'));

function orderedControls(controls) {
  const references = (Array.isArray(controls) ? controls.slice(0, 4096) : []).filter(reference);
  const sizes = new Map();
  for (const control of references) {
    const category = text(ownValue(control, 'category'));
    sizes.set(category, (sizes.get(category) || 0) + 1);
  }
  const seen = new Set();
  return references.filter((control) => bindable(control) && !seen.has(control.id) && seen.add(control.id))
    .sort((a, b) => {
      const left = text(ownValue(a, 'category')), right = text(ownValue(b, 'category'));
      return sizes.get(right) - sizes.get(left) || compare(left, right)
        || compare(text(ownValue(a, 'name')), text(ownValue(b, 'name'))) || compare(a.id, b.id);
    });
}

// Map of control ID -> default key ('' when the scheme has no key left), for
// bindable controls without a saved key. Null for the trainer's own keys.
// Controls with different "group" values (the catalog's trainer ID: one game
// store can list several trainers, and only one runs) are assigned separately,
// exactly as the single-trainer plan the native side receives.
function assignSchemeKeys({ scheme, controls, overrides, reserved = [] } = {}) {
  if (typeof scheme !== 'string' || !Object.hasOwn(SEQUENCES, scheme)) return null;
  const groups = new Map();
  for (const control of Array.isArray(controls) ? controls.slice(0, 4096) : []) {
    const group = text(ownValue(control, 'group'));
    if (!groups.has(group)) groups.set(group, []);
    groups.get(group).push(control);
  }
  const result = new Map();
  for (const members of groups.values())
    for (const [id, key] of assignGroup(SEQUENCES[scheme], members, overrides, reserved))
      if (!result.has(id)) result.set(id, key);
  return result;
}

function assignGroup(sequence, controls, overrides, reserved) {
  const ordered = orderedControls(controls);
  const saved = (control) => {
    const value = ownValue(overrides, control.id);
    return typeof value === 'string' ? value : null;
  };
  const taken = new Set((Array.isArray(reserved) ? reserved : []).map(comboKey).filter(Boolean));
  for (const control of ordered) {
    const key = comboKey(saved(control));
    if (key) taken.add(key);
  }
  const result = new Map();
  const waiting = [];
  ordered.forEach((control, index) => {
    if (saved(control) !== null) return;
    const candidate = sequence[index];
    if (candidate && !taken.has(comboKey(candidate))) {
      result.set(control.id, candidate);
      taken.add(comboKey(candidate));
    } else waiting.push(control);
  });
  let next = ordered.length;
  for (const control of waiting) {
    while (next < sequence.length && taken.has(comboKey(sequence[next]))) next++;
    const candidate = next < sequence.length ? sequence[next++] : '';
    if (candidate) taken.add(comboKey(candidate));
    result.set(control.id, candidate);
  }
  return result;
}

// Scheme keys for one game's controls under the saved preferences.
function schemeShortcuts(preferences, titleId, controls) {
  const scheme = resolveKeyScheme(preferences, titleId);
  const overlay = ownValue(ownValue(preferences, 'overlay'), 'shortcut');
  const keys = assignSchemeKeys({ scheme, controls, overrides: ownValue(preferences, 'shortcuts'),
    reserved: typeof overlay === 'string' && overlay ? [overlay] : [] });
  return { scheme, keys };
}

const displayShortcut = (value) => text(value).split('+').map((token) => (token === 'Control' ? 'Ctrl' : token)).join('+');

module.exports = Object.freeze({ KEY_SCHEMES, DEFAULT_KEY_SCHEME, RESERVED, SEQUENCES, comboKey,
  resolveKeyScheme, assignSchemeKeys, schemeShortcuts, displayShortcut });
