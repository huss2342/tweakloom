'use strict';

// In-memory stand-ins for the Cheat Engine bridge tests: the local pipe relay
// (`tweakloom-own-host --pipe-relay`) and a Cheat Engine whose bridge script
// connects to it. No process starts, no pipe is created, nothing touches a game.
const fs = require('node:fs/promises');
const { EventEmitter } = require('node:events');
const { PassThrough, Writable } = require('node:stream');
const { encode } = require('../desktop/ce-bridge.cjs');

function frameReader(onMessage) {
  let buffer = Buffer.alloc(0);
  return chunk => {
    buffer = Buffer.concat([buffer, chunk]);
    while (buffer.length >= 4 && buffer.length >= 4 + buffer.readUInt32LE(0)) {
      const size = buffer.readUInt32LE(0);
      const message = JSON.parse(buffer.subarray(4, 4 + size).toString('utf8'));
      buffer = buffer.subarray(4 + size);
      onMessage(message);
    }
  };
}

// connect: whether the bridge connects at all (the owner may decline);
// nonce: a wrong code to present; restoreOutcome: one outcome or a sequence.
function createCeFakes({ connect = true, nonce: wrongNonce, restoreOutcome = 'clean', onRequest } = {}) {
  const entries = new Map([['1', { key: '1', description: 'Gold', kind: 'value', active: false, value: '7' }],
    ['3', { key: '3', description: 'God mode', kind: 'script', active: false, value: null }]]);
  const seen = [], children = [], relays = new Map();
  const outcomes = [restoreOutcome].flat();
  const relaySpawn = (file, args, options) => {
    const relay = new EventEmitter();
    relay.file = file; relay.args = args; relay.options = options; relay.exited = false;
    relay.stdout = new PassThrough(); relay.stderr = new PassThrough();
    relay.exit = (code = 0) => {
      if (relay.exited) return;
      relay.exited = true;
      relay.stdout.end();
      setImmediate(() => relay.emit('exit', code));
    };
    relay.kill = () => relay.exit(1);
    relay.stdin = new Writable({ write(chunk, _encoding, done) { relay.client?.(chunk); done(); } });
    relay.stdin.on('finish', () => relay.exit(0));
    relays.set(args[1], relay);
    setImmediate(() => relay.stderr.write('ready\n'));
    return relay;
  };
  function respond(message) {
    const entry = entries.get(message.key);
    switch (message.op) {
      case 'attach': return { ok: true, pid: 4321 };
      case 'load': return { ok: /\.CT$/i.test(message.path) };
      case 'list': return { ok: true, entries: [...entries.values()] };
      case 'activate': if (!entry) return { ok: false, code: 'unknown_entry' }; entry.active = true; return { ok: true };
      case 'deactivate': if (!entry) return { ok: false, code: 'unknown_entry' }; entry.active = false; return { ok: true };
      case 'set': if (!entry) return { ok: false, code: 'unknown_entry' }; entry.value = message.value; return { ok: true };
      case 'freeze': if (entry) entry.active = message.on === true; return { ok: true };
      case 'restore': {
        const outcome = outcomes.length > 1 ? outcomes.shift() : outcomes[0];
        if (outcome !== 'uncertain') { for (const row of entries.values()) row.active = false; entries.get('1').value = '7'; }
        return { ok: true, outcome, entries: [{ key: '1', outcome: outcome === 'left' ? 'left' : 'restored' }] };
      }
      case 'bye': return { ok: true };
      default: return { ok: false, code: 'unknown_op' };
    }
  }
  // The fake Cheat Engine reads the bootstrap table it was started with,
  // finds the relay holding that pipe name and talks through it.
  const ceSpawn = (file, args) => {
    const child = new EventEmitter();
    child.file = file; child.args = args; children.push(child);
    child.kill = () => setImmediate(() => child.emit('exit', 1));
    if (!connect) return child;
    setImmediate(async () => {
      const text = await fs.readFile(args[0], 'utf8');
      child.bootstrap = text;
      const pipe = /TWEAKLOOM_PIPE = "([^"]+)"/.exec(text)[1];
      const nonce = /TWEAKLOOM_NONCE = "([^"]+)"/.exec(text)[1];
      const relay = relays.get(pipe);
      child.relay = relay;
      const send = message => relay.stdout.write(encode(message));
      relay.client = frameReader(message => {
        seen.push(message);
        let reply = onRequest?.(message, entries);
        if (reply === undefined) reply = respond(message);
        if (reply) send({ ...reply, id: message.id });
        if (message.op === 'bye' && message.close) setImmediate(() => { child.emit('exit', 0); relay.exit(0); });
      });
      send({ op: 'hello', nonce: wrongNonce ?? nonce, ce: 7.5, pid: 0 });
    });
    return child;
  };
  // Cheat Engine closing on its own: the client leaves, so the relay ends.
  const vanish = child => { child.emit('exit', 0); child.relay?.exit(0); };
  return { relaySpawn, ceSpawn, entries, seen, children, relays, vanish, ops: () => seen.map(message => message.op) };
}

module.exports = { createCeFakes, frameReader };
