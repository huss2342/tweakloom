// Developer-local output management. Never inventories the repository.
import { copyFile, lstat, mkdir, readFile, readdir, realpath, rename, symlink, writeFile } from 'node:fs/promises';
import { createHash, randomUUID } from 'node:crypto';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { APP_NAME, BUILD_SUBDIRECTORY, INSTRUMENTED_BUILD_SUBDIRECTORY } from './inputs.mjs';
import { assertPublicationReadable, ordinary } from './publication.mjs';

export const ROOT = fileURLToPath(new URL('../../..', import.meta.url));
const RUNTIME = `${APP_NAME}-win32-x64`;
const STABLE = `.workbench/${BUILD_SUBDIRECTORY}/current/${RUNTIME}/${APP_NAME}.exe`;
const UUID = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/;
const hash = (data) => createHash('sha256').update(data).digest('hex');
const samePath = (left, right) => path.relative(left, right) === '';
const inside = (base, value) => {
  const rel = path.relative(base, value);
  return rel !== '' && rel !== '..' && !rel.startsWith(`..${path.sep}`) && !path.isAbsolute(rel);
};

async function localRoot(root) {
  const directory = path.join(root, '.workbench');
  if (!samePath(directory, await realpath(directory))) throw new Error('Redirected .workbench denied');
  return directory;
}

// Reject redirects at every level, including directory junctions. Hash regular
// single-link files so reviewed plans cannot silently archive changed output.
async function inventory(directory, prefix = '') {
  const info = await lstat(directory);
  if (info.isSymbolicLink() || !samePath(directory, await realpath(directory)))
    throw new Error(`Redirected/link output denied: ${directory}`);
  if (info.isFile() && info.nlink === 1) return [{ path: prefix, size: info.size,
    mtime_ms: info.mtimeMs, sha256: hash(await readFile(directory)) }];
  if (!info.isDirectory()) throw new Error(`Non-regular output denied: ${directory}`);
  const entries = [{ path: prefix, directory: true, mtime_ms: info.mtimeMs }];
  for (const name of (await readdir(directory)).sort())
    entries.push(...await inventory(path.join(directory, name), prefix ? `${prefix}/${name}` : name));
  return entries;
}

function verifyReceipt(root, receipt, instrumented) {
  if (receipt?.schema_version !== 1 ||
      receipt.kind !== (instrumented ? 'instrumented-test-only' : 'unsigned-developer-tool') ||
      receipt.usable_by_owner !== !instrumented || receipt.hardening?.instrumented !== instrumented)
    throw new Error('Receipt does not match the selected owner or instrumented build mode');
  if (!instrumented) {
    const relative = receipt.stable_executable_relative ??
      (typeof receipt.stable_executable === 'string' ? path.relative(root, receipt.stable_executable) : '');
    if (typeof relative !== 'string' || relative.replaceAll('\\', '/') !== STABLE)
      throw new Error('Invalid stable executable receipt path');
  }
}

async function verifyRuntime(runtime, receipt) {
  await ordinary(runtime, true);
  for (const [file, expected] of [[path.join(runtime, `${APP_NAME}.exe`), receipt.executable_sha256],
    [path.join(runtime, 'resources/app.asar'), receipt.asar_sha256]]) {
    await ordinary(file, false);
    if (hash(await readFile(file)) !== expected) throw new Error(`Build hash/file mismatch: ${file}`);
  }
}

async function readPinnedBuild(root, pin, instrumented = false) {
  const buildRoot = path.join(await localRoot(root),
    instrumented ? INSTRUMENTED_BUILD_SUBDIRECTORY : BUILD_SUBDIRECTORY);
  const output = path.dirname(pin.receiptPath);
  const id = path.basename(output);
  if (!UUID.test(id) || !samePath(pin.receiptPath, path.join(buildRoot, id, 'build.json')))
    throw new Error('Invalid immutable build receipt path');
  await ordinary(output, true);
  await ordinary(pin.receiptPath, false);
  const bytes = await readFile(pin.receiptPath);
  if (hash(bytes) !== pin.receiptSha256) throw new Error('Immutable build receipt hash mismatch');
  const receipt = JSON.parse(bytes);
  verifyReceipt(root, receipt, instrumented);
  if (receipt.build_id !== undefined && receipt.build_id !== id)
    throw new Error('Immutable build receipt generation mismatch');
  const runtime = path.join(output, RUNTIME);
  await verifyRuntime(runtime, receipt);
  return { receipt, runtime, executable: path.join(runtime, `${APP_NAME}.exe`), pin, bytes };
}

export async function resolveBuild(root, pin) {
  if (pin) return readPinnedBuild(root, pin);
  await assertPublicationReadable(root);
  const buildRoot = path.join(root, '.workbench', BUILD_SUBDIRECTORY);
  let bytes;
  try {
    await localRoot(root);
    await ordinary(buildRoot, true);
    const latest = path.join(buildRoot, 'latest.json');
    await ordinary(latest, false);
    bytes = await readFile(latest);
  } catch (error) {
    throw new Error('No readable build receipt. In apps/workbench run npm run package:windows.', { cause: error });
  }
  const receipt = JSON.parse(bytes);
  verifyReceipt(root, receipt, false);
  const executable = path.join(root, STABLE);
  const output = await realpath(path.join(buildRoot, 'current'));
  if (!samePath(path.dirname(output), buildRoot)) throw new Error('Current build escapes build root');
  const runtime = path.join(output, RUNTIME);
  const receiptPath = path.join(output, 'build.json');
  if (receipt.build_id !== undefined ||
      (UUID.test(path.basename(output)) && await ordinary(receiptPath, false, true))) {
    if (receipt.build_id !== undefined && receipt.build_id !== path.basename(output))
      throw new Error('Current build and latest receipt generation mismatch');
    const selected = await readPinnedBuild(root, { receiptPath, receiptSha256: hash(bytes) });
    await assertPublicationReadable(root);
    return selected;
  }
  await verifyRuntime(runtime, receipt);
  await assertPublicationReadable(root);
  return { receipt, executable, runtime };
}

export async function stageBuildSelection(root, pin, instrumented) {
  const selected = await readPinnedBuild(root, pin, instrumented);
  const staging = await managedDirectory(await localRoot(root), 'staging');
  const directory = path.join(staging, `build-selection-${randomUUID()}`);
  await mkdir(directory);
  const latest = path.join(directory, 'latest.json');
  await writeFile(latest, selected.bytes, { flag: 'wx' });
  if (instrumented) return { instrumented: latest };
  const current = path.join(directory, 'current');
  await symlink(path.dirname(selected.runtime), current, 'junction');
  return { current, latest };
}

// Electron's complete Windows x64 runtime, not just its exe. A new Electron
// layout fails closed until this allowlist is reviewed; no recursive source copy.
const RUNTIME_FILES = new Set([
  `${APP_NAME}.exe`, 'LICENSE', 'LICENSES.chromium.html', 'chrome_100_percent.pak',
  'chrome_200_percent.pak', 'd3dcompiler_47.dll', 'ffmpeg.dll', 'icudtl.dat',
  'resources.pak', 'v8_context_snapshot.bin',
  'vk_swiftshader.dll', 'vk_swiftshader_icd.json', 'vulkan-1.dll', 'resources/app.asar',
  'dxcompiler.dll', 'dxil.dll', 'snapshot_blob.bin', 'version',
]);

async function runtimeInventory(runtime) {
  const entries = await inventory(runtime);
  const files = entries.filter((entry) => !entry.directory);
  for (const entry of entries) {
    if (entry.directory ? !['', 'locales', 'resources'].includes(entry.path) :
      !(RUNTIME_FILES.has(entry.path) || /^locales\/[A-Za-z0-9_-]+\.pak$/.test(entry.path)))
      throw new Error(`Unexpected runtime content: ${entry.path}`);
  }
  for (const required of RUNTIME_FILES)
    if (!files.some((entry) => entry.path === required)) throw new Error(`Missing Electron runtime: ${required}`);
  if (!files.some((entry) => entry.path === 'locales/en-US.pak')) throw new Error('Missing Electron locale');
  return { entries, files };
}

const fileDigests = (files) => files.map(({ path: name, size, sha256 }) => ({ path: name, size, sha256 }));

export async function describePortableRuntime(runtime) {
  return fileDigests((await runtimeInventory(runtime)).files);
}

async function managedDirectory(base, name) {
  const directory = path.join(base, name);
  await mkdir(directory, { recursive: true });
  if (!samePath(directory, await realpath(directory))) throw new Error(`Redirected ${name} denied`);
  return directory;
}

export async function exportPortable(root, pin) {
  const { receipt, runtime, pin: verifiedPin } = await resolveBuild(root, pin);
  const { entries, files } = await runtimeInventory(runtime);
  const digests = fileDigests(files);
  if (files.find((entry) => entry.path === `${APP_NAME}.exe`)?.sha256 !== receipt.executable_sha256 ||
      files.find((entry) => entry.path === 'resources/app.asar')?.sha256 !== receipt.asar_sha256)
    throw new Error('Build hash changed before export');
  if (receipt.build_id !== undefined && JSON.stringify(receipt.runtime_files) !== JSON.stringify(digests))
    throw new Error('Electron runtime content differs from the immutable build receipt');
  const exports = await managedDirectory(await localRoot(root), 'exports');
  const destination = path.join(exports, `workbench-${randomUUID()}`);
  await mkdir(destination);
  for (const entry of entries.filter((entry) => entry.directory && entry.path))
    await mkdir(path.join(destination, entry.path));
  for (const entry of files) {
    const target = path.join(destination, entry.path);
    await copyFile(path.join(runtime, entry.path), target, 1); // COPYFILE_EXCL
    if (hash(await readFile(target)) !== entry.sha256) throw new Error('Export changed during copy');
  }
  await writeFile(path.join(destination, 'portable-manifest.json'), JSON.stringify({
    schema_version: 1, kind: 'unsigned-developer-viewer-portable',
    version: receipt.version, electron_version: receipt.electron_version,
    ...(verifiedPin && { build_receipt_sha256: verifiedPin.receiptSha256 }),
    signed: false, ships_in_release: false,
    files: digests,
  }, null, 2), { flag: 'wx' });
  await writeFile(path.join(destination, 'Start Tweakloom.cmd'),
    `@echo off\r\ncd /d "%~dp0"\r\nstart "Tweakloom Workbench" "%~dp0${APP_NAME}.exe"\r\n`, { flag: 'wx' });
  return destination;
}

function eligible(name) {
  // Only top-level, explicitly selected generated logs/scratch/staging. Never
  // state, caches, test profiles, catalogs, evidence folders or any build tree.
  return typeof name === 'string' && !/[\\/\x00-\x1f]/.test(name) &&
    (/^[A-Za-z0-9][A-Za-z0-9_.-]*\.log$/.test(name) ||
     /^scratch-[A-Za-z0-9_-]+$/.test(name) ||
     /^workbench-stage-[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/.test(name));
}

export async function planArchive(root, names) {
  const base = await localRoot(root);
  if (!Array.isArray(names) || names.length === 0) throw new Error('Select explicit eligible output names');
  if (new Set(names).size !== names.length) throw new Error('Duplicate archive selection');
  if (names.some((name) => !eligible(name))) throw new Error('Not eligible for archive');
  const selections = [];
  for (const name of names) {
    const entries = await inventory(path.join(base, name));
    if (name.endsWith('.log') && entries.some((entry) => entry.directory)) throw new Error('Log must be a file');
    if (!name.endsWith('.log') && !entries[0].directory) throw new Error('Scratch/stage must be a directory');
    selections.push({ name, entries });
  }
  return { schema_version: 1, kind: 'workbench-archive-plan', created_utc: new Date().toISOString(), selections };
}

async function ensureIdle(root) {
  if (process.platform !== 'win32') throw new Error('Archive process check requires Windows');
  // Fail closed if process inventory is unavailable. Active workbench and
  // packaging processes block all moves, including unrelated selected logs.
  const { stdout } = await promisify(execFile)('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command',
    '$ErrorActionPreference="Stop"; @(Get-CimInstance Win32_Process | Select-Object Name,ExecutablePath,CommandLine) | ConvertTo-Json -Compress'],
  { windowsHide: true, maxBuffer: 16 * 1024 * 1024 });
  const processes = JSON.parse(stdout);
  if (!Array.isArray(processes)) throw new Error('Process inventory unavailable');
  if (processes.some((entry) => entry.Name === `${APP_NAME}.exe` || /^electron\.exe$/i.test(entry.Name) ||
      /(?:^|[\\/\s"'])package-windows\.mjs(?:[\s"']|$)/i.test(entry.CommandLine ?? '') ||
      (entry.ExecutablePath && inside(path.join(root, '.workbench'), entry.ExecutablePath))))
    throw new Error('Active local workbench/build process; close it before archiving');
}

export async function applyArchive(root, plan, { ensureIdle: checkIdle = ensureIdle } = {}) {
  if (plan?.schema_version !== 1 || plan.kind !== 'workbench-archive-plan' || !Array.isArray(plan.selections))
    throw new Error('Invalid archive plan');
  const refreshed = await planArchive(root, plan.selections.map((entry) => entry.name));
  if (JSON.stringify(refreshed.selections) !== JSON.stringify(plan.selections)) throw new Error('Output changed since review');
  await checkIdle(root);
  const base = await localRoot(root);
  const archives = await managedDirectory(base, 'archive');
  const destination = path.join(archives, randomUUID());
  if (!inside(base, destination)) throw new Error('Archive target escapes .workbench');
  await mkdir(destination);
  const journal = { ...plan, status: 'in-progress', moved: [] };
  const manifest = path.join(destination, 'manifest.json');
  await writeFile(manifest, JSON.stringify(journal, null, 2), { flag: 'wx' });
  for (const selection of plan.selections) {
    await checkIdle(root);
    if (JSON.stringify(await inventory(path.join(base, selection.name))) !== JSON.stringify(selection.entries))
      throw new Error('Output changed before move; see in-progress archive manifest');
    await rename(path.join(base, selection.name), path.join(destination, selection.name));
    journal.moved.push(selection.name);
    await writeFile(manifest, JSON.stringify(journal, null, 2));
  }
  journal.status = 'complete';
  await writeFile(manifest, JSON.stringify(journal, null, 2));
  return destination;
}

async function main(args) {
  const [command, ...values] = args;
  if (command === 'export' && values.length === 0) console.log(await exportPortable(ROOT));
  else if (command === 'plan') {
    const plan = await planArchive(ROOT, values);
    const plans = await managedDirectory(await localRoot(ROOT), 'output-plans');
    const file = path.join(plans, `${randomUUID()}.json`);
    await writeFile(file, JSON.stringify(plan, null, 2), { flag: 'wx' });
    console.log(`Dry run only. Review ${file}\nApply: node apps/workbench/scripts/local-output.mjs apply ${path.basename(file)}`);
  } else if (command === 'apply' && values.length === 1 && /^[0-9a-f-]{36}\.json$/.test(values[0])) {
    const plans = await managedDirectory(await localRoot(ROOT), 'output-plans');
    const file = path.join(plans, values[0]);
    await inventory(file);
    console.log(await applyArchive(ROOT, JSON.parse(await readFile(file, 'utf8'))));
  } else throw new Error('Usage: local-output.mjs export | plan <explicit .workbench names...> | apply <reviewed-plan.json>');
}
if (process.argv[1] && samePath(fileURLToPath(import.meta.url), path.resolve(process.argv[1])))
  main(process.argv.slice(2)).catch((error) => { console.error(error.message); process.exitCode = 1; });
