'use strict';

// Cheat Engine bridge (multi-mod C1). The desktop talks to Cheat Engine only
// through the local pipe relay (tweakloom-own-host --pipe-relay). Here both
// are in-memory fakes (ce-fakes.cjs); one optional case drives the real relay
// binary with a scripted client (set TWEAKLOOM_OWN_HOST_TEST_EXE). No Cheat
// Engine, no game.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const net = require('node:net');
const path = require('node:path');
const { fixtureTempDirectory } = require('./fixture-temp.cjs');
const { createCeFakes, frameReader } = require('./ce-fakes.cjs');
const { bootstrapTable, createCeChannel, detectCheatEngine, encode, bridgeSource, installHints } = require('../desktop/ce-bridge.cjs');
const { createCeSession } = require('../desktop/ce-session.cjs');

const GOD = 'mod:fiction_field-kit:000000000000000000000001';
const GOLD = 'mod:fiction_field-kit:000000000000000000000002';
const RELAY = 'C:\\Fictional\\tweakloom-own-host.exe';
const plan = (controls) => ({ pid: 4321, controls: controls ?? [
  { id: GOD, key: '3', name: 'God mode', type: 'toggle' }, { id: GOLD, key: '1', name: 'Gold', type: 'number' }] });

async function directory(t) {
  const root = await fs.mkdtemp(path.join(fixtureTempDirectory(), 'tweakloom-ce-'));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  await fs.writeFile(path.join(root, 'table.CT'), '<CheatTable/>');
  return root;
}

const session = async (t, fakes, options = {}) => {
  const dir = await directory(t);
  return { dir, ce: createCeSession({ exePath: 'C:\\Fictional\\cheatengine-x86_64.exe', spawn: fakes.ceSpawn,
    relayPath: RELAY, relaySpawn: fakes.relaySpawn, directory: dir, tablePath: path.join(dir, 'table.CT'), plan: plan(),
    pollMs: 0, readyTimeoutMs: 3000, ...options }) };
};

test('the bootstrap table holds only the bridge and its one-time constants, escaped', async () => {
  const source = await bridgeSource();
  const pipe = 'tweakloom-ce-0f0e0d0c-0b0a-4908-8706-050403020100', nonce = 'a'.repeat(64);
  const table = bootstrapTable({ pipe, nonce, pid: 4321, source: 'if a < b and c > d then x = "&" end' });
  assert.match(table, /<CheatEntries\/>/);
  assert.match(table, /TWEAKLOOM_PIPE = "tweakloom-ce-0f0e0d0c/);
  assert.match(table, /a &lt; b and c &gt; d then x = "&amp;"/);
  assert.ok(source.includes('connectToPipe') && !source.includes('io.open') && !source.includes('os.execute'),
    'the bridge opens no files and runs no commands');
  for (const bad of [{ pipe: 'other' }, { nonce: 'x' }, { pid: 0 }, { source: '' }])
    assert.throws(() => bootstrapTable({ pipe, nonce, pid: 4321, source, ...bad }));
});

test('a table mod runs through the relay and the fake Cheat Engine: switch, set, freeze, then undo and close', async t => {
  const fakes = createCeFakes();
  const { ce: running, dir } = await session(t, fakes);
  const ready = await running.start();
  assert.deepEqual([ready.phase, ready.ready], ['ready', true]);
  const [relay] = fakes.relays.values();
  assert.equal(relay.file, RELAY, 'the verified relay, never a pipe Node opens itself');
  assert.deepEqual([relay.args[0], relay.options.windowsHide], ['--pipe-relay', true]);
  assert.equal(fakes.children[0].args[0], path.join(dir, 'bridge.CT'));
  assert.match(fakes.children[0].bootstrap, new RegExp(`TWEAKLOOM_PIPE = "${relay.args[1]}"`));
  assert.match(fakes.children[0].bootstrap, /TWEAKLOOM_PID = 4321/);
  assert.deepEqual(fakes.ops().slice(0, 3), ['attach', 'load', 'list']);
  assert.equal(fakes.seen[1].path, path.join(dir, 'table.CT'));
  const gold = ready.controls.find(c => c.id === GOLD);
  assert.deepEqual([gold.value, gold.provenance], [7, 'engine-reported']);
  assert.equal((await running.setValue(GOD, 1)).controls.find(c => c.id === GOD).value, 1);
  assert.equal(fakes.entries.get('3').active, true);
  await running.setValue(GOLD, 500, { hold: true });
  assert.deepEqual([fakes.entries.get('1').value, fakes.entries.get('1').active], ['500', true]);
  assert.equal(running.snapshot().controls.find(c => c.id === GOLD).held, true);
  await assert.rejects(running.setValue(GOD, 1, { hold: true }), { code: 'INVALID_VALUE' }, 'a script entry has no freeze');
  await assert.rejects(running.setValue(GOD, 2), { code: 'INVALID_VALUE' });
  await assert.rejects(running.setValue('mod:x:000000000000000000000009', 1), { code: 'INVALID_CONTROL' });
  const closed = await running.stop();
  assert.deepEqual([closed.phase, closed.cleanup.required, closed.cleanup.restoration], ['closed', false, 'confirmed']);
  assert.deepEqual(fakes.ops().slice(-2), ['restore', 'bye']);
  assert.equal(fakes.seen.at(-1).close, true, 'the Cheat Engine Tweakloom started is closed');
  assert.deepEqual([fakes.entries.get('3').active, fakes.entries.get('1').value], [false, '7']);
  assert.equal(relay.exited, true, 'the relay ends with the session');
});

test('the owner not running the script leaves nothing to clean up, and the relay ends', async t => {
  const fakes = createCeFakes({ connect: false });
  const { ce } = await session(t, fakes, { readyTimeoutMs: 200 });
  await assert.rejects(ce.start(), { code: 'START_FAILED' });
  assert.deepEqual([ce.snapshot().phase, ce.snapshot().cleanup.required], ['failed', false]);
  await new Promise(resolve => setImmediate(resolve));
  assert.equal([...fakes.relays.values()][0].exited, true);
});

test('a wrong one-time code is refused', async t => {
  const { ce } = await session(t, createCeFakes({ nonce: 'b'.repeat(64) }), { readyTimeoutMs: 1000 });
  await assert.rejects(ce.start(), { code: 'START_FAILED' });
});

test('Cheat Engine closing on its own fences the session', async t => {
  const fakes = createCeFakes();
  const { ce } = await session(t, fakes);
  await ce.start();
  fakes.vanish(fakes.children[0]);
  await new Promise(resolve => setTimeout(resolve, 50));
  assert.deepEqual([ce.snapshot().phase, ce.snapshot().error.code], ['cleanup-required', 'CONNECTION_LOST']);
});

test('an uncertain undo keeps the bridge for a retry; left values are named', async t => {
  const fakes = createCeFakes({ restoreOutcome: ['uncertain', 'left'] });
  const { ce } = await session(t, fakes);
  await ce.start();
  await ce.setValue(GOLD, 9);
  const first = await ce.stop();
  assert.deepEqual([first.phase, first.cleanup.required], ['cleanup-required', true]);
  assert.equal(fakes.ops().includes('bye'), false, 'the bridge stays connected');
  const second = await ce.stop();
  assert.deepEqual([second.phase, second.notice], ['closed', { left: [GOLD] }]);
});

test('an entry missing from the loaded table is unavailable, the rest run', async t => {
  const fakes = createCeFakes();
  const dir = await directory(t);
  const ce = createCeSession({ exePath: 'C:\\Fictional\\cheatengine-x86_64.exe', spawn: fakes.ceSpawn, relayPath: RELAY,
    relaySpawn: fakes.relaySpawn, directory: dir, tablePath: path.join(dir, 'table.CT'), pollMs: 0, readyTimeoutMs: 3000,
    plan: plan([{ id: GOD, key: '3', name: 'God mode', type: 'toggle' }, { id: GOLD, key: '99', name: 'Gold', type: 'number' }]) });
  const ready = await ce.start();
  assert.deepEqual(ready.unavailable, [GOLD]);
  await assert.rejects(ce.setValue(GOLD, 1), { code: 'UNAVAILABLE' });
  await ce.stop();
});

test('the channel needs a verified relay, ends on oversized frames and on a relay that never holds the pipe', async () => {
  assert.throws(() => createCeChannel({}), TypeError);
  assert.throws(() => createCeChannel({ relayPath: 'relative.exe' }), TypeError);
  const fakes = createCeFakes();
  const channel = createCeChannel({ timeoutMs: 1000, relayPath: RELAY, spawn: fakes.relaySpawn });
  assert.match(channel.address, /^\\\\\.\\pipe\\tweakloom-ce-[0-9a-f-]{36}$/);
  await channel.listen();
  const relay = fakes.relays.get(channel.pipe);
  relay.stdout.write(encode({ op: 'hello', nonce: channel.nonce }));
  assert.ok(await channel.connected(1000));
  const oversized = Buffer.alloc(4); oversized.writeUInt32LE(70000, 0);
  relay.stdout.write(oversized);
  await new Promise(resolve => setTimeout(resolve, 20));
  assert.equal(channel.open, false, 'an oversized frame ends the channel');
  // A relay that never says ready (another instance holds the name) fails the listen.
  const silent = createCeChannel({ timeoutMs: 100, relayPath: RELAY, spawn: (...args) => {
    const relayChild = fakes.relaySpawn(...args); relayChild.stderr.write = () => true; return relayChild; } });
  await assert.rejects(silent.listen(), { code: 'CE_PIPE_FAILED' });
});

const realRelay = process.env.TWEAKLOOM_OWN_HOST_TEST_EXE;
test('the real relay carries the bridge frames over a local pipe only', {
  skip: !realRelay && 'set TWEAKLOOM_OWN_HOST_TEST_EXE to the built tweakloom-own-host',
}, async () => {
  const channel = createCeChannel({ timeoutMs: 5000, relayPath: path.resolve(realRelay) });
  await channel.listen();
  // The scripted bridge: a local pipe client presenting the one-time code.
  const client = net.connect(channel.address);
  client.on('error', () => {});
  await new Promise(resolve => client.on('connect', resolve));
  client.on('data', frameReader(message => client.write(encode({ id: message.id, ok: true, echo: message.op }))));
  client.write(encode({ op: 'hello', nonce: channel.nonce, ce: 7.5 }));
  assert.equal((await channel.connected(5000)).ce, 7.5);
  assert.deepEqual(await channel.request('list'), { id: 1, ok: true, echo: 'list' });
  const second = net.connect(channel.address);
  assert.ok(await new Promise(resolve => { second.on('error', () => resolve(true)); second.on('connect', () => resolve(false)); }),
    'one client only');
  client.destroy();
  await new Promise(resolve => setTimeout(resolve, 200));
  assert.equal(channel.open, false, 'the bridge leaving ends the channel');
});

test('Cheat Engine is found only as the owner chose or installed it: an ordinary main program', async t => {
  const dir = await directory(t);
  const exe = path.join(dir, 'cheatengine-x86_64.exe');
  await fs.writeFile(exe, Buffer.concat([Buffer.from('MZ'), Buffer.alloc(100)]));
  const other = path.join(dir, 'tool.exe');
  await fs.writeFile(other, Buffer.concat([Buffer.from('MZ'), Buffer.alloc(100)]));
  const found = await detectCheatEngine({ chosen: other, candidates: async () => ['relative\\cheatengine-x86_64.exe', exe] });
  assert.deepEqual([found.ok, found.path, found.architecture], [true, exe, 'x64']);
  assert.match(found.sha256, /^[0-9a-f]{64}$/);
  assert.deepEqual(await detectCheatEngine({ candidates: async () => { throw new Error('no registry'); } }),
    { ok: false, code: 'CE_MISSING' });
  await fs.writeFile(exe, 'not a program at all, and long enough to pass the size check of sixty-four bytes......');
  assert.equal((await detectCheatEngine({ chosen: exe })).ok, false);
});

test('install hints read the .CT association and uninstall entries, read only', async () => {
  const replies = new Map([
    ['HKCR\\.CT /ve', '\r\nHKEY_CLASSES_ROOT\\.CT\r\n    (Default)    REG_SZ    CheatEngine\r\n'],
    ['HKCR\\CheatEngine\\shell\\open\\command /ve',
      '\r\n    (Default)    REG_SZ    "C:\\Program Files\\Cheat Engine 7.5\\cheatengine-x86_64.exe" "%1"\r\n'],
    ['HKLM\\SOFTWARE\\Microsoft\\Windows\\CurrentVersion\\Uninstall /f Cheat Engine /k',
      '\r\nHKEY_LOCAL_MACHINE\\SOFTWARE\\Microsoft\\Windows\\CurrentVersion\\Uninstall\\Cheat Engine 7.5_is1\r\n'],
    ['HKEY_LOCAL_MACHINE\\SOFTWARE\\Microsoft\\Windows\\CurrentVersion\\Uninstall\\Cheat Engine 7.5_is1 /v InstallLocation',
      '\r\n    InstallLocation    REG_SZ    D:\\Tools\\CE\\\r\n'],
  ]);
  const calls = [];
  const execFile = (file, args, options, done) => {
    calls.push([file, args, options.windowsHide]);
    done(null, replies.get(args.slice(1).join(' ')) ?? '');
  };
  assert.deepEqual(await installHints({ execFile }), ['C:\\Program Files\\Cheat Engine 7.5\\cheatengine-x86_64.exe',
    path.join('D:\\Tools\\CE\\', 'cheatengine-x86_64.exe'), path.join('D:\\Tools\\CE\\', 'cheatengine-i386.exe')]);
  assert.ok(calls.every(([file, args, hidden]) => file === 'reg.exe' && args[0] === 'query' && hidden === true),
    'only hidden, read-only queries');
  assert.deepEqual(await installHints({ execFile: (file, args, options, done) => done(new Error('absent')) }), []);
});
