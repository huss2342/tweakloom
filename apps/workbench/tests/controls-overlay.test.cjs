'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { EventEmitter } = require('node:events');
const fs = require('node:fs/promises');
const path = require('node:path');
const { pathToFileURL } = require('node:url');
const { createControlsOverlay } = require('../desktop/controls-overlay.cjs');
const { createOverlayShortcut } = require('../desktop/controls-shortcut.cjs');

function fixture(trainerState, options = {}) {
  const windows = [];
  const protocols = new Map();
  const loads = [];
  let partitions = 0;
  const overlaySession = { setPermissionRequestHandler() {}, setPermissionCheckHandler() {},
    setDevicePermissionHandler() {}, on() {}, webRequest: { onBeforeRequest() {} },
    protocol: { handle(scheme, handler) {
      // Electron refuses a second handler for the same scheme on one session.
      if (protocols.has(scheme)) throw new Error(`Failed to register protocol: ${scheme}`);
      protocols.set(scheme, handler);
    } } };
  class Window extends EventEmitter {
    constructor() {
      super(); windows.push(this); this.visible = false; this.dead = false;
      this.webContents = new EventEmitter();
      this.webContents.isDestroyed = () => this.dead;
      this.webContents.setWindowOpenHandler = () => {};
      this.webContents.send = (_channel, data) => { this.data = data; };
      this.webContents.setZoomFactor = value => { this.zoom = value; };
      this.boundsCalls = [];
    }
    isDestroyed() { return this.dead; }
    isVisible() { return this.visible; }
    async loadFile(file) { loads.push(file); if (options.load) await options.load(file); }
    setBounds(value) { this.boundsCalls.push(value); this.bounds = options.setBounds ? options.setBounds(value, this) : value; }
    getBounds() { return this.bounds; }
    setOpacity(value) { this.opacity = value; }
    setAlwaysOnTop(value, level) { this.onTop = value; this.level = level; this.zCalls = [...(this.zCalls ?? []), ['onTop', value, level]]; }
    moveTop() { this.zCalls = [...(this.zCalls ?? []), ['moveTop']]; }
    showInactive() { this.visible = true; }
    hide() { this.visible = false; }
    destroy() { this.dead = true; this.emit('closed'); }
  }
  // Fictional displays in DIPs, as Electron's screen reports them.
  const display = (id, x, y, width, height, scaleFactor = 1, label = '') => ({ id, label, scaleFactor,
    bounds: { x, y, width, height }, workArea: { x, y, width, height: height - 40 } });
  let displays = options.displays ?? [display(1, 0, 0, 1200, 840)];
  let cursor = { x: 10, y: 10 };
  const contains = (d, p) => p.x >= d.bounds.x && p.x < d.bounds.x + d.bounds.width
    && p.y >= d.bounds.y && p.y < d.bounds.y + d.bounds.height;
  const overlapArea = (d, r) => Math.max(0, Math.min(d.bounds.x + d.bounds.width, r.x + r.width) - Math.max(d.bounds.x, r.x))
    * Math.max(0, Math.min(d.bounds.y + d.bounds.height, r.y + r.height) - Math.max(d.bounds.y, r.y));
  const screen = Object.assign(new EventEmitter(), {
    getAllDisplays: () => displays,
    getPrimaryDisplay: () => displays[0],
    getCursorScreenPoint: () => cursor,
    getDisplayNearestPoint: point => displays.find(d => contains(d, point)) ?? displays[0],
    getDisplayMatching: rect => [...displays].sort((a, b) => overlapArea(b, rect) - overlapArea(a, rect))[0],
  });
  let prefs = { favorites: [], shortcuts: {}, overlay: { opacity: 0.75, alwaysOnTop: true, favoritesOnly: false } };
  const overlay = createControlsOverlay({ BrowserWindow: Window, screen,
    session: { fromPartition: () => { partitions++; return overlaySession; } },
    getMainWindow: () => options.mainWindow ?? null, preload: '/fictional/preload.cjs',
    store: { preferences: async () => (options.preferences ? options.preferences() : prefs) },
    isShortcutRegistered: () => true, trainerState, autoRepeatState: options.autoRepeatState,
    fullscreenState: options.fullscreenState, now: options.now,
    ...(options.timers ? { timers: options.timers } : {}) });
  return { overlay, windows, protocols, loads, partitions: () => partitions, screen, display,
    setPreferences: value => { prefs = value; }, setDisplays: value => { displays = value; },
    setCursor: value => { cursor = value; } };
}

const SHELL = path.join(__dirname, '..', 'shell');
const shellUrl = (name, suffix = '') => pathToFileURL(path.join(SHELL, name)).href + suffix;
const request = (url, method = 'GET') => ({ url, method });

test('overlay session serves only the reviewed shell files so hardened asar builds can load it', async () => {
  const f = fixture();
  await f.overlay.show({ titleId: 'demo', title: 'Demo', controls: [] });
  const serve = f.protocols.get('file');
  assert.equal(typeof serve, 'function', 'overlay must not depend on Chromium reading file:// inside app.asar');
  assert.deepEqual(f.loads, [path.join(SHELL, 'overlay.html')]);
  for (const [name, type] of [['overlay.html', 'text/html'], ['overlay.css', 'text/css'], ['overlay.js', 'text/javascript']]) {
    const response = await serve(request(shellUrl(name)));
    assert.equal(response.status, 200, name);
    assert.match(response.headers.get('content-type'), new RegExp('^' + type + ';'));
    assert.equal(response.headers.get('x-content-type-options'), 'nosniff');
    assert.deepEqual(Buffer.from(await response.arrayBuffer()), await fs.readFile(path.join(SHELL, name)));
  }
  for (const denied of [
    request(shellUrl('missing.html')), request(shellUrl('overlay.html', '?next=1')),
    request(shellUrl('overlay.html', '#fragment')), request(shellUrl('overlay.html'), 'POST'),
    request(pathToFileURL(path.join(SHELL, '..', 'desktop', 'main.cjs')).href),
    request(shellUrl('overlay.html').replace(/\/shell\/overlay\.html$/, '/shell%2Foverlay.html')),
    request('https://example.invalid/overlay.html'), request('not a url'),
  ]) assert.equal((await serve(denied)).type, 'error', denied.url + ' ' + denied.method);

  // Reopening after close reuses the partition and never registers a second handler.
  f.overlay.destroy();
  await f.overlay.show({ titleId: 'demo', title: 'Demo', controls: [] });
  assert.equal(f.windows.length, 2);
  assert.equal(f.windows[1].isVisible(), true);
  assert.equal(f.protocols.size, 1);
});

test('failed overlay page load is discarded and reported without local paths', async () => {
  let fail = true;
  const f = fixture(undefined, { load: async () => {
    if (fail) throw new Error("ERR_FILE_NOT_FOUND (-6) loading 'file:///C:/Private%20Owner/app.asar/shell/overlay.html'");
  } });
  const payload = { titleId: 'demo', title: 'Demo', controls: [] };
  const failure = await f.overlay.show(payload).then(() => null, error => error);
  assert.equal(failure?.message, '[TweakloomOverlay:OVERLAY_LOAD_FAILED]');
  assert.equal(failure.code, 'OVERLAY_LOAD_FAILED');
  assert.equal(f.windows[0].isDestroyed(), true, 'a blank overlay window must not be reused');
  assert.equal(f.windows[0].isVisible(), false);
  fail = false;
  assert.equal((await f.overlay.show(payload)).visible, true);
  assert.equal(f.windows.length, 2);
  assert.equal(f.windows[1].data.title, 'Demo');
});

test('unreadable preferences keep the overlay hidden and report a path-free code', async () => {
  let fail = true;
  const prefs = { favorites: [], shortcuts: {}, overlay: { opacity: 0.75, alwaysOnTop: true, favoritesOnly: false } };
  const f = fixture(undefined, { preferences: async () => {
    if (fail) throw new SyntaxError('Unexpected token in C:\\Private Owner\\.workbench\\library-preferences.json');
    return prefs;
  } });
  const payload = { titleId: 'demo', title: 'Demo', controls: [] };
  for (let attempt = 0; attempt < 2; attempt++) {
    const failure = await f.overlay.show(payload).then(() => null, error => error);
    assert.equal(failure?.message, '[TweakloomOverlay:PREFERENCES_UNREADABLE]');
    assert.equal(f.windows[0].isVisible(), false);
    assert.equal(f.windows[0].data, undefined);
  }
  fail = false;
  assert.equal((await f.overlay.show(payload)).visible, true);
  assert.equal(f.windows.length, 1);
  assert.equal(f.windows[0].data.title, 'Demo');
});

test('overlay shortcut toggles visibility and invalidated store context cannot reopen', async () => {
  const f = fixture();
  const payload = { titleId: 'demo', title: 'Demo', controls: [{ id: 'health', name: 'Health', type: 'toggle', shortcut: 'F1' }] };
  assert.equal((await f.overlay.toggle()).visible, false);
  assert.equal(f.windows.length, 0);
  await f.overlay.show(payload);
  assert.equal((await f.overlay.toggle()).visible, false);
  assert.equal((await f.overlay.toggle()).visible, true);
  f.overlay.clearForTitle('another-game');
  assert.equal(f.windows[0].isVisible(), true);
  f.overlay.clearForTitle('demo');
  assert.equal(f.windows[0].isDestroyed(), true);
  assert.equal((await f.overlay.toggle()).visible, false);
  assert.equal(f.windows.length, 1, 'old store controls cannot be reopened through the shortcut');
});

test('overlay refresh restores source shortcut when an override is reset', async () => {
  const f = fixture();
  await f.overlay.show({ titleId: 'demo', title: 'Demo', controls: [{ id: 'health', name: 'Health', type: 'toggle', shortcut: 'F1' }] });
  f.setPreferences({ favorites: ['health'], shortcuts: { health: 'Num7' }, overlay: { opacity: 0.6, alwaysOnTop: false, favoritesOnly: true } });
  await f.overlay.refresh();
  assert.equal(f.windows[0].data.controls[0].shortcut, 'Num7');
  f.setPreferences({ favorites: ['health'], shortcuts: {}, overlay: { opacity: 0.6, alwaysOnTop: false, favoritesOnly: true } });
  await f.overlay.refresh();
  assert.equal(f.windows[0].data.controls[0].shortcut, 'F1');
});

test('overlay refresh applies project edits without changing control identities', async () => {
  const f = fixture();
  await f.overlay.show({ titleId: 'demo', title: 'Demo', controls: [
    { id: 'health', name: 'Health', type: 'toggle', shortcut: 'F1' },
    { id: 'speed', name: 'Speed', type: 'value', shortcut: 'F2' },
  ] });
  f.setPreferences({ favorites: [], shortcuts: {}, modNames: { demo: 'Demo setup' }, edits: {
    health: { name: 'Restore health', category: 'Player', hidden: false },
    speed: { name: 'Speed', category: 'Player', hidden: true },
  }, overlay: { opacity: 0.75, alwaysOnTop: true, favoritesOnly: false } });
  await f.overlay.refresh();
  assert.equal(f.windows[0].data.title, 'Demo setup');
  assert.deepEqual(f.windows[0].data.controls.map(({ id, name, type }) => [id, name, type]),
    [['health', 'Restore health', 'toggle']]);
});

test('unchanged overlay key is not repeatedly unregistered during preference edits', () => {
  const calls = [];
  const keys = createOverlayShortcut({
    globalShortcut: { register: key => { calls.push(['register', key]); return true; },
      unregister: key => calls.push(['unregister', key]) },
    showOverlay: () => {},
  });
  keys.configure({ overlay: { shortcut: 'Control+Shift+O' } });
  keys.configure({ overlay: { shortcut: 'Control+Shift+O' } });
  assert.deepEqual(calls, [['register', 'Control+Shift+O']]);
  keys.cleanup();
  assert.deepEqual(calls.at(-1), ['unregister', 'Control+Shift+O']);
});

test('overlay displays only matching native engine observations and clears stale values on disconnect', async () => {
  let state = { titleId: 'demo', ready: true, phase: 'ready', controls: [{id:'health',type:'toggle',value:1,status:'accepted',provenance:'engine-reported'}] };
  const f=fixture(()=>state);
  await f.overlay.show({titleId:'demo',title:'Demo',controls:[{id:'health',name:'Health',type:'toggle',shortcut:'Num1'}]});
  assert.equal(f.windows[0].data.controls[0].value,1);
  assert.equal(f.windows[0].data.controls[0].canSet,true);
  assert.equal(f.windows[0].data.trainerStatus,'Trainer connected');
  assert.equal(f.overlay.acceptsControl('health'),true);
  state={...state,titleId:'other'};await f.overlay.refresh();
  assert.equal(f.windows[0].data.controls[0].value,null);assert.equal(f.windows[0].data.controls[0].canSet,false);
  assert.equal(f.overlay.acceptsControl('health'),false);
  state={...state,titleId:'demo',ready:false,phase:'cleanup-required'};await f.overlay.refresh();
  assert.equal(f.windows[0].data.controls[0].value,null);assert.equal(f.overlay.acceptsControl('health'),false);
});

for (const titleId of ['darkwood', 'rain-world', 'fictional-game']) {
test(`overlay keeps connection and control evidence distinct for ${titleId}`, async () => {
  let state = { titleId, ready: true, phase: 'ready', cleanup: {required:false},
    controls: [{id:'health',type:'toggle',value:1,status:'accepted',provenance:'none'}] };
  const f = fixture(() => state);
  await f.overlay.show({titleId,title:'Fixture',controls:[{id:'health',name:'Health',type:'toggle',shortcut:''}]});
  assert.equal(f.windows[0].data.controls[0].value,null);
  assert.equal(f.windows[0].data.controls[0].status,'unknown');
  state = {...state, cleanup:{required:true}};
  await f.overlay.refresh();
  assert.match(f.windows[0].data.trainerStatus,/^Cleanup unconfirmed/);
  assert.equal(f.windows[0].data.controls[0].canSet,false);
  assert.equal(f.overlay.acceptsControl('health'),false);
});
}

test('overlay shows saved auto-repeat with runtime state only for one-shot controls of the matching session', async () => {
  let native = { titleId: 'demo', ready: true, phase: 'ready', cleanup: { required: false }, controls: [] };
  let status = { schema: 1, revision: 2, controls: [
    { id: 'ref:1:hp', seconds: 1, state: 'running', lastOutcome: 'accepted' },
    { id: 'ref:1:ammo', seconds: 5, state: 'paused', lastOutcome: 'rejected' },
  ] };
  const prefs = { favorites: [], shortcuts: {}, autoRepeat: { 'ref:1:hp': 1, 'ref:1:ammo': 5, 'ref:1:wait': 2, 'ref:1:god': 1 },
    overlay: { opacity: 0.75, alwaysOnTop: true, favoritesOnly: false } };
  const f = fixture(() => native, { preferences: async () => prefs, autoRepeatState: () => status });
  const controls = [
    { id: 'ref:1:hp', name: 'Add HP', type: 'button', shortcut: 'F3' },
    { id: 'ref:1:ammo', name: 'Add ammo', type: 'button', shortcut: '' },
    { id: 'ref:1:wait', name: 'Add gold', type: 'button', shortcut: '' },
    { id: 'ref:1:off', name: 'Add item', type: 'button', shortcut: '' },
    { id: 'ref:1:god', name: 'God mode', type: 'toggle', shortcut: 'F1' },
  ];
  assert.equal(f.overlay.acceptsRepeat('ref:1:hp'), false, 'nothing is shown yet');
  await f.overlay.show({ titleId: 'demo', title: 'Demo', controls });
  const repeat = () => Object.fromEntries(f.windows[0].data.controls.map(row => [row.id, row.autoRepeat]));
  assert.deepEqual(repeat(), {
    'ref:1:hp': { seconds: 1, state: 'running', lastOutcome: 'accepted' },
    'ref:1:ammo': { seconds: 5, state: 'paused', lastOutcome: 'rejected' },
    'ref:1:wait': { seconds: 2, state: 'waiting', lastOutcome: null },
    'ref:1:off': { seconds: null, state: 'off', lastOutcome: null },
    'ref:1:god': null,
  });
  assert.equal(f.overlay.acceptsRepeat('ref:1:hp'), true);
  assert.equal(f.overlay.acceptsRepeat('ref:1:god'), false);
  assert.equal(f.overlay.acceptsRepeat('ref:2:other'), false);
  native = { ...native, titleId: 'another-game' };
  await f.overlay.refresh();
  assert.equal(repeat()['ref:1:hp'].state, 'waiting', 'another session never marks this overlay running');
  native = { ...native, titleId: 'demo' };
  status = { ...status, controls: [{ id: 'ref:1:hp', seconds: 2, state: 'running', lastOutcome: 'accepted' }] };
  await f.overlay.refresh();
  assert.equal(repeat()['ref:1:hp'].state, 'waiting', 'a stale interval is not reported as running');
  f.overlay.destroy();
  assert.equal(f.overlay.acceptsRepeat('ref:1:hp'), false);
});

const overlayPrefs = (overlay = {}, extra = {}) => ({ favorites: [], shortcuts: {}, ...extra,
  overlay: { shortcut: 'Control+Shift+O', opacity: 0.9, alwaysOnTop: true, favoritesOnly: false, ...overlay } });
const twoDisplays = f => [f.display(10, 0, 0, 1920, 1080, 1, 'Fixture main'),
  f.display(20, 1920, 0, 1280, 720, 1.5, 'Fixture side\u0007')];
const demo = { titleId: 'demo', title: 'Demo', controls: [] };
const settle = () => new Promise(resolve => setImmediate(resolve));

test('overlay opens on the chosen display and corner inside its work area', async () => {
  const f = fixture();
  f.setDisplays(twoDisplays(f));
  const side = { mode: 'fixed', id: 20, label: 'Side', x: 1920, y: 0, width: 1280, height: 720 };
  const cases = [
    [{ display: { mode: 'primary' } }, { x: 1920 - 380 - 24, y: 54, width: 380, height: 540 }],
    [{ display: side, position: 'bottom-left' }, { x: 1920 + 24, y: 680 - 540 - 24, width: 380, height: 540 }],
    [{ display: { mode: 'primary' }, position: 'top-left', size: 'large' }, { x: 24, y: 54, width: 460, height: 660 }],
    // Large on the 680-DIP-high side work area is clamped to stay fully visible.
    [{ display: side, size: 'large' }, { x: 1920 + 1280 - 460 - 24, y: 20, width: 460, height: 660 }],
  ];
  for (const [overlay, expected] of cases) {
    f.setPreferences(overlayPrefs(overlay));
    f.overlay.destroy();
    const shown = await f.overlay.show(demo);
    assert.equal(shown.displayMissing, false);
    assert.deepEqual(f.windows.at(-1).bounds, expected, JSON.stringify(overlay));
  }
  assert.equal(f.windows.at(-1).zoom, 1.2);
});

test('a missing fixed display falls back to primary, says so, and is matched again by bounds', async () => {
  const f = fixture();
  f.setDisplays(twoDisplays(f));
  const saved = { mode: 'fixed', id: 99, label: 'Display 3 · gone', x: 5000, y: 0, width: 800, height: 600 };
  f.setPreferences(overlayPrefs({ display: saved }));
  const shown = await f.overlay.show(demo);
  assert.equal(shown.displayMissing, true);
  assert.equal(f.windows[0].bounds.x, 1920 - 380 - 24, 'primary display is used');
  assert.deepEqual(await f.overlay.displays(), { selected: null, missing: true, displays: [
    { id: 10, label: 'Display 1 · Fixture main · 1920×1080 · primary', primary: true, x: 0, y: 0, width: 1920, height: 1080 },
    { id: 20, label: 'Display 2 · Fixture side · 1920×1080 · right', primary: false, x: 1920, y: 0, width: 1280, height: 720 },
  ] });
  // Reconnected with a new Electron ID but the same bounds: the open overlay moves back to it.
  f.setDisplays([...twoDisplays(f), f.display(77, 5000, 0, 800, 600)]);
  f.screen.emit('display-added');
  await settle();
  assert.equal(f.windows[0].bounds.x, 5000 + 800 - 380 - 24);
  assert.equal((await f.overlay.displays()).selected, 77);
  assert.equal((await f.overlay.show(demo)).displayMissing, false);
});

test('a dragged overlay keeps its place until placement settings change; pointer mode follows the pointer display', async () => {
  const f = fixture();
  f.setDisplays(twoDisplays(f));
  f.setPreferences(overlayPrefs({ display: { mode: 'primary' } }));
  await f.overlay.show(demo);
  const window = f.windows[0];
  window.bounds = { x: 300, y: 200, width: 380, height: 540 };
  f.overlay.hide();
  await f.overlay.show(demo);
  assert.deepEqual(window.bounds, { x: 300, y: 200, width: 380, height: 540 });
  f.setPreferences(overlayPrefs({ display: { mode: 'primary' }, position: 'bottom-right' }));
  await f.overlay.show(demo);
  assert.deepEqual(window.bounds, { x: 1920 - 380 - 24, y: 1040 - 540 - 24, width: 380, height: 540 });
  f.setPreferences(overlayPrefs({ display: { mode: 'pointer' } }));
  f.setCursor({ x: 2500, y: 300 });
  await f.overlay.show(demo);
  assert.equal(window.bounds.x, 1920 + 1280 - 380 - 24, 'opens on the display under the pointer');
  window.bounds = { ...window.bounds, x: 2000 };
  await f.overlay.show(demo);
  assert.equal(window.bounds.x, 2000, 'same pointer display keeps the dragged position');
  f.setCursor({ x: 100, y: 100 });
  await f.overlay.show(demo);
  assert.equal(window.bounds.x, 1920 - 380 - 24);
});

test('removed displays and scaling changes keep an open overlay fully on screen', async () => {
  const f = fixture(undefined, { setBounds: (value, window) => (window.boundsCalls.length === 1
    ? { ...value, width: Math.round(value.width * 1.5), height: Math.round(value.height * 1.5) } : value) });
  f.setDisplays(twoDisplays(f));
  f.setPreferences(overlayPrefs({ display: { mode: 'fixed', id: 20, label: 'Side', x: 1920, y: 0, width: 1280, height: 720 } }));
  await f.overlay.show(demo);
  const window = f.windows[0];
  assert.equal(window.boundsCalls.length, 2, 'a size changed by display scaling is applied again');
  assert.deepEqual(window.bounds, { x: 1920 + 1280 - 380 - 24, y: 54, width: 380, height: 540 });
  f.setDisplays([twoDisplays(f)[0]]);
  f.screen.emit('display-removed');
  await settle();
  assert.deepEqual(window.bounds, { x: 1920 - 380 - 24, y: 54, width: 380, height: 540 });
  assert.equal(f.screen.listenerCount('display-removed'), 1);
  f.overlay.destroy();
  for (const name of ['display-added', 'display-removed', 'display-metrics-changed'])
    assert.equal(f.screen.listenerCount(name), 0, name);
});

test('Tweakloom-screen mode uses the app window display and hidden overlays ignore display events', async () => {
  const main = { isDestroyed: () => false, getBounds: () => ({ x: 2000, y: 100, width: 900, height: 500 }) };
  const f = fixture(undefined, { mainWindow: main });
  f.setDisplays(twoDisplays(f));
  f.setPreferences(overlayPrefs());
  await f.overlay.show(demo);
  assert.equal(f.windows[0].bounds.x, 1920 + 1280 - 380 - 24);
  f.overlay.hide();
  const calls = f.windows[0].boundsCalls.length;
  f.screen.emit('display-metrics-changed');
  await settle();
  assert.equal(f.windows[0].boundsCalls.length, calls);
});

test('overlay rows show scheme keys, saved keys and trainer keys from the saved preferences', async () => {
  const f = fixture();
  const controls = [
    { id: 'ref:1:god', name: 'God mode', type: 'toggle', shortcut: 'Num1', category: 'Player' },
    { id: 'ref:1:ammo', name: 'Ammo', type: 'button', shortcut: 'Num2', category: 'Weapons' },
    { id: 'ref:1:speed', name: 'Speed', type: 'slider', shortcut: 'Num3', category: 'Player' },
    { id: 'ref:1:heal', name: 'Heal', type: 'button', shortcut: 'Num4', category: 'Player' },
  ];
  await f.overlay.show({ titleId: 'demo', title: 'Demo', controls });
  const keys = () => Object.fromEntries(f.windows[0].data.controls.map(row => [row.name, row.shortcut]));
  assert.deepEqual(keys(), { 'God mode': 'Num1', Ammo: 'Num2', Speed: 'Num3', Heal: 'Num4' },
    'preferences without a key scheme keep trainer keys');
  f.setPreferences(overlayPrefs({}, { keyScheme: 'function', shortcuts: { 'ref:1:heal': 'Control+F9' } }));
  await f.overlay.refresh();
  assert.deepEqual(keys(), { 'God mode': 'F1', Ammo: 'F3', Speed: 'Num3', Heal: 'Ctrl+F9' });
  f.setPreferences(overlayPrefs({}, { keyScheme: 'function', gameKeySchemes: { demo: 'numpad' } }));
  await f.overlay.refresh();
  assert.deepEqual(keys(), { 'God mode': 'Num1', Ammo: 'Num3', Speed: 'Num3', Heal: 'Num2' });
});

test('with auto-show on, the overlay hides when its trainer connection ends', async () => {
  let state = { titleId: 'demo', ready: true, phase: 'ready', cleanup: { required: false }, controls: [] };
  const f = fixture(() => state);
  f.setPreferences(overlayPrefs({ autoShow: true }));
  await f.overlay.show(demo);
  assert.equal(f.windows[0].isVisible(), true);
  state = { ...state, ready: false, phase: 'stopping' };
  await f.overlay.refresh();
  assert.equal(f.windows[0].isVisible(), false);
  // Reopened while disconnected it stays open; without auto-show a disconnect never hides it.
  await f.overlay.show(demo);
  await f.overlay.refresh();
  assert.equal(f.windows[0].isVisible(), true);
  f.setPreferences(overlayPrefs({ autoShow: false }));
  state = { ...state, ready: true, phase: 'ready' };
  await f.overlay.refresh();
  state = { ...state, ready: false, phase: 'closed' };
  await f.overlay.refresh();
  assert.equal(f.windows[0].isVisible(), true);
});

function fakeTimers() {
  const pending = new Map();
  let next = 0;
  return { pending, setTimeout: (fn, ms) => { pending.set(++next, { fn, ms }); return next; },
    clearTimeout: id => { pending.delete(id); },
    flush() { const due = [...pending.values()]; pending.clear(); for (const entry of due) entry.fn(); } };
}

test('overlay stays topmost at the screen-saver level and re-asserts once after focus moves', async () => {
  const timers = fakeTimers();
  const main = Object.assign(new EventEmitter(), { isDestroyed: () => false,
    getBounds: () => ({ x: 0, y: 0, width: 800, height: 600 }) });
  const f = fixture(undefined, { timers, mainWindow: main });
  f.setPreferences(overlayPrefs());
  await f.overlay.show(demo);
  const window = f.windows[0];
  const moves = () => window.zCalls.filter(call => call[0] === 'moveTop').length;
  assert.ok(window.zCalls.every(call => call[0] !== 'onTop' || call[2] === 'screen-saver'), 'never the floating level');
  assert.deepEqual(window.zCalls.slice(-2), [['onTop', true, 'screen-saver'], ['moveTop']], 'raised right after showing');
  await f.overlay.show(demo);
  assert.equal(main.listenerCount('blur'), 1, 'Tweakloom window is watched once');
  const before = moves();
  // Switching from Tweakloom to the game, or clicking back into the game from the overlay.
  main.emit('blur'); main.emit('blur'); window.emit('blur');
  assert.equal(timers.pending.size, 1, 'bursts collapse into one delayed raise');
  assert.equal([...timers.pending.values()][0].ms, 250);
  timers.flush();
  assert.equal(moves(), before + 1);
  assert.equal(timers.pending.size, 0, 'nothing repeats on its own');
  // Hidden overlays and "Always on top" off are left alone.
  f.overlay.hide();
  main.emit('blur'); timers.flush();
  assert.equal(moves(), before + 1);
  f.setPreferences(overlayPrefs({ alwaysOnTop: false }));
  await f.overlay.show(demo);
  assert.deepEqual(window.zCalls.filter(call => call[0] === 'onTop').at(-1), ['onTop', false, 'screen-saver']);
  main.emit('blur'); timers.flush();
  assert.equal(moves(), before + 1);
  f.setPreferences(overlayPrefs());
  await f.overlay.refresh();
  main.emit('blur');
  f.overlay.destroy();
  assert.equal(timers.pending.size, 0, 'destroy cancels a pending raise');
});

test('exclusive full screen is checked only from the shortcut while connected, throttled, and explained', async () => {
  let clock = 1000000;
  let state = { titleId: 'demo', ready: true, phase: 'ready', cleanup: { required: false }, controls: [] };
  const answers = ['d3d-exclusive', 'busy'];
  let probes = 0;
  const f = fixture(() => state, { now: () => clock,
    fullscreenState: async () => { probes++; return answers.shift(); } });
  f.setPreferences(overlayPrefs());
  const shown = await f.overlay.show(demo);
  assert.equal(shown.fullscreenExclusive, false);
  assert.equal(probes, 0, 'Show overlay from Tweakloom does not check');
  f.overlay.hide();
  await f.overlay.toggle();
  await settle(); await settle();
  assert.equal(probes, 1);
  assert.match(f.windows[0].data.notice, /exclusive full screen.*borderless or windowed full screen.*another display/);
  assert.equal((await f.overlay.show(demo)).fullscreenExclusive, true, 'the library page can explain it too');
  f.overlay.hide(); await f.overlay.toggle(); await settle();
  assert.equal(probes, 1, 'at most one check per 15 seconds');
  clock += 16000;
  f.overlay.hide(); await f.overlay.toggle(); await settle(); await settle();
  assert.equal(probes, 2);
  assert.equal(f.windows[0].data.notice, '', 'borderless full screen clears the notice');
  clock += 16000;
  state = { ...state, ready: false, phase: 'idle' };
  f.overlay.hide(); await f.overlay.toggle(); await settle();
  assert.equal(probes, 2, 'no check without a connected trainer');
});

test('a failing full-screen check leaves the overlay usable without a notice', async () => {
  const state = { titleId: 'demo', ready: true, phase: 'ready', cleanup: { required: false }, controls: [] };
  const f = fixture(() => state, { fullscreenState: async () => { throw new Error('powershell at C:\\Private\\x'); } });
  f.setPreferences(overlayPrefs());
  await f.overlay.show(demo);
  f.overlay.hide();
  const shown = await f.overlay.toggle();
  await settle(); await settle();
  assert.equal(shown.visible, true);
  assert.equal(f.windows[0].data.notice, '');
  assert.equal((await f.overlay.show(demo)).fullscreenExclusive, false);
});
