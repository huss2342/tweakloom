'use strict';

function createOverlayShortcut({ globalShortcut, disabled = false, showOverlay }) {
  if (!globalShortcut || typeof globalShortcut.register !== 'function' ||
      typeof globalShortcut.unregister !== 'function' || typeof showOverlay !== 'function')
    throw new TypeError('Overlay shortcut dependencies are invalid');
  let registered = null;

  function cleanup() {
    if (registered) globalShortcut.unregister(registered);
    registered = null;
  }

  function configure(snapshot) {
    if (!disabled && registered && snapshot?.overlay?.shortcut === registered) return true;
    cleanup();
    if (disabled || typeof snapshot?.overlay?.shortcut !== 'string' || !snapshot.overlay.shortcut)
      return false;
    const shortcut = snapshot.overlay.shortcut;
    const result = globalShortcut.register(shortcut, () => {
      try { showOverlay()?.catch?.(() => {}); } catch {}
    });
    if (result) registered = shortcut;
    return result;
  }

  return Object.freeze({ configure, cleanup, getRegistered: () => registered });
}

module.exports = Object.freeze({ createOverlayShortcut });
