'use strict';

const path = require('node:path');
const policy = require('./policy.cjs');

// Shared sender check for live library channels: only the main frame of the
// current, validated generated catalog page may invoke or subscribe.
function catalogGuard({ root, getWindow, getCurrentFile }) {
  const browser = path.join(root, policy.view('catalog').relative);
  const catalogContents = () => {
    const window = getWindow();
    if (!window || window.isDestroyed() || window.webContents.isDestroyed() ||
        getCurrentFile() !== browser || !policy.isAllowedNavigation(browser, window.webContents.getURL())) return null;
    return window.webContents;
  };
  const allowed = (event) => {
    const contents = catalogContents();
    return !!contents && event.sender === contents && event.senderFrame === contents.mainFrame &&
      policy.isAllowedNavigation(browser, event.senderFrame?.url);
  };
  return Object.freeze({ browser, catalogContents, allowed });
}

function installLibraryIpc({ ipcMain, root, getWindow, getCurrentFile, discover }) {
  let pending = null;
  let subscriber = null;
  const { browser, catalogContents, allowed } = catalogGuard({ root, getWindow, getCurrentFile });
  getWindow()?.webContents.on('did-start-navigation', ({ isMainFrame, isSameDocument }) => {
    if (isMainFrame && !isSameDocument) subscriber = null;
  });
  ipcMain.on('tweakloom:installed-games:observed', (event, observed, ...args) => {
    if (!args.length && typeof observed === 'boolean' && allowed(event))
      subscriber = observed ? event.senderFrame : null;
  });
  const refresh = () => {
    if (pending) return pending;
    pending = Promise.resolve().then(discover).catch(() => ({ games: [], complete: false,
      checked_utc: new Date().toISOString(), error: 'Steam installation discovery is unavailable.' }))
      .then((snapshot) => {
        catalogContents()?.send('tweakloom:installed-games:changed', snapshot);
        return snapshot;
      }).finally(() => { pending = null; });
    catalogContents()?.send('tweakloom:installed-games:pending');
    return pending;
  };
  ipcMain.handle('tweakloom:installed-games:get', async (event, ...args) => {
    if (args.length) throw new Error('Installation discovery accepts no arguments');
    if (!allowed(event)) throw new Error('Installation discovery denied');
    try {
      if (await policy.viewFile(root, 'catalog') !== browser) throw new Error();
    } catch { throw new Error('Installation discovery denied'); }
    if (!allowed(event)) throw new Error('Installation discovery denied');
    const snapshot = await refresh();
    if (!allowed(event)) throw new Error('Installation discovery denied');
    return snapshot;
  });
  return Object.freeze({ refresh, hasSubscriber: () => !!subscriber && catalogContents()?.mainFrame === subscriber });
}

module.exports = Object.freeze({ installLibraryIpc, catalogGuard });
