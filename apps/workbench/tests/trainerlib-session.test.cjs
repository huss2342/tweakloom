'use strict';

// Authored peers and buffers only. These tests do not load native code or games.
const nodeTest = require('node:test');
const test = (name, run) => nodeTest(name, { timeout: 5000 }, run);
const assert = require('node:assert/strict');
const { createTrainerSession } = require('../desktop/trainerlib-session.cjs');

const RUN = 'trainer_run_mod_json';
const SET = 'trainer_push_client_req_from_json';
const STOP = 'trainer_stop_mod';
const tick = () => new Promise(resolve => setImmediate(resolve));
function deferred() {
  let resolve, reject;
  const promise = new Promise((yes, no) => { resolve = yes; reject = no; });
  return { promise, resolve, reject };
}
function ack(id, result = 0n) {
  const data = Buffer.alloc(24);
  data.writeBigUInt64LE(BigInt(id), 8);
  data.writeBigUInt64LE(BigInt(result), 16);
  return data;
}
function value(name, scalar, id = 0n) {
  const data = Buffer.alloc(56);
  data.writeBigUInt64LE(BigInt(id), 8);
  data.write(name, 16, 31, 'utf8');
  data.writeDoubleLE(scalar, 48);
  return data;
}
function plan() {
  return { ok: true, schemaVersion: 1, titleId: 'fiction', variantId: '20', trainerId: '30',
    loader: 'trainerlib', initialVars: ['health', 'speed', 'action', 'unsupported'], controls: [
      { id: 'ref:20:health', name: 'Health', target: 'health', type: 'toggle', defaultValue: 1 },
      { id: 'ref:20:speed', name: 'Speed', target: 'speed', type: 'value', bounds: { min: 0.5, max: 10 } },
      { id: 'ref:20:action', name: 'Action', target: 'action', type: 'button' },
      { id: 'ref:20:unsupported', name: 'Unsupported', target: 'unsupported', type: 'future' },
    ] };
}
class Peer {
  connected = true;
  handlers = new Map();
  calls = [];
  hooks = {};
  on(channel, callback) {
    if (!this.handlers.has(channel)) this.handlers.set(channel, new Set());
    this.handlers.get(channel).add(callback);
    return () => this.handlers.get(channel).delete(callback);
  }
  emit(channel, payload = Buffer.alloc(0)) {
    for (const fn of this.handlers.get(channel) ?? []) fn(payload);
  }
  loadPlugin(path, name, opts) { return this.call('load', { path, name }, opts); }
  executeCommand(name, args, opts) { return this.call(name, args, opts); }
  unloadPlugin(name, opts) { return this.call('unload', { name }, opts); }
  async disconnect(opts) {
    const result = await this.call('disconnect', undefined, opts);
    this.connected = false;
    this.emit('disconnect');
    return result;
  }
  call(name, args, opts) {
    this.calls.push({ name, args, opts });
    return this.hooks[name]?.(args, opts) ?? Promise.resolve({ success: true });
  }
  count(name) { return this.calls.filter(c => c.name === name).length; }
}
const options = { processId: 123, gameVersion: 123456789,
  trainerDllPath: 'C:\\OwnedFixture\\trainer.dll', pluginPath: 'C:\\OwnedFixture\\plugin.dll' };
function setup(extra = {}) {
  const peer = new Peer();
  const session = createTrainerSession({ connection: peer, plan: plan(), timeoutMs: 300, ...extra });
  return { peer, session };
}
async function ready(peer, session) {
  const starting = session.start(options);
  await tick();
  peer.emit('trainer_ready');
  await starting;
}
const state = (session, id = 'ref:20:health') => session.snapshot().controls.find(c => c.id === id);
function rejected(promise, code) {
  return assert.rejects(promise, error => {
    assert.equal(error.code, code);
    assert.equal(error.snapshot.schema, 1);
    return true;
  });
}

test('RPC success is separate from ready; canonical names and unknown defaults', async () => {
  const { peer, session } = setup();
  const starting = session.start(options);
  let settled = false;
  starting.then(() => { settled = true; });
  await tick();
  assert.equal(session.snapshot().phase, 'starting');
  assert.equal(settled, false);
  assert.equal(state(session).value, null);
  assert.equal(state(session).provenance, 'none');
  assert.deepEqual(peer.calls.find(c => c.name === RUN).args,
    { processId: 123, gameVersion: 123456789, trainerDllPath: options.trainerDllPath,
      initialVars: ['health', 'speed', 'action', 'unsupported'] });
  assert.ok(peer.handlers.get('trainer_value_response').size);
  peer.emit('trainer_ready');
  assert.equal((await starting).phase, 'ready');
  await session.stop();
  assert.deepEqual(peer.calls.map(c => c.name), ['load', RUN, STOP, 'unload', 'disconnect']);
  assert.equal(session.snapshot().cleanup.restoration, 'unverified');
  assert.equal(peer.handlers.get('trainer_ready').size, 0);
});

test('canonical numeric step and offset are enforced before native dispatch',async()=>{
  const selected=plan();selected.controls[1].step=0.25;
  const {peer,session}=setup({plan:selected});await ready(peer,session);
  await rejected(session.setValue('ref:20:speed',0.6),'INVALID_VALUE');
  assert.equal(peer.count(SET),0);
  peer.hooks[SET]=args=>{peer.emit('trainer_value_response',ack(args.requestId));return Promise.resolve({success:true});};
  await session.setValue('ref:20:speed',0.75);
  assert.equal(state(session,'ref:20:speed').value,0.75);
  await session.stop();
});

test('invalid canonical numeric steps never construct a mutable session',()=>{
  for(const step of [0,-1,NaN,Infinity,'0.5']){
    const selected=plan();selected.controls[1].step=step;
    assert.throws(()=>setup({plan:selected}),error=>error.code==='INVALID_PLAN');
  }
});

test('ready may precede start RPC completion but never completes start alone', async () => {
  const { peer, session } = setup();
  const outer = deferred();
  peer.hooks[RUN] = () => { peer.emit('trainer_ready'); return outer.promise; };
  const starting = session.start(options);
  await tick();
  assert.equal(session.snapshot().phase, 'starting');
  outer.resolve({ success: true });
  assert.equal((await starting).phase, 'ready');
  await session.stop();
});

test('early ACK waits outer RPC and newer unsolicited value beats requested ACK', async () => {
  const { peer, session } = setup();
  await ready(peer, session);
  const outer = deferred();
  peer.hooks[SET] = args => {
    assert.equal(typeof args.requestId, 'number');
    peer.emit('trainer_value_response', ack(args.requestId));
    peer.emit('trainer_value_request', value('health', 0));
    return outer.promise;
  };
  const setting = session.setValue('ref:20:health', 1);
  await tick();
  assert.equal(state(session).status, 'pending');
  outer.resolve({ success: true });
  await setting;
  assert.equal(state(session).value, 0);
  assert.equal(state(session).provenance, 'engine-reported');
  assert.equal(state(session).status, 'accepted');
  assert.equal(peer.calls.find(c => c.name === SET).opts.requestId, undefined);
  await session.stop();
});

test('out-of-order numeric ACKs correlate independently and negative ACK rejects', async () => {
  const { peer, session } = setup();
  await ready(peer, session);
  const a = session.setValue('ref:20:health', 1);
  const b = session.setValue('ref:20:speed', 2);
  await tick();
  const calls = peer.calls.filter(c => c.name === SET);
  peer.emit('trainer_value_response', ack(calls[1].args.requestId, 1n));
  await b;
  assert.equal(state(session, 'ref:20:speed').value, 2);
  assert.equal(state(session).status, 'pending');
  peer.emit('trainer_value_response', ack(999));
  peer.emit('trainer_value_response', ack(calls[1].args.requestId));
  assert.equal(state(session).status, 'pending');
  peer.emit('trainer_value_response', ack(calls[0].args.requestId, 2n));
  await rejected(a, 'VALUE_REJECTED');
  assert.equal(state(session).value, null);
  assert.equal(state(session).status, 'rejected');
  assert.equal(session.snapshot().phase, 'ready');
  await session.stop();
});

test('invalid IDs/types/numeric values and overlapping controls never dispatch', async () => {
  const { peer, session } = setup();
  await ready(peer, session);
  for (const [id, scalar, code] of [
    ['own:fiction:health', 1, 'INVALID_CONTROL'], ['ref:20:health', 2, 'INVALID_VALUE'],
    ['ref:20:health', true, 'INVALID_VALUE'], ['ref:20:action', 0, 'INVALID_VALUE'],
    ['ref:20:speed', Infinity, 'INVALID_VALUE'], ['ref:20:speed', NaN, 'INVALID_VALUE'],
    ['ref:20:speed', 11, 'INVALID_VALUE'], ['ref:20:speed', 0, 'INVALID_VALUE'],
    ['ref:20:unsupported', 1, 'UNSUPPORTED_CONTROL'],
  ]) await rejected(session.setValue(id, scalar), code);
  assert.equal(peer.count(SET), 0);
  const pending = session.setValue('ref:20:health', 1);
  await rejected(session.setValue('ref:20:health', 0), 'BUSY');
  await tick();
  peer.emit('trainer_value_response', ack(peer.calls.find(c => c.name === SET).args.requestId));
  await pending;
  await session.stop();
});

test('malformed, nonfinite, invalid UTF8, unknown names/IDs are ignored', async () => {
  const { peer, session } = setup();
  await ready(peer, session);
  const before = session.snapshot();
  for (const payload of [Buffer.alloc(23), Buffer.alloc(65561), ack(999n), ack(2n ** 63n)])
    peer.emit('trainer_value_response', payload);
  const badUtf8 = value('health', 1); badUtf8.fill(0xFF, 16, 18);
  const noNul = value('health', 1); noNul.fill(0x61, 16, 48);
  for (const payload of [Buffer.alloc(55), value('health', NaN), value('health', Infinity),
    value('private-secret-name', 1), badUtf8, noNul]) peer.emit('trainer_value_request', payload);
  assert.deepEqual(session.snapshot(), before);
  peer.emit('trainer_value_request', value('health', 1, 123n));
  assert.equal(state(session).value, 1);
  assert.equal(state(session).status, 'observed');
  await session.stop();
});

test('value ACK timeout fences mutations, cannot replay, permits cleanup only', async () => {
  const { peer, session } = setup({ timeoutMs: 35 });
  await ready(peer, session);
  await rejected(session.setValue('ref:20:health', 1), 'OUTCOME_UNKNOWN');
  assert.equal(session.snapshot().phase, 'cleanup-required');
  assert.equal(state(session).value, null);
  await rejected(session.setValue('ref:20:health', 1), 'RETIRED');
  peer.emit('trainer_value_response', ack(1));
  peer.emit('trainer_value_request', value('health', 1));
  assert.equal(state(session).value, null);
  assert.equal(peer.count(SET), 1);
  assert.equal((await session.stop()).phase, 'closed');
});

test('ready timeout unwinds stop and plugin before disconnect; no fake ready', async () => {
  const { peer, session } = setup({ timeoutMs: 35 });
  await rejected(session.start(options), 'START_TIMEOUT');
  assert.deepEqual(peer.calls.map(c => c.name), ['load', RUN, STOP, 'unload', 'disconnect']);
  assert.equal(session.snapshot().phase, 'closed');
  assert.equal(session.snapshot().ready, false);
});

test('disconnect leaves cleanup required and never implies target restoration', async () => {
  const { peer, session } = setup();
  await ready(peer, session);
  const setting = session.setValue('ref:20:health', 1);
  await tick();
  peer.connected = false;
  peer.emit('disconnect', new Error('private native details'));
  await rejected(setting, 'OUTCOME_UNKNOWN');
  assert.equal(session.snapshot().phase, 'cleanup-required');
  await rejected(session.stop(), 'CLEANUP_REQUIRED');
  assert.equal(session.snapshot().cleanup.engineStopped, false);
  assert.equal(session.snapshot().cleanup.restoration, 'unverified');
  assert.ok(!JSON.stringify(session.snapshot()).includes('private native details'));
});

test('stop during plugin load waits its outcome and prevents run', async () => {
  const { peer, session } = setup();
  const loading = deferred(); peer.hooks.load = () => loading.promise;
  const starting = session.start(options);
  const startCheck = rejected(starting, 'STOPPED');
  await tick();
  const stopping = session.stop();
  assert.equal(stopping, session.stop());
  await tick();
  assert.deepEqual(peer.calls.map(c => c.name), ['load']);
  loading.resolve({ success: true });
  await stopping; await startCheck;
  assert.deepEqual(peer.calls.map(c => c.name), ['load', 'unload', 'disconnect']);
  peer.emit('trainer_ready');
  assert.equal(session.snapshot().phase, 'closed');
});

test('stop during run waits dispatched RPC then stops; late ready cannot revive', async () => {
  const { peer, session } = setup();
  const run = deferred(); peer.hooks[RUN] = () => run.promise;
  const starting = session.start(options);
  const startCheck = rejected(starting, 'STOPPED');
  await tick();
  const stopping = session.stop();
  peer.emit('trainer_ready');
  await tick();
  assert.equal(peer.count(STOP), 0);
  run.resolve({ success: true });
  await stopping; await startCheck;
  assert.equal(peer.count(STOP), 1);
  assert.equal(session.snapshot().phase, 'closed');
});

test('stop during set waits dispatched RPC, rejects value, never reports Off', async () => {
  const { peer, session } = setup();
  await ready(peer, session);
  const outer = deferred(); peer.hooks[SET] = () => outer.promise;
  const setting = session.setValue('ref:20:health', 1);
  const setCheck = rejected(setting, 'STOPPED');
  await tick();
  const stopping = session.stop();
  await tick();
  assert.equal(peer.count(STOP), 0);
  outer.resolve({ success: true });
  await stopping; await setCheck;
  assert.equal(state(session).value, null);
  peer.emit('trainer_value_response', ack(1));
  assert.equal(state(session).value, null);
  assert.equal(session.snapshot().phase, 'closed');
});

test('stop failure retains plugin and connection; explicit retry is cleanup only', async () => {
  const { peer, session } = setup();
  await ready(peer, session);
  let fail = true;
  peer.hooks[STOP] = () => fail ? Promise.reject(Object.assign(new Error('native detail'), { code: 'RPC_REJECTED' })) : Promise.resolve({ success: true });
  await rejected(session.stop(), 'CLEANUP_REQUIRED');
  assert.equal(peer.count('unload'), 0);
  assert.equal(peer.count('disconnect'), 0);
  await rejected(session.setValue('ref:20:health', 1), 'RETIRED');
  fail = false;
  const closed = await session.stop();
  assert.equal(closed.phase, 'closed');
  assert.equal(peer.count(RUN), 1);
  assert.equal(peer.count(STOP), 2);
  const count = peer.calls.length;
  await session.stop();
  assert.equal(peer.calls.length, count);
});

test('unload failure retries only unload; startup rejection unwinds loaded plugin', async () => {
  const { peer, session } = setup();
  await ready(peer, session);
  peer.hooks.unload = () => Promise.reject(new Error('failed unload'));
  await rejected(session.stop(), 'CLEANUP_REQUIRED');
  assert.equal(session.snapshot().cleanup.engineStopped, true);
  assert.equal(peer.count('disconnect'), 0);
  delete peer.hooks.unload;
  await session.stop();
  assert.equal(peer.count(STOP), 1);
  assert.equal(peer.count('unload'), 2);
  const other = setup();
  other.peer.hooks[RUN] = () => Promise.reject(new Error('failed start'));
  await rejected(other.session.start(options), 'START_FAILED');
  assert.deepEqual(other.peer.calls.map(c => c.name), ['load', RUN, STOP, 'unload', 'disconnect']);
});

test('unsettled timed-out RPC keeps cleanup fenced until actual owned work settles', async () => {
  const { peer, session } = setup({ timeoutMs: 35 });
  await ready(peer, session);
  const raw = deferred(); peer.hooks[SET] = () => raw.promise; // Deliberately ignores AbortSignal.
  await rejected(session.setValue('ref:20:health', 1), 'OUTCOME_UNKNOWN');
  await rejected(session.stop(), 'CLEANUP_PENDING');
  assert.equal(peer.count(STOP), 0);
  assert.equal(peer.count('unload'), 0);
  raw.resolve({ success: true });
  await tick();
  await session.stop();
  assert.equal(peer.count(SET), 1);
  assert.equal(session.snapshot().phase, 'closed');
});

test('snapshot/input copies and throwing callbacks cannot alter native binding', async () => {
  const input = plan();
  const { peer, session } = setup({ plan: input, onChange: () => Promise.reject(new Error('callback')) });
  input.initialVars[0] = 'injected'; input.controls[0].target = 'injected';
  await ready(peer, session);
  const snap = session.snapshot(); snap.controls[0].value = 99;
  assert.equal(state(session).value, null);
  peer.hooks[SET] = args => { peer.emit('trainer_value_response', ack(args.requestId)); return { success: true }; };
  await session.setValue('ref:20:health', 1);
  assert.equal(peer.calls.find(c => c.name === SET).args.name, 'health');
  assert.equal(peer.calls.find(c => c.name === RUN).args.initialVars[0], 'health');
  await session.stop();
});

test('invalid start and invalid canonical plan do not call protocol', async () => {
  const { peer, session } = setup();
  await rejected(session.start({ ...options, processId: 0 }), 'INVALID_START');
  await rejected(session.start({ ...options, gameVersion: -1 }), 'INVALID_START');
  await rejected(session.start({ ...options, pluginPath: 'bad\0path' }), 'INVALID_START');
  assert.equal(peer.calls.length, 0);
  for (const change of [p => p.controls.push(p.controls[0]), p => p.initialVars.push('unmapped'),
    p => { p.controls[1].bounds.min = 100; }, p => { p.schemaVersion = 2; }]) {
    const p = plan(); change(p);
    assert.throws(() => createTrainerSession({ connection: peer, plan: p }), { code: 'INVALID_PLAN' });
  }
  await session.stop();
});

test('a disconnected snapshot cannot advertise ready even before lifecycle callback', async () => {
  const { peer, session } = setup();
  await ready(peer, session);
  peer.connected = false;
  assert.equal(session.snapshot().ready, false);
  await rejected(session.setValue('ref:20:health', 1), 'OUTCOME_UNKNOWN');
  await rejected(session.stop(), 'CLEANUP_REQUIRED');
  assert.equal([...peer.handlers.values()].reduce((n, set) => n + set.size, 0), 0);
});

test('ready before run dispatch is ignored and failed plugin load unwinds only plugin', async () => {
  const { peer, session } = setup();
  peer.hooks.load = () => { peer.emit('trainer_ready'); return { success: true }; };
  const starting = session.start(options);
  await tick();
  assert.equal(session.snapshot().phase, 'starting');
  peer.emit('trainer_ready');
  await starting;
  await session.stop();
  const other = setup();
  other.peer.hooks.load = () => Promise.reject(new Error('load failed'));
  await rejected(other.session.start(options), 'START_FAILED');
  assert.deepEqual(other.peer.calls.map(c => c.name), ['load', 'unload', 'disconnect']);
});

test('result codes above two reject; RPC failure cannot promote early ACK', async () => {
  for (const result of [3n, 0xFFFFFFFFFFFFFFFFn]) {
    const { peer, session } = setup();
    await ready(peer, session);
    peer.hooks[SET] = args => { peer.emit('trainer_value_response', ack(args.requestId, result)); return { success: true }; };
    await rejected(session.setValue('ref:20:health', 1), 'VALUE_REJECTED');
    await session.stop();
  }
  const { peer, session } = setup();
  await ready(peer, session);
  peer.hooks[SET] = args => {
    peer.emit('trainer_value_response', ack(args.requestId));
    return Promise.reject(new Error('RPC lost after ACK'));
  };
  await rejected(session.setValue('ref:20:health', 1), 'OUTCOME_UNKNOWN');
  assert.equal(state(session).value, null);
  await session.stop();
});

test('pending map is bounded and stop before dispatch sends no mutations', async () => {
  const input = plan();
  input.controls = Array.from({ length: 33 }, (_, i) => ({
    id: `ref:20:c${i}`, name: `C${i}`, target: `target_${i}`, type: 'toggle',
  }));
  input.initialVars = input.controls.map(c => c.target);
  const { peer, session } = setup({ plan: input });
  await ready(peer, session);
  const pending = input.controls.slice(0, 32).map(c => session.setValue(c.id, 1));
  const settled = Promise.allSettled(pending);
  const overflow = rejected(session.setValue(input.controls[32].id, 1), 'BUSY');
  await session.stop(); await overflow;
  assert.ok((await settled).every(result => result.status === 'rejected' && result.reason.code === 'STOPPED'));
  assert.equal(peer.count(SET), 0);
});

test('observer reentrancy can retire startup before load', async () => {
  let session;
  const peer = new Peer();
  session = createTrainerSession({ connection: peer, plan: plan(), onChange: snap => {
    if (snap.phase === 'starting') session.stop();
  } });
  await rejected(session.start(options), 'STOPPED');
  assert.deepEqual(peer.calls.map(c => c.name), ['disconnect']);
  assert.equal(session.snapshot().phase, 'closed');
});

test('one semantic owner per connection prevents cross-session plugin cleanup', async () => {
  const { peer, session } = setup();
  assert.throws(() => createTrainerSession({ connection: peer, plan: plan() }), { code: 'BUSY' });
  assert.equal(peer.calls.length, 0);
  await session.stop();
  assert.throws(() => createTrainerSession({ connection: peer, plan: plan() }), { code: 'BUSY' });
});

// Sparse authored response tables: this peer does not use the production
// FlatBuffers response encoder or implement a native engine.
function table(fields, count) {
  const bytes = Buffer.alloc(2048), root = 64;
  bytes.writeUInt32LE(root, 0);
  bytes.writeUInt16LE(4 + count * 2, 8);
  bytes.writeUInt16LE(8 + count * 8, 10);
  bytes.writeInt32LE(root - 8, root);
  let tail = root + 8 + count * 8;
  for (const [index, type, value] of fields) {
    const field = root + 8 + index * 8;
    bytes.writeUInt16LE(field - root, 12 + index * 2);
    if (type === 'bool') bytes[field] = Number(value);
    else if (type === 'u64') bytes.writeBigUInt64LE(value, field);
    else {
      tail = Math.ceil(tail / 4) * 4;
      const data = Buffer.from(value);
      bytes.writeUInt32LE(tail - field, field); bytes.writeUInt32LE(data.length, tail);
      data.copy(bytes, tail + 4); tail += 4 + data.length + (type === 'string' ? 1 : 0);
    }
  }
  return bytes.subarray(0, tail);
}
function field(bytes, index, type = 'string') {
  const root = bytes.readUInt32LE(), vt = root - bytes.readInt32LE(root);
  const offset = bytes.readUInt16LE(vt + 4 + index * 2);
  const slot = root + offset, start = slot + bytes.readUInt32LE(slot);
  const data = bytes.subarray(start + 4, start + 4 + bytes.readUInt32LE(start));
  return type === 'string' ? data.toString('utf8') : data;
}

// Real loopback HTTP/2 lifecycle: ~150 ms normally, but a cold server bind and
// connect ran 14-45x slower on a saturated shared machine (2026-11-30). Every
// step is event-driven, so a load-tolerant budget only bounds failure time.
nodeTest('actual loopback HTTP2 peer exercises plugin/run/ready/value/stop/unload lifecycle', { timeout: 30000 }, async t => {
  const http2 = require('node:http2');
  const { createTophatServer, wire, GrpcFrameDecoder } = require('../desktop/tophat-protocol.cjs');
  const server = await createTophatServer({ heartbeatIdleMs: 60000, transportPingMs: 60000 });
  const client = http2.connect(`http://127.0.0.1:${server.port}`);
  client.on('error', () => {});
  const stream = client.request({ ':method': 'POST', ':path': '/tophat.TophatService/Session',
    'content-type': 'application/grpc', te: 'trailers',
    'x-tophat-client-id': 'semantic-peer', 'x-tophat-session-id': 'semantic-session' });
  stream.on('error', () => {});
  t.after(async () => { stream.destroy(); client.destroy(); await server.close(); });
  function send(channel, payload = Buffer.alloc(0), sequence = 0n) {
    const data = wire.encodeStream({ messageType: channel, payload, sequenceId: sequence,
      source: 'semantic-peer' });
    const header = Buffer.alloc(5); header.writeUInt32BE(data.length, 1);
    stream.write(Buffer.concat([header, data]));
  }
  const waiting = server.waitForSession('semantic-peer', 10000);
  send('register');
  const connection = await waiting;
  const commands = [];
  stream.on('data', bytes => parser.push(bytes));
  const parser = new GrpcFrameDecoder(bytes => {
    const request = wire.decodeStream(bytes);
    const respond = payload => send('command_response', payload, request.sequenceId);
    if (request.messageType === 'LoadPlugin') {
      assert.equal(field(request.payload, 0), 'trainerlib');
      assert.equal(field(request.payload, 1), options.pluginPath);
      commands.push('load');
      respond(table([[0, 'bool', true], [2, 'u64', 42n]], 7));
    } else if (request.messageType === 'ExecuteCommand') {
      const command = field(request.payload, 0), requestId = field(request.payload, 5);
      commands.push(command);
      if (command === RUN || command === SET) {
        const raw = field(request.payload, 1, 'bytes');
        assert.equal(raw.at(-1), 0);
        const args = JSON.parse(raw.subarray(0, -1).toString());
        if (command === RUN) {
          assert.equal(args.processId, 123);
          assert.deepEqual(args.initialVars, plan().initialVars);
          send('trainer_ready');
        } else {
          assert.equal(args.name, 'health'); assert.equal(args.value, 1);
          send('trainer_value_response', ack(args.requestId));
          send('trainer_value_request', value('health', 0));
        }
      }
      respond(table([[0, 'bool', true], [4, 'string', command],
        [5, 'string', 'semantic-peer'], [8, 'string', requestId]], 9));
    } else if (request.messageType === 'UnloadPlugin') {
      commands.push('unload'); respond(table([[0, 'bool', true]], 4));
    } else if (request.messageType === 'Disconnect') {
      commands.push('disconnect'); respond(table([[0, 'bool', true]], 3));
    } else assert.fail(`Unexpected fixture RPC ${request.messageType}`);
  });
  const session = createTrainerSession({ connection, plan: plan(), timeoutMs: 10000 });
  assert.equal((await session.start(options)).phase, 'ready');
  await session.setValue('ref:20:health', 1);
  assert.equal(state(session).value, 0);
  assert.equal(state(session).status, 'accepted');
  assert.equal((await session.stop()).phase, 'closed');
  assert.deepEqual(commands, ['load', RUN, SET, STOP, 'unload', 'disconnect']);
});
