import { test, expect } from '@playwright/test';
import { electron } from './quiet-electron';
import { createRequire } from 'node:module';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { fixtureTempDirectory } from '../fixture-temp.cjs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const require = createRequire(import.meta.url);
const desktop = fileURLToPath(new URL('../../desktop/', import.meta.url));

test('native refresh reports a partial dashboard update accurately', async () => {
  const root = await mkdtemp(path.join(fixtureTempDirectory(), 'tweakloom-partial-refresh-'));
  const workbench = path.join(root, '.workbench');
  const runtime = path.join(desktop, 'trainer-native-runtime.cjs');
  try {
    await mkdir(path.join(workbench, 'mirror-catalog'), { recursive: true });
    await writeFile(path.join(workbench, 'mirror-catalog/browser.html'), '<!doctype html><h1>Fictional library</h1>');
    const entry = path.join(root, 'fixture.cjs');
    await writeFile(entry, `
      const { dialog } = require('electron');
      const runtime = require(${JSON.stringify(runtime)});
      require.cache[${JSON.stringify(runtime)}].exports = { ...runtime,
        createCatalogTool: () => async () => ({ok:false, code:'REFRESH_PARTIAL'}) };
      globalThis.feedback = [];
      dialog.showMessageBox = async (_window, options) => {
        globalThis.feedback.push(options); return {response:0,checkboxChecked:false};
      };
      require(${JSON.stringify(path.join(desktop, 'main.cjs'))});
    `);
    const app = await electron.launch({executablePath:require('electron'), chromiumSandbox:true,
      args:[entry, '--workbench='+workbench, '--view=catalog'],
      env:{...process.env,TWEAKLOOM_WORKBENCH_USER_DATA_DIR:path.join(root,'profile'),
        TWEAKLOOM_WORKBENCH_TEST_STEAM_ROOTS:'[]',TWEAKLOOM_WORKBENCH_TEST_DISABLE_GLOBAL_SHORTCUTS:'1'}});
    try {
      const page = await app.firstWindow();
      await expect(page.getByRole('heading')).toHaveText('Fictional library');
      await app.evaluate(({BrowserWindow,Menu}) => {
        Menu.getApplicationMenu()!.getMenuItemById('view-refresh-library')!.click(undefined,BrowserWindow.getAllWindows()[0]);
      });
      await expect.poll(() => app.evaluate(() => (globalThis as any).feedback)).toEqual([
        expect.objectContaining({type:'warning',message:'Library updated, but the dashboard could not be refreshed.',
          detail:'Retry Refresh local library to bring both views up to date.'})]);
      await expect(page.getByRole('heading')).toHaveText('Fictional library');
      expect(await app.evaluate(({Menu})=>Menu.getApplicationMenu()!.getMenuItemById('view-refresh-library')!.enabled)).toBe(true);
    } finally { await app.close(); }
  } finally { await rm(root,{recursive:true,force:true,maxRetries:3}); }
});
