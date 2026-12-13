import { test, expect, type Page } from '@playwright/test';
import { execFileSync } from 'node:child_process';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { fixtureTempDirectory } from '../fixture-temp.cjs';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

// Steam library hero + logo on the game banner, with silent fallbacks, the per-game art accent,
// and the place-keeping reload a library update uses. Real Chromium, generated fictional catalog and images.
const PNG = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNkYAAAAAYAAjCB0C8AAAAASUVORK5CYII=', 'base64');
let fixture: string;
let pageUrl: string;

test.beforeAll(async () => {
  fixture = await mkdtemp(path.join(fixtureTempDirectory(), 'tweakloom-library-art-'));
  execFileSync('python', ['tests/render-library-fixture.py', fixture]);
  const file = path.join(fixture, '.workbench/mirror-catalog/browser.html');
  pageUrl = pathToFileURL(file).href;
  let base = '';
  const html = (await readFile(file, 'utf8')).replace(/(<script type="application\/json" id="catalog-data">)([\s\S]*?)(<\/script>)/,
    (_, before, json, after) => {
      const data = JSON.parse(json);
      base = data.base;
      data.library_art = { dir: 'covers', hero: 'library_hero.jpg', logo: 'logo.png',
        heroes: ['ark-survival-evolved', 'demo-game', 'not-a-title'], logos: ['ark-survival-evolved', 'demo-game'] };
      return before + JSON.stringify(data) + after;
    });
  await writeFile(file, html);
  const covers = fileURLToPath(new URL(base + 'covers/', pageUrl));
  await mkdir(path.join(covers, 'ark-survival-evolved'), { recursive: true });
  await mkdir(path.join(covers, 'demo-game'), { recursive: true });
  await writeFile(path.join(covers, 'ark-survival-evolved', 'library_hero.jpg'), PNG);
  await writeFile(path.join(covers, 'ark-survival-evolved', 'logo.png'), PNG);
  // demo-game: the hero file is gone and the logo is unreadable.
  await writeFile(path.join(covers, 'demo-game', 'logo.png'), Buffer.from('not an image'));
});
test.afterAll(async () => { if (fixture) await rm(fixture, { recursive: true, force: true }); });

test('a saved hero and logo replace the blurred banner and the visible title', async ({ page }) => {
  const errors: string[] = [];
  page.on('pageerror', (error) => errors.push(error.message));
  await page.goto(pageUrl + '#game%3Aark-survival-evolved');
  const hero = page.locator('.hero');
  await expect(hero).toHaveClass(/\bhas-hero\b/);
  await expect.poll(() => page.locator('.hero-photo').evaluate((img: HTMLImageElement) => img.complete && img.naturalWidth))
    .toBe(1);
  await expect(page.locator('.hero-logo')).toBeVisible();
  await expect(page.locator('.hero-logo')).toHaveAttribute('alt', '');
  // The heading keeps the name for assistive technology and stays the focus target.
  const heading = page.getByRole('heading', { level: 1, name: 'ARK: Survival Evolved' });
  await expect(heading).toHaveCount(1);
  expect((await heading.boundingBox())!.width).toBeLessThanOrEqual(1);
  expect(errors).toEqual([]);
});

test('missing or broken library art falls back to today’s banner and title', async ({ page }) => {
  await page.goto(pageUrl + '#game%3Ademo-game');
  await expect(page.locator('.hero')).not.toHaveClass(/\bhas-hero\b/);
  await expect(page.locator('.hero-logo')).toHaveCount(0);
  await expect(page.locator('.hero-side')).not.toHaveClass(/\bhas-logo\b/);
  const heading = page.getByRole('heading', { level: 1, name: 'Demo Game' });
  expect((await heading.boundingBox())!.width).toBeGreaterThan(40);
  // A title the catalog does not know never becomes a path.
  expect(await page.evaluate(() => [...document.images].some((img) => img.src.includes('not-a-title')))).toBe(false);
});

test('Match game art gives an open game page the accent from its art, and only there', async ({ page }) => {
  await page.addInitScript(() => {
    const w = window as any;
    w.__asked = [];
    const art = { dark: { warp: '#dd7955', hover: '#e69b80', ink: '#29120a' },
      light: { warp: '#ab4622', hover: '#89381b', ink: '#ffffff' } };
    w.tweakloomAppearance = {
      get: async () => ({ theme: 'tweakloom', accent: 'theme', matchArt: true }),
      set: async (value: unknown) => value,
      onChanged: () => () => {},
      artAccent: async (id: string) => {
        w.__asked.push(id);
        // A malformed answer is ignored like no answer.
        return id === 'demo-game' ? { dark: { warp: 'red', hover: '#000000', ink: '#000000' }, light: art.light } : art;
      },
    };
  });
  const warp = () => page.evaluate(() => getComputedStyle(document.documentElement).getPropertyValue('--tl-warp').trim());
  const attr = (name: string, value: string) => page.evaluate(([n, v]) => document.documentElement.setAttribute(n, v), [name, value]);
  await page.goto(pageUrl + '#game%3Aark-survival-evolved');
  await expect.poll(warp).toBe('#dd7955');
  await expect(page.locator('html')).toHaveAttribute('data-tl-game-accent', '');
  // The tint follows the art color, not the theme's fixed tint.
  expect(await page.evaluate(() => getComputedStyle(document.documentElement).getPropertyValue('--tl-warp-soft').trim()))
    .not.toBe('#19302a');
  await attr('data-tl-theme', 'light');
  await expect.poll(warp).toBe('#ab4622');
  await attr('data-tl-accent', 'violet');
  await expect.poll(warp).toBe('#6a45c4');
  await expect(page.locator('html')).not.toHaveAttribute('data-tl-game-accent', /.*/);
  await attr('data-tl-accent', 'theme');
  await expect.poll(warp).toBe('#ab4622');
  await attr('data-tl-art', 'off');
  await expect.poll(warp).toBe('#17735a');
  await attr('data-tl-art', 'on');
  await expect.poll(warp).toBe('#ab4622');
  await page.evaluate(() => { location.hash = '#games'; });
  await expect.poll(warp).toBe('#17735a');
  expect(await page.evaluate(() => document.documentElement.style.cssText)).toBe('');
  await page.evaluate(() => { location.hash = '#game%3Ademo-game'; });
  await expect.poll(() => page.evaluate(() => (window as any).__asked)).toEqual(['ark-survival-evolved', 'demo-game']);
  expect(await warp()).toBe('#17735a');
  // Each title is asked once per page; reopening uses the answer it already has.
  await page.evaluate(() => { location.hash = '#game%3Aark-survival-evolved'; });
  await expect.poll(warp).toBe('#ab4622');
  expect(await page.evaluate(() => (window as any).__asked)).toEqual(['ark-survival-evolved', 'demo-game']);
});

// The desktop library bridge without any art hooks: the app no longer fetches art itself.
async function openWithLibraryBridge(page: Page, hash: string) {
  await page.addInitScript(() => {
    const w = window as any;
    w.__reloads = Number(sessionStorage.getItem('fixture-reloads') || 0);
    w.tweakloomLibrary = {
      installedGames: async () => ({ complete: true, games: [], checked_utc: '2026-11-30T12:00:00Z' }),
      onInstalledGamesChanged: () => () => {},
      runningGame: async () => null,
      onRunningGameChanged: () => () => {},
    };
  });
  await page.goto(pageUrl + hash);
}

test('a stale, foreign or malformed stash is ignored and removed', async ({ page }) => {
  await openWithLibraryBridge(page, '#games');
  for (const stash of [
    { v: 1, hash: '#games', q: 'demo', filter: 'all', page: 1, section: 'games', returnList: null, scrollY: 0, at: Date.now() - 120000 },
    { v: 1, hash: '#maps', q: 'demo', filter: 'all', page: 1, section: 'games', returnList: null, scrollY: 0, at: Date.now() },
    { v: 1, hash: '#games', q: 'demo', filter: '<x>', page: 1, section: 'games', returnList: null, scrollY: 0, at: Date.now() },
    'not json {',
  ]) {
    await page.evaluate((value) => sessionStorage.setItem('tweakloom:library-place',
      typeof value === 'string' ? value : JSON.stringify(value)), stash);
    await page.reload();
    await expect(page.locator('#game-search')).toHaveValue('');
    expect(await page.evaluate(() => sessionStorage.getItem('tweakloom:library-place'))).toBeNull();
  }
});

// The same place-keeping reload a library update uses.
test('the shared place reload cannot be replaced, and a refused or failed reload keeps the page and no stash', async ({ page }) => {
  await openWithLibraryBridge(page, '#games');
  expect(await page.evaluate(() => {
    const own = Object.getOwnPropertyDescriptor(window, 'TweakloomPlace')!;
    return [own.writable, own.configurable, Object.isFrozen(own.value), typeof own.value.reloadInPlace];
  })).toEqual([false, false, true, 'function']);
  await page.evaluate(() => { (window as any).__marker = 'here'; });
  // The native side only answers when it did not reload: after a reload this page is gone.
  for (const answer of ['superseded', 'failed', 'ignored', 'throws', 'not-a-function']) {
    expect(await page.evaluate((answer) => {
      const place = (window as any).TweakloomPlace;
      if (answer === 'not-a-function') return place.reloadInPlace('reload');
      return place.reloadInPlace(async () => { if (answer === 'throws') throw new Error('refused'); return answer; });
    }, answer), answer).toBe(false);
    expect(await page.evaluate(() => sessionStorage.getItem('tweakloom:library-place')), answer).toBeNull();
  }
  expect(await page.evaluate(() => (window as any).__marker)).toBe('here');
});

test('the shared place reload waits while the user types, and a replaced field does not hold it up', async ({ page }) => {
  await openWithLibraryBridge(page, '#games');
  const search = page.locator('#game-search');
  await search.fill('demo');
  await expect(search).toBeFocused();
  await page.evaluate(() => {
    const w = window as any;
    w.__marker = 'before';
    w.TweakloomPlace.reloadInPlace(async () => {
      sessionStorage.setItem('fixture-reloads', String(w.__reloads + 1));
      location.reload();
      return 'done';
    });
  });
  await page.waitForTimeout(300);
  expect(await page.evaluate(() => (window as any).__marker), 'no reload while typing').toBe('before');
  // A redraw that removes the focused field ends the wait (Chromium blurs a removed field).
  await Promise.all([page.waitForEvent('load'),
    page.evaluate(() => { setTimeout(() => document.getElementById('game-search')!.remove(), 0); })]);
  await expect(page.locator('#game-search')).toHaveValue('demo');
  expect(await page.evaluate(() => [(window as any).__marker, (window as any).__reloads,
    sessionStorage.getItem('tweakloom:library-place')])).toEqual([undefined, 1, null]);
  await expect(page.locator('#game-count')).toContainText('1 game');

  // A plain reload finds no stash and starts fresh.
  await page.reload();
  await expect(page.locator('#game-search')).toHaveValue('');
});
