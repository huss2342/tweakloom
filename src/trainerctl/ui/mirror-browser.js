(() => {
'use strict';
const PAGE = 60;
const MAP_PAGE = 48;
// Search results: built tiles kept for reuse, and the longest a search waits for the art of
// the tiles on screen to decode before it shows names and art together.
const TILE_CACHE = 300;
const ART_WAIT_MS = 100;
const D = JSON.parse(document.getElementById('catalog-data').textContent);
const view = document.getElementById('view');
const heading = document.getElementById('page-title');
const pageHeader = heading.closest('.page-header');
const links = Array.from(document.querySelectorAll('[data-nav]'));
const byId = new Map(D.titles.map((row) => [row[0], row]));
const bridge = window.tweakloomLibrary;
// Generated installations belong to the machine which wrote the HTML. A live
// desktop bridge must never display those as claims about a copied workspace.
if (bridge) D.installed = [];
const installed = new Set((D.installed || []).map((game) => game.stable_id).filter(Boolean));
const scan = { pending: !!bridge, error: false, checked: null, started: 0, settledFrom: 0 };
let scanStarts = 0;
let localScanPending = false;
const state = { q: '', filter: 'all', page: 1, section: 'my-games' };
let currentRoute = route();
let returnList = null;
let redrawGames = null;
let updateInstalledView = null;
// Favorite games persist through the desktop preferences bridge only.
const preferences = window.tweakloomControls;
const canFavorite = !!preferences && typeof preferences.preferences === 'function'
  && typeof preferences.update === 'function';
const favoriteGames = new Set();
const favorite = { ready: false, revision: -1, pending: new Set(), error: '' };
// Steam's running app ID (desktop only); mapped to a title through D.installed.
const running = { appId: null, since: 0, rescanned: null };
const controlUI = window.TweakloomControlView.create(window.tweakloomControls, D, () => redrawGames?.());

const ICONS = {
  back: 'M19 12H5m6-6-6 6 6 6',
  open: 'M5 12h14m-6-6 6 6-6 6',
  search: 'M10.5 4a6.5 6.5 0 1 0 0 13 6.5 6.5 0 0 0 0-13Zm4.6 11.9 3.9 3.9',
  star: 'm12 3.6 2.6 5.3 5.8.8-4.2 4.1 1 5.8-5.2-2.7-5.2 2.7 1-5.8-4.2-4.1 5.8-.8Z',
  games: 'M7 7h10a3 3 0 0 1 3 2.5l1 7a2 2 0 0 1-3.4 1.7L15 16H9l-2.6 2.2A2 2 0 0 1 3 16.5l1-7A3 3 0 0 1 7 7Zm1 3v4m-2-2h4m6-1h.01M18 13h.01',
  map: 'M9 4 3 6v14l6-2 6 2 6-2V4l-6 2-6-2Zm0 0v14m6-12v14',
};

function svg(name, cls) {
  const node = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
  node.setAttribute('viewBox', '0 0 24 24');
  node.setAttribute('fill', 'none');
  node.setAttribute('stroke', 'currentColor');
  node.setAttribute('stroke-width', '1.5');
  node.setAttribute('stroke-linecap', 'round');
  node.setAttribute('stroke-linejoin', 'round');
  node.setAttribute('aria-hidden', 'true');
  if (cls) node.setAttribute('class', cls);
  const path = document.createElementNS('http://www.w3.org/2000/svg', 'path');
  path.setAttribute('d', ICONS[name] || ICONS.open);
  node.append(path);
  return node;
}

const el = (tag, cls, text) => {
  const node = document.createElement(tag);
  if (cls) node.className = cls;
  if (text !== undefined && text !== null) node.textContent = String(text);
  return node;
};
const asset = (rel) => (rel ? D.base + String(rel).split('/').map(encodeURIComponent).join('/') : '');
const fmt = (value) => Number(value || 0).toLocaleString('en-US');
const plural = (value, one, many) => fmt(value) + ' ' + (Number(value) === 1 ? one : (many || one + 's'));
const genreIds = (raw) => {
  let ids = [];
  try { ids = JSON.parse(raw || '[]'); } catch { ids = []; }
  return (Array.isArray(ids) ? ids : []).map(String);
};
const genreList = (raw) => genreIds(raw).filter((id) => Object.hasOwn(D.genres, id)).map((id) => D.genres[id]);
const mapsFor = (id) => Object.hasOwn(D.maps, id) ? D.maps[id] : [];
const datapackTrainers = new Set(Array.isArray(D.datapack_trainers) ? D.datapack_trainers : []);
const hasMods = (row) => row[6] > 0 || datapackTrainers.has(row[0]);
const hasMaps = (row) => mapsFor(row[0]).length > 0;
function contentType(row) {
  if (hasMods(row)) return hasMaps(row) ? 'mods-and-maps' : 'mods-only';
  return hasMaps(row) ? 'maps-only' : null;
}
const eligibleInstalled = () => (D.installed || []).filter((game) =>
  byId.has(game.stable_id) && contentType(byId.get(game.stable_id)));
const localGames = new Set((D.local_game_ids || []).filter((id) => byId.has(id)));
const myGameIds = () => new Set([...eligibleInstalled().map((game) => game.stable_id), ...localGames]);

function artFrame(cls, rel, label, fallbackClass, eager = false) {
  const frame = el('div', cls);
  const monogram = el('span', fallbackClass, label.slice(0, 2).toUpperCase());
  monogram.setAttribute('aria-hidden', 'true');
  frame.append(monogram);
  if (rel) {
    const img = el('img');
    // On screen at once: art already in memory is then ready before the tile is shown.
    img.loading = eager ? 'eager' : 'lazy';
    img.decoding = 'async';
    img.alt = '';
    img.addEventListener('error', () => img.remove(), { once: true });
    img.src = asset(rel);
    frame.append(img);
  }
  return frame;
}

// Steam portrait capsules the generator verified on disk. Only a validated stable ID
// and the generator's fixed folder/file names form the path; nothing else is trusted.
const portraitInfo = D.portraits && typeof D.portraits === 'object' && !Array.isArray(D.portraits) ? D.portraits : {};
const portraitIds = new Set(Array.isArray(portraitInfo.ids) && portraitInfo.dir === 'covers'
  && portraitInfo.file === 'library_600x900.jpg'
  ? portraitInfo.ids.filter((id) => typeof id === 'string' && /^[a-z0-9]+(?:-[a-z0-9]+)*$/.test(id) && byId.has(id))
  : []);
const portraitPath = (id) => portraitIds.has(id) ? 'covers/' + id + '/library_600x900.jpg' : '';

// Steam library hero (1920x620) and logo (640x360 transparent canvas), saved for installed
// games and verified by the generator; the same fixed-name rule as the portraits.
const libraryArt = D.library_art && typeof D.library_art === 'object' && !Array.isArray(D.library_art)
  && D.library_art.dir === 'covers' && D.library_art.hero === 'library_hero.jpg' && D.library_art.logo === 'logo.png'
  ? D.library_art : {};
const artIds = (list) => new Set(Array.isArray(list)
  ? list.filter((id) => typeof id === 'string' && /^[a-z0-9]+(?:-[a-z0-9]+)*$/.test(id) && byId.has(id)) : []);
const heroIds = artIds(libraryArt.heroes);
const logoIds = artIds(libraryArt.logos);
const heroPath = (id) => heroIds.has(id) ? 'covers/' + id + '/library_hero.jpg' : '';
const logoPath = (id) => logoIds.has(id) ? 'covers/' + id + '/logo.png' : '';

// "Match game art": an open game page borrows its accent from the game's saved art. The
// desktop app works the colors out from the stable ID (AA on every theme surface); the
// page checks their shape and swaps the warp tokens only while that game is open, only
// with the theme's own accent. Elsewhere, or with no answer, the theme accent stays.
const appearanceBridge = window.tweakloomAppearance;
const ACCENT_TOKENS = [['--tl-warp', 'warp'], ['--tl-warp-hover', 'hover'], ['--tl-warp-ink', 'ink']];
const gameAccents = new Map(); // stable ID -> accent; null while asked or when there is none
let accentGame = '';
const accentTokens = (value) => value && typeof value === 'object' && !Array.isArray(value)
  && Object.keys(value).sort().join(',') === 'hover,ink,warp'
  && ['warp', 'hover', 'ink'].every((key) => typeof value[key] === 'string' && /^#[0-9a-f]{6}$/.test(value[key]));
const accentShape = (value) => value && typeof value === 'object' && !Array.isArray(value)
  && Object.keys(value).sort().join(',') === 'dark,light' && accentTokens(value.dark) && accentTokens(value.light)
  ? value : null;
const hasSavedArt = (id) => heroIds.has(id) || portraitIds.has(id)
  || String(byId.get(id)?.[2] || '').startsWith('covers/' + id + '/');
function paintGameAccent() {
  const root = document.documentElement;
  const wanted = !!accentGame && root.getAttribute('data-tl-art') !== 'off'
    && (root.getAttribute('data-tl-accent') || 'theme') === 'theme';
  if (wanted && !gameAccents.has(accentGame) && hasSavedArt(accentGame)
      && typeof appearanceBridge?.artAccent === 'function') {
    const id = accentGame;
    gameAccents.set(id, null);
    Promise.resolve().then(() => appearanceBridge.artAccent(id)).then((value) => {
      gameAccents.set(id, accentShape(value));
      if (accentGame === id) paintGameAccent();
    }, () => {});
  }
  const accent = wanted ? gameAccents.get(accentGame) : null;
  const tokens = accent ? (root.getAttribute('data-tl-theme') === 'light' ? accent.light : accent.dark) : null;
  for (const [property, key] of ACCENT_TOKENS) {
    if (tokens) root.style.setProperty(property, tokens[key]);
    else root.style.removeProperty(property);
  }
  root.toggleAttribute('data-tl-game-accent', !!tokens);
}
function showGameAccent(id) {
  accentGame = id;
  paintGameAccent();
}
new MutationObserver(paintGameAccent).observe(document.documentElement,
  { attributes: true, attributeFilter: ['data-tl-theme', 'data-tl-accent', 'data-tl-art'] });

// Decorative artwork (blurred washes, thumbnails): the visible name always sits beside it.
function artImage(rel, cls, eager) {
  const img = el('img', cls);
  img.loading = eager ? 'eager' : 'lazy';
  img.decoding = 'async';
  img.alt = '';
  img.addEventListener('error', () => img.remove(), { once: true });
  img.src = asset(rel);
  return img;
}

// A 2:3 poster: the portrait capsule, else the header art letterboxed over a blur of
// itself, else the monogram. Each step falls back silently when a file fails to load.
// Posters load eagerly: a page holds at most PAGE local files, and lazy images that
// arrive after the Steam scan can wait for a scroll before Chromium fetches them.
function posterFrame(cls, id, cover, label, fallbackClass) {
  const frame = el('div', cls + ' is-portrait');
  const monogram = el('span', fallbackClass, label.slice(0, 2).toUpperCase());
  monogram.setAttribute('aria-hidden', 'true');
  frame.append(monogram);
  const letterbox = () => {
    if (!cover) return;
    const fill = artImage(cover, 'art-fill', true);
    const fit = el('img', 'art-fit');
    fit.loading = 'eager';
    fit.decoding = 'async';
    fit.alt = '';
    fit.addEventListener('error', () => {
      fill.remove();
      fit.remove();
      frame.classList.remove('is-letterbox');
    }, { once: true });
    fit.src = asset(cover);
    frame.classList.add('is-letterbox');
    frame.append(fill, fit);
  };
  const portrait = portraitPath(id);
  if (portrait) {
    const img = el('img');
    img.loading = 'eager';
    img.decoding = 'async';
    img.alt = '';
    img.addEventListener('error', () => {
      img.remove();
      letterbox();
    }, { once: true });
    img.src = asset(portrait);
    frame.append(img);
  } else letterbox();
  return frame;
}

const COPY = { games: 'Trainers', 'my-games': 'My Games', maps: 'Map Library', 'my-maps': 'My Maps' };

function route() {
  // location.hash keeps %3A encoded, so decode it: the dashboard links game routes as #game%3A<id>.
  let raw = location.hash.replace(/^#/, '');
  try { raw = decodeURIComponent(raw); } catch { /* malformed escape, use raw */ }
  if (raw.startsWith('game:')) {
    const [id, tab, from] = raw.slice(5).split(':');
    return { name: 'game', id, tab, from };
  }
  if (raw === 'maps') return { name: 'maps', key: 'maps' };
  if (raw === 'my-maps') return { name: 'my-maps', key: 'my-maps' };
  if (raw === 'games') return { name: 'home', key: 'games' };
  return { name: 'my-games', key: 'my-games' };
}

function setHeading(title, key) {
  heading.textContent = title;
  document.title = title + ' — Tweakloom';
  document.getElementById('breadcrumb-current').textContent = title;
  links.forEach((link) => {
    if (link.hash === '#' + key) link.setAttribute('aria-current', 'page');
    else link.removeAttribute('aria-current');
  });
}

function scanControls() {
  const wrap = el('div', 'scan-controls');
  const note = el('p', 'scan-note');
  note.setAttribute('role', 'status');
  wrap.append(note);
  const button = bridge ? el('button', 'button ghost', 'Rescan installed games') : null;
  if (button) {
    button.id = 'refresh-installed';
    button.type = 'button';
    button.addEventListener('click', () => {
      if (!scan.pending) void refreshInstalled();
    });
    wrap.append(button);
  }
  function update() {
    note.dataset.state = scan.error ? 'error' : scan.pending ? 'pending' : 'ready';
    const message = bridge
      ? scan.pending ? 'Checking Steam…'
        : scan.error ? 'Steam scan failed. Scan again.' : 'Steam scan complete'
      : 'Saved Steam library';
    if (note.textContent !== message) note.textContent = message;
    if (scan.checked && !scan.pending) note.title = scan.checked;
    else note.removeAttribute('title');
    button?.setAttribute('aria-disabled', String(scan.pending));
  }
  return { wrap, update };
}

function beginInstalledScan() {
  scan.pending = true;
  scan.error = false;
  scan.started = ++scanStarts;
  updateInstalledView?.(false);
}

async function refreshInstalled() {
  localScanPending = true;
  beginInstalledScan();
  let result;
  try {
    result = await bridge.installedGames();
  } catch {
    result = null;
  }
  localScanPending = false;
  settleInstalled(result);
}

function settleInstalled(result) {
  try {
    if (!result || result.complete !== true || !Array.isArray(result.games)) throw new Error('Incomplete scan');
    const key = (name) => name.normalize('NFKC').toLowerCase().replace(/[^\p{L}\p{N}]/gu, '');
    const names = new Map();
    const managed = new Set(Array.isArray(D.datapack_titles) ? D.datapack_titles : []);
    const managedIds = new Map();
    D.titles.forEach(row => {
      if (localGames.has(row[0])) return;
      if (managed.has(row[0])) {
        for (const id of D.steam_app_ids?.[row[0]] || []) {
          if (typeof id !== 'string' || !/^[1-9][0-9]{0,9}$/.test(id)) continue;
          managedIds.set(id, managedIds.has(id) && managedIds.get(id) !== row[0] ? null : row[0]);
        }
        return;
      }
      const normalized = key(row[1]);
      names.set(normalized, [...(names.get(normalized) || []), row[0]]);
    });
    const seen = new Set();
    const games = [];
    for (const game of result.games) {
      if (!game || typeof game.app_id !== 'string' || !/^\d{1,10}$/.test(game.app_id)
          || typeof game.name !== 'string' || !game.name.trim() || game.name.length > 500
          || game.store !== 'Steam') throw new Error('Invalid installation metadata');
      if (seen.has(game.app_id)) continue;
      seen.add(game.app_id);
      const matches = names.get(key(game.name)) || [];
      const stableId = managedIds.has(game.app_id) ? managedIds.get(game.app_id)
        : (matches.length === 1 ? matches[0] : null);
      games.push({ app_id: game.app_id, name: game.name, store: game.store, stable_id: stableId });
    }
    D.installed = games;
    scan.checked = typeof result.checked_utc === 'string' ? result.checked_utc.slice(0, 40) : null;
    scan.error = false;
  } catch {
    D.installed = [];
    scan.checked = null;
    scan.error = true;
  }
  installed.clear();
  for (const game of D.installed) if (game.stable_id) installed.add(game.stable_id);
  scan.pending = false;
  scan.settledFrom = scan.started;
  updateInstalledCounts();
  updateInstalledView?.(true);
  checkRunningInstalled();
}

// Exact catalog Steam correlations, when the generator provides them. An app ID
// claimed by two titles is ambiguous (null) and falls back to the name match.
const steamTitles = new Map();
const steamIds = D.steam_app_ids;
if (steamIds && typeof steamIds === 'object' && !Array.isArray(steamIds)) {
  for (const [stableId, ids] of Object.entries(steamIds)) {
    if (!byId.has(stableId) || !Array.isArray(ids)) continue;
    for (const appId of ids) {
      if (typeof appId !== 'string' || !/^[1-9][0-9]{0,9}$/.test(appId)) continue;
      steamTitles.set(appId, steamTitles.has(appId) && steamTitles.get(appId) !== stableId ? null : stableId);
    }
  }
}

function runningId() {
  if (!running.appId) return null;
  const exact = steamTitles.get(running.appId);
  if (exact) return exact;
  const game = (D.installed || []).find((entry) => entry.app_id === running.appId && entry.stable_id);
  return game && byId.has(game.stable_id) ? game.stable_id : null;
}

function applyRunning(snapshot) {
  const value = snapshot && typeof snapshot === 'object' ? snapshot.app_id : null;
  const next = typeof value === 'string' && /^[1-9][0-9]{0,9}$/.test(value) ? value : null;
  if (next === running.appId) return;
  running.appId = next;
  // A scan already in flight counts as fresh for this game; an earlier one does not.
  running.since = scan.pending ? scanStarts : scanStarts + 1;
  checkRunningInstalled();
  redrawGames?.();
}

// A running Steam game missing from the installed list gets one rescan.
function checkRunningInstalled() {
  const id = running.appId;
  if (!id || !bridge || scan.pending || running.rescanned === id || scan.settledFrom >= running.since
      || (D.installed || []).some((game) => game.app_id === id)) return;
  running.rescanned = id;
  void refreshInstalled();
}

function applyGamePreferences(snapshot) {
  if (!snapshot || typeof snapshot !== 'object' || snapshot.schema !== 1
      || !Number.isSafeInteger(snapshot.revision) || snapshot.revision < 0)
    throw new Error('Invalid preference snapshot');
  if (favorite.ready && snapshot.revision <= favorite.revision) return;
  const ids = snapshot.favoriteGames === undefined ? [] : snapshot.favoriteGames;
  if (!Array.isArray(ids) || ids.length > 1000 || !ids.every((id) => typeof id === 'string'
      && id.length <= 128 && /^[a-z0-9]+(?:-[a-z0-9]+)*$/.test(id))) throw new Error('Invalid favorite games');
  const changed = !favorite.ready || ids.length !== favoriteGames.size || ids.some((id) => !favoriteGames.has(id));
  favoriteGames.clear();
  ids.forEach((id) => favoriteGames.add(id));
  favorite.revision = snapshot.revision;
  if (!favorite.ready) favorite.error = ''; // a valid snapshot recovers from an unreadable start
  favorite.ready = true;
  if (changed) redrawGames?.();
}

async function toggleFavoriteGame(id) {
  if (!favorite.ready || favorite.pending.has(id)) return;
  favorite.pending.add(id);
  favorite.error = '';
  redrawGames?.();
  try {
    applyGamePreferences(await preferences.update({ kind: 'favorite-game', titleId: id,
      value: !favoriteGames.has(id) }));
  } catch (failure) {
    const committed = String(failure?.message || failure).includes('Preferences saved;');
    favorite.error = committed ? 'Favorite saved, but this view could not confirm it. Reload to check.'
      : 'Favorite could not be saved. Try again.';
  } finally {
    favorite.pending.delete(id);
    redrawGames?.();
  }
}

function favoriteButton(id, name, cls, withText) {
  const button = el('button', 'favorite-game ' + cls);
  button.type = 'button';
  button.dataset.focusKey = 'favorite-game:' + id;
  button.setAttribute('aria-label', 'Favorite ' + name);
  button.setAttribute('aria-pressed', String(favoriteGames.has(id)));
  if (!favorite.ready || favorite.pending.has(id)) button.setAttribute('aria-disabled', 'true');
  button.append(svg('star', 'favorite-icon'));
  if (withText) button.append(el('span', 'favorite-text', 'Favorite'));
  button.addEventListener('click', () => void toggleFavoriteGame(id));
  return button;
}

function favoriteFeedback() {
  const note = el('p', 'favorite-feedback');
  note.id = 'favorite-feedback';
  note.setAttribute('role', 'status');
  return {
    note,
    update() { if (note.textContent !== favorite.error) note.textContent = favorite.error; },
  };
}

function updateInstalledCounts() {
  for (const [route, count] of [['my-games', myGameIds().size], ['my-maps',
    [...installed].reduce((total, id) => total + mapsFor(id).length, 0)]]) {
    const node = document.querySelector('[data-nav][href="#' + route + '"] .nav-count');
    if (node) node.textContent = fmt(count);
  }
}

function searchField(id, labelText, placeholder, value, onInput) {
  const field = el('div', 'field');
  const label = el('label', '', labelText);
  label.htmlFor = id;
  const wrap = el('div', 'input-wrap');
  wrap.append(svg('search'));
  const input = el('input');
  input.type = 'search';
  input.id = id;
  input.placeholder = placeholder;
  input.autocomplete = 'off';
  input.value = value || '';
  wrap.append(input);
  field.append(label, wrap);
  input.addEventListener('input', () => onInput(input.value));
  return field;
}

const CONTENT_LABELS = {
  'mods-only': 'Trainers only', 'maps-only': 'Maps only', 'mods-and-maps': 'Trainers and maps',
};
const STORE_NAMES = new Map(Object.entries({ steam: 'Steam', epic: 'Epic Games', gog: 'GOG',
  xbox: 'Xbox', windows: 'Microsoft Store', origin: 'EA', uplay: 'Ubisoft' }));
const FAVORITE_FILTER = canFavorite ? [['favorites', 'Favorites']] : [];
const MOD_FILTERS = [['all', 'All games'], ...FAVORITE_FILTER, ['mods', 'With trainers'],
  ['installed', 'Installed games'], ['maps', 'With maps']];
const MY_GAME_FILTERS = [['all', 'All games'], ...FAVORITE_FILTER, ...Object.entries(CONTENT_LABELS)];

function filterField(mine, redraw) {
  const field = el('div', 'field');
  const label = el('label', '', 'Show');
  label.htmlFor = 'content-filter';
  const select = el('select');
  select.id = 'content-filter';
  (mine ? MY_GAME_FILTERS : MOD_FILTERS).forEach(([value, text]) => {
    const option = el('option', null, text);
    option.value = value;
    option.selected = state.filter === value;
    select.append(option);
  });
  const ids = mine ? [] : Object.keys(D.genres);
  if (ids.length) {
    const group = el('optgroup');
    group.label = 'Genre';
    ids.sort((a, b) => String(D.genres[a]).localeCompare(String(D.genres[b]))).forEach((id) => {
      const option = el('option', null, D.genres[id]);
      option.value = 'genre:' + id;
      option.selected = state.filter === 'genre:' + id;
      group.append(option);
    });
    select.append(group);
  }
  select.addEventListener('change', () => {
    state.filter = select.value;
    state.page = 1;
    redraw();
  });
  field.append(label, select);
  return field;
}

function resultLine() {
  const line = el('div', 'result-line');
  const count = el('p', 'result-count');
  count.id = 'game-count';
  count.setAttribute('role', 'status');
  count.setAttribute('aria-live', 'polite');
  const reset = el('button', 'reset');
  reset.type = 'button';
  reset.id = 'reset-filters';
  reset.textContent = 'Reset filters';
  reset.hidden = true;
  reset.addEventListener('click', () => {
    state.q = '';
    state.filter = 'all';
    state.page = 1;
    render(false);
    document.getElementById('game-search').focus();
  });
  line.append(count, reset);
  return { line, count, reset };
}

function pageRange(total, size) {
  const pages = Math.max(1, Math.ceil(total / size));
  const page = Math.min(state.page, pages);
  if (!scan.pending || !['my-games', 'my-maps'].includes(state.section)) state.page = page;
  const start = (page - 1) * size;
  return { page, pages, start, end: Math.min(start + size, total), total };
}

function pager(targetId, label, redraw) {
  const bar = el('nav', 'pager');
  bar.setAttribute('aria-label', label + ' pages');
  const previous = el('button', 'button ghost', 'Previous page');
  const next = el('button', 'button ghost', 'Next page');
  const position = el('span', 'page-position');
  for (const [button, step] of [[previous, -1], [next, 1]]) {
    button.type = 'button';
    button.setAttribute('aria-controls', targetId);
    button.addEventListener('click', () => {
      state.page += step;
      redraw();
    });
  }
  bar.append(previous, position, next);
  return {
    bar,
    update({ page, pages }) {
      const focused = document.activeElement;
      const activeButton = focused === previous || focused === next ? focused : null;
      bar.hidden = pages === 1;
      previous.disabled = page === 1;
      next.disabled = page === pages;
      position.textContent = 'Page ' + fmt(page) + ' of ' + fmt(pages);
      if (activeButton?.disabled) {
        const other = activeButton === previous ? next : previous;
        (other.disabled ? document.getElementById('game-search') : other)?.focus();
      }
    },
  };
}

function resultText({ start, end, total, pages }, item) {
  return pages > 1 ? fmt(start + 1) + '–' + fmt(end) + ' of ' + plural(total, item)
    : plural(total, item) + ' shown';
}

function replaceResults(container, ...rows) {
  const focused = document.activeElement;
  const inside = container.contains(focused);
  const key = inside ? focused.dataset?.focusKey || null : null;
  const href = inside && !key ? focused.getAttribute('href') : null;
  container.replaceChildren(...rows);
  if (key || href) {
    const target = key
      ? Array.from(container.querySelectorAll('[data-focus-key]')).find((node) => node.dataset.focusKey === key)
      : Array.from(container.querySelectorAll('a[href]')).find((link) => link.getAttribute('href') === href);
    (target || document.getElementById('game-search'))?.focus();
  }
}

function sameRows(rows, previous) {
  return rows.length === previous.length && rows.every((row, i) => row === previous[i]);
}

// Search: the title, short names worked out from it ("gta" for Grand Theft Auto V), the
// built-in list (D.aliases, keyed by folded title) and the user's own alt names. Each title
// is folded once, on first use or while the page is idle, never per keystroke.
const ROMAN = /^(?=[ivx])x{0,2}(?:ix|iv|v?i{0,3})$/;
const ROMAN_VALUE = { i: 1, v: 5, x: 10 };
const romanNumber = (token) => {
  let total = 0;
  for (let k = 0; k < token.length; k++) {
    const value = ROMAN_VALUE[token[k]];
    total += value < (ROMAN_VALUE[token[k + 1]] || 0) ? -value : value;
  }
  return String(total);
};
const PLAIN_TEXT = /^[\x20-\x7e]*$/;
const ALIAS_GAP = '\u0001';
// Lower case, accents and punctuation gone, "&" read as "and", "40,000" as "40000".
function fold(text) {
  let value = String(text || '');
  const plain = PLAIN_TEXT.test(value);
  if (!plain) value = value.normalize('NFKD').replace(/\p{M}+/gu, '');
  value = value.toLowerCase().replace(/&/g, ' and ').replace(/['’]/g, '').replace(/(\d)[,.](?=\d{3}(?!\d))/g, '$1');
  return (plain ? value.replace(/[^a-z0-9]+/g, ' ') : value.replace(/[^\p{L}\p{N}]+/gu, ' ')).trim();
}
const numberToken = (token, index) => /^\d+$/.test(token) || (index > 0 && ROMAN.test(token));
// Roman numerals after the first word read as numbers: "grand theft auto v" -> "grand theft auto 5".
const numeric = (folded) => folded.split(' ').map((token, index) =>
  index > 0 && ROMAN.test(token) ? romanNumber(token) : token).join(' ');
const squash = (text) => text.replace(/ /g, '');
const EDITION_WORDS = [['game', 'of', 'the', 'year', 'edition'], ['goty', 'edition'], ['goty'], ['remastered'],
  ['remaster'], ['directors', 'cut'], ['hd'], ...['definitive', 'complete', 'deluxe', 'enhanced', 'special',
    'anniversary', 'legendary', 'ultimate', 'gold', 'standard', 'collectors', ''].map((word) =>
    word ? [word, 'edition'] : ['edition'])];
function withoutEdition(tokens) {
  for (let changed = true; changed;) {
    changed = false;
    for (const words of EDITION_WORDS) {
      if (tokens.length > words.length && words.every((word, k) => tokens[tokens.length - words.length + k] === word)) {
        tokens = tokens.slice(0, -words.length);
        changed = true;
      }
    }
  }
  return tokens;
}
// Initials of the main title (before ": " or " - "), with or without a leading "The", the
// edition words and the numbers: "Red Dead Redemption 2" -> RDR2, RDR; "Grand Theft Auto V"
// -> GTAV, GTA5, GTA. Two words at least, so a one-word title never gets a short name.
function autoAliases(name, add) {
  const main = fold(String(name).split(/\s*:\s|\s+[-–—]\s+/)[0]);
  const all = main ? main.split(' ') : [];
  for (const full of [all, withoutEdition(all)]) {
    for (const tokens of full[0] === 'the' && full.length > 2 ? [full, full.slice(1)] : [full]) {
      const kinds = tokens.map((token, index) => numberToken(token, index));
      if (kinds.filter((isNumber) => !isNumber).length < 2) continue;
      const last = kinds.lastIndexOf(true);
      const spell = (list, arabic) => list.map((token, index) => kinds[index]
        ? (arabic && ROMAN.test(token) && index > 0 ? romanNumber(token) : token) : token[0]).join('');
      for (const arabic of [true, false]) {
        add(spell(tokens, arabic));
        if (last >= 0) add(spell(tokens.slice(0, last + 1), arabic));
      }
      if (last >= 0 && kinds.slice(kinds.indexOf(true)).every(Boolean)) add(spell(tokens.filter((_, k) => !kinds[k]), true));
    }
  }
}
// The built-in list: { "<folded title or title start>": ["Short", ...] }, checked once.
const builtInAliases = new Map(); // first word -> [[key, names]]
if (D.aliases && typeof D.aliases === 'object' && !Array.isArray(D.aliases)) {
  for (const [key, names] of Object.entries(D.aliases).slice(0, 2000)) {
    if (typeof key !== 'string' || key.length > 120 || !key || key !== numeric(fold(key)) || !Array.isArray(names)
        || !names.length || names.length > 8 || !names.every((value) => typeof value === 'string'
          && value.length <= 32 && squash(numeric(fold(value))).length >= 2)) continue;
    const first = key.split(' ')[0];
    builtInAliases.set(first, [...(builtInAliases.get(first) || []), [key, names.slice()]]);
  }
}
const userAliases = new Map(); // stable ID -> the user's own alt names, as typed
// Each title row carries its folded forms and short names under a private key, built once:
// a lookup per row per keystroke must cost next to nothing at 20,000 titles.
const SEARCH = Symbol('search');
const forgetSearch = (id) => { const row = byId.get(id); if (row) row[SEARCH] = null; };
function searchEntry(row) {
  let entry = row[SEARCH];
  if (entry) return entry;
  const title = numeric(fold(row[1]));
  const aliases = new Map(); // squashed short name -> the name to show
  const add = (shown, key = squash(numeric(fold(shown)))) => {
    if (key.length >= 2 && key.length <= 40 && /\p{L}/u.test(key) && !aliases.has(key)) aliases.set(key, shown);
  };
  for (const name of userAliases.get(row[0]) || []) add(name);
  const words = title.split(' ');
  for (const [key, names] of builtInAliases.get(words[0]) || []) {
    if (title !== key && !title.startsWith(key + ' ')) continue;
    // A series name carries the number after it: "Battlefield 4" -> BF4, "... Black Ops III" -> BO3.
    const after = title.slice(key.length + 1).split(' ')[0];
    for (const name of names) {
      if (/^\d{1,4}$/.test(after)) add(name + after);
      add(name);
    }
  }
  autoAliases(row[1], (short) => add(short.toUpperCase(), short));
  // Every short name in one string, so "is or starts a short name" is a single test per title.
  const keys = aliases.size ? ALIAS_GAP + [...aliases.keys()].join(ALIAS_GAP) + ALIAS_GAP : '';
  entry = { title, squashed: squash(title), aliases, keys };
  row[SEARCH] = entry;
  return entry;
}
// The last word may still be half typed ("dead i" on the way to "dead island"), so it is
// also tried as typed, not read as a numeral.
function searchQuery(text) {
  const folded = fold(text);
  if (!folded) return null;
  const raw = text.trim().toLowerCase();
  const tokens = folded.split(' ');
  const forms = [numeric(folded), numeric(tokens.slice(0, -1).join(' ')) + (tokens.length > 1 ? ' ' : '') + tokens.at(-1)];
  return [...new Set(forms)].map((title) => {
    const squashed = squash(title);
    return { title, squashed, start: squashed.length >= 2 ? ALIAS_GAP + squashed : null,
      exact: ALIAS_GAP + squashed + ALIAS_GAP, words: title.includes(' ') ? title.split(' ') : null, raw };
  });
}
function searchMatch(row, queries) {
  const entry = searchEntry(row);
  let best = matchOne(row, entry, queries[0]);
  for (let k = 1; k < queries.length; k++) {
    const match = matchOne(row, entry, queries[k]);
    if (match && (!best || match.tier < best.tier)) best = match;
  }
  return best;
}
// Best first: 0 exact title, 1 exact short name, 2 title start, 3 short-name start, 4 anywhere.
// `alias` names the short name when only a short name matched. Most titles match nothing and
// leave after one or two substring tests.
const TIERS = [0, 1, 2, 3, 4].map((tier) => Object.freeze({ tier }));
function matchOne(row, entry, query) {
  const inTitle = entry.squashed.includes(query.squashed);
  const inKeys = query.start !== null && entry.keys.includes(query.start);
  if (!inTitle && !inKeys) {
    return row[0].includes(query.raw) || (query.words && query.words.every((word) => entry.title.includes(word)))
      ? TIERS[4] : null;
  }
  if (inTitle && (entry.title === query.title || entry.squashed === query.squashed)) return TIERS[0];
  if (inKeys && entry.keys.includes(query.exact)) return { tier: 1, alias: entry.aliases.get(query.squashed) };
  if (inTitle && (entry.title.startsWith(query.title) || entry.squashed.startsWith(query.squashed))) return TIERS[2];
  if (inKeys) {
    for (const [key, shown] of entry.aliases) if (key.startsWith(query.squashed)) return { tier: 3, alias: shown };
  }
  return TIERS[4];
}
// Fold the catalog in small slices while the page is idle, so the first search is instant.
function warmSearch(rows) {
  let next = 0;
  const idle = window.requestIdleCallback || ((work) => setTimeout(() => work({ timeRemaining: () => 8 }), 50));
  const slice = (deadline) => {
    while (next < rows.length && deadline.timeRemaining() > 1) {
      for (const stop = Math.min(rows.length, next + 200); next < stop; next++) searchEntry(rows[next]);
    }
    if (next < rows.length) idle(slice);
  };
  idle(slice);
}

// The user's own alt names come from the desktop bridge only; the page checks their shape.
const aliasBridge = window.tweakloomAliases;
const canAlias = !!aliasBridge && typeof aliasBridge.all === 'function' && typeof aliasBridge.set === 'function';
const MAX_USER_ALIASES = 12;
// Saves wait for the first read: a game's list is always replaced from the names already saved.
const aliasStatus = { ready: false, error: '' };
let aliasView = null; // the open game page's "Also known as" section
function applyUserAliases(snapshot) {
  if (!snapshot || typeof snapshot !== 'object' || Array.isArray(snapshot)) throw new Error('Invalid alt names');
  const next = new Map();
  for (const [id, names] of Object.entries(snapshot)) {
    if (!Array.isArray(names) || !names.length || names.length > MAX_USER_ALIASES
        || !names.every((name) => typeof name === 'string' && name.length >= 1 && name.length <= 40))
      throw new Error('Invalid alt names');
    if (byId.has(id)) next.set(id, names.slice());
  }
  for (const id of new Set([...userAliases.keys(), ...next.keys()])) forgetSearch(id);
  userAliases.clear();
  next.forEach((names, id) => userAliases.set(id, names));
}
// A short name as the search reads it: "GTA V", "gta-v" and "gtav" are the same name.
const aliasKey = (name) => squash(numeric(fold(name)));

// "Also known as" on a game's Details tab: the short names search already knows (read only)
// and, in the desktop app, the user's own, each removable, with a field to add one.
function aliasSection(row, onChange) {
  const [id, name] = row;
  const section = el('section', 'alias-section');
  const title = el('h2', '', 'Also known as');
  title.id = 'alias-heading';
  section.setAttribute('aria-labelledby', title.id);
  const known = el('p', 'alias-known');
  const list = el('ul', 'alias-list');
  list.setAttribute('aria-label', 'Your alt names for ' + name);
  const status = el('p', 'alias-status');
  status.setAttribute('role', 'status');
  section.append(title, known);
  let busy = false;
  let input = null;
  const own = () => userAliases.get(id) || [];
  const save = async (names, done) => {
    if (busy) return;
    if (!aliasStatus.ready) {
      status.textContent = aliasStatus.error || 'Your alt names are still loading. Try again in a moment.';
      return;
    }
    busy = true;
    section.setAttribute('aria-busy', 'true');
    try {
      applyUserAliases(await aliasBridge.set(id, names));
      status.textContent = done;
      onChange?.();
    } catch {
      status.textContent = 'Alt name could not be saved. Try again.';
    } finally {
      busy = false;
      section.removeAttribute('aria-busy');
      update();
    }
  };
  function update() {
    const mine = new Set(own().map(aliasKey));
    const builtIn = [...searchEntry(row).aliases].filter(([key]) => !mine.has(key)).map(([, shown]) => shown);
    known.textContent = builtIn.length ? 'Search also finds this game by ' + builtIn.slice(0, 8).join(', ') + '.'
      : 'Search finds this game by its name.';
    if (!canAlias) return;
    list.replaceChildren(...own().map((alias) => {
      const item = el('li', 'alias-chip');
      const remove = el('button', 'alias-remove', 'Remove');
      remove.type = 'button';
      remove.dataset.focusKey = 'alias-remove:' + alias;
      remove.setAttribute('aria-label', 'Remove alt name ' + alias);
      remove.addEventListener('click', () => void save(own().filter((value) => value !== alias), 'Removed “' + alias + '”.')
        .then(() => (list.querySelector('.alias-remove') || input)?.focus()));
      item.append(el('span', 'alias-name', alias), remove);
      return item;
    }));
    list.hidden = !own().length;
  }
  if (canAlias) {
    const form = el('form', 'alias-form');
    const field = el('div', 'field');
    const label = el('label', '', 'Add an alt name');
    label.htmlFor = 'alias-input';
    input = el('input');
    input.id = 'alias-input';
    input.type = 'text';
    input.autocomplete = 'off';
    input.maxLength = 40;
    input.placeholder = 'For example, a short name you search by';
    field.append(label, input);
    const add = el('button', 'button', 'Add');
    add.type = 'submit';
    form.append(field, add);
    form.addEventListener('submit', (event) => {
      event.preventDefault();
      const value = input.value.replace(/\s+/g, ' ').trim();
      const key = aliasKey(value);
      let problem = '';
      if (!value || !/[\p{L}\p{N}]/u.test(value) || /[\p{Cc}\p{Cf}]/u.test(value)) problem = 'Type a name with a letter or digit.';
      else if (value.length > 40) problem = 'Use 40 characters or fewer.';
      else if (own().some((alias) => aliasKey(alias) === key)) problem = 'You already added that name.';
      else if (key === searchEntry(row).squashed) problem = 'That is already this game’s name.';
      else if (own().length >= MAX_USER_ALIASES) problem = 'A game can have up to 12 alt names.';
      if (problem) {
        status.textContent = problem;
        input.focus();
        return;
      }
      void save([...own(), value], 'Added “' + value + '”.').then(() => {
        if (own().includes(value)) input.value = '';
        input.focus();
      });
    });
    section.append(list, form);
  }
  section.append(status);
  update();
  if (aliasStatus.error) status.textContent = aliasStatus.error;
  return { section, update };
}

function filterMatches(row, mine) {
  const mode = state.filter;
  if (mode === 'all') return true;
  if (mode === 'favorites') return favoriteGames.has(row[0]);
  if (mine) return contentType(row) === mode;
  if (mode === 'mods') return hasMods(row);
  if (mode === 'installed') return installed.has(row[0]);
  if (mode === 'maps') return hasMaps(row);
  return true;
}

function tile(row, mine, liveId, alias, onScreen) {
  const [id, name, cover] = row;
  // The favorite toggle is a sibling of the link: interactive content never nests.
  // My Games is a shelf of portrait posters; the Trainers catalog keeps the wide header art.
  const cell = el('div', mine ? 'tile-cell is-shelf' : 'tile-cell');
  const card = el('a', 'tile');
  card.href = '#game:' + id + '::' + state.section;
  card.dataset.stable = id;
  const frame = mine ? posterFrame('tile-art', id, cover, name, 'tile-mono')
    : artFrame('tile-art', cover, name, 'tile-mono', onScreen);
  if (id === liveId) {
    cell.classList.add('is-running');
    frame.append(el('span', 'tile-flag running', 'Running'));
  } else if (installed.has(id)) frame.append(el('span', 'tile-flag', 'Installed'));
  card.append(frame);
  cell.append(card);
  if (canFavorite) cell.append(favoriteButton(id, name, 'tile-star'));
  const body = el('div', 'tile-body');
  body.append(el('h2', 'tile-name', name));
  if (mine) {
    body.append(el('span', 'chip tile-content', CONTENT_LABELS[contentType(row)]));
  } else {
    const bits = [];
    const controls = controlUI.controlCount(id);
    const maps = mapsFor(id).length;
    if (controls) bits.push(plural(controls, 'control'));
    if (maps) bits.push(plural(maps, 'map'));
    if (bits.length) body.append(el('p', 'tile-meta', bits.join(' · ')));
  }
  if (alias) body.append(el('p', 'tile-alias', 'Matched alt name: ' + alias));
  card.append(body);
  return cell;
}

// What a tile shows besides its title: a cached tile is reused only while this is unchanged.
const tileState = (row, mine, liveId, alias) => [row[0], mine, state.section, row[0] === liveId,
  installed.has(row[0]), favoriteGames.has(row[0]), favorite.ready, favorite.pending.has(row[0]),
  mine ? contentType(row) : controlUI.controlCount(row[0]), mapsFor(row[0]).length, alias || ''].join('\u0001');

// Art the tiles about to show still need from disk. Loading starts now (tile art is otherwise
// lazy, so only what is near the screen competes for the disk), and loaded art is decoded
// while the frame that shows its tile is drawn, so name and art appear together.
function unloadedArt(cells) {
  const images = cells.flatMap((cell) => [...cell.querySelectorAll('img')]);
  for (const img of images) {
    if (img.loading !== 'eager') img.loading = 'eager';
    if (img.decoding !== 'sync') img.decoding = 'sync';
  }
  return images.filter((img) => !img.complete);
}
const artLoaded = (img) => new Promise((done) => {
  if (img.complete) { done(); return; }
  img.addEventListener('load', done, { once: true });
  img.addEventListener('error', done, { once: true });
});

function shelfSkeleton() {
  return Array.from({ length: 6 }, () => {
    const cell = el('div', 'tile-cell is-shelf is-skeleton');
    cell.setAttribute('aria-hidden', 'true');
    cell.append(el('span', 'skeleton-poster'), el('span', 'skeleton-line'), el('span', 'skeleton-line short'));
    return cell;
  });
}

function nowPlayingStrip() {
  const strip = el('p', 'now-playing');
  strip.setAttribute('role', 'status');
  strip.hidden = true;
  return {
    strip,
    update(liveId) {
      const row = liveId ? byId.get(liveId) : null;
      const key = row ? liveId + ':' + state.section : '';
      if ((strip.dataset.key || '') === key) return;
      strip.dataset.key = key;
      strip.hidden = !row;
      if (!row) { strip.replaceChildren(); return; }
      const open = el('a', 'now-playing-open', 'Open');
      open.href = '#game:' + liveId + '::' + state.section;
      open.setAttribute('aria-label', 'Open ' + row[1]);
      // The game's own art washes the banner; both images are decorative.
      const wash = el('span', 'now-playing-art');
      const thumb = el('span', 'now-playing-cover');
      wash.setAttribute('aria-hidden', 'true');
      thumb.setAttribute('aria-hidden', 'true');
      // The wide library hero, when saved, makes the better wash; the header stays the thumbnail.
      const washArt = heroPath(liveId) || row[2];
      if (washArt) wash.append(artImage(washArt, '', true));
      if (row[2]) thumb.append(artImage(row[2], '', true));
      strip.classList.toggle('has-art', !!row[2]);
      const text = el('span', 'now-playing-text');
      text.append(el('span', 'now-playing-label', 'Now playing:'), ' ', el('strong', 'now-playing-name', row[1]));
      strip.replaceChildren(wash, thumb, text, el('span', 'now-playing-sep', ' — '), open);
    },
  };
}

function addGameForm() {
  const panel = el('details');
  const title = el('summary', 'button ghost', 'Add game');
  const form = el('form', 'alias-form');
  const field = el('div', 'field');
  const label = el('label', '', 'Game name');
  const input = el('input');
  input.id = label.htmlFor = 'local-game-name';
  input.required = true;
  input.maxLength = 100;
  const submit = el('button', 'button', 'Add');
  submit.type = 'submit';
  const note = el('p', 'muted');
  note.setAttribute('role', 'status');
  panel.append(title, form, note);
  field.append(label, input);
  form.append(field, submit);
  panel.addEventListener('toggle', () => { if (panel.open) input.focus(); });
  form.addEventListener('submit', async event => {
    event.preventDefault();
    input.disabled = submit.disabled = true;
    note.textContent = 'Adding game…';
    let result;
    try { result = await bridge.addGame(input.value.trim()); } catch {}
    note.textContent = {
      done: 'Game added.', 'name-invalid': 'Enter a game name, up to 100 characters.',
      busy: 'A library update is running. Try again when it finishes.',
      'sync-active': 'Library sync is running. Refresh the local library when it finishes.',
      partial: 'Game saved. Refresh the local library to show it.',
      'view-failed': 'Game saved. Reopen My Games to show it.',
    }[result] || 'Could not add the game.';
    input.disabled = submit.disabled = false;
  });
  return panel;
}

function renderHome(section) {
  state.section = section;
  setHeading(COPY[section], section);
  const mine = section === 'my-games';
  const wrap = el('div', 'home');
  const playing = nowPlayingStrip();
  wrap.append(playing.strip);
  const summary = mine ? el('p', 'library-summary') : null;
  const scanner = mine ? scanControls() : null;
  if (scanner) {
    const overview = el('div', 'library-overview');
    overview.append(summary, scanner.wrap);
    wrap.append(overview);
  }
  const toolbar = el('div', 'toolbar');
  toolbar.append(searchField('game-search', 'Find a game', 'Search games', state.q, (value) => {
    state.q = value;
    state.page = 1;
    draw(false, true);
  }), filterField(mine, () => draw(false, true)));
  if (mine && bridge?.addGame) wrap.append(addGameForm());
  const { line, count, reset } = resultLine();
  const grid = el('div', 'grid');
  grid.id = 'game-list';
  const empty = el('div');
  empty.id = 'no-matches';
  empty.hidden = true;
  const emptyTitle = el('h2');
  const emptyDescription = el('p', 'muted');
  empty.append(svg('games', 'empty-icon'), emptyTitle, emptyDescription);
  const pages = pager(grid.id, 'Game', draw);
  line.append(pages.bar);
  const feedback = canFavorite ? favoriteFeedback() : null;
  wrap.append(toolbar, ...(feedback ? [feedback.note] : []), line, grid, empty);
  view.append(wrap);
  let visibleKeys = '';
  let showingSkeleton = false;
  let genreFilter = '';
  let genreRows = null;
  let drawn = 0;
  // Tiles stay built between searches, art decoded, so a result seen before shows at once.
  const tiles = new Map(); // stable ID -> [tileState, cell], least recently used first
  const cachedTile = (row, key, liveId, alias, onScreen) => {
    const hit = tiles.get(row[0]);
    tiles.delete(row[0]);
    const cell = hit && hit[0] === key ? hit[1] : tile(row, mine, liveId, alias, onScreen);
    tiles.set(row[0], [key, cell]);
    if (tiles.size > TILE_CACHE) tiles.delete(tiles.keys().next().value);
    return cell;
  };
  // Preference and scan updates can change badges even when page rows stay put.
  redrawGames = () => draw(true);
  updateInstalledView = (changed) => {
    if (scanner) {
      scanner.update();
      if (scan.pending) empty.hidden = true;
      if (scan.pending && !myGameIds().size) {
        summary.hidden = true;
        count.textContent = '';
      }
    }
    if (changed) draw(true);
  };
  updateInstalledView(true);

  // A search or filter change waits (at most ART_WAIT_MS) for the art of the tiles on screen to
  // load, then shows names and art in the same frame; other redraws show at once.
  function draw(refreshCards = false, waitForArt = false) {
    if (state.filter !== genreFilter) {
      genreFilter = state.filter;
      const genre = genreFilter.startsWith('genre:') ? genreFilter.slice(6) : null;
      genreRows = genre === null ? null : D.titles.filter(row => genreIds(row[3]).includes(genre));
    }
    const rows = mine ? [...myGameIds()].map((id) => byId.get(id)) : genreRows || D.titles;
    const query = searchQuery(state.q);
    const tiers = TIERS.map(() => []);
    const aliases = new Map(); // row -> the alt name it was found by
    for (const row of rows) {
      if (!filterMatches(row, mine)) continue;
      if (!query) { tiers[0].push(row); continue; }
      const match = searchMatch(row, query);
      if (!match) continue;
      tiers[match.tier].push(row);
      if (match.alias) aliases.set(row, match.alias);
    }
    const liveId = runningId();
    // Best match first; within each, the running game, then favorites, then catalog order.
    const lead = (rows) => {
      if (!liveId && !favoriteGames.size) return rows;
      const running = [], favorites = [], rest = [];
      for (const row of rows) (row[0] === liveId ? running : favoriteGames.has(row[0]) ? favorites : rest).push(row);
      return running.concat(favorites, rest);
    };
    const matches = [].concat(...tiers.map(lead));
    playing.update(liveId);
    feedback?.update();
    const range = pageRange(matches.length, PAGE);
    const nextRows = matches.slice(range.start, range.end);
    // The first Steam scan shows placeholder posters instead of an empty shelf.
    const loading = mine && scan.pending && !matches.length && !state.q && state.filter === 'all';
    const keys = loading ? [] : nextRows.map((row) => tileState(row, mine, liveId, aliases.get(row)));
    const generation = ++drawn;
    const changed = refreshCards || loading !== showingSkeleton || keys.join('\u0002') !== visibleKeys;
    const screen = changed ? firstScreen() : 0;
    const cells = !changed ? null : loading ? shelfSkeleton()
      : nextRows.map((row, i) => cachedTile(row, keys[i], liveId, aliases.get(row), i < screen));
    const pending = cells ? unloadedArt(cells.slice(0, screen)) : [];
    const commit = () => {
      if (generation === drawn) show(cells, keys, loading, rows, matches, range, screen);
    };
    if (!waitForArt || !pending.length) commit();
    else Promise.race([Promise.all(pending.map(artLoaded)), new Promise((done) => setTimeout(done, ART_WAIT_MS))])
      .then(commit);
  }

  // Tiles the window shows without scrolling: its columns times the rows below the grid's top.
  function firstScreen() {
    const columns = getComputedStyle(grid).gridTemplateColumns.split(' ').filter(Boolean).length || 1;
    const height = grid.firstElementChild?.getBoundingClientRect().height || 0;
    const rows = height > 0 ? Math.ceil((window.innerHeight - Math.max(0, grid.getBoundingClientRect().top)) / height) : 3;
    return Math.min(PAGE, columns * Math.max(1, rows));
  }

  function show(cells, keys, loading, rows, matches, range, screen) {
    if (cells) {
      visibleKeys = keys.join('\u0002');
      showingSkeleton = loading;
      replaceResults(grid, ...cells);
      // The next two rows load and decode while idle, so scrolling down finds them ready; the
      // rest load as they near the screen.
      const columns = getComputedStyle(grid).gridTemplateColumns.split(' ').filter(Boolean).length || 1;
      const soon = cells.slice(screen, screen + 2 * columns).flatMap((cell) => [...cell.querySelectorAll('img')]);
      if (soon.length) (window.requestIdleCallback || setTimeout)(() => soon.forEach((img) => {
        img.loading = 'eager';
        img.decode().catch(() => {});
      }));
    }
    if (loading) grid.setAttribute('aria-busy', 'true');
    else grid.removeAttribute('aria-busy');
    const unavailable = mine && !localGames.size && (scan.error || (scan.pending && !rows.length));
    count.textContent = unavailable ? '' : resultText(range, 'game');
    if (summary) {
      summary.textContent = localGames.size ? plural(rows.length, 'game') : plural(rows.length, 'installed game');
      summary.hidden = unavailable;
    }
    if (!D.titles.length && bridge) {
      emptyTitle.textContent = 'Your library is empty';
      emptyDescription.textContent = bridge.addGame
        ? 'Add a game here or use View › Manage downloads to import a datapack.'
        : 'Use View › Open library folder to add library files, then choose View › Refresh local library.';
    } else if (mine && !localGames.size && !(D.installed || []).length) {
      emptyTitle.textContent = 'No Steam games detected';
      emptyDescription.textContent = bridge ? 'Install a game through Steam, then rescan.'
        : 'Install a game through Steam, then refresh your library.';
    } else if (mine && !rows.length) {
      emptyTitle.textContent = 'No installed games with trainers or maps';
      emptyDescription.textContent = 'Browse Trainers or Map Library to see what’s available.';
    } else if (state.filter === 'favorites' && !favoriteGames.size) {
      emptyTitle.textContent = 'No favorite games yet';
      emptyDescription.textContent = 'Use the star on a game to keep it here.';
    } else {
      emptyTitle.textContent = 'No matching games';
      emptyDescription.textContent = 'Try another name or reset the filters.';
    }
    empty.hidden = matches.length !== 0 || unavailable;
    reset.hidden = !state.q && state.filter === 'all';
    pages.update(range);
  }
}

function mapCard(map, headingTag) {
  const [name, slug, page, thumb, , missing, pins] = map;
  const label = name || slug || 'Unnamed map';
  const card = el(page ? 'a' : 'div', 'map-card');
  if (page) {
    card.href = page;
    card.setAttribute('aria-label', 'Open the ' + label + ' map viewer');
  }
  const frame = artFrame('map-art', thumb, label, 'map-mono');
  card.append(frame);
  const body = el('div', 'map-body');
  body.append(el(headingTag, '', label));
  const bits = [];
  if (pins) bits.push(plural(pins, 'pin'));
  if (!page) bits.push('Map unavailable');
  else if (missing) bits.push('Partial map');
  if (bits.length) body.append(el('p', 'map-meta', bits.join(' · ')));
  card.append(body);
  if (page) card.append(svg('open', 'map-open'));
  return card;
}

function mapGrid(rows, headingTag) {
  const grid = el('div', 'map-grid');
  rows.forEach((map) => grid.append(mapCard(map, headingTag)));
  return grid;
}

function facts(pairs) {
  const list = el('dl', 'facts');
  pairs.forEach(([label, value]) => {
    if (value === null || value === undefined || value === '') return;
    const pair = el('div');
    pair.append(el('dt', '', label), el('dd', '', value));
    list.append(pair);
  });
  return list;
}

function gameTabs(panes, initial = 0) {
  const tabs = el('div', 'detail-tabs');
  tabs.setAttribute('role', 'tablist');
  tabs.setAttribute('aria-label', 'Game information');
  const buttons = panes.map(([label, pane], index) => {
    const button = el('button', 'detail-tab', label);
    button.type = 'button';
    button.id = 'game-tab-' + index;
    button.setAttribute('role', 'tab');
    button.setAttribute('aria-controls', 'game-pane-' + index);
    pane.id = 'game-pane-' + index;
    pane.setAttribute('role', 'tabpanel');
    pane.setAttribute('aria-labelledby', button.id);
    pane.tabIndex = 0;
    button.addEventListener('click', () => select(index));
    tabs.append(button);
    return button;
  });
  function select(index) {
    panes.forEach(([, pane], i) => { pane.hidden = index !== i; });
    buttons.forEach((button, i) => {
      button.setAttribute('aria-selected', String(index === i));
      button.tabIndex = index === i ? 0 : -1;
    });
  }
  tabs.addEventListener('keydown', (event) => {
    const index = buttons.indexOf(document.activeElement);
    if (index < 0 || !['ArrowRight', 'ArrowLeft', 'Home', 'End'].includes(event.key)) return;
    event.preventDefault();
    const next = event.key === 'Home' ? 0 : event.key === 'End' ? buttons.length - 1
      : (index + (event.key === 'ArrowRight' ? 1 : -1) + buttons.length) % buttons.length;
    select(next);
    buttons[next].focus();
  });
  select(initial);
  return tabs;
}

function renderGame({ id, tab, from }) {
  const row = byId.get(id);
  if (!row) {
    setHeading('Game not found', 'my-games');
    const wrap = el('div', 'game-view');
    const back = el('a', 'back linkish', 'Back to My Games');
    back.href = '#my-games';
    wrap.append(back);
    view.append(wrap);
    return;
  }
  const [stableId, name, cover, genreCsv] = row;
  showGameAccent(stableId);
  const genres = genreList(genreCsv);
  const origin = Object.hasOwn(COPY, from) ? from : tab === 'maps' ? 'maps' : state.section;
  setHeading(name, origin);
  const mods = Object.hasOwn(D.mods, stableId) ? D.mods[stableId] : [];
  const maps = mapsFor(stableId);
  const stores = Object.hasOwn(D.variants, stableId) ? D.variants[stableId] : [];
  const wrap = el('div', 'game-view');

  const back = el('a', 'back linkish', 'Back to ' + COPY[origin]);
  back.href = '#' + origin;
  back.prepend(svg('back', 'back-icon'));

  // Full-bleed banner: the Steam library hero when saved (sharp, under a dark scrim in every
  // theme), else the header art blurred; then the sharp poster and the title.
  const heroArt = heroPath(stableId);
  const hero = el('div', cover || heroArt ? 'hero has-art' : 'hero');
  const backdrop = el('div', 'hero-backdrop');
  backdrop.setAttribute('aria-hidden', 'true');
  const blurred = () => { if (cover) backdrop.append(artImage(cover, '', true)); };
  if (heroArt) {
    hero.classList.add('has-hero');
    const photo = artImage(heroArt, 'hero-photo', true);
    // A missing or unreadable hero falls back to the blurred header look.
    photo.addEventListener('error', () => { hero.classList.remove('has-hero'); blurred(); }, { once: true });
    backdrop.append(photo);
  } else blurred();
  hero.append(backdrop, back, portraitPath(stableId)
    ? posterFrame('hero-art', stableId, cover, name, 'tile-mono')
    : artFrame('hero-art', cover, name, 'tile-mono'));
  const side = el('div', 'hero-side');
  // The game's logo replaces the visible title; the heading stays the accessible name and
  // focus target. A logo that fails to load brings the title text back.
  const logoArt = logoPath(stableId);
  if (logoArt) {
    const logo = el('img', 'hero-logo');
    logo.alt = '';
    logo.decoding = 'async';
    logo.addEventListener('error', () => { logo.remove(); side.classList.remove('has-logo'); }, { once: true });
    logo.src = asset(logoArt);
    side.classList.add('has-logo');
    side.append(logo);
  }
  // The page heading moves into the banner; render() puts it back for list pages.
  if (pageHeader) pageHeader.hidden = true;
  side.append(heading);
  const chips = el('div', 'chip-row');
  const installedChip = el('span', 'chip subtle', 'Installed · Steam');
  const runningChip = el('span', 'chip running', 'Running · Steam');
  const favoriteHost = canFavorite ? el('div', 'hero-favorite') : null;
  const feedback = canFavorite ? favoriteFeedback() : null;
  const refreshHero = () => {
    chips.replaceChildren(...(runningId() === stableId ? [runningChip]
      : installed.has(stableId) ? [installedChip] : []));
    if (!favoriteHost) return;
    const focused = favoriteHost.contains(document.activeElement);
    favoriteHost.replaceChildren(favoriteButton(stableId, name, 'hero-star', true));
    if (focused) favoriteHost.firstChild.focus();
    feedback.update();
  };
  updateInstalledView = (changed) => { if (changed) refreshHero(); };
  // Preference and running-game changes only touch the hero, never the open tab.
  redrawGames = refreshHero;
  refreshHero();
  if (favoriteHost) {
    const head = el('div', 'hero-head');
    head.append(chips, favoriteHost);
    side.append(head, feedback.note);
  } else side.append(chips);
  const summary = el('p', 'hero-description');
  const summarize = (total) => {
    const counts = [];
    if (total) counts.push(plural(total, 'control'));
    if (maps.length) counts.push(plural(maps.length, 'map'));
    summary.textContent = counts.join(' · ');
  };
  summarize(controlUI.controlCount(stableId));
  const launchHost = el('div', 'hero-launch');
  side.append(summary, launchHost);
  hero.append(side);
  wrap.append(hero);
  const modPane = el('section', 'detail-pane');
  const mapPane = el('section', 'detail-pane');
  const details = el('section', 'detail-pane');
  const tabs = gameTabs([['Trainers', modPane],
    ['Maps (' + maps.length + ')', mapPane], ['Details', details]],
    tab === 'maps' || (!mods.length && maps.length) ? 1 : 0);
  wrap.append(tabs);

  modPane.append(controlUI.mount({ titleId: stableId, title: name, onCount: summarize, launchHost }));

  if (maps.length) {
    mapPane.append(mapGrid(maps, 'h2'));
  } else {
    mapPane.append(el('h2', '', 'No maps yet'));
  }

  const modStores = stores.map(([store]) => STORE_NAMES.get(store) || store).filter(Boolean);
  const information = facts([
    ['Genres', genres.join(', ')],
    ['Trainer stores', [...new Set(modStores)].join(', ')],
  ]);
  details.append(information.childElementCount ? information : el('p', 'muted', 'No game details available.'));
  aliasView = aliasSection(row);
  details.append(aliasView.section);
  wrap.append(modPane, mapPane, details);
  view.append(wrap);
}

function renderMaps(mine) {
  state.section = mine ? 'my-maps' : 'maps';
  setHeading(COPY[state.section], state.section);
  const mapTitles = D.titles.filter(hasMaps);
  let groups = mapTitles;
  const unmatched = mine ? [] : D.unmatched_maps || [];
  const wrap = el('div', 'maps-view');
  const scanner = mine ? scanControls() : null;
  if (scanner) wrap.append(scanner.wrap);
  const toolbar = el('div', 'toolbar');
  toolbar.append(searchField('game-search', 'Find a map', 'Search map and game names', state.q, (value) => {
    state.q = value;
    state.page = 1;
    draw();
  }));
  wrap.append(toolbar);
  const { line, count, reset } = resultLine();
  const body = el('div', 'map-groups');
  body.id = 'map-groups';
  const empty = el('div');
  empty.id = 'no-matches';
  empty.hidden = true;
  const emptyTitle = el('h2');
  const emptyDescription = el('p', 'muted');
  empty.append(svg('map', 'empty-icon'), emptyTitle, emptyDescription);
  const browse = mine ? el('a', 'button', 'Browse Map Library') : null;
  if (browse) {
    browse.href = '#maps';
    empty.append(browse);
  }
  const pages = pager(body.id, 'Map', draw);
  line.append(pages.bar);
  wrap.append(line, body, empty);
  view.append(wrap);
  let visibleGroups = [];
  function refresh(changed) {
    const browseFocused = browse === document.activeElement;
    if (scanner) {
      scanner.update();
      if (changed) groups = mapTitles.filter((row) => installed.has(row[0]));
      if (scan.pending) empty.hidden = true;
      if (scan.pending && !groups.length) count.textContent = '';
    }
    if (changed) {
      const installedWithoutMaps = mine && !groups.length;
      emptyTitle.textContent = installedWithoutMaps ? 'No maps for your games yet' : 'No matching maps';
      emptyDescription.textContent = installedWithoutMaps
        ? 'Maps appear here when a detected Steam game has maps in the library.' : 'Try a different map or game name.';
      if (browse) browse.hidden = !installedWithoutMaps;
      draw();
    }
    if (browseFocused && (empty.hidden || browse.hidden)) document.getElementById('game-search')?.focus();
  }
  if (mine) updateInstalledView = refresh;
  refresh(true);

  function draw() {
    const q = state.q.trim().toLowerCase();
    const query = searchQuery(state.q);
    const matches = map => !q || String(map[0] || '').toLowerCase().includes(q)
      || String(map[1] || '').toLowerCase().includes(q);
    // A game found by name or alt name shows all its maps.
    const matched = groups.map(row => [row, !q || (query && searchMatch(row, query))
      ? D.maps[row[0]] : D.maps[row[0]].filter(matches)]);
    if (unmatched.length) matched.push([null, unmatched.filter(matches)]);
    const total = matched.reduce((sum, [, maps]) => sum + maps.length, 0);
    const range = pageRange(total, MAP_PAGE);
    const nextGroups = [];
    let offset = 0;
    for (const [row, maps] of matched) {
      if (offset >= range.end) break;
      const start = Math.max(0, range.start - offset);
      const end = Math.min(maps.length, range.end - offset);
      const visible = maps.slice(start, end);
      offset += maps.length;
      if (visible.length) nextGroups.push([row, maps.length, visible]);
    }
    if (nextGroups.length !== visibleGroups.length || !nextGroups.every(([row, count, maps], i) => {
      const [previousRow, previousCount, previousMaps] = visibleGroups[i];
      return row === previousRow && count === previousCount && sameRows(maps, previousMaps);
    })) {
      visibleGroups = nextGroups;
      replaceResults(body, ...visibleGroups.map(([row, count, maps]) => mapGroup(row, count, maps)));
    }
    const unavailable = mine && (scan.error || (scan.pending && !groups.length));
    count.textContent = unavailable ? '' : resultText(range, 'map');
    reset.hidden = !q;
    empty.hidden = total !== 0 || (mine && (scan.pending || scan.error));
    pages.update(range);
  }

  function mapGroup(row, count, maps) {
    const group = el('section', 'map-group');
    if (row) {
      const head = el('div', 'group-head');
      const title = el('h2', 'group-heading');
      const link = el('a', 'group-title', row[1]);
      link.href = '#game:' + row[0] + ':maps:' + state.section;
      title.append(link);
      head.append(title, el('span', 'chip subtle', plural(count, 'map')));
      group.append(head);
    } else {
      group.append(el('h2', '', 'Other maps'));
    }
    group.append(mapGrid(maps, 'h3'));
    return group;
  }
}

function render(moveFocus) {
  const current = route();
  redrawGames = null;
  updateInstalledView = null;
  controlUI.unmount();
  showGameAccent('');
  aliasView = null;
  // A game page borrowed the heading for its banner; list pages show it in the header.
  if (pageHeader) {
    if (heading.parentElement !== pageHeader) pageHeader.prepend(heading);
    pageHeader.hidden = false;
  }
  view.textContent = '';
  if (current.name === 'game') renderGame(current);
  else if (current.name === 'maps' || current.name === 'my-maps') renderMaps(current.name === 'my-maps');
  else renderHome(current.name === 'my-games' ? 'my-games' : 'games');
  if (moveFocus) {
    heading.focus({ preventScroll: true });
    window.scrollTo(0, 0);
  }
}

document.querySelector('.skip').addEventListener('click', (event) => {
  event.preventDefault();
  const main = document.getElementById('main');
  main.focus();
  main.scrollIntoView({ block: 'start' });
});
window.addEventListener('hashchange', () => {
  const next = route();
  let saved = null;
  if (next.name === 'game' && currentRoute.name !== 'game') {
    returnList = { section: state.section, q: state.q, filter: state.filter,
      page: state.page, scrollY: window.scrollY };
  } else if (next.name !== 'game') {
    saved = currentRoute.name === 'game' && returnList?.section === next.key ? returnList : null;
    Object.assign(state, { q: saved?.q ?? '', filter: saved?.filter ?? 'all',
      page: saved?.page ?? 1 });
    returnList = null;
  }
  currentRoute = next;
  render(true);
  if (saved) window.scrollTo(0, saved.scrollY);
});
// Place kept across a place-keeping reload (after a library update): the stash is
// read and removed once at load; a plain reload finds nothing and starts fresh as before.
const PLACE_KEY = 'tweakloom:library-place';
const PLACE_SECTIONS = ['my-games', 'games', 'maps', 'my-maps'];
const placeQuery = (value) => typeof value === 'string' && value.length <= 200;
const placeFilter = (value) => typeof value === 'string' && /^[a-z0-9:-]{1,80}$/.test(value);
const placePage = (value) => Number.isSafeInteger(value) && value >= 1 && value <= 100000;
const placeScroll = (value) => typeof value === 'number' && Number.isFinite(value) && value >= 0 && value <= 1e7;
function placeList(value) {
  if (value === null) return null;
  if (!value || typeof value !== 'object' || Array.isArray(value) || !PLACE_SECTIONS.includes(value.section)
      || !placeQuery(value.q) || !placeFilter(value.filter) || !placePage(value.page) || !placeScroll(value.scrollY))
    return undefined;
  return { section: value.section, q: value.q, filter: value.filter, page: value.page, scrollY: value.scrollY };
}
let restoredScroll = null;
try {
  const raw = window.sessionStorage.getItem(PLACE_KEY);
  window.sessionStorage.removeItem(PLACE_KEY);
  const saved = raw ? JSON.parse(raw) : null;
  const age = saved && typeof saved === 'object' ? Date.now() - saved.at : NaN;
  const list = saved && typeof saved === 'object' ? placeList(saved.returnList) : undefined;
  if (saved && saved.v === 1 && saved.hash === location.hash && Number.isFinite(age) && age >= 0 && age < 60000
      && placeQuery(saved.q) && placeFilter(saved.filter) && placePage(saved.page)
      && PLACE_SECTIONS.includes(saved.section) && list !== undefined && placeScroll(saved.scrollY)) {
    // The search field is built from state.q, so it shows the restored text.
    Object.assign(state, { q: saved.q, filter: saved.filter, page: saved.page, section: saved.section });
    returnList = list;
    restoredScroll = saved.scrollY;
  }
} catch { /* storage unavailable or a malformed stash: start fresh */ }
if (bridge) updateInstalledCounts();
render(false);
if (restoredScroll !== null) window.scrollTo(0, restoredScroll);
warmSearch(D.titles);
if (canAlias) {
  Promise.resolve().then(() => aliasBridge.all()).then((snapshot) => {
    applyUserAliases(snapshot);
    aliasStatus.ready = true;
  }).catch(() => {
    aliasStatus.error = 'Your alt names could not be read. Reload to try again.';
  }).then(() => {
    redrawGames?.();
    aliasView?.update();
  });
}
const unsubscribers = [];
if (canFavorite) {
  const unreadable = () => {
    favorite.error = 'Favorite games could not be read. Reload to check.';
    redrawGames?.();
  };
  try {
    if (typeof preferences.onChanged === 'function') unsubscribers.push(preferences.onChanged((snapshot) => {
      try { applyGamePreferences(snapshot); } catch { unreadable(); }
    }));
    Promise.resolve(preferences.preferences()).then(applyGamePreferences).catch(unreadable);
  } catch { unreadable(); }
}
// Reload this page where the reader is: stash the place, wait until they are not
// typing, then let the native side reload; the stash restores the place on load.
const TEXT_INPUTS = ['', 'text', 'search', 'email', 'number', 'password', 'tel', 'url'];
const typing = () => {
  const node = document.activeElement;
  return !!node && (node.isContentEditable || node.tagName === 'TEXTAREA' || node.tagName === 'SELECT'
    || (node.tagName === 'INPUT' && TEXT_INPUTS.includes(node.type)));
};
const reloadInPlace = async (reload) => {
  try {
    window.sessionStorage.setItem(PLACE_KEY, JSON.stringify({ v: 1, hash: location.hash, q: state.q,
      filter: state.filter, page: state.page, section: state.section, returnList, scrollY: window.scrollY,
      at: Date.now() }));
  } catch { return false; } // Without the stash a reload would lose the place: keep this page.
  // After a reload this page is gone, so any answer it still receives means no reload ran.
  let result;
  try { result = await reload(); } catch { result = 'failed'; }
  if (!['ignored', 'superseded', 'failed'].includes(result)) return true;
  try { window.sessionStorage.removeItem(PLACE_KEY); } catch { /* expires after a minute */ }
  return false;
};
const whenIdle = (go) => {
  if (!typing()) { go(); return; }
  const node = document.activeElement;
  const hidden = () => { if (document.visibilityState === 'hidden') done(); };
  function done() {
    node.removeEventListener('blur', done);
    document.removeEventListener('visibilitychange', hidden);
    go();
  }
  node.addEventListener('blur', done);
  document.addEventListener('visibilitychange', hidden);
};
// A page reloads this way after a library update the reader navigated away from.
// Resolves false when the page stays (refused, failed or no stash), so the caller can say so.
try {
  Object.defineProperty(window, 'TweakloomPlace', { enumerable: true, value: Object.freeze({
    reloadInPlace: (reload) => typeof reload !== 'function' ? Promise.resolve(false)
      : new Promise(resolve => whenIdle(() => resolve(reloadInPlace(reload)))),
  }) });
} catch { /* defined once per page: a second run keeps the first */ }
if (bridge) {
  bridge.onInstalledGamesChanged?.((result) => {
    // A local request receives the same snapshot through its response.
    if (!localScanPending) settleInstalled(result);
  }, beginInstalledScan);
  void refreshInstalled();
  // Running-game detection is optional: older bridges and failures mean nothing runs.
  if (typeof bridge.onRunningGameChanged === 'function' && typeof bridge.runningGame === 'function') {
    try {
      unsubscribers.push(bridge.onRunningGameChanged(applyRunning));
      Promise.resolve(bridge.runningGame()).then(applyRunning, () => {});
    } catch { /* treat as nothing running */ }
  }
}
window.addEventListener('beforeunload', () => {
  for (const unsubscribe of unsubscribers) {
    try { if (typeof unsubscribe === 'function') unsubscribe(); } catch { /* native owner cleans up */ }
  }
}, { once: true });
})();
