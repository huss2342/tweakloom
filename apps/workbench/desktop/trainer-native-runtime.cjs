'use strict';

// Main-process preparation only. Renderer IDs never become paths or commands.
const fs = require('node:fs/promises');
const path = require('node:path');
const { createHash, randomUUID } = require('node:crypto');
const { execFile, spawn: nativeSpawn } = require('node:child_process');
const { buildBootstrap } = require('./tophat-protocol.cjs');
const { notStarted } = require('./trainer-launch-proof.cjs');
const { createProcessFence } = require('./process-fence.cjs');
const SHA = /^[a-f0-9]{64}$/;
const messages = {
  UNSAFE_PATH: 'Native input or session storage is not an ordinary project path.',
  RUNTIME_MISSING: 'Local trainer engine is missing. Import its runtime into this project first.',
  RUNTIME_INVALID: 'Local trainer engine failed integrity checks. Reimport the runtime.',
  HOST_MISSING: 'Native helper is missing. Prepare this project’s portable application again.',
  HOST_INVALID: 'Native helper failed integrity or custody checks. Rebuild the portable application.',
  TOOL_FAILED: 'Local trainer metadata could not be prepared. Refresh the library and try again.',
  MAINTENANCE_PYTHON_MISSING: 'Bundled maintenance Python is missing.',
  AUTHORING_TOOL_MISSING: 'The bundled maintenance tool is missing.',
  TARGET_CHANGED: 'The game process or version changed. Start the trainer again.',
  HOSTING_UNSUPPORTED: 'Trainer hosting metadata is unsupported. Refresh the library and select a compatible trainer.',
  GAME_RESTART_REQUIRED: 'Restart the game before starting another trainer session in its process.',
  PREVIOUS_SESSION_UNCERTAIN: 'A previous trainer session ended without confirmed cleanup. Close and reopen the game first.',
};
function fail(code) { const error = new Error(messages[code]); error.code = code; throw error; }
const object = value => value !== null && typeof value === 'object' && !Array.isArray(value);
const digest = bytes => createHash('sha256').update(bytes).digest('hex');

async function plain(file, directory = false) {
  const absolute = path.resolve(file);
  for (const current of [path.parse(absolute).root, ...absolute.slice(path.parse(absolute).root.length).split(path.sep)
    .filter(Boolean).map((_, index, parts) => path.join(path.parse(absolute).root, ...parts.slice(0, index + 1)))]) {
    const info = await fs.lstat(current);
    if (info.isSymbolicLink() || (current !== absolute && !info.isDirectory()) ||
        (current === absolute && !(directory ? info.isDirectory() : info.isFile() && info.nlink === 1))) fail('UNSAFE_PATH');
  }
  if (path.relative(absolute, await fs.realpath(absolute)) !== '') fail('UNSAFE_PATH');
  return absolute;
}
function inside(root, relative) {
  if (typeof relative !== 'string' || !relative || relative.length > 1024 || /[\\:\x00-\x1f<>"|?*]/.test(relative)
      || relative.split('/').some(part => !part || part === '.' || part === '..' || /[. ]$/.test(part)
        || /^(CON|PRN|AUX|NUL|COM[0-9]|LPT[0-9])(?:\.|$)/i.test(part))) fail('UNSAFE_PATH');
  return path.join(root, ...relative.split('/'));
}
function addedTrainerPath(relative, titleId, modId, { direct = false } = {}) {
  if (typeof relative !== 'string') return false;
  const parts = relative.split('/');
  if (parts.some(part => !part || part === '.' || part === '..')) return false;
  if (parts[0] === 'Trainers' && parts[1] === titleId && parts[2] === modId)
    return direct ? parts.length === 4 : parts.length >= 4;
  return /^dp-[a-f0-9]{40}$/.test(modId) && parts.length >= 8
    && parts.slice(0, 4).join('/') === 'data/library/_datapacks/objects'
    && /^[a-f0-9]{64}$/.test(parts[4]) && parts[5] === 'trainer' && parts[6] === modId;
}
async function bytes(file, maximum) {
  await plain(file);
  const handle = await fs.open(file, 'r');
  try {
    const before = await handle.stat();
    if (!before.isFile() || before.nlink !== 1 || before.size < 1 || before.size > maximum) fail('UNSAFE_PATH');
    const value = await handle.readFile();
    const after = await handle.stat();
    if (before.dev !== after.dev || before.ino !== after.ino || before.size !== value.length || before.mtimeMs !== after.mtimeMs) fail('UNSAFE_PATH');
    return value;
  } finally { await handle.close(); }
}
async function document(file, maximum) { return JSON.parse((await bytes(file, maximum)).toString('utf8').replace(/^\uFEFF/, '')); }
async function mkdir(directory) {
  const missing = []; let current = directory;
  while (true) {
    try { await fs.lstat(current); break; }
    catch (error) { if (error.code !== 'ENOENT') throw error; missing.push(current); current = path.dirname(current); }
  }
  await plain(current, true);
  for (const entry of missing.reverse()) { await fs.mkdir(entry); await plain(entry, true); }
}
async function atomicJson(file, value) {
  await plain(path.dirname(file), true);
  try { await plain(file); } catch (error) { if (error.code !== 'ENOENT') throw error; }
  const temporary = path.join(path.dirname(file), '.' + randomUUID() + '.tmp');
  const handle = await fs.open(temporary, 'wx');
  try { await handle.writeFile(JSON.stringify(value) + '\n'); await handle.sync(); }
  finally { await handle.close(); }
  try {
    try { await plain(file); } catch (error) { if (error.code !== 'ENOENT') throw error; }
    await fs.rename(temporary, file);
  } catch (error) { await fs.unlink(temporary).catch(() => {}); throw error; }
}
async function checkedBinary(root, relative, expected, maximum = 128 * 1024 * 1024) {
  if (!SHA.test(expected || '')) fail('RUNTIME_INVALID');
  const filename = inside(root, relative);
  if (digest(await bytes(filename, maximum)) !== expected) fail('RUNTIME_INVALID');
  return filename;
}
async function runtime(root, architecture) {
  const base = 'data/library/_runtime/trainerlib';
  let pointer;
  try { pointer = await document(inside(root, base + '/current.json'), 1024); }
  catch (error) { if (error.code === 'ENOENT') fail('RUNTIME_MISSING'); throw error; }
  if (!object(pointer) || pointer.schema !== 1 || !SHA.test(pointer.bundle || '') || Object.keys(pointer).sort().join(',') !== 'bundle,schema') fail('RUNTIME_INVALID');
  const manifest = await document(inside(root, base + '/' + pointer.bundle + '/manifest.json'), 65536);
  if (manifest.schema !== 1 || manifest.bundle !== pointer.bundle || !Array.isArray(manifest.files) || manifest.files.length !== 8) fail('RUNTIME_INVALID');
  const expected = new Set(['tophat_service','TrainerLibPlugin','TrainerLib','CELib'].flatMap(stem => ['x64','x86'].map(arch => `${stem}_${arch}.dll`)));
  const content = [], selected = [];
  for (const row of manifest.files) {
    if (!object(row) || !expected.delete(row.name) || !['x64','x86'].includes(row.architecture)
        || !row.name.endsWith('_' + row.architecture + '.dll') || !Number.isSafeInteger(row.bytes) || row.bytes < 256 || row.bytes > 128 * 1024 * 1024
        || row.path !== `${base}/${pointer.bundle}/${row.name}` || !SHA.test(row.sha256 || '')) fail('RUNTIME_INVALID');
    content.push({ architecture: row.architecture, bytes: row.bytes, name: row.name, sha256: row.sha256 });
    if (row.architecture === architecture) selected.push({ ...row, absolute: await checkedBinary(root, row.path, row.sha256) });
  }
  if (expected.size || digest(Buffer.from(JSON.stringify(content))) !== pointer.bundle) fail('RUNTIME_INVALID');
  return selected;
}

const toolEnvironment = () => ({ SystemRoot: process.env.SystemRoot || 'C:\\Windows', PATH: '' });
const toolFailure = () => { const failure = new Error(messages.TOOL_FAILED); failure.code = 'TOOL_FAILED'; return failure; };
async function toolPaths(root, name) {
  const prerequisite = async (file, code) => {
    return plain(file);
  };
  const python = await prerequisite(path.join(root, 'app/maintenance/python/python.exe'), 'MAINTENANCE_PYTHON_MISSING');
  return [python, await prerequisite(path.join(root, 'tools', name), 'AUTHORING_TOOL_MISSING')];
}
function createCatalogTool(root, injectedTool) {
  return async function tool(name, args, { timeout = 20000 } = {}) {
    if (injectedTool) return injectedTool(name, args);
    const [python, script] = await toolPaths(root, name);
    return new Promise((resolve, reject) => {
      execFile(python, ['-I', '-S', script, ...args], { cwd: root, windowsHide: true, timeout,
        maxBuffer: 1024 * 1024, encoding: 'utf8', env: toolEnvironment() },
      (error, stdout) => {
        try { const result = JSON.parse(stdout); if (!object(result)) fail('TOOL_FAILED'); resolve(result); }
        catch { reject(toolFailure()); }
      });
    });
  };
}

// One bundled interpreter per trainer start (trainer_target.py --session):
// line 1 carries the canonical plan and first target snapshot; the fixed stdin
// line "recheck" then makes the same process rebuild both from scratch before
// native spawn. Each step keeps the old per-call deadline and output cap.
function openTargetSession(root, args, { injectedTool, spawnTool, timeout = 20000, lifetime = 120000 }) {
  if (injectedTool) {
    return { plan: () => injectedTool('trainer_plan.py', args), target: () => injectedTool('trainer_target.py', args),
      recheck: () => injectedTool('trainer_target.py', args), close() {} };
  }
  let child, first, closed = false, ended = false, size = 0, buffer = '';
  const lines = [], waiters = [];
  const drain = () => {
    while (waiters.length && (lines.length || ended)) {
      const waiter = waiters.shift();
      if (!lines.length) { waiter.reject(toolFailure()); continue; }
      const value = lines.shift();
      if (object(value)) waiter.resolve(value); else waiter.reject(toolFailure());
    }
  };
  const close = () => {
    if (closed) return; closed = true; clearTimeout(life);
    if (child) {
      try { child.stdin.end(); } catch { /* Kill below still owns this read-only tool. */ }
      if (child.exitCode === null && child.signalCode === null) { try { child.kill(); } catch { /* Exit observed later. */ } }
    }
    ended = true; drain();
  };
  const life = setTimeout(close, lifetime); life.unref?.();
  const started = toolPaths(root, 'trainer_target.py').then(([python, script]) => {
    if (closed) throw toolFailure();
    child = spawnTool(python, ['-I', '-S', script, ...args, '--session'], { cwd: root, windowsHide: true,
      stdio: ['pipe', 'pipe', 'ignore'], env: toolEnvironment() });
    child.stdin.on('error', () => {});
    child.on('error', () => { ended = true; drain(); });
    child.on('close', () => { ended = true; drain(); });
    child.stdout.setEncoding('utf8');
    child.stdout.on('data', chunk => {
      size += chunk.length;
      if (size > 1024 * 1024) { close(); return; }
      buffer += chunk;
      for (let index = buffer.indexOf('\n'); index >= 0; index = buffer.indexOf('\n')) {
        const line = buffer.slice(0, index); buffer = buffer.slice(index + 1);
        try { lines.push(JSON.parse(line)); } catch { lines.push(null); }
      }
      drain();
    });
  });
  started.catch(() => close());
  const next = () => started.then(() => new Promise((resolve, reject) => {
    const timer = setTimeout(() => { close(); reject(toolFailure()); }, timeout);
    waiters.push({ resolve: value => { clearTimeout(timer); resolve(value); },
      reject: error => { clearTimeout(timer); reject(error); } });
    drain();
  }));
  const snapshot = () => {
    first ??= next().then(value => {
      if (!object(value.plan) || !object(value.target) || Object.keys(value).length !== 2) throw toolFailure();
      return value;
    });
    return first;
  };
  return {
    plan: async () => (await snapshot()).plan,
    target: async () => (await snapshot()).target,
    async recheck() {
      await snapshot();
      if (closed || ended) throw toolFailure();
      child.stdin.write('recheck\n');
      try { return await next(); } finally { close(); }
    },
    close,
  };
}

// Always-on start timing: fixed phase names and durations only, no paths/PIDs.
function phaseClock() {
  const started = performance.now(); let last = started; const phases = [];
  return { phases,
    mark(name) {
      const now = performance.now();
      if (phases.length < 64) phases.push({ phase: name, ms: Math.round((now - last) * 10) / 10 });
      last = now;
    },
    total: () => Math.round((performance.now() - started) * 10) / 10 };
}
const outcomeCode = value => typeof value === 'string' && /^[A-Za-z_]{1,64}$/.test(value) ? value : 'UNKNOWN';

function createNativePreparation({ root: inputRoot, runTool: injectedTool, spawn = nativeSpawn,
  spawnTool = nativeSpawn, toolTimeoutMs = 20000 } = {}) {
  const root = path.resolve(inputRoot);
  const stateDirectory = path.join(root, '.workbench/native-sessions');
  const fence = createProcessFence({ directory: stateDirectory, files: { plain, document, mkdir, atomicJson }, fail });
  let timingWrites = Promise.resolve();
  // Latest start only, written after the outcome is known and off the start
  // path. Diagnostic: never read back, never part of the cleanup fences.
  const recordTimings = (outcome, totalMs, phases, details) => {
    const rows = list => (Array.isArray(list) ? list : []).slice(0, 64).filter(row => object(row)
      && typeof row.phase === 'string' && /^[a-z][a-z0-9.-]{0,40}$/.test(row.phase) && Number.isFinite(row.ms))
      .map(row => ({ phase: row.phase, ms: row.ms }));
    const value = { schema: 1, recorded_utc: new Date().toISOString(), outcome: outcomeCode(outcome),
      totalMs: Number.isFinite(totalMs) ? totalMs : null, phases: rows(phases), details: rows(details) };
    timingWrites = timingWrites.then(() => atomicJson(path.join(stateDirectory, 'start-timings.json'), value)).catch(() => {});
    return timingWrites;
  };
  // modId: a trainer package from the owner's store or a managed datapack (absent:
  // the selected store's catalog trainer). The tool re-hashes it against mod.json.
  return async function prepare(titleId, variantId, { modId } = {}) {
    const clock = phaseClock();
    let session = null, stateReady = false, ticket = null;
    try { return await prepareSelected(); }
    catch (error) {
      session?.close();
      ticket?.release();
      // Settled (never rejects) before the failure is reported, so no write
      // outlives this attempt.
      if (stateReady) await recordTimings(error?.code, clock.total(), [], clock.phases);
      throw error;
    }
    async function prepareSelected() {
    if (typeof titleId !== 'string' || !/^[a-z0-9]+(?:-[a-z0-9]+)*$/.test(titleId) || titleId.length > 128
        || typeof variantId !== 'string' || !/^[1-9][0-9]{0,19}$/.test(variantId)
        || (modId !== undefined && (typeof modId !== 'string' || modId.length > 48
          || !/^[a-z0-9]+(?:-[a-z0-9]+)*$/.test(modId)))) fail('TOOL_FAILED');
    await plain(root, true);
    // Validate storage ancestors before creating anything through them.
    await mkdir(stateDirectory);
    stateReady = true;
    const args = ['--title', titleId, '--variant', variantId, '--root', root, ...(modId ? ['--mod', modId] : [])];
    session = openTargetSession(root, args, { injectedTool, spawnTool, timeout: toolTimeoutMs });
    const plan = await session.plan();
    clock.mark('prepare.plan');
    if (plan?.ok !== true) { const error = new Error('Canonical trainer could not be prepared.'); error.code = plan?.error?.code || 'TOOL_FAILED'; throw error; }
    if (plan.schemaVersion !== 1 || plan.titleId !== titleId || plan.variantId !== variantId || plan.loader !== 'trainerlib'
        || !['x64','x86'].includes(plan.binary?.architecture) || (plan.modId ?? undefined) !== modId) fail('TOOL_FAILED');
    if (modId !== undefined && !addedTrainerPath(plan.binary.path, titleId, modId)) fail('TOOL_FAILED');
    // An added package may name no builds: any running build is tried, observed only.
    const anyBuild = modId !== undefined && plan.version?.supportedVersions === null;
    const hosting=plan.hosting;
    if (!object(hosting) || !Number.isInteger(hosting.activationFlags) || hosting.activationFlags<0
        || hosting.activationFlags>0xffffffff || (hosting.activationFlags & ~16)!==0
        || hosting.mode!==((hosting.activationFlags & 16)?'external':'game')) fail('HOSTING_UNSUPPORTED');
    const target = await session.target();
    clock.mark('prepare.target');
    if (target?.ok !== true) { const error = new Error('Installed game could not be selected.'); error.code = target?.error?.code || 'TOOL_FAILED'; throw error; }
    if (target.schemaVersion !== 1 || target.titleId !== titleId || target.variantId !== variantId
        || target.supportedVersion !== (anyBuild ? null : true)
        || !Number.isInteger(target.processId) || target.processId < 1 || target.processId > 0xffffffff
        || !/^[1-9][0-9]{0,19}$/.test(target.creationTime || '') || target.architecture !== plan.binary.architecture
        || !Number.isInteger(target.gameVersion)
        || !(anyBuild || plan.version?.supportedVersions?.includes(target.gameVersion))) fail('TARGET_CHANGED');
    // Every process incarnation keeps one cleanup record per session
    // (process-fence.cjs). Only another in-game trainer is refused while an
    // earlier one stays resident in this process.
    ticket = await fence.admit({ processId: target.processId, creationTime: target.creationTime,
      engine: 'trainerlib', inGame: hosting.mode === 'game' });
    clock.mark('prepare.journal');
    let selected;
    try { selected = await runtime(root, plan.binary.architecture); }
    catch (error) { if (['RUNTIME_MISSING','UNSAFE_PATH'].includes(error.code)) throw error; fail('RUNTIME_INVALID'); }
    clock.mark('prepare.runtime');
    const trainerDllPath = await checkedBinary(root, plan.binary.path, plan.binary.sha256, 64 * 1024 * 1024);
    clock.mark('prepare.trainer');
    const architecture = plan.binary.architecture;
    const hostRelative = `app/native/${architecture}/tweakloom-trainerlib-host-${architecture}.exe`;
    let receipt, hostImage, bootstrapImage, bootstrapName;
    try {
      receipt = await document(inside(root, `app/native/${architecture}/receipt.json`), 16384);
      if (receipt.schema !== 2 || receipt.architecture !== architecture || receipt.filename !== path.basename(hostRelative)
          || receipt.guardian?.kill_on_job_close !== true || receipt.guardian.active_process_limit !== 1
          || receipt.guardian.child_creation_restricted !== true || receipt.dependency_pins?.retained_until_exit !== true
          || receipt.dependency_pins.verified_before_service_load !== true || receipt.target_identity?.retained_until_exit !== true
          || receipt.target_identity.verified_before_service_load !== true) fail('HOST_INVALID');
      // One bounded read: these exact verified bytes become the admitted copy.
      if(!SHA.test(receipt.sha256||''))fail('HOST_INVALID');
      hostImage = await bytes(inside(root, hostRelative),8*1024*1024);
      if(digest(hostImage)!==receipt.sha256)fail('HOST_INVALID');
      if(hosting.mode==='game') {
        const mode=receipt.in_process;
        bootstrapName=`tweakloom-trainerlib-bootstrap-${architecture}.dll`;
        if(!object(mode)||mode.supported!==true||mode.bootstrap_filename!==bootstrapName||!SHA.test(mode.bootstrap_sha256||'')
            ||!Number.isInteger(mode.bootstrap_bytes)||mode.bootstrap_bytes<1||mode.bootstrap_bytes>1024*1024
            ||mode.bootstrap_export!=='TweakloomStartService'||mode.target_never_job_member!==true||mode.target_never_terminated!==true
            ||mode.target_resident_until_game_exit!==true||mode.reinjection_rejected!==true
            ||mode.remote_arguments_retained!==true||mode.artifact_pins_retained_in_target!==true)fail('HOST_INVALID');
        bootstrapImage=await bytes(inside(root,`app/native/${architecture}/${bootstrapName}`),1024*1024);
        if(digest(bootstrapImage)!==mode.bootstrap_sha256||bootstrapImage.length!==mode.bootstrap_bytes)fail('HOST_INVALID');
      }
    } catch (error) { if (error.code === 'ENOENT') fail('HOST_MISSING'); fail('HOST_INVALID'); }
    clock.mark('prepare.host');
    const service = selected.find(row => row.name === `tophat_service_${architecture}.dll`);
    const plugin = selected.find(row => row.name === `TrainerLibPlugin_${architecture}.dll`);
    const sessionId = ticket.sessionId, directory = path.join(stateDirectory, sessionId);
    let launched = false, finished = false;
    const record = { clean: false, titleId, variantId, processId: target.processId,
      creationTime: target.creationTime, gameVersion: target.gameVersion, trainerSha256: plan.binary.sha256,
      started_utc: new Date().toISOString(), restoration: 'unverified',hosting:hosting.mode, ...(modId ? { modId } : {}) };
    return { plan, target, trainerDllPath, pluginPath: plugin.absolute,
      // Controller-level phases join this runtime's detail phases in one record.
      recordTimings: ({ outcome, totalMs, phases } = {}) => recordTimings(outcome, totalMs, phases, clock.phases),
      async launch({ port, clientId, trainerSessionId }) {
        if (launched || finished) fail('TOOL_FAILED');
        let boot, admittedImage, hostArgs;
        clock.mark('launch.wait');
        try {
        // Fresh plan + discovery in the already-warm interpreter, immediately
        // before spawn. Nothing from the first snapshot is reused.
        const latest = await session.recheck();
        clock.mark('launch.recheck');
        if (!latest?.ok || ['processId','creationTime','architecture','gameVersion'].some(key => latest[key] !== target[key])) fail('TARGET_CHANGED');
        boot = buildBootstrap({ serverPort: port, clientId, trainerSessionId });
        await mkdir(directory);
        for (const relative of ['profile/roaming','profile/local','temp']) await mkdir(path.join(directory, relative));
        // Launch a private immutable verified copy, never the mutable app/
        // pathname that a concurrent portable publication can replace.
        admittedImage=path.join(directory,receipt.filename);
        await fs.writeFile(admittedImage,hostImage,{flag:'wx'});
        if(digest(await bytes(admittedImage,8*1024*1024))!==receipt.sha256)fail('HOST_INVALID');
        record.hostImageSha256=receipt.sha256;
        if(hosting.mode==='game') {
          const admittedBootstrap=path.join(directory,bootstrapName);
          await fs.writeFile(admittedBootstrap,bootstrapImage,{flag:'wx'});
          if(digest(await bytes(admittedBootstrap,8*1024*1024))!==receipt.in_process.bootstrap_sha256)fail('HOST_INVALID');
          record.bootstrapSha256=receipt.in_process.bootstrap_sha256;
          record.targetResident=true;
          hostArgs=['--guardian','--service',service.absolute,'--sha256',service.sha256,
            '--in-process','--bootstrap',admittedBootstrap,'--bootstrap-sha256',record.bootstrapSha256];
        } else hostArgs = ['--guardian','--service',service.absolute,'--sha256',service.sha256];
        await ticket.write(record);
        for (const row of selected.filter(row => row !== service)) hostArgs.push('--pin',row.absolute,row.sha256);
        hostArgs.push('--pin',trainerDllPath,plan.binary.sha256,'--target',String(target.processId),target.creationTime);
        clock.mark('launch.files');
        } catch(error) {
          throw notStarted(typeof error?.code==='string'?error.code:'TOOL_FAILED');
        } finally { session.close(); }
        // Beyond this point any failed/uncertain spawn attempt stays fenced.
        launched = true;
        const child = spawn(admittedImage, hostArgs, { cwd: directory, windowsHide: true, stdio: ['pipe','pipe','pipe'],
          env: { SystemRoot: process.env.SystemRoot || 'C:\\Windows', WINDIR: process.env.WINDIR || 'C:\\Windows', SystemDrive: process.env.SystemDrive || 'C:',
            PATH: '', TEMP: path.join(directory,'temp'), TMP: path.join(directory,'temp'),
            APPDATA: path.join(directory,'profile/roaming'), LOCALAPPDATA: path.join(directory,'profile/local'), USERPROFILE: path.join(directory,'profile') } });
        let resolveExit, observed = null, output = 0, closing;
        const exited = new Promise(resolve => { resolveExit = resolve; });
        child.on('error', () => {
          // Node also emits error for failed kill/send operations after spawn.
          // Only a process which never obtained a PID is known not to exist.
          if (!child.pid && !observed) { observed = { code: null, error: 'SPAWN_FAILED', retired: true }; resolveExit(observed); }
        });
        child.once('exit', (code, signal) => { observed = { code, signal, retired: true }; resolveExit(observed); });
        child.stdin.on('error', () => {});
        const receive = data => { output += data.length; if (output > 65536) child.kill(); };
        child.stdout.on('data', receive); child.stderr.on('data', receive);
        child.stdin.write(boot.subarray(0,-1)); child.stdin.write('\n');
        clock.mark('launch.spawn');
        return { exited, close() {
          if (closing) return closing;
          closing = (async () => {
            if (!observed) child.stdin.end('stop\n');
            if (!observed) await new Promise(resolve => { const timer = setTimeout(resolve, 5500); exited.then(() => { clearTimeout(timer); resolve(); }); });
            if (!observed) { child.kill(); await new Promise(resolve => { const timer = setTimeout(resolve, 2000); exited.then(() => { clearTimeout(timer); resolve(); }); }); }
            return observed || { retired: false, code: null };
          })();
          return closing;
        } };
      },
      async finish({ clean, snapshot }) {
        if (finished) return; finished = true;
        session.close();
        await ticket.finish({ ...record, targetResident: record.targetResident===true && launched,
          clean: clean === true, phase: snapshot?.phase || 'unknown', finished_utc: new Date().toISOString() });
      },
    };
    }
  };
}
// The same path, read and journal rules for the owner-local engine
// (own-runtime.cjs), so both engines share one per-process fence.
const nativeFiles = Object.freeze({ plain, inside, addedTrainerPath, bytes, document, mkdir, atomicJson, digest });
module.exports = Object.freeze({ createNativePreparation, createCatalogTool, nativeFiles });
