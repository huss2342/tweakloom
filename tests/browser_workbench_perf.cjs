const assert = require('node:assert/strict');
const { statSync } = require('node:fs');
const { pathToFileURL } = require('node:url');
const { chromium } = require('../apps/workbench/node_modules/playwright');

const [catalogPath, viewerPath, scaleArg, roundsArg, baselinePath, baselineViewer] = process.argv.slice(2);
const scale = Number(scaleArg);
const rounds = Number(roundsArg);
let metrics;

function sample(name, value) {
  (metrics[name] ??= []).push(value);
}

async function recordEvents(page, action, name, type = 'input') {
  await page.evaluate(() => { window.fixtureEvents.length = 0; });
  await action();
  const durations = await page.evaluate(eventType => window.fixtureEvents
    .filter(event => event.type === eventType).map(event => event.duration), type);
  assert.ok(durations.length, `No ${type} event for ${name}`);
  for (const duration of durations) sample(`${name}_ms`, duration);
}

async function memory(session, name) {
  await session.send('HeapProfiler.collectGarbage');
  const { usedSize, embedderHeapUsedSize } = await session.send('Runtime.getHeapUsage');
  const { nodes } = await session.send('Memory.getDOMCounters');
  sample(`${name}_js_mib`, usedSize / 2 ** 20);
  sample(`${name}_embedder_mib`, embedderHeapUsedSize / 2 ** 20);
  sample(`${name}_nodes`, nodes);
}

const settleFrames = page => page.evaluate(() => new Promise(resolve =>
  requestAnimationFrame(() => requestAnimationFrame(resolve))));

async function recordFrames(page, session, action, name) {
  const snapshot = async () => Object.fromEntries((await session.send('Performance.getMetrics')).metrics
    .map(({ name, value }) => [name, value]));
  const before = await snapshot();
  await action();
  await settleFrames(page);
  const after = await snapshot();
  sample(`${name}_task_ms`, (after.TaskDuration - before.TaskDuration) * 1000);
  sample(`${name}_style_layout_ms`, (after.RecalcStyleDuration - before.RecalcStyleDuration
    + after.LayoutDuration - before.LayoutDuration) * 1000);
}

async function openFixture(browser, path) {
  const context = await browser.newContext({ viewport: { width: 1280, height: 850 }, offline: true });
  const page = await context.newPage();
  const errors = [];
  page.on('pageerror', error => errors.push(error.message));
  page.on('console', message => { if (message.type() === 'error') errors.push(message.text()); });
  page.on('request', request => { if (!request.url().startsWith('file:')) errors.push(request.url()); });
  await page.addInitScript(() => {
    window.fixtureEvents = [];
    const starts = new WeakMap();
    for (const type of ['input', 'change', 'keydown', 'click', 'pointerup']) {
      window.addEventListener(type, event => starts.set(event, performance.now()), true);
      window.addEventListener(type, event => window.fixtureEvents.push({ type,
        duration: performance.now() - starts.get(event) }));
    }
  });
  const session = await context.newCDPSession(page);
  await session.send('Performance.enable');
  await page.goto(pathToFileURL(path).href);
  return { context, page, session, errors };
}

async function inspectCatalog(browser, path) {
  const { context, page, session, errors } = await openFixture(browser, path);
  try {
    const startup = await page.evaluate(() => {
      const nav = performance.getEntriesByType('navigation')[0];
      return nav.domContentLoadedEventEnd - nav.responseEnd;
    });
    sample('startup_response_to_domcontentloaded_ms', startup);
    const performance = await session.send('Performance.getMetrics');
    sample('startup_script_ms', performance.metrics.find(metric => metric.name === 'ScriptDuration').value * 1000);
    assert.equal(await page.locator('#page-title').textContent(), 'My Games');
    assert.equal(await page.locator('.tile').count(), 60);
    await memory(session, 'startup');

    await page.locator('[data-nav][href="#games"]').click();
    await page.getByRole('heading', { name: 'Trainers', exact: true }).waitFor();
    const search = page.locator('#game-search');
    await search.fill('E');
    // Broad prefixes have the same matches. Narrow searches change the page.
    await recordEvents(page, () => search.pressSequentially('xpedition'), 'mods_broad_input');
    for (const value of ['Amber', 'Cobalt', 'fixture-005', 'no matches', '']) {
      await recordEvents(page, () => search.fill(value), 'mods_changed_input');
    }
    for (const value of ['genre:3', 'installed', 'maps', 'all']) {
      await recordEvents(page, () => page.locator('#content-filter').selectOption(value), 'mods_filter', 'change');
    }
    await memory(session, 'mods');

    await page.locator('[data-nav][href="#maps"]').click();
    await page.getByRole('heading', { name: 'Map Library' }).waitFor();
    assert.equal(await page.locator('.map-card').count(), 48);
    await search.fill('R');
    await recordEvents(page, () => search.pressSequentially('oute'), 'maps_broad_input');
    for (const value of ['Amber', 'Cobalt', 'route-000', 'no matches', '']) {
      await recordEvents(page, () => search.fill(value), 'maps_changed_input');
    }
    const next = page.getByRole('button', { name: 'Next page' });
    await recordEvents(page, () => next.click(), 'maps_page', 'click');
    await memory(session, 'maps_library');
    assert.deepEqual(errors, []);
  } finally {
    await context.close();
  }
}

async function inspectViewer(browser, path) {
  const { context, page, session, errors } = await openFixture(browser, path);
  try {
    const boxes = page.getByRole('checkbox');
    await boxes.evaluateAll(inputs => inputs.slice(0, -1).forEach(input => input.click()));
    await settleFrames(page);
    await recordEvents(page, () => boxes.last().check(), 'viewer_dense_category', 'change');
    assert.equal(await page.locator('button.pin').count(), 3000 * scale);
    await memory(session, 'viewer_dense');
    const marker = await page.locator('button.pin').first().elementHandle();
    await recordFrames(page, session,
      () => recordEvents(page, () => page.locator('#zoom-in').click(), 'viewer_dense_zoom', 'click'),
      'viewer_dense_zoom');
    await recordFrames(page, session, () => page.setViewportSize({ width: 1350, height: 880 }), 'viewer_dense_resize');
    const viewport = await page.locator('#map-viewport').boundingBox();
    const x = viewport.x + viewport.width / 2;
    const y = viewport.y + viewport.height / 2;
    await recordFrames(page, session, async () => {
      await page.mouse.move(x, y);
      await page.mouse.down();
      await page.mouse.move(x + 70, y + 35, { steps: 3 });
      await recordEvents(page, () => page.mouse.up(), 'viewer_dense_pan_release', 'pointerup');
    }, 'viewer_dense_pan');
    sample('viewer_marker_survived_geometry', Number(await marker.evaluate(pin => pin.isConnected)));
    await marker.dispose();
    await recordEvents(page, () => page.locator('#pin-search').fill('operator'), 'viewer_empty_query');
    assert.equal(await page.locator('button.pin').count(), 0);
    assert.deepEqual(errors, []);
  } finally {
    await context.close();
  }
}

(async () => {
  const browser = await chromium.launch({ headless: true });
  try {
    const cases = [{ name: 'current', path: catalogPath || viewerPath, metrics: {} }];
    if (baselinePath || baselineViewer) cases.unshift({ name: 'baseline', path: baselinePath || baselineViewer, metrics: {} });
    async function run(fixture, samples) {
      metrics = samples;
      if (baselineViewer) await inspectViewer(browser, fixture.path);
      else {
        await inspectCatalog(browser, fixture.path);
        if (!baselinePath) await inspectViewer(browser, viewerPath);
      }
    }
    // One discarded round primes browser process and filesystem caches.
    for (const fixture of cases) await run(fixture, {});
    for (let i = 0; i < rounds; i++) {
      for (const fixture of i % 2 ? cases.slice().reverse() : cases) await run(fixture, fixture.metrics);
    }
    for (const fixture of cases) {
      console.log(JSON.stringify({ chromium: browser.version(), variant: fixture.name, scale, rounds,
        [baselineViewer ? 'viewerBytes' : 'catalogBytes']: statSync(fixture.path).size,
        metrics: Object.fromEntries(Object.entries(fixture.metrics).map(([name, values]) => {
          values.sort((a, b) => a - b);
          const percentile = p => Number(values[Math.ceil(values.length * p) - 1].toFixed(3));
          return [name, { n: values.length, median: percentile(0.5), p90: percentile(0.9) }];
        })) }, null, 2));
    }
  } finally {
    await browser.close();
  }
})().catch(error => { console.error(error); process.exitCode = 1; });
