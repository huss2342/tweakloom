import { test, expect, type Locator, type Page } from '@playwright/test';
import { execFileSync } from 'node:child_process';
import { mkdir, mkdtemp, rename, rm, writeFile } from 'node:fs/promises';
import { fixtureTempDirectory } from '../fixture-temp.cjs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';

// The README's screenshots and demo video (docs/media). The real library page and overlay
// in headless Chromium, over a made-up library (tests/render-docs-media-fixture.py) and
// fake desktop bridges: no real game, trainer, art, user name or path is ever shown, and
// nothing runs. Skipped in normal runs; `python tools/capture_docs_media.py` sets
// TWEAKLOOM_DOCS_MEDIA to an empty folder for the raw captures, then optimizes them.
const OUT = process.env.TWEAKLOOM_DOCS_MEDIA ?? '';
test.skip(!OUT, 'Writes the docs media; run python tools/capture_docs_media.py');
test.use({ viewport: { width: 1280, height: 800 }, launchOptions: { args: ['--mute-audio', '--force-color-profile=srgb'] } });

const GAME = 'starfall-outpost';
let fixture = '';
let library = '';
test.beforeAll(async () => {
  fixture = await mkdtemp(path.join(fixtureTempDirectory(), 'tweakloom-docs-media-'));
  execFileSync('python', ['tests/render-docs-media-fixture.py', fixture], { cwd: process.cwd() });
  library = pathToFileURL(path.join(fixture, '.workbench/mirror-catalog/browser.html')).href;
  await mkdir(OUT, { recursive: true });
});
test.afterAll(async () => { if (fixture) await rm(fixture, { recursive: true, force: true }); });

// Fake desktop bridges, as the e2e specs use: preferences and layouts kept in this
// browser profile, one runtime for every trainer (nothing runs), and the trainers of one game.
function bridges(GAME: string) {
  const w = window as any;
  const read = (key: string, fallback: any) => {
    try { return JSON.parse(localStorage.getItem(key) || 'null') ?? fallback; } catch { return fallback; }
  };
  const keep = (key: string, value: any) => localStorage.setItem(key, JSON.stringify(value));
  const catalog = () => JSON.parse(document.getElementById('catalog-data')!.textContent!);
  const idOf = (name: string) => catalog().mods[GAME].find((row: any) => row[0] === name)[6].id;
  const modKey = (mod: string, n: number) => `mod:${GAME}_${mod}:${n.toString(16).padStart(24, '0')}`;
  // First visit: a few favorites and saved values, as someone who has used the game page.
  const seed = () => {
    if (localStorage.getItem('docs-seeded')) return;
    keep('docs-prefs', { schema: 1, revision: 1, favorites: [idOf('Unlimited health'), idOf('Resource multiplier'),
      idOf('Free crafting')], shortcuts: {}, variants: {}, edits: {}, modNames: {}, favoriteGames: [GAME, 'dusk-isle-rescue'],
      overlay: { shortcut: 'Control+Shift+O', opacity: 0.92, alwaysOnTop: true, favoritesOnly: false } });
    keep('docs-layouts', { schema: 1, revision: 1, games: { [GAME]: { presets: {
      [idOf('Resource multiplier')]: [{ label: 'Plenty', value: 5 }, { label: 'Max', value: 10 }],
      [idOf('Game speed')]: [{ label: 'Slow motion', value: 0.5 }, { label: 'Double', value: 2 }] } } } });
    localStorage.setItem('docs-seeded', '1');
  };
  const prefsListeners = new Set<(value: any) => void>();
  const layoutListeners = new Set<(value: any) => void>();
  w.tweakloomControls = {
    preferences: async () => { seed(); return read('docs-prefs', null); },
    update: async (command: any) => {
      seed();
      const prefs = read('docs-prefs', null);
      if (command.kind === 'favorite') prefs.favorites = command.value
        ? [...new Set([...prefs.favorites, command.id])] : prefs.favorites.filter((id: string) => id !== command.id);
      else if (command.kind === 'shortcut') {
        if (command.value === null) delete prefs.shortcuts[command.id]; else prefs.shortcuts[command.id] = command.value;
      } else if (command.kind === 'variant') prefs.variants[command.titleId] = command.value;
      else if (command.kind === 'favorite-game') prefs.favoriteGames = command.value
        ? [...new Set([...prefs.favoriteGames, command.titleId])]
        : prefs.favoriteGames.filter((id: string) => id !== command.titleId);
      else if (command.kind === 'overlay') Object.assign(prefs.overlay, command.value);
      else if (command.kind === 'control-edit' || command.kind === 'mod-name') {
        const target = command.kind === 'control-edit' ? prefs.edits : prefs.modNames;
        const key = command.id ?? command.titleId;
        if (command.value === null) delete target[key]; else target[key] = command.value;
      }
      prefs.revision++;
      keep('docs-prefs', prefs);
      prefsListeners.forEach(callback => callback(structuredClone(prefs)));
      return prefs;
    },
    showOverlay: async () => ({ visible: true, shortcutRegistered: true }),
    hideOverlay: async () => ({ visible: false, shortcutRegistered: true }),
    onChanged: (callback: any) => { prefsListeners.add(callback); return () => prefsListeners.delete(callback); },
    layouts: async () => { seed(); return read('docs-layouts', null); },
    updateLayout: async (command: any) => {
      seed();
      const layouts = read('docs-layouts', null);
      const game = layouts.games[command.titleId] ?? {};
      if (command.kind === 'presets') {
        game.presets = { ...game.presets };
        if (command.value === null) delete game.presets[command.id]; else game.presets[command.id] = command.value;
      } else if (command.kind === 'setup') {
        if (command.value === null) delete game.setup; else game.setup = command.value;
      } else if (command.kind === 'setup-view') game.setup = { ...game.setup, view: command.value };
      layouts.games[command.titleId] = game;
      layouts.revision++;
      keep('docs-layouts', layouts);
      layoutListeners.forEach(callback => callback(structuredClone(layouts)));
      return layouts;
    },
    onLayoutsChanged: (callback: any) => { layoutListeners.add(callback); return () => layoutListeners.delete(callback); },
  };

  // The app's saved theme, applied before the page paints as the desktop preload does.
  const look = read('docs-appearance', { theme: 'tweakloom', accent: 'theme', matchArt: true });
  const paint = (value: any) => {
    document.documentElement.setAttribute('data-tl-theme', value.theme);
    document.documentElement.setAttribute('data-tl-accent', value.accent);
    document.documentElement.setAttribute('data-tl-art', value.matchArt ? 'on' : 'off');
  };
  if (document.documentElement) paint(look);
  else {
    const early = new MutationObserver(() => {
      if (!document.documentElement) return;
      early.disconnect();
      paint(look);
    });
    early.observe(document, { childList: true });
  }
  w.tweakloomAppearance = {
    get: async () => read('docs-appearance', look),
    set: async (value: any) => { keep('docs-appearance', value); paint(value); return value; },
    onChanged: () => () => {},
  };

  // One runtime for every trainer of the open game. A test can make the next set refused.
  let snapshot: any = { schema: 1, revision: 1, generation: 0, phase: 'idle', step: null, titleId: null, variantId: null,
    ready: false, controls: [], error: null, cleanup: { required: false, restoration: 'unverified' }, mods: [] };
  const runtimeListeners = new Set<(value: any) => void>();
  w.docsSetFailures = [];
  const emit = (change: any) => {
    snapshot = { ...snapshot, ...change, revision: snapshot.revision + 1 };
    runtimeListeners.forEach(callback => callback(structuredClone(snapshot)));
    return structuredClone(snapshot);
  };
  const limits: Record<string, any> = { 'Resource multiplier': { min: 1, max: 10, step: 1 },
    'Game speed': { min: 0.25, max: 4, step: 0.25 } };
  const startValue: Record<string, number> = { 'Resource multiplier': 1, 'Game speed': 1 };
  const added: Record<string, any[]> = {
    'crew-boost': [{ id: modKey('crew-boost', 1), name: 'God mode', type: 'toggle' },
      { id: modKey('crew-boost', 2), name: 'Run speed', type: 'number', min: 1, max: 3, step: 0.5 }],
    'field-kit': [{ id: modKey('field-kit', 1), name: 'Infinite ammo', type: 'toggle' },
      { id: modKey('field-kit', 2), name: 'Money', type: 'number', min: 0, max: 99999, step: 1 }],
  };
  w.tweakloomTrainer = {
    state: async () => structuredClone(snapshot),
    onChanged: (callback: any) => { runtimeListeners.add(callback); return () => runtimeListeners.delete(callback); },
    start: async (args: any) => {
      const modId = args.modId || 'store-trainer';
      const controls = args.modId
        ? added[args.modId].map(control => ({ ...control, value: control.type === 'toggle' ? 0 : control.min,
          requested: null, status: 'accepted', provenance: 'engine-reported', held: false, modId }))
        : catalog().mods[args.titleId].filter((row: any) => row[6].variantId === args.variantId)
          .map((row: any) => ({ id: row[6].id, name: row[0], type: row[2],
          value: row[2] === 'button' ? null : startValue[row[0]] ?? 0, requested: null, status: 'accepted',
          provenance: 'engine-reported', modId, ...(limits[row[0]] ?? {}) }));
      return emit({ titleId: args.titleId, variantId: args.variantId, phase: 'ready', ready: true,
        controls: [...snapshot.controls.filter((control: any) => control.modId !== modId), ...controls],
        mods: [...snapshot.mods.filter((mod: any) => mod.modId !== modId), { modId, engine: args.engine || 'trainerlib',
          generation: 1, phase: 'ready', step: null, ready: true, error: null, cleanup: snapshot.cleanup }] });
    },
    setValue: async (args: any) => {
      const failure = w.docsSetFailures.shift();
      if (failure) {
        const error: any = new Error(failure);
        error.code = /\[TweakloomNative:([A-Z_]+)\]/.exec(failure)![1];
        throw error;
      }
      return emit({ controls: snapshot.controls.map((control: any) => control.id === args.controlId
        ? { ...control, status: 'accepted', value: args.value, requested: null,
          ...(args.hold === undefined ? {} : { held: args.hold }) } : control) });
    },
    stop: async (args?: any) => {
      if (!args) return emit({ phase: 'closed', ready: false, controls: [], mods: [] });
      const mods = snapshot.mods.filter((mod: any) => mod.modId !== args.modId);
      return emit({ mods, controls: snapshot.controls.filter((control: any) => control.modId !== args.modId),
        ...(mods.length ? {} : { phase: 'closed', ready: false }) });
    },
  };

  // The game's added trainers (Trainers/<game>/<trainer>/): a Cheat Engine table, a Lua trainer and a program.
  const card = (id: string, name: string, format: string, extra: any = {}) => ({ id, name, format, origin: 'third-party',
    status: 'ok', fileCount: 1, bytes: 2400, warnings: [], acknowledged: true, hosting: null,
    controls: (added[id] ?? []).map(control => ({ id: control.id, name: control.name, kind: control.type })), ...extra });
  const mods = [card('crew-boost', 'Crew Boost', 'tweakloom-lua', { fileCount: 2 }),
    card('field-kit', 'Field Kit', 'cheat-engine-table', { warnings: ['CT_SCRIPTS'] }),
    card('photo-helper', 'Photo Helper', 'launch-only', { warnings: ['LAUNCH_ONLY'], acknowledged: false })];
  w.docsModStatus = {};
  w.docsPick = { ok: true, token: '00000000-0000-4000-8000-000000000001', preview: { format: 'tweakloom-lua',
    name: 'Rover Tweaks', origin: 'third-party', fileCount: 2, bytes: 3180, sha256: 'a'.repeat(64), warnings: [],
    hosting: null, controls: [{ name: 'Rover boost', kind: 'toggle' }, { name: 'Battery charge', kind: 'number' },
      { name: 'Headlights', kind: 'toggle' }] } };
  w.tweakloomMods = {
    list: async (titleId: string) => titleId !== GAME ? { ok: true, mods: [], found: [] }
      : { ok: true, mods: mods.map(mod => ({ ...structuredClone(mod), ...(w.docsModStatus[mod.id] || {}) })), found: [] },
    watch: async () => ({ ok: true, watched: 1 }),
    unwatch: async () => ({ ok: true }),
    onChanged: (callback: any) => { w.docsModsChanged = callback; return () => {}; },
    pick: async () => w.docsPick,
    detectDropped: async () => w.docsPick,
    add: async () => ({ ok: false, code: 'CANCELLED' }),
    review: async (titleId: string, id: string) => {
      const mod = mods.find(item => item.id === id)!;
      return { ok: true, review: { id, name: mod.name, format: mod.format, sha256: 'b'.repeat(64), changed: false,
        acknowledged: mod.acknowledged, warnings: [], hosting: null } };
    },
    acknowledge: async (titleId: string, id: string) => {
      const mod = mods.find(item => item.id === id)!;
      mod.acknowledged = true;
      return { ok: true, mod: structuredClone(mod) };
    },
    overlaps: async () => ({ ok: true, overlaps: [], unchecked: [] }),
    launch: async () => ({ ok: true, method: 'direct' }),
    chooseCheatEngine: async () => ({ ok: true }),
    openFolder: async () => ({ ok: true }),
    openModFile: async () => ({ ok: true }),
    exportMod: async (titleId: string, id: string) => ({ ok: true, name: mods.find(item => item.id === id)!.name }),
    rename: async () => ({ ok: false, code: 'CANCELLED' }),
    remove: async () => ({ ok: false, code: 'CANCELLED' }),
    copy: async () => ({ ok: false, code: 'CANCELLED' }),
    setup: async () => ({ ok: false, code: 'CANCELLED' }),
  };
}

// A visible pointer for the video (headless video has none): a ring that follows the mouse
// and pulses on a click. It sits in the top layer, so it stays above an open dialog.
function pointer() {
  addEventListener('DOMContentLoaded', () => {
    const ring = document.createElement('div');
    ring.setAttribute('popover', 'manual');
    ring.setAttribute('aria-hidden', 'true');
    ring.style.cssText = 'position:fixed;inset:auto;left:0;top:0;margin:0;padding:0;width:22px;height:22px;'
      + 'border-radius:50%;border:2px solid rgba(255,255,255,.95);background:rgba(20,24,28,.35);'
      + 'box-shadow:0 0 0 1px rgba(0,0,0,.5),0 2px 8px rgba(0,0,0,.45);pointer-events:none;overflow:visible;'
      + 'transform:translate(-50%,-50%);transition:width .12s,height .12s,background .12s;z-index:2147483647';
    document.body.append(ring);
    const raise = () => { try { ring.hidePopover(); ring.showPopover(); } catch { /* not supported */ } };
    raise();
    addEventListener('mousemove', event => {
      ring.style.left = event.clientX + 'px';
      ring.style.top = event.clientY + 'px';
      if (document.querySelector('dialog[open]')) raise();
    }, true);
    addEventListener('mousedown', () => { ring.style.width = ring.style.height = '16px'; ring.style.background = 'rgba(120,230,190,.6)'; }, true);
    addEventListener('mouseup', () => { ring.style.width = ring.style.height = '22px'; ring.style.background = 'rgba(20,24,28,.35)'; }, true);
  });
}

async function open(page: Page, hash: string) {
  await page.addInitScript(bridges, GAME);
  await page.goto(library + hash);
}

async function openGame(page: Page) {
  await open(page, '#game:' + GAME);
  await expect(page.locator('#page-title')).toHaveText('Starfall Outpost');
  await expect(page.getByRole('region', { name: 'Trainers', exact: true }).locator('.mod-pack')).toHaveCount(4);
}

const mods = (page: Page) => page.getByRole('region', { name: 'Trainers', exact: true });
const modCard = (page: Page, name: string) => mods(page).locator('.mod-pack')
  .filter({ has: page.locator('.mod-pack-name', { hasText: new RegExp('^' + name + '$') }) });
const row = (page: Page, name: string) => page.locator('.control-row').filter({ has: page.getByText(name, { exact: true }) });

// Every image is checked by a person before it is kept; settle fonts and images first.
async function settle(page: Page) {
  await page.evaluate(async () => {
    await document.fonts.ready;
    await Promise.all([...document.images].filter(image => !image.complete)
      .map(image => new Promise(resolve => { image.onload = image.onerror = resolve; })));
  });
  await page.mouse.move(1279, 799);
  await page.waitForTimeout(250);
}

// The whole window, or one part of it with a margin of the page around it.
async function shot(page: Page, name: string, part?: Locator, margin = 20) {
  await settle(page);
  const file = path.join(OUT, name + '.png');
  if (!part) return page.screenshot({ path: file });
  await part.scrollIntoViewIfNeeded();
  const box = (await part.boundingBox())!;
  const size = page.viewportSize()!;
  if (box.height + margin * 2 > size.height) return part.screenshot({ path: file });
  const x = Math.max(0, box.x - margin), y = Math.max(0, box.y - margin);
  await page.screenshot({ path: file, clip: { x, y, width: Math.min(size.width - x, box.width + margin * 2),
    height: Math.min(size.height - y, box.height + margin * 2) } });
}

test('screenshots: library, search and a game page', async ({ page }) => {
  await open(page, '#my-games');
  await expect(page.locator('#game-list .tile-cell')).toHaveCount(12);
  await shot(page, 'library');

  await page.getByLabel('Find a game').fill('dir');
  await expect(page.locator('#game-list .tile-alias')).toHaveText('Matched alt name: DIR');
  await shot(page, 'search-alt-name');

  await page.getByLabel('Find a game').fill('');
  await page.locator('#game-list .tile-cell').filter({ hasText: 'Starfall Outpost' }).getByRole('link').click();
  await expect(page.locator('#page-title')).toHaveText('Starfall Outpost');
  await expect(mods(page).locator('.mod-pack')).toHaveCount(4);
  await shot(page, 'game-page');
  await shot(page, 'mods', mods(page));
});

test('screenshots: controls with keys, favorites and saved values, then Arrange', async ({ page }) => {
  await openGame(page);
  await page.getByRole('button', { name: 'Start trainer' }).click();
  await expect(page.locator('.trainer-phase')).toHaveText('Trainer connected');
  await modCard(page, 'Crew Boost').getByRole('button', { name: 'Start Crew Boost' }).click();
  await expect(modCard(page, 'Crew Boost').locator('.mod-pack-live')).toHaveText('Running');
  await row(page, 'Unlimited health').getByRole('checkbox', { name: 'Enable Unlimited health' }).click();
  await row(page, 'Free crafting').getByRole('checkbox', { name: 'Enable Free crafting' }).click();
  await row(page, 'Resource multiplier').getByRole('button', { name: 'Apply Plenty (5) to Resource multiplier' }).click();
  await expect(row(page, 'Unlimited health').getByRole('checkbox', { name: 'Enable Unlimited health' })).toHaveText('On');
  await shot(page, 'controls', page.locator('.mod-panel').first(), 12);

  await page.getByRole('button', { name: 'Arrange', exact: true }).click();
  await expect(page.getByRole('button', { name: 'Done', exact: true })).toBeFocused();
  const handle = page.getByRole('button', { name: 'Move Unlimited oxygen' });
  await handle.focus();
  await handle.press('ArrowUp');
  await expect(page.locator('.arrange-status')).toHaveText('Moved Unlimited oxygen.');
  await page.locator('.arrange-tools').evaluate(node => scrollTo(0, node.getBoundingClientRect().top + scrollY - 24));
  await shot(page, 'arrange');
});

test('screenshots: add a trainer, run both anyway, Lua problems', async ({ page }) => {
  await openGame(page);
  await mods(page).getByRole('button', { name: '+ Add trainer', exact: true }).click();
  const dialog = page.getByRole('dialog', { name: 'Add a trainer' });
  await dialog.getByRole('button', { name: 'Choose file…' }).click();
  await expect(dialog.locator('.add-mod-preview')).toContainText('third-party · unreviewed');
  await dialog.getByLabel('Name', { exact: true }).press('End');
  await shot(page, 'add-mod', dialog);
  await page.keyboard.press('Escape');
  await expect(dialog).toHaveCount(0);

  await page.getByRole('button', { name: 'Start trainer' }).click();
  await modCard(page, 'Crew Boost').getByRole('button', { name: 'Start Crew Boost' }).click();
  await expect(modCard(page, 'Crew Boost').locator('.mod-pack-live')).toHaveText('Running');
  const health = await row(page, 'Unlimited health').getAttribute('data-control-id');
  await page.evaluate(holder => (window as any).docsSetFailures.push(
    '[TweakloomNative:IN_USE] Another running mod changes this too. [holder:store-trainer ' + holder + ']'), health);
  const god = page.locator('.control-row.is-added').filter({ has: page.getByText('God mode', { exact: true }) });
  await god.getByRole('checkbox', { name: 'Enable God mode' }).click();
  const choice = god.getByRole('group', { name: 'Another trainer changes God mode' });
  await expect(choice.getByRole('button', { name: 'Run both anyway' })).toBeVisible();
  await shot(page, 'run-both', god, 16);
  await choice.getByRole('button', { name: 'Cancel' }).click();

  await modCard(page, 'Crew Boost').getByRole('button', { name: 'Stop Crew Boost' }).click();
  await page.evaluate(game => {
    (window as any).docsModStatus = { 'crew-boost': { status: 'problems', problems: [
      { line: 7, code: 'control_duplicate', message: 'mod.toggle("god-mode"): already declared' },
      { line: 12, code: 'syntax', message: "'=' expected near 'speed'" }] } };
    (window as any).docsModsChanged({ titleId: game, modId: 'crew-boost' });
  }, GAME);
  const card = modCard(page, 'Crew Boost');
  await expect(card.locator('.mod-problems li')).toHaveCount(2);
  await shot(page, 'lua-problems', mods(page), 16);
});

test('screenshots: appearance and the light theme', async ({ page }) => {
  await openGame(page);
  await page.getByRole('button', { name: /Appearance/ }).click();
  const dialog = page.getByRole('dialog', { name: 'Appearance' });
  await expect(dialog).toBeVisible();
  await shot(page, 'appearance', dialog);
  await dialog.getByRole('radio', { name: /Light/ }).check();
  await page.keyboard.press('Escape');
  await expect(dialog).toBeHidden();
  await expect(page.locator('html')).toHaveAttribute('data-tl-theme', 'light');
  await page.locator('a[href="#my-games"]').first().click();
  await expect(page.locator('#game-list .tile-cell')).toHaveCount(12);
  await shot(page, 'light-theme');
});

test('screenshots: the floating overlay', async ({ page }) => {
  await page.setViewportSize({ width: 380, height: 320 });
  await page.addInitScript(() => {
    (window as any).tweakloomOverlay = { close() {}, onData(callback: any) { (window as any).emitOverlay = callback; },
      async setAutoRepeat(request: any) { return { seconds: request.seconds }; },
      async setValue() { return new Promise(() => {}); } };
  });
  await page.goto(pathToFileURL(path.resolve('shell/overlay.html')).href);
  await page.evaluate(() => (window as any).emitOverlay({ title: 'Starfall Outpost', trainerStatus: 'Trainer connected',
    controls: [
      { id: 'ref:1:health', name: 'Unlimited health', type: 'toggle', shortcut: 'F1', value: 1, canSet: true, status: 'accepted' },
      { id: 'ref:1:oxygen', name: 'Unlimited oxygen', type: 'toggle', shortcut: 'F2', value: 0, canSet: true, status: 'accepted' },
      { id: 'ref:1:credits', name: 'Add 1,000 credits', type: 'button', shortcut: 'F5', value: null, canSet: true,
        status: 'accepted', autoRepeat: { seconds: 5, state: 'running', lastOutcome: 'accepted' } },
      { id: 'ref:1:resources', name: 'Resource multiplier', type: 'value', shortcut: 'Ctrl+F4', value: 5, canSet: false,
        status: 'accepted' },
      { id: 'ref:1:crafting', name: 'Free crafting', type: 'toggle', shortcut: 'F6', value: 0, canSet: true, status: 'accepted' },
    ] }));
  await expect(page.locator('#overlay-title')).toHaveText('Starfall Outpost');
  await shot(page, 'overlay');
});

// About 25 seconds: find a game by its short name, run its trainer and an added trainer,
// answer "Run both anyway", arrange, then switch to the light theme. demo.json says where
// the tour starts in the video (after the first page load), for the GIF.
test('demo video', async ({ browser }) => {
  test.setTimeout(180_000);
  const raw = path.join(OUT, 'video');
  const context = await browser.newContext({ viewport: { width: 1280, height: 800 },
    recordVideo: { dir: raw, size: { width: 1280, height: 800 } } });
  await context.addInitScript(bridges, GAME);
  await context.addInitScript(pointer);
  const page = await context.newPage();
  const began = Date.now();
  const pause = (ms: number) => page.waitForTimeout(ms);
  const glide = async (target: Locator) => {
    await target.scrollIntoViewIfNeeded();
    const box = (await target.boundingBox())!;
    await page.mouse.move(box.x + box.width / 2, box.y + box.height / 2, { steps: 12 });
    await pause(120);
  };
  const press = async (target: Locator) => { await glide(target); await target.click(); };
  const scrollTo = async (target: Locator, offset: number) => {
    const top = await target.evaluate((node, offset) => node.getBoundingClientRect().top + scrollY - offset, offset);
    const from = await page.evaluate(() => scrollY);
    for (let step = 1; step <= 12; step++)
      await page.evaluate(y => scrollTo(0, y), from + (top - from) * (1 - (1 - step / 12) ** 3));
  };

  await page.goto(library + '#my-games');
  await expect(page.locator('#game-list .tile-cell')).toHaveCount(12);
  await settle(page);
  await page.mouse.move(700, 430);
  const start = (Date.now() - began) / 1000;
  await pause(1200);
  const search = page.getByLabel('Find a game');
  await press(search);
  await search.pressSequentially('dir', { delay: 200 });
  await expect(page.locator('#game-list .tile-alias')).toHaveText('Matched alt name: DIR');
  await pause(1500);
  await search.fill('');
  await pause(300);
  await press(page.locator('#game-list .tile-cell').filter({ hasText: 'Starfall Outpost' }).getByRole('link'));
  await expect(mods(page).locator('.mod-pack')).toHaveCount(4);
  await pause(1200);

  await scrollTo(mods(page), 90);
  await pause(900);
  await press(page.getByRole('button', { name: 'Start trainer' }));
  await expect(page.locator('.trainer-phase')).toHaveText('Trainer connected');
  await press(modCard(page, 'Crew Boost').getByRole('button', { name: 'Start Crew Boost' }));
  await expect(modCard(page, 'Crew Boost').locator('.mod-pack-live')).toHaveText('Running');
  await pause(500);
  await scrollTo(page.locator('.mod-panel').first(), 70);
  await press(row(page, 'Unlimited health').getByRole('checkbox', { name: 'Enable Unlimited health' }));
  await pause(300);
  await press(row(page, 'Resource multiplier').getByRole('button', { name: 'Apply Plenty (5) to Resource multiplier' }));
  await pause(700);

  const health = await row(page, 'Unlimited health').getAttribute('data-control-id');
  await page.evaluate(holder => (window as any).docsSetFailures.push(
    '[TweakloomNative:IN_USE] Another running mod changes this too. [holder:store-trainer ' + holder + ']'), health);
  const god = page.locator('.control-row.is-added').filter({ has: page.getByText('God mode', { exact: true }) });
  await scrollTo(god, 300);
  await press(god.getByRole('checkbox', { name: 'Enable God mode' }));
  const choice = god.getByRole('group', { name: 'Another trainer changes God mode' });
  await expect(choice).toBeVisible();
  await pause(1600);
  await press(choice.getByRole('button', { name: 'Run both anyway' }));
  await pause(800);

  await scrollTo(page.locator('.mod-panel').first(), 150);
  await press(page.getByRole('button', { name: 'Arrange', exact: true }));
  await pause(600);
  const handle = page.getByRole('button', { name: 'Move Unlimited oxygen' });
  await glide(handle);
  await handle.focus();
  await handle.press('ArrowUp');
  await pause(400);
  await handle.press('ArrowUp');
  await pause(900);
  await press(page.getByRole('button', { name: 'Done', exact: true }));
  await pause(600);

  await page.evaluate(() => scrollTo(0, 0));
  await press(page.getByRole('button', { name: /Appearance/ }));
  const dialog = page.getByRole('dialog', { name: 'Appearance' });
  await pause(700);
  await press(dialog.getByRole('radio', { name: /Light/ }));
  await pause(1000);
  await page.keyboard.press('Escape');
  await page.mouse.move(1200, 140, { steps: 10 });
  await pause(1500);
  const end = (Date.now() - began) / 1000;

  const video = page.video()!;
  await context.close();
  await rename(await video.path(), path.join(OUT, 'demo.webm'));
  await rm(raw, { recursive: true, force: true });
  await writeFile(path.join(OUT, 'demo.json'), JSON.stringify({ start, end }));
});
