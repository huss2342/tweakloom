import {
  flipFuses,
  getCurrentFuseWire,
  FuseVersion,
  FuseV1Options,
  FuseState,
} from '@electron/fuses';
import { getRawHeader, uncache } from '@electron/asar';
import { createHash } from 'node:crypto';
import { lstat, readFile, realpath } from 'node:fs/promises';
import path from 'node:path';
import {
  FUSE_POLICY,
  INSTRUMENTED_FUSE_OVERRIDES,
  MAX_ARCHIVE_BYTES,
  MAX_EXECUTABLE_BYTES,
} from './inputs.mjs';

const fail = (detail) =>
  new Error(
    detail
      ? `Workbench package hardening failed: ${detail}`
      : 'Workbench package hardening failed'
  );
const safe = (condition, detail) => {
  if (!condition) throw fail(detail);
};
const digest = (bytes) => createHash('sha256').update(bytes).digest('hex');
const wanted = (name, { instrumented, platform }) => {
  // Electron does not provide runtime ASAR integrity on Linux. We still
  // verify the member inventory and checksum when packaging and testing it.
  if (platform === 'linux' && name === 'EnableEmbeddedAsarIntegrityValidation') return false;
  return (instrumented === true && INSTRUMENTED_FUSE_OVERRIDES.includes(name)) || FUSE_POLICY[name];
};

async function regular(filename, maximum) {
  safe(
    typeof filename === 'string' && path.isAbsolute(filename) && path.resolve(filename) === filename,
    'expected an absolute path'
  );
  const stat = await lstat(filename);
  safe(
    stat.isFile() && !stat.isSymbolicLink() && stat.nlink === 1 && stat.size > 0,
    `${filename} is not a single regular file`
  );
  safe(stat.size <= maximum, `${filename} exceeds ${maximum} bytes`);
  safe(path.relative(filename, await realpath(filename)) === '', `${filename} is redirected`);
  return stat;
}

async function validateInputs(executable, archive, expected) {
  await regular(executable, MAX_EXECUTABLE_BYTES);
  const archiveStat = await regular(archive, MAX_ARCHIVE_BYTES);
  safe(archive === path.join(path.dirname(executable), 'resources', 'app.asar'),
    'app.asar is not beside the executable');
  safe(Array.isArray(expected) && expected.length > 0, 'no expected archive members given');
  return archiveStat;
}

/**
 * Flip the fuse wire, then read it back and confirm the archive holds exactly
 * the reviewed members. The workbench is an unsigned developer tool, so unlike
 * the customer launcher this does not verify the Windows PE asar-integrity
 * resource; it proves the fuses and the archive contents and says no more.
 */
export async function applyWorkbenchHardening(executable, archive, expected, options = {}) {
  await validateInputs(executable, archive, expected);
  // An instrumented test copy re-enables only the two inspection fuses.
  const config = { version: FuseVersion.V1, strictlyRequireAllFuses: true };
  for (const name of Object.keys(FUSE_POLICY))
    config[FuseV1Options[name]] = wanted(name, options);
  safe((await flipFuses(executable, config)) === 1, 'flipFuses reported a partial write');
  return verifyWorkbenchHardening(executable, archive, expected, options);
}

export async function verifyWorkbenchHardening(executable, archive, expected, options = {}) {
  const instrumented = options.instrumented === true;
  const archiveStat = await validateInputs(executable, archive, expected);

  const wire = await getCurrentFuseWire(executable);
  safe(wire.version === FuseVersion.V1, 'fuse wire is not version 1');
  const fuses = {};
  for (const name of Object.keys(FUSE_POLICY)) {
    const state = wire[FuseV1Options[name]];
    safe(
      state === FuseState.DISABLE || state === FuseState.ENABLE,
      `${name} has an unreadable fuse state`
    );
    safe(state === (wanted(name, options) ? FuseState.ENABLE : FuseState.DISABLE), `${name} differs from policy`);
    fuses[name] = state === FuseState.ENABLE;
  }

  const raw = getRawHeader(archive);
  const headerHash = digest(raw.headerString);
  const members = [];
  const walk = (directory, prefix, depth) => {
    safe(depth <= 8 && directory && typeof directory.files === 'object');
    for (const [name, entry] of Object.entries(directory.files)) {
      safe(name.length > 0 && !/[\\\x00-\x1f]/.test(name) && name !== '.' && name !== '..');
      safe(!entry.link && !entry.unpacked);
      const filename = prefix ? `${prefix}/${name}` : name;
      if (entry.files) walk(entry, filename, depth + 1);
      else {
        safe(Number.isSafeInteger(entry.size) && entry.size >= 0 && entry.size <= MAX_ARCHIVE_BYTES);
        members.push(filename);
      }
    }
  };
  walk(raw.header, '', 0);
  safe(members.length === new Set(members).size, 'archive member names repeat');
  safe(
    members.slice().sort().join('\n') === expected.slice().sort().join('\n'),
    `archive holds [${members.slice().sort().join(', ')}] but expected [${expected.slice().sort().join(', ')}]`
  );

  const bytes = await readFile(archive);
  safe(bytes.length === archiveStat.size);
  uncache(archive);
  return Object.freeze({
    policy_version: 1,
    fuse_version: wire.version,
    instrumented,
    fuses: Object.freeze(fuses),
    asar_header_sha256: headerHash,
    archive_sha256: digest(bytes),
    members: Object.freeze(members.slice().sort()),
    verified_pe_asar_integrity: false,
  });
}
