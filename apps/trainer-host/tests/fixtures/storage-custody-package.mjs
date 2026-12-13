// Signed fictional storage input, never executed and never publisher evidence.
import { createHash, generateKeyPairSync, sign } from "node:crypto";
import zip from "../../../launcher/tests/fixtures/zip.cjs";
const hash = (bytes) => createHash("sha256").update(bytes).digest("hex");

export function storagePackage() {
  const entries = [
    {
      name: "manifest.toml",
      data: Buffer.from(
        'schema_version=1\n[trainer]\nid="fixture-storage"\ngame_id="fixture-storage"\nversion="1.2.3"\nruntime="lua"\nentrypoint="src/main.lua"\n[compatibility]\nplatform="steam"\nsupported_builds=["fictional-build"]\n',
      ),
    },
    {
      name: "src/main.lua",
      data: Buffer.from("-- Fictional storage fixture. Never executed.\n"),
    },
  ];
  const fingerprint = createHash("sha256");
  for (const entry of entries) {
    const size = Buffer.alloc(8);
    size.writeBigUInt64BE(BigInt(entry.data.length));
    fingerprint
      .update(entry.name)
      .update(Buffer.from([0]))
      .update(size)
      .update(entry.data)
      .update(Buffer.from([0]));
  }
  const archive = zip.makeZip(entries);
  const releaseId = "12345678-1234-4234-8234-123456789abc";
  const document = {
    manifest_schema_version: 2,
    source_revision: {
      schema_version: 1,
      git_commit: "a".repeat(40),
      git_object_format: "sha1",
      workspace_path: "fictional/storage",
      inputs_sha256: "b".repeat(64),
    },
    build_environment: {
      python: "fixture",
      implementation: "fixture",
      platform: "win32",
      trainerctl: "fixture",
      cryptography: "fixture",
      zlib: "fixture",
    },
    release_id: releaseId.replaceAll("-", ""),
    game_id: "fixture-storage",
    trainer_id: "fixture-storage",
    trainer_version: "1.2.3",
    game_build: "fictional-build",
    source_fingerprint: fingerprint.digest("hex"),
    test_fingerprint: "c".repeat(64),
    policy_revision: "d".repeat(64),
    archive_sha256: hash(archive),
    qa_id: "1".repeat(32),
    qa_evidence_sha256: "e".repeat(64),
    test_run_id: "2".repeat(32),
    permitted_modes: ["single-player-offline"],
    changelog:
      "Owned fictional storage input. No actual QA, publisher, provider or game claim.",
    created_utc: "2026-10-15T12:34:56Z",
    signature_algorithm: "Ed25519",
  };
  const pair = generateKeyPairSync("ed25519");
  const publicKey = pair.publicKey
    .export({ type: "spki", format: "der" })
    .subarray(-32);
  const signer = hash(publicKey);
  const manifest = Buffer.from(JSON.stringify(document));
  const signature = sign(null, manifest, pair.privateKey);
  const release = {
    release_id: releaseId,
    game_id: document.game_id,
    trainer_id: document.trainer_id,
    trainer_version: document.trainer_version,
    game_build: document.game_build,
    permitted_modes: document.permitted_modes,
    archive_sha256: hash(archive),
    manifest_sha256: hash(manifest),
    archive_bytes: archive.length,
    channel: "stable",
    revision: 1,
  };
  return {
    release,
    archive: archive.toString("base64"),
    publicKey: publicKey.toString("base64"),
    grant: {
      release_id: releaseId,
      game_id: release.game_id,
      channel: "stable",
      revision: 1,
      archive_sha256: release.archive_sha256,
      manifest_sha256: release.manifest_sha256,
      archive_bytes: archive.length,
      manifest_base64: manifest.toString("base64"),
      signature_base64: signature.toString("base64"),
      signer_sha256: signer,
      url: "https://fixture.invalid/unused",
      expires_in: 60,
    },
  };
}
