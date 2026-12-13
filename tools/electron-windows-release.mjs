// Published in the Electron v44.11.5 release's SHASUMS256.txt.
export const windowsElectronRelease = Object.freeze({
  version: '44.11.5',
  archive: 'electron-v44.11.5-win32-x64.zip',
  sha256: '2938040ee81382bb8a99954425a316fee17f23d55f5be0ef413275f7e793c8af',
});

// Historical unsigned evidence can still be checked against its own vendor pin.
// New package builds and release preparation require windowsElectronRelease.
const reviewedArchives = new Map([
  ['44.11.4', '602901288523b60f5a2677dcff2f540d73b0d2972fa6e8a23d6ce8a3de22b1f1'],
  [windowsElectronRelease.version, windowsElectronRelease.sha256],
]);

export function matchesReviewedWindowsArchive(version, digest) {
  return reviewedArchives.has(version) && reviewedArchives.get(version) === digest;
}

export function windowsElectronDownload(version, cacheRoot) {
  if (version !== windowsElectronRelease.version)
    throw new Error('Update the reviewed Windows Electron archive checksum for this version');
  return {
    cacheRoot,
    checksums: { [windowsElectronRelease.archive]: windowsElectronRelease.sha256 },
  };
}
