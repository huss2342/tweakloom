'use strict';

const { app, BrowserWindow, dialog, ipcMain, Menu, protocol, session, shell } = require('electron');
const { lstatSync, mkdirSync, realpathSync } = require('node:fs');
const fs = require('node:fs/promises');
const path = require('node:path');
const { lockNetwork } = require('./offline.cjs');
const { createLinuxStore, LinuxStoreError } = require('./linux-store.cjs');

const SCHEME = 'tweakloom-shell';
const ORIGIN = `${SCHEME}://linux/`;
const HOME = `${ORIGIN}linux.html`;
const ASSETS = new Map([
  ['linux.html', 'text/html; charset=utf-8'],
  ['linux.js', 'text/javascript; charset=utf-8'],
  ['linux.css', 'text/css; charset=utf-8'],
  ['theme.css', 'text/css; charset=utf-8'],
].map(([name, type]) => [`${ORIGIN}${name}`, { name, type }]));
const failure = code => ({ ok: false, code });

protocol.registerSchemesAsPrivileged([{ scheme: SCHEME, privileges: { standard: true, secure: true } }]);
app.enableSandbox();
app.setName('Tweakloom');

async function serveShell({ method, url }) {
  const asset = method === 'GET' ? ASSETS.get(url) : null;
  if (!asset) return Response.error();
  try {
    return new Response(await fs.readFile(path.join(__dirname, '..', 'shell', asset.name)), {
      headers: {
        'content-type': asset.type,
        'cache-control': 'no-store',
        'x-content-type-options': 'nosniff',
        'content-security-policy': "default-src 'none'; script-src 'self'; style-src 'self'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'",
      },
    });
  } catch { return Response.error(); }
}

function installBridge(window, store) {
  const originsMatch = event => !window.isDestroyed() && !window.webContents.isDestroyed() &&
    event.sender === window.webContents && event.senderFrame === window.webContents.mainFrame &&
    event.senderFrame?.url === HOME;
  const operations = {
    list: () => store.list(),
    addGame: name => store.addGame(name),
    async importMod(gameId) {
      await store.gameFolder(gameId);
      const choice = await dialog.showOpenDialog(window, {
        title: 'Choose a mod file', properties: ['openFile', 'dontAddToRecent'],
      });
      if (choice.canceled) return { ok: true, canceled: true };
      if (choice.filePaths.length !== 1) return failure('BAD_REQUEST');
      return store.importMod(gameId, choice.filePaths[0]);
    },
    async openFolder(gameId) {
      const error = await shell.openPath(await store.gameFolder(gameId));
      return error ? failure('OPEN_FAILED') : { ok: true };
    },
    launchMod: (gameId, modId) => store.launchMod(gameId, modId, async (name, sha256) => {
      const { response } = await dialog.showMessageBox(window, {
        type: 'warning', title: 'Run a local program?', message: `Run ${name}?`,
        detail: `This program can access files and other resources under your Linux account. Run only software you trust.\n\nSHA-256 ${sha256}`,
        buttons: ['Cancel', 'Run program'], defaultId: 0, cancelId: 0, noLink: true,
      });
      return response === 1 && !window.isDestroyed();
    }),
  };
  let pending = Promise.resolve();
  for (const [name, operation] of Object.entries(operations)) {
    ipcMain.handle(`tweakloom:linux:${name}`, (event, ...args) => {
      if (!originsMatch(event) || args.length !== operation.length ||
          args.some(arg => typeof arg !== 'string' || arg.length > 160)) return failure('BAD_REQUEST');
      const next = pending.then(() => originsMatch(event) ? operation(...args) : failure('BAD_REQUEST'))
        .catch(error => failure(error instanceof LinuxStoreError ? error.code : 'STORE_FAILED'));
      pending = next;
      return next;
    });
  }
}

function portableDirectory(folder, create = false) {
  if (create) {
    try { mkdirSync(folder, { mode: 0o700 }); }
    catch (error) { if (error.code !== 'EEXIST') throw error; }
  }
  if (!lstatSync(folder).isDirectory() || realpathSync(folder) !== folder) throw new Error('Invalid portable directory');
  return folder;
}

async function start() {
  // Chromium reads sessionData during startup, so establish it before ready.
  const root = portableDirectory(path.dirname(app.getPath('exe')));
  const workbench = portableDirectory(path.join(root, '.workbench'), true);
  const profile = portableDirectory(path.join(workbench, 'linux-profile'), true);
  app.setPath('userData', profile);
  app.setPath('sessionData', profile);
  if (!app.requestSingleInstanceLock()) { app.quit(); return; }
  await app.whenReady();
  lockNetwork({ app, session });

  const viewer = session.fromPartition('tweakloom-linux', { cache: false });
  viewer.setPermissionRequestHandler((_contents, _permission, callback) => callback(false));
  viewer.setPermissionCheckHandler(() => false);
  viewer.setDevicePermissionHandler(() => false);
  viewer.webRequest.onBeforeRequest({ urls: ['<all_urls>'] }, (details, callback) => {
    callback({ cancel: !ASSETS.has(details.url) });
  });
  viewer.protocol.handle(SCHEME, serveShell);
  Menu.setApplicationMenu(null);
  const window = new BrowserWindow({
    title: 'Tweakloom', width: 1060, height: 740, minWidth: 700, minHeight: 520,
    backgroundColor: '#0e1413', show: false,
    webPreferences: {
      preload: path.join(__dirname, 'linux-preload.cjs'), session: viewer,
      sandbox: true, contextIsolation: true, nodeIntegration: false, nodeIntegrationInWorker: false,
      nodeIntegrationInSubFrames: false, webSecurity: true, webviewTag: false,
      allowRunningInsecureContent: false, navigateOnDragDrop: false, spellcheck: false, devTools: false,
    },
  });
  window.webContents.setWindowOpenHandler(() => ({ action: 'deny' }));
  for (const name of ['will-navigate', 'will-frame-navigate', 'will-redirect', 'will-attach-webview'])
    window.webContents.on(name, event => event.preventDefault());
  installBridge(window, createLinuxStore(root));
  app.on('second-instance', () => {
    if (window.isDestroyed()) return;
    if (window.isMinimized()) window.restore();
    window.focus();
  });
  window.once('ready-to-show', () => window.show());
  await window.loadURL(HOME);
}

app.on('window-all-closed', () => app.quit());
start().catch(async () => {
  await app.whenReady();
  dialog.showErrorBox('Could not start Tweakloom',
    'Extract the complete Tweakloom download into a regular folder you can write to, then open Tweakloom there.');
  app.exit(1);
});
