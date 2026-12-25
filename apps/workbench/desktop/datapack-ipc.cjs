'use strict';

// The renderer and desktop stay offline. The explicitly invoked helper owns
// protocol validation, verified downloads and receipt-owned writes.
const { spawn } = require('node:child_process');
const path = require('node:path');
const { nativeFiles } = require('./trainer-native-runtime.cjs');

const FIELDS = new Set(['operation','url','fingerprint','mode','selected','kinds','excluded_games','excluded_packages',
  'repairs','removals','verify','token','offline','peer_consent','torrent_file']);
const ID_LISTS = new Set(['selected', 'excluded_games', 'excluded_packages', 'repairs', 'removals']);
const CATALOG_ID = /^[a-z0-9]+(?:-[a-z0-9]+)*$/;
// Match MAX_REQUEST in main.py, including space for multiple 10,000-item ID lists.
const MAX_INPUT = 16 * 1024 * 1024;
const MAX_REPLY = 16 * 1024 * 1024;
const failure = code => ({ ok: false, code });

function admissibleField(key, value) {
  if (key === 'torrent_file') return typeof value === 'string' && value.length > 0 &&
    value.length <= 4 * Math.ceil(8 * 1024 * 1024 / 3) && !/[^A-Za-z0-9+/=]/.test(value);
  if (key === 'peer_consent') return typeof value === 'boolean';
  if (ID_LISTS.has(key)) {
    return Array.isArray(value) && value.length <= 10000 && value.every(id =>
      typeof id === 'string' && id.length <= 64 && CATALOG_ID.test(id));
  }
  if (key === 'kinds') {
    return Array.isArray(value) && value.length <= 2 && value.every(kind => kind === 'map' || kind === 'trainer');
  }
  return typeof value === 'boolean' || (typeof value === 'string' && value.length <= 2048);
}

function admissible(value) {
  return value && Object.getPrototypeOf(value) === Object.prototype &&
    ['sources','preview','apply'].includes(value.operation) &&
    Object.entries(value).every(([key, item]) => FIELDS.has(key) && admissibleField(key, item));
}

async function runCompanion(root, request, input, transfer) {
  let executable, script;
  try {
    executable = await nativeFiles.plain(path.join(root, 'app/maintenance/python/python.exe'));
    script = await nativeFiles.plain(path.join(root, 'apps/datapack-sync/main.py'));
  } catch {
    return failure('SYNC_HELPER_MISSING');
  }
  return new Promise(resolve => {
    try {
      const child = spawn(executable, ['-I', '-S', script, ...(transfer ? ['--peer-channel'] : [])], {
        cwd: root, windowsHide: true, stdio: ['pipe', 'pipe', transfer ? 'pipe' : 'ignore'],
        // Each archive has its own transfer deadline. Let a reviewed batch
        // finish or roll back without killing its publishing process.
        timeout: request.operation === 'apply' ? 0 : 2 * 60 * 1000,
      });
      let bytes = 0;
      const chunks = [];
      child.once('error', () => resolve(failure('SYNC_FAILED')));
      child.stdin.on('error', () => resolve(failure('SYNC_FAILED')));
      child.stdout.on('data', chunk => {
        bytes += chunk.length;
        if (bytes <= MAX_REPLY) chunks.push(chunk);
        else {
          child.kill();
          resolve(failure('SYNC_FAILED'));
        }
      });
      child.once('close', () => {
        try {
          const reply = JSON.parse(Buffer.concat(chunks).toString('utf8'));
          resolve(typeof reply?.ok === 'boolean' ? reply : failure('SYNC_FAILED'));
        } catch {
          resolve(failure('SYNC_FAILED'));
        }
      });
      if (transfer) {
        let buffer = '';
        child.stderr.setEncoding('utf8');
        child.stderr.on('data', chunk => {
          const lines = (buffer + chunk).split(/\r?\n/);
          buffer = lines.pop().slice(-80);
          for (const line of lines) {
            if (/^peer [0-9]{1,15}$/.test(line)) transfer.bytes = Number(line.slice(5));
            if (line === 'peer done') transfer.done = true;
          }
        });
        child.stdin.write(input + '\n');
        transfer.stop = () => child.stdin.end();
        if (transfer.cancelled) transfer.stop();
      } else child.stdin.end(input);
    } catch {
      resolve(failure('SYNC_FAILED'));
    }
  });
}

function createDatapackHandler({ root, discover, canApply, run = runCompanion }) {
  let pending = '';
  let idle = Promise.resolve();
  let transfer;
  function cancel() {
    if (!transfer || transfer.done || transfer.cancelled) return false;
    transfer.cancelled = true;
    transfer.stop?.();
    return true;
  }
  const handle = async (request) => {
    if (request && Object.getPrototypeOf(request) === Object.prototype && Object.keys(request).length === 1) {
      if (request.operation === 'cancel') return { ok: cancel() };
      if (request.operation === 'progress') return transfer
        ? { ok: true, bytes: transfer.bytes, done: transfer.done } : failure('NO_TRANSFER');
    }
    if (!admissible(request)) return failure('BAD_REQUEST');
    if (pending) return failure('SYNC_BUSY');
    if (request.operation === 'apply' && !canApply()) return failure('TRAINER_ACTIVE');
    pending = request.operation;
    if (pending === 'apply' && request.peer_consent === true) {
      transfer = { bytes: 0, done: false, cancelled: false };
    }
    let settled;
    idle = new Promise(resolve => { settled = resolve; });
    try {
      let companionRequest = { operation: 'sources' };
      if (pending !== 'sources') {
        const scan = request.offline ? null : await discover().catch(() => null);
        if (pending === 'apply' && !canApply()) return failure('TRAINER_ACTIVE');
        companionRequest = {
          ...request,
          steam_ids: (scan?.games ?? []).map(game => game.app_id),
          scan_complete: scan?.complete === true,
        };
      }
      const input = JSON.stringify(companionRequest);
      if (Buffer.byteLength(input) > MAX_INPUT) return failure('BAD_REQUEST');
      if (transfer?.cancelled) return failure('PEER_CANCELLED');
      return await run(root, companionRequest, input, transfer);
    } catch {
      return failure('SYNC_FAILED');
    } finally {
      pending = '';
      transfer = undefined;
      settled();
    }
  };
  return { handle, cancel, applying: () => pending === 'apply', busy: () => Boolean(pending), idle: () => idle };
}

module.exports = Object.freeze({ createDatapackHandler });
