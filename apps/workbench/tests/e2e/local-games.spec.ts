import { test, expect } from '@playwright/test';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { electron } from './quiet-electron';
import { fixtureTempDirectory } from '../fixture-temp.cjs';

test('Start empty opens My Games and Add game creates an offline trainer page', async () => {
  const root = await mkdtemp(path.join(fixtureTempDirectory(), 'tweakloom-local-game-'));
  const workbench = path.join(root, '.workbench');
  const project = path.resolve('../..');
  const entry = path.join(root, 'entry.cjs');
  const tool = path.join(root, 'fixture.py');
  const runtime = path.resolve('desktop/trainer-native-runtime.cjs');
  try {
    await mkdir(workbench);
    await writeFile(tool, `
import json
from pathlib import Path
import sys
sys.path.insert(0, sys.argv[1])
from trainerctl.local_games import add_game
from trainerctl.mirror_browser import write_browser
from trainerctl.mirror_catalog import MirrorCatalog
root = Path(sys.argv[2])
if sys.argv[3] == 'mod_store.py':
    assert sys.argv[4] == 'add-game'
    print(json.dumps({'ok': True, 'id': add_game(root, sys.argv[5].removeprefix('--name='))}))
else:
    assert sys.argv[3] == 'refresh_library.py'
    catalog = MirrorCatalog(root / 'data/library', root / '.workbench/mirror-catalog', root, local_only=True)
    catalog.build()
    write_browser(catalog, installed_games=[])
    print('{"ok": true}')
`);
    // Run the actual game store and catalog against the fixture directory. Only
    // the bundled interpreter lookup is substituted on development checkouts.
    await writeFile(entry, `
const { execFileSync } = require('node:child_process');
const runtime = require(${JSON.stringify(runtime)});
require.cache[${JSON.stringify(runtime)}].exports = {
  ...runtime,
  createCatalogTool(root) {
    const real = runtime.createCatalogTool(root);
    return async (name, args, options) => ['mod_store.py', 'refresh_library.py'].includes(name) &&
      (name === 'refresh_library.py' || args[0] === 'add-game')
      ? JSON.parse(execFileSync('python', [${JSON.stringify(tool)}, ${JSON.stringify(path.join(project, 'src'))}, root, name, ...args], { encoding: 'utf8' }))
      : real(name, args, options);
  },
};
require(${JSON.stringify(path.resolve('desktop/main.cjs'))});
`);
    const app = await electron.launch({ args: [entry, `--workbench=${workbench}`],
      env: { ...process.env, TWEAKLOOM_WORKBENCH_USER_DATA_DIR: path.join(root, 'profile'),
        TWEAKLOOM_WORKBENCH_TEST_STEAM_ROOTS: '[]', TWEAKLOOM_WORKBENCH_TEST_DISABLE_GLOBAL_SHORTCUTS: '1' } });
    try {
      const page = await app.firstWindow();
      await page.getByRole('button', { name: 'Start empty' }).click();
      await expect(page.getByRole('heading', { name: 'My Games', exact: true })).toBeVisible();
      await page.getByText('Add game', { exact: true }).click();
      await page.getByLabel('Game name').fill('Fictional Custom Game');
      await page.getByRole('button', { name: 'Add', exact: true }).click();
      const game = page.locator('.tile').filter({ hasText: 'Fictional Custom Game' });
      await expect(game).toBeVisible();
      const id = await game.getAttribute('data-stable');
      const record = JSON.parse(await readFile(path.join(root, 'Trainers', id!, 'game.json'), 'utf8'));
      expect(record).toEqual({ id, name: 'Fictional Custom Game' });
      await game.click();
      await expect(page.getByRole('heading', { name: 'Fictional Custom Game', exact: true })).toBeVisible();
      await expect(page.getByRole('button', { name: /Add trainer/i })).toBeVisible();
    } finally { await app.close(); }
  } finally { await rm(root, { recursive: true, force: true, maxRetries: 3 }); }
});
