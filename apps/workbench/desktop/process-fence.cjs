'use strict';

// Main process only. Several engine sessions may share one game process, so
// every session keeps its own cleanup record under that process incarnation:
//   .workbench/native-sessions/process-<pid>-<creationTime>/<sessionId>.json
// Admission refuses a process while any earlier, no longer running session in
// it has unconfirmed cleanup (PREVIOUS_SESSION_UNCERTAIN). A trainer that runs
// inside the game stays resident until the game exits and cannot be injected
// again, so only another in-game trainer start is refused for a process with a
// resident record or a running in-game session (GAME_RESTART_REQUIRED).
//
// Records written by earlier versions (one process-<pid>-<creationTime>.json,
// and the current.json pointer) are still read and never rewritten or erased.
const fs = require('node:fs/promises');
const path = require('node:path');
const { randomUUID } = require('node:crypto');

const ENGINES = new Set(['trainerlib', 'own', 'ce']);
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const RECORD_NAME = /^([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})\.json$/;
const CREATION = /^[1-9][0-9]{0,19}$/;
const MAX_RECORDS = 512;
const RECORD_BYTES = 16384;
const RESIDENT = [true, false, 'unknown'];

// Sessions this main process is running or preparing, per state directory and
// process incarnation. Their records may say clean:false while they run.
const running = new Map();
const admissions = new Map();

const object = value => value !== null && typeof value === 'object' && !Array.isArray(value);
const processId = value => Number.isInteger(value) && value >= 1 && value <= 0xffffffff;
const creationTime = value => typeof value === 'string' && CREATION.test(value)
  && BigInt(value) <= 0xffffffffffffffffn;

function createProcessFence({ directory, files, fail } = {}) {
  if (typeof directory !== 'string' || !object(files) || typeof fail !== 'function'
      || !['plain', 'document', 'mkdir', 'atomicJson'].every(name => typeof files[name] === 'function'))
    throw new TypeError('Invalid process fence configuration');
  const { plain, document, mkdir, atomicJson } = files;
  const state = path.resolve(directory);
  const journal = path.join(state, 'current.json');
  const legacyFile = (pid, created) => path.join(state, `process-${pid}-${created}.json`);
  const sessionDirectory = (pid, created) => path.join(state, `process-${pid}-${created}`);
  const key = (pid, created) => `${pid}-${created}`;
  const sessions = () => {
    if (!running.has(state)) running.set(state, new Map());
    return running.get(state);
  };
  const liveIn = processKey => {
    const all = sessions();
    if (!all.has(processKey)) all.set(processKey, new Map());
    return all.get(processKey);
  };
  const uncertain = () => fail('PREVIOUS_SESSION_UNCERTAIN');

  function legacyIdentity(record) {
    if (!object(record) || record.schema !== 1 || typeof record.clean !== 'boolean'
        || !processId(record.processId) || !creationTime(record.creationTime)) uncertain();
    return legacyFile(record.processId, record.creationTime);
  }
  function sessionRecord(record, pid, created, sessionId) {
    if (!object(record) || record.schema !== 2 || record.sessionId !== sessionId || !ENGINES.has(record.engine)
        || typeof record.clean !== 'boolean' || !RESIDENT.includes(record.targetResident)
        || record.processId !== pid || record.creationTime !== created) uncertain();
    return record;
  }
  async function absent(read) {
    try { return await read(); } catch (error) { if (error.code === 'ENOENT') return null; throw error; }
  }
  // An unreadable record is an unconfirmed cleanup, never a reason to ignore it.
  async function record(file) {
    try { return await document(file, RECORD_BYTES); }
    catch (error) { if (error instanceof SyntaxError) uncertain(); throw error; }
  }

  // The latest pointer is diagnostic. An older build wrote only that pointer,
  // so a pointer whose own record is missing is preserved before admission.
  async function preservePointer() {
    const prior = await absent(() => record(journal));
    if (prior === null) return;
    if (object(prior) && prior.schema === 2) {
      if (!processId(prior.processId) || !creationTime(prior.creationTime) || !UUID.test(prior.sessionId || '')) uncertain();
      sessionRecord(prior, prior.processId, prior.creationTime, prior.sessionId);
      const folder = sessionDirectory(prior.processId, prior.creationTime);
      const file = path.join(folder, `${prior.sessionId}.json`);
      if (await absent(() => plain(file)) === null) { await mkdir(folder); await atomicJson(file, prior); }
      return;
    }
    const file = legacyIdentity(prior);
    if (await absent(() => plain(file)) === null) await atomicJson(file, prior);
  }

  async function check(pid, created, inGame) {
    const legacy = await absent(() => record(legacyFile(pid, created)));
    if (legacy !== null) {
      if (legacyIdentity(legacy) !== legacyFile(pid, created) || !legacy.clean) uncertain();
      if (inGame && legacy.targetResident === true) fail('GAME_RESTART_REQUIRED');
    }
    const live = liveIn(key(pid, created));
    const folder = sessionDirectory(pid, created);
    const names = await absent(async () => { await plain(folder, true); return fs.readdir(folder); });
    if (names !== null) {
      if (names.length > MAX_RECORDS) uncertain();
      for (const name of names.sort()) {
        // Temporary files from an interrupted atomic write never became records.
        const match = RECORD_NAME.exec(name);
        if (!match) continue;
        const entry = sessionRecord(await record(path.join(folder, name)), pid, created, match[1]);
        if (live.has(entry.sessionId)) continue;
        if (!entry.clean) uncertain();
        if (inGame && entry.targetResident !== false) fail('GAME_RESTART_REQUIRED');
      }
    }
    if (inGame && [...live.values()].some(session => session.inGame)) fail('GAME_RESTART_REQUIRED');
  }

  // Admission happens before anything attaches. The returned ticket counts as
  // running (so concurrent mods never fence each other) until finish/release.
  async function admit({ processId: pid, creationTime: created, engine, inGame = false } = {}) {
    if (!processId(pid) || !creationTime(created) || !ENGINES.has(engine) || typeof inGame !== 'boolean')
      throw new TypeError('Invalid process fence admission');
    const previous = admissions.get(state) || Promise.resolve();
    let done;
    const turn = new Promise(resolve => { done = resolve; });
    const queued = previous.then(() => turn);
    admissions.set(state, queued);
    await previous;
    try {
      await mkdir(state);
      await preservePointer();
      await check(pid, created, inGame);
      const sessionId = randomUUID();
      const live = liveIn(key(pid, created));
      live.set(sessionId, { engine, inGame });
      return ticket(pid, created, engine, sessionId, live);
    } finally {
      done();
      if (admissions.get(state) === queued) admissions.delete(state);
    }
  }

  function ticket(pid, created, engine, sessionId, live) {
    const folder = sessionDirectory(pid, created);
    const file = path.join(folder, `${sessionId}.json`);
    let written = false, released = false;
    const full = value => {
      if (!object(value) || typeof value.clean !== 'boolean') throw new TypeError('Invalid process fence record');
      const resident = RESIDENT.includes(value.targetResident) ? value.targetResident : false;
      return { ...value, schema: 2, sessionId, engine, processId: pid, creationTime: created, targetResident: resident };
    };
    const release = () => { if (!released) { released = true; live.delete(sessionId); } };
    return Object.freeze({
      sessionId,
      get written() { return written; },
      // The session's own record first, then the diagnostic pointer.
      async write(value) {
        if (released) throw new TypeError('Process fence ticket was released');
        const record = full(value);
        await mkdir(folder);
        await atomicJson(file, record);
        written = true;
        await atomicJson(journal, record);
        return record;
      },
      // Final record, then this session stops counting as running. A failed
      // write leaves the earlier unclean record fencing the process.
      async finish(value) {
        try {
          if (written) {
            const record = full(value);
            await atomicJson(file, record);
            await atomicJson(journal, record);
          }
        } finally { release(); }
      },
      release,
    });
  }

  return Object.freeze({ admit });
}

module.exports = Object.freeze({ createProcessFence });
