'use strict';

// Trusted main process only. Keys are sent solely to the source-owned helper;
// helper records select an ID, while the current controller owns its value.
const fs = require('node:fs/promises');
const path = require('node:path');
const { createHash } = require('node:crypto');
const { spawn: nativeSpawn } = require('node:child_process');
const { TextDecoder } = require('node:util');
const { schemeShortcuts } = require('./key-scheme.cjs');

const INVALID = Symbol('invalid'), UNBOUND = Symbol('unbound'), CANCELLED = Symbol('cancelled');
const OUTPUT_CAP = 2097152, LINE_CAP = 224, START_MS = 5000, CLOSE_MS = 6000, KILL_MS = 2000;
const NOOP = () => {};
const MODIFIERS = new Map([['control', 1], ['ctrl', 1], ['alt', 2], ['option', 2], ['shift', 4],
  ['meta', 8], ['super', 8], ['command', 8], ['cmd', 8]]);
const VK_MODIFIERS = new Map([[16, 4], [17, 1], [18, 2], [91, 8], [92, 8]]);
const KEYS = new Map([['backspace', 8], ['tab', 9], ['enter', 13], ['return', 13],
  ['esc', 27], ['escape', 27], ['space', 32], ['pageup', 33], ['pagedown', 34], ['end', 35],
  ['home', 36], ['left', 37], ['up', 38], ['right', 39], ['down', 40], ['insert', 45], ['delete', 46]]);
const NAVIGATION = new Set(KEYS.values());
function record(value) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
  try { return [Object.prototype, null].includes(Object.getPrototypeOf(value)); } catch { return false; }
}
function own(value, key) {
  if (!record(value) && !Array.isArray(value)) return INVALID;
  try { const d = Object.getOwnPropertyDescriptor(value, key); return !d ? undefined : Object.hasOwn(d, 'value') ? d.value : INVALID; }
  catch { return INVALID; }
}
function array(value, maximum) {
  if (!Array.isArray(value)) return null;
  const length = own(value, 'length');
  if (!Number.isSafeInteger(length) || length < 0 || length > maximum) return null;
  const result = [];
  for (let i = 0; i < length; i++) { const item = own(value, String(i)); if (item === INVALID) return null; result.push(item); }
  return result;
}
const id = value => typeof value === 'string' && value.length <= 160 && /^[A-Za-z0-9:_-]+$/.test(value)
  && !['__proto__', 'constructor', 'prototype'].includes(value);
const pid = value => Number.isSafeInteger(value) && value > 0 && value <= 0xffffffff;
function birth(value) {
  return typeof value === 'string' && /^[1-9][0-9]{0,19}$/.test(value) && BigInt(value) <= 18446744073709551615n;
}
function primary(vk) {
  return Number.isInteger(vk) && ((vk >= 48 && vk <= 57) || (vk >= 65 && vk <= 90)
    || (vk >= 96 && vk <= 105) || (vk >= 112 && vk <= 135) || NAVIGATION.has(vk));
}
function safe(mask, vk) {
  return primary(vk) && mask >= 0 && mask <= 15 && (!(mask & 8) || (vk >= 124 && vk <= 135))
    && (!(mask & 2) || ![9, 27, 32, 115].includes(vk)) && (!(mask & 1) || vk !== 27)
    && ((mask & 3) !== 3 || vk !== 46);
}
function chord(tokens, numeric) {
  if (!tokens || tokens.length < 1 || tokens.length > 8) return null;
  let mask = 0, vk = null;
  for (const token of tokens) {
    let modifier, key;
    if (numeric) { modifier = VK_MODIFIERS.get(token); key = token; }
    else {
      if (typeof token !== 'string' || !token || token.trim() !== token) return null;
      const lower = token.toLowerCase(); modifier = MODIFIERS.get(lower);
      if (/^[a-z0-9]$/.test(lower)) key = lower.toUpperCase().charCodeAt(0);
      else if (/^f(?:[1-9]|1[0-9]|2[0-4])$/.test(lower)) key = 111 + Number(lower.slice(1));
      else if (/^num(?:pad)?[0-9]$/.test(lower)) key = 96 + Number(lower.at(-1));
      else key = KEYS.get(lower);
    }
    if (modifier) { if (mask & modifier) return null; mask |= modifier; }
    else { if (vk !== null || !primary(key)) return null; vk = key; }
  }
  return safe(mask, vk) ? { mask, vk } : null;
}
function shortcut(value) { return typeof value === 'string' && value.length > 0 && value.length <= 128 ? chord(value.split('+'), false) : null; }
const combo = binding => `${binding.mask}:${binding.vk}`;
function context(input, epoch, floor) {
  const p = own(input, 'plan'), t = own(input, 'target');
  const titleId = own(p, 'titleId'), variantId = own(p, 'variantId'), processId = own(t, 'processId'), creationTime = own(t, 'creationTime');
  const controls = array(own(p, 'controls'), 4096);
  // Several mods may run together (trainer-group.cjs merges their plans): this
  // store's trainer keys controls by ref: IDs and added trainers by mod: IDs.
  const keyed = /^mod:[A-Za-z0-9_-]{1,80}:[0-9a-f]{24}$/;
  if (own(p, 'ok') !== true || typeof titleId !== 'string' || titleId.length > 128 || !/^[a-z0-9]+(?:-[a-z0-9]+)*$/.test(titleId)
      || typeof variantId !== 'string' || !/^[1-9][0-9]{0,19}$/.test(variantId) || !pid(processId) || !birth(creationTime) || !controls) return null;
  const selected = new Map();
  for (const c of controls) {
    const controlId = own(c, 'id'), type = own(c, 'type'), raw = own(c, 'hotkeys');
    // Name and category only order key-scheme defaults; absent reads as empty.
    const name = own(c, 'name'), category = own(c, 'category');
    const belongs = typeof controlId === 'string' && (keyed.test(controlId) || controlId.startsWith(`ref:${variantId}:`));
    if (!id(controlId) || !belongs || typeof type !== 'string' || selected.has(controlId)
        || ![name, category].every(value => value === undefined || (typeof value === 'string' && value.length <= 512))) return null;
    const groups = raw === undefined ? [] : array(raw, 16);
    if (!groups) return null;
    const defaults = [];
    for (const group of groups) {
      const keys = array(group, 8);
      if (!keys || keys.length < 1 || keys.some(k => !Number.isInteger(k) || k < 0 || k > 255)) return null;
      const parsed = chord(keys, true); if (parsed) defaults.push(parsed);
    }
    selected.set(controlId, { id: controlId, type, defaults, name: name ?? '', category: category ?? '' });
  }
  return { epoch, floor, titleId, variantId, processId, creationTime, controls: selected,
    generation: UNBOUND, used: false, terminal: false };
}
function generation(snapshot) {
  const value = own(snapshot, 'generation');
  return value === undefined || (Number.isSafeInteger(value) && value >= 0)
    || (typeof value === 'string' && id(value)) ? value : INVALID;
}
function ready(snapshot, selected) {
  if (!selected || selected.terminal || own(snapshot, 'phase') !== 'ready' || own(snapshot, 'ready') !== true
      || own(snapshot, 'titleId') !== selected.titleId || own(snapshot, 'variantId') !== selected.variantId
      || !Number.isSafeInteger(own(snapshot, 'revision')) || own(snapshot, 'revision') <= selected.floor
      || own(own(snapshot, 'cleanup'), 'required') === true || generation(snapshot) === INVALID) return null;
  const controls = array(own(snapshot, 'controls'), 4096); if (!controls) return null;
  const result = new Map();
  for (const row of controls) { const key = own(row, 'id'); if (!id(key) || result.has(key)) return null; result.set(key, row); }
  return result;
}
function bindings(selected, state, preferences) {
  if (preferences === undefined || preferences === null) preferences = {};
  if (!record(preferences)) return null;
  let overrides = own(preferences, 'shortcuts'); if (overrides === undefined) overrides = {};
  if (!record(overrides)) return null;
  const overlay = own(preferences, 'overlay');
  let reserved = overlay === undefined ? 'Control+Shift+O' : own(overlay, 'shortcut');
  if (reserved === undefined) reserved = 'Control+Shift+O';
  if (typeof reserved !== 'string' || (reserved && !shortcut(reserved))) return null;
  const reservation = reserved ? combo(shortcut(reserved)) : null;
  // Controls without a saved key take the game's key scheme (function keys by
  // default) from the full plan order; "trainer" keeps the trainer's own keys.
  const scheme = schemeShortcuts(preferences, selected.titleId, [...selected.controls.values()]).keys;
  const candidates = [], owners = new Map();
  for (const c of selected.controls.values()) {
    const row = state.get(c.id);
    if (!['toggle', 'button'].includes(c.type) || !row || own(row, 'type') !== c.type) continue;
    const saved = own(overrides, c.id);
    const choices = saved !== undefined && saved !== null ? saved === '' ? [] : [shortcut(saved)].filter(Boolean)
      // The scheme covers every ref: control ('' once exhausted); a control it
      // does not cover keeps its own defaults, as the overlay and library show.
      : scheme?.has(c.id) ? [shortcut(scheme.get(c.id))].filter(Boolean) : c.defaults;
    const seen = new Set();
    for (const choice of choices) {
      const key = combo(choice); if (seen.has(key) || key === reservation) continue;
      seen.add(key); candidates.push({ id: c.id, ...choice });
      if (!owners.has(key)) owners.set(key, new Set()); owners.get(key).add(c.id);
    }
  }
  const result = candidates.filter(c => owners.get(combo(c)).size === 1)
    .sort((a, b) => a.id < b.id ? -1 : a.id > b.id ? 1 : a.mask - b.mask || a.vk - b.vk);
  return result.length <= 128 ? result : null;
}

async function plain(file, directory = false) {
  const absolute = path.resolve(file), root = path.parse(absolute).root;
  const parts = absolute.slice(root.length).split(path.sep).filter(Boolean);
  for (let index = 0; index <= parts.length; index++) {
    const current = path.join(root, ...parts.slice(0, index)), info = await fs.lstat(current, { bigint: true });
    if (info.isSymbolicLink() || (index < parts.length && !info.isDirectory())
        || (index === parts.length && !(directory ? info.isDirectory() : info.isFile() && info.nlink === 1n))) throw Error('unsafe');
  }
  if (path.relative(absolute, await fs.realpath(absolute)) !== '') throw Error('unsafe');
}
async function bytes(file, maximum) {
  await plain(file); const handle = await fs.open(file, 'r');
  try {
    const before = await handle.stat({ bigint: true });
    if (!before.isFile() || before.nlink !== 1n || before.size < 1n || before.size > BigInt(maximum)) throw Error('invalid');
    const value = await handle.readFile(), after = await handle.stat({ bigint: true });
    if (before.dev !== after.dev || before.ino !== after.ino || before.size !== BigInt(value.length)
        || before.mtimeNs !== after.mtimeNs || after.nlink !== 1n) throw Error('changed');
    return value;
  } finally { await handle.close(); }
}
async function helper(root) {
  const directory = path.join(root, 'app/native/input'), file = path.join(directory, 'trainer-input-x64.exe');
  const receipt = JSON.parse((await bytes(path.join(directory, 'receipt.json'), 16384)).toString('utf8').replace(/^\uFEFF/, ''));
  if (receipt.schema !== 1 || receipt.architecture !== 'x64' || receipt.filename !== 'trainer-input-x64.exe'
      || !/^[a-f0-9]{64}$/.test(receipt.sha256 || '') || receipt.source_owned !== true
      || receipt.protocol !== 'tweakloom-foreground-shortcuts-v1' || receipt.output_cap_bytes !== OUTPUT_CAP
      || receipt.foreground_only !== true || receipt.process_birth_pinned !== true || receipt.injected_events_accepted !== false) throw Error('receipt');
  const binary = await bytes(file, 8 * 1024 * 1024);
  if (createHash('sha256').update(binary).digest('hex') !== receipt.sha256 || binary.length < 64 || binary.toString('ascii', 0, 2) !== 'MZ') throw Error('binary');
  const pe = binary.readUInt32LE(60);
  if (pe < 64 || pe > binary.length - 26 || binary.readUInt32LE(pe) !== 0x4550 || binary.readUInt16LE(pe + 4) !== 0x8664
      || (binary.readUInt16LE(pe + 22) & 0x2000) || !(binary.readUInt16LE(pe + 22) & 2) || binary.readUInt16LE(pe + 24) !== 0x20b) throw Error('binary');
  await plain(file); await plain(path.join(directory, 'receipt.json'));
  return file;
}
function wait(promise, milliseconds) {
  return new Promise(resolve => {
    const timer = setTimeout(() => resolve(false), milliseconds);
    promise.then(() => { clearTimeout(timer); resolve(true); }, () => { clearTimeout(timer); resolve(false); });
  });
}

function createTrainerShortcuts({ root, getState, onTrigger, onTargetExit, spawn = nativeSpawn } = {}) {
  if (typeof root !== 'string' || !root || typeof getState !== 'function' || typeof onTrigger !== 'function' || typeof spawn !== 'function')
    throw new TypeError('Trusted shortcut-manager dependencies are required');
  if (onTargetExit !== undefined && typeof onTargetExit !== 'function') throw new TypeError('Target-exit observer must be a function');
  root = path.resolve(root);
  if (process.platform === 'win32' && !/^[A-Za-z]:\\/.test(root)) throw new TypeError('An ordinary local application root is required');
  let selected = null, epoch = 0, wanted = null, current = null, version = 0, processed = -1, running = null;
  let closed = false, closing, blocked = null, lastRevision = -1, reason = 'no-context', uncertain = false;
  let admission = null;
  const latest = () => { try { return getState(); } catch { return null; } };
  function usable(child, state = latest()) {
    return !closed && current === child && !child.closing && !child.exited && selected?.epoch === child.epoch
      && wanted?.signature === child.signature && ready(state, selected)
      && generation(state) === selected.generation;
  }
  function status() {
    if (uncertain && (!current || !current.exited)) return Object.freeze({ available: false, reason: 'cleanup-unconfirmed' });
    if (closed) return Object.freeze({ available: false, reason: 'closed' });
    if (current?.ready && usable(current)) return current.ids.size ? Object.freeze({ available: true })
      : Object.freeze({ available: false, reason: wanted?.emptyReason || 'no-shortcuts' });
    return Object.freeze({ available: false, reason: reason || 'trainer-not-ready' });
  }
  function retire(child) {
    if (child.exited) return Promise.resolve(true);
    if (child.retiring) return child.retiring;
    child.closing = true; child.ready = false; clearTimeout(child.startTimer);
    try { child.process.stdin.end(); } catch { /* Kill fallback still owns exact child. */ }
    child.retiring = (async () => {
      if (!child.exited && !await wait(child.finished, CLOSE_MS)) {
        try { child.process.kill(); } catch { /* Retirement still needs observed exit. */ }
        if (!child.exited) await wait(child.finished, KILL_MS);
      }
      if (!child.exited) uncertain = true;
      return child.exited;
    })();
    return child.retiring;
  }
  function failed(child, failure = 'helper-failed') {
    if (child.closing || child.exited) return;
    if (current === child) { blocked = child.signature; reason = failure; }
    void retire(child); version++; void queue();
  }
  function launch(executable, next) {
    const args = ['--target', String(next.processId), '--created', next.creationTime];
    for (const binding of next.bindings) args.push('--bind', binding.id, String(binding.mask), String(binding.vk));
    let child;
    try { child = spawn(executable, args, { cwd: root, windowsHide: true, shell: false,
      stdio: ['pipe', 'pipe', 'pipe'], env: { SystemRoot: process.env.SystemRoot || 'C:\\Windows', PATH: '' } }); }
    catch { blocked = next.signature; reason = 'helper-unavailable'; return; }
    if (!child || typeof child.kill !== 'function' || typeof child.stdin?.end !== 'function'
        || ![child, child.stdin, child.stdout, child.stderr].every(stream => typeof stream?.on === 'function' && typeof stream.removeListener === 'function')) {
      try { child?.stdin?.end(); child?.kill?.(); } catch {}
      uncertain = true; reason = 'cleanup-unconfirmed'; return;
    }
    let finish;
    const childState = { process: child, epoch: next.epoch, generation: next.generation, signature: next.signature, ready: false, closing: false,
      exited: false, spawned: pid(child.pid), inFlight: new Set(), ids: new Set(next.bindings.map(b => b.id)),
      finished: new Promise(resolve => { finish = resolve; }), pending: Buffer.alloc(0), output: 0 };
    current = childState; reason = 'helper-starting';
    childState.startTimer = setTimeout(() => failed(childState), START_MS);
    const listeners = [];
    const listen = (emitter, event, handler) => { emitter.on(event, handler); listeners.push([emitter, event, handler]); };
    const exited = (code, signal) => {
      if (childState.exited) return;
      const state = latest();
      const targetExit = code === 4 && signal == null && !closed && !childState.closing && childState.spawned
        && current === childState && selected?.epoch === childState.epoch && wanted?.signature === childState.signature
        && Number.isSafeInteger(childState.generation) && childState.generation >= 0
        && generation(state) === childState.generation && own(state, 'titleId') === selected.titleId
        && own(state, 'variantId') === selected.variantId;
      childState.exited = true; childState.ready = false; clearTimeout(childState.startTimer); childState.inFlight.clear();
      for (const [emitter, event, handler] of listeners) emitter.removeListener(event, handler);
      for (const stream of [child, child.stdin, child.stdout, child.stderr]) {
        stream.on?.('error', NOOP); if (stream !== child) stream.destroy?.();
      }
      if (current === childState) {
        if (!childState.closing) { blocked = childState.signature; reason = 'helper-exited'; }
        uncertain = false;
      }
      finish(); version++; void queue();
      if (targetExit && onTargetExit) {
        try { Promise.resolve(onTargetExit({ generation: childState.generation })).catch(NOOP); } catch { /* Observer only. */ }
      }
    };
    const output = chunk => {
      if (childState.exited) return false;
      childState.spawned = true;
      if (!Buffer.isBuffer(chunk)) { failed(childState, 'helper-output'); return false; }
      childState.output += chunk.length;
      if (childState.output > OUTPUT_CAP) { failed(childState, 'helper-output'); return false; }
      return true;
    };
    const dispatch = packet => {
      if (!record(packet)) return failed(childState, 'helper-output');
      const keys = Object.keys(packet).sort().join(',');
      if (keys === 'pid,status' && packet.status === 'ready' && packet.pid === next.processId && !childState.ready) {
        if (!usable(childState)) return failed(childState);
        childState.ready = true; clearTimeout(childState.startTimer); reason = null; return;
      }
      if (keys !== 'controlId,kind' || packet.kind !== 'shortcut' || !childState.ready || !childState.ids.has(packet.controlId))
        return failed(childState, 'helper-output');
      const state = latest();
      if (!usable(childState, state)) return failed(childState);
      const rows = ready(state, selected), control = rows?.get(packet.controlId), meta = selected.controls.get(packet.controlId);
      if (!control || !meta || own(control, 'type') !== meta.type || own(control, 'status') === 'pending'
          || own(control, 'pending') === true || childState.inFlight.has(packet.controlId)) return;
      // An own control's value is read back from memory ('changed': the game set it).
      const confirmed = own(control, 'value') === 1 && ['engine-reported', 'memory-read'].includes(own(control, 'provenance'))
        && ['accepted', 'observed', 'rejected', 'changed'].includes(own(control, 'status'));
      const value = meta.type === 'button' ? 1 : confirmed ? 0 : 1;
      childState.inFlight.add(packet.controlId);
      let action;
      try { action = onTrigger({ controlId: packet.controlId, value }); } catch { /* Observer owns controller errors. */ }
      Promise.resolve(action).catch(NOOP).then(() => childState.inFlight.delete(packet.controlId));
    };
    listen(child.stdout, 'data', chunk => {
      if (!output(chunk) || childState.closing) return;
      let offset = 0;
      while (offset < chunk.length && !childState.closing) {
        const newline = chunk.indexOf(10, offset), end = newline < 0 ? chunk.length : newline;
        if (childState.pending.length + end - offset > LINE_CAP) return failed(childState, 'helper-output');
        childState.pending = Buffer.concat([childState.pending, chunk.subarray(offset, end)]);
        if (newline < 0) return;
        let line = childState.pending; childState.pending = Buffer.alloc(0); offset = newline + 1;
        if (line.at(-1) === 13) line = line.subarray(0, -1);
        try {
          const text = new TextDecoder('utf-8', { fatal: true }).decode(line), packet = JSON.parse(text);
          // Native records contain only ASCII IDs, fixed words and decimal PID.
          // Reserialization also rejects duplicate keys hidden by JSON.parse.
          if (JSON.stringify(packet) !== text.replace(/[ \t\r\n]/g, '')) return failed(childState, 'helper-output');
          dispatch(packet);
        }
        catch { failed(childState, 'helper-output'); }
      }
    });
    listen(child.stderr, 'data', chunk => { if (output(chunk)) failed(childState, 'helper-output'); });
    for (const stream of [child.stdout, child.stderr, child.stdin]) listen(stream, 'error', () => failed(childState, 'helper-output'));
    listen(child.stdout, 'end', () => { if (!childState.exited && !childState.closing) failed(childState, 'helper-output'); });
    listen(child, 'spawn', () => { childState.spawned = true; });
    listen(child, 'exit', exited);
    listen(child, 'close', () => { if (!childState.spawned && !pid(child.pid)) exited(); });
    listen(child, 'error', () => { if (!childState.spawned && !pid(child.pid)) { blocked = next.signature; reason = 'helper-unavailable'; exited(); }
      else failed(childState); });
    if (closed || wanted?.signature !== next.signature || selected?.epoch !== next.epoch) void retire(childState);
  }
  async function reconcile() {
    if (current && (closed || current.closing || !wanted || current.signature !== wanted.signature)) {
      if (!await retire(current)) { reason = 'cleanup-unconfirmed'; return; }
      current = null;
    }
    if (blocked && blocked === wanted?.signature) { reason = 'helper-failed'; return; }
    if (closed || !wanted || uncertain || current) return;
    const next = wanted;
    let executable;
    let rejectAdmission;
    const cancellation = new Promise((resolve, reject) => { rejectAdmission = reject; });
    const access = { cancel: () => rejectAdmission(CANCELLED) };
    admission = access;
    const timer = setTimeout(() => rejectAdmission(Error('admission-timeout')), START_MS);
    try { executable = await Promise.race([helper(root), cancellation]); }
    catch (error) { if (error !== CANCELLED && wanted?.signature === next.signature) { blocked = next.signature; reason = 'helper-unavailable'; } return; }
    finally { clearTimeout(timer); if (admission === access) admission = null; }
    const state = latest();
    if (closed || wanted?.signature !== next.signature || selected?.epoch !== next.epoch
        || !ready(state, selected) || generation(state) !== selected.generation) return;
    launch(executable, next);
  }
  function queue() {
    if (!running) {
      running = (async () => {
        do { const captured = version; await reconcile(); processed = captured; } while (processed !== version);
      })().catch(() => { wanted = null; reason = 'helper-unavailable'; if (current) void retire(current); })
        .finally(() => { running = null; if (processed !== version) void queue(); });
    }
    return running.then(status);
  }
  function setContext(input) {
    if (closed) return Promise.resolve(status());
    const observedState = latest(), observed = own(observedState, 'revision');
    const floor = Number.isSafeInteger(observed) && observed >= 0 ? observed : 0;
    selected = context(input, ++epoch, floor); wanted = null; blocked = null; version++;
    admission?.cancel();
    const preparedGeneration = generation(observedState);
    if (selected && preparedGeneration !== undefined && preparedGeneration !== INVALID) selected.generation = preparedGeneration;
    lastRevision = floor; reason = selected ? 'trainer-not-ready' : 'no-context';
    if (current) void retire(current);
    return queue();
  }
  function sync(snapshot, preferences) {
    if (closed) return Promise.resolve(status());
    const revision = own(snapshot, 'revision');
    if (Number.isSafeInteger(revision) && revision < lastRevision) return queue();
    const state = latest(), observed = own(state, 'revision');
    let next = null;
    if (Number.isSafeInteger(revision) && Number.isSafeInteger(observed) && revision <= observed) lastRevision = revision;
    if (selected?.used && [snapshot, state].some(s => ['stopping', 'closed', 'failed', 'cleanup-required', 'idle'].includes(own(s, 'phase')))) selected.terminal = true;
    const rows = ready(state, selected);
    if (rows && ready(snapshot, selected) && revision <= observed && generation(snapshot) === generation(state)) {
      const gen = generation(state);
      if (selected.generation === UNBOUND) selected.generation = gen;
      if (selected.generation !== gen) { selected.terminal = true; reason = 'trainer-not-ready'; }
      else {
        selected.used = true;
        const selectedBindings = bindings(selected, rows, preferences), monitorBindings = selectedBindings || [];
        const emptyReason = selectedBindings ? 'no-shortcuts' : 'shortcuts-unavailable';
        reason = monitorBindings.length ? 'helper-starting' : emptyReason;
        // Empty bindings still monitor the exact admitted process lifetime.
        next = { epoch: selected.epoch, generation: selected.generation, processId: selected.processId, creationTime: selected.creationTime,
          bindings: monitorBindings, emptyReason,
          signature: JSON.stringify([selected.epoch, selected.processId, selected.creationTime, monitorBindings]) };
      }
    } else reason = selected ? 'trainer-not-ready' : 'no-context';
    if (wanted?.signature !== next?.signature) { blocked = null; admission?.cancel(); }
    wanted = next; version++;
    if (current && (!wanted || wanted.signature !== current.signature)) void retire(current);
    return queue();
  }
  function close() {
    if (closing) return closing;
    closed = true; wanted = null; selected = null; epoch++; version++; reason = 'closed';
    admission?.cancel();
    if (current) void retire(current);
    closing = queue().then(() => Object.freeze({ retired: !uncertain && (!current || current.exited) }));
    return closing;
  }
  return Object.freeze({ setContext, sync, close, status });
}

module.exports = Object.freeze({ createTrainerShortcuts });
