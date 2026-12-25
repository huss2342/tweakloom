'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { createDatapackHandler } = require('../desktop/datapack-ipc.cjs');

function downloadsView() {
  const vm = require('node:vm');
  const source = require('node:fs').readFileSync(require.resolve('../shell/datapacks.js'), 'utf8');
  const controls = new Map();
  const requests = [];
  const modes = ['installed', 'all', 'custom'].map(value => ({ ...node(), value, checked: value === 'all' }));
  function node() {
    return {
      children: [], handlers: {}, value: '',
      append(...items) { this.children.push(...items); },
      replaceChildren(...items) { this.children = items; },
      addEventListener(name, fn) { this.handlers[name] = fn; },
      setAttribute() {}, focus() {}, reportValidity() { return true; },
      showModal() { this.open = true; },
    };
  }
  const document = {
    createElement: node, querySelectorAll: () => modes,
    getElementById(id) {
      if (!controls.has(id)) controls.set(id, node());
      return controls.get(id);
    },
  };
  const repair = { id: 'kit', name: 'Kit', kind: 'trainer', managed: true, status: 'changed', bytes: 42 };
  const game = { id: 'station', title: 'Station', managed: true,
    packages: [repair, { ...repair, id: 'map', kind: 'map', status: 'installed' }] };
  const window = { tweakloomDatapacks: { close() {}, async request(request) {
    if (request.operation !== 'sources') requests.push(request);
    return { ok: false };
  } } };
  const context = vm.createContext({ window, document, game, repair });
  vm.runInContext(source, context);
  function inputById(id, parent = controls.get('games')) {
    if (parent.id === id) return parent;
    for (const child of parent.children) {
      const found = inputById(id, child);
      if (found) return found;
    }
  }
  return { requests, controls, inputById, evaluate: script => vm.runInContext(script, context) };
}

test('a fresh catalog starts empty and one checked map never adds its sibling trainer', () => {
  const { evaluate, controls, inputById } = downloadsView();
  evaluate(`
    resetSource();
    torrentFile = 'YQ==';
    games = [game];
    catalog = { removal_suggestions: [] };
    for (const item of game.packages) { item.status = 'available'; item.managed = false; }
    renderGames();
  `);
  const review = () => JSON.parse(JSON.stringify(evaluate('previewRequest(false, false, "")')));
  const gameBox = () => inputById('game-station');
  assert.equal(review().mode, 'custom');
  assert.deepEqual(review().selected, []);
  const checkMap = checked => {
    const box = inputById('pack-map');
    box.checked = checked;
    box.handlers.change();
  };
  checkMap(true);
  assert.equal(gameBox().indeterminate, true);
  assert.deepEqual(review().selected, ['station']);
  assert.deepEqual(review().excluded_packages, ['kit']);
  assert.match(controls.get('selected-count').textContent, /1 pack to download .*42 B/);
  checkMap(false);
  assert.deepEqual(review().selected, []);
  assert.equal(gameBox().checked, false);
  gameBox().checked = true;
  gameBox().handlers.change();
  assert.deepEqual(review().excluded_packages, []);
  assert.match(controls.get('selected-count').textContent, /2 packs to download .*84 B/);
  controls.get('clear-selection').handlers.click();
  assert.deepEqual(review().selected, []);
  assert.equal(controls.get('apply-changes').disabled, true);
});

test('confirmation shows the local target and includes staging space before peer consent', () => {
  const { evaluate, controls } = downloadsView();
  evaluate(`
    reviewed = { reply: { actions: [{ action: 'install' }], token: 'token', peer_transfer: true,
      download_bytes: 100, disk_bytes: 300, free_bytes: 399, destination: 'fixture/managed' } };
    updateApply();
  `);
  assert.equal(controls.get('apply-changes').disabled, true);
  evaluate('reviewed.reply.free_bytes = 400; updateApply(); confirmApply()');
  assert.equal(controls.get('confirm-downloads').open, true);
  assert.equal(controls.get('confirm-target').textContent, 'fixture/managed');
  assert.match(controls.get('confirm-space').textContent, /400 B needed .*400 B available/);
  assert.equal(controls.get('peer-consent').checked, false);
  assert.equal(controls.get('confirm-changes').disabled, true);
});

test('reinstalling one trainer previews just that receipt even when all games were selected', async () => {
  const { evaluate, requests } = downloadsView();
  const row = evaluate(`
    games = [game];
    torrentFile = 'YQ==';
    removeGames.add('station');
    packageRow(repair, game, new Set());
  `);
  row.children.find(item => item.className === 'pack-repair').handlers.click();
  assert.equal(requests.length, 1);
  const request = requests[0];
  assert.equal(request.operation, 'preview');
  assert.equal(request.mode, 'custom');
  assert.equal(request.torrent_file, 'YQ==');
  assert.deepEqual([...request.repairs], ['kit']);
  assert.deepEqual([...request.selected, ...request.removals], []);
  assert.equal(evaluate('packageSelected(game.packages[1], game, mode())'), false);
});

test('local torrent data is bounded, progress is numeric and cancellation targets only the active worker', async () => {
  let ready;
  const started = new Promise(resolve => { ready = resolve; });
  const manager = createDatapackHandler({
    root: 'fixture', canApply: () => true, discover: async () => ({ games: [], complete: true }),
    run: (_root, _request, _input, transfer) => new Promise(resolve => {
      transfer.stop = () => resolve({ ok: false, code: 'PEER_CANCELLED' });
      transfer.bytes = 4096;
      ready();
    }),
  });
  assert.deepEqual(await manager.handle({ operation: 'preview', torrent_file: 'C:\\secret' }),
    { ok: false, code: 'BAD_REQUEST' });
  assert.deepEqual(await manager.handle({ operation: 'apply', peer_consent: 'true' }),
    { ok: false, code: 'BAD_REQUEST' });
  const run = manager.handle({ operation: 'apply', torrent_file: 'YQ==', peer_consent: true });
  await started;
  assert.deepEqual(await manager.handle({ operation: 'progress' }), { ok: true, bytes: 4096, done: false });
  assert.deepEqual(await manager.handle({ operation: 'cancel' }), { ok: true });
  assert.deepEqual(await run, { ok: false, code: 'PEER_CANCELLED' });
  assert.equal(manager.cancel(), false);
  await manager.idle();
});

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
  assert.deepEqual(await manager.handle({ operation: 'preview', destination: 'elsewhere' }),
    { ok: false, code: 'BAD_REQUEST' });
  assert.deepEqual(await manager.handle({ operation: 'preview', steam_ids: ['99'] }),
    { ok: false, code: 'BAD_REQUEST' });
  await manager.handle({ operation: 'preview', mode: 'installed' });
  assert.deepEqual(requests[1], {
    operation: 'preview', mode: 'installed', steam_ids: ['80001'], scan_complete: false,
  });
  await manager.handle({ operation: 'preview', mode: 'installed', excluded_games: ['grove'],
    excluded_packages: ['station-map'] });
  assert.deepEqual(requests[2], {
    operation: 'preview', mode: 'installed', excluded_games: ['grove'], excluded_packages: ['station-map'],
    steam_ids: ['80001'], scan_complete: false,
  });
});

test('a full custom catalog selection reaches the companion as bounded JSON', async () => {
  const selected = Array.from({ length: 10_000 }, (_, index) => `game-${String(index).padStart(59, '0')}`);
  const manager = createDatapackHandler({
    root: 'workbench-fixture', canApply: () => true,
    discover: async () => ({ games: [{ app_id: '80001' }], complete: true }),
    run: async (_root, request, input) => {
      assert.equal(typeof input, 'string');
      assert.deepEqual(JSON.parse(input), request);
      return { ok: true };
    },
  });
  assert.deepEqual(await manager.handle({ operation: 'preview', mode: 'custom', selected }), { ok: true });
  assert.deepEqual(await manager.handle({ operation: 'preview', mode: 'custom', selected: [...selected, 'extra-game'] }),
    { ok: false, code: 'BAD_REQUEST' });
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
