'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const path = require('node:path');
const { fixtureTempDirectory } = require('./fixture-temp.cjs');
const { createProcessFence } = require('../desktop/process-fence.cjs');
const { nativeFiles } = require('../desktop/trainer-native-runtime.cjs');

const PID = 4321, CREATED = '133000000000000009';
const fail = code => { const error = new Error(code); error.code = code; throw error; };
const game = (extra = {}) => ({ processId: PID, creationTime: CREATED, ...extra });

async function fixture(t, files = nativeFiles) {
  const root = await fs.mkdtemp(path.join(fixtureTempDirectory(), 'tweakloom-process-fence-'));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  const directory = path.join(root, '.workbench', 'native-sessions');
  const fence = createProcessFence({ directory, files, fail });
  const put = async (relative, value) => {
    const file = path.join(directory, ...relative.split('/'));
    await fs.mkdir(path.dirname(file), { recursive: true });
    await fs.writeFile(file, typeof value === 'string' ? value : JSON.stringify(value));
  };
  const sessionFiles = async (pid = PID, created = CREATED) => {
    try { return (await fs.readdir(path.join(directory, `process-${pid}-${created}`))).filter(name => name.endsWith('.json')); }
    catch (error) { if (error.code === 'ENOENT') return []; throw error; }
  };
  const read = async (ticket, pid = PID, created = CREATED) => JSON.parse(await fs.readFile(
    path.join(directory, `process-${pid}-${created}`, `${ticket.sessionId}.json`), 'utf8'));
  return { root, directory, fence, put, sessionFiles, read };
}

test('several running sessions share one game process without fencing each other', async t => {
  const f = await fixture(t);
  const own = await f.fence.admit(game({ engine: 'own' }));
  await own.write({ clean: false, titleId: 'fiction' });
  const trainer = await f.fence.admit(game({ engine: 'trainerlib' }));
  await trainer.write({ clean: false, titleId: 'fiction' });
  const second = await f.fence.admit(game({ engine: 'own' }));
  assert.equal(new Set([own.sessionId, trainer.sessionId, second.sessionId]).size, 3);
  assert.equal((await f.sessionFiles()).length, 2, 'one record per written session');
  const record = await f.read(own);
  assert.deepEqual([record.schema, record.engine, record.processId, record.creationTime, record.clean, record.targetResident],
    [2, 'own', PID, CREATED, false, false]);
  const pointer = JSON.parse(await fs.readFile(path.join(f.directory, 'current.json'), 'utf8'));
  assert.equal(pointer.sessionId, trainer.sessionId, 'the diagnostic pointer names the latest write');
  await second.finish({ clean: true });
  await own.finish({ clean: true, phase: 'closed' });
  assert.equal((await f.read(own)).clean, true);
  await trainer.finish({ clean: true });
  assert.ok(await f.fence.admit(game({ engine: 'trainerlib' })));
});

test('an unconfirmed cleanup that is no longer running fences only its own incarnation', async t => {
  const f = await fixture(t);
  const dirty = await f.fence.admit(game({ engine: 'own' }));
  await dirty.write({ clean: false });
  await dirty.finish({ clean: false, phase: 'cleanup-required' });
  for (const engine of ['own', 'trainerlib'])
    await assert.rejects(f.fence.admit(game({ engine })), { code: 'PREVIOUS_SESSION_UNCERTAIN' });
  // A later clean session on another incarnation never erases the dirty record.
  const other = await f.fence.admit(game({ engine: 'own', creationTime: '133000000000000010' }));
  await other.write({ clean: false });
  await other.finish({ clean: true });
  await assert.rejects(f.fence.admit(game({ engine: 'own' })), { code: 'PREVIOUS_SESSION_UNCERTAIN' });
});

test('a crashed main process leaves its unclean records fencing the game', async t => {
  const f = await fixture(t);
  const crashed = await f.fence.admit(game({ engine: 'own' }));
  await crashed.write({ clean: false });
  // A new main process has no running sessions: model it with a fresh state directory view.
  const copy = path.join(f.root, 'copy');
  await fs.cp(f.directory, copy, { recursive: true });
  const restarted = createProcessFence({ directory: copy, files: nativeFiles, fail });
  await assert.rejects(restarted.admit(game({ engine: 'own' })), { code: 'PREVIOUS_SESSION_UNCERTAIN' });
  await crashed.finish({ clean: true });
});

test('only one in-game trainer per process lifetime; external and own engines still run beside it', async t => {
  const f = await fixture(t);
  const inGame = await f.fence.admit(game({ engine: 'trainerlib', inGame: true }));
  await assert.rejects(f.fence.admit(game({ engine: 'trainerlib', inGame: true })), { code: 'GAME_RESTART_REQUIRED' },
    'even before it writes its record');
  await inGame.write({ clean: false, targetResident: true });
  const external = await f.fence.admit(game({ engine: 'trainerlib' }));
  const own = await f.fence.admit(game({ engine: 'own' }));
  await inGame.finish({ clean: true, targetResident: true });
  await assert.rejects(f.fence.admit(game({ engine: 'trainerlib', inGame: true })), { code: 'GAME_RESTART_REQUIRED' },
    'the resident engine stays until the game exits');
  for (const ticket of [external, own]) await ticket.finish({ clean: true });
  assert.ok(await f.fence.admit(game({ engine: 'trainerlib' })));
  assert.ok(await f.fence.admit(game({ engine: 'trainerlib', inGame: true, creationTime: '133000000000000011' })),
    'a restarted game is a new incarnation');
});

test('an in-game trainer that never launched leaves no residency', async t => {
  const f = await fixture(t);
  const ticket = await f.fence.admit(game({ engine: 'trainerlib', inGame: true }));
  ticket.release();
  const next = await f.fence.admit(game({ engine: 'trainerlib', inGame: true }));
  await next.write({ clean: false, targetResident: true });
  await next.finish({ clean: true, targetResident: false });
  assert.ok(await f.fence.admit(game({ engine: 'trainerlib', inGame: true })));
});

test('concurrent in-game admissions are serialized: exactly one succeeds', async t => {
  const f = await fixture(t);
  const results = await Promise.allSettled([1, 2, 3].map(() => f.fence.admit(game({ engine: 'trainerlib', inGame: true }))));
  assert.equal(results.filter(result => result.status === 'fulfilled').length, 1);
  assert.ok(results.filter(result => result.status === 'rejected').every(result => result.reason.code === 'GAME_RESTART_REQUIRED'));
});

test('records from earlier versions are read, honoured and never rewritten', async t => {
  for (const [record, engine, inGame, code] of [
    [{ clean: false }, 'own', false, 'PREVIOUS_SESSION_UNCERTAIN'],
    [{ clean: true, targetResident: true }, 'trainerlib', true, 'GAME_RESTART_REQUIRED'],
    [{ clean: true, targetResident: true }, 'trainerlib', false, null],
    [{ clean: true, targetResident: true }, 'own', false, null],
  ]) {
    const f = await fixture(t);
    const legacy = { schema: 1, processId: PID, creationTime: CREATED, ...record };
    await f.put(`process-${PID}-${CREATED}.json`, legacy);
    if (code) await assert.rejects(f.fence.admit(game({ engine, inGame })), { code });
    else (await f.fence.admit(game({ engine, inGame }))).release();
    assert.deepEqual(JSON.parse(await fs.readFile(path.join(f.directory, `process-${PID}-${CREATED}.json`), 'utf8')), legacy);
  }
});

test('a dirty legacy pointer without its own record is preserved before admission', async t => {
  const f = await fixture(t);
  await f.put('current.json', { schema: 1, clean: false, processId: PID, creationTime: CREATED });
  await assert.rejects(f.fence.admit(game({ engine: 'own' })), { code: 'PREVIOUS_SESSION_UNCERTAIN' });
  assert.equal(JSON.parse(await fs.readFile(path.join(f.directory, `process-${PID}-${CREATED}.json`), 'utf8')).clean, false);
  assert.ok(await f.fence.admit(game({ engine: 'own', creationTime: '133000000000000012' })));
});

test('a current pointer whose session record is missing is restored as that record', async t => {
  const f = await fixture(t);
  const sessionId = '0f0e0d0c-0b0a-4908-8706-050403020100';
  await f.put('current.json', { schema: 2, sessionId, engine: 'trainerlib', clean: false, targetResident: false,
    processId: PID, creationTime: CREATED });
  await assert.rejects(f.fence.admit(game({ engine: 'own' })), { code: 'PREVIOUS_SESSION_UNCERTAIN' });
  assert.deepEqual(await f.sessionFiles(), [`${sessionId}.json`]);
});

test('malformed or foreign records fail closed; interrupted temporary files are ignored', async t => {
  const sessionId = '0f0e0d0c-0b0a-4908-8706-050403020100';
  const good = { schema: 2, sessionId, engine: 'own', clean: true, targetResident: false, processId: PID, creationTime: CREATED };
  for (const bad of [{ ...good, schema: 1 }, { ...good, sessionId: 'other' }, { ...good, engine: 'mystery' },
    { ...good, clean: 'yes' }, { ...good, targetResident: 'maybe' }, { ...good, processId: 1 },
    { ...good, creationTime: '133000000000000010' }, 'not json', []]) {
    const f = await fixture(t);
    await f.put(`process-${PID}-${CREATED}/${sessionId}.json`, typeof bad === 'string' ? bad : JSON.stringify(bad));
    await assert.rejects(f.fence.admit(game({ engine: 'own' })), { code: 'PREVIOUS_SESSION_UNCERTAIN' });
  }
  const f = await fixture(t);
  await f.put(`process-${PID}-${CREATED}/${sessionId}.json`, good);
  await f.put(`process-${PID}-${CREATED}/.${sessionId}.tmp`, '{"partial":');
  (await f.fence.admit(game({ engine: 'own' }))).release();
});

test('too many records for one process fail closed', async t => {
  const f = await fixture(t);
  const folder = path.join(f.directory, `process-${PID}-${CREATED}`);
  await fs.mkdir(folder, { recursive: true });
  await Promise.all(Array.from({ length: 513 }, (_, index) => fs.writeFile(path.join(folder, `extra-${index}.txt`), 'x')));
  await assert.rejects(f.fence.admit(game({ engine: 'own' })), { code: 'PREVIOUS_SESSION_UNCERTAIN' });
});

test('a final record that cannot be written leaves the earlier unclean record fencing the process', async t => {
  let refuse = false;
  const files = { ...nativeFiles, atomicJson: async (file, value) => {
    if (refuse) throw Object.assign(new Error('fictional write failure'), { code: 'EACCES' });
    return nativeFiles.atomicJson(file, value);
  } };
  const f = await fixture(t, files);
  const ticket = await f.fence.admit(game({ engine: 'own' }));
  await ticket.write({ clean: false });
  refuse = true;
  await assert.rejects(ticket.finish({ clean: true }), { code: 'EACCES' });
  refuse = false;
  await assert.rejects(f.fence.admit(game({ engine: 'own' })), { code: 'PREVIOUS_SESSION_UNCERTAIN' });
});

test('a session that never wrote leaves nothing behind, and a released ticket cannot write', async t => {
  const f = await fixture(t);
  const ticket = await f.fence.admit(game({ engine: 'own' }));
  assert.equal(ticket.written, false);
  await ticket.finish({ clean: false });
  assert.deepEqual(await f.sessionFiles(), []);
  await assert.rejects(ticket.write({ clean: false }), TypeError);
});

test('invalid configuration and admissions are programming errors', async t => {
  const f = await fixture(t);
  assert.throws(() => createProcessFence({ directory: f.directory, files: {}, fail }), TypeError);
  assert.throws(() => createProcessFence({ directory: f.directory, files: nativeFiles }), TypeError);
  for (const input of [{}, game({ engine: 'mystery' }), game({ engine: 'own', processId: 0 }),
    game({ engine: 'own', creationTime: '18446744073709551616' }), game({ engine: 'own', inGame: 'yes' })])
    await assert.rejects(f.fence.admit(input), TypeError);
  const ticket = await f.fence.admit(game({ engine: 'own' }));
  await assert.rejects(ticket.write(null), TypeError);
  ticket.release();
});
