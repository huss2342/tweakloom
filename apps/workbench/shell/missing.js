'use strict';

const refreshLibrary = window.tweakloomStartup?.refreshLocalLibrary;
const page = document.querySelector('main');
const button = document.getElementById('refresh-library');
const status = document.getElementById('refresh-status');

if (refreshLibrary) {
  button.hidden = false;
  button.addEventListener('click', async () => {
    button.disabled = true;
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
    } else {
      page.dataset.state = 'error';
      status.textContent = 'Could not build the library. Run tools/commands/Refresh Library.cmd for details.';
    }
    button.disabled = false;
    if (document.activeElement === document.body) button.focus();
  });
} else {
  // Opened outside the app: the developer steps are the only way forward.
  page.dataset.state = 'manual';
  document.getElementById('lede').textContent =
    'Open Tweakloom.exe to build your library, or generate the developer dashboard from your terminal.';
  document.getElementById('developer-steps').open = true;
}
