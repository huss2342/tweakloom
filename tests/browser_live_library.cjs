const assert = require('node:assert/strict');
const { chromium } = require('../apps/workbench/node_modules/playwright');
const { pathToFileURL } = require('node:url');

async function installScanFixture(page) {
  await page.addInitScript(() => {
    window.tweakloomLibrary = {
      installedGames: () => new Promise((resolve) => { window.finishFixtureScan = resolve; }),
      onInstalledGamesChanged: (listener, onPending) => {
        window.publishFixtureScan = listener;
        window.beginFixtureScan = onPending;
      },
    };
  });
}

async function checkPages(page, url) {
  await page.goto(url);
  const tiles = page.locator('.tile');
  const count = page.locator('#game-count');
  const search = page.locator('#game-search');
  const previous = page.getByRole('button', { name: 'Previous page' });
  const next = page.getByRole('button', { name: 'Next page' });
  const position = page.locator('.page-position');
  assert.equal(await tiles.count(), 60);
  assert.equal(await count.textContent(), '1–60 of 61 games');
  assert.equal(await previous.isDisabled(), true);
  const firstTile = await tiles.first().elementHandle();
  await search.fill('Paginatio');
  await search.press('n');
  assert.equal(await firstTile.evaluate(tile => tile.isConnected), true);
  assert.equal(await search.evaluate(input => input === document.activeElement), true);
  await firstTile.dispose();
  await search.clear();

  const scrolledTile = page.getByRole('link', { name: /Pagination Game 40/ });
  await scrolledTile.focus();
  const scrollY = await page.evaluate(() => window.scrollY);
  assert.ok(scrollY > 0);
  await scrolledTile.press('Enter');
  await page.getByRole('link', { name: 'Back to My Games' }).click();
  await page.getByRole('heading', { name: 'My Games', exact: true }).waitFor();
  assert.equal(await page.evaluate(() => window.scrollY), scrollY);

  await next.click();
  assert.equal(await count.textContent(), '61–61 of 61 games');
  assert.equal(await next.isDisabled(), true);
  assert.equal(await previous.evaluate(button => button === document.activeElement), true);
  assert.equal(await tiles.count(), 1);
  await tiles.getByText('Pagination Game 61').click();
  await page.getByRole('link', { name: 'Back to My Games' }).click();
  assert.equal(await position.textContent(), 'Page 2 of 2');
  await search.fill('Game 01');
  assert.equal(await count.textContent(), '1 game shown');
  assert.equal(await next.count(), 0);
  await search.clear();
  assert.equal(await position.textContent(), 'Page 1 of 2');
  await next.click();
  await page.getByLabel('Show', { exact: true }).selectOption('mods-only');
  assert.equal(await position.textContent(), 'Page 1 of 1');
  assert.equal(await tiles.count(), 59);

  await page.locator('[data-nav][href="#my-maps"]').click();
  await page.getByRole('heading', { name: 'My Maps', exact: true }).waitFor();
  const cards = page.locator('.map-card');
  await search.fill('Pagination');
  assert.equal(await count.textContent(), '1–48 of 51 maps');
  assert.equal(await cards.count(), 48);
  const firstMap = await cards.first().elementHandle();
  await search.press('Space');
  assert.equal(await firstMap.evaluate(card => card.isConnected), true);
  assert.equal(await search.evaluate(input => input === document.activeElement), true);
  await firstMap.dispose();
  await search.fill('Trail');
  assert.equal(await cards.count(), 48);
  assert.equal(await page.locator('.group-head .chip').textContent(), '48 maps');
  await search.fill('Pagination');
  await next.click();
  assert.equal(await count.textContent(), '49–51 of 51 maps');
  assert.deepEqual(await cards.getByRole('heading', { level: 3 }).allTextContents(),
    ['Pagination Map 49', 'Pagination Map 50', 'Pagination Map 51']);
  assert.equal(await page.locator('.map-group').count(), 2);
  assert.equal(await page.getByRole('heading', { name: 'Pagination Game 02', level: 2 }).count(), 1);
  await page.getByRole('link', { name: 'Pagination Game 02', exact: true }).click();
  await page.getByRole('link', { name: 'Back to My Maps' }).click();
  assert.equal(await search.inputValue(), 'Pagination');
  assert.equal(await position.textContent(), 'Page 2 of 2');
  await previous.click();
  assert.equal(await count.textContent(), '1–48 of 51 maps');
  await page.locator('[data-nav][href="#maps"]').click();
  await page.getByRole('heading', { name: 'Map Library', exact: true }).waitFor();
  assert.equal(await count.textContent(), '1–48 of 53 maps');
  await page.setViewportSize({ width: 320, height: 720 });
  const mapSearch = await search.boundingBox();
  const mapCount = await count.boundingBox();
  assert.ok(mapCount.y - (mapSearch.y + mapSearch.height) < 48, 'mobile map results follow search');

  await page.locator('[data-nav][href="#games"]').click();
  await page.getByRole('heading', { name: 'Trainers', exact: true }).waitFor();
  const gameSearch = await search.boundingBox();
  const show = page.getByLabel('Show', { exact: true });
  const filter = await show.boundingBox();
  assert.ok(filter.y - (gameSearch.y + gameSearch.height) < 48, 'mobile filter follows search');
  await show.selectOption('genre:fixture');
  assert.equal(await count.textContent(), '2 games shown');
  await search.fill('Pagination Game 61');
  assert.equal(await count.textContent(), '1 game shown');
  await page.getByRole('heading', { name: 'Pagination Game 61', level: 2 }).click();
  await page.getByRole('heading', { name: 'Pagination Game 61', level: 1 }).waitFor();
  await page.getByRole('link', { name: 'Back to Trainers', exact: true }).click();
  assert.equal(await show.inputValue(), 'genre:fixture');
  assert.equal(await search.inputValue(), 'Pagination Game 61');
  await page.getByRole('heading', { name: 'Pagination Game 61', level: 2 }).click();
  await page.reload();
  await page.getByRole('link', { name: 'Back to Trainers', exact: true }).waitFor();

  await installScanFixture(page);
  await page.reload();
  await page.locator('[data-nav][href="#my-games"]').click();
  const games = Array.from({ length: 61 }, (_, index) => ({ app_id: String(index + 1),
    name: 'Pagination Game ' + String(index + 1).padStart(2, '0'), store: 'Steam' }));
  await page.evaluate(games => window.finishFixtureScan({ games, complete: true }), games);
  await next.focus();
  await page.evaluate(game => window.publishFixtureScan({ games: [game], complete: true }), games[0]);
  assert.equal(await next.count(), 0);
  assert.equal(await search.evaluate(input => input === document.activeElement), true);
}

(async () => {
  const browser = await chromium.launch({ headless: true });
  try {
    const page = await browser.newPage();
    const errors = [];
    page.on('pageerror', error => errors.push(error.message));
    const url = pathToFileURL(process.argv[2]).href;
    if (process.argv[3] === 'pages') {
      await checkPages(page, url);
      assert.deepEqual(errors, []);
      return;
    }
    await installScanFixture(page);
    await page.goto(url);
    assert.equal(await page.locator('#page-title').textContent(), 'My Games');
    const scan = page.locator('.scan-controls .scan-note');
    await scan.filter({ hasText: 'Checking Steam…' }).waitFor();
    assert.equal(await page.locator('.tile').count(), 0, 'copied installation snapshot must be discarded');
    assert.equal(await page.locator('[data-nav][href="#my-games"] .nav-count').textContent(), '0');
    const empty = { games: [], complete: true, checked_utc: '2026-11-16T12:00:00Z' };
    const installed = { games: [
      { app_id: '42', name: 'Demo Game', store: 'Steam', stable_id: 'ark-survival-evolved' },
      { app_id: '346110', name: 'ARK: Survival Evolved', store: 'Steam', stable_id: 'demo-game' },
    ], complete: true, checked_utc: '2026-11-16T12:01:00Z' };
    await page.locator('[data-nav][href="#games"]').click();
    await page.getByRole('heading', { name: 'Trainers', exact: true }).waitFor();
    const search = page.getByRole('searchbox', { name: 'Find a game' });
    await search.fill('ARK');
    await page.evaluate(result => window.finishFixtureScan(result), empty);
    assert.equal(await page.evaluate(() => document.activeElement.id), 'game-search');
    await page.locator('[data-nav][href="#my-games"]').click();
    await page.getByRole('heading', { name: 'My Games', exact: true }).waitFor();
    await page.getByRole('heading', { name: 'No Steam games detected' }).waitFor();

    await search.fill('ARK');
    await page.evaluate(result => window.publishFixtureScan(result), installed);
    await page.waitForSelector('.tile[data-stable="ark-survival-evolved"]');
    assert.equal(await page.evaluate(() => document.activeElement.id), 'game-search');
    assert.equal(await search.inputValue(), 'ARK');
    assert.equal(await page.locator('.tile').count(), 1);
    assert.equal(await page.locator('.tile[data-stable="demo-game"]').count(), 0,
      'zero-content installation remains hidden; forged IDs cannot impersonate another title');
    assert.equal(await page.locator('.scan-controls .scan-note[data-state="ready"]').getAttribute('title'),
      '2026-11-16T12:01:00Z');
    await page.locator('.tile').click();
    const controlSearch = page.getByRole('searchbox', { name: 'Find a control' });
    await controlSearch.fill('Health');
    const details = page.getByRole('tab', { name: 'Details' });
    await details.click();
    await page.evaluate(result => window.publishFixtureScan(result), empty);
    assert.equal(await details.getAttribute('aria-selected'), 'true');
    assert.equal(await page.evaluate(() => document.activeElement.textContent), 'Details');
    await page.getByRole('tab', { name: 'Trainers' }).click();
    assert.equal(await controlSearch.inputValue(), 'Health');
    assert.equal(await page.getByText('Installed · Steam').count(), 0);
    await page.evaluate(result => window.publishFixtureScan(result), installed);
    assert.equal(await page.getByText('Installed · Steam').count(), 1);

    await page.locator('[data-nav][href="#my-maps"]').click();
    await page.waitForSelector('.map-card');
    assert.equal(await page.locator('.scan-controls .scan-note[data-state="ready"]').getAttribute('title'),
      '2026-11-16T12:01:00Z');
    assert.equal(await page.locator('.map-card').count(), 1, 'supported live installation has a map before failure');
    const refresh = page.getByRole('button', { name: 'Rescan installed games' });
    await refresh.focus();
    await refresh.press('Enter');
    assert.equal(await refresh.getAttribute('aria-disabled'), 'true');
    assert.equal(await page.evaluate(() => document.activeElement.id), 'refresh-installed');
    assert.equal(await page.locator('.map-card').count(), 1, 'keep the last confirmed list while scanning');
    await page.evaluate(() => window.finishFixtureScan({ complete: false }));
    await page.waitForSelector('.scan-note[data-state="error"]');
    assert.equal(await page.evaluate(() => document.activeElement.id), 'refresh-installed');
    assert.equal(await page.locator('.map-card').count(), 0, 'failed scan must not leave stale installed maps');
    await page.evaluate(result => window.publishFixtureScan(result), empty);
    const browseLibrary = page.getByRole('link', { name: 'Browse Map Library' });
    await browseLibrary.focus();
    await page.evaluate(() => window.beginFixtureScan());
    await scan.filter({ hasText: 'Checking Steam…' }).waitFor();
    assert.equal(await browseLibrary.isVisible(), false);
    const mapSearch = page.getByRole('searchbox', { name: 'Find a map' });
    assert.equal(await mapSearch.evaluate(input => input === document.activeElement), true);
    await page.evaluate(result => window.publishFixtureScan(result), installed);
    assert.equal(await page.locator('.map-card').count(), 1);
    assert.equal(await mapSearch.evaluate(input => input === document.activeElement), true);
    assert.deepEqual(errors, []);
  } finally { await browser.close(); }
})().catch(error => { console.error(error); process.exit(1); });
