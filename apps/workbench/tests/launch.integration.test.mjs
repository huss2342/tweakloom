// Explicit Windows smoke: launches only our child, uses an isolated QA profile,
// and closes only the exact process we started. Run separately from unit tests.
import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn, execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { mkdir } from 'node:fs/promises';
import { randomUUID } from 'node:crypto';
import path from 'node:path';
import { ROOT } from '../scripts/local-output.mjs';
import { launchWorkbench } from '../scripts/launch-workbench.mjs';

test('stable receipt launcher opens explicit dashboard and closes cleanly', { timeout: 45000 }, async () => {
  assert.equal(process.platform, 'win32', 'This explicit integration check requires Windows');
  const profile = path.join(ROOT, '.workbench/workbench-launch-tests', randomUUID());
  await mkdir(profile, { recursive: true });
  let child;
  try {
    await launchWorkbench(ROOT, ['--view=dashboard'], (exe, args, options) => {
      child = spawn(exe, args, { ...options,
        env: { ...process.env, TWEAKLOOM_WORKBENCH_USER_DATA_DIR: profile } });
      return child;
    });
    const { stdout } = await promisify(execFile)('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command',
      `$ErrorActionPreference='Stop'; [Console]::OutputEncoding=[System.Text.UTF8Encoding]::new(); ` +
      `$deadline=(Get-Date).AddSeconds(20); do { $p=Get-Process -Id ${child.pid} -ErrorAction Stop; ` +
      `if ($p.MainWindowTitle) { $p.MainWindowTitle; break }; Start-Sleep -Milliseconds 200 } while ((Get-Date) -lt $deadline)`],
    { windowsHide: true, timeout: 25000 });
    assert.equal(stdout.trim(), 'Dashboard');
  } finally {
    if (child && child.exitCode === null) {
      await promisify(execFile)('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command',
        `$p=Get-Process -Id ${child.pid} -ErrorAction SilentlyContinue; if ($p) { [void]$p.CloseMainWindow(); ` +
        `if (-not $p.WaitForExit(5000)) { throw 'Owned viewer did not close cleanly' } }`],
      { windowsHide: true, timeout: 8000 });
    }
  }
});
