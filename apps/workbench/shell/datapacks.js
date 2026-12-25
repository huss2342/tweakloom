'use strict';

const bridge = window.tweakloomDatapacks;
const byId = id => document.getElementById(id);
const url = byId('datapack-url');
const key = byId('publisher-key');
const signingDetails = byId('signing-details');
const sourceList = byId('saved-source');
const catalogView = byId('catalog');
const gameList = byId('games');
const filter = byId('game-filter');
const status = byId('sync-status');
const error = byId('sync-error');
const resultView = byId('sync-result');
const confirmDialog = byId('confirm-downloads');
const applyButton = byId('apply-changes');
const modeInputs = [...document.querySelectorAll('input[name="game-mode"]')];
const selectedCount = byId('selected-count');
const chosenGames = new Set();
const excludedGames = { installed: new Set(), all: new Set() };
const excludedPacks = { installed: new Set(), all: new Set(), custom: new Set() };
const repairPacks = new Set();
const removeGames = new Set();
const expandedGames = new Set();
const DOWNLOADABLE = new Set(['available', 'update', 'missing']);
const PAGE_SIZE = 30;

let busy = false;
let sources = [];
let currentUrl = '';
let comparedFingerprint = '';
let offlineSource = null;
let torrentFile = '';
let catalog = null;
let games = [];
let page = 0;
let reviewed = null;

const MESSAGE = {
  BAD_URL: 'Enter a public HTTPS catalog address.',
  BAD_REQUEST: 'Some selections no longer match this catalog. Fetch the catalog again and review the current packs.',
  CATALOG_UNAVAILABLE: 'The catalog could not be reached. Check the address and try again.',
  CATALOG_INVALID: 'The catalog could not be verified.',
  CATALOG_ROLLBACK: 'The source offered an older version of the catalog. Current downloads are unchanged.',
  KEY_MISMATCH: 'The fingerprint does not match this catalog. Check it with the publisher or browse the datapack again.',
  TRUST_REQUIRED: 'The source’s signing key changed. Compare the new fingerprint before applying changes.',
  PREVIEW_CHANGED: 'The catalog or local library changed. Review the new totals before applying.',
  LIBRARY_BUSY: 'The local library is being refreshed. Try again when it finishes.',
  DISK_SPACE: 'There is not enough free space for these changes.',
  PACKAGE_INVALID: 'A download could not be verified. The current library is unchanged.',
  PEER_CONSENT: 'Review the BitTorrent privacy notice before connecting.',
  PEER_CANCELLED: 'Download canceled. No new packs were installed.',
  OWNER_PEER_BLOCKED: 'Peer downloads are blocked on this PC to protect the publisher’s IP address. You can preview the torrent offline. Use the VPN seeder for sharing.',
  PEER_RUNTIME: 'The BitTorrent component is missing or damaged. Repair this copy of Tweakloom.',
  PEER_FAILED: 'The torrent stalled or failed. Check for available seeders and retry. No new packs were installed.',
  SYNC_FAILED: 'Sync could not finish. Review the catalog again before retrying.',
  SYNC_HELPER_MISSING: 'The Sync companion is unavailable in this copy of Tweakloom.',
  SYNC_BUSY: 'A download operation is already running.',
  TRAINER_ACTIVE: 'Stop running trainers before applying changes.',
  TOO_MANY_SOURCES: 'This copy of Tweakloom already has the maximum number of datapack sources.',
  TOO_MANY_PACKAGES: 'This datapack source has reached the local package history limit.',
};
const KIND = { trainer: 'Trainer', map: 'Map' };
const PACKAGE_STATUS = {
  available: 'Available', installed: 'Installed', update: 'Update available',
  missing: 'Files missing', changed: 'Local files changed', unavailable: 'No longer offered',
};
const ACTION = { install: 'Install', update: 'Update', reinstall: 'Reinstall', remove: 'Remove' };
const changeCount = value => `${value.toLocaleString()} ${value === 1 ? 'change' : 'changes'}`;
const elementsToDisable = [
  'source-inputs', 'trust-inputs', 'selection-inputs', 'downloads-close',
  'review-changes', 'sync-preview', 'downloads-done',
].map(byId);

function element(tag, text, className) {
  const node = document.createElement(tag);
  if (text !== undefined) node.textContent = text;
  if (className) node.className = className;
  return node;
}

function bytes(value) {
  if (!Number.isSafeInteger(value) || value < 0) return 'Unknown';
  if (value < 1024) return `${value.toLocaleString()} B`;
  const units = ['KiB', 'MiB', 'GiB', 'TiB'];
  let scaled = value / 1024;
  let unit = 0;
  while (scaled >= 1024 && unit < units.length - 1) {
    scaled /= 1024;
    unit++;
  }
  return `${scaled.toLocaleString(undefined, { maximumFractionDigits: 2 })} ${units[unit]}`;
}

function mode() {
  return modeInputs.find(input => input.checked)?.value ?? 'installed';
}

function packageName(item) {
  return item.name || item.id.split('-').map(word => word.charAt(0).toUpperCase() + word.slice(1)).join(' ');
}

function gameSelected(game, selection) {
  if (selection === 'custom') return chosenGames.has(game.id);
  return (selection === 'all' || game.matched) && !excludedGames[selection].has(game.id);
}

function selectable(item, selection) {
  return DOWNLOADABLE.has(item.status) && (selection !== 'installed' || item.matched);
}

function packageSelected(item, game, selection) {
  return !removeGames.has(game.id) && (
    (repairPacks.has(item.id) && item.managed && item.status !== 'unavailable') ||
    (selectable(item, selection) && gameSelected(game, selection) && !excludedPacks[selection].has(item.id))
  );
}

function selectGame(game, selection, checked) {
  if (selection === 'custom') toggleValue(chosenGames, game.id, checked);
  else toggleValue(excludedGames[selection], game.id, !checked);
  for (const item of game.packages) {
    excludedPacks[selection].delete(item.id);
    if (!checked) repairPacks.delete(item.id);
  }
}

function selectPack(game, item, selection, checked) {
  const eligible = game.packages.filter(pack => selectable(pack, selection));
  const excluded = excludedPacks[selection];
  if (checked && !gameSelected(game, selection)) {
    selectGame(game, selection, true);
    for (const pack of eligible) excluded.add(pack.id);
  }
  toggleValue(excluded, item.id, !checked);
  if (!checked && eligible.every(pack => excluded.has(pack.id))) {
    if (selection === 'custom') chosenGames.delete(game.id);
    else excludedGames[selection].add(game.id);
  }
}

function insufficientSpace(reply) {
  return reply?.download_bytes > 0 && reply.free_bytes < reply.download_bytes + reply.disk_bytes;
}

function updateDownloadChoices() {
  selectedCount.hidden = !catalog || Boolean(offlineSource);
  if (selectedCount.hidden) return;
  const selection = mode();
  let gameCount = 0;
  let packageCount = 0;
  let totalBytes = 0;
  for (const game of games) {
    const packages = game.packages.filter(item => packageSelected(item, game, selection));
    if (packages.length) gameCount++;
    packageCount += packages.length;
    for (const item of packages) totalBytes += item.bytes;
  }
  const gameLabel = gameCount === 1 ? 'game' : 'games';
  const packageLabel = packageCount === 1 ? 'pack' : 'packs';
  selectedCount.textContent = packageCount
    ? `${gameCount.toLocaleString()} ${gameLabel} · ${packageCount.toLocaleString()} ${packageLabel} to download · ${bytes(totalBytes)}`
    : 'No downloads needed for this selection.';
}

function showError(code) {
  status.textContent = '';
  error.textContent = Object.hasOwn(MESSAGE, code) ? MESSAGE[code] : MESSAGE.SYNC_FAILED;
  error.hidden = false;
}

function clearError() {
  error.hidden = true;
  error.textContent = '';
}

function verificationRequired(reply) {
  return reply?.verification_required === true || (reply?.key_changed === true && reply.trusted !== true);
}

function updateApply() {
  const reply = reviewed?.reply;
  applyButton.disabled = busy || !reply?.token || verificationRequired(reply) || insufficientSpace(reply) ||
    (reply.peer_blocked && reply.peer_transfer) ||
    (!reply.actions.length && !reply.refresh_pending);
}

function setBusy(value) {
  busy = value;
  for (const control of elementsToDisable) control.disabled = busy || !bridge;
  byId('manage-saved').disabled = busy || sourceList.value === '';
  catalogView.setAttribute('aria-busy', String(busy));
  updateApply();
}

async function call(request) {
  try { return await bridge.request(request); }
  catch { return { ok: false, code: 'SYNC_FAILED' }; }
}

function renderReview() {
  const reply = reviewed?.reply;
  byId('review-note').textContent = !reply ? 'Review your current selection before applying changes.'
    : reply.peer_blocked && reply.peer_transfer ? MESSAGE.OWNER_PEER_BLOCKED
    : insufficientSpace(reply) ? MESSAGE.DISK_SPACE
    : verificationRequired(reply) ? 'Compare the new signing fingerprint before applying changes.'
    : reply.refresh_pending ? 'The local library still needs to finish refreshing.'
    : reply.actions.length ? '' : 'No changes for this selection.';
  byId('change-totals').hidden = !reply;
  byId('review-items').hidden = !reply?.actions.length;
  byId('review-count').textContent = reply ? `${changeCount(reply.actions.length)} planned` : '';
  byId('changes').replaceChildren();
  if (reply) {
    byId('download-total').textContent = bytes(reply.download_bytes);
    byId('disk-total').textContent = bytes(reply.download_bytes + reply.disk_bytes);
    const rows = reply.actions.slice(0, 100).map(item => element('li',
      `${ACTION[item.action] ?? 'Change'} ${packageName(item)} · ${item.title}${item.bytes ? ` · ${bytes(item.bytes)}` : ''}`));
    if (reply.actions.length > rows.length) {
      rows.push(element('li', `And ${(reply.actions.length - rows.length).toLocaleString()} more`, 'muted'));
    }
    byId('changes').append(...rows);
  }
  if (!reply?.actions.length) applyButton.textContent = reply?.refresh_pending ? 'Refresh library…' : 'Apply changes';
  else if (reply.actions.every(item => item.action === 'install')) {
    applyButton.textContent = 'Install selected…';
  } else applyButton.textContent = 'Apply changes…';
  updateApply();
}

function selectionChanged() {
  reviewed = null;
  resultView.hidden = true;
  updateDownloadChoices();
  renderReview();
}

function checkLabel(label, checked, onChange) {
  const wrapper = element('label', undefined, 'check');
  const input = element('input');
  input.type = 'checkbox';
  input.checked = checked;
  input.addEventListener('change', () => onChange(input.checked));
  wrapper.append(input, element('span', label));
  return { wrapper, input };
}

function toggleValue(values, id, enabled) {
  if (enabled) values.add(id);
  else values.delete(id);
}

function packageRow(item, game, suggested) {
  const row = element('li', undefined, 'package');
  const name = packageName(item);
  const kind = KIND[item.kind] ?? 'Content';
  const details = [kind, `v${item.version}`, PACKAGE_STATUS[item.status] ?? 'Unknown'];
  if (item.status !== 'unavailable') details.push(`${bytes(item.bytes)} download`);
  if (game.matched && item.kind === 'trainer' && !item.matched) details.push('For another Steam app');
  if (suggested.has(item.id)) details.push('Remove suggested');
  const selection = mode();
  if (!offlineSource && selectable(item, selection) && !repairPacks.has(item.id)) {
    const option = checkLabel(name, packageSelected(item, game, selection), checked => {
      selectPack(game, item, selection, checked);
      selectionChanged();
      renderGames();
      byId('pack-' + item.id)?.focus({ preventScroll: true });
    });
    option.input.id = 'pack-' + item.id;
    option.input.disabled = removeGames.has(game.id);
    option.input.setAttribute('aria-label', `${kind} · ${name} for ${game.title}`);
    row.append(option.wrapper);
  } else row.append(element('div', name, 'package-name'));
  row.append(element('div', details.join(' · '), 'package-summary'));
  if (!offlineSource && item.managed && item.status !== 'unavailable') {
    const selected = repairPacks.has(item.id);
    const label = selected ? 'Cancel reinstall' : `Reinstall only this ${kind.toLowerCase()}…`;
    const repair = element('button', label, 'pack-repair');
    repair.type = 'button';
    repair.setAttribute('aria-label', `${label} ${name} for ${game.title}`);
    repair.addEventListener('click', () => {
      if (busy) return;
      if (selected) {
        repairPacks.delete(item.id);
        selectionChanged();
        renderGames();
        return;
      }
      // Scope the review to this receipt, even if all Steam matches were selected.
      for (const input of modeInputs) input.checked = input.value === 'custom';
      resetChoices();
      repairPacks.add(item.id);
      renderGames();
      void requestPreview(null);
    });
    row.append(repair);
  }
  return row;
}

function gameMaintenance(game, selection, download) {
  const choices = element('div', undefined, 'game-maintenance');
  const updateSelection = () => {
    if (download) {
      download.disabled = removeGames.has(game.id);
      download.checked = !download.disabled && gameSelected(game, selection);
    }
    selectionChanged();
    renderGames();
  };
  const managed = game.packages.filter(item => item.managed && item.status !== 'unavailable');
  const remove = checkLabel('Remove installed packs', removeGames.has(game.id), checked => {
    toggleValue(removeGames, game.id, checked);
    if (checked) for (const item of managed) repairPacks.delete(item.id);
    updateSelection();
  });
  const count = managed.filter(item => repairPacks.has(item.id)).length;
  const repair = !offlineSource && managed.length ? checkLabel('Reinstall installed packs', count === managed.length, checked => {
      for (const item of managed) toggleValue(repairPacks, item.id, checked);
      if (checked) {
        removeGames.delete(game.id);
        remove.input.checked = false;
      }
      updateSelection();
    }) : null;
  remove.input.setAttribute('aria-label', `Remove installed packs for ${game.title}`);
  if (repair) {
    repair.input.indeterminate = count > 0 && count < managed.length;
    repair.input.setAttribute('aria-label', `Reinstall installed packs for ${game.title}`);
    choices.append(repair.wrapper);
  }
  choices.append(remove.wrapper);
  return choices;
}

function renderGames() {
  if (!catalog) return;
  const query = filter.value.trim().toLocaleLowerCase();
  const selection = mode();
  const relevant = selection === 'installed' ? games.filter(game => game.matched || game.managed) : games;
  const shown = relevant.filter(game => !query || game.title.toLocaleLowerCase().includes(query) ||
    game.packages.some(item => packageName(item).toLocaleLowerCase().includes(query) || item.id.includes(query)));
  const pageCount = Math.ceil(shown.length / PAGE_SIZE);
  page = Math.min(page, Math.max(0, pageCount - 1));
  const start = page * PAGE_SIZE;
  const slice = shown.slice(start, start + PAGE_SIZE);
  const suggestions = new Set(catalog.removal_suggestions);
  const rows = slice.map(game => {
    const row = element('li', undefined, 'game');
    const title = element('div', undefined, 'game-title');
    let download = null;
    if (!offlineSource && (selection !== 'installed' || game.matched) &&
        game.packages.some(item => item.status !== 'unavailable')) {
      const removing = removeGames.has(game.id);
      const option = checkLabel(game.title, !removing && gameSelected(game, selection), checked => {
        selectGame(game, selection, checked);
        selectionChanged();
        renderGames();
        byId('game-' + game.id)?.focus({ preventScroll: true });
      });
      download = option.input;
      download.id = 'game-' + game.id;
      download.indeterminate = download.checked && game.packages.some(item =>
        selectable(item, selection) && excludedPacks[selection].has(item.id));
      download.disabled = removing;
      title.append(option.wrapper);
    } else title.textContent = game.title;
    row.append(title);
    if (game.matched) row.append(element('span', 'Installed through Steam', 'game-meta'));
    const details = element('details', undefined, 'pack-details');
    const count = game.packages.length;
    const summary = element('summary', `${count.toLocaleString()} ${count === 1 ? 'pack' : 'packs'}`);
    summary.setAttribute('aria-label', `${summary.textContent} for ${game.title}`);
    const packages = element('ul', undefined, 'packages');
    for (const item of game.packages) packages.append(packageRow(item, game, suggestions));
    details.open = expandedGames.has(game.id);
    details.addEventListener('toggle', () => {
      if (gameList.contains(details)) toggleValue(expandedGames, game.id, details.open);
    });
    details.append(summary, packages);
    row.append(details);
    if (game.managed) row.append(gameMaintenance(game, selection, download));
    return row;
  });
  if (!rows.length) {
    const message = query ? 'No games match this search.' : relevant === games ? 'This catalog has no games.'
      : 'No installed Steam games match this catalog. Select Choose games to browse it.';
    rows.push(element('li', message, 'empty-result'));
  }
  gameList.replaceChildren(...rows);
  byId('game-count').textContent = shown.length
    ? `${(start + 1).toLocaleString()}–${(start + slice.length).toLocaleString()} of ${shown.length.toLocaleString()} games`
    : '0 games';
  byId('prev-games').hidden = pageCount <= 1;
  byId('next-games').hidden = pageCount <= 1;
  byId('prev-games').disabled = page === 0;
  byId('next-games').disabled = page + 1 >= pageCount;
  updateDownloadChoices();
}

function showCatalog(reply) {
  catalog = reply;
  catalogView.hidden = false;
  const grouped = new Map();
  for (const item of reply.packages) {
    if (!grouped.has(item.game_id)) {
      grouped.set(item.game_id, { id: item.game_id, title: item.title, matched: false, managed: false, packages: [] });
    }
    const game = grouped.get(item.game_id);
    game.matched ||= item.matched;
    game.managed ||= item.managed;
    game.packages.push(item);
  }
  games = [...grouped.values()];
  byId('install-target').textContent = reply.destination;
  byId('install-space').textContent = `${bytes(reply.free_bytes)} available`;
  byId('publisher').textContent = reply.publisher;
  byId('peer-preview').hidden = !reply.torrent;
  byId('peer-preview').textContent = reply.peer_blocked ? MESSAGE.OWNER_PEER_BLOCKED
    : 'BitTorrent · Other peers can see your IP address during a download. You’ll be asked before connecting.';
  const checkRequired = verificationRequired(reply) && !(reply.peer_blocked && reply.peer_transfer);
  signingDetails.hidden = Boolean(offlineSource);
  if (checkRequired) signingDetails.open = true;
  byId('signing-summary').textContent = checkRequired
    ? 'Compare the signing fingerprint' : 'Publisher details';
  byId('trust-message').textContent = checkRequired
    ? (reply.key_changed ? 'This source’s signing key changed. Get the new fingerprint directly from the publisher before continuing.'
      : 'Get the fingerprint directly from the publisher through a separate, trusted channel. Compare it before joining this torrent.')
    : comparedFingerprint === reply.fingerprint ? 'The fingerprint you compared matches this catalog.'
    : 'You can compare this catalog’s signing fingerprint with one you got directly from the publisher.';
  byId('published-fingerprint').textContent = reply.fingerprint;
  byId('steam-scan-warning').hidden = Boolean(offlineSource) || reply.scan_complete;
  byId('download-selectors').hidden = Boolean(offlineSource);
  byId('sync-preview').hidden = Boolean(offlineSource);
  renderGames();
  renderReview();
}

function resetChoices() {
  repairPacks.clear();
  removeGames.clear();
  chosenGames.clear();
  excludedGames.installed.clear();
  excludedGames.all.clear();
  for (const excluded of Object.values(excludedPacks)) excluded.clear();
}

function resetSource() {
  currentUrl = '';
  offlineSource = null;
  torrentFile = '';
  byId('torrent-name').textContent = 'Preview a signed Tweakloom file offline.';
  reviewed = null;
  catalog = null;
  catalogView.hidden = true;
  resultView.hidden = true;
  key.value = '';
  comparedFingerprint = '';
  signingDetails.open = false;
  expandedGames.clear();
  filter.value = '';
  page = 0;
  for (const input of modeInputs) input.checked = input.value === 'custom';
  resetChoices();
  clearError();
  status.textContent = '';
}

function managedPackageIds(gameIds, includeUnavailable) {
  return games.filter(game => gameIds.has(game.id)).flatMap(game =>
    game.packages.filter(item => item.managed && (includeUnavailable || item.status !== 'unavailable'))
      .map(item => item.id));
}

function previewRequest(verify, refreshCatalog, fingerprint) {
  const removals = refreshCatalog ? [] : managedPackageIds(removeGames, true);
  if (offlineSource) {
    return { operation: 'preview', offline: true, url: offlineSource.url, fingerprint: offlineSource.fingerprint,
      removals, verify: true };
  }
  const selection = mode();
  const excluded = refreshCatalog ? [] : [...new Set([...(excludedGames[selection] ?? []), ...removeGames])];
  return {
    operation: 'preview', ...(torrentFile ? { torrent_file: torrentFile } : { url: url.value.trim() }),
    fingerprint: refreshCatalog ? '' : fingerprint,
    mode: selection, selected: !refreshCatalog && selection === 'custom' ? [...chosenGames] : [],
    kinds: ['trainer', 'map'],
    excluded_games: excluded,
    excluded_packages: refreshCatalog ? [] : [...excludedPacks[selection]],
    repairs: refreshCatalog ? [] : [...repairPacks], removals, verify,
  };
}

async function requestPreview(trigger, { verify = false, openCatalog = false, refreshCatalog = false,
  compareFingerprint } = {}) {
  if (busy || (!offlineSource && !torrentFile && !byId('source-form').reportValidity())) return;
  clearError();
  selectionChanged();
  const request = previewRequest(verify, refreshCatalog, compareFingerprint ?? comparedFingerprint);
  setBusy(true);
  status.textContent = verify ? 'Checking installed games and managed files…' : 'Reading the catalog…';
  const reply = await call(request);
  setBusy(false);
  if (!reply?.ok || !Array.isArray(reply.packages) || !Array.isArray(reply.actions)) {
    showError(reply?.code);
    trigger?.focus();
    return;
  }
  if (refreshCatalog) {
    // The publisher may have withdrawn a pack or rotated its key. Keep the old choices until the fetch succeeds.
    key.value = '';
    signingDetails.open = false;
    resetChoices();
  }
  comparedFingerprint = request.offline ? '' : request.fingerprint;
  currentUrl = request.url ?? '';
  reviewed = { request, reply };
  showCatalog(reply);
  status.textContent = offlineSource ? 'Installed packs ready to review.'
    : compareFingerprint ? 'The signing fingerprint matches.' : verify ? 'Sync preview ready.' : 'Catalog preview ready.';
  if (verificationRequired(reply) || compareFingerprint) byId('signing-summary').focus();
  else if (openCatalog) byId('catalog-heading').focus();
  else (applyButton.disabled ? byId('review-heading') : applyButton).focus();
}

async function showSources() {
  const reply = await call({ operation: 'sources' });
  if (!reply?.ok || !Array.isArray(reply.sources)) return;
  sources = reply.sources.filter(source => typeof source?.url === 'string' && URL.canParse(source.url) &&
    typeof source.publisher === 'string' && typeof source.fingerprint === 'string');
  const counts = new Map();
  for (const source of sources) counts.set(source.url, (counts.get(source.url) ?? 0) + 1);
  const options = sources.map((source, index) => {
    const address = new URL(source.url);
    let label = address.protocol === 'torrent:' ? source.publisher + ' · Local torrent file'
      : `${source.publisher} · ${address.host}${address.pathname}`;
    if (counts.get(source.url) > 1 && typeof source.active === 'boolean') {
      const title = source.active ? 'current signing key' : 'previous signing key';
      label += ` · ${title}`;
    }
    const option = element('option', label);
    option.value = String(index);
    return option;
  });
  const blank = element('option', 'Choose a source');
  blank.value = '';
  sourceList.replaceChildren(blank, ...options);
  byId('manage-saved').disabled = true;
  byId('saved-source-field').hidden = !options.length;
}

function countLabel(value) {
  if (Array.isArray(value)) return value.length;
  if (Number.isSafeInteger(value) && value >= 0) return value;
  return 0;
}

function watchTransfer(total) {
  const panel = byId('peer-progress');
  const stop = byId('stop-peer');
  const bar = byId('peer-bar');
  panel.hidden = false;
  stop.disabled = false;
  bar.max = total;
  bar.value = 0;
  status.textContent = 'Looking for peers…';
  let active = true;
  const update = async () => {
    const progress = await call({ operation: 'progress' });
    if (!active || !progress.ok) return;
    if (progress.done) {
      panel.hidden = true;
      status.textContent = 'Transfer stopped. Verifying and installing the selected packs…';
    } else {
      bar.value = progress.bytes;
      if (progress.bytes) status.textContent = bytes(progress.bytes) + ' of ' + bytes(total) + ' downloaded';
      timer = setTimeout(update, 1000);
    }
  };
  let timer = setTimeout(update, 1000);
  return () => {
    active = false;
    clearTimeout(timer);
    panel.hidden = true;
  };
}

async function apply() {
  if (busy || applyButton.disabled) return;
  const { request, reply } = reviewed;
  if (reply.peer_transfer && !byId('peer-consent').checked) return;
  clearError();
  setBusy(true);
  status.textContent = 'Applying the reviewed changes…';
  const finishTransfer = reply.peer_transfer ? watchTransfer(reply.download_bytes) : null;
  const outcome = await call({ ...request, operation: 'apply', token: reply.token,
    ...(reply.peer_transfer ? { peer_consent: true } : {}) });
  finishTransfer?.();
  setBusy(false);
  if (!outcome?.ok) {
    showError(outcome?.code);
    const signingKeyChanged = outcome?.code === 'TRUST_REQUIRED' || outcome?.code === 'KEY_MISMATCH';
    if (signingKeyChanged) {
      key.value = '';
      comparedFingerprint = '';
    }
    if (outcome?.code === 'PREVIEW_CHANGED' || signingKeyChanged) {
      selectionChanged();
      byId('review-changes').focus();
    } else applyButton.focus();
    return;
  }
  selectionChanged();
  repairPacks.clear();
  removeGames.clear();
  key.value = '';
  comparedFingerprint = '';
  catalog = null;
  catalogView.hidden = true;
  status.textContent = '';
  const preserved = countLabel(outcome.preserved);
  const applied = countLabel(outcome.applied);
  const messages = [outcome.refreshed
    ? 'Your local library was refreshed.'
    : 'Changes saved. Select the saved source and choose Manage installed packs offline to retry the library refresh.'];
  if (applied) messages.unshift(`Applied ${changeCount(applied)}.`);
  if (preserved) messages.push(`Kept ${preserved.toLocaleString()} previous ${preserved === 1 ? 'copy' : 'copies'}.`);
  byId('sync-result-detail').textContent = messages.join(' ');
  resultView.hidden = false;
  byId('sync-result-heading').focus();
  void showSources();
}

function confirmApply() {
  const plan = reviewed?.reply;
  if (applyButton.disabled || (!plan?.actions.length && !plan?.refresh_pending)) return;
  const removalCount = plan.actions.filter(item => item.action === 'remove').length;
  byId('confirm-summary').textContent = plan.actions.length
    ? `${changeCount(plan.actions.length)} · ${bytes(plan.download_bytes)} download`
    : 'Refresh the local library using the files already on this PC.';
  byId('confirm-target').textContent = plan.destination;
  byId('confirm-space').textContent = `${bytes(plan.download_bytes + plan.disk_bytes)} needed · ${bytes(plan.free_bytes)} available`;
  const sourceNote = byId('confirm-source');
  sourceNote.hidden = Boolean(offlineSource) || plan.trusted;
  sourceNote.textContent = sourceNote.hidden ? '' : 'Tweakloom will remember this source’s signing key for later updates.';
  byId('confirm-removal').hidden = removalCount === 0;
  byId('peer-confirm').hidden = !plan.peer_transfer;
  byId('peer-consent').checked = false;
  byId('confirm-changes').disabled = Boolean(plan.peer_transfer);
  byId('confirm-removal').textContent = `Remove ${removalCount.toLocaleString()} selected managed packs. Personal trainers stay in place.`;
  confirmDialog.returnValue = '';
  confirmDialog.showModal();
}

if (typeof bridge?.request !== 'function' || typeof bridge.close !== 'function') {
  setBusy(true);
  showError('SYNC_HELPER_MISSING');
} else {
  const close = async () => {
    if (busy) return;
    try { await bridge.close(); }
    catch { showError('SYNC_FAILED'); }
  };
  byId('downloads-close').addEventListener('click', close);
  byId('downloads-done').addEventListener('click', close);
  byId('choose-torrent').addEventListener('click', () => byId('torrent-file').click());
  byId('torrent-file').addEventListener('change', async event => {
    const [file] = event.currentTarget.files;
    event.currentTarget.value = '';
    if (!file || busy) return;
    resetSource();
    url.value = '';
    sourceList.value = '';
    if (!file.size || file.size > 8 * 1024 * 1024) return showError('CATALOG_INVALID');
    setBusy(true);
    try {
      torrentFile = new Uint8Array(await file.arrayBuffer()).toBase64();
      byId('torrent-name').textContent = file.name;
    } catch {
      showError('CATALOG_INVALID');
      return;
    } finally {
      setBusy(false);
    }
    await requestPreview(byId('choose-torrent'), { openCatalog: true, refreshCatalog: true });
  });
  byId('source-form').addEventListener('submit', event => {
    event.preventDefault();
    if (offlineSource || url.value.trim() !== currentUrl) resetSource();
    void requestPreview(byId('fetch-catalog'), { openCatalog: true, refreshCatalog: true });
  });
  byId('trust-form').addEventListener('submit', event => {
    event.preventDefault();
    void requestPreview(event.submitter, { compareFingerprint: key.value.trim().toLowerCase() });
  });
  url.addEventListener('input', () => {
    sourceList.value = '';
    byId('manage-saved').disabled = true;
    if (url.value.trim() !== currentUrl) resetSource();
  });
  sourceList.addEventListener('change', () => {
    byId('manage-saved').disabled = sourceList.value === '';
    if (sourceList.value === '') return;
    const entry = sources[Number(sourceList.value)];
    resetSource();
    if (entry) {
      const local = entry.url.startsWith('torrent:');
      url.value = local ? '' : entry.url;
      if (local) byId('torrent-name').textContent = 'Open the latest .torrent file to check for updates.';
    }
  });
  byId('manage-saved').addEventListener('click', event => {
    const entry = sources[Number(sourceList.value)];
    if (!entry || sourceList.value === '') return;
    resetSource();
    offlineSource = entry;
    url.value = entry.url;
    void requestPreview(event.currentTarget, { openCatalog: true });
  });
  byId('clear-selection').addEventListener('click', () => {
    for (const input of modeInputs) input.checked = input.value === 'custom';
    resetChoices();
    selectionChanged();
    renderGames();
  });
  for (const input of modeInputs) input.addEventListener('change', () => {
    page = 0;
    renderGames();
    selectionChanged();
  });
  filter.addEventListener('input', () => {
    page = 0;
    renderGames();
  });
  byId('prev-games').addEventListener('click', () => { page--; renderGames(); });
  byId('next-games').addEventListener('click', () => { page++; renderGames(); });
  byId('review-changes').addEventListener('click', event => { void requestPreview(event.currentTarget); });
  byId('sync-preview').addEventListener('click', event => { void requestPreview(event.currentTarget, { verify: true }); });
  applyButton.addEventListener('click', confirmApply);
  byId('stop-peer').addEventListener('click', event => {
    event.currentTarget.disabled = true;
    void call({ operation: 'cancel' });
  });
  byId('peer-consent').addEventListener('change', event => {
    byId('confirm-changes').disabled = Boolean(reviewed?.reply.peer_transfer) && !event.currentTarget.checked;
  });
  byId('cancel-changes').addEventListener('click', () => confirmDialog.close());
  byId('confirm-changes').addEventListener('click', () => {
    confirmDialog.close();
    void apply();
  });
  void showSources();
}
