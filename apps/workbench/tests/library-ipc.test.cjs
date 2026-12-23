'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const path = require('node:path');
const { fixtureTempDirectory } = require('./fixture-temp.cjs');
const vm = require('node:vm');
const { pathToFileURL } = require('node:url');
const { installLibraryIpc } = require('../desktop/library-ipc.cjs');

async function fixture(t, scan) {
  const root = await fs.mkdtemp(path.join(fixtureTempDirectory(), 'tweakloom-ipc-'));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  const file = path.join(root, 'mirror-catalog/browser.html');
  await fs.mkdir(path.dirname(file), { recursive: true });
  await fs.writeFile(file, '<!doctype html><html></html>');
  const handlers = new Map();
  const events = new Map();
  const navigation = new Map();
  const sent = [];
  const frame = { url: pathToFileURL(file).href + '#my-games' };
  const contents = { mainFrame: frame, isDestroyed: () => false,
    getURL: () => frame.url, on: (id, handler) => navigation.set(id, handler),
    send: (...args) => sent.push(args) };
  const window = { webContents: contents, isDestroyed: () => false };
  const service = installLibraryIpc({ ipcMain: { handle: (id, handler) => handlers.set(id, handler),
    on: (id, handler) => events.set(id, handler) },
    root, getWindow: () => window, getCurrentFile: () => file, discover: scan });
  return { root, file, sent, handlers, events, navigation, service, event: { sender: contents, senderFrame: frame } };
}

test('only current validated browser main frame may request no-argument installation scan', async (t) => {
  let scans = 0;
  const f = await fixture(t, async () => ({ games: [], complete: true, checked_utc: String(++scans) }));
  const invoke = f.handlers.get('tweakloom:installed-games:get');
  const result = await invoke(f.event);
  assert.equal(result.checked_utc, '1');
  assert.equal((await invoke(f.event)).checked_utc, '2');
  for (const event of [
    { ...f.event, sender: {} },
    { ...f.event, senderFrame: { url: f.event.senderFrame.url } },
    { ...f.event, senderFrame: null },
  ]) await assert.rejects(invoke(event), /denied/i);
  await assert.rejects(invoke(f.event, 'C:\\private'), /arguments/i);
  f.event.senderFrame.url = 'https://example.invalid/';
  await assert.rejects(invoke(f.event), /denied/i);
  f.event.senderFrame.url = pathToFileURL(f.file).href;
  await fs.writeFile(f.file, 'MZ not HTML');
  await assert.rejects(invoke(f.event), /denied/i);
  assert.equal(scans, 2);
});

test('simultaneous requests share one pending notification and one completed snapshot', async (t) => {
  let finish;
  let scans = 0;
  const snapshot = { games: [{ app_id: '7', name: 'Current Game', store: 'Steam' }],
    complete: true, checked_utc: '2026-11-16T00:00:00Z' };
  const f = await fixture(t, () => { scans++; return new Promise(resolve => { finish = resolve; }); });
  const first = f.service.refresh();
  const second = f.service.refresh();
  await Promise.resolve();
  assert.deepEqual(f.sent, [['tweakloom:installed-games:pending']]);
  finish(snapshot);
  assert.deepEqual(await first, snapshot);
  assert.deepEqual(await second, snapshot);
  assert.equal(scans, 1);
  assert.deepEqual(f.sent, [['tweakloom:installed-games:pending'], ['tweakloom:installed-games:changed', snapshot]]);
});

test('only the current catalog main document can opt in to live native refresh', async (t) => {
  const f = await fixture(t, async () => ({ games: [], complete: true }));
  const observe = f.events.get('tweakloom:installed-games:observed');
  const navigating = f.navigation.get('did-start-navigation');
  observe({ ...f.event, senderFrame: { url: f.event.senderFrame.url } }, true);
  observe(f.event, true, 'unexpected');
  assert.equal(f.service.hasSubscriber(), false);
  observe(f.event, true);
  assert.equal(f.service.hasSubscriber(), true);
  navigating({ isMainFrame: false, isSameDocument: false });
  navigating({ isMainFrame: true, isSameDocument: true });
  assert.equal(f.service.hasSubscriber(), true);
  navigating({ isMainFrame: true, isSameDocument: false });
  assert.equal(f.service.hasSubscriber(), false);
  observe(f.event, true);
  observe(f.event, false);
  assert.equal(f.service.hasSubscriber(), false);
});

test('preload exposes fixed library channels, validates arguments, strips events and blocks subframes', async () => {
  const source = await fs.readFile(path.join(__dirname, '../desktop/preload.cjs'), 'utf8');
  let bridge;
  const listeners = new Map();
  const requests = [];
  const sent = [];
  const electron = { contextBridge: { exposeInMainWorld: (name, value) => { bridge = { name, value }; } },
    ipcRenderer: { invoke: (...args) => { requests.push(args); return Promise.resolve({ games: [] }); },
      on: (channel, callback) => listeners.set(channel, callback),
      removeListener: (channel, callback) => {
        assert.equal(listeners.get(channel), callback); listeners.delete(channel);
      },
      send: (...args) => sent.push(args) } };
  const context = { process: { isMainFrame: true }, require: (name) => {
    assert.equal(name, 'electron'); return electron;
  } };
  vm.runInNewContext(source, context);
  assert.equal(bridge.name, 'tweakloomLibrary');
  assert.deepEqual(Object.keys(bridge.value).sort(),
    ['addGame', 'installedGames', 'onInstalledGamesChanged', 'onRunningGameChanged',
      'runningGame']);
  await bridge.value.installedGames();
  assert.throws(() => bridge.value.installedGames('arbitrary path'), /arguments/i);
  const gameName = 'Example Game';
  await bridge.value.addGame(gameName);
  for (const args of [[], [{ name: gameName }], ['a'.repeat(201)], [gameName, 'unexpected']]) {
    assert.throws(() => bridge.value.addGame(...args), /accepts a game name/i);
  }
  assert.deepEqual(requests, [
    ['tweakloom:installed-games:get'],
    ['tweakloom:library:add-game', gameName],
  ]);
  let callbackArguments;
  const unsubscribe = bridge.value.onInstalledGamesChanged((...args) => { callbackArguments = args; });
  const event = { sender: { privileged: true } };
  const snapshot = { games: [], complete: true };
  listeners.get('tweakloom:installed-games:changed')(event, snapshot);
  assert.deepEqual(callbackArguments, [snapshot]);
  assert.equal(listeners.has('tweakloom:installed-games:pending'), false);
  unsubscribe();
  assert.equal(listeners.size, 0);
  let pendingArguments;
  const unobserve = bridge.value.onInstalledGamesChanged(() => {}, (...args) => { pendingArguments = args; });
  listeners.get('tweakloom:installed-games:pending')(event);
  assert.deepEqual(pendingArguments, []);
  unobserve();
  unobserve();
  assert.equal(listeners.size, 0);
  assert.deepEqual(sent, [true, false, true, false].map(value => ['tweakloom:installed-games:observed', value]));

  sent.length = 0;
  requests.length = 0;
  await bridge.value.runningGame();
  assert.deepEqual(requests, [['tweakloom:running-game:get']]);
  assert.throws(() => bridge.value.runningGame('HKLM\\Software'), /arguments/i);
  assert.throws(() => bridge.value.onRunningGameChanged('not a function'), /callback/i);
  assert.throws(() => bridge.value.onRunningGameChanged(() => {}, 'extra'), /callback/i);
  let running;
  const stopRunning = bridge.value.onRunningGameChanged((...args) => { running = args; });
  assert.deepEqual(sent, [['tweakloom:running-game:observed', true]]);
  listeners.get('tweakloom:running-game:changed')(event, { app_id: '7', checked_utc: 'fixture' });
  assert.deepEqual(running, [{ app_id: '7', checked_utc: 'fixture' }]);
  stopRunning();
  stopRunning();
  assert.equal(listeners.size, 0);
  assert.deepEqual(sent, [true, false].map(value => ['tweakloom:running-game:observed', value]));
  bridge = undefined;
  vm.runInNewContext(source, { ...context, process: { isMainFrame: false } });
  assert.equal(bridge, undefined);
});
