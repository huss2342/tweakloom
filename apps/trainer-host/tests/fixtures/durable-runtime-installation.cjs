"use strict";
// Cooperative fixture bytes only. This exercises the real store and offline
// recovery parsers; it is not publisher/account admission or game QA evidence.
const assert = require("node:assert/strict");
const fs = require("node:fs/promises");
const path = require("node:path");
const { createHash, generateKeyPairSync, sign } = require("node:crypto");
const { makeZip } = require("../../../launcher/tests/fixtures/zip.cjs");
const {
  createInstallStore,
} = require("../../../launcher/desktop/install-store.cjs");
const {
  createProfileCustody,
} = require("../../../launcher/desktop/profile-custody.cjs");
const {
  prepareTrainerProgram,
} = require("../../../launcher/desktop/execution-program.cjs");
const hash = (bytes) => createHash("sha256").update(bytes).digest("hex");

async function stageInstallation(directory, profile, program, context) {
  const metadata = `schema_version = 1\n[trainer]\nid = "fixture-main"\ngame_id = "${context.game_id}"\nversion = "1.2.3"\nruntime = "lua"\nentrypoint = "src/main.lua"\n[compatibility]\nplatform = "steam"\nsupported_builds = ["${context.game_build}"]\n[execution]\nabi = "tweakloom-lua54-v1"\ncontrols = "controls.json"\n`;
  const entries = [
    {
      name: "controls.json",
      data: Buffer.from(JSON.stringify(program.document)),
    },
    { name: "manifest.toml", data: Buffer.from(metadata) },
    { name: "src/main.lua", data: Buffer.from(program.source) },
  ];
  const fingerprint = createHash("sha256");
  for (const entry of entries) {
    const length = Buffer.alloc(8);
    length.writeBigUInt64BE(BigInt(entry.data.length));
    fingerprint.update(Buffer.from(entry.name));
    fingerprint.update(Buffer.from([0]));
    fingerprint.update(length);
    fingerprint.update(entry.data);
    fingerprint.update(Buffer.from([0]));
  }
  const archive = makeZip(entries);
  const document = {
    release_id: program.release_id,
    trainer_id: "fixture-main",
    game_id: context.game_id,
    trainer_version: "1.2.3",
    game_build: context.game_build,
    archive_sha256: hash(archive),
    source_fingerprint: fingerprint.digest("hex"),
  };
  const manifest = Buffer.from(JSON.stringify(document));
  const pair = generateKeyPairSync("ed25519");
  const signature = sign(null, manifest, pair.privateKey);
  const signer = hash(
    pair.publicKey.export({ type: "spki", format: "der" }).subarray(-32),
  );
  // The actual private/public keys are never configured as current recovery trust.
  assert.deepEqual(prepareTrainerProgram(entries, document), program);
  const id = program.release_id;
  const selected = {
    release_id: `${id.slice(0, 8)}-${id.slice(8, 12)}-${id.slice(12, 16)}-${id.slice(16, 20)}-${id.slice(20)}`,
    archive_sha256: hash(archive),
    manifest_sha256: hash(manifest),
    archive_bytes: archive.length,
  };
  const executable = path.join(directory, "tweakloom-profile-custodian.exe");
  const custody = createProfileCustody({
    executable,
    sha256: hash(await fs.readFile(executable)),
  });
  const store = createInstallStore(profile, { custody });
  const prepared = await store.prepare(selected, {
    archive,
    entries,
    trusted: { manifest, signature, signer_sha256: signer, document },
  });
  await prepared.commit();
  return store;
}
module.exports = Object.freeze({ stageInstallation });
