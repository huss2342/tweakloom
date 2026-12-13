'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { createOverlayShortcut } = require('../desktop/controls-shortcut.cjs');

test('global overlay shortcut defaults to configured accelerator and unregisters at quit', () => {
  const calls = [];
  let callback;
  const shortcut = createOverlayShortcut({ globalShortcut: {
    register: (key, handler) => { calls.push(['register', key]); callback = handler; return true; },
    unregister: (key) => calls.push(['unregister', key]),
  }, showOverlay: () => calls.push(['show']) });
  assert.equal(shortcut.configure({ overlay: { shortcut: 'Control+Shift+O' } }), true);
  callback();
  shortcut.cleanup();
  assert.deepEqual(calls, [
    ['register', 'Control+Shift+O'], ['show'], ['unregister', 'Control+Shift+O'],
  ]);
  assert.equal(shortcut.getRegistered(), null);
});

test('shortcut conflict and disabled state leave manual overlay path available', () => {
  const calls = [];
  const unavailable = createOverlayShortcut({ globalShortcut: {
    register: (key) => { calls.push(['register', key]); return false; },
    unregister: (key) => calls.push(['unregister', key]),
  }, showOverlay: () => calls.push(['manual-show']) });
  assert.equal(unavailable.configure({ overlay: { shortcut: 'Control+Shift+O' } }), false);
  assert.equal(unavailable.getRegistered(), null);
  calls.push(['manual-show']);
  assert.deepEqual(calls, [['register', 'Control+Shift+O'], ['manual-show']]);
  const disabled = createOverlayShortcut({ globalShortcut: {
    register: () => { throw new Error('must not register'); }, unregister: () => {},
  }, disabled: true, showOverlay: () => {} });
  assert.equal(disabled.configure({ overlay: { shortcut: 'Control+Shift+O' } }), false);
});
