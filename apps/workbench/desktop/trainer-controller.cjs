'use strict';

// Trusted-main orchestration only. The semantic session owns native ACKs and
// lifecycle receipts; the prepare adapter owns artifact/target admission.
const { randomUUID } = require('node:crypto');
const { createTophatServer } = require('./tophat-protocol.cjs');
const { createTrainerSession } = require('./trainerlib-session.cjs');
const { wasNotStarted } = require('./trainer-launch-proof.cjs');
const { OWN_MESSAGES } = require('./own-runtime.cjs');
const { CE_MESSAGES } = require('./ce-runtime.cjs');

// Only explicitly known preparation codes cross the main/renderer boundary.
// Messages are fixed here; neither tool output nor native exceptions are text.
const PREPARE_MESSAGES = Object.freeze(Object.fromEntries([
  [['GAME_NOT_RUNNING'], 'Start the selected game, then start the trainer.'],
  [['DATAPACK_SYNC_ACTIVE'], 'Wait for downloads to finish before starting a trainer.'],
  [['GAME_VERSION_UNSUPPORTED', 'PROCESS_ARCHITECTURE_UNSUPPORTED', 'BINARY_ARCHITECTURE'],
    'This game version or architecture is unsupported. Select a compatible trainer.'],
  [['GAME_NOT_INSTALLED', 'INSTALL_AMBIGUOUS', 'STEAM_UNAVAILABLE', 'STEAM_METADATA_INVALID'],
    'The selected game installation could not be identified. Check the selected store and installation.'],
  [['PROCESS_AMBIGUOUS', 'PROCESS_ENUMERATION_INCOMPLETE', 'DISCOVERY_INCOMPLETE', 'GAME_EXECUTABLE_INVALID',
    'GAME_VERSION_UNAVAILABLE', 'INPUT_CHANGED', 'TARGET_CHANGED'],
    'The exact running game identity could not be confirmed. Check the game and retry discovery.'],
  [['RUNTIME_MISSING', 'RUNTIME_INVALID', 'HOST_MISSING', 'HOST_INVALID'],
    'Local native runtime is missing or invalid. Repair the local installation.'],
  [['UNSAFE_PATH'], 'A local input failed safety checks. Repair the local installation.'],
  [['PREVIOUS_SESSION_UNCERTAIN'], 'Previous cleanup is unconfirmed. Close the game and restart Tweakloom before starting again.'],
  [['GAME_RESTART_REQUIRED'], 'Restart the game before starting another trainer session in its process.'],
  [['HOSTING_UNSUPPORTED','ACTIVATION_FLAGS_INVALID','ACTIVATION_FLAGS_UNSUPPORTED'],
    'This trainer requires unsupported hosting options. Select a compatible trainer.'],
  [['PLATFORM_UNSUPPORTED'], 'Start trainer currently supports Steam installations only. Select the Steam store for this game.'],
  // Several mods on one game (trainer-group.cjs): every mod runs on one game process.
  [['GAME_PROCESS_CHANGED'], 'The game restarted. Stop its other mods first, then start again.'],
  // A trainer package the owner added (Trainers/<title>/<mod>/), re-checked as it is read.
  [['MOD_NOT_ACKNOWLEDGED'], 'Confirm that you want to run this trainer first.'],
  [['MOD_CHANGED'], 'This trainer’s files changed since you added or confirmed it. Check it again on the game page.'],
  [['MOD_UNAVAILABLE', 'MOD_FORMAT'], 'This trainer package could not be read. Check it on the game page.'],
  [['BINARY_QUARANTINED'], 'This trainer DLL is marked quarantined. Contact its publisher for a verified replacement.'],
  [['INVALID_PLAN', 'INVALID_ID', 'INDEX_UNAVAILABLE', 'INDEX_INVALID', 'INDEX_SCHEMA',
    'TITLE_NOT_FOUND', 'VARIANT_NOT_FOUND', 'TRAINER_UNAVAILABLE', 'SOURCE_UNAVAILABLE', 'SOURCE_INVALID',
    'SOURCE_ID_MISMATCH', 'SOURCE_INDEX_MISMATCH', 'LOADER_UNSUPPORTED', 'HASH_UNAVAILABLE', 'BINARY_MISSING',
    'BINARY_UNAVAILABLE', 'BINARY_HASH_MISMATCH', 'BINARY_INVALID_PE',
    'CONTROLS_UNAVAILABLE', 'CONTROLS_INVALID', 'GAME_METADATA_INVALID', 'TRAINER_BROKEN', 'TOOL_FAILED'],
    'Selected trainer metadata could not be prepared. Refresh the local library and select a supported trainer.'],
].flatMap(([codes, message]) => codes.map(code => [code, message]))));
// Owner-local engine admission (own-runtime.cjs): its own codes only, so the
// trainerlib messages above are never replaced.
const OWN_START_MESSAGES = Object.freeze({
  ...Object.fromEntries(Object.entries(OWN_MESSAGES).filter(([code]) => code.startsWith('OWN_'))),
  SCRIPT_FAILED: 'The trainer’s Lua script failed. Its values were put back where possible.',
});
// A Cheat Engine table mod (ce-runtime.cjs): its own start codes only.
const CE_START_MESSAGES = Object.freeze(
  Object.fromEntries(Object.entries(CE_MESSAGES).filter(([code]) => code.startsWith('CE_'))));
// Engines that run through a session the controller opens itself (no
// loopback server or launched host): the owner's Lua host and Cheat Engine.
const SESSION_ENGINES = Object.freeze(['own', 'ce']);
const OWN_CONTROL = /^mod:[A-Za-z0-9_-]{1,80}:[0-9a-f]{24}$/;
const MESSAGES = Object.freeze({
  ...PREPARE_MESSAGES,
  ...OWN_START_MESSAGES,
  ...CE_START_MESSAGES,
  UNRESOLVED: 'This value is not in the game’s memory right now. Try again in game.',
  // Another running mod's change is in effect there; detail names that mod and control.
  IN_USE: 'Another running trainer changes this too.',
  INVALID_REQUEST: 'Trainer request is invalid. Select a title, store and supported control.',
  INVALID_CONTROL: 'This control does not belong to the active trainer.',
  INVALID_VALUE: 'Choose a value within the supported control limits.',
  UNSUPPORTED_CONTROL: 'This control is unavailable in the native runtime.',
  BUSY: 'A trainer operation is already active. Stop it before starting another.',
  NOT_READY: 'Start the selected trainer and wait for native readiness.',
  NATIVE_START_FAILED: 'Trainer startup failed. Check the game and local runtime, then retry.',
  START_TIMEOUT: 'Trainer startup timed out. Check the game and local runtime.',
  CONNECTION_LOST: 'Native trainer connection was lost. Stop the trainer and check cleanup status.',
  VALUE_REJECTED: 'Native engine rejected this value. Check the supported control limits.',
  STOPPED: 'Trainer operation stopped before completion.',
  CLEANUP_REQUIRED: 'Native cleanup is unconfirmed. Close the game and restart Tweakloom before starting again.',
  CLOSED: 'The native controller has shut down.',
});
class ControllerError extends Error {
  constructor(code, snapshot, detail) {
    super(MESSAGES[code]); this.name = 'ControllerError'; this.code = code;
    if (snapshot) this.snapshot = snapshot;
    if (detail) this.detail = detail;
  }
}
const CONTROL_ID = /^(?:ref:[1-9][0-9]{0,19}:[A-Za-z0-9:_-]+|mod:[A-Za-z0-9_-]{1,80}:[0-9a-f]{24})$/;
// The mod (and, when known, its control) whose change is in effect: IDs only.
const coveredBy = value => holderOf({ holder: value });
function holderOf(cause) {
  try {
    const holder = cause?.holder;
    if (typeof holder?.modId !== 'string' || holder.modId.length > 48 || !/^[a-z0-9]+(?:-[a-z0-9]+)*$/.test(holder.modId))
      return null;
    return typeof holder.controlId === 'string' && holder.controlId.length <= 160 && CONTROL_ID.test(holder.controlId)
      ? { modId: holder.modId, controlId: holder.controlId } : { modId: holder.modId };
  } catch { return null; }
}
const clone = value => structuredClone(value);
function deferred() {
  let resolve, reject;
  const promise = new Promise((yes, no) => { resolve = yes; reject = no; });
  promise.catch(() => {});
  return { promise, resolve, reject };
}
function packet(input, keys) {
  try {
    if (!input || typeof input !== 'object' || Array.isArray(input)
        || Object.getPrototypeOf(input) !== Object.prototype) return null;
    const actual = Reflect.ownKeys(input);
    if (actual.length !== keys.length || actual.some(key => !keys.includes(key))) return null;
    const descriptors = keys.map(key => Object.getOwnPropertyDescriptor(input, key));
    if (descriptors.some(d => !d || !Object.hasOwn(d, 'value'))) return null;
    return Object.fromEntries(keys.map((key, i) => [key, descriptors[i].value]));
  } catch { return null; }
}
function errorCode(cause) {
  try { const code = cause?.code; return typeof code === 'string' ? code : ''; } catch { return ''; }
}
const id = (value, max) => typeof value === 'string' && value.length > 0 && value.length <= max
  && /^[A-Za-z0-9:_-]+$/.test(value) && !['__proto__', 'prototype', 'constructor'].includes(value);
const scalar = value => typeof value === 'number' && Number.isFinite(value);
const receipts = () => ({ required: false, restoration: 'unverified', engineStopped: true,
  pluginUnloaded: true, transportDisconnected: true, hostRetired: true });
// Only the owner's own binding ID and the observed build cross with an error.
function detailOf(cause) {
  try {
    const detail = {}, source = cause?.detail;
    if (typeof source?.binding === 'string' && /^[a-z0-9]+(?:-[a-z0-9]+)*$/.test(source.binding)
        && source.binding.length <= 64) detail.binding = source.binding;
    if (typeof source?.build === 'string' && /^[0-9]{1,10}$/.test(source.build)) detail.build = source.build;
    // Code-first Lua problems (own-runtime problemsOf), copied field by field.
    if (Array.isArray(source?.problems)) {
      const problems = source.problems.slice(0, 64).filter(row => row && typeof row === 'object').map(row => ({
        line: Number.isInteger(row.line) && row.line > 0 && row.line < 1000000 ? row.line : null,
        code: typeof row.code === 'string' && /^[a-z_]{1,40}$/.test(row.code) ? row.code : 'problem',
        message: typeof row.message === 'string' && /^[^\u0000-\u001f\u007f]{0,200}$/.test(row.message) ? row.message : '' }));
      if (problems.length) detail.problems = problems;
    }
    return Object.keys(detail).length ? detail : null;
  } catch { return null; }
}
// Always-on start timing (monotonic). Fixed phase names and durations only.
function phaseClock() {
  const started = performance.now(); let last = started; const phases = [];
  return { phases,
    mark(name) {
      const now = performance.now();
      if (phases.length < 32) phases.push({ phase: name, ms: Math.round((now - last) * 10) / 10 });
      last = now;
    },
    total: () => Math.round((performance.now() - started) * 10) / 10 };
}

// nextGeneration: a group of controllers (trainer-group.cjs, one per mod)
// shares one counter so generation IDs stay unique across mods.
function createNativeController({ prepare, prepareOwn, prepareCe, createServer = createTophatServer,
  createSession = createTrainerSession, onChanged, timeoutMs = 5000, nextGeneration } = {}) {
  if (typeof prepare !== 'function') throw new TypeError('Trusted prepare adapter is required');
  if ((prepareOwn !== undefined && typeof prepareOwn !== 'function')
      || (prepareCe !== undefined && typeof prepareCe !== 'function')
      || typeof createServer !== 'function' || typeof createSession !== 'function'
      || (onChanged !== undefined && typeof onChanged !== 'function')
      || (nextGeneration !== undefined && typeof nextGeneration !== 'function')
      || !Number.isInteger(timeoutMs) || timeoutMs < 1 || timeoutMs > 180000)
    throw new TypeError('Invalid native controller configuration');
  let revision = 0, generation = 0, active = null, shuttingDown = false, shutdownPromise;
  // step: coarse startup progress while phase is 'starting' (preparing ->
  // launching -> attaching), otherwise null. Display only; never authority.
  let current = { schema: 1, revision, generation: 0, phase: 'idle', step: null, titleId: null, variantId: null,
    ready: false, controls: [], error: null, cleanup: receipts() };
  const state = () => clone(current);
  const error = code => new ControllerError(code, state());
  const deadline = operation => new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new ControllerError('START_TIMEOUT')), timeoutMs);
    Promise.resolve(operation).then(value => { clearTimeout(timer); resolve(value); },
      cause => { clearTimeout(timer); reject(cause); });
  });
  function publish(g, phase, code = null) {
    if (g && active !== g) return;
    const source = g?.semantic;
    const ready = phase === 'ready' && !g.retired && source?.ready === true;
    const controls = (g?.metadata ?? []).map(meta => {
      const control = source?.controls?.find(c => c.id === meta.id);
      // 'changed' (the game moved it) and 'unresolved' (not in memory now)
      // come only from the owner-local engine, whose values are memory reads.
      const known = ready && scalar(control?.value)
        && ['accepted', 'observed', 'pending', 'rejected', 'changed'].includes(control.status);
      return { ...meta, value: known ? control.value : null,
        status: ready && ['unknown', 'pending', 'accepted', 'observed', 'rejected', 'changed', 'unresolved']
          .includes(control?.status) ? control.status : 'unknown',
        requested: ready && scalar(control?.requested) ? control.requested : null,
        provenance: known && ['engine-reported', 'memory-read'].includes(control.provenance)
          ? control.provenance : 'none',
        // Own engine only: the host keeps re-applying this value.
        ...(typeof control?.held === 'boolean' ? { held: ready && control.held } : {}),
        // Own engine only: another running mod's later write covers this
        // control (IDs only); a held value then pauses until it is undone.
        ...(typeof control?.paused === 'boolean' ? { paused: ready && control.paused } : {}),
        ...(ready && coveredBy(control?.coveredBy) ? { coveredBy: coveredBy(control.coveredBy) } : {}) };
    });
    current = { schema: 1, revision: ++revision, generation: g?.id ?? 0, phase,
      step: phase === 'starting' ? g?.step ?? null : null, titleId: g?.titleId ?? null,
      variantId: g?.variantId ?? null, ready, controls,
      error: code ? { code, message: MESSAGES[code], ...(g?.detail ? { detail: { ...g.detail } } : {}) } : null,
      cleanup: { ...(g?.cleanup ?? receipts()), required: phase === 'cleanup-required', restoration: 'unverified' } };
    if (onChanged) {
      try { Promise.resolve(onChanged(state())).catch(() => {}); } catch { /* Observer only. */ }
    }
  }
  function retire(g) { g.retired = true; g.cancel.reject(new ControllerError('STOPPED')); g.waitAbort.abort(); }
  function advance(g, step) {
    if (active !== g || g.retired || current.phase !== 'starting' || g.step === step) return;
    g.step = step; publish(g, 'starting');
  }
  // Diagnostic only: the trusted preparation context persists the latest
  // start's phase durations. Never awaited; failures cannot affect a session.
  function reportTimings(g, outcome) {
    if (g.timingsReported) return;
    g.timingsReported = true;
    try {
      const record = g.context?.recordTimings;
      if (typeof record !== 'function') return;
      Promise.resolve(record({ outcome, totalMs: g.clock.total(), phases: g.clock.phases.slice() })).catch(() => {});
    } catch { /* Observer only. */ }
  }
  function semantic(g, snapshot) {
    if (active !== g || g.retired || !snapshot || !Number.isSafeInteger(snapshot.revision)
        || snapshot.revision <= g.semanticRevision) return;
    g.semanticRevision = snapshot.revision;
    // Copy before publishing: callers and observer callbacks never hold aliases.
    g.semantic = clone(snapshot);
    if (snapshot.phase === 'cleanup-required' || snapshot.phase === 'closed') {
      g.failure = 'CONNECTION_LOST'; g.uncertain = true; retire(g);
      publish(g, 'stopping', 'CONNECTION_LOST');
      void cleanup(g);
      return;
    }
    // An own session that was ready and can no longer act (its Lua failed or a
    // write's outcome is unknown) restores now. Startup failures are reported
    // by start() itself, with the owner's code.
    if (SESSION_ENGINES.includes(g.engine) && g.started && snapshot.phase === 'failed') {
      const lua = snapshot.error?.code === 'SCRIPT_FAILED';
      g.failure = lua ? 'SCRIPT_FAILED' : 'CONNECTION_LOST'; g.uncertain = !lua; retire(g);
      publish(g, 'stopping', g.failure);
      void cleanup(g);
      return;
    }
    publish(g, snapshot.ready === true && snapshot.phase === 'ready' ? 'ready' : 'starting',
      snapshot.error?.code === 'VALUE_REJECTED' ? 'VALUE_REJECTED' : null);
  }
  function nativeExit(g) {
    g.hostExited = true;
    if (active !== g || g.retired || g.done) return;
    g.failure = 'CONNECTION_LOST';
    // Exit proves containment only; it cannot prove native stop/unload receipts.
    if (g.session) g.uncertain = true;
    retire(g); publish(g, 'stopping', 'CONNECTION_LOST');
    // Revoke transport immediately; never wait for commands to a dead process.
    void closeServer(g);
    void cleanup(g);
  }
  function closeServer(g) {
    if (!g.serverClosing) {
      g.serverClosing = Promise.resolve().then(() => deadline(g.server.close())).then(() => true,
        () => { g.cleanupFailed = true; return false; });
    }
    return g.serverClosing;
  }
  function readReceipts(g, snapshot) {
    g.semantic = clone(snapshot);
    const c = snapshot?.cleanup;
    g.cleanup.engineStopped = c?.engineStopped === true;
    g.cleanup.pluginUnloaded = c?.pluginUnloaded === true;
    g.cleanup.transportDisconnected = c?.transportDisconnected === true;
    return snapshot?.phase === 'closed' && !snapshot.ready && !c?.required
      && g.cleanup.engineStopped && g.cleanup.pluginUnloaded && g.cleanup.transportDisconnected;
  }
  async function finishCleanup(g) {
    if (g.finishing) return g.finishing;
    g.finishing = (async () => {
      let clean = !g.uncertain;
      if (g.session) {
        try { clean = readReceipts(g, await deadline(g.session.stop())) && clean; }
        catch { clean = false;
          try { readReceipts(g, g.session.snapshot()); } catch { /* Unknown receipt. */ }
        }
      } else if (g.connection) {
        try {
          if (g.connection.connected) await deadline(g.connection.disconnect({ timeoutMs }));
          g.cleanup.transportDisconnected = g.connection.connected === false;
          clean = g.cleanup.transportDisconnected && clean;
        } catch { clean = false; }
      }
      if (g.host) {
        try {
          const receipt = await deadline(g.host.close());
          g.cleanup.hostRetired = receipt?.retired === true;
          clean = g.cleanup.hostRetired && clean;
        } catch { clean = false; }
      } else if (g.launchInvoked) { g.cleanup.hostRetired = false; clean = false; }
      if (g.server) {
        clean = await closeServer(g) && clean;
      }
      clean = clean && !g.cleanupFailed;
      let phase = clean ? (g.stopRequested || !g.failure ? 'closed' : 'failed') : 'cleanup-required';
      publish(g, phase, clean ? (g.stopRequested ? null : g.failure) : 'CLEANUP_REQUIRED');
      if (g.context && !g.finished) {
        g.finished = true;
        try { await deadline(g.context.finish({ clean, snapshot: state() })); }
        catch { clean = false; phase = 'cleanup-required'; publish(g, phase, 'CLEANUP_REQUIRED'); }
      }
      g.done = true; g.fenced = !clean;
      return state();
    })();
    // Event-owned cleanup must handle rejections even without a public caller.
    g.finishing.catch(() => {});
    return g.finishing;
  }
  function cleanup(g) {
    if (g.cleaning) return g.cleaning;
    retire(g);
    g.cleaning = (async () => {
      // A timeout never cancels trusted preparation/launch. Fence now and retain
      // exact ownership until the original promise settles, then finish once.
      const settled = Promise.resolve(g.setup).then(() => true, () => true);
      try { await deadline(settled); }
      catch {
        g.cleanupFailed = true; g.fenced = true;
        publish(g, 'cleanup-required', 'CLEANUP_REQUIRED');
        settled.then(() => finishCleanup(g)).catch(() => {});
        return state();
      }
      return finishCleanup(g);
    })();
    g.cleaning.catch(() => {});
    return g.cleaning;
  }
  // The owner-local engine: no server, launch or in-game component. The
  // session spawns the owner host itself and reports the same receipts.
  async function startOwn(g, context) {
    if (!context || context.engine !== g.engine || typeof context.open !== 'function'
        || typeof context.finish !== 'function' || !Array.isArray(context.plan?.controls)
        || context.plan.titleId !== g.titleId || context.plan.variantId !== g.variantId)
      throw new ControllerError('RUNTIME_MISSING');
    const plan = clone(context.plan);
    g.session = await context.open({ timeoutMs, onChange: snapshot => semantic(g, snapshot) });
    g.clock.mark('own.open');
    if (g.retired) return;
    advance(g, 'attaching');
    g.metadata = plan.controls.map(c => {
      const metadata = { id: c.id, name: c.name, type: c.type };
      for (const field of ['min', 'max', 'step']) if (scalar(c[field])) metadata[field] = c[field];
      return metadata;
    });
    // Nothing is loaded into the game, so there is no plugin to unload.
    g.cleanup.engineStopped = false; g.cleanup.transportDisconnected = false;
    const starting = Promise.resolve(g.session.start());
    starting.catch(() => {});
    await Promise.race([starting, g.cancel.promise]);
    g.clock.mark('ready');
    if (g.retired) return;
    semantic(g, g.session.snapshot());
    if (!current.ready) throw new ControllerError('NATIVE_START_FAILED');
    g.started = true;
    reportTimings(g, 'ready');
  }
  async function start(input) {
    // engine is optional: absent means the third-party trainerlib engine.
    const request = packet(input, ['titleId', 'variantId']) ?? packet(input, ['titleId', 'variantId', 'engine']);
    if (!request || !id(request.titleId, 128)
        || !/^[a-z0-9]+(?:-[a-z0-9]+)*$/.test(request.titleId)
        || typeof request.variantId !== 'string' || !/^[1-9][0-9]{0,19}$/.test(request.variantId)
        || (request.engine !== undefined && !['trainerlib', 'own', 'ce'].includes(request.engine)))
      throw error('INVALID_REQUEST');
    const { titleId, variantId } = request;
    const engine = request.engine ?? 'trainerlib';
    if (shuttingDown) throw error('CLOSED');
    if ((engine === 'own' && !prepareOwn) || (engine === 'ce' && !prepareCe)) throw error('RUNTIME_MISSING');
    if (active?.fenced || current.phase === 'cleanup-required') throw error('CLEANUP_REQUIRED');
    if (active && !active.done) throw error('BUSY');
    const next = nextGeneration ? nextGeneration() : generation + 1;
    if (!Number.isSafeInteger(next) || next <= generation) throw error('INVALID_REQUEST');
    generation = next;
    const g = { id: generation, titleId, variantId, engine, cancel: deferred(), waitAbort: new AbortController(),
      cleanup: receipts(), semanticRevision: -1, metadata: [], retired: false, done: false, clock: phaseClock(),
      step: 'preparing', detail: null };
    active = g;
    g.setup = Promise.resolve().then(async () => {
      const context = await (engine === 'own' ? prepareOwn : engine === 'ce' ? prepareCe : prepare)(titleId, variantId);
      g.context = context;
      g.clock.mark('prepare');
      if (g.retired) return;
      advance(g, 'launching');
      if (SESSION_ENGINES.includes(engine)) return startOwn(g, context);
      if (!context || typeof context.launch !== 'function' || typeof context.finish !== 'function'
          || !context.target || context.plan?.titleId !== titleId || context.plan?.variantId !== variantId)
        throw new ControllerError('RUNTIME_MISSING');
      const plan = clone(context.plan);
      const options = { processId: context.target.processId, gameVersion: context.target.gameVersion,
        pluginPath: context.pluginPath, trainerDllPath: context.trainerDllPath,
        onPhase: name => g.clock.mark('native.' + name) };
      g.server = await createServer();
      g.clock.mark('server');
      if (g.retired) return;
      const clientId = randomUUID(), trainerSessionId = randomUUID();
      // Register before launch, including an immediate rejection handler.
      const waiting = Promise.resolve(g.server.waitForSession(clientId, timeoutMs, g.waitAbort.signal));
      waiting.catch(() => {});
      g.launchInvoked = true; g.cleanup.hostRetired = false;
      try { g.host = await context.launch({ port: g.server.port, clientId, trainerSessionId }); }
      catch (cause) {
        // Only an in-process trusted pre-spawn proof can remove this obligation.
        if (wasNotStarted(cause)) { g.launchInvoked = false; g.cleanup.hostRetired = true; }
        throw cause;
      }
      g.clock.mark('launch');
      advance(g, 'attaching');
      if (!g.host || typeof g.host.close !== 'function' || !g.host.exited
          || typeof g.host.exited.then !== 'function') throw new ControllerError('NATIVE_START_FAILED');
      const exited = Promise.resolve(g.host.exited).then(() => {
        nativeExit(g); throw new ControllerError('CONNECTION_LOST');
      }, () => { nativeExit(g); throw new ControllerError('CONNECTION_LOST'); });
      exited.catch(() => {});
      if (g.retired) return;
      g.connection = await Promise.race([waiting, exited, g.cancel.promise]);
      g.clock.mark('connect');
      g.cleanup.transportDisconnected = false;
      if (g.retired) return;
      g.session = createSession({ connection: g.connection, plan, timeoutMs,
        onChange: snapshot => semantic(g, snapshot) });
      g.metadata = g.session.snapshot().controls.map(c => {
        const metadata={id:c.id,name:c.name,type:c.type};
        const canonical=plan.controls.find(control=>control.id===c.id);
        for(const field of ['min','max','step']) {
          const value=field==='step'?canonical?.step:canonical?.bounds?.[field] ?? canonical?.[field];
          if(scalar(value))metadata[field]=value;
        }
        return metadata;
      });
      g.cleanup.engineStopped = false; g.cleanup.pluginUnloaded = false;
      const starting = Promise.resolve(g.session.start(options));
      starting.catch(() => {});
      await Promise.race([starting, exited, g.cancel.promise]);
      g.clock.mark('ready');
      if (g.retired) return;
      semantic(g, g.session.snapshot());
      if (!current.ready) throw new ControllerError('NATIVE_START_FAILED');
      reportTimings(g, 'ready');
    }).catch(cause => {
      // A caller's stop must not erase a pre-existing durable cleanup fence.
      if (errorCode(cause) === 'PREVIOUS_SESSION_UNCERTAIN') g.uncertain = true;
      throw cause;
    });
    publish(g, 'starting');
    try {
      await deadline(Promise.race([g.setup, g.cancel.promise]));
      if (g.retired) throw new ControllerError('STOPPED');
      return state();
    } catch (cause) {
      if (!g.stopRequested && !g.failure) {
        const code = errorCode(cause);
        const own = (g.engine === 'own' && Object.hasOwn(OWN_START_MESSAGES, code))
          || (g.engine === 'ce' && Object.hasOwn(CE_START_MESSAGES, code));
        g.failure = own || Object.hasOwn(PREPARE_MESSAGES, code) || code === 'START_TIMEOUT' ? code : 'NATIVE_START_FAILED';
        if (own) g.detail = detailOf(cause);
      }
      reportTimings(g, g.stopRequested ? 'STOPPED' : g.failure || 'NATIVE_START_FAILED');
      await cleanup(g);
      throw error(g.stopRequested ? 'STOPPED' : g.fenced ? 'CLEANUP_REQUIRED' : g.failure);
    }
  }
  async function setValue(input) {
    // hold (own engine only): true keeps the value applied, false releases it.
    // share (own engine only): write over another running mod's change anyway.
    const request = packet(input, ['controlId', 'value']) ?? packet(input, ['controlId', 'value', 'hold'])
      ?? packet(input, ['controlId', 'value', 'share']) ?? packet(input, ['controlId', 'value', 'hold', 'share']);
    if (!request || !id(request.controlId, 160)
        || !(/^ref:[1-9][0-9]{0,19}:[A-Za-z0-9:_-]+$/.test(request.controlId) || OWN_CONTROL.test(request.controlId))
        || !scalar(request.value) || (request.hold !== undefined && typeof request.hold !== 'boolean')
        || (request.share !== undefined && typeof request.share !== 'boolean'))
      throw error('INVALID_REQUEST');
    const { controlId, value, hold, share } = request;
    if (shuttingDown) throw error('CLOSED');
    const g = active;
    if (g?.fenced || current.phase === 'cleanup-required') throw error('CLEANUP_REQUIRED');
    if (!g || g.retired || !current.ready) throw error('NOT_READY');
    // hold: own and Cheat Engine (freeze); share: own only (its host checks claims).
    if ((hold !== undefined && !SESSION_ENGINES.includes(g.engine)) || (share !== undefined && g.engine !== 'own'))
      throw error('INVALID_REQUEST');
    const options = { ...(hold !== undefined ? { hold } : {}), ...(share !== undefined ? { share } : {}) };
    try {
      await (Object.keys(options).length ? g.session.setValue(controlId, value, options) : g.session.setValue(controlId, value));
      if (active !== g || g.retired) throw error('STOPPED');
      return state();
    } catch (cause) {
      if (g.stopRequested || active !== g) throw error('STOPPED');
      const recognized = ['INVALID_CONTROL', 'INVALID_VALUE', 'UNSUPPORTED_CONTROL', 'BUSY', 'VALUE_REJECTED', 'NOT_READY',
        'UNRESOLVED'];
      const code = errorCode(cause);
      if (code === 'IN_USE' && g.engine === 'own') throw new ControllerError('IN_USE', state(), holderOf(cause) ?? undefined);
      if (recognized.includes(code)) throw error(code);
      // A failed own Lua script wrote nothing for this request; restoration runs
      // from the host's journal and is not uncertain because of it.
      if (code === 'SCRIPT_FAILED' && g.engine === 'own') {
        g.failure ??= 'SCRIPT_FAILED';
        await cleanup(g);
        throw error(g.fenced ? 'CLEANUP_REQUIRED' : 'SCRIPT_FAILED');
      }
      g.failure = 'CONNECTION_LOST'; g.uncertain = true;
      await cleanup(g);
      throw error('CLEANUP_REQUIRED');
    }
  }
  function stop() {
    const g = active;
    if (!g) {
      if (current.phase !== 'closed') publish(null, 'closed');
      return Promise.resolve(state());
    }
    if (g.done) return Promise.resolve(state());
    if (!g.stopRequested) {
      g.stopRequested = true; retire(g); publish(g, 'stopping');
    }
    return cleanup(g);
  }
  function shutdown() {
    if (!shutdownPromise) { shuttingDown = true; shutdownPromise = stop(); }
    return shutdownPromise;
  }
  // Main only. A stale denied IPC response cannot retire a newer user's session.
  async function stopGeneration(value) {
    if (!Number.isSafeInteger(value) || value < 0) throw error('INVALID_REQUEST');
    return active?.id === value ? stop() : state();
  }
  return Object.freeze({ state, start, setValue, stop, stopGeneration, shutdown });
}

module.exports = { createNativeController, ControllerError };
