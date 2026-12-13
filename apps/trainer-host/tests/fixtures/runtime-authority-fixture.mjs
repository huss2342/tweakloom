// Owned HTTPS authority fixture, real native account/protocol/source composition.
// Responses and in-memory credentials are fictional; no live provider/DB proof.
import assert from "node:assert/strict";
import fs from "node:fs/promises";
import https from "node:https";
import tls from "node:tls";
import { fileURLToPath } from "node:url";
import { after, before } from "node:test";
import nativeAccount from "../../../launcher/desktop/auth-session.cjs";
import nativeProtocol from "../../../launcher/desktop/auth-protocol.cjs";
import nativeAuthority from "../../../launcher/desktop/runtime-authority.cjs";

const subject = "33333333-3333-4333-8333-333333333333";
const providerSession = "44444444-4444-4444-8444-444444444444";
const deploymentId = "2".repeat(64);
const token = "fictional-owned-runtime-access-token";
let certificate, key, originalAuthorities;

before(async () => {
  certificate = await fs.readFile(
    fileURLToPath(
      new URL(
        "../../../launcher/tests/fixtures/localhost-test.crt",
        import.meta.url,
      ),
    ),
  );
  key = await fs.readFile(
    fileURLToPath(
      new URL(
        "../../../launcher/tests/fixtures/localhost-test-key.txt",
        import.meta.url,
      ),
    ),
  );
  originalAuthorities = tls.getCACertificates("default");
  // Exact deliberately public fixture CA in this isolated Node test process only.
  tls.setDefaultCACertificates([
    ...originalAuthorities,
    certificate.toString(),
  ]);
});
after(() => {
  if (originalAuthorities) tls.setDefaultCACertificates(originalAuthorities);
});

function gate() {
  let enter, release;
  return {
    reached: new Promise((resolve) => {
      enter = resolve;
    }),
    waiting: new Promise((resolve) => {
      release = resolve;
    }),
    enter() {
      enter();
    },
    resume() {
      release();
    },
  };
}

export async function runtimeAuthorityFixture(t, fixture) {
  const requests = [],
    pauses = new Map(),
    grantsByRequest = new Map(),
    errors = [];
  let runtimeCalls = 0,
    validForMs = 30000;
  const server = https.createServer(
    { cert: certificate, key },
    async (request, response) => {
      try {
        assert.equal(request.headers.authorization, "Bearer " + token);
        assert.equal(request.headers.cookie, undefined);
        const chunks = [];
        let size = 0;
        for await (const chunk of request) {
          size += chunk.length;
          assert.ok(size <= 4096);
          chunks.push(chunk);
        }
        const body = chunks.length
          ? JSON.parse(Buffer.concat(chunks))
          : undefined;
        requests.push({ method: request.method, path: request.url, body });
        response.setHeader("Content-Type", "application/json");
        response.setHeader("Cache-Control", "no-store");
        if (request.method === "GET" && request.url === "/v1/me") {
          response.end(
            JSON.stringify({
              data: {
                subject,
                plan_id: "pro",
                benefits: ["premium-tools"],
                membership_expires_at: null,
              },
            }),
          );
        } else if (
          request.method === "POST" &&
          request.url === `/v1/releases/${fixture.release.release_id}/download`
        ) {
          assert.deepEqual(body, {
            channel: "stable",
            revision: fixture.release.revision,
          });
          response.end(JSON.stringify({ data: fixture.grant() }));
        } else if (
          request.method === "POST" &&
          request.url === `/v1/releases/${fixture.release.release_id}/runtime`
        ) {
          const count = ++runtimeCalls;
          assert.deepEqual(Object.keys(body).sort(), [
            "archive_sha256",
            "channel",
            "channel_revision",
            "deployment_id",
            "game_build",
            "game_id",
            "manifest_sha256",
            "mode",
            "nonce",
            "request_seq",
          ]);
          assert.equal(body.archive_sha256, fixture.release.archive_sha256);
          assert.equal(body.manifest_sha256, fixture.release.manifest_sha256);
          assert.equal(body.game_id, fixture.release.game_id);
          assert.equal(body.game_build, fixture.release.game_build);
          assert.equal(body.channel_revision, fixture.release.revision);
          assert.equal(body.mode, "single-player-offline");
          assert.equal(body.deployment_id, deploymentId);
          assert.match(body.nonce, /^[a-f0-9]{64}$/);
          assert.ok(
            Number.isSafeInteger(body.request_seq) && body.request_seq > 0,
          );
          const pause = pauses.get(count);
          if (pause) {
            pause.enter();
            await pause.waiting;
          }
          if (!response.destroyed)
            response.end(
              JSON.stringify({
                data: {
                  ...body,
                  release_id: fixture.release.release_id,
                  subject,
                  session_id: providerSession,
                  grants: grantsByRequest.get(count) ?? ["premium-tools"],
                  valid_for_ms: validForMs,
                },
              }),
            );
        } else if (
          request.method === "POST" &&
          request.url.startsWith("/auth/v1/logout")
        ) {
          response.writeHead(204);
          response.end();
        } else {
          response.writeHead(404);
          response.end(JSON.stringify({ error: { code: "not_found" } }));
        }
      } catch (error) {
        errors.push(error);
        if (!response.destroyed) {
          response.writeHead(500);
          response.end('{"error":{"code":"internal_error"}}');
        }
      }
    },
  );
  server.on("tlsClientError", () => {});
  await new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", resolve);
  });
  const origin = `https://127.0.0.1:${server.address().port}`;
  const protocol = nativeProtocol.createAuthProtocol({
    issuer: origin + "/auth/v1",
    publicKey: "sb_publishable_owned_runtime_fixture",
    provider: "github",
    apiOrigin: origin,
  });
  let stored = {
    accessToken: token,
    refreshToken: "fictional-owned-refresh-token",
    expiresAt: Math.floor(Date.now() / 1000) + 3600,
  };
  const account = nativeAccount.createAccountSession({
    configured: true,
    protocol,
    vault: {
      available: () => true,
      load: async () => stored,
      save: async (value) => {
        stored = value;
      },
      clear: async () => {
        stored = null;
      },
    },
  });
  const sources = [];
  t.after(async () => {
    for (const pause of pauses.values()) pause.resume();
    for (const source of sources) source.dispose();
    account.dispose();
    server.closeAllConnections();
    await new Promise((resolve) => server.close(resolve));
    assert.deepEqual(
      errors,
      [],
      "owned HTTPS fixture rejected an unexpected protocol request",
    );
  });
  return {
    account,
    protocol,
    requests,
    origin,
    deploymentId,
    get runtimeCalls() {
      return runtimeCalls;
    },
    set validForMs(value) {
      validForMs = value;
    },
    pauseRequest(count) {
      const value = gate();
      pauses.set(count, value);
      return value;
    },
    grantsAt(count, grants) {
      grantsByRequest.set(count, grants);
    },
    async authority() {
      const source = await nativeAuthority.createRuntimeAuthority({
        account,
        release: fixture.release,
        mode: "single-player-offline",
        deploymentId,
      });
      sources.push(source);
      return source;
    },
  };
}
