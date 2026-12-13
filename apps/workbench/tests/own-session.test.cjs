'use strict';

// Owner-local session adapter: a scripted fake host for the protocol cases,
// plus one optional run against the real tweakloom-own-host and the owned
// memory fixture (never a game). Set TWEAKLOOM_OWN_HOST_TEST_EXE,
// TWEAKLOOM_OWN_TARGET_TEST_EXE and TWEAKLOOM_TEST_PYTHON to run it.

const { test } = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');
const readline = require('node:readline');
const { EventEmitter } = require('node:events');
const { PassThrough, Writable } = require('node:stream');
const { execFileSync, spawn } = require('node:child_process');
const { createHash } = require('node:crypto');
const { createOwnSession, createOwnHost, ownProgram, OwnSessionError } = require('../desktop/own-session.cjs');

const HOST = path.resolve('C:/fixture/tweakloom-own-host.exe');
const FLAG = 'mod:fixture_field-kit:0000000000000000000000aa';
const GOLD = 'mod:fixture_field-kit:0000000000000000000000bb';
const toggle = { kind: 'toggle', default: false };
const whole = { kind: 'number', default: 7, min: 0, max: 100000, step: 1 };
const document = {
  schema_version: 1,
  controls: [
    { id: 'flag', label: 'Flag', description: '', required_benefits: [], bindings: ['flag'], value: toggle },
    { id: 'gold', label: 'Gold', description: '', required_benefits: [], bindings: ['gold'], value: whole },
  ],
  bindings: [{ id: 'flag', value: toggle }, { id: 'gold', value: whole }],
};
const plan = (target = {}, locations = '{"schema_version":1}') => ({
  program: ownProgram(document), locations,
  target: { processId: 77, creationTime: '133000000000000000', gameId: 'fixture-game', gameBuild: '1.0.0',
    mode: 'single-player-offline', permittedModes: ['single-player-offline'], ...target },
  controls: [{ id: FLAG, control: 'flag', name: 'Flag', type: 'toggle' },
    { id: GOLD, control: 'gold', name: 'Gold', type: 'number' }],
});

// A scripted host. A handler returning null sends no reply; `$exit` closes
// the host right after its reply, as the real host does after init errors
// and shutdown.
function fakeHost(overrides = {}) {
  const values = { flag: false, gold: 7 };
  const origin = { flag: 'untouched', gold: 'untouched' };
  const sent = [];
  const child = new EventEmitter();
  child.pid = 4242;
  child.stdout = new PassThrough();
  child.killed = false;
  const close = () => {
    if (child.closed) return;
    child.closed = true;
    child.stdout.end();
    setImmediate(() => child.emit('close', 0));
  };
  const holds = new Set();
  const defaults = {
    init: () => ({ status: 'ready', authority: 'owner-local', identity: { process_id: 77, adapter_id: 'windows-owner-v1' },
      build_key: '1.0.0' }),
    hold: request => { values[request.control_id] = request.value; origin[request.control_id] = 'owned';
      holds.add(request.control_id); return { status: 'ok', held: true, applied: true }; },
    release: request => ({ status: 'ok', held: false, released: holds.delete(request.control_id) }),
    start: () => ({ status: 'ok', unavailable: [] }),
    set: request => { values[request.control_id] = request.value; origin[request.control_id] = 'owned';
      return { status: 'ok', unavailable: [] }; },
    observe: () => ({ status: 'ok', target: 'bound', usable: true, bindings: Object.keys(values).map(binding => ({
      binding, kind: 'value', reading: 'value', value: values[binding], origin: origin[binding],
      obligated: origin[binding] !== 'untouched' })),
      holds: [...holds].map(id => ({ control_id: id, value: values[id], interval_ms: 250, last: 'applied' })) }),
    restore: () => ({ status: 'ok', cleanup: { status: 'restored', remaining: 0, restored: 1, conflicts: 0 },
      outcome: 'clean', left: [], uncertain: [] }),
    shutdown: () => ({ status: 'ok', $exit: true }),
  };
  child.stdin = new Writable({ write(chunk, _encoding, done) {
    for (const line of chunk.toString().split('\n').filter(Boolean)) {
      const request = JSON.parse(line);
      sent.push(request);
      // undefined falls through to the default; null means no reply at all.
      let reply = overrides[request.op]?.(request, { values, origin });
      if (reply === undefined) reply = defaults[request.op](request, { values, origin });
      if (reply) {
        const { $exit, ...body } = reply;
        setImmediate(() => {
          child.stdout.write(JSON.stringify({ request_id: request.request_id, ...body }) + '\n');
          if ($exit) close();
        });
      }
    }
    done();
  } });
  child.kill = () => { child.killed = true; close(); };
  return { child, sent, close, values, origin, spawn: () => child, ops: () => sent.map(request => request.op) };
}

const control = (snapshot, id) => snapshot.controls.find(row => row.id === id);
const rejects = (promise, code) => assert.rejects(promise, error => error instanceof OwnSessionError && error.code === code);

test('start, a toggle and a number report values read back from memory', async () => {
  const host = fakeHost();
  const session = createOwnSession({ hostPath: HOST, spawn: host.spawn, plan: plan() });
  const ready = await session.start();
  assert.equal(ready.phase, 'ready');
  assert.deepEqual([control(ready, FLAG).value, control(ready, GOLD).value], [0, 7]);
  assert.equal(control(ready, FLAG).provenance, 'memory-read');
  const init = host.sent[0];
  assert.deepEqual(init.target, { process_id: 77, creation_time: '133000000000000000', game_id: 'fixture-game',
    game_build: '1.0.0', mode: 'single-player-offline', permitted_modes: ['single-player-offline'] });
  assert.equal(typeof init.locations, 'string', 'the locations file text is passed through unparsed');

  const on = await session.setValue(FLAG, 1);
  assert.deepEqual(host.sent.at(-2), { op: 'set', control_id: 'flag', value: true, request_id: host.sent.at(-2).request_id });
  assert.deepEqual([control(on, FLAG).value, control(on, FLAG).status], [1, 'observed']);
  assert.equal(control(await session.setValue(GOLD, 500), GOLD).value, 500);
  const sent = host.sent.length;
  await rejects(session.setValue(FLAG, 2), 'INVALID_VALUE');
  await rejects(session.setValue(GOLD, Number.NaN), 'INVALID_VALUE');
  await rejects(session.setValue('mod:fixture_field-kit:unknown', 1), 'INVALID_CONTROL');
  assert.equal(host.sent.length, sent, 'refused values never reach the host');
});

test('a value the game changed shows as changed and stop reports what was left', async () => {
  const host = fakeHost({ restore: () => ({ status: 'ok', cleanup: { status: 'incomplete', remaining: 1, restored: 1, conflicts: 1 },
    outcome: 'left', left: ['gold'], uncertain: [] }) });
  const session = createOwnSession({ hostPath: HOST, spawn: host.spawn, plan: plan() });
  await session.start();
  await session.setValue(GOLD, 500);
  host.values.gold = 450; host.origin.gold = 'external';
  assert.equal(control(await session.refresh(), GOLD).status, 'changed');
  const closed = await session.stop();
  assert.equal(closed.phase, 'closed');
  assert.deepEqual(closed.notice, { left: [GOLD] });
  assert.deepEqual([closed.cleanup.required, closed.cleanup.restoration, closed.cleanup.transportDisconnected],
    [false, 'left', true]);
  assert.deepEqual(host.ops().slice(-2), ['restore', 'shutdown']);
});

test('an absent value is refused softly and the session stays usable', async () => {
  const host = fakeHost({
    set: request => request.control_id === 'gold'
      ? { status: 'error', code: 'unresolved', usable: true } : undefined,
    observe: () => ({ status: 'ok', target: 'bound', usable: true, bindings: [
      { binding: 'flag', kind: 'value', reading: 'value', value: false, origin: 'untouched', obligated: false },
      { binding: 'gold', kind: 'value', reading: 'unresolved', value: null, origin: 'untouched', obligated: false }] }),
  });
  const session = createOwnSession({ hostPath: HOST, spawn: host.spawn, plan: plan() });
  await session.start();
  await rejects(session.setValue(GOLD, 5), 'UNRESOLVED');
  const after = session.snapshot();
  assert.equal(after.phase, 'ready');
  assert.equal(control(after, GOLD).status, 'unresolved');
});

test('a script failure leaves only restoration', async () => {
  const host = fakeHost({ set: () => ({ status: 'error', code: 'script_failed', usable: false }) });
  const session = createOwnSession({ hostPath: HOST, spawn: host.spawn, plan: plan() });
  await session.start();
  await rejects(session.setValue(FLAG, 1), 'SCRIPT_FAILED');
  assert.equal(session.snapshot().ready, false);
  await rejects(session.setValue(FLAG, 0), 'NOT_READY');
  assert.equal((await session.stop()).phase, 'closed');
});

test('an uncertain restore keeps the host and its journal for a retry', async () => {
  let attempts = 0;
  const host = fakeHost({ restore: () => (++attempts === 1
    ? { status: 'ok', cleanup: { status: 'incomplete', remaining: 1, restored: 0, conflicts: 0 }, outcome: 'uncertain',
      left: [], uncertain: ['flag'] }
    : undefined) });
  const session = createOwnSession({ hostPath: HOST, spawn: host.spawn, plan: plan() });
  await session.start();
  await session.setValue(FLAG, 1);
  const fenced = await session.stop();
  assert.equal(fenced.phase, 'cleanup-required');
  assert.equal(fenced.cleanup.required, true);
  assert.equal(host.child.killed, false, 'the host keeps its journal');
  assert.ok(!host.ops().includes('shutdown'));
  assert.equal((await session.stop()).phase, 'closed', 'a retried restore can still confirm');
});

test('losing the host fences the session', async () => {
  const host = fakeHost();
  const session = createOwnSession({ hostPath: HOST, spawn: host.spawn, plan: plan() });
  await session.start();
  host.close();
  await new Promise(resolve => setImmediate(resolve));
  const lost = session.snapshot();
  assert.deepEqual([lost.phase, lost.error.code, lost.cleanup.required], ['cleanup-required', 'CONNECTION_LOST', true]);
});

test('a refused init names the owner binding and needs no cleanup', async () => {
  const host = fakeHost({ init: () => ({ status: 'error', code: 'location_missing', binding: 'gold', $exit: true }) });
  const session = createOwnSession({ hostPath: HOST, spawn: host.spawn, plan: plan() });
  await assert.rejects(session.start(), error => error.code === 'START_FAILED' && error.host === 'location_missing'
    && error.binding === 'gold');
  const failed = session.snapshot();
  assert.deepEqual([failed.phase, failed.cleanup.required], ['failed', false]);
});

test('a reply that never arrives leaves only cleanup', async () => {
  const host = fakeHost({ set: () => null });
  const session = createOwnSession({ hostPath: HOST, spawn: host.spawn, plan: plan(), timeoutMs: 50 });
  await session.start();
  await rejects(session.setValue(FLAG, 1), 'OUTCOME_UNKNOWN');
  assert.equal(session.snapshot().phase, 'cleanup-required');
});

test('plans are checked before anything is spawned', () => {
  const spawnNothing = () => assert.fail('nothing may be spawned');
  for (const bad of [plan({ processId: 0 }), plan({ creationTime: '012' }), plan({ permittedModes: [] }),
    { ...plan(), controls: [{ id: FLAG, control: 'missing', name: 'Flag', type: 'toggle' }] },
    { ...plan(), controls: [{ id: FLAG, control: 'gold', name: 'Gold', type: 'toggle' }] },
    { ...plan(), locations: '' }]) {
    assert.throws(() => createOwnSession({ hostPath: HOST, spawn: spawnNothing, plan: bad }),
      error => error.code === 'INVALID_PLAN');
  }
  assert.throws(() => createOwnSession({ hostPath: 'relative/host.exe', spawn: spawnNothing, plan: plan() }), TypeError);
});

test('ownProgram generates the identity script and stable hashes', () => {
  const program = ownProgram(document);
  assert.match(program.source, /\["flag"\]=\{"flag"\}/);
  assert.equal(program.source_sha256, createHash('sha256').update(program.source).digest('hex'));
  assert.match(program.release_id, /^[0-9a-f]{32}$/);
  assert.equal(ownProgram(document).release_id, program.release_id);
  const custom = ownProgram(document, 'return {on_set=function() return {} end}');
  assert.notEqual(custom.release_id, program.release_id);
  assert.throws(() => ownProgram({ ...document, controls: [{ ...document.controls[0], id: 'Bad Id' }] }),
    error => error.code === 'INVALID_PLAN');
});

const realHost = process.env.TWEAKLOOM_OWN_HOST_TEST_EXE;
const realTarget = process.env.TWEAKLOOM_OWN_TARGET_TEST_EXE;
const python = process.env.TWEAKLOOM_TEST_PYTHON;

function fixture() {
  const child = spawn(realTarget, [], { stdio: ['pipe', 'pipe', 'ignore'], windowsHide: true });
  const lines = readline.createInterface({ input: child.stdout });
  const queue = [];
  lines.on('line', line => queue.shift()?.(JSON.parse(line)));
  const call = request => new Promise(resolve => { queue.push(resolve); child.stdin.write(JSON.stringify({ ...request, id: 1 }) + '\n'); });
  return { child, call, close: () => child.kill() };
}

test('the real host writes, observes and restores the owned fixture', {
  skip: !(realHost && realTarget && python)
    && 'set TWEAKLOOM_OWN_HOST_TEST_EXE, TWEAKLOOM_OWN_TARGET_TEST_EXE and TWEAKLOOM_TEST_PYTHON',
}, async () => {
  const target = fixture();
  try {
    const { pid } = await target.call({ op: 'hello' });
    const layout = await target.call({ op: 'layout' });
    // The same discovery helper the desktop uses for a running game's identity.
    const source = path.resolve(__dirname, '../../../src');
    const creationTime = execFileSync(python, ['-I', '-c', [
      'import sys', `sys.path.insert(0, ${JSON.stringify(source)})`,
      'from trainerctl.trainer_target import query_process_identity',
      'print(query_process_identity(int(sys.argv[1])).creation_time)'].join('\n'), String(pid)],
    { encoding: 'utf8', env: { SystemRoot: process.env.SystemRoot } }).trim();
    const at = (cell, type) => ({ kind: 'value', type, module: layout.module, offset: layout[cell] });
    const locations = JSON.stringify({ schema_version: 1, game_id: 'fixture-game',
      builds: { '1.0.0': { bindings: { flag: at('byte', 'bool'), gold: at('long', 'i32') } } } });
    const real = plan({ processId: pid, creationTime }, locations);
    const session = createOwnSession({ hostPath: realHost, plan: real, timeoutMs: 10000 });
    assert.equal((await session.start()).phase, 'ready');
    await session.setValue(FLAG, 1);
    assert.equal((await target.call({ op: 'peek', binding: 'byte' })).bytes, '01');
    assert.equal(control(await session.setValue(GOLD, 500), GOLD).value, 500);
    await target.call({ op: 'poke', binding: 'long', bytes: 'c2010000' });
    assert.equal(control(await session.refresh(), GOLD).status, 'changed');
    const closed = await session.stop();
    assert.deepEqual([closed.phase, closed.notice], ['closed', { left: [GOLD] }]);
    assert.equal((await target.call({ op: 'peek', binding: 'byte' })).bytes, '00');

    const killed = createOwnSession({ hostPath: realHost, plan: real, timeoutMs: 10000 });
    await killed.start();
    await killed.setValue(FLAG, 1);
    killed.dispose();
    await new Promise(resolve => setTimeout(resolve, 500));
    assert.deepEqual([killed.snapshot().phase, killed.snapshot().cleanup.required], ['cleanup-required', true],
      'a killed host is never reported as restored');
  } finally { target.close(); }
});

test('a held control says so, and releasing it sets the value once', async () => {
  const host = fakeHost();
  const session = createOwnSession({ hostPath: HOST, spawn: host.spawn, plan: plan(), pollMs: 0 });
  await session.start();
  const held = await session.setValue(GOLD, 500, { hold: true });
  assert.deepEqual(host.sent.at(-2), { op: 'hold', control_id: 'gold', value: 500, request_id: host.sent.at(-2).request_id });
  assert.deepEqual([control(held, GOLD).held, control(held, GOLD).value], [true, 500]);
  assert.equal(control(held, FLAG).held, false);
  const released = await session.setValue(GOLD, 9, { hold: false });
  assert.deepEqual(host.ops().slice(-3), ['release', 'set', 'observe']);
  assert.deepEqual([control(released, GOLD).held, control(released, GOLD).value], [false, 9]);
  const sent = host.sent.length;
  await rejects(session.setValue(GOLD, 1, { hold: 'yes' }), 'INVALID_VALUE');
  assert.equal(host.sent.length, sent);
  assert.throws(() => createOwnSession({ hostPath: HOST, spawn: host.spawn, plan: plan(), pollMs: 10 }), TypeError);
});

test('while ready, a bounded poll refreshes values the game changes', async () => {
  const host = fakeHost();
  const session = createOwnSession({ hostPath: HOST, spawn: host.spawn, plan: plan(), pollMs: 250 });
  await session.start();
  host.values.gold = 3; host.origin.gold = 'external';
  await new Promise(resolve => setTimeout(resolve, 700));
  assert.equal(control(session.snapshot(), GOLD).status, 'changed');
  await session.stop();
  const observed = host.ops().filter(op => op === 'observe').length;
  await new Promise(resolve => setTimeout(resolve, 600));
  assert.equal(host.ops().filter(op => op === 'observe').length, observed, 'the poll stops with the session');
});

// Several own mods on one game share one host: attach once, a load per mod,
// and every request names its mod.
const B_GOLD = 'mod:fixture-game_b:0000000000000000000000cc';
const sharedHost = overrides => {
  const host = fakeHost({
    attach: () => ({ status: 'attached', authority: 'owner-local', identity: { process_id: 77 } }),
    load: request => ({ status: 'ready', mod: request.mod, build_key: '1.0.0', unlocated: [] }),
    ...overrides,
  });
  const target = { process_id: 77, creation_time: '133000000000000000', game_id: 'fixture-game', game_build: '1.0.0',
    mode: 'single-player-offline', permitted_modes: ['single-player-offline'] };
  return { host, shared: createOwnHost({ hostPath: HOST, spawn: host.spawn, target, timeoutMs: 2000 }) };
};
const planB = () => ({ ...plan(), controls: [{ id: B_GOLD, control: 'gold', name: 'Gold', type: 'number' }] });

test('mods share one host; IN_USE names the holder; the last one out shuts the host down', async () => {
  const { host, shared } = sharedHost({
    set: request => request.mod === 'b' && !request.share ? { status: 'error', code: 'claimed', usable: true,
      binding: 'gold', holder: { mod: 'a', binding: 'gold', control_id: 'gold' } } : undefined,
  });
  const a = createOwnSession({ host: shared, modId: 'a', plan: plan(), pollMs: 0 });
  const b = createOwnSession({ host: shared, modId: 'b', plan: planB(), pollMs: 0 });
  assert.equal((await a.start()).phase, 'ready');
  assert.equal((await b.start()).phase, 'ready');
  assert.equal(host.ops().filter(op => op === 'attach').length, 1, 'one attach for every mod');
  assert.deepEqual(host.sent.filter(request => request.op === 'load').map(request => request.mod), ['a', 'b']);
  await a.setValue(GOLD, 999);
  await assert.rejects(b.setValue(B_GOLD, 5), error => error instanceof OwnSessionError && error.code === 'IN_USE'
    && error.holder?.modId === 'a' && error.holder?.controlId === GOLD);
  assert.equal(control(b.snapshot(), B_GOLD).value, 999, 'nothing was written; the read-back shows the holder value');
  await b.setValue(B_GOLD, 5, { share: true });
  const shared5 = host.sent.filter(request => request.op === 'set').at(-1);
  assert.deepEqual([shared5.mod, shared5.share, shared5.value], ['b', true, 5]);
  assert.equal((await a.stop()).phase, 'closed');
  assert.deepEqual(host.sent.filter(request => request.op === 'restore').map(request => request.mod), ['a']);
  assert.equal(host.ops().includes('shutdown'), false, 'b still runs in the host');
  assert.equal((await b.stop()).phase, 'closed');
  assert.equal(host.ops().at(-1), 'shutdown');
  assert.ok(host.sent.filter(request => request.op !== 'attach' && request.op !== 'shutdown').every(request => ['a', 'b'].includes(request.mod)));
});

test('a shared host that exits fences every mod in it', async () => {
  const { host, shared } = sharedHost();
  const a = createOwnSession({ host: shared, modId: 'a', plan: plan(), pollMs: 0 });
  const b = createOwnSession({ host: shared, modId: 'b', plan: planB(), pollMs: 0 });
  await a.start(); await b.start();
  host.close();
  await new Promise(resolve => setImmediate(resolve));
  for (const session of [a, b]) {
    assert.equal(session.snapshot().phase, 'cleanup-required');
    assert.equal(session.snapshot().error.code, 'CONNECTION_LOST');
  }
  assert.equal(shared.alive, false);
});

test('a refused load leaves the shared host to the other mods', async () => {
  const { host, shared } = sharedHost({
    load: request => request.mod === 'b' ? { status: 'error', code: 'build_unlisted' }
      : { status: 'ready', mod: request.mod, build_key: '1.0.0', unlocated: [] },
  });
  const a = createOwnSession({ host: shared, modId: 'a', plan: plan(), pollMs: 0 });
  const b = createOwnSession({ host: shared, modId: 'b', plan: planB(), pollMs: 0 });
  await a.start();
  await assert.rejects(b.start(), error => error.code === 'START_FAILED' && error.host === 'build_unlisted');
  assert.equal(b.snapshot().cleanup.required, false);
  assert.equal(host.ops().includes('shutdown'), false);
  assert.equal((await a.setValue(GOLD, 3)).phase, 'ready');
  await a.stop();
  assert.equal(host.ops().at(-1), 'shutdown');
});

test('a shared host and its members are checked', () => {
  assert.throws(() => createOwnHost({ hostPath: 'relative.exe', target: {} }), TypeError);
  assert.throws(() => createOwnSession({ host: {}, modId: 'a', plan: plan() }), TypeError);
  const { shared } = sharedHost();
  assert.throws(() => createOwnSession({ host: shared, modId: 'Bad_Name', plan: plan() }), TypeError);
});

test('a control another mod covers says so, and its held value reports paused', async () => {
  const { shared } = sharedHost({
    observe: request => ({ status: 'ok', target: 'bound', usable: true, bindings: [
      { binding: 'flag', kind: 'value', reading: 'value', value: false, origin: 'untouched', obligated: false },
      { binding: 'gold', kind: 'value', reading: 'value', value: 5, origin: 'external', obligated: true,
        ...(request.mod === 'a' ? { holder: { mod: 'b', binding: 'gold', control_id: 'gold' } } : {}) }],
      holds: request.mod === 'a' ? [{ control_id: 'gold', value: 600, interval_ms: 250, last: 'paused' }] : [] }),
  });
  const a = createOwnSession({ host: shared, modId: 'a', plan: plan(), pollMs: 0 });
  const b = createOwnSession({ host: shared, modId: 'b', plan: planB(), pollMs: 0 });
  await a.start(); await b.start();
  const gold = control(await a.refresh(), GOLD);
  assert.deepEqual([gold.held, gold.paused, gold.coveredBy], [true, true, { modId: 'b', controlId: B_GOLD }]);
  const flag = control(a.snapshot(), FLAG);
  assert.deepEqual([flag.paused, Object.hasOwn(flag, 'coveredBy')], [false, false]);
  assert.equal(Object.hasOwn(control(await b.refresh(), B_GOLD), 'coveredBy'), false);
});

