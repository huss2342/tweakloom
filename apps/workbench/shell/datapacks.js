'use strict';

const bridge = window.tweakloomDatapacks;
const byId = id => document.getElementById(id);
const url = byId('datapack-url');
const key = byId('publisher-key');
const sourceList = byId('saved-source');
const catalogView = byId('catalog');
const gameList = byId('games');
const filter = byId('game-filter');
const status = byId('sync-status');
const error = byId('sync-error');
const resultView = byId('sync-result');
const confirmDialog = byId('confirm-downloads');
const applyButton = byId('apply-changes');
const kindInputs = { trainer: byId('kind-trainer'), map: byId('kind-map') };
const modeInputs = [...document.querySelectorAll('input[name="game-mode"]')];
const chosenGames = new Set();
const repairs = new Set();
const removals = new Set();
const PAGE_SIZE = 30;

let busy = false;
let sources = [];
let currentUrl = '';
let offlineSource = null;
let catalog = null;
let games = [];
let page = 0;
let reviewed = null;

const MESSAGE = {
  BAD_URL: 'Enter a public HTTPS catalog address.',
  BAD_REQUEST: 'Some selections are invalid. Fetch the catalog again.',
  CATALOG_UNAVAILABLE: 'The catalog could not be reached. Check the address and try again.',
  CATALOG_INVALID: 'The catalog could not be verified.',
  CATALOG_ROLLBACK: 'The source offered an older version of the catalog. Current downloads are unchanged.',
  KEY_MISMATCH: 'The fingerprint does not match this catalog. Fetch the catalog again and check it with the publisher.',
  TRUST_REQUIRED: 'Verify the publisher’s signing fingerprint before installing.',
  PREVIEW_CHANGED: 'The catalog or local library changed. Review the new totals before applying.',
  LIBRARY_BUSY: 'The local library is being refreshed. Try again when it finishes.',
  DISK_SPACE: 'There is not enough free space for these changes.',
  PACKAGE_INVALID: 'A download could not be verified. The current library is unchanged.',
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

function showError(code) {
  status.textContent = '';
  error.textContent = Object.hasOwn(MESSAGE, code) ? MESSAGE[code] : MESSAGE.SYNC_FAILED;
  error.hidden = false;
}

function clearError() {
  error.hidden = true;
  error.textContent = '';
}

function updateApply() {
  applyButton.disabled = busy || reviewed?.reply.trusted !== true || !reviewed.reply.token ||
    (!reviewed.reply.actions.length && !reviewed.reply.refresh_pending);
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
    : !reply.trusted ? 'Verify the publisher before applying changes.'
    : reply.refresh_pending ? 'The local library still needs to finish refreshing.'
    : reply.actions.length ? '' : 'No changes for this selection.';
  byId('change-totals').hidden = !reply;
  byId('review-items').hidden = !reply?.actions.length;
  byId('review-count').textContent = reply ? `${changeCount(reply.actions.length)} planned` : '';
  byId('changes').replaceChildren();
  if (reply) {
    byId('download-total').textContent = bytes(reply.download_bytes);
    byId('disk-total').textContent = bytes(reply.disk_bytes);
    const rows = reply.actions.slice(0, 100).map(item => element('li',
      `${ACTION[item.action] ?? 'Change'} · ${item.title} · ${KIND[item.kind] ?? 'Content'}`));
    if (reply.actions.length > rows.length) {
      rows.push(element('li', `And ${(reply.actions.length - rows.length).toLocaleString()} more`, 'muted'));
    }
    byId('changes').append(...rows);
  }
  if (!reply?.actions.length) applyButton.textContent = reply?.refresh_pending ? 'Refresh library…' : 'Apply changes';
  else if (reply.actions.every(item => item.action === 'install')) {
    applyButton.textContent = reviewed.request.mode === 'all' ? 'Install all…' : 'Install selected…';
  } else applyButton.textContent = 'Apply changes…';
  updateApply();
}

function selectionChanged() {
  reviewed = null;
  resultView.hidden = true;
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

function packageRow(item, suggested) {
  const row = element('li', undefined, 'package');
  const kind = KIND[item.kind] ?? 'Content';
  const details = [kind, `v${item.version}`, PACKAGE_STATUS[item.status] ?? 'Unknown'];
  if (item.status !== 'unavailable') details.push(`${bytes(item.bytes)} download`);
  if (suggested.has(item.id)) details.push('Remove suggested');
  row.append(element('div', details.join(' · '), 'package-summary'));
  if (!item.managed) return row;

  const choices = element('div', undefined, 'package-options');
  const remove = checkLabel(`Remove ${kind.toLowerCase()}`, removals.has(item.id), checked => {
    toggleValue(removals, item.id, checked);
    if (checked && repair) {
      repairs.delete(item.id);
      repair.input.checked = false;
    }
    selectionChanged();
  });
  const repair = item.status === 'unavailable' ? null : checkLabel(`Reinstall ${kind.toLowerCase()}`,
    repairs.has(item.id), checked => {
      toggleValue(repairs, item.id, checked);
      if (checked) {
        removals.delete(item.id);
        remove.input.checked = false;
      }
      selectionChanged();
    });
  const gameLabel = ` ${item.title} · ${item.id}`;
  remove.input.setAttribute('aria-label', `Remove ${kind.toLowerCase()}${gameLabel}`);
  if (repair) {
    repair.input.setAttribute('aria-label', `Reinstall ${kind.toLowerCase()}${gameLabel}`);
    choices.append(repair.wrapper);
  }
  choices.append(remove.wrapper);
  row.append(choices);
  return row;
}

function renderGames() {
  if (!catalog) return;
  const query = filter.value.trim().toLocaleLowerCase();
  const selection = mode();
  const relevant = selection === 'installed' ? games.filter(game => game.matched || game.managed) : games;
  const shown = relevant.filter(game => !query || game.title.toLocaleLowerCase().includes(query));
  const pageCount = Math.ceil(shown.length / PAGE_SIZE);
  page = Math.min(page, Math.max(0, pageCount - 1));
  const start = page * PAGE_SIZE;
  const slice = shown.slice(start, start + PAGE_SIZE);
  const suggestions = new Set(catalog.removal_suggestions);
  const custom = selection === 'custom';
  const rows = slice.map(game => {
    const row = element('li', undefined, 'game');
    const title = element('div', undefined, 'game-title');
    if (custom) {
      const option = checkLabel(game.title, chosenGames.has(game.id), checked => {
        toggleValue(chosenGames, game.id, checked);
        selectionChanged();
      });
      title.append(option.wrapper);
    } else title.textContent = game.title;
    row.append(title);
    if (game.matched) row.append(element('span', 'Installed on this PC', 'game-meta'));
    const packages = element('ul', undefined, 'packages');
    for (const item of game.packages) packages.append(packageRow(item, suggestions));
    row.append(packages);
    return row;
  });
  if (!rows.length) {
    const message = query ? 'No games match this search.' : relevant === games ? 'This catalog has no games.'
      : 'No games on this PC match this catalog. Select Choose games to browse it.';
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
  byId('publisher').textContent = reply.trusted ? `${reply.publisher} · Verified publisher` : reply.publisher;
  byId('trust-form').hidden = reply.trusted;
  byId('trust-message').textContent = reply.key_changed
    ? 'This source’s signing key changed. Get the new fingerprint directly from the publisher before continuing.'
    : 'Get the signing fingerprint directly from the publisher and compare it with this catalog.';
  byId('published-fingerprint').textContent = reply.fingerprint;
  byId('steam-scan-warning').hidden = Boolean(offlineSource) || reply.scan_complete;
  byId('download-selectors').hidden = Boolean(offlineSource);
  byId('sync-preview').hidden = Boolean(offlineSource);
  renderGames();
  renderReview();
}

function resetSource() {
  currentUrl = '';
  offlineSource = null;
  reviewed = null;
  catalog = null;
  catalogView.hidden = true;
  resultView.hidden = true;
  key.value = '';
  filter.value = '';
  page = 0;
  repairs.clear();
  removals.clear();
  chosenGames.clear();
  for (const input of modeInputs) input.checked = input.value === 'installed';
  kindInputs.trainer.checked = true;
  kindInputs.map.checked = false;
  clearError();
  status.textContent = '';
}

function previewRequest(verify) {
  if (offlineSource) {
    return { operation: 'preview', offline: true, url: offlineSource.url, fingerprint: offlineSource.fingerprint,
      removals: [...removals], verify: true };
  }
  const selection = mode();
  return {
    operation: 'preview', url: url.value.trim(), fingerprint: key.value.trim().toLowerCase(),
    mode: selection, selected: selection === 'custom' ? [...chosenGames] : [],
    kinds: Object.keys(kindInputs).filter(kind => kindInputs[kind].checked),
    repairs: [...repairs], removals: [...removals], verify,
  };
}

async function requestPreview(trigger, { verify = false, openCatalog = false } = {}) {
  if (busy || (!offlineSource && !byId('source-form').reportValidity())) return;
  clearError();
  selectionChanged();
  const request = previewRequest(verify);
  setBusy(true);
  status.textContent = verify ? 'Checking installed games and managed files…' : 'Reading the catalog…';
  const reply = await call(request);
  setBusy(false);
  if (!reply?.ok || !Array.isArray(reply.packages) || !Array.isArray(reply.actions)) {
    showError(reply?.code);
    trigger?.focus();
    return;
  }
  currentUrl = request.url;
  reviewed = { request, reply };
  showCatalog(reply);
  status.textContent = offlineSource ? 'Installed packs ready to review.'
    : verify ? 'Sync preview ready.' : 'Catalog preview ready.';
  if (openCatalog) byId('catalog-heading').focus();
  else (applyButton.disabled ? byId('review-heading') : applyButton).focus();
}

async function showSources() {
  const reply = await call({ operation: 'sources' });
  if (!reply?.ok || !Array.isArray(reply.sources)) return;
  sources = reply.sources.filter(source => typeof source?.url === 'string' && typeof source.publisher === 'string' &&
    typeof source.fingerprint === 'string');
  const options = sources.map((source, index) => {
    const option = element('option', `${source.publisher} · ${source.fingerprint.slice(0, 8)}`);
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

async function apply() {
  if (busy || applyButton.disabled) return;
  const { request, reply } = reviewed;
  clearError();
  setBusy(true);
  status.textContent = 'Applying the reviewed changes…';
  const outcome = await call({ ...request, operation: 'apply', token: reply.token });
  setBusy(false);
  if (!outcome?.ok) {
    showError(outcome?.code);
    if (outcome?.code === 'PREVIEW_CHANGED') {
      selectionChanged();
      byId('review-changes').focus();
    } else applyButton.focus();
    return;
  }
  selectionChanged();
  repairs.clear();
  removals.clear();
  key.value = '';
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
    ? `${changeCount(plan.actions.length)} · ${bytes(plan.download_bytes)} download · ${bytes(plan.disk_bytes)} disk space.`
    : 'Refresh the local library using the files already on this PC.';
  byId('confirm-removal').hidden = removalCount === 0;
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
  byId('source-form').addEventListener('submit', event => {
    event.preventDefault();
    if (offlineSource || url.value.trim() !== currentUrl) resetSource();
    else {
      // A publisher may have rotated its key or withdrawn a selected package.
      key.value = '';
      repairs.clear();
      removals.clear();
      chosenGames.clear();
    }
    void requestPreview(byId('fetch-catalog'), { openCatalog: true });
  });
  byId('trust-form').addEventListener('submit', event => {
    event.preventDefault();
    void requestPreview(event.submitter);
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
    if (entry) url.value = entry.url;
  });
  byId('manage-saved').addEventListener('click', event => {
    const entry = sources[Number(sourceList.value)];
    if (!entry || sourceList.value === '') return;
    resetSource();
    offlineSource = entry;
    url.value = entry.url;
    void requestPreview(event.currentTarget, { openCatalog: true });
  });
  key.addEventListener('input', selectionChanged);
  for (const input of modeInputs) input.addEventListener('change', () => {
    page = 0;
    selectionChanged();
    renderGames();
  });
  for (const input of Object.values(kindInputs)) input.addEventListener('change', selectionChanged);
  filter.addEventListener('input', () => {
    page = 0;
    renderGames();
  });
  byId('prev-games').addEventListener('click', () => { page--; renderGames(); });
  byId('next-games').addEventListener('click', () => { page++; renderGames(); });
  byId('review-changes').addEventListener('click', event => { void requestPreview(event.currentTarget); });
  byId('sync-preview').addEventListener('click', event => { void requestPreview(event.currentTarget, { verify: true }); });
  applyButton.addEventListener('click', confirmApply);
  byId('cancel-changes').addEventListener('click', () => confirmDialog.close());
  byId('confirm-changes').addEventListener('click', () => {
    confirmDialog.close();
    void apply();
  });
  void showSources();
}
