'use strict';

// The renderer and desktop stay offline. The explicitly invoked helper owns
// protocol validation, verified downloads and receipt-owned writes.
const { spawn } = require('node:child_process');
const path = require('node:path');
const { nativeFiles } = require('./trainer-native-runtime.cjs');

const FIELDS = new Set(['operation','url','fingerprint','mode','selected','kinds','repairs','removals','verify','token','offline']);
const MAX_INPUT = 192 * 1024;
const MAX_REPLY = 16 * 1024 * 1024;
const failure = code => ({ ok: false, code });

function admissible(value) {
  return value && Object.getPrototypeOf(value) === Object.prototype &&
    Object.keys(value).every(key => FIELDS.has(key)) &&
    ['sources','preview','apply'].includes(value.operation) &&
    Object.values(value).every(item =>
      typeof item === 'boolean' || (typeof item === 'string' && item.length <= 2048) ||
      (Array.isArray(item) && item.length <= 10000 &&
        item.every(entry => typeof entry === 'string' && entry.length <= 128)));
}

async function runCompanion(root, request, launch = spawn) {
  let executable, script;
  try {
    executable = await nativeFiles.plain(path.join(root, 'app/maintenance/python/python.exe'));
    script = await nativeFiles.plain(path.join(root, 'apps/datapack-sync/main.py'));
  } catch {
    return failure('SYNC_HELPER_MISSING');
  }
  const input = JSON.stringify(request);
  if (Buffer.byteLength(input) > MAX_INPUT) return failure('BAD_REQUEST');
  return new Promise(resolve => {
    try {
      const child = launch(executable, ['-I', '-S', script], {
        cwd: root, windowsHide: true, stdio: ['pipe', 'pipe', 'ignore'],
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
      child.stdin.end(input);
    } catch {
      resolve(failure('SYNC_FAILED'));
    }
  });
}

function createDatapackHandler({ root, discover, canApply, run = runCompanion }) {
  let pending = '';
  let idle = Promise.resolve();
  const handle = async (request) => {
    if (!admissible(request)) return failure('BAD_REQUEST');
    if (pending) return failure('SYNC_BUSY');
    if (request.operation === 'apply' && !canApply()) return failure('TRAINER_ACTIVE');
    pending = request.operation;
    let settled;
    idle = new Promise(resolve => { settled = resolve; });
    try {
      if (pending === 'sources') return await run(root, { operation: 'sources' });
      const scan = request.offline ? null : await discover().catch(() => null);
      if (pending === 'apply' && !canApply()) return failure('TRAINER_ACTIVE');
      return await run(root, {
        ...request,
        steam_ids: (scan?.games ?? []).map(game => game.app_id),
        scan_complete: scan?.complete === true,
      });
    } catch {
      return failure('SYNC_FAILED');
    } finally {
      pending = '';
      settled();
    }
  };
  return { handle, applying: () => pending === 'apply', busy: () => Boolean(pending), idle: () => idle };
}

module.exports = Object.freeze({ createDatapackHandler });
