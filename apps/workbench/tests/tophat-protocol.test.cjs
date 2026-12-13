'use strict';

const nodeTest = require('node:test');
const test = (name, run) => nodeTest(name, { timeout: 5000 }, run);
const assert = require('node:assert/strict');
const http2 = require('node:http2');
const net = require('node:net');
const { once } = require('node:events');
const {
  createTophatServer, buildBootstrap, wire, GrpcFrameDecoder, ProtocolError,
} = require('../desktop/tophat-protocol.cjs');

// Hand-authored FlatBuffers fixtures: deliberately sparse vtables, no production encoder.
// Layout: vtable=8, root>=32, scalar/reference slots at root+8+8*field.
// Extra padding and explicit defaults exercise interoperable, non-identical encodings.
function fixture(fields, count) {
  const buf = Buffer.alloc(4096);
  const root = Math.max(32, Math.ceil((12 + count * 2) / 8) * 8);
  buf.writeUInt32LE(root, 0);
  buf.writeUInt16LE(4 + count * 2, 8);
  buf.writeUInt16LE(8 + count * 8, 10);
  buf.writeInt32LE(root - 8, root);
  let tail = root + 8 + count * 8;
  for (const [index, type, value] of fields) {
    const slot = root + 8 + index * 8;
    buf.writeUInt16LE(slot - root, 12 + index * 2);
    if (type === 'u64') buf.writeBigUInt64LE(BigInt(value), slot);
    else if (type === 'u32') buf.writeUInt32LE(value, slot);
    else if (type === 'u16') buf.writeUInt16LE(value, slot);
    else if (type === 'i8') buf.writeInt8(value, slot);
    else if (type === 'bool' || type === 'u8') buf[slot] = Number(value);
    else {
      tail = (tail + 3) & ~3;
      const bytes = type === 'string' ? Buffer.from(value) : value;
      buf.writeUInt32LE(tail - slot, slot);
      buf.writeUInt32LE(bytes.length, tail);
      bytes.copy(buf, tail + 4);
      tail += 4 + bytes.length + (type === 'string' ? 1 : 0);
    }
  }
  return buf.subarray(0, tail);
}

// Independent small reader for checking host-generated messages in the peer.
function inspect(buf, index, type) {
  const root = buf.readUInt32LE(0);
  const vt = root - buf.readInt32LE(root);
  const off = 4 + 2 * index < buf.readUInt16LE(vt) ? buf.readUInt16LE(vt + 4 + 2 * index) : 0;
  if (!off) return type === 'u64' ? 0n : null;
  const slot = root + off;
  if (type === 'u64') return buf.readBigUInt64LE(slot);
  if (type === 'u32') return buf.readUInt32LE(slot);
  if (type === 'u16') return buf.readUInt16LE(slot);
  if (type === 'i8') return buf.readInt8(slot);
  if (type === 'bool' || type === 'u8') return buf[slot];
  const start = slot + buf.readUInt32LE(slot);
  const bytes = buf.subarray(start + 4, start + 4 + buf.readUInt32LE(start));
  return type === 'string' ? bytes.toString('utf8') : bytes;
}

function frame(bytes) {
  const head = Buffer.alloc(5);
  head.writeUInt32BE(bytes.length, 1);
  return Buffer.concat([head, bytes]);
}
function message(channel, payload = Buffer.alloc(0), sequence = 0n, source = 'fixture-client') {
  return fixture([[0, 'string', channel], [1, 'bytes', payload], [2, 'u64', sequence], [4, 'string', source]], 6);
}
function response(success = true, fields = [], count = 9) {
  return fixture([[0, 'bool', success], ...fields], count);
}

async function peer(t, options = {}) {
  const server = await createTophatServer({ heartbeatIdleMs: 60000, ...options });
  const client = http2.connect(`http://127.0.0.1:${server.port}`);
  client.on('error', () => {});
  const streams = [];
  t.after(async () => { for (const s of streams) s.destroy(); client.destroy(); await server.close(); });
  const open = (method = 'Session', metadata = {}) => {
    const stream = client.request({ ':method': 'POST', ':path': `/tophat.TophatService/${method}`,
      'content-type': 'application/grpc', te: 'trailers',
      'x-tophat-client-id': 'fixture-client', 'x-tophat-session-id': 'fixture-session', ...metadata });
    stream.on('error', () => {});
    streams.push(stream);
    return stream;
  };
  const stream = open();
  const waiting = server.waitForSession('fixture-client', 1000);
  stream.write(frame(message('register')));
  const session = await waiting;
  const calls = [];
  let handler = () => {};
  const parser = new GrpcFrameDecoder(bytes => {
    const method = inspect(bytes, 0, 'string');
    const payload = inspect(bytes, 1, 'bytes');
    const sequence = inspect(bytes, 2, 'u64');
    calls.push({ method, payload, sequence });
    handler({ method, payload, sequence });
  });
  stream.on('data', b => parser.push(b));
  return { server, client, stream, session, calls, open,
    handle(fn) { handler = fn; },
    reply(call, payload) { stream.write(frame(message('command_response', payload, call.sequence))); },
  };
}

test('current 12.70 bootstrap requires all three local startup keys and one NUL', () => {
  assert.equal(buildBootstrap({ serverPort: 12345, clientId: 'fixture-client', trainerSessionId: 'fixture-session' }).toString(),
    '{"wandPort":12345,"clientId":"fixture-client","trainerSessionId":"fixture-session"}\0');
  for (const options of [{ serverPort: 0 }, { serverPort: 70000 }, { serverPort: 1, clientId: 'bad\0id' },
    { serverPort: 12345, clientId: 'fixture-client' },
    { serverPort: 12345, clientId: 'fixture-client', trainerSessionId: '' }])
    assert.throws(() => buildBootstrap(options));
});

test('canonical independent fixtures decode; encoded commands expose observed slots and NUL JSON', () => {
  const decoded = wire.decodeStream(message('register'));
  assert.equal(decoded.messageType, 'register');
  assert.equal(decoded.source, 'fixture-client');
  assert.equal(decoded.sequenceId, 0n);
  assert.equal(decoded.requiresResponse, false);
  const bytes = wire.encodeCommand({ command: 'fixture_set', args: { name: 'x', value: 1 }, clientId: 'c', requestId: 'r', timeoutMs: 123 });
  assert.equal(inspect(bytes, 0, 'string'), 'fixture_set');
  assert.equal(inspect(bytes, 1, 'bytes').toString(), '{"name":"x","value":1}\0');
  assert.equal(inspect(bytes, 2, 'u8'), 3);
  assert.equal(inspect(bytes, 3, 'u32'), 123);
  assert.equal(inspect(bytes, 4, 'string'), 'c');
  assert.equal(inspect(bytes, 5, 'string'), 'r');
});

test('gRPC decoder accepts fragmented/coalesced messages and rejects truncated/compressed/oversized frames', () => {
  const got = [];
  const decoder = new GrpcFrameDecoder(b => got.push(b), 32);
  const bytes = Buffer.concat([frame(Buffer.from('one')), frame(Buffer.from('two'))]);
  for (const byte of bytes) decoder.push(Buffer.from([byte]));
  decoder.end();
  assert.deepEqual(got.map(b => b.toString()), ['one', 'two']);
  for (const bad of [Buffer.from([1, 0, 0, 0, 0]), Buffer.from([0, 0, 0, 0, 33])])
    assert.throws(() => new GrpcFrameDecoder(() => {}, 32).push(bad), ProtocolError);
  for (const bad of [bytes.subarray(0, 3), bytes.subarray(0, 7)]) {
    const p = new GrpcFrameDecoder(() => {}, 32); p.push(bad);
    assert.throws(() => p.end(), /truncated/i);
  }
});

test('malformed FlatBuffers reject invalid roots, offsets, lengths, UTF-8 and booleans', () => {
  const source = message('register');
  for (let end = 0; end < source.length; end++)
    assert.throws(() => wire.decodeStream(source.subarray(0, end)));
  const badRoot = Buffer.from(source); badRoot.writeUInt32LE(0xffffffff, 0);
  assert.throws(() => wire.decodeStream(badRoot));
  const badBool = fixture([[0, 'string', 'register'], [5, 'u8', 2]], 6);
  assert.throws(() => wire.decodeStream(badBool));
  const badString = message('register'); badString[inspectStringStart(badString, 0)] = 0xff;
  assert.throws(() => wire.decodeStream(badString));
});
function inspectStringStart(b, i) { const root = b.readUInt32LE(0), v = root - b.readInt32LE(root), s = root + b.readUInt16LE(v + 4 + 2 * i); return s + b.readUInt32LE(s) + 4; }

test('actual HTTP2 peer handles plugin load, out-of-order correlation, raw results, events and unload', async t => {
  const p = await peer(t);
  p.handle(call => {
    if (call.method === 'LoadPlugin') {
      assert.equal(inspect(call.payload, 0, 'string'), 'trainerlib');
      assert.equal(inspect(call.payload, 1, 'string'), 'C:\\owned\\fixture.dll');
      p.reply(call, response(true, [[2, 'u64', 42n], [3, 'string', 'trainerlib']], 7));
    }
    if (call.method === 'UnloadPlugin') {
      assert.equal(inspect(call.payload, 0, 'u64'), 42n);
      assert.equal(inspect(call.payload, 1, 'string'), 'trainerlib');
      p.reply(call, response(true, [], 4));
    }
  });
  const loaded = await p.session.loadPlugin('C:\\owned\\fixture.dll');
  assert.equal(loaded.pluginHandle, 42n);
  const a = p.session.executeCommand('fixture_a', { value: 1 }, { requestId: 'a' });
  const b = p.session.executeCommand('fixture_b', {}, { requestId: 'b' });
  await until(() => p.calls.length >= 3);
  const commands = p.calls.filter(c => c.method === 'ExecuteCommand');
  p.reply(commands[1], response(true, [[2, 'bytes', Buffer.from([9])], [4, 'string', 'fixture_b'], [5, 'string', 'fixture-client'], [8, 'string', 'b']]));
  p.reply(commands[0], response(true, [[2, 'bytes', Buffer.from([8])], [8, 'string', 'a']]));
  assert.deepEqual((await a).returnValue, Buffer.from([8]));
  assert.deepEqual((await b).returnValue, Buffer.from([9]));
  const event = new Promise(resolve => p.session.on('trainer_ready', resolve));
  p.stream.write(frame(message('trainer_ready', Buffer.from('engine-event'))));
  assert.equal((await event).toString(), 'engine-event');
  await p.session.unloadPlugin('trainerlib');
});

test('peer errors remain engine errors; no successful effect or readback invented', async t => {
  const p = await peer(t);
  p.handle(call => p.reply(call, response(false, [[1, 'string', 'fixture rejected'], [6, 'u8', 4]])));
  await assert.rejects(p.session.executeCommand('fixture_fail', {}), e => e.code === 'RPC_REJECTED' && e.response.errorCode === 4);
  assert.equal(p.session.connected, true);
});

test('mismatched echoed request ID fences session and rejects all pending calls', async t => {
  const p = await peer(t);
  p.handle(call => p.reply(call, response(true, [[8, 'string', 'wrong']])));
  await assert.rejects(p.session.executeCommand('fixture_set', {}, { requestId: 'right' }), /request.*id/i);
  assert.equal(p.session.connected, false);
});

test('abort before dispatch writes nothing; abort after dispatch closes transport, late reply cannot revive', async t => {
  const p = await peer(t);
  const first = new AbortController(); first.abort();
  await assert.rejects(p.session.executeCommand('fixture_set', {}, { signal: first.signal }));
  assert.equal(p.calls.length, 0);
  const abort = new AbortController();
  const sent = new Promise(resolve => p.handle(resolve));
  const call = p.session.executeCommand('fixture_set', {}, { signal: abort.signal });
  await sent; abort.abort();
  await assert.rejects(call, e => e.code === 'CANCELLED');
  assert.equal(p.session.connected, false);
  await assert.rejects(p.session.executeCommand('fixture_late', {}), /closed|disconnect/i);
});

test('command deadline and pending-map bound prevent unbounded outstanding requests', async t => {
  const p = await peer(t, { maxPendingRequests: 1 });
  const a = p.session.executeCommand('fixture_block', {}, { timeoutMs: 40 });
  await assert.rejects(p.session.executeCommand('fixture_overflow', {}), e => e.code === 'OVERLOADED');
  await assert.rejects(a, e => e.code === 'TIMEOUT');
  assert.equal(p.session.connected, false);
});

test('heartbeat uses observed payload and refuses a wrong echoed sequence', async t => {
  const p = await peer(t, { heartbeatIdleMs: 10, heartbeatTimeoutMs: 200 });
  const ended = new Promise(resolve => p.session.on('disconnect', resolve));
  p.handle(call => {
    assert.equal(call.method, 'Heartbeat');
    assert.ok(inspect(call.payload, 0, 'u64') > 0n);
    p.reply(call, response(true, [[2, 'u32', 999]], 4));
  });
  assert.equal((await ended).code, 'MALFORMED');
  assert.equal(p.session.connected, false);
});

test('wrong auxiliary session/client IDs reject without reaching primary listeners', async t => {
  const p = await peer(t, { registrationTimeoutMs: 40 });
  let count = 0; p.session.on('trainer_ready', () => count++);
  for (const metadata of [{ 'x-tophat-session-id': 'wrong' }, { 'x-tophat-client-id': 'wrong' }]) {
    const aux = p.open('EventsSession', metadata);
    const closed = once(aux, 'close');
    aux.write(frame(message('register')));
    aux.write(frame(message('trainer_ready')));
    await closed;
  }
  assert.equal(count, 0);
  assert.equal(p.session.connected, true);
});

test('auxiliary events route only to matching primary and disconnect closes every stream', async t => {
  const p = await peer(t);
  const aux = p.open('EventsSession');
  const received = new Promise(resolve => p.session.on('trainer_status', resolve));
  aux.write(frame(message('register')));
  aux.write(frame(message('trainer_status', Buffer.from('status'))));
  assert.equal((await received).toString(), 'status');
  p.handle(call => {
    assert.equal(call.method, 'Disconnect');
    p.reply(call, response(true, [], 2));
  });
  const closed = once(aux, 'close');
  await p.session.disconnect();
  await closed;
  assert.equal(p.session.connected, false);
});

test('waits, unregistered streams and server shutdown have bounded lifetimes', async t => {
  const p = await peer(t, { registrationTimeoutMs: 40 });
  await assert.rejects(p.server.waitForSession('absent', 20), e => e.code === 'TIMEOUT');
  const unregistered = p.open();
  await once(unregistered, 'close');
  const wait = p.server.waitForSession('absent', 1000);
  const rejected = assert.rejects(wait, /closed|shut/i);
  await p.server.close();
  await rejected;
  await p.server.close();
});

test('non-loopback listener configuration rejects', async () => {
  for (const host of ['0.0.0.0', 'localhost', '192.0.2.1'])
    await assert.rejects(createTophatServer({ host }), /127\.0\.0\.1/);
});

async function until(predicate) {
  const deadline = Date.now() + 2000;
  while (!predicate()) {
    if (Date.now() > deadline) throw new Error('Fixture condition timed out');
    await new Promise(resolve => setImmediate(resolve));
  }
}

test('early auxiliary registration buffers bounded events until exact primary becomes available', async t => {
  const server = await createTophatServer({ registrationTimeoutMs: 500 });
  const client = http2.connect(`http://127.0.0.1:${server.port}`);
  client.on('error', () => {});
  t.after(async () => { client.destroy(); await server.close(); });
  const open = method => {
    const s = client.request({ ':method': 'POST', ':path': `/tophat.TophatService/${method}`,
      'content-type': 'application/grpc', te: 'trailers',
      'x-tophat-client-id': 'fixture-client', 'x-tophat-session-id': 'early' });
    s.on('error', () => {}); return s;
  };
  const aux = open('EventsSession');
  aux.write(frame(message('register')));
  aux.write(frame(message('trainer_ready', Buffer.from('queued'))));
  await once(aux, 'response');
  const delivered = new Promise(resolve => server.onSession((_id, session) => session.on('trainer_ready', resolve)));
  const primary = open('Session');
  primary.write(frame(message('register')));
  assert.equal((await delivered).toString(), 'queued');
});

test('disconnect response message occupies slot 1 and structured error slot 2', () => {
  const decoded = wire.decodeResponse('Disconnect', response(true, [[1, 'string', 'goodbye']], 3));
  assert.equal(decoded.message, 'goodbye');
  assert.equal(decoded.error, null);
});

test('compressed, oversized and truncated HTTP2 frames close primary and settle pending requests', async t => {
  for (const mode of ['compressed', 'oversized', 'truncated']) await t.test(mode, async sub => {
    const p = await peer(sub, { maxMessageBytes: 1024 });
    const call = p.session.executeCommand('fixture_pending', {});
    const rejected = assert.rejects(call, e => ['MALFORMED', 'OVERSIZED'].includes(e.code));
    const bad = mode === 'compressed' ? Buffer.from([1, 0, 0, 0, 0]) :
      mode === 'oversized' ? Buffer.from([0, 0, 0, 4, 1]) : Buffer.from([0, 0]);
    if (mode === 'truncated') p.stream.end(bad); else p.stream.write(bad);
    await rejected;
    assert.equal(p.session.connected, false);
  });
});

test('unknown response IDs and mismatched echoed client/command IDs cannot settle a call', async t => {
  for (const mismatch of ['sequence', 'clientId', 'command']) await t.test(mismatch, async sub => {
    const p = await peer(sub);
    p.handle(call => {
      if (mismatch === 'sequence') p.stream.write(frame(message('command_response', response(), call.sequence + 99n)));
      else p.reply(call, response(true, [[mismatch === 'clientId' ? 5 : 4, 'string', 'wrong']]));
    });
    await assert.rejects(p.session.executeCommand('fixture_set', {}), e => e.code === 'MALFORMED');
    assert.equal(p.session.connected, false);
  });
});

test('successful heartbeat keeps session live; failed first beat closes within budget', async t => {
  await t.test('success', async sub => {
    const p = await peer(sub, { heartbeatIdleMs: 10, heartbeatTimeoutMs: 50 });
    let beats = 0;
    const ready = new Promise((resolve, reject) => {
      p.session.on('disconnect', reject);
      p.handle(call => {
        const sequence = inspect(call.payload, 1, 'u32') ?? 0;
        p.reply(call, response(true, [[2, 'u32', sequence]], 4));
        if (++beats === 2) resolve();
      });
    });
    await ready; assert.equal(p.session.connected, true);
  });
  await t.test('stall', async sub => {
    const p = await peer(sub, { heartbeatIdleMs: 10, heartbeatTimeoutMs: 20, firstBeatTimeoutMs: 40 });
    const error = await new Promise(resolve => p.session.on('disconnect', resolve));
    assert.equal(error.code, 'TIMEOUT');
    assert.equal(p.session.connected, false);
  });
});

test('command progress supersedes stalled heartbeat; its late response cannot retire live session', async t => {
  // The stalled first probe's deadline (firstBeat) still expires inside the
  // wait below. Live heartbeats keep flowing during it, so their own deadline
  // must exceed scheduler stalls: at 35 ms a single 50 ms stall on a saturated
  // machine closed the session with TIMEOUT (2026-11-30), not this guard.
  const p = await peer(t, { heartbeatIdleMs: 10, heartbeatTimeoutMs: 1000, firstBeatTimeoutMs: 300 });
  let heartbeat;
  const probed = new Promise((resolve, reject) => { p.session.on('disconnect', reject); p.handle(call => {
    if (call.method === 'Heartbeat' && !heartbeat) { heartbeat = call; resolve(); }
    else if (call.method === 'Heartbeat') p.reply(call, response(true, [[2, 'u32', inspect(call.payload, 1, 'u32') ?? 0]], 4));
    else p.reply(call, response());
  }); });
  await probed;
  await p.session.executeCommand('fixture_progress', {});
  await new Promise(resolve => setTimeout(resolve, 400));
  p.reply(heartbeat, response(true, [[2, 'u32', inspect(heartbeat.payload, 1, 'u32') ?? 0]], 4));
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(p.session.connected, true);
});

test('HTTP2 cancellation settles pending calls and shutdown remains idempotent', async t => {
  const p = await peer(t);
  const call = p.session.executeCommand('fixture_pending', {});
  const rejected = assert.rejects(call, e => e.code === 'DISCONNECTED');
  p.stream.close(http2.constants.NGHTTP2_CANCEL);
  await rejected;
  assert.equal(p.session.connected, false);
  await p.server.close(); await p.server.close();
});

test('outgoing flow-control pressure is bounded before pending-map exhaustion', async t => {
  const p = await peer(t, { maxMessageBytes: 16384, maxPendingRequests: 64 });
  await new Promise((resolve, reject) => p.client.settings({ initialWindowSize: 0 }, error => error ? reject(error) : resolve()));
  const calls = Array.from({ length: 12 }, () => p.session.executeCommand('fixture_large', { value: 'x'.repeat(8192) }).catch(e => e));
  await p.server.close();
  const results = await Promise.all(calls);
  assert.ok(results.some(result => result.code === 'OVERLOADED'));
  assert.ok(results.every(result => ['OVERLOADED', 'DISCONNECTED'].includes(result.code)));
});

test('HTTP2 transport PING is acknowledged independently from application RPC', async t => {
  const p = await peer(t, { transportPingMs: 10, transportPingTimeoutMs: 100 });
  const ping = await once(p.client, 'ping');
  assert.equal(ping[0].length, 8);
  assert.equal(p.session.connected, true);
});

test('unresponsive HTTP2 transport expires even without an application stream', async t => {
  const server = await createTophatServer({ transportPingMs: 10, transportPingTimeoutMs: 20 });
  const socket = net.connect(server.port, '127.0.0.1');
  socket.on('error', () => {});
  socket.on('data', () => {}); // Deliberately never acknowledges PING.
  t.after(async () => { socket.destroy(); await server.close(); });
  socket.write(Buffer.concat([Buffer.from('PRI * HTTP/2.0\r\n\r\nSM\r\n\r\n'), Buffer.from([0, 0, 0, 4, 0, 0, 0, 0, 0])]));
  await once(socket, 'close');
});

test('literal sparse canonical fixture and signed forward vtable offsets decode without builder assumptions', () => {
  const canonical = Buffer.from('0c0000000600080004000000080000000400000008000000726567697374657200', 'hex');
  assert.equal(wire.decodeStream(canonical).messageType, 'register');
  const sharedForwardVtable = Buffer.from('04000000f8ffffff0c000000060008000400000008000000726567697374657200', 'hex');
  assert.equal(wire.decodeStream(sharedForwardVtable).messageType, 'register');
  assert.throws(() => wire.encodeStream({ sequenceId: 2n ** 64n }));
  assert.throws(() => wire.encodeStream({ sequenceId: Number.MAX_SAFE_INTEGER + 1 }));
});

test('structured service error parses observed nested fields and preserves default severity', () => {
  const error = fixture([[0, 'u32', 1001], [3, 'string', 'fixture native error'], [11, 'u32', 5]], 14);
  const top = response(false, [], 9);
  const joined = Buffer.concat([top, error]);
  const root = joined.readUInt32LE(0);
  const vtable = root - joined.readInt32LE(root);
  const slot = root + 8 + 7 * 8;
  joined.writeUInt16LE(slot - root, vtable + 4 + 7 * 2);
  joined.writeUInt32LE(top.length + error.readUInt32LE(0) - slot, slot);
  const decoded = wire.decodeResponse('ExecuteCommand', joined);
  assert.equal(decoded.success, false);
  assert.equal(decoded.error.message, 'fixture native error');
  assert.equal(decoded.error.code, 1001);
  assert.equal(decoded.error.nativeExceptionCode, 5);
  assert.equal(decoded.error.severity, 2);
});

test('bad AbortSignal cannot leak pending slots; listener unsubscribe stays idempotent', async t => {
  const p = await peer(t, { maxPendingRequests: 1 });
  await assert.rejects(p.session.executeCommand('fixture_set', {}, { signal: {} }), TypeError);
  p.handle(call => p.reply(call, response()));
  await p.session.executeCommand('fixture_set', {});
  const old = p.session.on('fixture_event', () => {});
  old();
  let observed = 0;
  p.session.on('fixture_event', () => observed++);
  old();
  p.stream.write(frame(message('fixture_event')));
  await until(() => observed === 1);
});

test('unsupported gRPC paths close with explicit status instead of leaving half-open requests', async t => {
  const p = await peer(t);
  const unknown = p.open('NotAMethod');
  const headers = await once(unknown, 'response');
  assert.equal(headers[0]['grpc-status'], '12');
  await once(unknown, 'close');
});

test('rejected duplicate auxiliary stream cannot deliver messages coalesced behind its registration', async t => {
  const p = await peer(t);
  const first = p.open('EventsSession');
  first.write(frame(message('register')));
  await once(first, 'response');
  let received = 0;
  p.session.on('trainer_ready', () => received++);
  const duplicate = p.open('EventsSession');
  const closed = once(duplicate, 'close');
  duplicate.write(Buffer.concat([frame(message('register')), frame(message('trainer_ready'))]));
  await closed;
  assert.equal(received, 0);
  assert.equal(p.session.connected, true);
});

test('wire peer cannot spoof a local disconnect event while keeping session live', async t => {
  const p = await peer(t);
  const ended = new Promise(resolve => p.session.on('disconnect', resolve));
  p.stream.write(frame(message('disconnect', Buffer.from('spoof'))));
  const error = await ended;
  assert.equal(error.code, 'MALFORMED');
  assert.equal(p.session.connected, false);
});

test('current 12.70 eleven-field stream schema interoperates with an independent fixture', () => {
  const values = { messageType: 'trainer_ready', payload: Buffer.from([1, 2]), sequenceId: 9007199254740993n,
    timestamp: 42n, source: 'fixture-client', requiresResponse: false, traceparent: 'trace-parent',
    tracestate: 'trace-state', trainerSessionId: 'trainer-session', operationId: 'operation-id',
    sessionTraceparent: 'session-trace-parent' };
  const fields = Object.values(values).map((value, slot) => [slot,
    slot === 1 ? 'bytes' : slot === 2 || slot === 3 ? 'u64' : slot === 5 ? 'bool' : 'string', value]);
  assert.deepEqual(wire.decodeStream(fixture(fields, 11)), values);
  const encoded = wire.encodeStream(values);
  for (const [slot, type, value] of fields)
    assert.deepEqual(inspect(encoded, slot, type), type === 'bool' ? Number(value) : value);
});

test('current stream session and operation context reaches internal event listeners without telemetry I/O', async t => {
  const p = await peer(t);
  const received = new Promise(resolve => p.session.on('trainer_ready', (...args) => resolve(args)));
  p.stream.write(frame(fixture([[0, 'string', 'trainer_ready'], [1, 'bytes', Buffer.from('ready')],
    [2, 'u64', 9007199254740993n], [3, 'u64', 42n], [4, 'string', 'fixture-client'],
    [6, 'string', 'trace-parent'], [7, 'string', 'trace-state'], [8, 'string', 'trainer-session'],
    [9, 'string', 'operation-id'], [10, 'string', 'session-trace-parent']], 11)));
  const [payload, sequenceId, metadata] = await received;
  assert.equal(payload.toString(), 'ready');
  assert.equal(sequenceId, 9007199254740993n);
  assert.deepEqual(metadata, { source: 'fixture-client', timestamp: 42n, traceparent: 'trace-parent',
    tracestate: 'trace-state', trainerSessionId: 'trainer-session', operationId: 'operation-id',
    sessionTraceparent: 'session-trace-parent' });
});

test('current 12.70 thirty-one-field error preserves terminal flags and extended diagnostics', () => {
  const error = fixture([[0, 'u32', 2006], [1, 'i8', -1], [3, 'string', 'fixture terminal failure'],
    [14, 'string', 'error-id'], [15, 'u16', 2], [16, 'string', 'PluginEntryThrew'],
    [17, 'string', 'native'], [18, 'string', 'exception'], [19, 'bool', true],
    [20, 'bool', false], [21, 'bool', true], [22, 'bool', false], [23, 'bool', true],
    [24, 'bool', true], [25, 'u8', 8], [27, 'string', 'fixture-stack-capture'],
    [28, 'string', 'fixture-stack-status'], [29, 'string', 'trace-origin'], [30, 'i8', 1]], 31);
  const top = response(false, [], 9);
  const joined = Buffer.concat([top, error]);
  const root = joined.readUInt32LE(0);
  const vt = root - joined.readInt32LE(root);
  const slot = root + 8 + 7 * 8;
  joined.writeUInt16LE(slot - root, vt + 4 + 7 * 2);
  joined.writeUInt32LE(top.length + error.readUInt32LE(0) - slot, slot);
  const decoded = wire.decodeResponse('ExecuteCommand', joined).error;
  assert.equal(decoded.category, -1);
  assert.equal(decoded.errorId, 'error-id');
  assert.equal(decoded.schemaVersion, 2);
  assert.equal(decoded.codeName, 'PluginEntryThrew');
  assert.equal(decoded.domain, 'native');
  assert.equal(decoded.kind, 'exception');
  assert.equal(decoded.handled, true);
  assert.equal(decoded.expected, false);
  assert.equal(decoded.reportable, true);
  assert.equal(decoded.retryable, false);
  assert.equal(decoded.terminal, true);
  assert.equal(decoded.exceptionEscaped, true);
  assert.equal(decoded.pointerSize, 8);
  assert.equal(decoded.nativeFault, null);
  assert.equal(decoded.stackCapture, 'fixture-stack-capture');
  assert.equal(decoded.stackStatus, 'fixture-stack-status');
  assert.equal(decoded.originTraceparent, 'trace-origin');
  assert.equal(decoded.impact, 1);
});

test('metadata-bound auxiliary streams deliver first event without a register payload', async t => {
  for (const role of ['EventsSession', 'TelemetrySession']) await t.test(role, async sub => {
    const p = await peer(sub);
    const aux = p.open(role);
    const delivered = new Promise((resolve, reject) => {
      p.session.on('trainer_ready', resolve);
      aux.on('close', () => reject(new Error('Auxiliary stream closed before delivering metadata-bound event')));
    });
    // Event source names the emitter, not the client identity in HTTP2 metadata.
    aux.write(frame(message('trainer_ready', Buffer.from('ready'), 7n, 'trainerlib')));
    assert.equal((await delivered).toString(), 'ready');
    assert.equal(p.session.connected, true);
  });
});

test('metadata-bound idle auxiliary stream survives registration deadline without body registration', async t => {
  const p = await peer(t, { registrationTimeoutMs: 20 });
  const aux = p.open('EventsSession');
  await once(aux, 'response');
  await new Promise(resolve => setTimeout(resolve, 60));
  assert.equal(aux.destroyed, false, 'Valid metadata already established the auxiliary binding');
  const delivered = new Promise(resolve => p.session.on('trainer_ready', resolve));
  aux.write(frame(message('trainer_ready', Buffer.from('late-ready'), 1n, 'trainerlib')));
  assert.equal((await delivered).toString(), 'late-ready');
});

test('early metadata-bound auxiliary event queues without register until exact primary is available', async t => {
  const server = await createTophatServer({ registrationTimeoutMs: 500 });
  const client = http2.connect(`http://127.0.0.1:${server.port}`);
  client.on('error', () => {});
  t.after(async () => { client.destroy(); await server.close(); });
  const open = method => {
    const stream = client.request({ ':method': 'POST', ':path': `/tophat.TophatService/${method}`,
      'content-type': 'application/grpc', te: 'trailers',
      'x-tophat-client-id': 'fixture-client', 'x-tophat-session-id': 'early-metadata' });
    stream.on('error', () => {});
    return stream;
  };
  const aux = open('EventsSession');
  const delivered = new Promise((resolve, reject) => {
    server.onSession((_id, session) => session.on('trainer_ready', resolve));
    aux.on('close', () => reject(new Error('Early metadata-bound event was dropped')));
  });
  delivered.catch(() => {});
  aux.write(frame(message('trainer_ready', Buffer.from('queued-no-register'), 9n, 'trainerlib')));
  await once(aux, 'response');
  const primary = open('Session');
  primary.write(frame(message('register')));
  assert.equal((await delivered).toString(), 'queued-no-register');
});

test('auxiliary register markers are optional metadata-bound no-ops and never rebind the route', async t => {
  const p = await peer(t);
  const aux = p.open('EventsSession');
  const delivered = new Promise((resolve, reject) => {
    p.session.on('trainer_ready', resolve);
    aux.on('close', () => reject(new Error('Optional auxiliary register marker closed valid route')));
  });
  aux.write(Buffer.concat([
    frame(message('register', Buffer.alloc(0), 17n, 'native-emitter')),
    frame(message('register', Buffer.alloc(0), 18n, 'native-emitter')),
    frame(message('trainer_ready', Buffer.from('bound'), 19n, 'trainerlib')),
  ]));
  assert.equal((await delivered).toString(), 'bound');
  assert.equal(p.session.clientId, 'fixture-client');
  assert.equal(p.session.sessionId, 'fixture-session');
});

test('omitted-register auxiliary metadata remains mandatory and exact', async t => {
  for (const metadata of [
    { 'x-tophat-client-id': undefined },
    { 'x-tophat-session-id': undefined },
    { 'x-tophat-client-id': 'wrong' },
    { 'x-tophat-session-id': 'wrong' },
    { 'x-tophat-client-id': 'bad/id' },
  ]) await t.test(JSON.stringify(metadata), async sub => {
    const p = await peer(sub, { registrationTimeoutMs: 40 });
    let received = 0;
    p.session.on('trainer_ready', () => received++);
    const aux = p.open('EventsSession', metadata);
    const closed = once(aux, 'close');
    aux.write(frame(message('trainer_ready', Buffer.from('untrusted'), 1n, 'fixture-client')));
    await closed;
    assert.equal(received, 0);
    assert.equal(p.session.connected, true);
  });
});

test('early omitted-register auxiliary cannot attach to a future primary with a different client', async t => {
  const p = await peer(t);
  const metadata = { 'x-tophat-client-id': 'pending-client', 'x-tophat-session-id': 'pending-session' };
  const aux = p.open('EventsSession', { ...metadata, 'x-tophat-client-id': 'wrong-client' });
  const closed = once(aux, 'close');
  aux.write(frame(message('trainer_ready', Buffer.from('untrusted'))));
  await once(aux, 'response');
  let received = 0;
  p.server.onSession((_id, session) => session.on('trainer_ready', () => received++));
  const waiting = p.server.waitForSession('pending-client', 1000);
  const primary = p.open('Session', metadata);
  primary.write(frame(message('register', Buffer.alloc(0), 0n, 'pending-client')));
  const session = await waiting;
  await closed;
  assert.equal(received, 0);
  assert.equal(session.connected, true);
});

test('early omitted-register auxiliary queues retain count and byte bounds', async t => {
  for (const limit of ['count', 'bytes']) await t.test(limit, async sub => {
    const p = await peer(sub, limit === 'bytes' ? { maxMessageBytes: 1024 } : {});
    const metadata = { 'x-tophat-client-id': 'pending-client', 'x-tophat-session-id': 'pending-session' };
    const aux = p.open('EventsSession', metadata);
    const closed = once(aux, 'close');
    const event = frame(message('trainer_ready', Buffer.alloc(limit === 'bytes' ? 600 : 1)));
    assert.ok(event.length - 5 <= (limit === 'bytes' ? 1024 : 4 * 1024 * 1024));
    aux.write(Buffer.concat(Array.from({ length: limit === 'count' ? 129 : 2 }, () => event)));
    await closed;
    let received = 0;
    p.server.onSession((_id, session) => session.on('trainer_ready', () => received++));
    const waiting = p.server.waitForSession('pending-client', 1000);
    const primary = p.open('Session', metadata);
    primary.write(frame(message('register', Buffer.alloc(0), 0n, 'pending-client')));
    assert.equal((await waiting).connected, true);
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(received, 0, 'Rejected early queue must never reach a later primary');
    assert.equal(p.session.connected, true);
  });
});

test('primary metadata alone still cannot replace the required register payload', async t => {
  const p = await peer(t);
  let sessions = 0;
  p.server.onSession(() => sessions++);
  const primary = p.open('Session', { 'x-tophat-client-id': 'other-client', 'x-tophat-session-id': 'other-session' });
  const closed = once(primary, 'close');
  primary.write(frame(message('trainer_ready', Buffer.from('invalid-primary'), 0n, 'other-client')));
  await closed;
  assert.equal(sessions, 0);
  assert.equal(p.session.connected, true);
});
