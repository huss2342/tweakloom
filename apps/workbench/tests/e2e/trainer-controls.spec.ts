import { test, expect, type Page } from '@playwright/test';
import { execFileSync } from 'node:child_process';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { fixtureTempDirectory } from '../fixture-temp.cjs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';

// Real Chromium, generated fictional catalog, authored preload fixtures only.
// No native controller/component/game is executed by these tests.
let fixture: string;
const errors = new WeakMap<Page, string[]>();
test.use({ launchOptions: { args: ['--mute-audio'] } });
test.beforeEach(async ({ page }) => {
  const found: string[] = []; errors.set(page, found);
  page.on('pageerror', error => found.push(error.message));
});
test.afterEach(async ({ page }) => { expect(errors.get(page)).toEqual([]); });
test.beforeAll(async () => {
  fixture = await mkdtemp(path.join(fixtureTempDirectory(), 'tweakloom-trainer-'));
  execFileSync('python', ['tests/render-controls-fixture.py', fixture]);
  const file = path.join(fixture, '.workbench/mirror-catalog/browser.html');
  const html = await readFile(file, 'utf8');
  await writeFile(file, html.replace(/(<script type="application\/json" id="catalog-data">)([\s\S]*?)(<\/script>)/,
    (_, before, json, after) => {
      const data = JSON.parse(json);
      for (const [name, type] of [['Refill Supplies', 'button'], ['Jump Height', 'slider'], ['Gravity', 'number']])
        data.mods['ark-survival-evolved'].push([name, 'fixture actions', type, '', '', false,
          { id: 'ref:fixture-' + type, variantId: '1', defaultShortcuts: [] }]);
      return before + JSON.stringify(data) + after;
    }));
});
test.afterAll(async () => { if (fixture) await rm(fixture, { recursive: true, force: true }); });

async function open(page: Page, trainer = true) {
  await page.addInitScript(({ trainer }) => {
    const w = window as any;
    const listeners = new Set<any>(), changes = new Set<any>();
    let prefs = { schema: 1, revision: 0, favorites: [] as string[], shortcuts: {} as any,
      variants: {} as any, overlay: { shortcut: 'Control+Shift+O', opacity: 0.92,
        alwaysOnTop: true, favoritesOnly: false } };
    let native: any = { schema: 1, revision: 0, phase: 'idle', titleId: null, variantId: null,
      ready: false, controls: [], cleanup: { required: false, restoration: 'unverified' }, error: null };
    const calls: any[] = [];
    let resolveStop: any, resolveLaunch: any;
    const emit = (patch: any) => {
      native = { ...native, ...patch, revision: patch.revision ?? native.revision + 1 };
      for (const callback of changes) callback(structuredClone(native));
      return structuredClone(native);
    };
    const repeatListeners = new Set<any>();
    let repeat: any = { schema: 1, revision: 0, generation: 0, titleId: null, variantId: null, controls: [] };
    w.fixtureRepeat = {
      emit: (patch: any) => {
        repeat = { ...repeat, ...patch, revision: patch.revision ?? repeat.revision + 1 };
        for (const callback of repeatListeners) callback(structuredClone(repeat));
      },
      listenerCount: () => repeatListeners.size,
    };
    w.fixtureTrainer = { calls, overlayFailure: '', launchMode: 'ok', finishLaunch: () => resolveLaunch?.(), setMode: 'pending', stopMode: 'ok', startMode: 'ok', emit,
      listenerCount: () => listeners.size + changes.size,
      get: () => structuredClone(native),
      finishStop: () => resolveStop?.(),
      control: (name: string, patch: any) => emit({ controls: native.controls.map((control: any) =>
        control.name === name ? { ...control, ...patch } : control) }),
      observe: (value: number, status = 'accepted', revision?: number) => {
        const controls = native.controls.map((control: any) => control.type === 'toggle'
          ? { ...control, value, status, provenance: 'engine-reported' } : control);
        return emit({ controls, ...(revision === undefined ? {} : { revision }) });
      } };
    w.tweakloomControls = {
      preferences: async () => structuredClone(prefs),
      onChanged: (callback: any) => { listeners.add(callback); return () => listeners.delete(callback); },
      update: async (command: any) => {
        calls.push({ kind: 'prefs', args: structuredClone(command) });
        if (command.kind === 'variant') prefs.variants[command.titleId] = command.value;
        if (command.kind === 'favorite') prefs.favorites = command.value
          ? [...new Set([...prefs.favorites, command.id])] : prefs.favorites.filter(id => id !== command.id);
        if (command.kind === 'shortcut') prefs.shortcuts[command.id] = command.value;
        if (command.kind === 'auto-repeat') {
          // Older saved preferences have no autoRepeat field until first use.
          const autoRepeat = { ...((prefs as any).autoRepeat || {}) };
          if (command.value === null) delete autoRepeat[command.id];
          else autoRepeat[command.id] = command.value;
          (prefs as any).autoRepeat = autoRepeat;
        }
        prefs.revision++;
        for (const callback of listeners) callback(structuredClone(prefs));
        return structuredClone(prefs);
      },
      showOverlay: async (context: any) => {
        calls.push({ kind: 'overlay', args: context });
        // Shape of an ipcRenderer.invoke rejection carrying a fixed native code.
        if (w.fixtureTrainer.overlayFailure) throw new Error("Error invoking remote method 'tweakloom:controls:show-overlay': "
          + 'Error: [TweakloomOverlay:' + w.fixtureTrainer.overlayFailure + ']');
        return { shortcutRegistered: true };
      },
      autoRepeatState: async () => structuredClone(repeat),
      onAutoRepeatChanged: (callback: any) => { repeatListeners.add(callback); return () => repeatListeners.delete(callback); },
    };
    if (trainer) w.tweakloomTrainer = {
      state: async () => structuredClone(native),
      onChanged: (callback: any) => { changes.add(callback); return () => changes.delete(callback); },
      startGame: async (args: any) => {
        calls.push({ kind: 'launch', args });
        if (w.fixtureTrainer.launchMode === 'hold') await new Promise(resolve => { resolveLaunch = resolve; });
        if (w.fixtureTrainer.launchMode === 'fail') throw new Error('[TweakloomNative:GAME_LAUNCH_FAILED] Steam could not open the game. Open Steam and try again.');
        return { status: 'requested' };
      },
      start: async (args: any) => {
        calls.push({ kind: 'start', args });
        if (w.fixtureTrainer.startMode === 'fail') throw Object.assign(new Error('Fixture start rejected'), { code: 'GAME_NOT_RUNNING' });
        const data = JSON.parse(document.getElementById('catalog-data')!.textContent!);
        const controls = data.mods[args.titleId].filter((row: any) => row[6].variantId === args.variantId)
          .map((row: any) => ({ id: row[6].id, name: row[0], type: row[2], value: null,
            requested: null, status: 'unknown', provenance: 'none',
            ...(['value', 'slider'].includes(row[2]) ? { min: 1, max: 10, step: 0.5 } : {}) }));
        return emit({ ...args, phase: 'ready', ready: true, controls, error: null });
      },
      setValue: async (args: any) => {
        calls.push({ kind: 'set', args });
        if (w.fixtureTrainer.setMode === 'fail') throw new Error('Fixture set rejected');
        return emit({ controls: native.controls.map((control: any) => control.id === args.controlId
          ? { ...control, status: 'pending', requested: args.value } : control) });
      },
      stop: async () => {
        calls.push({ kind: 'stop' });
        if (w.fixtureTrainer.stopMode === 'fail') throw new Error('Fixture cleanup failed');
        if (w.fixtureTrainer.stopMode === 'hold') await new Promise(resolve => { resolveStop = resolve; });
        if (w.fixtureTrainer.stopMode === 'cleanup') return emit({ phase: 'cleanup-required', ready: false,
          cleanup: { required: true, restoration: 'unverified' } });
        return emit({ phase: 'closed', ready: false, controls: [], cleanup: { required: false, restoration: 'unverified' } });
      },
    };
  }, { trainer });
  await page.goto(pathToFileURL(path.join(fixture, '.workbench/mirror-catalog/browser.html')).href
    + '#game%3Aark-survival-evolved');
  await expect(page.getByRole('button', { name: 'Favorite Unlimited Health', exact: true })).toBeEnabled();
}
const health = (page: Page) => page.locator('.control-row').filter({ has: page.locator('.mod-name', { hasText: /^Unlimited Health$/ }) });
const toggle = (page: Page) => health(page).getByRole('checkbox', { name: 'Enable Unlimited Health', exact: true });
async function start(page: Page) {
  await page.getByRole('button', { name: 'Start trainer', exact: true }).click();
  await expect(toggle(page)).toBeEnabled();
  await expect(page.getByRole('button', { name: 'Start trainer', exact: true })).toBeDisabled();
  await expect(page.getByRole('button', { name: 'Stop trainer', exact: true })).toBeFocused();
}

test('no optimistic value: pending/accepted and failed request preserve native state and focus', async ({ page }) => {
  await open(page);
  await expect(toggle(page)).toHaveAttribute('aria-checked', 'mixed');
  await expect(toggle(page)).toBeDisabled();
  await expect(page.locator('.compatibility-note')).toHaveText('Compatibility unverified');
  await start(page);
  await expect(page.locator('.trainer-phase')).toHaveText('Trainer connected');
  await expect(toggle(page)).toHaveText('Outcome unknown');
  await toggle(page).click();
  await expect(toggle(page)).toBeDisabled();
  await expect(toggle(page)).toHaveAttribute('aria-checked', 'mixed');
  await page.evaluate(() => (window as any).fixtureTrainer.observe(1));
  await expect(toggle(page)).toHaveText('On');
  await expect(toggle(page)).toHaveAttribute('aria-checked', 'true');
  await expect(toggle(page)).toBeFocused();
  await page.evaluate(() => { (window as any).fixtureTrainer.setMode = 'fail'; });
  await toggle(page).click();
  await expect(toggle(page)).toBeEnabled();
  await expect(toggle(page)).toHaveAttribute('aria-checked', 'true');
  await expect(page.locator('.trainer-feedback')).toContainText('could not');
  await expect(page.locator('.compatibility-note')).toHaveText('Compatibility unverified');
});

test('stale revisions, wrong title/store and unknown IDs cannot enable controls', async ({ page }) => {
  await open(page); await start(page);
  await page.evaluate(() => (window as any).fixtureTrainer.observe(1));
  const revision = await page.evaluate(() => (window as any).fixtureTrainer.get().revision);
  await page.evaluate(rev => (window as any).fixtureTrainer.observe(0, 'accepted', rev - 1), revision);
  await expect(toggle(page)).toHaveAttribute('aria-checked', 'true');
  let nextRevision = revision + 10;
  for (const patch of [{ titleId: 'other-title' }, { titleId: 'ark-survival-evolved', variantId: '30946' },
    { variantId: '1', controls: [{ id: 'ref:unknown', name: 'Unlimited Health', type: 'toggle',
      value: 1, requested: null, status: 'accepted', provenance: 'engine-reported' }] }]) {
    await page.evaluate(({ patch, revision }) => (window as any).fixtureTrainer.emit({ ...patch, revision }),
      { patch, revision: nextRevision++ });
    await expect(toggle(page)).toBeDisabled();
  }
});

test('store change waits successful stop before selection and preferences', async ({ page }) => {
  await open(page); await start(page);
  await page.evaluate(() => { (window as any).fixtureTrainer.stopMode = 'hold'; });
  await page.getByLabel('Game store', { exact: true }).selectOption('30946');
  await expect(page.getByLabel('Game store', { exact: true })).toHaveValue('1');
  expect(await page.evaluate(() => (window as any).fixtureTrainer.calls.filter((c: any) => c.kind === 'prefs'))).toHaveLength(0);
  await page.evaluate(() => (window as any).fixtureTrainer.finishStop());
  await expect(page.getByLabel('Game store', { exact: true })).toHaveValue('30946');
  const calls = await page.evaluate(() => (window as any).fixtureTrainer.calls.map((c: any) => c.kind));
  expect(calls).toEqual(['start', 'stop', 'prefs']);
  await expect(toggle(page)).toBeDisabled();
});

test('failed or unresolved cleanup preserves selected store and preferences', async ({ page }) => {
  await open(page); await start(page);
  for (const mode of ['fail', 'cleanup']) {
    await page.evaluate(mode => { (window as any).fixtureTrainer.stopMode = mode; }, mode);
    await page.getByLabel('Game store', { exact: true }).selectOption('30946');
    await expect(page.getByLabel('Game store', { exact: true })).toHaveValue('1');
    await expect(page.locator('.trainer-feedback')).toContainText('store');
    expect(await page.evaluate(() => (window as any).fixtureTrainer.calls.filter((c: any) => c.kind === 'prefs'))).toHaveLength(0);
  }
});

test('stop/disconnect clears controls and another title never silently starts or stops', async ({ page }) => {
  await open(page); await start(page);
  await page.evaluate(() => (window as any).fixtureTrainer.observe(1));
  await page.evaluate(() => { location.hash = 'game%3Ademo-game'; });
  await expect(page.locator('#page-title')).toHaveText('Demo Game');
  expect(await page.evaluate(() => (window as any).fixtureTrainer.calls.map((c: any) => c.kind))).toEqual(['start']);
  await page.evaluate(() => { location.hash = 'game%3Aark-survival-evolved'; });
  await expect(toggle(page)).toHaveAttribute('aria-checked', 'true');
  await page.evaluate(() => (window as any).fixtureTrainer.emit({ phase: 'cleanup-required', ready: false,
    cleanup: { required: true, restoration: 'unverified' } }));
  await expect(toggle(page)).toBeDisabled();
  await expect(toggle(page)).toHaveAttribute('aria-checked', 'mixed');
  await page.getByRole('button', { name: 'Stop trainer', exact: true }).click();
  await expect(page.getByRole('button', { name: 'Start trainer', exact: true })).toBeEnabled();
  await expect(page.getByRole('button', { name: 'Start trainer', exact: true })).toBeFocused();
  await page.evaluate(() => { location.hash = 'game%3Ademo-game'; });
  expect(await page.evaluate(() => (window as any).fixtureTrainer.calls.map((c: any) => c.kind))).toEqual(['start', 'stop']);
});

test('missing game error actionable; no bridge preserves favorites shortcuts and overlay', async ({ page }) => {
  await open(page);
  await page.evaluate(() => { (window as any).fixtureTrainer.startMode = 'fail'; });
  await page.getByRole('button', { name: 'Start trainer', exact: true }).click();
  await expect(page.locator('.trainer-feedback')).toContainText('Start the game');
  await expect(toggle(page)).toBeDisabled();
});

test('legacy no trainer bridge keeps metadata preferences and overlay usable', async ({ page }) => {
  await open(page, false);
  await expect(page.getByText('Game controls are unavailable in this build.', { exact: true })).toBeVisible();
  await expect(toggle(page)).toBeDisabled();
  await expect(toggle(page)).toHaveText('Outcome unknown');
  await health(page).getByRole('button', { name: 'Favorite Unlimited Health', exact: true }).click();
  await expect(health(page).getByRole('button', { name: 'Favorite Unlimited Health', exact: true })).toHaveAttribute('aria-pressed', 'true');
  await health(page).getByRole('button', { name: 'Change shortcut for Unlimited Health', exact: true }).click();
  await expect(page.getByRole('dialog')).toBeVisible();
  await page.getByRole('button', { name: 'Cancel', exact: true }).click();
  await page.getByRole('button', { name: 'Show overlay', exact: true }).click();
  expect(await page.evaluate(() => (window as any).fixtureTrainer.calls.at(-1).kind)).toBe('overlay');
});

test('overlay failures explain the native reason and clear after a successful retry', async ({ page }) => {
  await open(page);
  const show = page.getByRole('button', { name: 'Show overlay', exact: true });
  const status = page.locator('.controls-status');
  for (const [code, text] of [
    ['OVERLAY_LOAD_FAILED', 'Overlay could not be opened: its window failed to load. Repair this Tweakloom installation, then try again.'],
    ['PREFERENCES_UNREADABLE', 'Overlay could not be opened: saved control settings could not be read. Existing settings were kept.'],
    ['REQUEST_DENIED', 'Overlay could not be opened: this page is no longer the active library. Reload it and try again.'],
    ['INVALID_PAYLOAD', 'Overlay could not be opened: this game’s controls could not be prepared for it.'],
    ['SOMETHING_NEW', 'Overlay could not be opened.'],
  ]) {
    await page.evaluate(code => { (window as any).fixtureTrainer.overlayFailure = code; }, code);
    await show.click();
    await expect(status).toHaveText(text);
    await expect(status).toHaveAttribute('role', 'alert');
    await expect(show).toBeFocused();
  }
  await page.evaluate(() => { (window as any).fixtureTrainer.overlayFailure = ''; });
  await show.click();
  await expect(status).toHaveText('');
  await expect(status).toHaveAttribute('role', 'status');
  expect(await page.evaluate(() => (window as any).fixtureTrainer.calls.filter((call: any) => call.kind === 'overlay').length)).toBe(6);
});

test('one-shot auto-repeat saves an interval and shows native running, paused and stale states', async ({ page }) => {
  await open(page);
  const refill = page.locator('.control-row').filter({ has: page.locator('.mod-name', { hasText: /^Refill Supplies$/ }) });
  const auto = refill.getByRole('button', { name: /^Auto-repeat Refill Supplies:/ });
  await expect(auto).toHaveText('Auto');
  await expect(auto).toHaveAttribute('aria-label', 'Auto-repeat Refill Supplies: off');
  await expect(health(page).locator('.control-repeat')).toHaveCount(0); // toggles keep On/Off only
  const id = await refill.getAttribute('data-control-id');
  const commands = () => page.evaluate(() => (window as any).fixtureTrainer.calls
    .filter((call: any) => call.kind === 'prefs' && call.args.kind === 'auto-repeat').map((call: any) => call.args));

  await auto.click();
  const dialog = page.getByRole('dialog', { name: 'Auto-repeat Refill Supplies' });
  await expect(dialog.getByRole('radio', { name: 'Off' })).toBeChecked();
  await expect(dialog.getByRole('radio', { name: 'Off' })).toBeFocused();
  await expect(dialog.getByRole('radio')).toHaveCount(6);
  await dialog.getByRole('radio', { name: 'Every 2 seconds' }).check();
  await dialog.getByRole('button', { name: 'Save auto-repeat' }).click();
  await expect(dialog).toHaveCount(0);
  expect(await commands()).toEqual([{ kind: 'auto-repeat', id, value: 2 }]);
  await expect(auto).toHaveText('Auto · 2s');
  await expect(auto).toHaveAttribute('data-state', 'waiting');
  await expect(auto).toHaveAttribute('aria-label', 'Auto-repeat Refill Supplies: every 2s, waiting for the trainer');

  const live = (state: string, lastOutcome: string | null, variantId = '1') => page.evaluate(
    ({ id, state, lastOutcome, variantId }) => (window as any).fixtureRepeat.emit({ generation: 1,
      titleId: 'ark-survival-evolved', variantId, controls: [{ id, seconds: 2, state, failures: 0, lastRun: 1, lastOutcome }] }),
    { id, state, lastOutcome, variantId });
  await live('running', 'accepted');
  await expect(auto).toHaveText('Auto · 2s');
  await expect(auto).toHaveAttribute('data-state', 'running');
  await expect(auto).toHaveAttribute('data-outcome', 'accepted');
  await expect(auto).toHaveAttribute('aria-label', 'Auto-repeat Refill Supplies: every 2s, last run accepted');
  await live('paused', 'rejected');
  await expect(auto).toHaveText('Auto paused');
  await expect(auto).toHaveAttribute('aria-label', 'Auto-repeat Refill Supplies: paused after repeated rejections');
  await auto.click();
  await expect(dialog.getByRole('alert')).toHaveText('Paused after repeated rejections. Save to try again.');
  await expect(dialog.getByRole('radio', { name: 'Every 2 seconds' })).toBeChecked();
  await dialog.getByRole('button', { name: 'Save auto-repeat' }).click(); // same choice resumes natively
  expect((await commands()).at(-1)).toEqual({ kind: 'auto-repeat', id, value: 2 });

  // Another store's session, or a malformed status, never marks this row as running.
  await live('running', 'accepted', '30946');
  await expect(auto).toHaveAttribute('data-state', 'waiting');
  await live('running', 'accepted');
  await expect(auto).toHaveAttribute('data-state', 'running');
  await page.evaluate(id => (window as any).fixtureRepeat.emit({ controls: [{ id, seconds: 2, state: 'bogus', failures: 0,
    lastRun: 1, lastOutcome: null }] }), id);
  await expect(auto).toHaveAttribute('data-state', 'waiting');

  await auto.click();
  await dialog.getByRole('radio', { name: 'Off' }).check();
  await dialog.getByRole('button', { name: 'Save auto-repeat' }).click();
  await expect(auto).toHaveText('Auto');
  await expect(auto).toBeFocused();
  expect((await commands()).at(-1)).toEqual({ kind: 'auto-repeat', id, value: null });
  expect(await page.evaluate(() => (window as any).fixtureRepeat.listenerCount())).toBe(1);
  await page.evaluate(() => window.dispatchEvent(new Event('beforeunload')));
  expect(await page.evaluate(() => (window as any).fixtureRepeat.listenerCount())).toBe(0);
});

test('unload unsubscribes only; native version/runtime/hosting errors remain actionable', async ({ page }) => {
  await open(page); await start(page);
  for (const [code, expected] of [['VERSION_MISMATCH', 'Game version does not match'],
    ['GAME_VERSION_UNAVAILABLE', 'Game version unverified.'],
    ['OUTCOME_UNKNOWN', 'Outcome unknown.'],
    ['CONNECTION_LOST', 'Connection lost.'],
    ['NATIVE_RUNTIME_MISSING', 'Repair this Tweakloom installation'],
    ['GAME_RESTART_REQUIRED', 'Restart the game before starting another trainer session in its process.'],
    ['HOSTING_UNSUPPORTED', 'This trainer requires unsupported hosting options.']]) {
    await page.evaluate(code => (window as any).fixtureTrainer.emit({ error: { code, message: 'Fixture diagnostic' } }), code);
    await expect(page.locator('.trainer-feedback')).toContainText(expected);
  }
  // Trainer + controls panel preferences + library favorite-games preferences.
  expect(await page.evaluate(() => (window as any).fixtureTrainer.listenerCount())).toBe(3);
  await page.evaluate(() => window.dispatchEvent(new Event('beforeunload')));
  expect(await page.evaluate(() => (window as any).fixtureTrainer.listenerCount())).toBe(0);
  expect(await page.evaluate(() => (window as any).fixtureTrainer.calls.map((c: any) => c.kind))).toEqual(['start']);
});

test('responsive native panel remains within viewport and records visual fixture', async ({ page }, testInfo) => {
  await open(page); await start(page);
  await report(page, 'Item Spawn Multiplier', { value: 3.5, status: 'observed', provenance: 'engine-reported' });
  await report(page, 'Jump Height', { value: 4.5, status: 'observed', provenance: 'engine-reported' });
  await page.evaluate(() => (window as any).fixtureTrainer.observe(1));
  for (const width of [320, 768, 1024, 1440]) {
    await page.setViewportSize({ width, height: 940 });
    const overflow = await page.locator('.control-row').evaluateAll(rows => rows.flatMap(row => {
      const bounds = row.getBoundingClientRect();
      return [...row.querySelectorAll('button, input, [role="status"]')].filter(node => {
        if (!node.getClientRects().length) return false;
        const box = node.getBoundingClientRect();
        return box.left < bounds.left || box.right > bounds.right || box.right > window.innerWidth;
      }).map(node => node.getAttribute('aria-label') || node.textContent);
    }));
    expect(overflow, 'control overflow at ' + width).toEqual([]);
  }
  await page.setViewportSize({ width: 390, height: 844 });
  expect(await page.locator('.library-controls').evaluate(node => node.getBoundingClientRect().right)).toBeLessThanOrEqual(390);
  await page.screenshot({ path: testInfo.outputPath('native-controls-mobile.png'), fullPage: true });
  await page.setViewportSize({ width: 1440, height: 940 });
  await page.screenshot({ path: testInfo.outputPath('native-controls-desktop.png'), fullPage: true });
});

const namedRow = (page: Page, name: string) => page.locator('.control-row')
  .filter({ has: page.locator('.mod-name', { hasText: new RegExp('^' + name + '$') }) });
const sets = (page: Page) => page.evaluate(() => (window as any).fixtureTrainer.calls.filter((c: any) => c.kind === 'set'));
const report = (page: Page, name: string, patch: any) => page.evaluate(({ name, patch }) =>
  (window as any).fixtureTrainer.control(name, patch), { name, patch });

test('numeric value is an explicit draft: bounds, step, pending, negative ACK and stale observations', async ({ page }) => {
  await open(page);
  const row = namedRow(page, 'Item Spawn Multiplier');
  const input = row.getByRole('spinbutton', { name: 'Value for Item Spawn Multiplier', exact: true });
  const apply = row.getByRole('button', { name: 'Apply Item Spawn Multiplier', exact: true });
  await expect(input).toBeDisabled();
  await expect(input).toHaveValue('');
  await start(page);
  await expect(row.locator('.control-value-feedback')).toBeEmpty();
  await expect(input).toHaveAttribute('min', '1');
  await expect(input).toHaveAttribute('max', '10');
  await expect(input).toHaveAttribute('step', '0.5');
  await expect(apply).toBeDisabled();
  for (const invalid of ['0', '11', '1.25']) {
    await input.fill(invalid);
    await expect(input).toHaveAttribute('aria-invalid', 'true');
    await expect(apply).toBeDisabled();
    await input.press('Enter');
    expect(await sets(page)).toEqual([]);
  }
  await input.fill('3.5');
  await input.press('Enter');
  await expect(apply).toBeDisabled();
  await expect(input).toHaveValue('3.5');
  await expect(row.getByRole('status')).toHaveText('Pending');
  expect((await sets(page)).map((call: any) => call.args.value)).toEqual([3.5]);
  // IPC resolved, but no native ACK: stay pending and never show the request as observed.
  await page.getByRole('button', { name: 'Favorite Item Spawn Multiplier', exact: true }).click();
  await expect(row.getByRole('status')).toHaveText('Pending');
  await report(page, 'Item Spawn Multiplier', { status: 'rejected', requested: null, value: null });
  await expect(row.getByRole('status')).toHaveText('Value rejected');
  await expect(apply).toBeEnabled();
  await apply.click();
  await report(page, 'Item Spawn Multiplier', { status: 'accepted', value: 3.5, provenance: 'engine-reported' });
  await expect(row.locator('.control-value-feedback')).toBeEmpty();
  await expect(input).toHaveValue('3.5');
  await expect(input).toBeFocused();
  await expect(apply).toBeDisabled();
  const increase = row.getByRole('button', { name: 'Increase Item Spawn Multiplier' });
  const decrease = row.getByRole('button', { name: 'Decrease Item Spawn Multiplier' });
  await decrease.click();
  await expect(input).toHaveValue('3');
  await increase.click();
  await increase.click();
  await expect(input).toHaveValue('4');
  expect((await sets(page)).map((call: any) => call.args.value)).toEqual([3.5, 3.5]);
  await apply.click();
  await expect(row.getByRole('status')).toHaveText('Pending');
  await report(page, 'Item Spawn Multiplier', { status: 'rejected', value: 3.5 });
  await expect(row.getByRole('status')).toHaveText('Value rejected · Current: 3.5');
  await expect(input).toHaveValue('4');
  const snapshot = await page.evaluate(() => (window as any).fixtureTrainer.get());
  await page.evaluate(snapshot => (window as any).fixtureTrainer.emit({ ...snapshot, revision: snapshot.revision - 1,
    controls: snapshot.controls.map((c: any) => ({ ...c, value: 9, status: 'accepted' })) }), snapshot);
  await expect(row.getByRole('status')).toHaveText('Value rejected · Current: 3.5');
  await page.evaluate(() => { (window as any).fixtureTrainer.setMode = 'fail'; });
  await apply.click();
  await expect(row.getByRole('status')).toHaveText('Value rejected · Current: 3.5');
  await expect(page.locator('.trainer-feedback')).toContainText('could not');
  await expect(input).toHaveValue('4');
});

test('button action sends numeric one and waits for native acknowledgement without an On state', async ({ page }) => {
  await open(page);
  const row = namedRow(page, 'Refill Supplies');
  const run = row.getByRole('button', { name: 'Run Refill Supplies', exact: true });
  await expect(run).toBeDisabled();
  await start(page);
  await expect(run).toHaveText('Run');
  await expect(row.locator('.control-observation')).toBeEmpty();
  await run.click();
  await expect(run).toHaveText('Pending');
  await expect(run).toBeDisabled();
  await expect(run).toHaveAttribute('aria-busy', 'true');
  expect((await sets(page)).map((call: any) => call.args)).toEqual([{ controlId: 'ref:fixture-button', value: 1 }]);
  await report(page, 'Refill Supplies', { status: 'rejected', requested: null });
  await expect(row.getByRole('status')).toHaveText('Rejected');
  await expect(run).toBeEnabled();
  await run.click();
  await report(page, 'Refill Supplies', { status: 'accepted', value: 1, provenance: 'engine-reported' });
  await expect(row.getByRole('status')).toHaveText('Accepted');
  await expect(run).toHaveText('Run');
  await expect(row.getByRole('checkbox')).toHaveCount(0);
  await expect(row.getByText('On', { exact: true })).toHaveCount(0);
  await expect(run).toBeFocused();
});

test('bounded slider and unbounded numeric editor show observed values and stage changes', async ({ page }) => {
  await open(page); await start(page);
  for (const name of ['Jump Height', 'Gravity']) {
    const row = namedRow(page, name);
    const input = row.getByRole('spinbutton', { name: 'Value for ' + name, exact: true });
    const apply = row.getByRole('button', { name: 'Apply ' + name, exact: true });
    const slider = row.getByRole('slider', { name: 'Adjust ' + name });
    await expect(input).toHaveValue('');
    if (name === 'Gravity') {
      await expect(input).not.toHaveAttribute('min');
      await expect(input).not.toHaveAttribute('max');
      await expect(input).toHaveAttribute('step', 'any');
      await expect(slider).toHaveCount(0);
    } else {
      await expect(slider).toHaveAttribute('min', '1');
      await expect(slider).toHaveAttribute('max', '10');
      await expect(slider).toHaveAttribute('aria-valuetext', 'No value selected');
    }
    await report(page, name, { value: 2, status: 'observed', provenance: 'none' });
    await expect(input).toHaveValue('');
    await report(page, name, { provenance: 'engine-reported' });
    await expect(input).toHaveValue('2');
    await expect(apply).toBeDisabled();
    if (name === 'Gravity') await input.fill('-0.125');
    else {
      await slider.press('ArrowRight');
      await expect(input).toHaveValue('2.5');
      expect(await sets(page)).toEqual([]);
    }
    await apply.click();
    await expect(row.getByRole('status')).toHaveText('Pending');
    await report(page, name, { status: 'accepted', value: name === 'Gravity' ? -0.125 : 2.5 });
    await expect(apply).toBeDisabled();
  }
  expect((await sets(page)).map((call: any) => call.args.value)).toEqual([2.5, -0.125]);
});

test('numeric and action controls fail closed on readiness, identity, metadata and provenance mismatch', async ({ page }) => {
  await open(page); await start(page);
  const number = namedRow(page, 'Jump Height').getByRole('spinbutton');
  const run = namedRow(page, 'Refill Supplies').getByRole('button', { name: 'Run Refill Supplies', exact: true });
  const snapshot = await page.evaluate(() => (window as any).fixtureTrainer.get());
  for (const patch of [{ ready: false }, { titleId: 'different' }, { variantId: '30946' },
    { cleanup: { required: true, restoration: 'unverified' } },
    { controls: snapshot.controls.map((c: any) => ({ ...c, id: 'wrong:' + c.id })) },
    { controls: snapshot.controls.map((c: any) => c.name === 'Jump Height' ? { ...c, type: 'toggle' } :
      c.name === 'Refill Supplies' ? { ...c, type: 'value' } : c) },
    { controls: snapshot.controls.map((c: any) => c.name === 'Jump Height' ? { ...c, step: 0 } : c) },
    { controls: snapshot.controls.map((c: any) => c.name === 'Jump Height' ? { ...c, min: 11, max: 10 } : c) },
    ...['min', 'max', 'step'].map(field => ({ controls: snapshot.controls.map((c: any) => c.name === 'Jump Height'
      ? { ...c, [field]: Number.POSITIVE_INFINITY } : c) }))]) {
    await page.evaluate(({ snapshot, patch }) => {
      const fixture = (window as any).fixtureTrainer;
      fixture.emit({ ...snapshot, ...patch, revision: fixture.get().revision + 1 });
    }, { snapshot, patch });
    await expect(number).toBeDisabled();
    await expect(run).toBeDisabled();
  }
  expect(await sets(page)).toEqual([]);
});


test('artwork launch stays singular across redraws and requests the selected Steam game', async ({ page }) => {
  await open(page);
  const launch = page.locator('.hero').getByRole('button', { name: 'Start game', exact: true });
  await expect(launch).toBeEnabled();
  await expect(page.locator('.trainer-actions').getByRole('button', { name: 'Start game' })).toHaveCount(0);
  await health(page).getByRole('button', { name: 'Favorite Unlimited Health' }).click();
  await expect(launch).toHaveCount(1);
  await page.getByRole('tab', { name: 'Details', exact: true }).click();
  await launch.click();
  await expect(page.getByRole('status').filter({ hasText: 'Launch requested in Steam' })).toBeVisible();
  expect(await page.evaluate(() => (window as any).fixtureTrainer.calls.filter((c: any) => c.kind !== 'prefs'))).toEqual([
    { kind: 'launch', args: { titleId: 'ark-survival-evolved', variantId: '1' } },
  ]);
  await expect(launch).toBeFocused();
  await expect(page.getByText('Trainer not started', { exact: true })).toHaveCount(0);
  await page.getByRole('tab', { name: 'Trainers', exact: true }).click();
  await expect(toggle(page)).toBeDisabled();
});

test('fixtures with no launch host keep one launch action outside the trainer panel', async ({ page }) => {
  await open(page);
  await page.evaluate(() => {
    const w = window as any;
    const data = JSON.parse(document.getElementById('catalog-data')!.textContent!);
    const view = w.TweakloomControlView.create(w.tweakloomControls, data);
    document.body.replaceChildren(view.mount({ titleId: 'ark-survival-evolved', title: 'Fixture' }));
  });
  const launch = page.locator('.library-controls').getByRole('button', { name: 'Start game', exact: true });
  await expect(launch).toHaveCount(1);
  await expect(page.locator('.trainer-panel').getByRole('button', { name: 'Start game' })).toHaveCount(0);
  await launch.click();
  await expect(launch).toHaveCount(1);
  await expect(page.locator('.game-launch-feedback')).toContainText('Launch requested');
});

test('game launch pending prevents duplicate request and store change, failure permits retry', async ({ page }) => {
  await open(page);
  await page.evaluate(() => { (window as any).fixtureTrainer.launchMode = 'hold'; });
  await page.getByRole('button', { name: 'Start game', exact: true }).click();
  await expect(page.getByRole('button', { name: 'Launching...', exact: true })).toBeDisabled();
  await expect(page.getByRole('combobox', { name: 'Game store', exact: true })).toBeDisabled();
  await expect(page.getByRole('button', { name: 'Start trainer', exact: true })).toBeDisabled();
  await page.evaluate(() => { const f = (window as any).fixtureTrainer; f.launchMode = 'fail'; f.finishLaunch(); });
  const launch = page.getByRole('button', { name: 'Start game', exact: true });
  await expect(launch).toBeEnabled();
  await expect(page.locator('.game-launch-feedback')).toContainText('Open Steam and try again');
  await page.evaluate(() => { (window as any).fixtureTrainer.launchMode = 'ok'; });
  await launch.click();
  await expect(page.locator('.game-launch-feedback')).toContainText('Launch requested');
  await page.getByRole('combobox', { name: 'Game store', exact: true }).selectOption('30946');
  await expect(launch).toBeDisabled();
  await expect(launch).toHaveAttribute('title', /Steam/);
  await expect(page.locator('.game-launch-feedback')).toBeEmpty();
});
