'use strict';

const { contextBridge, ipcRenderer } = require('electron');

// App-wide theme (desktop/appearance.cjs): data-tl-* on <html> before first
// paint, kept current while the overlay is open. Read-only; no page API.
const THEMES = Object.freeze(['tweakloom', 'midnight', 'light', 'ember', 'arctic']);
const ACCENTS = Object.freeze(['theme', 'mint', 'ice', 'violet', 'rose']);
function applyAppearance(value) {
  if (typeof document === 'undefined' || !value || typeof value !== 'object' || Array.isArray(value) ||
      Object.keys(value).sort().join(',') !== 'accent,matchArt,theme' || !THEMES.includes(value.theme) ||
      !ACCENTS.includes(value.accent) || typeof value.matchArt !== 'boolean') return;
  const paint = (root) => {
    root.setAttribute('data-tl-theme', value.theme);
    root.setAttribute('data-tl-accent', value.accent);
    root.setAttribute('data-tl-art', value.matchArt ? 'on' : 'off');
  };
  if (document.documentElement) return paint(document.documentElement);
  const observer = new MutationObserver(() => {
    if (!document.documentElement) return;
    observer.disconnect();
    paint(document.documentElement);
  });
  observer.observe(document, { childList: true });
}

if (process.isMainFrame) {
  try { applyAppearance(ipcRenderer.sendSync('tweakloom:appearance:read')); } catch { /* default theme */ }
  ipcRenderer.on('tweakloom:appearance:changed', (_event, value) => applyAppearance(value));
  contextBridge.exposeInMainWorld('tweakloomOverlay', Object.freeze({
    setValue: (request, ...args) => {
      if(args.length || !request || typeof request!=='object' || Array.isArray(request))
        throw new TypeError('setValue accepts one control object');
      return ipcRenderer.invoke('tweakloom:trainer:set-value', request);
    },
    setAutoRepeat: (request, ...args) => {
      if (args.length || !request || typeof request !== 'object' || Array.isArray(request))
        throw new TypeError('setAutoRepeat accepts one control object');
      return ipcRenderer.invoke('tweakloom:controls:overlay-auto-repeat',
        { controlId: request.controlId, seconds: request.seconds });
    },
    close: (...args) => {
      if (args.length) throw new TypeError('close accepts no arguments');
      ipcRenderer.send('tweakloom:controls:overlay-close');
    },
    onData: (callback) => {
      if (typeof callback !== 'function') throw new TypeError('Expected a callback');
      const listener = (_event, payload) => callback(payload);
      ipcRenderer.on('tweakloom:controls:overlay-data', listener);
      return () => ipcRenderer.removeListener('tweakloom:controls:overlay-data', listener);
    },
  }));
}
