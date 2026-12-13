'use strict';

// Own-mod preparation and the controller's own engine: fictional project roots,
// an injected tool result and a scripted host. One optional case drives the
// real tweakloom-own-host against the owned memory fixture (never a game); set
// TWEAKLOOM_OWN_HOST_TEST_EXE, TWEAKLOOM_OWN_TARGET_TEST_EXE and
// TWEAKLOOM_TEST_PYTHON to run it.

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const path = require('node:path');
const readline = require('node:readline');
const { createHash } = require('node:crypto');
const { EventEmitter } = require('node:events');
const { PassThrough, Writable } = require('node:stream');
const { execFileSync, spawn: nativeSpawn } = require('node:child_process');
const { pathToFileURL } = require('node:url');
const { fixtureTempDirectory } = require('./fixture-temp.cjs');
const { createOwnPreparation } = require('../desktop/own-runtime.cjs');
const { createNativeController } = require('../desktop/trainer-controller.cjs');
const { createTrainerGroup } = require('../desktop/trainer-group.cjs');
const { installTrainerIpc } = require('../desktop/trainer-ipc.cjs');

const FLAG = 'mod:fiction_base-kit:0000000000000000000000aa';
const GOLD = 'mod:fiction_base-kit:0000000000000000000000bb';
const HOST = Buffer.from('fictional own host image');
const sha = bytes => createHash('sha256').update(bytes).digest('hex');
const toggle = { kind: 'toggle', default: false };
const whole = { kind: 'number', default: 7, min: 0, max: 100000, step: 1 };
const DOCUMENT = {
  schema_version: 1,
  controls: [
    { id: 'flag', label: 'Flag', description: '', required_benefits: [], bindings: ['flag'], value: toggle },
    { id: 'gold', label: 'Gold', description: '', required_benefits: [], bindings: ['gold'], value: whole },
  ],
  bindings: [{ id: 'flag', value: toggle }, { id: 'gold', value: whole }],
};

function snapshotResult({ project = {}, target = {}, plan = {} } = {}) {
  return {
    plan: { ok: true, schemaVersion: 1, titleId: 'fiction', variantId: '20', platform: 'steam', loader: 'own',
      correlationIds: ['steam:123'], versionPath: null, version: { algorithm: 'pe-coff-timestamp', supportedVersions: null },
      execution: false, releaseEligible: false, ...plan },
    project: { ok: true, gameId: 'example-game', draft: false, mode: 'owner-local', document: DOCUMENT, source: null,
      locations: '{"schema_version":1}', execution: 'owner-local', releaseEligible: false,
      controls: [{ id: FLAG, control: 'flag', name: 'Flag', type: 'toggle', category: 'Base Kit' },
        { id: GOLD, control: 'gold', name: 'Gold', type: 'number', min: 0, max: 100000, step: 1, category: 'Base Kit' }], ...project },
    target: { ok: true, schemaVersion: 1, titleId: 'fiction', variantId: '20', platform: 'steam', appId: '123',
      processId: 4321, creationTime: '133000000000000009', architecture: 'x64', gameVersion: 555,
      supportedVersion: null, identity: 'snapshot', requiresRevalidation: true, ...target },
  };
}

async function projectRoot(t, { host = HOST, receipt = {} } = {}) {
  const parent = fixtureTempDirectory();
  const root = await fs.mkdtemp(path.join(parent, 'tweakloom-own-'));
  const directory = path.join(root, 'app/native/own');
  await fs.mkdir(directory, { recursive: true });
  if (host) await fs.writeFile(path.join(directory, 'tweakloom-own-host.exe'), host);
  await fs.writeFile(path.join(directory, 'receipt.json'), JSON.stringify({ schema: 1,
    filename: 'tweakloom-own-host.exe', adapter: 'windows-owner-v1', sha256: sha(HOST), ...receipt }));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  return root;
}

// A scripted host: undefined falls through to the default reply, null sends none.
function fakeHost(overrides = {}) {
  const values = { flag: false, gold: 7 }, origin = { flag: 'untouched', gold: 'untouched' }, sent = [];
  const holds = new Set();
  const defaults = {
    // Every own mod joins one shared host: attach once, then load per mod. An
    // init override scripts the load reply (a refused load leaves the host up).
    attach: () => ({ status: 'attached', authority: 'owner-local', identity: { process_id: 4321 } }),
    load: request => {
      const scripted = overrides.init?.(request);
      if (!scripted) return { status: 'ready', mod: request.mod, build_key: '555', unlocated: [] };
      const { $exit, ...body } = scripted;
      return body.status === 'ready' ? { ...body, mod: request.mod } : body;
    },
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
  const children = [];
  const spawn = (file, args) => {
    const child = new EventEmitter();
    child.pid = 77; child.file = file; child.stdout = new PassThrough();
    const close = () => { if (child.closed) return; child.closed = true; child.stdout.end();
      setImmediate(() => child.emit('close', 0)); };
    child.kill = close;
    child.stdin = new Writable({ write(chunk, _encoding, done) {
      for (const line of chunk.toString().split('\n').filter(Boolean)) {
        const request = JSON.parse(line); sent.push(request);
        let reply = overrides[request.op]?.(request);
        if (reply === undefined) reply = defaults[request.op](request);
        if (reply) {
          const { $exit, ...body } = reply;
          setImmediate(() => { child.stdout.write(JSON.stringify({ request_id: request.request_id, ...body }) + '\n');
            if ($exit) close(); });
        }
      }
      done();
    } });
    children.push(child);
    return child;
  };
  return { spawn, sent, values, origin, children, ops: () => sent.map(request => request.op) };
}

// The one session record kept for this process incarnation (process-fence.cjs).
const records = async (root, pid = 4321, creationTime = '133000000000000009') => {
  const directory = path.join(root, '.workbench/native-sessions', `process-${pid}-${creationTime}`);
  const names = (await fs.readdir(directory)).filter(name => name.endsWith('.json'));
  assert.equal(names.length, 1);
  return JSON.parse(await fs.readFile(path.join(directory, names[0]), 'utf8'));
};

test('Lua preparation admits the added trainer and fences the process before the host runs', async t => {
  const root = await projectRoot(t), host = fakeHost(), calls = [];
  const prepare = createOwnPreparation({ root, spawn: host.spawn,
    runTool: async (name, args) => { calls.push([name, ...args]); return snapshotResult(); } });
  await assert.rejects(prepare('fiction', '20'), { code: 'TOOL_FAILED' });
  const context = await prepare('fiction', '20', { modId: 'base-kit' });
  assert.deepEqual(calls, [['own_target.py', '--title', 'fiction', '--variant', '20', '--root', root, '--mod', 'base-kit']]);
  assert.deepEqual(context.plan, { ok: true, titleId: 'fiction', variantId: '20', engine: 'own', controls: [
    { id: FLAG, name: 'Flag', type: 'toggle', category: 'Base Kit' },
    { id: GOLD, name: 'Gold', type: 'number', min: 0, max: 100000, step: 1, category: 'Base Kit' }],
    modId: 'base-kit', modName: 'Base Kit' });
  assert.deepEqual(context.target, { processId: 4321, creationTime: '133000000000000009', gameVersion: 555 });
  await assert.rejects(records(root), { code: 'ENOENT' }, 'nothing is fenced before the host is admitted');
  const session = await context.open({ timeoutMs: 5000 });
  const fence = await records(root);
  assert.deepEqual([fence.engine, fence.clean, fence.targetResident, fence.hostImageSha256],
    ['own', false, false, sha(HOST)]);
  assert.equal(host.children.length, 0, 'the host is not spawned until start');
  const ready = await session.start();
  assert.equal(ready.phase, 'ready');
  const admitted = host.children[0].file;
  assert.equal(path.dirname(path.dirname(admitted)), path.join(root, '.workbench/native-sessions'));
  assert.deepEqual(await fs.readFile(admitted), HOST, 'a private verified copy runs, never app/');
  assert.equal(host.sent[0].target.game_build, '555');
  assert.equal(host.sent[0].target.mode, 'owner-local');
  const load = host.sent.find(request => request.op === 'load');
  assert.equal(load.mod, 'base-kit', 'the added trainer uses its ID in the shared host');
  assert.match(load.program.source, /local targets=/, 'the untouched starter means the generated script');
  await session.stop();
  await context.finish({ clean: true, snapshot: { phase: 'closed' } });
  assert.deepEqual([(await records(root)).clean, (await records(root)).restoration], [true, 'settled']);
});

test('a dirty process record blocks the own engine too; a resident in-game trainer does not', async t => {
  for (const [record, code] of [[{ clean: false }, 'PREVIOUS_SESSION_UNCERTAIN'],
    [{ clean: true, targetResident: true }, null]]) {
    const root = await projectRoot(t);
    const directory = path.join(root, '.workbench/native-sessions');
    await fs.mkdir(directory, { recursive: true });
    await fs.writeFile(path.join(directory, 'process-4321-133000000000000009.json'), JSON.stringify({ schema: 1,
      processId: 4321, creationTime: '133000000000000009', ...record }));
    const prepare = createOwnPreparation({ root, runTool: async () => snapshotResult() });
    if (code) { await assert.rejects(prepare('fiction', '20', { modId: 'base-kit' }), { code }); continue; }
    // Nothing is injected by this engine, so a trainer left inside the game is no reason to restart it.
    const context = await prepare('fiction', '20', { modId: 'base-kit' });
    await context.finish({ clean: true, snapshot: { phase: 'closed' } });
  }
});

test('tool refusals become fixed owner or discovery codes', async t => {
  const root = await projectRoot(t);
  const cases = [
    [{ project: { ok: false, error: { code: 'LOCATIONS_MISSING' } } }, 'OWN_LOCATIONS_MISSING'],
    [{ project: { ok: false, error: { code: 'SOURCE_UNAVAILABLE' } } }, 'OWN_SOURCE_UNAVAILABLE'],
    [{ project: { ok: false, error: { code: 'CONTROLS_UNSUPPORTED' } } }, 'OWN_CONTROLS_UNSUPPORTED'],
    [{ plan: { ok: false, error: { code: 'TITLE_NOT_FOUND' } } }, 'TITLE_NOT_FOUND'],
    [{ target: { ok: false, error: { code: 'GAME_NOT_RUNNING' } } }, 'GAME_NOT_RUNNING'],
    [{ project: { releaseEligible: true } }, 'TOOL_FAILED'],
    [{ plan: { loader: 'trainerlib' } }, 'TOOL_FAILED'],
    [{ project: { controls: [{ id: 'ref:20:health', control: 'flag', name: 'Flag', type: 'toggle' }] } }, 'TOOL_FAILED'],
    [{ target: { processId: 0 } }, 'TARGET_CHANGED'],
  ];
  for (const [change, code] of cases) {
    const result = snapshotResult(change);
    if (change.plan?.ok === false) result.plan = { ok: false, schemaVersion: 1, error: change.plan.error };
    const prepare = createOwnPreparation({ root, runTool: async () => result });
    await assert.rejects(prepare('fiction', '20', { modId: 'base-kit' }), { code }, JSON.stringify(change));
  }
  const prepare = createOwnPreparation({ root, runTool: async () => assert.fail('no tool for invalid IDs') });
  await assert.rejects(prepare('../fiction', '20'), { code: 'TOOL_FAILED' });
});

test('code-first Lua problems reach the page with their lines, checked field by field', async t => {
  const root = await projectRoot(t);
  const problems = [{ line: 3, code: 'control_invalid', message: 'mod.number("gold"): min and max are required' },
    { line: 'x', code: 'Bad Code', message: 'bell\u0007', extra: 'dropped' }, null];
  const result = snapshotResult({ project: { ok: false, error: { code: 'LUA_PROBLEMS', problems } } });
  const prepare = createOwnPreparation({ root, runTool: async () => result });
  await assert.rejects(prepare('fiction', '20', { modId: 'base-kit' }), error => {
    assert.equal(error.code, 'OWN_LUA_PROBLEMS');
    assert.deepEqual(error.detail, { problems: [
      { line: 3, code: 'control_invalid', message: 'mod.number("gold"): min and max are required' },
      { line: null, code: 'problem', message: '' }] });
    return true;
  });
  const twice = snapshotResult({ project: { ok: false, error: { code: 'LOCATIONS_TWICE', problems } } });
  await assert.rejects(createOwnPreparation({ root, runTool: async () => twice })('fiction', '20', { modId: 'base-kit' }),
    error => error.code === 'OWN_LOCATIONS_TWICE' && error.detail === undefined);
  // The controller keeps them on its failed snapshot for the page.
  const controller = createNativeController({ prepare: async () => assert.fail('the trainerlib engine is not used'),
    prepareOwn: (titleId, variantId) => prepare(titleId, variantId, { modId: 'base-kit' }), timeoutMs: 5000 });
  await assert.rejects(controller.start({ titleId: 'fiction', variantId: '20', engine: 'own' }), { code: 'OWN_LUA_PROBLEMS' });
  const failed = controller.state();
  assert.deepEqual([failed.phase, failed.error.code, failed.error.detail.problems.map(row => row.line)],
    ['failed', 'OWN_LUA_PROBLEMS', [3, null]]);
});

test('the host must exist and match its receipt before anything is fenced', async t => {
  for (const [options, code] of [[{ host: null }, 'OWN_HOST_MISSING'],
    [{ host: Buffer.from('tampered') }, 'OWN_HOST_INVALID'], [{ receipt: { adapter: 'windows-rpm-v1' } }, 'OWN_HOST_INVALID']]) {
    const root = await projectRoot(t, options);
    const context = await createOwnPreparation({ root, runTool: async () => snapshotResult() })('fiction', '20', { modId: 'base-kit' });
    await assert.rejects(context.open({ timeoutMs: 1000 }), { code });
    await assert.rejects(records(root), { code: 'ENOENT' });
  }
});

test('host refusals become owner codes naming the binding or the observed build', async t => {
  for (const [reply, code, detail] of [
    [{ status: 'error', code: 'build_unlisted', $exit: true }, 'OWN_BUILD_UNLISTED', { build: '555' }],
    [{ status: 'error', code: 'location_missing', binding: 'gold', $exit: true }, 'OWN_LOCATIONS_INVALID', { binding: 'gold' }],
    [{ status: 'error', code: 'pattern_ambiguous', binding: 'flag', $exit: true }, 'OWN_LOCATION_NOT_FOUND', { binding: 'flag' }],
    [{ status: 'error', code: 'target_changed', $exit: true }, 'TARGET_CHANGED', undefined],
  ]) {
    const root = await projectRoot(t), host = fakeHost({ init: () => reply });
    const context = await createOwnPreparation({ root, spawn: host.spawn, runTool: async () => snapshotResult() })('fiction', '20', { modId: 'base-kit' });
    const session = await context.open({ timeoutMs: 5000 });
    await assert.rejects(session.start(), error => error.code === code
      && JSON.stringify(error.detail) === JSON.stringify(detail));
  }
});

function ownController(root, host, extra = {}) {
  const prepare = createOwnPreparation({ root, spawn: host.spawn, runTool: async () => snapshotResult() });
  return createNativeController({ prepare: async () => assert.fail('the trainerlib engine is not used'),
    prepareOwn: (titleId, variantId) => prepare(titleId, variantId, { modId: 'base-kit' }), timeoutMs: 5000, ...extra });
}

test('the controller runs an own session: read-back values, soft refusals and a clean stop', async t => {
  const root = await projectRoot(t);
  const host = fakeHost({ set: request => request.control_id === 'gold' && request.value === 13
    ? { status: 'error', code: 'unresolved', usable: true } : undefined });
  const controller = ownController(root, host);
  const ready = await controller.start({ titleId: 'fiction', variantId: '20', engine: 'own' });
  assert.equal(ready.phase, 'ready');
  assert.deepEqual(ready.controls.map(c => [c.id, c.type, c.value, c.status, c.provenance]),
    [[FLAG, 'toggle', 0, 'observed', 'memory-read'], [GOLD, 'number', 7, 'observed', 'memory-read']]);
  assert.deepEqual([ready.controls[1].min, ready.controls[1].max, ready.controls[1].step], [0, 100000, 1]);
  const on = await controller.setValue({ controlId: FLAG, value: 1 });
  assert.equal(on.controls[0].value, 1);
  await assert.rejects(controller.setValue({ controlId: GOLD, value: 13 }), { code: 'UNRESOLVED' });
  assert.equal(controller.state().phase, 'ready', 'an absent value does not end the session');
  await assert.rejects(controller.setValue({ controlId: 'mod:fiction_base-kit:nothex', value: 1 }), { code: 'INVALID_REQUEST' });
  const held = await controller.setValue({ controlId: GOLD, value: 500, hold: true });
  assert.deepEqual([held.controls[1].held, held.controls[1].value], [true, 500]);
  assert.equal(held.controls[0].held, false);
  const released = await controller.setValue({ controlId: GOLD, value: 9, hold: false });
  assert.equal(released.controls[1].held, false);
  await assert.rejects(controller.setValue({ controlId: GOLD, value: 9, hold: 'yes' }), { code: 'INVALID_REQUEST' });
  const closed = await controller.stop();
  assert.deepEqual([closed.phase, closed.cleanup.required, closed.error], ['closed', false, null]);
  assert.deepEqual(host.ops().slice(-2), ['restore', 'shutdown']);
  assert.equal((await records(root)).clean, true);
});

test('a refused own start reports the owner code and detail and leaves a clean record', async t => {
  const root = await projectRoot(t);
  const host = fakeHost({ init: () => ({ status: 'error', code: 'build_unlisted', $exit: true }) });
  const controller = ownController(root, host);
  await assert.rejects(controller.start({ titleId: 'fiction', variantId: '20', engine: 'own' }),
    { code: 'OWN_BUILD_UNLISTED' });
  const failed = controller.state();
  assert.deepEqual([failed.phase, failed.error.code, failed.error.detail, failed.cleanup.required],
    ['failed', 'OWN_BUILD_UNLISTED', { build: '555' }, false]);
  assert.equal((await records(root)).clean, true, 'nothing was attached, so the process is not fenced');
});

test('a Lua failure after start restores and reports it without fencing the game', async t => {
  const root = await projectRoot(t);
  const host = fakeHost({ set: () => ({ status: 'error', code: 'script_failed', usable: false }) });
  const controller = ownController(root, host);
  await controller.start({ titleId: 'fiction', variantId: '20', engine: 'own' });
  await assert.rejects(controller.setValue({ controlId: FLAG, value: 1 }), { code: 'SCRIPT_FAILED' });
  const after = controller.state();
  assert.deepEqual([after.phase, after.error.code, after.cleanup.required], ['failed', 'SCRIPT_FAILED', false]);
  assert.ok(host.ops().includes('restore'));
});

test('the own engine is opt-in and its request shape is exact', async t => {
  const plain = createNativeController({ prepare: async () => assert.fail('not reached') });
  await assert.rejects(plain.start({ titleId: 'fiction', variantId: '20', engine: 'own' }), { code: 'RUNTIME_MISSING' });
  const root = await projectRoot(t);
  const controller = ownController(root, fakeHost());
  for (const bad of [{ titleId: 'fiction', variantId: '20', engine: 'mirror' },
    { titleId: 'fiction', variantId: '20', engine: 'own', path: 'x' }]) {
    await assert.rejects(controller.start(bad), { code: 'INVALID_REQUEST' });
  }
});

test('IPC carries the Lua engine and added trainer control IDs', async () => {
  const root = path.resolve('fictional-project'), file = path.join(root, 'mirror-catalog/browser.html');
  const frame = { url: pathToFileURL(file).href }, handlers = new Map(), calls = [];
  const contents = { mainFrame: frame, isDestroyed: () => false, getURL: () => frame.url, send: () => {} };
  const window = { isDestroyed: () => false, webContents: contents };
  const controller = Object.fromEntries(['state', 'start', 'setValue', 'stop', 'stopGeneration']
    .map(name => [name, async (...args) => { calls.push([name, ...args]); return { generation: 1 }; }]));
  installTrainerIpc({ ipcMain: { handle: (id, fn) => handlers.set(id, fn) }, root, getMainWindow: () => window,
    getCurrentFile: () => file, controller, validateCatalog: async () => true });
  const event = { sender: contents, senderFrame: frame };
  const start = handlers.get('tweakloom:trainer:start'), set = handlers.get('tweakloom:trainer:set-value');
  await start(event, { titleId: 'fiction', variantId: '20', engine: 'own', modId: 'base-kit' });
  await start(event, { titleId: 'fiction', variantId: '20' });
  await set(event, { controlId: FLAG, value: 1 });
  await set(event, { controlId: FLAG, value: 1, hold: true });
  for (const bad of [{ titleId: 'fiction', variantId: '20', engine: 'mirror' }, { titleId: 'fiction', variantId: '20', engine: 1 }])
    await assert.rejects(start(event, bad));
  for (const bad of [{ controlId: 'mod:fiction_base-kit:short', value: 1 }, { controlId: 'own:../x:0000000000000000000000aa', value: 1 },
    { controlId: FLAG, value: 1, hold: 'yes' }])
    await assert.rejects(set(event, bad));
  assert.deepEqual(calls.map(call => call[0]), ['start', 'start', 'setValue', 'setValue']);
});

const realHost = process.env.TWEAKLOOM_OWN_HOST_TEST_EXE;
const realTarget = process.env.TWEAKLOOM_OWN_TARGET_TEST_EXE;
const python = process.env.TWEAKLOOM_TEST_PYTHON;

test('the controller drives the real host against the owned fixture end to end', {
  skip: !(realHost && realTarget && python)
    && 'set TWEAKLOOM_OWN_HOST_TEST_EXE, TWEAKLOOM_OWN_TARGET_TEST_EXE and TWEAKLOOM_TEST_PYTHON',
}, async t => {
  const fixture = nativeSpawn(realTarget, [], { stdio: ['pipe', 'pipe', 'ignore'], windowsHide: true });
  t.after(() => fixture.kill());
  const lines = readline.createInterface({ input: fixture.stdout }), queue = [];
  lines.on('line', line => queue.shift()?.(JSON.parse(line)));
  const call = request => new Promise(resolve => { queue.push(resolve);
    fixture.stdin.write(JSON.stringify({ ...request, id: 1 }) + '\n'); });
  const { pid } = await call({ op: 'hello' });
  const layout = await call({ op: 'layout' });
  const source = path.resolve(__dirname, '../../../src');
  const creationTime = execFileSync(python, ['-I', '-c', ['import sys', `sys.path.insert(0, ${JSON.stringify(source)})`,
    'from trainerctl.trainer_target import query_process_identity',
    'print(query_process_identity(int(sys.argv[1])).creation_time)'].join('\n'), String(pid)],
  { encoding: 'utf8', env: { SystemRoot: process.env.SystemRoot } }).trim();
  const image = await fs.readFile(realHost);
  const root = await projectRoot(t, { host: image, receipt: { sha256: sha(image) } });
  const at = (cell, type) => ({ kind: 'value', type, module: layout.module, offset: layout[cell] });
  const result = snapshotResult({
    project: { locations: JSON.stringify({ schema_version: 1, game_id: 'example-game',
      builds: { 555: { bindings: { flag: at('byte', 'bool'), gold: at('long', 'i32') } } } }) },
    target: { processId: pid, creationTime } });
  const prepare = createOwnPreparation({ root, runTool: async () => result });
  const controller = createNativeController({ prepare: async () => assert.fail('not used'), timeoutMs: 20000,
    prepareOwn: (titleId, variantId) => prepare(titleId, variantId, { modId: 'base-kit' }) });
  const ready = await controller.start({ titleId: 'fiction', variantId: '20', engine: 'own' });
  assert.equal(ready.phase, 'ready', JSON.stringify(ready.error));
  await controller.setValue({ controlId: FLAG, value: 1 });
  assert.equal((await call({ op: 'peek', binding: 'byte' })).bytes, '01');
  assert.equal((await controller.setValue({ controlId: GOLD, value: 500 })).controls[1].value, 500);
  // Freeze: the game spends gold and the host puts it back on its own.
  assert.equal((await controller.setValue({ controlId: GOLD, value: 500, hold: true })).controls[1].held, true);
  await call({ op: 'poke', binding: 'long', bytes: 'c2010000' });
  let back = false;
  for (let attempt = 0; attempt < 50 && !back; attempt++) {
    await new Promise(resolve => setTimeout(resolve, 100));
    back = (await call({ op: 'peek', binding: 'long' })).bytes === 'f4010000';
  }
  assert.ok(back, 'the held value came back');
  const closed = await controller.stop();
  assert.deepEqual([closed.phase, closed.cleanup.required], ['closed', false]);
  assert.equal((await call({ op: 'peek', binding: 'byte' })).bytes, '00');
  assert.equal((await call({ op: 'peek', binding: 'long' })).bytes, '07000000');
  const journal = await records(root, pid, creationTime);
  assert.deepEqual([journal.engine, journal.clean, journal.targetResident], ['own', true, false]);
});

test('two own mods share the real host: asked first, shared, and each stop restores exactly', {
  skip: !(realHost && realTarget && python)
    && 'set TWEAKLOOM_OWN_HOST_TEST_EXE, TWEAKLOOM_OWN_TARGET_TEST_EXE and TWEAKLOOM_TEST_PYTHON',
}, async t => {
  const fixture = nativeSpawn(realTarget, [], { stdio: ['pipe', 'pipe', 'ignore'], windowsHide: true });
  t.after(() => fixture.kill());
  const lines = readline.createInterface({ input: fixture.stdout }), queue = [];
  lines.on('line', line => queue.shift()?.(JSON.parse(line)));
  const call = request => new Promise(resolve => { queue.push(resolve);
    fixture.stdin.write(JSON.stringify({ ...request, id: 1 }) + '\n'); });
  const { pid } = await call({ op: 'hello' });
  const layout = await call({ op: 'layout' });
  const source = path.resolve(__dirname, '../../../src');
  const creationTime = execFileSync(python, ['-I', '-c', ['import sys', `sys.path.insert(0, ${JSON.stringify(source)})`,
    'from trainerctl.trainer_target import query_process_identity',
    'print(query_process_identity(int(sys.argv[1])).creation_time)'].join('\n'), String(pid)],
  { encoding: 'utf8', env: { SystemRoot: process.env.SystemRoot } }).trim();
  const image = await fs.readFile(realHost);
  const root = await projectRoot(t, { host: image, receipt: { sha256: sha(image) } });
  const at = (cell, type) => ({ kind: 'value', type, module: layout.module, offset: layout[cell] });
  const locations = JSON.stringify({ schema_version: 1, game_id: 'example-game',
    builds: { 555: { bindings: { flag: at('byte', 'bool'), gold: at('long', 'i32') } } } });
  const MOD_FLAG = 'mod:fiction_field-kit:0000000000000000000000cc';
  const MOD_GOLD = 'mod:fiction_field-kit:0000000000000000000000dd';
  const base = snapshotResult({ project: { locations }, target: { processId: pid, creationTime } });
  const added = snapshotResult({ project: { locations, controls: [
    { id: MOD_FLAG, control: 'flag', name: 'Flag', type: 'toggle', category: 'Field Kit' },
    { id: MOD_GOLD, control: 'gold', name: 'Gold', type: 'number', min: 0, max: 100000, step: 1, category: 'Field Kit' }] },
  target: { processId: pid, creationTime } });
  const prepareOwn = createOwnPreparation({ root, runTool: async (_name, args) => args.at(-1) === 'field-kit' ? added : base });
  const group = createTrainerGroup({ prepare: async () => assert.fail('not used'), timeoutMs: 20000,
    prepareAdded: (titleId, variantId, modId) => prepareOwn(titleId, variantId, { modId }) });
  assert.equal((await group.start({ titleId: 'fiction', variantId: '20', engine: 'own', modId: 'base-kit' })).phase, 'ready');
  const both = await group.start({ titleId: 'fiction', variantId: '20', engine: 'own', modId: 'field-kit' });
  assert.deepEqual(both.mods.map(mod => [mod.modId, mod.phase]), [['base-kit', 'ready'], ['field-kit', 'ready']]);
  const long = async () => (await call({ op: 'peek', binding: 'long' })).bytes;
  await group.setValue({ controlId: GOLD, value: 999 });
  assert.equal(await long(), 'e7030000');
  await assert.rejects(group.setValue({ controlId: MOD_GOLD, value: 5 }), error => error.code === 'IN_USE'
    && error.detail?.modId === 'base-kit' && error.detail?.controlId === GOLD);
  assert.equal(await long(), 'e7030000', 'asked first: nothing was written');
  await group.setValue({ controlId: MOD_GOLD, value: 5, share: true });
  assert.equal(await long(), '05000000');
  // The covered mod stops first: it writes nothing; field-kit now owes the original.
  const one = await group.stop({ modId: 'base-kit' });
  assert.equal(one.mods.find(mod => mod.modId === 'base-kit').phase, 'closed');
  assert.equal(await long(), '05000000');
  const all = await group.stop({ modId: 'field-kit' });
  assert.deepEqual([all.phase, all.cleanup.required], ['closed', false]);
  assert.equal(await long(), '07000000', 'the true original is back');
  const folder = path.join(root, '.workbench/native-sessions', `process-${pid}-${creationTime}`);
  const records = await Promise.all((await fs.readdir(folder)).filter(name => name.endsWith('.json'))
    .map(async name => JSON.parse(await fs.readFile(path.join(folder, name), 'utf8'))));
  assert.deepEqual(records.map(record => [record.modId, record.clean]).sort(),
    [['base-kit', true], ['field-kit', true]]);
});
