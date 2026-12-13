'use strict';

const path = require('node:path');
const policy = require('./policy.cjs');
const { OVERLAY_FAILURES } = require('./controls-overlay.cjs');
const { validateSetupDocument, SETUP_MAX_BYTES } = require('./controls-store.cjs');

const CHANNELS = Object.freeze({
  preferences: 'tweakloom:controls:preferences', update: 'tweakloom:controls:update',
  show: 'tweakloom:controls:show-overlay', hide: 'tweakloom:controls:hide-overlay',
  changed: 'tweakloom:controls:changed', close: 'tweakloom:controls:overlay-close',
  repeatState: 'tweakloom:controls:auto-repeat-state', repeatChanged: 'tweakloom:controls:auto-repeat-changed',
  overlayRepeat: 'tweakloom:controls:overlay-auto-repeat', displays: 'tweakloom:controls:overlay-displays',
  layouts: 'tweakloom:controls:layouts', layoutsUpdate: 'tweakloom:controls:layouts-update',
  layoutsChanged: 'tweakloom:controls:layouts-changed', refreshLibrary: 'tweakloom:controls:refresh-library',
  exportSetup: 'tweakloom:controls:export-setup', importSetup: 'tweakloom:controls:import-setup',
  reloadLibrary: 'tweakloom:controls:reload-library',
});
const REPEAT_SECONDS = Object.freeze([1, 2, 5, 10, 30]);
const OVERLAY_CONTROL_FIELDS = Object.freeze(['id', 'name', 'type', 'shortcut', 'category', 'group']);
const REPEAT_CONTROL = /^ref:[1-9][0-9]{0,19}:[A-Za-z0-9:_-]+$/;
const text = (value, label, maximum) => {
  if (typeof value !== 'string' || value.length < 1 || value.length > maximum || /[\x00-\x1f\x7f]/.test(value))
    throw new TypeError(`${label} is invalid`);
  return value;
};
const displayText = (value, label, maximum) => {
  if (typeof value !== 'string' || value.length > maximum || /[\x00-\x1f\x7f]/.test(value))
    throw new TypeError(`${label} is invalid`);
  return value;
};

function overlayFailure(code, prefix = '') {
  return Object.assign(new Error(`${prefix}[TweakloomOverlay:${code}]`), { code });
}

function validateOverlayPayload(value) {
  if (!value || typeof value !== 'object' || Array.isArray(value) ||
      Object.getPrototypeOf(value) !== Object.prototype ||
      Object.keys(value).sort().join(',') !== 'controls,title,titleId')
    throw new TypeError('Overlay payload is invalid');
  const titleId = text(value.titleId, 'Title ID', 128);
  const title = text(value.title, 'Title', 160);
  if (!Array.isArray(value.controls) || value.controls.length > 1024)
    throw new TypeError('Overlay controls are invalid');
  const seen = new Set();
  const controls = value.controls.map((control) => {
    // Optional catalog category and trainer group order key-scheme defaults.
    if (!control || typeof control !== 'object' || Array.isArray(control) ||
        Object.getPrototypeOf(control) !== Object.prototype)
      throw new TypeError('Overlay control is invalid');
    const fields = Object.keys(control);
    if (['id', 'name', 'shortcut', 'type'].some((key) => !fields.includes(key)) ||
        fields.some((key) => !OVERLAY_CONTROL_FIELDS.includes(key)))
      throw new TypeError('Overlay control is invalid');
    const id = text(control.id, 'Control ID', 128);
    if (['__proto__', 'prototype', 'constructor'].includes(id) || seen.has(id))
      throw new TypeError('Overlay control ID is reserved or repeated');
    seen.add(id);
    const row = { id, name: text(control.name, 'Control name', 120), type: text(control.type, 'Control type', 32),
      shortcut: displayText(control.shortcut, 'Overlay shortcut', 128) };
    if (fields.includes('category')) row.category = displayText(control.category, 'Control category', 128);
    if (fields.includes('group')) row.group = displayText(control.group, 'Control group', 64);
    return Object.freeze(row);
  });
  return Object.freeze({ titleId, title, controls: Object.freeze(controls) });
}

function installControlsIpc({ ipcMain, root, getMainWindow, getCurrentFile, getOverlayWindow,
  store, layoutsStore = null, refreshLibrary = null, exportSetup = null, importSetup = null,
  reloadLibrary = null, showOverlay, hideOverlay, validateCatalog,
  onUpdated = async () => {}, beforeUpdated = async () => {},
  autoRepeatState = () => null, overlayAcceptsRepeat = () => false, overlayDisplays = null }) {
  const catalog = path.join(root, policy.view('catalog').relative);
  const mainAllowed = (event) => {
    const window = getMainWindow();
    if (!window || window.isDestroyed() || window.webContents.isDestroyed()) return false;
    const contents = window.webContents;
    return event.sender === contents && event.senderFrame === contents.mainFrame &&
      getCurrentFile() === catalog && policy.isAllowedNavigation(catalog, event.senderFrame?.url);
  };
  const overlayAllowed = (event) => {
    const window = getOverlayWindow();
    if (!window || window.isDestroyed() || window.webContents.isDestroyed()) return false;
    const contents = window.webContents;
    let expected;
    try { expected = require('node:url').pathToFileURL(path.join(__dirname, '..', 'shell', 'overlay.html')).href; }
    catch { return false; }
    return event.sender === contents && event.senderFrame === contents.mainFrame &&
      event.senderFrame?.url === expected;
  };
  const validate = async (event) => {
    if (!mainAllowed(event)) throw new Error('Native controls request denied');
    let valid = false;
    try {
      valid = validateCatalog ? await validateCatalog() : await policy.viewFile(root, 'catalog') === catalog;
    } catch { valid = false; }
    if (!valid || !mainAllowed(event)) throw new Error('Native controls request denied');
  };
  const publish = (snapshot) => {
    const window = getMainWindow();
    if (window && !window.isDestroyed() && !window.webContents.isDestroyed() &&
        getCurrentFile() === catalog && policy.isAllowedNavigation(catalog, window.webContents.getURL()))
      window.webContents.send(CHANNELS.changed, snapshot);
  };

  ipcMain.handle(CHANNELS.preferences, async (event, ...args) => {
    if (args.length) throw new Error('Preferences request takes no arguments');
    await validate(event);
    const snapshot = await store.preferences();
    await validate(event);
    return snapshot;
  });
  ipcMain.handle(CHANNELS.update, async (event, command, ...args) => {
    if (args.length) throw new Error('Preferences update takes one command');
    await validate(event);
    const snapshot = await store.update(command, async () => {
      // Store validates and captures the complete candidate before native
      // pre-commit effects; invalid packets cannot stop an existing trainer.
      await validate(event);
      await beforeUpdated(command);
      await validate(event);
    });
    // Atomic replacement is the commit point. A later navigation cannot undo
    // saved bytes or suppress the corresponding native side effects.
    let nativeFailure = false;
    try { await onUpdated(snapshot, command); } catch { nativeFailure = true; }
    publish(snapshot); // guarded independently; never sends to another origin
    try { await validate(event); }
    catch { throw new Error('Preferences saved; caller is no longer authorized to receive the snapshot'); }
    if (nativeFailure) throw new Error('Preferences saved; native overlay update could not be confirmed');
    return snapshot;
  });
  // Overlay failures cross IPC as fixed codes only: underlying errors can carry
  // local paths (for example a failed file:// load) and never reach the page.
  const overlayDenied = () => overlayFailure('REQUEST_DENIED', 'Native controls request denied ');
  ipcMain.handle(CHANNELS.show, async (event, value, ...args) => {
    let payload;
    try {
      if (args.length) throw new Error('Overlay request takes one payload');
      payload = validateOverlayPayload(value);
    } catch { throw overlayFailure('INVALID_PAYLOAD'); }
    try { await validate(event); } catch { throw overlayDenied(); }
    if (!mainAllowed(event)) throw overlayDenied();
    let status;
    try { status = await showOverlay(payload); }
    catch (error) {
      const known = OVERLAY_FAILURES.includes(error?.code) && error.message === `[TweakloomOverlay:${error.code}]`;
      throw overlayFailure(known ? error.code : 'OVERLAY_FAILED');
    }
    try { await validate(event); }
    catch {
      await hideOverlay();
      throw overlayDenied();
    }
    return status;
  });
  ipcMain.handle(CHANNELS.hide, async (event, ...args) => {
    if (args.length) throw new Error('Overlay close request takes no arguments');
    await validate(event);
    if (!mainAllowed(event)) throw new Error('Native controls request denied');
    return hideOverlay();
  });
  ipcMain.on(CHANNELS.close, (event, ...args) => {
    if (args.length || !overlayAllowed(event)) return;
    hideOverlay();
  });
  // Connected displays for the overlay options; labels carry no paths.
  if (overlayDisplays) {
    ipcMain.handle(CHANNELS.displays, async (event, ...args) => {
      if (args.length) throw new Error('Overlay displays request takes no arguments');
      await validate(event);
      let result;
      try { result = await overlayDisplays(); } catch { throw overlayFailure('DISPLAYS_UNAVAILABLE'); }
      await validate(event);
      return result;
    });
  }

  // Auto-repeat runtime status is owned by the main-process scheduler; pages
  // only read it. Saved intervals travel through the ordinary preferences.
  ipcMain.handle(CHANNELS.repeatState, async (event, ...args) => {
    if (args.length) throw new Error('Auto-repeat status request takes no arguments');
    await validate(event);
    const status = autoRepeatState();
    await validate(event);
    return status;
  });
  const publishAutoRepeat = (status) => {
    const window = getMainWindow();
    if (window && !window.isDestroyed() && !window.webContents.isDestroyed() &&
        getCurrentFile() === catalog && policy.isAllowedNavigation(catalog, window.webContents.getURL()))
      window.webContents.send(CHANNELS.repeatChanged, status);
  };
  // The overlay may choose an interval only for a one-shot control it is
  // currently showing. It commits the same store command as the library page.
  ipcMain.handle(CHANNELS.overlayRepeat, async (event, request, ...args) => {
    if (args.length || !request || typeof request !== 'object' || Array.isArray(request) ||
        Object.getPrototypeOf(request) !== Object.prototype ||
        Object.keys(request).sort().join(',') !== 'controlId,seconds' ||
        typeof request.controlId !== 'string' || !REPEAT_CONTROL.test(request.controlId) ||
        request.controlId.length > 160 || !(request.seconds === null || REPEAT_SECONDS.includes(request.seconds)))
      throw new Error('Auto-repeat request is invalid');
    const command = { kind: 'auto-repeat', id: request.controlId, value: request.seconds };
    const allowed = () => {
      if (!overlayAllowed(event) || !overlayAcceptsRepeat(command.id)) throw new Error('Native controls request denied');
    };
    allowed();
    const snapshot = await store.update(command, async () => {
      allowed();
      await beforeUpdated(command);
      allowed();
    });
    let nativeFailure = false;
    try { await onUpdated(snapshot, command); } catch { nativeFailure = true; }
    publish(snapshot);
    if (nativeFailure) throw new Error('Preferences saved; native overlay update could not be confirmed');
    return { seconds: snapshot.autoRepeat?.[command.id] ?? null };
  });
  // One library refresh after authoring, as View > Refresh local library does.
  // Results are fixed words; a successful refresh reloads the page itself.
  if (refreshLibrary) {
    const RESULTS = ['done', 'busy', 'sync-active', 'partial', 'failed', 'view-failed', 'map-fallback', 'superseded'];
    ipcMain.handle(CHANNELS.refreshLibrary, async (event, ...args) => {
      if (args.length) throw new Error('Library refresh takes no arguments');
      await validate(event);
      let result;
      try { result = await refreshLibrary(); } catch { result = 'failed'; }
      return RESULTS.includes(result) ? result : 'failed';
    });
  }
  // Reload the library page where it is now (after a library update the page
  // navigated away from). No refresh runs; results are fixed words.
  if (reloadLibrary) {
    ipcMain.handle(CHANNELS.reloadLibrary, async (event, ...args) => {
      if (args.length) throw new Error('Library reload takes no arguments');
      await validate(event);
      let result;
      try { result = await reloadLibrary(); } catch { result = 'failed'; }
      return ['done', 'superseded', 'failed'].includes(result) ? result : 'failed';
    });
  }
  // Trainer layouts ("My setup" and value presets): the same page guard as preferences.
  // Only fixed codes leave the store, so a newer-schema file is named, not leaked.
  if (layoutsStore) {
    const layoutFailure = (error) => new Error(error?.code === 'LAYOUTS_NEWER'
      ? '[TweakloomLayouts:LAYOUTS_NEWER] Saved layouts come from a newer Tweakloom'
      : /limit/i.test(String(error?.message)) ? '[TweakloomLayouts:LIMIT] Layout limit reached'
        : '[TweakloomLayouts:FAILED] Layouts could not be saved');
    ipcMain.handle(CHANNELS.layouts, async (event, ...args) => {
      if (args.length) throw new Error('Layouts request takes no arguments');
      await validate(event);
      let snapshot;
      try { snapshot = await layoutsStore.layouts(); } catch (error) { throw layoutFailure(error); }
      await validate(event);
      return snapshot;
    });
    ipcMain.handle(CHANNELS.layoutsUpdate, async (event, command, ...args) => {
      if (args.length) throw new Error('Layouts update takes one command');
      await validate(event);
      let snapshot;
      try { snapshot = await layoutsStore.update(command); } catch (error) { throw layoutFailure(error); }
      const window = getMainWindow();
      if (window && !window.isDestroyed() && !window.webContents.isDestroyed() &&
          getCurrentFile() === catalog && policy.isAllowedNavigation(catalog, window.webContents.getURL()))
        window.webContents.send(CHANNELS.layoutsChanged, snapshot);
      try { await validate(event); }
      catch { throw new Error('Layouts saved; caller is no longer authorized to receive the snapshot'); }
      return snapshot;
    });
  }
  // Setup files (Edit mod › Export setup / Import setup). Only a validated setup
  // document crosses in either direction; the native side owns the file dialogs.
  if (exportSetup) {
    ipcMain.handle(CHANNELS.exportSetup, async (event, value, ...args) => {
      let document;
      try {
        if (args.length) throw new Error('extra');
        document = validateSetupDocument(value);
        if (Buffer.byteLength(JSON.stringify(document, null, 2)) > SETUP_MAX_BYTES) throw new Error('size');
      } catch { throw new Error('Invalid setup export request'); }
      await validate(event);
      let result;
      try { result = await exportSetup(document); } catch { result = 'failed'; }
      return ['saved', 'cancelled', 'failed'].includes(result) ? result : 'failed';
    });
  }
  if (importSetup) {
    const IMPORT_CODES = ['CANCELLED', 'SETUP_INVALID', 'SETUP_NEWER', 'READ_FAILED'];
    ipcMain.handle(CHANNELS.importSetup, async (event, ...args) => {
      if (args.length) throw new Error('Setup import takes no arguments');
      await validate(event);
      let result;
      try { result = await importSetup(); } catch { result = null; }
      await validate(event);
      if (result?.ok !== true)
        return { ok: false, code: IMPORT_CODES.includes(result?.code) ? result.code : 'READ_FAILED' };
      try { return { ok: true, setup: validateSetupDocument(result.setup) }; }
      catch (error) { return { ok: false, code: error?.code === 'SETUP_NEWER' ? 'SETUP_NEWER' : 'SETUP_INVALID' }; }
    });
  }
  return Object.freeze({ store, publish, publishAutoRepeat, channels: CHANNELS });
}

module.exports = Object.freeze({ installControlsIpc, validateOverlayPayload, CHANNELS });
