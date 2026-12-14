(() => {
'use strict';
const make = (tag, cls, text) => {
  const node = document.createElement(tag);
  if (cls) node.className = cls;
  if (text !== undefined) node.textContent = String(text);
  return node;
};
const button = (text, action, cls = 'button ghost') => {
  const node = make('button', cls, text);
  node.type = 'button';
  node.addEventListener('click', action);
  return node;
};
const own = (value, key) => Object.prototype.hasOwnProperty.call(value || {}, key);
// The native side reports only fixed, path-free overlay codes.
const overlayFailureMessage = failure => {
  const code = /\[TweakloomOverlay:([A-Z_]{1,64})\]/.exec(String(failure?.message || ''))?.[1] || '';
  if (code === 'OVERLAY_LOAD_FAILED')
    return 'Overlay could not be opened: its window failed to load. Repair this Tweakloom installation, then try again.';
  if (code === 'PREFERENCES_UNREADABLE')
    return 'Overlay could not be opened: saved control settings could not be read. Existing settings were kept.';
  if (code === 'REQUEST_DENIED')
    return 'Overlay could not be opened: this page is no longer the active library. Reload it and try again.';
  if (code === 'INVALID_PAYLOAD')
    return 'Overlay could not be opened: this game’s controls could not be prepared for it.';
  return 'Overlay could not be opened.';
};
const REPEAT_SECONDS = Object.freeze([1, 2, 5, 10, 30]);
const REPEAT_OUTCOMES = Object.freeze({ accepted: 'last run accepted', rejected: 'last run rejected',
  skipped: 'last run skipped while busy', ended: 'trainer stopped' });
const defaults = () => ({ schema: 1, revision: 0, favorites: [], shortcuts: {}, variants: {}, edits: {}, modNames: {},
  autoRepeat: {}, keyScheme: 'function', gameKeySchemes: {},
  overlay: { shortcut: 'Control+Shift+O', opacity: 0.92, alwaysOnTop: true, favoritesOnly: false,
    display: { mode: 'app' }, position: 'top-right', size: 'normal', autoShow: false } });

// Default keys for controls without a saved key. Mirrors
// apps/workbench/desktop/key-scheme.cjs, which binds the same keys natively;
// apps/workbench/tests/key-scheme.test.cjs checks both assign identical keys.
const KeyScheme = (() => {
  const SCHEMES = ['function', 'numpad', 'trainer'];
  const ALIASES = new Map([['ctrl', 'control'], ['commandorcontrol', 'control'], ['option', 'alt'],
    ['cmd', 'meta'], ['command', 'meta'], ['super', 'meta'], ['win', 'meta'], ['windows', 'meta'],
    ['escape', 'esc'], ['return', 'enter']]);
  const comboKey = value => {
    if (typeof value !== 'string' || !value || value.length > 128) return null;
    const tokens = value.split('+');
    if (tokens.some(token => !token || token.trim() !== token)) return null;
    return tokens.map(token => {
      const lower = token.toLowerCase();
      const numpad = /^num(?:pad)?([0-9])$/.exec(lower);
      return numpad ? 'num' + numpad[1] : ALIASES.get(lower) ?? lower;
    }).sort().join('+');
  };
  const reserved = new Set(['F11', 'F12'].map(comboKey));
  const sequence = (tiers, keys) => tiers.flatMap(tier => keys.map(key => tier ? tier + '+' + key : key))
    .filter(key => !reserved.has(comboKey(key)));
  const SEQUENCES = {
    function: sequence(['', 'Shift', 'Control', 'Control+Shift'], Array.from({ length: 12 }, (_, index) => 'F' + (index + 1))),
    numpad: sequence(['', 'Control', 'Control+Alt'], ['Num1', 'Num2', 'Num3', 'Num4', 'Num5', 'Num6', 'Num7', 'Num8', 'Num9', 'Num0']),
  };
  const ownValue = (value, key) => {
    if (!value || typeof value !== 'object' || Array.isArray(value) || typeof key !== 'string') return undefined;
    try {
      const prototype = Object.getPrototypeOf(value);
      if (prototype !== Object.prototype && prototype !== null) return undefined;
      const descriptor = Object.getOwnPropertyDescriptor(value, key);
      return descriptor && Object.prototype.hasOwnProperty.call(descriptor, 'value') ? descriptor.value : undefined;
    } catch { return undefined; }
  };
  const resolve = (preferences, titleId) => {
    const game = ownValue(ownValue(preferences, 'gameKeySchemes'), titleId);
    if (SCHEMES.includes(game)) return game;
    const global = ownValue(preferences, 'keyScheme');
    return SCHEMES.includes(global) ? global : 'trainer';
  };
  const text = value => typeof value === 'string' ? value : '';
  const compare = (left, right) => left < right ? -1 : left > right ? 1 : 0;
  const ordered = controls => {
    // Store trainers' ref: and added trainers' mod: controls (see key-scheme.cjs).
    const references = controls.filter(control => typeof ownValue(control, 'id') === 'string'
      && /^(?:ref|mod):/.test(control.id));
    const sizes = new Map();
    for (const control of references) {
      const category = text(ownValue(control, 'category'));
      sizes.set(category, (sizes.get(category) || 0) + 1);
    }
    const seen = new Set();
    return references.filter(control => ['toggle', 'button'].includes(ownValue(control, 'type'))
      && !seen.has(control.id) && seen.add(control.id))
      .sort((a, b) => {
        const left = text(ownValue(a, 'category')), right = text(ownValue(b, 'category'));
        return sizes.get(right) - sizes.get(left) || compare(left, right)
          || compare(text(ownValue(a, 'name')), text(ownValue(b, 'name'))) || compare(a.id, b.id);
      });
  };
  const assignGroup = (keys, controls, overrides, reservedKeys, result) => {
    const list = ordered(controls);
    const saved = control => {
      const value = ownValue(overrides, control.id);
      return typeof value === 'string' ? value : null;
    };
    const taken = new Set(reservedKeys.map(comboKey).filter(Boolean));
    for (const control of list) { const key = comboKey(saved(control)); if (key) taken.add(key); }
    const waiting = [];
    const local = new Map();
    list.forEach((control, index) => {
      if (saved(control) !== null) return;
      const candidate = keys[index];
      if (candidate && !taken.has(comboKey(candidate))) { local.set(control.id, candidate); taken.add(comboKey(candidate)); }
      else waiting.push(control);
    });
    let next = list.length;
    for (const control of waiting) {
      while (next < keys.length && taken.has(comboKey(keys[next]))) next++;
      const candidate = next < keys.length ? keys[next++] : '';
      if (candidate) taken.add(comboKey(candidate));
      local.set(control.id, candidate);
    }
    for (const [id, key] of local) if (!result.has(id)) result.set(id, key);
  };
  const assign = ({ scheme, controls, overrides, reserved: reservedKeys = [] } = {}) => {
    if (!Object.prototype.hasOwnProperty.call(SEQUENCES, scheme)) return null;
    const groups = new Map();
    for (const control of Array.isArray(controls) ? controls.slice(0, 4096) : []) {
      const group = text(ownValue(control, 'group'));
      if (!groups.has(group)) groups.set(group, []);
      groups.get(group).push(control);
    }
    const result = new Map();
    for (const members of groups.values())
      assignGroup(SEQUENCES[scheme], members, overrides, Array.isArray(reservedKeys) ? reservedKeys : [], result);
    return result;
  };
  const shortcuts = (preferences, titleId, controls) => {
    const scheme = resolve(preferences, titleId);
    const overlay = ownValue(ownValue(preferences, 'overlay'), 'shortcut');
    return { scheme, keys: assign({ scheme, controls, overrides: ownValue(preferences, 'shortcuts'),
      reserved: typeof overlay === 'string' && overlay ? [overlay] : [] }) };
  };
  return Object.freeze({ SCHEMES: Object.freeze(SCHEMES), resolve, assign, shortcuts });
})();
window.TweakloomKeyScheme = KeyScheme;

// Arrange and the game page share this order: a saved setup's
// sections first (IDs of other stores and IDs gone from the library stay in
// place), then every control the setup does not name, grouped as the library
// groups them (a section of the same name takes them in). A setup is order
// and sections only: hiding is a separate choice per control.
// apps/workbench/tests/mod-list.test.cjs checks these rules.
const ModList = (() => {
  const SECTIONS = 32;
  const CONTROLS = 512;
  const SECTION_ID = /^s[0-9]{1,6}$/;
  const cleanLabel = value => String(value ?? '').replace(/[\x00-\x1f\x7f]/g, ' ').trim().slice(0, 60) || 'General';
  // rows: [{ id, category, favorite, hidden }] in library order. Sections by
  // shown size, then name; favorites first inside each, as on the game page.
  const groups = rows => {
    const byLabel = new Map();
    for (const row of rows) {
      const key = row.category || 'general';
      if (!byLabel.has(key)) byLabel.set(key, []);
      byLabel.get(key).push(row);
    }
    const shown = items => items.filter(row => !row.hidden).length;
    return [...byLabel.entries()].sort((a, b) => shown(b[1]) - shown(a[1]) || a[0].localeCompare(b[0]))
      .map(([label, items]) => ({ id: null, label,
        ids: [...items].sort((a, b) => Number(!!b.favorite) - Number(!!a.favorite)).map(row => row.id) }));
  };
  const order = (rows, setup = null) => {
    const sections = [];
    const placed = new Set();
    for (const section of setup?.sections || []) {
      const ids = [];
      for (const entry of section.controls || []) {
        if (placed.has(entry.id)) continue;
        placed.add(entry.id);
        ids.push(entry.id);
      }
      sections.push({ id: section.id, label: section.label, ids });
    }
    for (const group of groups(rows.filter(row => !placed.has(row.id)))) {
      const same = sections.find(section => section.label === group.label);
      if (same) same.ids.push(...group.ids);
      else sections.push(group);
    }
    return sections.filter(section => section.ids.length);
  };
  const copy = sections => sections.map(section => ({ ...section, ids: [...section.ids] }));
  const locate = (sections, id) => {
    for (const [at, section] of sections.entries()) {
      const index = section.ids.indexOf(id);
      if (index >= 0) return [at, index];
    }
    return null;
  };
  const settle = sections => sections.filter(section => section.ids.length);
  // One step up or down; past a section's edge the control joins the next one.
  const move = (sections, id, step) => {
    const next = copy(sections);
    const found = locate(next, id);
    if (!found || (step !== -1 && step !== 1)) return null;
    const [at, index] = found;
    const ids = next[at].ids;
    if (step < 0) {
      if (index > 0) [ids[index - 1], ids[index]] = [ids[index], ids[index - 1]];
      else if (at > 0) { ids.shift(); next[at - 1].ids.push(id); }
      else return null;
    } else if (index < ids.length - 1) [ids[index + 1], ids[index]] = [ids[index], ids[index + 1]];
    else if (at < next.length - 1) { ids.pop(); next[at + 1].ids.unshift(id); }
    else return null;
    return settle(next);
  };
  // A drop: before or after another control, or first in a section (by index).
  const place = (sections, id, { target = null, after = false, into = null } = {}) => {
    if (id === target) return null;
    const next = copy(sections);
    const found = locate(next, id);
    if (!found) return null;
    next[found[0]].ids.splice(found[1], 1);
    if (target !== null) {
      const spot = locate(next, target);
      if (!spot) return null;
      next[spot[0]].ids.splice(spot[1] + (after ? 1 : 0), 0, id);
    } else if (Number.isInteger(into) && next[into]) next[into].ids.unshift(id);
    else return null;
    const result = settle(next);
    return JSON.stringify(result) === JSON.stringify(settle(copy(sections))) ? null : result;
  };
  // The control starts a new section right after its own.
  const split = (sections, id, label) => {
    const next = copy(sections);
    const found = locate(next, id);
    if (!found) return null;
    next[found[0]].ids.splice(found[1], 1);
    next.splice(found[0] + 1, 0, { id: null, label: cleanLabel(label), ids: [id] });
    return settle(next);
  };
  const rename = (sections, index, label) => sections.map((section, at) => at === index ? { ...section, label } : section);
  const without = (sections, id) => settle(sections.map(section => ({ ...section, ids: section.ids.filter(item => item !== id) })));
  // The saved form, or null over the store's limits. Section IDs are kept where
  // valid and unique; others get the next free "sN".
  const toSetup = sections => {
    const kept = settle(sections);
    const ids = kept.flatMap(section => section.ids);
    if (kept.length > SECTIONS || ids.length > CONTROLS || new Set(ids).size !== ids.length) return null;
    const seen = new Set();
    const keep = kept.map(section => {
      const id = SECTION_ID.test(String(section.id ?? '')) && !seen.has(section.id) ? section.id : null;
      if (id) seen.add(id);
      return id;
    });
    let serial = 0;
    const fresh = () => {
      do serial++; while (seen.has('s' + serial));
      seen.add('s' + serial);
      return 's' + serial;
    };
    return { view: 'setup', sections: kept.map((section, at) => ({ id: keep[at] || fresh(), label: cleanLabel(section.label),
      controls: section.ids.map(id => ({ id })) })) };
  };
  return Object.freeze({ order, move, place, split, rename, without, toSetup, cleanLabel });
})();
window.TweakloomModList = ModList;
const KEY_SCHEME_LABELS = Object.freeze({ function: 'Function keys', numpad: 'Numpad', trainer: 'Trainer’s own keys' });
const pretty = (value) => String(value || '').replace(/CommandOrControl/g, 'Ctrl').replace(/Control/g, 'Ctrl')
  .replace(/num([0-9])/gi, 'Num$1');
const canonical = (value) => String(value || '').toLowerCase().replace(/\s/g, '')
  .replace(/commandorcontrol|ctrl/g, 'control').replace(/cmd|meta|win(dows)?/g, 'super')
  .replace(/numpad(?=[0-9])/g, 'num').split('+').sort().join('+');
const storeName = (value) => ({ steam: 'Steam', epic: 'Epic Games', gog: 'GOG', xbox: 'Xbox',
  windows: 'Microsoft Store', origin: 'EA', uplay: 'Ubisoft' }[value] || value || 'Other source');
const keyName = (event) => {
  if (/^Key[A-Z]$/.test(event.code)) return event.code.slice(3);
  if (/^Digit[0-9]$/.test(event.code)) return event.code.slice(5);
  if (/^Numpad[0-9]$/.test(event.code)) return 'num' + event.code.slice(6);
  if (/^F([1-9]|1[0-9]|2[0-4])$/.test(event.code)) return event.code;
  return ({ Space: 'Space', ArrowUp: 'Up', ArrowDown: 'Down', ArrowLeft: 'Left', ArrowRight: 'Right',
    Insert: 'Insert', Delete: 'Delete', Home: 'Home', End: 'End', PageUp: 'PageUp', PageDown: 'PageDown',
    Tab: 'Tab', Backspace: 'Backspace' })[event.code] || null;
};
const accelerator = (event) => {
  const key = keyName(event);
  if (!key) return null;
  return [event.ctrlKey && 'Control', event.altKey && 'Alt', event.shiftKey && 'Shift',
    event.metaKey && 'Super', key].filter(Boolean).join('+');
};

window.TweakloomControlView = Object.freeze({ create(bridge, data, changed = () => {}) {
  let prefs = defaults();
  let ready = false;
  let error = '';
  let overlayFeedback = false;
  let panel = null;
  let mounted = null; // { titleId, title } of the game page on screen
  const trainer = window.tweakloomTrainer;
  let runtime = null;
  let runtimeValid = false;
  let runtimeError = '';
  let runtimeBusy = '';
  let gameLaunch = null;
  // Trainers people added to a game (Trainers/<titleId>/<modId>/ beside Tweakloom.exe):
  // listed live by the native side, never baked into this page. Their controls
  // join the game's list with mod: IDs, so favorites, names, order and hiding
  // work across trainers.
  const modsBridge = window.tweakloomMods;
  const addedMods = new Map(); // titleId -> { status, mods, found, rows, code }
  const modLoads = new Map();
  let modsRevision = 0; // Changes whenever a game's added trainers are listed again.
  const MOD_FORMATS = Object.freeze({ 'tweakloom-lua': 'Lua trainer', trainerlib: 'DLL trainer',
    'cheat-engine-table': 'Cheat Engine table', 'launch-only': 'Program (launch only)' });
  const MOD_CONTROL = /^mod:[A-Za-z0-9_-]{1,80}:[0-9a-f]{24}$/;
  const addedRows = titleId => addedMods.get(titleId)?.rows || [];
  const modRowsFor = mods => mods.flatMap(mod => (Array.isArray(mod.controls) ? mod.controls : [])
    .filter(control => typeof control?.id === 'string' && MOD_CONTROL.test(control.id))
    .map(control => [String(control.name), String(mod.name), String(control.kind), null, null, 0,
      { id: control.id, variantId: null, trainerId: null, hotkeys: [], defaultShortcuts: [], runtime: 'unavailable',
        modId: mod.id, modName: String(mod.name), modFormat: mod.format }]));
  // Entries of the old Mods folder that were not moved into Trainers: a short path
  // (as the store reports it) and why. Anything else in the reply is ignored.
  const MIGRATION_REASONS = Object.freeze({ MOD_EXISTS: 'already in Trainers', MOD_PATH_UNSAFE: 'its name can’t be used',
    MOD_WRITE_FAILED: 'could not be moved' });
  const migrationIssues = value => (Array.isArray(value) ? value.slice(0, 64) : [])
    .filter(issue => typeof issue?.path === 'string' && issue.path && typeof issue.code === 'string')
    .map(issue => ({ path: issue.path.replace(/[\x00-\x1f\x7f]/g, '').slice(0, 160), code: issue.code.slice(0, 64) }))
    .filter(issue => issue.path);
  const migrationNotice = issues => {
    const shown = issues.slice(0, 5).map(issue => issue.path + ' (' + (MIGRATION_REASONS[issue.code] || 'not moved') + ')');
    const more = issues.length - shown.length;
    return 'Some trainers in the old Mods folder were not moved: ' + shown.join(', ')
      + (more > 0 ? ' and ' + more + ' more' : '') + '.';
  };
  // One list request per game at a time; the page redraws when it settles.
  const loadMods = titleId => {
    if (typeof modsBridge?.list !== 'function') return Promise.resolve();
    if (modLoads.has(titleId)) return modLoads.get(titleId);
    const before = addedMods.get(titleId) || { mods: [], found: [], rows: [] };
    if (!addedMods.has(titleId)) addedMods.set(titleId, { ...before, status: 'loading' });
    const load = Promise.resolve().then(() => modsBridge.list(titleId)).then(async reply => {
      if (reply?.ok === true && Array.isArray(reply.mods) && Array.isArray(reply.found)) {
        const entry = { status: 'ready', mods: reply.mods, found: reply.found, rows: modRowsFor(reply.mods),
          revision: ++modsRevision, overlaps: [], unchecked: [], migrationIssues: migrationIssues(reply.migrationIssues) };
        addedMods.set(titleId, entry);
        // Two or more trainers it can compare: ask which controls may change the same value (read only).
        if (typeof modsBridge.overlaps === 'function' && reply.mods.length >= 2) {
          try {
            const found = await modsBridge.overlaps(titleId);
            if (found?.ok === true && Array.isArray(found.overlaps) && Array.isArray(found.unchecked)
                && addedMods.get(titleId) === entry)
              addedMods.set(titleId, { ...entry, overlaps: found.overlaps.slice(0, 64), unchecked: found.unchecked.slice(0, 64) });
          } catch { /* Advisory only: the list stands without it. */ }
        }
      } else addedMods.set(titleId, { ...before, status: 'failed', code: String(reply?.code || '') });
    }).catch(() => addedMods.set(titleId, { ...before, status: 'failed', code: '' })).finally(() => {
      modLoads.delete(titleId);
      if (mounted?.titleId === titleId) panel?.draw();
    });
    modLoads.set(titleId, load);
    return load;
  };
  const modMessage = code => ({
    MOD_DLL_ALONE: 'A DLL can’t run by itself. Add the whole trainer folder (trainer.json with its binaries folder).',
    MOD_LUA_NEEDS_PROJECT: 'A Lua file needs its project. Add the folder with manifest.toml and controls.json.',
    MOD_UNRECOGNISED: 'Tweakloom doesn’t recognise this as a trainer. It can add Cheat Engine tables (.CT), trainer '
      + 'folders, Tweakloom Lua projects and programs (.exe).',
    MOD_MIXED: 'This holds more than one kind of trainer. Add each one on its own.',
    MOD_PATH_UNSAFE: 'This trainer contains links to other folders. Copy its files into an ordinary folder first.',
    MOD_PATH_INVALID: 'Only files and folders on this PC can be added.',
    MOD_NOT_FOUND: 'That file or folder can’t be read.',
    MOD_TOO_LARGE: 'This trainer is larger than 64 MB.',
    MOD_TOO_MANY_FILES: 'This trainer has more than 256 files.',
    MOD_TOO_DEEP: 'This trainer’s folders are nested too deeply.',
    MOD_FILE_NAME_INVALID: 'A file in this trainer has a name Windows can’t use safely. Rename it and try again.',
    MOD_CONTROLS_INVALID: 'This trainer’s list of controls could not be read.',
    MOD_MANIFEST_INVALID: 'This Lua project’s manifest.toml could not be read.',
    MOD_TABLE_INVALID: 'This Cheat Engine table could not be read safely.',
    MOD_TRAINER_INVALID: 'A trainer folder needs trainer.json and exactly one trainer DLL in its binaries folder.',
    MOD_CHANGED: 'The files changed after they were checked. Choose them again.',
    MOD_LIMIT: 'This game already has 32 added trainers. Remove one first.',
    MOD_EXISTS: 'A trainer with that folder name already exists.',
    MOD_UNKNOWN: 'That trainer is no longer in the Trainers folder.',
    MOD_WRITE_FAILED: 'The trainer could not be saved in the Trainers folder. Check that the folder can be written.',
    MOD_DISPLAY_NAME_INVALID: 'Use a name of 1 to 80 characters.',
    MOD_JSON_INVALID: 'Its mod.json is not valid. Remove it from the Trainers folder and add the trainer again.',
    MOD_NEWER: 'It was added by a newer Tweakloom.',
    MOD_TITLE_INVALID: 'This game can’t have added trainers.',
    MOD_PACKAGE_INVALID: 'This shared trainer file is damaged, or it was changed after it was shared.',
    MOD_COPY_UNSUPPORTED: 'Only Lua projects and Cheat Engine tables can be copied and edited.',
    MOD_LUA_PROBLEMS: 'This Lua trainer has problems. Fix them in its file, then try again:',
    MOD_LUA_HOST_MISSING: 'Tweakloom’s Lua helper is missing. Prepare the portable application again.',
    MOD_LUA_UNREADABLE: 'This Lua trainer could not be read. Check that tweakloom.mod { … } is at the top of the file.',
  })[code] || 'Trainers are not available right now. Try again.';
  const modWarning = code => ({
    DLL_UNREVIEWED: 'A DLL trainer is third-party code nobody has reviewed.',
    CT_SCRIPTS: 'This table has scripts. They run inside Cheat Engine, not in Tweakloom.',
    CT_RUNTIME_ENTRIES: 'This table creates its entries when it runs, so none are listed yet.',
    LAUNCH_ONLY: 'A program runs on its own: Tweakloom can’t see or undo what it changes.',
    LUA_DEFAULT_SCRIPT: 'No Lua script yet: each control writes its value directly.',
  })[code] || '';
  // An added Lua project runs on the own host, a DLL trainer folder on trainerlib,
  // a Cheat Engine table in Cheat Engine. Programs are only launched.
  const MOD_ENGINES = Object.freeze({ 'tweakloom-lua': 'own', trainerlib: 'trainerlib', 'cheat-engine-table': 'ce' });
  // Why a mod could not be compared with the others (mod_overlaps).
  const UNCHECKED = Object.freeze({ opaque: 'Tweakloom can’t check what it changes.',
    'runtime-entries': 'Its entries appear only when it runs, so they can’t be checked yet.',
    'approval-required': 'Overlap checks wait for your approval.',
    changed: 'Its files changed, so it wasn’t checked. Review it to check it again.',
    unreadable: 'Its files can’t be read to check it.' });
  const MOD_KEY = /^[a-z0-9]+(?:-[a-z0-9]+)*$/;
  const LEGACY_ADDED_LANE = 'added:store-trainer';
  const addedLaneId = folderId => folderId === 'store-trainer' ? LEGACY_ADDED_LANE : folderId;
  const laneIdValid = value => typeof value === 'string' && value.length <= 48
    && (MOD_KEY.test(value) || value === LEGACY_ADDED_LANE);
  const failureCode = failure => String(failure?.code
    || /\[TweakloomNative:([A-Z_]{1,64})\]/.exec(String(failure?.message || ''))?.[1] || '');
  // IN_USE names the mod (and control) already changing that value: [holder:<modId> <controlId>].
  const inUseHolder = failure => {
    if (failureCode(failure) !== 'IN_USE') return null;
    const match = /\[holder:(added:store-trainer|[a-z0-9]+(?:-[a-z0-9]+)*)(?: ((?:ref|mod):[A-Za-z0-9:_-]{1,150}))?\]/
      .exec(String(failure?.message || ''));
    return match && laneIdValid(match[1]) ? { modId: match[1], controlId: match[2] || null } : { modId: null, controlId: null };
  };
  const pairKey = (left, right) => [String(left), String(right)].sort().join(' ');
  // A code-first Lua mod's problems as "line N: message" rows.
  const problemList = problems => {
    const list = make('ul', 'mod-problems');
    for (const row of (Array.isArray(problems) ? problems : []).slice(0, 20)) {
      if (!row || typeof row.message !== 'string') continue;
      list.append(make('li', '', (Number.isSafeInteger(row.line) && row.line > 0 ? 'line ' + row.line + ': ' : '')
        + (row.message || String(row.code || 'problem'))));
    }
    return list.childNodes.length ? list : null;
  };
  // Lua trainers whose files were saved while they ran: they keep running as started.
  const changedWhileRunning = new Set();
  if (typeof modsBridge?.onChanged === 'function') {
    try {
      modsBridge.onChanged(change => {
        if (!change || typeof change.titleId !== 'string' || typeof change.modId !== 'string') return;
        if (modActive(modRuntime(addedLaneId(change.modId)))) changedWhileRunning.add(change.titleId + ' ' + change.modId);
        if (mounted?.titleId !== change.titleId) return;
        // Read the trainer again once any list request already under way has settled.
        const pending = modLoads.get(change.titleId);
        void (pending ? pending.then(() => loadMods(change.titleId)) : loadMods(change.titleId));
      });
    } catch { /* Without updates, trainers are read again on the next visit. */ }
  }
  // This session's answers: "Run both anyway, don't ask again" and "Run both" DLL trainers.
  const sharedPairs = new Set();
  const dllPairs = new Set();
  const runtimePending = new Set();
  const activeRuntime = () => !!runtime && (runtime.cleanup.required
    || ['starting', 'ready', 'stopping', 'cleanup-required'].includes(runtime.phase));
  // A Lua trainer on the own host: fixed text plus only its binding ID or the
  // observed game build, both validated by the native controller.
  const ownMessage = (code, detail) => {
    const binding = typeof detail?.binding === 'string' && /^[a-z0-9]+(?:-[a-z0-9]+)*$/.test(detail.binding)
      ? detail.binding.slice(0, 64) : '';
    const build = typeof detail?.build === 'string' && /^[0-9]{1,10}$/.test(detail.build) ? detail.build : '';
    return ({
      OWN_CONTROLS_INVALID: 'This trainer’s controls could not be read. Check its Lua file.',
      OWN_CONTROLS_UNSUPPORTED: 'This trainer has a choice or text control, which cannot run yet. Use toggles and numbers.',
      OWN_ENTRYPOINT_INVALID: 'This trainer’s Lua file could not be read.',
      OWN_LOCATIONS_MISSING: 'This trainer does not know where its values are yet. Add their memory locations in its Lua file.',
      OWN_LOCATIONS_INVALID: 'A location in this trainer is invalid' + (binding ? ' (' + binding + ')' : '')
        + '. Fix it in its Lua file.',
      OWN_BUILD_UNLISTED: 'This trainer has no locations for this game build' + (build ? ' (' + build + ')' : '')
        + '. Add them in its Lua file.',
      OWN_LOCATION_NOT_FOUND: 'A location in this trainer' + (binding ? ' (' + binding + ')' : '')
        + ' was not found in the running game. Check it in its Lua file.',
      OWN_ATTACH_FAILED: 'Tweakloom could not open the game’s memory. Close other tools using it and try again.',
      OWN_PROGRAM_INVALID: 'This trainer could not start. Check its controls and Lua.',
      OWN_HOST_MISSING: 'Running Lua trainers is not installed in this copy of Tweakloom.',
      OWN_HOST_INVALID: 'The Lua trainer host failed its integrity check. Prepare the portable application again.',
      SCRIPT_FAILED: 'The trainer’s Lua script failed. Its values were put back where possible.',
      UNRESOLVED: 'That value is not in the game’s memory right now. Try again in game.',
    })[code] || '';
  };
  const runtimeMessage = failure => {
    const code = String(failure?.code || /\[TweakloomNative:([A-Z_]{1,64})\]/.exec(String(failure?.message || ''))?.[1]
      || runtime?.error?.code || '');
    const own = ownMessage(code, failure?.detail || (runtime?.error?.code === code ? runtime.error.detail : null));
    if (own) return own;
    if (code === 'GAME_RESTART_REQUIRED')
      return 'Restart the game before starting another trainer session in its process.';
    if (code === 'HOSTING_UNSUPPORTED') return 'This trainer requires unsupported hosting options.';
    if (code === 'PLATFORM_UNSUPPORTED')
      return 'Start trainer currently supports Steam installations only. Select the Steam store for this game.';
    if (/GAME_NOT_RUNNING|PROCESS_NOT_FOUND|TARGET_NOT_FOUND/.test(code))
      return 'Start the game, then choose Start trainer again.';
    if (code === 'GAME_VERSION_UNAVAILABLE')
      return 'Game version unverified. Check the installed game before retrying.';
    if (/VERSION|BUILD_MISMATCH/.test(code))
      return 'Game version does not match this trainer. Update the game or select a compatible trainer.';
    if (/RUNTIME|COMPONENT|BINARY_MISSING|PLUGIN/.test(code))
      return 'Native trainer runtime is missing or unavailable. Repair this Tweakloom installation.';
    if (code === 'OUTCOME_UNKNOWN') return 'Outcome unknown. Stop the trainer and check cleanup status.';
    if (code === 'CONNECTION_LOST') return 'Connection lost. Stop the trainer and check cleanup status.';
    if (/CLEANUP/.test(code))
      return 'Native cleanup is unconfirmed. Close the game and restart Tweakloom before starting again.';
    if (code === 'VALUE_REJECTED') return 'Native engine rejected the value. The prior reported state was kept.';
    return 'Trainer action could not be completed. Check the game and trainer status before trying again.';
  };
  const applyRuntime = snapshot => {
    const phases = ['idle', 'starting', 'ready', 'stopping', 'closed', 'cleanup-required', 'failed'];
    if (!snapshot || snapshot.schema !== 1 || !Number.isSafeInteger(snapshot.revision) || snapshot.revision < 0)
      throw new Error('Invalid trainer revision');
    if (runtime && snapshot.revision <= runtime.revision) return;
    if (!phases.includes(snapshot.phase) || typeof snapshot.ready !== 'boolean'
        || !snapshot.cleanup || typeof snapshot.cleanup.required !== 'boolean'
        || !Array.isArray(snapshot.controls) || snapshot.controls.length > 4096
        || ![snapshot.titleId, snapshot.variantId].every(value => value === null
          || (typeof value === 'string' && value.length <= 160))) throw new Error('Invalid trainer snapshot');
    const seen = new Set();
    for (const control of snapshot.controls) {
      if (!control || typeof control.id !== 'string' || control.id.length > 160 || seen.has(control.id)
          || typeof control.type !== 'string' || control.type.length > 64
          // changed/unresolved: a Lua trainer's value (the game moved it / not in memory now).
          || !['unknown', 'pending', 'accepted', 'observed', 'rejected', 'changed', 'unresolved'].includes(control.status)
          || !(control.value === null || (typeof control.value === 'number' && Number.isFinite(control.value)))
          || !(control.requested === null || (typeof control.requested === 'number' && Number.isFinite(control.requested)))
          // held: the trainer keeps this value in place (Freeze).
          || !(control.held === undefined || typeof control.held === 'boolean'))
        throw new Error('Invalid trainer controls');
      if (!(control.modId === undefined || laneIdValid(control.modId))) throw new Error('Invalid trainer controls');
      // paused: its hold waits while another mod's change covers that memory; coveredBy names that mod.
      if (!(control.paused === undefined || typeof control.paused === 'boolean')
          || !(control.coveredBy === undefined || (control.coveredBy && laneIdValid(control.coveredBy.modId)
            && (control.coveredBy.controlId === undefined || (typeof control.coveredBy.controlId === 'string'
              && /^(?:ref|mod):[A-Za-z0-9:_-]{1,150}$/.test(control.coveredBy.controlId))))))
        throw new Error('Invalid trainer controls');
      if (['min', 'max', 'step'].some(key => control[key] !== undefined
          && (typeof control[key] !== 'number' || !Number.isFinite(control[key])))
          || (control.step !== undefined && control.step <= 0)
          || (control.min !== undefined && control.max !== undefined && control.min > control.max))
        throw new Error('Invalid trainer bounds');
      seen.add(control.id);
    }
    // Several mods of one game: each with its own phase, error and cleanup.
    if (snapshot.mods !== undefined && (!Array.isArray(snapshot.mods) || snapshot.mods.length > 34
        || snapshot.mods.some(mod => !mod || !laneIdValid(mod.modId)
          || !['own', 'trainerlib', 'ce'].includes(mod.engine) || !phases.includes(mod.phase)
          || typeof mod.ready !== 'boolean' || !mod.cleanup || typeof mod.cleanup.required !== 'boolean'
          || !(mod.hosting === undefined || mod.hosting === null || ['external', 'game'].includes(mod.hosting))
          || !(mod.error === null || (mod.error && typeof mod.error.code === 'string' && mod.error.code.length <= 64)))))
      throw new Error('Invalid trainer mods');
    const before = runtime;
    runtime = { ...snapshot, cleanup: { ...snapshot.cleanup },
      controls: snapshot.controls.map(control => ({ ...control })),
      error: snapshot.error ? { ...snapshot.error } : null,
      mods: Array.isArray(snapshot.mods) ? snapshot.mods.map(mod => ({ ...mod, cleanup: { ...mod.cleanup },
        error: mod.error ? { ...mod.error } : null })) : null };
    runtimeValid = true;
    runtimeError = '';
    panel?.draw();
    autoShowOverlay(before);
  };
  const sameRuntime = (titleId, variantId) => runtimeValid && runtime?.titleId === titleId
    && runtime?.variantId === variantId && runtime.phase === 'ready' && runtime.ready
    && !runtime.cleanup.required;
  // Several mods run together for one game; a group snapshot lists each one.
  const grouped = () => runtimeValid && Array.isArray(runtime?.mods);
  const modRuntime = modId => grouped() ? runtime.mods.find(mod => mod.modId === modId) || null : null;
  const modActive = mod => !!mod && (mod.cleanup.required || ['starting', 'ready', 'stopping', 'cleanup-required'].includes(mod.phase));
  const modReady = mod => !!mod && mod.phase === 'ready' && mod.ready && !mod.cleanup.required;
  const invokeRuntime = async (method, args) => {
    const snapshot = args === undefined ? await trainer[method]() : await trainer[method](args);
    applyRuntime(snapshot);
  };
  const runtimeAction = async (method, args) => {
    if (!trainer || runtimeBusy || (method === 'start' && gameLaunch?.pending)) return;
    runtimeBusy = method; runtimeError = ''; panel?.draw();
    try { await invokeRuntime(method, args); }
    catch (failure) { runtimeError = runtimeMessage(failure); }
    finally { runtimeBusy = ''; panel?.draw(); }
  };
  const volatileVariants = new Map();
  const apply = (snapshot) => {
    if (!snapshot || snapshot.schema !== 1 || !Number.isSafeInteger(snapshot.revision)
        || !Array.isArray(snapshot.favorites) || !snapshot.shortcuts || !snapshot.variants || !snapshot.overlay)
      throw new Error('Invalid preference snapshot');
    if (ready && snapshot.revision <= prefs.revision) return;
    prefs = snapshot;
    ready = true;
    error = '';
    overlayFeedback = false;
    panel?.draw();
    changed();
  };
  let unsubscribe, unsubscribeTrainer;
  if (trainer) {
    try {
      unsubscribeTrainer = trainer.onChanged(snapshot => {
        try { applyRuntime(snapshot); }
        catch { runtimeValid = false; runtimeError = 'Trainer status could not be read. Stop the trainer or reload to check.'; panel?.draw(); }
      });
      Promise.resolve(trainer.state()).then(applyRuntime).catch(() => {
        if (runtimeValid) return; // An earlier query cannot invalidate a newer pushed snapshot.
        runtimeValid = false; runtimeError = 'Trainer status could not be read. Reload to check.'; panel?.draw();
      });
    } catch { runtimeError = 'Native trainer runtime is unavailable. Reload to check.'; }
  }
  if (bridge) {
    try {
      unsubscribe = bridge.onChanged((snapshot) => {
        try { apply(snapshot); } catch { error = 'Preferences could not be read.'; panel?.draw(); }
      });
      Promise.resolve(bridge.preferences()).then(apply).catch(() => {
        error = 'Preferences could not be read. Existing saved settings were kept.';
        panel?.draw();
      });
    } catch { error = 'Preferences could not be read.'; }
  }
  // Your order (the "setup") and saved values: a separate native store (mod-layouts.json).
  // Entries are stable control IDs; origin always comes from the catalog row.
  const layoutBridge = typeof bridge?.layouts === 'function' && typeof bridge?.updateLayout === 'function';
  let layouts = { schema: 1, revision: 0, games: {} };
  let layoutsReady = false;
  let layoutsError = '';
  let unsubscribeLayouts;
  const layoutsMessage = failure => String(failure?.message || failure || '').includes('LAYOUTS_NEWER')
    ? 'Your order and saved values were saved by a newer Tweakloom. They were left unchanged; update Tweakloom to use them.'
    : 'Your order and saved values could not be read. Existing ones were kept.';
  const applyLayouts = snapshot => {
    if (!snapshot || snapshot.schema !== 1 || !Number.isSafeInteger(snapshot.revision) || snapshot.revision < 0
        || !snapshot.games || typeof snapshot.games !== 'object' || Array.isArray(snapshot.games))
      throw new Error('Invalid layouts snapshot');
    if (layoutsReady && snapshot.revision <= layouts.revision) return;
    layouts = snapshot;
    layoutsReady = true;
    layoutsError = '';
    panel?.draw();
  };
  if (layoutBridge) {
    try {
      if (typeof bridge.onLayoutsChanged === 'function') unsubscribeLayouts = bridge.onLayoutsChanged(snapshot => {
        try { applyLayouts(snapshot); } catch { layoutsError = layoutsMessage(); panel?.draw(); }
      });
      Promise.resolve(bridge.layouts()).then(applyLayouts).catch(failure => {
        layoutsError = layoutsMessage(failure);
        panel?.draw();
      });
    } catch { layoutsError = layoutsMessage(); }
  }
  const commitLayout = async command => {
    if (!layoutBridge || !layoutsReady) throw new Error('Layouts unavailable');
    try {
      const snapshot = await bridge.updateLayout(command);
      applyLayouts(snapshot);
      return snapshot;
    } catch (failure) {
      if (String(failure?.message || failure).includes('Layouts saved;')) {
        layoutsReady = false;
        layoutsError = 'Your order was saved, but this view could not confirm the update. Reload to check.';
        panel?.draw();
      }
      throw failure;
    }
  };
  const gameLayout = titleId => own(layouts.games, titleId) ? layouts.games[titleId] : null;
  const presetsFor = (titleId, id) => {
    const presets = gameLayout(titleId)?.presets;
    return presets && own(presets, id) && Array.isArray(presets[id]) ? presets[id] : [];
  };
  // A preset applies only within the live engine's reported range and step.
  const fitsBounds = (value, native) => {
    if (!native || typeof value !== 'number' || !Number.isFinite(value)) return false;
    if (native.min !== undefined && value < native.min) return false;
    if (native.max !== undefined && value > native.max) return false;
    if (native.step === undefined) return true;
    const steps = (value - (native.min ?? 0)) / native.step;
    return Math.abs(steps - Math.round(steps)) < 1e-9;
  };
  // Auto-repeat runs in the native main process; this view only shows its status.
  let repeatStatus = null;
  let unsubscribeRepeat;
  const applyRepeat = status => {
    if (!status || status.schema !== 1 || !Number.isSafeInteger(status.revision) || status.revision < 0
        || !Array.isArray(status.controls) || status.controls.length > 1000
        || ![status.titleId, status.variantId].every(value => value === null
          || (typeof value === 'string' && value.length <= 160))) throw new Error('Invalid auto-repeat status');
    if (repeatStatus && status.revision <= repeatStatus.revision) return;
    const controls = new Map();
    for (const row of status.controls) {
      if (!row || typeof row.id !== 'string' || row.id.length > 160 || controls.has(row.id)
          || !REPEAT_SECONDS.includes(row.seconds) || !['running', 'paused'].includes(row.state)
          || !(row.lastOutcome === null || own(REPEAT_OUTCOMES, row.lastOutcome)))
        throw new Error('Invalid auto-repeat control');
      controls.set(row.id, { seconds: row.seconds, state: row.state, lastOutcome: row.lastOutcome });
    }
    repeatStatus = { revision: status.revision, titleId: status.titleId, variantId: status.variantId, controls };
    panel?.draw();
  };
  if (typeof bridge?.onAutoRepeatChanged === 'function' && typeof bridge.autoRepeatState === 'function') {
    try {
      unsubscribeRepeat = bridge.onAutoRepeatChanged(status => {
        try { applyRepeat(status); } catch { repeatStatus = null; panel?.draw(); }
      });
      Promise.resolve(bridge.autoRepeatState()).then(status => { if (status) applyRepeat(status); })
        .catch(() => { /* Saved choices still show; live status arrives with the next change. */ });
    } catch { repeatStatus = null; }
  }
  window.addEventListener('focus', () => { if (mounted) void loadMods(mounted.titleId); });
  window.addEventListener('beforeunload', () => {
    try { unsubscribe?.(); } catch { /* Native owner handles lifecycle cleanup. */ }
    try { unsubscribeTrainer?.(); } catch { /* Unsubscribe is the only unload action. */ }
    try { unsubscribeRepeat?.(); } catch { /* Unsubscribe is the only unload action. */ }
    try { unsubscribeLayouts?.(); } catch { /* Unsubscribe is the only unload action. */ }
  }, { once: true });

  const selection = (titleId) => {
    const rows = own(data.mods, titleId) && Array.isArray(data.mods[titleId]) ? data.mods[titleId] : [];
    const ids = new Set(rows.filter(row => row[6]?.variantId).map(row => row[6].variantId));
    const managed = Array.isArray(data.datapack_trainers) && data.datapack_trainers.includes(titleId);
    const managedIds = row => managed ? data.datapack_variants?.[row[4]] || [] : [];
    const variants = (own(data.variants, titleId) && Array.isArray(data.variants[titleId])
      ? data.variants[titleId] : []).filter(row => ids.has(row[4]) || managedIds(row).length > 0);
    for (const id of ids) if (!variants.some(row => row[4] === id)) variants.push(['', '', 0, 0, id]);
    const installed = (data.installed || []).find(game => game.stable_id === titleId);
    const installedStore = installed?.store?.toLowerCase();
    const desired = volatileVariants.get(titleId) || prefs.variants[titleId];
    const selected = variants.find(row => row[4] === desired)
      || variants.find(row => ids.has(row[4]) && managedIds(row).includes(installed?.app_id))
      || variants.find(row => managedIds(row).includes(installed?.app_id))
      || variants.find(row => row[0] === installedStore) || variants[0];
    const added = addedRows(titleId);
    return { rows: [...rows.filter(row => !row[6]?.variantId || row[6].variantId === selected?.[4]), ...added],
      allRows: added.length ? [...rows, ...added] : rows, variants, variantId: selected?.[4] || null };
  };
  const savedEdit = row => own(prefs.edits, row[6]?.id) ? prefs.edits[row[6].id] : null;
  const savedRepeat = id => own(prefs.autoRepeat, id) && REPEAT_SECONDS.includes(prefs.autoRepeat[id])
    ? prefs.autoRepeat[id] : null;
  // Runtime state applies only to the same title and store as the shown row.
  const liveRepeat = (id, titleId, variantId) => {
    const live = repeatStatus?.titleId === titleId && repeatStatus.variantId === variantId
      ? repeatStatus.controls.get(id) : null;
    return live && live.seconds === savedRepeat(id) ? live : null;
  };
  const hidden = row => savedEdit(row)?.hidden === true;
  const baseCategory = value => value || 'General';
  const presentation = row => {
    const edit = savedEdit(row);
    return [edit?.name ?? row[0], edit?.category ?? baseCategory(row[1]), ...row.slice(2)];
  };
  const storeLabels = selected => new Map(selected.variants.map(row => [row[4], storeName(row[0])
    + (selected.variants.filter(item => item[0] === row[0]).length > 1 ? ' · ' + row[4] : '')]));
  // Sections by size then name; favorites first inside each section.
  const groupRows = rows => {
    const groups = new Map();
    for (const row of rows) {
      const key = row[1] || 'general';
      if (!groups.has(key)) groups.set(key, []);
      groups.get(key).push(row);
    }
    const ordered = [...groups.entries()].sort((a, b) => b[1].length - a[1].length || a[0].localeCompare(b[0]));
    const starred = row => Number(prefs.favorites.includes(row[6]?.id));
    for (const [, items] of ordered) items.sort((a, b) => starred(b) - starred(a));
    return ordered;
  };
  // Where a control comes from, recomputed from the catalog row every time.
  const originLabel = (row, stores) => row[6]?.modId ? row[6].modName + ' · third-party'
    : (stores.get(row[6]?.variantId) || 'Other store') + ' · third-party';
  // Dialog failures: a committed-but-unconfirmed save is never reported as kept.
  const saveFailure = failure => {
    const message = String(failure?.message || failure || '');
    if (message.includes('Preferences saved;') || message.includes('Layouts saved;'))
      return 'Saved, but this view could not confirm it. Reload to check.';
    if (message.includes('LAYOUTS_NEWER')) return 'Saved layouts come from a newer Tweakloom and were left unchanged.';
    if (/limit/i.test(message)) return 'Too many saved changes. Remove some with Saved settings, then try again.';
    return 'Could not save. Existing settings were kept.';
  };
  const textProblem = (value, maximum) => value.length > maximum || /[\x00-\x1f\x7f]/.test(value);
  const textField = (form, id, labelText, value, maximum, hintText) => {
    const group = make('div', 'field');
    const label = make('label', '', labelText);
    label.htmlFor = id;
    const input = make('input');
    input.id = id; input.type = 'text'; input.autocomplete = 'off'; input.maxLength = maximum; input.value = value;
    group.append(label, input);
    if (hintText) {
      const hint = make('p', 'muted field-hint', hintText);
      hint.id = id + '-hint';
      input.setAttribute('aria-describedby', hint.id);
      group.append(hint);
    }
    input.addEventListener('input', () => input.removeAttribute('aria-invalid'));
    form.append(group);
    return input;
  };
  const launchGame = async (titleId, variantId) => {
    if (gameLaunch?.pending || typeof trainer?.startGame !== 'function') return;
    const request = { titleId, variantId, pending: true, message: '', failed: false };
    gameLaunch = request; panel?.draw();
    try {
      const response = await trainer.startGame({ titleId, variantId });
      if (response?.status !== 'requested') throw new Error('Invalid launch response');
      request.message = 'Launch requested in Steam. Start trainer once the game is open.';
    } catch (failure) {
      request.failed = true;
      const code = failure?.code || /\[TweakloomNative:([A-Z_]{1,64})\]/.exec(String(failure?.message || ''))?.[1];
      request.message = ({ GAME_NOT_INSTALLED: 'Install the selected game in Steam first.',
        GAME_INSTALL_UNCERTAIN: 'Installed game could not be matched. Check Steam and refresh your library.',
        GAME_LAUNCH_INVALID: 'Game launch metadata is unavailable. Refresh the library and try again.',
        GAME_LAUNCH_UNSUPPORTED: 'Start game currently supports installed Steam games.',
        GAME_LAUNCH_BUSY: 'A game launch request is already pending.' })[code]
        || 'Steam could not open the game. Open Steam and try again.';
    } finally { request.pending = false; panel?.draw(); }
  };
  const trainerKeys = row => row[6]?.defaultShortcuts || (row[4] ? String(row[4]).split(' / ') : []);
  // Catalog trainer of a row: one store can list several trainers, and keys
  // are assigned per trainer exactly as the native plan for one trainer.
  const groupOf = row => {
    const trainerId = row[6]?.trainerId;
    return typeof trainerId === 'string' || Number.isFinite(trainerId) ? String(trainerId).slice(0, 64) : '';
  };
  const schemeInput = rows => rows.map(row => ({ id: row[6]?.id, name: row[0], category: row[1], type: row[2],
    group: groupOf(row) }));
  const schemeMemo = new WeakMap();
  // Scheme keys for the shown store of one game, from its raw catalog rows.
  const schemeKeys = titleId => {
    const selected = selection(titleId);
    let byTitle = schemeMemo.get(prefs);
    if (!byTitle) { byTitle = new Map(); schemeMemo.set(prefs, byTitle); }
    const memoKey = titleId + '\u0000' + (selected.variantId || '') + '\u0000' + (addedMods.get(titleId)?.revision || 0);
    // The native plan's order: the store's trainer, then added trainers by name.
    const rank = row => row[6]?.modId ? 1 : 0;
    const planOrder = selected.rows.map((row, index) => ({ row, index })).sort((a, b) => rank(a.row) - rank(b.row)
      || (rank(a.row) === 1 ? String(a.row[6].modName).localeCompare(String(b.row[6].modName))
        || String(a.row[6].modId).localeCompare(String(b.row[6].modId)) : 0) || a.index - b.index).map(item => item.row);
    if (!byTitle.has(memoKey)) byTitle.set(memoKey, KeyScheme.shortcuts(prefs, titleId, schemeInput(planOrder)));
    return byTitle.get(memoKey);
  };
  // Effective keys of a row and where they come from: a saved key, the key
  // scheme (function keys or numpad), or the trainer's own keys.
  const keyInfo = (row, titleId) => {
    const id = row[6]?.id;
    if (id && own(prefs.shortcuts, id))
      return { keys: prefs.shortcuts[id] ? [prefs.shortcuts[id]] : [], source: 'custom' };
    const scheme = titleId ? schemeKeys(titleId) : null;
    if (id && scheme?.keys?.has(id)) {
      const key = scheme.keys.get(id);
      return { keys: key ? [key] : [], source: scheme.scheme };
    }
    return { keys: trainerKeys(row), source: 'trainer' };
  };
  const shortcutList = (row, titleId) => keyInfo(row, titleId).keys;
  const shortcutText = (row, titleId) => shortcutList(row, titleId).map(pretty).join(' / ') || 'Unbound';
  // The saved order of a game (Arrange); `view` says whether the page uses it.
  const setupFor = titleId => {
    const setup = gameLayout(titleId)?.setup;
    return setup && Array.isArray(setup.sections) ? setup : null;
  };
  // With a saved order the overlay follows it, then the controls it does not
  // name (ModList.order, as on the game page). Catalog categories still travel
  // unchanged so default keys match the library page.
  const overlayRows = titleId => {
    const rows = selection(titleId).rows.filter(row => row[6]?.id && (!row[6].modId || MOD_ENGINES[row[6].modFormat]));
    const setup = setupFor(titleId);
    if (!setup || setup.view !== 'setup') return rows;
    const byId = new Map(rows.map(row => [row[6].id, row]));
    return ModList.order(rows.map(row => ({ id: row[6].id, category: presentation(row)[1],
      favorite: prefs.favorites.includes(row[6].id), hidden: hidden(row) })), setup)
      .flatMap(section => section.ids.map(id => byId.get(id)).filter(Boolean));
  };
  const overlayContext = (titleId, title) => ({ titleId, title, controls: overlayRows(titleId)
    .map(row => {
      const control = { id: row[6].id, name: String(row[0]), type: String(row[2] || 'control'),
        shortcut: trainerKeys(row).map(pretty).join(' / '),
        category: String(row[1] || '').replace(/[\x00-\x1f\x7f]/g, '').slice(0, 128) };
      const group = groupOf(row);
      return group ? { ...control, group } : control;
    }) });
  // Auto-show: open the overlay once when the trainer connects for the game
  // page on screen (declared as a function: runtime updates may arrive first).
  // The main process hides it when that connection ends.
  function autoShowOverlay(before) {
    const target = mounted;
    if (!ready || prefs.overlay?.autoShow !== true || typeof bridge?.showOverlay !== 'function' || !target
        || !before || !runtime) return;
    const live = snapshot => snapshot.phase === 'ready' && snapshot.ready && !snapshot.cleanup.required;
    if (!live(runtime) || (live(before) && before.titleId === runtime.titleId && before.variantId === runtime.variantId)
        || runtime.titleId !== target.titleId || selection(target.titleId).variantId !== runtime.variantId) return;
    Promise.resolve().then(() => bridge.showOverlay(overlayContext(target.titleId, target.title))).catch(() => {});
  }
  const commit = async (command) => {
    if (!ready || !bridge) throw new Error('Preferences unavailable');
    try {
      const snapshot = await bridge.update(command);
      apply(snapshot);
      return snapshot;
    } catch (failure) {
      const committed = String(failure?.message || failure).includes('Preferences saved;');
      if (committed) ready = false;
      error = committed ? 'Settings were saved, but this view could not confirm the update. Reload to check.'
        : 'Settings could not be saved. Reload to check the current saved settings.';
      panel?.draw();
      throw failure;
    }
  };
  let dialogSerial = 0;
  const dialog = (title) => {
    const node = make('dialog', 'control-dialog');
    const heading = make('h2', '', title);
    // Unique per dialog: a dialog opened from another keeps its own name.
    heading.id = 'control-dialog-heading-' + (++dialogSerial);
    node.setAttribute('aria-labelledby', heading.id);
    node.append(heading);
    node.addEventListener('close', () => node.remove(), { once: true });
    document.body.append(node);
    node.showModal();
    return node;
  };
  // Controls come from each trainer itself (its Lua, table or trainer package); the game
  // page arranges them in place.
  // The eye of a row: open when the control shows on the game page.
  const eyeIcon = open => {
    const svg = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
    for (const [name, value] of [['viewBox', '0 0 24 24'], ['width', '18'], ['height', '18'], ['aria-hidden', 'true'],
      ['focusable', 'false']]) svg.setAttribute(name, value);
    const shape = (tag, attributes) => {
      const item = document.createElementNS('http://www.w3.org/2000/svg', tag);
      for (const [name, value] of Object.entries(attributes)) item.setAttribute(name, value);
      svg.append(item);
    };
    shape('path', { d: 'M2 12s3.6-7 10-7 10 7 10 7-3.6 7-10 7S2 12 2 12z' });
    if (open) shape('circle', { cx: '12', cy: '12', r: '3' });
    else shape('path', { d: 'M4 4l16 16' });
    return svg;
  };
  const recording = (node, initial, save, container = node) => {
    let value = initial;
    let armed = false;
    const display = make('kbd', 'recorded-shortcut', pretty(value) || 'Unbound');
    const record = button('Record shortcut', () => { armed = true; record.textContent = 'Press shortcut keys…'; });
    const listener = event => {
      if (!armed) return;
      event.preventDefault(); event.stopPropagation();
      if (event.key === 'Escape') { node.close(); return; }
      const next = accelerator(event);
      if (!next) return;
      value = next;
      armed = false;
      display.textContent = pretty(value);
      record.textContent = 'Record shortcut';
    };
    document.addEventListener('keydown', listener, true);
    node.addEventListener('close', () => document.removeEventListener('keydown', listener, true), { once: true });
    container.append(display, record);
    return () => save(value);
  };
  // A saved or trainer key on another row blocks a new key; a scheme default
  // does not, because the scheme moves that row to its next free key.
  const keyOwner = (titleId, value, exceptId = null) => value ? selection(titleId).rows.find(other => {
    if (other[6]?.id === exceptId) return false;
    const info = keyInfo(other, titleId);
    return ['custom', 'trainer'].includes(info.source) && info.keys.some(key => canonical(key) === canonical(value));
  }) : null;

  const editShortcut = (row, titleId) => {
    const node = dialog('Shortcut for ' + row[0]);
    const info = keyInfo(row, titleId);
    node.append(make('p', 'muted shortcut-source-note', ({ custom: 'You set this key. Reset to default to use '
      + KEY_SCHEME_LABELS[schemeKeys(titleId).scheme].toLowerCase() + ' again.',
    function: 'Default key from the function-key scheme.', numpad: 'Default key from the numpad scheme.',
    trainer: 'Default key from the trainer.' })[info.source]));
    const feedback = make('p', 'control-feedback');
    feedback.setAttribute('role', 'alert');
    const save = recording(node, info.keys[0] || '', async value => {
      const conflict = keyOwner(titleId, value, row[6].id);
      if (conflict) { feedback.textContent = 'Already used by ' + conflict[0] + '. Choose another shortcut.'; return; }
      if (value && canonical(value) === canonical(prefs.overlay.shortcut)) {
        feedback.textContent = 'This shortcut is reserved for the overlay.'; return;
      }
      try { await commit({ kind: 'shortcut', id: row[6].id, value }); node.close(); }
      catch { feedback.textContent = 'Shortcut could not be saved. Try again.'; }
    });
    const reset = async value => {
      try { await commit({ kind: 'shortcut', id: row[6].id, value }); node.close(); }
      catch { feedback.textContent = 'Shortcut could not be saved. Try again.'; }
    };
    const actions = make('div', 'control-dialog-actions');
    actions.append(button('Save shortcut', () => void save(), 'button primary'),
      button('Reset to default', () => void reset(null)), button('Unbind shortcut', () => void reset('')),
      button('Cancel', () => node.close()));
    node.append(feedback, actions);
  };

  const repeatOptions = (row, live) => {
    const id = row[6].id;
    const node = dialog('Auto-repeat ' + row[0]);
    node.append(make('p', 'muted', 'Runs this action again on a timer while the trainer is connected for this game '
      + 'and store. It stops when the trainer stops and pauses after repeated rejections.'));
    const group = make('fieldset', 'control-repeat-options');
    group.append(make('legend', '', 'Repeat'));
    const current = savedRepeat(id);
    const choices = [null, ...REPEAT_SECONDS].map(seconds => {
      const label = make('label', 'control-setting');
      const input = make('input'); input.type = 'radio'; input.name = 'auto-repeat-interval';
      input.value = seconds === null ? '' : String(seconds); input.checked = seconds === current;
      label.append(input, document.createTextNode(seconds === null ? 'Off'
        : seconds === 1 ? 'Every second' : 'Every ' + seconds + ' seconds'));
      group.append(label);
      return input;
    });
    node.append(group);
    const feedback = make('p', 'control-feedback'); feedback.setAttribute('role', 'alert');
    if (live?.state === 'paused') feedback.textContent = 'Paused after repeated rejections. Save to try again.';
    const save = async () => {
      const chosen = choices.find(input => input.checked);
      const value = !chosen || chosen.value === '' ? null : Number(chosen.value);
      try { await commit({ kind: 'auto-repeat', id, value }); node.close(); }
      catch { feedback.textContent = 'Auto-repeat could not be saved. Existing settings were kept.'; }
    };
    const actions = make('div', 'control-dialog-actions');
    actions.append(button('Save auto-repeat', () => void save(), 'button primary'), button('Cancel', () => node.close()));
    node.append(feedback, actions);
    // Saving redraws the row, so return focus to its current Auto button.
    node.addEventListener('close', () => {
      const target = [...document.querySelectorAll('[data-focus-key]')]
        .find(item => item.dataset.focusKey === 'repeat-' + id);
      if (target && !target.disabled) target.focus();
    }, { once: true });
    (choices.find(input => input.checked) || choices[0]).focus();
  };
  // Saved settings for controls or games absent from this generated library:
  // a sync can drop or replace upstream controls. Nothing is removed until the
  // user confirms, and only when the page carries a complete control list.
  const FORGET_LIMIT = 4096;
  const orphanSettings = () => {
    if (!ready) return null;
    const known = new Set();
    for (const rows of Object.values(data.mods || {}))
      if (Array.isArray(rows)) for (const row of rows) if (typeof row?.[6]?.id === 'string') known.add(row[6].id);
    const titles = new Set((data.titles || []).map(row => row?.[0]).filter(id => typeof id === 'string'));
    if (!known.size || !titles.size) return null;
    const counts = { favorites: 0, shortcuts: 0, edits: 0, autoRepeat: 0, titles: 0, layout: 0 };
    const controls = new Set();
    for (const id of prefs.favorites) if (!known.has(id)) { controls.add(id); counts.favorites++; }
    for (const field of ['shortcuts', 'edits', 'autoRepeat'])
      for (const id of Object.keys(prefs[field] || {})) if (!known.has(id)) { controls.add(id); counts[field]++; }
    const games = new Set();
    for (const field of ['modNames', 'gameKeySchemes', 'variants'])
      for (const id of Object.keys(prefs[field] || {})) if (!titles.has(id)) games.add(id);
    for (const id of prefs.favoriteGames || []) if (!titles.has(id)) games.add(id);
    counts.titles = games.size;
    const layoutControls = new Set();
    const layoutGames = new Set();
    if (layoutsReady) for (const [titleId, game] of Object.entries(layouts.games)) {
      if (!titles.has(titleId)) { layoutGames.add(titleId); continue; }
      for (const section of game?.setup?.sections || [])
        for (const entry of section.controls || []) if (!known.has(entry.id)) layoutControls.add(entry.id);
      for (const id of Object.keys(game?.presets || {})) if (!known.has(id)) layoutControls.add(id);
    }
    counts.layout = layoutControls.size + layoutGames.size;
    const limit = values => [...values].slice(0, FORGET_LIMIT);
    return { counts, total: controls.size + games.size + counts.layout,
      controls: limit(controls), titles: limit(games), layoutControls: limit(layoutControls), layoutTitles: limit(layoutGames) };
  };
  const cleanUpSettings = (leftovers, opener, done = () => null) => {
    let after = null;
    const node = dialog('Clean up saved settings');
    const plural = (number, one, many) => number + ' ' + (number === 1 ? one : many);
    const { counts } = leftovers;
    const list = make('ul', 'reset-summary');
    for (const line of [
      counts.favorites && plural(counts.favorites, 'favorite control', 'favorite controls'),
      counts.shortcuts && plural(counts.shortcuts, 'custom key', 'custom keys'),
      counts.edits && plural(counts.edits, 'renamed or hidden control', 'renamed or hidden controls'),
      counts.autoRepeat && plural(counts.autoRepeat, 'auto-repeat setting', 'auto-repeat settings'),
      counts.titles && plural(counts.titles, 'game no longer in your library (name, keys, store or star)',
        'games no longer in your library (names, keys, stores or stars)'),
      counts.layout && plural(counts.layout, 'order entry or saved value', 'order entries or saved values'),
    ].filter(Boolean)) list.append(make('li', '', line));
    const note = make('p', 'muted', 'These refer to controls or games that are not in your library now, for example after '
      + 'a library update replaced a trainer. Remove them only when your library is complete; this cannot be undone.');
    const feedback = make('p', 'control-feedback');
    feedback.setAttribute('role', 'alert');
    let pending = false;
    let preferencesDone = !leftovers.controls.length && !leftovers.titles.length;
    const confirm = button('Remove these settings', async () => {
      if (pending) return;
      pending = true;
      confirm.setAttribute('aria-disabled', 'true');
      try {
        if (!preferencesDone) {
          await commit({ kind: 'forget-settings', controls: leftovers.controls, titles: leftovers.titles, library: true });
          preferencesDone = true;
        }
        if (leftovers.layoutControls.length || leftovers.layoutTitles.length)
          await commitLayout({ kind: 'forget', controls: leftovers.layoutControls, titles: leftovers.layoutTitles });
        after = done();
        node.close();
      } catch (failure) {
        feedback.textContent = preferencesDone && (leftovers.controls.length || leftovers.titles.length)
          ? 'Settings were removed, but order entries could not be removed. Try again.'
          : saveFailure(failure).replace('Could not save', 'Could not remove');
      } finally { pending = false; confirm.removeAttribute('aria-disabled'); }
    }, 'button primary');
    const actions = make('div', 'control-dialog-actions');
    actions.append(confirm, button('Cancel', () => node.close()));
    node.append(note, list, feedback, actions);
    confirm.focus();
    node.addEventListener('close', () => { (after?.isConnected ? after : opener?.isConnected ? opener : null)?.focus(); },
      { once: true });
  };
  const overlayOptions = (titleId) => {
    const node = dialog('Overlay options');
    node.classList.add('overlay-options-dialog');
    const saved = prefs.overlay;
    const section = (heading, id) => {
      const part = make('section', 'options-section');
      const title = make('h3', '', heading); title.id = id;
      part.setAttribute('aria-labelledby', id);
      part.append(title);
      node.append(part);
      return part;
    };
    const field = (labelText, control, id) => {
      const holder = make('div', 'options-field');
      const label = make('label', '', labelText); label.htmlFor = id; control.id = id;
      holder.append(label, control);
      return holder;
    };
    const select = (choices, value) => {
      const list = make('select');
      for (const [optionValue, text] of choices) {
        const option = make('option', '', text); option.value = optionValue; list.append(option);
      }
      list.value = value;
      return list;
    };
    const radios = (legend, name, choices, value, cls) => {
      const group = make('fieldset', cls);
      group.append(make('legend', '', legend));
      const inputs = choices.map(([optionValue, text, hint]) => {
        const label = make('label', 'control-setting');
        const input = make('input'); input.type = 'radio'; input.name = name; input.value = optionValue;
        input.checked = optionValue === value;
        const copy = make('span', 'option-copy');
        copy.append(make('span', 'option-label', text));
        if (hint) copy.append(make('span', 'option-hint', hint));
        label.append(input, copy);
        group.append(label);
        return input;
      });
      return { group, value: () => inputs.find(input => input.checked)?.value ?? value };
    };
    const check = (text, checked) => {
      const label = make('label', 'control-setting'); const input = make('input');
      input.type = 'checkbox'; input.checked = checked; label.append(input, document.createTextNode(text));
      return { label, input };
    };

    const windowPart = section('Overlay window', 'overlay-options-window');
    const shortcutField = make('div', 'options-field options-shortcut');
    shortcutField.append(make('span', 'options-field-label', 'Shortcut to show or hide'));
    windowPart.append(shortcutField);
    const savedDisplay = saved.display || { mode: 'app' };
    const display = select([['app', 'Same screen as Tweakloom'],
      ['pointer', 'Screen with the mouse pointer (the game’s screen while you play)'],
      ['primary', 'Primary display']], savedDisplay.mode === 'fixed' ? 'app' : savedDisplay.mode);
    const displayNote = make('p', 'options-note');
    displayNote.id = 'overlay-display-note';
    displayNote.setAttribute('role', 'status');
    display.setAttribute('aria-describedby', displayNote.id);
    const corner = select([['top-right', 'Top right'], ['top-left', 'Top left'], ['bottom-right', 'Bottom right'],
      ['bottom-left', 'Bottom left']], saved.position || 'top-right');
    const placement = make('div', 'options-grid');
    placement.append(field('Show overlay on', display, 'overlay-display'), field('Corner', corner, 'overlay-corner'));
    windowPart.append(placement, displayNote);
    let screens = [];
    const fixedValue = id => 'fixed:' + id;
    if (savedDisplay.mode === 'fixed') {
      const option = make('option', '', savedDisplay.label); option.value = 'fixed:saved'; display.append(option);
      display.value = 'fixed:saved';
    }
    if (typeof bridge?.overlayDisplays === 'function') {
      Promise.resolve().then(() => bridge.overlayDisplays()).then(result => {
        if (!node.isConnected || !result || !Array.isArray(result.displays)) return;
        screens = result.displays.filter(row => row && Number.isSafeInteger(row.id) && typeof row.label === 'string'
          && row.label.length <= 120 && ['x', 'y', 'width', 'height'].every(key => Number.isSafeInteger(row[key]))).slice(0, 16);
        const keep = display.value;
        for (const row of screens) {
          const option = make('option', '', row.label); option.value = fixedValue(row.id); display.append(option);
        }
        const savedOption = display.querySelector('option[value="fixed:saved"]');
        if (savedDisplay.mode === 'fixed' && Number.isSafeInteger(result.selected)
            && screens.some(row => row.id === result.selected)) {
          savedOption?.remove();
          if (keep === 'fixed:saved') display.value = fixedValue(result.selected);
        } else if (savedOption && result.missing === true) {
          savedOption.textContent = savedDisplay.label + ' (not connected)';
          displayNote.textContent = savedDisplay.label + ' is not connected. The overlay opens on the primary display until it is back.';
        }
        if (screens.length < 2 && !displayNote.textContent)
          displayNote.textContent = 'Only one display is connected. Connect another to choose it here.';
      }).catch(() => { if (node.isConnected) displayNote.textContent = 'Connected displays could not be listed.'; });
    }
    const size = radios('Size', 'overlay-size', [['compact', 'Compact'], ['normal', 'Normal'], ['large', 'Large']],
      saved.size || 'normal', 'options-segmented');
    windowPart.append(size.group);
    const opacity = make('input'); opacity.type = 'number'; opacity.min = '40'; opacity.max = '100'; opacity.step = '1';
    opacity.value = String(Math.round(saved.opacity * 100));
    const opacityLabel = make('label', 'control-setting', 'Opacity'); opacityLabel.append(opacity, make('span', 'muted', '%'));
    const top = check('Always on top', saved.alwaysOnTop);
    const favorites = check('Favorites only', saved.favoritesOnly);
    const auto = check('Show when the trainer connects and hide when it stops', saved.autoShow === true);
    windowPart.append(opacityLabel, top.label, favorites.label, auto.label, make('p', 'muted options-note',
      'Tip: games in exclusive full screen draw over every window. If the overlay does not appear over your game, '
      + 'switch the game to borderless or windowed full screen, or show the overlay on another display.'));

    const keysPart = section('Keys', 'overlay-options-keys');
    const globalScheme = KeyScheme.SCHEMES.includes(prefs.keyScheme) ? prefs.keyScheme : 'trainer';
    const scheme = radios('Default keys for every game', 'key-scheme', [
      ['function', KEY_SCHEME_LABELS.function, 'F1–F10, then Shift, Ctrl and Ctrl+Shift with F1–F12. F11 and F12 stay free.'],
      ['numpad', KEY_SCHEME_LABELS.numpad, 'Num1–Num9 and Num0, then Ctrl and Ctrl+Alt with the same keys.'],
      ['trainer', KEY_SCHEME_LABELS.trainer, 'The keys each trainer was published with.'],
    ], globalScheme, 'options-choices');
    keysPart.append(scheme.group, make('p', 'muted options-note',
      'A key you set on a control always wins. A game can use its own default from its Keys menu.'));

    // Settings whose controls or games are no longer in this library.
    const leftovers = orphanSettings();
    if (leftovers) {
      const settingsPart = section('Saved settings', 'overlay-options-saved');
      const summary = make('p', 'muted options-note', leftovers.total
        ? leftovers.total + (leftovers.total === 1 ? ' saved setting refers' : ' saved settings refer')
          + ' to controls or games no longer in your library.'
        : 'All saved settings match controls and games in your library.');
      summary.setAttribute('role', 'status');
      settingsPart.append(summary);
      if (leftovers.total) {
        const review = button('Review and clean up', () => cleanUpSettings(leftovers, review, () => {
          summary.textContent = 'Removed. All saved settings match controls and games in your library.';
          review.remove();
          return node.querySelector('.control-dialog-actions .button.primary');
        }));
        review.setAttribute('aria-haspopup', 'dialog');
        settingsPart.append(review);
      }
    }

    const feedback = make('p', 'control-feedback'); feedback.setAttribute('role', 'alert');
    const save = recording(node, saved.shortcut, async shortcut => {
      const percentage = Number(opacity.value);
      if (!Number.isInteger(percentage) || percentage < 40 || percentage > 100 || !shortcut) {
        feedback.textContent = 'Choose 40–100% opacity and a valid overlay shortcut.'; return;
      }
      const conflict = keyOwner(titleId, shortcut);
      if (conflict) { feedback.textContent = 'Shortcut already used by ' + conflict[0] + '.'; return; }
      const choice = display.value;
      const chosen = screens.find(row => fixedValue(row.id) === choice);
      const nextDisplay = choice === 'fixed:saved' ? savedDisplay : chosen
        ? { mode: 'fixed', id: chosen.id, label: chosen.label, x: chosen.x, y: chosen.y, width: chosen.width, height: chosen.height }
        : { mode: ['app', 'pointer', 'primary'].includes(choice) ? choice : 'app' };
      try {
        await commit({ kind: 'overlay', value: { opacity: percentage / 100, alwaysOnTop: top.input.checked,
          favoritesOnly: favorites.input.checked, shortcut, display: nextDisplay, position: corner.value,
          size: size.value(), autoShow: auto.input.checked } });
      } catch { feedback.textContent = 'Overlay options could not be saved. The shortcut may already be in use.'; return; }
      if (scheme.value() !== globalScheme) {
        try { await commit({ kind: 'key-scheme', value: scheme.value() }); }
        catch { feedback.textContent = 'Overlay options were saved, but default keys could not be changed.'; return; }
      }
      node.close();
    }, shortcutField);
    const actions = make('div', 'control-dialog-actions');
    actions.append(button('Save overlay options', () => void save(), 'button primary'), button('Cancel', () => node.close()));
    node.append(feedback, actions);
  };

  const mount = ({ titleId, title, launchHost, onCount = () => {} }) => {
    panel?.removeLaunch();
    mounted = { titleId, title };
    const root = make('div', 'library-controls');
    const launchSlot = make('div', 'control-game-launch');
    const launch = button('Start game', () => void launchGame(titleId, selection(titleId).variantId), 'button primary');
    launch.dataset.focusKey = 'game-start';
    const launchFeedback = make('p', 'game-launch-feedback');
    launchSlot.append(launch, launchFeedback);
    const state = { q: '', favoritesOnly: false, showHidden: false, pending: new Set(), drafts: new Map(),
      variantPending: false, restoreFocus: null, modMenu: null, modRename: null, modRemove: null, modsNotice: '',
      modsAlert: false, modsBusy: false, modWarn: null, dllWarn: null, modErrors: new Map(), conflict: null,
      ceMissing: null, launching: null, launched: new Map() };
    void loadMods(titleId);
    // Code-first Lua: main watches this game's Lua trainers while its page is open.
    if (typeof modsBridge?.watch === 'function') Promise.resolve(modsBridge.watch(titleId)).catch(() => {});
    let holder, result;
    const favorite = row => prefs.favorites.includes(row[6]?.id);
    // The name over this game's controls: a setup name kept in the preferences, else "<game> setup".
    const defaultName = title + ' setup';
    const setupName = () => own(prefs.modNames, titleId) ? prefs.modNames[titleId] : defaultName;
    const saveSetupName = value => commit({ kind: 'mod-name', titleId, value: !value || value === defaultName ? null : value });
    const focusKeyed = key => {
      if (!root.isConnected) return false;
      const target = [...root.querySelectorAll('[data-focus-key]')].find(item => item.dataset.focusKey === key);
      if (!target || target.disabled) return false;
      target.focus();
      return true;
    };
    // Catalog name and section of a control before saved edits.
    const original = id => {
      const row = selection(titleId).allRows.find(item => item[6]?.id === id);
      return row ? { name: String(row[0] || ''), category: baseCategory(row[1]) } : null;
    };
    // onClose: set by a caller that takes focus back itself.
    const customize = (row, { onClose = null } = {}) => {
      const id = row[6].id;
      const base = original(id) || { name: String(row[0]), category: String(row[1] || 'General') };
      const edit = own(prefs.edits, id) ? prefs.edits[id] : null;
      const node = dialog('Customize ' + row[0]);
      node.classList.add('customize-dialog');
      const intro = make('p', 'muted', 'Changes how this control appears here and in the overlay. The trainer itself is not changed.');
      const form = make('form', 'mod-edit-form');
      form.id = 'customize-form'; form.noValidate = true;
      const nameInput = textField(form, 'customize-name', 'Name', edit?.name ?? base.name, 80, 'Original: ' + base.name);
      const sectionInput = textField(form, 'customize-section', 'Section', edit?.category ?? base.category, 60,
        'Original: ' + base.category);
      const hide = make('label', 'control-setting');
      const hideInput = make('input');
      hideInput.type = 'checkbox'; hideInput.checked = edit?.hidden === true;
      hide.append(hideInput, document.createTextNode('Hide from this list and the overlay'));
      form.append(hide);
      // Saved values for number and slider controls; other kinds say what can't change.
      const kind = String(row[2] || '').toLowerCase();
      const savedPresets = presetsFor(titleId, id);
      let presetRows = null;
      if (['slider', 'number', 'value'].includes(kind) && layoutBridge && layoutsReady) {
        const group = make('fieldset', 'customize-presets');
        group.append(make('legend', '', 'Saved values'),
          make('p', 'muted field-hint', 'One-click values beside the box. Each is checked against the trainer’s range when used.'));
        const list = make('div', 'preset-editor');
        presetRows = [];
        let serial = 0;
        const more = button('Add saved value', () => addRow().label.focus(), 'button ghost');
        const addRow = (preset = { label: '', value: '' }) => {
          const number = ++serial;
          const line = make('div', 'preset-row');
          const label = make('input');
          label.type = 'text'; label.maxLength = 40; label.value = preset.label; label.autocomplete = 'off';
          label.setAttribute('aria-label', 'Name of saved value ' + number);
          const value = make('input');
          value.type = 'number'; value.step = 'any'; value.value = preset.value === '' ? '' : String(preset.value);
          value.setAttribute('aria-label', 'Saved value ' + number);
          for (const input of [label, value]) input.addEventListener('input', () => input.removeAttribute('aria-invalid'));
          const entry = { line, label, value };
          const remove = button('Remove', () => {
            line.remove();
            presetRows.splice(presetRows.indexOf(entry), 1);
            more.disabled = presetRows.length >= 8;
            more.focus();
          }, 'button ghost');
          remove.setAttribute('aria-label', 'Remove saved value ' + number);
          line.append(label, value, remove);
          list.append(line);
          presetRows.push(entry);
          more.disabled = presetRows.length >= 8;
          return entry;
        };
        savedPresets.forEach(preset => addRow(preset));
        group.append(list, more);
        form.append(group);
      } else if (kind === 'button') {
        form.append(make('p', 'muted field-hint', 'This action’s effect, such as an amount, is set by the trainer and can’t be changed here.'));
      } else if (!['toggle', 'slider', 'number', 'value'].includes(kind)) {
        form.append(make('p', 'muted field-hint', 'Tweakloom can’t set this kind of control yet.'));
      }
      const feedback = make('p', 'control-feedback');
      feedback.setAttribute('role', 'alert');
      let pending = false;
      const finish = async (editValue, presetValue) => {
        if (pending) return;
        pending = true;
        const editChanged = JSON.stringify(editValue) !== JSON.stringify(edit ?? null);
        const presetsChanged = presetValue !== undefined && JSON.stringify(presetValue) !== JSON.stringify(savedPresets);
        let saved = false;
        try {
          if (editChanged) { await commit({ kind: 'control-edit', id, value: editValue }); saved = true; }
          if (presetsChanged)
            await commitLayout({ kind: 'presets', titleId, id, value: presetValue.length ? presetValue : null });
          node.close();
        } catch (failure) {
          feedback.textContent = saved ? 'Name and visibility were saved, but saved values could not be saved.'
            : saveFailure(failure);
        } finally { pending = false; }
      };
      const reject = (input, message) => {
        input.setAttribute('aria-invalid', 'true');
        feedback.textContent = message;
        input.focus();
      };
      form.addEventListener('input', () => { if (!pending) feedback.textContent = ''; });
      form.addEventListener('submit', event => {
        event.preventDefault();
        const name = nameInput.value.trim() || base.name;
        const category = sectionInput.value.trim() || base.category;
        const bad = [[nameInput, name, 80], [sectionInput, category, 60]].find(([, text, maximum]) => textProblem(text, maximum));
        if (bad) { reject(bad[0], 'Use up to ' + bad[2] + ' characters without line breaks.'); return; }
        let presetValue;
        if (presetRows) {
          presetValue = [];
          for (const entry of presetRows) {
            const text = entry.label.value.trim();
            if (!text && entry.value.value === '') continue; // An untouched new row is ignored.
            const value = entry.value.valueAsNumber;
            if (!Number.isFinite(value) || Math.abs(value) > 1e15) { reject(entry.value, 'Enter a number for each saved value.'); return; }
            const label = text || String(value);
            if (textProblem(label, 40)) { reject(entry.label, 'Use up to 40 characters without line breaks.'); return; }
            if (presetValue.some(preset => preset.label === label)) { reject(entry.label, 'Give each saved value a different name.'); return; }
            presetValue.push({ label, value: Object.is(value, -0) ? 0 : value });
          }
        }
        const unchanged = name === base.name && category === base.category && !hideInput.checked;
        void finish(unchanged ? null : { name, category, hidden: hideInput.checked }, presetValue);
      });
      const save = make('button', 'button primary', 'Save');
      save.type = 'submit'; save.setAttribute('form', form.id);
      const actions = make('div', 'control-dialog-actions');
      actions.append(save);
      if (edit) actions.append(button('Restore original', () => void finish(null)));
      actions.append(button('Cancel', () => node.close()));
      node.append(intro, form, feedback, actions);
      nameInput.focus();
      nameInput.select();
      node.addEventListener('close', () => {
        if (onClose) onClose();
        else if (!focusKeyed('customize-' + id)) focusKeyed('hidden-toggle') || focusKeyed('search');
      }, { once: true });
    };
    const unhide = async row => {
      const id = row[6].id;
      const edit = own(prefs.edits, id) ? prefs.edits[id] : null;
      if (!edit) return;
      const base = original(id);
      const value = base && edit.name === base.name && edit.category === base.category ? null : { ...edit, hidden: false };
      try { await commit({ kind: 'control-edit', id, value }); }
      catch { /* commit reports the failure and keeps the saved choice */ }
      if (!focusKeyed('customize-' + id)) focusKeyed('hidden-toggle') || focusKeyed('search');
    };
    // Everything saved for this game's controls (every store) and the game itself.
    const customizations = () => {
      const ids = [...new Set(selection(titleId).allRows.map(row => row[6]?.id).filter(Boolean))];
      const count = test => ids.filter(test).length;
      const counts = {
        edits: count(id => own(prefs.edits, id)), shortcuts: count(id => own(prefs.shortcuts, id)),
        favorites: count(id => prefs.favorites.includes(id)), autoRepeat: count(id => own(prefs.autoRepeat, id)),
        name: own(prefs.modNames, titleId), keys: own(prefs.gameKeySchemes, titleId),
      };
      const controls = ids.filter(id => own(prefs.edits, id) || own(prefs.shortcuts, id)
        || prefs.favorites.includes(id) || own(prefs.autoRepeat, id));
      return { counts, controls, titles: counts.name || counts.keys ? [titleId] : [],
        total: controls.length + Number(counts.name) + Number(counts.keys) };
    };
    // Returns false when nothing is saved for this game.
    const resetChanges = ({ opener = null, onClose = null } = {}) => {
      const saved = customizations();
      if (!saved.total) return false;
      const node = dialog('Reset changes for ' + title + '?');
      node.classList.add('customize-dialog');
      const plural = (number, one, many) => number + ' ' + (number === 1 ? one : many);
      const list = make('ul', 'reset-summary');
      for (const line of [
        saved.counts.edits && plural(saved.counts.edits, 'renamed or hidden control', 'renamed or hidden controls'),
        saved.counts.shortcuts && plural(saved.counts.shortcuts, 'custom key', 'custom keys'),
        saved.counts.favorites && plural(saved.counts.favorites, 'favorite control', 'favorite controls'),
        saved.counts.autoRepeat && plural(saved.counts.autoRepeat, 'auto-repeat setting', 'auto-repeat settings'),
        saved.counts.name && 'Setup name', saved.counts.keys && 'Default keys for this game',
      ].filter(Boolean)) list.append(make('li', '', line));
      const note = make('p', 'muted', 'Store choice and the favorite-game star stay. This cannot be undone.');
      const feedback = make('p', 'control-feedback');
      feedback.setAttribute('role', 'alert');
      let pending = false;
      const confirm = button('Reset changes', async () => {
        if (pending) return;
        pending = true;
        confirm.setAttribute('aria-disabled', 'true');
        try {
          await commit({ kind: 'forget-settings', controls: saved.controls, titles: saved.titles, library: false });
          node.close();
        } catch (failure) { feedback.textContent = saveFailure(failure).replace('Could not save', 'Could not reset'); }
        finally { pending = false; confirm.removeAttribute('aria-disabled'); }
      }, 'button primary');
      const actions = make('div', 'control-dialog-actions');
      actions.append(confirm, button('Cancel', () => node.close()));
      node.append(list, note, feedback, actions);
      confirm.focus();
      node.addEventListener('close', () => {
        onClose?.();
        if (opener?.isConnected) opener.focus(); else focusKeyed('arrange-toggle');
      }, { once: true });
      return true;
    };
    const activeSetup = () => {
      const setup = layoutsReady ? setupFor(titleId) : null;
      return setup?.view === 'setup' ? setup : null;
    };
    const removeFromSetup = async id => {
      const setup = setupFor(titleId);
      if (!setup) return;
      try {
        await commitLayout({ kind: 'setup', titleId, value: { view: setup.view, sections: setup.sections.map(section => ({
          ...section, controls: section.controls.filter(entry => entry.id !== id) })) } });
      } catch (failure) { error = saveFailure(failure); panel?.draw(); }
      focusKeyed('arrange-toggle');
    };
    const missingRow = id => {
      const node = make('div', 'mod control-row is-missing');
      node.dataset.controlId = id;
      const label = make('div', 'control-label');
      label.append(make('strong', 'mod-name', 'Missing control'),
        make('span', 'control-tag', 'Not in your library after the last update'));
      const remove = button('Remove', () => void removeFromSetup(id), 'control-unhide');
      remove.setAttribute('aria-label', 'Remove missing control from your list');
      remove.disabled = !layoutsReady;
      label.append(remove);
      node.append(label);
      return node;
    };
    // Share a setup: this game's display choices as a file of stable control IDs
    // and display text (mod name, names, sections, hidden, keys, order and
    // saved values). Never code, paths, store choice or origin.
    const setupFile = () => {
      const ids = new Set(selection(titleId).allRows.map(row => row[6]?.id).filter(Boolean));
      const controls = {};
      for (const id of ids) {
        const entry = {};
        if (own(prefs.edits, id)) entry.edit = prefs.edits[id];
        if (own(prefs.shortcuts, id)) entry.shortcut = prefs.shortcuts[id];
        if (Object.keys(entry).length) controls[id] = entry;
      }
      const name = String(title).replace(/[\x00-\x1f\x7f]/g, ' ').trim().slice(0, 256) || titleId;
      const file = { format: 'tweakloom-setup', schema: 1, game: { id: titleId, name }, controls };
      if (own(prefs.modNames, titleId)) file.modName = prefs.modNames[titleId];
      const setup = layoutsReady ? setupFor(titleId) : null;
      if (setup) file.setup = { sections: setup.sections.map(section => ({ label: section.label,
        controls: section.controls.map(entry => entry.id).filter(id => ids.has(id)) })) };
      const presets = Object.entries(layoutsReady ? gameLayout(titleId)?.presets || {} : {}).filter(([id]) => ids.has(id));
      if (presets.length) file.presets = Object.fromEntries(presets);
      return Object.keys(controls).length || file.modName || file.setup || file.presets ? file : null;
    };
    // Import preview: what the file adds, what it would replace, and what is
    // skipped (controls not in this library, keys already in use). Without
    // "Replace", only choices you have not made yet are filled in.
    const importSetup = (file, opener, onDone) => {
      const ids = new Set(selection(titleId).allRows.map(row => row[6]?.id).filter(Boolean));
      const node = dialog('Import setup for ' + title);
      node.classList.add('customize-dialog', 'import-setup-dialog');
      const intro = make('p', 'muted', 'From a setup file for ' + file.game.name + '. Only names, sections, hidden controls, keys, '
        + 'the order and saved values are imported. Nothing runs, and third-party controls stay third-party.');
      const list = make('ul', 'reset-summary');
      const choice = make('label', 'control-setting');
      const replace = make('input');
      replace.type = 'checkbox';
      choice.append(replace, document.createTextNode('Replace my changes where both have one'));
      const feedback = make('p', 'control-feedback');
      feedback.setAttribute('role', 'alert');
      const layoutsUsable = layoutBridge && layoutsReady;
      const plan = () => {
        const overwrite = replace.checked;
        const result = { modName: null, edits: {}, shortcuts: {}, setup: null, presets: {}, replaced: 0, kept: 0,
          keysSkipped: 0, missing: 0, layoutsSkipped: 0 };
        const seen = new Set();
        const missing = id => { if (!ids.has(id) && !seen.has(id)) { seen.add(id); result.missing++; } return !ids.has(id); };
        const taken = new Set();
        for (const [id, entry] of Object.entries(file.controls)) {
          if (missing(id)) continue;
          if (entry.edit) {
            const mine = own(prefs.edits, id);
            if (mine && !overwrite) result.kept++;
            else {
              if (mine && JSON.stringify(prefs.edits[id]) !== JSON.stringify(entry.edit)) result.replaced++;
              result.edits[id] = entry.edit;
            }
          }
          if (entry.shortcut !== undefined) {
            const mine = own(prefs.shortcuts, id);
            if (mine && !overwrite) { result.kept++; continue; }
            const key = entry.shortcut;
            if (key && (canonical(key) === canonical(prefs.overlay.shortcut) || taken.has(canonical(key))
              || keyOwner(titleId, key, id))) { result.keysSkipped++; continue; }
            if (key) taken.add(canonical(key));
            if (mine && prefs.shortcuts[id] !== key) result.replaced++;
            result.shortcuts[id] = key;
          }
        }
        if (file.modName !== undefined) {
          const mine = own(prefs.modNames, titleId);
          if (mine && !overwrite) result.kept++;
          else {
            if (mine && prefs.modNames[titleId] !== file.modName) result.replaced++;
            result.modName = file.modName;
          }
        }
        if (file.setup) {
          file.setup.sections.forEach(section => section.controls.forEach(missing));
          if (!layoutsUsable) result.layoutsSkipped++;
          else if (setupFor(titleId) && !overwrite) result.kept++;
          else {
            if (setupFor(titleId)) result.replaced++;
            result.setup = { view: 'setup', sections: file.setup.sections.map((section, index) => ({ id: 's' + (index + 1),
              label: section.label, controls: section.controls.filter(id => ids.has(id)).map(id => ({ id })) })) };
          }
        }
        for (const [id, values] of Object.entries(file.presets || {})) {
          if (missing(id)) continue;
          if (!layoutsUsable) { result.layoutsSkipped++; continue; }
          const mine = presetsFor(titleId, id).length > 0;
          if (mine && !overwrite) { result.kept++; continue; }
          if (mine && JSON.stringify(presetsFor(titleId, id)) !== JSON.stringify(values)) result.replaced++;
          result.presets[id] = values;
        }
        result.prefs = result.modName !== null || Object.keys(result.edits).length > 0 || Object.keys(result.shortcuts).length > 0;
        result.layout = result.setup !== null || Object.keys(result.presets).length > 0;
        return result;
      };
      const plural = (number, one, many) => number + ' ' + (number === 1 ? one : many);
      const confirm = button('Import', () => void apply(), 'button primary');
      const render = () => {
        const next = plan();
        const edits = Object.keys(next.edits).length;
        const keys = Object.keys(next.shortcuts).length;
        const presets = Object.keys(next.presets).length;
        list.replaceChildren();
        for (const line of [
          next.modName !== null && 'Setup name: ' + next.modName,
          edits && plural(edits, 'control name, section or hidden state', 'control names, sections or hidden states'),
          keys && plural(keys, 'key', 'keys'),
          next.setup && 'Order with ' + plural(next.setup.sections.length, 'section', 'sections'),
          presets && 'Saved values for ' + plural(presets, 'control', 'controls'),
          next.replaced && plural(next.replaced, 'choice of yours is replaced', 'choices of yours are replaced'),
          next.kept && plural(next.kept, 'choice of yours is kept', 'choices of yours are kept'),
          next.keysSkipped && plural(next.keysSkipped, 'key is skipped because it is already in use',
            'keys are skipped because they are already in use'),
          next.missing && plural(next.missing, 'control is not in your library and is skipped',
            'controls are not in your library and are skipped'),
          next.layoutsSkipped && 'Order and saved values need a newer Tweakloom and are skipped',
        ].filter(Boolean)) list.append(make('li', '', line));
        const empty = !next.prefs && !next.layout;
        if (empty) list.append(make('li', '', next.kept ? 'Nothing new to import. Choose “Replace my changes where both have one” '
          + 'to use the file’s choices.' : 'Nothing in this file applies to your library.'));
        confirm.disabled = empty;
      };
      replace.addEventListener('change', () => { feedback.textContent = ''; render(); });
      let pending = false;
      const apply = async () => {
        if (pending || confirm.disabled) return;
        const next = plan();
        pending = true;
        confirm.setAttribute('aria-disabled', 'true');
        let prefsDone = false;
        try {
          if (next.prefs) {
            await commit({ kind: 'import-setup', titleId, modName: next.modName, edits: next.edits, shortcuts: next.shortcuts });
            prefsDone = true;
          }
          if (next.layout) await commitLayout({ kind: 'import', titleId, setup: next.setup, presets: next.presets });
          node.close();
          onDone('Setup imported.');
        } catch (failure) {
          feedback.textContent = prefsDone && next.layout
            ? 'Names and keys were imported, but the order and saved values could not be saved. Try again.'
            : saveFailure(failure).replace('Could not save', 'Could not import');
        } finally { pending = false; confirm.removeAttribute('aria-disabled'); }
      };
      const actions = make('div', 'control-dialog-actions');
      actions.append(confirm, button('Cancel', () => node.close()));
      node.append(intro, list, choice, feedback, actions);
      render();
      (confirm.disabled ? replace : confirm).focus();
      node.addEventListener('close', () => { if (opener?.isConnected) opener.focus(); else focusKeyed('arrange-import'); },
        { once: true });
    };
    // One page row as Arrange lists it. Origin comes from the catalog row every
    // time, so a third-party control is never shown as yours.
    const listEntry = (row, stores) => {
      const id = row[6].id;
      const shown = presentation(row);
      return { id, name: String(shown[0]), category: String(shown[1] || 'General'), kind: String(row[2] || '').toLowerCase(),
        origin: originLabel(row, stores), hidden: hidden(row), favorite: favorite(row),
        edit: savedEdit(row), base: original(id) };
    };
    // A saved order holds only stable IDs; a control removed from a trainer leaves it.
    const forgetControl = async id => {
      const setup = layoutsReady ? setupFor(titleId) : null;
      if (setup?.sections.some(section => section.controls.some(entry => entry.id === id)))
        await commitLayout({ kind: 'setup', titleId, value: { view: setup.view, sections: setup.sections.map(section => ({
          ...section, controls: section.controls.filter(entry => entry.id !== id) })) } });
      if (layoutsReady && presetsFor(titleId, id).length) await commitLayout({ kind: 'presets', titleId, id, value: null });
    };
    // What Arrange needs from this page: names, hiding, the order and saved values.
    const editorPage = () => ({
      // The list: this store's rows and added trainers', the saved order, and what can be saved now.
      listState: () => {
        const selected = selection(titleId);
        const stores = storeLabels(selected);
        const byId = new Map(selected.allRows.filter(row => row[6]?.id).map(row => [row[6].id, row]));
        return {
          rows: selected.rows.filter(row => row[6]?.id).map(row => listEntry(row, stores)),
          other: id => byId.has(id) ? listEntry(byId.get(id), stores) : null,
          setup: activeSetup(),
          layouts: layoutBridge && layoutsReady,
          prefs: !!bridge && ready,
          layoutsNote: layoutsError || (layoutBridge ? 'Order and saved values are not available right now.'
            : 'Order and saved values need a newer Tweakloom.'),
          presets: id => presetsFor(titleId, id),
          editOf: id => own(prefs.edits, id) ? prefs.edits[id] : null,
        };
      },
      // A name or hiding for one control. The saved edit is dropped once it
      // matches the original; a control the library doesn't list yet keeps the
      // name it is given.
      editControl: (id, change) => {
        const edit = own(prefs.edits, id) ? prefs.edits[id] : null;
        const base = original(id) || (typeof change.name === 'string' ? { name: change.name, category: 'General' } : null);
        if (!base) return Promise.reject(new Error('Unknown control'));
        const next = { name: edit?.name ?? base.name, category: edit?.category ?? base.category, hidden: edit?.hidden === true,
          ...change };
        return commit({ kind: 'control-edit', id,
          value: next.name === base.name && next.category === base.category && !next.hidden ? null : next });
      },
      saveOrder: value => commitLayout({ kind: 'setup', titleId, value }),
      hasOrder: () => !!(layoutsReady && setupFor(titleId)),
      restoreOrder: () => commitLayout({ kind: 'setup', titleId, value: null }),
      forget: forgetControl,
      setPresets: (id, value) => commitLayout({ kind: 'presets', titleId, id, value }),
      resetChanges: (opener, onClose) => resetChanges({ opener, onClose }),
      titleId,
      variantId: () => selection(titleId).variantId,
      share: typeof bridge?.exportSetup === 'function' && typeof bridge?.importSetup === 'function',
      setupFile, importSetup,
    });
    // Arrange: the game page's own list, rearranged in place. Drag a handle or press
    // the up and down arrow keys on it, start a new section, rename sections, hide or
    // show controls, and name the setup. Names and saved values stay on each row's ⋯.
    // The order is saved per game (mod-layouts); nothing here changes a trainer's files.
    const arrangeSay = (text, alert = false) => {
      state.arrangeNotice = text;
      state.arrangeAlert = alert;
    };
    const arrangeSections = selected => ModList.order(selected.rows.filter(row => row[6]?.id).map(row => ({
      id: row[6].id, category: String(presentation(row)[1] || 'General'), favorite: favorite(row), hidden: hidden(row) })),
    activeSetup());
    const saveArrangement = async (next, focus, message = '') => {
      if (!layoutBridge || !layoutsReady) {
        arrangeSay(layoutsError || 'Your order can’t be saved right now.', true);
        draw();
        return;
      }
      const value = next ? ModList.toSetup(next) : null;
      if (!value) {
        arrangeSay('An order keeps up to 32 sections and 512 controls.', true);
        draw();
        return;
      }
      state.arrangePending = true;
      draw();
      try { await commitLayout({ kind: 'setup', titleId, value }); arrangeSay(message); }
      catch (failure) { arrangeSay(saveFailure(failure), true); }
      finally {
        state.arrangePending = false;
        draw();
        if (focus) focusKeyed(focus);
      }
    };
    const arrangeTools = () => {
      const bar = make('div', 'arrange-tools');
      bar.setAttribute('role', 'group');
      bar.setAttribute('aria-label', 'Arrange ' + title);
      const nameLabel = make('label', 'field arrange-name', 'Setup name');
      const name = make('input');
      name.type = 'text';
      name.maxLength = 160;
      name.autocomplete = 'off';
      name.value = setupName();
      name.dataset.focusKey = 'arrange-mod-name';
      name.disabled = !bridge || !ready;
      name.addEventListener('keydown', event => {
        if (event.key !== 'Escape') return;
        event.preventDefault();
        name.value = setupName();
      });
      name.addEventListener('change', async () => {
        const value = name.value.trim();
        if (value === setupName()) return;
        try {
          await saveSetupName(value);
          arrangeSay(value ? 'Renamed the setup.' : 'The setup uses its original name.');
        } catch (failure) { arrangeSay(saveFailure(failure), true); }
        draw();
        focusKeyed('arrange-mod-name');
      });
      nameLabel.append(name);
      bar.append(nameLabel);
      const restore = button('Restore original order', async () => {
        try {
          await commitLayout({ kind: 'setup', titleId, value: null });
          arrangeSay('Restored the original order. Saved values stay.');
        } catch (failure) { arrangeSay(saveFailure(failure), true); }
        draw();
        focusKeyed('arrange-restore') || focusKeyed('arrange-done');
      }, 'button');
      restore.dataset.focusKey = 'arrange-restore';
      restore.disabled = !layoutsReady || !setupFor(titleId) || state.arrangePending;
      bar.append(restore);
      // Share: this game's names, keys, order and saved values as a setup file.
      if (typeof bridge?.exportSetup === 'function' && typeof bridge?.importSetup === 'function') {
        const exportButton = button('Export setup…', async () => {
          const file = setupFile();
          if (!file) { arrangeSay('This game has no changes to share yet.'); draw(); return; }
          let result;
          try { result = await bridge.exportSetup(file); } catch { result = 'failed'; }
          if (result === 'saved') arrangeSay('Setup saved to a file.');
          else if (result !== 'cancelled') arrangeSay('The setup could not be saved to a file.', true);
          draw();
          focusKeyed('arrange-export');
        }, 'button');
        exportButton.dataset.focusKey = 'arrange-export';
        exportButton.title = 'Save this game’s names, keys, order and saved values to share them';
        const importButton = button('Import setup…', async () => {
          let reply;
          try { reply = await bridge.importSetup(); } catch { /* Explained below. */ }
          if (reply?.ok === true) {
            if (reply.setup.game.id !== titleId) {
              arrangeSay('That file is a setup for ' + reply.setup.game.name + ', not this game.', true);
              draw();
              return;
            }
            importSetup(reply.setup, importButton, message => { arrangeSay(message); draw(); });
          } else if (reply?.code !== 'CANCELLED') {
            arrangeSay(({
              SETUP_NEWER: 'That setup file comes from a newer Tweakloom. Update Tweakloom to import it.',
              SETUP_INVALID: 'That file is not a Tweakloom setup file, or it is damaged.',
            })[reply?.code] || 'The setup file could not be read.', true);
            draw();
          }
        }, 'button');
        importButton.dataset.focusKey = 'arrange-import';
        importButton.setAttribute('aria-haspopup', 'dialog');
        bar.append(exportButton, importButton);
      }
      const reset = button('Reset my changes…', () => {
        if (!resetChanges({ opener: reset, onClose: () => { draw(); focusKeyed('arrange-reset'); } })) {
          arrangeSay('You have no saved changes for this game.');
          draw();
          focusKeyed('arrange-reset');
        }
      }, 'button');
      reset.dataset.focusKey = 'arrange-reset';
      reset.setAttribute('aria-haspopup', 'dialog');
      const done = button('Done', () => {
        state.arrange = false;
        state.arrangeRename = null;
        arrangeSay('');
        draw();
        focusKeyed('arrange-toggle');
      }, 'button primary');
      done.dataset.focusKey = 'arrange-done';
      bar.append(reset, done);
      const help = make('p', 'arrange-help', 'Drag a handle, or focus it and press the up and down arrow keys. '
        + 'Hidden controls stay here while you arrange.');
      help.id = 'arrange-help';
      const status = make('p', 'arrange-status', state.arrangeNotice || '');
      status.setAttribute('role', state.arrangeAlert ? 'alert' : 'status');
      return [bar, help, status];
    };
    const arrangeRow = (row, sections, stores, locked) => {
      const id = row[6].id;
      const shown = presentation(row);
      const isHidden = hidden(row);
      const node = make('div', 'mod control-row arrange-row' + (isHidden ? ' is-hidden' : ''));
      node.dataset.controlId = id;
      const handle = button('⠿', null, 'arrange-handle');
      handle.setAttribute('aria-label', 'Move ' + shown[0]);
      handle.setAttribute('aria-describedby', 'arrange-help');
      handle.dataset.focusKey = 'move-' + id;
      handle.disabled = locked;
      handle.addEventListener('keydown', event => {
        if (event.key !== 'ArrowUp' && event.key !== 'ArrowDown') return;
        event.preventDefault();
        const next = ModList.move(sections, id, event.key === 'ArrowUp' ? -1 : 1);
        if (next) void saveArrangement(next, 'move-' + id, 'Moved ' + shown[0] + '.');
      });
      // Drag with the pointer (mouse, pen or touch): dropped on the lower half of
      // a row it lands after it; on a section's name, first in that section.
      let drag = null;
      const clear = () => holder.querySelectorAll('.drop-before, .drop-after, .drop-into')
        .forEach(target => target.classList.remove('drop-before', 'drop-after', 'drop-into'));
      handle.addEventListener('pointerdown', event => {
        if (event.button !== 0 || handle.disabled) return;
        drag = { y: event.clientY, active: false, target: null };
        handle.setPointerCapture(event.pointerId);
      });
      handle.addEventListener('pointermove', event => {
        if (!drag || (!drag.active && Math.abs(event.clientY - drag.y) < 4)) return;
        drag.active = true;
        node.classList.add('is-dragging');
        clear();
        const under = document.elementFromPoint(event.clientX, event.clientY);
        const row = under?.closest('.arrange-row');
        const head = under?.closest('.arrange-section');
        if (row && row !== node && holder.contains(row)) {
          const box = row.getBoundingClientRect();
          const after = event.clientY > box.top + box.height / 2;
          row.classList.add(after ? 'drop-after' : 'drop-before');
          drag.target = { target: row.dataset.controlId, after };
        } else if (head && holder.contains(head)) {
          head.classList.add('drop-into');
          drag.target = { into: Number(head.dataset.section) };
        } else drag.target = null;
      });
      const end = drop => {
        const finished = drag;
        drag = null;
        clear();
        node.classList.remove('is-dragging');
        if (!drop || !finished?.active || !finished.target) return;
        const next = ModList.place(sections, id, finished.target);
        if (next) void saveArrangement(next, 'move-' + id, 'Moved ' + shown[0] + '.');
      };
      handle.addEventListener('pointerup', () => end(true));
      handle.addEventListener('pointercancel', () => end(false));
      handle.addEventListener('lostpointercapture', () => { if (drag) end(false); });
      const label = make('div', 'control-label');
      label.append(make('strong', 'mod-name', shown[0]));
      if (stores) label.append(make('span', 'control-tag control-origin', originLabel(row, stores)));
      if (isHidden) label.append(make('span', 'control-tag', 'Hidden'));
      const eye = button('', async () => {
        try {
          await editorPage().editControl(id, { hidden: !isHidden });
          arrangeSay(isHidden ? 'Showing ' + shown[0] + ' again.' : 'Hid ' + shown[0] + ' from the game page and overlay.');
        } catch (failure) { arrangeSay(saveFailure(failure), true); }
        draw();
        focusKeyed('eye-' + id);
      }, 'arrange-eye');
      eye.append(eyeIcon(!isHidden));
      eye.setAttribute('aria-label', 'Show ' + shown[0] + ' on the game page');
      eye.setAttribute('aria-pressed', String(!isHidden));
      eye.title = isHidden ? 'Hidden. Choose to show it again.' : 'Shown. Choose to hide it.';
      eye.dataset.focusKey = 'eye-' + id;
      eye.disabled = !bridge || !ready;
      const split = button('New section', () => {
        const next = ModList.split(sections, id, 'New section');
        if (!next) return;
        state.arrangeRename = next.findIndex(section => section.ids.includes(id));
        void saveArrangement(next, 'section-input-' + state.arrangeRename, 'Started a new section. Name it.').then(() => {
          root.querySelector('[data-focus-key="section-input-' + state.arrangeRename + '"]')?.select();
        });
      }, 'button ghost arrange-split');
      split.setAttribute('aria-label', 'Start a new section with ' + shown[0]);
      split.dataset.focusKey = 'split-' + id;
      split.disabled = locked;
      const more = button('⋯', () => customize(row), 'control-customize');
      more.setAttribute('aria-label', 'Customize ' + shown[0]);
      more.setAttribute('aria-haspopup', 'dialog');
      more.title = 'Rename, choose its section, hide, or set saved values';
      more.dataset.focusKey = 'customize-' + id;
      more.disabled = !bridge || !ready;
      node.append(handle, label, eye, split, more);
      return node;
    };
    const drawArrange = (selected, stores) => {
      const sections = arrangeSections(selected);
      const byId = new Map(selected.allRows.filter(row => row[6]?.id).map(row => [row[6].id, row]));
      const locked = !layoutBridge || !layoutsReady || !!state.arrangePending;
      let count = 0;
      sections.forEach((section, index) => {
        const head = make('div', 'arrange-section');
        if (state.arrangeRename === index) {
          const input = make('input', 'arrange-section-input');
          input.type = 'text';
          input.maxLength = 60;
          input.value = section.label;
          input.setAttribute('aria-label', 'Name of section ' + section.label);
          input.dataset.focusKey = 'section-input-' + index;
          let finished = false;
          const finish = save => {
            if (finished) return;
            finished = true;
            state.arrangeRename = null;
            const value = input.value.trim();
            if (!save || !value || value === section.label) { draw(); focusKeyed('section-' + index); return; }
            void saveArrangement(ModList.rename(sections, index, ModList.cleanLabel(value)), 'section-' + index,
              'Renamed the section.');
          };
          input.addEventListener('keydown', event => {
            if (event.key === 'Enter') { event.preventDefault(); finish(true); }
            if (event.key === 'Escape') { event.preventDefault(); event.stopPropagation(); finish(false); }
          });
          input.addEventListener('blur', () => finish(true));
          head.append(input);
        } else {
          const name = button(section.label + ' (' + section.ids.length + ')', () => {
            state.arrangeRename = index;
            draw();
            const input = root.querySelector('[data-focus-key="section-input-' + index + '"]');
            input?.focus();
            input?.select();
          }, 'arrange-section-name');
          name.setAttribute('aria-label', 'Rename section ' + section.label);
          name.dataset.focusKey = 'section-' + index;
          name.disabled = locked;
          head.append(name);
        }
        // A drop on a section's name puts the control first in that section.
        head.dataset.section = String(index);
        holder.append(head);
        for (const id of section.ids) {
          const row = byId.get(id);
          if (!row) {
            // Stale own: IDs (from the retired owner project) are ignored.
            if (!id.startsWith('own:')) holder.append(missingRow(id));
            continue;
          }
          holder.append(arrangeRow(row, sections, stores, locked));
          count += 1;
        }
      });
      return count;
    };
    // Compact state + menu for one-shot actions: "Auto", "Auto · 1s", "Auto paused".
    const repeatButton = (row, variantId) => {
      const id = row[6].id;
      const seconds = savedRepeat(id);
      const live = liveRepeat(id, titleId, variantId);
      const stateText = seconds === null ? 'off' : live?.state === 'paused' ? 'paused after repeated rejections'
        : live ? 'every ' + seconds + 's' + (live.lastOutcome ? ', ' + REPEAT_OUTCOMES[live.lastOutcome] : '')
        : 'every ' + seconds + 's, waiting for the trainer';
      const node = button(seconds === null ? 'Auto' : live?.state === 'paused' ? 'Auto paused' : 'Auto · ' + seconds + 's',
        () => repeatOptions(row, live), 'control-repeat');
      node.dataset.focusKey = 'repeat-' + id;
      node.dataset.state = seconds === null ? 'off' : live?.state || 'waiting';
      if (live?.lastOutcome) node.dataset.outcome = live.lastOutcome;
      node.setAttribute('aria-haspopup', 'dialog');
      node.setAttribute('aria-label', 'Auto-repeat ' + row[0] + ': ' + stateText);
      node.title = 'Auto-repeat: ' + stateText;
      node.disabled = !ready;
      return node;
    };
    // `stores` is passed with a saved order, where rows from every store and added
    // trainers mix: each row then shows its origin and, for another store,
    // which trainer it needs instead of a control.
    const rowNode = (row, variantId, nativeControls, stores = null) => {
      const meta = row[6] || {};
      const elsewhere = stores && meta.variantId && meta.variantId !== variantId
        ? stores.get(meta.variantId) || 'another store' : null;
      const node = make('div', 'mod control-row');
      node.dataset.controlId = meta.id || '';
      const star = button('★', async () => {
        if (state.pending.has(meta.id)) return;
        const focused = document.activeElement === star;
        state.pending.add(meta.id); draw();
        try { await commit({ kind: 'favorite', id: meta.id, value: !favorite(row) }); }
        catch { /* commit retains the last acknowledged preference snapshot */ }
        finally {
          state.pending.delete(meta.id); draw();
          if (focused && root.isConnected) {
            const target = [...root.querySelectorAll('[data-focus-key]')]
              .find(item => item.dataset.focusKey === 'favorite-' + meta.id)
              || root.querySelector('[data-focus-key="favorite-filter"]');
            if (target && !target.disabled) target.focus();
          }
        }
      }, 'control-favorite');
      star.setAttribute('aria-label', 'Favorite ' + row[0]);
      star.setAttribute('aria-pressed', String(favorite(row)));
      star.dataset.focusKey = 'favorite-' + meta.id;
      star.disabled = !ready || !meta.id || state.pending.has(meta.id);
      const name = make('div', 'control-label');
      const label = make('strong', 'mod-name', row[0]);
      const edit = savedEdit(row);
      const base = edit && meta.id ? original(meta.id) : null;
      if (base && base.name !== row[0]) label.title = 'Original name: ' + base.name;
      if (!label.title) label.title = row[0]; // Long names truncate to keep the row on one line.
      name.append(label);
      if (bridge && meta.id) {
        const more = button('⋯', () => customize(row), 'control-customize');
        more.setAttribute('aria-label', 'Customize ' + row[0]);
        more.setAttribute('aria-haspopup', 'dialog');
        more.title = 'Rename, move to another section or hide';
        more.dataset.focusKey = 'customize-' + meta.id;
        more.disabled = !ready;
        name.append(more);
      }
      if (stores) name.append(make('span', 'control-tag control-origin', originLabel(row, stores)));
      if (edit?.hidden === true) {
        node.classList.add('is-hidden');
        name.append(make('span', 'control-tag', 'Hidden'));
        const show = button('Unhide', () => void unhide(row), 'control-unhide');
        show.setAttribute('aria-label', 'Unhide ' + row[0]);
        show.dataset.focusKey = 'unhide-' + meta.id;
        show.disabled = !ready;
        name.append(show);
      }
      node.append(star, name);
      const kind = String(row[2] || 'control').toLowerCase();
      const shortcut = button('', () => editShortcut(row, titleId), 'hotkey control-shortcut');
      shortcut.setAttribute('aria-label', 'Change shortcut for ' + row[0]);
      const source = keyInfo(row, titleId).source;
      shortcut.dataset.source = source;
      shortcut.title = ({ custom: 'Your key', function: 'Function-key default', numpad: 'Numpad default',
        trainer: 'Trainer’s key' })[source] + ' · change shortcut';
      shortcut.dataset.focusKey = 'shortcut-' + meta.id;
      shortcut.append(make('kbd', '', shortcutText(row, titleId)));
      if (source === 'custom') shortcut.append(make('span', 'shortcut-source', 'custom'));
      shortcut.disabled = !ready || !meta.id;
      node.append(shortcut);
      if (meta.modId) node.classList.add('is-added');
      if (meta.modId && !MOD_ENGINES[meta.modFormat]) {
        const note = make('span', 'control-editor control-elsewhere', meta.modFormat === 'cheat-engine-table'
          ? 'Cheat Engine tables can’t run from Tweakloom yet' : 'Can’t run from Tweakloom yet');
        note.title = 'You can favorite, rename, hide and arrange this control now.';
        node.append(note);
        return node;
      }
      if (elsewhere) {
        node.classList.add('is-elsewhere');
        const note = make('span', 'control-editor control-elsewhere', 'Needs the ' + elsewhere + ' trainer');
        note.title = 'Choose ' + elsewhere + ' as the game store to use this control.';
        node.append(note);
        return node;
      }
      // An added trainer's rows bind to that running trainer (mod: IDs); store rows to
      // the trainer of their store.
      const match = meta.modId || meta.variantId === variantId ? nativeControls.get(meta.id) : null;
      const native = match?.type === kind ? match : null;
      // A Lua trainer's values are read back from game memory rather than reported by an engine.
      const observed = ['engine-reported', 'memory-read'].includes(native?.provenance) && native.status !== 'unknown'
        && typeof native.value === 'number' && Number.isFinite(native.value) ? native.value : null;
      // Another trainer is running for this game: say which one this row needs.
      const needs = !native && nativeControls.size
        ? meta.modId ? 'Start ' + meta.modName + ' to use this control.'
          : 'Start the trainer to use this control.' : '';
      const toggleValue = observed === 0 || observed === 1 ? observed : null;
      const pending = runtimePending.has(meta.id) || native?.status === 'pending';
      const unavailable = !native || !!runtimeBusy || pending;
      // share: the person chose to run both trainers on a value another trainer changes too.
      const submit = async (value, hold, share = false, afterOff = false) => {
        if (unavailable || runtimePending.has(meta.id) || !sameRuntime(titleId, variantId)) return;
        runtimePending.add(meta.id); runtimeError = ''; draw();
        const request = hold === undefined ? { controlId: meta.id, value } : { controlId: meta.id, value, hold };
        if (share) request.share = true;
        let again = false;
        try { await invokeRuntime('setValue', request); }
        catch (failure) {
          const holder = inUseHolder(failure);
          if (!holder) runtimeError = runtimeMessage(failure);
          else {
            const pair = pairKey(meta.id, holder.controlId || holder.modId);
            if (!share && holder.modId && sharedPairs.has(pair)) again = true;
            else state.conflict = { controlId: meta.id, name: String(row[0]), holder, pair, stopOnly: afterOff,
              retry: (shareNow, off) => submit(value, hold, shareNow, off) };
          }
        }
        finally { runtimePending.delete(meta.id); panel?.draw(); }
        if (again) await submit(value, hold, true);
        else if (state.conflict?.controlId === meta.id) focusKeyed('conflict-first-' + meta.id)
          || focusKeyed('conflict-both-' + meta.id);
      };
      // Freeze (Lua trainers and Cheat Engine tables): keep a value in place while the game runs.
      // The engine reports `held`; releasing writes the value shown now.
      const freezeButton = current => {
        if (!['tweakloom-lua', 'cheat-engine-table'].includes(meta.modFormat)
            || typeof native?.held !== 'boolean') return null;
        const held = native.held;
        const freeze = button('Freeze', () => {
          const value = held ? observed ?? current() : current();
          if (value === null || !Number.isFinite(value)) return;
          void submit(value, !held);
        }, 'control-runtime-button control-freeze');
        freeze.setAttribute('aria-pressed', String(held));
        freeze.setAttribute('aria-label', 'Freeze ' + row[0]);
        freeze.title = held ? 'Frozen: the trainer keeps this value. Choose it to let the game change it again.'
          : 'Keep this value: the trainer puts it back whenever the game changes it.';
        freeze.dataset.focusKey = 'freeze-' + meta.id;
        // A value not in memory yet can still be frozen: the trainer applies it once it exists.
        freeze.disabled = unavailable || (!held && current() === null);
        return freeze;
      };
      if (['slider', 'number', 'value'].includes(kind)) {
        const editor = make('form', 'control-editor control-number');
        editor.setAttribute('aria-label', row[0] + ' value');
        editor.setAttribute('aria-busy', String(pending));
        if (!pending && observed !== null && Number(state.drafts.get(meta.id)) === observed
            && state.drafts.get(meta.id) !== '') state.drafts.delete(meta.id);
        const input = make('input'); input.type = 'number'; input.placeholder = '—';
        input.setAttribute('aria-label', 'Value for ' + row[0]);
        input.dataset.focusKey = 'draft-' + meta.id;
        input.value = native ? state.drafts.get(meta.id) ?? String((pending ? native.requested : null) ?? observed ?? '') : '';
        for (const key of ['min', 'max', 'step']) if (native?.[key] !== undefined) input[key] = String(native[key]);
        if (native?.step === undefined) input.step = 'any';
        input.disabled = unavailable;
        const apply = make('button', 'control-runtime-button control-apply', 'Apply');
        apply.type = 'submit'; apply.dataset.focusKey = 'runtime-' + meta.id;
        apply.setAttribute('aria-label', 'Apply ' + row[0]);
        const entry = make('div', 'control-number-entry');
        const boundedSlider = kind === 'slider' && native?.min !== undefined && native?.max > native.min;
        const slider = boundedSlider ? make('input', 'control-range') : null;
        const stepButton = (direction, label, symbol) => {
          const adjust = button(symbol, () => {
            if (native.step !== undefined) {
              if (direction > 0) input.stepUp();
              else input.stepDown();
            } else {
              const current = Number.isFinite(input.valueAsNumber) ? input.valueAsNumber : 0;
              const next = current + direction;
              input.valueAsNumber = Math.max(native.min ?? -Infinity, Math.min(native.max ?? Infinity, next));
            }
            updateDraft();
          }, 'control-runtime-button control-step');
          adjust.disabled = unavailable;
          adjust.setAttribute('aria-label', label + ' ' + row[0]);
          adjust.dataset.focusKey = label + '-' + meta.id;
          return adjust;
        };
        if (slider) {
          slider.type = 'range'; slider.min = input.min; slider.max = input.max; slider.step = input.step;
          slider.disabled = unavailable;
          slider.setAttribute('aria-label', 'Adjust ' + row[0]);
          slider.dataset.focusKey = 'range-' + meta.id;
          slider.addEventListener('input', () => { input.value = slider.value; updateDraft(); });
          entry.append(slider, input, apply);
        } else {
          entry.append(stepButton(-1, 'Decrease', '−'), input, stepButton(1, 'Increase', '+'), apply);
        }
        // Freezing keeps the value in the box when it is valid, else the value read now.
        const freeze = freezeButton(() => input.value !== '' && input.validity.valid && Number.isFinite(input.valueAsNumber)
          ? input.valueAsNumber : observed);
        if (freeze) entry.append(freeze);
        const feedback = make('span', 'control-value-feedback');
        feedback.id = 'value-feedback-' + meta.id; feedback.setAttribute('role', 'status');
        input.setAttribute('aria-describedby', feedback.id);
        let addPreset = null;
        const presets = presetsFor(titleId, meta.id);
        const validate = () => {
          const invalid = input.validity.badInput || (input.value !== ''
            && (!Number.isFinite(input.valueAsNumber) || !input.validity.valid));
          input.setAttribute('aria-invalid', String(invalid));
          feedback.textContent = pending ? 'Pending' : invalid ? 'Use the allowed range and step.'
            : native?.status === 'rejected' ? 'Value rejected' + (observed === null ? '' : ' · Current: ' + observed)
            : native?.status === 'unresolved' ? 'Not in game memory now'
            : native?.status === 'changed' ? 'Changed by the game' : needs;
          apply.disabled = unavailable || input.value === '' || invalid || input.valueAsNumber === observed;
          if (addPreset) addPreset.disabled = !layoutsReady || state.pending.has('preset:' + meta.id)
            || input.value === '' || invalid || presets.length >= 8
            || presets.some(preset => preset.value === input.valueAsNumber);
          if (slider) {
            const hasValue = input.value !== '' && !invalid;
            slider.value = hasValue ? input.value : '';
            slider.dataset.valueSet = String(hasValue);
            if (hasValue) slider.removeAttribute('aria-valuetext');
            else slider.setAttribute('aria-valuetext', 'No value selected');
          }
        };
        const updateDraft = () => {
          state.drafts.set(meta.id, input.value);
          validate();
        };
        // Saved values: one click applies a preset within the live engine's limits.
        let chips = null;
        if (layoutBridge && meta.id && (presets.length || native)) {
          chips = make('div', 'control-presets');
          chips.setAttribute('role', 'group');
          chips.setAttribute('aria-label', 'Saved values for ' + row[0]);
          presets.forEach((preset, index) => {
            const fits = fitsBounds(preset.value, native);
            const chip = button(preset.label, () => {
              input.value = String(preset.value);
              updateDraft();
              void submit(preset.value);
            }, 'control-preset');
            chip.setAttribute('aria-label', 'Apply ' + preset.label + ' (' + preset.value + ') to ' + row[0]);
            chip.title = !native ? 'Start the trainer to apply ' + preset.value
              : fits ? 'Apply ' + preset.value : 'Outside this trainer’s range or step';
            chip.dataset.focusKey = 'preset-' + meta.id + '-' + index;
            chip.disabled = unavailable || !fits || preset.value === observed;
            chips.append(chip);
          });
          // Saving from the box needs a live value; without a trainer, use Customize.
          if (native) addPreset = button('+ Save value', async () => {
            const value = input.valueAsNumber;
            if (addPreset.disabled || !Number.isFinite(value)) return;
            const label = String(value);
            if (presets.some(preset => preset.label === label)) return;
            state.pending.add('preset:' + meta.id);
            validate();
            try {
              await commitLayout({ kind: 'presets', titleId, id: meta.id, value: [...presets, { label, value }] });
            } catch (failure) { runtimeError = saveFailure(failure); }
            finally { state.pending.delete('preset:' + meta.id); panel?.draw(); }
          }, 'control-preset control-preset-add');
          if (addPreset) {
            addPreset.setAttribute('aria-label', 'Save the value in the box as a preset for ' + row[0]);
            addPreset.title = 'Keep this value as a one-click preset (up to 8)';
            addPreset.dataset.focusKey = 'preset-add-' + meta.id;
            chips.append(addPreset);
          }
        }
        input.addEventListener('input', updateDraft);
        validate();
        editor.addEventListener('submit', event => {
          event.preventDefault();
          if (!apply.disabled && input.checkValidity() && Number.isFinite(input.valueAsNumber)) void submit(input.valueAsNumber);
        });
        editor.append(entry, feedback);
        if (chips) editor.append(chips);
        node.append(editor);
      } else {
        const control = button(kind === 'button' ? pending ? 'Pending' : 'Run'
          : kind !== 'toggle' ? 'Unavailable' : pending ? 'Pending'
          : native?.status === 'unresolved' ? 'Not in game'
          : needs ? meta.modId ? 'Needs its trainer' : 'Needs trainer'
          : toggleValue === null ? 'Outcome unknown' : toggleValue ? 'On' : 'Off',
        () => void submit(kind === 'button' ? 1 : toggleValue === 1 ? 0 : 1),
        'control-runtime-button');
        control.disabled = !['toggle', 'button'].includes(kind) || unavailable;
        control.dataset.focusKey = 'runtime-' + meta.id;
        control.setAttribute('aria-label', (kind === 'button' ? 'Run ' : 'Enable ') + row[0]);
        control.setAttribute('aria-describedby', 'control-runtime-note');
        control.setAttribute('aria-busy', String(pending));
        if (kind === 'toggle') {
          control.setAttribute('role', 'checkbox');
          control.setAttribute('aria-checked', toggleValue === null ? 'mixed' : String(toggleValue === 1));
          // Drawn as a switch; the unknown position is explained, not hidden.
          if (native?.status === 'unresolved' && !pending)
            control.title = 'This value is not in the game’s memory right now, for example outside a level.';
          else if (toggleValue === null && native && !pending)
            control.title = 'The trainer has not confirmed this setting. Choose it to turn it on.';
          else if (native?.status === 'changed' && !pending)
            control.title = 'The game changed this setting since the trainer set it.';
          else if (needs) control.title = needs;
        }
        const freeze = kind === 'toggle' ? freezeButton(() => toggleValue) : null;
        if (freeze) {
          const actions = make('div', 'control-editor control-own-actions');
          actions.append(control, freeze);
          node.append(actions);
        } else if (kind === 'button') {
          const editor = make('div', 'control-editor control-action');
          const status = make('span', 'control-observation', native?.status === 'rejected' ? 'Rejected' : !pending
            && observed !== null && ['accepted', 'observed'].includes(native.status) ? 'Accepted' : '');
          status.id = 'reported-' + meta.id; status.setAttribute('role', 'status');
          control.setAttribute('aria-describedby', 'control-runtime-note ' + status.id);
          editor.append(control, status);
          if (bridge && meta.id) editor.append(repeatButton(row, variantId));
          node.append(editor);
        } else {
          node.append(control);
        }
      }
      return node;
    };
    const rowView = (row, variantId, nativeControls, stores = null) => {
      const node = rowNode(row, variantId, nativeControls, stores);
      if (state.conflict && state.conflict.controlId === row[6]?.id) node.append(conflictBox(state.conflict));
      else {
        // Another running trainer's change is in effect on this value right now (after "Run both anyway").
        const covered = nativeControls.get(row[6]?.id)?.coveredBy;
        if (covered) {
          const holderRow = covered.controlId ? selection(titleId).allRows.find(item => item[6]?.id === covered.controlId) : null;
          node.append(make('p', 'control-covered', 'Also changed by ' + modName(covered.modId)
            + (holderRow ? ' › ' + presentation(holderRow)[0] : '')
            + (nativeControls.get(row[6].id)?.paused ? '. Your freeze waits until that stops.' : '.')));
        }
      }
      return node;
    };
    const drawRows = (selected = selection(titleId)) => {
      const nativeControls = sameRuntime(titleId, selected.variantId)
        ? new Map(runtime.controls.map(control => [control.id, control])) : new Map();
      const visible = selected.rows.filter(row => !hidden(row));
      const stores = storeLabels(selected);
      if (state.arrange) {
        holder.replaceChildren();
        const shown = drawArrange(selected, stores);
        if (!shown) holder.append(make('p', 'muted', 'No controls to arrange.'));
        result.textContent = shown + (shown === 1 ? ' control' : ' controls');
        onCount(visible.length);
        return;
      }
      const matches = row => (!state.favoritesOnly || favorite(row))
        && (!state.q || [...row.slice(0, 5), stores.get(row[6]?.variantId)]
          .some(value => String(value || '').toLowerCase().includes(state.q)));
      holder.replaceChildren();
      const setup = activeSetup();
      let count = 0;
      if (setup) count = drawSetup(setup, selected, stores, matches, nativeControls);
      else {
        const rows = (state.showHidden ? selected.rows : visible).map(presentation).filter(matches);
        for (const [category, items] of groupRows(rows)) {
          holder.append(make('p', 'eyebrow', category + ' (' + items.length + ')'));
          items.forEach(row => holder.append(rowView(row, selected.variantId, nativeControls)));
        }
        count = rows.length;
      }
      if (!count) holder.append(make('p', 'muted', state.q ? 'No control matches that text.'
        : state.favoritesOnly ? 'No matching favorites' : 'No controls to show.'));
      result.textContent = count + (count === 1 ? ' control shown' : ' controls shown');
      onCount(visible.length);
    };
    // The game's trainers: the store's trainer (from the library) plus trainers
    // people added (Trainers folder). Added trainers can be renamed and removed
    // here; their controls are favorited, renamed and arranged like any other.
    const countText = count => count === 1 ? '1 control' : count + ' controls';
    const settledMods = async () => {
      await modLoads.get(titleId);
      await loadMods(titleId);
    };
    // One mods change at a time; the result is said in the section's status line.
    const modAction = async (request, success, focus) => {
      if (state.modsBusy) return;
      state.modsBusy = true; state.modsNotice = ''; state.modsAlert = false;
      draw();
      let reply = null;
      try { reply = await request(); } catch { reply = null; }
      if (reply?.ok === true) state.modsNotice = success(reply);
      else if (reply?.code === 'CANCELLED') state.modsNotice = '';
      else { state.modsNotice = modMessage(reply?.code); state.modsAlert = true; }
      await settledMods();
      state.modsBusy = false;
      draw();
      const target = typeof focus === 'function' ? focus(reply) : focus;
      if (target) focusKeyed(target) || focusKeyed('mod-add');
    };
    const openModsFolder = () => modAction(() => modsBridge.openFolder(titleId),
      () => 'Opened your Trainers folder for ' + title + '. Trainers you copy there show here to set up.', 'mod-folder');
    // "Editable · copy": copies you made (still marked third-party).
    const modCard = (name, format, origin, count) => {
      const item = make('li', 'mod-pack');
      const head = make('div', 'mod-pack-title-row');
      head.append(make('strong', 'mod-pack-name', name));
      item.append(head);
      const meta = make('p', 'mod-pack-meta');
      meta.append(make('span', 'control-tag mod-pack-format', format),
        make('span', 'control-tag control-origin' + (origin.startsWith('Editable') ? ' is-own' : ''), origin));
      if (count !== null) meta.append(make('span', 'mod-pack-count', countText(count)));
      item.append(meta);
      return item;
    };
    // An editable card's title: select it to edit it in place. Enter or leaving the
    // field saves, Esc cancels; the title then gets focus back.
    const titleButton = (item, name, key, onEdit) => {
      const edit = button(name, onEdit, 'mod-pack-name mod-pack-title');
      edit.dataset.focusKey = key;
      edit.title = 'Edit title';
      edit.setAttribute('aria-label', name + ', edit title');
      edit.disabled = state.modsBusy;
      item.querySelector('.mod-pack-name').replaceWith(edit);
    };
    // same: the value that saves nothing (a title the file doesn't hold yet saves even unchanged).
    const titleInput = ({ name, label, key, maximum, onDone, onSave, same = name }) => {
      const input = make('input', 'mod-pack-rename');
      input.type = 'text'; input.maxLength = maximum; input.value = name; input.autocomplete = 'off';
      input.setAttribute('aria-label', label);
      input.dataset.focusKey = key;
      let done = false;
      const finish = save => {
        if (done) return;
        done = true;
        onDone();
        const value = input.value.trim();
        if (!save || !value || value === same) { draw(); focusKeyed(key.replace(/-input$/, '')); return; }
        onSave(value);
      };
      input.addEventListener('keydown', event => {
        if (event.key === 'Enter') { event.preventDefault(); finish(true); }
        if (event.key === 'Escape') { event.preventDefault(); event.stopPropagation(); finish(false); }
      });
      input.addEventListener('blur', () => finish(true));
      return input;
    };
    const startTitleEdit = key => {
      draw();
      const input = root.querySelector('[data-focus-key="' + key + '-input"]');
      input?.focus(); input?.select();
    };
    // Rename: an added mod's name as Tweakloom shows it, kept in its mod.json (a copy
    // you made is titled there; others keep their files exactly as added).
    const renameMod = (mod, back) => titleInput({ name: mod.name, maximum: 80, key: back + '-input',
      label: (mod.copiedHere ? 'Title of ' : 'Display name of ') + mod.name,
      onDone: () => { state.modRename = null; },
      onSave: value => void modAction(() => modsBridge.rename(titleId, mod.id, value),
        reply => 'Renamed to ' + reply.mod.name + '.', back) });
    const addedCard = (mod, count) => {
      const based = mod.derivedFrom ? ' of ' + mod.derivedFrom.name : '';
      const item = modCard(mod.name, MOD_FORMATS[mod.format] || 'Trainer',
        mod.managed ? 'Datapack · third-party' : mod.copiedHere ? 'Editable · copy' + based + ' (third-party)'
          : mod.derivedFrom ? 'third-party · shared copy' : 'third-party · unreviewed',
        mod.format === 'launch-only' || (mod.managed && !mod.acknowledged && !count) ? null : count);
      // A copy stays third-party: its code came from someone else until it is rewritten.
      if (mod.derivedFrom && !mod.copiedHere) item.append(make('p', 'mod-pack-note', 'Based on ' + mod.derivedFrom.name + '.'));
      item.classList.add('is-added');
      item.dataset.modId = mod.id;
      const titleKey = 'mod-title-' + mod.id;
      if (state.modRename === mod.id)
        item.querySelector('.mod-pack-name').replaceWith(renameMod(mod, mod.copiedHere ? titleKey : 'mod-menu-' + mod.id));
      else if (mod.copiedHere)
        titleButton(item, mod.name, titleKey, () => { state.modRename = mod.id; startTitleEdit(titleKey); });
      // Your copy's title is kept in its mod.json: open it to edit it by hand.
      if (mod.copiedHere && typeof modsBridge.openModFile === 'function') {
        const file = button('Open file', () => void modAction(() => modsBridge.openModFile(titleId, mod.id),
          () => 'Opened ' + mod.name + '’s mod.json, where its title is kept.', 'mod-open-file-' + mod.id), 'button ghost');
        file.dataset.focusKey = 'mod-open-file-' + mod.id;
        file.title = 'Open mod.json, where this title is kept';
        file.disabled = state.modsBusy;
        item.querySelector('.mod-pack-title-row').append(file);
      }
      if (mod.status === 'problems') {
        const note = make('p', 'mod-pack-note mod-pack-problem', mod.managed
          ? 'This datapack trainer’s Lua has problems.' : 'Its Lua has problems. Fix them in its file:');
        note.setAttribute('role', 'alert');
        item.append(note);
        const rows = problemList(mod.problems);
        if (rows) item.append(rows);
      } else if (mod.status !== 'ok') item.append(make('p', 'mod-pack-note', mod.managed
        ? 'Repair this trainer in Manage downloads.' : mod.status === 'changed'
          ? 'Its files changed after it was added.' : 'Some of its files are missing or can’t be read.'));
      if (changedWhileRunning.has(titleId + ' ' + mod.id) && modActive(modRuntime(addedLaneId(mod.id))))
        item.append(make('p', 'mod-pack-note', 'Changed while running. Stop and start it again to use the new version.'));
      else changedWhileRunning.delete(titleId + ' ' + mod.id);
      if (mod.format === 'launch-only')
        item.append(make('p', 'mod-pack-note', 'Runs on its own. Tweakloom can’t see or undo what it does. '
          + 'Close it and restart the game to undo.'));
      const unchecked = addedMods.get(titleId)?.unchecked?.find(row => row.modId === mod.id);
      if (unchecked && UNCHECKED[unchecked.reason]) item.append(make('p', 'mod-pack-note', UNCHECKED[unchecked.reason]));
      if (MOD_ENGINES[mod.format]) item.append(runControls(mod, MOD_ENGINES[mod.format]));
      else if (mod.format === 'launch-only') item.append(launchControls(mod));
      if (mod.managed) return item;
      const menuId = 'mod-pack-menu-' + mod.id;
      const open = state.modMenu === mod.id;
      const more = button('⋯', () => {
        state.modMenu = open ? null : mod.id;
        state.modRemove = null;
        draw();
        focusKeyed('mod-menu-' + mod.id);
      }, 'mod-pack-more');
      more.setAttribute('aria-label', 'More for ' + mod.name);
      more.setAttribute('aria-expanded', String(open));
      more.setAttribute('aria-controls', menuId);
      more.dataset.focusKey = 'mod-menu-' + mod.id;
      more.disabled = state.modsBusy;
      item.append(more);
      if (!open) return item;
      const menu = make('div', 'mod-pack-menu');
      menu.id = menuId;
      if (state.modRemove === mod.id) {
        menu.append(make('p', '', 'Remove ' + mod.name + '? Its files are deleted from your Trainers folder. '
          + 'Favorites and names you gave its controls stay.'));
        const confirm = button('Remove now', () => {
          state.modMenu = null; state.modRemove = null;
          void modAction(() => modsBridge.remove(titleId, mod.id), () => 'Removed ' + mod.name + '.', 'mod-add');
        }, 'button is-danger');
        confirm.dataset.focusKey = 'mod-remove-confirm-' + mod.id;
        const keep = button('Keep', () => { state.modRemove = null; draw(); focusKeyed('mod-remove-' + mod.id); }, 'button');
        keep.dataset.focusKey = 'mod-remove-keep-' + mod.id;
        menu.append(confirm, keep);
      } else {
        // A trainer you didn't make keeps its files as added: Rename changes the name shown here.
        // Your copy is renamed on its title instead.
        const rename = button('Rename', () => {
          state.modRename = mod.id; state.modMenu = null;
          startTitleEdit('mod-menu-' + mod.id);
        }, 'button');
        rename.dataset.focusKey = 'mod-rename-start-' + mod.id;
        rename.title = 'Changes the name Tweakloom shows for it. Its files stay as they are.';
        const remove = button('Remove', () => {
          state.modRemove = mod.id;
          draw();
          focusKeyed('mod-remove-keep-' + mod.id);
        }, 'button');
        remove.dataset.focusKey = 'mod-remove-' + mod.id;
        const actions = mod.copiedHere ? [] : [rename];
        // Make my copy: readable formats only (a Lua project or a Cheat Engine table).
        if (['tweakloom-lua', 'cheat-engine-table'].includes(mod.format) && typeof modsBridge.copy === 'function') {
          const copy = button('Make my copy', () => {
            state.modMenu = null;
            void modAction(() => modsBridge.copy(titleId, mod.id),
              reply => 'Made your copy: ' + reply.mod.name + '. Choose Show files on its card to edit it.',
              reply => reply?.ok ? 'mod-menu-' + reply.mod.id : 'mod-menu-' + mod.id);
          }, 'button');
          copy.dataset.focusKey = 'mod-copy-' + mod.id;
          copy.title = 'An editable copy in your Trainers folder. It stays third-party.';
          actions.push(copy);
        }
        const files = button('Show files', () => {
          state.modMenu = null;
          void modAction(() => modsBridge.openFolder(titleId, mod.id), () => 'Opened ' + mod.name + '’s files.',
            'mod-menu-' + mod.id);
        }, 'button');
        files.dataset.focusKey = 'mod-files-' + mod.id;
        actions.push(files);
        if (typeof modsBridge.exportMod === 'function') {
          const share = button('Export…', () => {
            state.modMenu = null;
            void modAction(() => modsBridge.exportMod(titleId, mod.id),
              reply => 'Exported ' + reply.name + ' to a file. Add it with + Add trainer on another PC.', 'mod-menu-' + mod.id);
          }, 'button');
          share.dataset.focusKey = 'mod-export-' + mod.id;
          share.title = 'One .tweakloom-mod file with this trainer’s files and their hashes';
          actions.push(share);
        }
        menu.append(...actions, remove);
      }
      menu.querySelectorAll('button').forEach(node => { node.disabled = state.modsBusy; });
      item.append(menu);
      return item;
    };
    const foundCard = entry => {
      const item = make('li', 'mod-pack is-found');
      item.append(make('strong', 'mod-pack-name', entry.name || entry.entry));
      const meta = make('p', 'mod-pack-meta', 'Found in your Trainers folder: ' + entry.entry);
      item.append(meta);
      if (entry.code) {
        item.classList.add('is-refused');
        item.append(make('p', 'mod-pack-note', modMessage(entry.code)));
        return item;
      }
      meta.prepend(make('span', 'control-tag mod-pack-format', MOD_FORMATS[entry.format] || 'Trainer'));
      const set = button('Set up', () => void modAction(() => modsBridge.setup(titleId, entry.entry),
        reply => 'Set up ' + reply.mod.name + '. ' + (MOD_ENGINES[reply.mod.format]
          ? 'Choose Start on its card to run it.' : 'It can’t run from Tweakloom yet; its controls are listed below.'),
        reply => reply?.ok ? 'mod-menu-' + reply.mod.id : 'mod-add'), 'button');
      set.setAttribute('aria-label', 'Set up ' + entry.entry);
      set.title = 'Records its files and hashes as a third-party trainer. Nothing runs.';
      set.dataset.focusKey = 'mod-setup-' + entry.entry;
      set.disabled = state.modsBusy;
      item.append(set);
      return item;
    };
    // Running trainers together. The store's trainer starts from the trainer panel;
    // an added trainer starts on its card. Third-party code runs only after its
    // one-time warning was accepted for its exact files, and every choice that
    // could change the game twice is the person's, said plainly.
    const modName = modId => modId === 'store-trainer' ? 'the store’s trainer'
      : addedMods.get(titleId)?.mods.find(mod => addedLaneId(mod.id) === modId)?.name || 'another trainer';
    const liveLabel = live => !live ? '' : live.cleanup.required ? 'Cleanup unconfirmed' : modReady(live) ? 'Running'
      : live.phase === 'starting' || (live.phase === 'ready' && !live.ready) ? 'Starting…'
        : live.phase === 'stopping' ? 'Stopping…' : live.phase === 'failed' ? 'Could not start' : '';
    const libraryLive = (item, modId) => {
      const label = modActive(modRuntime(modId)) ? liveLabel(modRuntime(modId)) : '';
      if (label) item.append(make('p', 'mod-pack-live', label));
      return item;
    };
    const otherGameRunning = () => activeRuntime() && runtime.titleId !== titleId;
    const startMessage = (code, failure) => ({
      OTHER_GAME_RUNNING: 'Trainers are running in another game. Stop them first.',
      GAME_RESTART_REQUIRED: 'An in-game DLL trainer already ran in this game. Restart the game to switch.',
      GAME_PROCESS_CHANGED: 'The game restarted. Stop the other trainers, then start this one again.',
      OWN_MOD_UNAVAILABLE: 'This trainer is no longer in your Trainers folder.',
      MOD_UNAVAILABLE: 'This trainer is no longer in your Trainers folder.',
      OWN_MANIFEST_INVALID: 'This trainer’s files can’t be run. Remove it and add it again.',
      MOD_FORMAT: 'This trainer’s files can’t be run. Remove it and add it again.',
      MOD_VARIANT: 'This download is for a different Steam edition.',
      CE_MISSING: 'Tweakloom can’t find Cheat Engine. Install it from its official site, or choose where it is.',
      CE_START_FAILED: 'Cheat Engine did not connect. Start again, and choose Yes when it asks to run the Tweakloom script.',
      CE_MOD_UNAVAILABLE: 'This trainer is no longer in your Trainers folder.',
      CE_TABLE_INVALID: 'This Cheat Engine table can’t be run. Remove it and add it again.',
      CE_RELAY_UNAVAILABLE: 'Tweakloom’s local helper is missing or damaged. Prepare the portable application again.',
    })[code] || runtimeMessage(failure);
    // A launch-only program: started beside the game, never tracked or undone.
    const launchAdded = async mod => {
      if (state.launching || typeof modsBridge?.launch !== 'function') return;
      state.launching = mod.id;
      state.modErrors.delete(mod.id);
      state.launched.delete(mod.id);
      draw();
      let reply = null;
      try { reply = await modsBridge.launch(titleId, mod.id); } catch { reply = null; }
      state.launching = null;
      if (reply?.ok === true) state.launched.set(mod.id, reply.method === 'shell' ? 'Opened through Windows' : 'Opened');
      else if (['LAUNCH_NOT_ACKNOWLEDGED', 'LAUNCH_CHANGED'].includes(reply?.code)) return openRunWarning(mod);
      else state.modErrors.set(mod.id, ({
        LAUNCH_UNAVAILABLE: 'This program is no longer in your Trainers folder, or it can’t be read.',
        LAUNCH_FAILED: 'Windows did not start this program.',
      })[reply?.code] || 'This program could not be prepared. Try again.');
      draw();
      focusKeyed('mod-start-' + mod.id);
    };
    const startAddedNow = async (mod, engine) => {
      if (engine === 'launch') return launchAdded(mod);
      if (!trainer || runtimeBusy) return;
      state.modErrors.delete(mod.id);
      runtimeBusy = 'start'; runtimeError = '';
      draw();
      let review = false;
      try { await invokeRuntime('start', { titleId, variantId: selection(titleId).variantId, engine, modId: mod.id }); }
      catch (failure) {
        const code = failureCode(failure);
        // Files changed or never accepted: show the warning again instead of an error.
        if (/^(?:OWN_|CE_)?MOD_(?:NOT_ACKNOWLEDGED|CHANGED)$/.test(code)) review = true;
        else {
          state.modErrors.set(mod.id, startMessage(code, failure));
          if (code === 'CE_MISSING') state.ceMissing = mod.id;
        }
      } finally { runtimeBusy = ''; panel?.draw(); }
      if (review) await openRunWarning(mod);
      else focusKeyed('mod-stop-' + mod.id) || focusKeyed('mod-start-' + mod.id);
    };
    const openRunWarning = async mod => {
      state.modWarn = { modId: mod.id, review: null, message: 'Checking its files…' };
      draw();
      let reply = null;
      try { reply = await modsBridge.review(titleId, mod.id); } catch { reply = null; }
      if (state.modWarn?.modId !== mod.id) return;
      state.modWarn = reply?.ok === true ? { ...state.modWarn, review: reply.review, message: '' }
        : { ...state.modWarn, message: modMessage(reply?.code) };
      draw();
      focusKeyed('mod-run-' + mod.id) || focusKeyed('mod-run-cancel-' + mod.id);
    };
    const acceptAndRun = async (mod, engine, review) => {
      if (!review || state.modsBusy) return;
      let reply = null;
      try { reply = await modsBridge.acknowledge(titleId, mod.id, review.sha256); } catch { reply = null; }
      if (reply?.ok !== true) {
        // The files changed while the warning was open: show what is there now.
        if (reply?.code === 'MOD_CHANGED') return openRunWarning(mod);
        state.modWarn = { ...state.modWarn, message: modMessage(reply?.code) };
        draw();
        return;
      }
      state.modWarn = null;
      await settledMods();
      const fresh = addedMods.get(titleId)?.mods.find(item => item.id === mod.id) || { ...mod, acknowledged: true };
      await startAdded(fresh, engine, { reviewed: true });
    };
    const dllPairKey = (variantId, left, right) => JSON.stringify([titleId, variantId, pairKey(left, right)]);
    const warnForDll = ({ id, name, hosting }, resume, startKey) => {
      const variantId = selection(titleId).variantId;
      if (!grouped() || runtime.titleId !== titleId || runtime.variantId !== variantId) return false;
      const others = runtime.mods.filter(item => item.engine === 'trainerlib' && item.modId !== id
        && modActive(item) && !dllPairs.has(dllPairKey(variantId, id, item.modId)));
      if (!others.length) return false;
      state.dllWarn = { id, name, hosting, variantId, others: others.map(item => item.modId), resume, startKey };
      draw();
      focusKeyed('dll-confirm-' + id);
      return true;
    };
    const startLibrary = async () => {
      const { variantId } = selection(titleId);
      if (!variantId) return;
      if (warnForDll({ id: 'store-trainer', name: 'The store’s trainer' }, startLibrary, 'trainer-start')) return;
      await runtimeAction('start', { titleId, variantId });
      focusKeyed('trainer-stop') || focusKeyed('trainer-start');
    };
    const startAdded = async (mod, engine, { reviewed = false } = {}) => {
      if (engine === 'trainerlib' && warnForDll({ id: addedLaneId(mod.id), name: mod.name, hosting: mod.hosting },
        () => startAdded(mod, engine, { reviewed }), 'mod-start-' + mod.id)) return;
      if (!reviewed && !mod.acknowledged) return openRunWarning(mod);
      await startAddedNow(mod, engine);
    };
    const dllWarningPanel = warn => {
      const box = make('div', 'mod-pack-warning');
      box.setAttribute('role', 'group');
      box.setAttribute('aria-label', 'Run two DLL trainers?');
      box.append(make('p', 'mod-pack-warning-lead', 'Tweakloom can’t check two DLL trainers against each other.'),
        make('p', '', warn.name + ' and ' + warn.others.map(modName).join(', ')
          + ' may change the same things or crash the game.'));
      if (warn.hosting === 'game') box.append(make('p', '', 'It runs inside the game. If another in-game DLL trainer '
        + 'already ran since the game started, restart the game first.'));
      const run = button('Run both', () => {
        state.dllWarn = null;
        draw();
        if (selection(titleId).variantId !== warn.variantId) return;
        for (const other of warn.others) dllPairs.add(dllPairKey(warn.variantId, warn.id, other));
        void warn.resume();
      }, 'button primary');
      run.dataset.focusKey = 'dll-confirm-' + warn.id;
      run.disabled = !!runtimeBusy || !!gameLaunch?.pending || !runtimeValid;
      const cancel = button('Cancel', () => {
        state.dllWarn = null;
        draw();
        focusKeyed(warn.startKey);
      }, 'button');
      cancel.dataset.focusKey = 'dll-cancel-' + warn.id;
      box.append(run, cancel);
      return box;
    };
    const warningPanel = (mod, engine, warn) => {
      const box = make('div', 'mod-pack-warning');
      box.setAttribute('role', 'group');
      box.setAttribute('aria-label', 'Run ' + mod.name + '?');
      const cancel = button('Cancel', () => { state.modWarn = null; draw(); focusKeyed('mod-start-' + mod.id); }, 'button');
      cancel.dataset.focusKey = 'mod-run-cancel-' + mod.id;
      const review = warn.review;
      box.append(make('p', 'mod-pack-warning-lead', mod.name + ' is third-party code nobody has reviewed.'),
        make('p', '', engine === 'launch'
          ? 'It runs on its own with your permissions on this PC. Tweakloom can’t see or undo what it does. '
            + 'Use it offline or in private sessions only.'
          : 'It runs with your permissions on this PC and changes the game’s memory. '
            + 'Use it offline or in private sessions only.'));
      if (review?.changed) box.append(make('p', '', 'Its files changed since you added it. Run it only if you made '
        + 'the change or trust it.'));
      for (const note of (review?.warnings || []).filter(code => code !== 'DLL_UNREVIEWED').map(modWarning).filter(Boolean))
        box.append(make('p', 'muted', note));
      if (warn.message) {
        const note = make('p', 'mod-pack-note', warn.message);
        note.setAttribute('role', 'status');
        box.append(note);
      }
      const run = button('Run', () => void acceptAndRun(mod, engine, review), 'button primary');
      run.dataset.focusKey = 'mod-run-' + mod.id;
      run.disabled = !review || !!runtimeBusy;
      box.append(run, cancel);
      return box;
    };
    const runControls = (mod, engine) => {
      const box = make('div', 'mod-pack-run');
      const id = addedLaneId(mod.id);
      const live = modRuntime(id);
      const status = make('span', 'mod-pack-live', liveLabel(live));
      status.setAttribute('role', 'status');
      if (modActive(live)) {
        const stop = button('Stop', () => void runtimeAction('stop', { modId: id }), 'button');
        stop.setAttribute('aria-label', 'Stop ' + mod.name);
        stop.dataset.focusKey = 'mod-stop-' + mod.id;
        stop.disabled = !!runtimeBusy || live.phase === 'stopping';
        box.append(stop, status);
      } else {
        const selected = selection(titleId);
        const start = button('Start', () => void startAdded(mod, engine), 'button primary');
        start.setAttribute('aria-label', 'Start ' + mod.name);
        start.dataset.focusKey = 'mod-start-' + mod.id;
        start.disabled = !trainer || !runtimeValid || !!runtimeBusy || !!gameLaunch?.pending || !selected.variantId
          || otherGameRunning() || ['damaged', 'problems'].includes(mod.status) || state.modWarn?.modId === mod.id
          || (mod.managed && mod.status === 'changed')
          || state.dllWarn?.id === id;
        start.title = !selected.variantId ? 'Tweakloom doesn’t know this game’s store yet.'
          : otherGameRunning() ? 'Trainers are running in another game. Stop them first.'
            : 'Run this trainer in the running game';
        box.append(start, status);
      }
      const problem = state.modErrors.get(mod.id)
        || (live?.phase === 'failed' && live.error ? startMessage(live.error.code, live.error) : '');
      if (problem) {
        const note = make('p', 'mod-pack-note mod-pack-problem', problem);
        note.setAttribute('role', 'alert');
        box.append(note);
        // A Lua trainer refused at start: where its problems are.
        const rows = live?.phase === 'failed' ? problemList(live.error?.detail?.problems) : null;
        if (rows) box.append(rows);
      }
      if (engine === 'ce' && !modActive(live))
        box.append(make('p', 'mod-pack-note', 'Cheat Engine will open and ask to run the Tweakloom script. Choose Yes. '
          + 'It may then ask about this table’s own script.'));
      // Cheat Engine was not found: the owner shows Tweakloom where it is, then it starts.
      if (engine === 'ce' && state.ceMissing === mod.id && typeof modsBridge?.chooseCheatEngine === 'function') {
        const choose = button('Choose Cheat Engine…', async () => {
          let reply = null;
          try { reply = await modsBridge.chooseCheatEngine(); } catch { reply = null; }
          if (reply?.ok === true) {
            state.ceMissing = null;
            state.modErrors.delete(mod.id);
            await startAdded(mod, engine);
            return;
          }
          if (reply?.code !== 'CANCELLED') state.modErrors.set(mod.id, reply?.code === 'CE_MISSING'
            ? 'That is not Cheat Engine’s main program. Choose cheatengine-x86_64.exe in its folder.'
            : 'Tweakloom could not save where Cheat Engine is. Try again.');
          draw();
          focusKeyed('mod-choose-ce-' + mod.id);
        }, 'button');
        choose.dataset.focusKey = 'mod-choose-ce-' + mod.id;
        choose.disabled = !!runtimeBusy;
        box.append(choose);
      }
      if (state.modWarn?.modId === mod.id) box.append(warningPanel(mod, engine, state.modWarn));
      if (state.dllWarn?.id === id) box.append(dllWarningPanel(state.dllWarn));
      return box;
    };
    const launchControls = mod => {
      const box = make('div', 'mod-pack-run');
      const open = button('Open', () => void startAdded(mod, 'launch'), 'button primary');
      open.setAttribute('aria-label', 'Open ' + mod.name);
      open.dataset.focusKey = 'mod-start-' + mod.id;
      open.title = 'Start this program beside the game';
      open.disabled = !!state.launching || mod.status === 'damaged' || state.modWarn?.modId === mod.id
        || typeof modsBridge?.launch !== 'function';
      const status = make('span', 'mod-pack-live', state.launching === mod.id ? 'Opening…' : state.launched.get(mod.id) || '');
      status.setAttribute('role', 'status');
      box.append(open, status);
      const problem = state.modErrors.get(mod.id);
      if (problem) {
        const note = make('p', 'mod-pack-note mod-pack-problem', problem);
        note.setAttribute('role', 'alert');
        box.append(note);
      }
      if (state.modWarn?.modId === mod.id) box.append(warningPanel(mod, 'launch', state.modWarn));
      return box;
    };
    // Another running trainer changes the same value. The person decides:
    // turn the other off (or stop its trainer), run both anyway, or cancel.
    const conflictBox = conflict => {
      const box = make('div', 'control-conflict');
      box.setAttribute('role', 'group');
      box.setAttribute('aria-label', 'Another trainer changes ' + conflict.name);
      const holderRow = conflict.holder.controlId
        ? selection(titleId).allRows.find(row => row[6]?.id === conflict.holder.controlId) : null;
      const holderControl = holderRow ? String(presentation(holderRow)[0]) : '';
      const holderMod = conflict.holder.modId ? modName(conflict.holder.modId) : 'another trainer';
      box.append(make('p', '', 'Also changed by ' + holderMod + (holderControl ? ' › ' + holderControl : '')
        + '. Both would write the same value in the game.'));
      const live = conflict.holder.controlId
        ? runtime?.controls?.find(control => control.id === conflict.holder.controlId) : null;
      const actions = make('div', 'control-conflict-actions');
      if (conflict.holder.modId) {
        const first = !conflict.stopOnly && live?.type === 'toggle'
          ? button('Turn that off and use this', () => void resolveConflict(conflict, 'off'), 'button primary')
          : button('Stop ' + holderMod + ' and use this', () => void resolveConflict(conflict, 'stop'), 'button primary');
        first.dataset.focusKey = 'conflict-first-' + conflict.controlId;
        actions.append(first);
      }
      const remember = make('input');
      remember.type = 'checkbox';
      remember.id = 'conflict-remember-' + conflict.controlId;
      const both = button('Run both anyway', () => {
        if (remember.checked) sharedPairs.add(conflict.pair);
        void resolveConflict(conflict, 'share');
      }, 'button');
      both.dataset.focusKey = 'conflict-both-' + conflict.controlId;
      both.title = 'Both trainers keep changing this value. Stopping either may leave it changed until the game restarts.';
      const cancel = button('Cancel', () => {
        state.conflict = null;
        draw();
        focusKeyed('runtime-' + conflict.controlId) || focusKeyed('draft-' + conflict.controlId);
      }, 'button');
      cancel.dataset.focusKey = 'conflict-cancel-' + conflict.controlId;
      actions.append(both, cancel);
      actions.querySelectorAll('button').forEach(node => { node.disabled = !!runtimeBusy || runtimePending.has(conflict.controlId); });
      const keep = make('label', 'control-conflict-remember');
      keep.htmlFor = remember.id;
      keep.append(remember, document.createTextNode(' Don’t ask again for these two'));
      box.append(actions, keep);
      return box;
    };
    const resolveConflict = async (conflict, choice) => {
      state.conflict = null;
      if (choice === 'off' || choice === 'stop') {
        const live = runtime?.controls?.find(control => control.id === conflict.holder.controlId);
        try {
          if (choice === 'stop') await invokeRuntime('stop', { modId: conflict.holder.modId });
          else await invokeRuntime('setValue', live?.held === true
            ? { controlId: conflict.holder.controlId, value: 0, hold: false } : { controlId: conflict.holder.controlId, value: 0 });
        } catch (failure) { runtimeError = runtimeMessage(failure); draw(); return; }
      }
      await conflict.retry(choice === 'share', choice === 'off');
    };
    const modsSection = selected => {
      const section = make('section', 'mod-packs');
      const heading = make('h3', 'mod-packs-heading', 'Trainers');
      heading.id = 'mod-packs-heading';
      section.setAttribute('aria-labelledby', heading.id);
      const head = make('div', 'mod-packs-head');
      const add = button('+ Add trainer', () => addMod(add), 'button');
      add.dataset.focusKey = 'mod-add';
      add.setAttribute('aria-haspopup', 'dialog');
      add.title = 'Add a Cheat Engine table, a trainer folder, a Lua trainer or a program. Nothing runs.';
      add.disabled = state.modsBusy;
      const folder = button('Open Trainers folder', () => void openModsFolder(), 'button ghost');
      folder.dataset.focusKey = 'mod-folder';
      folder.title = 'Copy trainers into this folder with Explorer, then set them up here.';
      folder.disabled = state.modsBusy;
      head.append(heading, add, folder);
      const counts = new Map();
      for (const row of selected.rows) {
        const key = row[6]?.modId ? 'added:' + row[6].modId : 'store';
        counts.set(key, (counts.get(key) || 0) + 1);
      }
      const list = make('ul', 'mod-pack-list');
      const platform = selected.variants.find(variant => variant[4] === selected.variantId)?.[0];
      if (counts.get('store'))
        list.append(libraryLive(modCard((platform ? storeName(platform) : 'Store') + ' trainer', 'DLL trainer', 'third-party',
          counts.get('store')), 'store-trainer'));
      const loaded = addedMods.get(titleId);
      for (const mod of loaded?.mods || []) list.append(addedCard(mod, counts.get('added:' + mod.id) || 0));
      for (const entry of loaded?.found || []) list.append(foundCard(entry));
      section.append(head);
      // Old Mods folder entries left where they were (the move into Trainers never overwrites).
      if (loaded?.migrationIssues?.length)
        section.append(make('p', 'mod-packs-migration', migrationNotice(loaded.migrationIssues)));
      if (list.childNodes.length) section.append(list);
      // Advisory: controls of different trainers that may change the same value. Never blocks anything.
      const overlaps = loaded?.overlaps || [];
      if (overlaps.length) {
        const box = make('div', 'mod-overlaps');
        const lead = make('p', 'mod-overlaps-heading', 'These might change the same value');
        lead.id = 'mod-overlaps-heading';
        const items = make('ul', 'mod-overlaps-list');
        items.setAttribute('aria-labelledby', lead.id);
        for (const row of overlaps.slice(0, 20))
          items.append(make('li', '', modName(addedLaneId(row.a.modId)) + ' › ' + row.a.name
            + ' and ' + modName(addedLaneId(row.b.modId)) + ' › '
            + row.b.name + (row.certainty === 'likely' ? ' probably' : '')
            + (row.kind === 'same' ? ' change the same value.' : ' change overlapping memory.')));
        box.append(lead, items);
        section.append(box);
      }
      const quiet = loaded?.status === 'loading' ? 'Looking for added trainers…'
        : loaded?.status === 'failed' ? modMessage(loaded.code) : !list.childNodes.length
          ? 'No trainers yet. Add one, or copy it into your Trainers folder.' : '';
      const status = make('p', 'mod-packs-status', state.modsNotice || quiet);
      status.setAttribute('role', state.modsAlert ? 'alert' : 'status');
      section.append(status);
      return section;
    };
    // Add a trainer: drop or choose a file or folder, see what it is, then add it.
    // The page never holds a path; "Add trainer" sends only the detection's token.
    const addMod = (trigger, dropped = null) => {
      if (typeof modsBridge?.pick !== 'function') return;
      const node = dialog('Add a trainer');
      node.classList.add('add-mod-dialog');
      const intro = make('p', 'muted', 'Add a Cheat Engine table (.CT), a trainer folder, a Tweakloom Lua project, '
        + 'a program or a shared .tweakloom-mod file to ' + title + '. Nothing runs when you add it.');
      const zone = make('div', 'add-mod-drop');
      const chooseFile = button('Choose file…', () => void check(() => modsBridge.pick(titleId, 'file')), 'button');
      const chooseFolder = button('Choose folder…', () => void check(() => modsBridge.pick(titleId, 'folder')), 'button');
      const choose = make('div', 'add-mod-choose');
      choose.append(chooseFile, chooseFolder);
      zone.append(make('p', 'add-mod-drop-text', 'Drop a file or folder here, or choose one.'), choose);
      const status = make('p', 'add-mod-status');
      status.setAttribute('role', 'status');
      const preview = make('div', 'add-mod-preview');
      const actions = make('div', 'control-dialog-actions');
      // Add trainer submits the reviewed preview's form; it shows only while there is one.
      const submit = button('Add trainer', null, 'button primary');
      submit.type = 'submit';
      submit.setAttribute('form', 'add-mod-form');
      const offerAdd = on => { if (on) actions.prepend(submit); else submit.remove(); };
      actions.append(button('Cancel', () => node.close()));
      node.append(intro, zone, status, preview, actions);
      let busy = false;
      let added = null;
      const setBusy = value => {
        busy = value;
        chooseFile.disabled = chooseFolder.disabled = submit.disabled = value;
        node.setAttribute('aria-busy', String(value));
      };
      const say = (text, alert = false) => {
        status.setAttribute('role', alert ? 'alert' : 'status');
        status.textContent = text;
      };
      const showPreview = (token, info) => {
        const form = make('form', 'add-mod-form');
        form.id = 'add-mod-form';
        form.noValidate = true;
        const meta = make('p', 'mod-pack-meta');
        meta.append(make('span', 'control-tag mod-pack-format', MOD_FORMATS[info.format] || 'Trainer'),
          make('span', 'control-tag control-origin', 'third-party · unreviewed'));
        if (info.format !== 'launch-only') meta.append(make('span', 'mod-pack-count', countText(info.controls.length)));
        form.append(meta);
        if (info.shared) form.append(make('p', 'add-mod-shared', 'From a shared trainer file. It stays third-party, whoever '
          + 'shared it.' + (info.basedOn ? ' Based on ' + info.basedOn + '.' : '')));
        const name = textField(form, 'add-mod-name', 'Name', info.name, 80, 'Shown on the game page. You can rename it later.');
        if (info.controls.length) {
          const names = make('ul', 'add-mod-controls');
          names.setAttribute('aria-label', 'Controls in this trainer');
          for (const control of info.controls.slice(0, 8)) names.append(make('li', '', control.name));
          if (info.controls.length > 8) names.append(make('li', 'muted', 'and ' + (info.controls.length - 8) + ' more'));
          form.append(names);
        }
        for (const text of [...info.warnings.map(modWarning).filter(Boolean),
          'Third-party trainers are unreviewed. Tweakloom keeps this one in your Trainers folder and does not run it.'])
          form.append(make('p', 'add-mod-warning', text));
        form.addEventListener('submit', async event => {
          event.preventDefault();
          if (busy) return;
          const value = name.value.trim();
          if (!value || value.length > 80) {
            name.setAttribute('aria-invalid', 'true');
            say(modMessage('MOD_DISPLAY_NAME_INVALID'), true);
            name.focus();
            return;
          }
          setBusy(true); say('Adding…');
          let reply = null;
          try { reply = await modsBridge.add(token, value); } catch { reply = null; }
          setBusy(false);
          if (!node.open) return;
          if (reply?.ok === true && reply.mod) { added = reply.mod; node.close(); return; }
          say(modMessage(reply?.code), true);
          if (reply?.code === 'MOD_CHANGED') { preview.replaceChildren(); offerAdd(false); chooseFile.focus(); }
          else name.focus();
        });
        preview.replaceChildren(form);
        offerAdd(true);
        name.focus();
        name.select();
      };
      const check = async request => {
        if (busy) return;
        setBusy(true); preview.replaceChildren(); offerAdd(false); say('Checking…');
        let reply = null;
        try { reply = await request(); } catch { reply = null; }
        setBusy(false);
        if (!node.open) return;
        if (reply?.ok === true && reply.preview && typeof reply.token === 'string') {
          say('Checked. Look it over, then choose Add trainer.');
          showPreview(reply.token, reply.preview);
        } else if (reply?.code === 'CANCELLED') { say(''); chooseFile.focus(); }
        else {
          say(modMessage(reply?.code), true);
          const rows = reply?.code === 'MOD_LUA_PROBLEMS' ? problemList(reply.problems) : null;
          if (rows) preview.replaceChildren(rows);
          chooseFile.focus();
        }
      };
      // Files dropped anywhere in the dialog are checked; nothing navigates away.
      node.addEventListener('dragover', event => {
        if (![...(event.dataTransfer?.types || [])].includes('Files')) return;
        event.preventDefault();
        event.dataTransfer.dropEffect = busy ? 'none' : 'copy';
        zone.classList.add('is-dragover');
      });
      node.addEventListener('dragleave', event => {
        if (!node.contains(event.relatedTarget)) zone.classList.remove('is-dragover');
      });
      node.addEventListener('drop', event => {
        if (![...(event.dataTransfer?.types || [])].includes('Files')) return;
        event.preventDefault();
        zone.classList.remove('is-dragover');
        const file = event.dataTransfer.files?.[0];
        if (file && !busy) void check(() => modsBridge.detectDropped(titleId, file));
      });
      node.addEventListener('close', () => {
        if (!added) {
          if (trigger?.isConnected) trigger.focus(); else focusKeyed('mod-add');
          return;
        }
        state.modsNotice = 'Added ' + added.name + '. ' + (MOD_ENGINES[added.format]
          ? 'Choose Start on its card to run it.' : 'It can’t run from Tweakloom yet; its controls are listed below.');
        state.modsAlert = false;
        const id = added.id;
        void settledMods().then(() => { draw(); focusKeyed('mod-menu-' + id) || focusKeyed('mod-add'); });
      }, { once: true });
      if (dropped) void check(() => modsBridge.detectDropped(titleId, dropped));
      else chooseFile.focus();
    };
    // A saved order (Arrange): its sections first, across every store of this
    // game, then every control it does not name, grouped as usual. Rows from
    // another store explain which trainer they need; IDs gone after a library
    // update stay listed (unless filtering) until the user removes them. Stale
    // own: IDs (from the retired owner project) are ignored.
    const drawSetup = (setup, selected, stores, matches, nativeControls) => {
      const byId = new Map(selected.allRows.filter(row => row[6]?.id).map(row => [row[6].id, row]));
      const filtering = state.favoritesOnly || !!state.q;
      const listed = selected.rows.filter(row => row[6]?.id).map(row => ({ id: row[6].id, category: presentation(row)[1],
        favorite: favorite(row), hidden: hidden(row) }));
      let count = 0;
      for (const section of ModList.order(listed, setup)) {
        const items = [];
        for (const id of section.ids) {
          const row = byId.get(id);
          if (!row) { if (!filtering && !id.startsWith('own:')) items.push({ id, row: null }); continue; }
          if (!state.showHidden && hidden(row)) continue;
          const shown = presentation(row);
          if (matches(shown)) items.push({ id, row: shown });
        }
        if (!items.length) continue;
        holder.append(make('p', 'eyebrow', section.label + ' (' + items.length + ')'));
        for (const item of items)
          holder.append(item.row ? rowView(item.row, selected.variantId, nativeControls, stores) : missingRow(item.id));
        count += items.length;
      }
      return count;
    };
    const draw = () => {
      const focused = document.activeElement;
      const active = root.contains(focused) || launchSlot.contains(focused) ? focused : null;
      const focusKey = active?.dataset?.focusKey
        || (focused === document.body ? state.restoreFocus : null);
      state.restoreFocus = focusKey;
      const cursor = active?.selectionStart;
      root.replaceChildren();
      const selected = selection(titleId);
      if (state.dllWarn && state.dllWarn.variantId !== selected.variantId) state.dllWarn = null;
      if (trainer && selected.variants.length) {
        const steam = selected.variants.find(variant => variant[4] === selected.variantId)?.[0] === 'steam';
        const request = gameLaunch?.titleId === titleId && gameLaunch.variantId === selected.variantId ? gameLaunch : null;
        launch.textContent = request?.pending ? 'Launching...' : 'Start game';
        launch.disabled = !steam || typeof trainer.startGame !== 'function' || !!gameLaunch?.pending
          || state.variantPending || !!runtimeBusy;
        launch.title = !steam ? 'Start game currently supports installed Steam games.' : 'Open this game in Steam.';
        launch.setAttribute('aria-busy', String(!!request?.pending));
        launchFeedback.setAttribute('role', request?.failed ? 'alert' : 'status');
        launchFeedback.textContent = request?.message || '';
        const host = launchHost || root;
        if (launchSlot.parentNode !== host) host.append(launchSlot);
      } else launchSlot.remove();
      const project = make('div', 'mod-project');
      project.append(make('h2', '', setupName()));
      const tools = make('div', 'controls-toolbar');
      if (selected.variants.length) {
        const label = make('label', 'control-source', 'Game store');
        const select = make('select'); select.dataset.focusKey = 'store';
        select.setAttribute('aria-label', 'Game store');
        select.disabled = state.variantPending || !!gameLaunch?.pending || !!runtimeBusy || (!!trainer && !runtimeValid);
        select.setAttribute('aria-busy', String(state.variantPending));
        for (const variant of selected.variants) {
          const same = selected.variants.filter(item => item[0] === variant[0]).length > 1;
          const option = make('option', '', storeName(variant[0]) + (same ? ' · ' + variant[4] : ''));
          option.value = variant[4]; select.append(option);
        }
        select.value = selected.variantId;
        select.addEventListener('change', async () => {
          const value = select.value;
          gameLaunch = null;
          state.variantPending = true;
          runtimeBusy = 'store'; runtimeError = '';
          let selectionAllowed = false;
          draw();
          try {
            if (trainer && activeRuntime()) {
              await invokeRuntime('stop');
              if (!runtimeValid || activeRuntime() || !['closed', 'idle'].includes(runtime.phase))
                throw new Error('Cleanup incomplete');
            }
            selectionAllowed = true;
            volatileVariants.set(titleId, value);
            if (ready) {
              try { await commit({ kind: 'variant', titleId, value }); }
              finally { volatileVariants.delete(titleId); }
            }
          } catch {
            runtimeError = selectionAllowed ? 'Game store could not be saved. The prior selection was kept.'
              : 'Game store was kept. Stop the active trainer successfully before changing store.';
          } finally {
            state.variantPending = false;
            runtimeBusy = ''; panel?.draw();
          }
        });
        label.append(select); tools.append(label);
      }
      // This game's default keys; "Use global default" follows Overlay options.
      if (selected.allRows.length) {
        const keysLabel = make('label', 'control-source control-keys', 'Keys');
        const gameScheme = own(prefs.gameKeySchemes, titleId) && KeyScheme.SCHEMES.includes(prefs.gameKeySchemes[titleId])
          ? prefs.gameKeySchemes[titleId] : '';
        const globalScheme = KeyScheme.SCHEMES.includes(prefs.keyScheme) ? prefs.keyScheme : 'trainer';
        const keys = make('select'); keys.dataset.focusKey = 'key-scheme';
        keys.setAttribute('aria-label', 'Default keys for this game');
        for (const [value, text] of [['', 'Global default (' + KEY_SCHEME_LABELS[globalScheme] + ')'],
          ...KeyScheme.SCHEMES.map(scheme => [scheme, KEY_SCHEME_LABELS[scheme]])]) {
          const option = make('option', '', text); option.value = value; keys.append(option);
        }
        keys.value = gameScheme;
        keys.disabled = !ready || !bridge || state.keysPending;
        keys.setAttribute('aria-busy', String(!!state.keysPending));
        keys.addEventListener('change', async () => {
          const value = keys.value || null;
          state.keysPending = true; draw();
          try { await commit({ kind: 'game-key-scheme', titleId, value }); }
          catch { /* commit reports the failure and keeps the saved choice */ }
          finally { state.keysPending = false; panel?.draw(); }
        });
        keysLabel.append(keys); tools.append(keysLabel);
      }
      const show = button('Show overlay', async () => {
        // A newer attempt replaces earlier overlay feedback, never preference errors.
        if (overlayFeedback) { error = ''; overlayFeedback = false; draw(); }
        try {
          const status = await bridge.showOverlay(overlayContext(titleId, title));
          const notes = [];
          if (status?.displayMissing === true)
            notes.push('Overlay opened on the primary display because the chosen display is not connected.');
          if (status?.fullscreenExclusive === true)
            notes.push('The game is in exclusive full screen, so the overlay cannot appear over it. Use borderless or '
              + 'windowed full screen in the game, or choose another display in Overlay options.');
          if (!status?.shortcutRegistered)
            notes.push(notes.length ? 'Its shortcut is unavailable; use Show overlay to reopen it.'
              : 'Overlay opened. Its shortcut is unavailable; use Show overlay to reopen it.');
          if (notes.length) { error = notes.join(' '); overlayFeedback = true; draw(); }
        } catch (failure) { error = overlayFailureMessage(failure); overlayFeedback = true; draw(); }
      });
      show.dataset.focusKey = 'overlay-show';
      const options = button('Overlay options', () => overlayOptions(titleId));
      show.title = 'Open floating controls for this game';
      show.disabled = options.disabled = !ready;
      // The two overlay buttons wrap together, never one by one.
      const overlayActions = make('div', 'overlay-actions');
      overlayActions.append(show, options);
      tools.append(overlayActions);
      const note = make('div', 'control-runtime-note');
      note.id = 'control-runtime-note';
      if (trainer) {
        note.classList.add('trainer-panel');
        const ownSession = runtime?.titleId === titleId && runtime?.variantId === selected.variantId;
        const labels = { idle: 'Trainer not running', closed: 'Trainer not running',
          starting: 'Connecting trainer…', ready: 'Trainer connected',
          stopping: 'Stopping trainer…', 'cleanup-required': 'Cleanup unconfirmed',
          failed: 'Trainer unavailable' };
        // Startup progress from the native controller; unknown steps keep the generic label.
        const steps = { preparing: 'Checking game and trainer…', launching: 'Starting trainer engine…',
          attaching: 'Attaching to game…' };
        const label = !runtimeValid ? '' : runtime.cleanup.required ? 'Cleanup unconfirmed' : activeRuntime() && !ownSession
          ? 'Trainer active for another game or store' : runtime.phase === 'ready' && !runtime.ready
          ? labels.starting : runtime.phase === 'starting' && Object.hasOwn(steps, runtime.step)
          ? steps[runtime.step] : labels[runtime.phase] || '';
        // The status dot: connected, working, needs attention, or nothing to show.
        note.dataset.phase = !label || label === labels.idle ? 'idle' : label === labels.ready ? 'ready'
          : ['Cleanup unconfirmed', labels.failed].includes(label) ? 'attention' : 'busy';
        const header = make('div', 'trainer-header');
        const phase = make('strong', 'trainer-phase', label); phase.setAttribute('role', 'status');
        const actions = make('div', 'trainer-actions');
        const start = button('Start trainer', () => void startLibrary(), 'button primary');
        start.dataset.focusKey = 'trainer-start';
        const otherGame = activeRuntime() && !ownSession;
        const busyMod = modId => grouped() ? modActive(modRuntime(modId)) || otherGame : activeRuntime();
        start.disabled = !!gameLaunch?.pending || !runtimeValid || !!runtimeBusy || busyMod('store-trainer')
          || !selected.variantId || state.dllWarn?.id === 'store-trainer';
        actions.append(start);
        if (grouped() && ownSession) {
          // The store's trainer stops here; added trainers stop on their cards.
          if (modActive(modRuntime('store-trainer'))) {
            const stop = button('Stop trainer', () => void runtimeAction('stop', { modId: 'store-trainer' }));
            stop.dataset.focusKey = 'trainer-stop'; stop.disabled = !!runtimeBusy;
            actions.append(stop);
          }
        } else if (activeRuntime()) {
          const stop = button('Stop trainer', () => void runtimeAction('stop'));
          stop.dataset.focusKey = 'trainer-stop'; stop.disabled = !!runtimeBusy;
          actions.append(stop);
        }
        header.append(phase, actions);
        note.append(header);
        if (state.dllWarn?.id === 'store-trainer') note.append(dllWarningPanel(state.dllWarn));
        if (activeRuntime() && !ownSession) note.append(make('p', '', 'Stop the other trainer to switch games.'));
        if (selected.variantId) {
          const compatibility = make('p', 'compatibility-note', 'Compatibility unverified');
          compatibility.title = 'Nobody has confirmed this trainer with your installed game version yet.';
          note.append(compatibility);
          const platform = selected.variants.find(variant => variant[4] === selected.variantId)?.[0];
          if (platform && platform !== 'steam') note.append(make('p', 'trainer-hint store-support-note',
            'Start trainer currently supports Steam installations only. ' + storeName(platform) + ' trainers are listed for reference.'));
        }
        const unknown = runtimeValid && ownSession && runtime.ready && runtime.controls.some(control =>
          control?.type === 'toggle' && control.status !== 'unresolved'
          && !(['engine-reported', 'memory-read'].includes(control.provenance) && [0, 1].includes(control.value)));
        if (unknown) note.append(make('p', 'trainer-hint',
          'Outcome unknown means the trainer has not confirmed a setting yet. Choose it to set it.'));
        const feedback = make('p', 'trainer-feedback', runtimeError || (runtime?.error ? runtimeMessage(runtime.error) : ''));
        feedback.setAttribute('role', 'alert'); note.append(feedback);
        // A code-first Lua trainer: where its problems are.
        const ownProblems = !runtimeError && runtime?.error?.code === 'OWN_LUA_PROBLEMS'
          ? problemList(runtime.error.detail?.problems) : null;
        if (ownProblems) note.append(ownProblems);
      } else {
        note.append(make('strong', '', 'Game controls are unavailable in this build.'));
      }
      const status = make('p', 'controls-status', error || layoutsError || (state.variantPending ? 'Saving store…'
        : !bridge ? 'Open Tweakloom.exe to customize trainers.' : !ready ? 'Loading settings…' : ''));
      status.setAttribute('role', error || layoutsError ? 'alert' : 'status');
      const filters = make('div', 'toolbar controls-filters');
      const searchLabel = make('label', 'field', 'Find a control');
      const search = make('input'); search.type = 'search'; search.placeholder = 'Search controls';
      search.id = 'mod-search';
      search.value = state.q; search.dataset.focusKey = 'search';
      search.addEventListener('input', () => { state.q = search.value.trim().toLowerCase(); drawRows(); });
      searchLabel.append(search);
      const favoriteLabel = make('label', 'favorite-filter'); const check = make('input');
      check.type = 'checkbox'; check.checked = state.favoritesOnly; check.dataset.focusKey = 'favorite-filter';
      check.addEventListener('change', () => { state.favoritesOnly = check.checked; drawRows(); });
      favoriteLabel.append(check, document.createTextNode('Favorite controls only'));
      result = make('p', 'result-count');
      // Arrange: reorder, make sections, hide or show, and name the setup, in place.
      const arrange = button('Arrange', () => {
        state.arrange = !state.arrange;
        state.arrangeRename = null;
        state.arrangeNotice = '';
        state.arrangeAlert = false;
        draw();
        focusKeyed(state.arrange ? 'arrange-done' : 'arrange-toggle');
      }, 'button arrange-toggle');
      arrange.setAttribute('aria-pressed', String(!!state.arrange));
      arrange.dataset.focusKey = 'arrange-toggle';
      arrange.title = 'Reorder controls, make sections, hide or show them, and name your setup';
      arrange.disabled = !bridge;
      if (state.arrange) {
        search.disabled = true;
        check.disabled = true;
      }
      filters.append(searchLabel);
      filters.append(favoriteLabel, arrange);
      const hiddenCount = selected.rows.filter(hidden).length;
      if (!hiddenCount) state.showHidden = false;
      if (hiddenCount) {
        const toggle = button('Show hidden (' + hiddenCount + ')', () => {
          state.showHidden = !state.showHidden;
          draw();
        }, 'button ghost hidden-toggle');
        toggle.setAttribute('aria-pressed', String(state.showHidden));
        toggle.dataset.focusKey = 'hidden-toggle';
        filters.append(toggle);
      }
      filters.append(result);
      holder = make('div', 'panel mod-panel');
      root.append(project);
      if (selected.allRows.length) {
        root.append(note, tools);
      }
      // The game's trainers sit below the trainer panel, so Start trainer stays in view.
      if (typeof modsBridge?.list === 'function') root.append(modsSection(selected));
      root.append(status, filters, ...(state.arrange ? arrangeTools() : []), holder);
      drawRows(selected);
      if (focusKey) {
        const byFocusKey = new Map([...root.querySelectorAll('[data-focus-key]'), ...launchSlot.querySelectorAll('[data-focus-key]')]
          .map(node => [node.dataset.focusKey, node]));
        let target = byFocusKey.get(focusKey);
        if (!target || target.disabled) {
          if (focusKey === 'trainer-start') target = byFocusKey.get('trainer-stop');
          if (focusKey === 'trainer-stop') target = byFocusKey.get('trainer-start');
          if (focusKey.startsWith('runtime-')) target = byFocusKey.get('draft-' + focusKey.slice(8));
        }
        if (target && !target.disabled) {
          target.focus();
          state.restoreFocus = null;
          if (typeof cursor === 'number' && target.type === 'search') target.setSelectionRange(cursor, cursor);
        }
      }
    };
    // A file or folder dropped anywhere on the game page opens Add a trainer with it.
    if (typeof modsBridge?.detectDropped === 'function') {
      const carriesFiles = event => [...(event.dataTransfer?.types || [])].includes('Files');
      root.addEventListener('dragover', event => {
        if (!carriesFiles(event)) return;
        event.preventDefault();
        event.dataTransfer.dropEffect = 'copy';
      });
      root.addEventListener('drop', event => {
        if (!carriesFiles(event)) return;
        event.preventDefault();
        const file = event.dataTransfer.files?.[0];
        if (file && !document.querySelector('dialog.add-mod-dialog')) addMod(null, file);
      });
    }
    panel = { draw, removeLaunch: () => launchSlot.remove() };
    draw();
    return root;
  };
  return Object.freeze({ mount, selection,
    controlCount: titleId => own(data.mods, titleId) ? selection(titleId).rows.filter(row => !hidden(row)).length
      : data.titles.find(row => row[0] === titleId)?.[6] || 0,
    unmount: () => {
      if (typeof modsBridge?.unwatch === 'function') Promise.resolve(modsBridge.unwatch()).catch(() => {});
      panel?.removeLaunch();
      panel = null;
      mounted = null;
      document.querySelectorAll('dialog.control-dialog').forEach(node => node.close());
    },
  });
} });
})();
