// The reviewed inputs for the developer workbench executable. Packaging stages
// exactly these files and nothing else: no recursive checkout copy, no tests,
// no generated catalog, no mirror data and no customer launcher code.
export const PACKAGE_INPUTS = Object.freeze([
  'desktop/main.cjs',
  'desktop/policy.cjs',
  'desktop/steam.cjs',
  'desktop/library-ipc.cjs',
  'desktop/offline.cjs',
  'desktop/datapack-ipc.cjs',
  'desktop/running-game.cjs',
  'desktop/controls-store.cjs',
  'desktop/controls-ipc.cjs',
  'desktop/mods-ipc.cjs',
  'desktop/controls-overlay.cjs',
  'desktop/controls-shortcut.cjs',
  'desktop/key-scheme.cjs',
  'desktop/fullscreen-state.cjs',
  'desktop/control-repeat.cjs',
  'desktop/tophat-protocol.cjs',
  'desktop/trainerlib-session.cjs',
  'desktop/trainer-controller.cjs',
  'desktop/trainer-launch-proof.cjs',
  'desktop/trainer-native-runtime.cjs',
  'desktop/trainer-ipc.cjs',
  'desktop/game-launch.cjs',
  'desktop/trainer-shortcuts.cjs',
  'desktop/own-session.cjs',
  'desktop/own-runtime.cjs',
  'desktop/process-fence.cjs',
  'desktop/trainer-group.cjs',
  'desktop/ce-bridge.cjs',
  'desktop/ce-bridge.lua',
  'desktop/ce-session.cjs',
  'desktop/ce-runtime.cjs',
  'desktop/launch-only.cjs',
  'desktop/lua-watch.cjs',
  'desktop/window-chrome.cjs',
  'desktop/appearance.cjs',
  'desktop/art-accent.cjs',
  'desktop/game-aliases.cjs',
  'desktop/overlay-preload.cjs',
  'desktop/preload.cjs',
  'shell/missing.html',
  'shell/missing.js',
  'shell/datapacks.html',
  'shell/datapacks.css',
  'shell/datapacks.js',
  'shell/theme.css',
  'shell/overlay.html',
  'shell/overlay.css',
  'shell/overlay.js',
]);

// Same fuse policy the customer launcher enforces. The workbench is an
// unsigned developer tool, but a disabled RunAsNode and an asar-only load are
// just as correct here.
export const FUSE_POLICY = Object.freeze({
  RunAsNode: false,
  EnableCookieEncryption: true,
  EnableNodeOptionsEnvironmentVariable: false,
  EnableNodeCliInspectArguments: false,
  EnableEmbeddedAsarIntegrityValidation: true,
  OnlyLoadAppFromAsar: true,
  LoadBrowserProcessSpecificV8Snapshot: false,
  GrantFileProtocolExtraPrivileges: false,
  WasmTrapHandlers: true,
});

export const MAX_INPUT_BYTES = 1024 * 1024;
export const MAX_ARCHIVE_BYTES = 8 * 1024 * 1024;
export const MAX_EXECUTABLE_BYTES = 512 * 1024 * 1024;
export const APP_NAME = 'Tweakloom Workbench';
export const BUILD_SUBDIRECTORY = 'workbench-build';
export const STAGE_PREFIX = 'workbench-stage-';

// A test-only copy with the two inspection fuses enabled, so a packaged binary
// can be driven by Playwright. It is written to its own directory, marked
// instrumented in its receipt, and is never the artifact anyone should run.
export const INSTRUMENTED_BUILD_SUBDIRECTORY = 'workbench-instrumented';
export const INSTRUMENTED_FUSE_OVERRIDES = Object.freeze([
  'EnableNodeOptionsEnvironmentVariable',
  'EnableNodeCliInspectArguments',
]);
