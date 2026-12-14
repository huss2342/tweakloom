import { test, expect } from '@playwright/test';
import { captureHiddenPage, electron } from './quiet-electron';
import { execFileSync } from 'node:child_process';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import path from 'node:path';

let fixture: string;
let emptyFixture: string;
let steam: string;
async function install(root: string, id: string, name: string) {
  const directory = name.replace(/[<>:"/\\|?*]/g, '_');
  await mkdir(path.join(root, 'steamapps/common', directory), { recursive: true });
  await writeFile(path.join(root, 'steamapps', `appmanifest_${id}.acf`),
    `"AppState" { "appid" "${id}" "name" "${name}" "installdir" "${directory}" }`);
}
test.beforeAll(async () => {
  const output = path.resolve('../../.workbench/workbench-tests-fixtures');
  await mkdir(output, { recursive: true });
  fixture = await mkdtemp(path.join(output, 'library-'));
  execFileSync('python', ['tests/render-library-fixture.py', fixture], { cwd: process.cwd() });
  emptyFixture = path.join(fixture, 'empty');
  execFileSync('python', ['tests/render-library-fixture.py', emptyFixture, '--empty-installed'], { cwd: process.cwd() });
  steam = path.join(fixture, 'steam');
  for (const [id, name] of [['1', 'Demo Game'], ['2', 'ARK: Survival Evolved'],
    ['3', 'Unlisted Adventure'], ['4', 'Empty Fixture Game'], ['5', 'Map Only Fixture Game']])
    await install(steam, id, name);
});
test.afterAll(async () => { if (fixture) await rm(fixture, { recursive: true, force: true }); });

test('library destinations keep installations, manual controls and maps discoverable', async ({}, testInfo) => {
  const app = await electron.launch({
    args: ['desktop/main.cjs', `--workbench=${path.join(fixture, '.workbench')}`],
    env: { ...process.env, TWEAKLOOM_WORKBENCH_USER_DATA_DIR: path.join(fixture, 'profile'),
      TWEAKLOOM_WORKBENCH_TEST_STEAM_ROOTS: JSON.stringify([steam]) },
  });
  try {
    const page = await app.firstWindow();
    const errors: string[] = [];
    page.on('pageerror', error => errors.push(error.message));
    await expect(page.locator('#page-title')).toHaveText('My Games');
    const nav = page.getByRole('navigation', { name: 'Library sections' });
    await expect(nav.getByRole('link').first()).toHaveAttribute('href', '#my-games');
    await expect(nav.locator('[href="#my-games"]')).toHaveAttribute('aria-current', 'page');
    for (const label of ['Trainers', 'My Games', 'Map Library', 'My Maps']) {
      await expect(nav.getByRole('link', { name: new RegExp(label) })).toBeVisible();
    }
    await expect(page.locator('.tile')).toHaveCount(3);
    for (const [id, label] of [['demo-game', 'Trainers only'], ['map-only-game', 'Maps only'],
      ['ark-survival-evolved', 'Trainers and maps']]) {
      await expect(page.locator(`.tile[data-stable="${id}"] .tile-content`)).toHaveText(label);
      await page.getByLabel('Show', { exact: true }).selectOption({ label });
      await expect(page.locator('.tile')).toHaveCount(1);
      await expect(page.locator('.tile')).toHaveAttribute('data-stable', id);
      await page.getByRole('button', { name: 'Reset filters' }).click();
    }
    await page.getByLabel('Show', { exact: true }).selectOption({ label: 'Maps only' });
    await page.getByLabel('Find a game').fill('Fixture');
    await page.locator('.tile').click();
    await expect(page.getByRole('tab', { name: /^Maps/ })).toHaveAttribute('aria-selected', 'true');
    await page.getByRole('link', { name: 'Back to My Games' }).click();
    await expect(page.getByLabel('Show', { exact: true })).toHaveValue('maps-only');
    await expect(page.getByLabel('Find a game')).toHaveValue('Fixture');
    await expect(page.locator('.tile')).toHaveCount(1);
    await nav.locator('[href="#games"]').click();
    await page.locator('.tile').filter({ hasText: 'Empty Fixture Game' }).click();
    await expect(page.getByRole('heading', { name: 'Empty Fixture Game setup', exact: true })).toBeVisible();
    await page.getByRole('link', { name: 'Back to Trainers', exact: true }).click();
    const demo = page.locator('.tile[data-stable="demo-game"]');
    await expect(demo).toContainText('2 controls');
    await expect(demo).toContainText('Installed');
    await demo.click();
    await expect(page.locator('#page-title')).toHaveText('Demo Game');
    await expect(page.locator('.control-row')).toHaveCount(2);
    await expect(page.locator('.hero > .hero-side > .hero-launch')).toHaveCount(1);
    await page.getByRole('tab', { name: 'Details', exact: true }).click();
    const details = page.getByRole('tabpanel', { name: 'Details' });
    await expect(details).toBeVisible();
    await expect(details).not.toContainText(/Source folder|Mirror snapshot|Stable ID|Coverage|version claims/i);
    await page.getByRole('tab', { name: 'Details', exact: true }).press('Home');
    await expect(page.getByRole('tab', { name: 'Trainers', exact: true })).toBeFocused();
    await page.getByRole('tab', { name: 'Trainers', exact: true }).press('ArrowRight');
    await expect(page.getByRole('tab', { name: /^Maps/ })).toHaveAttribute('aria-selected', 'true');
    await expect(page.getByText('No maps yet', { exact: true })).toBeVisible();
    await page.getByRole('tab', { name: 'Trainers', exact: true }).click();
    await page.locator('#mod-search').fill('nothing matches');
    await expect(page.getByText('No control matches that text.')).toBeVisible();
    await page.getByRole('link', { name: 'Back to Trainers', exact: true }).click();
    await expect(page.locator('#page-title')).toHaveText('Trainers');
    await nav.locator('[href="#my-games"]').click();
    await expect(page.locator('#page-title')).toHaveText('My Games');
    await expect(page.locator('.tile')).toHaveCount(3);
    await expect(page.locator('.tile').filter({ hasText: 'Unlisted Adventure' })).toHaveCount(0);
    await expect(page.locator('.tile').filter({ hasText: 'Empty Fixture Game' })).toHaveCount(0);
    await expect(page.locator('.tile').filter({ hasText: 'Map Only Fixture Game' })).toBeVisible();
    await expect(nav.locator('[href="#my-games"] .nav-count')).toHaveText('3');
    await expect(page.locator('.library-summary')).toContainText('3 installed games');
    await expect(page.locator('#game-count')).toHaveText('3 games shown');
    await page.locator('.tile[data-stable="map-only-game"]').click();
    const modTab = page.getByRole('tab', { name: 'Trainers', exact: true });
    await expect(modTab).toHaveCount(1);
    await modTab.click();
    await expect(page.getByText('No controls to show.', { exact: true })).toBeVisible();
    await nav.locator('[href="#my-maps"]').click();
    await expect(page.locator('#page-title')).toHaveText('My Maps');
    await expect(page.locator('.map-card')).toHaveCount(2);
    await nav.locator('[href="#maps"]').click();
    await expect(page.locator('.map-card')).toHaveCount(3);
    await page.locator('#game-search').fill('Kaifeng');
    await page.locator('.group-title').filter({ hasText: 'ARK: Survival Evolved' }).click();
    await expect(page.getByRole('tab', { name: /^Maps/ })).toHaveAttribute('aria-selected', 'true');
    await expect(page.locator('.map-card:visible')).toHaveCount(1);
    await expect(page.locator('.hero-launch').getByRole('button', { name: 'Start game', exact: true })).toBeVisible();
    await page.getByRole('tab', { name: 'Details' }).click();
    const storeDetails = page.getByRole('tabpanel', { name: 'Details' });
    await expect(storeDetails.getByText('Steam, Epic Games', { exact: true })).toBeVisible();
    await expect(storeDetails).not.toContainText('1, 2');
    await page.getByRole('link', { name: 'Back to Map Library', exact: true }).click();
    await expect(page.locator('#game-search')).toHaveValue('Kaifeng');
    await expect(page.locator('.map-card')).toHaveCount(1);
    await page.locator('#game-search').clear();
    const unavailable = page.locator('.map-card').filter({ hasText: 'Orphan Map' });
    await expect(unavailable).toContainText('Map unavailable');
    expect(await unavailable.getAttribute('href')).toBeNull();
    await page.locator('#game-search').fill('Orphan Map');
    await expect(page.locator('.map-card')).toHaveCount(1);
    await page.locator('#game-search').fill('no matching map');
    await expect(page.locator('#no-matches')).toBeVisible();
    await nav.locator('[href="#games"]').click();
    await expect(page.locator('.tile')).toHaveCount(4); // route change clears prior search
    await page.getByLabel('Show', { exact: true }).selectOption('mods');
    await expect(page.locator('.tile')).toHaveCount(2);
    await nav.locator('[href="#my-games"]').click();
    await expect(page.locator('.tile')).toHaveCount(3);
    await page.setViewportSize({ width: 920, height: 720 });
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
    await page.screenshot({ path: testInfo.outputPath('library-fixture.png'), fullPage: true });
    for (const width of [320, 390, 768, 1024, 1440]) {
      await page.setViewportSize({ width, height: 720 });
      expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
    }
    expect(errors).toEqual([]);
  } finally { await app.close(); }
});

test('empty installed library explains detection and links back to all maps', async () => {
  const emptySteam = path.join(emptyFixture, 'steam');
  await mkdir(path.join(emptySteam, 'steamapps'), { recursive: true });
  const app = await electron.launch({
    args: ['desktop/main.cjs', `--workbench=${path.join(emptyFixture, '.workbench')}`, '--view=my-games'],
    env: { ...process.env, TWEAKLOOM_WORKBENCH_USER_DATA_DIR: path.join(emptyFixture, 'profile'),
      TWEAKLOOM_WORKBENCH_TEST_STEAM_ROOTS: JSON.stringify([emptySteam]) },
  });
  try {
    const page = await app.firstWindow();
    await expect(page.getByRole('heading', { name: 'No Steam games detected' })).toBeVisible();
    await page.locator('[data-nav][href="#my-maps"]').click();
    await expect(page.getByRole('heading', { name: 'No maps for your games yet' })).toBeVisible();
    await page.getByRole('link', { name: 'Browse Map Library' }).click();
    await expect(page.locator('.map-card')).toHaveCount(3);
  } finally { await app.close(); }
});

test('copied generated claims are replaced by live local Steam discovery without Python or Node on PATH', async () => {
  const local = path.join(fixture, 'current-machine-steam');
  await install(local, '2', 'ARK: Survival Evolved');
  await install(local, '42', 'Current Local Adventure');
  await install(local, '43', 'Empty Fixture Game');
  const app = await electron.launch({
    args: ['desktop/main.cjs', `--workbench=${path.join(fixture, '.workbench')}`, '--view=my-games'],
    env: { ...process.env, PATH: '', PYTHONPATH: '',
      TWEAKLOOM_WORKBENCH_USER_DATA_DIR: path.join(fixture, 'current-machine-profile'),
      TWEAKLOOM_WORKBENCH_TEST_STEAM_ROOTS: JSON.stringify([local]) },
  });
  try {
    const page = await app.firstWindow();
    const errors: string[] = [];
    page.on('pageerror', error => errors.push(error.message));
    await expect(page.locator('.tile')).toHaveCount(1);
    await expect(page.locator('.tile').filter({ hasText: 'Current Local Adventure' })).toHaveCount(0);
    await expect(page.locator('.tile').filter({ hasText: 'Empty Fixture Game' })).toHaveCount(0);
    await expect(page.locator('.tile').filter({ hasText: 'Demo Game' })).toHaveCount(0);
    await expect(page.locator('.tile').filter({ hasText: 'Unlisted Adventure' })).toHaveCount(0);
    const boundary = await page.evaluate(async () => ({
      require: typeof (window as any).require, process: typeof (window as any).process,
      buffer: typeof (window as any).Buffer,
      methods: Object.keys((window as any).tweakloomLibrary).sort(),
      result: await (window as any).tweakloomLibrary.installedGames(),
    }));
    expect(boundary.require).toBe('undefined');
    expect(boundary.process).toBe('undefined');
    expect(boundary.buffer).toBe('undefined');
    expect(boundary.methods).toEqual(['installedGames', 'onInstalledGamesChanged', 'onRunningGameChanged',
      'runningGame']);
    expect(boundary.result.complete).toBe(true);
    expect(boundary.result.games.map((game: any) => game.app_id).sort()).toEqual(['2', '42', '43']);
    for (const game of boundary.result.games) expect(Object.keys(game).sort()).toEqual(['app_id', 'name', 'store']);
    await page.locator('[data-nav][href="#my-maps"]').click();
    await expect(page.locator('.map-card')).toHaveCount(1);
    const search = page.getByRole('searchbox', { name: 'Find a map' });
    await search.fill('Kaifeng');
    await expect(page.locator('.map-card')).toHaveCount(1);
    await page.evaluate(() => {
      const fixtureWindow = window as any;
      fixtureWindow.fixtureScanPhases = [];
      fixtureWindow.fixtureLegacySnapshots = [];
      fixtureWindow.tweakloomLibrary.onInstalledGamesChanged((snapshot: any) => {
        fixtureWindow.fixtureScanPhases.push(snapshot.complete === true ? 'completed' : 'failed');
      }, () => fixtureWindow.fixtureScanPhases.push(document.querySelector('.scan-note')?.getAttribute('data-state')));
      fixtureWindow.tweakloomLibrary.onInstalledGamesChanged((snapshot: any) => {
        fixtureWindow.fixtureLegacySnapshots.push(snapshot.complete);
      });
    });
    const destination = page.url();
    await rm(path.join(local, 'steamapps/appmanifest_2.acf'));
    await app.evaluate(({ Menu, BrowserWindow }) => {
      Menu.getApplicationMenu()!.getMenuItemById('view-refresh-installed')!
        .click(undefined, BrowserWindow.getAllWindows()[0], {} as any);
    });
    await expect(page.getByRole('heading', { name: 'No maps for your games yet' })).toBeVisible();
    await expect(page).toHaveURL(destination);
    await expect(search).toHaveValue('Kaifeng');
    await expect(search).toBeFocused();
    expect(await page.evaluate(() => (window as any).fixtureScanPhases)).toEqual(['pending', 'completed']);
    expect(await page.evaluate(() => (window as any).fixtureLegacySnapshots)).toEqual([true]);
    await expect.poll(() => app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0].getTitle()))
      .toBe('My Maps');
    await page.locator('[data-nav][href="#my-games"]').click();
    await expect(page.locator('#page-title')).toHaveText('My Games');
    await expect(page.locator('#page-title')).toBeFocused();
    await expect(page.locator('.tile')).toHaveCount(0);
    await install(local, '1', 'Demo Game');
    const rescan = page.getByRole('button', { name: 'Rescan installed games' });
    await rescan.focus();
    await expect(rescan).toBeFocused();
    await rescan.press('Enter');
    await expect(page.locator('.tile')).toHaveCount(1);
    await expect(page.locator('.tile').filter({ hasText: 'Demo Game' })).toContainText('Installed');
    await expect(rescan).toBeFocused();
    expect(errors).toEqual([]);
  } finally { await app.close(); }
});

test('installed refresh still reloads an older generated catalog without a live subscription', async () => {
  const legacy = path.join(fixture, 'legacy');
  execFileSync('python', ['tests/render-library-fixture.py', legacy], { cwd: process.cwd() });
  const workbench = path.join(legacy, '.workbench');
  const local = path.join(legacy, 'steam');
  await install(local, '1', 'Demo Game');
  const app = await electron.launch({
    args: ['desktop/main.cjs', `--workbench=${workbench}`, '--view=my-games'],
    env: { ...process.env, TWEAKLOOM_WORKBENCH_USER_DATA_DIR: path.join(legacy, 'profile'),
      TWEAKLOOM_WORKBENCH_TEST_STEAM_ROOTS: JSON.stringify([local]) },
  });
  try {
    const page = await app.firstWindow();
    await expect(page.locator('.tile')).toHaveCount(1);
    await writeFile(path.join(workbench, 'mirror-catalog/browser.html'), `<!doctype html><html lang="en">
      <title>Saved game library fixture</title><p id="installed"></p><script>
        window.tweakloomLibrary.installedGames().then(snapshot => {
          document.getElementById('installed').textContent = String(snapshot.games.length);
        });
      </script></html>`);
    const chooseMenu = (id: string) => app.evaluate(({ Menu, BrowserWindow }, item) => {
      Menu.getApplicationMenu()!.getMenuItemById(item)!
        .click(undefined, BrowserWindow.getAllWindows()[0], {} as any);
    }, id);
    await Promise.all([page.waitForEvent('load'), chooseMenu('view-reload')]);
    await expect(page.locator('#installed')).toHaveText('1');
    await rm(path.join(local, 'steamapps/appmanifest_1.acf'));
    await Promise.all([page.waitForEvent('load'), chooseMenu('view-refresh-installed')]);
    await expect(page.locator('#installed')).toHaveText('0');
  } finally { await app.close(); }
});

test('damaged current metadata clears inherited installed claims and exposes discovery failure', async () => {
  const local = path.join(fixture, 'damaged-steam');
  await install(local, '1', 'Demo Game');
  await writeFile(path.join(local, 'steamapps/appmanifest_2.acf'), '"AppState" { broken');
  const app = await electron.launch({
    args: ['desktop/main.cjs', `--workbench=${path.join(fixture, '.workbench')}`, '--view=my-games'],
    env: { ...process.env, TWEAKLOOM_WORKBENCH_USER_DATA_DIR: path.join(fixture, 'damaged-profile'),
      TWEAKLOOM_WORKBENCH_TEST_STEAM_ROOTS: JSON.stringify([local]) },
  });
  try {
    const page = await app.firstWindow();
    await expect(page.locator('.tile')).toHaveCount(0);
    await expect(page.locator('body')).toContainText(/metadata|discovery|scan/i);
    expect((await page.evaluate(() => (window as any).tweakloomLibrary.installedGames())).complete).toBe(false);
  } finally { await app.close(); }
});

test('favorite games sort first and the running Steam game leads with a Now playing strip', async ({}, testInfo) => {
  test.setTimeout(120_000);
  // Own generated workspace: favorites persist in .workbench/library-preferences.json.
  const own = path.join(fixture, 'favorites');
  execFileSync('python', ['tests/render-library-fixture.py', own], { cwd: process.cwd() });
  const workbench = path.join(own, '.workbench');
  const local = path.join(own, 'steam');
  await install(local, '1', 'Demo Game');
  await install(local, '2', 'ARK: Survival Evolved');
  // Isolated Steam roots never read the real registry; this file stands in for RunningAppID.
  const runningFile = path.join(own, 'running-app.txt');
  const app = await electron.launch({
    args: ['desktop/main.cjs', `--workbench=${workbench}`, '--view=my-games'],
    env: { ...process.env, TWEAKLOOM_WORKBENCH_USER_DATA_DIR: path.join(own, 'profile'),
      TWEAKLOOM_WORKBENCH_TEST_DISABLE_GLOBAL_SHORTCUTS: '1',
      TWEAKLOOM_WORKBENCH_TEST_STEAM_ROOTS: JSON.stringify([local]),
      TWEAKLOOM_WORKBENCH_TEST_RUNNING_APP_FILE: runningFile },
  });
  try {
    const page = await app.firstWindow();
    const errors: string[] = [];
    page.on('pageerror', error => errors.push(error.message));
    const order = () => page.locator('#game-list .tile').evaluateAll(nodes =>
      nodes.map(node => (node as HTMLElement).dataset.stable));
    const star = (id: string) => page.locator(`.tile-cell:has(.tile[data-stable="${id}"]) .tile-star`);
    const show = page.getByLabel('Show', { exact: true });
    const strip = page.locator('.now-playing');
    await expect(page.locator('#page-title')).toHaveText('My Games');
    await expect.poll(order).toEqual(['ark-survival-evolved', 'demo-game']);
    await expect(strip).toBeHidden();
    await expect(page.locator('.tile-star')).toHaveCount(2);
    // The star is a sibling of the tile link, never nested interactive content.
    expect(await page.locator('a.tile button, a.tile .tile-star').count()).toBe(0);
    await page.mouse.move(1, 1);
    await expect(star('demo-game')).toHaveAttribute('aria-pressed', 'false');
    await expect(star('demo-game')).toHaveAttribute('aria-label', 'Favorite Demo Game');
    await expect(star('demo-game')).toHaveCSS('opacity', '0');
    await page.locator('.tile[data-stable="demo-game"]').hover();
    await expect(star('demo-game')).toHaveCSS('opacity', '1');
    await star('demo-game').click();
    await expect(star('demo-game')).toHaveAttribute('aria-pressed', 'true');
    await expect.poll(order).toEqual(['demo-game', 'ark-survival-evolved']);
    await expect(star('demo-game')).toBeFocused();
    await page.mouse.move(1, 1);
    await page.locator('#game-search').focus();
    await expect(star('demo-game')).toHaveCSS('opacity', '1');
    await expect(star('ark-survival-evolved')).toHaveCSS('opacity', '0');
    await expect(star('demo-game').locator('svg path')).toHaveCSS('fill', 'rgb(139, 219, 192)');
    await expect(star('ark-survival-evolved').locator('svg path')).toHaveCSS('fill', 'none');
    await expect.poll(async () => JSON.parse(await readFile(path.join(workbench, 'library-preferences.json'), 'utf8'))
      .favoriteGames).toEqual(['demo-game']);
    await show.selectOption({ label: 'Favorites' });
    await expect.poll(order).toEqual(['demo-game']);
    await page.getByRole('button', { name: 'Reset filters' }).click();

    const nav = page.getByRole('navigation', { name: 'Library sections' });
    await nav.locator('[href="#games"]').click();
    await expect(page.locator('#page-title')).toHaveText('Trainers');
    await expect.poll(async () => (await order())[0]).toBe('demo-game');
    await show.selectOption({ label: 'Favorites' });
    await expect.poll(order).toEqual(['demo-game']);
    await page.getByRole('button', { name: 'Reset filters' }).click();
    // Keyboard: tabbing from a tile reaches and reveals its star; Enter toggles it and keeps focus.
    await page.locator('.tile[data-stable="ark-survival-evolved"]').focus();
    await page.keyboard.press('Tab');
    await expect(star('ark-survival-evolved')).toBeFocused();
    await expect(star('ark-survival-evolved')).toHaveCSS('opacity', '1');
    await page.keyboard.press('Enter');
    await expect(star('ark-survival-evolved')).toHaveAttribute('aria-pressed', 'true');
    await expect(star('ark-survival-evolved')).toBeFocused();
    await expect.poll(async () => (await order()).slice(0, 2).sort()).toEqual(['ark-survival-evolved', 'demo-game']);
    await page.keyboard.press('Enter');
    await expect(star('ark-survival-evolved')).toHaveAttribute('aria-pressed', 'false');
    await nav.locator('[href="#my-games"]').click();
    await expect.poll(order).toEqual(['demo-game', 'ark-survival-evolved']);

    // Running game goes above favorites, swaps its flag, and gets an Open strip. Never auto-navigates.
    await writeFile(runningFile, '2');
    await expect(strip).toBeVisible({ timeout: 15_000 });
    await expect(strip).toHaveText('Now playing: ARK: Survival Evolved — Open');
    await expect.poll(order).toEqual(['ark-survival-evolved', 'demo-game']);
    await expect(page.locator('.tile[data-stable="ark-survival-evolved"] .tile-flag')).toHaveText('Running');
    await expect(page.locator('.tile[data-stable="demo-game"] .tile-flag')).toHaveText('Installed');
    await expect(page.locator('#page-title')).toHaveText('My Games');
    await nav.locator('[href="#games"]').click();
    await expect(strip).toHaveText('Now playing: ARK: Survival Evolved — Open');
    await expect.poll(async () => (await order()).slice(0, 2)).toEqual(['ark-survival-evolved', 'demo-game']);
    await nav.locator('[href="#my-games"]').click();

    // A running app missing from the installed list triggers one rescan, then leads My Games.
    await install(local, '5', 'Map Only Fixture Game');
    await writeFile(runningFile, '5');
    await expect(strip).toHaveText('Now playing: Map Only Fixture Game — Open', { timeout: 15_000 });
    await expect.poll(order).toEqual(['map-only-game', 'demo-game', 'ark-survival-evolved']);
    await expect(page.locator('.tile[data-stable="map-only-game"] .tile-flag')).toHaveText('Running');
    await expect(page.locator('.tile[data-stable="ark-survival-evolved"] .tile-flag')).toHaveText('Installed');
    await page.locator('.tile[data-stable="ark-survival-evolved"]').hover();
    await page.waitForTimeout(400); // let hover/press transitions settle for the capture
    await captureHiddenPage(app, page, testInfo.outputPath('running-and-favorites.png'));

    await strip.getByRole('link', { name: 'Open Map Only Fixture Game' }).click();
    await expect(page.locator('#page-title')).toHaveText('Map Only Fixture Game');
    await expect(page.locator('.hero .chip-row')).toHaveText('Running · Steam');
    const heroStar = page.locator('.hero').getByRole('button', { name: 'Favorite Map Only Fixture Game' });
    await expect(heroStar).toHaveAttribute('aria-pressed', 'false');
    await heroStar.click();
    await expect(heroStar).toHaveAttribute('aria-pressed', 'true');
    await expect(heroStar).toBeFocused();
    // Favorited state is a filled accent star, not just an ARIA attribute.
    await expect(heroStar.locator('svg path')).toHaveCSS('fill', 'rgb(139, 219, 192)');
    await page.waitForTimeout(400); // let hover/press transitions settle for the capture
    await captureHiddenPage(app, page, testInfo.outputPath('running-hero-warmup.png'));
    await captureHiddenPage(app, page, testInfo.outputPath('running-hero.png'));
    await page.getByRole('link', { name: 'Back to My Games' }).click();
    await expect(page.locator('#page-title')).toHaveText('My Games');
    await expect(strip).toBeVisible();

    await writeFile(runningFile, '0');
    await expect(strip).toBeHidden({ timeout: 15_000 });
    await expect.poll(order, { timeout: 15_000 }).toEqual(['demo-game', 'map-only-game', 'ark-survival-evolved']);
    await expect(page.locator('.tile-flag', { hasText: 'Running' })).toHaveCount(0);
    expect(JSON.parse(await readFile(path.join(workbench, 'library-preferences.json'), 'utf8')).favoriteGames)
      .toEqual(['demo-game', 'map-only-game']);
    const methods = await page.evaluate(() => Object.keys((window as any).tweakloomLibrary).sort());
    expect(methods).toEqual(['installedGames', 'onInstalledGamesChanged', 'onRunningGameChanged',
      'runningGame']);
    expect(errors).toEqual([]);
  } finally { await app.close(); }
});
