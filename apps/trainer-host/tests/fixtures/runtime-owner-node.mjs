// Owned Node coordinator for crash/EOF tests. Only the parent fixture supplies input.
import assert from "node:assert/strict";
import childProcess from "node:child_process";
import fs from "node:fs/promises";
import path from "node:path";
import { performance } from "node:perf_hooks";
import { fileURLToPath } from "node:url";
import ownerModule from "../../../launcher/desktop/runtime-owner.cjs";

const workbench = fileURLToPath(
  new URL("../../../../.workbench/", import.meta.url),
);
let owner,
  context,
  program,
  settings,
  child,
  childClosed,
  closed = false,
  pressure = false,
  pauseOnChallenge = false,
  sequence = 0;
const previous = childProcess.spawn;
childProcess.spawn = function (image, ...args) {
  const result = Reflect.apply(previous, this, [image, ...args]);
  if (image === settings?.executable) {
    child = result;
    childClosed = new Promise((resolve) =>
      child.once("close", () => {
        closed = true;
        resolve();
      }),
    );
    child.stdout.on("data", (bytes) => {
      if (!pauseOnChallenge) return;
      assert(bytes.length <= 32768);
      const value = JSON.parse(bytes);
      if (value.status === "ok" && Number.isSafeInteger(value.challenge_id)) {
        pauseOnChallenge = false;
        child.stdout.pause();
        void send({ status: "output-paused" }).catch(() => {});
      }
    });
  }
  return result;
};
const send = (value) =>
  new Promise((resolve, reject) => {
    if (!process.connected) return reject(Error("Fixture parent disconnected"));
    process.send(value, (error) => (error ? reject(error) : resolve()));
  });
const authority = (ttl = 10000) => ({
  release_id: program.release_id,
  subject_id: context.subject_id,
  deployment_id: context.deployment_id,
  revision: ++sequence,
  grants: ["premium-tools"],
  expires_at_mono_ms: performance.now() + ttl,
});
async function handle(message) {
  assert(message && typeof message === "object");
  if (message.op === "start") {
    assert.equal(owner, undefined);
    settings = message.settings;
    program = message.program;
    context = message.context;
    const absolute = path.resolve(message.profile),
      relative = path.relative(workbench, absolute);
    assert(
      relative && !relative.startsWith("..") && !path.isAbsolute(relative),
    );
    assert.equal(await fs.realpath(absolute), absolute);
    assert.equal(
      path.basename(path.dirname(absolute)).startsWith("runtime-owner-"),
      true,
    );
    const config = ownerModule.createRuntimeOwner(settings);
    owner = await ownerModule.acquireRuntimeOwner(
      config,
      absolute,
      message.releaseId,
    );
    void owner.finished.then(() => {
      if (!pressure && process.connected) process.disconnect();
    });
    await owner.activate(program, context, authority());
    await send({ status: "active", owner_pid: child.pid });
  } else if (message.op === "action" || message.op === "pressure-action") {
    assert(owner);
    await send({ status: "dispatching" });
    const ticket = await owner.prepare(
      message.action,
      authority(message.ttl ?? 10000),
    );
    assert.equal(Object.isFrozen(ticket), true);
    assert.deepEqual(Reflect.ownKeys(ticket), []);
    if (message.op === "pressure-action") {
      pressure = true;
      pauseOnChallenge = true;
    }
    await owner.commit(ticket, authority(message.ttl ?? 10000));
    await send({ status: "applied" });
  } else if (message.op === "pressure-status") {
    await send({
      status: "pressure-status",
      buffered: child.stdout.readableLength,
      paused: child.stdout.isPaused(),
    });
  } else if (message.op === "resume-output") {
    pauseOnChallenge = false;
    child.stdout.resume();
    await send({ status: "output-resumed" });
  } else if (message.op === "eof") {
    assert(child && !closed);
    child.stdin.end();
    await send({ status: "eof-sent" });
  } else if (message.op === "malformed") {
    assert(child && !closed);
    child.stdin.write("{invalid-private-runtime-fixture}\n");
    await send({ status: "fault-sent" });
  } else if (message.op === "close") {
    await owner.close();
    await childClosed;
    await send({ status: "closed" });
    process.disconnect();
  } else throw Error("Invalid owned fixture command");
}
process.on("message", (message) => {
  void handle(message).catch(async (error) => {
    await send({
      status: "operation-error",
      code: typeof error.code === "string" ? error.code : "fixture_error",
    }).catch(() => {});
  });
});
process.on("disconnect", () => {
  void (async () => {
    if (owner && !closed) {
      try {
        await owner.close();
      } catch {
        /* Parent killed this owned coordinator in crash cases. */
      }
    }
  })().catch(() => {});
});
