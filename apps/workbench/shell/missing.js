'use strict';

const startup = window.tweakloomStartup;
const page = document.querySelector('main');
const empty = document.getElementById('start-empty');
const downloads = document.getElementById('open-downloads');
const importLibrary = document.getElementById('import-library');
const build = document.getElementById('refresh-library');
const folder = document.getElementById('open-library');
const status = document.getElementById('refresh-status');
const buttons = [empty, downloads, folder, build];

function setEnabled(enabled, focus) {
  for (const control of buttons) control.disabled = !enabled;
  if (enabled && document.activeElement === document.body) focus.focus();
}

async function prepare(control, action, startEmpty) {
  setEnabled(false);
  page.dataset.state = 'busy';
  status.textContent = startEmpty ? 'Preparing My Games…' : 'Building your local library…';
  let result;
  try { result = await action(); } catch {}
  if (result === 'done') {
    page.dataset.state = 'done';
    status.textContent = 'Library built. Choose View > My Games to open it.';
  } else if (result === 'busy') {
    page.dataset.state = 'partial';
    status.textContent = 'A refresh is already running.';
  } else if (result === 'partial') {
    page.dataset.state = 'partial';
    status.textContent = 'Library updated. Retry the refresh to update the dashboard.';
  } else if (result === 'sync-active') {
    page.dataset.state = 'partial';
    status.textContent = 'Library sync is running. Build again after it finishes.';
  } else {
    page.dataset.state = 'error';
    status.textContent = startEmpty
      ? 'Could not prepare an empty library. If you already have library files, choose Use an existing library.'
      : 'Could not build the library. Put the _meta, games, and titles folders directly in data/library and try again.';
  }
  setEnabled(true, control);
}

if (startup) {
  empty.hidden = downloads.hidden = importLibrary.hidden = false;
  empty.addEventListener('click', () => void prepare(empty, startup.startEmpty, true));
  build.addEventListener('click', () => void prepare(build, startup.refreshLocalLibrary, false));
  downloads.addEventListener('click', () => void startup.openDownloads());
  folder.addEventListener('click', async () => {
    setEnabled(false);
    let opened;
    try { opened = await startup.openLibraryFolder(); } catch {}
    page.dataset.state = 'manual';
    status.textContent = opened ? 'Copy your library files here, then select Build local library.'
      : 'Could not open the folder. Check that Tweakloom is in a writable folder on this PC.';
    setEnabled(true, folder);
  });
  document.getElementById('developer-steps').hidden = true;
} else {
  page.dataset.state = 'manual';
  document.getElementById('lede').textContent = 'Open Tweakloom.exe to set up your library.';
  document.getElementById('developer-steps').open = true;
}
