'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const path = require('node:path');
const { EventEmitter } = require('node:events');
const { fixtureTempDirectory } = require('./fixture-temp.cjs');
const { createWindowChrome, createWindowStateStore, windowOptions, displayTitle, CHANNELS, CSS,
  BAR_HEIGHT, PIN_MENU_ID, STATE_FILE } = require('../desktop/window-chrome.cjs');

const PAGE = 'file:///C:/fixture/.workbench/mirror-catalog/browser.html';

async function profile(t) {
  const directory = await fs.mkdtemp(path.join(fixtureTempDirectory(), 'tweakloom-window-chrome-'));
  t.after(() => fs.rm(directory, { recursive: true, force: true }));
  return directory;
}

function fakeWindow() {
  const contents = new EventEmitter();
  const frame = { url: `${PAGE}#my-games` };
  Object.assign(contents, {
    mainFrame: frame, destroyed: false, sent: [], css: [], zoom: 1,
    isDestroyed: () => contents.destroyed,
    getURL: () => frame.url,
    send: (...args) => contents.sent.push(args),
    insertCSS: async (css) => { contents.css.push(css); return `key-${contents.css.length}`; },
    getZoomFactor: () => contents.zoom,
  });
  const window = new EventEmitter();
  Object.assign(window, {
    webContents: contents, destroyed: false, onTop: false, levels: [], fullscreen: false,
    maximized: false, focused: true, title: 'My Games',
    isDestroyed: () => window.destroyed,
    setAlwaysOnTop: (value, level) => { window.onTop = value; window.levels.push(level); },
    isAlwaysOnTop: () => window.onTop,
    isFullScreen: () => window.fullscreen,
    isMaximized: () => window.maximized,
    isFocused: () => window.focused,
    getTitle: () => window.title,
  });
  return window;
}

function fakeMenu() {
  const item = { checked: false };
  return { item, popups: [], getMenuItemById: (id) => (id === PIN_MENU_ID ? item : null),
    popup(options) { this.popups.push(options); } };
}

function install(t, directory, options = {}) {
  const window = fakeWindow();
  const menu = fakeMenu();
  const handlers = new Map();
  const errors = [];
  const store = options.store ?? createWindowStateStore(directory);
  const chrome = createWindowChrome({
    window, ipcMain: { handle: (id, handler) => handlers.set(id, handler) },
    getMenu: () => menu, store, enabled: options.enabled ?? true,
    isAllowedPage: (url) => url === PAGE || url.startsWith(`${PAGE}#`),
    onError: (message) => errors.push(message),
  });
  const event = { sender: window.webContents, senderFrame: window.webContents.mainFrame };
  return { window, contents: window.webContents, menu, handlers, chrome, event, errors, store };
}

test('Windows hides only the native caption and keeps the caption buttons as an overlay', () => {
  assert.deepEqual(windowOptions('win32'), { titleBarStyle: 'hidden',
    titleBarOverlay: { color: '#0a0f0e', symbolColor: '#aebdb8', height: BAR_HEIGHT } });
  assert.deepEqual(windowOptions('linux'), {});
  assert.deepEqual(windowOptions('darwin'), {});
  assert.ok(BAR_HEIGHT >= 32 && BAR_HEIGHT <= 36);
  // Every page offset is gated on the attribute the preload sets after building.
  assert.match(CSS, /html\[data-tl-titlebar\]\{--tl-titlebar-h:34px;padding-top:var\(--tl-titlebar-h\)!important\}/);
  assert.match(CSS, /html\[data-tl-titlebar="fullscreen"\]\{--tl-titlebar-h:0px\}/);
  assert.match(CSS, /#tl-titlebar button\{[^}]*-webkit-app-region:no-drag/);
  assert.match(CSS, /#tl-titlebar\{[^}]*-webkit-app-region:drag/);
});

test('display title drops the app suffix, control characters and excess length', () => {
  assert.equal(displayTitle('Reference map — Tweakloom Workbench'), 'Reference map');
  assert.equal(displayTitle('My Games'), 'My Games');
  assert.equal(displayTitle('Map\u0000Library\n'), 'Map Library');
  assert.equal(displayTitle(null), '');
  assert.equal([...displayTitle('x'.repeat(500))].length, 160);
});

test('only the main window main frame on the loaded page may use title bar channels', async (t) => {
  const f = install(t, await profile(t));
  const state = f.handlers.get(CHANNELS.state);
  const pin = f.handlers.get(CHANNELS.pin);
  const menu = f.handlers.get(CHANNELS.menu);
  for (const event of [
    { ...f.event, sender: {} },
    { ...f.event, senderFrame: { url: f.event.senderFrame.url } },
    { ...f.event, senderFrame: null },
    null,
  ]) {
    await assert.rejects(state(event), /denied/i);
    await assert.rejects(pin(event, true), /denied/i);
    await assert.rejects(menu(event), /denied/i);
  }
  f.contents.mainFrame.url = 'https://example.invalid/';
  await assert.rejects(state(f.event), /denied/i);
  await assert.rejects(pin(f.event, true), /denied/i);
  await assert.rejects(menu(f.event), /denied/i);
  f.contents.mainFrame.url = `${PAGE}#maps`;
  assert.equal(f.window.onTop, false);
  assert.deepEqual(f.menu.popups, []);
  assert.deepEqual(f.contents.css, []);
  f.window.destroyed = true;
  await assert.rejects(state(f.event), /denied/i);
});

test('arguments are strictly validated: pin takes one boolean, state and menu take none', async (t) => {
  const f = install(t, await profile(t));
  const pin = f.handlers.get(CHANNELS.pin);
  for (const value of ['true', 1, 0, null, undefined, {}, [], 'false'])
    await assert.rejects(pin(f.event, value), /invalid/i);
  await assert.rejects(pin(f.event, true, 'extra'), /invalid/i);
  await assert.rejects(f.handlers.get(CHANNELS.state)(f.event, 'x'), /no arguments/i);
  await assert.rejects(f.handlers.get(CHANNELS.menu)(f.event, { x: 1 }), /no arguments/i);
  assert.equal(f.window.onTop, false);
  assert.deepEqual(f.menu.popups, []);
});

test('state styles the page before answering and reports the live window', async (t) => {
  const f = install(t, await profile(t));
  f.window.title = 'Reference map — Tweakloom Workbench';
  f.window.maximized = true;
  const snapshot = await f.handlers.get(CHANNELS.state)(f.event);
  assert.deepEqual(f.contents.css, [CSS]);
  assert.deepEqual(snapshot, { pinned: false, fullscreen: false, maximized: true, focused: true,
    title: 'Reference map' });
  assert.ok(Object.isFrozen(snapshot));
});

test('a disabled (non-Windows) title bar answers null and refuses pin and menu', async (t) => {
  const f = install(t, await profile(t), { enabled: false });
  assert.equal(await f.handlers.get(CHANNELS.state)(f.event), null);
  assert.deepEqual(f.contents.css, []);
  await assert.rejects(f.handlers.get(CHANNELS.pin)(f.event, true), /denied/i);
  await assert.rejects(f.handlers.get(CHANNELS.menu)(f.event), /denied/i);
  // The View menu item still works without the strip.
  await f.chrome.setPinned(true);
  assert.equal(f.window.onTop, true);
  assert.equal(f.menu.item.checked, true);
  assert.deepEqual(f.contents.sent, []);
});

test('pin sets floating always-on-top, syncs the menu item, publishes and persists', async (t) => {
  const directory = await profile(t);
  const f = install(t, directory);
  const result = await f.handlers.get(CHANNELS.pin)(f.event, true);
  assert.equal(result.pinned, true);
  assert.equal(f.window.onTop, true);
  assert.deepEqual(f.window.levels, ['floating']);
  assert.equal(f.menu.item.checked, true);
  assert.deepEqual(f.contents.sent.at(-1), [CHANNELS.changed, { pinned: true, fullscreen: false,
    maximized: false, focused: true, title: 'My Games' }]);
  assert.deepEqual(JSON.parse(await fs.readFile(path.join(directory, STATE_FILE), 'utf8')),
    { schema: 1, alwaysOnTop: true });
  // The menu checkbox path (item already toggled by Electron) reaches the same state.
  f.menu.item.checked = false;
  await f.chrome.setPinned(false);
  assert.equal(f.window.onTop, false);
  assert.equal(f.contents.sent.at(-1)[1].pinned, false);
  assert.deepEqual(JSON.parse(await fs.readFile(path.join(directory, STATE_FILE), 'utf8')),
    { schema: 1, alwaysOnTop: false });
  await assert.rejects(f.chrome.setPinned('yes'), TypeError);
});

test('state changes never reach a page the main process did not load', async (t) => {
  const f = install(t, await profile(t));
  f.contents.mainFrame.url = 'about:blank';
  await f.chrome.setPinned(true);
  assert.deepEqual(f.contents.sent, []);
  assert.equal(f.menu.item.checked, true);
});

test('a persistence failure keeps the runtime choice and is reported', async (t) => {
  const f = install(t, await profile(t), { store: { read: async () => false,
    write: async () => { throw new Error('C:\\private\\denied'); } } });
  const result = await f.handlers.get(CHANNELS.pin)(f.event, true);
  assert.equal(result.pinned, true);
  assert.deepEqual(f.errors, ['Workbench window state could not be saved']);
});

test('restore applies the saved choice without rewriting it', async (t) => {
  const directory = await profile(t);
  await createWindowStateStore(directory).write(true);
  const before = await fs.stat(path.join(directory, STATE_FILE));
  const f = install(t, directory);
  const snapshot = await f.chrome.restore();
  assert.equal(snapshot.pinned, true);
  assert.equal(f.window.onTop, true);
  assert.equal(f.menu.item.checked, true);
  assert.equal((await fs.stat(path.join(directory, STATE_FILE))).mtimeMs, before.mtimeMs);
});

test('missing, damaged, unknown or redirected state reads as not pinned', async (t) => {
  const directory = await profile(t);
  const store = createWindowStateStore(directory);
  const file = path.join(directory, STATE_FILE);
  assert.equal(await store.read(), false);
  for (const text of ['', 'not json', 'null', '[]', '{"schema":1,"alwaysOnTop":"true"}',
    '{"schema":2,"alwaysOnTop":true}', '{"schema":1,"alwaysOnTop":true,"x":1}',
    JSON.stringify({ schema: 1, alwaysOnTop: true, pad: 'x'.repeat(2000) })]) {
    await fs.writeFile(file, text);
    assert.equal(await store.read(), false, text.slice(0, 40));
  }
  await fs.writeFile(file, '{"schema":1,"alwaysOnTop":true}');
  assert.equal(await store.read(), true);
  await fs.rm(file);
  await fs.mkdir(file);
  assert.equal(await store.read(), false);
  await assert.rejects(store.write(true), /unsafe/i);
  await fs.rm(file, { recursive: true });
  const elsewhere = path.join(directory, 'elsewhere.json');
  await fs.writeFile(elsewhere, '{"schema":1,"alwaysOnTop":true}');
  let linked = true;
  try { await fs.symlink(elsewhere, file, 'file'); } catch { linked = false; }
  if (linked) {
    assert.equal(await store.read(), false);
    await assert.rejects(store.write(false), /unsafe/i);
    assert.equal(await fs.readFile(elsewhere, 'utf8'), '{"schema":1,"alwaysOnTop":true}');
  } else t.diagnostic('symlink creation unavailable; redirected-file case skipped');
  await assert.rejects(store.write('yes'), TypeError);
  assert.deepEqual((await fs.readdir(directory)).filter((name) => name.endsWith('.tmp')), []);
});

test('serialized writes keep the last requested value', async (t) => {
  const directory = await profile(t);
  const store = createWindowStateStore(directory);
  await Promise.all([store.write(true), store.write(false), store.write(true)]);
  assert.equal(await store.read(), true);
});

test('menu button pops up the application menu under the strip, scaled by zoom', async (t) => {
  const f = install(t, await profile(t));
  assert.equal(await f.handlers.get(CHANNELS.menu)(f.event), true);
  assert.deepEqual(f.menu.popups, [{ window: f.window, x: 0, y: BAR_HEIGHT }]);
  f.contents.zoom = 1.5;
  await f.handlers.get(CHANNELS.menu)(f.event);
  assert.equal(f.menu.popups.at(-1).y, 51);
  f.window.fullscreen = true;
  await f.handlers.get(CHANNELS.menu)(f.event);
  assert.equal(f.menu.popups.at(-1).y, 0);
});

test('tapping Alt alone opens the menu; Alt chords, AltGr, repeats and blur do not', async (t) => {
  const f = install(t, await profile(t));
  const key = (type, key, extra = {}) => f.contents.emit('before-input-event', { preventDefault() {} },
    { type, key, control: false, shift: false, meta: false, alt: key === 'Alt', isAutoRepeat: false, ...extra });
  key('keyDown', 'Alt');
  key('keyDown', 'Alt', { isAutoRepeat: true });
  key('keyUp', 'Alt');
  assert.equal(f.menu.popups.length, 1);
  key('keyDown', 'Alt');
  key('keyDown', 'F4', { alt: true });
  key('keyUp', 'Alt');
  key('keyDown', 'Alt', { control: true });
  key('keyUp', 'Alt');
  key('keyDown', 'Alt');
  f.window.emit('blur');
  key('keyUp', 'Alt');
  key('keyUp', 'Alt');
  key('keyDown', 'F10');
  assert.equal(f.menu.popups.length, 1);
});

test('fullscreen, maximize, focus and external pin changes are pushed to the page', async (t) => {
  const f = install(t, await profile(t));
  f.window.fullscreen = true;
  f.window.emit('enter-full-screen');
  assert.equal(f.contents.sent.at(-1)[1].fullscreen, true);
  f.window.fullscreen = false;
  f.window.emit('leave-full-screen');
  assert.equal(f.contents.sent.at(-1)[1].fullscreen, false);
  f.window.maximized = true;
  f.window.emit('maximize');
  assert.equal(f.contents.sent.at(-1)[1].maximized, true);
  f.window.focused = false;
  f.window.emit('blur');
  assert.equal(f.contents.sent.at(-1)[1].focused, false);
  f.window.focused = true;
  f.window.emit('focus');
  assert.equal(f.contents.sent.at(-1)[1].focused, true);
  f.window.onTop = true;
  f.window.emit('always-on-top-changed');
  assert.equal(f.contents.sent.at(-1)[1].pinned, true);
  assert.equal(f.menu.item.checked, true);
  f.window.title = 'Dashboard';
  f.chrome.publish();
  assert.equal(f.contents.sent.at(-1)[1].title, 'Dashboard');
});
