'use strict';

// Trusted-main orchestration of several mods on one game (multi-mod phase B).
// Each mod runs in its own lane: an unchanged single-session controller
// (trainer-controller.cjs) with its own cleanup record (process-fence.cjs), so
// stopping one mod restores only that mod. The group keeps one game at a time,
// routes each control request to the mod that owns the control, merges the
// running mods' shortcut contexts, and publishes one snapshot: the
// single-session fields (so existing consumers keep working) plus mods[].
const { createNativeController, ControllerError } = require('./trainer-controller.cjs');

const MOD_ID = /^[a-z0-9]+(?:-[a-z0-9]+)*$/;
// The selected store's third-party trainer.
const LIBRARY = Object.freeze({ trainerlib: 'store-trainer' });
// Old added folders may already use the library ID. Give those sessions a
// distinct lane, while keeping their folder IDs and saved control IDs intact.
const LEGACY_ADDED_LANE = 'added:store-trainer';
// An added mod runs on the engine of its format; Cheat Engine tables only as added mods.
const ENGINES = Object.freeze(['trainerlib', 'own', 'ce']);
const ACTIVE = Object.freeze(['starting', 'ready', 'stopping', 'cleanup-required']);
const CONTROL = /^(?:ref:[1-9][0-9]{0,19}:[A-Za-z0-9:_-]+|mod:[A-Za-z0-9_-]{1,80}:[0-9a-f]{24})$/;
const GROUP_MESSAGES = Object.freeze({
  OTHER_GAME_RUNNING: 'Trainers are running in another game. Stop them first.',
  GAME_PROCESS_CHANGED: 'The game restarted. Stop its other trainers first, then start again.',
});

const clone = value => structuredClone(value);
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
// The first key list that matches the input exactly, among required + optional subsets.
function shaped(input, required, optional) {
  const present = optional.filter(key => {
    try { return input && typeof input === 'object' && Object.hasOwn(input, key); } catch { return false; }
  });
  return packet(input, [...required, ...present]);
}
const modId = value => typeof value === 'string' && value.length <= 48 && MOD_ID.test(value);
const isLaneId = value => modId(value) || value === LEGACY_ADDED_LANE;
const addedLane = id => id === LIBRARY.trainerlib ? LEGACY_ADDED_LANE : id;
// The Lua host reports the added folder ID of a conflicting trainer.
const laneHolder = holder => holder?.modId === LIBRARY.trainerlib
  ? { ...holder, modId: LEGACY_ADDED_LANE } : holder;
const failure = (code, snapshot, detail) => {
  const error = new ControllerError(code, snapshot, detail);
  if (GROUP_MESSAGES[code]) error.message = GROUP_MESSAGES[code];
  return error;
};

// prepare: the library trainer for the selected store.
// prepareAdded(titleId, variantId, modId, engine): a mod the owner added; main
// checks that the mod's own format runs on that engine.
function createTrainerGroup({ prepare, prepareAdded, createServer, createSession, onChanged,
  timeoutMs = 5000, shortcuts } = {}) {
  if (typeof prepare !== 'function'
      || (prepareAdded !== undefined && typeof prepareAdded !== 'function')
      || (onChanged !== undefined && typeof onChanged !== 'function')
      || (shortcuts !== undefined && (typeof shortcuts?.setContext !== 'function')))
    throw new TypeError('Invalid trainer group configuration');
  let generation = 0, latest = 0, revision = -1, lastChanged = null, shuttingDown = false;
  const lanes = new Map();
  // Running mods' shortcut contexts, merged for the one shortcut helper.
  const contexts = new Map();
  // Where each prepared DLL trainer runs: 'external' (beside the game) or
  // 'game' (inside it, one per game process). Own mods inject nothing (null).
  const hostings = new Map();
  let current = null;

  function state() { return clone(current); }

  // The library trainer comes first. Added trainers sort by display name, then folder name.
  const rank = id => id === LIBRARY.trainerlib ? 0 : 1;
  const compare = (a, b) => (a < b ? -1 : a > b ? 1 : 0);
  const nameOf = id => contexts.get(id)?.name ?? '';
  const ordered = ids => [...ids].sort((a, b) => rank(a) - rank(b) || compare(nameOf(a), nameOf(b)) || compare(a, b));

  function merged() {
    if (!contexts.size) return null;
    const ids = ordered(contexts.keys()), first = contexts.get(ids[0]);
    const seen = new Set(), controls = [];
    for (const id of ids) {
      for (const control of contexts.get(id).plan.controls) {
        if (!seen.has(control.id)) { seen.add(control.id); controls.push(control); }
      }
    }
    return { plan: { ok: true, titleId: first.plan.titleId, variantId: first.plan.variantId, controls },
      target: { processId: first.target.processId, creationTime: first.target.creationTime } };
  }
  async function refreshShortcuts() {
    if (!shortcuts) return null;
    return shortcuts.setContext(merged());
  }

  // Wraps a lane's preparation: one game process for every running mod, and
  // the merged shortcut context while the mod runs.
  function wrap(id, prepareMod) {
    return async (titleId, variantId) => {
      const context = await prepareMod(titleId, variantId);
      const target = context?.target;
      for (const [other, seen] of contexts) {
        if (other !== id && (seen.target.processId !== target?.processId
            || seen.target.creationTime !== target?.creationTime)) {
          // Nothing attached yet: release this mod's admission before refusing.
          try { await context?.finish?.({ clean: true, snapshot: { phase: 'failed' } }); } catch { /* Refused anyway. */ }
          throw failure('GAME_PROCESS_CHANGED');
        }
      }
      const mode = context?.plan?.hosting?.mode;
      hostings.set(id, ['external', 'game'].includes(mode) ? mode : null);
      contexts.set(id, { plan: context.plan, target: { processId: target.processId, creationTime: target.creationTime },
        name: typeof context.plan?.modName === 'string' ? context.plan.modName : '' });
      await refreshShortcuts();
      return { ...context, finish: async result => {
        contexts.delete(id);
        const status = await refreshShortcuts();
        const retired = status?.reason !== 'cleanup-unconfirmed';
        await context.finish({ ...result, clean: result?.clean === true && retired });
        if (!retired) throw new Error('Native shortcut cleanup is unconfirmed');
      } };
    };
  }

  function lane(id, addedId) {
    if (!lanes.has(id)) {
      const engines = addedId === undefined ? { prepare } : {
        prepare: (titleId, variantId) => prepareAdded(titleId, variantId, addedId, 'trainerlib'),
        prepareOwn: (titleId, variantId) => prepareAdded(titleId, variantId, addedId, 'own'),
        prepareCe: (titleId, variantId) => prepareAdded(titleId, variantId, addedId, 'ce') };
      const controller = createNativeController({
        prepare: wrap(id, engines.prepare), ...(engines.prepareOwn ? { prepareOwn: wrap(id, engines.prepareOwn) } : {}),
        ...(engines.prepareCe ? { prepareCe: wrap(id, engines.prepareCe) } : {}),
        ...(createServer ? { createServer } : {}), ...(createSession ? { createSession } : {}),
        timeoutMs, nextGeneration: () => { latest = ++generation; return latest; },
        onChanged: () => changed(id),
      });
      lanes.set(id, { controller, engine: null });
    }
    return lanes.get(id);
  }

  function changed(id) {
    lastChanged = id;
    current = composite();
    if (onChanged) {
      try { Promise.resolve(onChanged(state())).catch(() => {}); } catch { /* Observer only. */ }
    }
  }

  function composite() {
    const rows = [...lanes].map(([id, entry]) => ({ id, engine: entry.engine, snapshot: entry.controller.state() }))
      .filter(row => row.snapshot.generation > 0);
    const active = rows.filter(row => ACTIVE.includes(row.snapshot.phase));
    const last = rows.find(row => row.id === lastChanged) ?? null;
    const shown = active.length ? active : last ? [last] : [];
    const has = phase => active.some(row => row.snapshot.phase === phase);
    const phase = has('ready') ? 'ready' : has('cleanup-required') ? 'cleanup-required'
      : has('starting') ? 'starting' : has('stopping') ? 'stopping' : last?.snapshot.phase ?? 'idle';
    const starting = active.filter(row => row.snapshot.phase === 'starting')
      .sort((a, b) => b.snapshot.generation - a.snapshot.generation)[0];
    const game = shown[0]?.snapshot ?? null;
    const cleanups = shown.map(row => row.snapshot.cleanup);
    const all = key => cleanups.every(cleanup => cleanup[key] === true);
    return {
      schema: 1, revision: ++revision, generation: latest, phase,
      step: phase === 'starting' ? starting?.snapshot.step ?? null : null,
      titleId: game?.titleId ?? null, variantId: game?.variantId ?? null,
      ready: active.some(row => row.snapshot.ready === true),
      controls: shown.flatMap(row => row.snapshot.controls.map(control => ({ ...control, modId: row.id,
        ...(control.coveredBy ? { coveredBy: laneHolder(control.coveredBy) } : {}) }))),
      error: last?.snapshot.error ?? null,
      cleanup: { required: phase === 'cleanup-required', restoration: 'unverified',
        engineStopped: all('engineStopped'), pluginUnloaded: all('pluginUnloaded'),
        transportDisconnected: all('transportDisconnected'), hostRetired: all('hostRetired') },
      mods: ordered(rows.map(row => row.id)).map(id => {
        const { engine, snapshot } = rows.find(row => row.id === id);
        return { modId: id, engine, generation: snapshot.generation, phase: snapshot.phase, step: snapshot.step,
          ready: snapshot.ready, error: snapshot.error, cleanup: snapshot.cleanup, hosting: hostings.get(id) ?? null };
      }),
    };
  }

  // Rethrown with the group snapshot, never a lane's.
  async function laneCall(operation) {
    try { await operation(); }
    catch (cause) {
      if (cause instanceof ControllerError)
        throw failure(cause.code, state(), cause.code === 'IN_USE' ? laneHolder(cause.detail) : cause.detail);
      throw cause;
    }
    return state();
  }

  async function start(input) {
    const request = shaped(input, ['titleId', 'variantId'], ['engine', 'modId']);
    if (!request || typeof request.titleId !== 'string' || typeof request.variantId !== 'string'
        || (request.engine !== undefined && !ENGINES.includes(request.engine))
        || (request.modId !== undefined && !modId(request.modId)))
      throw failure('INVALID_REQUEST', state());
    if (shuttingDown) throw failure('CLOSED', state());
    const engine = request.engine ?? 'trainerlib';
    // An explicit engine and folder ID select an added trainer. With no
    // folder ID (or the older library request without an engine), use the
    // library trainer for the selected store.
    const addedId = request.engine === undefined ? undefined : request.modId;
    const id = addedId === undefined ? LIBRARY[engine] : addedLane(addedId);
    if (id === undefined || (addedId === undefined
      ? request.modId !== undefined && request.modId !== id : !prepareAdded))
      throw failure('INVALID_REQUEST', state());
    for (const [other, entry] of lanes) {
      const snapshot = entry.controller.state();
      if (other !== id && ACTIVE.includes(snapshot.phase)
          && (snapshot.titleId !== request.titleId || snapshot.variantId !== request.variantId))
        throw failure('OTHER_GAME_RUNNING', state());
    }
    const entry = lane(id, addedId);
    if (!ACTIVE.includes(entry.controller.state().phase)) entry.engine = engine;
    return laneCall(() => entry.controller.start({ titleId: request.titleId, variantId: request.variantId, engine }));
  }

  // Routed to the running mod that owns the control.
  async function setValue(input) {
    const request = shaped(input, ['controlId', 'value'], ['hold', 'share']);
    if (!request || typeof request.controlId !== 'string' || request.controlId.length > 160
        || !CONTROL.test(request.controlId)) throw failure('INVALID_REQUEST', state());
    if (shuttingDown) throw failure('CLOSED', state());
    const owner = [...lanes.values()].find(entry => {
      const snapshot = entry.controller.state();
      return ACTIVE.includes(snapshot.phase) && snapshot.controls.some(control => control.id === request.controlId);
    });
    if (!owner) throw failure('NOT_READY', state());
    return laneCall(() => owner.controller.setValue(request));
  }

  // No argument stops every mod; {modId} stops that mod only.
  async function stop(input) {
    if (input === undefined) {
      await Promise.all([...lanes.values()].map(entry => entry.controller.stop().catch(() => {})));
      if (!lanes.size) changedIdle();
      return state();
    }
    const request = packet(input, ['modId']);
    if (!request || !isLaneId(request.modId)) throw failure('INVALID_REQUEST', state());
    const entry = lanes.get(request.modId);
    return entry ? laneCall(() => entry.controller.stop()) : state();
  }
  function changedIdle() {
    if (current.phase !== 'closed') {
      current = { ...composite(), phase: 'closed' };
      if (onChanged) {
        try { Promise.resolve(onChanged(state())).catch(() => {}); } catch { /* Observer only. */ }
      }
    }
  }

  // Main only. Stops the mod whose start this generation names.
  async function stopGeneration(value) {
    if (!Number.isSafeInteger(value) || value < 0) throw failure('INVALID_REQUEST', state());
    for (const entry of lanes.values()) {
      if (entry.controller.state().generation === value) return laneCall(() => entry.controller.stop());
    }
    return state();
  }

  function shutdown() {
    shuttingDown = true;
    return Promise.all([...lanes.values()].map(entry => entry.controller.shutdown().catch(() => {}))).then(state);
  }

  current = composite();
  return Object.freeze({ state, start, setValue, stop, stopGeneration, shutdown });
}

module.exports = Object.freeze({ createTrainerGroup, LIBRARY, GROUP_MESSAGES, isLaneId });
