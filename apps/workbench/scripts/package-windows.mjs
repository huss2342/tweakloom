// Stage only the reviewed workbench viewer inputs. No recursive checkout copy,
// no generated catalog, no mirror data, no customer launcher code, no tests.
import { packager } from '@electron/packager';
import { constants } from 'node:fs';
import { copyFile, lstat, mkdir, readFile, realpath, writeFile } from 'node:fs/promises';
import { createHash, randomUUID } from 'node:crypto';
import { applyWorkbenchHardening } from './hardening.mjs';
import { describePortableRuntime, stageBuildSelection } from './local-output.mjs';
import { buildTimer, preparePortable } from './prepare-portable.mjs';
import { publishGeneration, syncDirectory, syncFile, syncRuntime, withPublicationLock } from './publication.mjs';
import {
  windowsElectronDownload,
  windowsElectronRelease,
} from '../../../tools/electron-windows-release.mjs';
import {
  APP_NAME,
  BUILD_SUBDIRECTORY,
  INSTRUMENTED_BUILD_SUBDIRECTORY,
  MAX_INPUT_BYTES,
  PACKAGE_INPUTS,
  STAGE_PREFIX,
} from './inputs.mjs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const project = fileURLToPath(new URL('..', import.meta.url));
const root = path.resolve(project, '../..');
const workbench = path.join(root, '.workbench');
const args = process.argv.slice(2);
if (args.length > 1 || args.some((arg) => !['--instrumented', '--desktop-only'].includes(arg)))
  throw new Error('Usage: package-windows.mjs [--instrumented | --desktop-only]');
const instrumented = args[0] === '--instrumented';
const desktopOnly = args[0] === '--desktop-only';
const timer = buildTimer();

await mkdir(workbench, { recursive: true });
if (path.relative(workbench, await realpath(workbench)) !== '')
  throw new Error('Redirected build root denied');

const id = randomUUID();
const stagingRoot = path.join(workbench, 'staging');
await mkdir(stagingRoot, { recursive: true });
if (path.relative(stagingRoot, await realpath(stagingRoot)) !== '')
  throw new Error('Redirected staging root denied');
const stage = path.join(stagingRoot, `${STAGE_PREFIX}${id}`);
const buildRoot = path.join(workbench, instrumented ? INSTRUMENTED_BUILD_SUBDIRECTORY : BUILD_SUBDIRECTORY);
await mkdir(buildRoot, { recursive: true });
if (
  (await lstat(buildRoot)).isSymbolicLink() ||
  path.relative(buildRoot, await realpath(buildRoot)) !== ''
)
  throw new Error('Redirected build output denied');
const output = path.join(buildRoot, id);
await mkdir(stage);
await mkdir(output);
if (path.relative(output, await realpath(output)) !== '')
  throw new Error('Redirected output denied');

const metadata = JSON.parse(await readFile(path.join(project, 'package.json'), 'utf8'));
for (const directory of new Set(PACKAGE_INPUTS.map((name) => path.dirname(name))))
  await mkdir(path.join(stage, directory), { recursive: true });

await timer.phase('Staging reviewed inputs', async () => {
  for (const relative of PACKAGE_INPUTS) {
    const source = path.join(project, relative);
    const info = await lstat(source);
    if (
      !info.isFile() ||
      info.isSymbolicLink() ||
      info.nlink !== 1 ||
      info.size === 0 ||
      info.size > MAX_INPUT_BYTES ||
      path.relative(source, await realpath(source)) !== ''
    )
      throw new Error(`Unsafe package input: ${relative}`);
    await copyFile(source, path.join(stage, relative), constants.COPYFILE_EXCL);
  }

  await writeFile(
    path.join(stage, 'package.json'),
    JSON.stringify({
      name: metadata.name,
      productName: metadata.productName,
      version: metadata.version,
      main: 'desktop/main.cjs',
      description: metadata.description,
    }),
    { flag: 'wx' }
  );
});

const builds = await timer.phase('Packaging Electron runtime', () => packager({
  dir: stage,
  name: APP_NAME,
  executableName: APP_NAME,
  platform: 'win32',
  arch: 'x64',
  electronVersion: metadata.devDependencies.electron,
  out: output,
  tmpdir: path.join(output, 'packager-tmp'),
  asar: true,
  prune: false,
  download: windowsElectronDownload(metadata.devDependencies.electron, path.join(workbench, 'electron-cache')),
  win32metadata: {
    CompanyName: 'Tweakloom',
    FileDescription: 'Tweakloom developer workbench viewer',
    ProductName: APP_NAME,
  },
}));
if (builds.length !== 1) throw new Error('Unexpected build output');

const executable = path.join(builds[0], `${APP_NAME}.exe`);
const archive = path.join(builds[0], 'resources', 'app.asar');
const hardening = await timer.phase('Applying fuses and verifying archive', () => applyWorkbenchHardening(
  executable,
  archive,
  [...PACKAGE_INPUTS, 'package.json'],
  { instrumented }
));

// One runtime inventory hashes every file once; the executable and archive
// digests are read from it instead of hashing those files a second time.
const runtimeFiles = await timer.phase('Hashing build receipt', () =>
  describePortableRuntime(path.dirname(executable)));
const runtimeDigest = (file) => {
  const relative = path.relative(path.dirname(executable), file).split(path.sep).join('/');
  const digest = runtimeFiles.find((entry) => entry.path === relative)?.sha256;
  if (typeof digest !== 'string') throw new Error(`Runtime inventory lacks ${relative}`);
  return digest;
};
const receipt = {
  schema_version: 1,
  build_id: id,
  kind: instrumented ? 'instrumented-test-only' : 'unsigned-developer-tool',
  version: metadata.version,
  electron_version: metadata.devDependencies.electron,
  electron_archive_sha256: windowsElectronRelease.sha256,
  platform: 'win32',
  architecture: 'x64',
  hardening,
  executable,
  asar: archive,
  executable_sha256: runtimeDigest(executable),
  asar_sha256: runtimeDigest(archive),
  runtime_files: runtimeFiles,
  inputs: PACKAGE_INPUTS,
  signed: false,
  ships_in_release: false,
  usable_by_owner: !instrumented,
};
// An instrumented copy must never become the build people are pointed at.
if (!instrumented) {
  // Record the future stable path in the immutable receipt before selection.
  const current = path.join(buildRoot, 'current');
  receipt.stable_executable = path.join(
    current,
    `${APP_NAME}-win32-x64`,
    `${APP_NAME}.exe`
  );
  receipt.stable_executable_relative = path.relative(root, receipt.stable_executable).split(path.sep).join('/');
}
const receiptPath = path.join(output, 'build.json');
const bytes = JSON.stringify(receipt, null, 2);
await timer.phase('Flushing build to disk', async () => {
  await syncRuntime(path.dirname(executable));
  await writeFile(receiptPath, bytes, { flag: 'wx' });
  await syncFile(receiptPath);
  await syncDirectory(output);
  await syncDirectory(buildRoot);
});
const pin = { receiptPath, receiptSha256: createHash('sha256').update(bytes).digest('hex') };
if (!instrumented && !desktopOnly && process.platform === 'win32') {
  await preparePortable(root, { pin, selectBuild: true, timer });
} else {
  await withPublicationLock(root, async () => {
    await publishGeneration(root, await stageBuildSelection(root, pin, instrumented));
  });
}
console.log(
  instrumented
    ? `Instrumented test-only build (inspection fuses enabled, do not use): ${executable}`
    : `Unsigned local developer build: ${executable}`
);
console.log('Not the customer launcher. No installer, signing, publication or release packaging.');
timer.summary('Desktop build phases');
