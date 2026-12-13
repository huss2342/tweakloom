'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const { fixtureTempDirectory } = require('./fixture-temp.cjs');
const path = require('node:path');
const { pathToFileURL } = require('node:url');
const { createControlsStore, createLayoutsStore } = require('../desktop/controls-store.cjs');
const { installControlsIpc, validateOverlayPayload } = require('../desktop/controls-ipc.cjs');

async function fixture(t, options = {}) {
  const root = await fs.mkdtemp(path.join(fixtureTempDirectory(), 'tweakloom-controls-ipc-'));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  const file = path.join(root, 'mirror-catalog', 'browser.html');
  await fs.mkdir(path.dirname(file), { recursive: true });
  await fs.writeFile(file, '<!doctype html><html></html>');
  const handlers = new Map();
  const listeners = new Map();
  const sent = [];
  const frame = { url: pathToFileURL(file).href + '#my-games' };
  const contents = { mainFrame: frame, isDestroyed: () => false, getURL: () => frame.url,
    send: (...args) => sent.push(args) };
  const window = { webContents: contents, isDestroyed: () => false };
  const service = installControlsIpc({
    ipcMain: { handle: (id, fn) => handlers.set(id, fn), on: (id, fn) => listeners.set(id, fn) },
    root, getMainWindow: () => window, getCurrentFile: () => file,
    getOverlayWindow: () => null, store: createControlsStore(root),
    showOverlay: async () => ({ visible: true }), hideOverlay: async () => ({ visible: false }),
    beforeUpdated: options.beforeUpdated,
    overlayDisplays: options.overlayDisplays,
    layoutsStore: options.layouts ? createLayoutsStore(root) : null,
  });
  return { root, file, handlers, listeners, sent, service, event: { sender: contents, senderFrame: frame } };
}

test('invalid preferences never run native pre-commit effects; valid failed cleanup preserves saved choice',async t=>{
  let calls=0;
  const f=await fixture(t,{beforeUpdated:async()=>{calls++;throw new Error('Fixture cleanup blocked');}});
  const update=f.handlers.get('tweakloom:controls:update');
  await assert.rejects(update(f.event,{kind:'variant',titleId:'demo',value:123}));assert.equal(calls,0);
  await assert.rejects(update(f.event,{kind:'variant',titleId:'demo',value:'1'}),/cleanup blocked/);assert.equal(calls,1);
  const state=await f.handlers.get('tweakloom:controls:preferences')(f.event);
  assert.deepEqual(state.variants,{});
});

test('overlay payload keeps bounded source shortcut display text and accepts up to 1024 controls', () => {
  const controls = Array.from({ length: 65 }, (_, index) => ({ id: `fixture-${index}`,
    name: `Control ${index}`, type: 'toggle', shortcut: ['F1', 'Num5', 'Ctrl+C / Alt+C', 'Unbound', ''][index % 5] }));
  const payload = validateOverlayPayload({ titleId: 'fixture-title', title: 'Fixture', controls });
  assert.equal(payload.controls.length, 65);
  assert.deepEqual(payload.controls.slice(0, 5).map((control) => control.shortcut),
    ['F1', 'Num5', 'Ctrl+C / Alt+C', 'Unbound', '']);
  const maximum = Array.from({ length: 1024 }, (_, index) => ({ id: `id-${index}`,
    name: 'Control', type: 'toggle', shortcut: '' }));
  assert.equal(validateOverlayPayload({ titleId: 'fixture-title', title: 'Fixture', controls: maximum }).controls.length,
    1024);
  const overLimit = [...maximum, { id: 'id-1024', name: 'Control', type: 'toggle', shortcut: '' }];
  assert.throws(() => validateOverlayPayload({ titleId: 'fixture-title', title: 'Fixture', controls: overLimit }), /invalid/i);
});

test('overlay payload accepts an optional bounded catalog category for key-scheme order', () => {
  const base = { id: 'ref:1:god', name: 'God mode', type: 'toggle', shortcut: 'F1' };
  const payload = validateOverlayPayload({ titleId: 'fixture-title', title: 'Fixture', controls: [
    { ...base, category: 'Player' }, { ...base, id: 'ref:1:speed', category: '' }, { ...base, id: 'ref:1:ammo' }] });
  assert.deepEqual(payload.controls.map(control => control.category), ['Player', '', undefined]);
  assert.equal(Object.hasOwn(payload.controls[2], 'category'), false);
  for (const category of [null, 7, 'x'.repeat(129), 'Player\nTwo'])
    assert.throws(() => validateOverlayPayload({ titleId: 'fixture-title', title: 'Fixture',
      controls: [{ ...base, category }] }), /invalid/i, String(category));
  assert.deepEqual(validateOverlayPayload({ titleId: 'fixture-title', title: 'Fixture',
    controls: [{ ...base, category: 'Player', group: '4021' }] }).controls[0],
  { ...base, category: 'Player', group: '4021' });
  for (const extra of [{ group: 4021 }, { group: 'x'.repeat(65) }, { trainer: '4021' }])
    assert.throws(() => validateOverlayPayload({ titleId: 'fixture-title', title: 'Fixture',
      controls: [{ ...base, ...extra }] }), /invalid/i, JSON.stringify(extra));
  assert.throws(() => validateOverlayPayload({ titleId: 'fixture-title', title: 'Fixture',
    controls: [Object.assign(Object.create({ category: 'Player' }), base)] }), /invalid/i);
  const { shortcut: _omitted, ...missing } = base;
  assert.throws(() => validateOverlayPayload({ titleId: 'fixture-title', title: 'Fixture', controls: [missing] }), /invalid/i);
});

test('overlay display list is served only to the current catalog page with path-free failures', async (t) => {
  let fail = false;
  const list = { displays: [{ id: 10, label: 'Display 1 · 1920×1080 · primary', primary: true,
    x: 0, y: 0, width: 1920, height: 1080 }], selected: null, missing: false };
  const f = await fixture(t, { overlayDisplays: async () => {
    if (fail) throw new Error('screen failed at C:\\Private Owner\\monitor.dll');
    return list;
  } });
  const displays = f.handlers.get('tweakloom:controls:overlay-displays');
  assert.deepEqual(await displays(f.event), list);
  await assert.rejects(displays(f.event, 'extra'), /no arguments/);
  await assert.rejects(displays({ ...f.event, sender: {} }), /denied/i);
  fail = true;
  await assert.rejects(displays(f.event), error => error.message === '[TweakloomOverlay:DISPLAYS_UNAVAILABLE]');
  const without = await fixture(t);
  assert.equal(without.handlers.has('tweakloom:controls:overlay-displays'), false);
});

test('native controls IPC only accepts current catalog main frame and fixed validated commands', async (t) => {
  const f = await fixture(t);
  const preferences = f.handlers.get('tweakloom:controls:preferences');
  const update = f.handlers.get('tweakloom:controls:update');
  assert.equal((await preferences(f.event)).schema, 1);
  const snapshot = await update(f.event, { kind: 'favorite', id: 'fictional-control', value: true });
  assert.deepEqual(snapshot.favorites, ['fictional-control']);
  for (const event of [
    { ...f.event, sender: {} },
    { ...f.event, senderFrame: { url: f.event.senderFrame.url } },
    { ...f.event, senderFrame: null },
  ]) await assert.rejects(preferences(event), /denied/i);
  f.event.senderFrame.url = 'https://example.invalid/';
  await assert.rejects(preferences(f.event), /denied/i);
  f.event.senderFrame.url = pathToFileURL(f.file).href;
  await fs.writeFile(f.file, 'MZ invalidated catalog');
  await assert.rejects(update(f.event, { kind: 'favorite', id: 'fictional-control', value: false }), /denied/i);
  assert.deepEqual((await f.service.store.preferences()).favorites, ['fictional-control']);
});

test('show overlay rechecks sender after async catalog validation and only emits sanitized payload', async (t) => {
  const f = await fixture(t);
  let resolve;
  let shown;
  const service = installControlsIpc({
    ipcMain: { handle: (id, fn) => f.handlers.set(id, fn), on: (id, fn) => f.listeners.set(id, fn) },
    root: f.root, getMainWindow: () => ({ webContents: f.event.sender, isDestroyed: () => false }),
    getCurrentFile: () => f.file, getOverlayWindow: () => null, store: f.service.store,
    validateCatalog: () => new Promise((done) => { resolve = done; }),
    showOverlay: async (payload) => { shown = payload; return { visible: true }; },
    hideOverlay: async () => ({ visible: false }),
  });
  const invoke = f.handlers.get('tweakloom:controls:show-overlay');
  const pending = invoke(f.event, { titleId: 'fixture-title', title: 'Title', controls: [] });
  while (!resolve) await new Promise((done) => setImmediate(done));
  f.event.senderFrame.url = 'https://example.invalid/';
  resolve(true);
  await assert.rejects(pending, /denied/i);
  assert.equal(shown, undefined);

  // Keep this independent instance for the valid call; validator returns a trusted file check.
  void service;
});

test('show overlay reports fixed path-free failure codes the library can explain', async (t) => {
  const f = await fixture(t);
  let failure = null;
  let hidden = 0;
  const handlers = new Map();
  installControlsIpc({
    ipcMain: { handle: (id, fn) => handlers.set(id, fn), on() {} },
    root: f.root, getMainWindow: () => ({ webContents: f.event.sender, isDestroyed: () => false }),
    getCurrentFile: () => f.file, getOverlayWindow: () => null, store: f.service.store,
    validateCatalog: async () => true,
    showOverlay: async () => { if (failure) throw failure; return { visible: true, shortcutRegistered: true }; },
    hideOverlay: async () => { hidden++; return { visible: false }; },
  });
  const invoke = handlers.get('tweakloom:controls:show-overlay');
  const payload = { titleId: 'fixture-title', title: 'Fixture', controls: [] };
  const code = async (...args) => {
    const error = await invoke(...args).then(() => null, value => value);
    assert.ok(error, 'request must fail');
    assert.doesNotMatch(error.message, /Private Owner|[A-Z]:\\|file:/);
    return /\[TweakloomOverlay:([A-Z_]+)\]/.exec(error.message)?.[1];
  };
  assert.deepEqual(await invoke(f.event, payload), { visible: true, shortcutRegistered: true });
  assert.equal(await code(f.event, { ...payload, controls: [{ id: 'x' }] }), 'INVALID_PAYLOAD');
  assert.equal(await code(f.event, payload, 'extra'), 'INVALID_PAYLOAD');
  const denied = await invoke({ ...f.event, sender: {} }, payload).then(() => null, value => value);
  assert.match(denied.message, /denied/i);
  assert.match(denied.message, /\[TweakloomOverlay:REQUEST_DENIED\]/);
  for (const [error, expected] of [
    [Object.assign(new Error('[TweakloomOverlay:OVERLAY_LOAD_FAILED]'), { code: 'OVERLAY_LOAD_FAILED' }), 'OVERLAY_LOAD_FAILED'],
    [Object.assign(new Error('[TweakloomOverlay:PREFERENCES_UNREADABLE]'), { code: 'PREFERENCES_UNREADABLE' }), 'PREFERENCES_UNREADABLE'],
    [Object.assign(new Error('ENOENT: C:\\Private Owner\\app.asar\\shell\\overlay.html'), { code: 'ENOENT' }), 'OVERLAY_FAILED'],
    [Object.assign(new Error('file:///C:/Private%20Owner/overlay.html'), { code: 'REQUEST_DENIED' }), 'OVERLAY_FAILED'],
  ]) {
    failure = error;
    assert.equal(await code(f.event, payload), expected, error.message);
  }
  assert.equal(hidden, 0, 'a failed open does not issue an unrelated hide');
});

test('preference commit guard denies a frame that navigates during queued storage work', async (t) => {
  const f = await fixture(t);
  let begin;
  let continueCommit;
  let writes = 0;
  const started = new Promise((resolve) => { begin = resolve; });
  const gate = new Promise((resolve) => { continueCommit = resolve; });
  const handlers = new Map();
  installControlsIpc({
    ipcMain: { handle: (id, fn) => handlers.set(id, fn), on() {} },
    root: f.root, getMainWindow: () => ({ webContents: f.event.sender, isDestroyed: () => false }),
    getCurrentFile: () => f.file, getOverlayWindow: () => null,
    validateCatalog: async () => true,
    store: { preferences: async () => ({}), update: async (_command, beforeCommit) => {
      begin();
      await gate;
      await beforeCommit();
      writes++;
      return {};
    } },
    showOverlay: async () => ({}), hideOverlay: async () => ({}),
  });
  const pending = handlers.get('tweakloom:controls:update')(f.event,
    { kind: 'favorite', id: 'fixture-control', value: true });
  await started;
  f.event.senderFrame.url = 'https://example.invalid/';
  continueCommit();
  await assert.rejects(pending, /denied/i);
  assert.equal(writes, 0);
});

test('preload exposes separate fixed library and controls APIs and strips IPC events', async () => {
  const source = await fs.readFile(path.join(__dirname, '../desktop/preload.cjs'), 'utf8');
  const bridges = new Map();
  const requests = [];
  const listeners = new Map();
  const electron = {
    contextBridge: { exposeInMainWorld: (name, value) => bridges.set(name, value) },
    ipcRenderer: {
      invoke: (...args) => { requests.push(args); return Promise.resolve({ schema: 1 }); },
      on: (channel, callback) => listeners.set(channel, callback),
      removeListener: (channel, callback) => { if (listeners.get(channel) === callback) listeners.delete(channel); },
    },
  };
  require('node:vm').runInNewContext(source, { process: { isMainFrame: true }, require: () => electron });
  assert.deepEqual([...bridges.keys()].sort(), ['tweakloomAliases', 'tweakloomControls', 'tweakloomLibrary', 'tweakloomMods', 'tweakloomTrainer']);
  const api = bridges.get('tweakloomControls');
  for (const name of ['sourceProject', 'addGame', 'readControls', 'writeControls', 'projectBinding', 'importTable',
    'readLocations', 'writeLocations', 'observedBuild']) assert.equal(Object.hasOwn(api, name), false);
  await api.preferences();
  await api.update({ kind: 'favorite', id: 'fixture', value: true });
  await api.showOverlay({ titleId: 'fixture', title: 'Fixture', controls: [] });
  await api.hideOverlay();
  assert.deepEqual(requests.map((entry) => entry[0]), [
    'tweakloom:controls:preferences', 'tweakloom:controls:update',
    'tweakloom:controls:show-overlay', 'tweakloom:controls:hide-overlay',
  ]);
  await api.refreshLibrary();
  assert.deepEqual(requests.pop(), ['tweakloom:controls:refresh-library']);
  await api.reloadLibrary();
  assert.deepEqual(requests.pop(), ['tweakloom:controls:reload-library']);
  assert.throws(() => api.reloadLibrary('now'), /no arguments/);
  assert.throws(() => api.refreshLibrary('now'), /no arguments/);
  await api.exportSetup({ format: 'tweakloom-setup' });
  assert.deepEqual(requests.pop(), ['tweakloom:controls:export-setup', { format: 'tweakloom-setup' }]);
  assert.throws(() => api.exportSetup(), /one setup document/);
  await api.importSetup();
  assert.deepEqual(requests.pop(), ['tweakloom:controls:import-setup']);
  assert.throws(() => api.importSetup('C:/x.json'), /no arguments/);
  let callbackArgs;
  const unsubscribe = api.onChanged((...args) => { callbackArgs = args; });
  listeners.get('tweakloom:controls:changed')({ attacker: true }, { schema: 1 });
  assert.deepEqual(callbackArgs, [{ schema: 1 }]);
  unsubscribe();
  assert.equal(listeners.has('tweakloom:controls:changed'), false);
  await api.overlayDisplays();
  assert.deepEqual(requests.pop(), ['tweakloom:controls:overlay-displays']);
  assert.throws(() => api.overlayDisplays('raw channel'), /no arguments/);
  await api.autoRepeatState();
  assert.deepEqual(requests.pop(), ['tweakloom:controls:auto-repeat-state']);
  assert.throws(() => api.autoRepeatState('raw channel'), /no arguments/);
  const stopRepeat = api.onAutoRepeatChanged((...args) => { callbackArgs = args; });
  listeners.get('tweakloom:controls:auto-repeat-changed')({ attacker: true }, { schema: 1, controls: [] });
  assert.deepEqual(callbackArgs, [{ schema: 1, controls: [] }]);
  stopRepeat();
  assert.equal(listeners.has('tweakloom:controls:auto-repeat-changed'), false);
  const native=bridges.get('tweakloomTrainer');
  await native.state();await native.start({titleId:'fixture',variantId:'1'});
  await native.setValue({controlId:'ref:1:health',value:1});await native.stop();
  assert.deepEqual(requests.slice(4).map(entry=>entry[0]),['tweakloom:trainer:state','tweakloom:trainer:start','tweakloom:trainer:set-value','tweakloom:trainer:stop']);
  await native.startGame({titleId:'fixture',variantId:'1'});
  assert.equal(requests.at(-1)[0],'tweakloom:trainer:start-game');
  assert.throws(()=>native.startGame({titleId:'fixture',variantId:'1'},'extra'),/one selection/);
  const remove=native.onChanged((...args)=>{callbackArgs=args;});
  listeners.get('tweakloom:trainer:changed')({attacker:true},{schema:1,phase:'idle'});
  assert.deepEqual(callbackArgs,[{schema:1,phase:'idle'}]);remove();
  assert.equal(listeners.has('tweakloom:trainer:changed'),false);
  assert.throws(()=>native.stop('raw channel'),/no arguments/);
  electron.ipcRenderer.invoke=()=>Promise.reject(new Error("Error invoking remote method: Error: [TweakloomNative:GAME_NOT_RUNNING] Start the selected game, then start the trainer."));
  await assert.rejects(native.start({titleId:'fixture',variantId:'1'}),error=>error.code==='GAME_NOT_RUNNING'
    && error.message==='[TweakloomNative:GAME_NOT_RUNNING] Start the selected game, then start the trainer.');
});

test('navigation after atomic commit keeps native effects and reports a committed outcome', async (t) => {
  const f = await fixture(t);
  const handlers = new Map();
  const effects = [];
  const store = createControlsStore(f.root, { replace: async (from, to) => {
    f.event.senderFrame.url = 'https://example.invalid/';
    await fs.rename(from, to);
  } });
  installControlsIpc({
    ipcMain: { handle: (id, fn) => handlers.set(id, fn), on() {} },
    root: f.root, getMainWindow: () => ({ webContents: f.event.sender, isDestroyed: () => false }),
    getCurrentFile: () => f.file, getOverlayWindow: () => null, store,
    validateCatalog: async () => true,
    onUpdated: async snapshot => { effects.push(snapshot); },
    showOverlay: async () => ({}), hideOverlay: async () => ({}),
  });
  await assert.rejects(handlers.get('tweakloom:controls:update')(f.event,
    { kind: 'favorite', id: 'committed-control', value: true }), /Preferences saved;/);
  assert.deepEqual((await store.preferences()).favorites, ['committed-control']);
  assert.equal(effects.length, 1);
  assert.deepEqual(effects[0].favorites, ['committed-control']);
  assert.equal(f.sent.length, 0, 'do not send the snapshot to the invalidated frame');
});

test('postcommit native effect failure reports saved preferences and publishes their state', async (t) => {
  const f = await fixture(t);
  const handlers = new Map();
  installControlsIpc({
    ipcMain: { handle: (id, fn) => handlers.set(id, fn), on() {} },
    root: f.root, getMainWindow: () => ({ webContents: f.event.sender, isDestroyed: () => false }),
    getCurrentFile: () => f.file, getOverlayWindow: () => null, store: f.service.store,
    validateCatalog: async () => true,
    onUpdated: async () => { throw new Error('injected native effect failure'); },
    showOverlay: async () => ({}), hideOverlay: async () => ({}),
  });
  await assert.rejects(handlers.get('tweakloom:controls:update')(f.event,
    { kind: 'favorite', id: 'committed-control', value: true }), /Preferences saved;/);
  assert.deepEqual((await f.service.store.preferences()).favorites, ['committed-control']);
  assert.equal(f.sent.length, 1);
  assert.deepEqual(f.sent[0][1].favorites, ['committed-control']);
});

test('auto-repeat status is read and published only for the current catalog page', async (t) => {
  const f = await fixture(t);
  const handlers = new Map();
  const status = { schema: 1, revision: 3, generation: 1, titleId: 'fixture', variantId: '1', controls: [] };
  const service = installControlsIpc({
    ipcMain: { handle: (id, fn) => handlers.set(id, fn), on() {} },
    root: f.root, getMainWindow: () => ({ webContents: f.event.sender, isDestroyed: () => false }),
    getCurrentFile: () => f.file, getOverlayWindow: () => null, store: f.service.store,
    validateCatalog: async () => true, autoRepeatState: () => status,
    showOverlay: async () => ({}), hideOverlay: async () => ({}),
  });
  const read = handlers.get('tweakloom:controls:auto-repeat-state');
  assert.equal(await read(f.event), status);
  await assert.rejects(read(f.event, 'extra'), /no arguments/);
  await assert.rejects(read({ ...f.event, sender: {} }), /denied/i);
  service.publishAutoRepeat(status);
  assert.deepEqual(f.sent.at(-1), ['tweakloom:controls:auto-repeat-changed', status]);
  const sent = f.sent.length;
  f.event.senderFrame.url = 'https://example.invalid/';
  service.publishAutoRepeat(status);
  assert.equal(f.sent.length, sent, 'status never reaches another origin');
});

test('overlay sets auto-repeat only for a one-shot control it shows and commits the store command', async (t) => {
  const f = await fixture(t);
  const handlers = new Map();
  const overlayFrame = { url: pathToFileURL(path.join(__dirname, '..', 'shell', 'overlay.html')).href };
  const overlayContents = { mainFrame: overlayFrame, isDestroyed: () => false };
  let overlayOpen = true;
  const overlay = { webContents: overlayContents, isDestroyed: () => !overlayOpen };
  const event = { sender: overlayContents, senderFrame: overlayFrame };
  const writes = [];
  const updated = [];
  let during = async () => {};
  installControlsIpc({
    ipcMain: { handle: (id, fn) => handlers.set(id, fn), on() {} },
    root: f.root, getMainWindow: () => ({ webContents: f.event.sender, isDestroyed: () => false }),
    getCurrentFile: () => f.file, getOverlayWindow: () => overlay,
    overlayAcceptsRepeat: id => id === 'ref:1:add-hp',
    store: { preferences: async () => ({}), update: async (command, beforeCommit) => {
      await during();
      await beforeCommit();
      writes.push(command);
      return { schema: 1, revision: writes.length, autoRepeat: command.value === null ? {} : { [command.id]: command.value } };
    } },
    onUpdated: async (snapshot, command) => { updated.push([snapshot.revision, command]); },
    showOverlay: async () => ({}), hideOverlay: async () => ({}),
  });
  const set = handlers.get('tweakloom:controls:overlay-auto-repeat');
  for (const [request, ...extra] of [
    [{ controlId: 'ref:1:add-hp', seconds: 3 }], [{ controlId: 'ref:1:add-hp', seconds: '1' }],
    [{ controlId: 'ref:1:add-hp' }], [{ controlId: 'ref:1:add-hp', seconds: 1, value: 1 }],
    [{ controlId: '../hp', seconds: 1 }], [null], [{ controlId: 'ref:1:add-hp', seconds: 1 }, 'extra'],
  ]) await assert.rejects(set(event, request, ...extra), /invalid/i);
  await assert.rejects(set(event, { controlId: 'ref:1:god-mode', seconds: 1 }), /denied/i);
  await assert.rejects(set(f.event, { controlId: 'ref:1:add-hp', seconds: 1 }), /denied/i);
  assert.deepEqual(writes, []);
  assert.deepEqual(await set(event, { controlId: 'ref:1:add-hp', seconds: 2 }), { seconds: 2 });
  assert.deepEqual(writes, [{ kind: 'auto-repeat', id: 'ref:1:add-hp', value: 2 }]);
  assert.deepEqual(updated, [[1, { kind: 'auto-repeat', id: 'ref:1:add-hp', value: 2 }]]);
  assert.equal(f.sent.at(-1)[0], 'tweakloom:controls:changed', 'the library page sees the saved choice');
  assert.deepEqual(await set(event, { controlId: 'ref:1:add-hp', seconds: null }), { seconds: null });
  // Closing the overlay before the commit point cancels the write.
  during = async () => { overlayOpen = false; };
  await assert.rejects(set(event, { controlId: 'ref:1:add-hp', seconds: 5 }), /denied/i);
  assert.equal(writes.length, 2);
});

test('mod layouts IPC serves only the current catalog page and reports fixed failure codes', async (t) => {
  const f = await fixture(t, { layouts: true });
  const read = f.handlers.get('tweakloom:controls:layouts');
  const update = f.handlers.get('tweakloom:controls:layouts-update');
  assert.deepEqual(await read(f.event), { schema: 1, revision: 0, games: {} });
  await assert.rejects(read(f.event, 'extra'), /no arguments/);
  await assert.rejects(read({ ...f.event, sender: {} }), /denied/i);
  const command = { kind: 'presets', titleId: 'demo', id: 'ref:1:health', value: [{ label: '1K', value: 1000 }] };
  await assert.rejects(update({ ...f.event, sender: {} }, command), /denied/i);
  await assert.rejects(update(f.event, command, 'extra'), /one command/);
  const saved = await update(f.event, command);
  assert.equal(saved.revision, 1);
  assert.deepEqual(f.sent.at(-1), ['tweakloom:controls:layouts-changed', saved]);
  const sentBefore = f.sent.length;
  await assert.rejects(update(f.event, { ...command, value: [{ label: '1K', value: 1000, origin: 'own' }] }),
    (error) => error.message === '[TweakloomLayouts:FAILED] Layouts could not be saved');
  assert.equal(f.sent.length, sentBefore);
  await fs.writeFile(path.join(f.root, 'mod-layouts.json'), JSON.stringify({ schema: 9, revision: 0, games: {} }));
  await assert.rejects(read(f.event), /\[TweakloomLayouts:LAYOUTS_NEWER\]/);
  await assert.rejects(update(f.event, command), /\[TweakloomLayouts:LAYOUTS_NEWER\]/);
  assert.equal(JSON.parse(await fs.readFile(path.join(f.root, 'mod-layouts.json'), 'utf8')).schema, 9);
});

test('mod layouts IPC is absent unless a layouts store is installed', async (t) => {
  const f = await fixture(t);
  assert.equal(f.handlers.has('tweakloom:controls:layouts'), false);
  assert.equal(f.handlers.has('tweakloom:controls:layouts-update'), false);
});

test('preload exposes fixed mod layout calls and strips IPC events', async () => {
  const source = await fs.readFile(path.join(__dirname, '../desktop/preload.cjs'), 'utf8');
  const bridges = new Map();
  const requests = [];
  const listeners = new Map();
  const electron = {
    contextBridge: { exposeInMainWorld: (name, value) => bridges.set(name, value) },
    ipcRenderer: {
      invoke: (...args) => { requests.push(args); return Promise.resolve({ schema: 1 }); },
      on: (channel, callback) => listeners.set(channel, callback),
      removeListener: (channel, callback) => { if (listeners.get(channel) === callback) listeners.delete(channel); },
    },
  };
  require('node:vm').runInNewContext(source, { process: { isMainFrame: true }, require: () => electron });
  const api = bridges.get('tweakloomControls');
  await api.layouts();
  await api.updateLayout({ kind: 'setup-view', titleId: 'demo', value: 'all' });
  assert.deepEqual(requests, [['tweakloom:controls:layouts'],
    ['tweakloom:controls:layouts-update', { kind: 'setup-view', titleId: 'demo', value: 'all' }]]);
  assert.throws(() => api.layouts('raw channel'), /no arguments/);
  assert.throws(() => api.updateLayout([]), /one command/);
  assert.throws(() => api.updateLayout({}, 'extra'), /one command/);
  let callbackArgs;
  const stop = api.onLayoutsChanged((...args) => { callbackArgs = args; });
  listeners.get('tweakloom:controls:layouts-changed')({ attacker: true }, { schema: 1, games: {} });
  assert.deepEqual(callbackArgs, [{ schema: 1, games: {} }]);
  stop();
  assert.equal(listeners.has('tweakloom:controls:layouts-changed'), false);
});

test('library refresh is offered only to the current catalog page and returns fixed words', async (t) => {
  let result = 'done';
  let runs = 0;
  let reloadResult = 'done';
  let reloads = 0;
  const handlers = new Map();
  const f = await fixture(t);
  const root = f.root;
  const file = f.file;
  const frame = f.event.senderFrame;
  const contents = f.event.sender;
  installControlsIpc({
    ipcMain: { handle: (id, fn) => handlers.set(id, fn), on: () => {} },
    root, getMainWindow: () => ({ webContents: contents, isDestroyed: () => false }), getCurrentFile: () => file,
    getOverlayWindow: () => null, store: createControlsStore(root),
    showOverlay: async () => ({}), hideOverlay: async () => ({}),
    refreshLibrary: async () => { runs++; if (result instanceof Error) throw result; return result; },
    reloadLibrary: async () => { reloads++; if (reloadResult instanceof Error) throw reloadResult; return reloadResult; },
  });
  const refresh = handlers.get('tweakloom:controls:refresh-library');
  await assert.rejects(refresh({ sender: {}, senderFrame: frame }), /denied/i);
  await assert.rejects(refresh({ sender: contents, senderFrame: frame }, 'now'), /no arguments/);
  assert.equal(runs, 0);
  for (const value of ['done', 'busy', 'sync-active', 'partial']) {
    result = value;
    assert.equal(await refresh({ sender: contents, senderFrame: frame }), value);
  }
  result = 'C:\private\refresh.log';
  assert.equal(await refresh({ sender: contents, senderFrame: frame }), 'failed');
  result = new Error('tool crashed at C:\private');
  assert.equal(await refresh({ sender: contents, senderFrame: frame }), 'failed');
  assert.equal(f.handlers.has('tweakloom:controls:refresh-library'), false);
  // Reloading the page where it is now: the same guard, fixed words, no refresh run.
  const reload = handlers.get('tweakloom:controls:reload-library');
  await assert.rejects(reload({ sender: {}, senderFrame: frame }), /denied/i);
  await assert.rejects(reload({ sender: contents, senderFrame: frame }, 'now'), /no arguments/);
  assert.equal(reloads, 0);
  for (const value of ['done', 'superseded']) {
    reloadResult = value;
    assert.equal(await reload({ sender: contents, senderFrame: frame }), value);
  }
  reloadResult = 'C:\private';
  assert.equal(await reload({ sender: contents, senderFrame: frame }), 'failed');
  reloadResult = new Error('view failed at C:\private');
  assert.equal(await reload({ sender: contents, senderFrame: frame }), 'failed');
  assert.equal(reloads, 4);
  assert.equal(runs, 6);
  assert.equal(f.handlers.has('tweakloom:controls:reload-library'), false);
});

test('setup files cross IPC only as validated documents and fixed results', async (t) => {
  const f = await fixture(t);
  const handlers = new Map();
  const exported = [];
  let importReply = null;
  installControlsIpc({
    ipcMain: { handle: (id, fn) => handlers.set(id, fn), on: () => {} },
    root: f.root, getMainWindow: () => ({ webContents: f.event.sender, isDestroyed: () => false }),
    getCurrentFile: () => f.file, getOverlayWindow: () => null, store: createControlsStore(f.root),
    showOverlay: async () => ({}), hideOverlay: async () => ({}),
    exportSetup: async (document) => { exported.push(document); return 'saved'; },
    importSetup: async () => importReply,
  });
  const exportSetup = handlers.get('tweakloom:controls:export-setup');
  const importSetup = handlers.get('tweakloom:controls:import-setup');
  const document = { format: 'tweakloom-setup', schema: 1, game: { id: 'fixture-game', name: 'Fixture' },
    controls: { 'ref:1:a': { shortcut: 'ctrl+shift+h' } } };
  for (const bad of [null, [], { ...document, origin: 'mine' }, { ...document, schema: 2 },
    { ...document, controls: { 'ref:1:a': { shortcut: 'ctrl+shift+h', owned: true } } }])
    await assert.rejects(exportSetup(f.event, bad), /invalid/i);
  await assert.rejects(exportSetup(f.event, document, 'extra'), /invalid/i);
  await assert.rejects(exportSetup({ ...f.event, sender: {} }, document), /denied/i);
  assert.deepEqual(exported, []);
  assert.equal(await exportSetup(f.event, document), 'saved');
  assert.equal(exported[0].controls['ref:1:a'].shortcut, 'Control+Shift+H');

  // Whatever the native reader returns, the page gets a validated document or a fixed code.
  for (const [reply, expected] of [
    [{ ok: true, setup: document }, { ok: true, setup: { ...document, controls: { 'ref:1:a': { shortcut: 'Control+Shift+H' } } } }],
    [{ ok: true, setup: { ...document, controls: { 'ref:1:a': { owned: true } } } }, { ok: false, code: 'SETUP_INVALID' }],
    [{ ok: true, setup: { ...document, schema: 2 } }, { ok: false, code: 'SETUP_NEWER' }],
    [{ ok: false, code: 'CANCELLED' }, { ok: false, code: 'CANCELLED' }],
    [{ ok: false, code: 'C:\\Users\\someone\\setup.json' }, { ok: false, code: 'READ_FAILED' }],
    [null, { ok: false, code: 'READ_FAILED' }],
  ]) {
    importReply = reply;
    assert.deepEqual(await importSetup(f.event), expected);
  }
  await assert.rejects(importSetup(f.event, 'extra'), /no arguments/);
  await assert.rejects(importSetup({ ...f.event, sender: {} }), /denied/i);
});
