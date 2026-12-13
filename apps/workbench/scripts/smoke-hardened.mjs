// Verifies the hardened, non-instrumented executable: first by reading its
// build receipt and fuse wire, then by really launching it and reading the
// window title Windows reports. The hardened fuses block a main-process
// inspector, so this checks the process from outside instead of driving it.
import { spawn, spawnSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { randomUUID } from 'node:crypto';
import { APP_NAME, PACKAGE_INPUTS } from './inputs.mjs';
import { resolveBuild, ROOT } from './local-output.mjs';
import { verifyWorkbenchHardening } from './hardening.mjs';

const require = createRequire(import.meta.url);
const policy = require('../desktop/policy.cjs');
const project = fileURLToPath(new URL('..', import.meta.url));
const workbench = path.resolve(project, '../../.workbench');
const [fixture, ...extraArgs] = process.argv.slice(2);
if (extraArgs.length || (fixture && !path.isAbsolute(fixture)))
  throw new Error('Usage: smoke-hardened.mjs [absolute fixture .workbench path]');
const pages = fixture ?? workbench;
const problems = [];
const note = (ok, label, detail = '') => {
  console.log(`${ok ? '[OK ]' : '[FAIL]'} ${label}${detail ? ` — ${detail}` : ''}`);
  if (!ok) problems.push(label);
};

const { receipt, runtime } = await resolveBuild(ROOT);
// Keep all launches on the checked build even if another build updates current.
const launchTarget = path.join(runtime, `${APP_NAME}.exe`);
const archive = path.join(runtime, 'resources', 'app.asar');
const hardening = await verifyWorkbenchHardening(launchTarget, archive, [...PACKAGE_INPUTS, 'package.json']);
const pin = JSON.parse(readFileSync(path.join(project, 'package.json'), 'utf8')).devDependencies.electron;

note(receipt.kind === 'unsigned-developer-tool', 'the build is the developer tool, not a test copy', receipt.kind);
note(receipt.electron_version === pin, 'the build uses the locked Electron version', receipt.electron_version);
note(receipt.signed === false && receipt.ships_in_release === false, 'unsigned and never ships');
note(hardening.asar_header_sha256 === receipt.hardening.asar_header_sha256 &&
  hardening.archive_sha256 === receipt.asar_sha256, 'the archive matches its receipt');
note(true, 'verified executable and archive hashes, fuse wire and archive contents');

// Refuse stale or inconsistent builds before opening any window.
if (problems.length) process.exit(1);

// Use UTF-8 so localized Windows output is decoded correctly.
const powershell = (command) =>
  spawnSync(
    'powershell.exe',
    [
      '-NoProfile',
      '-NonInteractive',
      '-Command',
      "[Console]::OutputEncoding = New-Object System.Text.UTF8Encoding($false); " + command,
    ],
    { encoding: 'utf8', timeout: 30000, windowsHide: true }
  ).stdout?.trim() ?? '';

// Every observation and close is bound to the child this check started.
const titleOf = (pid) =>
  powershell(
    `(Get-Process -Id ${pid} -ErrorAction SilentlyContinue).MainWindowTitle`
  );
const closeWindow = (pid) =>
  powershell(
    `$p=Get-Process -Id ${pid} -ErrorAction SilentlyContinue; if ($p) { [void]$p.CloseMainWindow() }`
  );

async function launchAndRead(args, expectTitle, label) {
  const profile = path.join(workbench, 'workbench-hardened-profile', randomUUID());
  const child = spawn(launchTarget, [`--workbench=${pages}`, ...args], {
    env: { ...process.env, TWEAKLOOM_WORKBENCH_USER_DATA_DIR: profile },
    stdio: ['ignore', 'pipe', 'pipe'],
    windowsHide: false,
  });
  let diagnostic = '';
  for (const stream of [child.stdout, child.stderr])
    stream.on('data', (data) => { diagnostic = (diagnostic + data.toString()).slice(-8000); });
  let title = '';
  const deadline = Date.now() + 60000;
  while (Date.now() < deadline && title !== expectTitle && child.exitCode === null) {
    await new Promise((resolve) => setTimeout(resolve, 500));
    title = titleOf(child.pid);
  }
  note(title === expectTitle, label, title || `(exit ${child.exitCode}; ${diagnostic || 'no window appeared'})`);
  const exited = await new Promise((resolve) => {
    if (child.exitCode !== null) return resolve(true);
    const timer = setTimeout(() => resolve(false), 15000);
    child.on('exit', () => {
      clearTimeout(timer);
      resolve(true);
    });
    closeWindow(child.pid);
  });
  if (!exited) {
    child.kill();
  }
  note(exited, `${label}: closed cleanly`, exited ? 'exited' : 'had to be killed');
  return title;
}

const status = policy.catalogStatus(await policy.readManifest(pages));
if (!status.built) {
  console.error(
    'No generated catalog to verify. Generate it first:\n' +
      '  set PYTHONPATH=src\n' +
      '  python -m trainerctl dashboard\n' +
      '  python -m trainerctl mirror-index build --deep\n' +
      '  python -m trainerctl mirror-index browse'
  );
  process.exit(2);
}
await launchAndRead([], 'My Games', 'hardened exe opens My Games by default');
await launchAndRead(['--view=catalog'], 'Trainers', 'hardened exe opens the full reference catalog');
await launchAndRead(['--view=maps'], 'Map Library', 'hardened exe opens Map Library');
await launchAndRead(['--view=my-maps'], 'My Maps', 'hardened exe opens My Maps');

console.log(problems.length === 0 ? '\nproblems: none' : `\nproblems: ${problems.join('; ')}`);
process.exit(problems.length === 0 ? 0 : 1);
