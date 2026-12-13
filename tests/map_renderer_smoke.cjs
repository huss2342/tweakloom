// Bounded smoke over a generated page; source archives remain read-only.
const path = require('node:path');
const { pathToFileURL } = require('node:url');
const { chromium } = require(path.resolve(__dirname, '../apps/workbench/node_modules/playwright'));
(async () => {
  const browser = await chromium.launch({ headless: true });
  try {
    const page = await browser.newPage({ viewport: { width: 1500, height: 1000 } });
    const errors = [], external = [];
    page.on('pageerror', e => errors.push(e.message));
    page.on('request', r => { if (/^https?:/.test(r.url())) external.push(r.url()); });
    await page.goto(pathToFileURL(path.resolve(process.argv[2])).href);
    await page.waitForFunction(() => [...document.querySelectorAll('.map-tile')].length > 0
      && [...document.querySelectorAll('.map-tile')].every(i => i.complete));
    const result = await page.evaluate(() => ({
      tiles: [...document.querySelectorAll('.map-tile')].map(i => ({width: i.naturalWidth, hidden: i.hidden})),
      pins: document.querySelectorAll('.pin').length,
      zoom: document.getElementById('zoom-level').textContent,
    }));
    await page.screenshot({ path: process.argv[3] });
    console.log(JSON.stringify({ ...result, errors, external }));
    if (errors.length || external.length || result.tiles.some(t => !t.width || t.hidden)) process.exitCode = 1;
  } finally { await browser.close(); }
})().catch(e => { console.error(e); process.exitCode = 1; });
