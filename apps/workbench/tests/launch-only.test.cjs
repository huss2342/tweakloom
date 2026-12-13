'use strict';

// Launch-only mods (multi-mod E8): fictional program bytes, an injected tool
// result and a scripted spawn. Nothing is started.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const path = require('node:path');
const { createHash } = require('node:crypto');
const { EventEmitter } = require('node:events');
const { fixtureTempDirectory } = require('./fixture-temp.cjs');
const { createLaunchOnly } = require('../desktop/launch-only.cjs');

const PROGRAM = Buffer.concat([Buffer.from('MZ'), Buffer.alloc(200, 1)]);
const sha = bytes => createHash('sha256').update(bytes).digest('hex');
const RELATIVE = 'Trainers/fiction/kit/Trainer.exe';

async function projectRoot(t) {
  const root = await fs.mkdtemp(path.join(fixtureTempDirectory(), 'tweakloom-launch-'));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  await fs.mkdir(path.join(root, 'Trainers/fiction/kit'), { recursive: true });
  await fs.writeFile(path.join(root, RELATIVE), PROGRAM);
  return root;
}
const ok = (program = {}) => ({ ok: true, schemaVersion: 1, name: 'Kit', releaseEligible: false,
  program: { path: RELATIVE, sha256: sha(PROGRAM), bytes: PROGRAM.length, ...program } });

// spawnOutcome: 'spawn' starts, an error code refuses (e.g. elevation needed).
function launchOnly(root, { result = ok(), spawnOutcome = 'spawn', opened = '' } = {}) {
  const spawned = [], openedFiles = [], tools = [];
  const spawn = (file, args, options) => {
    const child = new EventEmitter();
    child.pid = 99; child.unref = () => { child.unrefd = true; };
    spawned.push({ file, args, options, child });
    setImmediate(() => spawnOutcome === 'spawn' ? child.emit('spawn')
      : child.emit('error', Object.assign(new Error('refused'), { code: spawnOutcome })));
    return child;
  };
  const instance = createLaunchOnly({ root, spawn, openProgram: async file => { openedFiles.push(file); return opened; },
    runTool: async (name, args) => { tools.push([name, ...args]); return result; } });
  return { instance, spawned, openedFiles, tools };
}

test('a confirmed program starts in its own folder, detached from Tweakloom', async t => {
  const root = await projectRoot(t);
  const { instance, spawned, openedFiles, tools } = launchOnly(root);
  const started = await instance.launch('fiction', 'kit');
  assert.deepEqual([started.ok, started.method, started.sha256], [true, 'direct', sha(PROGRAM)]);
  assert.deepEqual(tools, [['launch_target.py', '--title', 'fiction', '--mod', 'kit', '--root', root]]);
  const [run] = spawned;
  assert.equal(run.file, path.join(root, RELATIVE));
  assert.deepEqual(run.args, []);
  assert.deepEqual([run.options.cwd, run.options.detached, run.options.stdio], [path.join(root, 'Trainers/fiction/kit'), true, 'ignore']);
  assert.equal(run.child.unrefd, true, 'closing Tweakloom does not close it');
  assert.deepEqual(openedFiles, []);
});

test('a program that needs administrator rights goes through the Windows shell prompt', async t => {
  const root = await projectRoot(t);
  const { instance, openedFiles } = launchOnly(root, { spawnOutcome: 'EACCES' });
  const started = await instance.launch('fiction', 'kit');
  assert.deepEqual([started.ok, started.method], [true, 'shell']);
  assert.deepEqual(openedFiles, [path.join(root, RELATIVE)]);
  const refused = launchOnly(root, { spawnOutcome: 'EACCES', opened: 'The operation was canceled by the user.' });
  await assert.rejects(refused.instance.launch('fiction', 'kit'), { code: 'LAUNCH_FAILED' });
});

test('nothing starts without consent, after a change, or outside the mod folder', async t => {
  const root = await projectRoot(t);
  for (const [result, code] of [[{ ok: false, error: { code: 'MOD_NOT_ACKNOWLEDGED' } }, 'LAUNCH_NOT_ACKNOWLEDGED'],
    [{ ok: false, error: { code: 'MOD_CHANGED' } }, 'LAUNCH_CHANGED'],
    [{ ok: false, error: { code: 'MOD_FORMAT' } }, 'LAUNCH_UNAVAILABLE'],
    [ok({ path: 'Trainers/fiction/other/Trainer.exe' }), 'TOOL_FAILED'],
    [ok({ path: 'Trainers/fiction/kit/../kit/Trainer.exe' }), 'TOOL_FAILED'],
    [ok({ path: 'Trainers/fiction/kit/notes.txt' }), 'TOOL_FAILED'],
    [{ ...ok(), releaseEligible: true }, 'TOOL_FAILED']]) {
    const { instance, spawned } = launchOnly(root, { result });
    await assert.rejects(instance.launch('fiction', 'kit'), { code }, code);
    assert.equal(spawned.length, 0);
  }
  // Swapped after the tool's check: the bytes hashed right before start differ.
  await fs.writeFile(path.join(root, RELATIVE), Buffer.concat([PROGRAM, Buffer.from('x')]));
  const { instance, spawned } = launchOnly(root);
  await assert.rejects(instance.launch('fiction', 'kit'), { code: 'LAUNCH_CHANGED' });
  assert.equal(spawned.length, 0);
  await assert.rejects(launchOnly(root).instance.launch('../x', 'kit'), { code: 'TOOL_FAILED' });
  await assert.rejects(launchOnly(root).instance.launch('fiction', 'Kit'), { code: 'TOOL_FAILED' });
});
