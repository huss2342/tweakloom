// Prepare the checkout runtime. The outer launcher has a separate explicit command.
import { constants } from 'node:fs';
import { copyFile, mkdir, readFile, rename, rm, writeFile } from 'node:fs/promises';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { ROOT, exportPortable, resolveBuild, stageBuildSelection } from './local-output.mjs';
import { APP_NAME } from './inputs.mjs';
import { ordinary, publishGeneration, syncDirectory, syncFile, withPublicationLock } from './publication.mjs';
import { createHash, randomUUID } from 'node:crypto';

const runFile = promisify(execFile);

// Phase timings for the person watching a local build. Output only: no step
// is skipped, reordered or decided by it.
export function buildTimer(log = console.log) {
  const started = performance.now();
  const phases = [];
  const notes = [];
  const since = (from) => (performance.now() - from) / 1000;
  return {
    async phase(name, work) {
      const from = performance.now();
      log(`  ${name}...`);
      let state = 'failed';
      try {
        const result = await work();
        state = 'done';
        return result;
      } finally {
        phases.push({ name, seconds: since(from), state });
        log(`  ${name} ${state} in ${since(from).toFixed(1)}s`);
      }
    },
    note(text) {
      log(`  ${text}`);
      notes.push(text);
    },
    summary(title) {
      if (!phases.length) return;
      log(`${title}:`);
      for (const { name, seconds, state } of phases)
        log(`  ${seconds.toFixed(1).padStart(7)}s  ${name}${state === 'done' ? '' : ` (${state})`}`);
      log(`  ${since(started).toFixed(1).padStart(7)}s  total`);
      for (const text of notes) log(`  ${text}`);
    },
  };
}

export const OWN_HOST_MISSING = 'Own mods: not packaged - Rust toolchain missing';

async function compileLauncher(root, launcher, outer, run) {
  const compiler = path.join(process.env.WINDIR || 'C:\\Windows', 'Microsoft.NET/Framework64/v4.0.30319/csc.exe');
  await run(compiler, ['/nologo', '/target:winexe', '/optimize+',
    '/reference:System.Windows.Forms.dll', ...(outer ? ['/define:OUTER_LAUNCHER'] : []),
    `/out:${launcher}`, path.join(root, 'apps/workbench/scripts/Launcher.cs')], { windowsHide: true });
  await ordinary(launcher, false);
}

export async function preparePortable(root = ROOT, { pin, selectBuild = false, run = runFile, move, timer } = {}) {
  if (process.platform !== 'win32') throw new Error('Windows launcher build requires Windows');
  root = path.resolve(root);
  const own = !timer;
  timer ??= buildTimer();
  try {
    return await withPublicationLock(root, () => prepareUnderLock(root, pin, selectBuild, run, move, timer));
  } finally {
    if (own) timer.summary('Portable preparation phases');
  }
}

async function prepareUnderLock(root, pin, selectBuild, run, move, timer) {
  const workbench = path.join(root, '.workbench');
  const target = path.join(root, 'app');
  // Refuse redirects before export, compilation, archival or publication.
  await ordinary(target, true, true);
  await ordinary(path.join(root, 'Tweakloom.exe'), false, true);
  for (const name of ['staging', 'archive', 'exports'])
    await ordinary(path.join(workbench, name), true, true);

  // Resolve the selection once. Export takes only the immutable receipt, even
  // when this package has yet to be selected as the latest desktop build.
  pin ??= (await resolveBuild(root)).pin;
  if (!pin) throw new Error('No verified immutable build receipt. Run package:windows first.');
  const exported = await timer.phase('Verifying and copying Electron runtime', () => exportPortable(root, pin));
  const relative = path.relative(path.join(workbench, 'exports'), exported);
  if (!relative || relative.startsWith('..') || path.isAbsolute(relative))
    throw new Error('Portable export escapes checkout exports');
  await ordinary(exported, true);
  const staging = path.join(workbench, 'staging');
  const archive = path.join(workbench, 'archive');
  await mkdir(staging, { recursive: true });
  await mkdir(archive, { recursive: true });
  await ordinary(staging, true);
  await ordinary(archive, true);
  const launcher = path.join(staging, `Tweakloom-${randomUUID()}.exe`);
  await timer.phase('Compiling launcher', () => compileLauncher(root, launcher, false, run));
  await writeFile(path.join(exported, 'portable-location.json'), JSON.stringify({
    schema_version: 1, runtime: 'app', data: 'data/library', pages: '.workbench',
    requires_node: false, requires_python: false, external_sync_required: false,
  }, null, 2), { flag: 'wx' });
  // Complete maintenance and native helpers in the exported ordinary runtime
  // before touching live app/ or its launcher. Missing dependencies, helpers or
  // licenses preserve both. The helpers write separate folders of this
  // unpublished export, so they run side by side; publication waits for all
  // and fails if any fails (maintenance's error first, as when sequential).
  // The owner-local host builds (or comes from its verified cache) into its
  // own staging folder and joins native/ once both are ready. Without the
  // pinned Rust toolchain it is not packaged and the build says so.
  const helper = (script, extra = []) => run('python', [path.join(root, 'tools', script),
    '--project-root', root, '--app-dir', exported, ...extra],
  { cwd: root, windowsHide: true, maxBuffer: 1024 * 1024 });
  const ownStage = path.join(staging, `own-host-${randomUUID()}`);
  let maintenance, native, own;
  try {
    const results = await Promise.allSettled([
      timer.phase('Bundling maintenance Python and Node', () => helper('prepare_maintenance.py')),
      timer.phase('Building native helpers', () => helper('prepare_native.py')),
      timer.phase('Building own-mod host', () => helper('prepare_native.py', ['--own-host-stage', ownStage])),
    ]);
    for (const result of results)
      if (result.status === 'rejected') throw result.reason;
    [maintenance, native, own] = results.map(result => result.value);
    await ordinary(exported, true);
    await ordinary(path.join(exported, 'maintenance'), true);
    await ordinary(path.join(exported, 'native'), true);
    if (await ordinary(ownStage, true, true)) {
      await timer.phase('Adding own-mod host', () => helper('prepare_native.py', ['--add-own-host', ownStage]));
    } else {
      const reported = (own?.stdout ?? '').split(/\r?\n/).find(line => line.startsWith(OWN_HOST_MISSING));
      timer.note(reported?.trim() || OWN_HOST_MISSING);
    }
  } finally {
    await rm(ownStage, { recursive: true, force: true });
  }
  await timer.phase('Publishing app/ and launcher', async () => {
    const selection = selectBuild ? await stageBuildSelection(root, pin, false) : {};
    await publishGeneration(root, { runtime: exported, launcher, ...selection }, { move });
  });
  for (const result of [maintenance, native, own])
    if (result?.stdout?.trim()) console.log(result.stdout.trim());
  console.log('Portable app ready: Tweakloom.exe; ordinary runtime files in app/; library in data/library/.');
  return target;
}

async function verifyPreparedRuntime(root) {
  await ordinary(path.join(root, 'data', 'library'), true);
  await ordinary(path.join(root, 'Tweakloom.exe'), false);
  await ordinary(path.join(root, '.workbench/mirror-catalog/browser.html'), false);
  const { receipt, pin } = await resolveBuild(root);
  const app = path.join(root, 'app');
  const manifest = path.join(app, 'portable-manifest.json');
  if (await ordinary(manifest, false, true)) {
    const { build_receipt_sha256: preparedSha } = JSON.parse(await readFile(manifest, 'utf8'));
    if (preparedSha !== undefined && preparedSha !== pin?.receiptSha256)
      throw new Error('Prepared app does not match latest build. Run package:windows first.');
  }
  for (const [relative, expected] of [
    [`${APP_NAME}.exe`, receipt.executable_sha256],
    ['resources/app.asar', receipt.asar_sha256],
  ]) {
    const file = path.join(app, relative);
    await ordinary(file, false);
    if (createHash('sha256').update(await readFile(file)).digest('hex') !== expected)
      throw new Error('Prepared app does not match latest build. Run package:windows first.');
  }
}

// Archive the current bytes before replacing the entry with one same-volume
// rename. A failed rename leaves the current entry in place.
export async function publishOuter(root = ROOT, restoreName, { run = runFile, move = rename } = {}) {
  if (process.platform !== 'win32') throw new Error('Outer Windows launcher publication requires Windows');
  root = path.resolve(root);
  if (path.basename(root).toLowerCase() !== 'tweakloom')
    throw new Error('Outer launcher requires a checkout named Tweakloom');
  if (restoreName !== undefined && !/^previous-outer-launcher-[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}\.exe$/.test(restoreName))
    throw new Error('Use an archived outer launcher backup name');

  const parent = path.dirname(root);
  const entry = path.join(parent, 'Tweakloom.exe');
  const workbench = path.join(root, '.workbench');
  await ordinary(parent, true);
  return withPublicationLock(root, async () => {
    await ordinary(entry, false, true);
    if (restoreName === undefined) await verifyPreparedRuntime(root);
    const staging = path.join(workbench, 'staging');
    const archive = path.join(workbench, 'archive');
    for (const directory of [staging, archive]) {
      await mkdir(directory, { recursive: true });
      await ordinary(directory, true);
    }
    const id = randomUUID();
    const launcher = path.join(staging, `outer-launcher-${id}.exe`);
    if (restoreName === undefined) {
      await compileLauncher(root, launcher, true, run);
    } else {
      const source = path.join(archive, restoreName);
      await ordinary(source, false);
      await copyFile(source, launcher, constants.COPYFILE_EXCL);
    }
    await syncFile(launcher);

    let backup = null;
    if (await ordinary(entry, false, true)) {
      backup = path.join(archive, `previous-outer-launcher-${id}.exe`);
      const copy = path.join(staging, `outer-backup-${id}.exe`);
      await copyFile(entry, copy, constants.COPYFILE_EXCL);
      await syncFile(copy);
      await rename(copy, backup);
      await syncDirectory(archive);
    }
    await move(launcher, entry);
    await syncDirectory(parent);
    return { entry, backup };
  });
}

if (process.argv[1] && path.relative(fileURLToPath(import.meta.url), path.resolve(process.argv[1])) === '') {
  const args = process.argv.slice(2);
  if (args.length === 0) {
    await preparePortable();
  } else if (args[0] === '--publish-outer' && (args.length === 1 || (args.length === 3 && args[1] === '--restore'))) {
    const { entry, backup } = await publishOuter(ROOT, args[2]);
    console.log(`Outer launcher ready: ${entry}`);
    if (backup) console.log(`Previous outer launcher preserved: ${backup}`);
  } else {
    throw new Error('Usage: npm run publish:outer [-- --restore <backup-name>]');
  }
}
