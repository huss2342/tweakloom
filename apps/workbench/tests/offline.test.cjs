'use strict';

// Tweakloom makes no network requests; downloads happen only through Sync (.sync).
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { lockNetwork, lockSession, isNetworkUrl, offlineFilter, NETWORK_SCHEMES } = require('../desktop/offline.cjs');

const desktop = path.join(__dirname, '..', 'desktop');
const read = (name) => fs.readFileSync(path.join(desktop, name), 'utf8');

function fakeSession() {
  const calls = { filters: [], handled: new Map(), spell: [], dictionary: [], proxy: [], listeners: new Map() };
  return {
    calls,
    webRequest: { onBeforeRequest: (filter, listener) => calls.filters.push({ filter, listener }) },
    protocol: { handle: (scheme, handler) => calls.handled.set(scheme, handler) },
    setSpellCheckerEnabled: (value) => calls.spell.push(value),
    setSpellCheckerDictionaryDownloadURL: (url) => calls.dictionary.push(url),
    setProxy: (config) => { calls.proxy.push(config); return Promise.resolve(); },
    on: (name, listener) => calls.listeners.set(name, listener),
  };
}

const decide = (listener, url) => {
  let decision;
  listener({ url }, (value) => { decision = value; });
  return decision;
};

test('network schemes are remote; local schemes and the app shell are not', () => {
  assert.deepEqual([...NETWORK_SCHEMES], ['http', 'https', 'ws', 'wss', 'ftp']);
  for (const url of ['http://example.invalid/a.png', 'HTTPS://example.invalid/', 'ws://127.0.0.1:1/',
    'wss://example.invalid/socket', 'ftp://example.invalid/file', 'not a url', '', undefined])
    assert.equal(isNetworkUrl(url), true, String(url));
  for (const url of ['file:///C:/Tweakloom/.workbench/mirror-catalog/browser.html',
    'tweakloom-shell://startup/missing.html', 'data:image/png;base64,AA==', 'blob:file:///id', 'devtools://devtools/x'])
    assert.equal(isNetworkUrl(url), false, url);
  assert.deepEqual(decide(offlineFilter, 'https://cdn.example.invalid/x.jpg'), { cancel: true });
  assert.deepEqual(decide(offlineFilter, 'file:///C:/x.jpg'), { cancel: false });
});

test('a locked session refuses network schemes twice over, downloads nothing and is locked once', async () => {
  const target = fakeSession();
  assert.equal(lockSession(target), target);
  assert.equal(lockSession(target), target);
  const { filters, handled, spell, dictionary, proxy, listeners } = target.calls;
  assert.equal(filters.length, 1, 'locked once');
  assert.deepEqual(filters[0].filter, { urls: ['<all_urls>'] });
  assert.deepEqual(decide(filters[0].listener, 'http://example.invalid/'), { cancel: true });
  assert.deepEqual(decide(filters[0].listener, 'file:///C:/page.html'), { cancel: false });
  assert.deepEqual([...handled.keys()].sort(), ['http', 'https']);
  for (const handler of handled.values()) assert.equal(handler().type, 'error');
  assert.deepEqual(spell, [false]);
  assert.equal(dictionary.length, 1);
  assert.equal(isNetworkUrl(dictionary[0]), false, 'dictionaries can never download');
  assert.deepEqual(proxy, [{ mode: 'direct' }]);
  let prevented = false;
  listeners.get('will-download')({ preventDefault: () => { prevented = true; } });
  assert.equal(prevented, true);
});

test('the default session and every later session are locked', () => {
  const defaultSession = fakeSession();
  const events = new Map();
  const app = { on: (name, listener) => events.set(name, listener) };
  lockNetwork({ app, session: { defaultSession } });
  assert.equal(defaultSession.calls.filters.length, 1);
  const later = fakeSession();
  events.get('session-created')(later);
  assert.equal(later.calls.filters.length, 1);
  assert.deepEqual(decide(later.calls.filters[0].listener, 'wss://example.invalid/'), { cancel: true });
});

test('main locks the network as soon as the app is ready, before any window or partition', () => {
  for (const [file, partition] of [['main.cjs', 'tweakloom-workbench'], ['linux-main.cjs', 'tweakloom-linux']]) {
    const source = read(file);
    const ready = source.indexOf('await app.whenReady();');
    const locked = source.indexOf('lockNetwork({ app, session });');
    assert.ok(ready > 0 && locked > ready, `${file}: locked after ready`);
    for (const later of [`session.fromPartition('${partition}'`, 'new BrowserWindow(']) {
      const index = source.indexOf(later);
      assert.ok(index > locked, `${file}: ${later} comes after the lock`);
    }
  }
});

test('session filters with their own rules stay stricter than the offline filter', () => {
  // A later onBeforeRequest replaces the session's earlier one, so each must
  // itself refuse every network scheme. These are the only ones in the app.
  const filters = [];
  for (const name of fs.readdirSync(desktop).filter((file) => file.endsWith('.cjs'))) {
    for (const match of read(name).matchAll(/webRequest\.onBeforeRequest\([^)]*\),?\s*\(?([^]*?)\n\s*\}\);/g))
      filters.push([name, match[0].replace(/\s+/g, ' ')]);
  }
  const known = new Map([
    ['main.cjs', "callback({ cancel: !details.url.startsWith('file:') && !shellAsset(details.url) });"],
    ['linux-main.cjs', 'callback({ cancel: !ASSETS.has(details.url) });'],
    ['controls-overlay.cjs', 'callback({ cancel: !overlayAsset(details.url) });'],
  ]);
  for (const [name, text] of filters) {
    if (name === 'offline.cjs') continue;
    assert.ok(known.has(name) && text.includes(known.get(name)), `${name}: review this request filter for network schemes`);
  }
  assert.equal(filters.filter(([name]) => known.has(name)).length, known.size);
});

test('no crash upload, auto-update or Electron net requests in the app', () => {
  for (const name of fs.readdirSync(desktop).filter((file) => file.endsWith('.cjs'))) {
    const source = read(name);
    assert.doesNotMatch(source, /crashReporter|autoUpdater|\bnet\.(?:request|fetch)\b|electron'\)\.net\b/, name);
  }
});
