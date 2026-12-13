'use strict';
// Mocked process runner only: no PowerShell runs and no game is observed.
const test = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');
const { readFullscreenState, parseNotificationState, STATES } = require('../desktop/fullscreen-state.cjs');

test('notification states parse strictly; anything else is unknown', () => {
  assert.equal(parseNotificationState('3'), 'd3d-exclusive');
  assert.equal(parseNotificationState('2\r\n'), 'busy');
  assert.equal(parseNotificationState('5'), 'normal');
  for (const value of ['', '0', '8', '33', '3 3', 'state=3', ' x', null, 3, '3'.padEnd(80, ' ')])
    assert.equal(parseNotificationState(value), null, JSON.stringify(value));
  assert.deepEqual(Object.keys(STATES), ['1', '2', '3', '4', '5', '6', '7']);
});

test('the probe runs fixed Windows PowerShell hidden, without PATH, and reports only the state', async () => {
  const calls = [];
  const state = await readFullscreenState({ platform: 'win32', run: async (file, args, options) => {
    calls.push({ file, args, options });
    return { stdout: '3' };
  } });
  assert.equal(state, 'd3d-exclusive');
  assert.equal(calls.length, 1);
  const [{ file, args, options }] = calls;
  assert.ok(path.isAbsolute(file) && /System32[\\/]WindowsPowerShell[\\/]v1\.0[\\/]powershell\.exe$/i.test(file));
  assert.deepEqual(args.slice(0, 4), ['-NoLogo', '-NoProfile', '-NonInteractive', '-Command']);
  assert.equal(args.length, 5);
  assert.match(args[4], /SHQueryUserNotificationState/);
  assert.doesNotMatch(args[4], /Process|OpenProcess|ReadProcessMemory|ExecutionPolicy/i);
  assert.equal(options.windowsHide, true);
  assert.equal(options.shell, false);
  assert.equal(options.env.PATH, '');
  assert.ok(options.timeout > 0 && options.timeout <= 10000);
  assert.ok(options.maxBuffer <= 64);
});

test('the probe is unknown off Windows, on failure, timeout or unexpected output', async () => {
  let ran = false;
  assert.equal(await readFullscreenState({ platform: 'linux', run: async () => { ran = true; return { stdout: '3' }; } }), null);
  assert.equal(ran, false);
  assert.equal(await readFullscreenState({ platform: 'win32', run: async () => { throw Object.assign(new Error('timeout'), { killed: true }); } }), null);
  assert.equal(await readFullscreenState({ platform: 'win32', run: async () => ({ stdout: 'Add-Type failed at C:\\Users\\x' }) }), null);
  assert.equal(await readFullscreenState({ platform: 'win32', run: async () => ({ stdout: '9' }) }), null);
});
