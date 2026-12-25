'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { spawn } = require('node:child_process');
const { app, BrowserWindow, Menu, dialog, globalShortcut, ipcMain, nativeImage, protocol, screen, session, shell } = require('electron');
const { version: workbenchVersion } = require('../package.json');
const policy = require('./policy.cjs');
const { discoverInstalledGames } = require('./steam.cjs');
const { installLibraryIpc, catalogGuard } = require('./library-ipc.cjs');
const { lockNetwork } = require('./offline.cjs');
const { installRunningGameIpc, readRunningSteamApp, readRunningAppFile } = require('./running-game.cjs');
const { createControlsStore, createLayoutsStore, SETUP_MAX_BYTES } = require('./controls-store.cjs');
const { installControlsIpc } = require('./controls-ipc.cjs');
const { installModsIpc } = require('./mods-ipc.cjs');
const { createCePreparation } = require('./ce-runtime.cjs');
const { detectCheatEngine, installHints } = require('./ce-bridge.cjs');
const { createLaunchOnly } = require('./launch-only.cjs');
const { createModWatcher } = require('./lua-watch.cjs');
const { createControlsOverlay } = require('./controls-overlay.cjs');
const { readFullscreenState } = require('./fullscreen-state.cjs');
const { createOverlayShortcut } = require('./controls-shortcut.cjs');
const { createControlRepeat } = require('./control-repeat.cjs');
const { createGameLauncher } = require('./game-launch.cjs');
const { createNativePreparation, createCatalogTool, nativeFiles } = require('./trainer-native-runtime.cjs');
const { createTrainerGroup } = require('./trainer-group.cjs');
const { createOwnPreparation } = require('./own-runtime.cjs');
const { installTrainerIpc } = require('./trainer-ipc.cjs');
const { createTrainerShortcuts } = require('./trainer-shortcuts.cjs');
const { createWindowChrome, createWindowStateStore, windowOptions, PIN_MENU_ID } = require('./window-chrome.cjs');
const { installAppearance, createAppearanceStore } = require('./appearance.cjs');
const { createArtAccent, createAccentCache, coversRootFrom } = require('./art-accent.cjs');
const { installGameAliases, createAliasStore } = require('./game-aliases.cjs');
const { createDatapackHandler } = require('./datapack-ipc.cjs');

const REGENERATE = [
  'Choose View > Refresh local library to rebuild from local files.',
  'Run Sync Library.cmd in the sibling .sync folder to fetch reference updates.',
  '',
  'After the sync script finishes, choose View > Reload.',
].join('\n');

// Hardened packages disable Electron's extra file:// privileges, so Chromium's
// own file loader cannot read the first-run page inside app.asar. The main
// process (whose fs is asar-aware) serves exactly these reviewed shell files on
// a dedicated scheme; nothing else exists there. Generated pages stay file://.
const SHELL_SCHEME = 'tweakloom-shell';
const SHELL_ASSETS = Object.freeze({
  '/missing.html': 'text/html; charset=utf-8',
  '/missing.js': 'text/javascript; charset=utf-8',
  '/datapacks.html': 'text/html; charset=utf-8',
  '/datapacks.js': 'text/javascript; charset=utf-8',
  '/datapacks.css': 'text/css; charset=utf-8',
  '/theme.css': 'text/css; charset=utf-8',
});
const MISSING_URL = `${SHELL_SCHEME}://startup/missing.html`;
const DATAPACK_URL = `${SHELL_SCHEME}://startup/datapacks.html`;
protocol.registerSchemesAsPrivileged([{ scheme: SHELL_SCHEME, privileges: { standard: true, secure: true } }]);

function shellAsset(url) {
  if (typeof url !== 'string' || url.length > 2048 || /[?#\\]/.test(url)) return null;
  let parsed;
  try { parsed = new URL(url); } catch { return null; }
  if (parsed.protocol !== `${SHELL_SCHEME}:` || parsed.host !== 'startup' || parsed.username ||
      parsed.password || !Object.hasOwn(SHELL_ASSETS, parsed.pathname)) return null;
  return { file: path.join(__dirname, '..', 'shell', parsed.pathname.slice(1)), type: SHELL_ASSETS[parsed.pathname] };
}

async function serveShell(request) {
  const asset = request?.method === 'GET' ? shellAsset(request.url) : null;
  if (!asset) return Response.error();
  try {
    return new Response(await fs.promises.readFile(asset.file), { status: 200, headers: {
      'content-type': asset.type, 'cache-control': 'no-store', 'x-content-type-options': 'nosniff' } });
  } catch {
    return Response.error();
  }
}

app.enableSandbox();
app.setName('Tweakloom Workbench');

let mainWindow = null;
let workbenchRoot = null;
let current = null;
let library = null;
let libraryRefreshInProgress = false;
let datapacks = null;
let waitingForDownloadsOnQuit = false;
let controlsOverlay = null;
let controlRepeat = null;
let cleanupGlobalShortcut = () => {};
let trainer = null;
let trainerQuitting = false;
let trainerShortcuts = null;
let navigationQueue = Promise.resolve();
let navigationRevision = 0;
let windowChrome = null;

// The native title stays authoritative (taskbar, tests); the title bar strip
// mirrors it after every change.
function setWindowTitle(window, title) {
  window.setTitle(title);
  windowChrome?.publish();
}

// Native menu requests and admitted renderer links run in request order. A
// slower earlier file check must not overtake a newer destination or its title.
function enqueueNavigation(operation) {
  const next = navigationQueue.then(operation);
  // Recover the tail while leaving the caller's result intact.
  navigationQueue = next.catch((error) => console.error('Workbench navigation failed', error.message));
  return next;
}

function requestNavigation(operation) {
  navigationRevision += 1;
  return enqueueNavigation(operation);
}

function startupFailure(message) {
  const title = "Tweakloom Workbench couldn't start";
  console.error(title, message);
  const showAndExit = () => {
    try {
      dialog.showErrorBox(title, String(message));
    } catch {
      // An unavailable native dialog must still produce a failing exit.
    } finally {
      cleanupGlobalShortcut();
      app.exit(1);
    }
  };
  if (app.isReady()) showAndExit();
  else app.whenReady().then(showAndExit, () => app.exit(1));
}

function rootsToSearch() {
  const starts = [process.cwd()];
  try {
    starts.push(path.dirname(app.getPath('exe')));
  } catch {
    // An unresolvable executable path just narrows the search.
  }
  return starts;
}

function titleFor(target, status) {
  if (target.map) return 'Reference map — Tweakloom Workbench';
  return policy.describe(policy.view(policy.navigationView(workbenchRoot, target)), status, true);
}

async function openCommunityLink(destination, title) {
  try { await shell.openExternal(destination); return; } catch {}
  if (!mainWindow || mainWindow.isDestroyed()) return;
  await dialog.showMessageBox(mainWindow, {
    type: 'info', title, message: 'The browser link could not be opened.',
    buttons: ['Close'], noLink: true,
  });
}

async function openLibraryFolder() {
  if (!workbenchRoot) return false;
  const directory = path.join(path.dirname(workbenchRoot), 'data', 'library');
  if (process.platform === 'win32' && !/^[a-z]:\\$/i.test(path.parse(directory).root)) return false;
  try {
    await nativeFiles.mkdir(directory);
    return (await shell.openPath(directory)) === '';
  } catch {
    return false;
  }
}

async function refreshLocalLibrary(openMyGames = false, { localOnly = false, gameName = null } = {}) {
  if (libraryRefreshInProgress || datapacks?.applying()) return 'busy';
  libraryRefreshInProgress = true;
  const window = mainWindow;
  const revision = navigationRevision;
  const before = current;
  const isCurrent = () => window !== null && mainWindow === window && !window.isDestroyed() &&
    navigationRevision === revision;
  const item = Menu.getApplicationMenu().getMenuItemById('view-refresh-library');
  const title = item.label;
  item.label = 'Refreshing local library…';
  item.enabled = false;
  try {
    const tool = createCatalogTool(path.dirname(workbenchRoot));
    if (gameName !== null) {
      const game = await tool('mod_store.py', ['add-game', `--name=${gameName}`]);
      if (game?.ok !== true) return game?.code === 'GAME_NAME_INVALID' ? 'name-invalid' : 'game-failed';
    }
    const args = localOnly ? ['--json', '--local-only'] : ['--json'];
    const result = await tool('refresh_library.py', args, { timeout: 15 * 60 * 1000 });
    if (result?.ok !== true) return result?.code === 'REFRESH_PARTIAL' ? 'partial'
      : result?.code === 'SYNC_ACTIVE' ? 'sync-active' : gameName !== null ? 'partial' : 'failed';
    try {
      const outcome = await enqueueNavigation(() => {
        if (!isCurrent() || (openMyGames && current !== before)) return 'superseded';
        const options = { afterRefresh: true, isCurrent };
        return openMyGames ? showView(policy.DEFAULT_VIEW, options) : reloadCurrent(options);
      });
      return isCurrent() ? outcome : 'superseded';
    } catch {
      return isCurrent() ? 'view-failed' : 'superseded';
    }
  } catch {
    return 'failed';
  } finally {
    item.label = title;
    item.enabled = true;
    libraryRefreshInProgress = false;
  }
}

async function reportLibraryRefresh(result) {
  if (!mainWindow || mainWindow.isDestroyed()) return;
  const feedback = {
    partial: {
      message: 'Library updated, but the dashboard could not be refreshed.',
      detail: 'Retry Refresh local library to bring both views up to date.',
    },
    failed: {
      message: 'The local library could not be refreshed.',
      detail: 'Run tools/commands/Refresh Library.cmd to see the refresh details.',
    },
    'sync-active': {
      message: 'Library sync is running, so the local library was not refreshed.',
      detail: 'Refresh again after the sync finishes. Nothing was changed.',
    },
    'view-failed': {
      message: 'The local library was refreshed, but the view could not be opened.',
      detail: 'Choose a destination in the View menu to reopen the library.',
    },
    'map-fallback': {
      message: 'The previous map is unavailable in the refreshed library.',
      detail: 'Workbench opened the map list.',
    },
  }[result];
  if (feedback) await dialog.showMessageBox(mainWindow, {
    type: result === 'map-fallback' ? 'info' : 'warning', title: 'Refresh local library',
    ...feedback, buttons: ['Close'], noLink: true,
  }).catch(() => console.error('Workbench refresh feedback could not be shown'));
}

function openSourceInEditor(filename) {
  const editor = path.join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'notepad.exe');
  return new Promise((resolve) => {
    // Use a text editor for every type. File associations may execute scripts.
    const child = spawn(editor, [filename], { stdio: 'ignore', detached: true, cwd: path.dirname(filename) });
    child.once('error', () => resolve({ ok: false, code: 'OPEN_FAILED' }));
    child.once('spawn', () => { child.unref(); resolve({ ok: true }); });
  });
}

async function load(target, status, title = titleFor(target, status)) {
  const window = mainWindow;
  if (!window || window.isDestroyed()) return;
  const navigation = { ...target, status, title,
    viewId: policy.navigationView(workbenchRoot, target) };
  current = navigation;
  await window.loadFile(target.file, target.fragment ? { hash: target.fragment } : undefined);
  if (!window.isDestroyed() && current === navigation) setWindowTitle(window, navigation.title);
  return 'done';
}

function reloadDocument(contents) {
  // loadFile with an unchanged #hash can become an in-page navigation. An
  // explicit reload is required to rerun the generated renderer and preload.
  return new Promise((resolve, reject) => {
    const cleanup = () => {
      clearTimeout(timer);
      contents.removeListener('did-finish-load', finished);
      contents.removeListener('did-fail-load', failed);
      contents.removeListener('destroyed', destroyed);
    };
    const finished = () => { cleanup(); resolve(); };
    const failed = (_event, code, description, _url, mainFrame) => {
      if (!mainFrame) return;
      cleanup();
      reject(new Error(`Reload failed (${code}): ${description}`));
    };
    const destroyed = () => { cleanup(); reject(new Error('Window closed during reload')); };
    const timer = setTimeout(() => { cleanup(); reject(new Error('Reload timed out')); }, 15000);
    contents.once('did-finish-load', finished);
    contents.on('did-fail-load', failed);
    contents.once('destroyed', destroyed);
    try { contents.reloadIgnoringCache(); }
    catch (error) { cleanup(); reject(error); }
  });
}

async function showView(viewId, { afterRefresh = false, isCurrent = () => true } = {}) {
  const window = mainWindow;
  if (!window || window.isDestroyed()) return;
  const target = policy.view(viewId);
  let file = null;
  let reason = null;
  try {
    file = await policy.viewFile(workbenchRoot, viewId);
  } catch (error) {
    // A fresh portable copy has no catalog. Keep local paths out of the title.
    reason = error?.code === 'ENOENT' ? 'Set up your library' : 'Library page unavailable';
  }
  const status = policy.catalogStatus(await policy.readManifest(workbenchRoot));
  if (window.isDestroyed() || !isCurrent()) return 'superseded';
  const title = reason
    ? `${target.label} — ${reason}`
    : policy.describe(target, status, file !== null);
  if (file) return load({ file, fragment: target.fragment ?? '', map: false }, status, title);
  if (afterRefresh) throw new Error('Refreshed library view is unavailable');
  // A missing artifact is a normal first-run state, not a crash.
  const navigation = { viewId, file: null, shell: MISSING_URL, fragment: target.fragment ?? '', title, status };
  current = navigation;
  await window.loadURL(MISSING_URL);
  if (!window.isDestroyed() && current === navigation) setWindowTitle(window, title);
}

async function showDatapacks() {
  const window = mainWindow;
  if (!window || window.isDestroyed()) return;
  const navigation = { file: null, shell: DATAPACK_URL, title: 'Manage downloads' };
  current = navigation;
  await window.loadURL(DATAPACK_URL);
  if (current === navigation && !window.isDestroyed()) setWindowTitle(window, navigation.title);
}

async function navigateCatalog(url) {
  const window = mainWindow;
  // The dashboard and the catalog both link into generated catalog/map pages.
  if (!current?.file || !window || window.isDestroyed()) return;
  const mapFallbackView = current.viewId === 'my-maps' ? 'my-maps' : current.mapFallbackView ?? 'maps';
  const target = await policy.catalogNavigation(workbenchRoot, url);
  if (!target || window.isDestroyed()) return;
  const status = policy.catalogStatus(await policy.readManifest(workbenchRoot));
  await load(target.map ? { ...target, mapFallbackView } : target, status);
}

async function matchesRefreshedMap(file, manifest) {
  const relative = path.relative(workbenchRoot, file).split(path.sep).join('/');
  const generation = manifest?.generation_id;
  if (!/^mirror-catalog\/maps\/source\/map-[0-9a-f]{64}\.html$/.test(relative) ||
      typeof generation !== 'string' || !/^[0-9a-f]{32}$/.test(generation)) return false;
  // Compare the exact two-line receipt written by trainerctl.mirror_maps.
  const stem = path.basename(file, '.html');
  const expected = `<!DOCTYPE html>\n<!-- tweakloom-map-page ${generation} ${stem} -->\n`;
  const prefix = Buffer.alloc(expected.length + 2); // Allow CRLF on both lines.
  try {
    const handle = await fs.promises.open(file, fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW || 0));
    try {
      const stat = await handle.stat();
      if (!stat.isFile() || stat.nlink !== 1) return false;
      const { bytesRead } = await handle.read(prefix, 0, prefix.length, 0);
      return prefix.toString('utf8', 0, bytesRead).replaceAll('\r\n', '\n').startsWith(expected);
    } finally {
      await handle.close();
    }
  } catch {
    return false;
  }
}

async function reloadCurrent(options = {}) {
  const { afterRefresh = false, isCurrent = () => true } = options;
  const window = mainWindow;
  if (!window || window.isDestroyed()) return;
  await library.refresh();
  if (window.isDestroyed() || !isCurrent()) return 'superseded';
  if (!current?.file) return showView(current?.viewId ?? policy.DEFAULT_VIEW, options);
  const target = await policy.currentNavigation(workbenchRoot, window.webContents.getURL());
  if (window.isDestroyed() || !isCurrent()) return 'superseded';
  const manifest = afterRefresh && target ? await policy.readManifest(workbenchRoot) : null;
  const unavailableMap = afterRefresh && (target?.map ?? current.map) &&
    (!target || !await matchesRefreshedMap(target.file, manifest));
  if (window.isDestroyed() || !isCurrent()) return 'superseded';
  if (unavailableMap) {
    const outcome = await showView(current.mapFallbackView ?? 'maps', options);
    return outcome === 'done' ? 'map-fallback' : outcome;
  }
  if (!target) throw new Error('Current destination is no longer valid');
  const status = afterRefresh ? policy.catalogStatus(manifest) : current.status;
  // The native title follows validated destination changes, never document.title.
  current = { ...target, mapFallbackView: current.mapFallbackView, status,
    title: titleFor(target, status), viewId: policy.navigationView(workbenchRoot, target) };
  await reloadDocument(window.webContents);
  if (!window.isDestroyed()) setWindowTitle(window, current.title);
  return 'done';
}

function buildMenu() {
  const community = policy.communityLinks(process.env);
  const requestLabel = community.githubRequests ? 'Trainer requests on GitHub' : 'Private trainer requests';
  const template = [
    {
      label: 'Trainer',
      submenu: [{ id: 'trainer-stop', label: 'Stop trainer', click: () => {
        trainer?.stop().then(snapshot => {
          if(snapshot.cleanup?.required) return dialog.showMessageBox(mainWindow, { type:'warning',
            message:'Trainer cleanup is unconfirmed', detail:'Close the game and restart Tweakloom before starting another trainer.', buttons:['Close'] });
        }).catch(() => dialog.showMessageBox(mainWindow, { type:'warning', message:'Trainer cleanup could not be confirmed',
          detail:'Close the game and restart Tweakloom before starting another trainer.', buttons:['Close'] }));
      } }],
    },
    {
      label: 'View',
      submenu: [
        ...policy.VIEWS.map((entry) => ({
          id: `view-${entry.id}`,
          label: entry.label,
          accelerator: entry.accelerator,
          click: () => requestNavigation(() => showView(entry.id)),
        })),
        { type: 'separator' },
        {
          id: 'view-reload',
          label: 'Reload',
          accelerator: 'CmdOrCtrl+R',
          click: () => enqueueNavigation(reloadCurrent),
        },
        {
          id: 'view-refresh-installed',
          label: 'Refresh installed games',
          click: () => enqueueNavigation(() => library?.hasSubscriber() ? library.refresh() : reloadCurrent()),
        },
        {
          id: 'view-refresh-library',
          label: 'Refresh local library',
          click: () => refreshLocalLibrary().then(reportLibraryRefresh),
        },
        {
          label: 'Open library folder',
          click: async () => {
            if (await openLibraryFolder() || !mainWindow || mainWindow.isDestroyed()) return;
            await dialog.showMessageBox(mainWindow, {
              type: 'warning', message: 'Could not open the library folder.',
              detail: 'Check that Tweakloom is in a writable folder on this PC.',
            });
          },
        },
        { id: 'view-datapacks', label: 'Manage downloads…', click: () => requestNavigation(showDatapacks) },
        { type: 'separator' },
        {
          // Same state as the title bar pin button; window-chrome keeps both in sync.
          id: PIN_MENU_ID,
          label: 'Always on top',
          type: 'checkbox',
          checked: false,
          accelerator: 'CmdOrCtrl+Shift+T',
          click: (item) => {
            windowChrome?.setPinned(item.checked === true)
              .catch(() => console.error('Workbench always-on-top could not be changed'));
          },
        },
        { id: 'view-full-screen', label: 'Full screen', role: 'togglefullscreen', accelerator: 'F11' },
      ],
    },
    {
      label: 'Window',
      submenu: [
        { role: 'minimize' },
        { role: 'close' },
      ],
    },
    {
      label: 'Help',
      submenu: [
        ...(community.requests ? [{ id: 'help-mod-requests', label: requestLabel,
          click: () => void openCommunityLink(community.requests, requestLabel) }] : []),
        ...(community.donation ? [{ id: 'help-donation', label: 'Support Tweakloom',
          click: () => void openCommunityLink(community.donation, 'Support Tweakloom') }] : []),
        {
          label: 'Refresh or sync the library',
          click: () =>
            dialog.showMessageBox(mainWindow, {
              type: 'info',
              title: 'Regenerating the workbench views',
              message: 'Update your library',
              detail: REGENERATE,
              buttons: ['Close'],
              noLink: true,
            }),
        },
        {
          label: 'Open the workbench folder',
          enabled: workbenchRoot !== null,
          click: () => {
            if (workbenchRoot) shell.openPath(path.dirname(workbenchRoot));
          },
        },
        {
          id: 'help-about',
          label: 'About Workbench',
          click: () => dialog.showMessageBox(mainWindow, {
            type: 'info',
            title: 'About Workbench',
            message: 'Tweakloom Workbench',
            detail: `Version ${workbenchVersion}`,
            buttons: ['Close'],
            noLink: true,
          }),
        },
      ],
    },
  ];
  Menu.setApplicationMenu(Menu.buildFromTemplate(template));
}

async function start() {
  workbenchRoot = policy.resolveRoot(process.argv, process.env, rootsToSearch());
  // Copies own their profile and instance lock, so a relocated app cannot
  // silently focus another workspace. Explicit QA profiles remain supported.
  if (path.relative(workbenchRoot, fs.realpathSync(workbenchRoot)) !== '')
    throw new Error('Redirected workbench root denied');
  const profile = policy.profileDirectory(workbenchRoot, process.env.TWEAKLOOM_WORKBENCH_USER_DATA_DIR);
  fs.mkdirSync(profile, { recursive: true });
  app.setPath('userData', profile);
  app.setPath('sessionData', profile);
  if (!app.requestSingleInstanceLock()) {
    app.quit();
    return;
  }
  app.on('second-instance', () => {
    if (!mainWindow || mainWindow.isDestroyed()) return;
    if (mainWindow.isMinimized()) mainWindow.restore();
    mainWindow.show();
    mainWindow.focus();
  });
  await app.whenReady();
  // No network: every session (default and later partitions) refuses remote schemes.
  lockNetwork({ app, session });
  if (process.platform === 'win32') app.setAppUserModelId('com.tweakloom.workbench');

  // Non-persistent partition: a viewer keeps no cookies, storage or cache.
  const viewerSession = session.fromPartition('tweakloom-workbench', { cache: false });
  viewerSession.setPermissionRequestHandler((_contents, _permission, callback) => callback(false));
  viewerSession.setPermissionCheckHandler(() => false);
  viewerSession.setDevicePermissionHandler(() => false);
  viewerSession.on('will-download', (event) => event.preventDefault());
  // Local files only. The catalog's artwork is a file:// path inside the
  // mirror; every other scheme is cancelled before a socket is opened.
  viewerSession.webRequest.onBeforeRequest({ urls: ['<all_urls>'] }, (details, callback) => {
    callback({ cancel: !details.url.startsWith('file:') && !shellAsset(details.url) });
  });
  viewerSession.protocol.handle(SHELL_SCHEME, serveShell);

  buildMenu();

  // App-wide theme: loaded before any page so the preloads paint it first.
  const appearance = installAppearance({ ipcMain, store: createAppearanceStore(profile),
    getMainWindow: () => mainWindow, getOverlayWindow: () => controlsOverlay?.getWindow?.() ?? null,
    isAllowedPage: (url) => current?.file ? policy.isAllowedNavigation(current.file, url) : url === current?.shell,
    // "Match game art": accent colors from the saved Steam art under the catalog's library.
    artAccent: createArtAccent({ nativeImage, cache: createAccentCache(profile),
      getCoversRoot: async () => coversRootFrom(path.dirname(workbenchRoot), await policy.readManifest(workbenchRoot)),
      onError: (message) => console.error(message) }) });
  await appearance.load();
  // The user's own alt names for games, searched by the library page.
  installGameAliases({ ipcMain, store: createAliasStore(profile), getMainWindow: () => mainWindow,
    isAllowedPage: (url) => current?.file ? policy.isAllowedNavigation(current.file, url) : false });

  mainWindow = new BrowserWindow({
    title: 'Tweakloom Workbench',
    width: 1440,
    height: 940,
    minWidth: 900,
    minHeight: 620,
    show: false,
    backgroundColor: appearance.backgroundColor(),
    // Windows: native caption hidden, native caption buttons kept as an overlay.
    ...windowOptions(process.platform),
    webPreferences: {
      preload: path.join(__dirname, 'preload.cjs'),
      session: viewerSession,
      nodeIntegration: false,
      nodeIntegrationInWorker: false,
      nodeIntegrationInSubFrames: false,
      contextIsolation: true,
      sandbox: true,
      webSecurity: true,
      webviewTag: false,
      allowRunningInsecureContent: false,
      navigateOnDragDrop: false,
      spellcheck: false,
      devTools: false,
    },
  });
  const window = mainWindow;
  windowChrome = createWindowChrome({
    window, ipcMain, getMenu: () => Menu.getApplicationMenu(),
    store: createWindowStateStore(profile), enabled: process.platform === 'win32',
    // The page the main process itself loaded: a validated generated view (its
    // hash may change in place) or the first-run page when nothing is generated.
    isAllowedPage: (url) => current?.file ? policy.isAllowedNavigation(current.file, url) : url === current?.shell,
  });
  await windowChrome.restore();
  appearance.paintChrome();
  const fromSetup = (event, args) => args.length === 0 && current?.file === null &&
    mainWindow === window && !window.isDestroyed() &&
    event.sender === window.webContents && event.senderFrame === window.webContents.mainFrame &&
    event.senderFrame?.url === MISSING_URL;
  ipcMain.handle('tweakloom:startup:open-library-folder', (event, ...args) =>
    fromSetup(event, args) ? openLibraryFolder() : false);
  ipcMain.handle('tweakloom:startup:open-downloads', (event, ...args) =>
    fromSetup(event, args) ? requestNavigation(showDatapacks) : false);
  ipcMain.handle('tweakloom:startup:start-empty', (event, ...args) =>
    fromSetup(event, args) ? refreshLocalLibrary(true, { localOnly: true }) : 'failed');
  ipcMain.handle('tweakloom:startup:refresh-library', async (event, ...args) => {
    if (!fromSetup(event, args)) return 'failed';
    const result = await refreshLocalLibrary(true);
    if (result === 'view-failed') await reportLibraryRefresh(result);
    // The setup page's success copy confirms generation and offers a manual route.
    return result === 'view-failed' || result === 'superseded' ? 'done' : result;
  });
  // QA roots are native-only and ignored by prepared/package builds. No renderer
  // can supply discovery paths, registry keys, commands or arbitrary IPC names.
  let steamRoots;
  if (!app.isPackaged && process.env.TWEAKLOOM_WORKBENCH_TEST_STEAM_ROOTS !== undefined) {
    steamRoots = JSON.parse(process.env.TWEAKLOOM_WORKBENCH_TEST_STEAM_ROOTS);
    if (!Array.isArray(steamRoots) || steamRoots.length > 32 ||
        steamRoots.some((entry) => typeof entry !== 'string' || !path.isAbsolute(entry)))
      throw new Error('Invalid isolated Steam test roots');
  }
  datapacks = createDatapackHandler({
    root: path.dirname(workbenchRoot),
    discover: () => discoverInstalledGames({ steamRoots }),
    canApply: () => !libraryRefreshInProgress && !trainerQuitting &&
      !trainer?.state().mods?.some(mod => ['starting','ready','stopping','cleanup-required'].includes(mod.phase)),
  });
  const fromDownloads = event => current?.shell === DATAPACK_URL && mainWindow === window &&
    !window.isDestroyed() && event.sender === window.webContents &&
    event.senderFrame === window.webContents.mainFrame && event.senderFrame?.url === DATAPACK_URL;
  ipcMain.handle('tweakloom:datapacks:request', async (event, ...args) => {
    if (!fromDownloads(event) || args.length !== 1) return { ok: false, code: 'BAD_REQUEST' };
    return datapacks.handle(args[0]);
  });
  ipcMain.handle('tweakloom:datapacks:close', (event, ...args) =>
    fromDownloads(event) && !args.length && !datapacks.applying()
      ? requestNavigation(() => showView(policy.DEFAULT_VIEW)) : false);
  library = installLibraryIpc({ ipcMain, root: workbenchRoot,
    getWindow: () => mainWindow, getCurrentFile: () => current?.file,
    discover: () => discoverInstalledGames({ steamRoots }) });
  // Isolated Steam QA roots never observe this machine's running game.
  installRunningGameIpc({ ipcMain, root: workbenchRoot, getWindow: () => mainWindow,
    getCurrentFile: () => current?.file, read: steamRoots === undefined ? readRunningSteamApp
      : () => readRunningAppFile(process.env.TWEAKLOOM_WORKBENCH_TEST_RUNNING_APP_FILE) });
  const preferenceStore = createControlsStore(workbenchRoot);
  let trainerIpc;
  let savedPreferences = null;
  // policy's root owns generated pages (.workbench); native tools/data/app live
  // in its containing portable project, alongside that artifact directory.
  const prepareArtifacts = createNativePreparation({ root: path.dirname(workbenchRoot) });
  trainerShortcuts = createTrainerShortcuts({ root: path.dirname(workbenchRoot),
    getState: () => trainer?.state() || { phase:'idle',revision:0,ready:false,controls:[] },
    onTrigger: request => trainer.setValue(request),
    onTargetExit: ({generation}) => trainer.stopGeneration(generation) });
  // Added Lua trainers use the Lua host.
  const prepareOwnArtifacts = createOwnPreparation({ root: path.dirname(workbenchRoot) });
  // A Cheat Engine table runs in the owner's own Cheat Engine: the path they chose
  // (Trainers › Choose Cheat Engine…) first, then read-only install hints.
  let modsIpc = null;
  const prepareCeArtifacts = createCePreparation({ root: path.dirname(workbenchRoot),
    cheatEngine: async () => detectCheatEngine({ chosen: await modsIpc?.cheatEnginePath(), candidates: () => installHints() }) });
  // The group merges shortcuts across running trainers and tracks cleanup for each trainer.
  trainer = createTrainerGroup({ prepare: prepareArtifacts,
    // Added trainers under Trainers/<titleId>/<modId>/ use their format's runtime.
    // The store checks run consent against the exact files.
    prepareAdded: (titleId, variantId, modId, engine) => engine === 'own'
      ? prepareOwnArtifacts(titleId, variantId, { modId }) : engine === 'ce'
        ? prepareCeArtifacts(titleId, variantId, { modId }) : prepareArtifacts(titleId, variantId, { modId }),
    shortcuts: trainerShortcuts, timeoutMs: 30000,
    onChanged: (snapshot) => {
      trainerIpc?.publish(snapshot);
      // Stop, failure, store change and cleanup retire auto-repeat immediately.
      controlRepeat?.sync(snapshot, savedPreferences);
      controlsOverlay?.refresh().catch(() => {});
      if(!snapshot.ready || savedPreferences)
        trainerShortcuts.sync(snapshot,savedPreferences).catch(() => {});
    },
  });
  let controlsIpc = null;
  // Main-process timer for one-shot controls; uses the same setValue path as Run.
  controlRepeat = createControlRepeat({ controller: trainer, onChanged: (status) => {
    controlsIpc?.publishAutoRepeat(status);
    controlsOverlay?.refresh().catch(() => {});
  } });
  const startGame = createGameLauncher({ root: path.dirname(workbenchRoot),
    discover: () => discoverInstalledGames({ steamRoots }), openExternal: url => shell.openExternal(url) });
  trainerIpc = installTrainerIpc({ startGame, ipcMain, root: workbenchRoot,
    getMainWindow: () => mainWindow, getCurrentFile: () => current?.file, controller: trainer,
    canStart: () => !datapacks?.applying(),
    getOverlayWindow: () => controlsOverlay?.getWindow(),
    canOverlaySet: (id) => Boolean(controlsOverlay?.acceptsControl(id)) });
  const shortcutTestingDisabled = !app.isPackaged &&
    process.env.TWEAKLOOM_WORKBENCH_TEST_DISABLE_GLOBAL_SHORTCUTS === '1';
  const controlsShortcut = createOverlayShortcut({ globalShortcut, disabled: shortcutTestingDisabled,
    showOverlay: () => controlsOverlay.toggle() });
  cleanupGlobalShortcut = () => controlsShortcut.cleanup();
  controlsOverlay = createControlsOverlay({
    BrowserWindow, screen, session, getMainWindow: () => mainWindow, store: preferenceStore,
    preload: path.join(__dirname, 'overlay-preload.cjs'),
    isShortcutRegistered: () => Boolean(controlsShortcut.getRegistered()),
    trainerState: () => trainer.state(),
    autoRepeatState: () => controlRepeat.status(),
    fullscreenState: () => readFullscreenState(),
  });
  const configureGlobalShortcut = async (providedSnapshot) => {
    try { controlsShortcut.configure(providedSnapshot ?? await preferenceStore.preferences()); }
    catch { controlsShortcut.cleanup(); }
  };
  const projectRoot = path.dirname(workbenchRoot);
  const catalogTool = createCatalogTool(projectRoot);
  // The generated library page, as the library channels validate it.
  const libraryPage = catalogGuard({ root: workbenchRoot, getWindow: () => mainWindow,
    getCurrentFile: () => current?.file });
  const libraryBrowser = libraryPage.browser;
  ipcMain.handle('tweakloom:library:add-game', async (event, name, ...args) => {
    if (args.length || !libraryPage.allowed(event) || typeof name !== 'string' ||
        !name.trim() || Buffer.byteLength(name) > 400 || /[\p{C}\p{Zl}\p{Zp}]/u.test(name)) return 'name-invalid';
    try { if (await policy.viewFile(workbenchRoot, 'catalog') !== libraryBrowser) return 'game-failed'; }
    catch { return 'game-failed'; }
    if (!libraryPage.allowed(event)) return 'game-failed';
    return refreshLocalLibrary(false, { gameName: name });
  });
  controlsIpc = installControlsIpc({
    ipcMain, root: workbenchRoot, getMainWindow: () => mainWindow,
    getCurrentFile: () => current?.file, getOverlayWindow: () => controlsOverlay.getWindow(),
    store: preferenceStore, layoutsStore: createLayoutsStore(workbenchRoot),
    autoRepeatState: () => controlRepeat.status(),
    overlayAcceptsRepeat: (id) => Boolean(controlsOverlay?.acceptsRepeat(id)),
    showOverlay: (payload) => controlsOverlay.show(payload),
    hideOverlay: () => controlsOverlay.hide(),
    overlayDisplays: () => controlsOverlay.displays(),
    // The library page as it is now, reloaded; any other view supersedes it.
    reloadLibrary: () => enqueueNavigation(() => current?.file && current.file === libraryBrowser
      ? reloadCurrent() : 'superseded'),
    // Same refresh as the View menu. A running sync is reported on the page;
    // other failures keep the menu's native explanation.
    refreshLibrary: async () => {
      const result = await refreshLocalLibrary(false);
      if (['partial', 'failed', 'view-failed', 'map-fallback'].includes(result)) await reportLibraryRefresh(result);
      return result;
    },
    // Setup files: the user picks the file in a native dialog; the page never sees a path.
    exportSetup: async (document) => {
      const window = mainWindow;
      if (!window || window.isDestroyed()) return 'failed';
      const choice = await dialog.showSaveDialog(window, { title: 'Export setup',
        defaultPath: path.join(app.getPath('documents'), `${document.game.id}.tweakloom-setup.json`),
        filters: [{ name: 'Tweakloom setup', extensions: ['json'] }] });
      if (choice.canceled || !choice.filePath) return 'cancelled';
      try {
        await fs.promises.writeFile(choice.filePath, JSON.stringify(document, null, 2) + '\n', 'utf8');
        return 'saved';
      } catch { return 'failed'; }
    },
    importSetup: async () => {
      const window = mainWindow;
      if (!window || window.isDestroyed()) return { ok: false, code: 'READ_FAILED' };
      const choice = await dialog.showOpenDialog(window, { title: 'Import setup', properties: ['openFile'],
        filters: [{ name: 'Tweakloom setup', extensions: ['json'] }] });
      if (choice.canceled || !choice.filePaths?.length) return { ok: false, code: 'CANCELLED' };
      let text;
      try {
        const file = choice.filePaths[0];
        const info = await fs.promises.stat(file);
        if (!info.isFile() || info.size > SETUP_MAX_BYTES) return { ok: false, code: 'SETUP_INVALID' };
        text = await fs.promises.readFile(file, 'utf8');
      } catch { return { ok: false, code: 'READ_FAILED' }; }
      if (Buffer.byteLength(text) > SETUP_MAX_BYTES) return { ok: false, code: 'SETUP_INVALID' };
      try { return { ok: true, setup: JSON.parse(text.replace(/^\uFEFF/, '')) }; }
      catch { return { ok: false, code: 'SETUP_INVALID' }; }
    },
    beforeUpdated: async (command) => {
      const native = trainer.state();
      const active = native.ready || native.cleanup?.required || ['starting','stopping','cleanup-required'].includes(native.phase);
      if (active && command?.kind === 'variant' && command.titleId === native.titleId
          && command.value !== native.variantId) {
        const stopped = await trainer.stop();
        if(stopped.cleanup?.required || !['closed','idle'].includes(stopped.phase))
          throw new Error('Trainer cleanup must finish before changing game store');
      }
    },
    onUpdated: async (snapshot, command) => {
      savedPreferences = snapshot;
      // An explicit auto-repeat choice also resumes a control paused by rejections.
      controlRepeat.sync(trainer.state(), snapshot,
        command.kind === 'auto-repeat' ? { restart: command.id } : undefined);
      if (command.kind === 'variant') controlsOverlay.clearForTitle(command.titleId);
      await configureGlobalShortcut(snapshot);
      await controlsOverlay.refresh();
      await trainerShortcuts.sync(trainer.state(),snapshot);
    },
  });
  // People add trainers under Trainers/<titleId>/<modId>/ beside Tweakloom.exe.
  // Launch-only programs start detached beside the game, through the Windows shell
  // when they ask for administrator rights; Tweakloom never elevates itself.
  const launchOnly = createLaunchOnly({ root: projectRoot, openProgram: (file) => shell.openPath(file) });
  modsIpc = installModsIpc({ ipcMain, root: workbenchRoot, projectRoot, getMainWindow: () => mainWindow,
    verifyCheatEngine: (file) => detectCheatEngine({ chosen: file }),
    launchProgram: (titleId, modId) => launchOnly.launch(titleId, modId),
    showSaveDialog: (window, options) => dialog.showSaveDialog(window, options),
    documentsPath: () => app.getPath('documents'),
    createWatcher: (options) => createModWatcher(options),
    openInEditor: (file) => openSourceInEditor(file),
    getCurrentFile: () => current?.file, runTool: catalogTool,
    showOpenDialog: (window, options) => dialog.showOpenDialog(window, options),
    openPath: (folder) => shell.openPath(folder) });
  preferenceStore.preferences().then(async snapshot => {
    savedPreferences = snapshot;
    controlRepeat.sync(trainer.state(), snapshot);
    await configureGlobalShortcut(snapshot);
    await trainerShortcuts.sync(trainer.state(),snapshot);
  }).catch(() => {});
  app.on('will-quit', cleanupGlobalShortcut);
  app.on('will-quit', () => modsIpc?.close());
  window.webContents.setWindowOpenHandler(() => ({ action: 'deny' }));
  // The generated pages set their own document.title; the status line wins.
  window.on('page-title-updated', (event) => event.preventDefault());
  for (const eventName of ['will-attach-webview', 'will-redirect'])
    window.webContents.on(eventName, (event) => event.preventDefault());
  // Cancel renderer navigations first. Only a validated generated catalog/map
  // can be loaded again by the main process; subframes never choose a page.
  window.webContents.on('will-frame-navigate', (event) => {
    event.preventDefault();
    if (event.isMainFrame && current?.file && event.url.startsWith('file:'))
      requestNavigation(() => navigateCatalog(event.url));
  });
  // The dashboard navigates by hash; anything else stays put.
  window.webContents.on('will-navigate', (event, url) => {
    if (!current?.file || !policy.isAllowedNavigation(current.file, url)) event.preventDefault();
  });
  window.webContents.on('did-navigate-in-page', (_event, url, isMainFrame) => {
    if (!isMainFrame || !current?.file || !policy.isAllowedNavigation(current.file, url)) return;
    const fragment = new URL(url).hash.slice(1);
    if (current.fragment !== fragment) navigationRevision += 1;
    current.fragment = fragment;
    current.viewId = policy.navigationView(workbenchRoot, current);
    current.title = titleFor(current, current.status);
    if (!window.isDestroyed()) setWindowTitle(window, current.title);
  });
  window.once('ready-to-show', () => {
    if (!window.isDestroyed()) window.show();
  });
  window.on('closed', () => {
    if (mainWindow === window) {
      mainWindow = null;
      controlsOverlay?.destroy();
    }
  });

  const initialView = policy.initialView(process.argv);
  await enqueueNavigation(() => (initialView === 'downloads' ? showDatapacks() : showView(initialView))
    .catch((error) => startupFailure(error instanceof Error ? error.message : error)));
  app.on('activate', () => {
    if (mainWindow && !mainWindow.isDestroyed()) mainWindow.focus();
  });
}

app.on('window-all-closed', () => {
  if (process.platform !== 'darwin') app.quit();
});
app.on('before-quit', (event) => {
  if (datapacks?.busy()) {
    event.preventDefault();
    if (!waitingForDownloadsOnQuit) {
      waitingForDownloadsOnQuit = true;
      datapacks.cancel();
      void datapacks.idle().then(() => app.quit());
    }
    return;
  }
  controlRepeat?.dispose(); // No repeat may start while the trainer shuts down.
  if (trainerQuitting || !trainer) return;
  event.preventDefault();
  trainerQuitting = true;
  trainer.shutdown().catch(() => {}).finally(async () => {
    await trainerShortcuts?.close().catch(() => {});
    app.quit();
  });
});
start().catch((error) => startupFailure(error instanceof Error ? error.message : error));
