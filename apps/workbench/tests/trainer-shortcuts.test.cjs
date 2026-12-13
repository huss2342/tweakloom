'use strict';
// Authored PE bytes and in-memory child streams only. No native helper executes.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const { fixtureTempDirectory } = require('./fixture-temp.cjs');
const path = require('node:path');
const { createHash } = require('node:crypto');
const { EventEmitter } = require('node:events');
const { PassThrough } = require('node:stream');
const { createTrainerShortcuts } = require('../desktop/trainer-shortcuts.cjs');

const tick = () => new Promise(resolve => setImmediate(resolve));
const hash = bytes => createHash('sha256').update(bytes).digest('hex');
const control = (name = 'health', hotkeys = [[97]], type = 'toggle') => ({ id: `ref:20:${name}`, type, hotkeys });
const plan = (controls = [control()]) => ({ ok: true, schemaVersion: 1, titleId: 'fiction', variantId: '20', controls });
const target = () => ({ processId: 1234, creationTime: '134123456789012345' });
function snapshot(controls = [control()], revision = 2) {
  return { phase: 'ready', ready: true, titleId: 'fiction', variantId: '20', revision,
    controls: controls.map(c => ({ id: c.id, type: c.type, value: null, status: 'unknown', provenance: 'none' })) };
}
class FakeChild extends EventEmitter {
  constructor(options = {}) {
    super(); this.pid = 9000; this.stdin = new PassThrough(); this.stdout = new PassThrough(); this.stderr = new PassThrough();
    this.ends = 0; this.kills = 0; this.autoExit = options.autoExit !== false; this.killExit = options.killExit !== false;
    this.stdin.once('finish', () => { this.ends++; if (this.autoExit) this.exit(); });
  }
  exit(code = 0, signal = null) { if (this.exited) return; this.exited = true; this.emit('exit', code, signal); this.emit('close', code, signal); }
  kill() { this.kills++; if (this.killExit) queueMicrotask(() => this.exit(1)); return true; }
  ready(pid = 1234) { this.stdout.write(JSON.stringify({ status: 'ready', pid }) + '\n'); }
  trigger(id = 'ref:20:health') { this.stdout.write(JSON.stringify({ controlId: id, kind: 'shortcut' }) + '\n'); }
}
async function fixture(t, options = {}) {
  const parent = fixtureTempDirectory();
  const root = await fs.mkdtemp(path.join(parent, 'tweakloom-shortcuts-'));
  assert.equal(path.dirname(root), parent);
  const directory = path.join(root, 'app/native/input'); await fs.mkdir(directory, { recursive: true });
  const binary = Buffer.alloc(512); binary.write('MZ'); binary.writeUInt32LE(128, 60);
  binary.writeUInt32LE(0x4550, 128); binary.writeUInt16LE(0x8664, 132); binary.writeUInt16LE(2, 150); binary.writeUInt16LE(0x20b, 152);
  const receipt = { schema: 1, architecture: 'x64', filename: 'trainer-input-x64.exe', sha256: hash(binary),
    source_owned: true, protocol: 'tweakloom-foreground-shortcuts-v1', output_cap_bytes: 2097152,
    foreground_only: true, process_birth_pinned: true, injected_events_accepted: false };
  await fs.writeFile(path.join(directory, receipt.filename), binary);
  await fs.writeFile(path.join(directory, 'receipt.json'), JSON.stringify(receipt));
  const children = [], calls = [], triggers = [], targetExits = [];
  let state = { ...snapshot(), phase: 'starting', ready: false, revision: 1 };
  const spawn = (exe, args, settings) => {
    const child = options.makeChild ? options.makeChild() : new FakeChild(options);
    children.push(child); calls.push({ exe, args, settings }); return child;
  };
  const manager = createTrainerShortcuts({ root, getState: () => state,
    onTrigger: payload => { triggers.push(payload); return options.onTrigger?.(payload); },
    onTargetExit: payload => { targetExits.push(payload); return options.onTargetExit?.(payload); }, spawn });
  t.after(async () => { for (const child of children) if (!child.exited) child.exit(); await manager.close(); await fs.rm(root, { recursive: true, force: true }); });
  return { root, directory, binary, receipt, children, calls, triggers, targetExits, manager,
    get state() { return state; }, set state(next) { state = next; },
    async context(p = plan(), selected = target()) { await manager.setContext({ plan: p, target: selected }); },
    async ready(prefs = {}, controls = [control()], revision = 2) { state = snapshot(controls, revision); await manager.sync(state, prefs); return children.at(-1); },
  };
}

test('fixed helper starts only for matching ready context and ready target PID', async t => {
  const f = await fixture(t); await f.context();
  await f.manager.sync(f.state, {}); assert.equal(f.calls.length, 0);
  const child = await f.ready(); assert.equal(f.calls.length, 1);
  assert.equal(f.calls[0].exe, path.join(f.root, 'app/native/input/trainer-input-x64.exe'));
  assert.deepEqual(f.calls[0].args, ['--target', '1234', '--created', target().creationTime, '--bind', 'ref:20:health', '0', '97']);
  assert.equal(f.manager.status().available, false);
  child.ready(); assert.deepEqual(f.manager.status(), { available: true });
  child.trigger(); await tick(); assert.deepEqual(f.triggers, [{ controlId: 'ref:20:health', value: 1 }]);
});

const bindings = call => { const result = []; for (let i = 4; i < call.args.length; i += 4)
  result.push({ id: call.args[i + 1], mask: Number(call.args[i + 2]), vk: Number(call.args[i + 3]) }); return result; };

test('all safe source aliases retained, duplicate same-ID chord deduped, preferences remain untouched', async t => {
  const controls = [control('health', [[97], [17, 98], [97]])], p = plan(controls), prefs = { shortcuts: {} };
  const before = JSON.stringify({ p, prefs }); const f = await fixture(t); await f.context(p); await f.ready(prefs, controls);
  assert.deepEqual(bindings(f.calls[0]), [{ id: controls[0].id, mask: 0, vk: 97 }, { id: controls[0].id, mask: 1, vk: 98 }]);
  assert.equal(JSON.stringify({ p, prefs }), before);
});

test('saved shortcut overrides all defaults; null defaults; empty unbinds', async t => {
  const controls = [control('health', [[97], [98]]), control('stamina', [[99]]), control('craft', [[100]])];
  const f = await fixture(t); await f.context(plan(controls));
  await f.ready({ shortcuts: { [controls[0].id]: 'ctrl+Shift+NumPad3', [controls[1].id]: null, [controls[2].id]: '' } }, controls);
  assert.deepEqual(bindings(f.calls[0]), [{ id: controls[0].id, mask: 5, vk: 99 }, { id: controls[1].id, mask: 0, vk: 99 }]);
});

test('key schemes bind F-keys or numpad in plan order; saved keys win; trainer scheme and legacy prefs keep defaults', async t => {
  const named = (id, name, category, hotkeys, type = 'toggle') => ({ ...control(id, hotkeys, type), name, category });
  const controls = [named('zeta', 'Zeta', 'Player', [[98]]), named('alpha', 'Alpha', 'Player', [[97]]),
    named('ammo', 'Ammo', 'Weapons', [[99]], 'button'), named('speed', 'Speed', 'Player', [[101]], 'number'),
    named('extra', 'Extra', 'Player', [[100]])];
  const overlay = { shortcut: 'Control+Shift+O' };
  const bound = async prefs => {
    const f = await fixture(t); await f.context(plan(controls)); await f.ready(prefs, controls);
    return Object.fromEntries(bindings(f.calls[0]).map(({ id, mask, vk }) => [id.slice(7), [mask, vk]]));
  };
  // Player (4 controls) before Weapons (1); A-Z inside; the number control gets no key.
  assert.deepEqual(await bound({ keyScheme: 'function', shortcuts: {}, overlay }),
    { alpha: [0, 112], ammo: [0, 115], extra: [0, 113], zeta: [0, 114] });
  assert.deepEqual(await bound({ keyScheme: 'function', gameKeySchemes: { fiction: 'numpad' }, shortcuts: {}, overlay }),
    { alpha: [0, 97], ammo: [0, 100], extra: [0, 98], zeta: [0, 99] });
  // A saved F1 moves only the control that would have had F1, to the first key after the block.
  assert.deepEqual(await bound({ keyScheme: 'function', shortcuts: { 'ref:20:zeta': 'F1' }, overlay }),
    { alpha: [0, 116], ammo: [0, 115], extra: [0, 113], zeta: [0, 112] });
  assert.deepEqual(await bound({ keyScheme: 'function', gameKeySchemes: { fiction: 'trainer' }, shortcuts: {}, overlay }),
    { alpha: [0, 97], ammo: [0, 99], extra: [0, 100], zeta: [0, 98] });
  assert.deepEqual(await bound({}), { alpha: [0, 97], ammo: [0, 99], extra: [0, 100], zeta: [0, 98] });
});

test('plan control names and categories must be bounded strings when present', async t => {
  for (const patch of [{ name: 7 }, { category: null }, { name: 'x'.repeat(513) }]) {
    const f = await fixture(t); await f.context(plan([{ ...control(), ...patch }])); await f.ready({ keyScheme: 'function' });
    assert.equal(f.calls.length, 0, JSON.stringify(patch).slice(0, 40));
    assert.equal(f.manager.status().reason, 'no-context');
  }
});

test('ambiguous combinations removed for every ID; other aliases survive; overlay and numeric excluded', async t => {
  const controls = [control('health', [[97], [98]]), control('stamina', [[97]]), control('craft', [[99]], 'button'),
    control('slider', [[100]], 'number'), control('overlay', [[17, 16, 79]])];
  const f = await fixture(t); await f.context(plan(controls)); await f.ready({}, controls);
  assert.deepEqual(bindings(f.calls[0]), [{ id: controls[2].id, mask: 0, vk: 99 }, { id: controls[0].id, mask: 0, vk: 98 }]);
});

test('fully colliding shortcuts leave only a zero-binding target monitor', async t => {
  const controls = [control('health'), control('stamina')], f = await fixture(t);
  await f.context(plan(controls)); await f.ready({}, controls);
  assert.equal(f.calls.length, 1); assert.deepEqual(bindings(f.calls[0]), []); assert.equal(f.manager.status().available, false);
});

test('finite key and modifier aliases map to native VKs', async t => {
  for (const [value, mask, vk] of [['A', 0, 65], ['0', 0, 48], ['Num0', 0, 96], ['Numpad9', 0, 105], ['F24', 0, 135],
    ['Option+Home', 2, 36], ['Return', 0, 13], ['PageDown', 0, 34], ['Left', 0, 37], ['Esc', 0, 27], ['Cmd+F13', 8, 124]]) {
    const f = await fixture(t); await f.context(); await f.ready({ shortcuts: { 'ref:20:health': value } });
    assert.deepEqual(bindings(f.calls[0]), [{ id: 'ref:20:health', mask, vk }]);
  }
});

test('unsafe, repeated-modifier and unsupported saved chords never fall back to defaults', async t => {
  for (const value of ['Alt+Tab', 'Alt+F4', 'Alt+Space', 'Ctrl+Esc', 'Control+Alt+Delete', 'Meta+A', 'Ctrl+Control+A',
    'Shift+Shift+Num1', 'Ctrl+A+B', 'Ctrl+', 'Ctrl+?', 'Ctrl+Num99', 'Ctrl+Num1 ', '__proto__']) {
    const f = await fixture(t); await f.context(); await f.ready({ shortcuts: { 'ref:20:health': value } });
    assert.equal(f.calls.length, 1, value); assert.deepEqual(bindings(f.calls[0]), [], value);
  }
});

test('plan is captured without mutable aliases; unknown snapshot IDs do not become bindings', async t => {
  const p = plan(), f = await fixture(t); await f.context(p); p.controls[0].hotkeys[0][0] = 105;
  await f.ready({}, [control(), control('unplanned', [[98]])]);
  assert.deepEqual(bindings(f.calls[0]), [{ id: 'ref:20:health', mask: 0, vk: 97 }]);
});

test('wrong title, variant, not-ready and stale-before-preparation snapshots never launch', async t => {
  const f = await fixture(t); await f.context();
  for (const patch of [{ titleId: 'other' }, { variantId: '21' }, { phase: 'starting' }, { ready: false }, { revision: 1 }]) {
    f.state = { ...snapshot(), ...patch }; await f.manager.sync(f.state, {}); assert.equal(f.calls.length, 0);
  }
});

test('native generation captured at preparation; a different generation cannot start', async t => {
  const f = await fixture(t); f.state = { ...f.state, generation: 8 }; await f.context();
  f.state = { ...snapshot(), generation: 9 }; await f.manager.sync(f.state, {}); assert.equal(f.calls.length, 0);
});

test('latest controller state drives unknown/on/off/button and skips pending controls', async t => {
  const controls = [control(), control('craft', [[98]], 'button')], f = await fixture(t);
  await f.context(plan(controls)); const child = await f.ready({}, controls); child.ready();
  child.trigger(); await tick();
  f.state.controls[0] = { ...f.state.controls[0], value: 1, status: 'observed', provenance: 'engine-reported' };
  child.trigger(); await tick();
  f.state.controls[0].status = 'pending'; child.trigger(); await tick();
  child.trigger(controls[1].id); await tick();
  assert.deepEqual(f.triggers, [{ controlId: controls[0].id, value: 1 }, { controlId: controls[0].id, value: 0 }, { controlId: controls[1].id, value: 1 }]);
  f.state = { ...f.state, ready: false, phase: 'stopping', revision: 3 }; child.trigger(); await tick();
  assert.equal(f.triggers.length, 3); assert.equal(f.manager.status().available, false);
});

test('callback in-flight work suppresses duplicate requests and cannot resurrect after close', async t => {
  let finish; const action = new Promise(resolve => { finish = resolve; });
  const f = await fixture(t, { onTrigger: () => action }); await f.context(); const child = await f.ready(); child.ready();
  child.trigger(); child.trigger(); await tick(); assert.equal(f.triggers.length, 1);
  await f.manager.close(); finish(); await tick(); assert.equal(f.calls.length, 1); assert.equal(f.manager.status().available, false);
});

test('same effective mapping/revisions does not restart; canonical equivalent saved alias does not restart', async t => {
  const f = await fixture(t); await f.context(); const child = await f.ready(); child.ready();
  for (let revision = 3; revision < 8; revision++) { f.state = snapshot([control()], revision);
    await f.manager.sync(f.state, { shortcuts: { 'ref:20:health': 'NumPad1' }, favorites: ['ignored'] }); }
  assert.equal(f.calls.length, 1); assert.equal(child.ends, 0);
});

test('serialized latest-wins mapping change observes old exit before replacement', async t => {
  const f = await fixture(t, { autoExit: false }); await f.context(); const old = await f.ready(); old.ready();
  f.state = snapshot([control()], 3);
  const first = f.manager.sync(f.state, { shortcuts: { 'ref:20:health': 'Num2' } });
  const second = f.manager.sync(f.state, { shortcuts: { 'ref:20:health': 'Num3' } });
  await tick(); assert.equal(f.calls.length, 1); assert.equal(old.ends, 1); old.trigger(); assert.equal(f.triggers.length, 0);
  old.exit(); await Promise.all([first, second]); assert.equal(f.calls.length, 2); assert.equal(bindings(f.calls[1])[0].vk, 99);
  f.children[1].exit();
});

test('stopping poisons old context; late ready cannot restart until new preparation', async t => {
  const f = await fixture(t); await f.context(); const child = await f.ready(); child.ready();
  f.state = { ...snapshot([control()], 3), phase: 'stopping', ready: false }; await f.manager.sync(f.state, {});
  f.state = snapshot([control()], 4); await f.manager.sync(f.state, {}); assert.equal(f.calls.length, 1);
  f.state = { ...f.state, phase: 'starting', ready: false }; await f.context();
  f.state = snapshot([control()], 5); await f.manager.sync(f.state, {}); assert.equal(f.calls.length, 2);
});

test('context reset and close during asynchronous admission cannot spawn late work', async t => {
  const f = await fixture(t); await f.context(); f.state = snapshot();
  const start = f.manager.sync(f.state, {}); const reset = f.manager.setContext(null); await Promise.all([start, reset]);
  assert.equal(f.calls.length, 0);
  f.state = { ...snapshot(), phase: 'starting', ready: false, revision: 3 }; await f.context(); f.state = snapshot([control()], 4);
  const pending = f.manager.sync(f.state, {}); await f.manager.close(); await pending; assert.equal(f.calls.length, 0);
});

test('obsolete snapshot cannot replace newer mapping', async t => {
  const f = await fixture(t); await f.context(); const child = await f.ready(); child.ready(); const old = f.state;
  f.state = snapshot([control()], 3); await f.manager.sync(f.state, { shortcuts: { 'ref:20:health': 'Num2' } });
  await f.manager.sync(old, {}); assert.equal(f.calls.length, 2); assert.equal(bindings(f.calls[1])[0].vk, 98);
});

test('helper output is strictly framed, fragmented valid records work', async t => {
  const f = await fixture(t); await f.context(); const child = await f.ready();
  child.stdout.write('{"status":"rea'); assert.equal(f.manager.status().available, false);
  child.stdout.write('dy","pid":1234}\r\n'); assert.equal(f.manager.status().available, true);
  child.stdout.write('{"controlId":"ref:20:health",'); child.stdout.write('"kind":"shortcut"}\n'); await tick();
  assert.deepEqual(f.triggers, [{ controlId: 'ref:20:health', value: 1 }]);
});

test('malformed, extra-field, unknown-ID and hijacked readiness records retire helper', async t => {
  const cases = [
    child => child.trigger(), child => child.ready(9000), child => child.stdout.write('{"status":"ready","pid":1234,"extra":1}\n'),
    child => child.stdout.write('not JSON\n'), child => child.stdout.write('\n'), child => child.stdout.write(Buffer.from([255, 10])),
    child => child.stdout.write('x'.repeat(225)), child => { child.ready(); child.ready(); },
    child => child.stdout.write('{"status":"ready","pid":9000,"pid":1234}\n'),
    child => { child.ready(); child.trigger('ref:20:unknown'); },
    child => { child.ready(); child.stdout.write('{"controlId":"ref:20:health","kind":"shortcut","value":0}\n'); },
  ];
  for (const emit of cases) { const f = await fixture(t); await f.context(); const child = await f.ready(); emit(child); await tick();
    assert.equal(f.manager.status().available, false); assert.equal(child.ends, 1); assert.equal(f.triggers.length, 0); }
});

test('lifetime output cap and stderr/stream errors fail closed without leaking diagnostics', async t => {
  for (const kind of ['cap', 'stderr', 'stream']) {
    const f = await fixture(t); await f.context(); const child = await f.ready(); child.ready();
    if (kind === 'cap') child.stdout.write(Buffer.alloc(2097153, 32));
    if (kind === 'stderr') child.stderr.write('C:\\private\\credentials secret');
    if (kind === 'stream') child.stdout.emit('error', Error('C:\\private\\secret'));
    await tick(); assert.equal(f.manager.status().available, false); assert.equal(child.ends, 1);
    assert.doesNotMatch(JSON.stringify(f.manager.status()), /private|secret|credential/i);
  }
});

test('unexpected child exit does not restart on identical sync; post-spawn error waits actual exit', async t => {
  const f = await fixture(t); await f.context(); const child = await f.ready(); child.ready(); child.exit(1); await tick();
  await f.manager.sync(f.state, {}); assert.equal(f.calls.length, 1); assert.equal(f.manager.status().available, false);
  const g = await fixture(t, { autoExit: false }); await g.context(); const live = await g.ready(); live.ready();
  live.emit('error', Error('private')); await tick(); g.state = snapshot([control()], 3);
  const changing = g.manager.sync(g.state, { shortcuts: { 'ref:20:health': 'Num2' } });
  await tick(); assert.equal(g.calls.length, 1); live.exit(); await changing; assert.equal(g.calls.length, 2); g.children[1].exit();
});

test('helper receipt/hash/PE and ordinary single-link file checks precede spawn', async t => {
  for (const kind of ['hash', 'foreground', 'birth', 'injected', 'machine', 'hardlink']) {
    const f = await fixture(t), exe = path.join(f.directory, f.receipt.filename);
    if (kind === 'hash') await fs.appendFile(exe, 'tampered');
    if (kind === 'foreground') f.receipt.foreground_only = false;
    if (kind === 'birth') f.receipt.process_birth_pinned = false;
    if (kind === 'injected') f.receipt.injected_events_accepted = true;
    if (kind === 'machine') { f.binary.writeUInt16LE(0x14c, 132); await fs.writeFile(exe, f.binary); f.receipt.sha256 = hash(f.binary); }
    if (kind === 'hardlink') await fs.link(exe, path.join(f.directory, 'alias.exe'));
    await fs.writeFile(path.join(f.directory, 'receipt.json'), JSON.stringify(f.receipt));
    await f.context(); await f.ready(); assert.equal(f.calls.length, 0, kind); assert.equal(f.manager.status().available, false);
  }
});

test('junction ancestor rejected; no arbitrary executable path from context or preferences', async t => {
  const f = await fixture(t), outside = path.join(f.root, 'owned-outside'); await fs.rename(f.directory, outside);
  await fs.symlink(outside, f.directory, process.platform === 'win32' ? 'junction' : 'dir');
  await f.context({ ...plan(), executable: 'evil.exe' }); await f.ready({ executable: 'evil.exe' }); assert.equal(f.calls.length, 0);
});

test('close is idempotent, kills only its own child after six-second grace and observes exit', { timeout: 11000 }, async t => {
  const f = await fixture(t, { autoExit: false }); await f.context(); const child = await f.ready(); child.ready();
  const first = f.manager.close(); assert.equal(f.manager.close(), first); const began = Date.now();
  assert.deepEqual(await first, { retired: true }); assert.ok(Date.now() - began >= 5800); assert.equal(child.kills, 1);
});

test('unconfirmed kill fences replacement, close remains bounded and late exit cannot resurrect', { timeout: 12000 }, async t => {
  const f = await fixture(t, { autoExit: false, killExit: false }); await f.context(); const child = await f.ready(); child.ready();
  const began = Date.now(); assert.deepEqual(await f.manager.close(), { retired: false }); assert.ok(Date.now() - began < 10000);
  assert.equal(f.manager.status().reason, 'cleanup-unconfirmed'); await f.manager.sync(f.state, {}); assert.equal(f.calls.length, 1);
  child.exit(); await tick(); assert.equal(f.manager.status().available, false);
});

test('128 distinct alias combinations allowed; 130 fail closed without choosing winners', async t => {
  const keys = [...Array.from({ length: 26 }, (_, i) => 65 + i), ...Array.from({ length: 24 }, (_, i) => 112 + i),
    ...Array.from({ length: 10 }, (_, i) => 48 + i), ...Array.from({ length: 10 }, (_, i) => 96 + i)];
  for (const count of [64, 65]) {
    const controls = keys.slice(0, count).map((key, index) => control(`c${index}`, [[key], [17, key]]));
    const f = await fixture(t); await f.context(plan(controls)); await f.ready({}, controls);
    if (count === 64) assert.equal(bindings(f.calls[0]).length, 128);
    else { assert.equal(f.calls.length, 1); assert.deepEqual(bindings(f.calls[0]), []); }
  }
});

test('per-finish context clear retires old helper yet permits a freshly prepared target', async t => {
  const f = await fixture(t); await f.context(); const child = await f.ready(); child.ready();
  await f.manager.setContext(null); assert.equal(child.exited, true); assert.equal(f.manager.status().available, false);
  f.state = { ...snapshot([control()], 3), ready: false, phase: 'starting', generation: 2 };
  await f.context(plan(), { processId: 2345, creationTime: '134123456789012346' });
  f.state = { ...snapshot([control()], 4), generation: 2 }; await f.manager.sync(f.state, {});
  assert.equal(f.calls.length, 2); assert.equal(f.calls[1].args[1], '2345'); assert.equal(f.calls[1].args[3], '134123456789012346');
  f.children[1].ready(2345); assert.equal(f.manager.status().available, true);
});

test('pre-spawn error proves no process; malformed spawn object never claims retirement', async t => {
  const f = await fixture(t, { makeChild: () => { const child = new FakeChild({ autoExit: false }); child.pid = undefined; return child; } });
  await f.context(); const child = await f.ready(); child.emit('error', Error('spawn failed')); await tick();
  assert.equal(f.manager.status().available, false); assert.deepEqual(await f.manager.close(), { retired: true }); assert.equal(child.kills, 0);
  const g = await fixture(t, { makeChild: () => ({ kill() {}, stdin: { end() {} } }) });
  // Malformed dependency must fence; fixture teardown only calls valid fake-child methods.
  await g.context(); await g.ready(); assert.equal(g.manager.status().reason, 'cleanup-unconfirmed');
  assert.deepEqual(await g.manager.close(), { retired: false }); g.children.splice(0);
});

test('readiness timeout retires a silent helper without reporting availability', { timeout: 8000 }, async t => {
  const f = await fixture(t); await f.context(); const child = await f.ready(); assert.equal(f.manager.status().available, false);
  await new Promise(resolve => setTimeout(resolve, 5100));
  assert.equal(child.ends, 1); assert.equal(child.exited, true); assert.equal(f.manager.status().available, false);
});

test('accessor preferences never run; disabled overlay permits its formerly reserved combination', async t => {
  let reads = 0;
  const f = await fixture(t); await f.context();
  const prefs = Object.defineProperty({}, 'shortcuts', { get() { reads++; throw Error('private'); } });
  await f.ready(prefs); assert.equal(reads, 0); assert.deepEqual(bindings(f.calls[0]), []);
  const controls = [control('health', [[17, 16, 79]])], g = await fixture(t); await g.context(plan(controls));
  await g.ready({ overlay: { shortcut: '' } }, controls); assert.equal(bindings(g.calls[0])[0].vk, 79);
});

test('close cancels pending file admission promptly and late completion never launches', { timeout: 5000 }, async t => {
  const f = await fixture(t); await f.context(); f.state = snapshot();
  const original = fs.lstat, receiptFile = path.join(f.directory, 'receipt.json');
  let entered, release;
  const blocked = new Promise(resolve => { entered = resolve; }), gate = new Promise(resolve => { release = resolve; });
  let once = false;
  fs.lstat = async (file, ...args) => {
    if (file === receiptFile && !once) { once = true; entered(); await gate; }
    return original(file, ...args);
  };
  try {
    const starting = f.manager.sync(f.state, {}); await blocked;
    const closed = await Promise.race([f.manager.close(), new Promise((_, reject) => setTimeout(() => reject(Error('close admission hang')), 500))]);
    assert.deepEqual(closed, { retired: true }); await starting; release();
    await new Promise(resolve => setTimeout(resolve, 50)); assert.equal(f.calls.length, 0);
  } finally { release(); fs.lstat = original; }
});

test('current admitted target exit4 reports exact native generation once', async t => {
  const f = await fixture(t); f.state = { ...f.state, generation: 7 }; await f.context();
  f.state = { ...snapshot(), generation: 7 }; await f.manager.sync(f.state, {});
  const child = f.children[0]; child.ready(); child.exit(4); child.emit('exit', 4, null); await tick();
  assert.deepEqual(f.targetExits, [{ generation: 7 }]); assert.deepEqual(f.triggers, []);
});

test('unexpected exit4 before hook readiness still proves current target retirement', async t => {
  const f = await fixture(t); f.state = { ...f.state, generation: 8 }; await f.context();
  f.state = { ...snapshot(), generation: 8 }; await f.manager.sync(f.state, {});
  f.children[0].exit(4); await tick(); assert.deepEqual(f.targetExits, [{ generation: 8 }]);
});

test('other exit codes/signals and stale native generations cannot stop a trainer', async t => {
  for (const [code, signal, newer] of [[0, null, false], [7, null, false], [4, 'SIGTERM', false], [4, null, true]]) {
    const f = await fixture(t); f.state = { ...f.state, generation: 10 }; await f.context();
    f.state = { ...snapshot(), generation: 10 }; await f.manager.sync(f.state, {}); const child = f.children[0]; child.ready();
    if (newer) f.state = { ...f.state, generation: 11, revision: 3 };
    child.exit(code, signal); await tick(); assert.deepEqual(f.targetExits, []);
  }
});

test('closing/obsolete child exit4 never stops another generation', async t => {
  const f = await fixture(t, { autoExit: false }); f.state = { ...f.state, generation: 12 }; await f.context();
  f.state = { ...snapshot(), generation: 12 }; await f.manager.sync(f.state, {}); const old = f.children[0]; old.ready();
  f.state = { ...snapshot([control()], 3), generation: 13, ready: false, phase: 'starting' };
  const changing = f.manager.setContext({ plan: plan(), target: target() }); old.exit(4); await changing;
  f.state = { ...snapshot([control()], 4), generation: 13 }; await f.manager.sync(f.state, {});
  old.emit('exit', 4, null); assert.deepEqual(f.targetExits, []); f.children[1].exit();
});

test('all unbound shortcuts preserve target monitoring without shortcut availability', async t => {
  const f = await fixture(t); f.state = { ...f.state, generation: 14 }; await f.context();
  f.state = { ...snapshot(), generation: 14 };
  await f.manager.sync(f.state, { shortcuts: { 'ref:20:health': '' } });
  assert.deepEqual(f.calls[0].args, ['--target', '1234', '--created', target().creationTime]);
  const child = f.children[0]; child.ready(); assert.deepEqual(f.manager.status(), { available: false, reason: 'no-shortcuts' });
  await f.manager.sync(f.state, { shortcuts: { 'ref:20:health': '' } }); assert.equal(f.calls.length, 1);
  child.exit(4); await tick(); assert.deepEqual(f.targetExits, [{ generation: 14 }]);
});

// Added Lua trainers use mod: IDs. A control the
// key scheme does not cover keeps its own defaults (as overlay and library show).
const LUA_ID = 'mod:fiction_lua-kit:0123456789abcdef01234567';
const ownPlan = (controls) => ({ ...plan(controls), engine: 'own' });
const ownControl = (hotkeys = [[97]]) => ({ id: LUA_ID, type: 'toggle', hotkeys });

test('a Lua trainer plan binds its controls and keeps their defaults under the default scheme', async t => {
  const f = await f_own(t);
  const child = await f.ready({}, [ownControl()]);
  assert.deepEqual(bindings(f.calls[0]), [{ id: LUA_ID, mask: 0, vk: 97 }]);
  child.ready(); child.trigger(LUA_ID); await tick();
  assert.deepEqual(f.triggers, [{ controlId: LUA_ID, value: 1 }]);
});

// Several mods run together (trainer-group.cjs): one merged plan holds this
// store's ref: IDs and added trainers' mod: IDs.
const MOD_ID = 'mod:fiction_field-kit:89abcdef0123456789abcdef';
test('a merged plan binds store and added trainer controls', async t => {
  const f = await fixture(t);
  const mixed = [control(), ownControl([[98]]), { id: MOD_ID, type: 'toggle', hotkeys: [[99]] }];
  await f.context(plan(mixed));
  await f.ready({}, mixed);
  assert.deepEqual(bindings(f.calls[0]).map(binding => binding.id).sort(), ['ref:20:health', LUA_ID, MOD_ID].sort());
});

test('another store\'s ref: IDs and malformed keyed IDs are still not a valid context', async t => {
  for (const foreign of [{ id: 'ref:21:health', type: 'toggle' }, { id: 'own:fiction:0123456789abcdef01234567', type: 'toggle' },
    { id: 'mod:fiction:0123456789abcdef0123456X', type: 'toggle' }]) {
    const f = await fixture(t);
    await f.context(plan([control(), foreign]));
    await f.ready({}, [control(), foreign]);
    assert.equal(f.calls.length, 0, foreign.id);
  }
});

async function f_own(t) {
  const f = await fixture(t);
  await f.context(ownPlan([ownControl()]));
  return f;
}
