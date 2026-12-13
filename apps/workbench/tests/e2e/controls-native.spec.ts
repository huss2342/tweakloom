import { test, expect } from '@playwright/test';
import { electron } from './quiet-electron';
import { copyFile, link, mkdir, mkdtemp, readdir, readFile, rm, writeFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { createPackage } from '@electron/asar';
import { flipFuses, getCurrentFuseWire, FuseState, FuseV1Options, FuseVersion } from '@electron/fuses';
import { fixtureTempDirectory } from '../fixture-temp.cjs';
import { FUSE_POLICY, PACKAGE_INPUTS } from '../../scripts/inputs.mjs';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const require = createRequire(import.meta.url);
const ELECTRON = require('electron') as string;
const project = fileURLToPath(new URL('../..', import.meta.url));
const MAIN = path.join(project, 'desktop', 'main.cjs');

// Hard-link the locked Electron runtime and copy only the executable whose fuse
// wire is rewritten, so the test never modifies node_modules.
async function mirrorRuntime(source: string, target: string, executable: string) {
  await mkdir(target, { recursive: true });
  for (const entry of await readdir(source, { withFileTypes: true })) {
    const from = path.join(source, entry.name);
    const to = path.join(target, entry.name);
    if (entry.isDirectory()) await mirrorRuntime(from, to, executable);
    else if (from === executable) await copyFile(from, to);
    else await link(from, to).catch(() => copyFile(from, to));
  }
}

test('hardened asar package opens the overlay with file protocol privileges disabled', async () => {
  test.skip(process.platform !== 'win32', 'Hardened Windows package layout');
  test.setTimeout(180_000);
  // Same volume as node_modules so the runtime can be hard-linked; Git-ignored.
  const base = path.join(project, '..', '..', '.workbench', 'controls-native-hardened');
  await mkdir(base, { recursive: true });
  const parent = await mkdtemp(path.join(base, 'run-'));
  try {
    const runtime = path.join(parent, 'runtime');
    await mirrorRuntime(path.dirname(ELECTRON), runtime, ELECTRON);
    const executable = path.join(runtime, path.basename(ELECTRON));
    // The package policy disables Electron's extra file:// privileges; with it,
    // Chromium's own file loader cannot read pages inside app.asar. Inspection
    // fuses stay enabled here only so Playwright can drive this fixture copy.
    expect(FUSE_POLICY.GrantFileProtocolExtraPrivileges).toBe(false);
    expect(await flipFuses(executable, { version: FuseVersion.V1,
      [FuseV1Options.GrantFileProtocolExtraPrivileges]: FUSE_POLICY.GrantFileProtocolExtraPrivileges,
      [FuseV1Options.EnableCookieEncryption]: FUSE_POLICY.EnableCookieEncryption })).toBe(1);
    expect((await getCurrentFuseWire(executable))[FuseV1Options.GrantFileProtocolExtraPrivileges])
      .toBe(FuseState.DISABLE);

    // Reviewed package inputs only, archived under a '#' directory like the owner's checkout.
    const stage = path.join(parent, 'stage');
    for (const input of PACKAGE_INPUTS) {
      await mkdir(path.dirname(path.join(stage, input)), { recursive: true });
      await copyFile(path.join(project, input), path.join(stage, input));
    }
    await writeFile(path.join(stage, 'package.json'), JSON.stringify({ name: 'tweakloom-workbench',
      productName: 'Tweakloom Workbench', version: '0.0.0', main: 'desktop/main.cjs' }));
    const archive = path.join(parent, '#hardened app', 'resources', 'app.asar');
    await mkdir(path.dirname(archive), { recursive: true });
    await createPackage(stage, archive);

    const root = path.join(parent, 'workspace', '.workbench');
    const profile = path.join(parent, 'profile');
    await mkdir(path.join(root, 'mirror-catalog'), { recursive: true });
    await mkdir(profile, { recursive: true });
    await writeFile(path.join(root, 'mirror-catalog/browser.html'),
      '<!doctype html><html><head><meta charset="utf-8"></head><body><h1>Fictional catalog</h1></body></html>');
    const app = await electron.launch({
      executablePath: executable,
      args: [path.join(archive, 'desktop', 'main.cjs'), `--workbench=${root}`, '--view=catalog'],
      env: { ...process.env, PATH: '', TWEAKLOOM_WORKBENCH_USER_DATA_DIR: profile,
        TWEAKLOOM_WORKBENCH_TEST_STEAM_ROOTS: '[]', TWEAKLOOM_WORKBENCH_TEST_DISABLE_GLOBAL_SHORTCUTS: '1' },
    });
    try {
      const page = await app.firstWindow();
      const shown = await page.evaluate(() => (window as any).tweakloomControls.showOverlay({
        titleId: 'fictional-hardened', title: 'Fictional hardened overlay',
        controls: [{ id: 'fictional-control', name: 'Fictional speed', type: 'toggle', shortcut: 'Num1' }],
      }).then((value: unknown) => ({ value }), (error: Error) => ({ error: error.message })));
      // Path-free flags: a saved fixed display is not connected; a recent shortcut check found the
      // connected game in exclusive full screen.
      expect(shown).toEqual({ value: { visible: false, shortcutRegistered: false, displayMissing: false,
        fullscreenExclusive: false } });
      await expect.poll(() => app.windows().length).toBe(2);
      const overlay = app.windows().find((window) => window !== page)!;
      expect(overlay.url()).toBe(pathToFileURL(path.join(archive, 'shell', 'overlay.html')).href);
      // Title and rows come from overlay.js; the background from theme.css tokens via overlay.css.
      await expect(overlay.locator('#overlay-title')).toHaveText('Fictional hardened overlay');
      await expect(overlay.locator('[data-control-id="fictional-control"]')).toContainText('Fictional speed');
      // theme.css supplies --tl-surface (#141c1b); overlay.css alone would fall back to #11191a.
      expect(await overlay.evaluate(() => getComputedStyle(document.body).backgroundColor)).toBe('rgb(20, 28, 27)');
      // The overlay's own close request passes the exact sender check inside app.asar.
      await overlay.locator('#overlay-close').click();
      await expect.poll(() => app.evaluate(({ BrowserWindow }) => (globalThis as any).__tweakloomQuietWindowCalls
        .some((call: { windowId: number; method: string }) => call.method === 'hide' && BrowserWindow.fromId(call.windowId)
          ?.getTitle() === 'Tweakloom Controls'))).toBe(true);
    } finally {
      await app.close();
    }
  } finally {
    await rm(parent, { recursive: true, force: true, maxRetries: 4 });
  }
});

test('native preferences survive app restart and native overlay renders fictional controls offline', async () => {
  const parent = await mkdtemp(path.join(fixtureTempDirectory(), 'workbench-controls-native-'));
  try {
    const root = path.join(parent, '.workbench');
    const profile = path.join(parent, 'profile');
    await mkdir(path.join(root, 'mirror-catalog'), { recursive: true });
    await mkdir(profile, { recursive: true });
    await writeFile(path.join(root, 'mirror-catalog/browser.html'),
      '<!doctype html><html><head><meta charset="utf-8"></head><body><h1>Fictional catalog</h1></body></html>');
    const launch = () => electron.launch({
      executablePath: ELECTRON,
      args: [MAIN, `--workbench=${root}`, '--view=catalog'],
      env: { ...process.env, PATH: '', TWEAKLOOM_WORKBENCH_USER_DATA_DIR: profile,
        TWEAKLOOM_WORKBENCH_TEST_STEAM_ROOTS: '[]', TWEAKLOOM_WORKBENCH_TEST_DISABLE_GLOBAL_SHORTCUTS: '1' },
    });
    let app = await launch();
    try {
      const page = await app.firstWindow();
      const unavailable = await page.evaluate(async()=>{
        const native=(window as any).tweakloomTrainer;
        try {await native.start({titleId:'fictional-title',variantId:'1'});return null;}
        catch(error:any){return{message:error.message,state:await native.state()};}
      });
      expect(unavailable?.message).toContain('[TweakloomNative:NATIVE_START_FAILED]');
      expect(unavailable?.message).not.toContain(parent);
      expect(unavailable?.state.phase).toBe('failed');
      expect(unavailable?.state.cleanup.required).toBe(false);
      const saved = await page.evaluate(async () => {
        const api = (window as any).tweakloomControls;
        let changed: any;
        const unsubscribe = api.onChanged((value: unknown) => { changed = value; });
        const snapshot = await api.update({ kind: 'favorite', id: 'fictional-control', value: true });
        await api.update({ kind: 'shortcut', id: 'fictional-control', value: 'ctrl+shift+f8' });
        await api.update({ kind: 'variant', titleId: 'fictional-title', value: 'fixture-variant' });
        await api.update({ kind: 'overlay', value: { opacity: 0.75, alwaysOnTop: true, favoritesOnly: true } });
        const shown = await api.showOverlay({ titleId: 'fictional-title', title: '<Fixture & Friends>', controls: [
          { id: 'fictional-control', name: '<Speed & Safety>', type: 'toggle', shortcut: 'Control+Shift+F8' },
          { id: 'waiting-control', name: 'Unavailable control', type: 'button', shortcut: '' },
        ] });
        unsubscribe();
        return { snapshot, shown, changed };
      });
      expect(saved.snapshot.favorites).toContain('fictional-control');
      // The quiet launcher suppresses native visibility; the real overlay
      // BrowserWindow, preload, DOM and persistence are still exercised below.
      expect(saved.shown.visible).toBe(false);
      expect(saved.shown.shortcutRegistered).toBe(false);
      await expect.poll(() => app.windows().length).toBe(2);
      const overlay = app.windows().find((window) => window !== page)!;
      await expect(overlay.locator('#overlay-title')).toHaveText('<Fixture & Friends>');
      await expect(overlay.locator('[data-control-id="fictional-control"]')).toContainText('<Speed & Safety>');
      // Saved keys are shown as on the library rows ("Ctrl"), while the stored value stays canonical.
      await expect(overlay.locator('[data-control-id="fictional-control"]')).toContainText('Ctrl+Shift+F8');
      await expect(overlay.locator('[data-control-id="waiting-control"]')).toHaveCount(0);
      await expect(overlay.locator('#trainer-status')).toHaveText('Waiting for trainer connection');
      await expect(overlay.locator('[data-control-id="fictional-control"] input:enabled, [data-control-id="fictional-control"] button:enabled'))
        .toHaveCount(0);
      await expect(overlay.getByRole('checkbox', { name:'<Speed & Safety> · Outcome unknown' })).toBeDisabled();
      await expect(overlay.locator('#favorite-marker-fictional-control')).toBeVisible();
      expect(overlay.url().startsWith('file:')).toBe(true);
      expect(await app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows().length)).toBe(2);
      expect(await app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows().every(window =>
        !window.isVisible() && window.webContents.isAudioMuted()
        && window.webContents.getLastWebPreferences().sandbox))).toBe(true);
      const dispatch = await app.evaluate(({ BrowserWindow }) => {
        const window = BrowserWindow.getAllWindows().find(window => window.getTitle() === 'Tweakloom Controls')!;
        const calls = (globalThis as any).__tweakloomQuietWindowCalls as { windowId: number; method: string }[];
        return { windowId: window.id,
          shows: calls.filter(call => call.windowId === window.id && ['show', 'showInactive'].includes(call.method)).length,
          hides: calls.filter(call => call.windowId === window.id && call.method === 'hide').length };
      });
      expect(dispatch.shows).toBeGreaterThan(0);
      await overlay.locator('#overlay-close').click();
      await expect.poll(() => app.evaluate((_electron, id) =>
        ((globalThis as any).__tweakloomQuietWindowCalls as { windowId: number; method: string }[])
          .filter(call => call.windowId === id && call.method === 'hide').length, dispatch.windowId))
        .toBe(dispatch.hides + 1);
      await expect.poll(() => app.evaluate(({ BrowserWindow }) =>
        BrowserWindow.getAllWindows().find((window) => window.getTitle() === 'Tweakloom Controls')?.isVisible()))
        .toBe(false);
    } finally {
      await app.close();
    }

    // A second Electron process reads the same workbench root, independent of userData.
    app = await launch();
    try {
      const page = await app.firstWindow();
      const snapshot = await page.evaluate(() => (window as any).tweakloomControls.preferences());
      expect(snapshot.favorites).toEqual(['fictional-control']);
      expect(snapshot.shortcuts['fictional-control']).toBe('Control+Shift+F8');
      expect(snapshot.variants['fictional-title']).toBe('fixture-variant');
      expect(snapshot.overlay.opacity).toBe(0.75);
      const persisted = JSON.parse(await readFile(path.join(root, 'library-preferences.json'), 'utf8'));
      expect(persisted.schema).toBe(1);
      expect(snapshot.revision).toBe(4);
    } finally {
      await app.close();
    }
  } finally {
    await rm(parent, { recursive: true, force: true });
  }
});

test('auto-repeat choices round-trip through native IPC, preferences and the overlay without a trainer', async () => {
  const parent = await mkdtemp(path.join(fixtureTempDirectory(), 'workbench-auto-repeat-'));
  try {
    const root = path.join(parent, '.workbench');
    const profile = path.join(parent, 'profile');
    await mkdir(path.join(root, 'mirror-catalog'), { recursive: true });
    await mkdir(profile, { recursive: true });
    await writeFile(path.join(root, 'mirror-catalog/browser.html'),
      '<!doctype html><html><head><meta charset="utf-8"></head><body><h1>Fictional catalog</h1></body></html>');
    const app = await electron.launch({
      executablePath: ELECTRON,
      args: [MAIN, `--workbench=${root}`, '--view=catalog'],
      env: { ...process.env, PATH: '', TWEAKLOOM_WORKBENCH_USER_DATA_DIR: profile,
        TWEAKLOOM_WORKBENCH_TEST_STEAM_ROOTS: '[]', TWEAKLOOM_WORKBENCH_TEST_DISABLE_GLOBAL_SHORTCUTS: '1' },
    });
    try {
      const page = await app.firstWindow();
      const before = await page.evaluate(async () => {
        const api = (window as any).tweakloomControls;
        (window as any).seenPreferences = [];
        api.onChanged((snapshot: any) => (window as any).seenPreferences.push(snapshot.autoRepeat));
        const status = await api.autoRepeatState();
        const saved = await api.update({ kind: 'auto-repeat', id: 'ref:1:fixture-action', value: 2 });
        const rejected = await api.update({ kind: 'auto-repeat', id: 'ref:1:fixture-action', value: 3 })
          .then(() => 'saved', () => 'rejected');
        await api.showOverlay({ titleId: 'fictional-title', title: 'Fixture overlay', controls: [
          { id: 'ref:1:fixture-action', name: 'Fixture refill', type: 'button', shortcut: 'F3' },
          { id: 'ref:1:fixture-toggle', name: 'Fixture shield', type: 'toggle', shortcut: '' },
        ] });
        return { status, saved: saved.autoRepeat, rejected };
      });
      // No trainer is running: nothing repeats, and the saved choice waits for one.
      expect(before.status).toEqual({ schema: 1, revision: 0, generation: 0, titleId: null, variantId: null, controls: [] });
      expect(before.saved).toEqual({ 'ref:1:fixture-action': 2 });
      expect(before.rejected).toBe('rejected');
      await expect.poll(() => app.windows().length).toBe(2);
      const overlay = app.windows().find((window) => window !== page)!;
      const menu = overlay.getByRole('combobox', { name: 'Auto-repeat Fixture refill' });
      await expect(menu).toHaveValue('2');
      await expect(overlay.locator('[data-control-id="ref:1:fixture-action"] .repeat-state')).toHaveText('Auto · waits for trainer');
      await expect(overlay.locator('[data-control-id="ref:1:fixture-toggle"] select')).toHaveCount(0);
      await menu.selectOption('10');
      await expect(overlay.getByRole('combobox', { name: 'Auto-repeat Fixture refill' })).toHaveValue('10');
      await expect.poll(() => page.evaluate(() => (window as any).seenPreferences.at(-1)))
        .toEqual({ 'ref:1:fixture-action': 10 });
      // The overlay cannot set a control it is not showing as a one-shot action.
      expect(await overlay.evaluate(() => (window as any).tweakloomOverlay
        .setAutoRepeat({ controlId: 'ref:1:fixture-toggle', seconds: 1 }).then(() => 'saved', () => 'denied'))).toBe('denied');
      const persisted = JSON.parse(await readFile(path.join(root, 'library-preferences.json'), 'utf8'));
      expect(persisted.autoRepeat).toEqual({ 'ref:1:fixture-action': 10 });
    } finally {
      await app.close();
    }
  } finally {
    await rm(parent, { recursive: true, force: true });
  }
});
