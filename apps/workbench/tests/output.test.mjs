import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, writeFile, readFile, utimes, symlink, rename, unlink } from 'node:fs/promises';
import { fixtureTempDirectory } from './fixture-temp.cjs';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { resolveBuild, exportPortable, planArchive, applyArchive } from '../scripts/local-output.mjs';
import { launchWorkbench } from '../scripts/launch-workbench.mjs';

const hash = (value) => createHash('sha256').update(value).digest('hex');
async function fixture() {
  const root = await mkdtemp(path.join(fixtureTempDirectory(), 'tweakloom output & spaces-'));
  const build = path.join(root, '.workbench/workbench-build/build/Tweakloom Workbench-win32-x64');
  await mkdir(path.join(build, 'resources'), { recursive: true });
  await mkdir(path.join(build, 'locales'));
  const files = ['Tweakloom Workbench.exe', 'resources/app.asar', 'locales/en-US.pak',
    'chrome_100_percent.pak', 'chrome_200_percent.pak', 'd3dcompiler_47.dll', 'ffmpeg.dll',
    'icudtl.dat', 'resources.pak', 'v8_context_snapshot.bin',
    'vk_swiftshader.dll', 'vk_swiftshader_icd.json', 'vulkan-1.dll', 'LICENSE', 'LICENSES.chromium.html',
    'dxcompiler.dll', 'dxil.dll', 'snapshot_blob.bin', 'version'];
  for (const file of files) await writeFile(path.join(build, file), file);
  const receipt = { schema_version: 1, kind: 'unsigned-developer-tool', usable_by_owner: true,
    hardening: { instrumented: false }, executable_sha256: hash(files[0]),
    asar_sha256: hash(files[1]), stable_executable: path.join(root, '.workbench/workbench-build/current/Tweakloom Workbench-win32-x64/Tweakloom Workbench.exe') };
  await symlink(path.dirname(build), path.join(root, '.workbench/workbench-build/current'), 'junction');
  await writeFile(path.join(root, '.workbench/workbench-build/latest.json'), JSON.stringify(receipt));
  return { root, build, receipt, files };
}

test('launch uses stable receipt, separate arguments and checkout cwd, including spaces', async () => {
  const { root } = await fixture();
  let call;
  await launchWorkbench(root, ['--view=dashboard'], (exe, args, options) => {
    call = { exe, args, options };
    return { once(event, callback) { if (event === 'spawn') callback(); }, unref() {} };
  });
  assert.ok(call.exe.includes(`${path.sep}current${path.sep}`));
  assert.equal(call.options.cwd, root);
  assert.equal(call.options.shell, false);
  assert.deepEqual(call.args, [`--workbench=${path.join(root, '.workbench')}`, '--view=dashboard']);
});

test('missing, instrumented and modified builds cannot launch/export', async () => {
  const { root, build, receipt } = await fixture();
  await writeFile(path.join(build, 'resources/app.asar'), 'tampered');
  await assert.rejects(resolveBuild(root), /hash/i);
  receipt.kind = 'instrumented-test-only';
  await writeFile(path.join(root, '.workbench/workbench-build/latest.json'), JSON.stringify(receipt));
  await assert.rejects(exportPortable(root), /owner|instrumented/i);
  await assert.rejects(resolveBuild(await mkdtemp(path.join(fixtureTempDirectory(), 'missing-'))), /package:windows/);
});

test('portable export preserves full runtime, excludes receipt paths and refuses extra data', async () => {
  const { root, build, files } = await fixture();
  const result = await exportPortable(root);
  for (const file of files) assert.equal(await readFile(path.join(result, file), 'utf8'), file);
  const manifest = await readFile(path.join(result, 'portable-manifest.json'), 'utf8');
  assert.ok(!manifest.includes(root.replaceAll('\\', '\\\\')));
  await writeFile(path.join(build, 'catalog.html'), 'private');
  await assert.rejects(exportPortable(root), /Unexpected runtime/);
});

test('archive plan is dry-run, preserves state/builds and checks links and changed contents', async () => {
  const { root } = await fixture();
  const old = path.join(root, '.workbench/old.log');
  await writeFile(old, 'old');
  const date = new Date(Date.now() - 10 * 86400000);
  await utimes(old, date, date);
  const plan = await planArchive(root, ['old.log']);
  assert.equal(await readFile(old, 'utf8'), 'old');
  await writeFile(path.join(root, '.workbench/recent.log'), 'recent explicit output');
  assert.equal((await planArchive(root, ['recent.log'])).selections.length, 1);
  for (const denied of ['state.sqlite3', 'workbench-build', '../README.md', 'mirror-catalog', 'workbench-smoke-profile'])
    await assert.rejects(planArchive(root, [denied]), /eligible/);
  await writeFile(old, 'changed');
  await assert.rejects(applyArchive(root, plan, { ensureIdle: async () => {} }), /changed|recent/i);
  await writeFile(old, 'old');
  await utimes(old, date, date);
  const fresh = await planArchive(root, ['old.log']);
  const archive = await applyArchive(root, fresh, { ensureIdle: async () => {} });
  assert.equal(await readFile(path.join(archive, 'old.log'), 'utf8'), 'old');
  assert.equal(JSON.parse(await readFile(path.join(archive, 'manifest.json'), 'utf8')).status, 'complete');
  await assert.rejects(readFile(old), /ENOENT/);
});

test('archive never follows links and requires idle check', async () => {
  const { root } = await fixture();
  await symlink(path.join(root, '.workbench/workbench-build'), path.join(root, '.workbench/scratch-link'), 'junction');
  await assert.rejects(planArchive(root, ['scratch-link']), /link|Redirected/);
  await assert.rejects(planArchive(root, ['old.log', 'old.log']), /Duplicate/);
});

test('checkout-relative receipt survives relocation and rejects path substitution', async () => {
  const { root, receipt } = await fixture();
  receipt.stable_executable_relative = '.workbench/workbench-build/current/Tweakloom Workbench-win32-x64/Tweakloom Workbench.exe';
  receipt.stable_executable = 'Z:\\old-machine\\unavailable.exe';
  await writeFile(path.join(root, '.workbench/workbench-build/latest.json'), JSON.stringify(receipt));
  assert.ok((await resolveBuild(root)).executable.startsWith(root));
  receipt.stable_executable_relative = '../other.exe';
  await writeFile(path.join(root, '.workbench/workbench-build/latest.json'), JSON.stringify(receipt));
  await assert.rejects(resolveBuild(root), /Invalid stable/);
});

test('portable export refuses incomplete runtime and unreviewed extra files', async () => {
  const { root, build } = await fixture();
  await rename(path.join(build, 'icudtl.dat'), path.join(build, 'icudtl.backup'));
  await assert.rejects(exportPortable(root), /Unexpected runtime/);
  await unlink(path.join(build, 'icudtl.backup')); // only this test's synthetic fixture
  await assert.rejects(exportPortable(root), /Missing Electron runtime/);
});

test('active process gate blocks archive without moving reviewed files', async () => {
  const { root } = await fixture();
  const file = path.join(root, '.workbench/old.log');
  await writeFile(file, 'evidence');
  const date = new Date(Date.now() - 10 * 86400000);
  await utimes(file, date, date);
  const plan = await planArchive(root, ['old.log']);
  await assert.rejects(applyArchive(root, plan, { ensureIdle: async () => { throw new Error('Active process'); } }), /Active/);
  assert.equal(await readFile(file, 'utf8'), 'evidence');
  await assert.rejects(launchWorkbench(root, ['--workbench=elsewhere']), /Usage/);
});
