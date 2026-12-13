'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const path = require('node:path');
const { pathToFileURL } = require('node:url');
const { fixtureTempDirectory } = require('./fixture-temp.cjs');
const { installModsIpc, localPath } = require('../desktop/mods-ipc.cjs');

const SHA = 'a'.repeat(64);
const KEY = 'mod:example-game_field-kit:' + 'b'.repeat(24);
const PREVIEW = { format: 'cheat-engine-table', name: 'Field Kit', origin: 'third-party',
  controls: [{ name: 'Infinite ammo', kind: 'toggle' }, { name: 'Money', kind: 'number', min: 0, max: 10 }],
  file_count: 1, bytes: 512, sha256: SHA, warnings: ['CT_SCRIPTS'], hosting: null };
const MOD = { id: 'field-kit', name: 'Field Kit', format: 'cheat-engine-table', origin: 'third-party', status: 'ok',
  added_utc: '2026-12-01T00:00:00Z', file_count: 1, bytes: 512,
  controls: [{ id: KEY, name: 'Infinite ammo', kind: 'toggle' }], warnings: ['CT_SCRIPTS'], acknowledged: false,
  hosting: null };

async function fixture(t, { tool, dialogResult, openResult = '', validateCatalog, verifyCheatEngine,
  launchProgram, saveResult, createWatcher, openInEditor } = {}) {
  const projectRoot = await fs.mkdtemp(path.join(fixtureTempDirectory(), 'tweakloom-mods-ipc-'));
  t.after(() => fs.rm(projectRoot, { recursive: true, force: true }));
  const root = path.join(projectRoot, '.workbench');
  const file = path.join(root, 'mirror-catalog', 'browser.html');
  await fs.mkdir(path.dirname(file), { recursive: true });
  await fs.writeFile(file, '<!doctype html><html></html>');
  const handlers = new Map();
  const calls = [];
  const opened = [];
  const frame = { url: pathToFileURL(file).href + '#my-games' };
  const sent = [];
  const contents = { mainFrame: frame, isDestroyed: () => false, getURL: () => frame.url,
    send: (...args) => sent.push(args) };
  const window = { webContents: contents, isDestroyed: () => false };
  let clock = 1000;
  const service = installModsIpc({
    ipcMain: { handle: (id, fn) => handlers.set(id, fn) }, root, projectRoot,
    getMainWindow: () => window, getCurrentFile: () => file,
    runTool: async (name, args, options) => {
      calls.push([name, args, options?.timeout]);
      if (tool) return tool(args);
      return { ok: true, mods: [], found: [] };
    },
    showOpenDialog: async (owner, options) => {
      calls.push(['dialog', options.properties]);
      return dialogResult ?? { canceled: true, filePaths: [] };
    },
    openPath: async (folder) => { opened.push(folder); return openResult; },
    now: () => clock, validateCatalog, verifyCheatEngine, launchProgram, createWatcher, openInEditor,
    showSaveDialog: async (owner, options) => {
      calls.push(['save', path.win32.basename(options.defaultPath), options.filters[0].extensions]);
      return saveResult ?? { canceled: true };
    },
    documentsPath: () => String.raw`C:\Users\someone\Documents`,
  });
  const event = { sender: contents, senderFrame: frame };
  const call = (channel, ...args) => handlers.get('tweakloom:mods:' + channel)(event, ...args);
  return { projectRoot, root, service, handlers, calls, opened, sent, event, call, advance: (ms) => { clock += ms; } };
}

test('only the catalog page may ask, with bounded arguments', async t => {
  const f = await fixture(t);
  const list = f.handlers.get('tweakloom:mods:list');
  await assert.rejects(list({ ...f.event, sender: {} }, 'example-game'), /denied/i);
  await assert.rejects(list(f.event, '../elsewhere'), /invalid/i);
  await assert.rejects(list(f.event, 'con'), /invalid/i);
  await assert.rejects(list(f.event, 'example-game', 'extra'), /invalid/i);
  await assert.rejects(f.call('detect-path', 'example-game', 'relative\\mod.CT'), /invalid/i);
  await assert.rejects(f.call('detect-path', 'example-game', '\\\\server\\share\\mod.CT'), /invalid/i);
  await assert.rejects(f.call('pick', 'example-game', 'anything'), /invalid/i);
  await assert.rejects(f.call('setup', 'example-game', '..\\outside'), /invalid/i);
  await assert.rejects(f.call('setup', 'example-game', '.hidden'), /invalid/i);
  await assert.rejects(f.call('rename', 'example-game', 'Field Kit', 'x'), /invalid/i);
  await assert.rejects(f.call('rename', 'example-game', 'field-kit', '\u0007'), /invalid/i);
  await assert.rejects(f.call('remove', 'example-game', 'field-kit/..'), /invalid/i);
  await assert.rejects(f.call('add', 'not-a-token', 'Field Kit'), /invalid/i);
  assert.deepEqual(f.calls, []);
  assert.deepEqual(await list(f.event, 'example-game'), { ok: true, mods: [], found: [] });
  assert.deepEqual(f.calls, [['mod_store.py', ['list', '--title', 'example-game'], 20000]]);
  assert.equal(localPath('C:\\Users\\someone\\Downloads\\mod.CT'), true);
  assert.equal(localPath('\\\\?\\C:\\mod.CT'), false);
});

test('list keeps validated fields only and refuses replies it cannot trust', async t => {
  let reply = { ok: true, mods: [MOD], found: [{ entry: 'Other.CT', format: 'cheat-engine-table', name: 'Other' },
    { entry: 'notes.txt', code: 'MOD_UNRECOGNISED' }] };
  const f = await fixture(t, { tool: () => reply });
  assert.deepEqual(await f.call('list', 'example-game'), { ok: true,
    mods: [{ id: 'field-kit', name: 'Field Kit', format: 'cheat-engine-table', origin: 'third-party', status: 'ok',
      fileCount: 1, bytes: 512, controls: [{ id: KEY, name: 'Infinite ammo', kind: 'toggle' }], warnings: ['CT_SCRIPTS'],
      acknowledged: false, hosting: null, derivedFrom: null, copiedHere: false, problems: [] }],
    found: [{ entry: 'Other.CT', format: 'cheat-engine-table', name: 'Other' },
      { entry: 'notes.txt', code: 'MOD_UNRECOGNISED' }] });
  // A mod can never arrive as yours, with a foreign control ID, or with an unknown code.
  for (const bad of [{ ...MOD, origin: 'mine' }, { ...MOD, controls: [{ id: 'own:x:' + 'b'.repeat(24), name: 'x', kind: 'toggle' }] },
    { ...MOD, format: 'zip' }, { ...MOD, warnings: ['C:\\path'] }, { ...MOD, acknowledged: 'yes' },
    { ...MOD, hosting: 'external' }]) {
    reply = { ok: true, mods: [bad], found: [] };
    assert.deepEqual(await f.call('list', 'example-game'), { ok: false, code: 'MODS_UNAVAILABLE' });
  }
  reply = { ok: false, code: 'MOD_PATH_UNSAFE' };
  assert.deepEqual(await f.call('list', 'example-game'), { ok: false, code: 'MOD_PATH_UNSAFE' });
  reply = { ok: false, code: 'C:\\secret\\path' };
  assert.deepEqual(await f.call('list', 'example-game'), { ok: false, code: 'MOD_FAILED' });
});

test('a picked or dropped mod is detected first and added only through its one-time token', async t => {
  const source = 'C:\\Users\\someone\\Downloads\\Field Kit.CT';
  const f = await fixture(t, {
    dialogResult: { canceled: false, filePaths: [source] },
    tool: (args) => (args[0] === 'detect' ? { ok: true, preview: PREVIEW }
      : args[0] === 'add' ? { ok: true, mod: MOD } : { ok: false, code: 'MOD_FAILED' }),
  });
  const picked = await f.call('pick', 'example-game', 'file');
  assert.equal(picked.ok, true);
  assert.match(picked.token, /^[0-9a-f-]{36}$/);
  assert.deepEqual(picked.preview, { format: 'cheat-engine-table', name: 'Field Kit', origin: 'third-party',
    controls: PREVIEW.controls, fileCount: 1, bytes: 512, sha256: SHA, warnings: ['CT_SCRIPTS'], hosting: null,
    shared: false, basedOn: null });
  assert.equal(JSON.stringify(picked).includes('Downloads'), false);
  assert.deepEqual(f.calls.slice(0, 2), [['dialog', ['openFile', 'dontAddToRecent']],
    ['mod_store.py', ['detect', '--title', 'example-game', '--path', source], 60000]]);

  const added = await f.call('add', picked.token, '  My Field Kit  ');
  assert.deepEqual(added.mod.id, 'field-kit');
  assert.equal(added.titleId, 'example-game');
  assert.deepEqual(f.calls.at(-1), ['mod_store.py', ['add', '--title', 'example-game', '--path', source,
    '--name', 'My Field Kit', '--expect', SHA], 120000]);
  // Tokens are single use and expire.
  assert.deepEqual(await f.call('add', picked.token, 'Again'), { ok: false, code: 'MOD_CHANGED' });
  const dropped = await f.call('detect-path', 'example-game', source);
  f.advance(10 * 60 * 1000 + 1);
  assert.deepEqual(await f.call('add', dropped.token, 'Late'), { ok: false, code: 'MOD_CHANGED' });
});

test('a cancelled pick and tool refusals come back as fixed codes', async t => {
  const f = await fixture(t, { tool: () => ({ ok: false, code: 'MOD_DLL_ALONE' }) });
  assert.deepEqual(await f.call('pick', 'example-game', 'folder'), { ok: false, code: 'CANCELLED' });
  assert.deepEqual(f.calls, [['dialog', ['openDirectory', 'dontAddToRecent']]]);
  assert.deepEqual(await f.call('detect-path', 'example-game', 'D:\\mods\\Trainer.dll'),
    { ok: false, code: 'MOD_DLL_ALONE' });
  const broken = await fixture(t, { tool: () => { throw new Error('C:\\python missing'); } });
  assert.deepEqual(await broken.call('list', 'example-game'), { ok: false, code: 'MODS_UNAVAILABLE' });
});

test('setup, rename and remove pass only validated names and IDs', async t => {
  const f = await fixture(t, { tool: (args) => (args[0] === 'remove' ? { ok: true, id: 'field-kit' } : { ok: true, mod: MOD }) });
  assert.equal((await f.call('setup', 'example-game', 'Field Kit.CT')).mod.id, 'field-kit');
  assert.equal((await f.call('rename', 'example-game', 'field-kit', ' Kit ')).ok, true);
  assert.deepEqual(await f.call('remove', 'example-game', 'field-kit'), { ok: true, id: 'field-kit' });
  assert.deepEqual(f.calls.map(([, args]) => args), [
    ['setup', '--title', 'example-game', '--entry', 'Field Kit.CT'],
    ['rename', '--title', 'example-game', '--mod', 'field-kit', '--name=Kit'],
    ['remove', '--title', 'example-game', '--mod', 'field-kit']]);
});

test('operations never interleave', async t => {
  let release, started;
  const gate = new Promise(resolve => { release = resolve; });
  const setupRunning = new Promise(resolve => { started = resolve; });
  const order = [];
  const f = await fixture(t, { validateCatalog: async () => true, tool: async (args) => {
    order.push('start ' + args[0]);
    if (args[0] === 'setup') { started(); await gate; }
    order.push('end ' + args[0]);
    return args[0] === 'setup' ? { ok: true, mod: MOD } : { ok: true, mods: [], found: [] };
  } });
  // The list request arrives while the setup is still running in the tool.
  const first = f.call('setup', 'example-game', 'Field Kit.CT');
  await setupRunning;
  const second = f.call('list', 'example-game');
  for (let turn = 0; turn < 20; turn++) await new Promise(resolve => setImmediate(resolve));
  assert.deepEqual(order, ['start setup']);
  release();
  await Promise.all([first, second]);
  assert.deepEqual(order, ['start setup', 'end setup', 'start list', 'end list']);
});

test('open folder creates Trainers/<title> beneath ordinary folders and opens it', async t => {
  const f = await fixture(t);
  assert.deepEqual(await f.call('open-folder', 'example-game'), { ok: true });
  const folder = path.join(f.projectRoot, 'Trainers', 'example-game');
  assert.deepEqual(f.opened, [folder]);
  assert.equal((await fs.stat(folder)).isDirectory(), true);
  const outside = await fs.mkdtemp(path.join(fixtureTempDirectory(), 'tweakloom-mods-outside-'));
  t.after(() => fs.rm(outside, { recursive: true, force: true }));
  await fs.rm(path.join(f.projectRoot, 'Trainers'), { recursive: true });
  await fs.symlink(outside, path.join(f.projectRoot, 'Trainers'), 'junction');
  assert.deepEqual(await f.call('open-folder', 'other-game'), { ok: false, code: 'MOD_PATH_UNSAFE' });
  assert.deepEqual(await fs.readdir(outside), []);
});

test('preload resolves a dropped file in the isolated world and exposes fixed mods calls', async () => {
  const source = await fs.readFile(path.join(__dirname, '../desktop/preload.cjs'), 'utf8');
  const bridges = new Map();
  const requests = [];
  const dropped = { name: 'Field Kit.CT' };
  const DROPPED_PATH = String.raw`C:\Users\someone\Downloads\Field Kit.CT`;
  const electron = {
    contextBridge: { exposeInMainWorld: (name, value) => bridges.set(name, value) },
    ipcRenderer: { invoke: (...args) => { requests.push(args); return Promise.resolve({ ok: true }); }, on() {}, removeListener() {} },
    webUtils: { getPathForFile: (file) => {
      if (file !== dropped) throw new TypeError('not a file');
      return DROPPED_PATH;
    } },
  };
  require('node:vm').runInNewContext(source, { process: { isMainFrame: true }, require: () => electron });
  const mods = bridges.get('tweakloomMods');
  assert.deepEqual(Object.keys(mods).sort(), ['acknowledge', 'add', 'chooseCheatEngine', 'copy', 'detectDropped',
    'exportMod', 'launch', 'list', 'onChanged', 'openFolder', 'openModFile',
    'overlaps', 'pick', 'remove', 'rename', 'review', 'setup', 'unwatch', 'watch']);
  await mods.list('example-game');
  await mods.pick('example-game', 'folder');
  await mods.add('00000000-0000-4000-8000-000000000001', 'Field Kit');
  await mods.setup('example-game', 'Other.CT');
  await mods.rename('example-game', 'field-kit', 'Kit');
  await mods.remove('example-game', 'field-kit');
  await mods.openFolder('example-game');
  await mods.openModFile('example-game', 'field-kit');
  assert.deepEqual(await mods.detectDropped('example-game', dropped), { ok: true });
  assert.deepEqual(requests, [
    ['tweakloom:mods:list', 'example-game'], ['tweakloom:mods:pick', 'example-game', 'folder'],
    ['tweakloom:mods:add', '00000000-0000-4000-8000-000000000001', 'Field Kit'],
    ['tweakloom:mods:setup', 'example-game', 'Other.CT'], ['tweakloom:mods:rename', 'example-game', 'field-kit', 'Kit'],
    ['tweakloom:mods:remove', 'example-game', 'field-kit'], ['tweakloom:mods:open-folder', 'example-game'],
    ['tweakloom:mods:open-mod-file', 'example-game', 'field-kit'],
    ['tweakloom:mods:detect-path', 'example-game', DROPPED_PATH]]);
  // Something that is not a dropped file never reaches main; arguments are fixed.
  // The reply object comes from the preload's own realm, so compare its contents.
  assert.equal(JSON.stringify(await mods.detectDropped('example-game', { name: 'fake' })),
    '{"ok":false,"code":"MOD_PATH_INVALID"}');
  assert.throws(() => mods.detectDropped('example-game', DROPPED_PATH), /one dropped file/);
  assert.throws(() => mods.list('example-game', 'extra'), /title ID/);
  assert.throws(() => mods.add('token'), /token and a name/);
  assert.throws(() => mods.remove('example-game', 7), /trainer ID/);
  assert.throws(() => mods.openModFile('example-game'), /trainer ID/);
  assert.equal(requests.length, 9);
});

test('the run warning reviews the exact bytes and accepts only those', async t => {
  const REVIEW = { id: 'speed-kit', name: 'Speed kit', format: 'trainerlib', sha256: SHA, changed: true, acknowledged: false,
    warnings: ['DLL_UNREVIEWED'], hosting: 'external' };
  const ACKED = { ...MOD, id: 'speed-kit', name: 'Speed kit', format: 'trainerlib', acknowledged: true, hosting: 'external',
    controls: [], warnings: ['DLL_UNREVIEWED'] };
  let reply = { ok: true, review: REVIEW };
  const f = await fixture(t, { tool: (args) => (args[0] === 'review' ? reply : { ok: true, mod: ACKED }) });
  await assert.rejects(f.call('review', 'example-game', 'Speed Kit'), /invalid/i);
  await assert.rejects(f.call('acknowledge', 'example-game', 'speed-kit', 'short'), /invalid/i);
  await assert.rejects(f.call('acknowledge', 'example-game', 'speed-kit', SHA, 'extra'), /invalid/i);
  assert.deepEqual(await f.call('review', 'example-game', 'speed-kit'), { ok: true, review: REVIEW });
  reply = { ok: true, review: { ...REVIEW, id: 'other-mod' } };
  assert.deepEqual(await f.call('review', 'example-game', 'speed-kit'), { ok: false, code: 'MODS_UNAVAILABLE' });
  reply = { ok: true, review: { ...REVIEW, hosting: 'kernel' } };
  assert.deepEqual(await f.call('review', 'example-game', 'speed-kit'), { ok: false, code: 'MODS_UNAVAILABLE' });
  const accepted = await f.call('acknowledge', 'example-game', 'speed-kit', SHA);
  assert.equal(accepted.ok, true);
  assert.equal(accepted.mod.acknowledged, true);
  assert.deepEqual(f.calls.map(([, args]) => args).filter(args => args[0] === 'acknowledge'),
    [['acknowledge', '--title', 'example-game', '--mod', 'speed-kit', '--expect', SHA]]);
});

test('overlap notes keep only validated pairs and fixed reasons', async t => {
  const side = (mod, n, name) => ({ modId: mod, controlId: 'mod:example-game_' + mod + ':' + String(n).padStart(24, '0'), name });
  let reply = { ok: true, schemaVersion: 1, titleId: 'example-game', build: null,
    overlaps: [{ kind: 'same', certainty: 'likely', a: side('speed-kit', 1, 'Run speed'), b: side('field-kit', 2, 'Money') }],
    unchecked: [{ modId: 'extra-trainer', reason: 'opaque' }] };
  const f = await fixture(t, { tool: () => reply });
  assert.deepEqual(await f.call('overlaps', 'example-game'), { ok: true, overlaps: reply.overlaps, unchecked: reply.unchecked });
  assert.deepEqual(f.calls.at(-1)[1], ['--title', 'example-game']);
  for (const bad of [{ ...reply, titleId: 'other-game' }, { ...reply, schemaVersion: 2 },
    { ...reply, overlaps: [{ ...reply.overlaps[0], certainty: 'surely' }] },
    { ...reply, overlaps: [{ ...reply.overlaps[0], a: { ...reply.overlaps[0].a, controlId: 'C:\\path' } }] },
    { ...reply, unchecked: [{ modId: 'extra-trainer', reason: 'because' }] }]) {
    reply = bad;
    assert.deepEqual(await f.call('overlaps', 'example-game'), { ok: false, code: 'MODS_UNAVAILABLE' });
  }
  await assert.rejects(f.call('overlaps', '../x'), /invalid/i);
});

test('Cheat Engine is chosen in a native dialog, checked, and kept main-side only', async t => {
  const chosen = String.raw`C:\Tools\Cheat Engine 7.5\cheatengine-x86_64.exe`;
  const dialog = { canceled: false, filePaths: [chosen] };
  const verified = [];
  const f = await fixture(t, { verifyCheatEngine: async file => { verified.push(file); return { ok: true, path: file }; } });
  // The fixture's dialog answers come from dialogResult; one fixture per answer.
  const pick = async answer => {
    const g = await fixture(t, { dialogResult: answer, verifyCheatEngine: async file => { verified.push(file);
      return file.endsWith('broken.exe') ? { ok: false, code: 'CE_MISSING' } : { ok: true, path: file }; } });
    return { g, reply: await g.call('choose-cheat-engine') };
  };
  await assert.rejects(f.call('choose-cheat-engine', 'C:\\x.exe'), /invalid/i);
  assert.deepEqual((await pick({ canceled: true, filePaths: [] })).reply, { ok: false, code: 'CANCELLED' });
  assert.deepEqual((await pick({ canceled: false, filePaths: [String.raw`C:\Tools\notepad.exe`] })).reply,
    { ok: false, code: 'CE_MISSING' });
  assert.deepEqual((await pick({ canceled: false, filePaths: [String.raw`C:\Tools\cheatengine-x86_64-broken.exe`] })).reply,
    { ok: false, code: 'CE_MISSING' });
  const { g, reply } = await pick(dialog);
  assert.deepEqual(reply, { ok: true });
  assert.equal(JSON.stringify(reply).includes('Tools'), false);
  assert.equal(await g.service.cheatEnginePath(), chosen);
  assert.deepEqual(JSON.parse(await fs.readFile(path.join(g.root, 'cheat-engine.json'), 'utf8')), { path: chosen });
  // A hand-edited file naming another program is ignored.
  await fs.writeFile(path.join(g.root, 'cheat-engine.json'), JSON.stringify({ path: String.raw`C:\Windows\notepad.exe` }));
  assert.equal(await g.service.cheatEnginePath(), undefined);
  assert.ok(verified.includes(chosen));
});

test('a launch-only program starts only through the main-side launcher, with fixed codes', async t => {
  const calls = [];
  let outcome = { ok: true, method: 'shell', sha256: 'a'.repeat(64), launched_utc: '2026-12-01T00:00:00Z' };
  const f = await fixture(t, { launchProgram: async (title, id) => {
    calls.push([title, id]);
    if (outcome instanceof Error) throw outcome;
    return outcome;
  } });
  await assert.rejects(f.call('launch', 'example-game', 'C:\\x.exe'), /invalid/i);
  await assert.rejects(f.call('launch', 'example-game'), /invalid/i);
  assert.deepEqual(await f.call('launch', 'example-game', 'helper'), { ok: true, method: 'shell' });
  outcome = Object.assign(new Error('changed'), { code: 'LAUNCH_CHANGED' });
  assert.deepEqual(await f.call('launch', 'example-game', 'helper'), { ok: false, code: 'LAUNCH_CHANGED' });
  outcome = Object.assign(new Error('C:\\secret'), { code: 'ENOENT' });
  assert.deepEqual(await f.call('launch', 'example-game', 'helper'), { ok: false, code: 'LAUNCH_FAILED' });
  outcome = { ok: true, method: 'elevated' };
  assert.deepEqual(await f.call('launch', 'example-game', 'helper'), { ok: false, code: 'LAUNCH_FAILED' });
  assert.deepEqual(calls.length, 4);
  const none = await fixture(t);
  assert.deepEqual(await none.call('launch', 'example-game', 'helper'), { ok: false, code: 'MODS_UNAVAILABLE' });
});

test('export writes one shared file where the person chooses; copies and folders stay validated', async t => {
  const out = String.raw`C:\Users\someone\Documents\Field Kit.tweakloom-mod`;
  const COPY = { ...MOD, id: 'field-kit-my-copy', name: 'Field Kit (my copy)', derived_from: { modId: 'field-kit', name: 'Field Kit' } };
  const f = await fixture(t, { saveResult: { canceled: false, filePath: out },
    tool: (args) => (args[0] === 'export' ? { ok: true, id: 'field-kit', name: 'Field Kit' }
      : args[0] === 'copy' ? { ok: true, mod: COPY } : { ok: false, code: 'MOD_FAILED' }) });
  assert.deepEqual(await f.call('export', 'example-game', 'field-kit'), { ok: true, name: 'Field Kit' });
  assert.deepEqual(f.calls.slice(-2), [['save', 'field-kit.tweakloom-mod', ['tweakloom-mod']],
    ['mod_store.py', ['export', '--title', 'example-game', '--mod', 'field-kit', '--path', out], 120000]]);
  const copied = await f.call('copy', 'example-game', 'field-kit');
  assert.deepEqual(copied.mod.derivedFrom, { modId: 'field-kit', name: 'Field Kit' });
  assert.equal(copied.mod.origin, 'third-party');
  await assert.rejects(f.call('export', 'example-game', '../x'), /invalid/i);
  await assert.rejects(f.call('copy', 'example-game'), /invalid/i);

  const cancelled = await fixture(t);
  assert.deepEqual(await cancelled.call('export', 'example-game', 'field-kit'), { ok: false, code: 'CANCELLED' });
  const elsewhere = await fixture(t, { saveResult: { canceled: false, filePath: String.raw`C:\Users\someone\kit.zip` } });
  assert.deepEqual(await elsewhere.call('export', 'example-game', 'field-kit'), { ok: false, code: 'MOD_PATH_INVALID' });
  const forged = await fixture(t, { tool: () => ({ ok: true, mod: { ...COPY, derived_from: { modId: '../x', name: 'x' } } }) });
  assert.deepEqual(await forged.call('copy', 'example-game', 'field-kit'), { ok: false, code: 'MODS_UNAVAILABLE' });

  // Show files opens that mod's own folder, only when it is an ordinary folder.
  const games = path.join(f.projectRoot, 'Trainers', 'example-game');
  await fs.mkdir(path.join(games, 'field-kit'), { recursive: true });
  assert.deepEqual(await f.call('open-folder', 'example-game', 'field-kit'), { ok: true });
  assert.deepEqual(f.opened.at(-1), path.join(games, 'field-kit'));
  assert.deepEqual(await f.call('open-folder', 'example-game', 'missing'), { ok: false, code: 'MODS_UNAVAILABLE' });
  await assert.rejects(f.call('open-folder', 'example-game', '..'), /invalid/i);
});

test('code-first Lua problems keep their line numbers; anything else is refused', async t => {
  const problems = [{ line: 3, code: 'syntax', message: "'=' expected near 'speed'" }, { line: null, code: 'problem', message: '' }];
  let reply = { ok: false, code: 'MOD_LUA_PROBLEMS', problems };
  const f = await fixture(t, { tool: () => reply });
  assert.deepEqual(await f.call('detect-path', 'example-game', 'C:\\mods\\speed.lua'),
    { ok: false, code: 'MOD_LUA_PROBLEMS', problems });
  reply = { ok: false, code: 'MOD_LUA_PROBLEMS', problems: [{ line: 'C:\\x', code: 'syntax', message: 'x' }] };
  assert.deepEqual(await f.call('detect-path', 'example-game', 'C:\\mods\\speed.lua'), { ok: false, code: 'MOD_LUA_PROBLEMS' });
  reply = { ok: true, mods: [{ ...MOD, status: 'problems', problems }], found: [] };
  assert.deepEqual((await f.call('list', 'example-game')).mods[0].problems, problems);
  reply = { ok: true, mods: [{ ...MOD, status: 'problems', problems: [{ line: 1, code: 'C:\\path', message: '' }] }], found: [] };
  assert.deepEqual(await f.call('list', 'example-game'), { ok: false, code: 'MODS_UNAVAILABLE' });
});

test('main watches only the open game’s Lua mod folders and tells the page which mod changed', async t => {
  const watched = [];
  let hooks;
  const createWatcher = (options) => {
    hooks = options;
    return { watchMod: (entry) => watched.push(entry), unwatch: (entry) => watched.push(['unwatch', entry]),
      close: () => watched.push('close') };
  };
  const lua = { ...MOD, id: 'speed-kit', name: 'Speed kit', format: 'tweakloom-lua' };
  const f = await fixture(t, { createWatcher, tool: () => ({ ok: true, mods: [lua, MOD], found: [] }) });
  assert.deepEqual(await f.call('watch', 'example-game'), { ok: true, watched: 1 });
  assert.deepEqual(watched, [['unwatch', {}], { titleId: 'example-game', modId: 'speed-kit',
    directory: path.join(f.projectRoot, 'Trainers', 'example-game', 'speed-kit') }]);
  hooks.onChange({ titleId: 'example-game', modId: 'speed-kit' });
  hooks.onChange({ titleId: '../x', modId: 'speed-kit' });
  assert.deepEqual(f.sent, [['tweakloom:mods:changed', { titleId: 'example-game', modId: 'speed-kit' }]]);
  assert.deepEqual(await f.call('unwatch'), { ok: true });
  await assert.rejects(f.call('watch', 'example-game', 'extra'), /invalid/i);
  f.service.close();
  assert.equal(watched.at(-1), 'close');
});

test('your copy’s mod.json opens in a text editor, ordinary files only; copies are watched', async t => {
  const edited = [];
  const watched = [];
  const createWatcher = () => ({ watchMod: (entry) => watched.push(entry.modId), unwatch: () => {}, close: () => {} });
  const copy = { ...MOD, id: 'field-kit-my-copy', copied_here: true };
  const f = await fixture(t, { createWatcher, openInEditor: async (file) => { edited.push(file); return { ok: true }; },
    tool: () => ({ ok: true, mods: [MOD, copy], found: [] }) });
  const folder = path.join(f.projectRoot, 'Trainers', 'example-game', 'field-kit-my-copy');
  await fs.mkdir(folder, { recursive: true });
  assert.deepEqual(await f.call('open-mod-file', 'example-game', 'field-kit-my-copy'), { ok: false, code: 'MOD_UNKNOWN' });
  await fs.writeFile(path.join(folder, 'mod.json'), '{}');
  assert.deepEqual(await f.call('open-mod-file', 'example-game', 'field-kit-my-copy'), { ok: true });
  assert.deepEqual(edited, [path.join(folder, 'mod.json')]);
  await fs.rm(path.join(folder, 'mod.json'));
  await fs.mkdir(path.join(folder, 'mod.json'));
  assert.deepEqual(await f.call('open-mod-file', 'example-game', 'field-kit-my-copy'), { ok: false, code: 'MOD_PATH_UNSAFE' });
  await assert.rejects(f.call('open-mod-file', 'example-game', '..'), /invalid/i);
  assert.equal(edited.length, 1);
  // A copy you made is titled in its mod.json, so it is watched like a Lua mod.
  assert.deepEqual(await f.call('watch', 'example-game'), { ok: true, watched: 1 });
  assert.deepEqual(watched, ['field-kit-my-copy']);
});
