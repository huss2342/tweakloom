'use strict';

const repository = 'huss2342/tweakloom';
const releases = `https://github.com/${repository}/releases`;
const platforms = [
  { id: 'windows', name: 'Windows', downloads: [
    { format: 'Setup executable', filename: 'Tweakloom-Setup-windows-x64.exe', label: 'Download Windows setup' },
    { format: 'Portable ZIP', filename: 'Tweakloom-windows-x64.zip', label: 'Download Windows ZIP' },
  ] },
  { id: 'linux', name: 'Linux', downloads: [
    { format: 'Portable archive', filename: 'Tweakloom-linux-x64.tar.gz', label: 'Download Linux archive' },
  ] },
];

function showReleasesLink(platform, message) {
  const download = document.getElementById(`${platform.id}-download`);
  download.href = releases;
  download.textContent = `View ${platform.name} releases`;
  document.getElementById(`${platform.id}-status`).textContent = message;
}

function showAsset(platform, release) {
  const uploaded = new Map((release.assets ?? []).filter(file => file.state === 'uploaded').map(file => [file.name, file]));
  const install = platform.downloads.find(file => uploaded.has(file.filename));
  if (!install) {
    showReleasesLink(platform, `The latest release has no ${platform.name} download.`);
    return;
  }

  const download = document.getElementById(`${platform.id}-download`);
  const asset = uploaded.get(install.filename);
  download.href = `${releases}/latest/download/${install.filename}`;
  download.textContent = install.label;
  const details = [`${platform.name} x64`, install.format];
  if (typeof release.tag_name === 'string' && release.tag_name.length <= 40) details.push(release.tag_name);
  if (Number.isSafeInteger(asset.size) && asset.size > 0) {
    details.push(`${Math.ceil(asset.size / 1_000_000).toLocaleString()} MB`);
  }
  document.getElementById(`${platform.id}-status`).textContent = details.join(' · ');
}

async function showLatestRelease() {
  const response = await fetch(`https://api.github.com/repos/${repository}/releases/latest`, {
    signal: AbortSignal.timeout(5000),
  });
  if (response.status === 404) {
    for (const platform of platforms) {
      showReleasesLink(platform, 'Awaiting its first release.');
    }
    return;
  }
  if (!response.ok) return;

  const release = await response.json();
  for (const platform of platforms) showAsset(platform, release);
}

showLatestRelease().catch(() => {
  // The default download links work independently of the version lookup.
});

const copyStatus = document.getElementById('copy-status');
for (const button of document.querySelectorAll('.copy-button')) {
  const field = document.getElementById(button.dataset.copy);
  button.hidden = false;
  button.addEventListener('click', async () => {
    copyStatus.textContent = '';
    try {
      await navigator.clipboard.writeText(field.value);
      copyStatus.textContent = button.dataset.copied;
    } catch {
      field.focus();
      field.select();
      copyStatus.textContent = 'Text selected. Use your browser’s Copy command.';
    }
  });
}
