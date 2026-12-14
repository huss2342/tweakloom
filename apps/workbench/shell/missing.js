'use strict';

const refreshLibrary = window.tweakloomStartup?.refreshLocalLibrary;
const openLibrary = window.tweakloomStartup?.openLibraryFolder;
const page = document.querySelector('main');
const button = document.getElementById('refresh-library');
const folder = document.getElementById('open-library');
const status = document.getElementById('refresh-status');
const downloads = document.getElementById('open-downloads');
const openDownloads = window.tweakloomStartup?.openDownloads;

if (openDownloads) {
  downloads.hidden = false;
  downloads.addEventListener('click', () => void openDownloads());
}

if (openLibrary) {
  folder.hidden = false;
  folder.addEventListener('click', async () => {
    folder.disabled = true;
    button.disabled = true;
    let opened;
    try { opened = await openLibrary(); } catch {}
    page.dataset.state = 'manual';
    status.textContent = opened ? 'Copy your library files here, then select Build local library.'
      : 'Could not open the folder. Check that Tweakloom is in a writable folder on this PC.';
    folder.disabled = false;
    button.disabled = false;
    if (document.activeElement === document.body) folder.focus();
  });
}

if (refreshLibrary) {
  button.hidden = false;
  button.addEventListener('click', async () => {
    button.disabled = true;
    folder.disabled = true;
    page.dataset.state = 'busy';
    status.textContent = 'Building your local library…';
    let result;
    try { result = await refreshLibrary(); } catch {}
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
      status.textContent = 'Could not build the library. Put the _meta, games, and titles folders directly in data/library and try again.';
    }
    button.disabled = false;
    folder.disabled = false;
    if (document.activeElement === document.body) button.focus();
  });
} else {
  // Opened outside the app: the developer steps are the only way forward.
  page.dataset.state = 'manual';
  document.getElementById('lede').textContent = 'Open Tweakloom.exe to set up your library.';
  document.getElementById('setup-steps').hidden = true;
  document.getElementById('developer-steps').open = true;
}
