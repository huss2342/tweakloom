'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { createGameLauncher } = require('../desktop/game-launch.cjs');
function fixture() {
  const opened = [], calls = [];
  const f = { metadata: { ok: true, schemaVersion: 1, titleId: 'fiction', variantId: '20',
    platform: 'steam', appIds: ['123'] }, inventory: { complete: true, games: [{ app_id: '123' }] } };
  f.launch = createGameLauncher({ root: process.cwd(),
    runTool: async (...args) => { calls.push(args); return f.metadata; },
    discover: async () => {
      if (f.discoveryError) throw f.discoveryError;
      return f.inventory;
    },
    openExternal: async url => { opened.push(url); await f.wait; if (f.fail) throw new Error('private path'); } });
  return Object.assign(f, { opened, calls });
}
const selection = { titleId: 'fiction', variantId: '20' };
test('opens only selected installed Steam identity without preparing or starting trainer', async () => {
  const f = fixture();
  assert.deepEqual(await f.launch(selection), { status: 'requested' });
  assert.deepEqual(f.opened, ['steam://run/123']);
  assert.equal(f.calls[0][0], 'trainer_plan.py');
  assert.ok(f.calls[0][1].includes('--game-launch'));
});
test('invalid metadata, selections, incomplete/missing/ambiguous installs never open', async () => {
  const mutations = [
    f => { f.metadata.appIds = ['123/anything']; },
    f => { f.metadata.appIds = ['123', '123']; },
    f => { f.metadata.platform = 'epic'; },
    f => { f.metadata.variantId = '99'; },
    f => { f.metadata = { ok: false, error: { code: 'SOURCE_UNAVAILABLE', message: 'private' } }; },
    f => { f.inventory.complete = false; },
    f => { f.inventory.games = []; },
    f => { f.metadata.appIds.push('456'); f.inventory.games.push({ app_id: '456' }); },
  ];
  for (const mutate of mutations) {
    const f = fixture(); mutate(f);
    await assert.rejects(f.launch(selection), error => !error.message.includes('private'));
    assert.deepEqual(f.opened, []);
  }
  const f = fixture();
  await assert.rejects(f.launch({ ...selection, url: 'steam://run/456' }));
  assert.equal(f.calls.length, 0);
});
test('authorization is rechecked after discovery, immediately before opening', async () => {
  const f = fixture(); let checks = 0;
  await assert.rejects(f.launch(selection, async () => { checks++; throw new Error('denied'); }), /denied/);
  assert.equal(checks, 1); assert.deepEqual(f.opened, []);
});
test('duplicate pending launch is refused and failed opener can be retried', async () => {
  const f = fixture(); let finish;
  f.wait = new Promise(resolve => { finish = resolve; });
  const pending = f.launch(selection);
  await assert.rejects(f.launch(selection), error => error.code === 'GAME_LAUNCH_BUSY');
  finish(); await pending;
  f.fail = true;
  await assert.rejects(f.launch(selection), error => error.code === 'GAME_LAUNCH_FAILED' && !error.message.includes('private'));
  f.fail = false; await f.launch(selection);
});

test('failed Steam discovery reports a public error and releases the launch request for retry', async () => {
  const f = fixture();
  f.discoveryError = new Error('Could not read private Steam library path');

  await assert.rejects(f.launch(selection), {
    code: 'GAME_INSTALL_UNCERTAIN',
    message: 'Installed game could not be matched uniquely. Check Steam and refresh your library.',
  });
  assert.deepEqual(f.opened, []);

  f.discoveryError = null;
  assert.deepEqual(await f.launch(selection), { status: 'requested' });
  assert.deepEqual(f.opened, ['steam://run/123']);
});
