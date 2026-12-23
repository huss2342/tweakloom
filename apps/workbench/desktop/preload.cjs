'use strict';

// Sandboxed preload: no renderer Node, paths, arbitrary channels or IPC events.
const { contextBridge, ipcRenderer, webUtils } = require('electron');

// Title bar strip for the hidden Windows caption (see desktop/window-chrome.cjs).
// Built here, in the isolated world, with DOM APIs only. The page gets no
// window API, and page-dispatched (untrusted) clicks are ignored.
const WINDOW_CHANNELS = Object.freeze({ state: 'tweakloom:window:state', pin: 'tweakloom:window:pin',
  menu: 'tweakloom:window:menu', changed: 'tweakloom:window:changed' });
const SVG_NS = 'http://www.w3.org/2000/svg';
const MARK_PATHS = Object.freeze([
  'M7 5h10v10h16v9H17v11a4 4 0 0 0 4 4h12v9H21C12 48 7 43 7 35V24H0v-9h7V5Z', 'M23 0h10v9H23z']);

function windowState(value) {
  return !!value && typeof value === 'object' && !Array.isArray(value) &&
    ['pinned', 'fullscreen', 'maximized', 'focused'].every((key) => typeof value[key] === 'boolean') &&
    typeof value.title === 'string' && value.title.length <= 256;
}

function installTitleBar() {
  if (typeof document === 'undefined') return; // No DOM (for example a script-only host).
  const icon = (viewBox, paths) => {
    const svg = document.createElementNS(SVG_NS, 'svg');
    svg.setAttribute('viewBox', viewBox);
    svg.setAttribute('aria-hidden', 'true');
    svg.setAttribute('focusable', 'false');
    for (const [d, className] of paths) {
      const path = document.createElementNS(SVG_NS, 'path');
      path.setAttribute('d', d);
      if (className) path.setAttribute('class', className);
      svg.append(path);
    }
    return svg;
  };
  const button = (id, label, svg) => {
    const node = document.createElement('button');
    node.type = 'button';
    node.id = id;
    node.setAttribute('aria-label', label);
    node.append(svg);
    return node;
  };
  let parts = null;
  const render = (state) => {
    if (!parts || !windowState(state)) return;
    parts.title.textContent = state.title;
    parts.pin.setAttribute('aria-pressed', state.pinned ? 'true' : 'false');
    parts.pin.title = state.pinned ? 'Stop keeping on top (Ctrl+Shift+T)' : 'Keep on top (Ctrl+Shift+T)';
    parts.root.dataset.focused = state.focused ? 'true' : 'false';
    parts.root.dataset.maximized = state.maximized ? 'true' : 'false';
    document.documentElement.setAttribute('data-tl-titlebar', state.fullscreen ? 'fullscreen' : 'on');
  };
  const build = async () => {
    let state;
    try { state = await ipcRenderer.invoke(WINDOW_CHANNELS.state); }
    catch { return; } // Denied or unavailable: the page keeps its full height.
    if (!windowState(state) || !document.documentElement || document.getElementById('tl-titlebar')) return;
    const root = document.createElement('div');
    root.id = 'tl-titlebar';
    root.setAttribute('role', 'region');
    root.setAttribute('aria-label', 'Title bar');
    const menu = button('tl-titlebar-menu', 'Menu', icon('0 0 16 16', [['M3 4.5h10M3 8h10M3 11.5h10']]));
    menu.setAttribute('aria-haspopup', 'menu');
    menu.title = 'Menu (Alt)';
    const mark = document.createElement('span');
    mark.id = 'tl-titlebar-mark';
    mark.append(icon('0 0 40 48', MARK_PATHS.map((d) => [d])));
    const title = document.createElement('span');
    title.id = 'tl-titlebar-title';
    const pin = button('tl-titlebar-pin', 'Keep on top', icon('0 0 16 16', [
      ['M6.25 2.5h3.5v3.4L12 9.5H4l2.25-3.6Z', 'tl-pin-body'], ['M5 2.5h6M8 9.5v4.25']]));
    root.append(menu, mark, title, pin);
    parts = { root, title, pin };
    menu.addEventListener('click', (event) => {
      if (event.isTrusted) ipcRenderer.invoke(WINDOW_CHANNELS.menu).catch(() => {});
    });
    pin.addEventListener('click', (event) => {
      if (!event.isTrusted) return;
      ipcRenderer.invoke(WINDOW_CHANNELS.pin, pin.getAttribute('aria-pressed') !== 'true').then(render, () => {});
    });
    ipcRenderer.on(WINDOW_CHANNELS.changed, (_event, next) => render(next));
    render(state);
    // After <body>: page scripts that rebuild body content leave it alone, and
    // the strip follows the page (and its skip link) in tab order.
    document.documentElement.append(root);
  };
  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', build, { once: true });
  else build();
}

// App-wide theme (see desktop/appearance.cjs). Read synchronously from the main
// process's memory so <html> carries data-tl-* before first paint; pages get a
// narrow get/set/onChanged bridge and never see a path or the store.
const APPEARANCE_CHANNELS = Object.freeze({ read: 'tweakloom:appearance:read',
  set: 'tweakloom:appearance:set', changed: 'tweakloom:appearance:changed',
  artAccent: 'tweakloom:appearance:art-accent' });
const APPEARANCE_TITLE_ID = /^[a-z0-9]+(?:-[a-z0-9]+)*$/;
const APPEARANCE_THEMES = Object.freeze(['tweakloom', 'midnight', 'light', 'ember', 'arctic']);
const APPEARANCE_ACCENTS = Object.freeze(['theme', 'mint', 'ice', 'violet', 'rose']);

function appearanceChoice(value) {
  if (!value || typeof value !== 'object' || Array.isArray(value) ||
      Object.keys(value).sort().join(',') !== 'accent,matchArt,theme' ||
      !APPEARANCE_THEMES.includes(value.theme) || !APPEARANCE_ACCENTS.includes(value.accent) ||
      typeof value.matchArt !== 'boolean') return null;
  return Object.freeze({ theme: value.theme, accent: value.accent, matchArt: value.matchArt });
}

function installAppearance() {
  if (typeof document === 'undefined') return;
  let choice = null;
  const listeners = new Set();
  const paint = (root) => {
    root.setAttribute('data-tl-theme', choice.theme);
    root.setAttribute('data-tl-accent', choice.accent);
    root.setAttribute('data-tl-art', choice.matchArt ? 'on' : 'off');
  };
  const apply = (value) => {
    const next = appearanceChoice(value);
    if (!next) return;
    choice = next;
    if (document.documentElement) paint(document.documentElement);
    else {
      // The preload can run before the parser creates <html>.
      const observer = new MutationObserver(() => {
        if (!document.documentElement) return;
        observer.disconnect();
        paint(document.documentElement);
      });
      observer.observe(document, { childList: true });
    }
    for (const listener of listeners) {
      try { listener(choice); } catch { /* a page callback cannot break the others */ }
    }
  };
  try { apply(ipcRenderer.sendSync(APPEARANCE_CHANNELS.read)); } catch { /* default theme */ }
  ipcRenderer.on(APPEARANCE_CHANNELS.changed, (_event, value) => apply(value));
  contextBridge.exposeInMainWorld('tweakloomAppearance', Object.freeze({
    get: (...args) => {
      if (args.length) throw new TypeError('get accepts no arguments');
      return Promise.resolve(choice);
    },
    set: (value, ...args) => {
      const next = args.length ? null : appearanceChoice(value);
      if (!next) throw new TypeError('set accepts one appearance object');
      return ipcRenderer.invoke(APPEARANCE_CHANNELS.set, { ...next });
    },
    // A game page's accent from its saved art: colors or null, never a path.
    artAccent: (id, ...args) => {
      if (args.length || typeof id !== 'string' || id.length > 100 || !APPEARANCE_TITLE_ID.test(id))
        throw new TypeError('artAccent accepts one stable title ID');
      return ipcRenderer.invoke(APPEARANCE_CHANNELS.artAccent, id);
    },
    onChanged: (callback) => {
      if (typeof callback !== 'function') throw new TypeError('Expected a callback');
      const listener = (value) => callback(value);
      listeners.add(listener);
      return () => { listeners.delete(listener); };
    },
  }));
}

if (process.isMainFrame) {
  installAppearance();
  installTitleBar();
  // The first-run page is served by main.cjs on its dedicated shell scheme only.
  if (globalThis.location?.protocol === 'tweakloom-shell:' && location.host === 'startup' &&
      location.pathname === '/missing.html') {
    contextBridge.exposeInMainWorld('tweakloomStartup', Object.freeze({
      openDownloads: () => ipcRenderer.invoke('tweakloom:startup:open-downloads'),
      startEmpty: (...args) => {
        if (args.length) throw new TypeError('startEmpty accepts no arguments');
        return ipcRenderer.invoke('tweakloom:startup:start-empty');
      },
      openLibraryFolder: (...args) => {
        if (args.length) throw new TypeError('openLibraryFolder accepts no arguments');
        return ipcRenderer.invoke('tweakloom:startup:open-library-folder');
      },
      refreshLocalLibrary: (...args) => {
        if (args.length) throw new TypeError('refreshLocalLibrary accepts no arguments');
        return ipcRenderer.invoke('tweakloom:startup:refresh-library');
      },
    }));
  }
  if (globalThis.location?.protocol === 'tweakloom-shell:' && location.host === 'startup' &&
      location.pathname === '/datapacks.html') {
    contextBridge.exposeInMainWorld('tweakloomDatapacks', Object.freeze({
      request: value => ipcRenderer.invoke('tweakloom:datapacks:request', value),
      close: () => ipcRenderer.invoke('tweakloom:datapacks:close'),
    }));
  }
  const invokeTrainer=async(channel,...args)=>{
    try {return await ipcRenderer.invoke(channel,...args);}
    catch(cause) {
      const match=/\[TweakloomNative:([A-Z_]{1,64})\] ([^\r\n]{1,512})/.exec(String(cause?.message||''));
      // contextBridge also drops custom Error fields. Preserve the fixed marker
      // in message so the renderer can recover its public code without paths.
      const error=new Error(match?match[0]:'Native trainer request failed');
      if(match)error.code=match[1];
      throw error;
    }
  };
  contextBridge.exposeInMainWorld('tweakloomTrainer', Object.freeze({
    state: (...args) => {
      if (args.length) throw new TypeError('state accepts no arguments');
      return invokeTrainer('tweakloom:trainer:state');
    },
    start: (selection, ...args) => {
      if (args.length || !selection || typeof selection !== 'object' || Array.isArray(selection))
        throw new TypeError('start accepts one selection object');
      return invokeTrainer('tweakloom:trainer:start', selection);
    },
    startGame: (selection, ...args) => {
      if (args.length || !selection || typeof selection !== 'object' || Array.isArray(selection))
        throw new TypeError('startGame accepts one selection object');
      return invokeTrainer('tweakloom:trainer:start-game', selection);
    },
    setValue: (request, ...args) => {
      if (args.length || !request || typeof request !== 'object' || Array.isArray(request))
        throw new TypeError('setValue accepts one control object');
      return invokeTrainer('tweakloom:trainer:set-value', request);
    },
    // No argument stops every running mod of the game; { modId } stops that mod only.
    stop: (...args) => {
      if (args.length > 1 || (args.length && (!args[0] || typeof args[0] !== 'object' || Array.isArray(args[0]))))
        throw new TypeError('stop accepts no arguments or one trainer object');
      return args.length ? invokeTrainer('tweakloom:trainer:stop', args[0]) : invokeTrainer('tweakloom:trainer:stop');
    },
    onChanged: (callback) => {
      if (typeof callback !== 'function') throw new TypeError('Expected a callback');
      const listener = (_event, snapshot) => callback(snapshot);
      ipcRenderer.on('tweakloom:trainer:changed', listener);
      return () => ipcRenderer.removeListener('tweakloom:trainer:changed', listener);
    },
  }));
  contextBridge.exposeInMainWorld('tweakloomControls', Object.freeze({
    // One game's setup to or from a file the user picks; no path reaches the page.
    exportSetup: (document, ...args) => {
      if (args.length || !document || typeof document !== 'object' || Array.isArray(document))
        throw new TypeError('exportSetup accepts one setup document');
      return ipcRenderer.invoke('tweakloom:controls:export-setup', document);
    },
    importSetup: (...args) => {
      if (args.length) throw new TypeError('importSetup accepts no arguments');
      return ipcRenderer.invoke('tweakloom:controls:import-setup');
    },
    // The same refresh as View > Refresh local library; it waits for nothing and
    // reports a running library sync instead of reading beside it.
    refreshLibrary: (...args) => {
      if (args.length) throw new TypeError('refreshLibrary accepts no arguments');
      return ipcRenderer.invoke('tweakloom:controls:refresh-library');
    },
    // Reload the library page where it is now; no refresh runs.
    reloadLibrary: (...args) => {
      if (args.length) throw new TypeError('reloadLibrary accepts no arguments');
      return ipcRenderer.invoke('tweakloom:controls:reload-library');
    },
    preferences: (...args) => {
      if (args.length) throw new TypeError('preferences accepts no arguments');
      return ipcRenderer.invoke('tweakloom:controls:preferences');
    },
    update: (command, ...args) => {
      if (args.length || !command || typeof command !== 'object' || Array.isArray(command))
        throw new TypeError('update accepts one command object');
      return ipcRenderer.invoke('tweakloom:controls:update', command);
    },
    showOverlay: (payload, ...args) => {
      if (args.length || !payload || typeof payload !== 'object' || Array.isArray(payload))
        throw new TypeError('showOverlay accepts one payload object');
      return ipcRenderer.invoke('tweakloom:controls:show-overlay', payload);
    },
    hideOverlay: (...args) => {
      if (args.length) throw new TypeError('hideOverlay accepts no arguments');
      return ipcRenderer.invoke('tweakloom:controls:hide-overlay');
    },
    // Connected displays for "Show overlay on"; read-only.
    overlayDisplays: (...args) => {
      if (args.length) throw new TypeError('overlayDisplays accepts no arguments');
      return ipcRenderer.invoke('tweakloom:controls:overlay-displays');
    },
    onChanged: (callback) => {
      if (typeof callback !== 'function') throw new TypeError('Expected a callback');
      const listener = (_event, snapshot) => callback(snapshot);
      ipcRenderer.on('tweakloom:controls:changed', listener);
      return () => ipcRenderer.removeListener('tweakloom:controls:changed', listener);
    },
    // "My setup" and value presets, saved apart from preferences.
    layouts: (...args) => {
      if (args.length) throw new TypeError('layouts accepts no arguments');
      return ipcRenderer.invoke('tweakloom:controls:layouts');
    },
    updateLayout: (command, ...args) => {
      if (args.length || !command || typeof command !== 'object' || Array.isArray(command))
        throw new TypeError('updateLayout accepts one command object');
      return ipcRenderer.invoke('tweakloom:controls:layouts-update', command);
    },
    onLayoutsChanged: (callback) => {
      if (typeof callback !== 'function') throw new TypeError('Expected a callback');
      const listener = (_event, snapshot) => callback(snapshot);
      ipcRenderer.on('tweakloom:controls:layouts-changed', listener);
      return () => ipcRenderer.removeListener('tweakloom:controls:layouts-changed', listener);
    },
    // Read-only runtime status of main-process auto-repeat; choices are saved with update().
    autoRepeatState: (...args) => {
      if (args.length) throw new TypeError('autoRepeatState accepts no arguments');
      return ipcRenderer.invoke('tweakloom:controls:auto-repeat-state');
    },
    onAutoRepeatChanged: (callback) => {
      if (typeof callback !== 'function') throw new TypeError('Expected a callback');
      const listener = (_event, status) => callback(status);
      ipcRenderer.on('tweakloom:controls:auto-repeat-changed', listener);
      return () => ipcRenderer.removeListener('tweakloom:controls:auto-repeat-changed', listener);
    },
  }));
  // Trainers people add to a game. A dropped file's path is resolved here, in the
  // isolated world, and goes straight to main: the page never sees it. Adds use
  // the one-time token a detection returned, never a path.
  const modArgs = (args, count, label) => {
    if (args.length !== count || !args.every((value) => typeof value === 'string'))
      throw new TypeError(label);
  };
  contextBridge.exposeInMainWorld('tweakloomMods', Object.freeze({
    list: (...args) => {
      modArgs(args, 1, 'list accepts a title ID');
      return ipcRenderer.invoke('tweakloom:mods:list', ...args);
    },
    pick: (...args) => {
      modArgs(args, 2, 'pick accepts a title ID and "file" or "folder"');
      return ipcRenderer.invoke('tweakloom:mods:pick', ...args);
    },
    detectDropped: (titleId, file, ...args) => {
      if (args.length || typeof titleId !== 'string' || !file || typeof file !== 'object')
        throw new TypeError('detectDropped accepts a title ID and one dropped file');
      // getPathForFile throws for anything that is not a real File from a drop.
      let source = '';
      try { source = webUtils.getPathForFile(file); } catch { source = ''; }
      if (!source) return Promise.resolve({ ok: false, code: 'MOD_PATH_INVALID' });
      return ipcRenderer.invoke('tweakloom:mods:detect-path', titleId, source);
    },
    add: (...args) => {
      modArgs(args, 2, 'add accepts a detection token and a name');
      return ipcRenderer.invoke('tweakloom:mods:add', ...args);
    },
    setup: (...args) => {
      modArgs(args, 2, 'setup accepts a title ID and a Trainers folder entry');
      return ipcRenderer.invoke('tweakloom:mods:setup', ...args);
    },
    rename: (...args) => {
      modArgs(args, 3, 'rename accepts a title ID, a trainer ID and a name');
      return ipcRenderer.invoke('tweakloom:mods:rename', ...args);
    },
    remove: (...args) => {
      modArgs(args, 2, 'remove accepts a title ID and a trainer ID');
      return ipcRenderer.invoke('tweakloom:mods:remove', ...args);
    },
    openFolder: (...args) => {
      if (![1, 2].includes(args.length) || !args.every((value) => typeof value === 'string'))
        throw new TypeError('openFolder accepts a title ID and an optional trainer ID');
      return ipcRenderer.invoke('tweakloom:mods:open-folder', ...args);
    },
    exportMod: (...args) => {
      modArgs(args, 2, 'exportMod accepts a title ID and a trainer ID');
      return ipcRenderer.invoke('tweakloom:mods:export', ...args);
    },
    copy: (...args) => {
      modArgs(args, 2, 'copy accepts a title ID and a trainer ID');
      return ipcRenderer.invoke('tweakloom:mods:copy', ...args);
    },
    // Code-first Lua: main watches the open game's Lua trainer folders and says which trainer changed.
    watch: (...args) => {
      modArgs(args, 1, 'watch accepts a title ID');
      return ipcRenderer.invoke('tweakloom:mods:watch', ...args);
    },
    unwatch: (...args) => {
      modArgs(args, 0, 'unwatch accepts no arguments');
      return ipcRenderer.invoke('tweakloom:mods:unwatch');
    },
    onChanged: (callback, ...args) => {
      if (args.length || typeof callback !== 'function') throw new TypeError('Expected a callback');
      const listener = (_event, change) => callback(change);
      ipcRenderer.on('tweakloom:mods:changed', listener);
      return () => ipcRenderer.removeListener('tweakloom:mods:changed', listener);
    },
    // An added trainer's mod.json (where its title is kept), in a text editor.
    openModFile: (...args) => {
      modArgs(args, 2, 'openModFile accepts a title ID and a trainer ID');
      return ipcRenderer.invoke('tweakloom:mods:open-mod-file', ...args);
    },
    review: (...args) => {
      modArgs(args, 2, 'review accepts a title ID and a trainer ID');
      return ipcRenderer.invoke('tweakloom:mods:review', ...args);
    },
    acknowledge: (...args) => {
      modArgs(args, 3, 'acknowledge accepts a title ID, a trainer ID and the reviewed hash');
      return ipcRenderer.invoke('tweakloom:mods:acknowledge', ...args);
    },
    overlaps: (...args) => {
      modArgs(args, 1, 'overlaps accepts a title ID');
      return ipcRenderer.invoke('tweakloom:mods:overlaps', ...args);
    },
    chooseCheatEngine: (...args) => {
      modArgs(args, 0, 'chooseCheatEngine accepts no arguments');
      return ipcRenderer.invoke('tweakloom:mods:choose-cheat-engine');
    },
    launch: (...args) => {
      modArgs(args, 2, 'launch accepts a title ID and a trainer ID');
      return ipcRenderer.invoke('tweakloom:mods:launch', ...args);
    },
  }));
  // The user's own alt names for games (desktop/game-aliases.cjs): { stableId: [names] }.
  contextBridge.exposeInMainWorld('tweakloomAliases', Object.freeze({
    all: (...args) => {
      if (args.length) throw new TypeError('all accepts no arguments');
      return ipcRenderer.invoke('tweakloom:aliases:read');
    },
    set: (id, names, ...args) => {
      if (args.length || typeof id !== 'string' || id.length > 100 || !/^[a-z0-9]+(?:-[a-z0-9]+)*$/.test(id)
          || !Array.isArray(names) || names.length > 12
          || !names.every((name) => typeof name === 'string' && name.length <= 160))
        throw new TypeError('set accepts a stable title ID and a list of up to 12 names');
      return ipcRenderer.invoke('tweakloom:aliases:set', id, [...names]);
    },
  }));
  let installationListeners = 0;
  let runningListeners = 0;
  contextBridge.exposeInMainWorld('tweakloomLibrary', Object.freeze({
    addGame: (name, ...args) => {
      if (args.length || typeof name !== 'string' || name.length > 200)
        throw new TypeError('addGame accepts a game name');
      return ipcRenderer.invoke('tweakloom:library:add-game', name);
    },
    installedGames: (...args) => {
      if (args.length) throw new TypeError('installedGames accepts no arguments');
      return ipcRenderer.invoke('tweakloom:installed-games:get');
    },
    onInstalledGamesChanged: (callback, onPending) => {
      if (typeof callback !== 'function' || (onPending !== undefined && typeof onPending !== 'function'))
        throw new TypeError('Expected callbacks');
      const listener = (_event, snapshot) => callback(snapshot);
      const pending = () => onPending();
      ipcRenderer.on('tweakloom:installed-games:changed', listener);
      if (onPending) ipcRenderer.on('tweakloom:installed-games:pending', pending);
      if (++installationListeners === 1) ipcRenderer.send('tweakloom:installed-games:observed', true);
      let subscribed = true;
      return () => {
        if (!subscribed) return;
        subscribed = false;
        ipcRenderer.removeListener('tweakloom:installed-games:changed', listener);
        if (onPending) ipcRenderer.removeListener('tweakloom:installed-games:pending', pending);
        if (--installationListeners === 0) ipcRenderer.send('tweakloom:installed-games:observed', false);
      };
    },
    runningGame: (...args) => {
      if (args.length) throw new TypeError('runningGame accepts no arguments');
      return ipcRenderer.invoke('tweakloom:running-game:get');
    },
    onRunningGameChanged: (callback, ...args) => {
      if (args.length || typeof callback !== 'function') throw new TypeError('Expected a callback');
      const listener = (_event, snapshot) => callback(snapshot);
      ipcRenderer.on('tweakloom:running-game:changed', listener);
      if (++runningListeners === 1) ipcRenderer.send('tweakloom:running-game:observed', true);
      let subscribed = true;
      return () => {
        if (!subscribed) return;
        subscribed = false;
        ipcRenderer.removeListener('tweakloom:running-game:changed', listener);
        if (--runningListeners === 0) ipcRenderer.send('tweakloom:running-game:observed', false);
      };
    },
  }));
}
