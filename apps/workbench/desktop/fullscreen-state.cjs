'use strict';

// Whether a Direct3D game holds exclusive full screen, which no ordinary
// window can be drawn over. Reads only Windows' own notification state
// (SHQueryUserNotificationState); it never inspects, opens or injects into a
// game process. Callers run it rarely (overlay shown by its shortcut while a
// trainer is connected) and treat any failure as "unknown".
const path = require('node:path');
const { execFile } = require('node:child_process');
const { promisify } = require('node:util');

const MAX_OUTPUT = 64;
const TIMEOUT_MS = 8000;
// QUERY_USER_NOTIFICATION_STATE values documented by Windows.
const STATES = Object.freeze({ 1: 'not-present', 2: 'busy', 3: 'd3d-exclusive', 4: 'presentation', 5: 'normal',
  6: 'quiet-time', 7: 'app' });
const SCRIPT = [
  "$ErrorActionPreference='Stop'",
  "Add-Type -Namespace TweakloomProbe -Name Shell -MemberDefinition '[DllImport(\"shell32.dll\")] public static extern int SHQueryUserNotificationState(out int state);'",
  '$state=0',
  'if ([TweakloomProbe.Shell]::SHQueryUserNotificationState([ref]$state) -ne 0) { exit 2 }',
  '[Console]::Out.Write($state)',
].join('; ');

function parseNotificationState(stdout) {
  if (typeof stdout !== 'string' || stdout.length > MAX_OUTPUT) return null;
  const match = /^\s*([1-7])\s*$/.exec(stdout);
  return match ? STATES[match[1]] : null;
}

// Resolves to one of STATES' names, or null when unknown or not on Windows.
async function readFullscreenState({ platform = process.platform, run = promisify(execFile), executable } = {}) {
  if (platform !== 'win32') return null;
  const systemRoot = process.env.SystemRoot || 'C:\\Windows';
  const powershell = executable ?? path.join(systemRoot, 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe');
  const temporary = process.env.TEMP || process.env.TMP;
  try {
    const { stdout } = await run(powershell, ['-NoLogo', '-NoProfile', '-NonInteractive', '-Command', SCRIPT], {
      windowsHide: true, timeout: TIMEOUT_MS, maxBuffer: MAX_OUTPUT, encoding: 'utf8', shell: false,
      env: { SystemRoot: systemRoot, windir: systemRoot, PATH: '', ...(temporary ? { TEMP: temporary, TMP: temporary } : {}) },
    });
    return parseNotificationState(stdout);
  } catch { return null; }
}

module.exports = Object.freeze({ readFullscreenState, parseNotificationState, STATES });
