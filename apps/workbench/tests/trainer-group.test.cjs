'use strict';
const nodeTest = require('node:test');
const test = (name, fn) => nodeTest(name, { timeout: 4000 }, fn);
const assert = require('node:assert/strict');
const { createTrainerGroup } = require('../desktop/trainer-group.cjs');

const TITLE = 'fiction', VARIANT = '20';
const key = (prefix, n) => `${prefix}:${TITLE}:${String(n).repeat(24).slice(0, 24)}`;
const failure = code => Object.assign(new Error('C:\\private\\secret.dll'), { code });

// A fictional local session: the controller's own/CE path (open/start/stop).
function ownMod(controls, target = { processId: 123, creationTime: '789', gameVersion: 1 }, engine = 'own') {
  const values = new Map(), finishes = [], calls = [];
  let revision = 0, phase = 'idle', ready = false, listener;
  const snapshot = () => ({ schema: 1, revision, phase, ready, error: null,
    controls: controls.map(c => ({ id: c.id, name: c.name, type: c.type, value: values.get(c.id) ?? null,
      status: values.has(c.id) ? 'observed' : 'unknown', requested: null,
      provenance: values.has(c.id) ? 'memory-read' : 'none', ...(mod.extra?.[c.id] ?? {}) })),
    cleanup: { required: false, engineStopped: phase === 'closed', pluginUnloaded: true,
      transportDisconnected: phase === 'closed' } });
  const publish = () => { revision++; listener?.(snapshot()); };
  const prepared = () => ({
    engine, target,
    plan: { ok: true, titleId: TITLE, variantId: VARIANT, engine, controls },
    open({ onChange }) {
      listener = onChange;
      return { snapshot,
        async start() { phase = 'ready'; ready = true; publish(); return snapshot(); },
        async setValue(id, value, options) {
          const refused = mod.refuse?.(id, value, options);
          if (refused) throw refused;
          calls.push([id, value, options]); values.set(id, value); publish();
        },
        async stop() { phase = 'closed'; ready = false; publish(); return snapshot(); },
        refresh() {}, dispose() {} };
    },
    async finish(result) { finishes.push(result); },
  });
  const mod = { prepared, values, finishes, calls, refuse: null };
  return mod;
}

function setup({ base, added = {}, shortcuts, ...options } = {}) {
  const events = [], prepared = [];
  const own = base ?? ownMod([{ id: key('mod', 11), name: 'Speed', type: 'toggle' }]);
  const group = createTrainerGroup({
    prepare: async () => { throw failure('TRAINER_UNAVAILABLE'); },
    prepareAdded: async (title, variant, modId, engine) => {
      prepared.push([modId, title, variant, engine]);
      const trainer = modId === 'base-kit' ? own : added[modId];
      if (!trainer) throw failure('TOOL_FAILED');
      return trainer.prepared();
    },
    timeoutMs: 200, onChanged: state => events.push(state), shortcuts, ...options,
  });
  return { group, events, prepared, own };
}
const field = (engine = 'own') => ownMod([{ id: key('mod', 2), name: 'Gold', type: 'number' },
  { id: key('mod', 3), name: 'Fly', type: 'toggle' }], undefined, engine);
const startOwn = group => group.start({ titleId: TITLE, variantId: VARIANT, engine: 'own', modId: 'base-kit' });
const startField = (group, modId = 'field-kit') =>
  group.start({ titleId: TITLE, variantId: VARIANT, engine: 'own', modId });
async function rejects(promise, code) {
  await assert.rejects(promise, error => {
    assert.equal(error.code, code);
    assert.doesNotMatch(error.message, /private|secret|\.dll/);
    assert.equal(error.snapshot?.schema, 1, 'errors carry the group snapshot');
    return true;
  });
}

test('the initial group snapshot keeps the single-session shape and lists no mods', () => {
  const { group } = setup();
  assert.deepEqual(group.state(), { schema: 1, revision: 0, generation: 0, phase: 'idle', step: null,
    titleId: null, variantId: null, ready: false, controls: [], error: null,
    cleanup: { required: false, restoration: 'unverified', engineStopped: true, pluginUnloaded: true,
      transportDisconnected: true, hostRetired: true }, mods: [] });
  assert.throws(() => createTrainerGroup({}), TypeError);
  assert.throws(() => createTrainerGroup({ prepare: async () => {}, shortcuts: {} }), TypeError);
});

test('two mods run on one game together; stopping one restores only that mod', async () => {
  const added = { 'field-kit': field() };
  const { group, own } = setup({ added });
  const first = await startOwn(group);
  assert.deepEqual([first.phase, first.ready, first.mods.map(mod => [mod.modId, mod.engine, mod.phase])],
    ['ready', true, [['base-kit', 'own', 'ready']]]);
  const both = await startField(group);
  assert.deepEqual(both.mods.map(mod => [mod.modId, mod.phase]), [['base-kit', 'ready'], ['field-kit', 'ready']]);
  assert.notEqual(both.mods[0].generation, both.mods[1].generation);
  assert.equal(both.generation, both.mods[1].generation, 'the latest start names the group generation');
  assert.deepEqual(both.controls.map(c => [c.id, c.modId]),
    [[key('mod', 11), 'base-kit'], [key('mod', 2), 'field-kit'], [key('mod', 3), 'field-kit']]);
  // Requests reach the mod that owns the control.
  await group.setValue({ controlId: key('mod', 2), value: 500 });
  await group.setValue({ controlId: key('mod', 11), value: 1, hold: true });
  assert.deepEqual(added['field-kit'].calls, [[key('mod', 2), 500, undefined]]);
  assert.deepEqual(own.calls, [[key('mod', 11), 1, { hold: true }]]);
  const one = await group.stop({ modId: 'field-kit' });
  assert.equal(added['field-kit'].finishes.length, 1);
  assert.equal(added['field-kit'].finishes[0].clean, true);
  assert.equal(own.finishes.length, 0, 'the other mod keeps running');
  assert.deepEqual([one.phase, one.ready, one.controls.map(c => c.modId)], ['ready', true, ['base-kit']]);
  assert.deepEqual(one.mods.map(mod => [mod.modId, mod.phase]), [['base-kit', 'ready'], ['field-kit', 'closed']]);
  await rejects(group.setValue({ controlId: key('mod', 2), value: 1 }), 'NOT_READY');
  const closed = await group.stop();
  assert.deepEqual([closed.phase, closed.ready], ['closed', false]);
  assert.equal(own.finishes.length, 1);
});

test('a library DLL and a legacy added Cheat Engine table have independent lanes and control IDs', async () => {
  const library = ownMod([{ id: 'ref:20:library', name: 'Library', type: 'toggle' }]);
  const added = { 'store-trainer': field('ce') };
  const { group, prepared } = setup({ added,
    prepare: async () => ({ ...library.prepared(), async launch() {
      return { exited: new Promise(() => {}), async close() { return { retired: true }; } };
    } }),
    createServer: async () => ({ port: 1234, async waitForSession() { return {}; }, async close() {} }),
    createSession: ({ onChange }) => library.prepared().open({ onChange }),
  });
  await group.start({ titleId: TITLE, variantId: VARIANT, modId: 'store-trainer' });
  const both = await group.start({ titleId: TITLE, variantId: VARIANT, engine: 'ce', modId: 'store-trainer' });
  assert.deepEqual(prepared, [['store-trainer', TITLE, VARIANT, 'ce']]);
  assert.deepEqual(both.mods.map(mod => [mod.modId, mod.engine, mod.phase]),
    [['store-trainer', 'trainerlib', 'ready'], ['added:store-trainer', 'ce', 'ready']]);
  assert.deepEqual(both.controls.map(control => [control.id, control.modId]), [
    ['ref:20:library', 'store-trainer'], [key('mod', 2), 'added:store-trainer'], [key('mod', 3), 'added:store-trainer'],
  ]);
  await group.setValue({ controlId: key('mod', 2), value: 15 });
  assert.deepEqual(added['store-trainer'].calls, [[key('mod', 2), 15, undefined]]);
  const one = await group.stop({ modId: 'added:store-trainer' });
  assert.deepEqual(one.mods.map(mod => mod.phase), ['ready', 'closed']);
  assert.equal(library.finishes.length, 0);
  await group.stop({ modId: 'store-trainer' });
  assert.equal(library.finishes[0].clean, true);
});

test('an explicit trainerlib engine still prepares the legacy added folder', async () => {
  const calls = [];
  const { group } = setup({
    prepare: async () => assert.fail('an added trainer must not prepare the library trainer'),
    prepareAdded: async (...args) => { calls.push(args); throw failure('GAME_NOT_RUNNING'); },
  });
  await rejects(group.start({ titleId: TITLE, variantId: VARIANT, engine: 'trainerlib', modId: 'store-trainer' }),
    'GAME_NOT_RUNNING');
  assert.deepEqual(calls, [[TITLE, VARIANT, 'store-trainer', 'trainerlib']]);
  assert.equal(group.state().mods[0].modId, 'added:store-trainer');
});

test('one game at a time: a mod for another game waits for the running ones to stop', async () => {
  const { group, prepared } = setup({ added: { 'field-kit': field() } });
  await startOwn(group);
  await rejects(group.start({ titleId: 'other-game', variantId: VARIANT, engine: 'own', modId: 'field-kit' }),
    'OTHER_GAME_RUNNING');
  await rejects(group.start({ titleId: TITLE, variantId: '21', engine: 'own', modId: 'field-kit' }),
    'OTHER_GAME_RUNNING');
  assert.deepEqual(prepared.map(row => row[0]), ['base-kit'], 'nothing else was prepared');
  await group.stop();
  // Once nothing runs, the other game is admitted (this fixture mod then fails its own plan check).
  assert.notEqual((await group.start({ titleId: 'other-game', variantId: VARIANT, engine: 'own', modId: 'field-kit' })
    .catch(error => error)).code, 'OTHER_GAME_RUNNING');
});

test('a mod prepared against a restarted game process is refused and releases its admission', async () => {
  const restarted = ownMod([{ id: key('mod', 2), name: 'Gold', type: 'number' }],
    { processId: 124, creationTime: '790', gameVersion: 1 });
  const { group } = setup({ added: { 'field-kit': restarted } });
  await startOwn(group);
  await rejects(startField(group), 'GAME_PROCESS_CHANGED');
  assert.deepEqual(restarted.finishes, [{ clean: true, snapshot: { phase: 'failed' } }]);
  assert.equal(group.state().ready, true, 'the running mod is untouched');
});

test('the shortcut helper merges every running trainer in order', async () => {
  const contexts = [];
  const shortcuts = { async setContext(input) { contexts.push(input); return { available: true }; } };
  const added = { 'field-kit': field(), 'extra-kit': ownMod([{ id: key('mod', 4), name: 'Jump', type: 'toggle' }]) };
  const { group } = setup({ added, shortcuts });
  await startField(group);
  await startOwn(group);
  await startField(group, 'extra-kit');
  const ids = input => input?.plan.controls.map(c => c.id) ?? null;
  assert.deepEqual(ids(contexts.at(-1)), [key('mod', 11), key('mod', 4), key('mod', 2), key('mod', 3)]);
  assert.deepEqual(contexts.at(-1).target, { processId: 123, creationTime: '789' });
  assert.deepEqual([contexts.at(-1).plan.titleId, contexts.at(-1).plan.variantId], [TITLE, VARIANT]);
  await group.stop({ modId: 'field-kit' });
  assert.deepEqual(ids(contexts.at(-1)), [key('mod', 11), key('mod', 4)]);
  await group.stop();
  assert.equal(contexts.at(-1), null);
});

test('an unconfirmed shortcut retirement keeps that mod fenced', async () => {
  const shortcuts = { async setContext(input) { return input ? { available: true } : { available: false, reason: 'cleanup-unconfirmed' }; } };
  const { group, own } = setup({ shortcuts });
  await startOwn(group);
  const closed = await group.stop();
  assert.equal(own.finishes[0].clean, false);
  assert.equal(closed.phase, 'cleanup-required');
  assert.equal(closed.mods[0].cleanup.required, true);
});

test('control and selection requests are validated before any mod is touched', async () => {
  const { group, prepared } = setup({ added: { 'field-kit': field() } });
  for (const input of [null, {}, { titleId: TITLE }, { titleId: TITLE, variantId: VARIANT, engine: 'ce' },
    { titleId: TITLE, variantId: VARIANT, modId: 'Bad_Name', engine: 'own' },
    { titleId: TITLE, variantId: VARIANT, engine: 'own' },
    { titleId: TITLE, variantId: VARIANT, engine: 'own', modId: 'added:store-trainer' },
    { titleId: TITLE, variantId: VARIANT, modId: 'field-kit' },
    { titleId: TITLE, variantId: VARIANT, engine: 'own', extra: 1 }])
    await rejects(group.start(input), 'INVALID_REQUEST');
  assert.deepEqual(prepared, []);
  for (const input of [{ controlId: 'x', value: 1 }, { controlId: 'mod:a:b', value: 1 }, { controlId: key('mod', 11) },
    { controlId: key('own', 1), value: 1 }, { controlId: key('mod', 11), value: 1, other: true }])
    await rejects(group.setValue(input), 'INVALID_REQUEST');
  await rejects(group.setValue({ controlId: key('mod', 9), value: 1 }), 'NOT_READY');
  await rejects(group.stop({ modId: 'Bad' }), 'INVALID_REQUEST');
  assert.equal((await group.stop({ modId: 'unknown' })).phase, 'idle');
  const noAdded = createTrainerGroup({ prepare: async () => {} });
  await rejects(noAdded.start({ titleId: TITLE, variantId: VARIANT, engine: 'own', modId: 'field-kit' }), 'INVALID_REQUEST');
});

test('a failed mod start reports its own code and leaves the running mods alone', async () => {
  const { group } = setup({ added: {} });
  await startOwn(group);
  await rejects(startField(group), 'TOOL_FAILED');
  const after = group.state();
  assert.equal(after.ready, true);
  assert.deepEqual(after.mods.map(mod => [mod.modId, mod.phase]), [['base-kit', 'ready'], ['field-kit', 'failed']]);
});

test('stopGeneration stops only the mod that generation started', async () => {
  const added = { 'field-kit': field() };
  const { group, own } = setup({ added });
  const first = await startOwn(group);
  await startField(group);
  await rejects(group.stopGeneration(-1), 'INVALID_REQUEST');
  assert.equal((await group.stopGeneration(9999)).ready, true);
  const after = await group.stopGeneration(first.generation);
  assert.equal(own.finishes.length, 1);
  assert.deepEqual(after.mods.map(mod => [mod.modId, mod.phase]), [['base-kit', 'closed'], ['field-kit', 'ready']]);
});

test('shutdown stops every mod and refuses new work', async () => {
  const added = { 'field-kit': field() };
  const { group, own } = setup({ added });
  await startOwn(group);
  await startField(group);
  await group.shutdown();
  assert.equal(own.finishes.length + added['field-kit'].finishes.length, 2);
  await rejects(startOwn(group), 'CLOSED');
  await rejects(group.setValue({ controlId: key('mod', 11), value: 1 }), 'CLOSED');
});

test('observers see every change with a rising revision and cannot alter the group state', async () => {
  const { group, events } = setup();
  await startOwn(group);
  assert.ok(events.length >= 2);
  assert.ok(events.every((event, index) => index === 0 || event.revision > events[index - 1].revision));
  events.at(-1).controls.length = 0;
  assert.equal(group.state().controls.length, 1);
});

test('IN_USE keeps its holder and share reaches the own session', async () => {
  const added = { 'field-kit': field() };
  // The fictional host refuses a write over base-kit's change unless shared.
  added['field-kit'].refuse = (id, value, options) => options?.share !== true
    && Object.assign(new Error('claimed'), { code: 'IN_USE', holder: { modId: 'base-kit', controlId: key('mod', 11) } });
  const { group } = setup({ added });
  await startOwn(group);
  await startField(group);
  await assert.rejects(group.setValue({ controlId: key('mod', 2), value: 5 }), error => {
    assert.equal(error.code, 'IN_USE');
    assert.deepEqual(error.detail, { modId: 'base-kit', controlId: key('mod', 11) });
    assert.equal(error.snapshot.ready, true, 'a refusal leaves every mod running');
    return true;
  });
  await group.setValue({ controlId: key('mod', 2), value: 5, share: true });
  assert.deepEqual(added['field-kit'].calls.at(-1), [key('mod', 2), 5, { share: true }]);
  // A third-party trainer cannot share: there is nothing it could check.
  await rejects(group.setValue({ controlId: key('mod', 11), value: 1, share: 'yes' }), 'INVALID_REQUEST');
});

test('a conflicting legacy added store-trainer names its added lane', async () => {
  const holder = { modId: 'store-trainer', controlId: key('mod', 2) };
  const base = ownMod([{ id: key('mod', 11), name: 'Speed', type: 'toggle' }]);
  base.extra = { [key('mod', 11)]: { coveredBy: holder } };
  base.refuse = () => Object.assign(new Error('claimed'), { code: 'IN_USE', holder });
  const { group } = setup({ base, added: { 'store-trainer': field() } });
  await startField(group, 'store-trainer');
  const both = await startOwn(group);
  const expected = { ...holder, modId: 'added:store-trainer' };
  assert.deepEqual(both.controls.find(control => control.id === key('mod', 11)).coveredBy, expected);
  await assert.rejects(group.setValue({ controlId: key('mod', 11), value: 1 }), error => {
    assert.equal(error.code, 'IN_USE');
    assert.deepEqual(error.detail, expected);
    return true;
  });
  await group.stop();
});

test('added mods join the shortcut plan by display name, then folder name', async () => {
  const contexts = [];
  const shortcuts = { async setContext(input) { contexts.push(input); return { available: true }; } };
  const named = (id, name) => {
    const mod = ownMod([{ id: key('mod', id), name: 'X', type: 'toggle' }]);
    const prepared = mod.prepared;
    mod.prepared = () => { const context = prepared(); context.plan.modName = name; return context; };
    return mod;
  };
  const added = { 'a-mod': named(4, 'Zebra Kit'), 'z-mod': named(5, 'Alpha Kit') };
  const { group } = setup({ added, shortcuts });
  await startField(group, 'a-mod');
  await startField(group, 'z-mod');
  assert.deepEqual(contexts.at(-1).plan.controls.map(c => c.id), [key('mod', 5), key('mod', 4)]);
});

test('each mod says where it runs once prepared: own mods inject nothing', async () => {
  const inside = field();
  const prepared = inside.prepared;
  inside.prepared = () => { const context = prepared(); context.plan.hosting = { mode: 'game', activationFlags: 0 }; return context; };
  const { group } = setup({ added: { 'field-kit': inside } });
  await startOwn(group);
  const both = await startField(group);
  assert.deepEqual(both.mods.map(mod => [mod.modId, mod.hosting]), [['base-kit', null], ['field-kit', 'game']]);
});

test('paused and coveredBy pass through for own controls, IDs only', async () => {
  const own = ownMod([{ id: key('mod', 11), name: 'Speed', type: 'toggle' }, { id: key('mod', 12), name: 'Gold', type: 'number' }]);
  own.extra = { [key('mod', 11)]: { held: true, paused: true, coveredBy: { modId: 'field-kit', controlId: key('mod', 2) } },
    [key('mod', 12)]: { paused: false, coveredBy: { modId: 'Bad Mod', controlId: 'C:/x' } } };
  const { group } = setup({ base: own });
  await startOwn(group);
  const [speed, gold] = group.state().controls;
  assert.deepEqual([speed.held, speed.paused, speed.coveredBy], [true, true, { modId: 'field-kit', controlId: key('mod', 2) }]);
  assert.deepEqual([gold.paused, Object.hasOwn(gold, 'coveredBy')], [false, false], 'a malformed holder is dropped');
});
