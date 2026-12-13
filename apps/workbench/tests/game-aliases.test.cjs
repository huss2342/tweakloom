'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const fsSync = require('node:fs');
const path = require('node:path');
const { fixtureTempDirectory } = require('./fixture-temp.cjs');
const { installGameAliases, createAliasStore, validateNames, validateStored, cleanName, CHANNELS, STATE_FILE,
  MAX_GAMES, MAX_NAMES } = require('../desktop/game-aliases.cjs');

const PAGE = 'file:///C:/fixture/.workbench/mirror-catalog/browser.html';
const REPO = path.resolve(__dirname, '..', '..', '..');
const read = (relative) => fsSync.readFileSync(path.join(REPO, relative), 'utf8');

async function profile(t) {
  const directory = await fs.mkdtemp(path.join(fixtureTempDirectory(), 'tweakloom-aliases-'));
  t.after(() => fs.rm(directory, { recursive: true, force: true }));
  return directory;
}

function fakeWindow(url = `${PAGE}#games`) {
  const frame = { url };
  const contents = { mainFrame: frame, destroyed: false, isDestroyed: () => contents.destroyed };
  return { webContents: contents, destroyed: false, isDestroyed() { return this.destroyed; } };
}

function install(t, directory, options = {}) {
  const main = fakeWindow();
  const handlers = new Map();
  const errors = [];
  const store = options.store ?? createAliasStore(directory);
  const aliases = installGameAliases({ ipcMain: { handle: (id, handler) => handlers.set(id, handler) },
    store, getMainWindow: () => main, isAllowedPage: (url) => url.startsWith(PAGE),
    onError: (message) => errors.push(message) });
  const event = (window = main, frame = window.webContents.mainFrame) => ({ sender: window.webContents, senderFrame: frame });
  return {
    aliases, main, errors, event,
    all: (sender = event(), ...args) => handlers.get(CHANNELS.read)(sender, ...args),
    set: (sender, ...args) => handlers.get(CHANNELS.set)(sender, ...args),
  };
}

test('names are cleaned, kept as typed and never repeated, and anything doubtful is refused', () => {
  assert.equal(cleanName('  Big   Boss  '), 'Big Boss');
  assert.equal(cleanName('Cafe\u0301'), 'Café', 'stored composed');
  assert.deepEqual(validateNames(['GTA V', 'gta-v', 'GTAV', 'Gta  v', 'GTA 5']), ['GTA V', 'GTA 5'],
    'the same letters and digits are the same name');
  assert.deepEqual(validateNames([]), []);
  for (const bad of [null, 'gta', [''], ['   '], ['---'], [7], ['a'.repeat(41)], ['nul\u0000here'],
    ['zero\u200bwidth'], Array.from({ length: MAX_NAMES + 1 }, (_, i) => 'name ' + i)]) {
    assert.equal(validateNames(bad), null, JSON.stringify(bad));
  }
});

test('the stored document is exact: schema 1, stable IDs, non-empty clean lists, a bounded count', () => {
  assert.deepEqual(validateStored({ schema: 1, aliases: { 'iron-harbor': ['IH'], 'demo-game': ['Demo'] } }),
    { 'demo-game': ['Demo'], 'iron-harbor': ['IH'] });
  const many = Object.fromEntries(Array.from({ length: MAX_GAMES + 1 }, (_, i) => ['game-' + i, ['G' + i]]));
  for (const bad of [null, [], { schema: 2, aliases: {} }, { schema: 1 }, { schema: 1, aliases: {}, extra: 1 },
    { schema: 1, aliases: { 'Not An ID': ['x1'] } }, { schema: 1, aliases: { 'demo-game': [] } },
    { schema: 1, aliases: { 'demo-game': ['Demo', 'demo'] } }, { schema: 1, aliases: { 'demo-game': 'Demo' } },
    { schema: 1, aliases: many }]) {
    assert.equal(validateStored(bad), null, JSON.stringify(bad).slice(0, 80));
  }
});

test('the store saves atomically in the profile and reads back the same names', async (t) => {
  const directory = await profile(t);
  const store = createAliasStore(directory);
  assert.deepEqual(await store.read(), {});
  assert.deepEqual(await store.write({ 'iron-harbor': ['IH', 'Harbor'] }), { 'iron-harbor': ['IH', 'Harbor'] });
  assert.deepEqual(await createAliasStore(directory).read(), { 'iron-harbor': ['IH', 'Harbor'] });
  assert.deepEqual(JSON.parse(await fs.readFile(path.join(directory, STATE_FILE), 'utf8')),
    { schema: 1, aliases: { 'iron-harbor': ['IH', 'Harbor'] } });
  assert.deepEqual((await fs.readdir(directory)).sort(), [STATE_FILE], 'no temporary file is left behind');
  await assert.rejects(store.write({ 'Bad ID': ['x1'] }), /invalid/);
});

test('a damaged file reads as no names and is kept beside the next save, never silently replaced', async (t) => {
  const directory = await profile(t);
  await fs.writeFile(path.join(directory, STATE_FILE), '{"schema":1,"aliases":{"demo-game":["ok", 7]}}');
  const store = createAliasStore(directory);
  assert.deepEqual(await store.read(), {});
  await store.write({ 'demo-game': ['Demo'] });
  const files = (await fs.readdir(directory)).sort();
  assert.equal(files.length, 2);
  assert.match(files[0], /^game-aliases\.damaged-\d+\.json$/);
  assert.equal(await fs.readFile(path.join(directory, files[0]), 'utf8'), '{"schema":1,"aliases":{"demo-game":["ok", 7]}}');
  assert.deepEqual(await store.read(), { 'demo-game': ['Demo'] });
});

test('a linked or redirected file is neither read nor written', async (t) => {
  const directory = await profile(t);
  const outside = path.join(directory, 'outside.json');
  await fs.writeFile(outside, JSON.stringify({ schema: 1, aliases: { 'demo-game': ['Linked'] } }));
  await fs.link(outside, path.join(directory, STATE_FILE));
  const store = createAliasStore(directory);
  assert.deepEqual(await store.read(), {}, 'a hard link reads as no names');
  await assert.rejects(store.write({ 'demo-game': ['New'] }), /unsafe/);
  assert.match(await fs.readFile(outside, 'utf8'), /Linked/, 'the linked file is untouched');

  const real = await profile(t);
  const junction = path.join(directory, 'redirected');
  await fs.symlink(real, junction, 'junction');
  const redirected = createAliasStore(junction);
  assert.deepEqual(await redirected.read(), {});
  await assert.rejects(redirected.write({ 'demo-game': ['New'] }), /unsafe/);
  assert.deepEqual(await fs.readdir(real), []);
});

test('IPC: an allowed main-window page reads every name and replaces one game at a time', async (t) => {
  const directory = await profile(t);
  await createAliasStore(directory).write({ 'demo-game': ['Demo'] });
  const ipc = install(t, directory);
  assert.deepEqual(await ipc.all(), { 'demo-game': ['Demo'] });
  assert.deepEqual(await ipc.set(ipc.event(), 'iron-harbor', ['IH', ' ih ', 'Harbor']),
    { 'demo-game': ['Demo'], 'iron-harbor': ['IH', 'Harbor'] });
  assert.deepEqual(await ipc.set(ipc.event(), 'demo-game', []), { 'iron-harbor': ['IH', 'Harbor'] }, 'empty removes');
  assert.deepEqual(await createAliasStore(directory).read(), { 'iron-harbor': ['IH', 'Harbor'] });
  assert.deepEqual(ipc.errors, []);
});

test('IPC: other frames, windows and pages are denied; malformed requests are invalid', async (t) => {
  const directory = await profile(t);
  const ipc = install(t, directory);
  const other = fakeWindow();
  const denied = [ipc.event(other), ipc.event(ipc.main, { url: PAGE }), { sender: ipc.main.webContents, senderFrame: null }];
  ipc.main.webContents.mainFrame.url = PAGE + '#games';
  for (const sender of denied) {
    await assert.rejects(ipc.all(sender), /denied/);
    await assert.rejects(ipc.set(sender, 'demo-game', ['Demo']), /denied/);
  }
  ipc.main.webContents.mainFrame.url = 'file:///C:/elsewhere/page.html';
  await assert.rejects(ipc.all(ipc.event()), /denied/);
  ipc.main.webContents.mainFrame.url = PAGE;
  for (const args of [['Demo Game', ['x1']], ['demo-game', 'Demo'], ['demo-game', ['']], ['demo-game', ['Demo'], 'extra'],
    [['demo-game'], ['Demo']], ['demo-game', Array.from({ length: MAX_NAMES + 1 }, (_, i) => 'n' + i)]]) {
    await assert.rejects(ipc.set(ipc.event(), ...args), /invalid/, JSON.stringify(args).slice(0, 60));
  }
  await assert.rejects(ipc.all(ipc.event(), 'extra'), /invalid/);
  assert.deepEqual(await ipc.all(), {});
});

test('IPC: a failed save keeps the names the page had and says so without a path', async (t) => {
  const directory = await profile(t);
  let fail = false;
  const real = createAliasStore(directory);
  const store = { read: real.read, write: (value) => fail ? Promise.reject(new Error(`EPERM ${directory}`)) : real.write(value) };
  const ipc = install(t, directory, { store });
  await ipc.set(ipc.event(), 'demo-game', ['Demo']);
  fail = true;
  await assert.rejects(ipc.set(ipc.event(), 'demo-game', ['Other']), (error) =>
    /could not be saved/.test(error.message) && !error.message.includes(directory));
  assert.deepEqual(await ipc.all(), { 'demo-game': ['Demo'] });
  assert.deepEqual(ipc.errors, ['Workbench alt names could not be saved']);
});

test('the page bridge passes one stable ID and a short list of strings, nothing else', async () => {
  const bridges = new Map();
  const requests = [];
  const electron = {
    contextBridge: { exposeInMainWorld: (name, value) => bridges.set(name, value) },
    ipcRenderer: { invoke: (...args) => { requests.push(args); return Promise.resolve({}); }, on: () => {},
      removeListener: () => {}, send: () => {}, sendSync: () => null },
  };
  require('node:vm').runInNewContext(read('apps/workbench/desktop/preload.cjs'),
    { process: { isMainFrame: true }, require: () => electron });
  const api = bridges.get('tweakloomAliases');
  assert.ok(Object.isFrozen(api));
  assert.deepEqual(Object.keys(api).sort(), ['all', 'set']);
  await api.all();
  const names = ['Big Boss'];
  await api.set('demo-game', names);
  // The copied list is built inside the preload's context: compare by value.
  assert.deepEqual(JSON.parse(JSON.stringify(requests)), [[CHANNELS.read], [CHANNELS.set, 'demo-game', ['Big Boss']]]);
  assert.notEqual(requests[1][2], names, 'the list is copied');
  for (const args of [['Demo Game', []], ['demo-game', 'Big Boss'], ['demo-game', [7]], ['demo-game', [], 'extra'],
    ['demo-game', Array.from({ length: MAX_NAMES + 1 }, () => 'x')], ['x'.repeat(101), []]]) {
    assert.throws(() => api.set(...args), { name: 'TypeError' }, JSON.stringify(args).slice(0, 60));
  }
  assert.throws(() => api.all('extra'), { name: 'TypeError' });
  assert.equal(requests.length, 2);
});

test('the bridge, main process and package list agree on the alt-names module', () => {
  const preload = read('apps/workbench/desktop/preload.cjs');
  assert.ok(preload.includes(`'${CHANNELS.read}'`) && preload.includes(`'${CHANNELS.set}'`));
  assert.match(preload, /exposeInMainWorld\('tweakloomAliases'/);
  const main = read('apps/workbench/desktop/main.cjs');
  assert.match(main, /require\('\.\/game-aliases\.cjs'\)/);
  assert.match(main, /installGameAliases\(\{ ipcMain, store: createAliasStore\(profile\)/);
  assert.match(read('apps/workbench/scripts/inputs.mjs'), /'desktop\/game-aliases\.cjs'/);
  const page = read('src/trainerctl/ui/mirror-browser.js');
  assert.match(page, /window\.tweakloomAliases/);
});
