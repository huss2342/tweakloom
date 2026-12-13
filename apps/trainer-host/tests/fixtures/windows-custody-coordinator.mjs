// Owned coordinator fixture. Authority here is an explicit test assertion;
// real account/JWT/live-policy composition remains covered by bridge/API tests.
import assert from "node:assert/strict";
import childProcess from "node:child_process";
import { createHash } from "node:crypto";
import fs from "node:fs/promises";
import path from "node:path";
import { performance } from "node:perf_hooks";
import { fileURLToPath } from "node:url";
import nativeWorker from "../../../launcher/desktop/trainer-worker.cjs";
import nativeBroker from "../../../launcher/desktop/trainer-broker.cjs";
import nativeGuardian from "../../../launcher/desktop/lua-guardian.cjs";

const { createTrainerWorker } = nativeWorker;
const { createTrainerBroker } = nativeBroker;
const { createLuaGuardian } = nativeGuardian;

const workbench = fileURLToPath(
  new URL("../../../../.workbench/", import.meta.url),
);
const hash = (bytes) => createHash("sha256").update(bytes).digest("hex");
const source = `return {
 on_start=function() return {{binding='a',value=2}} end,
 on_set=function() string.find(string.rep('a',10000),string.rep('a*',32)..'b'); return {} end
}`;
const document = {
  schema_version: 1,
  controls: [
    {
      id: "a",
      label: "A",
      description: "Owned blocked C call",
      required_benefits: [],
      bindings: ["a"],
      value: { kind: "slider", default: 1, min: -10, max: 10, step: 1 },
    },
  ],
  bindings: [
    {
      id: "a",
      value: { kind: "number", default: 1, min: -10, max: 10, step: 1 },
    },
  ],
};
const program = {
  abi: "tweakloom-lua54-v1",
  release_id: "1".repeat(32),
  source_sha256: hash(Buffer.from(source)),
  source,
  document,
};
const context = {
  game_id: "fixture-broker",
  game_build: "fixture-build-42",
  permitted_modes: ["single-player-offline"],
  subject_id: "2".repeat(32),
  deployment_id: "3".repeat(64),
};
const send = (value) =>
  new Promise((resolve, reject) =>
    process.send(value, (error) => (error ? reject(error) : resolve())),
  );
let revision = 0;
const authority = () => ({
  release_id: program.release_id,
  subject_id: context.subject_id,
  deployment_id: context.deployment_id,
  revision: ++revision,
  grants: [],
  expires_at_mono_ms: performance.now() + 60000,
});

process.once("message", async (config) => {
  let worker, broker, guardianChild, brokerChild, pending;
  try {
    assert.equal(process.platform, "win32");
    const directory = path.resolve(config.directory),
      relative = path.relative(workbench, directory);
    assert.ok(
      relative && !relative.startsWith("..") && !path.isAbsolute(relative),
    );
    assert.ok(path.basename(directory).startsWith("trainer-windows-custody-"));
    assert.equal(await fs.realpath(directory), directory);
    const guardianPath = path.join(directory, "tweakloom-lua-guardian.exe");
    const brokerPath = path.join(
      directory,
      "tweakloom-owned-broker-fixture.exe",
    );
    const workerPath = path.join(directory, "tweakloom-trainer-host.exe");
    const spawn = childProcess.spawn;
    childProcess.spawn = function (executable, ...args) {
      const child = Reflect.apply(spawn, this, [executable, ...args]);
      if (executable === guardianPath) guardianChild = child;
      if (executable === brokerPath) brokerChild = child;
      return child;
    };
    worker = createTrainerWorker({
      executable: workerPath,
      sha256: hash(await fs.readFile(workerPath)),
      guardian: createLuaGuardian({
        executable: guardianPath,
        sha256: hash(await fs.readFile(guardianPath)),
      }),
    });
    broker = createTrainerBroker({
      executable: brokerPath,
      sha256: hash(await fs.readFile(brokerPath)),
    });
    await broker.initialize(program, context);
    await worker.initialize(program);
    const ticket = await broker.prepare({ kind: "start" }, authority());
    const effects = await worker.execute(
      ticket.action,
      ticket.snapshot,
      ticket.grants,
    );
    await broker.commit(ticket, effects, authority());
    await send({
      status: "ready",
      guardian_pid: guardianChild.pid,
      broker_pid: brokerChild.pid,
    });
    process.on("message", async (command) => {
      try {
        if (command.op === "block") {
          const ticket = await broker.prepare(
            { kind: "set", control_id: "a", value: 3 },
            authority(),
          );
          let completed = false;
          pending = worker.execute(
            ticket.action,
            ticket.snapshot,
            ticket.grants,
          );
          pending.then(
            () => {
              completed = true;
            },
            () => {
              completed = true;
            },
          );
          await new Promise((resolve) => setTimeout(resolve, 150));
          assert.equal(
            completed,
            false,
            "Real optimized Lua must still be inside the unresponsive C call",
          );
          await send({ status: "blocked", guardian_pid: guardianChild.pid });
        } else if (command.op === "close" || command.op === "kill_guardian") {
          if (command.op === "kill_guardian")
            assert.equal(guardianChild.kill("SIGKILL"), true);
          let workerError = null;
          try {
            await worker.close();
          } catch (error) {
            workerError = error.code;
          }
          const workerFinished = await worker.finished;
          if (pending) await pending.catch(() => {});
          const cleanup = await broker.close();
          await send({
            status: "closed",
            worker_error: workerError,
            worker_finished: workerFinished,
            cleanup,
          });
          process.disconnect();
        } else throw new Error("Unknown fixture command");
      } catch {
        await send({ status: "error" });
        process.disconnect();
      }
    });
  } catch {
    try {
      await worker?.close();
    } catch {}
    try {
      await broker?.close();
    } catch {}
    if (process.connected) await send({ status: "error" });
    process.disconnect();
  }
});
