'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const path = require('node:path');
const { pathToFileURL } = require('node:url');
const { fixtureTempDirectory } = require('./fixture-temp.cjs');
const { installRunningGameIpc, readRunningSteamApp, readRunningAppFile, parseRunningAppId, POLL_MS } =
  require('../desktop/running-game.cjs');

const REG_OUTPUT = (value) => `\r\nHKEY_CURRENT_USER\\Software\\Valve\\Steam\r\n    RunningAppID    REG_DWORD    ${value}\r\n\r\n`;
const flush = () => new Promise((resolve) => setImmediate(resolve));

async function fixture(t, initial = null) {
  const root = await fs.mkdtemp(path.join(fixtureTempDirectory(), 'tweakloom-running-'));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  const file = path.join(root, 'mirror-catalog/browser.html');
  await fs.mkdir(path.dirname(file), { recursive: true });
  await fs.writeFile(file, '<!doctype html><html></html>');
  const handlers = new Map();
  const events = new Map();
  const contentsEvents = new Map();
  const windowEvents = new Map();
  const sent = [];
  const timers = [];
  const cleared = [];
  const frame = { url: pathToFileURL(file).href + '#my-games' };
  const contents = { mainFrame: frame, isDestroyed: () => false, getURL: () => frame.url,
    on: (id, handler) => contentsEvents.set(id, handler), send: (...args) => sent.push(args) };
  const window = { webContents: contents, isDestroyed: () => false, on: (id, handler) => windowEvents.set(id, handler) };
  const state = { value: initial, reads: 0, currentFile: file };
  const service = installRunningGameIpc({
    ipcMain: { handle: (id, handler) => handlers.set(id, handler), on: (id, handler) => events.set(id, handler) },
    root, getWindow: () => window, getCurrentFile: () => state.currentFile,
    read: async () => { state.reads++; if (state.value instanceof Error) throw state.value; return state.value; },
    timers: {
      setInterval: (callback, ms) => { const timer = { callback, ms }; timers.push(timer); return timer; },
      clearInterval: (timer) => cleared.push(timer),
    },
  });
  return { root, file, frame, sent, timers, cleared, handlers, state, service, contentsEvents, windowEvents,
    observe: events.get('tweakloom:running-game:observed'), get: handlers.get('tweakloom:running-game:get'),
    event: { sender: contents, senderFrame: frame } };
}

test('Steam RunningAppID output parses one DWORD; zero and anything unexpected mean nothing runs', () => {
  assert.equal(parseRunningAppId(REG_OUTPUT('0x1468b0')), '1337520');
  assert.equal(parseRunningAppId(REG_OUTPUT('0x0')), null);
  assert.equal(parseRunningAppId(REG_OUTPUT('0xffffffff')), '4294967295');
  assert.equal(parseRunningAppId(REG_OUTPUT('0x1ffffffff')), null);
  assert.equal(parseRunningAppId(REG_OUTPUT('1337520')), null);
  assert.equal(parseRunningAppId('    RunningAppID    REG_SZ    1337520\r\n'), null);
  assert.equal(parseRunningAppId(REG_OUTPUT('0x7') + REG_OUTPUT('0x8')), null);
  assert.equal(parseRunningAppId('ERROR: The system was unable to find the specified registry key or value.'), null);
  assert.equal(parseRunningAppId(`${REG_OUTPUT('0x7')}${' '.repeat(64 * 1024)}`), null);
  for (const value of [undefined, null, 7, {}]) assert.equal(parseRunningAppId(value), null);
});

test('registry reader queries one fixed value hidden and bounded, and fails closed', async () => {
  const calls = [];
  const run = async (...args) => { calls.push(args); return { stdout: REG_OUTPUT('0x1468b0') }; };
  assert.equal(await readRunningSteamApp({ platform: 'win32', run, executable: 'C:\\fixture\\reg.exe' }), '1337520');
  assert.equal(calls.length, 1);
  const [executable, args, options] = calls[0];
  assert.equal(executable, 'C:\\fixture\\reg.exe');
  assert.deepEqual(args, ['query', 'HKCU\\Software\\Valve\\Steam', '/v', 'RunningAppID']);
  assert.equal(options.windowsHide, true);
  assert.ok(options.timeout > 0 && options.timeout <= 2000);
  assert.ok(options.maxBuffer <= 64 * 1024);
  assert.equal(await readRunningSteamApp({ platform: 'win32', run: async () => ({ stdout: REG_OUTPUT('0x0') }) }), null);
  assert.equal(await readRunningSteamApp({ platform: 'win32', run: async () => { throw new Error('reg failed'); } }), null);
  assert.equal(await readRunningSteamApp({ platform: 'win32', run: async () => ({ stdout: Buffer.from('x') }) }), null);
  let called = false;
  assert.equal(await readRunningSteamApp({ platform: 'linux', run: async () => { called = true; return {}; } }), null);
  assert.equal(called, false);
});

test('QA file reader accepts one small decimal app ID and treats everything else as nothing running', async (t) => {
  const root = await fs.mkdtemp(path.join(fixtureTempDirectory(), 'tweakloom-running-file-'));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  const file = path.join(root, 'running.txt');
  await fs.writeFile(file, '42\n');
  assert.equal(await readRunningAppFile(file), '42');
  for (const value of ['0', '', 'abc', '-1', '4294967296', '0x10', '1'.repeat(40)]) {
    await fs.writeFile(file, value);
    assert.equal(await readRunningAppFile(file), null, value);
  }
  assert.equal(await readRunningAppFile(path.join(root, 'missing.txt')), null);
  assert.equal(await readRunningAppFile(root), null);
  assert.equal(await readRunningAppFile('running.txt'), null);
  assert.equal(await readRunningAppFile(undefined), null);
});

test('only the current validated catalog main frame may check the running game', async (t) => {
  const f = await fixture(t, '1337520');
  const snapshot = await f.get(f.event);
  assert.equal(snapshot.app_id, '1337520');
  assert.equal(typeof snapshot.checked_utc, 'string');
  assert.deepEqual(Object.keys(snapshot).sort(), ['app_id', 'checked_utc']);
  for (const event of [
    { ...f.event, sender: {} },
    { ...f.event, senderFrame: { url: f.event.senderFrame.url } },
    { ...f.event, senderFrame: null },
  ]) await assert.rejects(f.get(event), /denied/i);
  await assert.rejects(f.get(f.event, 'HKLM\\Software'), /arguments/i);
  f.frame.url = 'https://example.invalid/';
  await assert.rejects(f.get(f.event), /denied/i);
  f.frame.url = pathToFileURL(f.file).href;
  await fs.writeFile(f.file, 'MZ not HTML');
  await assert.rejects(f.get(f.event), /denied/i);
  assert.equal(f.state.reads, 1);
  assert.deepEqual(f.sent, [], 'an unsubscribed page receives no pushes');
});

test('subscription polls every five seconds and pushes changes only', async (t) => {
  const f = await fixture(t, null);
  f.observe({ ...f.event, senderFrame: { url: f.frame.url } }, true);
  f.observe(f.event, true, 'extra');
  f.observe(f.event, 'yes');
  assert.equal(f.timers.length, 0);
  assert.equal(f.service.hasSubscriber(), false);
  f.observe(f.event, true);
  assert.equal(f.service.hasSubscriber(), true);
  assert.equal(f.timers.length, 1);
  assert.equal(f.timers[0].ms, POLL_MS);
  assert.equal(POLL_MS, 5000);
  await flush();
  assert.deepEqual(f.sent.map(([channel, value]) => [channel, value.app_id]),
    [['tweakloom:running-game:changed', null]], 'a new subscriber is told the current state once');
  f.timers[0].callback();
  await flush();
  assert.equal(f.sent.length, 1, 'unchanged value is not pushed');
  f.state.value = '1337520';
  f.timers[0].callback();
  await flush();
  assert.equal(f.sent.length, 2);
  assert.equal(f.sent[1][1].app_id, '1337520');
  f.state.value = new Error('reg.exe failed');
  f.timers[0].callback();
  await flush();
  assert.equal(f.sent[2][1].app_id, null, 'a failed read means nothing is running');
  f.state.value = 'not-an-app-id';
  f.timers[0].callback();
  await flush();
  assert.equal(f.sent.length, 3);
  f.observe(f.event, false);
  assert.deepEqual(f.cleared, [f.timers[0]]);
  assert.equal(f.service.hasSubscriber(), false);
});

test('focus checks immediately while subscribed; navigation and other pages stop polling', async (t) => {
  const f = await fixture(t, '7');
  const focus = f.windowEvents.get('focus');
  focus();
  await flush();
  assert.equal(f.state.reads, 0, 'focus without a subscriber reads nothing');
  f.observe(f.event, true);
  await flush();
  const reads = f.state.reads;
  f.state.value = '8';
  focus();
  await flush();
  assert.equal(f.state.reads, reads + 1);
  assert.equal(f.sent.at(-1)[1].app_id, '8');
  const navigating = f.contentsEvents.get('did-start-navigation');
  navigating({ isMainFrame: true, isSameDocument: true });
  assert.equal(f.service.hasSubscriber(), true);
  navigating({ isMainFrame: true, isSameDocument: false });
  assert.equal(f.service.hasSubscriber(), false);
  assert.equal(f.cleared.length, 1);

  f.observe(f.event, true);
  assert.equal(f.timers.length, 2);
  f.state.currentFile = path.join(f.root, 'dashboard.html');
  const pushed = f.sent.length;
  f.state.value = '9';
  f.timers[1].callback();
  await flush();
  assert.equal(f.sent.length, pushed, 'a page that is no longer the catalog receives nothing');
  assert.equal(f.cleared.length, 2);
});

test('concurrent checks share one registry read', async (t) => {
  const f = await fixture(t, '5');
  let release;
  f.state.value = new Promise((resolve) => { release = resolve; });
  const first = f.service.check();
  const second = f.service.check();
  await flush();
  release('5');
  assert.equal(await first, await second);
  assert.equal(f.state.reads, 1);
});
