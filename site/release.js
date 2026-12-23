'use strict';

const repository = 'huss2342/tweakloom';
const platforms = [
  { id: 'windows', name: 'Windows', downloads: [
    { format: 'Setup executable', filename: 'Tweakloom-Setup-windows-x64.exe' },
    { format: 'Portable ZIP', filename: 'Tweakloom-windows-x64.zip' },
  ] },
  { id: 'linux', name: 'Linux', downloads: [
    { format: 'Portable archive', filename: 'Tweakloom-linux-x64.tar.gz' },
  ] },
];

function showAsset(platform, release) {
  const download = document.getElementById(`${platform.id}-download`);
  const status = document.getElementById(`${platform.id}-status`);
  const uploaded = new Map((release.assets ?? []).filter(file => file.state === 'uploaded').map(file => [file.name, file]));
  const install = platform.downloads.find(file => uploaded.has(file.filename));
  if (!install) {
    status.textContent = `The latest release has no ${platform.name} download.`;
    return;
  }

  const asset = uploaded.get(install.filename);
  download.href = `https://github.com/${repository}/releases/latest/download/${install.filename}`;
  download.textContent = `Download for ${platform.name}`;
  const details = [`${platform.name} x64`, install.format];
  if (typeof release.tag_name === 'string' && release.tag_name.length <= 40) details.push(release.tag_name);
  if (Number.isSafeInteger(asset.size) && asset.size > 0) {
    details.push(`${Math.ceil(asset.size / 1_000_000).toLocaleString()} MB`);
  }
  status.textContent = details.join(' · ');
}

async function showLatestRelease() {
  const response = await fetch(`https://api.github.com/repos/${repository}/releases/latest`, {
    signal: AbortSignal.timeout(5000),
  });
  if (response.status === 404) {
    for (const platform of platforms) {
      document.getElementById(`${platform.id}-status`).textContent = 'Awaiting its first release.';
    }
    return;
  }
  if (!response.ok) return;

  const release = await response.json();
  for (const platform of platforms) showAsset(platform, release);
}

showLatestRelease().catch(() => {
  // The link already points to the Releases page if the API is unavailable.
});
