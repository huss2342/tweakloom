// Real Chromium file:// verification; uses the workbench's own Playwright.
const assert = require('node:assert/strict');
const path = require('node:path');
const { pathToFileURL } = require('node:url');
const { chromium } = require(path.resolve(__dirname, '../apps/workbench/node_modules/playwright'));

async function checkLargeWorld(page) {
  await page.getByRole('checkbox', { name: /^Landmark/ }).check();
  const pin = page.getByRole('button', { name: 'Raster origin', exact: true });
  const actions = [[16, '#zoom-in'], [17, '#zoom-in'], [18, '#zoom-out'], [17, '#zoom-out'], [16, null]];
  for (const [zoom, next] of actions) {
    assert.match(await page.locator('#zoom-level').textContent(), new RegExp(`^zoom ${zoom} of`));
    const tile = page.locator('.map-tile');
    await tile.evaluate(img => img.decode());
    const [marker, raster] = await Promise.all([pin.boundingBox(), tile.boundingBox()]);
    assert(Math.abs(marker.x + marker.width / 2 - raster.x) < 2);
    assert(Math.abs(marker.y + marker.height / 2 - raster.y) < 2);
    if (next) await page.locator(next).click();
  }
}

(async () => {
  const browser = await chromium.launch({ headless: true });
  try {
    const page = await browser.newPage({ viewport: { width: 1100, height: 900 }, offline: true });
    const errors = [], external = [], failed = [];
    page.on('pageerror', e => errors.push(e.message));
    page.on('request', r => { if (/^https?:/.test(r.url())) external.push(r.url()); });
    page.on('requestfailed', r => failed.push(r.url()));
    await page.goto(pathToFileURL(path.resolve(process.argv[2])).href);
    if (process.argv[3] === '--large-world') {
      await checkLargeWorld(page);
      assert.deepEqual([...errors, ...external, ...failed], []);
      return;
    }
    await page.waitForFunction(() => document.querySelectorAll('.map-tile').length > 0);
    await page.waitForFunction(() => [...document.querySelectorAll('.map-tile')].every(i => i.complete));
    const categories = page.locator('#category-list');
    const loot = categories.getByRole('checkbox', { name: /^Loot\b/ });
    const uncategorised = categories.getByRole('checkbox', { name: /^Uncategorised\b/ });
    const search = page.getByRole('searchbox', { name: 'Find a pin' });
    const unlocated = page.getByRole('button', { name: 'Unlocated <cache>', exact: true });
    const orphan = page.getByRole('button', { name: 'Orphan clue', exact: true });
    const checkTotals = async () => {
      assert.deepEqual(await categories.locator('.cat-count').allTextContents(), ['0', '2', '1']);
      assert.equal(await page.locator('#map-readout').count(), 0);
    };
    assert.equal(await categories.getByRole('checkbox').count(), 3);
    assert.equal(await categories.locator('input:checked').count(), 0);
    assert.equal(await page.locator('.pin').count(), 0);
    assert.equal(await page.locator('#unlocated-section').isVisible(), false);
    await checkTotals();
    await search.fill('Equator');
    assert.equal(await page.locator('.pin').count(), 0, 'search respects unchecked categories');
    await checkTotals();
    await search.fill('');
    await loot.check();
    const initial = await page.evaluate(() => {
      const viewport = document.getElementById('map-viewport').getBoundingClientRect();
      return {
        zoom: document.getElementById('zoom-level').textContent,
        tiles: [...document.querySelectorAll('.map-tile')].map(i => {
          const b = i.getBoundingClientRect();
          return { src: i.src, width: i.naturalWidth, x: b.x + b.width / 2,
                   y: b.y + b.height / 2, left: i.style.left, top: i.style.top };
        }),
        pin: (() => { const b = document.querySelector('.pin').getBoundingClientRect();
          return { x: b.x + b.width / 2, y: b.y + b.height / 2 }; })(),
        viewport: { x: viewport.x, y: viewport.y, width: viewport.width, height: viewport.height }
      };
    });
    assert(initial.tiles.every(t => t.width === 256), 'all raster tiles must decode');
    assert.equal(initial.tiles.length, 4);
    assert.match(initial.zoom, /zoom 1 of/);
    // Equatorial pin at longitude zero must align with the raster world centre.
    assert(Math.abs(initial.pin.x - (initial.viewport.x + initial.viewport.width / 2)) < 2);
    assert(Math.abs(initial.pin.y - (initial.viewport.y + initial.viewport.height / 2)) < 14);
    await page.screenshot({ path: process.argv[3] });
    await page.locator('.pin').first().click();
    assert.equal(await page.locator('#pin-panel').isVisible(), true);
    await page.locator('#pin-panel button').click();
    await checkTotals();
    assert.equal(await page.locator('.pin').count(), 1, 'unlocated pins must not get invented positions');
    assert.equal(await orphan.count(), 0);
    await search.fill('Unlocated');
    await checkTotals();
    assert.equal(await page.locator('.pin').count(), 0);
    await unlocated.focus();
    await page.keyboard.press('Enter');
    assert.equal(await page.locator('#pin-panel').isVisible(), true);
    assert.equal(await page.locator('#pin-panel h3').textContent(), 'Unlocated <cache>');
    assert.match(await page.locator('#pin-panel').textContent(), /Saved clue without map position/);
    assert.match(await page.locator('#pin-panel').textContent(), /Map positionUnavailable/);
    assert.match(await page.locator('#pin-panel').textContent(), /Game coordinates.*"x":10,"y":-20/);
    assert.equal(await page.locator('#pin-panel cache').count(), 0, 'title must stay text');
    await page.locator('#pin-panel button').click();
    await search.fill('no such pin');
    assert.equal(await unlocated.count(), 0);
    await checkTotals();
    await search.fill('');
    await loot.uncheck();
    assert.equal(await unlocated.count(), 0);
    assert.equal(await page.locator('.pin').count(), 0);
    await uncategorised.check();
    assert.equal(await orphan.count(), 1);
    assert.equal(await page.locator('.pin').count(), 0);
    await checkTotals();
    await uncategorised.uncheck();
    await loot.check();
    assert.equal(await unlocated.count(), 1);
    const pin = page.getByRole('button', { name: 'Equator', exact: true });
    const placedNode = await pin.elementHandle();
    const unlocatedNode = await unlocated.elementHandle();

    const slider = page.getByRole('slider', { name: 'Map zoom' });
    const checkZoom = async (zoom) => {
      assert.equal(await slider.inputValue(), String(zoom));
      assert.match(await page.locator('#zoom-level').textContent(), new RegExp(`^zoom ${zoom} of`));
    };
    await checkZoom(1);
    assert.equal(await slider.getAttribute('min'), '0');
    assert.equal(await slider.getAttribute('max'), '3');
    const cursor = { x: Math.round(initial.pin.x + 80), y: Math.round(initial.pin.y + 40) };
    await page.mouse.move(cursor.x, cursor.y);
    await page.mouse.wheel(0, -120);
    await page.waitForFunction(() => document.getElementById('zoom-slider').value === '2');
    await checkZoom(2);
    const marker = await page.locator('.pin').boundingBox();
    for (const [axis, dimension] of [['x', 'width'], ['y', 'height']]) {
      const expected = cursor[axis] + 2 * (initial.pin[axis] - cursor[axis]);
      assert(Math.abs(marker[axis] + marker[dimension] / 2 - expected) < 2,
             'wheel zoom anchors the map under the cursor');
    }
    await page.mouse.wheel(0, 120);
    await page.waitForFunction(() => document.getElementById('zoom-slider').value === '1');
    await checkZoom(1);
    await slider.press('Home');
    await checkZoom(0);
    await page.locator('#zoom-in').click();
    await checkZoom(1);
    await pin.focus();
    await page.keyboard.press('+');
    await checkZoom(2);
    assert.equal(await placedNode.evaluate(node => node === document.activeElement), true);
    await page.keyboard.press('Enter');
    assert.equal(await page.locator('#pin-panel h3').textContent(), 'Equator');
    await page.locator('#pin-panel button').click();
    await page.locator('#zoom-out').click();
    await checkZoom(1);
    await slider.press('End');
    await checkZoom(3);
    const beforeResize = await page.locator('.map-tile').count();
    await unlocated.focus();
    await page.setViewportSize({ width: 1500, height: 1100 });
    await page.waitForFunction(() => document.getElementById('map-viewport').clientWidth > 900);
    await page.waitForTimeout(100);
    assert(await page.locator('.map-tile').count() > beforeResize, 'resize must load newly visible tiles');
    assert.equal(await unlocatedNode.evaluate(node => node === document.activeElement), true);
    await page.locator('#zoom-reset').click();
    await checkZoom(1);
    const beforePan = await pin.boundingBox();
    await page.mouse.move(beforePan.x + beforePan.width / 2, beforePan.y + beforePan.height / 2);
    await page.mouse.down();
    await page.mouse.move(beforePan.x + beforePan.width / 2 + 40, beforePan.y + beforePan.height / 2 + 30,
      { steps: 3 });
    await page.mouse.up();
    const afterPan = await pin.boundingBox();
    assert(Math.abs(afterPan.x - beforePan.x - 40) < 2);
    assert(Math.abs(afterPan.y - beforePan.y - 30) < 2);
    assert.equal(await page.locator('#pin-panel').isVisible(), false, 'dragging a pin must not open it');
    assert.equal(await placedNode.evaluate(node => node.isConnected), true);
    await pin.click();
    assert.equal(await page.locator('#pin-panel h3').textContent(), 'Equator');
    assert.deepEqual(errors, []);
    assert.deepEqual(external, []);
    assert.deepEqual(failed, [], 'manifest gaps must not cause failed file requests');
    console.log(JSON.stringify({ initial, errors, external, failed }));
  } finally { await browser.close(); }
})().catch(error => { console.error(error); process.exitCode = 1; });
