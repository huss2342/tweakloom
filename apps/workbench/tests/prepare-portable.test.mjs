import test from 'node:test';
import assert from 'node:assert/strict';
import * as fs from 'node:fs/promises';
import { promisify } from 'node:util';
import { execFile } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import path from 'node:path';
import { fixtureTempDirectory } from './fixture-temp.cjs';
import { buildTimer, preparePortable, publishOuter } from '../scripts/prepare-portable.mjs';
import { describePortableRuntime, resolveBuild, stageBuildSelection } from '../scripts/local-output.mjs';
import { publishGeneration, withPublicationLock } from '../scripts/publication.mjs';

const windowsTest = (name, run) => test(name, { skip: process.platform !== 'win32' }, run);
const hash = (contents) => createHash('sha256').update(contents).digest('hex');
const executable = 'Tweakloom Workbench.exe';
const runtime = 'Tweakloom Workbench-win32-x64';
const pendingName = '.workbench/publication.pending.json';
const stable = `.workbench/workbench-build/current/${runtime}/${executable}`;
const runtimeFiles = [executable, 'resources/app.asar', 'locales/en-US.pak',
  'chrome_100_percent.pak', 'chrome_200_percent.pak', 'd3dcompiler_47.dll', 'ffmpeg.dll',
  'icudtl.dat', 'resources.pak', 'v8_context_snapshot.bin',
  'vk_swiftshader.dll', 'vk_swiftshader_icd.json', 'vulkan-1.dll', 'LICENSE', 'LICENSES.chromium.html',
  'dxcompiler.dll', 'dxil.dll', 'snapshot_blob.bin', 'version'];

async function makeBuild(root, label) {
  const id = randomUUID();
  const output = path.join(root, '.workbench/workbench-build', id);
  const build = path.join(output, runtime);
  await fs.mkdir(path.join(build, 'resources'), { recursive: true });
  await fs.mkdir(path.join(build, 'locales'));
  for (const file of runtimeFiles) await fs.writeFile(path.join(build, file), `${label} ${file}`);
  const receipt = { schema_version: 1, build_id: id, kind: 'unsigned-developer-tool', usable_by_owner: true,
    hardening: { instrumented: false }, executable_sha256: hash(`${label} ${executable}`),
    asar_sha256: hash(`${label} resources/app.asar`), stable_executable_relative: stable,
    runtime_files: await describePortableRuntime(build) };
  const bytes = JSON.stringify(receipt);
  const receiptPath = path.join(output, 'build.json');
  await fs.writeFile(receiptPath, bytes, { flag: 'wx' });
  return { receiptPath, receiptSha256: hash(bytes) };
}

// Run real receipt, export and publication paths over tiny owned files.
// Stub the compiler and runtime builders to avoid starting target processes.
async function prepareFixture(t, { parentEntry = true, redirect = false, missingBuild = false,
  maintenanceFailure = false, publicationFailure = null, outerLayout = false, ownHost = 'built' } = {}) {
  const parent = await fs.mkdtemp(path.join(fixtureTempDirectory(), 'tweakloom-prepare-'));
  t.after(() => fs.rm(parent, { recursive: true, force: true, maxRetries: 5 }));
  const root = path.join(parent, outerLayout ? 'Tweakloom' : 'arbitrary checkout name');
  await fs.mkdir(path.join(root, '.workbench'), { recursive: true });
  const unrelated = path.join(parent, 'Tweakloom.exe');
  if (parentEntry) await fs.writeFile(unrelated, 'unrelated parent executable');
  const defaultPin = missingBuild ? undefined : await makeBuild(root, 'fixture');
  if (defaultPin) await withPublicationLock(root, async () => {
    await publishGeneration(root, await stageBuildSelection(root, defaultPin, false));
  });
  if (outerLayout) {
    await fs.mkdir(path.join(root, 'app', 'resources'), { recursive: true });
    await fs.mkdir(path.join(root, 'data', 'library'), { recursive: true });
    await fs.mkdir(path.join(root, '.workbench', 'mirror-catalog'));
    await fs.writeFile(path.join(root, 'app', executable), `fixture ${executable}`);
    await fs.writeFile(path.join(root, 'app', 'resources', 'app.asar'), 'fixture resources/app.asar');
    await fs.writeFile(path.join(root, '.workbench', 'mirror-catalog', 'browser.html'), '<!doctype html>');
    await fs.writeFile(path.join(root, 'Tweakloom.exe'), 'standalone launcher');
  }
  if (redirect) await fs.symlink(parent, path.join(root, 'app'), 'junction');
  const calls = [];
  const maintenanceCalls = [];
  const run = async (program, args, options) => {
    const output = args.find(arg => arg.startsWith('/out:'));
    const ownStage = args.indexOf('--own-host-stage');
    if (ownStage >= 0) {
      // Fictional owner-local host: a stage folder, or the missing-toolchain notice.
      calls.push('own host');
      if (ownHost === 'failure') throw new Error('Fixture own host failure');
      if (ownHost === 'missing')
        return { stdout: 'Own mods: not packaged - Rust toolchain missing (fixture cargo.exe not found).\n' };
      const stage = args[ownStage + 1];
      await fs.mkdir(stage);
      await fs.writeFile(path.join(stage, 'tweakloom-own-host.exe'), 'fixture own host');
      await fs.writeFile(path.join(stage, 'receipt.json'), 'fixture own receipt');
      return { stdout: 'Own mods host: built with cargo 1.99.0 in 1.0s.\n' };
    }
    const ownAdd = args.indexOf('--add-own-host');
    if (ownAdd >= 0) {
      calls.push('own host add');
      const appDir = args[args.indexOf('--app-dir') + 1];
      await fs.cp(args[ownAdd + 1], path.join(appDir, 'native', 'own'), { recursive: true });
      return { stdout: 'Own mods host staged.\n' };
    }
    if (!output) {
      const native = args[0].endsWith('prepare_native.py');
      calls.push(native ? 'native' : 'maintenance');
      if (!native) maintenanceCalls.push({ executable: program, args, cwd: options.cwd });
      if (maintenanceFailure) throw new Error('Fixture maintenance dependency failure');
      const appDir = args[args.indexOf('--app-dir') + 1];
      await fs.readFile(path.join(appDir, 'portable-location.json'));
      const folder = path.join(appDir, native ? 'native' : 'maintenance');
      await fs.mkdir(folder);
      await fs.writeFile(path.join(folder, 'runtime.json'), native ? 'fixture native' : 'fixture maintenance');
      return {};
    }
    const outer = args.includes('/define:OUTER_LAUNCHER');
    calls.push(outer ? 'outer compiler' : 'compiler');
    await fs.writeFile(output.slice(5), outer ? 'outer launcher' : 'fixture launcher');
  };
  const move = async (source, target) => {
    if (publicationFailure === 'outer-rename' && target === unrelated)
      throw new Error('Injected outer replacement failure');
    if (publicationFailure === 'launcher-rename' && target === path.join(root, 'Tweakloom.exe'))
      throw new Error('Injected launcher rename failure');
    if (publicationFailure === 'runtime-rename' && target === path.join(root, 'app'))
      throw new Error('Injected runtime rename failure');
    return fs.rename(source, target);
  };
  return { root, unrelated, defaultPin, runner: run,
    run: (options) => preparePortable(root, { run, move, ...options }),
    publish: (options) => publishOuter(root, undefined, { run, move, ...options }),
    restore: (name) => publishOuter(root, name, { run, move }), calls, maintenanceCalls };
}

async function failedGeneration(root) {
  const archive = path.join(root, '.workbench', 'archive');
  for (const name of await fs.readdir(archive)) {
    const folder = path.join(archive, name);
    if ((await fs.readdir(folder)).includes('rolled-back.json')) return folder;
  }
  assert.fail('Missing rollback evidence');
}

windowsTest('portable preparation never overwrites an unrelated parent executable', async (t) => {
  const f = await prepareFixture(t);
  await f.run();
  assert.equal(await fs.readFile(f.unrelated, 'utf8'), 'unrelated parent executable');
  assert.equal(await fs.readFile(path.join(f.root, 'Tweakloom.exe'), 'utf8'), 'fixture launcher');
  assert.equal(await fs.readFile(path.join(f.root, 'app', executable), 'utf8'), `fixture ${executable}`);
  assert.deepEqual(f.calls, ['compiler', 'maintenance', 'native', 'own host', 'own host add']);
});

windowsTest('missing verified build preserves current runtime and maintenance without invoking compiler or builder', async (t) => {
  const f = await prepareFixture(t, { missingBuild: true });
  const maintenance = path.join(f.root, 'app', 'maintenance', 'runtime.json');
  await fs.mkdir(path.dirname(maintenance), { recursive: true });
  await fs.writeFile(maintenance, 'existing maintenance');
  await fs.writeFile(path.join(f.root, 'Tweakloom.exe'), 'existing launcher');
  await assert.rejects(f.run(), /No readable build receipt/);
  assert.equal(await fs.readFile(maintenance, 'utf8'), 'existing maintenance');
  assert.equal(await fs.readFile(path.join(f.root, 'Tweakloom.exe'), 'utf8'), 'existing launcher');
  assert.deepEqual(f.calls, []);
});

windowsTest('portable preparation never creates a parent entry implicitly', async (t) => {
  const f = await prepareFixture(t, { parentEntry: false });
  await f.run();
  await assert.rejects(fs.lstat(f.unrelated), { code: 'ENOENT' });
});

windowsTest('redirected app target fails before runtime export or launcher publication', async (t) => {
  const f = await prepareFixture(t, { redirect: true });
  await assert.rejects(f.run(), /redirect|link/i);
  await assert.rejects(fs.lstat(path.join(f.root, '.workbench/exports')), { code: 'ENOENT' });
  assert.equal(await fs.readFile(f.unrelated, 'utf8'), 'unrelated parent executable');
  await assert.rejects(fs.lstat(path.join(f.root, 'Tweakloom.exe')), { code: 'ENOENT' });
});

windowsTest('maintenance helper failure preserves live runtime, maintenance, launcher and unrelated parent', async (t) => {
  const f = await prepareFixture(t, { maintenanceFailure: true });
  const live = path.join(f.root, 'app');
  await fs.mkdir(path.join(live, 'maintenance'), { recursive: true });
  await fs.writeFile(path.join(live, 'fixture-runtime'), 'previous runtime');
  await fs.writeFile(path.join(live, 'maintenance', 'runtime.json'), 'previous maintenance');
  await fs.writeFile(path.join(f.root, 'Tweakloom.exe'), 'previous launcher');
  await assert.rejects(f.run(), /Fixture maintenance dependency failure/);
  assert.equal(await fs.readFile(path.join(live, 'fixture-runtime'), 'utf8'), 'previous runtime');
  assert.equal(await fs.readFile(path.join(live, 'maintenance', 'runtime.json'), 'utf8'), 'previous maintenance');
  assert.equal(await fs.readFile(path.join(f.root, 'Tweakloom.exe'), 'utf8'), 'previous launcher');
  assert.equal(await fs.readFile(f.unrelated, 'utf8'), 'unrelated parent executable');
  const archive = path.join(f.root, '.workbench', 'archive');
  assert.equal((await fs.readdir(archive)).length, 1); // Initial desktop selection only.
});

windowsTest('first preparation helper failure publishes neither app nor launcher', async (t) => {
  const f = await prepareFixture(t, { maintenanceFailure: true });
  await assert.rejects(f.run(), /Fixture maintenance dependency failure/);
  await assert.rejects(fs.lstat(path.join(f.root, 'app')), { code: 'ENOENT' });
  await assert.rejects(fs.lstat(path.join(f.root, 'Tweakloom.exe')), { code: 'ENOENT' });
  assert.equal(await fs.readFile(f.unrelated, 'utf8'), 'unrelated parent executable');
});

windowsTest('maintenance helper builds in exported checkout runtime before complete publication', async (t) => {
  const f = await prepareFixture(t);
  await f.run();
  assert.equal(f.maintenanceCalls.length, 1);
  const call = f.maintenanceCalls[0];
  assert.equal(call.executable, 'python');
  assert.equal(call.cwd, f.root);
  assert.deepEqual(call.args.slice(0, 4), [path.join(f.root, 'tools/prepare_maintenance.py'),
    '--project-root', f.root, '--app-dir']);
  const exported = call.args[4];
  const relative = path.relative(path.join(f.root, '.workbench', 'exports'), exported);
  assert.ok(relative && !relative.startsWith('..') && !path.isAbsolute(relative));
  assert.equal(call.args.length, 5);
  assert.equal(await fs.readFile(path.join(f.root, 'app', 'maintenance', 'runtime.json'), 'utf8'),
    'fixture maintenance');
});

// Each helper waits (bounded) for the others to start, recording whether they
// did. A sequential run cannot overlap: maintenance times out waiting for them.
const HELPERS = ['maintenance', 'native', 'own'];

function overlappingHelpers(f, failures = {}) {
  const started = Object.fromEntries(HELPERS.map(name => [name, Promise.withResolvers()]));
  const all = Promise.all(HELPERS.map(name => started[name].promise));
  const finished = [];
  const overlapped = {};
  const run = async (program, args, options) => {
    if (args.some(arg => arg.startsWith('/out:')) || args.includes('--add-own-host'))
      return f.runner(program, args, options);
    const name = args.includes('--own-host-stage') ? 'own'
      : args[0].endsWith('prepare_native.py') ? 'native' : 'maintenance';
    started[name].resolve();
    overlapped[name] = await Promise.race([all.then(() => true),
      new Promise(resolve => setTimeout(() => resolve(false), 2000).unref())]);
    await new Promise(resolve => setTimeout(resolve, 50 * HELPERS.indexOf(name)));
    try {
      if (failures[name]) throw new Error(`Fixture ${name} failure`);
      return await f.runner(program, args, options);
    } finally {
      finished.push(name);
    }
  };
  return { run, finished, overlapped };
}

async function ownStages(root) {
  const names = await fs.readdir(path.join(root, '.workbench', 'staging')).catch(() => []);
  return names.filter(name => name.startsWith('own-host-'));
}

windowsTest('maintenance, native and own-host helpers overlap and publication waits for all', async (t) => {
  const f = await prepareFixture(t);
  const helpers = overlappingHelpers(f);
  await f.run({ run: helpers.run });
  assert.deepEqual(helpers.overlapped, { maintenance: true, native: true, own: true });
  assert.deepEqual(helpers.finished, ['maintenance', 'native', 'own']);
  assert.equal(await fs.readFile(path.join(f.root, 'app', 'maintenance', 'runtime.json'), 'utf8'), 'fixture maintenance');
  assert.equal(await fs.readFile(path.join(f.root, 'app', 'native', 'runtime.json'), 'utf8'), 'fixture native');
  assert.equal(await fs.readFile(path.join(f.root, 'app', 'native', 'own', 'tweakloom-own-host.exe'), 'utf8'),
    'fixture own host');
  assert.deepEqual(f.calls, ['compiler', 'maintenance', 'native', 'own host', 'own host add']);
  assert.deepEqual(await ownStages(f.root), []);
});

for (const failing of [['native'], ['maintenance', 'native'], ['own'], ['native', 'own']]) {
  windowsTest(`${failing.join(' and ')} helper failure waits for all and preserves the live pair`, async (t) => {
    const f = await prepareFixture(t);
    const live = path.join(f.root, 'app');
    await fs.mkdir(path.join(live, 'maintenance'), { recursive: true });
    await fs.writeFile(path.join(live, 'maintenance', 'runtime.json'), 'previous maintenance');
    await fs.writeFile(path.join(f.root, 'Tweakloom.exe'), 'previous launcher');
    const helpers = overlappingHelpers(f, Object.fromEntries(failing.map(name => [name, true])));
    // The first helper's error in maintenance, native, own order wins, as in a sequential run.
    await assert.rejects(f.run({ run: helpers.run }), new RegExp(`Fixture ${failing[0]} failure`));
    assert.deepEqual([...helpers.finished].sort(), HELPERS);
    assert.equal(await fs.readFile(path.join(live, 'maintenance', 'runtime.json'), 'utf8'), 'previous maintenance');
    assert.equal(await fs.readFile(path.join(f.root, 'Tweakloom.exe'), 'utf8'), 'previous launcher');
    await assert.rejects(fs.lstat(path.join(live, 'native')), { code: 'ENOENT' });
    assert.ok(!f.calls.includes('own host add'));
    assert.deepEqual(await ownStages(f.root), []);
  });
}

function recordedTimer() {
  const lines = [];
  return { lines, timer: buildTimer(line => lines.push(line)) };
}

windowsTest('own-mod host joins native/ and the phase table reports its build and staging', async (t) => {
  const f = await prepareFixture(t);
  const { lines, timer } = recordedTimer();
  await f.run({ timer });
  timer.summary('Portable preparation phases');
  assert.equal(await fs.readFile(path.join(f.root, 'app', 'native', 'own', 'receipt.json'), 'utf8'),
    'fixture own receipt');
  const table = lines.slice(lines.indexOf('Portable preparation phases:'));
  assert.ok(table.some(line => /^ +\d+\.\ds {2}Building own-mod host$/.test(line)), table.join('\n'));
  assert.ok(table.some(line => /^ +\d+\.\ds {2}Adding own-mod host$/.test(line)), table.join('\n'));
  assert.ok(!lines.some(line => line.includes('not packaged')));
});

windowsTest('missing Rust toolchain publishes without the own host and says so in the summary', async (t) => {
  const f = await prepareFixture(t, { ownHost: 'missing' });
  const { lines, timer } = recordedTimer();
  await f.run({ timer });
  timer.summary('Portable preparation phases');
  assert.equal(await fs.readFile(path.join(f.root, 'app', 'native', 'runtime.json'), 'utf8'), 'fixture native');
  await assert.rejects(fs.lstat(path.join(f.root, 'app', 'native', 'own')), { code: 'ENOENT' });
  assert.deepEqual(f.calls, ['compiler', 'maintenance', 'native', 'own host']);
  assert.equal(lines.at(-1), '  Own mods: not packaged - Rust toolchain missing (fixture cargo.exe not found).');
  assert.ok(lines.at(-2).endsWith('s  total'));
  assert.deepEqual(await ownStages(f.root), []);
});

for (const failure of ['launcher-rename', 'runtime-rename']) {
  windowsTest(`${failure} publication failure restores previous live pair and archives failed outputs`, async (t) => {
    const f = await prepareFixture(t, { publicationFailure: failure });
    const live = path.join(f.root, 'app');
    await fs.mkdir(path.join(live, 'maintenance'), { recursive: true });
    await fs.writeFile(path.join(live, 'fixture-runtime'), 'previous runtime');
    await fs.writeFile(path.join(live, 'maintenance', 'runtime.json'), 'previous maintenance');
    await fs.writeFile(path.join(live, 'portable-location.json'), 'previous location');
    await fs.writeFile(path.join(f.root, 'Tweakloom.exe'), 'previous launcher');
    await assert.rejects(f.run(), /Injected (launcher|runtime) rename failure/);
    assert.equal(await fs.readFile(path.join(live, 'fixture-runtime'), 'utf8'), 'previous runtime');
    assert.equal(await fs.readFile(path.join(live, 'maintenance', 'runtime.json'), 'utf8'), 'previous maintenance');
    assert.equal(await fs.readFile(path.join(live, 'portable-location.json'), 'utf8'), 'previous location');
    assert.equal(await fs.readFile(path.join(f.root, 'Tweakloom.exe'), 'utf8'), 'previous launcher');
    assert.equal(await fs.readFile(f.unrelated, 'utf8'), 'unrelated parent executable');
    const archive = await failedGeneration(f.root);
    assert.equal(await fs.readFile(path.join(archive, 'failed-runtime', executable), 'utf8'), `fixture ${executable}`);
    assert.equal(await fs.readFile(path.join(archive, 'failed-runtime/maintenance/runtime.json'), 'utf8'), 'fixture maintenance');
    assert.equal(await fs.readFile(path.join(archive, 'failed-launcher'), 'utf8'), 'fixture launcher');
  });
}

windowsTest('first launcher publication failure archives failed output without leaving live app or entry', async (t) => {
  const f = await prepareFixture(t, { publicationFailure: 'launcher-rename' });
  await assert.rejects(f.run(), /Injected launcher rename failure/);
  await assert.rejects(fs.lstat(path.join(f.root, 'app')), { code: 'ENOENT' });
  await assert.rejects(fs.lstat(path.join(f.root, 'Tweakloom.exe')), { code: 'ENOENT' });
  assert.equal(await fs.readFile(f.unrelated, 'utf8'), 'unrelated parent executable');
  const archive = await failedGeneration(f.root);
  assert.equal(await fs.readFile(path.join(archive, 'failed-launcher'), 'utf8'), 'fixture launcher');
});

windowsTest('explicit outer publication preserves exact previous bytes and can restore them', async (t) => {
  const f = await prepareFixture(t, { outerLayout: true });
  const original = Buffer.from([0x4d, 0x5a, 0x00, 0xff]);
  await fs.writeFile(f.unrelated, original);
  const published = await f.publish();
  assert.equal(published.entry, f.unrelated);
  assert.deepEqual(await fs.readFile(published.backup), original);
  assert.equal(await fs.readFile(f.unrelated, 'utf8'), 'outer launcher');
  assert.equal(await fs.readFile(path.join(f.root, 'Tweakloom.exe'), 'utf8'), 'standalone launcher');
  const restored = await f.restore(path.basename(published.backup));
  assert.deepEqual(await fs.readFile(f.unrelated), original);
  assert.deepEqual(await fs.readFile(published.backup), original);
  assert.equal(await fs.readFile(restored.backup, 'utf8'), 'outer launcher');
  assert.deepEqual(f.calls, ['outer compiler']);
});

windowsTest('failed outer replacement preserves both live entries and the previous outer backup', async (t) => {
  const f = await prepareFixture(t, { outerLayout: true, publicationFailure: 'outer-rename' });
  await assert.rejects(f.publish(), /Injected outer replacement failure/);
  assert.equal(await fs.readFile(f.unrelated, 'utf8'), 'unrelated parent executable');
  assert.equal(await fs.readFile(path.join(f.root, 'Tweakloom.exe'), 'utf8'), 'standalone launcher');
  const archive = path.join(f.root, '.workbench', 'archive');
  const backups = (await fs.readdir(archive)).filter(name => name.startsWith('previous-outer-launcher-'));
  assert.equal(backups.length, 1);
  assert.equal(await fs.readFile(path.join(archive, backups[0]), 'utf8'), 'unrelated parent executable');
});

windowsTest('explicit outer publication rejects renamed checkouts, linked targets and stale prepared runtimes', async (t) => {
  const renamed = await prepareFixture(t);
  await assert.rejects(renamed.publish(), /named Tweakloom/);
  const linked = await prepareFixture(t, { outerLayout: true });
  await fs.link(linked.unrelated, path.join(linked.root, 'linked-outer'));
  await assert.rejects(linked.publish(), /link/i);
  const stale = await prepareFixture(t, { outerLayout: true });
  await fs.writeFile(path.join(stale.root, 'app', 'resources', 'app.asar'), 'stale ASAR');
  await assert.rejects(stale.publish(), /latest build/);
  await assert.rejects(stale.restore('../Tweakloom.exe'), /backup name/);
  const missingPage = await prepareFixture(t, { outerLayout: true });
  await fs.unlink(path.join(missingPage.root, '.workbench', 'mirror-catalog', 'browser.html'));
  await assert.rejects(missingPage.publish(), { code: 'ENOENT' });
  assert.deepEqual(renamed.calls.concat(linked.calls, stale.calls, missingPage.calls), []);
  for (const f of [renamed, linked, stale, missingPage])
    assert.equal(await fs.readFile(f.unrelated, 'utf8'), 'unrelated parent executable');
});

windowsTest('outer launcher operations reject overlap and can be retried after the first finishes', async (t) => {
  const f = await prepareFixture(t, { outerLayout: true });
  const results = await Promise.allSettled([f.publish(), f.publish()]);
  const published = results.find(result => result.status === 'fulfilled');
  const blocked = results.find(result => result.status === 'rejected');
  assert.ok(published);
  assert.equal(blocked?.reason.code, 'EBUSY');
  assert.deepEqual(f.calls, ['outer compiler']);
  await f.restore(path.basename(published.value.backup));
  assert.equal(await fs.readFile(f.unrelated, 'utf8'), 'unrelated parent executable');
});

windowsTest('a package installs its pinned generation and excludes competing package, prep and outer writes', async (t) => {
  const f = await prepareFixture(t, { outerLayout: true });
  const pinA = await makeBuild(f.root, 'package A');
  const pinB = await makeBuild(f.root, 'package B');
  const liveEntry = path.join(f.root, 'Tweakloom.exe');
  const paused = Promise.withResolvers();
  const resume = Promise.withResolvers();
  const first = f.run({ pin: pinA, selectBuild: true, move: async (source, target) => {
    if (target === liveEntry) {
      paused.resolve();
      await resume.promise;
    }
    await fs.rename(source, target);
  } });
  first.catch(paused.reject);
  try {
    await paused.promise;
    await assert.rejects(resolveBuild(f.root), /publication is pending/);
    await assert.rejects(f.run({ pin: pinB, selectBuild: true }), { code: 'EBUSY' });
    await assert.rejects(f.run(), { code: 'EBUSY' });
    await assert.rejects(f.publish(), { code: 'EBUSY' });
    assert.equal(await fs.readFile(liveEntry, 'utf8'), 'standalone launcher');
  } finally {
    resume.resolve();
    await first;
  }
  const assertInstalled = async (pin, label, launcher) => {
    const selected = await resolveBuild(f.root);
    assert.deepEqual(selected.pin, pin);
    assert.ok(selected.executable.startsWith(path.dirname(pin.receiptPath)));
    assert.equal(await fs.readFile(path.join(f.root, 'app', executable), 'utf8'), `${label} ${executable}`);
    assert.equal(await fs.readFile(liveEntry, 'utf8'), launcher);
  };
  await assertInstalled(pinA, 'package A', 'fixture launcher');
  const runnerB = async (program, args, options) => {
    const output = args.find(arg => arg.startsWith('/out:'));
    if (!output) return f.runner(program, args, options);
    await fs.writeFile(output.slice(5), 'launcher B');
  };
  await assert.rejects(f.run({ pin: pinB, selectBuild: true, run: runnerB, move: async (source, target) => {
    if (path.basename(target) === 'latest.json') throw new Error('Fixture latest failure');
    await fs.rename(source, target);
  } }), /Fixture latest failure/);
  await assertInstalled(pinA, 'package A', 'fixture launcher');
  await f.run({ pin: pinB, selectBuild: true, run: runnerB });
  await assertInstalled(pinB, 'package B', 'launcher B');
});

windowsTest('an explicit pin avoids mutable selection and rejects changed receipt or adjacent runtime bytes', async (t) => {
  const f = await prepareFixture(t, { missingBuild: true });
  const pin = await makeBuild(f.root, 'pinned');
  const original = await fs.readFile(pin.receiptPath);
  await fs.appendFile(pin.receiptPath, '\n');
  await assert.rejects(f.run({ pin }), /immutable build receipt hash mismatch/i);
  await fs.writeFile(pin.receiptPath, original);
  const adjacent = path.join(path.dirname(pin.receiptPath), runtime, 'ffmpeg.dll');
  await fs.writeFile(adjacent, 'changed adjacent file');
  await assert.rejects(f.run({ pin }), /runtime content differs from the immutable build receipt/);
  assert.deepEqual(f.calls, []);
  await fs.writeFile(adjacent, 'pinned ffmpeg.dll');
  await f.run({ pin, selectBuild: true });
  const manifest = JSON.parse(await fs.readFile(path.join(f.root, 'app/portable-manifest.json'), 'utf8'));
  assert.equal(manifest.build_receipt_sha256, pin.receiptSha256);
  assert.deepEqual((await resolveBuild(f.root)).pin, pin);
});

const CRASH_CHILD_BUDGET_MS = 120_000;

async function crashAfterRename(root, pin, cut, portableOnly = false) {
  const staging = path.join(root, '.workbench', `crash-fixture-${randomUUID()}`);
  const app = path.join(staging, 'app');
  const launcher = path.join(staging, 'launcher.exe');
  await fs.mkdir(app, { recursive: true });
  await fs.writeFile(path.join(app, executable), 'candidate runtime');
  await fs.writeFile(launcher, 'candidate launcher');
  const selection = portableOnly ? {} : await stageBuildSelection(root, pin, false);
  const candidates = { runtime: app, launcher, ...selection };
  const module = new URL('../scripts/publication.mjs', import.meta.url).href;
  const child = `
    import { rename } from 'node:fs/promises';
    import { publishGeneration, withPublicationLock } from ${JSON.stringify(module)};
    const [root, sources, boundary] = process.argv.slice(1);
    let moves = 0;
    await withPublicationLock(root, () => publishGeneration(root, JSON.parse(sources), {
      move: async (source, target) => {
        await rename(source, target);
        if (++moves === Number(boundary)) process.exit(73);
      },
    }));
  `;
  // Only a hang guard: the child fsyncs every staged file, which can take far
  // longer than usual on a loaded disk. Node reports a child killed by this
  // timeout as code null, so say so instead of failing on a missing 73.
  const started = Date.now();
  const failure = await promisify(execFile)(process.execPath, ['--input-type=module', '-e', child,
    root, JSON.stringify(candidates), String(cut)], { windowsHide: true, timeout: CRASH_CHILD_BUDGET_MS })
    .then(() => null, (error) => error);
  assert.ok(failure, `publication finished instead of stopping after rename ${cut}`);
  assert.ok(!failure.killed, `crash child did not reach rename ${cut} within ${CRASH_CHILD_BUDGET_MS} ms `
    + `(killed after ${Date.now() - started} ms; a time budget, not an exit code)`);
  assert.equal(failure.code, 73, `crash child failed before rename ${cut}: ${failure.stderr}`);
}

test('process exit after each live rename recovers the previous portable pair and desktop selection', async (t) => {
  for (let boundary = 1; boundary <= 7; boundary++) {
    await t.test(`after rename ${boundary}`, async (subtest) => {
      const f = await prepareFixture(subtest, { outerLayout: true });
      const candidate = await makeBuild(f.root, 'candidate package');
      await crashAfterRename(f.root, candidate, boundary);
      if (boundary < 7) await assert.rejects(resolveBuild(f.root), /publication is pending/);
      await withPublicationLock(f.root, async () => {});
      const committed = boundary === 7;
      assert.deepEqual((await resolveBuild(f.root)).pin, committed ? candidate : f.defaultPin);
      assert.equal(await fs.readFile(path.join(f.root, 'app', executable), 'utf8'),
        committed ? 'candidate runtime' : `fixture ${executable}`);
      assert.equal(await fs.readFile(path.join(f.root, 'Tweakloom.exe'), 'utf8'),
        committed ? 'candidate launcher' : 'standalone launcher');
      assert.equal(await fs.readFile(f.unrelated, 'utf8'), 'unrelated parent executable');
      await assert.rejects(fs.lstat(path.join(f.root, pendingName)), { code: 'ENOENT' });
      if (!committed) assert.ok(await failedGeneration(f.root));
    });
  }
});

test('interrupted first publication and incomplete prior pairs recover the exact prior presence', async (t) => {
  for (const prior of ['neither', 'runtime only', 'launcher only']) {
    await t.test(prior, async (subtest) => {
      const f = await prepareFixture(subtest, { missingBuild: true });
      const liveRuntime = path.join(f.root, 'app');
      const liveEntry = path.join(f.root, 'Tweakloom.exe');
      if (prior === 'runtime only') {
        await fs.mkdir(liveRuntime);
        await fs.writeFile(path.join(liveRuntime, executable), 'previous runtime');
      }
      if (prior === 'launcher only') await fs.writeFile(liveEntry, 'previous launcher');
      await crashAfterRename(f.root, null, prior === 'runtime only' ? 3 : 2, true);
      await withPublicationLock(f.root, async () => {});
      if (prior === 'runtime only')
        assert.equal(await fs.readFile(path.join(liveRuntime, executable), 'utf8'), 'previous runtime');
      else await assert.rejects(fs.lstat(liveRuntime), { code: 'ENOENT' });
      if (prior === 'launcher only') assert.equal(await fs.readFile(liveEntry, 'utf8'), 'previous launcher');
      else await assert.rejects(fs.lstat(liveEntry), { code: 'ENOENT' });
      const failed = await failedGeneration(f.root);
      assert.equal(await fs.readFile(path.join(failed, 'failed-runtime', executable), 'utf8'), 'candidate runtime');
      assert.equal(await fs.readFile(path.join(failed, 'failed-launcher'), 'utf8'), 'candidate launcher');
    });
  }
});

test('recovery holds all remaining artifacts when a prior backup is missing or the live entry is foreign', async (t) => {
  for (const problem of ['missing runtime backup', 'foreign launcher']) {
    await t.test(problem, async (subtest) => {
      const f = await prepareFixture(subtest, { outerLayout: true });
      await crashAfterRename(f.root, null, 3, true);
      const pending = path.join(f.root, pendingName);
      const journal = JSON.parse(await fs.readFile(pending, 'utf8'));
      const archive = path.join(f.root, '.workbench', 'archive', `publication-${journal.id}`);
      const liveLauncher = path.join(f.root, 'Tweakloom.exe');
      if (problem === 'missing runtime backup') {
        await fs.rename(path.join(archive, 'previous-runtime'), path.join(archive, 'held-runtime'));
      } else {
        await fs.rename(liveLauncher, path.join(archive, 'held-launcher'));
        await fs.writeFile(liveLauncher, 'foreign launcher');
      }
      await assert.rejects(withPublicationLock(f.root, async () => assert.fail('ran without recovery')),
        /recovery requires inspection/);
      assert.equal(await fs.readFile(path.join(f.root, 'app', executable), 'utf8'), 'candidate runtime');
      assert.equal(await fs.readFile(liveLauncher, 'utf8'),
        problem === 'missing runtime backup' ? 'candidate launcher' : 'foreign launcher');
      assert.equal(await fs.readFile(path.join(archive, 'previous-launcher'), 'utf8'), 'standalone launcher');
      assert.ok(await fs.lstat(pending));
    });
  }
});
