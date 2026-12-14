import { execFile, spawn } from 'node:child_process';
import { mkdir, mkdtemp, realpath, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { verifyWorkbenchHardening } from './hardening.mjs';
import { LINUX_APP_NAME, LINUX_PACKAGE_INPUTS, LINUX_RELEASE_ASSET } from './linux-inputs.mjs';
import { ordinary } from './publication.mjs';

if (process.platform !== 'linux' || process.arch !== 'x64' || process.argv.length !== 2)
  throw new Error('smoke:linux runs on Linux x64 and takes no arguments');
if (!process.env.DISPLAY) throw new Error('Run smoke:linux on an isolated display using xvfb-run');

const run = promisify(execFile);
const artifact = fileURLToPath(new URL(`../../../.workbench/release/${LINUX_RELEASE_ASSET}`, import.meta.url));
const tarEnvironment = { ...process.env, LC_ALL: 'C', TAR_OPTIONS: '' };
await ordinary(artifact, false);

// Check paths and types before extracting to a fresh location. The app's own
// ASAR is separately checked against its reviewed member list and fuse policy.
const { stdout } = await run('tar', ['--list', '--verbose', '--gzip', '--numeric-owner',
  '--quoting-style=escape', '--file', artifact], { timeout: 60_000, env: tarEnvironment });
const entries = new Set();
for (const line of stdout.trimEnd().split('\n')) {
  const match = /^[-d][rwx-]{9}\s+\d+\/\d+\s+\d+\s+\d{4}-\d{2}-\d{2}\s+\d{2}:\d{2}\s+(Tweakloom(?:\/[\w.+-]+)*\/?)$/.exec(line);
  const member = match?.[1].replace(/\/$/, '');
  const unsafe = /^(?:\.{1,2}|\.git|\.workbench|data|Trainers|Mods|node_modules|tests|starter-trainers)$/i;
  if (!member || member.split('/').some((part) => unsafe.test(part)) || entries.has(member))
    throw new Error('Unexpected Linux release archive member or permission');
  entries.add(member);
}
for (const required of ['Tweakloom', 'Tweakloom/Tweakloom', 'Tweakloom/LICENSE',
  'Tweakloom/LICENSE-Tweakloom', 'Tweakloom/LICENSES.chromium.html', 'Tweakloom/resources/app.asar']) {
  if (!entries.has(required)) throw new Error(`Incomplete Linux release archive: ${required}`);
}

const fixture = await mkdtemp(path.join(await realpath(tmpdir()), 'tweakloom-linux-smoke-'));
let child;
let closed;
try {
  await run('tar', ['--extract', '--gzip', '--no-same-owner', '--no-same-permissions',
    '--file', artifact, '--directory', fixture], { timeout: 60_000, env: tarEnvironment });
  const runtime = path.join(fixture, LINUX_APP_NAME);
  const executable = path.join(runtime, LINUX_APP_NAME);
  const archive = path.join(runtime, 'resources', 'app.asar');
  if (((await ordinary(executable, false)).mode & 0o100n) === 0n)
    throw new Error('Linux release archive lost its executable bit');
  await verifyWorkbenchHardening(executable, archive, [...LINUX_PACKAGE_INPUTS, 'package.json'], { platform: 'linux' });

  const isolatedHome = path.join(fixture, 'home');
  const cwd = path.join(fixture, 'different-directory');
  const isolatedRuntime = path.join(fixture, 'session');
  for (const dir of [isolatedHome, cwd, isolatedRuntime]) await mkdir(dir, { mode: 0o700 });
  let startupError;
  let ended = false;
  let diagnostic = '';
  const env = Object.fromEntries(Object.entries(process.env)
    .filter(([key]) => !/^(?:ELECTRON_|NODE_|TWEAKLOOM_)/.test(key)));
  child = spawn(executable, [], { cwd, env: { ...env, HOME: isolatedHome, XDG_RUNTIME_DIR: isolatedRuntime,
    XDG_CACHE_HOME: isolatedHome, XDG_CONFIG_HOME: isolatedHome, XDG_DATA_HOME: isolatedHome, WAYLAND_DISPLAY: '' },
  stdio: ['ignore', 'ignore', 'pipe'] });
  child.stderr.on('data', (chunk) => { diagnostic = (diagnostic + chunk).slice(-4096); });
  child.on('error', (error) => { startupError = error; });
  closed = new Promise((resolve) => child.once('close', () => { ended = true; resolve(); }));

  let shown = false;
  const deadline = Date.now() + 20_000;
  while (!startupError && !ended && Date.now() < deadline) {
    const result = await run('xwininfo', ['-root', '-tree'], { timeout: 5_000 });
    const window = /^\s*(0x[\da-f]+) "Tweakloom(?:\s+[–—-][^"]+)?":/im.exec(result.stdout);
    if (window) {
      const info = await run('xwininfo', ['-id', window[1]], { timeout: 5_000 });
      shown = /^\s*Map State: IsViewable$/m.test(info.stdout);
    }
    if (shown) break;
    await delay(200);
  }
  if (startupError) throw startupError;
  if (!shown || ended) throw new Error(`The sandboxed Linux Tweakloom window did not open.\n${diagnostic}`);
  await ordinary(path.join(runtime, '.workbench'), true);
  console.log('Verified the relocated Linux release, reviewed ASAR, and sandboxed app window');
} finally {
  if (child) {
    child.kill('SIGTERM');
    await Promise.race([closed, delay(5000, undefined, { ref: false })]);
    if (child.exitCode === null && child.signalCode === null) {
      child.kill('SIGKILL');
      await closed;
    }
  }
  await ordinary(fixture, true);
  await rm(fixture, { recursive: true, force: true });
}
