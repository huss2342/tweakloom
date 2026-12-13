// Real-artifact smoke check for the workbench executable. Deliberately not part
// of the fixture suite: it requires a generated .workbench checkout and fails
// loudly with the regenerate command when one is absent.
//
//   node scripts/smoke.mjs                 # development electron
//   node scripts/smoke.mjs --exe <path>    # a packaged Tweakloom Workbench.exe
import { _electron as electron } from '@playwright/test';
import { existsSync, readFileSync, mkdirSync } from 'node:fs';
import { createRequire } from 'node:module';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const require = createRequire(import.meta.url);
const project = fileURLToPath(new URL('..', import.meta.url));
const repoRoot = path.resolve(project, '../..');
const workbench = path.join(repoRoot, '.workbench');
const profile = path.join(workbench, 'workbench-smoke-profile');
const evidence = path.join(workbench, 'evidence', 'library');
mkdirSync(evidence, { recursive: true });
const problems = [];
const note = (ok, label, detail = '') => {
  console.log(`${ok ? '[OK ]' : '[FAIL]'} ${label}${detail ? ` — ${detail}` : ''}`);
  if (!ok) problems.push(label);
};

const flag = process.argv.indexOf('--exe');
const packaged = flag >= 0;
const executablePath = packaged ? path.resolve(process.argv[flag + 1]) : require('electron');
const args = [
  ...(packaged ? [] : [path.join(project, 'desktop', 'main.cjs')]),
  `--workbench=${workbench}`,
  '--view=dashboard',
];

const required = ['dashboard.html', 'mirror-catalog/browser.html', 'mirror-catalog/manifest.json'];
for (const relative of required) {
  if (!existsSync(path.join(workbench, relative))) {
    console.error(
      `Missing ${relative}. Generate it first:\n` +
        "  $env:PYTHONPATH = 'src'\n" +
        '  python -m trainerctl dashboard\n' +
        '  python -m trainerctl mirror-index build --maps deep\n' +
        '  python -m trainerctl mirror-index browse'
    );
    process.exit(2);
  }
}
const manifest = JSON.parse(
  readFileSync(path.join(workbench, 'mirror-catalog', 'manifest.json'), 'utf8')
);
const counts = manifest.counts;
console.log(`Checking ${packaged ? executablePath : 'development electron'} against ${workbench}`);

const app = await electron.launch({
  executablePath,
  args,
  env: { ...process.env, TWEAKLOOM_WORKBENCH_USER_DATA_DIR: profile },
});
const windowTitle = () =>
  app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0].getTitle());
// The generated pages own document.title; this app owns the window title and
// sets it after the load settles, so poll rather than read once.
const settledTitle = async (check, timeoutMs = 15000) => {
  const deadline = Date.now() + timeoutMs;
  let last = '';
  while (Date.now() < deadline) {
    last = await windowTitle();
    if (check(last)) return last;
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
  return `(never settled: ${last})`;
};
const clickView = (id) =>
  app.evaluate(
    ({ Menu, BrowserWindow }, viewId) => {
      Menu.getApplicationMenu()
        .getMenuItemById(viewId)
        .click(undefined, BrowserWindow.getAllWindows()[0]);
    },
    id
  );

try {
  const page = await app.firstWindow();
  page.setDefaultTimeout(20000);
  page.on('pageerror', (error) => {
    problems.push(`renderer error: ${error.message}`);
    console.error(error.message);
  });

  // --- the dashboard, with the catalog already inside it --------------------
  const initialTitle = await settledTitle((title) => title === 'Dashboard');
  note(initialTitle === 'Dashboard', 'opens on the dashboard', initialTitle);
  // The dashboard shows one page at a time; walk its own nav to the catalog.
  await page.click('a[data-nav][href="#reference"]');
  await page.waitForSelector('#reference', { state: 'visible' });
  const dashText = await page.locator('#reference').innerText();
  note(dashText.includes('Catalog trainers'), 'dashboard renders the catalog');
  await page.getByRole('link', { name: 'Browse trainers', exact: true }).click();
  await page.getByRole('heading', { name: 'Trainers', exact: true }).waitFor();
  note(true, 'dashboard Browse trainers opens Trainers');
  await clickView('view-dashboard');

  // --- the dashboard must reach the mirror, not just describe it -------------
  await page.click('a[data-nav][href="#maps"]');
  await page.waitForSelector('#maps', { state: 'visible' });
  await page.getByRole('link', { name: 'Browse Map Library', exact: true }).click();
  await page.getByRole('heading', { name: 'Map Library', exact: true }).waitFor();
  note(true, 'dashboard Browse Map Library opens Map Library');
  await clickView('view-dashboard');
  await page.click('a[data-nav][href="#maps"]');
  await page.waitForSelector('#maps', { state: 'visible' });
  const mapChips = await page.locator('#maps .map-chip').count();
  note(mapChips > 0, 'dashboard Maps destination lists generated viewers', `${mapChips} links`);
  const mapsNav = await page.locator('a[data-nav][href="#maps"] .nav-count').innerText();
  note(
    mapsNav.replaceAll(',', '') === String(mapChips),
    'Maps nav count matches the links it opens',
    `${mapsNav} vs ${mapChips}`
  );
  const firstMap = page.locator('#maps .map-chip').first();
  await firstMap.click();
  await page.waitForSelector('#map-viewport');
  note(true, 'a dashboard Maps link opens its viewer offline', (await page.locator('#map-name').innerText()));
  await clickView('view-dashboard');

  // --- the reference catalog ------------------------------------------------
  await clickView('view-catalog');
  // Native menu navigation is queued. Wait for the new renderer to finish
  // parsing its data and mount Trainers before reading the large JSON block.
  await page.waitForFunction(() => document.querySelector('#page-title')?.textContent === 'Trainers');
  // The payload lives in a JSON data block, which is attached but never visible.
  await page.waitForSelector('#catalog-data', { state: 'attached' });
  const payload = await page.evaluate(() =>
    JSON.parse(document.getElementById('catalog-data').textContent)
  );
  note(
    payload.titles.length === counts.titles,
    'every linked title is embedded',
    `${payload.titles.length} of ${counts.titles}`
  );
  const embeddedMaps = Object.values(payload.maps).reduce((n, rows) => n + rows.length, 0);
  const linkedMaps = counts.maps - (counts.maps_unresolved || 0);
  note(
    embeddedMaps === linkedMaps,
    'every linked map is embedded',
    `${embeddedMaps} of ${linkedMaps} linked (${counts.maps_unresolved || 0} unresolved title matches)`
  );
  const options = await page
    .locator('#content-filter option')
    .evaluateAll((items) => items.map((item) => item.value));
  note(options[0] === 'all', 'the default filter hides nothing', options.join(','));
  const shown = await page.locator('#game-count').innerText();
  const projects = payload.titles.length;
  note(shown.replaceAll(',', '').includes(String(projects)), 'Trainers shows the catalog game count', shown);
  await page.screenshot({ path: path.join(evidence, 'mods.png') });
  await page.locator('[data-nav][href="#my-games"]').click();
  await page.waitForFunction(() => document.querySelector('#page-title')?.textContent === 'My Games');
  const nativeMyGames = await settledTitle((title) => title === 'My Games');
  note(nativeMyGames === 'My Games', 'My Games is a separate destination', nativeMyGames);
  const gameFilters = await page.locator('#content-filter option').allTextContents();
  note(['Trainers only', 'Maps only', 'Trainers and maps'].every(option => gameFilters.includes(option)),
    'My Games supports each content type');
  await page.screenshot({ path: path.join(evidence, 'my-games.png') });
  await page.locator('[data-nav][href="#games"]').click();
  await page.waitForFunction(() => document.querySelector('#page-title')?.textContent === 'Trainers');

  // Artwork is lazy, so scroll the first cover into view before judging it.
  const cover = page.locator('.tile-art img').first();
  const artOk = await cover.evaluate((image) => {
    image.scrollIntoView({ block: 'center' });
    return new Promise((resolve) => {
      if (image.complete && image.naturalWidth > 0) return resolve(true);
      const timer = setTimeout(() => resolve(false), 8000);
      image.addEventListener('load', () => {
        clearTimeout(timer);
        resolve(image.naturalWidth > 0);
      });
      image.addEventListener('error', () => {
        clearTimeout(timer);
        resolve(false);
      });
    });
  });
  note(artOk, 'cover artwork loads offline', (await cover.getAttribute('src')) ?? '');
  const coverWidth=await cover.evaluate(image=>image.naturalWidth);
  note(coverWidth>=260,'library cards use readable cover artwork',`${coverWidth}px source`);
  await page.screenshot({ path: path.join(evidence, 'mods.png') });

  const tiles = page.locator('a.tile');
  const firstPage = await tiles.count();
  const firstGame = await tiles.first().getAttribute('data-stable');
  await page.getByRole('button', { name: 'Next page' }).click();
  const secondPage = await tiles.count();
  note(firstGame !== await tiles.first().getAttribute('data-stable') &&
    secondPage <= firstPage && firstPage < projects, 'pagination renders a single page of games',
    `${firstPage} and ${secondPage} cards`);
  await page.getByRole('button', { name: 'Previous page' }).click();

  // --- trainers on the game page ------------------------------
  await page.locator('#game-search').fill('phasmophobia');
  const card = page.locator('a.tile[data-stable="phasmophobia"]');
  await card.waitFor({ state: 'visible' });
  note(/\d+ controls/.test(await card.innerText()), 'Phasmophobia card shows the trainer control count');
  await card.click();
  await page.waitForSelector('.game-view');
  const addTrainer = page.getByRole('button', { name: '+ Add trainer', exact: true });
  await addTrainer.waitFor({ state: 'visible' });
  note(await addTrainer.isEnabled(), 'the game page can add a trainer');
  await page.waitForFunction(() => {
    const image = document.querySelector('img.hero-art');
    return !image || image.complete;
  });
  await page.screenshot({ path: path.join(evidence, 'phasmophobia.png') });
  const nativeTrainers = await settledTitle((title) => title === 'Trainers');
  note(nativeTrainers === 'Trainers', 'native title matches Trainers', nativeTrainers);

  // The generated map pages must work inside the executable, not just a browser.
  await page.getByRole('tab', { name: /^Maps/ }).click();
  const map = page.locator('a.map-card').first();
  note(await map.count() > 0, 'the game has an offline map viewer link');
  if (await map.count()) {
    await map.click();
    await page.waitForSelector('#map-viewport');
    note((await page.locator('#map-name').innerText()).length > 0, 'offline map opens inside the executable');
    const tileLoaded = await page.waitForFunction(() =>
      [...document.querySelectorAll('#tile-layer img')].some((image) => image.naturalWidth > 0),
      undefined, { timeout: 10000 }).then(() => true, () => false);
    note(tileLoaded, 'offline map tiles load from the library');
    const tileStyle = await page.locator('#tile-layer img').first().evaluate((image) => {
      const style = getComputedStyle(image);
      return style.borderTopWidth === '0px' && style.borderRadius === '0px';
    });
    note(tileStyle, 'map tiles do not inherit catalog-card borders or rounded corners');
    const categories = page.getByRole('checkbox');
    note(await page.locator('input[type="checkbox"]:checked').count() === 0, 'map starts with categories off');
    await categories.first().check();
    note(await page.locator('.pin').count() > 0, 'map renders pins when a category is enabled');
    await page.waitForFunction(() => [...document.querySelectorAll('#tile-layer img')]
      .every((image) => image.complete));
    await page.screenshot({ path: path.join(evidence, 'map-viewer.png') });
    await page.locator('a.back').click();
    await page.waitForSelector('.game-view');
    const mapsSelected = await page.getByRole('tab', { name: /^Maps/ }).getAttribute('aria-selected');
    note(page.url().endsWith('#game:phasmophobia:maps') && mapsSelected === 'true',
      'map returns to the same game with its Maps tab open');
  }

  // The Maps view is a destination of its own, reachable from the View menu.
  await clickView('view-maps');
  await page.waitForSelector('.maps-view', { state: 'visible' });
  const mapsTitle = await settledTitle((title) => title === 'Map Library');
  note(mapsTitle === 'Map Library', 'View > Map Library opens the maps route', mapsTitle);
  await clickView('view-my-maps');
  await page.waitForFunction(() => document.querySelector('#page-title')?.textContent === 'My Maps');
  await page.waitForSelector('.maps-view', { state: 'visible' });
  const myMapsTitle = await settledTitle((title) => title === 'My Maps');
  note(myMapsTitle === 'My Maps', 'My Maps opens installed-game maps', myMapsTitle);
} finally {
  await app.close();
}

console.log(problems.length === 0 ? '\nproblems: none' : `\nproblems: ${problems.join('; ')}`);
process.exit(problems.length === 0 ? 0 : 1);
