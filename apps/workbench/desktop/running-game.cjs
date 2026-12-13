'use strict';

// Read Steam's own "currently running app" registry value only. Never enumerate
// or inspect game processes, game contents, executables or Steam user profiles.
const fs = require('node:fs');
const path = require('node:path');
const { execFile } = require('node:child_process');
const { promisify } = require('node:util');
const policy = require('./policy.cjs');
const { catalogGuard } = require('./library-ipc.cjs');

const POLL_MS = 5000;
const MAX_OUTPUT = 64 * 1024;
const VALUE = /^\s*RunningAppID\s+REG_DWORD\s+0x([0-9a-f]{1,8})\s*$/i;
const CHANNELS = Object.freeze({
  get: 'tweakloom:running-game:get', observed: 'tweakloom:running-game:observed',
  changed: 'tweakloom:running-game:changed',
});

// Steam writes 0 when nothing runs. Anything unexpected also means "nothing".
function appId(value) {
  return typeof value === 'string' && /^[1-9][0-9]{0,9}$/.test(value) && Number(value) <= 0xffffffff
    ? value : null;
}

function parseRunningAppId(stdout) {
  if (typeof stdout !== 'string' || stdout.length > MAX_OUTPUT) return null;
  const matches = stdout.split(/\r?\n/).map((line) => VALUE.exec(line)).filter(Boolean);
  if (matches.length !== 1) return null;
  return appId(String(Number.parseInt(matches[0][1], 16)));
}

async function readRunningSteamApp({ platform = process.platform, run = promisify(execFile), executable } = {}) {
  if (platform !== 'win32') return null;
  const reg = executable ?? path.join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'reg.exe');
  try {
    const { stdout } = await run(reg, ['query', 'HKCU\\Software\\Valve\\Steam', '/v', 'RunningAppID'],
      { windowsHide: true, timeout: 1500, maxBuffer: MAX_OUTPUT, encoding: 'utf8' });
    return parseRunningAppId(stdout);
  } catch { return null; }
}

// QA-only stand-in used with isolated Steam roots: a tiny file holding the
// decimal app ID. A missing or malformed file reads as nothing running.
async function readRunningAppFile(filename) {
  if (typeof filename !== 'string' || !path.isAbsolute(filename)) return null;
  let handle;
  try {
    handle = await fs.promises.open(filename, fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW || 0));
    const info = await handle.stat();
    if (!info.isFile() || info.size > 32) return null;
    const buffer = Buffer.alloc(33);
    const { bytesRead } = await handle.read(buffer, 0, buffer.length, 0);
    return appId(buffer.toString('utf8', 0, bytesRead).trim());
  } catch { return null; }
  finally { await handle?.close().catch(() => {}); }
}

function installRunningGameIpc({ ipcMain, root, getWindow, getCurrentFile, read = readRunningSteamApp,
  intervalMs = POLL_MS, timers = { setInterval, clearInterval } }) {
  const { browser, catalogContents, allowed } = catalogGuard({ root, getWindow, getCurrentFile });
  let subscriber = null;
  let timer = null;
  let pending = null;
  let last; // undefined: the current subscriber has not been told anything yet
  const subscribed = () => !!subscriber && catalogContents()?.mainFrame === subscriber;
  const stop = () => {
    if (timer !== null) timers.clearInterval(timer);
    timer = null;
  };
  const unsubscribe = () => { subscriber = null; stop(); };
  const check = () => {
    if (pending) return pending;
    pending = Promise.resolve().then(() => read()).catch(() => null).then((value) => {
      const snapshot = Object.freeze({ app_id: appId(value), checked_utc: new Date().toISOString() });
      const changed = snapshot.app_id !== last;
      last = snapshot.app_id;
      // Push changes only, and only to the current catalog document's subscription.
      if (changed && subscribed()) catalogContents().send(CHANNELS.changed, snapshot);
      return snapshot;
    }).finally(() => { pending = null; });
    return pending;
  };
  const tick = () => {
    if (!subscribed()) unsubscribe();
    else void check();
  };
  const window = getWindow();
  window?.webContents.on('did-start-navigation', ({ isMainFrame, isSameDocument }) => {
    if (isMainFrame && !isSameDocument) unsubscribe();
  });
  window?.on('focus', () => { if (subscribed()) void check(); });
  ipcMain.on(CHANNELS.observed, (event, observed, ...args) => {
    if (args.length || typeof observed !== 'boolean' || !allowed(event)) return;
    if (!observed) { unsubscribe(); return; }
    subscriber = event.senderFrame;
    last = undefined;
    if (timer === null) {
      timer = timers.setInterval(tick, intervalMs);
      timer?.unref?.();
    }
    void check();
  });
  ipcMain.handle(CHANNELS.get, async (event, ...args) => {
    if (args.length) throw new Error('Running game check accepts no arguments');
    if (!allowed(event)) throw new Error('Running game check denied');
    try {
      if (await policy.viewFile(root, 'catalog') !== browser) throw new Error();
    } catch { throw new Error('Running game check denied'); }
    if (!allowed(event)) throw new Error('Running game check denied');
    const snapshot = await check();
    if (!allowed(event)) throw new Error('Running game check denied');
    return snapshot;
  });
  return Object.freeze({ check, hasSubscriber: subscribed, close: unsubscribe });
}

module.exports = Object.freeze({ installRunningGameIpc, readRunningSteamApp, readRunningAppFile,
  parseRunningAppId, POLL_MS });
