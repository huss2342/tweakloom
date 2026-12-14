import test from 'node:test';
import assert from 'node:assert/strict';
import { lstat, mkdir, mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import { createHash, randomUUID } from 'node:crypto';
import { fixtureTempDirectory } from './fixture-temp.cjs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  APP_NAME,
  FUSE_POLICY,
  INSTRUMENTED_BUILD_SUBDIRECTORY,
  MAX_INPUT_BYTES,
  PACKAGE_INPUTS,
} from '../scripts/inputs.mjs';
import { LINUX_ELECTRON, LINUX_PACKAGE_INPUTS, LINUX_RELEASE_ASSET } from '../scripts/linux-inputs.mjs';
import { exportPortable, stageBuildSelection } from '../scripts/local-output.mjs';
import { publishGeneration, withPublicationLock } from '../scripts/publication.mjs';

const project = fileURLToPath(new URL('..', import.meta.url));
const staged = new Set([...PACKAGE_INPUTS, ...LINUX_PACKAGE_INPUTS]);

test('every reviewed input exists as one real file within the size cap', async () => {
  for (const relative of staged) {
    const file = path.join(project, relative);
    const info = await lstat(file);
    assert.ok(info.isFile(), `${relative} is not a file`);
    assert.ok(!info.isSymbolicLink(), `${relative} is a symlink`);
    assert.equal(info.nlink, 1, `${relative} has hard links`);
    assert.ok(info.size > 0 && info.size <= MAX_INPUT_BYTES, `${relative} size out of range`);
    assert.ok(!relative.startsWith('..') && !path.isAbsolute(relative));
    assert.ok(!relative.includes('launcher'), 'workbench must not stage launcher code');
  }
});

test('nothing in desktop/ or shell/ is silently left out of the package', async () => {
  for (const directory of ['desktop', 'shell']) {
    for (const name of await readdir(path.join(project, directory))) {
      const relative = `${directory}/${name}`;
      assert.ok(staged.has(relative), `${relative} exists but is not a reviewed input`);
    }
  }
});

test('tests, scripts and node_modules never enter the staged app', () => {
  for (const relative of staged) {
    assert.ok(!relative.startsWith('tests/'), relative);
    assert.ok(!relative.startsWith('scripts/'), relative);
    assert.ok(!relative.startsWith('node_modules/'), relative);
    assert.ok(!relative.includes('.workbench'), relative);
    assert.ok(!relative.includes('mirror-catalog'), relative);
  }
});

test('the fuse policy keeps the executable from becoming a node runner', () => {
  assert.equal(FUSE_POLICY.RunAsNode, false);
  assert.equal(FUSE_POLICY.EnableNodeOptionsEnvironmentVariable, false);
  assert.equal(FUSE_POLICY.EnableNodeCliInspectArguments, false);
  assert.equal(FUSE_POLICY.GrantFileProtocolExtraPrivileges, false);
  assert.equal(FUSE_POLICY.LoadBrowserProcessSpecificV8Snapshot, false);
  assert.equal(FUSE_POLICY.OnlyLoadAppFromAsar, true);
  assert.equal(FUSE_POLICY.EnableCookieEncryption, true);
  assert.equal(FUSE_POLICY.EnableEmbeddedAsarIntegrityValidation, true);
});

test('the workbench is a distinct program from the customer launcher', async () => {
  assert.notEqual(APP_NAME, 'Tweakloom');
  const receipt = await readFile(path.join(project, 'package.json'), 'utf8');
  assert.ok(receipt.includes('"private": true'));
  assert.ok(!APP_NAME.includes('Launcher'));
});

test('outer entry publication has its own explicit npm command', async () => {
  const { scripts } = JSON.parse(await readFile(path.join(project, 'package.json'), 'utf8'));
  assert.equal(scripts['package:windows'], 'node scripts/package-windows.mjs');
  assert.equal(scripts['prepare:portable'], 'node scripts/prepare-portable.mjs');
  assert.equal(scripts['publish:outer'], 'node scripts/prepare-portable.mjs --publish-outer');
});

test('Linux release has a reviewed runtime pin, Linux entry point and separate packaging commands', async () => {
  const { scripts, devDependencies } = JSON.parse(await readFile(path.join(project, 'package.json'), 'utf8'));
  assert.equal(devDependencies.electron, LINUX_ELECTRON.version);
  assert.match(LINUX_ELECTRON.sha256, /^[0-9a-f]{64}$/);
  assert.equal(LINUX_ELECTRON.archive, `electron-v${LINUX_ELECTRON.version}-linux-x64.zip`);
  assert.equal(LINUX_RELEASE_ASSET, 'Tweakloom-linux-x64.tar.gz');
  assert.equal(scripts['package:linux'], 'node scripts/package-linux.mjs');
  assert.equal(scripts['smoke:linux'], 'node scripts/smoke-linux.mjs');
  assert.ok(LINUX_PACKAGE_INPUTS.includes('desktop/linux-main.cjs'));
  assert.deepEqual(PACKAGE_INPUTS.filter((file) => LINUX_PACKAGE_INPUTS.includes(file)),
    ['desktop/offline.cjs', 'shell/theme.css']);
});

test('instrumented publication selects only its test pointer and cannot be exported by pin', async (t) => {
  const root = await mkdtemp(path.join(fixtureTempDirectory(), 'tweakloom-instrumented-'));
  t.after(() => rm(root, { recursive: true, force: true, maxRetries: 5 }));
  const id = randomUUID();
  const output = path.join(root, '.workbench', INSTRUMENTED_BUILD_SUBDIRECTORY, id);
  const runtime = path.join(output, `${APP_NAME}-win32-x64`);
  await mkdir(path.join(runtime, 'resources'), { recursive: true });
  await writeFile(path.join(runtime, `${APP_NAME}.exe`), 'fixture executable');
  await writeFile(path.join(runtime, 'resources/app.asar'), 'fixture archive');
  const hash = (bytes) => createHash('sha256').update(bytes).digest('hex');
  const bytes = JSON.stringify({
    schema_version: 1, build_id: id, kind: 'instrumented-test-only', usable_by_owner: false,
    hardening: { instrumented: true }, executable_sha256: hash('fixture executable'),
    asar_sha256: hash('fixture archive'),
  });
  const receiptPath = path.join(output, 'build.json');
  await writeFile(receiptPath, bytes);
  const pin = { receiptPath, receiptSha256: hash(bytes) };
  await withPublicationLock(root, async () => {
    await publishGeneration(root, await stageBuildSelection(root, pin, true));
  });
  assert.equal(await readFile(path.join(output, '..', 'instrumented-latest.json'), 'utf8'), bytes);
  await assert.rejects(lstat(path.join(root, '.workbench/workbench-build')), { code: 'ENOENT' });
  await assert.rejects(exportPortable(root, pin), /invalid immutable build receipt path/i);
});
