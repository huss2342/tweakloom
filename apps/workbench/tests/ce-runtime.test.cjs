'use strict';

// A Cheat Engine table mod through the group controller (multi-mod C1):
// fictional project root (with a fictional host image for the pipe relay), an
// injected tool result, the in-memory relay and Cheat Engine (ce-fakes.cjs)
// and the real process fence. No Cheat Engine, no game, no Electron.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const path = require('node:path');
const { createHash } = require('node:crypto');
const { fixtureTempDirectory } = require('./fixture-temp.cjs');
const { createCeFakes } = require('./ce-fakes.cjs');
const { createCePreparation } = require('../desktop/ce-runtime.cjs');
const { createTrainerGroup } = require('../desktop/trainer-group.cjs');
const { createProcessFence } = require('../desktop/process-fence.cjs');
const { nativeFiles } = require('../desktop/trainer-native-runtime.cjs');

const GOD = 'mod:fiction_field-kit:000000000000000000000001';
const GOLD = 'mod:fiction_field-kit:000000000000000000000002';
const TABLE = Buffer.from('<CheatTable><CheatEntries/></CheatTable>\n');
const sha = bytes => createHash('sha256').update(bytes).digest('hex');
const CE = { ok: true, path: 'C:\\Fictional\\Cheat Engine\\cheatengine-x86_64.exe', sha256: 'c'.repeat(64) };
const HOST = Buffer.from('fictional own host image');

async function projectRoot(t) {
  const root = await fs.mkdtemp(path.join(fixtureTempDirectory(), 'tweakloom-ce-runtime-'));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  await fs.mkdir(path.join(root, 'Trainers/fiction/field-kit'), { recursive: true });
  await fs.writeFile(path.join(root, 'Trainers/fiction/field-kit/Field Kit.CT'), TABLE);
  // The shipped host, whose --pipe-relay mode holds the local pipe.
  await fs.mkdir(path.join(root, 'app/native/own'), { recursive: true });
  await fs.writeFile(path.join(root, 'app/native/own/tweakloom-own-host.exe'), HOST);
  await fs.writeFile(path.join(root, 'app/native/own/receipt.json'), JSON.stringify({ schema: 1,
    filename: 'tweakloom-own-host.exe', adapter: 'windows-owner-v1', sha256: sha(HOST) }));
  return root;
}

function toolResult({ project = {}, target = {} } = {}) {
  return {
    plan: { ok: true, schemaVersion: 1, titleId: 'fiction', variantId: '20', loader: 'own', releaseEligible: false },
    project: { ok: true, name: 'Field Kit', releaseEligible: false,
      table: { path: 'Trainers/fiction/field-kit/Field Kit.CT', sha256: sha(TABLE), bytes: TABLE.length },
      controls: [{ id: GOD, key: '3', name: 'God mode', type: 'toggle', category: 'Field Kit' },
        { id: GOLD, key: '1', name: 'Gold', type: 'number', category: 'Field Kit' }], ...project },
    target: { ok: true, schemaVersion: 1, titleId: 'fiction', variantId: '20', processId: 4321,
      creationTime: '133000000000000009', gameVersion: 555, ...target },
  };
}

function group(root, { result = toolResult(), ce = createCeFakes(), cheatEngine = async () => CE, readyTimeoutMs = 3000 } = {}) {
  const prepareCe = createCePreparation({ root, runTool: async () => result, spawn: ce.ceSpawn, relaySpawn: ce.relaySpawn,
    cheatEngine, readyTimeoutMs });
  return createTrainerGroup({ prepare: async () => assert.fail('not used'), timeoutMs: 5000,
    prepareAdded: (titleId, variantId, modId, engine) => (assert.equal(engine, 'ce'), prepareCe(titleId, variantId, { modId })) });
}
const startTable = runner => runner.start({ titleId: 'fiction', variantId: '20', engine: 'ce', modId: 'field-kit' });
async function records(root) {
  const folder = path.join(root, '.workbench/native-sessions/process-4321-133000000000000009');
  return Promise.all((await fs.readdir(folder)).filter(name => name.endsWith('.json'))
    .map(async name => JSON.parse(await fs.readFile(path.join(folder, name), 'utf8'))));
}

test('a managed table uses its exact object and cannot name another trainer folder', async t => {
  const root = await projectRoot(t), ce = createCeFakes();
  const modId = 'dp-' + 'a'.repeat(40);
  const relative = `data/library/_datapacks/objects/${'b'.repeat(64)}/trainer/${modId}/fixture.ct`;
  const installed = path.join(root, relative);
  await fs.mkdir(path.dirname(installed), { recursive: true });
  await fs.writeFile(installed, TABLE);
  const result = toolResult();
  const runner = group(root, { result, ce });
  const start = () => runner.start({ titleId: 'fiction', variantId: '20', engine: 'ce', modId });
  result.project.table.path = relative.replace(modId, 'dp-' + 'c'.repeat(40));
  await assert.rejects(start(), error => error.code === 'TOOL_FAILED');
  assert.equal(ce.children.length, 0);
  result.project.table.path = relative;
  assert.equal((await start()).mods[0].modId, modId);
  const session = path.dirname(ce.children[0].args[0]);
  assert.deepEqual(await fs.readFile(path.join(session, 'table.CT')), TABLE);
  await runner.stop();
});

test('a table mod starts in the owner\'s Cheat Engine, switches entries, and stop undoes and closes it', async t => {
  const root = await projectRoot(t), ce = createCeFakes();
  const runner = group(root, { ce });
  const ready = await startTable(runner);
  const [relay] = ce.relays.values();
  assert.equal(path.basename(relay.file), 'tweakloom-own-host.exe');
  assert.equal(path.dirname(path.dirname(relay.file)), path.join(root, '.workbench/ce-sessions'),
    'a private verified copy of the shipped host holds the pipe');
  assert.deepEqual(await fs.readFile(relay.file), HOST);
  assert.deepEqual([ready.phase, ready.mods[0].modId, ready.mods[0].engine], ['ready', 'field-kit', 'ce']);
  assert.equal(ce.children[0].file, CE.path, 'the owner\'s own Cheat Engine, never a bundled one');
  const session = path.dirname(ce.children[0].args[0]);
  assert.equal(path.dirname(session), path.join(root, '.workbench/ce-sessions'));
  assert.deepEqual(await fs.readFile(path.join(session, 'table.CT')), TABLE, 'exactly the recorded bytes');
  assert.equal(ce.seen.find(message => message.op === 'load').path, path.join(session, 'table.CT'));
  await runner.setValue({ controlId: GOD, value: 1 });
  assert.equal(ce.entries.get('3').active, true);
  const held = await runner.setValue({ controlId: GOLD, value: 500, hold: true });
  assert.equal(held.controls.find(control => control.id === GOLD).held, true);
  await assert.rejects(runner.setValue({ controlId: GOLD, value: 5, share: true }), { code: 'INVALID_REQUEST' },
    'Cheat Engine cannot be asked about claims');
  const [running] = await records(root);
  assert.deepEqual([running.engine, running.modId, running.clean, running.targetResident], ['ce', 'field-kit', false, 'unknown']);
  const closed = await runner.stop({ modId: 'field-kit' });
  assert.deepEqual([closed.phase, closed.cleanup.required], ['closed', false]);
  assert.deepEqual(ce.seen.slice(-2).map(message => message.op), ['restore', 'bye']);
  const [done] = await records(root);
  assert.deepEqual([done.clean, done.targetResident], [true, 'unknown']);
  // Cheat Engine may have loaded helpers into the game: only another in-game trainer must wait.
  const fence = createProcessFence({ directory: path.join(root, '.workbench/native-sessions'), files: nativeFiles,
    fail: code => { throw Object.assign(new Error(code), { code }); } });
  await assert.rejects(fence.admit({ processId: 4321, creationTime: '133000000000000009', engine: 'trainerlib', inGame: true }),
    { code: 'GAME_RESTART_REQUIRED' });
  (await fence.admit({ processId: 4321, creationTime: '133000000000000009', engine: 'own' })).release();
});

test('no Cheat Engine installed: refused before the game is fenced', async t => {
  const root = await projectRoot(t);
  await assert.rejects(startTable(group(root, { cheatEngine: async () => ({ ok: false, code: 'CE_MISSING' }) })),
    { code: 'CE_MISSING' });
  await assert.rejects(fs.readdir(path.join(root, '.workbench/native-sessions/process-4321-133000000000000009')),
    { code: 'ENOENT' });
});

test('the owner not running the script fails the start and leaves a clean record', async t => {
  const root = await projectRoot(t);
  await assert.rejects(startTable(group(root, { ce: createCeFakes({ connect: false }), readyTimeoutMs: 200 })),
    { code: 'CE_START_FAILED' });
  const [record] = await records(root);
  assert.equal(record.clean, true);
});

test('a table changed after the tool read it is refused before Cheat Engine starts', async t => {
  const root = await projectRoot(t), ce = createCeFakes();
  await fs.writeFile(path.join(root, 'Trainers/fiction/field-kit/Field Kit.CT'), 'swapped');
  await assert.rejects(startTable(group(root, { ce })), { code: 'CE_MOD_CHANGED' });
  assert.equal(ce.children.length, 0);
});

test('store refusals and malformed tool output become fixed codes', async t => {
  const root = await projectRoot(t);
  for (const [project, code] of [[{ ok: false, error: { code: 'MOD_NOT_ACKNOWLEDGED' } }, 'CE_MOD_NOT_ACKNOWLEDGED'],
    [{ ok: false, error: { code: 'MOD_CHANGED' } }, 'CE_MOD_CHANGED'],
    [{ ok: false, error: { code: 'MOD_TABLE_INVALID' } }, 'CE_TABLE_INVALID'],
    [{ ok: false, error: { code: 'MOD_SOMETHING' } }, 'CE_MOD_UNAVAILABLE'],
    [{ controls: [{ id: 'own:x:000000000000000000000001', key: '3', name: 'X', type: 'toggle', category: 'Field Kit' }] }, 'TOOL_FAILED'],
    [{ table: { path: '../outside.CT', sha256: 'a'.repeat(64) } }, 'TOOL_FAILED']]) {
    const result = toolResult({ project });
    await assert.rejects(startTable(group(root, { result })), { code }, code);
  }
});

test('a missing or altered relay helper is refused before Cheat Engine starts', async t => {
  for (const damage of [root => fs.rm(path.join(root, 'app/native/own/tweakloom-own-host.exe')),
    root => fs.writeFile(path.join(root, 'app/native/own/tweakloom-own-host.exe'), 'altered')]) {
    const root = await projectRoot(t), ce = createCeFakes();
    await damage(root);
    await assert.rejects(startTable(group(root, { ce })), { code: 'CE_RELAY_UNAVAILABLE' });
    assert.equal(ce.children.length + ce.relays.size, 0);
  }
});
