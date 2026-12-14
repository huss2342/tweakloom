import { test, expect, type ElectronApplication, type Page } from '@playwright/test';
import { electron } from './quiet-electron';
import { execFileSync } from 'node:child_process';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import path from 'node:path';

// Real generated library, map and dashboard pages over fictional data, plus the
// first-run page. Windows only: other platforms keep the native frame.
test.skip(process.platform !== 'win32', 'The title bar strip replaces the Windows caption only');

const BAR = 34;
let fixture: string;
let workbench: string;
const shots = () => process.env.TWEAKLOOM_TITLEBAR_SCREENSHOTS;

test.beforeAll(async () => {
  const output = path.resolve('../../.workbench/workbench-tests-fixtures');
  await mkdir(output, { recursive: true });
  fixture = await mkdtemp(path.join(output, 'titlebar-'));
  execFileSync('python', ['tests/render-library-fixture.py', fixture], { cwd: process.cwd() });
  execFileSync('python', ['tests/render-titlebar-fixture.py', fixture], { cwd: process.cwd() });
  workbench = path.join(fixture, '.workbench');
});
test.afterAll(async () => { if (fixture) await rm(fixture, { recursive: true, force: true }); });

async function launch(root: string, profile: string, view = 'my-games') {
  const app = await electron.launch({
    args: ['desktop/main.cjs', `--workbench=${root}`, `--view=${view}`],
    env: { ...process.env, TWEAKLOOM_WORKBENCH_USER_DATA_DIR: profile,
      TWEAKLOOM_WORKBENCH_TEST_STEAM_ROOTS: '[]', TWEAKLOOM_WORKBENCH_TEST_DISABLE_GLOBAL_SHORTCUTS: '1' },
  });
  const page = await app.firstWindow();
  await expect(page.locator('#tl-titlebar')).toBeVisible();
  return { app, page };
}

const pinned = (app: ElectronApplication) => app.evaluate(({ BrowserWindow }) =>
  BrowserWindow.getAllWindows()[0].isAlwaysOnTop());
const menuChecked = (app: ElectronApplication) => app.evaluate(({ Menu }) =>
  Menu.getApplicationMenu()!.getMenuItemById('view-always-on-top')!.checked);

async function snap(page: Page, name: string, testInfo: any) {
  const file = testInfo.outputPath(`${name}.png`);
  await page.screenshot({ path: file });
  const directory = shots();
  if (directory) {
    await mkdir(directory, { recursive: true });
    await writeFile(path.join(directory, `${name}.png`), await readFile(file));
  }
}

// Nothing a user needs may sit under the strip, before or after scrolling.
async function expectClear(page: Page, selectors: string[]) {
  const report = await page.evaluate(({ selectors, bar }) => {
    const bar_ = document.getElementById('tl-titlebar')!.getBoundingClientRect();
    const tops = Object.fromEntries(selectors.map(selector => {
      const node = document.querySelector(selector);
      return [selector, node ? Math.round(node.getBoundingClientRect().top) : null];
    }));
    const overflowX = document.documentElement.scrollWidth > innerWidth;
    // Compare with the strip removed: it must not add horizontal overflow.
    const html = document.documentElement;
    const mode = html.getAttribute('data-tl-titlebar')!;
    html.removeAttribute('data-tl-titlebar');
    const baseOverflowX = html.scrollWidth > innerWidth;
    html.setAttribute('data-tl-titlebar', mode);
    return { barTop: bar_.top, barHeight: bar_.height, barRight: bar_.right, tops, bar, overflowX, baseOverflowX };
  }, { selectors, bar: BAR });
  expect(report.barTop).toBe(0);
  expect(report.barHeight).toBe(BAR);
  expect(report.barRight).toBeLessThanOrEqual(await page.evaluate(() => innerWidth));
  expect(report.overflowX).toBe(report.baseOverflowX);
  for (const [selector, top] of Object.entries(report.tops)) {
    expect(top, selector).not.toBeNull();
    expect(top!, selector).toBeGreaterThanOrEqual(BAR);
  }
}

test('title bar sits above every main-window page without covering content', async ({}, testInfo) => {
  test.setTimeout(120000);
  const { app, page } = await launch(workbench, path.join(fixture, 'profile-pages'));
  const errors: string[] = [];
  page.on('pageerror', error => errors.push(error.message));
  try {
    // Library (generated catalog browser).
    await expect(page.locator('#page-title')).toHaveText('My Games');
    await expect(page.locator('#tl-titlebar-title')).toHaveText('My Games');
    await expect(page.locator('html')).toHaveAttribute('data-tl-titlebar', 'on');
    await expect(page.getByRole('button', { name: 'Keep on top' })).toHaveAttribute('aria-pressed', 'false');
    await expect(page.getByRole('button', { name: 'Menu' })).toHaveAttribute('aria-haspopup', 'menu');
    // The page itself gets no window API.
    expect(await page.evaluate(() => Object.keys(window).filter(key => /^tweakloom/.test(key)).sort()))
      .toEqual(['tweakloomAliases', 'tweakloomAppearance', 'tweakloomControls', 'tweakloomLibrary', 'tweakloomMods',
        'tweakloomTrainer']);
    await page.setViewportSize({ width: 1440, height: 900 });
    await expectClear(page, ['.sidebar', '.brand', '#page-title', '.content']);
    const pin = await page.locator('#tl-titlebar-pin').boundingBox();
    // Use the native caption boundary. A small Windows desktop can constrain
    // that area even when Playwright emulates a wider page viewport.
    const captionLeft = await page.evaluate(() => {
      const overlay = (navigator as Navigator & {
        windowControlsOverlay?: { visible: boolean; getTitlebarAreaRect(): DOMRect };
      }).windowControlsOverlay;
      const area = overlay?.visible ? overlay.getTitlebarAreaRect() : null;
      return area && area.width > 0 ? Math.min(innerWidth, area.right) : innerWidth - 138;
    });
    expect(pin!.x + pin!.width).toBeCloseTo(captionLeft, 0);
    await snap(page, 'library-1440', testInfo);
    await page.evaluate(() => window.scrollTo(0, 600));
    expect(await page.evaluate(() => Math.round(document.querySelector('.sidebar')!.getBoundingClientRect().top)))
      .toBe(BAR);
    expect(await page.evaluate(() => Math.round(document.querySelector('.sidebar')!.getBoundingClientRect().bottom)))
      .toBe(900);
    await page.evaluate(() => window.scrollTo(0, 0));
    await page.setViewportSize({ width: 320, height: 720 });
    await expectClear(page, ['.sidebar', '.brand', '#page-title']);
    await snap(page, 'library-320', testInfo);

    // Map page (real generated viewer): full-height layout fits below the strip.
    await page.setViewportSize({ width: 1440, height: 900 });
    await Promise.all([page.waitForURL(/maps\/demo-game\/world\.html$/),
      page.evaluate(() => location.assign(new URL('maps/demo-game/world.html', location.href).href))]);
    await expect(page.locator('#tl-titlebar-title')).toHaveText('Reference map');
    await expectClear(page, ['.map-head', '.map-layout', '.map-viewport']);
    expect(await page.evaluate(() => document.documentElement.scrollHeight <= innerHeight)).toBe(true);
    await snap(page, 'map-1440', testInfo);
    await page.setViewportSize({ width: 320, height: 720 });
    await expectClear(page, ['.map-head', '.map-stage']);
    await snap(page, 'map-320', testInfo);

    // Dashboard (real generated demo snapshot).
    await page.setViewportSize({ width: 1440, height: 900 });
    await app.evaluate(({ Menu, BrowserWindow }) => Menu.getApplicationMenu()!.getMenuItemById('view-dashboard')!
      .click(undefined, BrowserWindow.getAllWindows()[0]));
    await expect(page).toHaveURL(/dashboard\.html$/);
    await expect(page.locator('#tl-titlebar-title')).toHaveText('Dashboard');
    await expectClear(page, ['.sidebar', '.brand', '.content']);
    await snap(page, 'dashboard-1440', testInfo);
    await page.evaluate(() => window.scrollTo(0, 600));
    expect(await page.evaluate(() => Math.round(document.querySelector('.sidebar')!.getBoundingClientRect().top)))
      .toBe(BAR);
    await page.evaluate(() => window.scrollTo(0, 0));
    await page.setViewportSize({ width: 320, height: 720 });
    await expectClear(page, ['.sidebar', '.brand', '.content']);
    await snap(page, 'dashboard-320', testInfo);
    // Keyboard focus on the skip link appears below the strip.
    await page.keyboard.press('Tab');
    const skip = await page.evaluate(() => {
      const active = document.activeElement as HTMLElement;
      return { skip: active?.classList.contains('skip'), top: active?.getBoundingClientRect().top };
    });
    if (skip.skip) expect(skip.top).toBeGreaterThanOrEqual(BAR);
    expect(errors).toEqual([]);
  } finally { await app.close(); }
});

test('first-run page gets the strip without content underneath', async ({}, testInfo) => {
  const empty = await mkdtemp(path.join(fixture, 'empty-'));
  await mkdir(path.join(empty, '.workbench'));
  const { app, page } = await launch(path.join(empty, '.workbench'), path.join(empty, 'profile'), 'dashboard');
  try {
    await expect(page).toHaveURL('tweakloom-shell://startup/missing.html');
    // The native title (and so the strip) names the unavailable view.
    await expect(page.locator('#tl-titlebar-title')).toHaveText(/^Dashboard — /);
    await page.setViewportSize({ width: 1440, height: 900 });
    await expectClear(page, ['main', '.wordmark', 'h1']);
    expect(await page.evaluate(() => document.documentElement.scrollHeight <= innerHeight)).toBe(true);
    await snap(page, 'startup-1440', testInfo);
    await page.setViewportSize({ width: 320, height: 720 });
    await expectClear(page, ['main', '.wordmark']);
    await snap(page, 'startup-320', testInfo);
  } finally { await app.close(); }
});

test('pin button and View menu item keep always-on-top in sync and persist across relaunch', async ({}, testInfo) => {
  const profile = path.join(fixture, 'profile-pin');
  let { app, page } = await launch(workbench, profile);
  const button = () => page.getByRole('button', { name: 'Keep on top' });
  // Saves follow the state push and are serialized: wait for each one.
  const saved = (alwaysOnTop: boolean) => expect.poll(async () => {
    try { return JSON.parse(await readFile(path.join(profile, 'window-chrome.json'), 'utf8')); }
    catch { return null; }
  }).toEqual({ schema: 1, alwaysOnTop });
  try {
    expect(await pinned(app)).toBe(false);
    expect(await menuChecked(app)).toBe(false);
    // A page-dispatched click is not a user action.
    await page.evaluate(() => (document.getElementById('tl-titlebar-pin') as HTMLButtonElement).click());
    await page.waitForTimeout(150);
    expect(await pinned(app)).toBe(false);

    await button().click();
    await expect(button()).toHaveAttribute('aria-pressed', 'true');
    await expect(button()).toHaveAttribute('title', 'Stop keeping on top (Ctrl+Shift+T)');
    expect(await pinned(app)).toBe(true);
    expect(await menuChecked(app)).toBe(true);
    await saved(true);
    await page.setViewportSize({ width: 1440, height: 900 });
    await snap(page, 'pinned-1440', testInfo);

    // The View menu checkbox (MenuItem.click flips .checked, as a native click does).
    await app.evaluate(({ Menu, BrowserWindow }) => Menu.getApplicationMenu()!
      .getMenuItemById('view-always-on-top')!.click(undefined, BrowserWindow.getAllWindows()[0]));
    await expect(button()).toHaveAttribute('aria-pressed', 'false');
    expect(await pinned(app)).toBe(false);
    await saved(false);

    // Synthetic keys never reach menu accelerators in a hidden test window (with
    // or without the native caption), so check the binding and use the item.
    expect(await app.evaluate(({ Menu }) => Menu.getApplicationMenu()!
      .getMenuItemById('view-always-on-top')!.accelerator)).toBe('CmdOrCtrl+Shift+T');
    await app.evaluate(({ Menu, BrowserWindow }) => Menu.getApplicationMenu()!
      .getMenuItemById('view-always-on-top')!.click(undefined, BrowserWindow.getAllWindows()[0]));
    await expect(button()).toHaveAttribute('aria-pressed', 'true');
    expect(await pinned(app)).toBe(true);
    await saved(true);
  } finally { await app.close(); }

  ({ app, page } = await launch(workbench, profile));
  try {
    await expect(button()).toHaveAttribute('aria-pressed', 'true');
    expect(await pinned(app)).toBe(true);
    expect(await menuChecked(app)).toBe(true);
    await button().click();
    await expect(button()).toHaveAttribute('aria-pressed', 'false');
    expect(await pinned(app)).toBe(false);
    await saved(false);
  } finally { await app.close(); }

  ({ app, page } = await launch(workbench, profile));
  try {
    await expect(button()).toHaveAttribute('aria-pressed', 'false');
    expect(await pinned(app)).toBe(false);
  } finally { await app.close(); }
});

test('menu button and a lone Alt open the application menu; accelerators stay bound', async () => {
  const { app, page } = await launch(workbench, path.join(fixture, 'profile-menu'));
  try {
    await app.evaluate(({ Menu }) => {
      const calls: any[] = [];
      (globalThis as any).popups = calls;
      // Never show a real native popup during unattended tests.
      Menu.prototype.popup = function(options: any) {
        calls.push({ app: this === Menu.getApplicationMenu(), window: options?.window?.id ?? null,
          x: options?.x, y: options?.y });
      };
    });
    const popups = () => app.evaluate(() => (globalThis as any).popups as any[]);
    const windowId = await app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0].id);
    await page.getByRole('button', { name: 'Menu' }).click();
    await expect.poll(popups).toEqual([{ app: true, window: windowId, x: 0, y: BAR }]);
    // Page-dispatched clicks are ignored.
    await page.evaluate(() => (document.getElementById('tl-titlebar-menu') as HTMLButtonElement).click());
    const key = (type: 'keyDown' | 'keyUp', keyCode: string, modifiers: string[] = []) =>
      app.evaluate(({ BrowserWindow }, input) => BrowserWindow.getAllWindows()[0].webContents
        .sendInputEvent(input as any), { type, keyCode, modifiers });
    await key('keyDown', 'Alt', ['alt']);
    await key('keyUp', 'Alt');
    await expect.poll(async () => (await popups()).length).toBe(2);
    await key('keyDown', 'Alt', ['alt']);
    await key('keyDown', 'Z', ['alt']);
    await key('keyUp', 'Z', ['alt']);
    await key('keyUp', 'Alt');
    await page.waitForTimeout(150);
    expect((await popups()).length).toBe(2);
    // Accelerator bindings stay on the application menu (synthetic keys cannot
    // exercise them in a hidden window; see the pin test).
    expect(await app.evaluate(({ Menu }) => {
      const menu = Menu.getApplicationMenu()!;
      const item = menu.getMenuItemById('view-full-screen')!;
      return { role: item.role, accelerator: item.accelerator,
        views: ['view-catalog', 'view-dashboard', 'view-reload'].map(id => menu.getMenuItemById(id)!.accelerator),
        unique: new Set(menu.items.flatMap(top => top.submenu?.items ?? [])
          .map(entry => entry.accelerator).filter(Boolean)).size ===
          menu.items.flatMap(top => top.submenu?.items ?? []).filter(entry => entry.accelerator).length };
    })).toEqual({ role: 'togglefullscreen', accelerator: 'F11',
      views: ['CmdOrCtrl+1', 'CmdOrCtrl+5', 'CmdOrCtrl+R'], unique: true });
  } finally { await app.close(); }
});

test('fullscreen hides the strip and returns the space; leaving restores it', async () => {
  const { app, page } = await launch(workbench, path.join(fixture, 'profile-fullscreen'));
  try {
    await page.setViewportSize({ width: 1440, height: 900 });
    // Real fullscreen would make a hidden test window visible when leaving it,
    // so the window reports fullscreen and emits Electron's own events.
    const fullscreen = (value: boolean) => app.evaluate(({ BrowserWindow }, on) => {
      const window = BrowserWindow.getAllWindows()[0] as any;
      window.isFullScreen = () => on;
      window.emit(on ? 'enter-full-screen' : 'leave-full-screen');
    }, value);
    await fullscreen(true);
    await expect(page.locator('html')).toHaveAttribute('data-tl-titlebar', 'fullscreen');
    await expect(page.locator('#tl-titlebar')).toBeHidden();
    expect(await page.evaluate(() => Math.round(document.querySelector('.sidebar')!.getBoundingClientRect().top)))
      .toBe(0);
    await fullscreen(false);
    await expect(page.locator('html')).toHaveAttribute('data-tl-titlebar', 'on');
    await expect(page.locator('#tl-titlebar')).toBeVisible();
    expect(await page.evaluate(() => Math.round(document.querySelector('.sidebar')!.getBoundingClientRect().top)))
      .toBe(BAR);
    // Focus changes dim the title.
    await app.evaluate(({ BrowserWindow }) => {
      const window = BrowserWindow.getAllWindows()[0] as any;
      window.isFocused = () => true;
      window.emit('focus');
    });
    await expect(page.locator('#tl-titlebar')).toHaveAttribute('data-focused', 'true');
    await app.evaluate(({ BrowserWindow }) => {
      const window = BrowserWindow.getAllWindows()[0] as any;
      window.isFocused = () => false;
      window.emit('blur');
    });
    await expect(page.locator('#tl-titlebar')).toHaveAttribute('data-focused', 'false');
  } finally { await app.close(); }
});
