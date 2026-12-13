import { test, expect, type Page } from '@playwright/test';
import { execFileSync } from 'node:child_process';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { fixtureTempDirectory } from '../fixture-temp.cjs';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

// Library search: titles, short names worked out from titles, the built-in list and the
// user's own alt names, best match first; and search results that show their art with their
// names, reusing tiles already built. Real Chromium, generated fictional catalog and images.
const PNG = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNkYAAAAAYAAjCB0C8AAAAASUVORK5CYII=', 'base64');
const TITLES: Array<[string, string]> = [
  ['lsr', 'Lsr'],
  ['lunar-signal-rescue', 'Lunar Signal Rescue'],
  ['lsrv-tools', 'Lsrv Tools'],
  ['hidden-lsr-base', 'Hidden Lsr Base'],
  ['iron-harbor-tactics-v', 'Iron Harbor Tactics V'],
  ['cafe-under-worlds-edge', 'Café: Ünder-World’s Edge'],
  ['copper-engine-ii', 'Copper Engine II'],
  ['dusk-isle-rescue', 'Dusk Isle Rescue'],
  ...Array.from({ length: 30 }, (_, i): [string, string] => [`reuse-test-${i + 10}`, `Reuse Test ${i + 10}`]),
];
let fixture: string;
let pageUrl: string;

test.beforeAll(async () => {
  fixture = await mkdtemp(path.join(fixtureTempDirectory(), 'tweakloom-library-search-'));
  execFileSync('python', ['tests/render-library-fixture.py', fixture]);
  const file = path.join(fixture, '.workbench/mirror-catalog/browser.html');
  pageUrl = pathToFileURL(file).href;
  let base = '';
  const html = (await readFile(file, 'utf8')).replace(/(<script type="application\/json" id="catalog-data">)([\s\S]*?)(<\/script>)/,
    (_, before, json, after) => {
      const data = JSON.parse(json);
      base = data.base;
      const template = data.titles[0];
      for (const [id, name] of TITLES) {
        const row = template.slice();
        row[0] = id; row[1] = name; row[2] = 'covers/' + id + '/header.jpg'; row[8] = null;
        data.titles.push(row);
      }
      return before + JSON.stringify(data) + after;
    });
  await writeFile(file, html);
  const covers = fileURLToPath(new URL(base + 'covers/', pageUrl));
  for (const [id] of TITLES) {
    await mkdir(path.join(covers, id), { recursive: true });
    await writeFile(path.join(covers, id, 'header.jpg'), PNG);
  }
});
test.afterAll(async () => { if (fixture) await rm(fixture, { recursive: true, force: true }); });

const names = (page: Page) => page.locator('#game-list .tile-name').allTextContents();
async function search(page: Page, text: string) {
  await page.getByLabel('Find a game').fill(text);
  await expect(page.locator('#game-count')).not.toHaveText('');
}

test('best match first: exact title, exact short name, title start, short-name start, anywhere', async ({ page }) => {
  await page.goto(pageUrl + '#games');
  await search(page, 'lsr');
  await expect.poll(() => names(page)).toEqual(['Lsr', 'Lunar Signal Rescue', 'Lsrv Tools', 'Hidden Lsr Base']);
  // Only the tile found by a short name says so, quietly, inside its link.
  const tiles = page.locator('#game-list .tile-cell');
  await expect(tiles.nth(1).locator('.tile-alias')).toHaveText('Matched alt name: LSR');
  await expect(page.locator('#game-list .tile-alias')).toHaveCount(1);
  await expect(tiles.nth(1).getByRole('link')).toHaveAccessibleName(/Lunar Signal Rescue.*Matched alt name: LSR/);
});

test('short names come from initials, numbers either way, without "The", punctuation or accents', async ({ page }) => {
  await page.goto(pageUrl + '#games');
  for (const [query, label] of [['iht', 'IHT'], ['ihtv', 'IHTV'], ['iht5', 'IHT5'], ['IHT 5', 'IHT5'], ['iht v', 'IHT5']]) {
    await search(page, query);
    await expect.poll(() => names(page), query).toEqual(['Iron Harbor Tactics V']);
    await expect(page.locator('#game-list .tile-alias'), query).toHaveText('Matched alt name: ' + label);
  }
  for (const [query, title] of [['iron harbor tactics 5', 'Iron Harbor Tactics V'], ['copper engine 2', 'Copper Engine II'],
    ['cafe under worlds', 'Café: Ünder-World’s Edge'], ['CAFE: UNDER', 'Café: Ünder-World’s Edge'],
    // A last word still being typed is not read as a numeral.
    ['dusk i', 'Dusk Isle Rescue']]) {
    await search(page, query);
    await expect.poll(() => names(page), query).toEqual([title]);
    await expect(page.locator('#game-list .tile-alias'), query).toHaveCount(0);
  }
});

test('the built-in list reaches the page: a well-known short name finds its game', async ({ page }) => {
  await page.goto(pageUrl + '#games');
  await search(page, 'ase');
  await expect.poll(async () => (await names(page))[0]).toBe('ARK: Survival Evolved');
  await expect(page.locator('#game-list .tile-cell').first().locator('.tile-alias')).toHaveText('Matched alt name: ASE');
  // Maps search finds a game's maps by its short name too.
  await page.goto(pageUrl + '#maps');
  await page.getByLabel('Find a map').fill('mofg');
  await expect(page.locator('#map-groups .group-title')).toHaveText(['Map Only Fixture Game']);
});

test('search results show their art with their names and reuse tiles already built', async ({ page }) => {
  await page.addInitScript(() => {
    const w = window as any;
    w.__shown = [];
    new MutationObserver((records) => {
      for (const record of records) {
        if ((record.target as Element).id !== 'game-list') continue;
        for (const node of record.addedNodes) {
          if (!(node instanceof HTMLElement) || !node.matches('.tile-cell')) continue;
          const box = node.getBoundingClientRect();
          if (box.top >= innerHeight) continue;
          // On screen as it appears: its art must already be loaded and decoded with the frame.
          for (const img of node.querySelectorAll('img')) w.__shown.push([img.complete && img.naturalWidth > 0, img.decoding]);
        }
      }
    }).observe(document, { childList: true, subtree: true });
  });
  await page.goto(pageUrl + '#games');
  await expect(page.locator('#game-list .tile-cell').first()).toBeVisible();
  // The first view is not a search: it shows at once and its art loads as usual.
  await page.evaluate(() => { (window as any).__shown = []; });
  await search(page, 'reuse');
  await expect.poll(async () => (await names(page)).length).toBe(30);
  await page.evaluate(() => document.querySelectorAll('#game-list .tile-cell').forEach((cell, i) => { (cell as any).__mark = i; }));
  await search(page, 'reuse test 1');
  // Titles that start with the search first; then ones with every word somewhere (21, 31).
  await expect.poll(() => names(page))
    .toEqual([...Array.from({ length: 10 }, (_, i) => `Reuse Test ${i + 10}`), 'Reuse Test 21', 'Reuse Test 31']);
  // Tiles seen before are the same elements, art and all; nothing reloads.
  expect(await page.evaluate(() => [...document.querySelectorAll('#game-list .tile-cell')].map((cell) => (cell as any).__mark)))
    .toEqual([...Array.from({ length: 10 }, (_, i) => i), 11, 21]);
  await search(page, 'lunar');
  await search(page, 'reuse');
  await expect.poll(async () => (await names(page)).length).toBe(30);
  const shown = await page.evaluate(() => (window as any).__shown as Array<[boolean, string]>);
  expect(shown.length).toBeGreaterThan(0);
  expect(shown.filter(([ready]) => !ready), 'art missing when its tile appeared').toEqual([]);
  expect(new Set(shown.map(([, decoding]) => decoding))).toEqual(new Set(['sync']));
});

async function withAliasBridge(page: Page, saved: Record<string, string[]>, failSaves = false) {
  await page.addInitScript(([initial, fail]) => {
    const w = window as any;
    w.__saved = initial;
    w.__calls = [];
    w.tweakloomAliases = {
      all: async () => w.__saved,
      set: async (id: string, names: string[]) => {
        w.__calls.push([id, names]);
        if (fail) throw new Error('fixture refuses');
        const next = { ...w.__saved };
        if (names.length) next[id] = names; else delete next[id];
        w.__saved = next;
        return next;
      },
    };
  }, [saved, failSaves] as const);
}

test('Also known as: add and remove your own alt names, and search finds the game by them', async ({ page }) => {
  await withAliasBridge(page, {});
  await page.goto(pageUrl + '#game%3Alunar-signal-rescue');
  await page.getByRole('tab', { name: 'Details' }).click();
  const section = page.getByRole('region', { name: 'Also known as' });
  await expect(section.locator('.alias-known')).toHaveText('Search also finds this game by LSR.');
  const field = section.getByLabel('Add an alt name');
  const status = section.getByRole('status');
  for (const [value, problem] of [['!!!', 'Type a name with a letter or digit.'],
    ['Lunar Signal Rescue', 'That is already this game’s name.']]) {
    await field.fill(value);
    await section.getByRole('button', { name: 'Add' }).click();
    await expect(status).toHaveText(problem);
  }
  await field.fill('  Moon   Rescue ');
  await field.press('Enter');
  await expect(status).toHaveText('Added “Moon Rescue”.');
  const list = section.getByRole('list', { name: 'Your alt names for Lunar Signal Rescue' });
  await expect(list.getByRole('listitem')).toHaveCount(1);
  await expect(list.locator('.alias-name')).toHaveText(['Moon Rescue']);
  await expect(list.getByRole('button', { name: 'Remove alt name Moon Rescue' })).toBeVisible();
  await expect(field).toHaveValue('');
  await expect(field).toBeFocused();
  await field.fill('moon-rescue');
  await field.press('Enter');
  await expect(status).toHaveText('You already added that name.');
  expect(await page.evaluate(() => (window as any).__calls)).toEqual([['lunar-signal-rescue', ['Moon Rescue']]]);

  await page.evaluate(() => { location.hash = '#games'; });
  await search(page, 'moon resc');
  await expect.poll(() => names(page)).toEqual(['Lunar Signal Rescue']);
  await expect(page.locator('#game-list .tile-alias')).toHaveText('Matched alt name: Moon Rescue');

  await page.evaluate(() => { location.hash = '#game%3Alunar-signal-rescue'; });
  await page.getByRole('tab', { name: 'Details' }).click();
  await section.getByRole('button', { name: 'Remove alt name Moon Rescue' }).click();
  await expect(status).toHaveText('Removed “Moon Rescue”.');
  await expect(section.getByRole('listitem')).toHaveCount(0);
  await expect(field).toBeFocused();
  expect(await page.evaluate(() => (window as any).__calls.at(-1))).toEqual(['lunar-signal-rescue', []]);
  await page.evaluate(() => { location.hash = '#games'; });
  await search(page, 'moon resc');
  await expect(page.locator('#no-matches')).toBeVisible();
});

test('saved alt names work from the start; a failed save says so; without the app there is no editor', async ({ page }) => {
  await withAliasBridge(page, { 'copper-engine-ii': ['Brass Motor'] }, true);
  await page.goto(pageUrl + '#games');
  await search(page, 'brass motor');
  await expect.poll(() => names(page)).toEqual(['Copper Engine II']);
  await page.evaluate(() => { location.hash = '#game%3Acopper-engine-ii'; });
  await page.getByRole('tab', { name: 'Details' }).click();
  const section = page.getByRole('region', { name: 'Also known as' });
  await section.getByLabel('Add an alt name').fill('Cog');
  await section.getByRole('button', { name: 'Add' }).click();
  await expect(section.getByRole('status')).toHaveText('Alt name could not be saved. Try again.');
  await expect(section.locator('.alias-name')).toHaveText(['Brass Motor']);

  const plain = await page.context().newPage();
  await plain.goto(pageUrl + '#game%3Acopper-engine-ii');
  await plain.getByRole('tab', { name: 'Details' }).click();
  const readOnly = plain.getByRole('region', { name: 'Also known as' });
  await expect(readOnly.locator('.alias-known')).toHaveText('Search also finds this game by CE2, CEII, CE.');
  await expect(readOnly.getByLabel('Add an alt name')).toHaveCount(0);
});
