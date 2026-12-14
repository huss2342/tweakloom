import { test as base, expect } from '@playwright/test';
import { execFileSync } from 'node:child_process';
import { mkdtemp, rm } from 'node:fs/promises';
import { fixtureTempDirectory } from '../fixture-temp.cjs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';

// These are renderer contract tests in real Chromium. Native persistence/window
// behavior is checked separately against the actual Electron implementation.
const test = base.extend<{ controlsBridge: 'old' | 'none' }>({
  controlsBridge: ['old', { option: true }],
});
test.use({ launchOptions: { args: ['--mute-audio'] } });
let fixture: string;
test.beforeAll(async () => {
  fixture = await mkdtemp(path.join(fixtureTempDirectory(), 'tweakloom-controls-'));
  execFileSync('python', ['tests/render-controls-fixture.py', fixture], { cwd: process.cwd() });
});
test.afterAll(async () => { if (fixture) await rm(fixture, { recursive: true, force: true }); });

test.beforeEach(async ({ page, controlsBridge }) => {
  await page.addInitScript(controlsBridge => {
    if (controlsBridge === 'none') return;
    const fixtureWindow = window as any;
    const defaults = () => ({ schema: 1, revision: 0, favorites: [], shortcuts: {}, variants: {},
      edits: {}, modNames: {},
      overlay: { shortcut: 'Control+Shift+O', opacity: 0.92, alwaysOnTop: true, favoritesOnly: false } });
    let prefs = JSON.parse(localStorage.getItem('fixture-controls') || 'null') || defaults();
    const listeners = new Set<(value: any) => void>();
    (window as any).fixtureOverlay = null;
    (window as any).tweakloomControls = {
      preferences: async () => structuredClone(prefs),
      update: async (command: any) => {
        if ((window as any).fixtureSaveFailure) throw new Error('Fixture write failed');
        if (command.kind === 'favorite') prefs.favorites = command.value
          ? [...new Set([...prefs.favorites, command.id])] : prefs.favorites.filter((id: string) => id !== command.id);
        else if (command.kind === 'shortcut') {
          if (command.value === null) delete prefs.shortcuts[command.id];
          else prefs.shortcuts[command.id] = command.value;
        } else if (command.kind === 'variant') prefs.variants[command.titleId] = command.value;
        else if (command.kind === 'favorite-game') prefs.favoriteGames = command.value
          ? [...new Set([...(prefs.favoriteGames || []), command.titleId])]
          : (prefs.favoriteGames || []).filter((id: string) => id !== command.titleId);
        else if (command.kind === 'overlay') Object.assign(prefs.overlay, command.value);
        else if (command.kind === 'control-edit' || command.kind === 'mod-name') {
          const target = command.kind === 'control-edit' ? prefs.edits : prefs.modNames;
          const key = command.id ?? command.titleId;
          if (command.value === null) delete target[key];
          else target[key] = command.value;
        } else if (command.kind === 'forget-settings') {
          (window as any).fixtureForget = structuredClone(command);
          const controls = new Set(command.controls), titles = new Set(command.titles);
          prefs.favorites = prefs.favorites.filter((id: string) => !controls.has(id));
          for (const record of [prefs.shortcuts, prefs.edits, prefs.autoRepeat || {}])
            for (const id of controls) delete record[id as string];
          for (const record of [prefs.modNames, prefs.gameKeySchemes || {}])
            for (const id of titles) delete record[id as string];
          if (command.library) {
            for (const id of titles) delete prefs.variants[id as string];
            prefs.favoriteGames = (prefs.favoriteGames || []).filter((id: string) => !titles.has(id));
          }
        } else if (command.kind === 'import-setup') {
          (window as any).fixtureImportCommand = structuredClone(command);
          if (command.modName !== null) prefs.modNames[command.titleId] = command.modName;
          Object.assign(prefs.edits, command.edits);
          Object.assign(prefs.shortcuts, command.shortcuts);
        }
        prefs.revision++;
        localStorage.setItem('fixture-controls', JSON.stringify(prefs));
        if ((window as any).fixtureCommittedFailure) throw new Error('Preferences saved; caller changed after commit');
        listeners.forEach(callback => callback(structuredClone(prefs)));
        return structuredClone(prefs);
      },
      showOverlay: async (context: any) => {
        (window as any).fixtureOverlay = structuredClone(context);
        return { visible: true, shortcutRegistered: true };
      },
      hideOverlay: async () => ({ visible: false, shortcutRegistered: true }),
      onChanged: (callback: (value: any) => void) => { listeners.add(callback); return () => listeners.delete(callback); },
    };
    // Mod layouts (your order and saved values); absent on older bridges.
    if (!localStorage.getItem('fixture-no-layouts')) {
      let layouts = JSON.parse(localStorage.getItem('fixture-layouts') || 'null') || { schema: 1, revision: 0, games: {} };
      const layoutListeners = new Set<(value: any) => void>();
      fixtureWindow.fixtureLayoutCommands = [];
      fixtureWindow.tweakloomControls.layouts = async () => {
        if (localStorage.getItem('fixture-layouts-newer'))
          throw new Error("Error invoking remote method 'tweakloom:controls:layouts': Error: [TweakloomLayouts:LAYOUTS_NEWER] Saved layouts come from a newer Tweakloom");
        return structuredClone(layouts);
      };
      fixtureWindow.tweakloomControls.updateLayout = async (command: any) => {
        fixtureWindow.fixtureLayoutCommands.push(structuredClone(command));
        if (fixtureWindow.fixtureLayoutFailure) throw new Error('[TweakloomLayouts:FAILED] Layouts could not be saved');
        const game = layouts.games[command.titleId] ?? {};
        if (command.kind === 'presets') {
          game.presets = { ...game.presets };
          if (command.value === null) delete game.presets[command.id];
          else game.presets[command.id] = command.value;
          if (!Object.keys(game.presets).length) delete game.presets;
        } else if (command.kind === 'setup') {
          if (command.value === null) delete game.setup; else game.setup = command.value;
        } else if (command.kind === 'setup-view') game.setup = { ...game.setup, view: command.value };
        else if (command.kind === 'import') {
          if (command.setup) game.setup = command.setup;
          if (Object.keys(command.presets).length) game.presets = { ...game.presets, ...command.presets };
        } else if (command.kind === 'forget') {
          for (const titleId of command.titles) delete layouts.games[titleId];
          for (const entry of Object.values(layouts.games) as any[]) {
            for (const section of entry.setup?.sections ?? [])
              section.controls = section.controls.filter((control: any) => !command.controls.includes(control.id));
            for (const id of command.controls) if (entry.presets) delete entry.presets[id];
            if (entry.presets && !Object.keys(entry.presets).length) delete entry.presets;
          }
        }
        if (command.titleId) {
          if (Object.keys(game).length) layouts.games[command.titleId] = game;
          else delete layouts.games[command.titleId];
        }
        layouts.revision++;
        localStorage.setItem('fixture-layouts', JSON.stringify(layouts));
        layoutListeners.forEach(callback => callback(structuredClone(layouts)));
        return structuredClone(layouts);
      };
      fixtureWindow.tweakloomControls.onLayoutsChanged = (callback: (value: any) => void) => {
        layoutListeners.add(callback);
        return () => layoutListeners.delete(callback);
      };
    }
  }, controlsBridge);
  const url = pathToFileURL(path.join(fixture, '.workbench/mirror-catalog/browser.html'));
  url.hash = 'game:ark-survival-evolved';
  await page.goto(url.href);
  await expect(page.locator('#page-title')).toHaveText('ARK: Survival Evolved');
});

const health = (page: any) => page.locator('.control-row').filter({ has: page.getByText('Unlimited Health', { exact: true }) });
const spawn = (page: any) => page.locator('.control-row').filter({ has: page.getByText('Item Spawn Multiplier', { exact: true }) });

// The game page's controls, in the order the page shows them.
const pageNames = (page: any) => page.locator('.mod-panel .control-row .mod-name');

test('store selection removes merged duplicates and shows one store’s controls', async ({ page }) => {
  const source = page.getByLabel('Game store');
  await expect(source).toHaveValue('1');
  await expect(page.locator('.control-row')).toHaveCount(3);
  await expect(health(page)).toHaveCount(1);
  await expect(page.getByText('Movement Speed', { exact: true })).toBeVisible();
  await expect(health(page).getByRole('checkbox')).toBeDisabled();
  await expect(page.getByText('Game controls are unavailable in this build.', { exact: true })).toBeVisible();
  const steamId = await health(page).getAttribute('data-control-id');
  await source.selectOption('30946');
  await expect(source).toHaveValue('30946');
  await expect(page.locator('.control-row')).toHaveCount(3);
  expect(await health(page).getAttribute('data-control-id')).not.toBe(steamId);
  await page.reload();
  await expect(source).toHaveValue('30946');
});

test('favorites persist across reload and remain scoped to store variant', async ({ page }) => {
  const favorite = health(page).getByRole('button', { name: 'Favorite Unlimited Health', exact: true });
  await favorite.click();
  await expect(favorite).toHaveAttribute('aria-pressed', 'true');
  await page.getByLabel('Favorite controls only').check();
  await expect(page.locator('.control-row')).toHaveCount(1);
  await page.reload();
  await expect(favorite).toHaveAttribute('aria-pressed', 'true');
  await page.getByLabel('Game store').selectOption('30946');
  await expect(favorite).toHaveAttribute('aria-pressed', 'false');
  await page.getByLabel('Game store').selectOption('1');
  await expect(favorite).toHaveAttribute('aria-pressed', 'true');
});

test('saved presentation survives a reload and the switch to another store', async ({ page }) => {
  await expect(page.getByRole('tab', { name: 'Trainers', exact: true })).toHaveCount(1);
  const id = await health(page).getAttribute('data-control-id');
  await page.evaluate(async id => {
    const bridge = (window as any).tweakloomControls;
    await bridge.update({ kind: 'mod-name', titleId: 'ark-survival-evolved', value: 'Survival setup' });
    await bridge.update({ kind: 'control-edit', id, value: { name: 'Keep health', category: 'Survival', hidden: false } });
  }, id);
  await expect(page.locator('.control-row').filter({ hasText: 'Keep health' })).toHaveAttribute('data-control-id', id!);
  await expect(page.getByText('Survival (1)', { exact: true })).toBeVisible();
  await page.reload();
  await expect(page.getByRole('heading', { name: 'Survival setup' })).toBeVisible();
  await expect(page.getByText('Keep health', { exact: true })).toBeVisible();
  await page.getByLabel('Game store').selectOption('30946');
  await expect(page.getByText('Keep health', { exact: true })).toHaveCount(0);
  await expect(health(page)).toHaveCount(1);
});

test('customize renames, moves and hides a control; hidden controls can be shown, unhidden and restored', async ({ page }, testInfo) => {
  const errors: string[] = [];
  page.on('pageerror', error => errors.push(error.message));
  const id = await health(page).getAttribute('data-control-id');
  const more = health(page).getByRole('button', { name: 'Customize Unlimited Health', exact: true });
  await more.click();
  const dialog = page.getByRole('dialog', { name: 'Customize Unlimited Health' });
  const name = dialog.getByLabel('Name', { exact: true });
  const section = dialog.getByLabel('Section', { exact: true });
  await expect(name).toBeFocused();
  await expect(name).toHaveValue('Unlimited Health');
  await expect(dialog.getByText('Original: Unlimited Health', { exact: true })).toBeVisible();
  await expect(dialog.getByRole('button', { name: 'Restore original' })).toHaveCount(0);
  await name.fill('Keep health');
  await section.fill('Survival');
  await dialog.getByRole('button', { name: 'Save', exact: true }).click();
  await expect(dialog).toHaveCount(0);
  const renamed = page.locator(`.control-row[data-control-id="${id}"]`);
  await expect(renamed.locator('.mod-name')).toHaveText('Keep health');
  await expect(renamed.locator('.mod-name')).toHaveAttribute('title', 'Original name: Unlimited Health');
  await expect(page.getByText('Survival (1)', { exact: true })).toBeVisible();
  await expect(renamed.getByRole('button', { name: 'Customize Keep health' })).toBeFocused();

  // Blank fields fall back to the original; hiding keeps the row out of the list and count.
  await renamed.getByRole('button', { name: 'Customize Keep health' }).click();
  const second = page.getByRole('dialog', { name: 'Customize Keep health' });
  await second.getByLabel('Name', { exact: true }).fill('');
  await second.getByLabel('Hide from this list and the overlay').check();
  await second.getByRole('button', { name: 'Save', exact: true }).click();
  await expect(renamed).toHaveCount(0);
  await expect(page.locator('.control-row')).toHaveCount(2);
  const toggle = page.getByRole('button', { name: 'Show hidden (1)' });
  await expect(toggle).toHaveAttribute('aria-pressed', 'false');
  await expect(toggle).toBeFocused();
  await page.reload();
  await expect(page.locator('.control-row')).toHaveCount(2);
  await toggle.click();
  await expect(toggle).toHaveAttribute('aria-pressed', 'true');
  await expect(renamed).toHaveClass(/is-hidden/);
  await expect(renamed.locator('.mod-name')).toHaveText('Unlimited Health');
  await expect(renamed.getByText('Hidden', { exact: true })).toBeVisible();
  await page.screenshot({ path: testInfo.outputPath('hidden-controls.png') });
  await renamed.getByRole('button', { name: 'Unhide Unlimited Health' }).click();
  await expect(page.getByRole('button', { name: /^Show hidden/ })).toHaveCount(0);
  await expect(page.locator('.control-row')).toHaveCount(3);
  await expect(renamed).not.toHaveClass(/is-hidden/);
  // Unhide keeps the moved section and drops the edit only when nothing else differs.
  const saved = await page.evaluate(() => (window as any).tweakloomControls.preferences());
  expect(saved.edits[id!]).toEqual({ name: 'Unlimited Health', category: 'Survival', hidden: false });

  await renamed.getByRole('button', { name: 'Customize Unlimited Health' }).click();
  await page.getByRole('dialog', { name: 'Customize Unlimited Health' }).getByRole('button', { name: 'Restore original' }).click();
  const restored = await page.evaluate(() => (window as any).tweakloomControls.preferences());
  expect(restored.edits).toEqual({});
  await expect(page.getByText('Survival (1)', { exact: true })).toHaveCount(0);
  expect(errors).toEqual([]);
});

test('customize rejects line breaks and reports a failed save without closing', async ({ page }) => {
  await health(page).getByRole('button', { name: 'Customize Unlimited Health' }).click();
  const dialog = page.getByRole('dialog', { name: 'Customize Unlimited Health' });
  const name = dialog.getByLabel('Name', { exact: true });
  await name.evaluate((node: HTMLInputElement) => { node.value = 'Line\u0007bell'; });
  await dialog.getByRole('button', { name: 'Save', exact: true }).click();
  await expect(dialog.getByRole('alert')).toHaveText('Use up to 80 characters without line breaks.');
  await expect(name).toHaveAttribute('aria-invalid', 'true');
  await name.fill('Fine name');
  await page.evaluate(() => { (window as any).fixtureSaveFailure = true; });
  await dialog.getByRole('button', { name: 'Save', exact: true }).click();
  await expect(dialog.getByRole('alert')).toHaveText('Could not save. Existing settings were kept.');
  await expect(dialog).toBeVisible();
  const saved = await page.evaluate(() => (window as any).tweakloomControls.preferences());
  expect(saved.edits).toEqual({});
});

test('shortcuts can be recorded, saved and reset to source defaults', async ({ page }) => {
  await health(page).getByRole('button', { name: 'Change shortcut for Unlimited Health' }).click();
  const dialog = page.getByRole('dialog', { name: 'Shortcut for Unlimited Health' });
  await dialog.getByRole('button', { name: 'Record shortcut' }).click();
  await page.keyboard.press('Control+Shift+H');
  await dialog.getByRole('button', { name: 'Save shortcut', exact: true }).click();
  await expect(dialog).not.toBeVisible();
  await expect(health(page).locator('kbd')).toHaveText('Ctrl+Shift+H');
  await page.reload();
  await expect(health(page).locator('kbd')).toHaveText('Ctrl+Shift+H');
  await health(page).getByRole('button', { name: 'Change shortcut for Unlimited Health' }).click();
  await dialog.getByRole('button', { name: 'Reset to default' }).click();
  await expect(health(page).locator('kbd')).toHaveText('F1');
});

test('conflicting shortcuts are rejected without overwriting existing settings', async ({ page }) => {
  await spawn(page).getByRole('button', { name: 'Change shortcut for Item Spawn Multiplier' }).click();
  const dialog = page.getByRole('dialog', { name: 'Shortcut for Item Spawn Multiplier' });
  await dialog.getByRole('button', { name: 'Record shortcut' }).click();
  await page.keyboard.press('F1');
  await dialog.getByRole('button', { name: 'Save shortcut', exact: true }).click();
  await expect(dialog.getByRole('alert')).toContainText('Unlimited Health');
  await dialog.getByRole('button', { name: 'Cancel', exact: true }).click();
  await expect(spawn(page).locator('kbd')).toHaveText('Ctrl+C / Alt+C');
});

test('shortcut conflicts normalize source modifier order and aliases', async ({ page }) => {
  await page.evaluate(() => {
    const view = (window as any).TweakloomControlView.create((window as any).tweakloomControls, {
      mods: { fixture: [
        ['Unlimited Health', 'player', 'toggle', 'health', 'F1', 0,
          { id: 'fixture-health', defaultShortcuts: ['F1'] }],
        ['Armor', 'player', 'toggle', 'armor', 'Alt+Ctrl+B', 0,
          { id: 'fixture-armor', defaultShortcuts: ['Alt+Ctrl+B'] }],
      ] }, variants: {}, installed: [],
    });
    document.body.replaceChildren(view.mount({ titleId: 'fixture', title: 'Fixture' }));
  });
  const edit = health(page).getByRole('button', { name: 'Change shortcut for Unlimited Health' });
  await expect(edit).toBeEnabled();
  await edit.click();
  const dialog = page.getByRole('dialog', { name: 'Shortcut for Unlimited Health' });
  await dialog.getByRole('button', { name: 'Record shortcut' }).click();
  await page.keyboard.press('Control+Alt+B');
  await dialog.getByRole('button', { name: 'Save shortcut', exact: true }).click();
  await expect(dialog.getByRole('alert')).toContainText('Already used by Armor');
  expect((await page.evaluate(() => (window as any).tweakloomControls.preferences())).shortcuts)
    .not.toHaveProperty('fixture-health');
});

test('failed persistence never presents a favorite as saved', async ({ page }) => {
  await page.evaluate(() => { (window as any).fixtureSaveFailure = true; });
  const favorite = health(page).getByRole('button', { name: 'Favorite Unlimited Health', exact: true });
  await favorite.click();
  await expect(favorite).toHaveAttribute('aria-pressed', 'false');
  await expect(page.locator('.controls-status[role="alert"]')).toContainText('could not be saved');
  await page.reload();
  await expect(favorite).toHaveAttribute('aria-pressed', 'false');
});

test('a committed but unconfirmed update never claims old settings were retained', async ({ page }) => {
  await page.evaluate(() => { (window as any).fixtureCommittedFailure = true; });
  const favorite = health(page).getByRole('button', { name: 'Favorite Unlimited Health', exact: true });
  await favorite.click();
  await expect(page.locator('.controls-status[role="alert"]')).toContainText('Settings were saved');
  await expect(favorite).toBeDisabled();
  await page.reload();
  await expect(favorite).toHaveAttribute('aria-pressed', 'true');
});

test('overlay options persist and overlay receives only selected controls', async ({ page }) => {
  await page.getByRole('button', { name: 'Overlay options', exact: true }).click();
  const dialog = page.getByRole('dialog', { name: 'Overlay options' });
  await dialog.getByLabel('Opacity').fill('70');
  await dialog.getByLabel('Favorites only').check();
  await dialog.getByRole('button', { name: 'Save overlay options', exact: true }).click();
  await expect(dialog).not.toBeVisible();
  await page.getByRole('button', { name: 'Show overlay', exact: true }).click();
  const overlay = await page.evaluate(() => (window as any).fixtureOverlay);
  expect(overlay.titleId).toBe('ark-survival-evolved');
  expect(overlay.controls).toHaveLength(3);
  expect(overlay.controls.filter((row: any) => row.name === 'Unlimited Health')).toHaveLength(1);
  expect(overlay.controls.every((row: any) => row.id && !('enabled' in row))).toBe(true);
  await page.reload();
  await page.getByRole('button', { name: 'Overlay options', exact: true }).click();
  await expect(dialog.getByLabel('Opacity')).toHaveValue('70');
  await expect(dialog.getByLabel('Favorites only')).toBeChecked();
});

test('favorite games report failed saves, keep focus, and sort favorites first', async ({ page }) => {
  const errors: string[] = [];
  page.on('pageerror', error => errors.push(error.message));
  const heroStar = page.locator('.hero').getByRole('button', { name: 'Favorite ARK: Survival Evolved' });
  await expect(heroStar).toHaveAttribute('aria-pressed', 'false');
  await expect(heroStar).not.toHaveAttribute('aria-disabled', 'true');
  await page.evaluate(() => { (window as any).fixtureSaveFailure = true; });
  await heroStar.click();
  await expect(page.locator('#favorite-feedback')).toHaveText('Favorite could not be saved. Try again.');
  await expect(heroStar).toHaveAttribute('aria-pressed', 'false');
  await expect(heroStar).toBeFocused();
  await page.evaluate(() => { (window as any).fixtureSaveFailure = false; });
  await heroStar.click();
  await expect(heroStar).toHaveAttribute('aria-pressed', 'true');
  await expect(page.locator('#favorite-feedback')).toHaveText('');
  await expect(heroStar).toBeFocused();

  await page.locator('[data-nav][href="#games"]').click();
  const order = () => page.locator('#game-list .tile').evaluateAll(nodes => nodes.map(node => (node as HTMLElement).dataset.stable));
  await expect.poll(async () => (await order())[0]).toBe('ark-survival-evolved');
  const last = (await order()).at(-1)!;
  expect(last).not.toBe('ark-survival-evolved');
  const lastStar = page.locator(`.tile-cell:has(.tile[data-stable="${last}"]) .tile-star`);
  await lastStar.click();
  await expect(lastStar).toHaveAttribute('aria-pressed', 'true');
  await expect(lastStar).toBeFocused();
  // Favorites lead in catalog order; everything else keeps its original order.
  await expect.poll(async () => (await order()).slice(0, 2).sort()).toEqual(['ark-survival-evolved', last].sort());
  await page.getByLabel('Show', { exact: true }).selectOption({ label: 'Favorites' });
  await expect.poll(async () => (await order()).sort()).toEqual(['ark-survival-evolved', last].sort());
  await page.reload();
  await expect.poll(async () => (await order()).slice(0, 2).sort()).toEqual(['ark-survival-evolved', last].sort());
  expect(errors).toEqual([]);
});

test.describe('favorite games without the desktop bridge', () => {
  test.use({ controlsBridge: 'none' });

  test('a plain browser shows no favorite controls or filter', async ({ page }) => {
    await expect(page.locator('.hero-favorite, .favorite-game')).toHaveCount(0);
    await page.locator('[data-nav][href="#games"]').click();
    await expect(page.locator('#game-list .tile').first()).toBeVisible();
    await expect(page.locator('.tile-star')).toHaveCount(0);
    await expect(page.getByLabel('Show', { exact: true }).locator('option[value="favorites"]')).toHaveCount(0);
    await expect(page.locator('.now-playing')).toBeHidden();
  });
});

test.describe('non-Steam stores', () => {
  test.use({ controlsBridge: 'none' });

  test('explain Steam-only trainer start before and after a refused start', async ({ page }) => {
    await page.addInitScript(() => {
      const w = window as any;
      let snapshot = { schema: 1, revision: 1, generation: 0, phase: 'idle', titleId: null, variantId: null, ready: false,
        controls: [], error: null, cleanup: { required: false, restoration: 'unverified' } };
      const listeners = new Set<(value: any) => void>();
      w.fixtureStarts = [];
      w.tweakloomTrainer = {
        state: async () => structuredClone(snapshot),
        onChanged: (callback: any) => { listeners.add(callback); return () => listeners.delete(callback); },
        start: async (args: any) => {
          w.fixtureStarts.push(args);
          throw new Error('[TweakloomNative:PLATFORM_UNSUPPORTED] Start trainer currently supports Steam installations only.');
        },
        stop: async () => structuredClone(snapshot),
        setValue: async () => structuredClone(snapshot),
      };
    });
    await page.reload();
    await expect(page.locator('#page-title')).toHaveText('ARK: Survival Evolved');
    const hint = page.locator('.store-support-note');
    await expect(hint).toHaveCount(0);
    await page.getByLabel('Game store').selectOption('30946');
    await expect(hint).toHaveText('Start trainer currently supports Steam installations only. Epic Games trainers are listed for reference.');
    await page.getByRole('button', { name: 'Start trainer' }).click();
    await expect(page.locator('.trainer-feedback')).toHaveText(
      'Start trainer currently supports Steam installations only. Select the Steam store for this game.');
    expect(await page.evaluate(() => (window as any).fixtureStarts)).toEqual([{ titleId: 'ark-survival-evolved', variantId: '30946' }]);
  });
});

// A fictional native trainer: number controls report limits 1–10 in steps of 0.5.
const installTrainer = async (page: any) => {
  await page.addInitScript(() => {
    const w = window as any;
    let snapshot: any = { schema: 1, revision: 1, generation: 0, phase: 'idle', titleId: null, variantId: null, ready: false,
      controls: [], error: null, cleanup: { required: false, restoration: 'unverified' } };
    const listeners = new Set<(value: any) => void>();
    w.fixtureTrainerCalls = [];
    const emit = (change: any) => {
      snapshot = { ...snapshot, ...change, revision: snapshot.revision + 1 };
      listeners.forEach(callback => callback(structuredClone(snapshot)));
      return structuredClone(snapshot);
    };
    w.tweakloomTrainer = {
      state: async () => structuredClone(snapshot),
      onChanged: (callback: any) => { listeners.add(callback); return () => listeners.delete(callback); },
      start: async (args: any) => {
        w.fixtureTrainerCalls.push({ kind: 'start', args });
        const data = JSON.parse(document.getElementById('catalog-data')!.textContent!);
        const controls = data.mods[args.titleId].filter((row: any) => row[6].variantId === args.variantId)
          .map((row: any) => ({ id: row[6].id, name: row[0], type: row[2], value: null, requested: null,
            status: 'unknown', provenance: 'none',
            ...(['number', 'value', 'slider'].includes(row[2]) ? { min: 1, max: 10, step: 0.5 } : {}) }));
        return emit({ ...args, phase: 'ready', ready: true, controls });
      },
      setValue: async (args: any) => {
        w.fixtureTrainerCalls.push({ kind: 'set', args });
        return emit({ controls: snapshot.controls.map((control: any) => control.id === args.controlId
          ? { ...control, status: 'accepted', value: args.value, requested: null, provenance: 'engine-reported' } : control) });
      },
      stop: async () => emit({ phase: 'closed', ready: false, controls: [] }),
    };
  });
  await page.reload();
  await expect(page.locator('#page-title')).toHaveText('ARK: Survival Evolved');
};

test.describe('saved values', () => {
  test('save, rename and apply presets only within the live trainer limits', async ({ page }, testInfo) => {
    const errors: string[] = [];
    page.on('pageerror', error => errors.push(error.message));
    await installTrainer(page);
    const row = spawn(page);
    const id = await row.getAttribute('data-control-id');
    await expect(row.locator('.control-presets')).toHaveCount(0);
    await page.getByRole('button', { name: 'Start trainer' }).click();
    await expect(page.locator('.trainer-phase')).toHaveText('Trainer connected');
    const add = row.getByRole('button', { name: 'Save the value in the box as a preset for Item Spawn Multiplier' });
    await expect(add).toBeDisabled();
    const box = row.getByLabel('Value for Item Spawn Multiplier');
    await box.fill('4');
    await expect(add).toBeEnabled();
    await add.click();
    const chip = row.getByRole('button', { name: 'Apply 4 (4) to Item Spawn Multiplier' });
    await expect(chip).toBeEnabled();
    await expect(add).toBeDisabled(); // The same value is already saved.

    await row.getByRole('button', { name: 'Customize Item Spawn Multiplier' }).click();
    const dialog = page.getByRole('dialog', { name: 'Customize Item Spawn Multiplier' });
    await expect(dialog.getByRole('group', { name: 'Saved values' })).toBeVisible();
    await expect(dialog.getByLabel('Name of saved value 1', { exact: true })).toHaveValue('4');
    await dialog.getByLabel('Name of saved value 1', { exact: true }).fill('Quad');
    await dialog.getByRole('button', { name: 'Add saved value' }).click();
    await expect(dialog.getByLabel('Name of saved value 2', { exact: true })).toBeFocused();
    await dialog.getByLabel('Name of saved value 2', { exact: true }).fill('Quad');
    await dialog.getByLabel('Saved value 2', { exact: true }).fill('99');
    await dialog.getByRole('button', { name: 'Save', exact: true }).click();
    await expect(dialog.getByRole('alert')).toHaveText('Give each saved value a different name.');
    await dialog.getByLabel('Name of saved value 2', { exact: true }).fill('Too big');
    await dialog.getByRole('button', { name: 'Add saved value' }).click();
    await dialog.getByLabel('Saved value 3', { exact: true }).fill('4.25');
    await dialog.getByRole('button', { name: 'Add saved value' }).click(); // left blank: ignored
    await page.screenshot({ path: testInfo.outputPath('saved-values-dialog.png') });
    await dialog.getByRole('button', { name: 'Save', exact: true }).click();
    await expect(dialog).toHaveCount(0);
    const saved = await page.evaluate(() => (window as any).tweakloomControls.layouts());
    expect(saved.games['ark-survival-evolved'].presets[id!]).toEqual([
      { label: 'Quad', value: 4 }, { label: 'Too big', value: 99 }, { label: '4.25', value: 4.25 }]);
    // Renaming saved values never touches the control's own name or visibility.
    expect((await page.evaluate(() => (window as any).tweakloomControls.preferences())).edits).toEqual({});

    await expect(row.getByRole('button', { name: 'Apply Too big (99) to Item Spawn Multiplier' })).toBeDisabled();
    await expect(row.getByRole('button', { name: 'Apply 4.25 (4.25) to Item Spawn Multiplier' })).toBeDisabled();
    await row.getByRole('button', { name: 'Apply Quad (4) to Item Spawn Multiplier' }).click();
    await expect.poll(() => page.evaluate(() => (window as any).fixtureTrainerCalls.filter((call: any) => call.kind === 'set')))
      .toEqual([{ kind: 'set', args: { controlId: id, value: 4 } }]);
    await expect(row.getByRole('button', { name: 'Apply Quad (4) to Item Spawn Multiplier' })).toBeDisabled();
    await page.screenshot({ path: testInfo.outputPath('saved-values-row.png') });

    // After a reload without a trainer, saved values stay visible but cannot run.
    await page.reload();
    await expect(row.getByRole('button', { name: 'Apply Quad (4) to Item Spawn Multiplier' })).toBeDisabled();
    await expect(row.getByRole('button', { name: /Save the value in the box/ })).toHaveCount(0);
    expect(errors).toEqual([]);
  });

  test('toggles and buttons explain what cannot change, and failed saves keep the dialog open', async ({ page }) => {
    await health(page).getByRole('button', { name: 'Customize Unlimited Health' }).click();
    const toggle = page.getByRole('dialog', { name: 'Customize Unlimited Health' });
    await expect(toggle.getByRole('group', { name: 'Saved values' })).toHaveCount(0);
    await toggle.getByRole('button', { name: 'Cancel' }).click();
    await spawn(page).getByRole('button', { name: 'Customize Item Spawn Multiplier' }).click();
    const dialog = page.getByRole('dialog', { name: 'Customize Item Spawn Multiplier' });
    await dialog.getByRole('button', { name: 'Add saved value' }).click();
    await dialog.getByLabel('Saved value 1', { exact: true }).fill('2');
    await dialog.getByLabel('Name', { exact: true }).fill('Spawns');
    await page.evaluate(() => { (window as any).fixtureLayoutFailure = true; });
    await dialog.getByRole('button', { name: 'Save', exact: true }).click();
    await expect(dialog.getByRole('alert')).toHaveText('Name and visibility were saved, but saved values could not be saved.');
    await expect(dialog).toBeVisible();
    const layouts = await page.evaluate(() => (window as any).tweakloomControls.layouts());
    expect(layouts.games).toEqual({});
  });
});

test.describe('layouts from a newer Tweakloom', () => {
  test('are reported and never written', async ({ page }) => {
    await page.evaluate(() => localStorage.setItem('fixture-layouts-newer', '1'));
    await page.reload();
    await expect(page.locator('.controls-status')).toHaveText(
      'Your order and saved values were saved by a newer Tweakloom. They were left unchanged; update Tweakloom to use them.');
    await spawn(page).getByRole('button', { name: 'Customize Item Spawn Multiplier' }).click();
    await expect(page.getByRole('dialog', { name: 'Customize Item Spawn Multiplier' })
      .getByRole('group', { name: 'Saved values' })).toHaveCount(0);
    expect(await page.evaluate(() => (window as any).fixtureLayoutCommands)).toEqual([]);
  });
});

test.describe('saved settings cleanup', () => {
  test('lists settings for controls and games no longer in the library and removes only those', async ({ page }) => {
    const errors: string[] = [];
    page.on('pageerror', error => errors.push(error.message));
    const kept = await health(page).getAttribute('data-control-id');
    await page.evaluate(id => {
      localStorage.setItem('fixture-controls', JSON.stringify({ schema: 1, revision: 4,
        favorites: [id, 'ref:1:gone-favorite'], favoriteGames: ['ark-survival-evolved', 'gone-game'],
        shortcuts: { [id]: 'F7', 'ref:1:gone-key': 'F8' },
        variants: { 'ark-survival-evolved': '1', 'gone-game': '9' },
        edits: { 'own:gone-game:x': { name: 'Old', category: 'Old', hidden: true } },
        modNames: { 'gone-game': 'Old setup', 'ark-survival-evolved': 'Kept name' }, autoRepeat: {},
        overlay: { shortcut: 'Control+Shift+O', opacity: 0.92, alwaysOnTop: true, favoritesOnly: false } }));
      localStorage.setItem('fixture-layouts', JSON.stringify({ schema: 1, revision: 1, games: {
        'ark-survival-evolved': { setup: { view: 'all', sections: [{ id: 's1', label: 'A',
          controls: [{ id }, { id: 'ref:1:gone-entry' }] }] }, presets: { 'ref:1:gone-preset': [{ label: 'X', value: 1 }] } },
        'gone-game': { presets: { 'ref:7:y': [{ label: 'Y', value: 2 }] } } } }));
    }, kept);
    await page.reload();
    await page.getByRole('button', { name: 'Overlay options' }).click();
    const options = page.getByRole('dialog', { name: 'Overlay options' });
    const savedPart = options.getByRole('region', { name: 'Saved settings' });
    await expect(savedPart.getByRole('status')).toHaveText('7 saved settings refer to controls or games no longer in your library.');
    await savedPart.getByRole('button', { name: 'Review and clean up' }).click();
    const cleanup = page.getByRole('dialog', { name: 'Clean up saved settings' });
    await expect(cleanup.locator('li')).toHaveText(['1 favorite control', '1 custom key', '1 renamed or hidden control',
      '1 game no longer in your library (name, keys, store or star)', '3 order entries or saved values']);
    await expect(cleanup.getByRole('button', { name: 'Remove these settings' })).toBeFocused();
    await cleanup.getByRole('button', { name: 'Remove these settings' }).click();
    await expect(cleanup).toHaveCount(0);
    await expect(savedPart.getByRole('status')).toHaveText('Removed. All saved settings match controls and games in your library.');
    await expect(options.getByRole('button', { name: 'Save overlay options' })).toBeFocused();

    const prefs = await page.evaluate(() => (window as any).tweakloomControls.preferences());
    expect(prefs.favorites).toEqual([kept]);
    expect(prefs.shortcuts).toEqual({ [kept!]: 'F7' });
    expect(prefs.edits).toEqual({});
    expect(prefs.modNames).toEqual({ 'ark-survival-evolved': 'Kept name' });
    expect(prefs.variants).toEqual({ 'ark-survival-evolved': '1' });
    expect(prefs.favoriteGames).toEqual(['ark-survival-evolved']);
    const layouts = await page.evaluate(() => (window as any).tweakloomControls.layouts());
    expect(layouts.games).toEqual({ 'ark-survival-evolved': { setup: { view: 'all', sections: [{ id: 's1', label: 'A',
      controls: [{ id: kept }] }] } } });
    const forget = await page.evaluate(() => (window as any).fixtureForget);
    expect(forget.library).toBe(true);
    expect(forget.titles).toEqual(['gone-game']);
    expect([...forget.controls].sort()).toEqual(['own:gone-game:x', 'ref:1:gone-favorite', 'ref:1:gone-key']);
    expect(errors).toEqual([]);
  });

  test('reports a clean library and keeps the dialog open when removal fails', async ({ page }) => {
    await page.getByRole('button', { name: 'Overlay options' }).click();
    const options = page.getByRole('dialog', { name: 'Overlay options' });
    await expect(options.getByRole('region', { name: 'Saved settings' }).getByRole('status'))
      .toHaveText('All saved settings match controls and games in your library.');
    await options.getByRole('button', { name: 'Cancel' }).click();
    await page.evaluate(() => (window as any).tweakloomControls.update({ kind: 'favorite', id: 'ref:1:gone', value: true }));
    await page.getByRole('button', { name: 'Overlay options' }).click();
    await options.getByRole('button', { name: 'Review and clean up' }).click();
    await page.evaluate(() => { (window as any).fixtureSaveFailure = true; });
    const cleanup = page.getByRole('dialog', { name: 'Clean up saved settings' });
    await cleanup.getByRole('button', { name: 'Remove these settings' }).click();
    await expect(cleanup.getByRole('alert')).toHaveText('Could not remove. Existing settings were kept.');
    await expect(cleanup).toBeVisible();
  });
});

const installShare = (page: any) => page.evaluate(() => {
  const w = window as any;
  w.fixtureExported = [];
  w.fixtureImportReply = { ok: false, code: 'CANCELLED' };
  w.tweakloomControls.exportSetup = async (file: any) => { w.fixtureExported.push(structuredClone(file)); return 'saved'; };
  w.tweakloomControls.importSetup = async () => structuredClone(w.fixtureImportReply);
});
const controlIds = async (page: any) => {
  const steam = await health(page).getAttribute('data-control-id');
  const speed = await page.locator('.control-row', { hasText: 'Movement Speed' }).getAttribute('data-control-id');
  const spawnId = await spawn(page).getAttribute('data-control-id');
  await page.getByLabel('Game store').selectOption('30946');
  const epic = await health(page).getAttribute('data-control-id');
  await page.getByLabel('Game store').selectOption('1');
  return { steam: steam!, speed: speed!, spawn: spawnId!, epic: epic! };
};

test.describe('Share a setup', () => {
  test('exports this game\'s names, keys, order and saved values as stable IDs only', async ({ page }) => {
    await installShare(page);
    const ids = await controlIds(page);
    await page.getByRole('button', { name: 'Arrange', exact: true }).click();
    const dialog = page.locator('.library-controls');
    const status = page.locator('.arrange-status');
    await dialog.getByRole('button', { name: 'Export setup…' }).click();
    await expect(status).toHaveText('This game has no changes to share yet.');
    expect(await page.evaluate(() => (window as any).fixtureExported)).toEqual([]);
    await dialog.getByRole('button', { name: 'Done', exact: true }).click();

    await page.evaluate(async ids => {
      const bridge = (window as any).tweakloomControls;
      await bridge.update({ kind: 'mod-name', titleId: 'ark-survival-evolved', value: 'Mine' });
      await bridge.update({ kind: 'control-edit', id: ids.steam, value: { name: 'Keep health', category: 'Survival', hidden: false } });
      await bridge.update({ kind: 'shortcut', id: ids.speed, value: 'Control+Shift+P' });
      await bridge.update({ kind: 'favorite', id: ids.spawn, value: true });
      await bridge.update({ kind: 'control-edit', id: 'ref:9:another-game', value: { name: 'Other', category: 'Other', hidden: true } });
      await bridge.updateLayout({ kind: 'setup', titleId: 'ark-survival-evolved', value: { view: 'setup', sections: [
        { id: 's1', label: 'A', controls: [{ id: ids.steam }, { id: 'ref:1:gone' }] }] } });
      await bridge.updateLayout({ kind: 'presets', titleId: 'ark-survival-evolved', id: ids.spawn, value: [{ label: 'Quad', value: 4 }] });
      await bridge.updateLayout({ kind: 'presets', titleId: 'ark-survival-evolved', id: 'ref:1:gone', value: [{ label: 'X', value: 1 }] });
    }, ids);
    await page.getByRole('button', { name: 'Arrange', exact: true }).click();
    await dialog.getByRole('button', { name: 'Export setup…' }).click();
    await expect(status).toHaveText('Setup saved to a file.');
    const [file] = await page.evaluate(() => (window as any).fixtureExported);
    // Favorites, store choice, other games and controls gone from the library stay out.
    expect(file).toEqual({ format: 'tweakloom-setup', schema: 1,
      game: { id: 'ark-survival-evolved', name: 'ARK: Survival Evolved' }, modName: 'Mine',
      controls: { [ids.steam]: { edit: { name: 'Keep health', category: 'Survival', hidden: false } },
        [ids.speed]: { shortcut: 'Control+Shift+P' } },
      setup: { sections: [{ label: 'A', controls: [ids.steam] }] },
      presets: { [ids.spawn]: [{ label: 'Quad', value: 4 }] } });
    expect(JSON.stringify(file)).not.toMatch(/third-party|Yours|origin|owned|variant/i);
  });

  test('import previews what it adds, keeps or skips, and replaces only when asked', async ({ page }, testInfo) => {
    const errors: string[] = [];
    page.on('pageerror', error => errors.push(error.message));
    await installShare(page);
    const ids = await controlIds(page);
    await page.evaluate(async ids => {
      const bridge = (window as any).tweakloomControls;
      await bridge.update({ kind: 'mod-name', titleId: 'ark-survival-evolved', value: 'Mine' });
      await bridge.update({ kind: 'shortcut', id: ids.speed, value: 'Control+Shift+P' });
    }, ids);
    const file = { format: 'tweakloom-setup', schema: 1, game: { id: 'ark-survival-evolved', name: 'ARK: Survival Evolved' },
      modName: 'Shared setup',
      controls: { [ids.steam]: { edit: { name: 'Shared health', category: 'Shared', hidden: false }, shortcut: 'Control+Shift+H' },
        [ids.epic]: { shortcut: 'Control+Shift+J' }, 'ref:9:not-here': { shortcut: 'Control+Shift+K' },
        [ids.spawn]: { shortcut: 'Control+Shift+P' } },
      setup: { sections: [{ label: 'Shared', controls: [ids.steam, 'ref:9:not-here'] }] },
      presets: { [ids.spawn]: [{ label: 'Max', value: 8 }] } };
    await page.getByRole('button', { name: 'Arrange', exact: true }).click();
    const dialog = page.locator('.library-controls');
    const status = page.locator('.arrange-status');
    const importButton = dialog.getByRole('button', { name: 'Import setup…' });

    // Refusals are named in place; cancelling says nothing.
    await importButton.click();
    await expect(status).toHaveText('');
    for (const [reply, message] of [
      [{ ok: true, setup: { ...file, game: { id: 'other-game', name: 'Other Game' } } }, 'That file is a setup for Other Game, not this game.'],
      [{ ok: false, code: 'SETUP_INVALID' }, 'That file is not a Tweakloom setup file, or it is damaged.'],
      [{ ok: false, code: 'SETUP_NEWER' }, 'That setup file comes from a newer Tweakloom. Update Tweakloom to import it.'],
      [{ ok: false, code: 'READ_FAILED' }, 'The setup file could not be read.'],
    ] as const) {
      await page.evaluate(reply => { (window as any).fixtureImportReply = reply; }, reply);
      await importButton.click();
      await expect(status).toHaveText(message);
    }

    await page.evaluate(file => { (window as any).fixtureImportReply = { ok: true, setup: file }; }, file);
    await importButton.click();
    const preview = page.getByRole('dialog', { name: 'Import setup for ARK: Survival Evolved' });
    await expect(preview.locator('li')).toHaveText(['1 control name, section or hidden state', '2 keys', 'Order with 1 section',
      'Saved values for 1 control', '1 choice of yours is kept', '1 key is skipped because it is already in use',
      '1 control is not in your library and is skipped']);
    await expect(preview.getByRole('button', { name: 'Import', exact: true })).toBeFocused();
    const replace = preview.getByLabel('Replace my changes where both have one');
    await replace.check();
    await expect(preview.locator('li').first()).toHaveText('Setup name: Shared setup');
    await expect(preview.getByText('1 choice of yours is replaced', { exact: true })).toBeVisible();
    await page.screenshot({ path: testInfo.outputPath('import-setup.png') });
    await preview.getByRole('button', { name: 'Import', exact: true }).click();
    await expect(preview).toHaveCount(0);
    await expect(importButton).toBeFocused();
    await expect(status).toHaveText('Setup imported.');
    await expect(dialog.getByLabel('Setup name')).toHaveValue('Shared setup');

    const prefs = await page.evaluate(() => (window as any).tweakloomControls.preferences());
    expect(prefs.modNames['ark-survival-evolved']).toBe('Shared setup');
    expect(prefs.edits).toEqual({ [ids.steam]: { name: 'Shared health', category: 'Shared', hidden: false } });
    expect(prefs.shortcuts).toEqual({ [ids.speed]: 'Control+Shift+P', [ids.steam]: 'Control+Shift+H', [ids.epic]: 'Control+Shift+J' });
    const layouts = await page.evaluate(() => (window as any).tweakloomControls.layouts());
    expect(layouts.games['ark-survival-evolved']).toEqual({
      setup: { view: 'setup', sections: [{ id: 's1', label: 'Shared', controls: [{ id: ids.steam }] }] },
      presets: { [ids.spawn]: [{ label: 'Max', value: 8 }] } });

    // The same file again: everything is already yours, so nothing is imported unless replaced.
    await importButton.click();
    await expect(preview.getByText(/^Nothing new to import\./)).toBeVisible();
    await expect(preview.getByRole('button', { name: 'Import', exact: true })).toBeDisabled();
    await expect(replace).toBeFocused();
    await preview.getByRole('button', { name: 'Cancel' }).click();
    await dialog.getByRole('button', { name: 'Done', exact: true }).click();
    // The imported order comes first; controls it does not name follow.
    await expect(page.locator('.mod-panel > .eyebrow')).toHaveText(['Shared (1)', 'General (1)', 'items (1)']);
    await expect(page.locator(`.control-row[data-control-id="${ids.steam}"] .mod-name`)).toHaveText('Shared health');
    expect(errors).toEqual([]);
  });

  test('failed saves keep the preview open and say what was imported', async ({ page }) => {
    await installShare(page);
    const ids = await controlIds(page);
    await page.evaluate(ids => { (window as any).fixtureImportReply = { ok: true, setup: { format: 'tweakloom-setup', schema: 1,
      game: { id: 'ark-survival-evolved', name: 'ARK: Survival Evolved' },
      controls: { [ids.steam]: { shortcut: 'Control+Shift+H' } }, presets: { [ids.spawn]: [{ label: 'Max', value: 8 }] } } }; }, ids);
    await page.getByRole('button', { name: 'Arrange', exact: true }).click();
    await page.getByRole('button', { name: 'Import setup…' }).click();
    const preview = page.getByRole('dialog', { name: 'Import setup for ARK: Survival Evolved' });
    await page.evaluate(() => { (window as any).fixtureLayoutFailure = true; });
    await preview.getByRole('button', { name: 'Import', exact: true }).click();
    await expect(preview.getByRole('alert')).toHaveText(
      'Names and keys were imported, but the order and saved values could not be saved. Try again.');
    await expect(preview).toBeVisible();
    await page.evaluate(() => { (window as any).fixtureSaveFailure = true; });
    await preview.getByLabel('Replace my changes where both have one').check();
    await preview.getByRole('button', { name: 'Import', exact: true }).click();
    await expect(preview.getByRole('alert')).toHaveText('Could not import. Existing settings were kept.');
  });
});

// Trainers people add to a game (Trainers/<titleId>/<modId>/). The fake bridge stands in
// for tools/mod_store.py: it never sees a path, and nothing ever runs.
const modKey = (mod: string, n: number) => `mod:ark-survival-evolved_${mod}:${n.toString(16).padStart(24, '0')}`;
type ModsOptions = { runnable?: boolean, acknowledged?: boolean, extraDllId?: string };
const installMods = async (page: any, options: ModsOptions = {}) => {
  await page.addInitScript((options: ModsOptions) => {
    const w = window as any;
    const extraDllId = options.extraDllId || 'extra-trainer';
    const key = (mod: string, n: number) => `mod:ark-survival-evolved_${mod}:${n.toString(16).padStart(24, '0')}`;
    const table = (id: string, name: string) => ({ id, name, format: 'cheat-engine-table', origin: 'third-party',
      status: 'ok', fileCount: 1, bytes: 900, warnings: ['CT_SCRIPTS'], acknowledged: !!options.acknowledged, hosting: null,
      controls: [{ id: key(id, 1), name: 'Infinite ammo', kind: 'toggle' }, { id: key(id, 2), name: 'Money', kind: 'number' }] });
    // Runnable added trainers: a Lua trainer and a DLL trainer folder that runs beside the game.
    const lua = (id: string, name: string) => ({ id, name, format: 'tweakloom-lua', origin: 'third-party', status: 'ok',
      fileCount: 3, bytes: 900, warnings: [], acknowledged: !!options.acknowledged, hosting: null,
      controls: [{ id: key(id, 1), name: 'God mode', kind: 'toggle' }, { id: key(id, 2), name: 'Run speed', kind: 'number' }] });
    const dll = (id: string, name: string) => ({ id, name, format: 'trainerlib', origin: 'third-party', status: 'ok',
      fileCount: 2, bytes: 900, warnings: ['DLL_UNREVIEWED'], acknowledged: true, hosting: 'external',
      controls: [{ id: key(id, 1), name: 'Extra jump', kind: 'toggle' }] });
    w.fixtureModControls = {
      'speed-kit': [{ id: key('speed-kit', 1), name: 'God mode', type: 'toggle', value: null, requested: null, status: 'unknown',
        provenance: 'none', held: false }, { id: key('speed-kit', 2), name: 'Run speed', type: 'number', value: null,
        requested: null, status: 'unknown', provenance: 'none', min: 1, max: 10, step: 0.5, held: false }],
      [extraDllId]: [{ id: key(extraDllId, 1), name: 'Extra jump', type: 'toggle', value: null, requested: null,
        status: 'unknown', provenance: 'none' }],
      // Cheat Engine: script entries are switches, value entries numbers it can freeze.
      'field-kit': [{ id: key('field-kit', 1), name: 'Infinite ammo', type: 'toggle', value: null, requested: null,
        status: 'unknown', provenance: 'engine-reported' }, { id: key('field-kit', 2), name: 'Money', type: 'number',
        value: null, requested: null, status: 'unknown', provenance: 'engine-reported', min: 0, max: 9999, step: 1, held: false }],
    };
    const state = JSON.parse(localStorage.getItem('fixture-mods') || 'null') || {
      mods: [table('field-kit', 'Field Kit'), ...(options.runnable ? [lua('speed-kit', 'Speed kit'), dll(extraDllId, 'Extra trainer'),
        { id: 'helper', name: 'Helper', format: 'launch-only', origin: 'third-party', status: 'ok', fileCount: 1, bytes: 512,
          warnings: ['LAUNCH_ONLY'], acknowledged: !!options.acknowledged, hosting: null, controls: [] }] : [])],
      found: [{ entry: 'Other.CT', format: 'cheat-engine-table', name: 'Other' }, { entry: 'notes.txt', code: 'MOD_UNRECOGNISED' }],
    };
    const save = () => localStorage.setItem('fixture-mods', JSON.stringify(state));
    const preview = { format: 'cheat-engine-table', name: 'Field Kit 2', origin: 'third-party', fileCount: 1, bytes: 900,
      sha256: 'a'.repeat(64), warnings: ['CT_SCRIPTS'], controls: [{ name: 'Infinite ammo', kind: 'toggle' },
        { name: 'Money', kind: 'number' }] };
    w.fixtureModCalls = [];
    w.tweakloomMods = {
      list: async (titleId: string) => {
        w.fixtureModCalls.push(['list', titleId]);
        if (titleId !== 'ark-survival-evolved') return { ok: true, mods: [], found: [] };
        const listed = structuredClone(state);
        // A test can make a trainer's files read differently now (for example Lua problems).
        listed.mods = listed.mods.map((mod: any) => ({ ...mod, ...(w.fixtureModStatus?.[mod.id] || {}) }));
        // Old Mods folder entries the store left where they were.
        return { ok: true, ...listed, ...(w.fixtureMigrationIssues ? { migrationIssues: w.fixtureMigrationIssues } : {}) };
      },
      watch: async (titleId: string) => { w.fixtureModCalls.push(['watch', titleId]); return { ok: true, watched: 1 }; },
      unwatch: async () => { w.fixtureModCalls.push(['unwatch']); return { ok: true }; },
      onChanged: (callback: any) => { w.fixtureModsChanged = callback; return () => {}; },
      pick: async (titleId: string, kind: string) => {
        w.fixtureModCalls.push(['pick', titleId, kind]);
        return w.fixturePick ?? { ok: true, token: '00000000-0000-4000-8000-000000000001', preview };
      },
      detectDropped: async (titleId: string, file: File) => {
        w.fixtureModCalls.push(['drop', titleId, file?.name]);
        return { ok: true, token: '00000000-0000-4000-8000-000000000002', preview: { ...preview, name: 'Dropped kit' } };
      },
      add: async (token: string, name: string) => {
        w.fixtureModCalls.push(['add', token, name]);
        const mod = table('field-kit-2', name);
        state.mods.push(mod); save();
        return { ok: true, titleId: 'ark-survival-evolved', mod };
      },
      setup: async (titleId: string, entry: string) => {
        w.fixtureModCalls.push(['setup', titleId, entry]);
        state.found = state.found.filter((item: any) => item.entry !== entry);
        const mod = table('other', 'Other');
        state.mods.push(mod); save();
        return { ok: true, mod };
      },
      rename: async (titleId: string, id: string, name: string) => {
        w.fixtureModCalls.push(['rename', titleId, id, name]);
        const mod = state.mods.find((item: any) => item.id === id);
        mod.name = name; save();
        return { ok: true, mod };
      },
      remove: async (titleId: string, id: string) => {
        w.fixtureModCalls.push(['remove', titleId, id]);
        state.mods = state.mods.filter((item: any) => item.id !== id); save();
        return { ok: true, id };
      },
      openFolder: async (titleId: string, id?: string) => {
        w.fixtureModCalls.push(id === undefined ? ['open-folder', titleId] : ['open-folder', titleId, id]);
        return { ok: true };
      },
      exportMod: async (titleId: string, id: string) => {
        w.fixtureModCalls.push(['export', titleId, id]);
        return w.fixtureExport ?? { ok: true, name: state.mods.find((item: any) => item.id === id).name };
      },
      copy: async (titleId: string, id: string) => {
        w.fixtureModCalls.push(['copy', titleId, id]);
        const source = state.mods.find((item: any) => item.id === id);
        const mod = { ...structuredClone(source), id: id + '-my-copy', name: source.name + ' (my copy)',
          derivedFrom: { modId: id, name: source.name }, copiedHere: true,
          controls: source.controls.map((control: any, index: number) => ({ ...control, id: key(id + '-my-copy', index + 1) })) };
        state.mods.push(mod); save();
        return { ok: true, mod };
      },
      review: async (titleId: string, id: string) => {
        w.fixtureModCalls.push(['review', titleId, id]);
        const mod = state.mods.find((item: any) => item.id === id);
        return { ok: true, review: { id, name: mod.name, format: mod.format, sha256: 'b'.repeat(64),
          changed: !!w.fixtureReviewChanged, acknowledged: false, warnings: [], hosting: mod.hosting ?? null } };
      },
      overlaps: async (titleId: string) => {
        w.fixtureModCalls.push(['overlaps', titleId]);
        return w.fixtureOverlaps ?? { ok: true, overlaps: [], unchecked: [] };
      },
      launch: async (titleId: string, id: string) => {
        w.fixtureModCalls.push(['launch', titleId, id]);
        const outcome = (w.fixtureLaunch || []).shift();
        return outcome ?? { ok: true, method: 'direct' };
      },
      chooseCheatEngine: async () => {
        w.fixtureModCalls.push(['choose-cheat-engine']);
        return w.fixtureChooseCe ?? { ok: true };
      },
      acknowledge: async (titleId: string, id: string, sha256: string) => {
        w.fixtureModCalls.push(['acknowledge', titleId, id, sha256]);
        const mod = state.mods.find((item: any) => item.id === id);
        mod.acknowledged = true; save();
        return { ok: true, mod };
      },
      // Your copy is titled in its mod.json, opened in a text editor.
      openModFile: async (titleId: string, id: string) => {
        w.fixtureModCalls.push(['open-mod-file', titleId, id]);
        return { ok: true };
      },
    };
  }, options);
  await page.reload();
  await expect(page.locator('#page-title')).toHaveText('ARK: Survival Evolved');
};
const modsRegion = (page: any) => page.getByRole('region', { name: 'Trainers', exact: true });
const modCard = (page: any, name: string) => modsRegion(page).locator('.mod-pack')
  .filter({ has: page.locator('.mod-pack-name', { hasText: new RegExp('^' + name + '$') }) });
const modCalls = (page: any, kind: string) =>
  page.evaluate((kind: string) => (window as any).fixtureModCalls.filter((call: any[]) => call[0] === kind), kind);

test.describe('Trainers of a game', () => {
  test('the page lists every trainer; added controls join favorites and the overlay', async ({ page }, testInfo) => {
    await installMods(page);
    const region = modsRegion(page);
    await expect(region.getByRole('button', { name: '+ Add trainer', exact: true })).toBeVisible();
    await expect(region.locator('.mod-pack').first()).toContainText('trainer');
    await expect(modCard(page, 'Field Kit')).toContainText('Cheat Engine table');
    await expect(modCard(page, 'Field Kit')).toContainText('third-party · unreviewed');
    await expect(modCard(page, 'Field Kit')).toContainText('2 controls');
    await expect(modCard(page, 'Other')).toContainText('Found in your Trainers folder: Other.CT');
    await expect(modCard(page, 'Other').getByRole('button', { name: 'Set up Other.CT' })).toBeVisible();
    await expect(modCard(page, 'notes.txt')).toContainText('doesn’t recognise this as a trainer');
    await page.screenshot({ path: testInfo.outputPath('mods-section.png'), fullPage: true });

    // An added trainer's controls are their own section and say they cannot run yet.
    await expect(page.locator('.mod-panel .eyebrow', { hasText: 'Field Kit (2)' })).toBeVisible();
    const ammo = page.locator('.control-row').filter({ has: page.getByText('Infinite ammo', { exact: true }) });
    // A Cheat Engine table can run now: its switch waits for its trainer.
    await expect(ammo.getByRole('checkbox', { name: 'Enable Infinite ammo' })).toBeDisabled();
    await expect(ammo).toHaveClass(/is-added/);

    // Favorites mix trainers: one from the store's trainer, one added.
    await ammo.getByRole('button', { name: 'Favorite Infinite ammo' }).click();
    await expect(ammo.getByRole('button', { name: 'Favorite Infinite ammo' })).toHaveAttribute('aria-pressed', 'true');
    await health(page).getByRole('button', { name: 'Favorite Unlimited Health' }).click();
    await expect(health(page).getByRole('button', { name: 'Favorite Unlimited Health' })).toHaveAttribute('aria-pressed', 'true');
    await page.getByLabel('Favorite controls only').check();
    await expect(pageNames(page)).toHaveCount(2);
    expect((await pageNames(page).allTextContents()).sort()).toEqual(['Infinite ammo', 'Unlimited Health']);
    const favorites = await page.evaluate(() => JSON.parse(localStorage.getItem('fixture-controls') || '{}').favorites);
    expect(favorites).toContain(modKey('field-kit', 1));
    await page.getByLabel('Favorite controls only').uncheck();

    await page.getByRole('button', { name: 'Show overlay', exact: true }).click();
    const overlay = await page.evaluate(() => (window as any).fixtureOverlay);
    expect(overlay.controls.length).toBeGreaterThan(0);
    expect(overlay.controls.some((control: any) => control.id.startsWith('mod:ark-survival-evolved_field-kit:'))).toBe(true);
  });

  test('Add a trainer checks a file first and adds it only after review', async ({ page }, testInfo) => {
    await installMods(page);
    await modsRegion(page).getByRole('button', { name: '+ Add trainer', exact: true }).click();
    const dialog = page.getByRole('dialog', { name: 'Add a trainer' });
    await expect(dialog.getByRole('button', { name: 'Choose file…' })).toBeFocused();
    // A refusal is explained and nothing is added.
    await page.evaluate(() => { (window as any).fixturePick = { ok: false, code: 'MOD_DLL_ALONE' }; });
    await dialog.getByRole('button', { name: 'Choose file…' }).click();
    await expect(dialog.getByRole('alert')).toContainText('A DLL can’t run by itself');
    await page.evaluate(() => { (window as any).fixturePick = { ok: false, code: 'CANCELLED' }; });
    await dialog.getByRole('button', { name: 'Choose folder…' }).click();
    await expect(dialog.locator('.add-mod-status')).toHaveText('');
    expect(await modCalls(page, 'pick')).toEqual([['pick', 'ark-survival-evolved', 'file'],
      ['pick', 'ark-survival-evolved', 'folder']]);

    await page.evaluate(() => { (window as any).fixturePick = undefined; });
    await dialog.getByRole('button', { name: 'Choose file…' }).click();
    const name = dialog.getByLabel('Name');
    await expect(name).toBeFocused();
    await expect(name).toHaveValue('Field Kit 2');
    await expect(dialog.locator('.add-mod-preview')).toContainText('Cheat Engine table');
    await expect(dialog.locator('.add-mod-preview')).toContainText('third-party · unreviewed');
    await expect(dialog.getByRole('list', { name: 'Controls in this trainer' })).toContainText('Infinite ammo');
    await expect(dialog.locator('.add-mod-warning').first()).toContainText('They run inside Cheat Engine');
    await page.screenshot({ path: testInfo.outputPath('add-mod.png') });
    await name.fill('   ');
    await dialog.getByRole('button', { name: 'Add trainer', exact: true }).click();
    await expect(dialog.getByRole('alert')).toHaveText('Use a name of 1 to 80 characters.');
    expect(await modCalls(page, 'add')).toEqual([]);
    await name.fill('My kit');
    await dialog.getByRole('button', { name: 'Add trainer', exact: true }).click();
    await expect(dialog).toHaveCount(0);
    expect(await modCalls(page, 'add')).toEqual([['add', '00000000-0000-4000-8000-000000000001', 'My kit']]);
    await expect(modCard(page, 'My kit')).toBeVisible();
    await expect(modsRegion(page).locator('.mod-packs-status')).toContainText('Added My kit.');
    await expect(page.getByRole('button', { name: 'More for My kit' })).toBeFocused();
  });

  test('text fields start their text at the edge; only a search with its icon leaves room for it', async ({ page }, testInfo) => {
    // .field input once took the search icon's 38px left padding, indenting every form field.
    const padding = (input: any) => input.evaluate((node: HTMLElement) => {
      const style = getComputedStyle(node);
      return { left: parseFloat(style.paddingLeft), right: parseFloat(style.paddingRight) };
    });
    const plain = async (input: any) => {
      const { left, right } = await padding(input);
      expect(left).toBe(right);
      expect(left).toBeLessThan(16);
    };
    await installMods(page);
    await modsRegion(page).getByRole('button', { name: '+ Add trainer', exact: true }).click();
    const dialog = page.getByRole('dialog', { name: 'Add a trainer' });
    await dialog.getByRole('button', { name: 'Choose file…' }).click();
    const name = dialog.getByLabel('Name');
    await expect(name).toHaveValue('Field Kit 2');
    await plain(name);
    await page.screenshot({ path: testInfo.outputPath('add-mod-name-padding.png') });
    await page.keyboard.press('Escape');
    await expect(dialog).toHaveCount(0);

    await page.getByRole('button', { name: 'Arrange', exact: true }).click();
    const setupName = page.getByLabel('Setup name');
    await expect(setupName).toBeVisible();
    await plain(setupName);
    await plain(page.getByLabel('Find a control'));
    await page.screenshot({ path: testInfo.outputPath('arrange-name-padding.png') });
    await page.getByRole('button', { name: 'Done', exact: true }).click();

    await page.evaluate(() => { location.hash = '#games'; });
    const search = page.getByLabel('Find a game');
    await expect(search).toBeVisible();
    expect(await search.evaluate((node: HTMLElement) => node.previousElementSibling?.tagName.toLowerCase())).toBe('svg');
    expect((await padding(search)).left).toBe(38);
    await page.screenshot({ path: testInfo.outputPath('library-search-padding.png') });
  });

  test('a file dropped on the game page opens Add a trainer with it', async ({ page }) => {
    await installMods(page);
    await page.evaluate(() => {
      const transfer = new DataTransfer();
      transfer.items.add(new File(['<CheatTable/>'], 'Dropped kit.CT'));
      const target = document.querySelector('.library-controls')!;
      target.dispatchEvent(new DragEvent('dragover', { dataTransfer: transfer, bubbles: true, cancelable: true }));
      target.dispatchEvent(new DragEvent('drop', { dataTransfer: transfer, bubbles: true, cancelable: true }));
    });
    const dialog = page.getByRole('dialog', { name: 'Add a trainer' });
    await expect(dialog.getByLabel('Name')).toHaveValue('Dropped kit');
    expect(await modCalls(page, 'drop')).toEqual([['drop', 'ark-survival-evolved', 'Dropped kit.CT']]);
    await dialog.getByRole('button', { name: 'Cancel', exact: true }).click();
    await expect(dialog).toHaveCount(0);
    expect(await modCalls(page, 'add')).toEqual([]);
  });

  test('set up, rename and remove added trainers from their cards', async ({ page }) => {
    await installMods(page);
    await modCard(page, 'Other').getByRole('button', { name: 'Set up Other.CT' }).click();
    await expect(modsRegion(page).locator('.mod-packs-status')).toContainText('Set up Other.');
    await expect(modCard(page, 'Other')).toContainText('third-party · unreviewed');
    await expect(page.getByRole('button', { name: 'More for Other' })).toBeFocused();

    const more = page.getByRole('button', { name: 'More for Field Kit' });
    await more.click();
    await expect(more).toHaveAttribute('aria-expanded', 'true');
    await modCard(page, 'Field Kit').getByRole('button', { name: 'Rename', exact: true }).click();
    const input = modsRegion(page).getByRole('textbox', { name: 'Display name of Field Kit' });
    await expect(input).toBeFocused();
    await input.fill('Ignored');
    await input.press('Escape');
    await expect(more).toBeFocused();
    expect(await modCalls(page, 'rename')).toEqual([]);
    await more.click();
    await modCard(page, 'Field Kit').getByRole('button', { name: 'Rename', exact: true }).click();
    await modsRegion(page).getByRole('textbox', { name: 'Display name of Field Kit' }).fill('Kit');
    await modsRegion(page).getByRole('textbox', { name: 'Display name of Field Kit' }).press('Enter');
    await expect(modCard(page, 'Kit')).toBeVisible();
    await expect(page.locator('.mod-panel .eyebrow', { hasText: /^Kit \(2\)$/ })).toBeVisible();
    await expect(page.getByRole('button', { name: 'More for Kit' })).toBeFocused();

    await page.getByRole('button', { name: 'More for Kit' }).click();
    await modCard(page, 'Kit').getByRole('button', { name: 'Remove', exact: true }).click();
    await expect(modCard(page, 'Kit')).toContainText('Its files are deleted from your Trainers folder.');
    await expect(modCard(page, 'Kit').getByRole('button', { name: 'Keep' })).toBeFocused();
    await modCard(page, 'Kit').getByRole('button', { name: 'Keep' }).click();
    await expect(modCard(page, 'Kit').getByRole('button', { name: 'Remove', exact: true })).toBeFocused();
    await modCard(page, 'Kit').getByRole('button', { name: 'Remove', exact: true }).click();
    await modCard(page, 'Kit').getByRole('button', { name: 'Remove now' }).click();
    await expect(modCard(page, 'Kit')).toHaveCount(0);
    // Only the other added trainer's Money remains.
    await expect(page.locator('.control-row').filter({ has: page.getByText('Money', { exact: true }) })).toHaveCount(1);
    await expect(modsRegion(page).locator('.mod-packs-status')).toHaveText('Removed Kit.');
    expect(await modCalls(page, 'remove')).toEqual([['remove', 'ark-survival-evolved', 'field-kit']]);

    await modsRegion(page).getByRole('button', { name: 'Open Trainers folder' }).click();
    expect(await modCalls(page, 'open-folder')).toEqual([['open-folder', 'ark-survival-evolved']]);
  });

  test('old Mods folder entries that were not moved are named once, with why', async ({ page }) => {
    await page.addInitScript(() => { (window as any).fixtureMigrationIssues = [
      { path: 'ark-survival-evolved/field-kit', code: 'MOD_EXISTS' },
      { path: 'ark-survival-evolved/odd\u0007name', code: 'MOD_PATH_UNSAFE' },
      { path: 'ark-survival-evolved/locked', code: 'MOD_WRITE_FAILED' },
      { path: '', code: 'MOD_EXISTS' }, { code: 'MOD_EXISTS' }]; });
    await installMods(page);
    const notice = modsRegion(page).locator('.mod-packs-migration');
    await expect(notice).toHaveCount(1);
    await expect(notice).toHaveText('Some trainers in the old Mods folder were not moved: '
      + 'ark-survival-evolved/field-kit (already in Trainers), ark-survival-evolved/oddname (its name can’t be used), '
      + 'ark-survival-evolved/locked (could not be moved).');
    // The section still lists the trainers that are there.
    await expect(modCard(page, 'Field Kit')).toBeVisible();
  });

  test('without migration issues the section shows no notice', async ({ page }) => {
    await installMods(page);
    await expect(modCard(page, 'Field Kit')).toBeVisible();
    await expect(modsRegion(page).locator('.mod-packs-migration')).toHaveCount(0);
  });

  test('the Trainers section fits a narrow window in the dark and light themes', async ({ page }, testInfo) => {
    await page.setViewportSize({ width: 360, height: 800 });
    await installMods(page);
    for (const theme of ['tweakloom', 'light']) {
      await page.evaluate((value: string) => { document.documentElement.dataset.tlTheme = value; }, theme);
      await page.getByRole('button', { name: 'More for Field Kit' }).click();
      await expect(modCard(page, 'Field Kit').getByRole('button', { name: 'Rename', exact: true })).toBeVisible();
      const overflow = await page.evaluate(() => document.scrollingElement!.scrollWidth - document.scrollingElement!.clientWidth);
      expect(overflow).toBeLessThanOrEqual(0);
      await modsRegion(page).screenshot({ path: testInfo.outputPath(`mods-narrow-${theme}.png`) });
      await page.getByRole('button', { name: 'More for Field Kit' }).click();
    }
  });
});

// Several trainers running together: a fake group trainer (schema 1 plus mods[] and
// each control's modId), as the native trainer group reports it. Nothing runs.
const installGroupTrainer = (page: any) => page.addInitScript(() => {
  const w = window as any;
  const cleanup = { required: false, restoration: 'unverified', engineStopped: false, pluginUnloaded: false,
    transportDisconnected: false, hostRetired: false };
  let snapshot: any = { schema: 1, revision: 1, generation: 0, phase: 'idle', step: null, titleId: null, variantId: null,
    ready: false, controls: [], error: null, cleanup: { required: false, restoration: 'unverified' }, mods: [] };
  const listeners = new Set<(value: any) => void>();
  w.fixtureTrainerCalls = [];
  w.fixtureSetFailures = [];
  w.fixtureStartFailure = null;
  const emit = (change: any) => {
    snapshot = { ...snapshot, ...change, revision: snapshot.revision + 1 };
    listeners.forEach(callback => callback(structuredClone(snapshot)));
    return structuredClone(snapshot);
  };
  const refuse = (message: string) => {
    const error: any = new Error(message);
    error.code = /\[TweakloomNative:([A-Z_]+)\]/.exec(message)![1];
    throw error;
  };
  w.tweakloomTrainer = {
    state: async () => structuredClone(snapshot),
    onChanged: (callback: any) => { listeners.add(callback); return () => listeners.delete(callback); },
    start: async (args: any) => {
      w.fixtureTrainerCalls.push({ kind: 'start', args });
      if (w.fixtureStartFailure) { const message = w.fixtureStartFailure; w.fixtureStartFailure = null; refuse(message); }
      const modId = args.modId === 'store-trainer' && args.engine ? 'added:store-trainer' : args.modId || 'store-trainer';
      const data = JSON.parse(document.getElementById('catalog-data')!.textContent!);
      const controls = args.modId ? (w.fixtureModControls[args.modId] || []).map((control: any) => ({ ...control, modId }))
        : data.mods[args.titleId].filter((row: any) => row[6].variantId === args.variantId)
          .map((row: any) => ({ id: row[6].id, name: row[0], type: row[2],
          value: null, requested: null, status: 'unknown', provenance: 'none', modId,
          ...(['number', 'value', 'slider'].includes(row[2]) ? { min: 1, max: 10, step: 0.5 } : {}) }));
      return emit({ titleId: args.titleId, variantId: args.variantId, phase: 'ready', ready: true,
        controls: [...snapshot.controls.filter((control: any) => control.modId !== modId), ...controls],
        mods: [...snapshot.mods.filter((mod: any) => mod.modId !== modId), { modId, engine: args.engine || 'trainerlib',
          generation: 1, phase: 'ready', step: null, ready: true, error: null, cleanup }] });
    },
    setValue: async (args: any) => {
      w.fixtureTrainerCalls.push({ kind: 'set', args });
      const failure = w.fixtureSetFailures.shift();
      if (failure) refuse(failure);
      return emit({ controls: snapshot.controls.map((control: any) => control.id === args.controlId
        ? { ...control, status: 'accepted', value: args.value, requested: null, provenance: 'engine-reported' } : control) });
    },
    stop: async (args?: any) => {
      w.fixtureTrainerCalls.push({ kind: 'stop', args: args ?? null });
      if (!args) return emit({ phase: 'closed', ready: false, controls: [], mods: [] });
      const mods = snapshot.mods.filter((mod: any) => mod.modId !== args.modId);
      return emit({ mods, controls: snapshot.controls.filter((control: any) => control.modId !== args.modId),
        ...(mods.length ? {} : { phase: 'closed', ready: false }) });
    },
  };
});
const trainerCalls = (page: any, kind: string) =>
  page.evaluate((kind: string) => (window as any).fixtureTrainerCalls.filter((call: any) => call.kind === kind)
    .map((call: any) => call.args), kind);
const addedRow = (page: any, name: string) => page.locator('.control-row.is-added')
  .filter({ has: page.getByText(name, { exact: true }) });

test.describe('Running trainers together', () => {
  test('an added Lua trainer runs after its one-time warning and stops on its own card', async ({ page }, testInfo) => {
    const errors: string[] = [];
    page.on('pageerror', error => errors.push(error.message));
    await installGroupTrainer(page);
    await installMods(page, { runnable: true });
    const card = modCard(page, 'Speed kit');
    await expect(card).toContainText('Lua trainer');
    const start = card.getByRole('button', { name: 'Start Speed kit' });
    await start.click();
    const warning = card.getByRole('group', { name: 'Run Speed kit?' });
    await expect(warning).toContainText('third-party code nobody has reviewed');
    await expect(warning).toContainText('Use it offline or in private sessions only.');
    await expect(warning.getByRole('button', { name: 'Run', exact: true })).toBeFocused();
    await page.screenshot({ path: testInfo.outputPath('run-warning.png') });
    await warning.getByRole('button', { name: 'Cancel' }).click();
    await expect(warning).toHaveCount(0);
    await expect(start).toBeFocused();
    expect(await trainerCalls(page, 'start')).toEqual([]);

    await start.click();
    await card.getByRole('group', { name: 'Run Speed kit?' }).getByRole('button', { name: 'Run', exact: true }).click();
    await expect(card.getByRole('button', { name: 'Stop Speed kit' })).toBeFocused();
    await expect(card.locator('.mod-pack-live')).toHaveText('Running');
    expect(await modCalls(page, 'acknowledge')).toEqual([['acknowledge', 'ark-survival-evolved', 'speed-kit', 'b'.repeat(64)]]);
    const [started] = await trainerCalls(page, 'start');
    expect(started).toMatchObject({ titleId: 'ark-survival-evolved', engine: 'own', modId: 'speed-kit' });
    expect(typeof started.variantId).toBe('string');

    // Its controls are live now; the store's trainer is not running, so its rows still wait for it.
    const god = addedRow(page, 'God mode');
    await god.getByRole('checkbox', { name: 'Enable God mode' }).click();
    expect((await trainerCalls(page, 'set')).at(-1)).toEqual({ controlId: modKey('speed-kit', 1), value: 1 });
    await expect(health(page)).toContainText('Needs trainer');

    await card.getByRole('button', { name: 'Stop Speed kit' }).click();
    expect((await trainerCalls(page, 'stop')).at(-1)).toEqual({ modId: 'speed-kit' });
    await expect(card.getByRole('button', { name: 'Start Speed kit' })).toBeVisible();
    // Accepted once: the next start asks nothing.
    await card.getByRole('button', { name: 'Start Speed kit' }).click();
    await expect(card.getByRole('button', { name: 'Stop Speed kit' })).toBeVisible();
    expect(await modCalls(page, 'review')).toHaveLength(2);
    expect(await trainerCalls(page, 'start')).toHaveLength(2);
    expect(errors).toEqual([]);
  });

  test('a start refused for changed files shows the warning again with what changed', async ({ page }) => {
    await installGroupTrainer(page);
    await installMods(page, { runnable: true, acknowledged: true });
    await page.evaluate(() => {
      (window as any).fixtureStartFailure = '[TweakloomNative:OWN_MOD_CHANGED] The mod files changed.';
      (window as any).fixtureReviewChanged = true;
    });
    const card = modCard(page, 'Speed kit');
    await card.getByRole('button', { name: 'Start Speed kit' }).click();
    const warning = card.getByRole('group', { name: 'Run Speed kit?' });
    await expect(warning).toContainText('Its files changed since you added it.');
    await warning.getByRole('button', { name: 'Run', exact: true }).click();
    await expect(card.locator('.mod-pack-live')).toHaveText('Running');
    expect(await trainerCalls(page, 'start')).toHaveLength(2);

    // Other refusals are said on the card, in plain words.
    await card.getByRole('button', { name: 'Stop Speed kit' }).click();
    await page.evaluate(() => {
      (window as any).fixtureStartFailure = '[TweakloomNative:OTHER_GAME_RUNNING] Another game is running mods.';
    });
    await card.getByRole('button', { name: 'Start Speed kit' }).click();
    await expect(card.getByRole('alert')).toHaveText('Trainers are running in another game. Stop them first.');
  });

  test('a value another trainer changes too asks first, and Run both anyway is a real choice', async ({ page }, testInfo) => {
    await installGroupTrainer(page);
    await installMods(page, { runnable: true, acknowledged: true });
    await page.getByRole('button', { name: 'Start trainer' }).click();
    await expect(page.locator('.mod-pack').first().locator('.mod-pack-live')).toHaveText('Running');
    const card = modCard(page, 'Speed kit');
    await card.getByRole('button', { name: 'Start Speed kit' }).click();
    await expect(card.locator('.mod-pack-live')).toHaveText('Running');
    const healthId = await health(page).getAttribute('data-control-id');
    const inUse = (holder: string) => page.evaluate((holder: string) => (window as any).fixtureSetFailures.push(
      '[TweakloomNative:IN_USE] Another running mod changes this too. [holder:' + holder + ']'), holder);

    // Holder is a switch: turn that off and use this.
    await inUse('store-trainer ' + healthId);
    const god = addedRow(page, 'God mode');
    await god.getByRole('checkbox', { name: 'Enable God mode' }).click();
    const conflict = god.getByRole('group', { name: 'Another trainer changes God mode' });
    await expect(conflict).toContainText('Also changed by the store’s trainer › Unlimited Health.');
    await expect(conflict.getByRole('button', { name: 'Turn that off and use this' })).toBeFocused();
    await expect(conflict.getByRole('button', { name: 'Run both anyway' })).toBeVisible();
    await expect(conflict.getByRole('button', { name: 'Cancel' })).toBeVisible();
    await page.screenshot({ path: testInfo.outputPath('same-value-choice.png') });
    await conflict.getByRole('button', { name: 'Turn that off and use this' }).click();
    await expect(conflict).toHaveCount(0);
    expect((await trainerCalls(page, 'set')).slice(-3)).toEqual([
      { controlId: modKey('speed-kit', 1), value: 1 }, { controlId: healthId, value: 0 },
      { controlId: modKey('speed-kit', 1), value: 1 }]);

    // Run both anyway sends share; with "Don't ask again" the next one goes straight through.
    await inUse('store-trainer ' + healthId);
    await god.getByRole('checkbox', { name: 'Enable God mode' }).click();
    await god.getByLabel('Don’t ask again for these two').check();
    await god.getByRole('button', { name: 'Run both anyway' }).click();
    expect((await trainerCalls(page, 'set')).at(-1)).toEqual({ controlId: modKey('speed-kit', 1), value: 0, share: true });
    await inUse('store-trainer ' + healthId);
    await god.getByRole('checkbox', { name: 'Enable God mode' }).click();
    await expect(god.getByRole('group', { name: 'Another trainer changes God mode' })).toHaveCount(0);
    expect((await trainerCalls(page, 'set')).slice(-2)).toEqual([
      { controlId: modKey('speed-kit', 1), value: 1 }, { controlId: modKey('speed-kit', 1), value: 1, share: true }]);

    // Holder control unknown: stop that trainer and use this; Cancel changes nothing.
    await inUse('store-trainer');
    const speed = addedRow(page, 'Run speed');
    await speed.getByLabel('Value for Run speed').fill('4');
    await speed.getByLabel('Value for Run speed').press('Enter');
    const other = speed.getByRole('group', { name: 'Another trainer changes Run speed' });
    await expect(other.getByRole('button', { name: 'Stop the store’s trainer and use this' })).toBeFocused();
    await other.getByRole('button', { name: 'Cancel' }).click();
    await expect(other).toHaveCount(0);
    await inUse('store-trainer');
    await speed.getByLabel('Value for Run speed').press('Enter');
    await speed.getByRole('button', { name: 'Stop the store’s trainer and use this' }).click();
    expect((await trainerCalls(page, 'stop')).at(-1)).toEqual({ modId: 'store-trainer' });
    expect((await trainerCalls(page, 'set')).at(-1)).toEqual({ controlId: modKey('speed-kit', 2), value: 4 });
    await expect(page.getByRole('button', { name: 'Start trainer' })).toBeEnabled();
  });

  test('a second DLL trainer asks first; the trainer panel stops only its own trainer', async ({ page }) => {
    await installGroupTrainer(page);
    await installMods(page, { runnable: true });
    await page.getByRole('button', { name: 'Start trainer' }).click();
    const card = modCard(page, 'Extra trainer');
    await card.getByRole('button', { name: 'Start Extra trainer' }).click();
    const warning = card.getByRole('group', { name: 'Run two DLL trainers?' });
    await expect(warning).toContainText('Tweakloom can’t check two DLL trainers against each other.');
    await expect(warning).toContainText('Extra trainer and the store’s trainer may change the same things or crash the game.');
    await expect(warning.getByRole('button', { name: 'Run both' })).toBeFocused();
    await warning.getByRole('button', { name: 'Run both' }).click();
    await expect(card.locator('.mod-pack-live')).toHaveText('Running');
    expect((await trainerCalls(page, 'start')).at(-1)).toMatchObject({ engine: 'trainerlib', modId: 'extra-trainer' });

    // Stop trainer stops only the store's trainer; the added trainer keeps running.
    await page.getByRole('button', { name: 'Stop trainer' }).click();
    expect((await trainerCalls(page, 'stop')).at(-1)).toEqual({ modId: 'store-trainer' });
    await expect(card.locator('.mod-pack-live')).toHaveText('Running');
    await expect(page.getByRole('button', { name: 'Start trainer' })).toBeEnabled();
  });

  test('the store’s trainer asks first when an added DLL trainer already runs', async ({ page }) => {
    await installGroupTrainer(page);
    await installMods(page, { runnable: true });
    const added = modCard(page, 'Extra trainer');
    await added.getByRole('button', { name: 'Start Extra trainer' }).click();
    await expect(added.locator('.mod-pack-live')).toHaveText('Running');
    const starts = await trainerCalls(page, 'start');
    expect(starts).toHaveLength(1);
    expect(starts[0]).toMatchObject({ engine: 'trainerlib', modId: 'extra-trainer' });

    const start = page.getByRole('button', { name: 'Start trainer', exact: true });
    const warning = page.locator('.trainer-panel').getByRole('group', { name: 'Run two DLL trainers?' });
    await start.click();
    await expect(warning).toContainText('The store’s trainer and Extra trainer may change the same things or crash the game.');
    await expect(warning.getByRole('button', { name: 'Run both' })).toBeFocused();
    expect(await trainerCalls(page, 'start')).toEqual(starts);
    await warning.getByRole('button', { name: 'Cancel', exact: true }).click();
    await expect(warning).toHaveCount(0);
    await expect(start).toBeFocused();
    expect(await trainerCalls(page, 'start')).toEqual(starts);

    await start.click();
    await warning.getByRole('button', { name: 'Run both' }).click();
    await expect(page.getByRole('button', { name: 'Stop trainer', exact: true })).toBeFocused();
    await expect(added.locator('.mod-pack-live')).toHaveText('Running');
    expect(await trainerCalls(page, 'start')).toEqual([...starts, {
      titleId: starts[0].titleId, variantId: starts[0].variantId,
    }]);
  });

  test('a legacy store-trainer folder starts and stops on its own card', async ({ page }) => {
    await installGroupTrainer(page);
    await installMods(page, { runnable: true, extraDllId: 'store-trainer' });
    await page.getByRole('button', { name: 'Start trainer', exact: true }).click();
    const extra = modCard(page, 'Extra trainer');
    await extra.getByRole('button', { name: 'Start Extra trainer' }).click();
    const warning = extra.getByRole('group', { name: 'Run two DLL trainers?' });
    await expect(warning).toContainText('Extra trainer and the store’s trainer');
    await warning.getByRole('button', { name: 'Run both' }).click();
    await expect(extra.locator('.mod-pack-live')).toHaveText('Running');
    expect((await trainerCalls(page, 'start')).at(-1)).toMatchObject({ engine: 'trainerlib', modId: 'store-trainer' });
    await addedRow(page, 'Extra jump').getByRole('checkbox', { name: 'Enable Extra jump' }).click();
    expect((await trainerCalls(page, 'set')).at(-1)).toEqual({ controlId: modKey('store-trainer', 1), value: 1 });
    await extra.getByRole('button', { name: 'Stop Extra trainer' }).click();
    expect((await trainerCalls(page, 'stop')).at(-1)).toEqual({ modId: 'added:store-trainer' });
    await expect(page.getByRole('button', { name: 'Stop trainer', exact: true })).toBeEnabled();
    await expect(extra.getByRole('button', { name: 'Start Extra trainer' })).toBeEnabled();
  });
});

test.describe('Cheat Engine tables and overlaps', () => {
  test('a Cheat Engine table starts in the owner’s Cheat Engine, which Tweakloom asks for when it is missing', async ({ page }) => {
    await installGroupTrainer(page);
    await installMods(page, { runnable: true, acknowledged: true });
    const card = modCard(page, 'Field Kit');
    await expect(card).toContainText('Cheat Engine will open and ask to run the Tweakloom script. Choose Yes.');
    await page.evaluate(() => { (window as any).fixtureStartFailure = '[TweakloomNative:CE_MISSING] Cheat Engine was not found.'; });
    await card.getByRole('button', { name: 'Start Field Kit' }).click();
    await expect(card.getByRole('alert')).toHaveText(
      'Tweakloom can’t find Cheat Engine. Install it from its official site, or choose where it is.');
    await page.evaluate(() => { (window as any).fixtureChooseCe = { ok: false, code: 'CE_MISSING' }; });
    await card.getByRole('button', { name: 'Choose Cheat Engine…' }).click();
    await expect(card.getByRole('alert')).toHaveText(
      'That is not Cheat Engine’s main program. Choose cheatengine-x86_64.exe in its folder.');
    await expect(card.getByRole('button', { name: 'Choose Cheat Engine…' })).toBeFocused();
    await page.evaluate(() => { (window as any).fixtureChooseCe = { ok: true }; });
    await card.getByRole('button', { name: 'Choose Cheat Engine…' }).click();
    await expect(card.locator('.mod-pack-live')).toHaveText('Running');
    expect((await trainerCalls(page, 'start')).at(-1)).toMatchObject({ engine: 'ce', modId: 'field-kit' });
    await expect(card.getByRole('button', { name: 'Choose Cheat Engine…' })).toHaveCount(0);
    await expect(card).not.toContainText('Cheat Engine will open');
    // A value entry can be frozen (Cheat Engine's freeze); a script entry is a switch.
    const money = page.locator('.control-row.is-added').filter({ has: page.getByText('Money', { exact: true }) })
      .filter({ has: page.getByRole('button', { name: 'Freeze Money' }) });
    await expect(money).toHaveCount(1);
    const ammo = page.locator('.control-row.is-added').filter({ has: page.getByText('Infinite ammo', { exact: true }) });
    await ammo.getByRole('checkbox', { name: 'Enable Infinite ammo' }).click();
    expect((await trainerCalls(page, 'set')).at(-1)).toEqual({ controlId: modKey('field-kit', 1), value: 1 });
  });

  test('Trainers says which controls of different trainers may change the same value, and which it cannot check', async ({ page }) => {
    await page.addInitScript(() => {
      const id = (mod: string, n: number) => `mod:ark-survival-evolved_${mod}:${n.toString(16).padStart(24, '0')}`;
      (window as any).fixtureOverlaps = { ok: true, unchecked: [{ modId: 'extra-trainer', reason: 'opaque' }], overlaps: [
        { kind: 'same', certainty: 'likely', a: { modId: 'speed-kit', controlId: id('speed-kit', 2), name: 'Run speed' },
          b: { modId: 'field-kit', controlId: id('field-kit', 2), name: 'Money' } },
        { kind: 'overlap', certainty: 'exact', a: { modId: 'field-kit', controlId: id('field-kit', 1), name: 'Infinite ammo' },
          b: { modId: 'speed-kit', controlId: id('speed-kit', 1), name: 'God mode' } }] };
    });
    await installMods(page, { runnable: true });
    const list = modsRegion(page).getByRole('list', { name: 'These might change the same value' });
    await expect(list.locator('li')).toHaveText([
      'Speed kit › Run speed and Field Kit › Money probably change the same value.',
      'Field Kit › Infinite ammo and Speed kit › God mode change overlapping memory.']);
    await expect(modCard(page, 'Extra trainer')).toContainText('Tweakloom can’t check what it changes.');
    expect(await modCalls(page, 'overlaps')).toContainEqual(['overlaps', 'ark-survival-evolved']);
  });
});

test.describe('Programs that run on their own', () => {
  test('a launch-only program opens from its card after its warning, and says it can’t be undone', async ({ page }) => {
    await installMods(page, { runnable: true });
    const card = modCard(page, 'Helper');
    await expect(card).toContainText('Runs on its own. Tweakloom can’t see or undo what it does. Close it and restart the game to undo.');
    await expect(card).not.toContainText('controls');
    await card.getByRole('button', { name: 'Open Helper' }).click();
    const warning = card.getByRole('group', { name: 'Run Helper?' });
    await expect(warning).toContainText('It runs on its own with your permissions on this PC. Tweakloom can’t see or undo what it does.');
    expect(await modCalls(page, 'launch')).toEqual([]);
    await warning.getByRole('button', { name: 'Run', exact: true }).click();
    await expect(card.locator('.mod-pack-live')).toHaveText('Opened');
    expect(await modCalls(page, 'launch')).toEqual([['launch', 'ark-survival-evolved', 'helper']]);
    await expect(card.getByRole('button', { name: 'Open Helper' })).toBeFocused();

    // Changed since it was accepted: the warning comes back. Windows refusing is said plainly.
    await page.evaluate(() => { (window as any).fixtureLaunch = [{ ok: false, code: 'LAUNCH_CHANGED' },
      { ok: false, code: 'LAUNCH_FAILED' }, { ok: true, method: 'shell' }]; });
    await card.getByRole('button', { name: 'Open Helper' }).click();
    await expect(card.getByRole('group', { name: 'Run Helper?' })).toBeVisible();
    await card.getByRole('group', { name: 'Run Helper?' }).getByRole('button', { name: 'Run', exact: true }).click();
    await expect(card.getByRole('alert')).toHaveText('Windows did not start this program.');
    await card.getByRole('button', { name: 'Open Helper' }).click();
    await expect(card.locator('.mod-pack-live')).toHaveText('Opened through Windows');
    await expect(card.getByRole('alert')).toHaveCount(0);
  });
});

test.describe('Sharing and copying trainers', () => {
  test('Make my copy, Show files and Export… from a trainer’s card; a copy stays third-party', async ({ page }) => {
    await installMods(page);
    await page.getByRole('button', { name: 'More for Field Kit' }).click();
    await modCard(page, 'Field Kit').getByRole('button', { name: 'Make my copy' }).click();
    const copy = modCard(page, 'Field Kit \\(my copy\\)');
    // Your copy is editable, and still says whose code it is.
    await expect(copy.locator('.control-origin')).toHaveText('Editable · copy of Field Kit (third-party)');
    await expect(copy).not.toContainText('Based on Field Kit.');
    await expect(modsRegion(page).locator('.mod-packs-status')).toHaveText(
      'Made your copy: Field Kit (my copy). Choose Show files on its card to edit it.');
    await expect(page.getByRole('button', { name: 'More for Field Kit (my copy)' })).toBeFocused();
    await expect(page.locator('.mod-panel .eyebrow', { hasText: 'Field Kit (my copy) (2)' })).toBeVisible();

    await page.getByRole('button', { name: 'More for Field Kit (my copy)' }).click();
    await copy.getByRole('button', { name: 'Show files' }).click();
    expect(await modCalls(page, 'open-folder')).toEqual([['open-folder', 'ark-survival-evolved', 'field-kit-my-copy']]);
    await page.getByRole('button', { name: 'More for Field Kit (my copy)' }).click();
    await copy.getByRole('button', { name: 'Export…' }).click();
    await expect(modsRegion(page).locator('.mod-packs-status')).toHaveText(
      'Exported Field Kit (my copy) to a file. Add it with + Add trainer on another PC.');
    // A cancelled save says nothing.
    await page.evaluate(() => { (window as any).fixtureExport = { ok: false, code: 'CANCELLED' }; });
    await page.getByRole('button', { name: 'More for Field Kit (my copy)' }).click();
    await copy.getByRole('button', { name: 'Export…' }).click();
    await expect(modsRegion(page).locator('.mod-packs-status')).toHaveText('');
    expect(await modCalls(page, 'export')).toHaveLength(2);
  });

  test('a shared trainer file is previewed as third-party and says what it was based on', async ({ page }) => {
    await installMods(page);
    await page.evaluate(() => {
      (window as any).fixturePick = { ok: true, token: '00000000-0000-4000-8000-000000000003', preview: {
        format: 'cheat-engine-table', name: 'Friend kit', origin: 'third-party', fileCount: 1, bytes: 900,
        sha256: 'c'.repeat(64), warnings: [], hosting: null, shared: true, basedOn: 'Field Kit',
        controls: [{ name: 'Infinite ammo', kind: 'toggle' }] } };
    });
    await modsRegion(page).getByRole('button', { name: '+ Add trainer', exact: true }).click();
    const dialog = page.getByRole('dialog', { name: 'Add a trainer' });
    await expect(dialog).toContainText('a shared .tweakloom-mod file');
    await dialog.getByRole('button', { name: 'Choose file…' }).click();
    await expect(dialog.locator('.add-mod-shared')).toHaveText(
      'From a shared trainer file. It stays third-party, whoever shared it. Based on Field Kit.');
    await expect(dialog.locator('.add-mod-preview')).toContainText('third-party · unreviewed');
  });
});

test.describe('Code-first Lua trainers', () => {
  test('problems show with their line numbers, and a save while running asks for a restart', async ({ page }) => {
    await installGroupTrainer(page);
    await installMods(page, { runnable: true, acknowledged: true });
    expect(await modCalls(page, 'watch')).toContainEqual(['watch', 'ark-survival-evolved']);
    const card = modCard(page, 'Speed kit');
    await card.getByRole('button', { name: 'Start Speed kit' }).click();
    await expect(card.locator('.mod-pack-live')).toHaveText('Running');

    // Saved while running: it keeps running as started and says so.
    await page.evaluate(() => (window as any).fixtureModsChanged({ titleId: 'ark-survival-evolved', modId: 'speed-kit' }));
    await expect(card).toContainText('Changed while running. Stop and start it again to use the new version.');
    await card.getByRole('button', { name: 'Stop Speed kit' }).click();
    await expect(card).not.toContainText('Changed while running');

    // Saved with a mistake: the card lists each problem with its line, and Start waits for a fix.
    await page.evaluate(() => {
      (window as any).fixtureModStatus = { 'speed-kit': { status: 'problems', problems: [
        { line: 3, code: 'syntax', message: "'=' expected near 'speed'" }, { line: null, code: 'problem', message: 'no controls' }] } };
      (window as any).fixtureModsChanged({ titleId: 'ark-survival-evolved', modId: 'speed-kit' });
    });
    await expect(card.getByRole('alert')).toHaveText('Its Lua has problems. Fix them in its file:');
    await expect(card.locator('.mod-problems li')).toHaveText(["line 3: '=' expected near 'speed'", 'no controls']);
    await expect(card.getByRole('button', { name: 'Start Speed kit' })).toBeDisabled();

    // Adding a Lua file with problems says where they are.
    await page.evaluate(() => { (window as any).fixturePick = { ok: false, code: 'MOD_LUA_PROBLEMS',
      problems: [{ line: 1, code: 'syntax', message: 'unexpected symbol' }] }; });
    await modsRegion(page).getByRole('button', { name: '+ Add trainer', exact: true }).click();
    const dialog = page.getByRole('dialog', { name: 'Add a trainer' });
    await dialog.getByRole('button', { name: 'Choose file…' }).click();
    await expect(dialog.getByRole('alert')).toHaveText('This Lua trainer has problems. Fix them in its file, then try again:');
    await expect(dialog.locator('.mod-problems li')).toHaveText(['line 1: unexpected symbol']);
  });
});

test.describe('Editable titles', () => {
  const status = (page: any) => modsRegion(page).locator('.mod-packs-status');

  test('your copy is titled in place and in its mod.json; a trainer you didn’t make keeps a display name', async ({ page }) => {
    await installMods(page);
    await page.getByRole('button', { name: 'More for Field Kit' }).click();
    await modCard(page, 'Field Kit').getByRole('button', { name: 'Make my copy' }).click();
    const copyTitle = modsRegion(page).getByRole('button', { name: 'Field Kit (my copy), edit title' });
    await copyTitle.click();
    const field = modsRegion(page).getByRole('textbox', { name: 'Title of Field Kit (my copy)' });
    await expect(field).toBeFocused();
    await field.fill('Kit B');
    await field.press('Enter');
    await expect(modsRegion(page).getByRole('button', { name: 'Kit B, edit title' })).toBeFocused();
    await expect(status(page)).toHaveText('Renamed to Kit B.');
    expect(await modCalls(page, 'rename')).toEqual([['rename', 'ark-survival-evolved', 'field-kit-my-copy', 'Kit B']]);
    const copy = modCard(page, 'Kit B');
    await expect(copy.locator('.control-origin')).toHaveText('Editable · copy of Field Kit (third-party)');
    await copy.getByRole('button', { name: 'Open file', exact: true }).click();
    await expect(status(page)).toHaveText('Opened Kit B’s mod.json, where its title is kept.');
    expect(await modCalls(page, 'open-mod-file')).toEqual([['open-mod-file', 'ark-survival-evolved', 'field-kit-my-copy']]);
    await page.getByRole('button', { name: 'More for Kit B' }).click();
    await expect(copy.getByRole('button', { name: 'Rename', exact: true })).toHaveCount(0);

    // A trainer you didn't make: its title is not a button, and Rename says it is only the name shown here.
    const theirs = modCard(page, 'Field Kit');
    await expect(theirs.locator('.control-origin')).toHaveText('third-party · unreviewed');
    await expect(theirs.getByRole('button', { name: 'Field Kit, edit title' })).toHaveCount(0);
    await expect(theirs.getByRole('button', { name: 'Open file', exact: true })).toHaveCount(0);
    await page.getByRole('button', { name: 'More for Field Kit' }).click();
    await expect(theirs.getByRole('button', { name: 'Rename', exact: true }))
      .toHaveAttribute('title', 'Changes the name Tweakloom shows for it. Its files stay as they are.');
  });
});

test.describe('Arrange', () => {
  const arrangeNames = (page: any) => page.locator('.mod-panel .arrange-row .mod-name');
  const arrangeIds = (page: any) => page.locator('.mod-panel .arrange-row')
    .evaluateAll((rows: any[]) => rows.map(row => row.dataset.controlId));

  test('reorders by keyboard or drag, starts and names sections, hides and shows; the page and overlay follow', async ({ page }, testInfo) => {
    const errors: string[] = [];
    page.on('pageerror', error => errors.push(error.message));
    await expect(page.getByRole('button', { name: 'Edit mod' })).toHaveCount(0);
    const arrange = page.getByRole('button', { name: 'Arrange', exact: true });
    await expect(arrange).toHaveAttribute('aria-pressed', 'false');
    await arrange.click();
    await expect(arrange).toHaveAttribute('aria-pressed', 'true');
    await expect(page.getByRole('button', { name: 'Done', exact: true })).toBeFocused();
    await expect(arrangeNames(page)).toHaveText(['Movement Speed', 'Item Spawn Multiplier', 'Unlimited Health']);
    await expect(page.getByLabel('Find a control')).toBeDisabled();

    // Keyboard: past a section's edge the control joins the next section; focus stays on its handle.
    const health = page.getByRole('button', { name: 'Move Unlimited Health' });
    await health.focus();
    await health.press('ArrowUp');
    await expect(health).toBeFocused();
    await health.press('ArrowUp');
    await expect(arrangeNames(page)).toHaveText(['Movement Speed', 'Unlimited Health', 'Item Spawn Multiplier']);
    await expect(health).toBeFocused();
    await expect(page.locator('.arrange-status')).toHaveText('Moved Unlimited Health.');

    // Drag with the pointer: dropped on the lower half of a row, it lands after it.
    const drag = async (name: string, to: any, fraction: number) => {
      const from = (await page.getByRole('button', { name: 'Move ' + name }).boundingBox())!;
      const box = (await to.boundingBox())!;
      await page.mouse.move(from.x + from.width / 2, from.y + from.height / 2);
      await page.mouse.down();
      await page.mouse.move(from.x + from.width / 2, box.y + box.height * fraction, { steps: 6 });
      await page.mouse.up();
    };
    await drag('Movement Speed', page.locator('.mod-panel .arrange-row').filter({ hasText: 'Item Spawn Multiplier' }), 0.8);
    await expect(arrangeNames(page)).toHaveText(['Unlimited Health', 'Item Spawn Multiplier', 'Movement Speed']);
    await expect(page.getByRole('button', { name: 'Move Movement Speed' })).toBeFocused();
    // A small wobble is a click, not a move.
    const own = (await page.getByRole('button', { name: 'Move Movement Speed' }).boundingBox())!;
    await page.mouse.move(own.x + 8, own.y + 8);
    await page.mouse.down();
    await page.mouse.move(own.x + 8, own.y + 10);
    await page.mouse.up();
    await expect(arrangeNames(page)).toHaveText(['Unlimited Health', 'Item Spawn Multiplier', 'Movement Speed']);

    // A new section starts with a control and is named in place; a section renames by its name.
    await page.getByRole('button', { name: 'Start a new section with Movement Speed' }).click();
    const input = page.getByRole('textbox', { name: 'Name of section New section' });
    await expect(input).toBeFocused();
    await input.fill('Movement');
    await input.press('Enter');
    await expect(page.getByRole('button', { name: 'Rename section Movement' })).toBeFocused();
    const firstSection = page.locator('.mod-panel .arrange-section-name').first();
    await firstSection.click();
    const rename = page.locator('.mod-panel .arrange-section-input');
    await rename.fill('Ignored');
    await rename.press('Escape');
    await expect(rename).toHaveCount(0);
    await firstSection.click();
    await page.locator('.mod-panel .arrange-section-input').fill('Survival');
    await page.locator('.mod-panel .arrange-section-input').press('Enter');
    await expect(page.locator('.mod-panel .arrange-section-name')).toHaveText(['Survival (2)', 'Movement (1)']);

    // The eye hides from the page and overlay; the row stays here while arranging.
    const eye = page.getByRole('button', { name: 'Show Item Spawn Multiplier on the game page' });
    await expect(eye).toHaveAttribute('aria-pressed', 'true');
    await eye.click();
    await expect(eye).toHaveAttribute('aria-pressed', 'false');
    await expect(eye).toBeFocused();
    await expect(page.locator('.mod-panel .arrange-row.is-hidden')).toContainText('Item Spawn Multiplier');

    // The setup's name.
    const setupName = page.getByLabel('Setup name');
    await setupName.fill('My ARK');
    await setupName.press('Enter');
    await expect(page.locator('.mod-project h2')).toHaveText('My ARK');
    await page.screenshot({ path: testInfo.outputPath('arrange.png') });
    const order = await arrangeIds(page);
    const layouts = await page.evaluate(() => (window as any).tweakloomControls.layouts());
    expect(layouts.games['ark-survival-evolved'].setup.sections.map((section: any) => section.label)).toEqual(['Survival', 'Movement']);

    await page.getByRole('button', { name: 'Done', exact: true }).click();
    await expect(arrange).toBeFocused();
    await expect(arrange).toHaveAttribute('aria-pressed', 'false');
    await expect(pageNames(page)).toHaveText(['Unlimited Health', 'Movement Speed']);
    await expect(page.locator('.mod-panel > .eyebrow')).toHaveText(['Survival (1)', 'Movement (1)']);
    await page.getByRole('button', { name: 'Show overlay', exact: true }).click();
    const overlay = await page.evaluate(() => (window as any).fixtureOverlay);
    expect(overlay.controls.map((control: any) => control.id)).toEqual(order);

    // Dropped on a section's name, a control goes first in that section.
    await arrange.click();
    await drag('Unlimited Health', page.getByRole('button', { name: 'Rename section Movement' }), 0.5);
    await expect(page.locator('.mod-panel .arrange-section-name')).toHaveText(['Survival (1)', 'Movement (2)']);
    await expect(arrangeNames(page)).toHaveText(['Item Spawn Multiplier', 'Unlimited Health', 'Movement Speed']);

    // Restore the original order; saved values and names stay.
    await page.getByRole('button', { name: 'Restore original order' }).click();
    await expect(page.locator('.arrange-status')).toHaveText('Restored the original order. Saved values stay.');
    await expect(page.getByRole('button', { name: 'Restore original order' })).toBeDisabled();
    expect(errors).toEqual([]);
  });

  test('without the layout store it still hides and names, and says the order needs a newer Tweakloom', async ({ page }) => {
    await page.evaluate(() => localStorage.setItem('fixture-no-layouts', '1'));
    await page.reload();
    await expect(page.locator('#page-title')).toHaveText('ARK: Survival Evolved');
    await page.getByRole('button', { name: 'Arrange', exact: true }).click();
    await expect(page.getByRole('button', { name: 'Move Movement Speed' })).toBeDisabled();
    await page.getByRole('button', { name: 'Show Movement Speed on the game page' }).click();
    await expect(page.getByRole('button', { name: 'Show Movement Speed on the game page' })).toHaveAttribute('aria-pressed', 'false');
    await page.getByRole('button', { name: 'Done', exact: true }).click();
    await expect(pageNames(page)).not.toContainText(['Movement Speed']);
    await page.evaluate(() => localStorage.removeItem('fixture-no-layouts'));
  });

  test('fits a narrow window in the dark and light themes', async ({ page }, testInfo) => {
    await page.setViewportSize({ width: 360, height: 800 });
    await page.getByRole('button', { name: 'Arrange', exact: true }).click();
    for (const theme of ['tweakloom', 'light']) {
      await page.evaluate((value: string) => { document.documentElement.dataset.tlTheme = value; }, theme);
      const overflow = await page.evaluate(() => document.scrollingElement!.scrollWidth - document.scrollingElement!.clientWidth);
      expect(overflow).toBeLessThanOrEqual(0);
      for (const name of await arrangeNames(page).all())
        expect((await name.boundingBox())!.height).toBeLessThan(60);
      await page.screenshot({ path: testInfo.outputPath(`arrange-narrow-${theme}.png`), fullPage: true });
    }
  });
});
