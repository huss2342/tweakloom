'use strict';

// Owner-local session over tweakloom-own-host (docs/owner-host-contract.md).
// Trusted main process only: the renderer never supplies a path, PID, program
// or locations. It runs an admitted Lua trainer locally;
// it is not an entitlement, and nothing here touches release state.
//
// Snapshots use trainerlib-session's vocabulary (phase, ready, controls,
// error, cleanup) so the controller can consume either engine. Own controls
// add two statuses: 'changed' (the game moved the value since) and
// 'unresolved' (the value is not in memory right now, e.g. not in a level).
// Nothing is resident in the game: the host only reads and writes memory, so
// pluginUnloaded is always true and only the host's own exit and its restore
// outcome decide cleanup.
//
// Several Lua trainers on one game share one host (createOwnHost): it
// attaches once, every mod loads its own program, and the host's claims ledger
// asks before one mod writes over another's change (IN_USE, with the holder).
// Each session still restores only its own mod.

const { spawn: nativeSpawn } = require('node:child_process');
const { createHash } = require('node:crypto');
const path = require('node:path');

const ABI = 'tweakloom-lua54-v1';
const MAX_LOCATIONS = 512 * 1024;
const MAX_LINE = 256 * 1024;
const MAX_CONTROLS = 128;
const SHUTDOWN_MS = 3000;
const MAX_MODS = 32;
const ID = /^[a-z0-9]+(?:-[a-z0-9]+)*$/;
const MOD_ID = value => typeof value === 'string' && value.length <= 48 && ID.test(value);
const TYPES = new Set(['toggle', 'number', 'slider']);
// Host codes that leave the session usable map to fixed renderer codes.
const SOFT = Object.freeze({ unresolved: 'UNRESOLVED', value_unrepresentable: 'INVALID_VALUE',
  invalid_action: 'INVALID_CONTROL', access_denied: 'INVALID_CONTROL', invalid_state: 'NOT_READY',
  invalid_hold: 'INVALID_VALUE', conflict: 'BUSY', claimed: 'IN_USE' });
const messages = Object.freeze({
  INVALID_PLAN: 'The trainer could not be prepared. Check its controls and locations.',
  INVALID_CONTROL: 'This control does not belong to the running trainer.',
  INVALID_VALUE: 'This value cannot be stored at the control\u2019s location. Choose another value.',
  UNRESOLVED: 'This value is not in the game\u2019s memory right now. Try again in game.',
  NOT_READY: 'Start the trainer and wait until it is ready.',
  BUSY: 'Another operation on the trainer is still running.',
  START_FAILED: 'The trainer could not start. Check the game and its locations.',
  SCRIPT_FAILED: 'The trainer\u2019s Lua script failed. Stop to put values back.',
  OUTCOME_UNKNOWN: 'The result of the last change is unknown. Stop to put values back.',
  CONNECTION_LOST: 'The connection to the trainer\u2019s host was lost. Restart the game before starting again.',
  CLEANUP_REQUIRED: 'Some values could not be checked or put back. Restart the game before starting again.',
  CLOSED: 'The trainer has stopped.',
  IN_USE: 'Another running trainer changes this too.',
});

class OwnSessionError extends Error {
  constructor(code, detail = {}) {
    super(messages[code] || messages.START_FAILED);
    this.name = 'OwnSessionError';
    this.code = code;
    if (detail.host) this.host = detail.host;
    if (detail.binding) this.binding = detail.binding;
    if (detail.holder) this.holder = detail.holder;
  }
}

const object = value => value !== null && typeof value === 'object' && !Array.isArray(value);
const text = (value, max) => typeof value === 'string' && value.length > 0 && value.length <= max
  && !/[\x00-\x1f\x7f]/.test(value);
const sha256 = value => createHash('sha256').update(value).digest('hex');

// The generated script for a declarative mod: each control writes its value
// to every binding it lists. Owners who need more write src/main.lua.
function identitySource(document) {
  const rows = document.controls.map(control => {
    if (!ID.test(control.id) || !Array.isArray(control.bindings) || !control.bindings.every(id => ID.test(id)))
      throw new OwnSessionError('INVALID_PLAN');
    return `["${control.id}"]={${control.bindings.map(id => `"${id}"`).join(',')}}`;
  });
  return ['local targets={' + rows.join(',') + '}',
    'return {on_set=function(id,value) local out={} for i,binding in ipairs(targets[id] or {}) do',
    'out[i]={binding=binding,value=value} end return out end}'].join('\n');
}

// A host Program for the trainer's document, with the generated script
// unless the owner supplied Lua source.
function ownProgram(document, source) {
  if (!object(document) || document.schema_version !== 1 || !Array.isArray(document.controls)
      || !Array.isArray(document.bindings)) throw new OwnSessionError('INVALID_PLAN');
  const lua = source === undefined ? identitySource(document) : source;
  if (typeof lua !== 'string' || !lua.length || Buffer.byteLength(lua) > 65536) throw new OwnSessionError('INVALID_PLAN');
  const canonical = JSON.stringify(document);
  return { abi: ABI, release_id: sha256(`tweakloom-own-program\n${canonical}\n${lua}`).slice(0, 32),
    source_sha256: sha256(lua), source: lua, document: JSON.parse(canonical) };
}

function checkedPlan(plan) {
  const invalid = () => { throw new OwnSessionError('INVALID_PLAN'); };
  if (!object(plan) || !object(plan.program) || !object(plan.program.document) || typeof plan.locations !== 'string'
      || !plan.locations.length || Buffer.byteLength(plan.locations) > MAX_LOCATIONS || !object(plan.target)
      || !Array.isArray(plan.controls) || !plan.controls.length || plan.controls.length > MAX_CONTROLS) invalid();
  const t = plan.target;
  if (!Number.isInteger(t.processId) || t.processId < 1 || t.processId > 0xffffffff
      || typeof t.creationTime !== 'string' || !/^[1-9][0-9]{0,19}$/.test(t.creationTime)
      || !text(t.gameId, 63) || !text(t.gameBuild, 128) || !text(t.mode, 64) || !Array.isArray(t.permittedModes)
      || !t.permittedModes.length || t.permittedModes.length > 16 || !t.permittedModes.every(mode => text(mode, 64))) invalid();
  const declared = new Map(plan.program.document.controls.map(control => [control.id, control]));
  const seen = new Set();
  const controls = plan.controls.map(row => {
    if (!object(row) || !text(row.id, 160) || seen.has(row.id) || !declared.has(row.control)
        || !text(row.name, 160) || !TYPES.has(row.type)) invalid();
    seen.add(row.id);
    const spec = declared.get(row.control).value;
    if ((row.type === 'toggle') !== (spec?.kind === 'toggle')) invalid();
    return { id: row.id, control: row.control, name: row.name, type: row.type,
      bindings: [...declared.get(row.control).bindings] };
  });
  return { program: plan.program, locations: plan.locations, controls,
    target: { process_id: t.processId, creation_time: t.creationTime, game_id: t.gameId,
      game_build: t.gameBuild, mode: t.mode, permitted_modes: [...t.permittedModes] } };
}

// One host for every own mod on one game process. Requests from all mods are
// serialized on its one pipe. The host shuts down when its last mod leaves;
// an unexpected exit fences every member.
function createOwnHost({ hostPath, spawn = nativeSpawn, target, timeoutMs = 5000 } = {}) {
  if (typeof hostPath !== 'string' || !path.isAbsolute(hostPath) || typeof spawn !== 'function' || !object(target)
      || !Number.isInteger(timeoutMs) || timeoutMs < 1 || timeoutMs > 120000) throw new TypeError('Invalid own host configuration');
  let child = null, exited = false, expectedExit = false, broken = false, requestId = 0, buffer = '', pending = null;
  let queue = Promise.resolve(), attaching = null, closing = null;
  const members = new Map(), exitWaiters = [];
  function lost() {
    if (exited) return;
    exited = true;
    for (const resolve of exitWaiters.splice(0)) resolve();
    if (pending) { const { reject, timer } = pending; pending = null; clearTimeout(timer); reject(new OwnSessionError('CONNECTION_LOST')); }
    if (!expectedExit) for (const member of [...members.values()]) { try { member.onLost(); } catch { /* Member owns its state. */ } }
  }
  function receive(chunk) {
    buffer += chunk;
    if (buffer.length > MAX_LINE) { buffer = ''; return; }
    for (let index = buffer.indexOf('\n'); index >= 0; index = buffer.indexOf('\n')) {
      const line = buffer.slice(0, index); buffer = buffer.slice(index + 1);
      let reply = null;
      try { reply = JSON.parse(line); } catch { /* Uncorrelated output is ignored. */ }
      if (!pending || !object(reply) || reply.request_id !== pending.id) continue;
      const { resolve, timer } = pending; pending = null; clearTimeout(timer); resolve(reply);
    }
  }
  function send(body) {
    if (!child || exited || broken) return Promise.reject(new OwnSessionError('CONNECTION_LOST'));
    const id = ++requestId;
    return new Promise((resolve, reject) => {
      // A late reply never resumes work: every member is cleanup-only after this.
      const timer = setTimeout(() => { pending = null; broken = true; reject(new OwnSessionError('OUTCOME_UNKNOWN')); }, timeoutMs);
      pending = { id, resolve, reject, timer };
      try { child.stdin.write(JSON.stringify({ ...body, request_id: id }) + '\n'); }
      catch { pending = null; clearTimeout(timer); reject(new OwnSessionError('CONNECTION_LOST')); }
    });
  }
  function request(body) {
    const next = queue.then(() => send(body), () => send(body));
    queue = next.catch(() => {});
    return next;
  }
  function waitForExit() {
    if (exited) return Promise.resolve(true);
    return new Promise(resolve => {
      const timer = setTimeout(() => resolve(false), SHUTDOWN_MS);
      exitWaiters.push(() => { clearTimeout(timer); resolve(true); });
    });
  }
  async function attach() {
    child = spawn(hostPath, [], { windowsHide: true, stdio: ['pipe', 'pipe', 'ignore'],
      env: { SystemRoot: process.env.SystemRoot || 'C:\\Windows' } });
    child.on('error', () => { if (!child.pid) lost(); });
    child.on('close', lost);
    child.stdin.on('error', () => {});
    child.stdout.setEncoding('utf8');
    child.stdout.on('data', receive);
    const reply = await request({ op: 'attach', target });
    if (reply.status !== 'attached' || reply.authority !== 'owner-local' || reply.identity?.process_id !== target.process_id) {
      // The host exits after a refused attach; nothing was attached or written.
      expectedExit = true;
      if (!await waitForExit()) { try { child.kill(); } catch { /* Exit observed later. */ } }
      throw new OwnSessionError('START_FAILED', { host: typeof reply.code === 'string' ? reply.code : undefined });
    }
  }
  // A member names itself and how to translate its host control IDs.
  async function join(modId, { onLost, controlIdOf }) {
    if (!MOD_ID(modId) || typeof onLost !== 'function' || typeof controlIdOf !== 'function')
      throw new TypeError('Invalid own host member');
    if (exited || broken || closing) throw new OwnSessionError('CONNECTION_LOST');
    if (members.has(modId) || members.size >= MAX_MODS) throw new OwnSessionError('BUSY');
    members.set(modId, { onLost, controlIdOf });
    attaching ??= attach();
    try { await attaching; } catch (error) { members.delete(modId); throw error; }
  }
  // The member restored its mod. The last one out shuts the host down; a host
  // that refuses (another mod is not settled) keeps its journals alive.
  function leave(modId) {
    members.delete(modId);
    if (members.size) return Promise.resolve(true);
    if (exited) return Promise.resolve(true);
    closing ??= (async () => {
      expectedExit = true;
      const bye = await request({ op: 'shutdown' }).catch(() => null);
      if (bye?.status !== 'ok') { expectedExit = false; closing = null; return false; }
      return waitForExit();
    })();
    return closing;
  }
  // Teardown after a fence: this member stops listening. Only the last one
  // ends the host, which must then already be treated as needing a restart.
  function detach(modId) {
    members.delete(modId);
    if (!members.size && child && !exited) { expectedExit = true; try { child.kill(); } catch { /* Exit observed later. */ } }
  }
  function controlIdOf(modId, control) {
    try { return members.get(modId)?.controlIdOf(control) ?? null; } catch { return null; }
  }
  return Object.freeze({ join, leave, detach, request, controlIdOf,
    get alive() { return !exited && !broken && !closing; } });
}
const isHost = value => object(value) && ['join', 'leave', 'detach', 'request', 'controlIdOf']
  .every(name => typeof value[name] === 'function');

// hostPath + spawn: a private host for this one mod (init). host + modId: a
// member of a shared host (load, and every request names the mod).
function createOwnSession({ hostPath, spawn = nativeSpawn, host, modId, plan, timeoutMs = 5000, onChange,
  pollMs = 1000 } = {}) {
  const shared = host !== undefined || modId !== undefined;
  if ((shared ? !isHost(host) || !MOD_ID(modId)
        : typeof hostPath !== 'string' || !path.isAbsolute(hostPath) || typeof spawn !== 'function')
      || !Number.isInteger(timeoutMs) || timeoutMs < 1 || timeoutMs > 120000
      || !Number.isInteger(pollMs) || (pollMs !== 0 && (pollMs < 250 || pollMs > 60000))
      || (onChange !== undefined && typeof onChange !== 'function')) throw new TypeError('Invalid own session configuration');
  const checked = checkedPlan(plan);
  let child = null, requestId = 0, pending = null, buffer = '', exited = false, expectedExit = false, joined = false;
  let busy = Promise.resolve(), revision = 0;
  const exitWaiters = [];
  const state = { phase: 'idle', ready: false, error: null, notice: null, unavailable: [],
    observed: new Map(), held: new Set(), paused: new Set(), cleanup: { required: false, engineStopped: true, pluginUnloaded: true,
      transportDisconnected: true, restoration: 'none' } };

  const snapshot = () => structuredClone({ schema: 1, revision, phase: state.phase, ready: state.ready,
    controls: checked.controls.map(control => {
      const readings = control.bindings.map(binding => state.observed.get(binding));
      const first = readings[0];
      let status = 'unknown', value = null;
      if (state.ready && readings.length && readings.every(Boolean)) {
        if (readings.some(entry => entry.reading === 'unresolved')) status = 'unresolved';
        else if (readings.every(entry => entry.reading === 'value')) {
          status = readings.some(entry => entry.origin === 'external') ? 'changed' : 'observed';
          value = typeof first.value === 'boolean' ? Number(first.value)
            : typeof first.value === 'number' && Number.isFinite(first.value) ? first.value : null;
          if (value === null) status = 'unknown';
        }
      }
      // Another running mod's later write covers this control's memory; a held
      // value waits (paused) until that write is undone.
      const coveredBy = state.ready ? readings.find(entry => entry?.holder)?.holder : undefined;
      return { id: control.id, name: control.name, type: control.type, value, status, requested: null,
        provenance: value === null ? 'none' : 'memory-read', held: state.ready && state.held.has(control.control),
        paused: state.ready && state.paused.has(control.control), ...(coveredBy ? { coveredBy } : {}) };
    }),
    unavailable: [...state.unavailable], notice: state.notice, error: state.error, cleanup: { ...state.cleanup } });
  function publish() {
    revision += 1;
    if (onChange) { try { Promise.resolve(onChange(snapshot())).catch(() => {}); } catch { /* Observer only. */ } }
  }
  function fail(code, phase = state.phase, detail = {}) {
    state.error = { code, message: messages[code] };
    state.phase = phase;
    state.ready = phase === 'ready';
    if (phase === 'cleanup-required') state.cleanup = { ...state.cleanup, required: true, restoration: 'unverified' };
    publish();
    return new OwnSessionError(code, detail);
  }
  // 'close' fires after stdout drained, so a final reply is always seen first.
  // While ready, a bounded read-only refresh keeps game-changed and held
  // values current; it never queues behind or overlaps another operation.
  let poll = null;
  function startPoll() {
    if (!pollMs || poll) return;
    poll = setInterval(() => { if (!pending && state.phase === 'ready') refresh().catch(() => {}); }, pollMs);
    poll.unref?.();
  }
  function stopPoll() { if (poll) { clearInterval(poll); poll = null; } }
  function lost() {
    stopPoll();
    if (exited) return;
    exited = true;
    for (const resolve of exitWaiters.splice(0)) resolve();
    state.cleanup.transportDisconnected = true;
    if (pending) { const { reject, timer } = pending; pending = null; clearTimeout(timer); reject(new OwnSessionError('CONNECTION_LOST')); }
    if (!expectedExit && state.phase !== 'closed' && state.phase !== 'failed') fail('CONNECTION_LOST', 'cleanup-required');
  }
  function receive(chunk) {
    buffer += chunk;
    if (buffer.length > MAX_LINE) { buffer = ''; return; }
    for (let index = buffer.indexOf('\n'); index >= 0; index = buffer.indexOf('\n')) {
      const line = buffer.slice(0, index); buffer = buffer.slice(index + 1);
      let reply = null;
      try { reply = JSON.parse(line); } catch { /* Uncorrelated output is ignored. */ }
      if (!pending || !object(reply) || reply.request_id !== pending.id) continue;
      const { resolve, timer } = pending; pending = null; clearTimeout(timer); resolve(reply);
    }
  }
  function request(body) {
    if (shared) {
      if (!joined || exited) return Promise.reject(new OwnSessionError('CONNECTION_LOST'));
      return host.request({ ...body, mod: modId }).catch(error => {
        if (error?.code === 'OUTCOME_UNKNOWN') throw fail('OUTCOME_UNKNOWN', 'cleanup-required');
        throw error;
      });
    }
    if (!child || exited) return Promise.reject(new OwnSessionError('CONNECTION_LOST'));
    const id = ++requestId;
    return new Promise((resolve, reject) => {
      // A late reply never resumes work: the session is cleanup-only after this.
      const timer = setTimeout(() => { pending = null; reject(fail('OUTCOME_UNKNOWN', 'cleanup-required')); }, timeoutMs);
      pending = { id, resolve, reject, timer };
      try { child.stdin.write(JSON.stringify({ ...body, request_id: id }) + '\n'); }
      catch { pending = null; clearTimeout(timer); reject(new OwnSessionError('CONNECTION_LOST')); }
    });
  }
  // One operation at a time; a second caller waits rather than interleaving.
  function serial(operation) {
    const next = busy.then(operation, operation);
    busy = next.catch(() => {});
    return next;
  }
  // The other mod whose change is in effect, as that mod's own control ID.
  function holderOf(reply) {
    const holder = reply.holder;
    if (!shared || !object(holder) || !MOD_ID(holder.mod)) return undefined;
    const controlId = typeof holder.control_id === 'string' ? host.controlIdOf(holder.mod, holder.control_id) : null;
    return typeof controlId === 'string' ? { modId: holder.mod, controlId } : { modId: holder.mod };
  }
  async function observe() {
    const reply = await request({ op: 'observe' });
    if (reply.status !== 'ok' || !Array.isArray(reply.bindings)) return;
    state.observed = new Map(reply.bindings.filter(object).map(entry => [entry.binding, {
      reading: entry.reading, origin: entry.origin, value: entry.value, holder: holderOf(entry) }]));
    const holds = Array.isArray(reply.holds) ? reply.holds.filter(object).filter(hold => typeof hold.control_id === 'string') : [];
    state.held = new Set(holds.map(hold => hold.control_id));
    state.paused = new Set(holds.filter(hold => hold.last === 'paused').map(hold => hold.control_id));
    if (reply.target !== 'bound' && state.phase === 'ready') fail('CONNECTION_LOST', 'cleanup-required');
  }
  function waitForExit() {
    if (exited) return Promise.resolve(true);
    return new Promise(resolve => {
      const timer = setTimeout(() => resolve(false), SHUTDOWN_MS);
      exitWaiters.push(() => { clearTimeout(timer); resolve(true); });
    });
  }

  // Joins the shared host and loads this mod's program into it.
  async function join() {
    state.cleanup = { required: false, engineStopped: false, pluginUnloaded: true, transportDisconnected: false,
      restoration: 'none' };
    const closed = { engineStopped: true, transportDisconnected: true, restoration: 'none' };
    try {
      await host.join(modId, { onLost: lost,
        controlIdOf: control => checked.controls.find(row => row.control === control)?.id ?? null });
    } catch (error) {
      state.cleanup = { ...state.cleanup, ...closed };
      throw fail('START_FAILED', 'failed', { host: error?.host });
    }
    joined = true;
    const ready = await request({ op: 'load', program: checked.program, locations: checked.locations });
    if (ready.status !== 'ready' || ready.mod !== modId) {
      // A refused load changed nothing in the host.
      joined = false;
      await host.leave(modId).catch(() => false);
      state.cleanup = { ...state.cleanup, ...closed };
      throw fail('START_FAILED', 'failed', { host: typeof ready.code === 'string' ? ready.code : undefined,
        binding: typeof ready.binding === 'string' ? ready.binding : undefined });
    }
  }

  function start() {
    return serial(async () => {
      if (child || joined) throw new OwnSessionError('BUSY');
      state.phase = 'starting'; state.error = null; state.notice = null; publish();
      if (shared) await join();
      else await launch();
      const started = await request({ op: 'start' });
      if (started.status !== 'ok') {
        await restoreLocked();
        throw fail(started.code === 'script_failed' ? 'SCRIPT_FAILED' : 'START_FAILED', state.phase,
          { host: started.code });
      }
      state.unavailable = checked.controls.filter(control => control.bindings
        .some(binding => started.unavailable.includes(binding))).map(control => control.id);
      state.phase = 'ready'; state.ready = true;
      await observe();
      publish();
      startPoll();
      return snapshot();
    });
  }

  // A private host for this one mod (the single-mod form).
  async function launch() {
    child = spawn(hostPath, [], { windowsHide: true, stdio: ['pipe', 'pipe', 'ignore'],
      env: { SystemRoot: process.env.SystemRoot || 'C:\\Windows' } });
    state.cleanup = { required: false, engineStopped: false, pluginUnloaded: true, transportDisconnected: false,
      restoration: 'none' };
    child.on('error', () => { if (!child.pid) lost(); });
    child.on('close', lost);
    child.stdin.on('error', () => {});
    child.stdout.setEncoding('utf8');
    child.stdout.on('data', receive);
    const ready = await request({ op: 'init', target: checked.target, program: checked.program,
      locations: checked.locations });
    if (ready.status !== 'ready' || ready.authority !== 'owner-local'
        || ready.identity?.process_id !== checked.target.process_id) {
      // The host exits after a refused init; nothing was attached or written.
      expectedExit = true;
      await waitForExit();
      state.cleanup = { ...state.cleanup, engineStopped: true, transportDisconnected: exited, restoration: 'none' };
      throw fail('START_FAILED', 'failed', { host: typeof ready.code === 'string' ? ready.code : undefined,
        binding: typeof ready.binding === 'string' ? ready.binding : undefined });
    }
  }

  // hold: true keeps re-applying the value in the host until released;
  // false releases it first; absent sets once (or changes a held value).
  // share: true writes over another running mod's change anyway (the owner chose so).
  function setValue(controlId, value, { hold, share } = {}) {
    return serial(async () => {
      if ((hold !== undefined && typeof hold !== 'boolean') || (share !== undefined && typeof share !== 'boolean'))
        throw new OwnSessionError('INVALID_VALUE');
      const control = checked.controls.find(row => row.id === controlId);
      if (!control) throw new OwnSessionError('INVALID_CONTROL');
      if (!state.ready || state.phase !== 'ready') throw new OwnSessionError('NOT_READY');
      let scalar;
      if (control.type === 'toggle') {
        if (value !== 0 && value !== 1) throw new OwnSessionError('INVALID_VALUE');
        scalar = value === 1;
      } else if (typeof value === 'number' && Number.isFinite(value)) scalar = value;
      else throw new OwnSessionError('INVALID_VALUE');
      if (hold === false) {
        const released = await request({ op: 'release', control_id: control.control });
        if (released.status !== 'ok') throw fail('OUTCOME_UNKNOWN', 'failed', { host: released.code });
      }
      const reply = await request({ op: hold === true ? 'hold' : 'set', control_id: control.control, value: scalar,
        ...(share === true ? { share: true } : {}) });
      if (reply.status === 'ok') {
        await observe();
        publish();
        return snapshot();
      }
      if (reply.usable === true && Object.hasOwn(SOFT, reply.code)) {
        await observe().catch(() => {});
        publish();
        throw new OwnSessionError(SOFT[reply.code], { host: reply.code, binding: reply.binding, holder: holderOf(reply) });
      }
      // Lua or the broker can no longer act; only restoration remains.
      throw fail(reply.code === 'script_failed' || reply.code === 'budget_exceeded' ? 'SCRIPT_FAILED' : 'OUTCOME_UNKNOWN',
        'failed', { host: reply.code });
    });
  }

  function refresh() {
    return serial(async () => {
      if (state.phase !== 'ready') return snapshot();
      await observe();
      publish();
      return snapshot();
    });
  }

  async function restoreLocked() {
    stopPoll();
    state.phase = 'stopping'; state.ready = false; publish();
    const restored = await request({ op: 'restore' });
    const outcome = restored.status === 'ok' && Array.isArray(restored.left) ? restored.outcome : 'uncertain';
    if (outcome !== 'clean' && outcome !== 'left') {
      state.cleanup = { ...state.cleanup, required: true, engineStopped: false, restoration: 'unverified' };
      throw fail('CLEANUP_REQUIRED', 'cleanup-required', { host: outcome });
    }
    state.cleanup = { ...state.cleanup, engineStopped: true, restoration: outcome === 'clean' ? 'confirmed' : 'left' };
    state.notice = outcome === 'left' ? { left: checked.controls
      .filter(control => control.bindings.some(binding => restored.left.includes(binding))).map(control => control.id) } : null;
    let gone;
    if (shared) {
      gone = await host.leave(modId);
      if (gone) joined = false;
    } else {
      expectedExit = true;
      const bye = await request({ op: 'shutdown' });
      gone = bye.status === 'ok' && await waitForExit();
    }
    state.cleanup.transportDisconnected = gone;
    if (!gone) throw fail('CLEANUP_REQUIRED', 'cleanup-required');
    state.phase = 'closed'; state.ready = false; state.error = null; state.cleanup.required = false;
    publish();
    return snapshot();
  }

  // Restore, then shut the host down. An uncertain outcome keeps the host
  // and its journal alive so stop can be retried; killing it would lose them.
  function stop() {
    return serial(async () => {
      if (shared ? !joined || exited : !child || exited) {
        // A refused init attached nothing, so it closes cleanly; a lost host
        // already fenced the session and stays cleanup-required.
        if (!state.cleanup.required) {
          state.phase = 'closed'; state.ready = false;
          state.cleanup = { ...state.cleanup, engineStopped: true, transportDisconnected: true };
          publish();
        }
        return snapshot();
      }
      return restoreLocked().catch(error => { if (error instanceof OwnSessionError) return snapshot(); throw error; });
    });
  }

  // Ends the host without restoration. Only for teardown after a fence: the
  // caller must already treat the game process as needing a restart.
  function dispose() {
    stopPoll();
    if (shared) { if (joined) { joined = false; host.detach(modId); } return; }
    if (child && !exited) { expectedExit = state.phase === 'closed'; try { child.kill(); } catch { /* Exit observed later. */ } }
  }

  return Object.freeze({ start, setValue, refresh, stop, dispose, snapshot });
}

module.exports = Object.freeze({ createOwnSession, createOwnHost, ownProgram, identitySource, OwnSessionError });
