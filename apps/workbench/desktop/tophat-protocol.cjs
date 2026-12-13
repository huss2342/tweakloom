'use strict';

// Independent interoperability implementation from observed field layouts.
// This module only hosts a local control transport. RPC success is an engine
// report, never proof of a game effect, restoration, entitlement, or safe DLL.
const http2 = require('node:http2');
const { performance } = require('node:perf_hooks');
const { randomUUID } = require('node:crypto');

const SERVICE = '/tophat.TophatService/';
const MAX_MESSAGE_BYTES = 4 * 1024 * 1024;
const MAX_TEXT_BYTES = 64 * 1024;
const utf8 = new TextDecoder('utf-8', { fatal: true });

class ProtocolError extends Error {
  constructor(code, message, response) {
    super(message);
    this.name = 'ProtocolError';
    this.code = code;
    if (response !== undefined) this.response = response;
  }
}
const fail = (code, message) => new ProtocolError(code, message);
const malformed = message => fail('MALFORMED', message);
const align = (n, width) => Math.ceil(n / width) * width;
const fieldWidth = type => type === 'u64' ? 8 : type === 'u16' ? 2 :
  type === 'u8' || type === 'i8' || type === 'bool' ? 1 : 4;

// Entries correspond to installed 12.70 FlatBuffers field numbers and defaults.
// Its JS advertises service 2.5.0/plugin 1.2.0; service DLL resource is 2.6.0.0.
// Static schema agreement does not establish native binary interoperability.
const STREAM = [
  ['messageType', 'string'], ['payload', 'bytes'], ['sequenceId', 'u64'],
  ['timestamp', 'u64'], ['source', 'string'], ['requiresResponse', 'bool'],
  ['traceparent', 'string'], ['tracestate', 'string'], ['trainerSessionId', 'string'],
  ['operationId', 'string'], ['sessionTraceparent', 'string'],
];
const COMMAND = [
  ['command', 'string'], ['parameters', 'bytes'], ['returnType', 'u8'],
  ['timeoutMs', 'u32', 5000], ['clientId', 'string'], ['requestId', 'string'],
];
const ERROR = [
  ['code', 'u32'], ['category', 'i8'], ['severity', 'i8', 2], ['message', 'string'],
  ['detail', 'string'], ['location', 'opaque'], ['stackTrace', 'bytes'],
  ['modules', 'opaque'], ['command', 'string'], ['threadId', 'u32'],
  ['timestampMs', 'u64'], ['nativeExceptionCode', 'u32'], ['win32LastError', 'u32'], ['requestId', 'string'],
  ['errorId', 'string'], ['schemaVersion', 'u16'], ['codeName', 'string'], ['domain', 'string'],
  ['kind', 'string'], ['handled', 'bool'], ['expected', 'bool'], ['reportable', 'bool'],
  ['retryable', 'bool'], ['terminal', 'bool'], ['exceptionEscaped', 'bool'], ['pointerSize', 'u8'],
  ['nativeFault', 'opaque'], ['stackCapture', 'string'], ['stackStatus', 'string'],
  ['originTraceparent', 'string'], ['impact', 'i8'],
];
const RESPONSES = {
  LoadPlugin: [['success', 'bool'], ['errorMessage', 'string'], ['pluginHandle', 'u64'],
    ['pluginName', 'string'], ['pluginPath', 'string'], ['loadTimeMs', 'u64'], ['error', ERROR]],
  UnloadPlugin: [['success', 'bool'], ['errorMessage', 'string'], ['pluginName', 'string'], ['error', ERROR]],
  ExecuteCommand: [['success', 'bool'], ['errorMessage', 'string'], ['returnValue', 'bytes'],
    ['handledByPlugin', 'string'], ['command', 'string'], ['clientId', 'string'],
    ['errorCode', 'u8'], ['error', ERROR], ['requestId', 'string']],
  Heartbeat: [['success', 'bool'], ['serverTimestamp', 'u64'], ['sequenceNumber', 'u32'], ['error', ERROR]],
  Disconnect: [['success', 'bool'], ['message', 'string'], ['error', ERROR]],
};

function boundedInteger(value, min, max, label) {
  if (!Number.isSafeInteger(value) || value < min || value > max)
    throw new TypeError(`${label} must be an integer in ${min}..${max}`);
  return value;
}
function textValue(value, label, max = MAX_TEXT_BYTES) {
  if (typeof value !== 'string' || value.includes('\0') || Buffer.byteLength(value) > max)
    throw new TypeError(`Invalid ${label}`);
  return value;
}
function identity(value, label) {
  textValue(value, label, 128);
  if (!/^[A-Za-z0-9_.:-]+$/.test(value)) throw new TypeError(`Invalid ${label}`);
  return value;
}
function validateSignal(signal) {
  if (signal !== undefined && !(signal instanceof AbortSignal)) throw new TypeError('Expected AbortSignal');
}
function uint64(value) {
  if (typeof value === 'number' && !Number.isSafeInteger(value)) throw new TypeError('Unsafe uint64');
  const n = BigInt(value);
  if (n < 0n || n > 0xffffffffffffffffn) throw new TypeError('Invalid uint64');
  return n;
}

// Forward allocation is valid FlatBuffers: each relative object/vector/string
// reference points forward; a signed table offset locates its preceding vtable.
// No proprietary builder/runtime code is included.
function encodeTable(schema, values, maxBytes = MAX_MESSAGE_BYTES) {
  const vtable = 8;
  const root = align(vtable + 4 + 2 * schema.length, 8);
  let cursor = 4;
  const slots = schema.map(([, type]) => {
    const width = fieldWidth(type);
    cursor = align(cursor, width);
    const offset = cursor; cursor += width;
    return offset;
  });
  const objectSize = align(cursor, 8);
  let tail = root + objectSize;
  const extras = new Map();
  for (const [i, [name, type]] of schema.entries()) {
    const value = values[name];
    if (value === undefined || value === null) continue;
    if (type === 'string' || type === 'bytes') {
      const bytes = type === 'string' ? Buffer.from(textValue(value, name), 'utf8') : value;
      if (!(bytes instanceof Uint8Array)) throw new TypeError(`Invalid ${name} bytes`);
      tail = align(tail, 4);
      extras.set(i, { bytes, start: tail });
      tail += 4 + bytes.length + (type === 'string' ? 1 : 0);
      if (tail > maxBytes) throw fail('OVERSIZED', 'FlatBuffer exceeds message limit');
    }
  }
  if (tail > maxBytes) throw fail('OVERSIZED', 'FlatBuffer exceeds message limit');
  const out = Buffer.alloc(tail);
  out.writeUInt32LE(root, 0);
  out.writeUInt16LE(4 + 2 * schema.length, vtable);
  out.writeUInt16LE(objectSize, vtable + 2);
  out.writeInt32LE(root - vtable, root);
  for (const [i, [name, type]] of schema.entries()) {
    const value = values[name];
    if (value === undefined || value === null) continue;
    const slot = root + slots[i];
    out.writeUInt16LE(slots[i], vtable + 4 + 2 * i);
    if (extras.has(i)) {
      const { bytes, start } = extras.get(i);
      out.writeUInt32LE(start - slot, slot);
      out.writeUInt32LE(bytes.length, start);
      out.set(bytes, start + 4);
    } else if (type === 'u64') out.writeBigUInt64LE(uint64(value), slot);
    else if (type === 'u32') out.writeUInt32LE(boundedInteger(value, 0, 0xffffffff, name), slot);
    else if (type === 'u16') out.writeUInt16LE(boundedInteger(value, 0, 0xffff, name), slot);
    else if (type === 'u8') out[slot] = boundedInteger(value, 0, 255, name);
    else if (type === 'i8') out.writeInt8(boundedInteger(value, -128, 127, name), slot);
    else if (type === 'bool') {
      if (typeof value !== 'boolean') throw new TypeError(`Invalid ${name}`);
      out[slot] = Number(value);
    } else throw new TypeError('Unsupported encoding schema');
  }
  return out;
}

function decodeTable(input, schema, rootPosition) {
  if (!(input instanceof Uint8Array)) throw malformed('Expected FlatBuffer bytes');
  const b = Buffer.from(input.buffer, input.byteOffset, input.byteLength);
  if (b.length > MAX_MESSAGE_BYTES) throw fail('OVERSIZED', 'FlatBuffer exceeds message limit');
  const range = (pos, size) => {
    if (!Number.isSafeInteger(pos) || pos < 0 || size < 0 || pos + size > b.length)
      throw malformed('Truncated or out-of-range FlatBuffer');
  };
  range(0, 4);
  const root = rootPosition ?? b.readUInt32LE(0);
  range(root, 4);
  if (root < 4 || root % 4) throw malformed('Invalid FlatBuffer table position');
  const delta = b.readInt32LE(root);
  if (!delta) throw malformed('Invalid FlatBuffer vtable offset');
  const vt = root - delta;
  range(vt, 4);
  const vtSize = b.readUInt16LE(vt), objectSize = b.readUInt16LE(vt + 2);
  if (vtSize < 4 || vtSize % 2 || objectSize < 4) throw malformed('Invalid FlatBuffer table size');
  range(vt, vtSize); range(root, objectSize);
  const result = {};
  for (const [i, [name, type, fallback]] of schema.entries()) {
    const entry = 4 + i * 2;
    const off = entry < vtSize ? b.readUInt16LE(vt + entry) : 0;
    if (!off) {
      result[name] = fallback ?? (type === 'bool' ? false : type === 'u64' ? 0n :
        ['u32', 'u16', 'u8', 'i8'].includes(type) ? 0 : type === 'bytes' ? Buffer.alloc(0) : null);
      continue;
    }
    const width = fieldWidth(type);
    if (off < 4 || off + width > objectSize) throw malformed('Invalid FlatBuffer field offset');
    const slot = root + off;
    range(slot, width);
    if (slot % width) throw malformed('Misaligned FlatBuffer field');
    if (type === 'u64') result[name] = b.readBigUInt64LE(slot);
    else if (type === 'u32') result[name] = b.readUInt32LE(slot);
    else if (type === 'u16') result[name] = b.readUInt16LE(slot);
    else if (type === 'u8') result[name] = b[slot];
    else if (type === 'i8') result[name] = b.readInt8(slot);
    else if (type === 'bool') {
      if (b[slot] > 1) throw malformed('Invalid FlatBuffer boolean');
      result[name] = Boolean(b[slot]);
    } else {
      const relative = b.readUInt32LE(slot);
      if (relative < 4) throw malformed('Invalid FlatBuffer reference');
      const start = slot + relative;
      range(start, 4);
      if (start % 4) throw malformed('Misaligned FlatBuffer reference');
      if (Array.isArray(type)) result[name] = decodeTable(b, type, start);
      else if (type === 'opaque') result[name] = null; // Not interpreted or forwarded.
      else {
        const size = b.readUInt32LE(start);
        range(start + 4, size + (type === 'string' ? 1 : 0));
        if (type === 'string') {
          if (size > MAX_TEXT_BYTES || b[start + 4 + size] !== 0) throw malformed('Invalid FlatBuffer string');
          try { result[name] = utf8.decode(b.subarray(start + 4, start + 4 + size)); }
          catch { throw malformed('Invalid FlatBuffer UTF-8'); }
          if (result[name].includes('\0')) throw malformed('Embedded NUL in FlatBuffer string');
        } else result[name] = Buffer.from(b.subarray(start + 4, start + 4 + size));
      }
    }
  }
  return result;
}

function encodeCommand({ command, args, clientId, requestId, timeoutMs = 5000 }) {
  textValue(command, 'command', 256);
  if (!command) throw new TypeError('Command cannot be empty');
  identity(clientId, 'clientId');
  if (requestId !== undefined) identity(requestId, 'requestId');
  let parameters;
  if (args !== undefined) {
    const json = JSON.stringify(args, (_key, value) => {
      if (typeof value === 'number' && !Number.isFinite(value)) throw new TypeError('Non-finite command argument');
      return value;
    });
    if (json === undefined || Buffer.byteLength(json) > MAX_MESSAGE_BYTES - 4096)
      throw fail('OVERSIZED', 'Invalid or oversized command arguments');
    parameters = Buffer.from(json + '\0', 'utf8');
  }
  return encodeTable(COMMAND, { command, parameters, returnType: 3, timeoutMs, clientId, requestId });
}
const wire = Object.freeze({
  encodeStream: values => encodeTable(STREAM, values),
  decodeStream: bytes => decodeTable(bytes, STREAM),
  encodeCommand,
  decodeResponse(method, bytes) {
    if (!Object.hasOwn(RESPONSES, method)) throw new TypeError('Unknown response method');
    return decodeTable(bytes, RESPONSES[method]);
  },
});

// The vendored tophat service reads its loopback port under this exact key (current installed serializer); it is a wire constant, not a product name.
const BOOTSTRAP_PORT_KEY = 'wandPort';
function buildBootstrap({ serverPort, clientId, trainerSessionId }) {
  boundedInteger(serverPort, 1, 65535, 'serverPort');
  identity(clientId, 'clientId');
  // Bind this API to the current installed 12.70 serializer. Historical 12.69
  // two-key bootstrap is comparison evidence, not the selected runtime profile.
  identity(trainerSessionId, 'trainerSessionId');
  return Buffer.from(JSON.stringify({ [BOOTSTRAP_PORT_KEY]: serverPort, clientId, trainerSessionId }) + '\0', 'utf8');
}

class GrpcFrameDecoder {
  constructor(onMessage, maxBytes = MAX_MESSAGE_BYTES) {
    if (typeof onMessage !== 'function') throw new TypeError('onMessage must be a function');
    this.onMessage = onMessage;
    this.maxBytes = boundedInteger(maxBytes, 1, MAX_MESSAGE_BYTES, 'maxBytes');
    this.header = Buffer.alloc(5); this.headerUsed = 0;
    this.body = null; this.bodyUsed = 0; this.ended = false;
  }
  push(input) {
    if (this.ended) throw malformed('gRPC decoder is closed');
    if (!(input instanceof Uint8Array)) throw new TypeError('Expected frame bytes');
    let offset = 0;
    try {
      while (offset < input.length) {
        if (!this.body) {
          const size = Math.min(5 - this.headerUsed, input.length - offset);
          this.header.set(input.subarray(offset, offset + size), this.headerUsed);
          this.headerUsed += size; offset += size;
          if (this.headerUsed < 5) continue;
          if (this.header[0] !== 0) throw malformed('Compressed gRPC frames are unsupported');
          const length = this.header.readUInt32BE(1);
          if (length > this.maxBytes) throw fail('OVERSIZED', 'gRPC frame exceeds message limit');
          this.body = Buffer.alloc(length); this.bodyUsed = 0;
        }
        const size = Math.min(this.body.length - this.bodyUsed, input.length - offset);
        this.body.set(input.subarray(offset, offset + size), this.bodyUsed);
        this.bodyUsed += size; offset += size;
        if (this.bodyUsed === this.body.length) {
          const body = this.body;
          this.body = null; this.headerUsed = 0;
          this.onMessage(body);
        }
      }
    } catch (error) { this.ended = true; this.body = null; throw error; }
  }
  end() {
    if (this.ended) return;
    this.ended = true;
    if (this.headerUsed || this.body) throw malformed('Truncated gRPC frame');
  }
}
function grpcFrame(bytes) {
  const out = Buffer.alloc(5 + bytes.length);
  out.writeUInt32BE(bytes.length, 1); out.set(bytes, 5);
  return out;
}

function subscribers() {
  const callbacks = new Map();
  return {
    on(name, callback) {
      textValue(name, 'event', 256);
      if (typeof callback !== 'function') throw new TypeError('Expected callback');
      if ([...callbacks.values()].reduce((n, s) => n + s.size, 0) >= 128) throw fail('OVERLOADED', 'Too many listeners');
      if (!callbacks.has(name)) callbacks.set(name, new Set());
      const set = callbacks.get(name); set.add(callback);
      return () => { set.delete(callback); if (!set.size && callbacks.get(name) === set) callbacks.delete(name); };
    },
    emit(name, ...args) {
      for (const fn of [...(callbacks.get(name) ?? [])]) {
        try { Promise.resolve(fn(...args)).catch(() => {}); } catch { /* Callbacks cannot break transport cleanup. */ }
      }
    },
    clear() { callbacks.clear(); },
  };
}

/**
 * Host-only, insecure gRPC on literal IPv4 loopback. No endpoint selection or
 * native loading occurs here. Callers own artifact admission and cleanup proof.
 *
 * session.loadPlugin(path, name='trainerlib', options={signal,timeoutMs})
 * session.unloadPlugin(name='trainerlib', options)
 * session.executeCommand(command, args, {signal,timeoutMs,requestId})
 * session.on(channel, (payload, sequenceId, metadata) => {}) -> unsubscribe
 * session.disconnect() -> acknowledged Disconnect response, always retires link
 *
 * Calls are NOT safe to retry. A timeout/abort after dispatch closes the link
 * and rejects all pending calls; it does not cancel foreign effects or restore.
 */
async function createTophatServer(options = {}) {
  if ((options.host ?? '127.0.0.1') !== '127.0.0.1') throw new TypeError('Host must be 127.0.0.1');
  const port = boundedInteger(options.port ?? 0, 0, 65535, 'port');
  const maxMessageBytes = boundedInteger(options.maxMessageBytes ?? MAX_MESSAGE_BYTES, 1024, MAX_MESSAGE_BYTES, 'maxMessageBytes');
  const maxPending = boundedInteger(options.maxPendingRequests ?? 128, 1, 1024, 'maxPendingRequests');
  const maxSessions = boundedInteger(options.maxSessions ?? 8, 1, 64, 'maxSessions');
  const registrationMs = boundedInteger(options.registrationTimeoutMs ?? 5000, 10, 30000, 'registrationTimeoutMs');
  const heartbeatIdleMs = boundedInteger(options.heartbeatIdleMs ?? 5000, 10, 120000, 'heartbeatIdleMs');
  const heartbeatTimeoutMs = boundedInteger(options.heartbeatTimeoutMs ?? 60000, 10, 120000, 'heartbeatTimeoutMs');
  const firstBeatMs = boundedInteger(options.firstBeatTimeoutMs ?? 120000, 10, 180000, 'firstBeatTimeoutMs');
  const transportPingMs = boundedInteger(options.transportPingMs ?? 5000, 10, 120000, 'transportPingMs');
  const transportPingTimeoutMs = boundedInteger(options.transportPingTimeoutMs ?? 3000, 10, 30000, 'transportPingTimeoutMs');
  const events = subscribers(), sessions = new Map(), routes = new Map(), waiting = new Set();
  const connections = new Set(), streams = new Set(), auxiliaryWaiting = new Set();
  const server = http2.createServer({ maxSessionMemory: 8, maxHeaderListPairs: 32,
    settings: { maxConcurrentStreams: 16, maxHeaderListSize: 8192, enablePush: false } });
  let closed = false, closing;

  function finish(stream, status = 0) {
    if (stream.destroyed || stream.tophatEnding) return;
    stream.tophatEnding = true;
    stream.tophatStatus = status;
    try {
      if (!stream.headersSent) {
        stream.respond({ ':status': 200, 'content-type': 'application/grpc', 'grpc-status': String(status) }, { endStream: true });
        stream.close(http2.constants.NGHTTP2_NO_ERROR);
        return;
      }
      stream.end();
      // Retire the peer's still-open request side after trailers are emitted.
      stream.once('finish', () => stream.close(http2.constants.NGHTTP2_NO_ERROR));
    } catch { stream.close(http2.constants.NGHTTP2_CANCEL); }
  }
  function closeSession(state, error = fail('DISCONNECTED', 'Tophat session closed')) {
    if (!state.connected) return;
    state.connected = false;
    clearTimeout(state.heartbeatTimer);
    if (sessions.get(state.clientId) === state) sessions.delete(state.clientId);
    if (routes.get(state.sessionId) === state) routes.delete(state.sessionId);
    for (const pending of state.pending.values()) pending.reject(error);
    state.pending.clear(); state.plugins.clear(); state.retiredHeartbeats.clear();
    for (const stream of state.streams) finish(stream);
    state.streams.clear();
    state.events.emit('disconnect', error); state.events.clear();
  }
  function scheduleHeartbeat(state, delay = heartbeatIdleMs) {
    clearTimeout(state.heartbeatTimer);
    if (!state.connected) return;
    state.heartbeatTimer = setTimeout(async () => {
      if (!state.connected) return;
      const remaining = (state.hasBeat ? heartbeatIdleMs + heartbeatTimeoutMs : firstBeatMs) - (performance.now() - state.lastProgress);
      if (remaining <= 0) return closeSession(state, fail('TIMEOUT', 'Application heartbeat stalled'));
      const sequenceNumber = state.heartbeatSequence++ >>> 0;
      try {
        await call(state, 'Heartbeat', encodeTable([['timestamp', 'u64'], ['sequenceNumber', 'u32']],
          { timestamp: BigInt(Date.now()), sequenceNumber }), { timeoutMs: Math.max(1, Math.floor(Math.min(remaining, state.hasBeat ? heartbeatTimeoutMs : remaining))) }, { sequenceNumber });
      } catch (error) { closeSession(state, error); }
    }, delay);
    state.heartbeatTimer.unref();
  }
  function call(state, method, payload, options = {}, expected = {}) {
    return new Promise((resolve, reject) => {
      validateSignal(options.signal);
      if (!state.connected || (state.disconnecting && method !== 'Disconnect')) return reject(fail('DISCONNECTED', 'Tophat session closed'));
      if (options.signal?.aborted) return reject(fail('CANCELLED', 'Request aborted before dispatch'));
      const timeoutMs = boundedInteger(options.timeoutMs ?? 5000, 1, 180000, 'timeoutMs');
      if (state.pending.size >= maxPending) return reject(fail('OVERLOADED', 'Too many pending requests'));
      if (state.sequence > 0xffffffffffffffffn) return reject(fail('OVERLOADED', 'Request sequence exhausted'));
      const sequenceId = state.sequence++;
      const envelope = wire.encodeStream({ messageType: method, payload, sequenceId,
        timestamp: BigInt(Date.now()), source: 'server', requiresResponse: true });
      if (envelope.length > maxMessageBytes) return reject(fail('OVERSIZED', 'Request exceeds message limit'));
      const outgoing = grpcFrame(envelope);
      if (state.stream.writableLength + outgoing.length > maxMessageBytes * 2)
        return reject(fail('OVERLOADED', 'Control stream backpressure limit exceeded'));
      let timer;
      const done = (fn, value) => {
        if (!state.pending.delete(sequenceId)) return;
        clearTimeout(timer); options.signal?.removeEventListener('abort', abort);
        fn(value);
      };
      const abort = () => closeSession(state, fail('CANCELLED', 'Request aborted after dispatch; remote outcome unknown'));
      state.pending.set(sequenceId, { method, expected,
        resolve: value => done(resolve, value), reject: error => done(reject, error) });
      options.signal?.addEventListener('abort', abort, { once: true });
      timer = setTimeout(() => closeSession(state, fail('TIMEOUT', 'Request deadline expired; remote outcome unknown')), timeoutMs);
      timer.unref();
      try { state.stream.write(outgoing); }
      catch { closeSession(state, fail('DISCONNECTED', 'Control stream write failed; remote outcome unknown')); }
    });
  }
  function makeSession(stream, clientId, sessionId) {
    const state = { clientId, sessionId, stream, streams: new Set([stream]), events: subscribers(),
      connected: true, disconnecting: false, pending: new Map(), plugins: new Map(), sequence: 1n,
      pluginOperations: new Set(), retiredHeartbeats: new Set(), heartbeatSequence: 0,
      lastProgress: performance.now(), hasBeat: false, heartbeatTimer: null };
    const api = {
      clientId, sessionId,
      get connected() { return state.connected; },
      on: state.events.on,
      async loadPlugin(pluginPath, name = 'trainerlib', opts) {
        textValue(pluginPath, 'pluginPath', 32768); identity(name, 'pluginName');
        if (!pluginPath) throw new TypeError('Empty pluginPath');
        if (state.plugins.has(name) || state.pluginOperations.has(name)) throw fail('BUSY', 'Plugin already loaded or changing');
        if (state.plugins.size + state.pluginOperations.size >= 32) throw fail('OVERLOADED', 'Too many plugins');
        state.pluginOperations.add(name);
        try {
          const result = await call(state, 'LoadPlugin', encodeTable([['pluginName', 'string'], ['pluginPath', 'string'], ['loadFlags', 'u32']],
            { pluginName: name, pluginPath }), opts);
          if (state.connected) state.plugins.set(name, result.pluginHandle);
          return result;
        } finally { state.pluginOperations.delete(name); }
      },
      async unloadPlugin(name = 'trainerlib', opts) {
        identity(name, 'pluginName');
        if (state.pluginOperations.has(name)) throw fail('BUSY', 'Plugin already changing');
        state.pluginOperations.add(name);
        try {
          const result = await call(state, 'UnloadPlugin', encodeTable([['pluginHandle', 'u64'], ['pluginName', 'string']],
            { pluginHandle: state.plugins.get(name) ?? 0n, pluginName: name }), opts);
          state.plugins.delete(name); return result;
        } finally { state.pluginOperations.delete(name); }
      },
      async executeCommand(command, args, opts = {}) {
        const requestId = opts.requestId ?? randomUUID();
        return call(state, 'ExecuteCommand', encodeCommand({ command, args, clientId, requestId,
          timeoutMs: opts.timeoutMs ?? 5000 }), opts, { requestId, command });
      },
      disconnect(opts = {}) {
        if (state.disconnectPromise) return state.disconnectPromise;
        if (!state.connected) return Promise.resolve();
        state.disconnecting = true;
        state.disconnectPromise = call(state, 'Disconnect', encodeTable([['reason', 'string']], {}), opts)
          .finally(() => closeSession(state));
        return state.disconnectPromise;
      },
    };
    state.api = Object.freeze(api);
    return state;
  }
  function deliver(state, message, primary) {
    if (!state.connected) return;
    if (message.messageType === 'command_response') {
      if (!primary) throw malformed('RPC response on auxiliary stream');
      const pending = state.pending.get(message.sequenceId);
      if (!pending && state.retiredHeartbeats.delete(message.sequenceId)) return;
      if (!pending) throw malformed('Unknown or duplicate RPC response sequence');
      const result = wire.decodeResponse(pending.method, message.payload);
      if (pending.method === 'ExecuteCommand') {
        if (result.requestId && result.requestId !== pending.expected.requestId) throw malformed('Response request ID mismatch');
        if (result.clientId && result.clientId !== state.clientId) throw malformed('Response client ID mismatch');
        if (result.command && result.command !== pending.expected.command) throw malformed('Response command mismatch');
      }
      if (pending.method === 'Heartbeat' && result.sequenceNumber !== pending.expected.sequenceNumber)
        throw malformed('Heartbeat sequence mismatch');
      if (result.success) {
        state.lastProgress = performance.now(); state.hasBeat = true;
        if (pending.method !== 'Heartbeat') {
          // A completed command proves application progress even while an older
          // heartbeat is blocked. Retire only that read-only probe, never an
          // effective command; its late response must not become fresh progress.
          for (const [id, probe] of state.pending) if (probe.method === 'Heartbeat') {
            state.retiredHeartbeats.add(id);
            if (state.retiredHeartbeats.size > 128)
              state.retiredHeartbeats.delete(state.retiredHeartbeats.values().next().value);
            probe.resolve(undefined);
          }
        }
        pending.resolve(result); scheduleHeartbeat(state);
      } else pending.reject(new ProtocolError('RPC_REJECTED', result.errorMessage || 'Engine rejected RPC', result));
      return;
    }
    state.events.emit(message.messageType, message.payload, message.sequenceId,
      { source: message.source, timestamp: message.timestamp, traceparent: message.traceparent,
        tracestate: message.tracestate, trainerSessionId: message.trainerSessionId,
        operationId: message.operationId, sessionTraceparent: message.sessionTraceparent });
  }
  server.on('session', connection => {
    if (closed || connections.size >= maxSessions * 2) return connection.destroy();
    connections.add(connection);
    connection.on('error', () => {});
    let deadline = null;
    const pingTimer = setInterval(() => {
      if (connection.destroyed || deadline) return;
      deadline = setTimeout(() => connection.destroy(), transportPingTimeoutMs);
      deadline.unref();
      try {
        connection.ping(error => {
          clearTimeout(deadline); deadline = null;
          if (error && !connection.destroyed) connection.destroy();
        });
      } catch { connection.destroy(); }
    }, transportPingMs);
    pingTimer.unref();
    connection.on('close', () => {
      connections.delete(connection); clearInterval(pingTimer); clearTimeout(deadline);
    });
    connection.setTimeout(Math.max(registrationMs, 300000), () => connection.destroy());
  });
  server.on('error', error => {
    if (!server.listening) return; // The startup listener below handles bind failures.
    for (const state of [...sessions.values()]) closeSession(state, fail('DISCONNECTED', 'Tophat listener failed'));
    for (const waiter of [...waiting]) waiter.reject(error);
  });
  server.on('stream', (stream, headers) => {
    if (closed || streams.size >= maxSessions * 4) return finish(stream);
    streams.add(stream);
    let state = null, registered = false, timer, pendingAuxiliary;
    const primary = headers[':path'] === SERVICE + 'Session';
    const auxiliary = ['TelemetrySession', 'EventsSession'].some(m => headers[':path'] === SERVICE + m);
    const reject = error => { if (state && primary) closeSession(state, error); finish(stream, 13); };
    stream.on('wantTrailers', () => {
      if (!stream.destroyed) {
        try { stream.sendTrailers({ 'grpc-status': String(stream.tophatStatus ?? 0) }); } catch { finish(stream); }
      }
    });
    stream.on('error', () => reject(fail('DISCONNECTED', 'Tophat HTTP2 stream failed')));
    stream.on('aborted', () => reject(fail('DISCONNECTED', 'Tophat HTTP2 stream cancelled')));
    stream.on('close', () => {
      clearTimeout(timer); streams.delete(stream);
      if (pendingAuxiliary) auxiliaryWaiting.delete(pendingAuxiliary);
      state?.streams.delete(stream);
      if (state && primary) closeSession(state);
    });
    if (!primary && !auxiliary) return finish(stream, 12);
    if (headers[':method'] !== 'POST' ||
      !/^application\/grpc(?:\+[^;]+)?(?:;.*)?$/.test(String(headers['content-type'] ?? '')) ||
      (headers['grpc-encoding'] && headers['grpc-encoding'] !== 'identity')) return finish(stream, 12);
    stream.respond({ ':status': 200, 'content-type': 'application/grpc', 'grpc-encoding': 'identity' }, { waitForTrailers: true });
    timer = setTimeout(() => reject(fail('TIMEOUT', 'Session registration timed out')), registrationMs);
    timer.unref();
    if (auxiliary) {
      try {
        // Current 12.70 binds auxiliary streams from HTTP2 metadata, before any
        // payload. Their first message can be an event; register is optional.
        // Both IDs remain mandatory and must match the exact primary route.
        const clientId = identity(headers['x-tophat-client-id'], 'auxiliary clientId');
        const sessionId = identity(headers['x-tophat-session-id'], 'auxiliary sessionId');
        const attach = target => {
          if (target.clientId !== clientId || !target.connected || stream.destroyed)
            return reject(malformed('Auxiliary identity mismatch'));
          if ([...target.streams].some(s => s !== target.stream && s.tophatMethod === headers[':path']))
            return reject(malformed('Duplicate auxiliary stream'));
          state = target; stream.tophatMethod = headers[':path']; state.streams.add(stream);
          clearTimeout(timer);
          if (pendingAuxiliary) {
            const queued = pendingAuxiliary.messages;
            auxiliaryWaiting.delete(pendingAuxiliary);
            pendingAuxiliary = undefined;
            for (const message of queued) deliver(state, message, false);
          }
        };
        registered = true;
        const target = routes.get(sessionId);
        if (target) attach(target);
        else {
          pendingAuxiliary = { sessionId, attach, reject, messages: [], bytes: 0 };
          auxiliaryWaiting.add(pendingAuxiliary);
        }
      } catch (error) { return reject(error); }
    }
    const decoder = new GrpcFrameDecoder(bytes => {
      if (stream.tophatEnding) return;
      const message = wire.decodeStream(bytes);
      if (!message.messageType || Buffer.byteLength(message.messageType) > 256) throw malformed('Invalid message channel');
      // Metadata owns auxiliary identity. A marker never changes that binding
      // and requires no application-level ACK in the observed current host.
      if (auxiliary && message.messageType === 'register') return;
      if (!registered) {
        if (message.messageType !== 'register' || message.sequenceId !== 0n || message.requiresResponse)
          throw malformed('Expected initial register message');
        const clientId = identity(message.source, 'register source');
        const metadataClient = headers['x-tophat-client-id'];
        if (metadataClient !== undefined && metadataClient !== clientId) throw malformed('Registration client ID mismatch');
        const sessionId = headers['x-tophat-session-id'] === undefined ? `legacy:${clientId}` :
          identity(headers['x-tophat-session-id'], 'sessionId');
        if (sessions.size >= maxSessions || sessions.has(clientId) || routes.has(sessionId)) throw malformed('Duplicate or excessive primary session');
        state = makeSession(stream, clientId, sessionId);
        sessions.set(clientId, state); routes.set(sessionId, state);
        registered = true;
        if (primary || state) clearTimeout(timer);
        if (primary) {
          scheduleHeartbeat(state);
          for (const waiter of [...waiting]) if (waiter.clientId === clientId) waiter.resolve(state.api);
          events.emit('session', clientId, state.api);
          // Promise-based waiters install listeners in their next microtask.
          queueMicrotask(() => {
            for (const auxiliary of [...auxiliaryWaiting]) if (auxiliary.sessionId === sessionId) {
              try { auxiliary.attach(state); } catch (error) { auxiliary.reject(error); }
            }
          });
        }
      } else {
        if (message.messageType === 'register') throw malformed('Duplicate register message');
        if (message.messageType === 'disconnect') throw malformed('Reserved local lifecycle channel');
        if (state) deliver(state, message, primary);
        else if (pendingAuxiliary) {
          pendingAuxiliary.bytes += bytes.length;
          if (pendingAuxiliary.messages.length >= 128 || pendingAuxiliary.bytes > maxMessageBytes)
            throw fail('OVERLOADED', 'Auxiliary message queue exceeded');
          pendingAuxiliary.messages.push(message);
        }
      }
    }, maxMessageBytes);
    stream.on('data', bytes => { try { decoder.push(bytes); } catch (error) { reject(error); } });
    stream.on('end', () => {
      try { decoder.end(); } catch (error) { return reject(error); }
      if (primary && state) closeSession(state); else finish(stream);
    });
  });
  await new Promise((resolve, reject) => {
    const onError = error => { server.removeListener('listening', onListen); reject(error); };
    const onListen = () => { server.removeListener('error', onError); resolve(); };
    server.once('error', onError); server.once('listening', onListen);
    server.listen(port, '127.0.0.1');
  });
  return Object.freeze({
    port: server.address().port,
    onSession: callback => events.on('session', callback),
    waitForSession(clientId, timeoutMs = 30000, signal) {
      return new Promise((resolve, reject) => {
        validateSignal(signal);
        identity(clientId, 'clientId'); boundedInteger(timeoutMs, 1, 180000, 'timeoutMs');
        if (closed) return reject(fail('DISCONNECTED', 'Tophat server closed'));
        if (signal?.aborted) return reject(fail('CANCELLED', 'Session wait aborted'));
        if (sessions.has(clientId)) return resolve(sessions.get(clientId).api);
        if (waiting.size >= 128) return reject(fail('OVERLOADED', 'Too many session waits'));
        let timer;
        const done = (fn, value) => { waiting.delete(waiter); clearTimeout(timer); signal?.removeEventListener('abort', abort); fn(value); };
        const abort = () => waiter.reject(fail('CANCELLED', 'Session wait aborted'));
        const waiter = { clientId, resolve: v => done(resolve, v), reject: e => done(reject, e) };
        waiting.add(waiter); signal?.addEventListener('abort', abort, { once: true });
        timer = setTimeout(() => waiter.reject(fail('TIMEOUT', 'Session wait timed out')), timeoutMs); timer.unref();
      });
    },
    close() {
      if (closing) return closing;
      closed = true;
      for (const waiter of [...waiting]) waiter.reject(fail('DISCONNECTED', 'Tophat server closed'));
      for (const state of [...sessions.values()]) closeSession(state);
      events.clear();
      for (const stream of streams) finish(stream);
      for (const connection of connections) connection.destroy();
      closing = new Promise(resolve => server.close(() => resolve()));
      return closing;
    },
  });
}

module.exports = { createTophatServer, buildBootstrap, ProtocolError, GrpcFrameDecoder, wire };
