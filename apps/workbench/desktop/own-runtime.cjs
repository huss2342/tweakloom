'use strict';

// Main-process preparation for added Lua trainers (docs/owner-host-contract.md).
// Renderer IDs never become paths or commands. One bundled interpreter call
// (tools/own_target.py) supplies the store identity, the trainer program
// and the exact running instance. The per-process fence (process-fence.cjs) is
// shared with the trainerlib engine: a dirty record from any earlier session
// blocks either engine. Nothing is injected here, so a trainer left resident
// inside the game does not block this engine.
//
// All Lua trainers on one game process shares one host (own-session.cjs
// createOwnHost), so the host's claims ledger sees every trainer's writes and
// stopping one trainer restores only its changes.
//
// This admission is separate from trainerlib's and never loosens it. Nothing
// here is release evidence: the session runs the added trainer through tweakloom-own-host.

const fs = require('node:fs/promises');
const path = require('node:path');
const { randomUUID } = require('node:crypto');
const { createCatalogTool, nativeFiles } = require('./trainer-native-runtime.cjs');
const { createOwnSession, createOwnHost, ownProgram, OwnSessionError } = require('./own-session.cjs');
const { createProcessFence } = require('./process-fence.cjs');

const { plain, inside, bytes, document, mkdir, digest } = nativeFiles;
const SHA = /^[a-f0-9]{64}$/;
const HOST_DIRECTORY = 'app/native/own';
const HOST_NAME = 'tweakloom-own-host.exe';
const MAX_HOST_BYTES = 32 * 1024 * 1024;
const ID = /^[a-z0-9]+(?:-[a-z0-9]+)*$/;
const messages = Object.freeze({
  OWN_SOURCE_UNAVAILABLE: 'The Lua trainer source could not be read.',
  OWN_CONTROLS_INVALID: 'Your trainer’s controls could not be read. Check the trainer files.',
  OWN_CONTROLS_UNSUPPORTED: 'Your trainer has a choice or text control, which cannot run yet. Use toggles and numbers.',
  OWN_ENTRYPOINT_INVALID: 'The trainer’s Lua file could not be read. Check the entry in manifest.toml.',
  OWN_LOCATIONS_MISSING: 'Your trainer has no locations file yet. Check the trainer folder.',
  OWN_LOCATIONS_INVALID: 'A location in your trainer is invalid. Fix the named binding in locations.json.',
  OWN_BUILD_UNLISTED: 'Your locations have no entry for this game build. Add one for the build shown.',
  OWN_LOCATION_NOT_FOUND: 'A location in your trainer was not found in the running game. Check the named binding.',
  OWN_ATTACH_FAILED: 'Tweakloom could not open the game’s memory. Close other tools using it and retry.',
  OWN_PROGRAM_INVALID: 'Your trainer could not start. Check its controls and Lua.',
  OWN_HOST_MISSING: 'The Lua trainer host is not installed in this copy of Tweakloom.',
  OWN_HOST_INVALID: 'The Lua trainer host failed its integrity check. Prepare the portable application again.',
  TOOL_FAILED: 'Your trainer could not be prepared. Refresh the local library and try again.',
  TARGET_CHANGED: 'The game process changed. Start your trainer again.',
  PREVIOUS_SESSION_UNCERTAIN: 'A previous session ended without confirmed cleanup. Close and reopen the game first.',
  GAME_RESTART_REQUIRED: 'Restart the game before starting another session in its process.',
  OWN_GAME_MISMATCH: 'This trainer names another game build or mode than the trainers already running. Stop them first.',
  // The trainer store re-checks local and managed files and the owner's consent.
  OWN_MOD_CHANGED: 'This trainer’s files changed since you added it. Check it again on the game page.',
  OWN_MOD_NOT_ACKNOWLEDGED: 'Confirm that you want to run this trainer first.',
  OWN_MOD_UNAVAILABLE: 'This trainer could not be read. Check it on the game page.',
  OWN_MANIFEST_INVALID: 'This trainer’s manifest.toml is invalid.',
  // Code-first Lua (declarations in the trainer's own file).
  OWN_LUA_PROBLEMS: 'Your trainer’s Lua has problems. Open it to see each line to fix.',
  OWN_LOCATIONS_TWICE: 'Your trainer declares locations in its Lua and in locations.json. Keep one of them.',
});
const MOD_ID = /^[a-z0-9]+(?:-[a-z0-9]+)*$/;
// Host init codes, grouped by what the owner can do about them.
const HOST_CODES = Object.freeze({
  locations_invalid: 'OWN_LOCATIONS_INVALID', location_unknown: 'OWN_LOCATIONS_INVALID',
  location_invalid: 'OWN_LOCATIONS_INVALID', location_missing: 'OWN_LOCATIONS_INVALID',
  location_type_mismatch: 'OWN_LOCATIONS_INVALID', location_build_specific: 'OWN_LOCATIONS_INVALID',
  build_unlisted: 'OWN_BUILD_UNLISTED', no_locations: 'OWN_BUILD_UNLISTED',
  module_missing: 'OWN_LOCATION_NOT_FOUND', pattern_not_found: 'OWN_LOCATION_NOT_FOUND',
  pattern_ambiguous: 'OWN_LOCATION_NOT_FOUND', pattern_budget: 'OWN_LOCATION_NOT_FOUND',
  location_outside_module: 'OWN_LOCATION_NOT_FOUND', location_not_writable: 'OWN_LOCATION_NOT_FOUND',
  patch_mismatch: 'OWN_LOCATION_NOT_FOUND',
  attach_failed: 'OWN_ATTACH_FAILED', target_changed: 'TARGET_CHANGED', target_exited: 'TARGET_CHANGED',
});
const PROJECT_CODES = Object.freeze({
  SOURCE_UNAVAILABLE: 'OWN_SOURCE_UNAVAILABLE', CONTROLS_UNAVAILABLE: 'OWN_CONTROLS_INVALID',
  CONTROLS_INVALID: 'OWN_CONTROLS_INVALID', CONTROLS_UNSUPPORTED: 'OWN_CONTROLS_UNSUPPORTED',
  ENTRYPOINT_INVALID: 'OWN_ENTRYPOINT_INVALID', LOCATIONS_MISSING: 'OWN_LOCATIONS_MISSING',
  LOCATIONS_INVALID: 'OWN_LOCATIONS_INVALID', MANIFEST_INVALID: 'OWN_MANIFEST_INVALID',
  MOD_CHANGED: 'OWN_MOD_CHANGED', MOD_NOT_ACKNOWLEDGED: 'OWN_MOD_NOT_ACKNOWLEDGED', MOD_VARIANT: 'MOD_VARIANT',
  LUA_PROBLEMS: 'OWN_LUA_PROBLEMS', LOCATIONS_TWICE: 'OWN_LOCATIONS_TWICE',
  HOST_MISSING: 'OWN_HOST_MISSING', HOST_INVALID: 'OWN_HOST_INVALID', DESCRIBE_FAILED: 'OWN_HOST_INVALID',
});
const projectCode = code => PROJECT_CODES[code]
  || (typeof code === 'string' && code.startsWith('MOD_') ? 'OWN_MOD_UNAVAILABLE' : 'TOOL_FAILED');

function fail(code, detail) {
  const error = new Error(messages[code] || messages.TOOL_FAILED);
  error.code = code;
  if (detail) error.detail = detail;
  throw error;
}
const object = value => value !== null && typeof value === 'object' && !Array.isArray(value);

// Code-first Lua problems: the line, a fixed code and a short message for each
// (at most 64), so the page can list what to fix. Nothing else crosses.
const PROBLEM_TEXT = /^[^\u0000-\u001f\u007f]{0,200}$/;
function problemsOf(rows) {
  if (!Array.isArray(rows)) return undefined;
  const problems = [];
  for (const row of rows.slice(0, 64)) {
    if (!row || typeof row !== 'object') continue;
    problems.push({ line: Number.isInteger(row.line) && row.line > 0 && row.line < 1000000 ? row.line : null,
      code: typeof row.code === 'string' && /^[a-z_]{1,40}$/.test(row.code) ? row.code : 'problem',
      message: typeof row.message === 'string' && PROBLEM_TEXT.test(row.message) ? row.message : '' });
  }
  return problems.length ? problems : undefined;
}

// Only owner-authored identifiers and the observed build cross to the renderer.
function detailOf({ binding, build } = {}) {
  const detail = {};
  if (typeof binding === 'string' && binding.length <= 64 && ID.test(binding)) detail.binding = binding;
  if (typeof build === 'string' && /^[0-9]{1,10}$/.test(build)) detail.build = build;
  return Object.keys(detail).length ? detail : undefined;
}

// Translates a host refusal into an owner-facing code, keeping the binding
// the host named and the build that was observed.
function translated(error, build) {
  if (!(error instanceof OwnSessionError)) return error;
  if (error.code !== 'START_FAILED') return error;
  const code = HOST_CODES[error.host] || (error.host === 'script_failed' ? 'SCRIPT_FAILED' : 'OWN_PROGRAM_INVALID');
  const mapped = new Error(messages[code] || 'Your trainer could not start.');
  mapped.code = code;
  const detail = detailOf({ binding: error.binding, build: code === 'OWN_BUILD_UNLISTED' ? build : undefined });
  if (detail) mapped.detail = detail;
  return mapped;
}

// Added Lua trainers key their controls by mod: ID and group them by display name.
function checkedSnapshot(result, titleId, variantId) {
  if (!object(result) || !object(result.plan) || !object(result.project) || !object(result.target)) fail('TOOL_FAILED');
  const { plan, project, target } = result;
  if (plan.ok !== true) fail(typeof plan.error?.code === 'string' ? plan.error.code : 'TOOL_FAILED');
  if (plan.schemaVersion !== 1 || plan.loader !== 'own' || plan.titleId !== titleId || plan.variantId !== variantId
      || plan.releaseEligible !== false) fail('TOOL_FAILED');
  if (project.ok !== true) {
    const problems = project.error?.code === 'LUA_PROBLEMS' ? problemsOf(project.error.problems) : undefined;
    fail(projectCode(project.error?.code), problems && { problems });
  }
  if (!ID.test(project.gameId || '') || project.gameId.length > 63 || !ID.test(project.mode || '')
      || !object(project.document) || (project.source !== null && typeof project.source !== 'string')
      || typeof project.locations !== 'string' || !Array.isArray(project.controls) || !project.controls.length
      || project.controls.length > 128 || project.releaseEligible !== false) fail('TOOL_FAILED');
  for (const row of project.controls) {
    if (!object(row) || typeof row.id !== 'string'
        || !/^mod:[A-Za-z0-9_-]{1,80}:[0-9a-f]{24}$/.test(row.id)
        || !ID.test(row.control || '') || typeof row.name !== 'string' || !row.name.length || row.name.length > 160
        || !['toggle', 'number', 'slider'].includes(row.type)
        || typeof row.category !== 'string' || !row.category.length || row.category.length > 80) fail('TOOL_FAILED');
  }
  if (target.ok !== true) {
    const error = new Error('Installed game could not be selected.');
    error.code = typeof target.error?.code === 'string' ? target.error.code : 'TOOL_FAILED';
    throw error;
  }
  if (target.schemaVersion !== 1 || target.titleId !== titleId || target.variantId !== variantId
      || !Number.isInteger(target.processId) || target.processId < 1 || target.processId > 0xffffffff
      || !/^[1-9][0-9]{0,19}$/.test(target.creationTime || '') || BigInt(target.creationTime) > 0xffffffffffffffffn
      || !Number.isInteger(target.gameVersion) || target.gameVersion < 1 || target.gameVersion >= 0xffffffff)
    fail('TARGET_CHANGED');
  return { plan, project, target };
}

// A private, verified copy of tweakloom-own-host in `directory` (its receipt
// and hash checked twice), never the replaceable app/ pathname. Also used by
// the Cheat Engine bridge for its local-only pipe relay (--pipe-relay).
async function admitOwnHost(root, directory) {
  let receipt, image;
  try {
    receipt = await document(inside(root, `${HOST_DIRECTORY}/receipt.json`), 16384);
    if (!object(receipt) || receipt.schema !== 1 || receipt.filename !== HOST_NAME
        || receipt.adapter !== 'windows-owner-v1' || !SHA.test(receipt.sha256 || '')) fail('OWN_HOST_INVALID');
    image = await bytes(inside(root, `${HOST_DIRECTORY}/${HOST_NAME}`), MAX_HOST_BYTES);
  } catch (error) {
    if (error.code === 'ENOENT') fail('OWN_HOST_MISSING');
    if (error.code === 'OWN_HOST_INVALID') throw error;
    fail('OWN_HOST_INVALID');
  }
  if (digest(image) !== receipt.sha256) fail('OWN_HOST_INVALID');
  // Run a private immutable copy, never the replaceable app/ pathname.
  const admitted = path.join(directory, HOST_NAME);
  await fs.writeFile(admitted, image, { flag: 'wx' });
  if (digest(await bytes(admitted, MAX_HOST_BYTES)) !== receipt.sha256) fail('OWN_HOST_INVALID');
  return { path: admitted, sha256: receipt.sha256 };
}

// The host's attach target, exactly as own-session sends it.
const wire = target => ({ process_id: target.processId, creation_time: target.creationTime, game_id: target.gameId,
  game_build: target.gameBuild, mode: target.mode, permitted_modes: [...target.permittedModes] });

function createOwnPreparation({ root: inputRoot, runTool: injectedTool, spawn } = {}) {
  const root = path.resolve(inputRoot);
  const stateDirectory = path.join(root, '.workbench/native-sessions');
  const tool = createCatalogTool(root, injectedTool);
  const fence = createProcessFence({ directory: stateDirectory, files: nativeFiles, fail });
  // One shared host per game process incarnation.
  const hosts = new Map();

  const host = directory => admitOwnHost(root, directory);

  // The host every own mod on this game process joins, admitted once.
  async function sharedHost(wire, timeoutMs) {
    const key = `${wire.process_id}-${wire.creation_time}`;
    const existing = hosts.get(key);
    if (existing?.host.alive) {
      if (JSON.stringify(existing.wire) !== JSON.stringify(wire)) fail('OWN_GAME_MISMATCH');
      return existing;
    }
    const directory = path.join(stateDirectory, `own-host-${randomUUID()}`);
    await mkdir(directory);
    const admitted = await host(directory);
    const entry = { host: createOwnHost({ hostPath: admitted.path, target: wire, timeoutMs,
      ...(spawn ? { spawn } : {}) }), sha256: admitted.sha256, wire };
    hosts.set(key, entry);
    return entry;
  }

  return async function prepare(titleId, variantId, { modId } = {}) {
    if (typeof titleId !== 'string' || !ID.test(titleId) || titleId.length > 128
        || typeof variantId !== 'string' || !/^[1-9][0-9]{0,19}$/.test(variantId)
        || typeof modId !== 'string' || modId.length > 48 || !MOD_ID.test(modId)) fail('TOOL_FAILED');
    await plain(root, true);
    await mkdir(stateDirectory);
    const { project, target } = checkedSnapshot(await tool('own_target.py', ['--title', titleId, '--variant', variantId,
      '--root', root, '--mod', modId]), titleId, variantId);
    const build = String(target.gameVersion);
    const controls = project.controls.map(({ id, name, type, min, max, step, category }) =>
      ({ id, name, type, ...(type === 'toggle' ? {} : { min, max, step }), category }));
    const sessionPlan = {
      program: ownProgram(project.document, project.source ?? undefined),
      locations: project.locations,
      target: { processId: target.processId, creationTime: target.creationTime, gameId: project.gameId,
        gameBuild: build, mode: project.mode, permittedModes: [project.mode] },
      controls: project.controls.map(({ id, control, name, type }) => ({ id, control, name, type })),
    };
    // Last step that can refuse: from here the controller always calls finish.
    const ticket = await fence.admit({ processId: target.processId, creationTime: target.creationTime,
      engine: 'own', inGame: false });
    const sessionId = ticket.sessionId;
    const record = { clean: false, titleId, variantId, gameVersion: target.gameVersion,
      started_utc: new Date().toISOString(), restoration: 'unverified', targetResident: false };
    let opened = false, finished = false;
    return {
      engine: 'own',
      plan: { ok: true, titleId, variantId, engine: 'own', controls, modId, modName: controls[0].category },
      target: { processId: target.processId, creationTime: target.creationTime, gameVersion: target.gameVersion },
      // Fences the process before anything can attach, then admits the host.
      async open({ timeoutMs, onChange } = {}) {
        if (opened || finished) fail('TOOL_FAILED');
        opened = true;
        const shared = await sharedHost(wire(sessionPlan.target), timeoutMs ?? 5000);
        record.hostImageSha256 = shared.sha256;
        record.modId = modId;
        // The record is written before the host can attach.
        await ticket.write(record);
        const session = createOwnSession({ host: shared.host, modId, plan: sessionPlan, timeoutMs, onChange });
        return Object.freeze({
          snapshot: () => session.snapshot(),
          async start() {
            try { return await session.start(); } catch (error) { throw translated(error, build); }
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

module.exports = Object.freeze({ createOwnPreparation, admitOwnHost, OWN_MESSAGES: messages });
