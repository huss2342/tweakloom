'use strict';

// One Cheat Engine Cheat Engine table running through the owner's own Cheat Engine
// (multi-mod C1). Trusted main process only. Same session vocabulary as
// own-session.cjs (phase, ready, controls, error, cleanup), so the controller
// drives both alike. Values come from Cheat Engine's own reports
// ('engine-reported'); Tweakloom does not read game memory for this engine.
//
// Cheat Engine is visible: it opens its window and asks the owner whether to
// run the bridge script, then whether to run the table's own script. Stop
// undoes exactly what the bridge did and closes the Cheat Engine it started.
// If Cheat Engine closes on its own, entries it had switched on may still be
// active in the game, so the session is cleanup-required.
const fs = require('node:fs/promises');
const path = require('node:path');
const { spawn: nativeSpawn } = require('node:child_process');
const { bootstrapTable, bridgeSource, createCeChannel, CeBridgeError } = require('./ce-bridge.cjs');

const MAX_CONTROLS = 128;
const EXIT_WAIT_MS = 10000;
const messages = Object.freeze({
  INVALID_PLAN: 'This Cheat Engine table could not be prepared.',
  INVALID_CONTROL: 'This control does not belong to the running table.',
  INVALID_VALUE: 'Choose a value this entry accepts.',
  NOT_READY: 'Start the Cheat Engine table and wait until it is ready.',
  START_FAILED: 'Cheat Engine did not connect. Choose Yes when it asks to run the Tweakloom script.',
  VALUE_REJECTED: 'Cheat Engine could not switch this entry. Check the table in Cheat Engine.',
  UNAVAILABLE: 'This entry is not in the loaded table.',
  OUTCOME_UNKNOWN: 'The result of the last change is unknown. Stop to undo it.',
  CONNECTION_LOST: 'Cheat Engine closed or stopped answering. Restart the game to be sure nothing stays on.',
  CLEANUP_REQUIRED: 'Some entries could not be switched off. Restart the game to be sure.',
});

class CeSessionError extends Error {
  constructor(code, detail = {}) {
    super(messages[code] || messages.START_FAILED);
    this.name = 'CeSessionError';
    this.code = code;
    if (detail.bridge) this.bridge = detail.bridge;
  }
}

const object = value => value !== null && typeof value === 'object' && !Array.isArray(value);

function checkedPlan(plan) {
  const invalid = () => { throw new CeSessionError('INVALID_PLAN'); };
  if (!object(plan) || !Number.isInteger(plan.pid) || plan.pid < 1 || plan.pid > 0xffffffff
      || !Array.isArray(plan.controls) || !plan.controls.length || plan.controls.length > MAX_CONTROLS) invalid();
  const seen = new Set();
  return plan.controls.map(row => {
    if (!object(row) || typeof row.id !== 'string' || !row.id.length || row.id.length > 160 || seen.has(row.id)
        || typeof row.key !== 'string' || !/^[0-9]{1,9}$/.test(row.key) || typeof row.name !== 'string'
        || !['toggle', 'number'].includes(row.type)) invalid();
    seen.add(row.id);
    return { id: row.id, key: row.key, name: row.name, type: row.type };
  });
}

// relayPath: the verified local-only pipe relay (tweakloom-own-host --pipe-relay).
function createCeSession({ exePath, spawn = nativeSpawn, relayPath, relaySpawn, directory, tablePath, plan,
  timeoutMs = 5000, readyTimeoutMs = 180000, onChange, pollMs = 1000, channel: makeChannel = createCeChannel } = {}) {
  if (typeof exePath !== 'string' || !path.isAbsolute(exePath) || typeof spawn !== 'function'
      || typeof directory !== 'string' || !path.isAbsolute(directory) || typeof tablePath !== 'string'
      || !path.isAbsolute(tablePath) || !/\.ct$/i.test(tablePath) || typeof makeChannel !== 'function'
      || typeof relayPath !== 'string' || !path.isAbsolute(relayPath)
      || (relaySpawn !== undefined && typeof relaySpawn !== 'function')
      || !Number.isInteger(timeoutMs) || timeoutMs < 1 || !Number.isInteger(readyTimeoutMs) || readyTimeoutMs < 1
      || !Number.isInteger(pollMs) || (pollMs !== 0 && (pollMs < 250 || pollMs > 60000))
      || (onChange !== undefined && typeof onChange !== 'function')) throw new TypeError('Invalid CE session configuration');
  const controls = checkedPlan(plan);
  let channel = null, child = null, exited = false, expectedExit = false, revision = 0, busy = Promise.resolve(), poll = null;
  const exitWaiters = [];
  const state = { phase: 'idle', ready: false, error: null, notice: null, entries: new Map(), unavailable: [],
    held: new Set(), cleanup: { required: false, engineStopped: true, pluginUnloaded: true,
      transportDisconnected: true, restoration: 'none' } };

  const snapshot = () => structuredClone({ schema: 1, revision, phase: state.phase, ready: state.ready,
    controls: controls.map(control => {
      const entry = state.ready ? state.entries.get(control.key) : undefined;
      let value = null;
      if (entry && control.type === 'toggle') value = entry.kind === 'script' ? Number(entry.active === true)
        : Number(entry.value) === 1 ? 1 : Number(entry.value) === 0 ? 0 : null;
      else if (entry && typeof entry.value === 'string' && entry.value.trim() !== '' && Number.isFinite(Number(entry.value)))
        value = Number(entry.value);
      return { id: control.id, name: control.name, type: control.type, value, status: value === null ? 'unknown' : 'observed',
        requested: null, provenance: value === null ? 'none' : 'engine-reported',
        held: state.ready && state.held.has(control.id) };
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
    return new CeSessionError(code, detail);
  }
  function stopPoll() { if (poll) { clearInterval(poll); poll = null; } }
  function startPoll() {
    if (!pollMs || poll) return;
    poll = setInterval(() => { if (state.phase === 'ready') refresh().catch(() => {}); }, pollMs);
    poll.unref?.();
  }
  function lost() {
    stopPoll();
    state.cleanup.transportDisconnected = true;
    if (!expectedExit && !['closed', 'failed', 'cleanup-required'].includes(state.phase)) fail('CONNECTION_LOST', 'cleanup-required');
  }
  function waitForExit() {
    if (exited || !child) return Promise.resolve(true);
    return new Promise(resolve => {
      const timer = setTimeout(() => resolve(false), EXIT_WAIT_MS);
      exitWaiters.push(() => { clearTimeout(timer); resolve(true); });
    });
  }
  function serial(operation) {
    const next = busy.then(operation, operation);
    busy = next.catch(() => {});
    return next;
  }
  async function ask(op, body) {
    try { return await channel.request(op, body); }
    catch (error) {
      if (error instanceof CeBridgeError && error.code === 'CE_OUTCOME_UNKNOWN') throw fail('OUTCOME_UNKNOWN', 'cleanup-required');
      throw fail('CONNECTION_LOST', 'cleanup-required');
    }
  }
  async function list() {
    const reply = await ask('list');
    if (reply.ok !== true || !Array.isArray(reply.entries)) return;
    state.entries = new Map(reply.entries.filter(entry => object(entry) && typeof entry.key === 'string')
      .map(entry => [entry.key, { kind: entry.kind === 'script' ? 'script' : 'value', active: entry.active === true,
        value: typeof entry.value === 'string' ? entry.value : null }]));
  }

  function start() {
    return serial(async () => {
      if (channel) throw new CeSessionError('NOT_READY');
      state.phase = 'starting'; state.error = null; publish();
      channel = makeChannel({ timeoutMs, relayPath, ...(relaySpawn ? { spawn: relaySpawn } : {}) });
      channel.onLost(lost);
      await channel.listen();
      const bootstrap = path.join(directory, 'bridge.CT');
      await fs.writeFile(bootstrap, bootstrapTable({ pipe: channel.pipe, nonce: channel.nonce, pid: plan.pid,
        source: await bridgeSource() }), { flag: 'wx' });
      state.cleanup = { required: false, engineStopped: false, pluginUnloaded: true, transportDisconnected: false,
        restoration: 'none' };
      child = spawn(exePath, [bootstrap], { cwd: path.dirname(exePath), stdio: 'ignore', windowsHide: false });
      child.on?.('exit', () => { exited = true; for (const resolve of exitWaiters.splice(0)) resolve(); if (!expectedExit) lost(); });
      child.on?.('error', () => { exited = true; for (const resolve of exitWaiters.splice(0)) resolve(); if (!expectedExit) lost(); });
      try { await channel.connected(readyTimeoutMs); }
      catch (error) {
        // Nothing was switched on: the owner did not let the script run, or Cheat Engine closed.
        expectedExit = true; channel.close();
        try { child.kill?.(); } catch { /* Exit observed later. */ }
        state.cleanup = { ...state.cleanup, engineStopped: true, transportDisconnected: true };
        throw fail('START_FAILED', 'failed', { bridge: error?.code });
      }
      const attached = await ask('attach');
      const loaded = attached.ok === true ? await ask('load', { path: tablePath }) : attached;
      if (attached.ok !== true || loaded.ok !== true) {
        await stopLocked();
        throw fail('START_FAILED', 'failed', { bridge: attached.ok !== true ? 'wrong_process' : loaded.code });
      }
      await list();
      state.unavailable = controls.filter(control => !state.entries.has(control.key)).map(control => control.id);
      state.phase = 'ready'; state.ready = true;
      publish();
      startPoll();
      return snapshot();
    });
  }

  // Toggles switch a script entry (or write 1/0 to a value entry); numbers
  // write the value. hold: true freezes a value entry, false unfreezes it.
  function setValue(controlId, value, { hold } = {}) {
    return serial(async () => {
      const control = controls.find(row => row.id === controlId);
      if (!control) throw new CeSessionError('INVALID_CONTROL');
      if (!state.ready || state.phase !== 'ready') throw new CeSessionError('NOT_READY');
      if (hold !== undefined && typeof hold !== 'boolean') throw new CeSessionError('INVALID_VALUE');
      const entry = state.entries.get(control.key);
      if (!entry) throw new CeSessionError('UNAVAILABLE');
      if (typeof value !== 'number' || !Number.isFinite(value) || (control.type === 'toggle' && value !== 0 && value !== 1))
        throw new CeSessionError('INVALID_VALUE');
      const steps = [];
      if (entry.kind === 'script') {
        if (hold !== undefined) throw new CeSessionError('INVALID_VALUE');
        steps.push([value === 1 ? 'activate' : 'deactivate', { key: control.key }]);
      } else {
        if (hold === false) steps.push(['freeze', { key: control.key, on: false }]);
        steps.push(['set', { key: control.key, value: String(value) }]);
        if (hold === true) steps.push(['freeze', { key: control.key, on: true }]);
      }
      for (const [op, body] of steps) {
        const reply = await ask(op, body);
        if (reply.ok !== true) {
          await list().catch(() => {});
          publish();
          throw new CeSessionError(reply.code === 'unknown_entry' ? 'UNAVAILABLE'
            : reply.code === 'invalid' ? 'INVALID_VALUE' : 'VALUE_REJECTED', { bridge: reply.code });
        }
      }
      if (hold === true) state.held.add(control.id);
      if (hold === false) state.held.delete(control.id);
      await list();
      publish();
      return snapshot();
    });
  }

  function refresh() {
    return serial(async () => {
      if (state.phase !== 'ready') return snapshot();
      await list();
      publish();
      return snapshot();
    });
  }

  async function stopLocked() {
    stopPoll();
    state.phase = 'stopping'; state.ready = false; publish();
    const restored = await ask('restore');
    const outcome = restored.ok === true ? restored.outcome : 'uncertain';
    if (outcome !== 'clean' && outcome !== 'left') {
      state.cleanup = { ...state.cleanup, required: true, engineStopped: false, restoration: 'unverified' };
      throw fail('CLEANUP_REQUIRED', 'cleanup-required', { bridge: outcome });
    }
    state.notice = outcome === 'left' ? { left: controls.filter(control => restored.entries
      .some(row => row?.key === control.key && row.outcome === 'left')).map(control => control.id) } : null;
    state.cleanup = { ...state.cleanup, engineStopped: true, restoration: outcome === 'clean' ? 'confirmed' : 'left' };
    expectedExit = true;
    await ask('bye', { close: true }).catch(() => null);
    channel.close();
    state.cleanup.transportDisconnected = await waitForExit();
    if (!state.cleanup.transportDisconnected) throw fail('CLEANUP_REQUIRED', 'cleanup-required');
    state.phase = 'closed'; state.ready = false; state.error = null; state.cleanup.required = false;
    state.held.clear();
    publish();
    return snapshot();
  }

  // Undo, then close the Cheat Engine this session started. An uncertain
  // undo keeps the bridge connected so stop can be retried.
  function stop() {
    return serial(async () => {
      if (!channel || !channel.open) {
        if (!state.cleanup.required) {
          state.phase = 'closed'; state.ready = false;
          state.cleanup = { ...state.cleanup, engineStopped: true, transportDisconnected: true };
          publish();
        }
        return snapshot();
      }
      return stopLocked().catch(error => { if (error instanceof CeSessionError) return snapshot(); throw error; });
    });
  }

  function dispose() {
    stopPoll();
    expectedExit = state.phase === 'closed';
    channel?.close();
  }

  return Object.freeze({ start, setValue, refresh, stop, dispose, snapshot });
}

module.exports = Object.freeze({ createCeSession, CeSessionError, CE_MESSAGES: messages });
