'use strict';

// Owned in-memory server and peer fixtures; no DLL, helper or game execution.
const nodeTest = require('node:test');
const test = (name, fn) => nodeTest(name, { timeout: 4000 }, fn);
const assert = require('node:assert/strict');
const { createNativeController } = require('../desktop/trainer-controller.cjs');
const tick = () => new Promise(resolve => setImmediate(resolve));
function deferred() {
  let resolve, reject;
  const promise = new Promise((yes, no) => { resolve = yes; reject = no; });
  promise.catch(() => {});
  return { promise, resolve, reject };
}
const selection = () => ({ titleId: 'fiction', variantId: '20' });
const change = value => ({ controlId: 'ref:20:health', value });
const failure = code => Object.assign(new Error('C:\\private\\secret.dll private source'), { code });
function plan() {
  return { ok: true, schemaVersion: 1, loader: 'trainerlib', titleId: 'fiction', variantId: '20',
    trainerId: '30', initialVars: ['health'], controls: [
      { id: 'ref:20:health', name: 'Health', target: 'health', type: 'toggle' },
    ] };
}
class Peer {
  connected = true;
  handlers = new Map();
  calls = [];
  hooks = {};
  on(name, callback) {
    if (!this.handlers.has(name)) this.handlers.set(name, new Set());
    this.handlers.get(name).add(callback);
    return () => this.handlers.get(name).delete(callback);
  }
  emit(name, value = Buffer.alloc(0)) { for (const cb of this.handlers.get(name) ?? []) cb(value); }
  async loadPlugin(path) { this.calls.push(['load', path]); return { success: true }; }
  async executeCommand(name, args) {
    this.calls.push([name, args]);
    if (this.hooks[name]) return this.hooks[name](args);
    if (name === 'trainer_run_mod_json') queueMicrotask(() => this.emit('trainer_ready'));
    if (name === 'trainer_push_client_req_from_json') queueMicrotask(() => this.ack(args.requestId));
    return { success: true };
  }
  ack(id, result = 0n) {
    const data = Buffer.alloc(24); data.writeBigUInt64LE(BigInt(id), 8); data.writeBigUInt64LE(result, 16);
    this.emit('trainer_value_response', data);
  }
  async unloadPlugin() { this.calls.push(['unload']); return { success: true }; }
  async disconnect() { this.calls.push(['disconnect']); this.drop(); return { success: true }; }
  drop() { this.connected = false; this.emit('disconnect'); }
}
function setup(options = {}) {
  const peer = new Peer(), exit = deferred(), registration = deferred(), events = [], finishes = [];
  const counts = { prepare: 0, server: 0, launch: 0, hostClose: 0, serverClose: 0 };
  let waited = false, launchArgs;
  const host = { exited: exit.promise, async close() { counts.hostClose++; return { retired: true }; } };
  const server = { port: 12345,
    waitForSession(id) { waited = true; return registration.promise; },
    async close() { counts.serverClose++; peer.drop(); registration.reject(failure('DISCONNECTED')); } };
  const context = { plan: plan(), target: { processId: 123, gameVersion: 456, creationTime: '789' },
    pluginPath: 'C:\\private\\plugin.dll', trainerDllPath: 'C:\\private\\trainer.dll',
    async launch(args) {
      counts.launch++; assert.equal(waited, true, 'register waiter precedes native launch');
      launchArgs = args; registration.resolve(peer); return host;
    },
    async finish(receipt) { finishes.push(receipt); },
  };
  const controller = createNativeController({
    prepare: async (title, variant) => { counts.prepare++; assert.equal(title, 'fiction'); assert.equal(variant, '20'); return context; },
    createServer: async () => { counts.server++; return server; }, timeoutMs: 80,
    onChanged: state => events.push(state), ...options,
  });
  return { controller, peer, exit, registration, events, finishes, counts, context, server, host,
    get launchArgs() { return launchArgs; } };
}
async function rejects(promise, code) {
  await assert.rejects(promise, error => {
    assert.equal(error.code, code);
    assert.doesNotMatch(error.message, /private|secret|\.dll/);
    return true;
  });
}

test('trusted prepare required; initial snapshot has frozen public schema and no authority', () => {
  assert.throws(() => createNativeController(), /prepare/i);
  const { controller } = setup();
  assert.deepEqual(controller.state(), { schema: 1, revision: 0, generation: 0, phase: 'idle', step: null, titleId: null,
    variantId: null, ready: false, controls: [], error: null,
    cleanup: { required: false, restoration: 'unverified', engineStopped: true,
      pluginUnloaded: true, transportDisconnected: true, hostRetired: true } });
});

test('trusted not-started proof uses private identity, never error properties or prototypes', () => {
  const { notStarted, wasNotStarted } = require('../desktop/trainer-launch-proof.cjs');
  const proof = notStarted('TARGET_CHANGED');
  assert.ok(proof instanceof Error); assert.equal(proof.code, 'TARGET_CHANGED');
  assert.equal(wasNotStarted(proof), true);
  assert.equal(wasNotStarted(failure('TARGET_CHANGED')), false);
  assert.equal(wasNotStarted(Object.assign(new Error(proof.message), proof)), false);
  assert.equal(wasNotStarted(Object.create(proof)), false);
  assert.equal(wasNotStarted(new Proxy(proof, {})), false);
  assert.equal(wasNotStarted(structuredClone(proof)), false);
  for (const value of [undefined, null, 1, 'TARGET_CHANGED', true, Symbol('proof')])
    assert.equal(wasNotStarted(value), false);
  assert.equal(wasNotStarted({ get code() { throw failure('PRIVATE'); }, notStarted: true }), false);
  assert.doesNotMatch(proof.message, /private|secret|TARGET_CHANGED|\.dll/);
  assert.throws(() => notStarted(null), TypeError);
});

test('branded pre-spawn TARGET_CHANGED preserves safe error, finishes clean and permits explicit retry', async () => {
  const { notStarted } = require('../desktop/trainer-launch-proof.cjs');
  const first = setup(), second = setup(); let index = 0;
  first.context.launch = async () => { throw notStarted('TARGET_CHANGED'); };
  const c = createNativeController({ prepare: async () => [first, second][index++].context,
    createServer: async () => [first, second][index - 1].server, timeoutMs: 80 });
  await rejects(c.start(selection()), 'TARGET_CHANGED');
  assert.equal(c.state().phase, 'failed'); assert.equal(c.state().generation, 1);
  assert.equal(c.state().cleanup.hostRetired, true);
  assert.equal(first.finishes.length, 1); assert.equal(first.finishes[0].clean, true);
  assert.equal(first.counts.hostClose, 0); assert.equal(first.counts.serverClose, 1);
  assert.equal(second.counts.launch, 0, 'retry is never automatic');
  const ready = await c.start(selection()); assert.equal(ready.ready, true); assert.equal(ready.generation, 2);
  await c.stop(); assert.equal(second.finishes[0].clean, true);
});

test('unbranded same-code/properties and unknown post-spawn rejection keep permanent cleanup fence', async () => {
  for (const claimedProperties of [{ notStarted: true, retired: true }, { phase: 'pre-spawn' }]) {
    const h = setup();
    h.context.launch = async () => {
      h.counts.launch++; // Authored unknown-outcome side effect; no real process.
      throw Object.assign(failure('TARGET_CHANGED'), claimedProperties);
    };
    await rejects(h.controller.start(selection()), 'CLEANUP_REQUIRED');
    assert.equal(h.controller.state().cleanup.hostRetired, false);
    assert.equal(h.finishes.length, 1); assert.equal(h.finishes[0].clean, false);
    await rejects(h.controller.start(selection()), 'CLEANUP_REQUIRED');
    assert.equal(h.counts.launch, 1);
  }
});

test('branded unknown code stays retryable but cannot expose arbitrary code/text', async () => {
  const { notStarted } = require('../desktop/trainer-launch-proof.cjs');
  const h = setup(); h.context.launch = async () => { throw notStarted('C:\\private\\secret.dll'); };
  await rejects(h.controller.start(selection()), 'NATIVE_START_FAILED');
  assert.equal(h.controller.state().phase, 'failed');
  assert.equal(h.finishes[0].clean, true);
  assert.doesNotMatch(JSON.stringify(h.controller.state()), /private|secret|\.dll/);
});

test('stop during branded late pre-spawn rejection wins without inventing native cleanup obligations', async () => {
  const { notStarted } = require('../desktop/trainer-launch-proof.cjs');
  const gate = deferred(), entered = deferred(); const h = setup();
  h.context.launch = async () => { entered.resolve(); return gate.promise; };
  const starting = h.controller.start(selection()); const rejected = rejects(starting, 'STOPPED');
  await entered.promise; const stopping = h.controller.stop();
  gate.reject(notStarted('TARGET_CHANGED')); await rejected;
  assert.equal((await stopping).phase, 'closed');
  assert.equal(h.finishes[0].clean, true); assert.equal(h.counts.hostClose, 0);
});

test('stopGeneration validates integers without effects and retires only exact current generation', async () => {
  const first = setup(), second = setup(); let index = 0;
  const c = createNativeController({ prepare: async () => [first, second][index++].context,
    createServer: async () => [first, second][index - 1].server, timeoutMs: 80 });
  const idle = c.state(); assert.deepEqual(await c.stopGeneration(0), idle);
  const a = await c.start(selection()); assert.equal(a.generation, 1);
  for (const value of [-1, 0.5, NaN, Infinity, Number.MAX_SAFE_INTEGER + 1, '1', null, undefined, {}, 1n, Symbol('id')])
    await rejects(c.stopGeneration(value), 'INVALID_REQUEST');
  assert.deepEqual(c.state(), a); assert.equal(first.counts.hostClose, 0);
  assert.equal((await c.stopGeneration(a.generation)).phase, 'closed');
  const b = await c.start(selection()); assert.equal(b.generation, 2);
  const calls = second.peer.calls.length;
  assert.deepEqual(await c.stopGeneration(a.generation), b);
  assert.deepEqual(await c.stopGeneration(0), b);
  assert.deepEqual(await c.stopGeneration(Number.MAX_SAFE_INTEGER), b);
  assert.equal(second.peer.calls.length, calls); assert.equal(second.counts.hostClose, 0);
  assert.equal((await c.stopGeneration(b.generation)).phase, 'closed');
  assert.equal(second.finishes.length, 1); assert.equal(second.finishes[0].clean, true);
});

test('stopGeneration cancels same-generation startup while stale generation leaves startup untouched', async () => {
  const gate = deferred(); const h = setup({ prepare: () => gate.promise });
  const starting = h.controller.start(selection()); const rejected = rejects(starting, 'STOPPED');
  const pending = h.controller.state();
  assert.equal(pending.generation, 1); assert.equal(pending.phase, 'starting');
  assert.deepEqual(await h.controller.stopGeneration(0), pending);
  const stopping = h.controller.stopGeneration(pending.generation); gate.resolve(h.context);
  await rejected; assert.equal((await stopping).phase, 'closed');
  assert.equal(h.counts.launch, 0); assert.equal(h.finishes.length, 1);
});

test('real semantic session gates readiness and correlated on/off ACKs; clean finish exactly once', async () => {
  const h = setup();
  const ready = await h.controller.start(selection());
  assert.equal(ready.ready, true); assert.equal(ready.controls[0].value, null);
  assert.match(h.launchArgs.clientId, /^[a-f0-9-]{36}$/);
  assert.match(h.launchArgs.trainerSessionId, /^[a-f0-9-]{36}$/);
  assert.notEqual(h.launchArgs.clientId, h.launchArgs.trainerSessionId);
  assert.equal(h.peer.calls[0][1], h.context.pluginPath);
  assert.deepEqual(h.peer.calls[1][1], { processId: 123, gameVersion: 456,
    trainerDllPath: h.context.trainerDllPath, initialVars: ['health'] });
  const gate = deferred();
  h.peer.hooks.trainer_push_client_req_from_json = async args => { await gate.promise; h.peer.ack(args.requestId); return { success: true }; };
  // Pending is published synchronously. Stay on microtasks: a macrotask hop here
  // (setImmediate) let the armed 80 ms RPC/ACK timers win when a saturated
  // machine descheduled the process, failing with OUTCOME_UNKNOWN.
  const setting = h.controller.setValue(change(1)); await Promise.resolve();
  assert.equal(h.controller.state().controls[0].status, 'pending');
  assert.equal(h.controller.state().controls[0].value, null);
  gate.resolve(); assert.equal((await setting).controls[0].value, 1);
  assert.equal((await h.controller.setValue(change(0))).controls[0].value, 0);
  const stopped = await h.controller.stop();
  assert.equal(stopped.phase, 'closed'); assert.equal(stopped.ready, false);
  assert.equal(stopped.controls[0].value, null);
  await h.controller.stop(); await h.controller.shutdown(); await h.controller.shutdown();
  assert.equal(h.finishes.length, 1); assert.equal(h.finishes[0].clean, true);
  assert.equal(h.counts.hostClose, 1); assert.equal(h.counts.serverClose, 1);
  const revisions = h.events.map(s => s.revision);
  assert.ok(revisions.every((n, i) => i === 0 || n > revisions[i - 1]));
  assert.doesNotMatch(JSON.stringify(h.events), /private|processId|creationTime|pluginPath|trainerDllPath|target|initialVars/);
});

test('exact selector/control validation has no prior-session side effects', async () => {
  const h = setup(); await h.controller.start(selection());
  const before = h.peer.calls.length, revision = h.controller.state().revision;
  const invalid = [null, [], { ...selection(), processId: 1 }, { titleId: '', variantId: '20' },
    { titleId: 'x'.repeat(129), variantId: '20' }, { titleId: 'fiction', variantId: 20 },
    { titleId: '__proto__', variantId: '20' }, { titleId: 'fiction', variantId: 'x'.repeat(81) },
    Object.create(selection()), { ...selection(), [Symbol('extra')]: true },
    Object.defineProperty({ variantId: '20' }, 'titleId', { enumerable: true, get() { throw Error('getter invoked'); } })];
  for (const payload of invalid) await rejects(h.controller.start(payload), 'INVALID_REQUEST');
  for (const payload of [null, [], { ...change(1), extra: true }, change(NaN), change(Infinity),
    { controlId: 'x'.repeat(161), value: 1 }, change('1')])
    await rejects(h.controller.setValue(payload), 'INVALID_REQUEST');
  await rejects(h.controller.setValue({ controlId: 'ref:21:health', value: 1 }), 'INVALID_CONTROL');
  await rejects(h.controller.setValue(change(2)), 'INVALID_VALUE');
  await rejects(h.controller.start(selection()), 'BUSY');
  assert.equal(h.peer.calls.length, before); assert.equal(h.controller.state().revision, revision);
  await h.controller.stop();
});

test('prepare failure sanitizes error and permits explicit retry without finalizing absent context', async () => {
  const h = setup(); let fail = true;
  const c = createNativeController({ prepare: async () => { if (fail) throw failure('GAME_NOT_RUNNING'); return h.context; },
    createServer: async () => h.server, timeoutMs: 80 });
  await rejects(c.start(selection()), 'GAME_NOT_RUNNING');
  assert.equal(c.state().phase, 'failed'); assert.equal(h.finishes.length, 0);
  fail = false; await c.start(selection()); await c.stop();
  assert.equal(h.finishes.length, 1);
});

test('stop during late prepare waits exact context and prevents server/native startup', async () => {
  const gate = deferred(); const h = setup({ prepare: () => gate.promise });
  const starting = h.controller.start(selection()); const rejected = rejects(starting, 'STOPPED');
  let done = false; const stopping = h.controller.stop().then(s => { done = true; return s; });
  await tick(); assert.equal(done, false); gate.resolve(h.context);
  await rejected; assert.equal((await stopping).phase, 'closed');
  assert.equal(h.counts.server, 0); assert.equal(h.counts.launch, 0);
  assert.equal(h.finishes.length, 1); assert.equal(h.finishes[0].clean, true);
});

test('stop during late launch closes returned host and blocks late ready', async () => {
  const gate = deferred(), entered = deferred(); const h = setup();
  h.context.launch = async () => { entered.resolve(); return gate.promise; };
  const starting = h.controller.start(selection()); const rejected = rejects(starting, 'STOPPED');
  await entered.promise; const stopping = h.controller.stop(); await tick();
  gate.resolve(h.host); await rejected; assert.equal((await stopping).phase, 'closed');
  assert.equal(h.peer.calls.some(([n]) => n === 'trainer_run_mod_json'), false);
  assert.equal(h.counts.hostClose, 1); assert.equal(h.finishes.length, 1);
});

test('lost ACK and transport disconnect fence mutations and never publish accepted value', async () => {
  const h = setup(); await h.controller.start(selection());
  h.peer.hooks.trainer_push_client_req_from_json = () => { h.peer.drop(); throw failure('DISCONNECTED'); };
  await assert.rejects(h.controller.setValue(change(1)));
  await h.controller.stop();
  assert.equal(h.controller.state().phase, 'cleanup-required');
  assert.equal(h.controller.state().ready, false);
  assert.equal(h.controller.state().controls[0].value, null);
  assert.equal(h.finishes.length, 1); assert.equal(h.finishes[0].clean, false);
  await rejects(h.controller.start(selection()), 'CLEANUP_REQUIRED');
  await rejects(h.controller.setValue(change(1)), 'CLEANUP_REQUIRED');
});

test('startup remains starting without trainer_ready; timeout cleans and never invents ready', async () => {
  const h = setup();
  h.peer.hooks.trainer_run_mod_json = async () => ({ success: true });
  const starting = h.controller.start(selection());
  const rejected = assert.rejects(starting);
  await tick(); assert.equal(h.controller.state().phase, 'starting');
  assert.equal(h.controller.state().ready, false);
  await rejected;
  assert.equal(h.controller.state().phase, 'failed');
  assert.equal(h.finishes.length, 1); assert.equal(h.finishes[0].clean, true);
  assert.equal(h.events.some(s => s.ready), false);
});

test('native exit before connect is raced and leaves no session or fabricated readiness', async () => {
  const h = setup();
  h.context.launch = async () => { h.exit.resolve({ code: 1 }); return h.host; };
  await rejects(h.controller.start(selection()), 'CONNECTION_LOST');
  assert.equal(h.events.some(s => s.ready), false);
  assert.equal(h.peer.calls.length, 0);
  assert.equal(h.finishes.length, 1); assert.equal(h.counts.hostClose, 1);
});

test('native exit before readiness fences despite later authored ready callback', async () => {
  const entered = deferred(); const h = setup();
  h.peer.hooks.trainer_run_mod_json = async () => { entered.resolve(); return { success: true }; };
  const starting = h.controller.start(selection()); const rejected = assert.rejects(starting);
  await entered.promise; h.exit.resolve({ code: 9 }); await rejected;
  h.peer.emit('trainer_ready'); await tick();
  assert.equal(h.controller.state().phase, 'cleanup-required');
  assert.equal(h.events.some(s => s.ready), false);
  assert.equal(h.finishes.length, 1); assert.equal(h.finishes[0].clean, false);
});

test('native exit after ready revokes controls and finalizes once without a public stop caller', async () => {
  const h = setup(); await h.controller.start(selection());
  h.exit.reject(failure('NATIVE_CRASH')); await tick(); await h.controller.stop();
  assert.equal(h.controller.state().phase, 'cleanup-required');
  assert.equal(h.controller.state().controls[0].value, null);
  assert.equal(h.finishes.length, 1); assert.equal(h.finishes[0].clean, false);
});

test('launch rejects after possible side effects: host identity unknown, never clean', async () => {
  const h = setup(); h.context.launch = () => Promise.reject(failure('LAUNCH_FAILED'));
  await rejects(h.controller.start(selection()), 'CLEANUP_REQUIRED');
  assert.equal(h.controller.state().cleanup.hostRetired, false);
  assert.equal(h.finishes.length, 1); assert.equal(h.finishes[0].clean, false);
});

test('startup registration deadline closes owned server and host', async () => {
  const h = setup(); h.context.launch = async () => h.host;
  await assert.rejects(h.controller.start(selection()));
  assert.equal(h.controller.state().phase, 'failed');
  assert.equal(h.counts.serverClose, 1); assert.equal(h.counts.hostClose, 1);
  assert.equal(h.finishes.length, 1);
});

for (const resource of ['host', 'server', 'session', 'finish']) {
  test(`${resource} cleanup rejection retains fence, attempts remaining cleanup and finishes once`, async () => {
    const h = setup(); await h.controller.start(selection());
    if (resource === 'host') h.host.close = async () => { h.counts.hostClose++; throw failure('CLOSE'); };
    if (resource === 'server') h.server.close = async () => { h.counts.serverClose++; throw failure('CLOSE'); };
    if (resource === 'session') h.peer.unloadPlugin = async () => { throw failure('UNLOAD'); };
    if (resource === 'finish') h.context.finish = async receipt => { h.finishes.push(receipt); throw failure('JOURNAL'); };
    assert.equal((await h.controller.stop()).phase, 'cleanup-required');
    await h.controller.stop(); await h.controller.shutdown();
    assert.equal(h.counts.hostClose, 1); assert.equal(h.counts.serverClose, 1);
    assert.equal(h.finishes.length, 1);
    if (resource !== 'finish') assert.equal(h.finishes[0].clean, false);
    await rejects(h.controller.start(selection()), 'CLOSED');
    assert.doesNotMatch(JSON.stringify(h.controller.state()), /private|secret|\.dll/);
  });
}

test('missing host retirement receipt never releases generation', async () => {
  const h = setup(); await h.controller.start(selection());
  h.host.close = async () => undefined;
  assert.equal((await h.controller.stop()).phase, 'cleanup-required');
  assert.equal(h.finishes[0].clean, false);
  await rejects(h.controller.start(selection()), 'CLEANUP_REQUIRED');
});

test('stop waits pending native value and a late ACK cannot overwrite closed snapshot', async () => {
  const gate = deferred(), entered = deferred(); const h = setup(); await h.controller.start(selection());
  h.peer.hooks.trainer_push_client_req_from_json = async args => {
    entered.resolve(); await gate.promise; h.peer.ack(args.requestId); return { success: true };
  };
  const setting = h.controller.setValue(change(1)); const rejected = rejects(setting, 'STOPPED');
  await entered.promise; const stopping = h.controller.stop();
  assert.equal(h.controller.state().phase, 'stopping'); gate.resolve();
  await rejected; await stopping;
  assert.equal(h.controller.state().phase, 'closed');
  assert.equal(h.controller.state().controls[0].value, null);
  const stopIndex = h.events.findIndex(s => s.phase === 'stopping');
  assert.equal(h.events.slice(stopIndex).some(s => s.ready || s.controls.some(c => c.value !== null)), false);
});

test('hung prepare bounds shutdown, fences immediately, and late context is finalized exactly once', async () => {
  const gate = deferred(); const h = setup({ prepare: () => gate.promise, timeoutMs: 20 });
  const starting = h.controller.start(selection()); const rejected = assert.rejects(starting);
  const shutdown = h.controller.shutdown(); assert.equal(h.controller.shutdown(), shutdown);
  assert.equal((await shutdown).phase, 'cleanup-required');
  await rejected; assert.equal(h.finishes.length, 0);
  gate.resolve(h.context); await tick(); await tick();
  assert.equal(h.counts.launch, 0); assert.equal(h.finishes.length, 1);
  assert.equal(h.finishes[0].clean, false);
});

test('hung launch times out, retains original generation and closes late returned host once', async () => {
  const gate = deferred(), entered = deferred(); const h = setup({ timeoutMs: 20 });
  h.context.launch = async () => { entered.resolve(); return gate.promise; };
  const starting = h.controller.start(selection()); const rejected = assert.rejects(starting);
  await entered.promise; await rejected;
  assert.equal(h.controller.state().phase, 'cleanup-required');
  await rejects(h.controller.start(selection()), 'CLEANUP_REQUIRED');
  gate.resolve(h.host); await tick(); await tick();
  assert.equal(h.counts.hostClose, 1); assert.equal(h.counts.serverClose, 1);
  assert.equal(h.finishes.length, 1); assert.equal(h.finishes[0].clean, false);
});

test('stop during late listener creation closes exact listener without launching a host', async () => {
  const gate = deferred(), entered = deferred();
  const h = setup({ createServer: async () => { entered.resolve(); return gate.promise; } });
  const starting = h.controller.start(selection()); const rejected = rejects(starting, 'STOPPED');
  await entered.promise; const stopping = h.controller.stop();
  gate.resolve(h.server); await rejected;
  assert.equal((await stopping).phase, 'closed');
  assert.equal(h.counts.serverClose, 1); assert.equal(h.counts.launch, 0);
  assert.equal(h.finishes.length, 1); assert.equal(h.finishes[0].clean, true);
});

for (const resource of ['host', 'server', 'finish']) {
  test(`nonsettling ${resource} cleanup is bounded and cannot authorize another generation`, async () => {
    const h = setup({ timeoutMs: 20 }); await h.controller.start(selection());
    const gate = deferred();
    if (resource === 'host') h.host.close = () => gate.promise;
    if (resource === 'server') h.server.close = () => gate.promise;
    if (resource === 'finish') h.context.finish = receipt => { h.finishes.push(receipt); return gate.promise; };
    assert.equal((await h.controller.stop()).phase, 'cleanup-required');
    await rejects(h.controller.start(selection()), 'CLEANUP_REQUIRED');
    assert.equal(h.finishes.length, 1);
    gate.reject(failure('LATE_REJECTION')); await tick();
    assert.equal(h.controller.state().phase, 'cleanup-required');
    assert.equal(h.finishes.length, 1);
  });
}

test('blocked native value call leaves unknown outcome and late result cannot release cleanup fence', async () => {
  const h = setup({ timeoutMs: 20 }); await h.controller.start(selection());
  const gate = deferred(), entered = deferred();
  h.peer.hooks.trainer_push_client_req_from_json = async args => {
    entered.resolve(); await gate.promise; h.peer.ack(args.requestId); return { success: true };
  };
  const setting = h.controller.setValue(change(1)); const rejected = assert.rejects(setting);
  await entered.promise; await h.controller.stop(); await rejected;
  assert.equal(h.controller.state().phase, 'cleanup-required');
  assert.equal(h.finishes.length, 1); assert.equal(h.finishes[0].clean, false);
  gate.resolve(); await tick();
  assert.equal(h.controller.state().controls[0].value, null);
  await rejects(h.controller.start(selection()), 'CLEANUP_REQUIRED');
});

test('session construction rejection disconnects admitted transport and finalizes prepared context', async () => {
  const h = setup({ createSession: () => { throw failure('PRIVATE'); } });
  await rejects(h.controller.start(selection()), 'NATIVE_START_FAILED');
  assert.equal(h.peer.connected, false);
  assert.equal(h.peer.calls.some(([name]) => name === 'load'), false);
  assert.equal(h.finishes.length, 1); assert.equal(h.finishes[0].clean, true);
});

test('thenable prepare and listener rejection are safely observed and sanitized', async () => {
  for (const resource of ['prepare', 'createServer']) {
    const h = setup({ [resource]: () => ({ then(resolve, reject) { reject(failure('UNKNOWN')); } }) });
    await rejects(h.controller.start(selection()), 'NATIVE_START_FAILED');
    assert.equal(h.counts.launch, 0);
    assert.equal(h.finishes.length, resource === 'prepare' ? 0 : 1);
  }
});

test('engine rejection preserves unknown value; no synthetic acceptance or replay', async () => {
  const h = setup(); await h.controller.start(selection());
  h.peer.hooks.trainer_push_client_req_from_json = async args => {
    h.peer.ack(args.requestId, 2n); return { success: true };
  };
  await rejects(h.controller.setValue(change(1)), 'VALUE_REJECTED');
  assert.equal(h.controller.state().controls[0].value, null);
  assert.equal(h.controller.state().controls[0].status, 'rejected');
  assert.equal(h.peer.calls.filter(([name]) => name === 'trainer_push_client_req_from_json').length, 1);
  await h.controller.stop(); assert.equal(h.finishes[0].clean, true);
});

test('stale semantic revisions and callbacks from a retired generation cannot overwrite current state', async () => {
  const { createTrainerSession } = require('../desktop/trainerlib-session.cjs');
  const callbacks = [], snapshots = [];
  const first = setup(), second = setup(); let index = 0;
  const c = createNativeController({
    prepare: async () => [first, second][index++].context,
    createServer: async () => [first, second][index - 1].server,
    createSession: options => {
      callbacks.push(options.onChange);
      const session = createTrainerSession(options); snapshots.push(() => session.snapshot()); return session;
    }, timeoutMs: 80,
  });
  await c.start(selection());
  const old = snapshots[0](); old.controls[0].value = 1;
  const revision = c.state().revision;
  callbacks[0](old); assert.equal(c.state().revision, revision, 'equal semantic revision ignored');
  await c.stop(); await c.start(selection());
  old.revision += 99999; old.ready = true; old.phase = 'ready';
  callbacks[0](old);
  assert.equal(c.state().controls[0].value, null);
  assert.equal(c.state().phase, 'ready'); await c.stop();
  assert.equal(first.finishes.length, 1); assert.equal(second.finishes.length, 1);
});

test('snapshot and observer mutation cannot change authority; rejecting observer thenables are handled', async () => {
  const h = setup({ onChanged: snapshot => {
    snapshot.phase = 'ready'; snapshot.ready = true; snapshot.controls.length = 0;
    return { then(resolve, reject) { reject(failure('OBSERVER')); } };
  } });
  const idle = h.controller.state(); idle.ready = true; idle.cleanup.required = true;
  assert.equal(h.controller.state().ready, false);
  await h.controller.start(selection());
  const ready = h.controller.state(); ready.controls[0].value = 1; ready.cleanup.hostRetired = true;
  assert.equal(h.controller.state().controls[0].value, null);
  await h.controller.stop(); assert.equal(h.finishes[0].clean, true);
});

test('mismatched trusted plan fails before loopback server or native launch', async () => {
  const h = setup(); h.context.plan.variantId = 'other';
  await rejects(h.controller.start(selection()), 'RUNTIME_MISSING');
  assert.equal(h.counts.server, 0); assert.equal(h.counts.launch, 0); assert.equal(h.finishes.length, 1);
});

test('main selector grammar is enforced before trusted prepare', async () => {
  const h = setup();
  for (const input of [{ titleId: 'Fiction', variantId: '20' }, { titleId: 'fiction:x', variantId: '20' },
    { titleId: 'fiction', variantId: '0' }, { titleId: 'fiction', variantId: '01' },
    { titleId: 'fiction', variantId: '2'.repeat(21) }, Object.assign(Object.create(null), selection())])
    await rejects(h.controller.start(input), 'INVALID_REQUEST');
  assert.equal(h.counts.prepare, 0);
});

test('proxy/accessor packets cannot leak exceptions or replace captured selector primitives', async () => {
  const h = setup();
  const broken = new Proxy(selection(), { ownKeys() { throw failure('PRIVATE'); } });
  await rejects(h.controller.start(broken), 'INVALID_REQUEST');
  let reads = 0;
  const packet = new Proxy(selection(), { get() { reads++; throw failure('PRIVATE'); } });
  await h.controller.start(packet); assert.equal(reads, 0);
  await rejects(h.controller.setValue(new Proxy(change(1), {
    getOwnPropertyDescriptor() { throw failure('PRIVATE'); },
  })), 'INVALID_REQUEST');
  await h.controller.stop();
});

test('known prepare codes stay safe and actionable; unknown code becomes fixed native startup failure', async () => {
  for (const code of ['GAME_VERSION_UNSUPPORTED', 'GAME_NOT_INSTALLED', 'RUNTIME_MISSING', 'RUNTIME_INVALID',
    'HOST_MISSING', 'HOST_INVALID', 'TARGET_CHANGED', 'TOOL_FAILED', 'UNSAFE_PATH',
    'HOSTING_UNSUPPORTED', 'GAME_RESTART_REQUIRED']) {
    const h = setup({ prepare: async () => { throw failure(code); } });
    await rejects(h.controller.start(selection()), code);
    assert.equal(h.controller.state().error.code, code);
    assert.doesNotMatch(JSON.stringify(h.controller.state()), /private|secret|\.dll/);
  }
  const h = setup({ prepare: async () => { throw failure('C:\\private\\unknown.dll'); } });
  await rejects(h.controller.start(selection()), 'NATIVE_START_FAILED');
});

test('prior unresolved session from prepare fences future starts even without returned context', async () => {
  const h = setup({ prepare: async () => { throw failure('PREVIOUS_SESSION_UNCERTAIN'); } });
  await rejects(h.controller.start(selection()), 'CLEANUP_REQUIRED');
  assert.equal(h.controller.state().phase, 'cleanup-required');
  await rejects(h.controller.start(selection()), 'CLEANUP_REQUIRED');
  assert.equal(h.finishes.length, 0);
});

test('stop cannot erase prior cleanup uncertainty reported by late rejecting prepare', async () => {
  const gate = deferred(); const h = setup({ prepare: () => gate.promise });
  const starting = h.controller.start(selection()); const rejected = rejects(starting, 'STOPPED');
  const stopping = h.controller.stop(); gate.reject(failure('PREVIOUS_SESSION_UNCERTAIN'));
  await rejected; assert.equal((await stopping).phase, 'cleanup-required');
  await rejects(h.controller.start(selection()), 'CLEANUP_REQUIRED');
});

test('native exit closes transport before semantic cleanup can block on dead peer', async () => {
  const h = setup(); await h.controller.start(selection());
  const gate = deferred();
  h.peer.hooks.trainer_stop_mod = () => gate.promise;
  h.exit.resolve({ code: 99 }); await tick();
  assert.equal(h.peer.connected, false);
  gate.resolve({ success: true }); await h.controller.stop();
  assert.equal(h.counts.serverClose, 1);
});

// Real loopback HTTP/2: a cold server bind took 1-3 s on a saturated shared
// machine (2026-11-30), so this interop check gets a load-tolerant budget.
nodeTest('default controller/session/server interoperate with independently encoded HTTP2 fixture', { timeout: 30000 }, async t => {
  const http2 = require('node:http2');
  // Sparse, padded FlatBuffers with an independent reader and framing loop.
  // No production wire encoder/decoder is used by this authored peer.
  function table(fields, count = 10) {
    const b = Buffer.alloc(8192), root = 64;
    b.writeUInt32LE(root, 0); b.writeUInt16LE(4 + 2 * count, 8);
    b.writeUInt16LE(8 + 8 * count, 10); b.writeInt32LE(root - 8, root);
    let tail = root + 8 + 8 * count;
    for (const [index, type, value] of fields) {
      const slot = root + 8 + index * 8; b.writeUInt16LE(slot - root, 12 + 2 * index);
      if (type === 'u64') b.writeBigUInt64LE(BigInt(value), slot);
      else if (type === 'bool') b[slot] = Number(value);
      else {
        tail = Math.ceil(tail / 8) * 8;
        const bytes = type === 'string' ? Buffer.from(value) : value;
        b.writeUInt32LE(tail - slot, slot); b.writeUInt32LE(bytes.length, tail);
        bytes.copy(b, tail + 4); tail += 4 + bytes.length + (type === 'string' ? 1 : 0);
      }
    }
    return b.subarray(0, tail);
  }
  function field(b, index, type) {
    const root = b.readUInt32LE(0), vt = root - b.readInt32LE(root);
    const offset = b.readUInt16LE(vt + 4 + index * 2);
    if (!offset) return null;
    const slot = root + offset;
    if (type === 'u64') return b.readBigUInt64LE(slot);
    const start = slot + b.readUInt32LE(slot), size = b.readUInt32LE(start);
    const value = b.subarray(start + 4, start + 4 + size);
    return type === 'string' ? value.toString() : value;
  }
  const exit = deferred(), finishes = [], commands = [];
  let client, stream;
  function send(channel, payload = Buffer.alloc(0), sequence = 0n, source = 'owned-peer') {
    const body = table([[0, 'string', channel], [1, 'bytes', payload], [2, 'u64', sequence], [4, 'string', source]]);
    const header = Buffer.alloc(5); header.writeUInt32BE(body.length, 1);
    stream.write(Buffer.concat([header, body]));
  }
  const context = { plan: plan(), target: { processId: 4567, gameVersion: 899, creationTime: '1' },
    pluginPath: 'C:\\owned-fixture\\plugin.dll', trainerDllPath: 'C:\\owned-fixture\\trainer.dll',
    async launch({ port, clientId, trainerSessionId }) {
      client = http2.connect(`http://127.0.0.1:${port}`); client.on('error', () => {});
      stream = client.request({ ':method': 'POST', ':path': '/tophat.TophatService/Session',
        'content-type': 'application/grpc', te: 'trailers',
        'x-tophat-client-id': clientId, 'x-tophat-session-id': trainerSessionId });
      stream.on('error', () => {});
      let pending = Buffer.alloc(0);
      stream.on('data', chunk => {
        pending = Buffer.concat([pending, chunk]);
        while (pending.length >= 5 && pending.length >= 5 + pending.readUInt32BE(1)) {
          assert.equal(pending[0], 0);
          const size = pending.readUInt32BE(1), body = pending.subarray(5, 5 + size);
          pending = pending.subarray(5 + size);
          const method = field(body, 0, 'string'), payload = field(body, 1, 'bytes');
          const sequence = field(body, 2, 'u64');
          if (method === 'LoadPlugin') {
            assert.equal(field(payload, 1, 'string'), context.pluginPath);
            send('command_response', table([[0, 'bool', true], [2, 'u64', 77n]]), sequence);
          } else if (method === 'ExecuteCommand') {
            const command = field(payload, 0, 'string'); commands.push(command);
            const rawArgs = field(payload, 1, 'bytes');
            const args = rawArgs ? JSON.parse(rawArgs.toString().replace(/\0$/, '')) : null;
            send('command_response', table([[0, 'bool', true], [8, 'string', field(payload, 5, 'string')]]), sequence);
            if (command === 'trainer_run_mod_json') {
              assert.equal(args.processId, 4567); assert.equal(args.gameVersion, 899);
              send('trainer_ready');
            } else if (command === 'trainer_push_client_req_from_json') {
              const ack = Buffer.alloc(24); ack.writeBigUInt64LE(BigInt(args.requestId), 8);
              send('trainer_value_response', ack);
            }
          } else {
            assert.ok(['UnloadPlugin', 'Disconnect'].includes(method));
            send('command_response', table([[0, 'bool', true]]), sequence);
          }
        }
      });
      send('register', Buffer.alloc(0), 0n, clientId);
      return { exited: exit.promise, async close() {
        stream.destroy(); client.destroy(); exit.resolve({ code: 0 }); return { retired: true, code: 0 };
      } };
    },
    async finish(receipt) { finishes.push(receipt); },
  };
  const controller = createNativeController({ prepare: async () => context, timeoutMs: 10000 });
  t.after(async () => { await controller.shutdown(); stream?.destroy(); client?.destroy(); });
  assert.equal((await controller.start(selection())).ready, true);
  assert.equal((await controller.setValue(change(1))).controls[0].value, 1);
  assert.equal((await controller.setValue(change(0))).controls[0].value, 0);
  assert.equal((await controller.stop()).phase, 'closed');
  assert.deepEqual(commands, ['trainer_run_mod_json', 'trainer_push_client_req_from_json',
    'trainer_push_client_req_from_json', 'trainer_stop_mod']);
  assert.equal(finishes.length, 1); assert.equal(finishes[0].clean, true);
});

test('start timings report fixed phase durations once per start, for ready and failed starts', async () => {
  const reports = [];
  const h = setup();
  h.context.recordTimings = report => { reports.push(report); };
  await h.controller.start(selection());
  assert.equal(reports.length, 1);
  assert.equal(reports[0].outcome, 'ready');
  assert.deepEqual(reports[0].phases.map(row => row.phase),
    ['prepare', 'server', 'launch', 'connect', 'native.plugin', 'native.run', 'ready']);
  assert.ok(reports[0].phases.every(row => Number.isFinite(row.ms) && row.ms >= 0));
  assert.ok(Number.isFinite(reports[0].totalMs));
  await h.controller.stop();
  assert.equal(reports.length, 1);

  const failed = setup();
  failed.context.recordTimings = report => { reports.push(report); };
  failed.peer.hooks.trainer_run_mod_json = async () => ({ success: false });
  await rejects(failed.controller.start(selection()), 'CLEANUP_REQUIRED');
  assert.equal(reports.length, 2);
  // The uncertain RUN outcome is the controller's recorded failure code.
  assert.equal(reports[1].outcome, 'CONNECTION_LOST');
  assert.deepEqual(reports[1].phases.map(row => row.phase), ['prepare', 'server', 'launch', 'connect', 'native.plugin']);
});

test('a throwing timing recorder cannot affect readiness or cleanup', async () => {
  const h = setup();
  h.context.recordTimings = () => { throw new Error('C:\private\diagnostic failure'); };
  const ready = await h.controller.start(selection());
  assert.equal(ready.ready, true);
  assert.equal((await h.controller.stop()).phase, 'closed');
  assert.equal(h.finishes.length, 1); assert.equal(h.finishes[0].clean, true);
});

test('startup progress steps advance in order while starting and clear outside starting', async () => {
  const h = setup();
  const ready = await h.controller.start(selection());
  const steps = h.events.filter(state => state.phase === 'starting').map(state => state.step)
    .filter((step, index, all) => step !== all[index - 1]);
  assert.deepEqual(steps, ['preparing', 'launching', 'attaching']);
  assert.equal(ready.step, null);
  assert.ok(h.events.filter(state => state.phase !== 'starting').every(state => state.step === null));
  await h.controller.stop();
  assert.equal(h.controller.state().step, null);
});
