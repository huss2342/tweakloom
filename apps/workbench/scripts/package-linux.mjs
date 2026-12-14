import { packager } from '@electron/packager';
import { execFile } from 'node:child_process';
import { constants } from 'node:fs';
import { copyFile, link, mkdir, mkdtemp, readFile, readdir, rename, rm, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { applyWorkbenchHardening } from './hardening.mjs';
import { MAX_INPUT_BYTES } from './inputs.mjs';
import { LINUX_APP_NAME, LINUX_ELECTRON, LINUX_PACKAGE_INPUTS, LINUX_RELEASE_ASSET } from './linux-inputs.mjs';
import { ordinary, syncDirectory, syncFile } from './publication.mjs';

if (process.platform !== 'linux' || process.arch !== 'x64' || process.argv.length !== 2)
  throw new Error('package:linux runs on Linux x64 and takes no arguments');

const run = promisify(execFile);
const project = fileURLToPath(new URL('..', import.meta.url));
const root = path.resolve(project, '../..');
const workbench = path.join(root, '.workbench');
const release = path.join(workbench, 'release');
const cache = path.join(workbench, 'electron-cache');
const destination = path.join(release, LINUX_RELEASE_ASSET);
const metadata = JSON.parse(await readFile(path.join(project, 'package.json'), 'utf8'));
if (metadata.devDependencies.electron !== LINUX_ELECTRON.version)
  throw new Error('Update the reviewed Linux Electron archive checksum for this version');

await ordinary(root, true);
for (const directory of [workbench, release, cache]) {
  await mkdir(directory, { recursive: true });
  await ordinary(directory, true);
}
if (await ordinary(destination, false, true))
  throw new Error(`Existing release archive retained at ${destination}`);

const job = await mkdtemp(path.join(release, '.linux-build-'));
const stage = path.join(job, 'source');
const runtime = path.join(job, LINUX_APP_NAME);

async function checkRuntime(directory) {
  for (const entry of await readdir(directory, { withFileTypes: true })) {
    const filename = path.join(directory, entry.name);
    const info = await ordinary(filename, entry.isDirectory());
    if ((info.mode & 0o6000n) !== 0n) throw new Error(`Special permission bits denied: ${entry.name}`);
    if (entry.isDirectory()) await checkRuntime(filename);
  }
}

try {
  for (const relative of LINUX_PACKAGE_INPUTS) {
    const source = path.join(project, relative);
    const info = await ordinary(source, false);
    if (info.size < 1 || info.size > MAX_INPUT_BYTES) throw new Error(`Unsafe package input: ${relative}`);
    const target = path.join(stage, relative);
    await mkdir(path.dirname(target), { recursive: true });
    await copyFile(source, target, constants.COPYFILE_EXCL);
  }
  await writeFile(path.join(stage, 'package.json'), JSON.stringify({
    name: 'tweakloom', productName: LINUX_APP_NAME, version: metadata.version,
    main: 'desktop/linux-main.cjs', description: 'Tweakloom for Linux',
  }), { flag: 'wx' });

  const output = await packager({
    dir: stage, name: LINUX_APP_NAME, executableName: LINUX_APP_NAME,
    platform: 'linux', arch: 'x64', electronVersion: LINUX_ELECTRON.version,
    out: job, tmpdir: path.join(job, 'scratch'), asar: true, prune: false,
    download: {
      cacheRoot: cache,
      checksums: { [LINUX_ELECTRON.archive]: LINUX_ELECTRON.sha256 },
    },
  });
  if (output.length !== 1 || output[0] !== path.join(job, `${LINUX_APP_NAME}-linux-x64`))
    throw new Error('Unexpected Linux Electron package output');
  await ordinary(output[0], true);
  await rename(output[0], runtime);

  const executable = path.join(runtime, LINUX_APP_NAME);
  const archive = path.join(runtime, 'resources', 'app.asar');
  await applyWorkbenchHardening(executable, archive, [...LINUX_PACKAGE_INPUTS, 'package.json'], { platform: 'linux' });
  const license = path.join(root, 'LICENSE');
  await ordinary(license, false);
  await copyFile(license, path.join(runtime, 'LICENSE-Tweakloom'), constants.COPYFILE_EXCL);
  for (const name of ['LICENSE', 'LICENSES.chromium.html']) await ordinary(path.join(runtime, name), false);
  if (((await ordinary(executable, false)).mode & 0o100n) === 0n)
    throw new Error('Packaged Linux executable is missing its executable bit');
  await checkRuntime(runtime);

  const temporary = path.join(job, LINUX_RELEASE_ASSET);
  await run('tar', ['--create', '--gzip', '--file', temporary, '--format=ustar', '--owner=0', '--group=0',
    '--numeric-owner', '--sort=name', '--directory', job, LINUX_APP_NAME], {
    timeout: 180_000, env: { ...process.env, TAR_OPTIONS: '' },
  });
  await syncFile(temporary);
  // Exclusive publication preserves the last archive on errors or concurrent builds.
  await link(temporary, destination);
  await syncDirectory(release);
  console.log(`Built ${path.relative(root, destination)}`);
} finally {
  await ordinary(job, true);
  await rm(job, { recursive: true, force: true });
}
