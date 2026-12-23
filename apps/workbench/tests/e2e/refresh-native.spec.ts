import { test as base, expect, type ElectronApplication, type Page } from '@playwright/test';
import { electron } from './quiet-electron';
import { createHash } from 'node:crypto';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { fixtureTempDirectory } from '../fixture-temp.cjs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const require = createRequire(import.meta.url);
const ELECTRON = require('electron') as string;
const desktop = fileURLToPath(new URL('../../desktop/', import.meta.url));
const MAIN = path.join(desktop, 'main.cjs');
const RUNTIME = path.join(desktop, 'trainer-native-runtime.cjs');
const OLD_GENERATION = '0'.repeat(32);
const NEW_GENERATION = '1'.repeat(32);
const mapStem = (sourceId: string) => `map-${createHash('sha256').update(sourceId).digest('hex')}`;
const MAP_STEM = mapStem('fictional-map');
const MAP_ROUTE = `maps/source/${MAP_STEM}.html`;
const UNAVAILABLE_MAP = 'The previous map is unavailable in the refreshed library.';
const catalog = (label: string, hasMap = true) => `<!doctype html><h1>${label}</h1>
  ${hasMap ? `<a href="${MAP_ROUTE}">Open fictional map</a>` : ''}`;
const mapDocument = (label: string, generation: string, stem = MAP_STEM) =>
  `<!DOCTYPE html>\n<!-- tweakloom-map-page ${generation} ${stem} -->\n<html><h1>${label}</h1></html>\n`;

type RefreshTrace = {
  requests: { args: string[]; timeout: number; resolve: (result: { ok: boolean }) => void }[];
  feedback: { type: string; message: string; detail: string }[];
  failedLoads: number[];
  finishedLoads: string[];
};

type Fixture = {
  app: ElectronApplication;
  page: Page;
  browser: string;
  manifest: string;
  map: string;
  choose: (id: string) => Promise<void>;
  settleRefresh: (ok?: boolean, args?: string[]) => Promise<void>;
  state: () => Promise<{
    enabled: boolean; title: string; feedback: RefreshTrace['feedback']; failedLoads: number[]; finishedLoads: string[];
  }>;
};

const test = base.extend<{ initialView: string; hasCatalog: boolean; fixture: Fixture }>({
  initialView: ['catalog', { option: true }],
  hasCatalog: [true, { option: true }],
  fixture: async ({ initialView, hasCatalog }, use) => {
    const root = await mkdtemp(path.join(fixtureTempDirectory(), 'workbench-refresh-'));
    const workbench = path.join(root, '.workbench');
    const catalogDir = path.join(workbench, 'mirror-catalog');
    const browser = path.join(catalogDir, 'browser.html');
    const manifest = path.join(catalogDir, 'manifest.json');
    const map = path.join(catalogDir, MAP_ROUTE);
    const entry = path.join(root, 'fixture.cjs');
    try {
      await mkdir(path.dirname(map), { recursive: true });
      await writeFile(path.join(workbench, 'dashboard.html'), `<!doctype html><h1>Fictional dashboard</h1>
        <a href="mirror-catalog/${MAP_ROUTE}">Open archived map</a>`);
      if (hasCatalog) await writeFile(browser, catalog('Original fictional catalog'));
      await writeFile(manifest, JSON.stringify({ generation_id: OLD_GENERATION }));
      await writeFile(map, mapDocument('Fictional map', OLD_GENERATION));
      // Control only generation and dismiss dialogs. Use the real Electron menu,
      // navigation, renderer, setup IPC and browser filesystem validation.
      await writeFile(entry, `
        const { dialog } = require('electron');
        const trace = globalThis.refreshTrace = { requests: [], feedback: [], failedLoads: [], finishedLoads: [] };
        const runtime = require(${JSON.stringify(RUNTIME)});
        require.cache[${JSON.stringify(RUNTIME)}].exports = {
          ...runtime,
          createCatalogTool(root) {
            const tool = runtime.createCatalogTool(root);
            return (name, args, options) => name === 'refresh_library.py'
              ? new Promise(resolve => trace.requests.push({ args, timeout: options.timeout, resolve }))
              : tool(name, args, options);
          },
        };
        dialog.showMessageBox = async (_window, { type, message, detail }) => {
          trace.feedback.push({ type, message, detail });
          return { response: 0, checkboxChecked: false };
        };
        require(${JSON.stringify(MAIN)});
      `);
      const app = await electron.launch({
        executablePath: ELECTRON,
        args: [entry, `--workbench=${workbench}`, `--view=${initialView}`],
        chromiumSandbox: true,
        env: { ...process.env, TWEAKLOOM_WORKBENCH_USER_DATA_DIR: path.join(root, 'profile'),
          TWEAKLOOM_WORKBENCH_TEST_STEAM_ROOTS: '[]', TWEAKLOOM_WORKBENCH_TEST_DISABLE_GLOBAL_SHORTCUTS: '1' },
      });
      try {
        const page = await app.firstWindow();
        await page.waitForLoadState();
        await expect.poll(() => app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0].getTitle()))
          .not.toBe('Tweakloom Workbench');
        await app.evaluate(({ BrowserWindow }) => {
          const contents = BrowserWindow.getAllWindows()[0].webContents;
          const trace = (globalThis as any).refreshTrace as RefreshTrace;
          contents.on('did-finish-load', () => trace.finishedLoads.push(contents.getURL()));
          contents.on('did-fail-load', (_event, code, _description, _url, mainFrame) => {
            if (mainFrame) trace.failedLoads.push(code);
          });
        });
        const state = () => app.evaluate(({ BrowserWindow, Menu }) => {
          const { feedback, failedLoads, finishedLoads } = (globalThis as any).refreshTrace as RefreshTrace;
          return { feedback, failedLoads, finishedLoads, title: BrowserWindow.getAllWindows()[0].getTitle(),
            enabled: Menu.getApplicationMenu()!.getMenuItemById('view-refresh-library')!.enabled };
        });
        const choose = (id: string) => app.evaluate(({ BrowserWindow, Menu }, id) => {
          Menu.getApplicationMenu()!.getMenuItemById(`view-${id}`)!.click(undefined, BrowserWindow.getAllWindows()[0]);
        }, id);
        const settleRefresh = async (ok = true, args = ['--json']) => {
          await expect.poll(() => app.evaluate(() => (globalThis as any).refreshTrace.requests.length)).toBe(1);
          const request = await app.evaluate((_electron, ok) => {
            const { resolve, ...input } = ((globalThis as any).refreshTrace as RefreshTrace).requests.shift()!;
            resolve({ ok });
            return input;
          }, ok);
          expect(request).toEqual({ args, timeout: 15 * 60 * 1000 });
          await expect.poll(async () => (await state()).enabled).toBe(true);
        };
        await use({ app, page, browser, manifest, map, choose, settleRefresh, state });
      } finally {
        await app.close();
      }
    } finally {
      await rm(root, { recursive: true, force: true, maxRetries: 3 });
    }
  },
});

test('generation failure gives recovery guidance and a successful retry reloads the same route', async ({ fixture }) => {
  const { page, browser, choose, settleRefresh, state } = fixture;
  await expect(page.getByRole('heading')).toHaveText('Original fictional catalog');
  await choose('refresh-library');
  await settleRefresh(false);
  await expect.poll(async () => (await state()).feedback).toEqual([
    expect.objectContaining({ type: 'warning', message: 'The local library could not be refreshed.' }),
  ]);
  expect((await state()).finishedLoads).toEqual([]);

  const destination = page.url();
  await choose('refresh-library');
  await writeFile(browser, catalog('Updated fictional catalog'));
  await settleRefresh();
  await expect(page.getByRole('heading')).toHaveText('Updated fictional catalog');
  await expect(page).toHaveURL(destination);
  expect(await state()).toMatchObject({ title: 'Trainers', finishedLoads: [destination], failedLoads: [] });
  expect((await state()).feedback).toHaveLength(1);
});

test('generation success followed by a real failed reload warns and later native navigation works', async ({ fixture }) => {
  const { app, page, browser, choose, settleRefresh, state } = fixture;
  await app.evaluate(({ BrowserWindow }, browser) => {
    const contents = BrowserWindow.getAllWindows()[0].webContents;
    const { renameSync } = process.getBuiltinModule('node:fs') as typeof import('node:fs');
    const reload = contents.reloadIgnoringCache.bind(contents);
    contents.reloadIgnoringCache = () => {
      renameSync(browser, `${browser}.offline`);
      reload();
    };
  }, browser);
  await choose('refresh-library');
  await settleRefresh();
  await expect.poll(async () => (await state()).feedback).toEqual([{
    type: 'warning',
    message: 'The local library was refreshed, but the view could not be opened.',
    detail: 'Choose a destination in the View menu to reopen the library.',
  }]);
  expect((await state()).failedLoads).toEqual([-6]); // Chromium ERR_FILE_NOT_FOUND.

  await choose('dashboard');
  await expect(page.getByRole('heading')).toHaveText('Fictional dashboard');
  await expect.poll(async () => (await state()).title).toBe('Dashboard');
});

test('a map removed during generation falls back to its map list with status', async ({ fixture }) => {
  const { page, map, choose, settleRefresh, state } = fixture;
  await choose('my-maps');
  await expect(page).toHaveURL(/browser\.html#my-maps$/);
  await page.getByRole('link', { name: 'Open fictional map' }).click();
  await expect(page.getByRole('heading')).toHaveText('Fictional map');
  await choose('refresh-library');
  await rm(map);
  await settleRefresh();
  await expect(page).toHaveURL(/browser\.html#my-maps$/);
  await expect(page.getByRole('heading')).toHaveText('Original fictional catalog');
  await expect.poll(async () => (await state()).feedback).toEqual([{
    type: 'info',
    message: UNAVAILABLE_MAP,
    detail: 'Workbench opened the map list.',
  }]);
  expect(await state()).toMatchObject({ title: 'My Maps', failedLoads: [] });
});

test('a retained map from a prior generation falls back and remains available by direct link', async ({ fixture }) => {
  const { page, browser, manifest, map, choose, settleRefresh, state } = fixture;
  await page.getByRole('link', { name: 'Open fictional map' }).click();
  await expect(page.getByRole('heading')).toHaveText('Fictional map');
  const archivedUrl = page.url();
  await choose('refresh-library');
  await writeFile(manifest, JSON.stringify({ generation_id: NEW_GENERATION }));
  await writeFile(browser, catalog('Fictional catalog without map coverage', false));
  await settleRefresh();
  await expect(page).toHaveURL(/browser\.html#maps$/);
  await expect(page.getByRole('heading')).toHaveText('Fictional catalog without map coverage');
  await expect.poll(async () => (await state()).feedback).toEqual([
    expect.objectContaining({ type: 'info', message: UNAVAILABLE_MAP }),
  ]);
  expect(await readFile(map, 'utf8')).toBe(mapDocument('Fictional map', OLD_GENERATION));

  await choose('dashboard');
  await page.getByRole('link', { name: 'Open archived map' }).click();
  await expect(page).toHaveURL(archivedUrl);
  await expect.poll(async () => (await state()).title).toBe('Reference map — Tweakloom Workbench');
  await Promise.all([page.waitForEvent('load'), choose('reload')]);
  await expect(page).toHaveURL(archivedUrl);
  await expect(page.getByRole('heading')).toHaveText('Fictional map');
  expect((await state()).feedback).toHaveLength(1);
});

test('a current map receipt preserves the route and rejects another map identity', async ({ fixture }) => {
  const { page, manifest, map, choose, settleRefresh, state } = fixture;
  await page.getByRole('link', { name: 'Open fictional map' }).click();
  await expect(page.getByRole('heading')).toHaveText('Fictional map');
  await page.evaluate(() => { location.hash = 'region:west'; });
  await expect(page).toHaveURL(/#region:west$/);
  const destination = page.url();

  await choose('refresh-library');
  await writeFile(manifest, JSON.stringify({ generation_id: NEW_GENERATION }));
  await writeFile(map, mapDocument('Updated fictional map', NEW_GENERATION).replaceAll('\n', '\r\n'));
  await settleRefresh();
  await expect(page.getByRole('heading')).toHaveText('Updated fictional map');
  await expect(page).toHaveURL(destination);
  expect((await state()).feedback).toEqual([]);

  await choose('refresh-library');
  await writeFile(map, mapDocument('Wrong fictional map', NEW_GENERATION, mapStem('another-source-map')));
  await settleRefresh();
  await expect(page).toHaveURL(/browser\.html#maps$/);
  await expect.poll(async () => (await state()).feedback).toEqual([
    expect.objectContaining({ type: 'info', message: UNAVAILABLE_MAP }),
  ]);
});

test('hash navigation during generation supersedes the pending reload', async ({ fixture }) => {
  const { page, choose, settleRefresh, state } = fixture;
  await choose('refresh-library');
  await page.evaluate(() => { location.hash = 'maps'; });
  await expect.poll(async () => (await state()).title).toBe('Map Library');
  await settleRefresh();
  await expect(page).toHaveURL(/browser\.html#maps$/);
  expect(await state()).toMatchObject({ title: 'Map Library', feedback: [], finishedLoads: [] });
});

test.describe('setup refresh', () => {
  test.use({ hasCatalog: false });

  test('setup reports build completion with a separate warning if the new view is missing', async ({ fixture }) => {
    const { page, browser, settleRefresh, state } = fixture;
    await page.getByText('Use an existing library', { exact: true }).click();
    const build = page.getByRole('button', { name: 'Build local library' });
    await build.click();
    await settleRefresh();
    await expect(page.locator('#refresh-status')).toHaveText('Library built. Choose View > My Games to open it.');
    await expect.poll(async () => (await state()).feedback).toEqual([
      expect.objectContaining({ message: 'The local library was refreshed, but the view could not be opened.' }),
    ]);

    await build.click();
    await writeFile(browser, catalog('First fictional catalog'));
    await settleRefresh();
    await expect(page.getByRole('heading')).toHaveText('First fictional catalog');
    await expect(page).toHaveURL(/browser\.html#my-games$/);
    expect((await state()).feedback).toHaveLength(1);
  });

  test('setup generation cannot reload or replace a newer native destination', async ({ fixture }) => {
    const { page, browser, choose, settleRefresh, state } = fixture;
    await page.getByText('Use an existing library', { exact: true }).click();
    await page.getByRole('button', { name: 'Build local library' }).click();
    await choose('dashboard');
    await expect(page.getByRole('heading')).toHaveText('Fictional dashboard');
    await expect.poll(async () => (await state()).title).toBe('Dashboard');
    const loads = (await state()).finishedLoads;
    await writeFile(browser, catalog('First fictional catalog'));
    await settleRefresh();
    await expect(page).toHaveURL(/dashboard\.html$/);
    expect(await state()).toMatchObject({ title: 'Dashboard', feedback: [], finishedLoads: loads });
  });

  test('Start empty builds and opens My Games with local-only inputs', async ({ fixture }) => {
    const { page, browser, settleRefresh } = fixture;
    await page.getByRole('button', { name: 'Start empty' }).click();
    await writeFile(browser, catalog('Fictional empty library', false));
    await settleRefresh(true, ['--json', '--local-only']);
    await expect(page).toHaveURL(/browser\.html#my-games$/);
    await expect(page.getByRole('heading')).toHaveText('Fictional empty library');
  });
});
