import { test, expect } from '@playwright/test';
import { electron } from './quiet-electron';
import { copyFile, link, mkdir, mkdtemp, readdir, rm, stat, writeFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { createPackage } from '@electron/asar';
import { flipFuses, getCurrentFuseWire, FuseState, FuseV1Options, FuseVersion } from '@electron/fuses';
import { fixtureTempDirectory } from '../fixture-temp.cjs';
import { FUSE_POLICY, PACKAGE_INPUTS } from '../../scripts/inputs.mjs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const require = createRequire(import.meta.url);
const ELECTRON = require('electron') as string;
const project = fileURLToPath(new URL('../..', import.meta.url));
const MAIN = path.join(project, 'desktop', 'main.cjs');

// Markers stand in for the generated pages. The real dashboard and catalog are
// asserted by scripts/smoke.mjs against a real .workbench checkout.
const DASHBOARD = `<!doctype html><html lang="en"><head><meta charset="utf-8">
<title>Dashboard</title></head><body>
<h1 id="dash-marker">Tweakloom workbench dashboard</h1>
<a data-nav href="#reference">Trainers</a>
<a id="to-browser" href="mirror-catalog/browser.html#game%3Ademo-game">Mirrored trainers</a>
<a id="to-map" href="mirror-catalog/maps/demo-game/world.html">Sunny Meadows</a>
<section id="reference" data-page data-title="Trainers">
<p id="mirrored">Mirrored trainers 64102</p>
</section></body></html>`;

const CATALOG = `<!doctype html><html lang="en"><head><meta charset="utf-8">
<title>Trainers</title></head><body>
<h1 id="catalog-marker">Trainers</h1><p id="titles">3652 titles</p>
</body></html>`;

const MANIFEST = {
  catalog_schema_version: 2,
  generated_utc: '2026-11-06T17:50:43Z',
  counts: {
    titles: 3652,
    cheats: 64102,
    maps: 995,
    trainers: 4597,
    local_mods: 1,
    local_controls: 5,
  },
};

const CATALOG_TITLE = 'Trainers';

async function fixture(options: { dashboard?: boolean; catalog?: boolean } = {}) {
  const root = await mkdtemp(path.join(fixtureTempDirectory(), 'workbench-e2e-'));
  const dir = path.join(root, '.workbench');
  await mkdir(path.join(dir, 'mirror-catalog'), { recursive: true });
  if (options.dashboard !== false) await writeFile(path.join(dir, 'dashboard.html'), DASHBOARD);
  if (options.catalog !== false) {
    await writeFile(path.join(dir, 'mirror-catalog', 'browser.html'), CATALOG);
    await writeFile(path.join(dir, 'mirror-catalog', 'manifest.json'), JSON.stringify(MANIFEST));
  }
  return { root, dir, profile: path.join(root, 'profile') };
}

async function launch(dir: string, profile: string, extra = ['--view=dashboard'], overrides: NodeJS.ProcessEnv = {}) {
  const app = await electron.launch({
    executablePath: ELECTRON,
    args: [MAIN, `--workbench=${dir}`, ...extra],
    env: { ...process.env, TWEAKLOOM_WORKBENCH_USER_DATA_DIR: profile,
      TWEAKLOOM_WORKBENCH_TEST_STEAM_ROOTS: '[]', ...overrides },
  });
  const page = await app.firstWindow();
  return { app, page };
}

async function clickView(app: any, id: string) {
  await app.evaluate(({ Menu, BrowserWindow }: any, viewId: string) => {
    const item = Menu.getApplicationMenu().getMenuItemById(viewId);
    item.click(undefined, BrowserWindow.getAllWindows()[0]);
  }, id);
}

test('Help opens optional configured destinations only on explicit actions', async () => {
  const workspace = await fixture();
  const request = 'https://github.com/example/tweakloom-requests/issues';
  const donation = 'https://support.example.invalid/tweakloom';
  const { app } = await launch(workspace.dir, workspace.profile, undefined, {
    TWEAKLOOM_GITHUB_ISSUES_URL: request,
    TWEAKLOOM_DONATION_URL: donation,
  });
  try {
    await app.evaluate(({ shell }) => {
      const opened: string[] = [];
      (globalThis as any).communityLinks = opened;
      shell.openExternal = async (url) => { opened.push(url); };
    });
    const links = () => app.evaluate(() => (globalThis as any).communityLinks as string[]);
    expect(await links()).toEqual([]);
    await clickView(app, 'help-mod-requests');
    await clickView(app, 'help-donation');
    await expect.poll(links).toEqual([request, donation]);
  } finally {
    await app.close();
  }
});

test('About Workbench shows the exact version from the package', async () => {
  const workspace = await fixture();
  const { app } = await launch(workspace.dir, workspace.profile);
  try {
    await app.evaluate(({ dialog }) => {
      (globalThis as any).aboutMessage = null;
      dialog.showMessageBox = async (...args: any[]) => {
        const { message, detail } = args.at(-1);
        (globalThis as any).aboutMessage = { message, detail };
        return { response: 0, checkboxChecked: false };
      };
    });
    await clickView(app, 'help-about');
    const { version } = require(path.join(project, 'package.json'));
    await expect.poll(() => app.evaluate(() => (globalThis as any).aboutMessage)).toEqual({
      message: 'Tweakloom Workbench', detail: `Version ${version}`,
    });
  } finally {
    await app.close();
  }
});

// page.title() reports the document's own <title>; the native title this app
// owns lives on the BrowserWindow, so read it from the main process.
async function windowTitle(app: any) {
  return app.evaluate(
    ({ BrowserWindow }: any) => BrowserWindow.getAllWindows()[0].getTitle() as string
  );
}

// firstWindow() resolves before the post-load setTitle lands, and the generated
// pages overwrite document.title from their own scripts, so poll for the line
// this app owns instead of reading it once.
async function settledTitle(app: any, check: (title: string) => boolean) {
  const deadline = Date.now() + 15000;
  let last = '';
  while (Date.now() < deadline) {
    last = await windowTitle(app);
    if (check(last)) return last;
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
  throw new Error(`window title never settled; last was ${JSON.stringify(last)}`);
}

const titleIs = (app: any, expected: string) => settledTitle(app, (title) => title === expected);

test('copied workspaces open independently with their own default profiles', async () => {
  const first = await fixture();
  const moved = await fixture();
  const original = await launch(first.dir, '', []);
  let copied: Awaited<ReturnType<typeof launch>> | undefined;
  try {
    copied = await launch(moved.dir, '', []);
    for (const { app, page } of [original, copied]) {
      await expect(page).toHaveURL(/browser\.html#my-games$/);
      await expect(page.locator('#catalog-marker')).toBeVisible();
      await titleIs(app, 'My Games');
    }
    expect(await original.app.evaluate(({ app }) => app.getPath('userData')))
      .toBe(path.join(first.dir, 'desktop-profile'));
    expect(await copied.app.evaluate(({ app }) => app.getPath('userData')))
      .toBe(path.join(moved.dir, 'desktop-profile'));
  } finally {
    await copied?.app.close();
    await original.app.close();
  }
});

test('--view=dashboard opens the generated dashboard with the catalog inside it', async () => {
  const fixtureRoot = await fixture();
  const { app, page } = await launch(fixtureRoot.dir, fixtureRoot.profile);
  try {
    expect(await titleIs(app, 'Dashboard')).toBe('Dashboard');
    await expect(page.locator('#dash-marker')).toHaveText('Tweakloom workbench dashboard');
    // The dashboard's own reference section renders inside the executable.
    await expect(page.locator('#reference')).toBeVisible();
    await expect(page.locator('#mirrored')).toHaveText('Mirrored trainers 64102');

    await clickView(app, 'view-catalog');
    await expect(page.locator('#catalog-marker')).toBeVisible();
    await expect(page).toHaveURL(/browser\.html#games$/);
    expect(await titleIs(app, CATALOG_TITLE)).toBe(CATALOG_TITLE);

    await clickView(app, 'view-dashboard');
    await expect(page.locator('#dash-marker')).toBeVisible();
    expect(await titleIs(app, 'Dashboard')).toBe('Dashboard');
  } finally {
    await app.close();
  }
});

test('--view=catalog opens straight to the reference catalog', async () => {
  const fixtureRoot = await fixture();
  const { app, page } = await launch(fixtureRoot.dir, fixtureRoot.profile, ['--view=catalog']);
  try {
    await expect(page.locator('#catalog-marker')).toBeVisible();
    await expect(page).toHaveURL(/browser\.html#games$/);
    await expect(page.locator('#titles')).toHaveText('3652 titles');
    await titleIs(app, CATALOG_TITLE);
    await page.evaluate(() => { document.title = 'Renderer document title'; });
    expect(await titleIs(app, CATALOG_TITLE)).toBe(CATALOG_TITLE);
  } finally {
    await app.close();
  }
});

test('an unknown --view falls back to My Games', async () => {
  const fixtureRoot = await fixture();
  const { app, page } = await launch(fixtureRoot.dir, fixtureRoot.profile, [
    '--view=../../secret',
  ]);
  try {
    await expect(page.locator('#catalog-marker')).toBeVisible();
    await expect(page).toHaveURL(/browser\.html#my-games$/);
    await titleIs(app, 'My Games');
  } finally {
    await app.close();
  }
});

test('the loaded document cannot navigate away and nothing reaches the network', async () => {
  const fixtureRoot = await fixture();
  const { app, page } = await launch(fixtureRoot.dir, fixtureRoot.profile);
  try {
    const origin = page.url();
    expect(origin.startsWith('file:')).toBe(true);

    // The dashboard's own hash navigation is allowed and stays in the document.
    await page.click('a[data-nav]');
    await page.waitForFunction(() => location.hash === '#reference');
    await expect(page.locator('#reference')).toBeVisible();
    expect(page.url()).toBe(`${origin}#reference`);

    // Every non-file scheme is cancelled before a socket is opened.
    const blocked = await page.evaluate(
      () =>
        new Promise<boolean>((resolve) => {
          const image = new Image();
          image.onload = () => resolve(false);
          image.onerror = () => resolve(true);
          image.src = 'https://example.invalid/pixel.png';
        })
    );
    expect(blocked).toBe(true);

    // Attempted navigations last: an aborted load leaves the frame provisional,
    // so the survivors are asserted from the main process instead of the DOM.
    await page.evaluate(() => location.assign('https://example.invalid/leave'));
    await page.evaluate(() => location.assign('file:///C:/Windows/win.ini'));
    await page.waitForTimeout(500);
    expect(page.url()).toBe(`${origin}#reference`);
    expect(
      await app.evaluate(({ BrowserWindow }: any) => BrowserWindow.getAllWindows().length)
    ).toBe(1);
  } finally {
    await app.close();
  }
});

test('a missing artifact explains how to generate it instead of failing', async () => {
  const fixtureRoot = await fixture({ dashboard: false });
  const { app, page } = await launch(fixtureRoot.dir, fixtureRoot.profile);
  try {
    await expect(page.locator('h1')).toHaveText('Set up your library');
    await expect(page.getByRole('button', { name: 'Start empty' })).toBeVisible();
    await expect(page.getByRole('button', { name: 'Add a datapack' })).toBeVisible();
    // Startup titles must never disclose a workspace path or a raw OS error.
    await titleIs(app, 'Dashboard — Set up your library');
    await expect(page).toHaveURL('tweakloom-shell://startup/missing.html');
    await page.getByText('Use an existing library', { exact: true }).click();
    const build = page.getByRole('button', { name: 'Build local library' });
    await build.click();
    await expect(page.getByRole('status')).toContainText('directly in data/library');
    await expect(build).toBeEnabled();
    await app.evaluate(({ shell }) => {
      (globalThis as any).libraryFolderOpens = [];
      shell.openPath = async (folder) => {
        (globalThis as any).libraryFolderOpens.push(folder);
        return '';
      };
    });
    const openFolder = page.getByRole('button', { name: 'Open library folder' });
    const folder = path.join(fixtureRoot.root, 'data', 'library');
    const opened = () => app.evaluate(() => (globalThis as any).libraryFolderOpens as string[]);
    expect(await opened()).toEqual([]);
    await openFolder.click();
    await expect(page.getByRole('status')).toContainText('Copy your library files here');
    expect(await opened()).toEqual([folder]);
    expect((await stat(folder)).isDirectory()).toBe(true);
  } finally {
    await app.close();
  }
});

test('first launch opens the offline downloads shell with a blank datapack address', async () => {
  const fixtureRoot = await fixture({ catalog: false, dashboard: false });
  const { app, page } = await launch(fixtureRoot.dir, fixtureRoot.profile, ['--view=my-games']);
  try {
    expect(await page.evaluate(() => 'tweakloomDatapacks' in window)).toBe(false);
    await page.getByRole('button', { name: 'Add a datapack' }).click();
    await expect(page).toHaveURL('tweakloom-shell://startup/datapacks.html');
    await expect(page.getByRole('heading', { name: 'Manage downloads' })).toBeVisible();
    await expect(page.getByLabel('Datapack URL')).toHaveValue('');
    expect(await page.evaluate(() => 'tweakloomStartup' in window)).toBe(false);
    await page.getByRole('button', { name: 'Back to library' }).click();
    await expect(page.getByRole('heading', { name: 'Set up your library' })).toBeVisible();
  } finally {
    await app.close();
  }
});

test('the explicit downloads startup option opens Manage downloads without a preconfigured source', async () => {
  const fixtureRoot = await fixture({ catalog: false, dashboard: false });
  const { app, page } = await launch(fixtureRoot.dir, fixtureRoot.profile, ['--view=downloads']);
  try {
    await expect(page).toHaveURL('tweakloom-shell://startup/datapacks.html');
    await expect(page.getByRole('heading', { name: 'Manage downloads' })).toBeVisible();
    await expect(page.getByLabel('Datapack URL')).toHaveValue('');
  } finally {
    await app.close();
  }
});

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

test('hardened asar package shows the first-run page with file protocol privileges disabled', async () => {
  test.skip(process.platform !== 'win32', 'Hardened Windows package layout');
  test.setTimeout(180_000);
  // Same volume as node_modules so the runtime can be hard-linked; Git-ignored.
  const base = path.join(project, '..', '..', '.workbench', 'workbench-hardened');
  await mkdir(base, { recursive: true });
  const parent = await mkdtemp(path.join(base, 'run-'));
  try {
    const runtime = path.join(parent, 'runtime');
    await mirrorRuntime(path.dirname(ELECTRON), runtime, ELECTRON);
    const executable = path.join(runtime, path.basename(ELECTRON));
    // Without extra file:// privileges Chromium's file loader cannot read app.asar.
    expect(FUSE_POLICY.GrantFileProtocolExtraPrivileges).toBe(false);
    expect(await flipFuses(executable, { version: FuseVersion.V1,
      [FuseV1Options.GrantFileProtocolExtraPrivileges]: FUSE_POLICY.GrantFileProtocolExtraPrivileges,
      [FuseV1Options.EnableCookieEncryption]: FUSE_POLICY.EnableCookieEncryption })).toBe(1);
    expect((await getCurrentFuseWire(executable))[FuseV1Options.GrantFileProtocolExtraPrivileges])
      .toBe(FuseState.DISABLE);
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
    // Empty generated root: the first-run page is the only thing to show.
    const root = path.join(parent, 'workspace', '.workbench');
    const profile = path.join(parent, 'profile');
    await mkdir(root, { recursive: true });
    await mkdir(profile, { recursive: true });
    const app = await electron.launch({
      executablePath: executable,
      args: [path.join(archive, 'desktop', 'main.cjs'), `--workbench=${root}`, '--view=my-games'],
      env: { ...process.env, PATH: '', TWEAKLOOM_WORKBENCH_USER_DATA_DIR: profile,
        TWEAKLOOM_WORKBENCH_TEST_STEAM_ROOTS: '[]', TWEAKLOOM_WORKBENCH_TEST_DISABLE_GLOBAL_SHORTCUTS: '1' },
    });
    try {
      const page = await app.firstWindow();
      await expect(page.locator('h1')).toHaveText('Set up your library');
      // The button is revealed by missing.js through the startup bridge, so both loaded.
      await expect(page.getByRole('button', { name: 'Start empty' })).toBeVisible();
      await page.getByText('Use an existing library', { exact: true }).click();
      const build = page.getByRole('button', { name: 'Build local library' });
      await expect(build).toBeVisible();
      await build.click();
      await expect(page.getByRole('status')).toContainText('Could not build the library.');
      await expect(build).toBeEnabled();
      // Only the startup page exists on the shell scheme; nothing else in the package is served.
      const probe = await page.evaluate(async () => {
        const load = (src: string) => new Promise(resolve => {
          const script = document.createElement('script');
          script.onload = () => resolve('loaded');
          script.onerror = () => resolve('blocked');
          script.src = src;
          document.head.append(script);
        });
        return [await load('preload.cjs'), await load('../desktop/main.cjs')];
      });
      expect(probe).toEqual(['blocked', 'blocked']);
    } finally {
      await app.close();
    }
  } finally {
    await rm(parent, { recursive: true, force: true, maxRetries: 4 });
  }
});

test('a view that is not an HTML document is refused', async () => {
  const fixtureRoot = await fixture();
  await writeFile(path.join(fixtureRoot.dir, 'dashboard.html'), 'MZ\x90\x00 not a page');
  const { app, page } = await launch(fixtureRoot.dir, fixtureRoot.profile);
  try {
    await expect(page.locator('h1')).toHaveText('Set up your library');
    await titleIs(app, 'Dashboard — Library page unavailable');
    await expect(page).toHaveURL('tweakloom-shell://startup/missing.html');
  } finally {
    await app.close();
  }
});

test('catalog map links open offline and return to the same game without allowing arbitrary files', async () => {
  const f = await fixture();
  const mapDir = path.join(f.dir, 'mirror-catalog', 'maps', 'demo-game');
  await mkdir(mapDir, { recursive: true });
  await writeFile(path.join(f.dir, 'mirror-catalog', 'browser.html'),
    '<!doctype html><html><body><h1 id="catalog-marker">Catalog</h1>' +
    '<a id="open-map" href="maps/demo-game/world.html">World map</a></body></html>');
  await writeFile(path.join(mapDir, 'world.html'),
    '<!doctype html><html><body><h1 id="map-marker">World map</h1>' +
    '<a id="return" href="../../browser.html#game:demo-game">Back to game</a>' +
    '<a id="escape" href="file:///C:/Windows/win.ini">Outside</a></body></html>');
  const { app, page } = await launch(f.dir, f.profile, ['--view=catalog']);
  try {
    await page.click('#open-map');
    await expect(page.locator('#map-marker')).toBeVisible();
    const mapUrl = page.url();
    await page.click('#return');
    await expect(page.locator('#catalog-marker')).toBeVisible();
    await expect(page).toHaveURL(/browser\.html#game:demo-game$/);
    expect(await titleIs(app, CATALOG_TITLE)).toBe(CATALOG_TITLE);
    await page.click('#open-map');
    await expect(page.locator('#map-marker')).toBeVisible();
    await page.locator('#escape').evaluate((link: HTMLAnchorElement) => link.click());
    await page.waitForTimeout(300);
    expect(page.url()).toBe(mapUrl);
  } finally {
    await app.close();
  }
});

test('the dashboard links straight into the catalog and a map viewer offline', async () => {
  const f = await fixture();
  const mapDir = path.join(f.dir, 'mirror-catalog', 'maps', 'demo-game');
  await mkdir(mapDir, { recursive: true });
  await writeFile(path.join(mapDir, 'world.html'),
    '<!doctype html><html><body><h1 id="map-marker">World map</h1></body></html>');
  const { app, page } = await launch(f.dir, f.profile);
  try {
    await page.click('#to-browser');
    await expect(page.locator('#catalog-marker')).toBeVisible();
    expect(page.url()).toMatch(/browser\.html#game%3Ademo-game$/);

    await clickView(app, 'view-dashboard');
    await expect(page.locator('#dash-marker')).toBeVisible();
    await page.click('#to-map');
    await expect(page.locator('#map-marker')).toBeVisible();
    expect(page.url()).toMatch(/maps\/demo-game\/world\.html$/);
  } finally {
    await app.close();
  }
});

test('--view=maps opens the catalog straight on its maps view', async () => {
  const f = await fixture();
  const { app, page } = await launch(f.dir, f.profile, ['--view=maps']);
  try {
    await expect(page.locator('#catalog-marker')).toBeVisible();
    expect(page.url()).toMatch(/browser\.html#maps$/);
    expect(await titleIs(app, 'Map Library')).toBe('Map Library');
  } finally {
    await app.close();
  }
});

test('native Reload preserves sidebar destination and updates its native title', async () => {
  const f = await fixture();
  const { app, page } = await launch(f.dir, f.profile, ['--view=catalog']);
  try {
    await page.evaluate(() => { location.hash = 'my-maps'; });
    await expect(page).toHaveURL(/browser\.html#my-maps$/);
    const destination = page.url();
    await Promise.all([page.waitForEvent('load'), clickView(app, 'view-reload')]);
    await expect(page).toHaveURL(destination);
    await expect.poll(() => windowTitle(app)).toBe('My Maps');
    await page.evaluate(() => { location.hash = 'game:demo-game'; });
    const game = page.url();
    await Promise.all([page.waitForEvent('load'), clickView(app, 'view-reload')]);
    await expect(page).toHaveURL(game);
    await expect.poll(() => windowTitle(app)).toBe(CATALOG_TITLE);
  } finally { await app.close(); }
});

test('native Reload keeps current validated map file, hash and map title', async () => {
  const f = await fixture();
  const maps = path.join(f.dir, 'mirror-catalog/maps/demo-game');
  await mkdir(maps, { recursive: true });
  await writeFile(path.join(maps, 'world.html'),
    '<!doctype html><html><body><h1 id="map-marker">Map</h1></body></html>');
  const { app, page } = await launch(f.dir, f.profile);
  try {
    await page.click('#to-map');
    await expect(page.locator('#map-marker')).toBeVisible();
    await page.evaluate(() => { location.hash = 'region:west'; });
    const destination = page.url();
    await Promise.all([page.waitForEvent('load'), clickView(app, 'view-reload')]);
    await expect(page).toHaveURL(destination);
    await expect(page.locator('#map-marker')).toBeVisible();
    await expect.poll(() => windowTitle(app)).toBe('Reference map — Tweakloom Workbench');
  } finally { await app.close(); }
});

test('rapid native view transitions settle on last menu request with matching title', async () => {
  const f = await fixture();
  const { app, page } = await launch(f.dir, f.profile);
  try {
    await app.evaluate(({ Menu, BrowserWindow }) => {
      const menu = Menu.getApplicationMenu()!;
      for (const id of ['view-my-games', 'view-dashboard', 'view-my-maps', 'view-reload'])
        menu.getMenuItemById(id)!.click(undefined, BrowserWindow.getAllWindows()[0], {} as any);
    });
    await expect(page).toHaveURL(/browser\.html#my-maps$/);
    await expect.poll(() => windowTitle(app)).toBe('My Maps');
  } finally { await app.close(); }
});

test('delayed renderer map navigation cannot overtake later native Dashboard request', async () => {
  const f = await fixture();
  const maps = path.join(f.dir, 'mirror-catalog/maps/demo-game');
  await mkdir(maps, { recursive: true });
  await writeFile(path.join(maps, 'world.html'),
    '<!doctype html><html><body><h1 id="map-marker">Map</h1></body></html>');
  const { app, page } = await launch(f.dir, f.profile);
  try {
    await expect(page.locator('#dash-marker')).toBeVisible();
    await app.evaluate(({ BrowserWindow }) => {
      const window = BrowserWindow.getAllWindows()[0] as any;
      const load = window.loadFile.bind(window);
      window.loadFile = async (file: string, options: any) => {
        if (file.endsWith('world.html')) {
          window.slowMapStarted = true;
          await new Promise(resolve => setTimeout(resolve, 350));
          try { return await load(file, options); }
          finally { window.slowMapFinished = true; }
        }
        return load(file, options);
      };
    });
    await page.locator('#to-map').evaluate((link: HTMLAnchorElement) => link.click());
    await expect.poll(() => app.evaluate(({ BrowserWindow }) =>
      Boolean((BrowserWindow.getAllWindows()[0] as any).slowMapStarted))).toBe(true);
    await clickView(app, 'view-dashboard');
    await expect.poll(() => app.evaluate(({ BrowserWindow }) =>
      Boolean((BrowserWindow.getAllWindows()[0] as any).slowMapFinished))).toBe(true);
    await expect(page.locator('#dash-marker')).toBeVisible();
    await expect(page).toHaveURL(/dashboard\.html$/);
    await expect.poll(() => windowTitle(app)).toBe('Dashboard');
  } finally { await app.close(); }
});
