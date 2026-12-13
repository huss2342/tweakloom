import { test, expect } from '@playwright/test';
import { electron } from './quiet-electron';
import { execFileSync } from 'node:child_process';
import { cp, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { fixtureTempDirectory } from '../fixture-temp.cjs';
import path from 'node:path';

// Record editor dispatch without launching an external editor. The shared
// Electron fixture keeps the real app hidden, muted and sandboxed.
async function launchHidden(root: string) {
  const entry = path.join(root, 'hidden-workbench.cjs');
  await writeFile(entry, `
    const { dialog, shell } = require('electron');
    const opened = globalThis.fixtureOpenedSource = [];
    shell.openPath = async filename => { opened.push(filename); return ''; };
    const { ChildProcess } = require('node:child_process');
    const spawn = ChildProcess.prototype.spawn;
    ChildProcess.prototype.spawn = function(options) {
      if (!options.file.toLowerCase().endsWith('\\\\notepad.exe')) return spawn.call(this, options);
      opened.push(options.args[1]);
      this.unref = () => {};
      process.nextTick(() => this.emit('spawn'));
    };
    globalThis.fixtureFeedback = [];
    dialog.showMessageBox = async (_window, options) => {
      globalThis.fixtureFeedback.push(options);
      return { response: 0, checkboxChecked: false };
    };
    // Setup file dialogs answer with the test's chosen file, or cancel; nothing is shown.
    globalThis.fixtureSetupFile = null;
    dialog.showSaveDialog = async () => globalThis.fixtureSetupFile
      ? { canceled: false, filePath: globalThis.fixtureSetupFile } : { canceled: true };
    dialog.showOpenDialog = async () => globalThis.fixtureSetupFile
      ? { canceled: false, filePaths: [globalThis.fixtureSetupFile] } : { canceled: true, filePaths: [] };
    require(${JSON.stringify(path.resolve('desktop/main.cjs'))});
  `);
  return electron.launch({
    args: [entry, `--workbench=${path.join(root, '.workbench')}`, '--view=catalog'],
    chromiumSandbox: true,
    env: { ...process.env, PATH: '', TWEAKLOOM_WORKBENCH_USER_DATA_DIR: path.join(root, 'profile'),
      TWEAKLOOM_WORKBENCH_TEST_STEAM_ROOTS: '[]', TWEAKLOOM_WORKBENCH_TEST_DISABLE_GLOBAL_SHORTCUTS: '1' },
  });
}

test('a shared setup round-trips through the real native dialogs, validation and stores', async () => {
  const root = await mkdtemp(path.join(fixtureTempDirectory(), 'tweakloom-share-setup-'));
  try {
    execFileSync('python', ['tests/render-controls-fixture.py', root], { cwd: process.cwd() });
    const app = await launchHidden(root);
    try {
      const page = await app.firstWindow();
      const errors: string[] = [];
      page.on('pageerror', error => errors.push(error.message));
      await page.locator('.tile[data-stable="ark-survival-evolved"]').click();
      const health = page.locator('.control-row').filter({ has: page.getByText('Unlimited Health', { exact: true }) });
      const id = (await health.getAttribute('data-control-id'))!;
      await page.evaluate(async id => {
        const bridge = (window as any).tweakloomControls;
        await bridge.update({ kind: 'control-edit', id, value: { name: 'Keep health', category: 'Survival', hidden: false } });
        await bridge.update({ kind: 'mod-name', titleId: 'ark-survival-evolved', value: 'Shared' });
      }, id);
      const file = path.join(root, 'shared.tweakloom-setup.json');
      await app.evaluate((_electron, file) => { (globalThis as any).fixtureSetupFile = file; }, file);
      // No maintenance runtime in this fixture: Arrange and sharing need none.
      await page.getByRole('button', { name: 'Arrange', exact: true }).click();
      const editor = page.getByRole('group', { name: 'Arrange ARK: Survival Evolved' });
      const status = page.locator('.arrange-status');
      await editor.getByRole('button', { name: 'Export setup…' }).click();
      await expect(status).toHaveText('Setup saved to a file.');
      const saved = JSON.parse(await readFile(file, 'utf8'));
      expect(saved).toEqual({ format: 'tweakloom-setup', schema: 1,
        game: { id: 'ark-survival-evolved', name: 'ARK: Survival Evolved' }, modName: 'Shared',
        controls: { [id]: { edit: { name: 'Keep health', category: 'Survival', hidden: false } } } });

      // A changed file is refused natively before the page sees it.
      await writeFile(file, JSON.stringify({ ...saved, controls: { [id]: { ...saved.controls[id], origin: 'mine' } } }));
      await editor.getByRole('button', { name: 'Import setup…' }).click();
      await expect(status).toHaveText('That file is not a Tweakloom setup file, or it is damaged.');
      await writeFile(file, JSON.stringify({ ...saved, schema: 2 }));
      await editor.getByRole('button', { name: 'Import setup…' }).click();
      await expect(status).toHaveText('That setup file comes from a newer Tweakloom. Update Tweakloom to import it.');

      // Reset, then import the original file through both stores.
      await writeFile(file, '\uFEFF' + JSON.stringify(saved));
      await page.evaluate(id => (window as any).tweakloomControls.update({ kind: 'forget-settings', controls: [id],
        titles: ['ark-survival-evolved'], library: false }), id);
      await editor.getByRole('button', { name: 'Import setup…' }).click();
      const preview = page.getByRole('dialog', { name: 'Import setup for ARK: Survival Evolved' });
      await expect(preview.locator('li')).toHaveText(['Setup name: Shared', '1 control name, section or hidden state']);
      await preview.getByRole('button', { name: 'Import', exact: true }).click();
      await expect(status).toHaveText('Setup imported.');
      const prefs = JSON.parse(await readFile(path.join(root, '.workbench/library-preferences.json'), 'utf8'));
      expect(prefs.edits[id]).toEqual({ name: 'Keep health', category: 'Survival', hidden: false });
      expect(prefs.modNames['ark-survival-evolved']).toBe('Shared');

      // Cancelled dialogs change nothing and say nothing.
      const before = await readFile(file, 'utf8');
      await app.evaluate(() => { (globalThis as any).fixtureSetupFile = null; });
      await editor.getByRole('button', { name: 'Export setup…' }).click();
      await editor.getByRole('button', { name: 'Import setup…' }).click();
      await expect(status).toHaveText('Setup imported.');
      expect(await readFile(file, 'utf8')).toBe(before);
      expect(await app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows().every(window =>
        !window.isVisible() && window.webContents.isAudioMuted()))).toBe(true);
      expect(errors).toEqual([]);
    } finally { await app.close(); }
  } finally { await rm(root, { recursive: true, force: true, maxRetries: 4 }); }
});

test('generated controls use real native preferences and overlay, including a moved project', async () => {
  test.setTimeout(90_000);
  const base = path.resolve('../../.workbench/controls-2026-11-17/integration-fixtures');
  await mkdir(base, { recursive: true });
  const fixture = await mkdtemp(path.join(base, 'controls-'));
  execFileSync('python', ['tests/render-controls-fixture.py', fixture], { cwd: process.cwd() });
  const launch = launchHidden;
  const prefFile = (root: string) => path.join(root, '.workbench/library-preferences.json');
  let app = await launch(fixture);
  let controlId: string;
  try {
    const page = await app.firstWindow();
    const errors: string[] = [];
    page.on('pageerror', error => errors.push(error.message));
    await page.locator('.tile[data-stable="ark-survival-evolved"]').click();
    await expect(page.getByLabel('Game store')).toHaveValue('1');
    const health = page.locator('.control-row').filter({ has: page.getByText('Unlimited Health', { exact: true }) });
    const favorite = health.getByRole('button', { name: 'Favorite Unlimited Health', exact: true });
    await expect(favorite).toBeEnabled();
    controlId = (await health.getAttribute('data-control-id'))!;
    await favorite.click();
    await expect(favorite).toHaveAttribute('aria-pressed', 'true');
    let persisted = JSON.parse(await readFile(prefFile(fixture), 'utf8'));
    expect(persisted.favorites).toContain(controlId);
    await health.getByRole('button', { name: 'Change shortcut for Unlimited Health' }).click();
    const shortcut = page.getByRole('dialog', { name: 'Shortcut for Unlimited Health' });
    for (const [captured, saved] of [['h', 'H'], ['Meta+k', 'Meta+K']]) {
      await shortcut.getByRole('button', { name: 'Record shortcut' }).click();
      await page.keyboard.press(captured);
      await shortcut.getByRole('button', { name: 'Save shortcut', exact: true }).click();
      await expect(shortcut).not.toBeVisible();
      expect(JSON.parse(await readFile(prefFile(fixture), 'utf8')).shortcuts[controlId]).toBe(saved);
      await health.getByRole('button', { name: 'Change shortcut for Unlimited Health' }).click();
    }
    await shortcut.getByRole('button', { name: 'Record shortcut' }).click();
    await page.keyboard.press('Control+Numpad7');
    await shortcut.getByRole('button', { name: 'Save shortcut', exact: true }).click();
    await expect(shortcut).not.toBeVisible();
    await expect(health.locator('kbd')).toHaveText('Ctrl+Num7');
    await page.getByRole('button', { name: 'Show overlay', exact: true }).click();
    await expect.poll(() => app.windows().length).toBe(2);
    const overlay = app.windows().find(window => window !== page)!;
    await expect(overlay.locator('#overlay-title')).toHaveText('ARK: Survival Evolved');
    await expect(overlay.locator('.control')).toHaveCount(3);
    await expect(overlay.locator('#trainer-status')).toHaveText('Waiting for trainer connection');
    // The overlay shows saved keys in display form, as the library page does.
    await expect(overlay.locator(`[data-control-id="${controlId}"]`)).toContainText('Ctrl+Num7');
    await expect(overlay.locator('.control').filter({ hasText: 'Item Spawn Multiplier' }))
      .toContainText('Ctrl+C / Alt+C');
    // Toggles without a saved key take scheme keys in category order: General, then player.
    await expect(overlay.locator('.control').filter({ hasText: 'Movement Speed' })).toContainText('F1');
    await health.getByRole('button', { name: 'Change shortcut for Unlimited Health' }).click();
    await shortcut.getByRole('button', { name: 'Reset to default' }).click();
    await expect(overlay.locator(`[data-control-id="${controlId}"]`)).toContainText('F2');
    await health.getByRole('button', { name: 'Change shortcut for Unlimited Health' }).click();
    await shortcut.getByRole('button', { name: 'Record shortcut' }).click();
    await page.keyboard.press('Control+Numpad7');
    await shortcut.getByRole('button', { name: 'Save shortcut', exact: true }).click();
    await expect(shortcut).not.toBeVisible();
    await expect(overlay.getByRole('switch')).toHaveCount(0);
    await overlay.getByRole('button', { name: 'Close floating controls' }).click();
    await page.getByLabel('Game store').selectOption('30946');
    await expect(health.getByRole('button', { name: 'Favorite Unlimited Health', exact: true }))
      .toHaveAttribute('aria-pressed', 'false');
    await page.getByLabel('Game store').selectOption('1');
    await expect(page.getByLabel('Game store')).toBeEnabled();
    await expect(favorite).toHaveAttribute('aria-pressed', 'true');
    persisted = JSON.parse(await readFile(prefFile(fixture), 'utf8'));
    expect(persisted.variants['ark-survival-evolved']).toBe('1');
    // Arrange needs no maintenance runtime: it changes only the page's own stores.
    await page.getByRole('button', { name: 'Arrange', exact: true }).click();
    await expect(page.getByLabel('Setup name')).toBeEditable();
    await expect(page.locator('.arrange-status')).toBeEmpty();
    await page.getByRole('button', { name: 'Done', exact: true }).click();
    await expect(page.getByRole('button', { name: 'Arrange', exact: true })).toBeFocused();
    const speedId = await page.locator('.control-row').filter({ hasText: 'Movement Speed' }).getAttribute('data-control-id');
    await page.evaluate(async id => {
      const bridge = (window as any).tweakloomControls;
      await bridge.update({ kind: 'mod-name', titleId: 'ark-survival-evolved', value: 'Native setup' });
      await bridge.update({ kind: 'control-edit', id,
        value: { name: 'Local movement', category: 'Movement', hidden: false } });
    }, speedId);
    await expect(page.getByRole('heading', { name: 'Native setup' })).toBeVisible();
    await expect(page.getByText('Local movement', { exact: true })).toBeVisible();
    // The order and saved values persist through the real native store in their own file.
    const healthId = await page.locator('.control-row').filter({ hasText: 'Unlimited Health' }).getAttribute('data-control-id');
    await page.evaluate(async ([speed, health]) => {
      const bridge = (window as any).tweakloomControls;
      await bridge.updateLayout({ kind: 'setup', titleId: 'ark-survival-evolved', value: { view: 'setup', sections: [
        { id: 's1', label: 'Native first', controls: [{ id: speed }, { id: health }] }] } });
      await bridge.updateLayout({ kind: 'presets', titleId: 'ark-survival-evolved', id: health,
        value: [{ label: 'One', value: 1 }] });
    }, [speedId, healthId]);
    // Controls the order does not name follow it.
    await expect(page.locator('.mod-panel > .eyebrow')).toHaveText(['Native first (2)', 'items (1)']);
    const layoutFile = path.join(path.dirname(prefFile(fixture)), 'mod-layouts.json');
    const layouts = JSON.parse(await readFile(layoutFile, 'utf8'));
    expect(layouts.schema).toBe(1);
    expect(layouts.games['ark-survival-evolved'].setup.sections[0].controls).toEqual([{ id: speedId }, { id: healthId }]);
    expect(JSON.parse(await readFile(prefFile(fixture), 'utf8'))).not.toHaveProperty('games');
    await expect(page.evaluate(() => (window as any).tweakloomControls.updateLayout({ kind: 'setup', titleId: 'ark-survival-evolved',
      value: { view: 'setup', sections: [{ id: 's1', label: 'X', controls: [{ id: 'a', origin: 'own' }] }] } })))
      .rejects.toThrow(/\[TweakloomLayouts:FAILED\]/);
    expect(errors).toEqual([]);
    await page.screenshot({ path: path.join(fixture, 'controls.png') });
  } finally { await app.close(); }

  const moved = await mkdtemp(path.join(base, 'moved # controls-'));
  await cp(fixture, moved, { recursive: true });
  app = await launch(moved);
  try {
    const page = await app.firstWindow();
    await page.locator('.tile[data-stable="ark-survival-evolved"]').click();
    await expect(page.getByLabel('Game store')).toHaveValue('1');
    await expect(page.getByRole('heading', { name: 'Native setup' })).toBeVisible();
    await expect(page.getByText('Local movement', { exact: true })).toBeVisible();
    await expect(page.locator('.mod-panel > .eyebrow')).toHaveText(['Native first (2)', 'items (1)']);
    const health = page.locator('.control-row').filter({ has: page.getByText('Unlimited Health', { exact: true }) });
    const favorite = health.getByRole('button', { name: 'Favorite Unlimited Health', exact: true });
    await expect(favorite).toHaveAttribute('aria-pressed', 'true');
    await expect(health.locator('kbd')).toHaveText('Ctrl+Num7');
    await favorite.click();
    await expect(favorite).toHaveAttribute('aria-pressed', 'false');
    expect(JSON.parse(await readFile(prefFile(fixture), 'utf8')).favorites).toContain(controlId!);
    expect(JSON.parse(await readFile(prefFile(moved), 'utf8')).favorites).not.toContain(controlId!);
  } finally { await app.close(); }
});

// Only what + Add trainer needs: the maintenance runtime, trainerctl and the trainers tool.
async function prepareMods(root: string) {
  const checkout = path.resolve('../..');
  await cp(path.join(checkout, 'app/maintenance/python'), path.join(root, 'app/maintenance/python'), { recursive: true });
  await cp(path.join(checkout, 'src/trainerctl'), path.join(root, 'src/trainerctl'), { recursive: true });
  await mkdir(path.join(root, 'tools'), { recursive: true });
  await cp(path.join(checkout, 'tools', 'mod_store.py'), path.join(root, 'tools', 'mod_store.py'));
}

test('Add a trainer copies a picked table and sets up a hand-copied one through the real tool and files', async () => {
  test.skip(process.platform !== 'win32', 'Windows maintenance runtime');
  test.setTimeout(300_000);
  const root = await mkdtemp(path.join(fixtureTempDirectory(), 'tweakloom-add-mod-'));
  const table = (description: string) => `<?xml version="1.0" encoding="utf-8"?>
<CheatTable CheatEngineTableVersion="45"><CheatEntries>
<CheatEntry><ID>1</ID><Description>"${description}"</Description><VariableType>Auto Assembler Script</VariableType>
<AssemblerScript>[ENABLE]
[DISABLE]
</AssemblerScript></CheatEntry>
<CheatEntry><ID>2</ID><Description>"Money"</Description><VariableType>4 Bytes</VariableType></CheatEntry>
</CheatEntries></CheatTable>
`;
  try {
    execFileSync('python', ['tests/render-controls-fixture.py', root], { cwd: process.cwd() });
    await prepareMods(root);
    const downloads = path.join(root, 'downloads');
    await mkdir(downloads);
    const picked = path.join(downloads, 'Field Kit.CT');
    await writeFile(picked, table('Infinite ammo'));
    const games = path.join(root, 'Trainers', 'ark-survival-evolved');
    await mkdir(games, { recursive: true });
    await writeFile(path.join(games, 'Other.CT'), table('Fly'));
    const app = await launchHidden(root);
    try {
      const page = await app.firstWindow();
      const errors: string[] = [];
      page.on('pageerror', error => errors.push(error.message));
      await page.locator('.tile[data-stable="ark-survival-evolved"]').click();
      const region = page.getByRole('region', { name: 'Trainers', exact: true });
      const card = (name: string) => region.locator('.mod-pack')
        .filter({ has: page.locator('.mod-pack-name', { hasText: new RegExp('^' + name + '$') }) });
      // Every step below runs the real tool in the bundled Python; allow a slow machine.
      const slow = { timeout: 60_000 };
      await expect(card('Other')).toContainText('Found in your Trainers folder: Other.CT', slow);

      // Choose file… answers with the fictional download; the real tool checks it, then copies it.
      await app.evaluate((_electron, file) => { (globalThis as any).fixtureSetupFile = file; }, picked);
      await region.getByRole('button', { name: '+ Add trainer', exact: true }).click();
      const dialog = page.getByRole('dialog', { name: 'Add a trainer' });
      await dialog.getByRole('button', { name: 'Choose file…' }).click();
      await expect(dialog.getByLabel('Name')).toHaveValue('Field Kit', slow);
      await expect(dialog.locator('.add-mod-preview')).toContainText('2 controls');
      await expect(dialog.locator('.add-mod-preview')).toContainText('They run inside Cheat Engine');
      await dialog.getByRole('button', { name: 'Add trainer', exact: true }).click();
      await expect(dialog).toHaveCount(0, slow);
      await expect(card('Field Kit')).toContainText('third-party · unreviewed', slow);
      const folder = path.join(games, 'field-kit');
      const document = JSON.parse(await readFile(path.join(folder, 'mod.json'), 'utf8'));
      expect(document).toMatchObject({ schema: 'tweakloom-mod', version: 1, id: 'field-kit', titleId: 'ark-survival-evolved',
        name: 'Field Kit', format: 'cheat-engine-table', origin: 'third-party', entry: 'Field Kit.CT',
        runAcknowledged: null, derivedFrom: null });
      expect(await readFile(path.join(folder, 'Field Kit.CT'), 'utf8')).toBe(table('Infinite ammo'));
      expect(await readFile(picked, 'utf8')).toBe(table('Infinite ammo'));
      const ammo = page.locator('.control-row').filter({ has: page.getByText('Infinite ammo', { exact: true }) });
      // A Cheat Engine table runs in the owner's Cheat Engine; until then its switch waits.
      await expect(ammo.getByRole('checkbox', { name: 'Enable Infinite ammo' })).toBeDisabled();
      await expect(card('Field Kit')).toContainText('Cheat Engine will open and ask to run the Tweakloom script.');
      expect(await ammo.getAttribute('data-control-id')).toMatch(/^mod:ark-survival-evolved_field-kit:[0-9a-f]{24}$/);

      // A favorite on an added control is saved by the real preferences store.
      await ammo.getByRole('button', { name: 'Favorite Infinite ammo' }).click();
      await expect(ammo.getByRole('button', { name: 'Favorite Infinite ammo' })).toHaveAttribute('aria-pressed', 'true');
      const prefs = JSON.parse(await readFile(path.join(root, '.workbench/library-preferences.json'), 'utf8'));
      expect(prefs.favorites).toContain(await ammo.getAttribute('data-control-id'));

      // The hand-copied table is moved into its own folder and recorded; nothing runs.
      await card('Other').getByRole('button', { name: 'Set up Other.CT' }).click();
      await expect(card('Other')).toContainText('third-party · unreviewed', slow);
      expect(await readFile(path.join(games, 'other', 'Other.CT'), 'utf8')).toBe(table('Fly'));
      await expect(page.locator('.control-row').filter({ has: page.getByText('Fly', { exact: true }) })).toHaveCount(1);

      // Make my copy: an editable copy that stays third-party and says where it came from.
      await page.getByRole('button', { name: 'More for Field Kit' }).click();
      await card('Field Kit').getByRole('button', { name: 'Make my copy' }).click();
      await expect(card('Field Kit \\(my copy\\)')).toContainText('Editable · copy of Field Kit (third-party)', slow);
      const copied = JSON.parse(await readFile(path.join(games, 'field-kit-my-copy', 'mod.json'), 'utf8'));
      expect(copied).toMatchObject({ origin: 'third-party', name: 'Field Kit (my copy)',
        derivedFrom: { titleId: 'ark-survival-evolved', modId: 'field-kit', name: 'Field Kit' } });

      // Export… writes one shared file where the (fixture) save dialog points; adding it back
      // previews it as a shared third-party trainer based on the original.
      const shared = path.join(downloads, 'Field Kit copy.tweakloom-mod');
      await app.evaluate((_electron, file) => { (globalThis as any).fixtureSetupFile = file; }, shared);
      await page.getByRole('button', { name: 'More for Field Kit (my copy)' }).click();
      await card('Field Kit \\(my copy\\)').getByRole('button', { name: 'Export…' }).click();
      await expect(region.locator('.mod-packs-status')).toHaveText(
        'Exported Field Kit (my copy) to a file. Add it with + Add trainer on another PC.', slow);
      expect((await readFile(shared)).subarray(0, 4).toString('latin1')).toBe('PK\u0003\u0004');
      await region.getByRole('button', { name: '+ Add trainer', exact: true }).click();
      const again = page.getByRole('dialog', { name: 'Add a trainer' });
      await again.getByRole('button', { name: 'Choose file…' }).click();
      await expect(again.locator('.add-mod-shared')).toHaveText(
        'From a shared trainer file. It stays third-party, whoever shared it. Based on Field Kit.', slow);
      await again.getByLabel('Name').fill('Shared kit');
      await again.getByRole('button', { name: 'Add trainer', exact: true }).click();
      await expect(card('Shared kit')).toContainText('third-party · shared copy', slow);
      const imported = JSON.parse(await readFile(path.join(games, 'shared-kit', 'mod.json'), 'utf8'));
      expect(imported.runAcknowledged).toBeNull();
      expect(imported.derivedFrom).toMatchObject({ modId: 'field-kit', name: 'Field Kit' });

      await page.getByRole('button', { name: 'More for Field Kit', exact: true }).click();
      await card('Field Kit').getByRole('button', { name: 'Remove', exact: true }).click();
      await card('Field Kit').getByRole('button', { name: 'Remove now' }).click();
      await expect(card('Field Kit')).toHaveCount(0, slow);
      await expect(readFile(path.join(folder, 'mod.json'))).rejects.toThrow();
      expect(await readFile(picked, 'utf8')).toBe(table('Infinite ammo'));

      expect(await app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows().every(window =>
        !window.isVisible() && window.webContents.isAudioMuted()))).toBe(true);
      expect(errors).toEqual([]);
    } finally { await app.close(); }
  } finally { await rm(root, { recursive: true, force: true, maxRetries: 4 }); }
});
