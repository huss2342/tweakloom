import { test, expect } from '@playwright/test';
import { captureHiddenPage, electron } from './quiet-electron';
import { cp, mkdir, mkdtemp, readFile, unlink, writeFile } from 'node:fs/promises';
import { execFileSync } from 'node:child_process';
import { createRequire } from 'node:module';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const require = createRequire(import.meta.url);
const project = fileURLToPath(new URL('../../../..', import.meta.url));

test('real sandbox bridge launches only canonical Steam URI with empty PATH and no trainer files', async ({}, testInfo) => {
  test.setTimeout(90_000);
  const base = path.join(project, '.workbench/start-game-2026-11-17/electron-fixtures');
  await mkdir(base, { recursive: true });
  const root = await mkdtemp(path.join(base, 'game-'));
  execFileSync('python', ['tests/render-controls-fixture.py', root]);
  await mkdir(path.join(root, 'data'), { recursive: true });
  await cp(path.join(root, 'research_mirror'), path.join(root, 'data/library'), { recursive: true });
  await unlink(path.join(root, 'data/library/games/1/1/trainer.json'));
  await unlink(path.join(root, 'data/library/games/1/1/binaries/trainer.dll'));
  const gamePath = path.join(root, 'data/library/games/1/1/game.json');
  const game = JSON.parse(await readFile(gamePath, 'utf8'));
  game.correlationIds = ['steam:346110'];
  await writeFile(gamePath, JSON.stringify(game));
  await cp(path.join(project, 'src'), path.join(root, 'src'), { recursive: true });
  await mkdir(path.join(root, 'tools'), { recursive: true });
  await cp(path.join(project, 'tools/trainer_plan.py'), path.join(root, 'tools/trainer_plan.py'));
  await cp(path.join(project, 'app/maintenance/python'), path.join(root, 'app/maintenance/python'), { recursive: true });
  // The shipped app carries bytecode; this fresh source copy would otherwise make the first
  // planner call compile all of trainerctl cold. Precompile with the copied bundled
  // interpreter so the cache tag matches the one the app runs.
  execFileSync(path.join(root, 'app/maintenance/python/python.exe'),
    ['-I', '-m', 'compileall', '-q', path.join(root, 'src')]);
  const steam = path.join(root, 'Steam');
  await mkdir(path.join(steam, 'steamapps/common/Fiction'), { recursive: true });
  await writeFile(path.join(steam, 'steamapps/appmanifest_346110.acf'),
    '"AppState" { "appid" "346110" "name" "Fiction" "installdir" "Fiction" }');
  const app = await electron.launch({ executablePath: require('electron'),
    args: [path.join(project, 'apps/workbench/desktop/main.cjs'), `--workbench=${path.join(root, '.workbench')}`, '--view=catalog'],
    env: { ...process.env, PATH: '', TWEAKLOOM_WORKBENCH_USER_DATA_DIR: path.join(root, 'profile'),
      TWEAKLOOM_WORKBENCH_TEST_STEAM_ROOTS: JSON.stringify([steam]), TWEAKLOOM_WORKBENCH_TEST_DISABLE_GLOBAL_SHORTCUTS: '1' } });
  try {
    // Intercept OS dispatch: this test never opens Steam or a real game.
    await app.evaluate(({ shell }) => {
      (globalThis as any).gameLaunches = [];
      shell.openExternal = async (url: string) => { (globalThis as any).gameLaunches.push(url); };
    });
    const page = await app.firstWindow();
    await page.evaluate(() => { location.hash = '#game:ark-survival-evolved'; });
    const launch = page.getByRole('button', { name: 'Start game', exact: true });
    await expect(launch).toBeEnabled();
    await captureHiddenPage(app, page, testInfo.outputPath('start-game-desktop.png'));
    await page.setViewportSize({ width: 390, height: 844 });
    await launch.scrollIntoViewIfNeeded();
    await expect(launch).toBeInViewport();
    await expect(page.getByRole('button', { name: 'Start trainer', exact: true })).toBeInViewport();
    await captureHiddenPage(app, page, testInfo.outputPath('start-game-mobile.png'));
    await launch.click();
    // The bundled planner and Steam scan have separate deadlines.
    await expect(page.locator('.game-launch-feedback')).toContainText('Launch requested in Steam', { timeout: 35_000 });
    expect(await app.evaluate(() => (globalThis as any).gameLaunches)).toEqual(['steam://run/346110']);
    const state = await page.evaluate(() => (window as any).tweakloomTrainer.state());
    expect(state.phase).toBe('idle');
    expect(state.controls).toEqual([]);
    await page.getByRole('combobox', { name: 'Game store', exact: true }).selectOption('30946');
    await expect(launch).toBeDisabled();
    await expect(page.locator('.game-launch-feedback')).toBeEmpty();
  } finally { await app.close(); }
});
