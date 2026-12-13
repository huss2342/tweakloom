import { test, expect, type Page } from '@playwright/test';
import { execFileSync } from 'node:child_process';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { fixtureTempDirectory } from '../fixture-temp.cjs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';

// A control row keeps star, name, key chip, Auto and its Run button or switch on one line
// at every width; a long name truncates (full name in its tooltip) instead of wrapping.
// Real Chromium, generated fictional catalog, preload stubs only.
const LONG_ACTION = 'Refill Supplies And Restore Every Consumable To Maximum Capacity';
const LONG_TOGGLE = 'Unlimited Stamina For Every Tamed Creature In The Current World';
let fixture: string;

test.beforeAll(async () => {
  fixture = await mkdtemp(path.join(fixtureTempDirectory(), 'tweakloom-row-layout-'));
  execFileSync('python', ['tests/render-controls-fixture.py', fixture]);
  const file = path.join(fixture, '.workbench/mirror-catalog/browser.html');
  const html = await readFile(file, 'utf8');
  await writeFile(file, html.replace(/(<script type="application\/json" id="catalog-data">)([\s\S]*?)(<\/script>)/,
    (_, before, json, after) => {
      const data = JSON.parse(json);
      data.mods['ark-survival-evolved'].push(
        [LONG_ACTION, 'fixture actions', 'button', '', 'Ctrl+Shift+F12', false,
          { id: 'ref:fixture-button', variantId: '1', defaultShortcuts: ['Ctrl+Shift+F12'] }],
        [LONG_TOGGLE, 'fixture actions', 'toggle', '', 'Ctrl+Alt+Num9', false,
          { id: 'ref:fixture-toggle', variantId: '1', defaultShortcuts: ['Ctrl+Alt+Num9'] }]);
      return before + JSON.stringify(data) + after;
    }));
});
test.afterAll(async () => { if (fixture) await rm(fixture, { recursive: true, force: true }); });

async function open(page: Page) {
  await page.addInitScript(() => {
    const w = window as any;
    const changes = new Set<any>();
    const prefs = { schema: 1, revision: 0, favorites: [] as string[], shortcuts: {}, variants: {},
      overlay: { shortcut: 'Control+Shift+O', opacity: 0.92, alwaysOnTop: true, favoritesOnly: false } };
    let native: any = { schema: 1, revision: 0, phase: 'idle', titleId: null, variantId: null, ready: false,
      controls: [], cleanup: { required: false, restoration: 'unverified' }, error: null };
    const emit = (patch: any) => {
      native = { ...native, ...patch, revision: native.revision + 1 };
      for (const callback of changes) callback(structuredClone(native));
      return structuredClone(native);
    };
    w.tweakloomControls = {
      preferences: async () => structuredClone(prefs),
      onChanged: () => () => {},
      update: async () => structuredClone(prefs),
      showOverlay: async () => ({ shortcutRegistered: true }),
      autoRepeatState: async () => ({ schema: 1, revision: 0, generation: 0, titleId: null, variantId: null, controls: [] }),
      onAutoRepeatChanged: () => () => {},
    };
    w.tweakloomTrainer = {
      state: async () => structuredClone(native),
      onChanged: (callback: any) => { changes.add(callback); return () => changes.delete(callback); },
      startGame: async () => ({ status: 'requested' }),
      start: async (args: any) => {
        const data = JSON.parse(document.getElementById('catalog-data')!.textContent!);
        const controls = data.mods[args.titleId].filter((row: any) => row[6].variantId === args.variantId)
          .map((row: any) => ({ id: row[6].id, name: row[0], type: row[2], value: null, requested: null,
            status: 'unknown', provenance: 'none', ...(['value', 'slider'].includes(row[2]) ? { min: 1, max: 10, step: 0.5 } : {}) }));
        return emit({ ...args, phase: 'ready', ready: true, controls, error: null });
      },
      setValue: async () => structuredClone(native),
      stop: async () => emit({ phase: 'closed', ready: false, controls: [] }),
    };
  });
  await page.goto(pathToFileURL(path.join(fixture, '.workbench/mirror-catalog/browser.html')).href
    + '#game%3Aark-survival-evolved');
  await page.getByRole('button', { name: 'Start trainer', exact: true }).click();
  await expect(page.getByRole('button', { name: 'Run ' + LONG_ACTION, exact: true })).toBeEnabled();
}

const rowOf = (page: Page, name: string) =>
  page.locator('.control-row').filter({ has: page.locator('.mod-name', { hasText: name }) });

for (const width of [1440, 900, 600]) {
  test(`one line per control row at ${width}px`, async ({ page }) => {
    await page.setViewportSize({ width, height: 1000 });
    await open(page);
    for (const [name, action] of [[LONG_ACTION, '.control-runtime-button'], [LONG_TOGGLE, '[role=checkbox]']] as const) {
      const row = rowOf(page, name);
      const parts = [row.locator('.control-favorite'), row.locator('.mod-name'), row.locator('.control-shortcut'),
        row.locator(action), ...(name === LONG_ACTION ? [row.getByRole('button', { name: /^Auto-repeat / })] : [])];
      const boxes = await Promise.all(parts.map(async (part) => (await part.boundingBox())!));
      const rowBox = (await row.boundingBox())!;
      const centers = boxes.map((box) => box.y + box.height / 2);
      expect(Math.max(...centers) - Math.min(...centers), `${name} parts share one line`).toBeLessThan(6);
      expect(rowBox.height, `${name} row stays one line tall`).toBeLessThanOrEqual(60);
      for (const box of boxes) expect(box.x + box.width).toBeLessThanOrEqual(rowBox.x + rowBox.width + 1);
      // Left to right: star, name, key chip, then the actions.
      expect(boxes[0].x).toBeLessThan(boxes[1].x);
      expect(boxes[1].x + boxes[1].width).toBeLessThanOrEqual(boxes[2].x + 1);
      expect(boxes[2].x + boxes[2].width).toBeLessThanOrEqual(boxes[3].x + 1);
      const label = row.locator('.mod-name');
      await expect(label).toHaveText(name);
      await expect(label).toHaveAttribute('title', name);
      if (width < 1440)
        expect(await label.evaluate((node) => node.scrollWidth > node.clientWidth), 'long names truncate').toBe(true);
    }
  });
}
