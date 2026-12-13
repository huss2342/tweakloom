'use strict';

// Trusted main process only. The channel between Tweakloom and the owner's own
// installed Cheat Engine (multi-mod C1). Tweakloom never ships, downloads or
// modifies Cheat Engine: it writes a private bootstrap table holding
// ce-bridge.lua, starts the owner's Cheat Engine on it, and Cheat Engine asks
// the owner whether to run that script. The script connects back over a
// one-time named pipe and must present a one-time code first.
//
// Frames: a 4-byte little-endian length, then that many bytes of UTF-8 JSON,
// at most 64 KiB. One connection per channel; anything else is refused.
//
// The guard is the one-time code, not the pipe: a Windows named pipe may be
// reachable from another machine over SMB unless created with
// PIPE_REJECT_REMOTE_CLIENTS, which Node/libuv may not set (unverified). A
// client must know the random pipe name (a UUID) and present the 256-bit code
// in its first frame, or the channel closes; a stranger connecting first can
// only make the start fail, never drive Cheat Engine or receive anything.
const fs = require('node:fs/promises');
const { execFile: nativeExecFile, spawn: nativeSpawn } = require('node:child_process');
const path = require('node:path');
const { createHash, randomUUID, randomBytes } = require('node:crypto');

const MAX_FRAME = 65536;
// The only address this module ever listens on: a one-time local named pipe.
const LOCAL_PIPE = /^\\\\\.\\pipe\\tweakloom-ce-[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const BRIDGE_PATH = path.join(__dirname, 'ce-bridge.lua');
const MAX_BRIDGE_BYTES = 64 * 1024;
const MAX_EXE_BYTES = 64 * 1024 * 1024;
// The owner's install: the 64-bit or 32-bit main program only.
const EXE_NAME = /^cheatengine-(?:x86_64|i386)(?:-sse4-avx2)?\.exe$/i;

class CeBridgeError extends Error {
  constructor(code) { super(code); this.name = 'CeBridgeError'; this.code = code; }
}

async function bridgeSource() {
  const text = await fs.readFile(BRIDGE_PATH, 'utf8');
  if (!text.length || Buffer.byteLength(text) > MAX_BRIDGE_BYTES || text.includes(']]>')) throw new CeBridgeError('CE_BRIDGE_INVALID');
  return text;
}

const xml = text => text.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');

// The private table Cheat Engine opens: no entries, only the bridge and its
// three one-time constants (all from fixed alphabets).
function bootstrapTable({ pipe, nonce, pid, source }) {
  if (typeof pipe !== 'string' || !/^tweakloom-ce-[0-9a-f-]{36}$/.test(pipe) || typeof nonce !== 'string'
      || !/^[0-9a-f]{64}$/.test(nonce) || !Number.isInteger(pid) || pid < 1 || pid > 0xffffffff
      || typeof source !== 'string' || !source.length) throw new CeBridgeError('CE_BRIDGE_INVALID');
  const lua = `TWEAKLOOM_PIPE = "${pipe}"\nTWEAKLOOM_NONCE = "${nonce}"\nTWEAKLOOM_PID = ${pid}\n${source}`;
  return '<?xml version="1.0" encoding="utf-8"?>\n<CheatTable CheatEngineTableVersion="45">\n'
    + '  <CheatEntries/>\n  <LuaScript>' + xml(lua) + '</LuaScript>\n</CheatTable>\n';
}

function encode(message) {
  const body = Buffer.from(JSON.stringify(message), 'utf8');
  if (body.length > MAX_FRAME) throw new CeBridgeError('CE_FRAME_TOO_LARGE');
  const header = Buffer.alloc(4);
  header.writeUInt32LE(body.length, 0);
  return Buffer.concat([header, body]);
}

// One-time local pipe. Node cannot refuse network clients on a pipe it
// creates, so the pipe belongs to the shipped Rust host in relay mode
// (`tweakloom-own-host --pipe-relay <name>`: PIPE_REJECT_REMOTE_CLIENTS, one
// instance only) and its stdin/stdout carry the bytes. listen() resolves once
// the relay holds the pipe; connected() once the bridge presented the code;
// request() sends one correlated request at a time.
function createCeChannel({ timeoutMs = 5000, relayPath, spawn = nativeSpawn } = {}) {
  if (!Number.isInteger(timeoutMs) || timeoutMs < 1 || timeoutMs > 600000) throw new TypeError('Invalid CE channel timeout');
  if (typeof relayPath !== 'string' || !path.isAbsolute(relayPath) || typeof spawn !== 'function')
    throw new TypeError('A verified pipe relay is required');
  const pipe = `tweakloom-ce-${randomUUID()}`;
  const nonce = randomBytes(32).toString('hex');
  const address = `\\\\.\\pipe\\${pipe}`;
  let relay = null, buffer = Buffer.alloc(0), pending = null, nextId = 0, closed = false, output = 0;
  let hello = null, lostHandler = null, queue = Promise.resolve();
  const waiters = [];
  function lost() {
    if (closed) return;
    closed = true;
    if (pending) { const { reject, timer } = pending; pending = null; clearTimeout(timer); reject(new CeBridgeError('CE_CONNECTION_LOST')); }
    for (const waiter of waiters.splice(0)) waiter.reject(new CeBridgeError('CE_CONNECTION_LOST'));
    try { relay?.stdin?.end(); relay?.kill?.(); } catch { /* Already gone. */ }
    try { lostHandler?.(); } catch { /* Observer only. */ }
  }
  function frames(chunk) {
    buffer = Buffer.concat([buffer, chunk]);
    while (buffer.length >= 4) {
      const size = buffer.readUInt32LE(0);
      if (size < 2 || size > MAX_FRAME) { lost(); return; }
      if (buffer.length < 4 + size) return;
      let message = null;
      try { message = JSON.parse(buffer.subarray(4, 4 + size).toString('utf8')); } catch { /* Refused below. */ }
      buffer = buffer.subarray(4 + size);
      if (!message || typeof message !== 'object' || Array.isArray(message)) { lost(); return; }
      if (!hello) {
        if (message.op !== 'hello' || message.nonce !== nonce) { lost(); return; }
        hello = { ce: typeof message.ce === 'number' && Number.isFinite(message.ce) ? message.ce : null,
          pid: Number.isInteger(message.pid) ? message.pid : null };
        for (const waiter of waiters.splice(0)) waiter.resolve(hello);
        continue;
      }
      if (pending && message.id === pending.id) {
        const { resolve, timer } = pending; pending = null; clearTimeout(timer); resolve(message);
      }
    }
  }
  // A local named pipe only: never a TCP port, never a host name, and nothing
  // here ever connects out (tests/test_offline.py checks this file for it).
  function listen() {
    if (relay) return Promise.reject(new CeBridgeError('CE_BUSY'));
    if (!LOCAL_PIPE.test(address)) return Promise.reject(new CeBridgeError('CE_PIPE_FAILED'));
    return new Promise((resolve, reject) => {
      let ready = false, control = '';
      const refuse = () => { if (!ready) { ready = true; clearTimeout(timer); try { relay.kill(); } catch {} reject(new CeBridgeError('CE_PIPE_FAILED')); } };
      const timer = setTimeout(refuse, timeoutMs);
      try {
        relay = spawn(relayPath, ['--pipe-relay', pipe], { windowsHide: true, stdio: ['pipe', 'pipe', 'pipe'],
          env: { SystemRoot: process.env.SystemRoot || 'C:\\Windows' } });
      } catch { refuse(); return; }
      relay.on('error', () => { refuse(); lost(); });
      relay.on('exit', () => { refuse(); lost(); });
      relay.stdin.on('error', () => {});
      relay.stdout.on('data', chunk => {
        output += chunk.length;
        if (output > 64 * 1024 * 1024) { lost(); return; }
        frames(chunk);
      });
      relay.stderr.on('data', chunk => {
        control = (control + chunk.toString('utf8')).slice(-256);
        if (!ready && /(^|\n)ready\r?\n/.test(control)) { ready = true; clearTimeout(timer); resolve(address); }
      });
    });
  }
  // Resolves with the hello once the bridge is connected, within `wait` ms
  // (the owner must first agree to run the script in Cheat Engine).
  function connected(wait) {
    if (hello) return Promise.resolve(hello);
    if (closed) return Promise.reject(new CeBridgeError('CE_CONNECTION_LOST'));
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new CeBridgeError('CE_NOT_CONNECTED')), wait);
      waiters.push({ resolve: value => { clearTimeout(timer); resolve(value); },
        reject: error => { clearTimeout(timer); reject(error); } });
    });
  }
  function send(op, body = {}) {
    if (!hello || closed || !relay) return Promise.reject(new CeBridgeError('CE_CONNECTION_LOST'));
    const id = ++nextId;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => { pending = null; reject(new CeBridgeError('CE_OUTCOME_UNKNOWN')); }, timeoutMs);
      pending = { id, resolve, reject, timer };
      try { relay.stdin.write(encode({ ...body, op, id })); }
      catch (error) { pending = null; clearTimeout(timer); reject(error instanceof CeBridgeError ? error : new CeBridgeError('CE_CONNECTION_LOST')); }
    });
  }
  function request(op, body) {
    const next = queue.then(() => send(op, body), () => send(op, body));
    queue = next.catch(() => {});
    return next;
  }
  // Closing the relay's stdin ends it (and the pipe) even before any client.
  function close() {
    if (closed) return;
    closed = true;
    try { relay?.stdin?.end(); } catch { /* Already gone. */ }
    const pending = relay;
    if (pending) setTimeout(() => { try { pending.kill(); } catch { /* Exited. */ } }, 2000).unref?.();
  }
  return Object.freeze({ pipe, nonce, address, listen, connected, request, close,
    onLost(handler) { lostHandler = handler; }, get open() { return !closed; } });
}

// The owner's Cheat Engine: their chosen path first, then read-only install
// hints. Only an existing, ordinary main-program file is accepted.
async function detectCheatEngine({ chosen, candidates = async () => [] } = {}) {
  const tried = [];
  if (typeof chosen === 'string' && chosen) tried.push(chosen);
  try { for (const entry of await candidates()) if (typeof entry === 'string') tried.push(entry); } catch { /* Hints only. */ }
  for (const file of tried) {
    if (!path.isAbsolute(file) || !EXE_NAME.test(path.basename(file))) continue;
    try {
      const info = await fs.lstat(file);
      if (!info.isFile() || info.isSymbolicLink() || info.size < 64 || info.size > MAX_EXE_BYTES) continue;
      const bytes = await fs.readFile(file);
      if (bytes.toString('ascii', 0, 2) !== 'MZ') continue;
      return { ok: true, path: path.resolve(file), sha256: createHash('sha256').update(bytes).digest('hex'),
        architecture: /i386/i.test(path.basename(file)) ? 'x86' : 'x64' };
    } catch { /* Next candidate. */ }
  }
  return { ok: false, code: 'CE_MISSING' };
}

// Read-only install hints (to verify on a real install): the program the .CT
// file association opens, then each "Cheat Engine" uninstall entry's folder.
// Only `reg query` runs, hidden; nothing is written.
async function installHints({ execFile = nativeExecFile } = {}) {
  const query = args => new Promise(resolve => {
    try {
      execFile('reg.exe', ['query', ...args], { windowsHide: true, timeout: 5000, maxBuffer: 256 * 1024 },
        (error, stdout) => resolve(error ? '' : String(stdout)));
    } catch { resolve(''); }
  });
  const lines = text => text.split(/\r?\n/).map(line => line.trim());
  const values = (text, name) => lines(text).filter(line => line.startsWith(name + ' '))
    .map(line => line.split(/\s+REG_(?:EXPAND_)?SZ\s+/)[1])
    .filter(value => typeof value === 'string' && value.length > 0 && value.length <= 1024);
  const hints = [];
  const [progId] = values(await query(['HKCR\\.CT', '/ve']), '(Default)');
  if (progId && /^[A-Za-z0-9._ -]{1,128}$/.test(progId)) {
    for (const command of values(await query([`HKCR\\${progId}\\shell\\open\\command`, '/ve']), '(Default)')) {
      const match = /^"([^"]+\.exe)"/i.exec(command) || /^(\S+\.exe)/i.exec(command);
      if (match) hints.push(match[1]);
    }
  }
  const uninstall = await query(['HKLM\\SOFTWARE\\Microsoft\\Windows\\CurrentVersion\\Uninstall', '/f', 'Cheat Engine', '/k']);
  for (const key of lines(uninstall).filter(line => /^HKEY_LOCAL_MACHINE\\.+\\Cheat Engine[^\\]*$/i.test(line))) {
    for (const folder of values(await query([key, '/v', 'InstallLocation']), 'InstallLocation')) {
      hints.push(path.join(folder, 'cheatengine-x86_64.exe'), path.join(folder, 'cheatengine-i386.exe'));
    }
  }
  return hints.slice(0, 16);
}

module.exports = Object.freeze({ bridgeSource, bootstrapTable, createCeChannel, detectCheatEngine, installHints, encode,
  CeBridgeError, MAX_FRAME, BRIDGE_PATH });
