'use strict';

// Main-process preparation for a Cheat Engine table the owner added under
// Trainers/<title>/<mod>/ (multi-mod C1). Renderer IDs never become paths or
// commands. tools/ce_target.py checks the table against mod.json and the
// owner's one-time consent and lists its entries; this module finds the
// owner's own Cheat Engine, fences the game process (process-fence.cjs), copies
// the exact recorded table bytes into a private session folder and opens a
// session through the owner's Cheat Engine (ce-session.cjs). Tweakloom never
// ships or downloads Cheat Engine. The table is third-party and unreviewed,
// and nothing here is release evidence.
const fs = require('node:fs/promises');
const path = require('node:path');
const { createCatalogTool, nativeFiles } = require('./trainer-native-runtime.cjs');
const { createProcessFence } = require('./process-fence.cjs');
const { createCeSession, CeSessionError } = require('./ce-session.cjs');
const { admitOwnHost } = require('./own-runtime.cjs');
const { detectCheatEngine } = require('./ce-bridge.cjs');

const { plain, inside, bytes, mkdir, digest } = nativeFiles;
const ID = /^[a-z0-9]+(?:-[a-z0-9]+)*$/;
const SHA = /^[a-f0-9]{64}$/;
const MAX_TABLE_BYTES = 8 * 1024 * 1024;
const messages = Object.freeze({
  CE_MISSING: 'Cheat Engine is not installed. Install it yourself from its official site, then choose it in Tweakloom.',
  CE_MOD_CHANGED: 'This table changed since you added or confirmed it. Check it again on the game page.',
  CE_MOD_NOT_ACKNOWLEDGED: 'Confirm that you want to run this table first.',
  CE_MOD_UNAVAILABLE: 'This table could not be read. Check it on the game page.',
  CE_TABLE_INVALID: 'This table has no entries Tweakloom can switch. Use it in Cheat Engine directly.',
  CE_START_FAILED: 'Cheat Engine did not connect. Choose Yes when it asks to run the Tweakloom script, then start again.',
  CE_RELAY_UNAVAILABLE: 'Tweakloom’s local helper is missing or damaged. Prepare the portable application again.',
  TOOL_FAILED: 'This table could not be prepared. Refresh the local library and try again.',
  TARGET_CHANGED: 'The game process changed. Start the table again.',
  PREVIOUS_SESSION_UNCERTAIN: 'A previous session ended without confirmed cleanup. Close and reopen the game first.',
  GAME_RESTART_REQUIRED: 'Restart the game before starting another session in its process.',
});
const PROJECT_CODES = Object.freeze({ MOD_CHANGED: 'CE_MOD_CHANGED', MOD_NOT_ACKNOWLEDGED: 'CE_MOD_NOT_ACKNOWLEDGED',
  MOD_TABLE_INVALID: 'CE_TABLE_INVALID', MOD_CONTROLS_UNAVAILABLE: 'CE_TABLE_INVALID' });

function fail(code) {
  const error = new Error(messages[code] || messages.TOOL_FAILED);
  error.code = code;
  throw error;
}
const object = value => value !== null && typeof value === 'object' && !Array.isArray(value);

function checkedSnapshot(result, titleId, variantId, modId) {
  if (!object(result) || !object(result.plan) || !object(result.project) || !object(result.target)) fail('TOOL_FAILED');
  const { plan, project, target } = result;
  if (plan.ok !== true) fail(typeof plan.error?.code === 'string' ? plan.error.code : 'TOOL_FAILED');
  if (plan.schemaVersion !== 1 || plan.titleId !== titleId || plan.variantId !== variantId || plan.releaseEligible !== false)
    fail('TOOL_FAILED');
  if (project.ok !== true) {
    const code = project.error?.code;
    fail(PROJECT_CODES[code] || (typeof code === 'string' && code.startsWith('MOD_') ? 'CE_MOD_UNAVAILABLE' : 'TOOL_FAILED'));
  }
  if (typeof project.name !== 'string' || !project.name.length || project.name.length > 80 || !object(project.table)
      || typeof project.table.path !== 'string' || !/\.ct$/i.test(project.table.path)
      // Only the mod's own folder: Trainers/<title>/<mod>/<file>.
      || !project.table.path.startsWith(`Trainers/${titleId}/${modId}/`) || project.table.path.split('/').length !== 4
      || project.table.path.split('/').some(part => !part || part === '.' || part === '..')
      || !SHA.test(project.table.sha256 || '')
      || !Array.isArray(project.controls) || !project.controls.length || project.controls.length > 128
      || project.releaseEligible !== false) fail('TOOL_FAILED');
  const seen = new Set();
  for (const row of project.controls) {
    if (!object(row) || typeof row.id !== 'string' || !/^mod:[A-Za-z0-9_-]{1,80}:[0-9a-f]{24}$/.test(row.id)
        || seen.has(row.id) || typeof row.key !== 'string' || !/^[0-9]{1,9}$/.test(row.key)
        || typeof row.name !== 'string' || !row.name.length || row.name.length > 160
        || !['toggle', 'number'].includes(row.type) || row.category !== project.name) fail('TOOL_FAILED');
    seen.add(row.id);
  }
  if (target.ok !== true) {
    const error = new Error('Installed game could not be selected.');
    error.code = typeof target.error?.code === 'string' ? target.error.code : 'TOOL_FAILED';
    throw error;
  }
  if (target.schemaVersion !== 1 || target.titleId !== titleId || target.variantId !== variantId
      || !Number.isInteger(target.processId) || target.processId < 1 || target.processId > 0xffffffff
      || !/^[1-9][0-9]{0,19}$/.test(target.creationTime || '') || BigInt(target.creationTime) > 0xffffffffffffffffn
      || !Number.isInteger(target.gameVersion)) fail('TARGET_CHANGED');
  return { project, target };
}

// cheatEngine(): the owner's install ({ok, path, sha256}) or {ok:false}.
// readyTimeoutMs: how long the owner has to let Cheat Engine run the bridge script.
function createCePreparation({ root: inputRoot, runTool: injectedTool, spawn, relaySpawn,
  cheatEngine = () => detectCheatEngine(), readyTimeoutMs = 180000 } = {}) {
  if (typeof cheatEngine !== 'function' || !Number.isInteger(readyTimeoutMs) || readyTimeoutMs < 1)
    throw new TypeError('Invalid Cheat Engine preparation');
  const root = path.resolve(inputRoot);
  const stateDirectory = path.join(root, '.workbench/native-sessions');
  const tool = createCatalogTool(root, injectedTool);
  const fence = createProcessFence({ directory: stateDirectory, files: nativeFiles, fail });

  return async function prepare(titleId, variantId, { modId } = {}) {
    if (typeof titleId !== 'string' || !ID.test(titleId) || titleId.length > 128
        || typeof variantId !== 'string' || !/^[1-9][0-9]{0,19}$/.test(variantId)
        || typeof modId !== 'string' || modId.length > 48 || !ID.test(modId)) fail('TOOL_FAILED');
    await plain(root, true);
    await mkdir(stateDirectory);
    const { project, target } = checkedSnapshot(await tool('ce_target.py',
      ['--title', titleId, '--variant', variantId, '--root', root, '--mod', modId]), titleId, variantId, modId);
    let found;
    try { found = await cheatEngine(); } catch { found = null; }
    if (found?.ok !== true || typeof found.path !== 'string' || !path.isAbsolute(found.path) || !SHA.test(found.sha256 || ''))
      fail('CE_MISSING');
    // Last step that can refuse: from here the controller always calls finish.
    // Cheat Engine may load helpers into the game (for some table features),
    // so residency is unknown: only another in-game trainer is then refused.
    const ticket = await fence.admit({ processId: target.processId, creationTime: target.creationTime,
      engine: 'ce', inGame: false });
    const record = { clean: false, titleId, variantId, modId, gameVersion: target.gameVersion,
      cheatEngineSha256: found.sha256, tableSha256: project.table.sha256, started_utc: new Date().toISOString(),
      restoration: 'unverified', targetResident: 'unknown' };
    let opened = false, finished = false;
    return {
      engine: 'ce',
      plan: { ok: true, titleId, variantId, engine: 'ce', modId, modName: project.name,
        controls: project.controls.map(({ id, name, type, category }) => ({ id, name, type, category })) },
      target: { processId: target.processId, creationTime: target.creationTime, gameVersion: target.gameVersion },
      async open({ timeoutMs, onChange } = {}) {
        if (opened || finished) fail('TOOL_FAILED');
        opened = true;
        const directory = path.join(root, '.workbench/ce-sessions', ticket.sessionId);
        await mkdir(directory);
        // Exactly the recorded bytes, copied once into a private folder.
        const raw = await bytes(inside(root, project.table.path), MAX_TABLE_BYTES);
        if (digest(raw) !== project.table.sha256) fail('CE_MOD_CHANGED');
        const tablePath = path.join(directory, 'table.CT');
        await fs.writeFile(tablePath, raw, { flag: 'wx' });
        // The local-only pipe relay: a private verified copy of the shipped host.
        let relay;
        try { relay = await admitOwnHost(root, directory); }
        catch { fail('CE_RELAY_UNAVAILABLE'); }
        await ticket.write(record);
        const session = createCeSession({ exePath: found.path, relayPath: relay.path, directory, tablePath, timeoutMs,
          onChange, readyTimeoutMs, ...(relaySpawn ? { relaySpawn } : {}),
          plan: { pid: target.processId, controls: project.controls.map(({ id, key, name, type }) => ({ id, key, name, type })) },
          ...(spawn ? { spawn } : {}) });
        return Object.freeze({
          snapshot: () => session.snapshot(),
          async start() {
            try { return await session.start(); }
            catch (error) {
              if (error instanceof CeSessionError && error.code === 'START_FAILED') {
                const mapped = new Error(messages.CE_START_FAILED); mapped.code = 'CE_START_FAILED'; throw mapped;
              }
              throw error;
            }
          },
          setValue: (controlId, value, options) => session.setValue(controlId, value, options),
          refresh: () => session.refresh(),
          stop: () => session.stop(),
          dispose: () => session.dispose(),
        });
      },
      async finish({ clean, snapshot }) {
        if (finished) return;
        finished = true;
        await ticket.finish({ ...record, clean: clean === true, phase: snapshot?.phase || 'unknown',
          restoration: clean === true ? 'settled' : 'unverified', finished_utc: new Date().toISOString() });
      },
    };
  };
}

module.exports = Object.freeze({ createCePreparation, CE_MESSAGES: messages });
