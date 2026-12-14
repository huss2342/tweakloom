'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { createDatapackHandler } = require('../desktop/datapack-ipc.cjs');

test('datapack scans use only locally observed game IDs and do not run on open', async () => {
  const requests = [];
  let scans = 0;
  const manager = createDatapackHandler({
    root: 'workbench-fixture',
    canApply: () => true,
    discover: async () => {
      scans++;
      return { games: [{ app_id: '80001', name: 'Fiction' }], complete: false };
    },
    run: async (root, request) => {
      assert.equal(root, 'workbench-fixture');
      requests.push(request);
      return { ok: true };
    },
  });
  await manager.handle({ operation: 'sources' });
  assert.equal(scans, 0);
  assert.deepEqual(requests, [{ operation: 'sources' }]);
  assert.deepEqual(await manager.handle({ operation: 'preview', steam_ids: ['99'] }),
    { ok: false, code: 'BAD_REQUEST' });
  await manager.handle({ operation: 'preview', mode: 'installed' });
  assert.deepEqual(requests[1], {
    operation: 'preview', mode: 'installed', steam_ids: ['80001'], scan_complete: false,
  });
});

test('one apply at a time and a trainer starting during discovery blocks it', async () => {
  let releaseScan, active = false;
  const manager = createDatapackHandler({
    root: 'workbench-fixture',
    canApply: () => !active,
    discover: () => new Promise(resolve => { releaseScan = resolve; }),
    run: () => assert.fail('apply must not launch'),
  });
  const started = manager.handle({ operation: 'apply' });
  assert.equal(manager.applying(), true);
  assert.deepEqual(await manager.handle({ operation: 'preview' }), { ok: false, code: 'SYNC_BUSY' });
  active = true;
  releaseScan({ games: [], complete: true });
  assert.deepEqual(await started, { ok: false, code: 'TRAINER_ACTIVE' });
  assert.equal(manager.applying(), false);
});
