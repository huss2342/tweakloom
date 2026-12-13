// Actual fictional target/CAS under an independent Node owner's private pipes.
// This is transport/fence evidence, not online authorization or a game adapter.
import assert from "node:assert/strict";
import childProcess from "node:child_process";
import { createHash } from "node:crypto";
import fs from "node:fs/promises";
import path from "node:path";
import { performance } from "node:perf_hooks";
import { fileURLToPath } from "node:url";
import test from "node:test";

const root = fileURLToPath(new URL("../../../.workbench/", import.meta.url));
const built =
  process.env.TWEAKLOOM_BROKER_TEST_EXE ??
  path.join(
    root,
    "trainer-host-target/release/tweakloom-owned-broker-fixture.exe",
  );
const owner = fileURLToPath(
  new URL("./fixtures/broker-disconnect-owner.mjs", import.meta.url),
);
const windows = process.platform === "win32";
function deadline(promise, ms = 12000) {
  let timer;
  return Promise.race([
    promise,
    new Promise((_, reject) => {
      timer = setTimeout(
        () => reject(Error("Owned broker disconnect deadline")),
        ms,
      );
    }),
  ]).finally(() => clearTimeout(timer));
}
async function until(check, ms = 6000) {
  const end = performance.now() + ms;
  while (performance.now() < end) {
    const value = await check();
    if (value) return value;
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  assert.fail("Owned broker observation deadline");
}
async function boundedJson(filename) {
  const metadata = await fs.lstat(filename, { bigint: true });
  assert(
    metadata.isFile() &&
      !metadata.isSymbolicLink() &&
      metadata.nlink === 1n &&
      metadata.size <= 8192n,
  );
  return JSON.parse(await fs.readFile(filename, "utf8"));
}
async function setup(t) {
  const directory = await fs.realpath(
    await fs.mkdtemp(path.join(root, "broker-disconnect-")),
  );
  let child,
    closed = false,
    completion;
  t.after(async () => {
    let leaked = false;
    if (child && !closed) {
      try {
        await fs.writeFile(
          path.join(directory, "broker-disconnect-resume.json"),
          '{"schema_version":1}',
          { flag: "wx" },
        );
      } catch (error) {
        if (error.code !== "EEXIST") throw error;
      }
      if (child.connected) child.send({ op: "stop" });
      try {
        await deadline(completion, 11000);
      } catch {
        leaked = true;
        child.kill("SIGKILL");
        await deadline(completion, 4000);
      }
    }
    assert.equal(path.dirname(directory), path.resolve(root));
    assert(path.basename(directory).startsWith("broker-disconnect-"));
    assert.equal(await fs.realpath(directory), directory);
    await fs.rm(directory, { recursive: true, force: false });
    assert.equal(
      leaked,
      false,
      "Owned broker must close through its tested cleanup path",
    );
  });
  for (const name of [
    "tweakloom-owned-broker-fixture.exe",
    "tweakloom-owned-target-fixture.exe",
  ]) {
    const source = path.join(path.dirname(built), name);
    const metadata = await fs.lstat(source);
    assert(
      metadata.isFile() &&
        !metadata.isSymbolicLink() &&
        metadata.size > 0 &&
        metadata.size <= 32 * 1024 * 1024,
    );
    await fs.writeFile(path.join(directory, name), await fs.readFile(source), {
      flag: "wx",
    });
    assert.equal((await fs.lstat(path.join(directory, name))).nlink, 1);
  }
  const messages = [];
  child = childProcess.spawn(process.execPath, [owner], {
    cwd: directory,
    shell: false,
    windowsHide: true,
    stdio: ["pipe", "pipe", "pipe", "ipc"],
    env: Object.fromEntries(
      ["SystemRoot", "WINDIR", "TEMP", "TMP", "TMPDIR"]
        .filter((key) => typeof process.env[key] === "string")
        .map((key) => [key, process.env[key]]),
    ),
  });
  completion = new Promise((resolve) =>
    child.once("close", (code, signal) => {
      closed = true;
      resolve({ code, signal });
    }),
  );
  child.on("error", () => {
    messages.push({ status: "owner-failed", phase: "spawn" });
  });
  child.stdin.on("error", () => {});
  let output = 0,
    errors = 0,
    diagnostics = "";
  child.stdout.on("data", (bytes) => {
    output += bytes.length;
    assert(output <= 1024);
  });
  child.stderr.on("data", (bytes) => {
    errors += bytes.length;
    diagnostics += bytes.toString("utf8");
    assert(errors <= 1024);
  });
  child.on("message", (message) => {
    assert(messages.length < 32);
    messages.push(message);
  });
  const send = (value) =>
    new Promise((resolve, reject) =>
      child.send(value, (error) => (error ? reject(error) : resolve())),
    );
  const next = (status) =>
    until(() => {
      assert.equal(
        closed && !messages.some((message) => message.status === status),
        false,
        diagnostics,
      );
      assert.equal(
        messages.some((message) => message.status === "owner-failed"),
        false,
        JSON.stringify(
          messages.find((message) => message.status === "owner-failed"),
        ),
      );
      const index = messages.findIndex((message) => message.status === status);
      return index < 0 ? undefined : messages.splice(index, 1)[0];
    });
  await send({ op: "start", directory });
  await next("ready");
  let sequence = 0;
  const dispatch = async (op, fields = {}) => {
    const id = ++sequence;
    await send({ op: "frame", frame: { ...fields, op, request_id: id } });
    return id;
  };
  const reply = (id) =>
    until(() => {
      const index = messages.findIndex(
        (message) =>
          message.status === "reply" && message.frame.request_id === id,
      );
      return index < 0 ? undefined : messages.splice(index, 1)[0].frame;
    });
  return {
    directory,
    send,
    next,
    dispatch,
    reply,
    request: async (op, fields) => reply(await dispatch(op, fields)),
    observation: () =>
      boundedJson(path.join(directory, "broker-observation.json")),
    async signal(name) {
      await fs.writeFile(
        path.join(directory, name + ".pending"),
        '{"schema_version":1}',
        { flag: "wx" },
      );
      await fs.rename(
        path.join(directory, name + ".pending"),
        path.join(directory, name),
      );
    },
    async control(value) {
      const pending = path.join(directory, "broker-disconnect-control.pending");
      await fs.writeFile(pending, JSON.stringify({ sequence: 1, ...value }), {
        flag: "wx",
      });
      await fs.rename(pending, path.join(directory, "broker-control.json"));
    },
    async marker(name) {
      return until(async () => {
        try {
          return await boundedJson(path.join(directory, name));
        } catch (error) {
          if (error.code === "ENOENT") return undefined;
          throw error;
        }
      });
    },
    async closed() {
      const broker = await next("closed"),
        node = await deadline(completion);
      assert.deepEqual(node, { code: 0, signal: null });
      assert.equal(output, 0);
      assert.equal(errors, 0);
      assert.equal(broker.errors, 0);
      assert.equal(broker.trailing, 0);
      assert.equal(broker.signal, null);
      const value = await boundedJson(
        path.join(directory, "broker-observation.json"),
      );
      assert.equal(value.closed, true); // Actual held fixture retirement; separate from cleanup.
      return { broker, value };
    },
  };
}
const source = "return {}";
const number = (value) => ({
  kind: "number",
  default: value,
  min: -10,
  max: 10,
  step: 1,
});
const program = {
  abi: "tweakloom-lua54-v1",
  release_id: "1".repeat(32),
  source_sha256: createHash("sha256").update(source).digest("hex"),
  source,
  document: {
    schema_version: 1,
    controls: ["a", "b"].map((id, index) => ({
      id,
      label: id,
      description: "Owned disconnect fixture",
      required_benefits: [],
      bindings: [id],
      value: { ...number(index + 1), kind: "slider" },
    })),
    bindings: ["a", "b"].map((id, index) => ({ id, value: number(index + 1) })),
  },
};
const context = {
  game_id: "fixture-broker",
  game_build: "fixture-build-42",
  permitted_modes: ["single-player-offline"],
  subject_id: "2".repeat(32),
  deployment_id: "3".repeat(64),
};
async function batch(state) {
  assert.equal(
    (
      await state.request("init", {
        session_id: "4".repeat(32),
        program,
        context,
      })
    ).status,
    "ready",
  );
  const authority = async () => {
    const challenge = await state.request("challenge");
    return {
      challenge_id: challenge.challenge_id,
      release_id: program.release_id,
      subject_id: context.subject_id,
      deployment_id: context.deployment_id,
      revision: 1,
      grants: [],
      valid_for_ms: 60000,
    };
  };
  const prepared = await state.request("prepare", {
    action: { kind: "start" },
    authority: await authority(),
  });
  assert.equal(prepared.status, "ok");
  return state.dispatch("commit", {
    ticket_id: prepared.ticket_id,
    effects: [
      { binding: "a", value: 4 },
      { binding: "b", value: 5 },
    ],
    authority: await authority(),
  });
}
for (const mode of ["eof", "malformed"])
  test(
    `real ${mode} during the first dispatched CAS forbids the second and restores the first`,
    { skip: !windows },
    async (t) => {
      const state = await setup(t);
      await state.signal("broker-disconnect-pause.json");
      await batch(state);
      await state.marker("broker-disconnect-paused.json");
      const pending = await state.observation();
      assert.equal(pending.writes, 1);
      assert.equal(pending.values.a, 4);
      assert.equal(pending.values.b, 2);
      await state.send({ op: mode });
      await state.next(mode === "eof" ? "input-ended" : "malformed-sent");
      // Positive observation of the shared revocation fence while the first real
      // CAS is still held, rather than a scheduling sleep or a caller assertion.
      await state.marker("broker-disconnect-revoked.json");
      assert.equal((await state.observation()).writes, 1);
      await state.signal("broker-disconnect-resume.json");
      const { broker, value } = await state.closed();
      assert.equal(value.values.a, 1);
      assert.equal(value.values.b, 2);
      assert.equal(
        value.writes,
        2,
        "Only the first execution CAS and its restoration may write",
      );
      assert.equal(broker.code, mode === "eof" ? 0 : 2);
      assert.equal(value.io_closed, true);
      assert.deepEqual(value.typed_cleanup, {
        status: "restored",
        remaining: 0,
        restored: 1,
        conflicts: 0,
      });
    },
  );

for (const failure of ["ambiguous-unreadable", "external-conflict"])
  test(
    `disconnect cleanup preserves ${failure} obligations despite later fixture target retirement`,
    { skip: !windows },
    async (t) => {
      const state = await setup(t);
      await state.signal("broker-disconnect-pause.json");
      if (failure === "ambiguous-unreadable")
        await state.control({
          op: "fault",
          binding: "a",
          kind: "write_then_read_error",
        });
      await batch(state);
      await state.marker("broker-disconnect-paused.json");
      assert.equal((await state.observation()).writes, 1);
      if (failure === "external-conflict")
        await state.control({ op: "external", binding: "a", value: 8 });
      await state.send({ op: "eof" });
      await state.next("input-ended");
      await state.marker("broker-disconnect-revoked.json");
      await state.signal("broker-disconnect-resume.json");
      const { broker, value } = await state.closed();
      assert.equal(broker.code, 3);
      assert.equal(value.service_exit_code, 3);
      assert.equal(value.cleanup_outcome, "incomplete");
      assert.equal(value.io_closed, true);
      assert.deepEqual(value.typed_cleanup, {
        status: "incomplete",
        remaining: 1,
        restored: 0,
        conflicts: failure === "external-conflict" ? 1 : 0,
      });
      assert.equal(value.values.a, failure === "external-conflict" ? 8 : 4);
      assert.equal(value.values.b, 2);
      assert.equal(value.writes, 1);
      assert.equal(
        value.closed,
        true,
        "Fixture retirement must remain separate from incomplete restoration",
      );
    },
  );
