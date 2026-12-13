'use strict';

// Watches the Lua trainer folders shown
// on the open game page and reports, once per burst of saves, that a trainer's
// own files changed (its Lua, controls.json, locations.json, manifest or mod.json). The
// caller then describes the trainer again (tools/own_target.py, mod_store) and
// refreshes the page; a running trainer keeps running the version it started with
// until the owner restarts it. Trusted main process only: the renderer never
// names a folder. Read only: nothing is run or written here.
const fs = require('node:fs');
const path = require('node:path');

const MAX_WATCHED = 40;
// mod.json: an added trainer's title (a copy made here is titled there).
const WATCHED_FILE = /(?:\.lua|^controls\.json|^locations\.json|^manifest\.toml|^mod\.json)$/i;
const ID = /^[a-z0-9]+(?:-[a-z0-9]+)*$/;

// onChange({titleId, modId}) once per burst; onLost({titleId, modId}) when a
// folder can no longer be watched (removed or renamed).
function createModWatcher({ watch = fs.watch, onChange, onLost, debounceMs = 300 } = {}) {
  if (typeof watch !== 'function' || typeof onChange !== 'function' || (onLost !== undefined && typeof onLost !== 'function')
      || !Number.isInteger(debounceMs) || debounceMs < 10 || debounceMs > 10000) throw new TypeError('Invalid trainer watcher configuration');
  const watched = new Map();
  let closed = false;
  const key = (titleId, modId) => `${titleId}/${modId}`;
  function stop(entry) {
    clearTimeout(entry.timer);
    try { entry.watcher.close(); } catch { /* Already closed. */ }
  }
  function notify(handler, entry) {
    try { Promise.resolve(handler({ titleId: entry.titleId, modId: entry.modId })).catch(() => {}); } catch { /* Observer only. */ }
  }
  function watchMod({ titleId, modId, directory } = {}) {
    if (closed) throw new TypeError('The trainer watcher is closed');
    if (typeof titleId !== 'string' || titleId.length > 128 || !ID.test(titleId) || typeof modId !== 'string'
        || modId.length > 48 || !ID.test(modId) || typeof directory !== 'string' || !path.isAbsolute(directory))
      throw new TypeError('Invalid trainer to watch');
    const id = key(titleId, modId);
    if (watched.has(id)) return false;
    if (watched.size >= MAX_WATCHED) throw new RangeError('Too many trainers are watched');
    const entry = { titleId, modId, directory: path.resolve(directory), timer: null, watcher: null };
    entry.watcher = watch(entry.directory, { recursive: true, persistent: false }, (event, file) => {
      // Only the mod's own declaration files; editors' temporary files are ignored.
      const name = typeof file === 'string' ? path.basename(file) : '';
      if (!WATCHED_FILE.test(name) || name.startsWith('.') || name.startsWith('~')) return;
      clearTimeout(entry.timer);
      entry.timer = setTimeout(() => { if (watched.get(id) === entry) notify(onChange, entry); }, debounceMs);
      entry.timer.unref?.();
    });
    entry.watcher.on?.('error', () => {
      if (watched.get(id) !== entry) return;
      watched.delete(id);
      stop(entry);
      if (onLost) notify(onLost, entry);
    });
    watched.set(id, entry);
    return true;
  }
  function unwatch({ titleId, modId } = {}) {
    for (const [id, entry] of watched) {
      if ((titleId === undefined || entry.titleId === titleId) && (modId === undefined || entry.modId === modId)) {
        watched.delete(id);
        stop(entry);
      }
    }
  }
  function close() {
    closed = true;
    for (const entry of watched.values()) stop(entry);
    watched.clear();
  }
  return Object.freeze({ watchMod, unwatch, close, get size() { return watched.size; } });
}

module.exports = Object.freeze({ createModWatcher });
