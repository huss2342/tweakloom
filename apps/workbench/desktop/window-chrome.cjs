'use strict';

const fs = require('node:fs/promises');
const path = require('node:path');
const { constants } = require('node:fs');
const { randomUUID } = require('node:crypto');

// Main-window title bar. On Windows the native caption is hidden and Windows
// draws minimize/maximize/close over the top-right (titleBarOverlay); the
// sandboxed preload builds the rest of the strip from its isolated world and
// this module styles it with insertCSS, which page CSP does not govern. Pages
// receive no API: only the preload talks to these guarded channels.
const CHANNELS = Object.freeze({
  state: 'tweakloom:window:state',
  pin: 'tweakloom:window:pin',
  menu: 'tweakloom:window:menu',
  changed: 'tweakloom:window:changed',
});
const BAR_HEIGHT = 34;
const PIN_MENU_ID = 'view-always-on-top';
const PIN_LEVEL = 'floating';
const STATE_FILE = 'window-chrome.json';
const MAX_STATE_BYTES = 1024;
const MAX_TITLE = 160;
const TITLE_SUFFIX = ' — Tweakloom Workbench';
// Same "night loom" tokens as src/trainerctl/ui/dashboard.css: sunken slate
// strip, secondary ink for the native symbols. The strip CSS reads the page's
// --tl-* tokens (user theme); appearance.cjs repaints the native buttons.
const OVERLAY = Object.freeze({ color: '#0a0f0e', symbolColor: '#aebdb8', height: BAR_HEIGHT });

// Width the native caption buttons leave for the strip. The env() values come
// from Window Controls Overlay; 138px (3 x 46) is the Windows fallback.
const STRIP_RIGHT = 'max(0px, calc(100% - env(titlebar-area-x, 0px) - env(titlebar-area-width, calc(100% - 138px))))';

// Pages reserve the strip with --tl-titlebar-h (default 0px in their own CSS);
// html padding moves normal flow below it. Everything is gated on the
// attribute the preload sets only after it has built the strip.
const CSS = `
html[data-tl-titlebar]{--tl-titlebar-h:${BAR_HEIGHT}px;padding-top:var(--tl-titlebar-h)!important}
html[data-tl-titlebar="fullscreen"]{--tl-titlebar-h:0px}
html[data-tl-titlebar] dialog:modal{top:var(--tl-titlebar-h)}
#tl-titlebar{position:fixed!important;top:0!important;right:0!important;bottom:auto!important;left:0!important;
z-index:2147483647!important;display:flex!important;align-items:stretch;box-sizing:border-box;height:${BAR_HEIGHT}px;
margin:0;padding:0 ${STRIP_RIGHT} 0 0;background:var(--tl-bg-sunken,#0a0f0e);color:var(--tl-ink,#e6efec);
font:400 12px/1 "Segoe UI Variable Text","Segoe UI",system-ui,sans-serif;letter-spacing:0;text-align:left;
text-transform:none;white-space:nowrap;user-select:none;-webkit-user-select:none;
-webkit-app-region:drag;app-region:drag;box-shadow:0 1px 0 var(--tl-surface-2,#1b2524);visibility:visible;opacity:1}
html:not([data-tl-titlebar]) #tl-titlebar,html[data-tl-titlebar="fullscreen"] #tl-titlebar{display:none!important}
html:has(dialog:modal) #tl-titlebar{-webkit-app-region:no-drag;app-region:no-drag}
#tl-titlebar *{box-sizing:border-box}
#tl-titlebar button{all:unset;display:flex;flex:0 0 46px;align-items:center;justify-content:center;width:46px;
height:${BAR_HEIGHT}px;margin:0;padding:0;border:0;border-radius:0;background:transparent;color:var(--tl-ink-2,#aebdb8);cursor:default;
-webkit-app-region:no-drag;app-region:no-drag;transition:background-color 120ms cubic-bezier(.2,.7,.2,1),color 120ms cubic-bezier(.2,.7,.2,1)}
#tl-titlebar button:hover{background:color-mix(in srgb,var(--tl-ink,#e6efec) 8%,transparent);color:var(--tl-ink,#e6efec)}
#tl-titlebar button:active{background:color-mix(in srgb,var(--tl-ink,#e6efec) 13%,transparent)}
#tl-titlebar button:focus-visible{outline:2px solid var(--tl-focus,#c9f5e6);outline-offset:-2px}
#tl-titlebar svg{display:block;flex:0 0 auto;width:16px;height:16px;margin:0;overflow:visible;vertical-align:middle}
#tl-titlebar path{fill:none;stroke:currentColor;stroke-width:1.25;stroke-linecap:round;stroke-linejoin:round}
#tl-titlebar-mark{display:flex;flex:0 0 auto;align-items:center;padding:0 8px 0 4px;color:var(--tl-warp,#8bdbc0)}
#tl-titlebar-mark svg{width:12px;height:14px}
#tl-titlebar-mark path{fill:currentColor;stroke:none}
#tl-titlebar-title{display:block;flex:1 1 auto;align-self:center;min-width:0;padding:0 12px 0 0;overflow:hidden;
text-overflow:ellipsis;color:var(--tl-ink,#e6efec);font:inherit;line-height:${BAR_HEIGHT}px}
#tl-titlebar[data-focused="false"] #tl-titlebar-title,#tl-titlebar[data-focused="false"] #tl-titlebar-mark{color:var(--tl-ink-3,#8b9c97)}
#tl-titlebar-pin svg{transform:rotate(45deg);transition:transform 120ms cubic-bezier(.2,.7,.2,1)}
#tl-titlebar #tl-titlebar-pin[aria-pressed="true"]{background:var(--tl-warp-soft,#19302a);color:var(--tl-warp,#8bdbc0)}
#tl-titlebar #tl-titlebar-pin[aria-pressed="true"]:hover{background:var(--tl-surface-3,#22302e);color:var(--tl-warp-hover,#b1ecd8)}
#tl-titlebar-pin[aria-pressed="true"] svg{transform:none}
#tl-titlebar-pin[aria-pressed="true"] .tl-pin-body{fill:currentColor}
@media (prefers-reduced-motion:reduce){#tl-titlebar *{transition:none!important}}
@media (forced-colors:active){
#tl-titlebar{border-bottom:1px solid CanvasText}
#tl-titlebar #tl-titlebar-pin[aria-pressed="true"]{outline:2px solid Highlight;outline-offset:-4px}
}
`;

function windowOptions(platform = process.platform) {
  return platform === 'win32' ? { titleBarStyle: 'hidden', titleBarOverlay: { ...OVERLAY } } : {};
}

/** Native titles stay the source of truth; the strip drops the app suffix. */
function displayTitle(value) {
  if (typeof value !== 'string') return '';
  let title = value.replace(/[\x00-\x1f\x7f]/g, ' ').trim();
  if (title.endsWith(TITLE_SUFFIX)) title = title.slice(0, -TITLE_SUFFIX.length).trim();
  return [...title].slice(0, MAX_TITLE).join('');
}

async function ensureDirectory(directory) {
  const info = await fs.lstat(directory);
  if (!info.isDirectory() || info.isSymbolicLink() || path.relative(directory, await fs.realpath(directory)) !== '')
    throw new Error('Window state directory is unsafe');
}

async function regularFile(filename) {
  try {
    const info = await fs.lstat(filename);
    if (!info.isFile() || info.isSymbolicLink() || info.nlink !== 1) return 'unsafe';
    return info;
  } catch (error) {
    if (error.code === 'ENOENT') return null;
    throw error;
  }
}

/**
 * One small file in the Workbench profile (beside Chromium's own state), not
 * the shared library preferences: an older Workbench ignores it, and a
 * damaged, redirected or unknown file reads as "not pinned".
 */
function createWindowStateStore(directory) {
  const absolute = path.resolve(directory);
  const filename = path.join(absolute, STATE_FILE);
  let queue = Promise.resolve();
  const serialize = (operation) => {
    const next = queue.then(operation);
    queue = next.catch(() => {});
    return next;
  };
  const read = async () => {
    try {
      await ensureDirectory(absolute);
      const info = await regularFile(filename);
      if (!info || info === 'unsafe' || info.size === 0 || info.size > MAX_STATE_BYTES) return false;
      const handle = await fs.open(filename, constants.O_RDONLY | (constants.O_NOFOLLOW || 0));
      let bytes;
      try { bytes = await handle.readFile(); } finally { await handle.close(); }
      if (bytes.length === 0 || bytes.length > MAX_STATE_BYTES) return false;
      const value = JSON.parse(bytes.toString('utf8'));
      if (!value || typeof value !== 'object' || Array.isArray(value) ||
          Object.getPrototypeOf(value) !== Object.prototype ||
          Object.keys(value).sort().join(',') !== 'alwaysOnTop,schema' ||
          value.schema !== 1 || typeof value.alwaysOnTop !== 'boolean') return false;
      return value.alwaysOnTop;
    } catch {
      return false;
    }
  };
  const write = async (alwaysOnTop) => {
    if (typeof alwaysOnTop !== 'boolean') throw new TypeError('Always-on-top value must be boolean');
    await ensureDirectory(absolute);
    if (await regularFile(filename) === 'unsafe') throw new Error('Window state file is unsafe');
    const temporary = path.join(absolute, `.window-chrome-${randomUUID()}.tmp`);
    let handle;
    try {
      handle = await fs.open(temporary, 'wx', 0o600);
      await handle.writeFile(`${JSON.stringify({ schema: 1, alwaysOnTop })}\n`, 'utf8');
      await handle.sync();
      await handle.close();
      handle = null;
      await ensureDirectory(absolute);
      if (await regularFile(filename) === 'unsafe') throw new Error('Window state file changed unsafely');
      await fs.rename(temporary, filename);
    } finally {
      await handle?.close().catch(() => {});
      await fs.unlink(temporary).catch(() => {});
    }
  };
  return Object.freeze({
    file: filename,
    read: () => serialize(read),
    write: (value) => serialize(() => write(value)),
  });
}

function createWindowChrome({ window, ipcMain, getMenu, store, isAllowedPage, enabled = true,
  onError = (message) => console.error(message) }) {
  const contents = window.webContents;
  let altArmed = false;
  const alive = () => !window.isDestroyed() && !contents.isDestroyed();
  const pageAllowed = (url) => {
    try { return typeof url === 'string' && isAllowedPage(url) === true; } catch { return false; }
  };
  // Only the main window's main frame, on the page the main process loaded.
  const allowed = (event) => alive() && !!event && event.sender === contents &&
    !!event.senderFrame && event.senderFrame === contents.mainFrame && pageAllowed(event.senderFrame.url);
  const pinned = () => alive() && window.isAlwaysOnTop() === true;
  const snapshot = () => {
    const live = alive();
    return Object.freeze({
      pinned: pinned(),
      fullscreen: live && window.isFullScreen() === true,
      maximized: live && window.isMaximized() === true,
      focused: live && window.isFocused() === true,
      title: displayTitle(live ? window.getTitle() : ''),
    });
  };
  const syncMenu = () => {
    const item = getMenu()?.getMenuItemById(PIN_MENU_ID);
    if (item) item.checked = pinned();
  };
  const publish = () => {
    syncMenu();
    if (!enabled || !alive() || !pageAllowed(contents.getURL())) return;
    contents.send(CHANNELS.changed, snapshot());
  };
  const setPinned = async (value, { persist = true } = {}) => {
    if (typeof value !== 'boolean') throw new TypeError('Always-on-top value must be boolean');
    if (!alive()) return snapshot();
    window.setAlwaysOnTop(value, PIN_LEVEL);
    publish();
    if (persist) {
      try { await store.write(value); } catch { onError('Workbench window state could not be saved'); }
    }
    return snapshot();
  };
  const popupMenu = () => {
    const menu = getMenu();
    if (!menu || !alive()) return false;
    const zoom = contents.getZoomFactor?.();
    const scale = Number.isFinite(zoom) && zoom > 0 ? zoom : 1;
    // Anchored under the menu button, the strip's first control.
    menu.popup({ window, x: 0, y: window.isFullScreen() ? 0 : Math.round(BAR_HEIGHT * scale) });
    return true;
  };

  ipcMain.handle(CHANNELS.state, async (event, ...args) => {
    if (args.length) throw new Error('Window state request takes no arguments');
    if (!allowed(event)) throw new Error('Window state request denied');
    if (!enabled) return null;
    // Style first: the preload builds the strip only after this resolves.
    await contents.insertCSS(CSS);
    if (!allowed(event)) throw new Error('Window state request denied');
    return snapshot();
  });
  ipcMain.handle(CHANNELS.pin, async (event, value, ...args) => {
    if (args.length || typeof value !== 'boolean') throw new Error('Window pin request is invalid');
    if (!enabled || !allowed(event)) throw new Error('Window pin request denied');
    return setPinned(value);
  });
  ipcMain.handle(CHANNELS.menu, async (event, ...args) => {
    if (args.length) throw new Error('Window menu request takes no arguments');
    if (!enabled || !allowed(event)) throw new Error('Window menu request denied');
    return popupMenu();
  });

  for (const name of ['always-on-top-changed', 'enter-full-screen', 'leave-full-screen',
    'maximize', 'unmaximize', 'focus'])
    window.on(name, publish);
  window.on('blur', () => {
    altArmed = false;
    publish();
  });
  // A hidden caption also hides the native menu bar. Accelerators still work;
  // tapping Alt alone opens the same menu, as it focused the menu bar before.
  if (enabled) contents.on('before-input-event', (_event, input) => {
    if (!input || typeof input !== 'object') return;
    if (input.type === 'keyDown') {
      if (input.key !== 'Alt') altArmed = false;
      else if (!input.isAutoRepeat) altArmed = !input.control && !input.shift && !input.meta;
    } else if (input.type === 'keyUp' && input.key === 'Alt') {
      const armed = altArmed;
      altArmed = false;
      if (armed) popupMenu();
    }
  });

  return Object.freeze({
    enabled,
    publish,
    setPinned,
    popupMenu,
    snapshot,
    /** Apply the saved choice once at startup without rewriting it. */
    restore: async () => {
      let saved = false;
      try { saved = await store.read(); } catch { saved = false; }
      return setPinned(saved === true, { persist: false });
    },
  });
}

module.exports = Object.freeze({ createWindowChrome, createWindowStateStore, windowOptions, displayTitle,
  CHANNELS, CSS, BAR_HEIGHT, PIN_MENU_ID, STATE_FILE, OVERLAY });
