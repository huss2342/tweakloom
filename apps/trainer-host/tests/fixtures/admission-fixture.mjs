// Fictional signed packages and actual owned optimized workers; no provider/game I/O.
import assert from "node:assert/strict";
import childProcess from "node:child_process";
import { createHash, generateKeyPairSync, sign } from "node:crypto";
import fs from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { after, before } from "node:test";

import nativeAdmission from "../../../launcher/desktop/trainer-admission.cjs";
import nativeTrust from "../../../launcher/desktop/download-trust.cjs";
import nativeDownloads from "../../../launcher/desktop/downloads.cjs";
import nativeBundle from "../../../launcher/desktop/bundle.cjs";
import nativeStore from "../../../launcher/tests/fixtures/install-store.cjs";
import zipFixture from "../../../launcher/tests/fixtures/zip.cjs";

const { createTrainerAdmission } = nativeAdmission;
const { verifyGrant } = nativeTrust;
const { downloadSettings } = nativeDownloads;
const { verifyBundleArchive } = nativeBundle;
const { createInstallStore } = nativeStore;
const { makeZip } = zipFixture;
const root = fileURLToPath(new URL("../../../../", import.meta.url));
const workbench = path.join(root, ".workbench");
const compiledExecutable =
  process.env.TWEAKLOOM_HOST_TEST_EXE ??
  path.join(
    workbench,
    "trainer-host-target/release/tweakloom-trainer-host" +
      (process.platform === "win32" ? ".exe" : ""),
  );
const hash = (bytes) => createHash("sha256").update(bytes).digest("hex");
const grants = ["premium-tools"];
const source = `assert(_VERSION=='Lua 5.4')
assert(io==nil and os==nil and package==nil and debug==nil and require==nil)
return {on_set=function(id,value,snapshot)
 assert(id=='speed' and snapshot.speed~=nil)
 return {{binding='speed',value=value}}
end}`;
const document = {
  schema_version: 1,
  controls: [
    {
      id: "speed",
      label: "Speed",
      description: "Owned fictional control",
      required_benefits: grants,
      bindings: ["speed"],
      value: { kind: "slider", default: 0.5, min: 0.25, max: 3.75, step: 0.25 },
    },
  ],
  bindings: [
    {
      id: "speed",
      value: { kind: "number", default: 0.5, min: 0.25, max: 3.75, step: 0.25 },
    },
  ],
};
let workerDirectory;
let workerSettings;
const observedChildren = [];
const observedExecutables = new Set();
const originalSpawn = childProcess.spawn;

async function removeOwned(directory) {
  const absolute = path.resolve(directory);
  const relative = path.relative(workbench, absolute);
  assert.ok(
    relative && !relative.startsWith("..") && !path.isAbsolute(relative),
  );
  assert.ok(path.basename(absolute).startsWith("trainer-admission-"));
  assert.equal(await fs.realpath(absolute), absolute);
  await fs.rm(absolute, { recursive: true, force: false });
}

before(async () => {
  const binary = await fs.readFile(compiledExecutable);
  workerDirectory = await fs.mkdtemp(
    path.join(workbench, "trainer-admission-worker-"),
  );
  const executable = path.join(
    workerDirectory,
    path.basename(compiledExecutable),
  );
  await fs.writeFile(executable, binary, { flag: "wx", mode: 0o700 });
  assert.equal((await fs.lstat(executable, { bigint: true })).nlink, 1n);
  workerSettings = { executable, sha256: hash(binary) };
  observedExecutables.add(executable);
  // Passive observation only: delegate every spawn unchanged. No fake worker or
  // process lookup; only this fixture executable's owned child objects are recorded.
  childProcess.spawn = function (executable, ...args) {
    const child = Reflect.apply(originalSpawn, this, [executable, ...args]);
    if (observedExecutables.has(executable)) {
      const record = { child, closed: false };
      record.finished = new Promise((resolve) =>
        child.once("close", () => {
          record.closed = true;
          resolve();
        }),
      );
      observedChildren.push(record);
    }
    return child;
  };
});

async function managedWorkerSettings() {
  if (process.platform !== "win32") return workerSettings;
  const compiledGuardian =
    process.env.TWEAKLOOM_GUARDIAN_TEST_EXE ??
    path.join(path.dirname(compiledExecutable), "tweakloom-lua-guardian.exe");
  const executable = path.join(workerDirectory, "tweakloom-lua-guardian.exe");
  const binary = await fs.readFile(compiledGuardian);
  try {
    await fs.writeFile(executable, binary, { flag: "wx", mode: 0o700 });
  } catch (error) {
    if (error.code !== "EEXIST") throw error;
    assert.equal(hash(await fs.readFile(executable)), hash(binary));
  }
  assert.equal((await fs.lstat(executable, { bigint: true })).nlink, 1n);
  const { default: guardianModule } =
    await import("../../../launcher/desktop/lua-guardian.cjs");
  const { createLuaGuardian } = guardianModule;
  const observer = path.join(
    workerDirectory,
    "tweakloom-owned-process-observer.exe",
  );
  try {
    await fs.copyFile(
      path.join(
        path.dirname(compiledGuardian),
        "tweakloom-owned-process-observer.exe",
      ),
      observer,
      1,
    );
  } catch (error) {
    if (error.code !== "EEXIST") throw error;
  }
  observedExecutables.add(executable);
  return {
    ...workerSettings,
    guardian: createLuaGuardian({ executable, sha256: hash(binary) }),
  };
}
after(async () => {
  childProcess.spawn = originalSpawn;
  let leaked = false;
  for (const record of observedChildren)
    if (!record.closed) {
      leaked = true;
      record.child.kill("SIGKILL");
      await Promise.race([
        record.finished,
        new Promise((_, reject) =>
          setTimeout(
            () => reject(new Error("Owned worker cleanup failed")),
            1500,
          ),
        ),
      ]);
    }
  if (workerDirectory) await removeOwned(workerDirectory);
  assert.equal(leaked, false, "admission must close failed workers itself");
});

function signedFixture({
  script = source,
  controls = JSON.stringify(document),
  execution = "valid",
  releaseId = "11111111-1111-4111-8111-111111111111",
  gameId = "fixture-admission",
} = {}) {
  const manifestToml =
    `schema_version = 1\n[trainer]\nid = "fixture-main"\ngame_id = "${gameId}"\nversion = "1.2.3"\nruntime = "lua"\nentrypoint = "src/main.lua"\n[compatibility]\nplatform = "steam"\nsupported_builds = ["fixture-build-42"]\n` +
    (execution === "legacy"
      ? ""
      : `[execution]\n${execution === "no-abi" ? "" : 'abi = "tweakloom-lua54-v1"\n'}controls = "controls.json"\n`);
  const entries = [
    { name: "controls.json", data: Buffer.from(controls) },
    { name: "manifest.toml", data: Buffer.from(manifestToml) },
    { name: "src/main.lua", data: Buffer.from(script) },
  ];
  const fingerprint = createHash("sha256");
  for (const entry of entries) {
    const size = Buffer.alloc(8);
    size.writeBigUInt64BE(BigInt(entry.data.length));
    fingerprint.update(Buffer.from(entry.name));
    fingerprint.update(Buffer.from([0]));
    fingerprint.update(size);
    fingerprint.update(entry.data);
    fingerprint.update(Buffer.from([0]));
  }
  const archive = makeZip(entries);
  // Fictional asserted provenance only. These fields are not real publication/QA evidence.
  const signedDocument = {
    manifest_schema_version: 2,
    source_revision: {
      schema_version: 1,
      git_commit: "a".repeat(40),
      git_object_format: "sha1",
      workspace_path: "Labs/Fictional",
      inputs_sha256: "b".repeat(64),
    },
    build_environment: {
      python: "3.15.0",
      implementation: "cpython",
      platform: "win32",
      trainerctl: "0.1.0",
      cryptography: "fixture",
      zlib: "fixture",
    },
    release_id: releaseId.replaceAll("-", ""),
    game_id: gameId,
    trainer_id: "fixture-main",
    trainer_version: "1.2.3",
    game_build: "fixture-build-42",
    source_fingerprint: fingerprint.digest("hex"),
    test_fingerprint: "c".repeat(64),
    policy_revision: "d".repeat(64),
    archive_sha256: hash(archive),
    qa_id: "1".repeat(32),
    qa_evidence_sha256: "e".repeat(64),
    test_run_id: "2".repeat(32),
    permitted_modes: ["single-player-offline"],
    changelog:
      "Owned fictional fixture; no real provider, game, QA or publication claim.",
    created_utc: "2026-10-15T12:34:56Z",
    signature_algorithm: "Ed25519",
  };
  const pair = generateKeyPairSync("ed25519");
  const raw = pair.publicKey
    .export({ type: "spki", format: "der" })
    .subarray(-32);
  const signer = hash(raw);
  const alternatePair = generateKeyPairSync("ed25519");
  const alternateRaw = alternatePair.publicKey
    .export({ type: "spki", format: "der" })
    .subarray(-32);
  const alternateSigner = hash(alternateRaw);
  const manifest = Buffer.from(JSON.stringify(signedDocument));
  const signature = sign(null, manifest, pair.privateKey);
  const release = {
    game_id: signedDocument.game_id,
    title: "Fictional admission",
    summary: "Owned test only",
    genre: "Adventure",
    release_id: releaseId,
    trainer_id: signedDocument.trainer_id,
    trainer_version: signedDocument.trainer_version,
    game_build: signedDocument.game_build,
    permitted_modes: [...signedDocument.permitted_modes],
    archive_sha256: hash(archive),
    manifest_sha256: hash(manifest),
    archive_bytes: archive.length,
    channel: "stable",
    revision: 7,
  };
  const settings = downloadSettings(
    {
      TWEAKLOOM_PUBLISHER_KEYS: JSON.stringify({
        [signer]: raw.toString("base64"),
        [alternateSigner]: alternateRaw.toString("base64"),
      }),
      TWEAKLOOM_DOWNLOAD_BASE: "https://storage.example.invalid/fixture-bucket",
    },
    true,
  );
  const grant = () => ({
    release_id: releaseId,
    game_id: release.game_id,
    channel: "stable",
    revision: 7,
    archive_sha256: release.archive_sha256,
    manifest_sha256: release.manifest_sha256,
    archive_bytes: archive.length,
    manifest_base64: manifest.toString("base64"),
    signature_base64: signature.toString("base64"),
    signer_sha256: signer,
    url: "https://storage.example.invalid/fixture-bucket/unused-signed-fixture",
    expires_in: 60,
  });
  return {
    script,
    entries,
    archive,
    release,
    settings,
    manifest,
    signature,
    signer,
    grant,
    alternateGrant: () => ({
      ...grant(),
      signer_sha256: alternateSigner,
      signature_base64: sign(null, manifest, alternatePair.privateKey).toString(
        "base64",
      ),
    }),
  };
}

async function tree(directory) {
  const files = {};
  async function walk(folder, relative = "") {
    for (const entry of await fs.readdir(folder, { withFileTypes: true })) {
      // Custodian-owned files are intentionally locked and change during a lease.
      // Real storage-custody tests separately assert their exact crash/recovery bytes.
      if (relative === "" && ["runtime-custody.lock", "runtime-custody.active", "runtime-custody.storage-pending"].includes(entry.name)) continue;
      const name = relative ? relative + "/" + entry.name : entry.name;
      const filename = path.join(folder, entry.name);
      if (entry.isDirectory()) await walk(filename, name);
      else files[name] = (await fs.readFile(filename)).toString("base64");
    }
  }
  await walk(directory);
  return files;
}

async function setup(t, options = {}) {
  const configuredWorkerSettings = options.workerSettings ?? workerSettings;
  const directory = await fs.mkdtemp(
    path.join(workbench, "trainer-admission-profile-"),
  );
  const fixture = signedFixture(options);
  const store = createInstallStore(directory);
  const trusted = {
    ...verifyGrant(fixture.grant(), fixture.release, fixture.settings.keys),
    signer_sha256: fixture.signer,
  };
  const bundle = await verifyBundleArchive(fixture.archive, trusted.document, {
    includeEntries: true,
  });
  if (options.install !== false)
    await (
      await store.prepare(fixture.release, {
        archive: fixture.archive,
        trusted,
        entries: bundle.entries,
      })
    ).commit();
  const calls = [];
  // Explicit local fakes: these establish no real provider/session/entitlement evidence.
  const account = {
    authorizeDownload: async (selection, { signal } = {}) => {
      assert.deepEqual(selection, {
        releaseId: fixture.release.release_id,
        channel: "stable",
        revision: 7,
      });
      assert.ok(signal instanceof AbortSignal);
      calls.push("grant");
      return fixture.grant();
    },
  };
  const catalog = {
    getCatalog: async () => {
      calls.push("catalog");
      return { status: "ready", items: [structuredClone(fixture.release)] };
    },
  };
  const admission = createTrainerAdmission({
    settings: fixture.settings,
    account,
    catalog,
    directory,
    workerSettings: configuredWorkerSettings,
    installationStore: store,
  });
  const returned = [];
  t.after(async () => {
    admission.cancel();
    for (const opened of returned) await opened.close();
    await removeOwned(directory);
  });
  return {
    fixture,
    store,
    directory,
    account,
    catalog,
    calls,
    admission,
    returned,
    values: { archive: fixture.archive, trusted, entries: bundle.entries },
    createAdmission(overrides = {}) {
      return createTrainerAdmission({
        settings: fixture.settings,
        account,
        catalog,
        directory,
        workerSettings: configuredWorkerSettings,
        installationStore: createInstallStore(directory),
        ...overrides,
      });
    },
    async open(options) {
      const session = await admission.open(
        fixture.release.game_id,
        fixture.release.release_id,
        options,
      );
      returned.push(session);
      return session;
    },
    async payload() {
      const record = JSON.parse(
        await fs.readFile(
          path.join(
            directory,
            "installations",
            fixture.release.release_id + ".json",
          ),
        ),
      );
      return path.join(directory, "installations", record.directory, "payload");
    },
  };
}

function rejected(code = "admission_unavailable") {
  return (error) => {
    assert.equal(error.message, "Trainer admission unavailable");
    assert.equal(error.code, code);
    assert.equal(Object.hasOwn(error, "cause"), false);
    return true;
  };
}
const nextTurn = () => new Promise((resolve) => setImmediate(resolve));

export {
  createTrainerAdmission,
  createInstallStore,
  document,
  grants,
  hash,
  managedWorkerSettings,
  nextTurn,
  observedChildren,
  rejected,
  removeOwned,
  setup,
  signedFixture,
  source,
  tree,
  workerSettings,
};
