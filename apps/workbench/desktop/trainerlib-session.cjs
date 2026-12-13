'use strict';

// Semantic session over the frozen Tophat connection API. No wire codec, DLL
// loader, target selection, filesystem admission or renderer authority lives here.
// Callers pin trusted plan/process/artifact identities at their native boundary.
// Engine reports never prove target-memory effects or target restoration.
const { TextDecoder } = require('node:util');

const MAX_CONTROLS = 128;
const MAX_PENDING = 32;
const MAX_EVENT_BYTES = 65560;
const RUN = 'trainer_run_mod_json';
const SET = 'trainer_push_client_req_from_json';
const STOP = 'trainer_stop_mod';
const utf8 = new TextDecoder('utf-8', { fatal: true });
const ownedConnections = new WeakSet();
const messages = {
  INVALID_PLAN: 'Canonical trainer plan is invalid or exceeds session limits.',
  INVALID_OPTIONS: 'Trainer session configuration is invalid.',
  INVALID_START: 'Trusted process, version and native paths are required.',
  INVALID_CONTROL: 'Control does not belong to this trainer session.',
  INVALID_VALUE: 'Value does not satisfy the canonical control constraints.',
  UNSUPPORTED_CONTROL: 'Native mutation is unsupported for this control type.',
  BUSY: 'A control operation is already pending or session capacity is exhausted.',
  NOT_READY: 'Trainer readiness has not been established.',
  RETIRED: 'This session accepts cleanup operations only.',
  NOT_CONNECTED: 'Trainer transport is disconnected.',
  START_FAILED: 'Trainer startup failed; cleanup was attempted.',
  START_TIMEOUT: 'Native trainer readiness was not received before its deadline.',
  VALUE_REJECTED: 'Native engine rejected the correlated value request.',
  OUTCOME_UNKNOWN: 'Native operation outcome is unknown; cleanup is required.',
  STOPPED: 'Session was retired before this operation completed.',
  CLEANUP_REQUIRED: 'Native cleanup is incomplete; only cleanup may be retried.',
  CLEANUP_PENDING: 'Dispatched native work has not settled; cleanup remains pending.',
};

class SessionError extends Error {
  constructor(code, snapshot) {
    super(messages[code]);
    this.name = 'SessionError';
    this.code = code;
    if (snapshot) this.snapshot = snapshot;
  }
}
function deferred() {
  let resolve, reject;
  const promise = new Promise((yes, no) => { resolve = yes; reject = no; });
  // Events/deadlines may settle before their consumer reaches the await.
  promise.catch(() => {});
  return { promise, resolve, reject };
}
const text = (value, max) => typeof value === 'string' && value.length > 0
  && value.length <= max && !/[\x00-\x1f\x7f]/.test(value);
const scalar = value => typeof value === 'number' && Number.isFinite(value);
const object = value => value !== null && typeof value === 'object' && !Array.isArray(value);

function canonicalPlan(plan) {
  const invalid = () => { throw new SessionError('INVALID_PLAN'); };
  if (!object(plan) || plan.ok !== true || plan.schemaVersion !== 1 || plan.loader !== 'trainerlib'
      || !text(plan.titleId, 128) || !text(plan.variantId, 80) || !text(plan.trainerId, 80)
      || !Array.isArray(plan.controls) || !plan.controls.length || plan.controls.length > MAX_CONTROLS
      || !Array.isArray(plan.initialVars) || plan.initialVars.length !== plan.controls.length) invalid();
  const ids = new Set(), targets = new Set();
  // A trainer package the owner added keys its controls mod:<title>_<mod>:<hash>.
  const added = typeof plan.modId === 'string' && plan.modId.length <= 48 && /^[a-z0-9]+(?:-[a-z0-9]+)*$/.test(plan.modId);
  const belongs = id => id.startsWith(`ref:${plan.variantId}:`)
    || (added && /^mod:[A-Za-z0-9_-]{1,80}:[0-9a-f]{24}$/.test(id));
  const controls = plan.controls.map((control, index) => {
    if (!object(control) || !text(control.id, 160) || !belongs(control.id)
        || !/^[A-Za-z0-9:_-]+$/.test(control.id) || !text(control.name, 512)
        || !text(control.type, 32) || !text(control.target, 31)
        || !/^[A-Za-z_][A-Za-z0-9_]*$/.test(control.target)
        || ids.has(control.id) || targets.has(control.target) || plan.initialVars[index] !== control.target) invalid();
    if (control.bounds !== undefined && !object(control.bounds)) invalid();
    const min = control.bounds?.min !== undefined ? control.bounds.min : control.min;
    const max = control.bounds?.max !== undefined ? control.bounds.max : control.max;
    const step = control.step;
    if ((min !== undefined && !scalar(min)) || (max !== undefined && !scalar(max))
        || (min !== undefined && max !== undefined && min > max)
        || (control.min !== undefined && control.min !== min)
        || (control.max !== undefined && control.max !== max)
        || (step !== undefined && (!scalar(step) || step <= 0))) invalid();
    ids.add(control.id); targets.add(control.target);
    return { id: control.id, name: control.name, type: control.type, target: control.target, min, max, step,
      value: null, requested: null, status: 'unknown', provenance: 'none', observationRevision: 0 };
  });
  return { titleId: plan.titleId, variantId: plan.variantId, trainerId: plan.trainerId, controls,
    initialVars: controls.map(c => c.target) };
}

/**
 * Requires a fresh, exclusively owned connection. One-shot session: start/set
 * never reopen a retired generation. Successful
 * methods resolve snapshots; failures reject SessionError with a safe snapshot.
 * stop is idempotent while pending/closed and retryable after cleanup failure.
 * timeoutMs bounds each RPC and each separate readiness/value-ACK wait.
 */
function createTrainerSession({ connection, plan: input, onChange, timeoutMs = 5000 } = {}) {
  if (!connection || ['on', 'loadPlugin', 'executeCommand', 'unloadPlugin', 'disconnect']
    .some(key => typeof connection[key] !== 'function') || typeof connection.connected !== 'boolean'
      || (onChange !== undefined && typeof onChange !== 'function')
      || !Number.isInteger(timeoutMs) || timeoutMs < 1 || timeoutMs > 180000)
    throw new SessionError('INVALID_OPTIONS');
  const plan = canonicalPlan(input);
  if (ownedConnections.has(connection)) throw new SessionError('BUSY');
  ownedConnections.add(connection);
  const controls = new Map(plan.controls.map(control => [control.id, control]));
  const targets = new Map(plan.controls.map(control => [control.target, control]));
  const pending = new Map(), work = new Set(), rawCalls = new Set(), subscriptions = [];
  let phase = 'idle', revision = 0, retired = false, fault = null;
  let needsStop = false, needsUnload = false, runDispatched = false;
  let startWork = null, startPromise = null, startSettled = true, stopPromise = null;
  let readyWait = null, readyTimer = null, nextRequest = 1;

  function snapshot() {
    return { schema: 1, revision, phase, titleId: plan.titleId, variantId: plan.variantId,
      trainerId: plan.trainerId, connected: connection.connected,
      ready: phase === 'ready' && !retired && connection.connected,
      controls: plan.controls.map(c => ({ id: c.id, name: c.name, type: c.type, value: c.value,
        requested: c.requested, status: c.status, provenance: c.provenance,
        observationRevision: c.observationRevision })),
      cleanup: { required: phase === 'cleanup-required', engineStopped: !needsStop,
        pluginUnloaded: !needsUnload, transportDisconnected: !connection.connected,
        restoration: 'unverified' },
      error: fault ? { code: fault, message: messages[fault] } : null };
  }
  const error = code => new SessionError(code, snapshot());
  function publish() {
    revision++;
    if (onChange) {
      try { Promise.resolve(onChange(snapshot())).catch(() => {}); } catch { /* Observer only. */ }
    }
  }
  function clearValues() {
    for (const control of controls.values()) {
      control.value = null; control.provenance = 'none'; control.status = 'unknown';
    }
  }
  function detachWhenSettled() {
    if (!['closed', 'cleanup-required'].includes(phase) || rawCalls.size || work.size || !startSettled) return;
    for (const unsubscribe of subscriptions.splice(0)) {
      try { unsubscribe(); } catch { /* Transport may already have cleared listeners. */ }
    }
  }
  function uncertain() {
    retired = true; clearValues();
    fault = 'OUTCOME_UNKNOWN';
    if (phase !== 'stopping' && phase !== 'closed') phase = 'cleanup-required';
    readyWait?.reject(error('OUTCOME_UNKNOWN'));
    for (const entry of pending.values()) entry.ack.reject(error('OUTCOME_UNKNOWN'));
    publish(); detachWhenSettled();
  }
  function checkpoint() {
    if (retired) throw error('STOPPED');
    if (!connection.connected) throw error('OUTCOME_UNKNOWN');
  }

  // Track actual RPC settlement separately from a local deadline. A nonconforming
  // connection which ignores abort cannot authorize concurrent unload/stop.
  function rpc(invoke) {
    const controller = new AbortController();
    const record = { controller };
    let raw;
    try { raw = Promise.resolve(invoke({ signal: controller.signal, timeoutMs })); }
    catch (cause) { raw = Promise.reject(cause); }
    rawCalls.add(record);
    return new Promise((resolve, reject) => {
      let done = false;
      const timer = setTimeout(() => {
        if (done) return;
        done = true;
        controller.abort();
        reject(error('OUTCOME_UNKNOWN'));
      }, timeoutMs);
      raw.then(result => {
        rawCalls.delete(record); clearTimeout(timer);
        if (!done) {
          done = true;
          if (result?.success === false) reject(error('OUTCOME_UNKNOWN')); else resolve(result);
        }
        detachWhenSettled();
      }, () => {
        rawCalls.delete(record); clearTimeout(timer);
        if (!done) { done = true; reject(error('OUTCOME_UNKNOWN')); }
        detachWhenSettled();
      });
    });
  }

  function readyEvent(payload) {
    if (!Buffer.isBuffer(payload) || payload.length > MAX_EVENT_BYTES || retired
        || phase !== 'starting' || !runDispatched || !readyWait) return;
    clearTimeout(readyTimer);
    readyWait.resolve();
  }
  function responseEvent(payload) {
    if (retired || !Buffer.isBuffer(payload) || payload.length < 24 || payload.length > MAX_EVENT_BYTES) return;
    const id = payload.readBigUInt64LE(8);
    if (id > BigInt(Number.MAX_SAFE_INTEGER)) return;
    const entry = pending.get(Number(id));
    if (!entry || !entry.dispatched || entry.acknowledged) return;
    entry.acknowledged = true;
    entry.ack.resolve(payload.readBigUInt64LE(16));
  }
  function valueEvent(payload) {
    if (retired || !runDispatched || !['starting', 'ready'].includes(phase)
        || !Buffer.isBuffer(payload) || payload.length < 56 || payload.length > MAX_EVENT_BYTES) return;
    // Unsolicited event request IDs do not authorize or select controls.
    const nameField = payload.subarray(16, 48), end = nameField.indexOf(0);
    if (end <= 0) return;
    let name;
    try { name = utf8.decode(nameField.subarray(0, end)); } catch { return; }
    const control = targets.get(name), value = payload.readDoubleLE(48);
    if (!control || !scalar(value)) return;
    control.value = value; control.provenance = 'engine-reported'; control.observationRevision++;
    if (control.status !== 'pending') control.status = 'observed';
    publish();
  }
  function disconnected() {
    if (phase === 'closed') return;
    // The intentional final disconnect occurs only after stop/unload receipts.
    if (phase === 'stopping' && !needsStop && !needsUnload) return;
    if (needsStop || needsUnload || rawCalls.size || phase === 'ready' || phase === 'starting') uncertain();
    else { retired = true; phase = 'closed'; clearValues(); publish(); detachWhenSettled(); }
  }
  try {
    for (const [channel, callback] of [['trainer_ready', readyEvent], ['trainer_value_response', responseEvent],
      ['trainer_value_request', valueEvent], ['disconnect', disconnected]]) {
      const unsubscribe = connection.on(channel, callback);
      if (typeof unsubscribe !== 'function') throw new SessionError('INVALID_OPTIONS');
      subscriptions.push(unsubscribe);
    }
  } catch (cause) {
    for (const unsubscribe of subscriptions) { try { unsubscribe(); } catch {} }
    ownedConnections.delete(connection);
    throw new SessionError('INVALID_OPTIONS');
  }

  function start(options) {
    if (retired) return Promise.reject(error('RETIRED'));
    if (phase !== 'idle') return Promise.reject(error('BUSY'));
    if (!object(options) || !Number.isInteger(options.processId) || options.processId < 1
        || options.processId > 0xFFFFFFFF || !Number.isInteger(options.gameVersion)
        || options.gameVersion < 0 || options.gameVersion > 0xFFFFFFFF
        || !text(options.trainerDllPath, 32768) || !text(options.pluginPath, 32768))
      return Promise.reject(error('INVALID_START'));
    if (!connection.connected) return Promise.reject(error('NOT_CONNECTED'));
    const args = { processId: options.processId, gameVersion: options.gameVersion,
      trainerDllPath: options.trainerDllPath, initialVars: [...plan.initialVars] };
    const pluginPath = options.pluginPath;
    // Optional timing observer with fixed phase names; never affects the session.
    const phaseDone = name => {
      if (typeof options.onPhase !== 'function') return;
      try { options.onPhase(name); } catch { /* Observer only. */ }
    };
    phase = 'starting'; startSettled = false;
    startWork = Promise.resolve().then(async () => {
      checkpoint();
      needsUnload = true;
      await rpc(opts => connection.loadPlugin(pluginPath, 'trainerlib', opts));
      phaseDone('plugin');
      checkpoint();
      readyWait = deferred();
      readyTimer = setTimeout(() => readyWait.reject(error('START_TIMEOUT')), timeoutMs);
      runDispatched = true; needsStop = true;
      await rpc(opts => connection.executeCommand(RUN, args, opts));
      phaseDone('run');
      checkpoint();
      await readyWait.promise;
      checkpoint();
      phase = 'ready'; fault = null; publish();
      return snapshot();
    }).finally(() => {
      startSettled = true; clearTimeout(readyTimer); readyWait = null; detachWhenSettled();
    });
    startPromise = startWork.catch(async cause => {
      const code = cause.code === 'START_TIMEOUT' ? 'START_TIMEOUT'
        : cause.code === 'STOPPED' ? 'STOPPED' : 'START_FAILED';
      if (!retired) { fault = code; publish(); }
      try { await stop(); } catch { /* Cleanup receipt remains in snapshot. */ }
      throw error(code);
    });
    publish();
    return startPromise;
  }

  function setValue(controlId, value) {
    if (retired) return Promise.reject(error('RETIRED'));
    if (phase !== 'ready') return Promise.reject(error('NOT_READY'));
    if (!connection.connected) { uncertain(); return Promise.reject(error('OUTCOME_UNKNOWN')); }
    const control = controls.get(controlId);
    if (!control) return Promise.reject(error('INVALID_CONTROL'));
    if (!['toggle', 'button', 'value', 'number', 'slider'].includes(control.type))
      return Promise.reject(error('UNSUPPORTED_CONTROL'));
    if (!scalar(value) || (control.type === 'toggle' && value !== 0 && value !== 1)
        || (control.type === 'button' && value !== 1) || (control.min !== undefined && value < control.min)
        || (control.max !== undefined && value > control.max)) return Promise.reject(error('INVALID_VALUE'));
    if (control.step !== undefined) {
      const units=(value-(control.min ?? 0))/control.step;
      if(!Number.isFinite(units)||Math.abs(units-Math.round(units))>1e-7*Math.max(1,Math.abs(units)))
        return Promise.reject(error('INVALID_VALUE'));
    }
    if (pending.size >= MAX_PENDING || [...pending.values()].some(entry => entry.control === control)
        || nextRequest > Number.MAX_SAFE_INTEGER) return Promise.reject(error('BUSY'));
    const id = nextRequest++;
    const entry = { id, control, value, ack: deferred(), acknowledged: false, dispatched: false,
      observationRevision: control.observationRevision };
    pending.set(id, entry);
    control.requested = value; control.status = 'pending';
    const operation = Promise.resolve().then(async () => {
      let timer;
      try {
        checkpoint();
        entry.dispatched = true;
        timer = setTimeout(() => entry.ack.reject(error('OUTCOME_UNKNOWN')), timeoutMs);
        await rpc(opts => connection.executeCommand(SET, { requestId: id, name: control.target, value }, opts));
        checkpoint();
        const result = await entry.ack.promise;
        checkpoint();
        if (result >= 2n) { control.status = 'rejected'; publish(); throw error('VALUE_REJECTED'); }
        if (control.observationRevision === entry.observationRevision) {
          control.value = value; control.provenance = 'engine-reported'; control.observationRevision++;
        }
        control.status = 'accepted'; publish();
        return snapshot();
      } catch (cause) {
        if (cause.code === 'VALUE_REJECTED') throw cause;
        if (retired && phase === 'stopping') throw error('STOPPED');
        uncertain();
        throw error('OUTCOME_UNKNOWN');
      } finally { clearTimeout(timer); pending.delete(id); }
    });
    work.add(operation);
    operation.then(() => { work.delete(operation); detachWhenSettled(); },
      () => { work.delete(operation); detachWhenSettled(); });
    publish();
    return operation;
  }

  function stop() {
    if (stopPromise) return stopPromise;
    if (phase === 'closed') { detachWhenSettled(); return Promise.resolve(snapshot()); }
    retired = true; phase = 'stopping'; clearValues();
    readyWait?.reject(error('STOPPED'));
    for (const entry of pending.values()) entry.ack.reject(error('STOPPED'));
    stopPromise = Promise.resolve().then(async () => {
      await Promise.allSettled([...(startWork ? [startWork] : []), ...work]);
      if (rawCalls.size) throw error('CLEANUP_PENDING');
      if (!connection.connected && (needsStop || needsUnload)) throw error('CLEANUP_REQUIRED');
      if (needsStop) {
        await rpc(opts => connection.executeCommand(STOP, undefined, opts));
        needsStop = false;
      }
      if (needsUnload) {
        await rpc(opts => connection.unloadPlugin('trainerlib', opts));
        needsUnload = false;
      }
      if (connection.connected) await rpc(opts => connection.disconnect(opts));
      if (connection.connected) throw error('CLEANUP_REQUIRED');
      phase = 'closed'; fault = null; publish(); detachWhenSettled();
      return snapshot();
    }).catch(cause => {
      const code = cause.code === 'CLEANUP_PENDING' ? 'CLEANUP_PENDING' : 'CLEANUP_REQUIRED';
      phase = 'cleanup-required'; fault = code; publish();
      detachWhenSettled();
      throw error(code);
    });
    const attempt = stopPromise;
    attempt.then(() => detachWhenSettled(), () => { if (stopPromise === attempt) stopPromise = null; });
    publish();
    return attempt;
  }

  return Object.freeze({ start, setValue, stop, snapshot });
}

module.exports = { createTrainerSession, SessionError };
