'use strict';

// Tweakloom makes no network requests: downloads happen only through Sync
// (the separate .sync folder). Every Electron session, including the default
// one and any partition created later, refuses network schemes before a socket
// opens. Spell checking never downloads dictionaries, and proxy discovery is
// off. Sessions with a stricter filter of their own (the library viewer and the
// controls overlay) replace this filter, never loosen it; tests pin both.
// Loopback IPC with trainer helpers runs in the main process, not in a session.

const NETWORK_SCHEMES = Object.freeze(['http', 'https', 'ws', 'wss', 'ftp']);
const NETWORK_PROTOCOLS = new Set(NETWORK_SCHEMES.map((scheme) => scheme + ':'));
// A dictionary URL that can never reach a host.
const NO_DICTIONARIES = 'file:///tweakloom-offline/';

/** Whether a request URL would leave this PC; unparseable URLs count as remote. */
function isNetworkUrl(url) {
  try { return NETWORK_PROTOCOLS.has(new URL(String(url)).protocol); } catch { return true; }
}

function offlineFilter(details, callback) {
  callback({ cancel: isNetworkUrl(details && details.url) });
}

const locked = new WeakSet();

/** Lock one session; returns it. Safe to call more than once. */
function lockSession(target) {
  if (!target || locked.has(target)) return target;
  locked.add(target);
  target.webRequest.onBeforeRequest({ urls: ['<all_urls>'] }, offlineFilter);
  // Second, independent layer: a later laxer webRequest filter still cannot fetch.
  for (const scheme of ['http', 'https']) {
    try { target.protocol.handle(scheme, () => Response.error()); } catch { /* scheme already handled */ }
  }
  try { target.setSpellCheckerEnabled(false); } catch { /* unsupported platform */ }
  try { target.setSpellCheckerDictionaryDownloadURL(NO_DICTIONARIES); } catch { /* unsupported platform */ }
  try { Promise.resolve(target.setProxy({ mode: 'direct' })).catch(() => {}); } catch { /* best effort */ }
  target.on?.('will-download', (event) => event.preventDefault());
  return target;
}

/** After app ready: lock the default session and every session created later. */
function lockNetwork({ app, session }) {
  app.on('session-created', lockSession);
  lockSession(session.defaultSession);
}

module.exports = Object.freeze({ lockNetwork, lockSession, isNetworkUrl, offlineFilter, NETWORK_SCHEMES });
