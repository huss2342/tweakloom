// The Linux download has its own app entry and ships no Windows runtime,
// game library, trainer files, fixtures, caches, or user preferences.
export const LINUX_PACKAGE_INPUTS = Object.freeze([
  'desktop/linux-main.cjs',
  'desktop/linux-preload.cjs',
  'desktop/linux-store.cjs',
  'desktop/offline.cjs',
  'shell/linux.html',
  'shell/linux.js',
  'shell/linux.css',
  'shell/theme.css',
]);

export const LINUX_RELEASE_ASSET = 'Tweakloom-linux-x64.tar.gz';
export const LINUX_APP_NAME = 'Tweakloom';

// Electron's v44.11.5 release SHASUMS256.txt.
export const LINUX_ELECTRON = Object.freeze({
  version: '44.11.5',
  archive: 'electron-v44.11.5-linux-x64.zip',
  sha256: '765b846228245704d7796aaa8621b753cc5bbb9aec8d7ccd32c5fc268aa0348a',
});
