import { test, expect, type Page } from '@playwright/test';
import { electron, captureHiddenPage } from './quiet-electron';
import { execFileSync } from 'node:child_process';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import path from 'node:path';

// App-wide themes over real generated pages and fictional data: the choice made in
// the library reaches the map viewer, the dashboard, the title bar and the first-run
// page, and survives a restart from the profile's appearance.json.
let fixture: string;
let workbench: string;

test.beforeAll(async () => {
  const output = path.resolve('../../.workbench/workbench-tests-fixtures');
  await mkdir(output, { recursive: true });
  fixture = await mkdtemp(path.join(output, 'appearance-'));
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
  return { app, page: await app.firstWindow() };
}

const themeOf = (page: Page) => page.evaluate(() => {
  const root = document.documentElement;
  return { theme: root.getAttribute('data-tl-theme'), accent: root.getAttribute('data-tl-accent'),
    art: root.getAttribute('data-tl-art'), background: getComputedStyle(document.body).backgroundColor };
});

test('a theme chosen in the library reaches every page and survives a restart', async ({}, testInfo) => {
  const profile = path.join(fixture, 'profile');
  let { app, page } = await launch(workbench, profile);
  const errors: string[] = [];
  page.on('pageerror', error => errors.push(error.message));
  try {
    await expect(page.locator('#page-title')).toHaveText('My Games');
    expect(await themeOf(page)).toEqual({ theme: 'tweakloom', accent: 'theme', art: 'on',
      background: 'rgb(14, 20, 19)' });
    const opener = page.getByRole('button', { name: /Appearance/ });
    await expect(opener).toContainText('Tweakloom');
    await opener.click();
    const dialog = page.getByRole('dialog', { name: 'Appearance' });
    await expect(dialog).toBeVisible();
    await expect(dialog.getByRole('radio', { name: /Tweakloom/ })).toBeChecked();
    await expect(dialog.getByRole('radio', { name: /Tweakloom/ })).toBeFocused();
    await dialog.getByRole('radio', { name: /Light/ }).check();
    await dialog.getByRole('radio', { name: 'Violet' }).check();
    await dialog.getByRole('checkbox', { name: 'Match game art' }).uncheck();
    await expect.poll(() => themeOf(page)).toEqual({ theme: 'light', accent: 'violet', art: 'off',
      background: 'rgb(238, 242, 240)' });
    await expect.poll(async () => {
      try { return JSON.parse(await readFile(path.join(profile, 'appearance.json'), 'utf8')); }
      catch { return null; }
    }).toEqual({ schema: 1, theme: 'light', accent: 'violet', matchArt: false });
    // The light theme uses the darker violet swatch, which keeps AA on white.
    expect(await page.evaluate(() => getComputedStyle(document.documentElement).getPropertyValue('--tl-warp').trim()))
      .toBe('#6a45c4');
    if (process.platform === 'win32')
      await expect(page.locator('#tl-titlebar')).toHaveCSS('background-color', 'rgb(226, 232, 229)');
    await page.keyboard.press('Escape');
    await expect(dialog).toBeHidden();
    await captureHiddenPage(app, page, testInfo.outputPath('library-light.png'));

    // The map viewer and the dashboard are other documents: the preload paints them too.
    await Promise.all([page.waitForURL(/maps\/demo-game\/world\.html$/),
      page.evaluate(() => location.assign(new URL('maps/demo-game/world.html', location.href).href))]);
    expect(await themeOf(page)).toMatchObject({ theme: 'light', accent: 'violet', background: 'rgb(238, 242, 240)' });
    await app.evaluate(({ Menu, BrowserWindow }) => Menu.getApplicationMenu()!.getMenuItemById('view-dashboard')!
      .click(undefined, BrowserWindow.getAllWindows()[0]));
    await expect(page).toHaveURL(/dashboard\.html$/);
    expect(await themeOf(page)).toMatchObject({ theme: 'light', background: 'rgb(238, 242, 240)' });
    await expect(page.getByRole('button', { name: /Appearance/ })).toContainText('Light');
    await app.close();

    ({ app, page } = await launch(workbench, profile));
    await expect(page.locator('#page-title')).toHaveText('My Games');
    expect(await themeOf(page)).toEqual({ theme: 'light', accent: 'violet', art: 'off',
      background: 'rgb(238, 242, 240)' });
    await expect(page.getByRole('button', { name: /Appearance/ })).toContainText('Light');
    expect(await app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0].getBackgroundColor()))
      .toMatch(/^#(FF)?EEF2F0$/i);
    expect(errors).toEqual([]);
  } finally { await app.close(); }
});

test('the first-run page loads the shared theme file under its own policy', async () => {
  const empty = await mkdtemp(path.join(fixture, 'empty-'));
  await mkdir(path.join(empty, '.workbench'));
  const profile = path.join(empty, 'profile');
  await mkdir(profile, { recursive: true });
  await writeFile(path.join(profile, 'appearance.json'),
    JSON.stringify({ schema: 1, theme: 'ember', accent: 'theme', matchArt: true }));
  const { app, page } = await launch(path.join(empty, '.workbench'), profile, 'dashboard');
  try {
    await expect(page).toHaveURL('tweakloom-shell://startup/missing.html');
    expect(await themeOf(page)).toMatchObject({ theme: 'ember', background: 'rgb(21, 17, 15)' });
    // The page gets the picker bridge but has no picker; the app keeps the saved theme.
    expect(await page.evaluate(() => typeof (window as any).tweakloomAppearance?.set)).toBe('function');
  } finally { await app.close(); }
});

test('a page cannot save an invalid theme or reach the store through the bridge', async () => {
  const profile = path.join(fixture, 'profile-invalid');
  const { app, page } = await launch(workbench, profile);
  try {
    await expect(page.locator('#page-title')).toHaveText('My Games');
    const result = await page.evaluate(async () => {
      const bridge = (window as any).tweakloomAppearance;
      const outcomes: string[] = [];
      for (const value of [{ theme: 'neon', accent: 'theme', matchArt: true }, { theme: 'light' }, null,
        { theme: 'light', accent: 'theme', matchArt: true, path: 'C:/x' }]) {
        try { await bridge.set(value); outcomes.push('saved'); } catch { outcomes.push('refused'); }
      }
      return { outcomes, keys: Object.keys(bridge).sort() };
    });
    // artAccent answers colors only, for one stable ID ("Match game art"; see art-accent.test.cjs).
    expect(result).toEqual({ outcomes: ['refused', 'refused', 'refused', 'refused'],
      keys: ['artAccent', 'get', 'onChanged', 'set'] });
    expect(await themeOf(page)).toMatchObject({ theme: 'tweakloom' });
  } finally { await app.close(); }
});
