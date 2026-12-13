'use strict';

// Starts a launch-only mod's program beside the game (multi-mod E8). Trusted
// main process only; renderer IDs never become paths or commands.
//
// Such a program has no automation interface: Tweakloom only starts it, on the
// owner's explicit Run after the one-time warning, and cannot see or undo what
// it does. No cleanup record is written (its effects are unknowable, and a
// permanent fence would block other trainers), no controls are shown,
// and it is not tied to Tweakloom: closing Tweakloom does not close it.
// tools/launch_target.py checks the owner's consent and the files against
// mod.json; the program's bytes are hashed once more right before it starts.
// A program that asks for administrator rights is started through the
// Windows shell so Windows shows its own prompt; Tweakloom never elevates.
const fs = require('node:fs');
const path = require('node:path');
const { createHash } = require('node:crypto');
const { spawn: nativeSpawn } = require('node:child_process');
const { createCatalogTool, nativeFiles } = require('./trainer-native-runtime.cjs');

const { plain, inside } = nativeFiles;
const ID = /^[a-z0-9]+(?:-[a-z0-9]+)*$/;
const SHA = /^[a-f0-9]{64}$/;
const MAX_PROGRAM_BYTES = 256 * 1024 * 1024;
const messages = Object.freeze({
  LAUNCH_NOT_ACKNOWLEDGED: 'Confirm that you want to run this program first.',
  LAUNCH_CHANGED: 'This program changed since you added or confirmed it. Check it again on the game page.',
  LAUNCH_UNAVAILABLE: 'This program could not be read. Check it on the game page.',
  LAUNCH_FAILED: 'Windows did not start this program.',
  TOOL_FAILED: 'This program could not be prepared. Refresh the local library and try again.',
});

class LaunchError extends Error {
  constructor(code) { super(messages[code] || messages.TOOL_FAILED); this.name = 'LaunchError'; this.code = code; }
}
const fail = code => { throw new LaunchError(code); };

function hashFile(file) {
  return new Promise((resolve, reject) => {
    const hash = createHash('sha256');
    let size = 0;
    const stream = fs.createReadStream(file);
    stream.on('data', chunk => {
      size += chunk.length;
      if (size > MAX_PROGRAM_BYTES) { stream.destroy(); reject(new LaunchError('LAUNCH_UNAVAILABLE')); return; }
      hash.update(chunk);
    });
    stream.on('error', () => reject(new LaunchError('LAUNCH_UNAVAILABLE')));
    stream.on('end', () => resolve(hash.digest('hex')));
  });
}

// openProgram(file): the Windows shell's open (main passes shell.openPath),
// resolving '' on success or an error text.
function createLaunchOnly({ root: inputRoot, runTool: injectedTool, spawn = nativeSpawn, openProgram } = {}) {
  if (typeof spawn !== 'function' || (openProgram !== undefined && typeof openProgram !== 'function'))
    throw new TypeError('Invalid launch-only configuration');
  const root = path.resolve(inputRoot);
  const tool = createCatalogTool(root, injectedTool);

  function start(file) {
    return new Promise(resolve => {
      let child;
      try {
        child = spawn(file, [], { cwd: path.dirname(file), detached: true, stdio: 'ignore', windowsHide: false });
      } catch (error) { resolve({ ok: false, code: error?.code }); return; }
      child.once('spawn', () => { child.unref?.(); resolve({ ok: true, pid: child.pid }); });
      child.once('error', error => resolve({ ok: false, code: error?.code }));
    });
  }

  async function launch(titleId, modId) {
    if (typeof titleId !== 'string' || titleId.length > 128 || !ID.test(titleId)
        || typeof modId !== 'string' || modId.length > 48 || !ID.test(modId)) fail('TOOL_FAILED');
    await plain(root, true);
    const result = await tool('launch_target.py', ['--title', titleId, '--mod', modId, '--root', root]);
    if (result?.ok !== true) {
      const code = result?.error?.code;
      fail(code === 'MOD_NOT_ACKNOWLEDGED' ? 'LAUNCH_NOT_ACKNOWLEDGED' : code === 'MOD_CHANGED' ? 'LAUNCH_CHANGED'
        : typeof code === 'string' && code.startsWith('MOD_') ? 'LAUNCH_UNAVAILABLE' : 'TOOL_FAILED');
    }
    const program = result.program;
    if (typeof program?.path !== 'string' || !SHA.test(program.sha256 || '') || result.releaseEligible !== false
        || !program.path.startsWith(`Trainers/${titleId}/${modId}/`) || !/\.exe$/i.test(program.path)
        || program.path.split('/').some(part => !part || part === '.' || part === '..')) fail('TOOL_FAILED');
    const file = inside(root, program.path);
    try { await plain(file); } catch { fail('LAUNCH_UNAVAILABLE'); }
    if (await hashFile(file) !== program.sha256) fail('LAUNCH_CHANGED');
    const direct = await start(file);
    if (direct.ok) return { ok: true, method: 'direct', sha256: program.sha256, launched_utc: new Date().toISOString() };
    // Elevation required (or any refused direct start): the Windows shell asks the owner.
    if (!openProgram) fail('LAUNCH_FAILED');
    let opened;
    try { opened = await openProgram(file); } catch { opened = 'failed'; }
    if (opened !== '') fail('LAUNCH_FAILED');
    return { ok: true, method: 'shell', sha256: program.sha256, launched_utc: new Date().toISOString() };
  }

  return Object.freeze({ launch });
}

module.exports = Object.freeze({ createLaunchOnly, LaunchError, LAUNCH_MESSAGES: messages });
