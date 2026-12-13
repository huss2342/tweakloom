'use strict';

const fs = require('node:fs/promises');
const path = require('node:path');
const { fileURLToPath } = require('node:url');
const { schemeShortcuts, displayShortcut } = require('./key-scheme.cjs');

const SHELL = path.join(__dirname, '..', 'shell');
const PAGE = path.join(SHELL, 'overlay.html');
// Hardened packages disable Electron's extra file:// privileges, so Chromium's
// own file loader cannot read pages inside app.asar. The overlay session serves
// exactly these reviewed shell files from the main process, whose fs is
// asar-aware; every other request in that session is refused.
const ASSETS = Object.freeze([
  [PAGE, 'text/html; charset=utf-8'],
  [path.join(SHELL, 'theme.css'), 'text/css; charset=utf-8'],
  [path.join(SHELL, 'overlay.css'), 'text/css; charset=utf-8'],
  [path.join(SHELL, 'overlay.js'), 'text/javascript; charset=utf-8'],
].map(([file, type]) => Object.freeze({ file, type })));
const configuredSessions = new WeakSet();

const samePath = (left, right) => process.platform === 'win32'
  ? left.toLowerCase() === right.toLowerCase() : left === right;

// Compare decoded paths rather than URL spellings, which differ between
// Node and Chromium for some characters. Queries, fragments, encoded
// separators and other schemes never match.
function overlayAsset(url) {
  if (typeof url !== 'string' || url.length > 8192) return null;
  let file;
  try {
    const parsed = new URL(url);
    if (parsed.protocol !== 'file:' || parsed.search || parsed.hash || /[?#]/.test(url)) return null;
    file = path.resolve(fileURLToPath(parsed));
  } catch {
    return null;
  }
  return ASSETS.find((asset) => samePath(asset.file, file)) ?? null;
}

// Fixed, path-free failure codes; the library page maps them to guidance.
function overlayFailure(code) {
  return Object.assign(new Error(`[TweakloomOverlay:${code}]`), { code });
}

async function serveAsset(request) {
  const asset = request?.method === 'GET' ? overlayAsset(request.url) : null;
  if (!asset) return Response.error();
  try {
    return new Response(await fs.readFile(asset.file), { status: 200, headers: {
      'content-type': asset.type, 'cache-control': 'no-store', 'x-content-type-options': 'nosniff' } });
  } catch {
    return Response.error();
  }
}

function configureSession(overlaySession) {
  if (configuredSessions.has(overlaySession)) return overlaySession;
  overlaySession.setPermissionRequestHandler((_contents, _permission, callback) => callback(false));
  overlaySession.setPermissionCheckHandler(() => false);
  overlaySession.setDevicePermissionHandler(() => false);
  overlaySession.on('will-download', (event) => event.preventDefault());
  overlaySession.webRequest.onBeforeRequest({ urls: ['<all_urls>'] }, (details, callback) => {
    callback({ cancel: !overlayAsset(details.url) });
  });
  overlaySession.protocol.handle('file', serveAsset);
  configuredSessions.add(overlaySession);
  return overlaySession;
}

const REPEAT_SECONDS = Object.freeze([1, 2, 5, 10, 30]);
// Window size in DIPs plus page zoom for each saved size; DIPs keep the
// overlay the same physical size across displays with different scaling.
const SIZES = Object.freeze({
  compact: Object.freeze({ width: 320, height: 440, zoom: 0.9 }),
  normal: Object.freeze({ width: 380, height: 540, zoom: 1 }),
  large: Object.freeze({ width: 460, height: 660, zoom: 1.2 }),
});
const POSITIONS = Object.freeze(['top-right', 'top-left', 'bottom-right', 'bottom-left']);
const EDGE = 24, TOP_EDGE = 54;
const DISPLAY_EVENTS = Object.freeze(['display-added', 'display-removed', 'display-metrics-changed']);
// 'floating' sits below borderless full-screen games; 'screen-saver' is the
// highest always-on-top level a normal window can use.
const TOPMOST_LEVEL = 'screen-saver';
const RAISE_DELAY_MS = 250;
const PROBE_MS = 15000;
const NOTICE_MS = 5 * 60 * 1000;
const EXCLUSIVE_NOTICE = 'This game is in exclusive full screen, which no window can appear over. '
  + 'Switch it to borderless or windowed full screen in its settings, or show the overlay on another display.';

const finiteRect = value => Boolean(value) && ['x', 'y', 'width', 'height'].every(key => Number.isFinite(value[key]));
const intersects = (a, b) => finiteRect(a) && finiteRect(b) && a.x < b.x + b.width && b.x < a.x + a.width
  && a.y < b.y + b.height && b.y < a.y + a.height;
const sameBounds = (display, saved) => finiteRect(display?.bounds) && ['x', 'y', 'width', 'height']
  .every(key => display.bounds[key] === saved[key]);

function clampTo(area, bounds) {
  const width = Math.min(bounds.width, area.width), height = Math.min(bounds.height, area.height);
  return { x: Math.round(Math.max(area.x, Math.min(bounds.x, area.x + area.width - width))),
    y: Math.round(Math.max(area.y, Math.min(bounds.y, area.y + area.height - height))),
    width: Math.round(width), height: Math.round(height) };
}

function cornerBounds(area, size, position) {
  const width = Math.min(size.width, area.width), height = Math.min(size.height, area.height);
  const right = !position.endsWith('left'), bottom = position.startsWith('bottom');
  return clampTo(area, { x: right ? area.x + area.width - width - EDGE : area.x + EDGE,
    y: bottom ? area.y + area.height - height - EDGE : area.y + TOP_EDGE, width, height });
}

// "Display 2 · DELL P2720D · 2560×1440 · right": numbered left to right,
// physical resolution, side relative to the primary display.
function displayLabel(display, index, primary) {
  const name = typeof display.label === 'string'
    ? display.label.replace(/[\p{C}]/gu, '').replace(/\s+/g, ' ').trim().slice(0, 48) : '';
  const scale = Number.isFinite(display.scaleFactor) && display.scaleFactor > 0 ? display.scaleFactor : 1;
  const resolution = `${Math.round(display.bounds.width * scale)}×${Math.round(display.bounds.height * scale)}`;
  let side = 'primary';
  if (display.id !== primary.id) {
    const dx = display.bounds.x + display.bounds.width / 2 - (primary.bounds.x + primary.bounds.width / 2);
    const dy = display.bounds.y + display.bounds.height / 2 - (primary.bounds.y + primary.bounds.height / 2);
    side = Math.abs(dx) >= Math.abs(dy) ? (dx >= 0 ? 'right' : 'left') : (dy >= 0 ? 'below' : 'above');
  }
  return [`Display ${index + 1}`, name, resolution, side].filter(Boolean).join(' · ');
}

// Saved interval plus the scheduler's runtime state for one control, or null.
function repeatFor(control, preferences, status) {
  if (control.type !== 'button') return null;
  const saved = preferences.autoRepeat && Object.hasOwn(preferences.autoRepeat, control.id)
    ? preferences.autoRepeat[control.id] : null;
  if (!REPEAT_SECONDS.includes(saved)) return { seconds: null, state: 'off', lastOutcome: null };
  const live = Array.isArray(status?.controls) ? status.controls.find(row => row?.id === control.id) : null;
  const state = live?.seconds === saved && ['running', 'paused'].includes(live.state) ? live.state : 'waiting';
  const lastOutcome = state !== 'waiting' && ['accepted', 'rejected', 'skipped', 'ended'].includes(live.lastOutcome)
    ? live.lastOutcome : null;
  return { seconds: saved, state, lastOutcome };
}

function createControlsOverlay({ BrowserWindow, screen, session, getMainWindow, store, preload,
  isShortcutRegistered = () => false, trainerState = () => null, autoRepeatState = () => null,
  fullscreenState = null, timers = { setTimeout, clearTimeout }, now = () => Date.now() }) {
  let window = null;
  let payload = null;
  // Placement inputs last applied; a change (or a lost display) re-places the
  // overlay, otherwise a position the player dragged it to is kept.
  let placed = null;
  let connected = false;
  let removeDisplayListeners = () => {};
  let onTop = true;
  let raiseTimer = null;
  const watchedMainWindows = new WeakSet();
  let probe = { state: null, at: -Infinity };
  let probing = null;

  function isAlive() { return Boolean(window && !window.isDestroyed()); }

  // Topmost at the screen-saver level and first among topmost windows, so the
  // overlay stays above borderless full-screen games that raise themselves when
  // they take focus. It never activates the overlay or takes focus from the game.
  function raise() {
    if (!isAlive() || !window.isVisible() || !onTop) return;
    window.setAlwaysOnTop(true, TOPMOST_LEVEL);
    window.moveTop();
  }

  // Focus moving to another window (usually the game) is the moment a game
  // raises itself; re-assert once shortly after. No polling.
  function raiseSoon() {
    if (raiseTimer !== null) timers.clearTimeout(raiseTimer);
    raiseTimer = timers.setTimeout(() => { raiseTimer = null; raise(); }, RAISE_DELAY_MS);
    raiseTimer?.unref?.();
  }

  function watchMainWindow() {
    const main = getMainWindow();
    if (!main || main.isDestroyed() || watchedMainWindows.has(main) || typeof main.on !== 'function') return;
    watchedMainWindows.add(main);
    main.on('blur', raiseSoon);
  }

  // A game in exclusive (Direct3D) full screen is drawn above every window.
  // Only Windows' notification state is read, when the overlay is opened by its
  // shortcut while a trainer is connected, at most once per PROBE_MS.
  const exclusiveFullscreen = () => probe.state === 'd3d-exclusive' && now() - probe.at < NOTICE_MS;
  function checkFullscreen() {
    if (typeof fullscreenState !== 'function' || !connected || probing || now() - probe.at < PROBE_MS) return;
    probing = Promise.resolve().then(() => fullscreenState()).catch(() => null).then(async (state) => {
      probe = { state: typeof state === 'string' ? state : null, at: now() };
      if (isAlive()) await updateData().catch(() => {});
    }).finally(() => { probing = null; });
  }

  function primaryDisplay() { return screen.getPrimaryDisplay(); }

  // The display a saved choice names right now; a fixed display that is not
  // connected falls back to the primary display and reports it as missing.
  function resolveDisplay(choice) {
    if (choice?.mode === 'primary') return { display: primaryDisplay(), missing: false };
    if (choice?.mode === 'pointer')
      return { display: screen.getDisplayNearestPoint(screen.getCursorScreenPoint()), missing: false };
    if (choice?.mode === 'fixed') {
      const displays = screen.getAllDisplays();
      const match = displays.find(display => display.id === choice.id)
        ?? displays.find(display => sameBounds(display, choice));
      return match ? { display: match, missing: false } : { display: primaryDisplay(), missing: true };
    }
    const anchor = getMainWindow();
    return { display: anchor && !anchor.isDestroyed() ? screen.getDisplayMatching(anchor.getBounds()) : primaryDisplay(),
      missing: false };
  }

  function placement(overlay, existing) {
    const size = SIZES[overlay?.size] ?? SIZES.normal;
    const position = POSITIONS.includes(overlay?.position) ? overlay.position : 'top-right';
    const choice = overlay?.display ?? { mode: 'app' };
    const { display, missing } = resolveDisplay(choice);
    const signature = JSON.stringify([choice, position, overlay?.size ?? 'normal']);
    const current = finiteRect(existing) ? screen.getDisplayMatching(existing) : null;
    const keep = current && placed?.signature === signature && intersects(existing, current.workArea)
      && !(placed.missing && !missing) && !(choice.mode === 'pointer' && current.id !== display.id);
    const bounds = keep ? clampTo(current.workArea, { ...existing, width: size.width, height: size.height })
      : cornerBounds(display.workArea, size, position);
    return { bounds, size, signature, missing };
  }

  // Moving between displays with different scaling can resize a window on its
  // first setBounds; one repeat settles it at the requested DIP size.
  function place(owned, preferences, existing) {
    const next = placement(preferences.overlay, existing);
    owned.setBounds(next.bounds);
    const actual = owned.getBounds();
    if (finiteRect(actual) && (Math.abs(actual.width - next.bounds.width) > 1
        || Math.abs(actual.height - next.bounds.height) > 1)) owned.setBounds(next.bounds);
    owned.webContents.setZoomFactor(next.size.zoom);
    placed = { signature: next.signature, missing: next.missing };
    return next;
  }

  async function reposition() {
    if (!isAlive() || !window.isVisible()) return;
    let preferences;
    try { preferences = await store.preferences(); } catch { return; }
    if (isAlive() && window.isVisible()) {
      place(window, preferences, window.getBounds());
      raise();
    }
  }

  function watchDisplays(owned) {
    const listener = () => { if (window === owned) reposition().catch(() => {}); };
    for (const name of DISPLAY_EVENTS) screen.on(name, listener);
    return () => { for (const name of DISPLAY_EVENTS) screen.removeListener(name, listener); };
  }

  async function updateData() {
    if (!isAlive() || !payload || !window.webContents || window.webContents.isDestroyed()) return null;
    let preferences;
    try { preferences = await store.preferences(); }
    catch { throw overlayFailure('PREFERENCES_UNREADABLE'); }
    if (!isAlive() || !payload || window.webContents.isDestroyed()) return null;
    const favorites = new Set(preferences.favorites);
    const controls = payload.controls.filter((control) => !preferences.edits?.[control.id]?.hidden
      && (!preferences.overlay.favoritesOnly || favorites.has(control.id)));
    const native = trainerState();
    let repeating = null;
    try { repeating = autoRepeatState(); } catch { repeating = null; }
    const matching = native?.titleId === payload.titleId && native.ready === true
      && native.phase === 'ready' && native.cleanup?.required !== true;
    // Auto-show: the library page opens the overlay when the trainer connects;
    // it closes here when that connection ends, wherever the page is.
    const disconnected = connected && !matching;
    connected = matching;
    if (disconnected && preferences.overlay.autoShow === true && window.isVisible()) window.hide();
    const saved = preferences.shortcuts ?? {};
    const scheme = schemeShortcuts(preferences, payload.titleId, payload.controls).keys;
    const stored = controls.map((control) => {
      const live = matching ? native.controls?.find(row => row.id === control.id) : null;
      // Own controls report values read back from memory instead of engine ACKs.
      const observed = ['engine-reported', 'memory-read'].includes(live?.provenance) && live.status !== 'unknown'
        && Number.isFinite(live.value);
      return { ...control,
      name: preferences.edits?.[control.id]?.name ?? control.name,
      favorite: favorites.has(control.id),
      shortcut: Object.hasOwn(saved, control.id) && typeof saved[control.id] === 'string'
        ? displayShortcut(saved[control.id])
        : scheme?.has(control.id) ? displayShortcut(scheme.get(control.id)) : control.shortcut,
      value: observed ? live.value : null,
      status: live?.status === 'pending' ? 'pending' : observed ? live.status : 'unknown',
      canSet: Boolean(live && ['toggle','button'].includes(live.type) && live.status !== 'pending'),
      autoRepeat: repeatFor(control, preferences, matching ? repeating : null),
    }; });
    window.setOpacity(preferences.overlay.opacity);
    onTop = preferences.overlay.alwaysOnTop !== false;
    window.setAlwaysOnTop(onTop, TOPMOST_LEVEL);
    window.webContents.send('tweakloom:controls:overlay-data', {
      title: Object.hasOwn(preferences.modNames ?? {}, payload.titleId)
        ? preferences.modNames[payload.titleId] : payload.title, controls: stored,
      trainerStatus: native?.phase === 'cleanup-required' || native?.cleanup?.required === true
        ? 'Cleanup unconfirmed · close game and restart Tweakloom'
        : matching ? 'Trainer connected'
        : 'Waiting for trainer connection',
      notice: matching && exclusiveFullscreen() ? EXCLUSIVE_NOTICE : '',
    });
    return preferences;
  }

  // Data is delivered before the window is shown; if it cannot be read, the
  // overlay stays hidden instead of showing stale or empty controls.
  async function present(owned, existing) {
    let preferences;
    try { preferences = await updateData(); }
    catch (error) {
      if (!owned.isDestroyed()) owned.hide();
      throw error;
    }
    if (!preferences || owned.isDestroyed() || window !== owned) return false;
    const { missing } = place(owned, preferences, existing);
    owned.showInactive();
    raise();
    watchMainWindow();
    return missing;
  }

  const status = (displayMissing = false) => ({ visible: isAlive() && window.isVisible(),
    shortcutRegistered: isShortcutRegistered(), displayMissing,
    fullscreenExclusive: connected && exclusiveFullscreen() });

  async function show(nextPayload) {
    if (payload?.titleId !== nextPayload?.titleId) connected = false;
    payload = nextPayload;
    if (!isAlive()) {
      const overlaySession = configureSession(session.fromPartition('tweakloom-controls-overlay', { cache: false }));
      window = new BrowserWindow({
        title: 'Tweakloom Controls', width: 380, height: 540, minWidth: 320, minHeight: 260,
        show: false, frame: false, resizable: true, transparent: false,
        backgroundColor: '#11191a', alwaysOnTop: true, skipTaskbar: true,
        webPreferences: {
          preload, session: overlaySession, nodeIntegration: false, nodeIntegrationInWorker: false,
          nodeIntegrationInSubFrames: false, contextIsolation: true, sandbox: true,
          webSecurity: true, webviewTag: false, allowRunningInsecureContent: false,
          navigateOnDragDrop: false, spellcheck: false, devTools: false,
        },
      });
      const owned = window;
      owned.setWindowOpenHandler?.(() => ({ action: 'deny' }));
      owned.webContents.setWindowOpenHandler(() => ({ action: 'deny' }));
      owned.webContents.on('will-navigate', (event, url) => {
        if (overlayAsset(url)?.file !== PAGE) event.preventDefault();
      });
      owned.webContents.on('will-frame-navigate', (event) => event.preventDefault());
      const unwatch = watchDisplays(owned);
      removeDisplayListeners = unwatch;
      placed = null;
      owned.on('blur', () => { if (window === owned) raiseSoon(); });
      owned.on('closed', () => {
        unwatch();
        if (window === owned) window = null;
      });
      try {
        await owned.loadFile(PAGE);
      } catch {
        // A window whose page never loaded must not be reused as a blank overlay.
        if (window === owned) window = null;
        if (!owned.isDestroyed()) owned.destroy();
        throw overlayFailure('OVERLAY_LOAD_FAILED');
      }
      if (owned.isDestroyed() || window !== owned) return status();
      return status(await present(owned, null));
    }
    return status(await present(window, window.getBounds()));
  }

  // Connected displays for the options dialog, numbered left to right, and
  // whether the saved fixed display is among them.
  async function displays() {
    let choice = null;
    try { choice = (await store.preferences()).overlay?.display ?? null; } catch { choice = null; }
    const primary = primaryDisplay();
    const list = screen.getAllDisplays().filter(display => Number.isSafeInteger(display?.id)
      && finiteRect(display.bounds) && display.bounds.width > 0 && display.bounds.height > 0)
      .sort((a, b) => a.bounds.x - b.bounds.x || a.bounds.y - b.bounds.y).slice(0, 16);
    const rows = list.map((display, index) => ({ id: display.id, label: displayLabel(display, index, primary),
      primary: display.id === primary.id, x: Math.round(display.bounds.x), y: Math.round(display.bounds.y),
      width: Math.round(display.bounds.width), height: Math.round(display.bounds.height) }));
    let selected = null, missing = false;
    if (choice?.mode === 'fixed') {
      const match = list.find(display => display.id === choice.id) ?? list.find(display => sameBounds(display, choice));
      selected = match ? match.id : null;
      missing = !match;
    }
    return { displays: rows, selected, missing };
  }

  const hidden = () => ({ visible: false, shortcutRegistered: isShortcutRegistered(), displayMissing: false,
    fullscreenExclusive: false });

  function hide() {
    if (isAlive()) window.hide();
    return hidden();
  }

  function destroy() {
    payload = null;
    connected = false;
    if (raiseTimer !== null) timers.clearTimeout(raiseTimer);
    raiseTimer = null;
    if (isAlive()) window.destroy();
    removeDisplayListeners();
  }

  // The shortcut is pressed from inside the game; that is when exclusive full
  // screen would hide the overlay, so only this path checks for it.
  async function toggle() {
    if (isAlive() && window.isVisible()) return hide();
    if (!payload) return hidden();
    const result = await show(payload);
    checkFullscreen();
    return result;
  }

  function clearForTitle(titleId) {
    if (payload?.titleId === titleId) destroy();
  }

  async function refresh() { await updateData(); }

  function acceptsControl(id) {
    const native = trainerState();
    return Boolean(payload && native?.ready && native.phase === 'ready' && native.cleanup?.required !== true
      && native.titleId === payload.titleId
      && payload.controls.some(row => row.id === id) && native.controls?.some(row => row.id === id));
  }

  // The overlay may change auto-repeat only for a one-shot control it shows.
  function acceptsRepeat(id) {
    return Boolean(isAlive() && payload?.controls.some(row => row.id === id && row.type === 'button'));
  }

  return Object.freeze({ show, hide, toggle, destroy, clearForTitle, refresh, acceptsControl, acceptsRepeat, displays,
    getWindow: () => window });
}

const OVERLAY_FAILURES = Object.freeze(['OVERLAY_LOAD_FAILED', 'PREFERENCES_UNREADABLE']);

module.exports = Object.freeze({ createControlsOverlay, OVERLAY_FAILURES });
