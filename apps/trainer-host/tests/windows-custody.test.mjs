// Actual Windows process handles + optimized Lua + independent owned broker.
import assert from "node:assert/strict";
import childProcess from "node:child_process";
import { createHash } from "node:crypto";
import fs from "node:fs/promises";
import path from "node:path";
import { performance } from "node:perf_hooks";
import { fileURLToPath } from "node:url";
import test from "node:test";
import nativeWorker from "../../launcher/desktop/trainer-worker.cjs";
import nativeGuardian from "../../launcher/desktop/lua-guardian.cjs";
import { observeOwnedProcess } from "./fixtures/windows-custody-observe.mjs";

const { createTrainerWorker } = nativeWorker;
const { createLuaGuardian } = nativeGuardian;

const windows = process.platform === "win32";
const workbench = fileURLToPath(
  new URL("../../../.workbench/", import.meta.url),
);
const compiled = path.join(workbench, "trainer-host-target/release");
const coordinatorScript = fileURLToPath(
  new URL("./fixtures/windows-custody-coordinator.mjs", import.meta.url),
);
const hash = (bytes) => createHash("sha256").update(bytes).digest("hex");
const images = [
  "tweakloom-trainer-host.exe",
  "tweakloom-lua-guardian.exe",
  "tweakloom-owned-broker-fixture.exe",
  "tweakloom-owned-target-fixture.exe",
  "tweakloom-owned-process-observer.exe",
];

function deadline(promise, ms = 12000) {
  let timer;
  return Promise.race([
    promise,
    new Promise((_, reject) => {
      timer = setTimeout(
        () => reject(new Error("Owned Windows custody operation timed out")),
        ms,
      );
    }),
  ]).finally(() => clearTimeout(timer));
}

async function setup(t) {
  const directory = await fs.mkdtemp(
    path.join(workbench, "trainer-windows-custody-"),
  );
  const children = [];
  t.after(async () => {
    let leaked = false;
    for (const record of children)
      if (!record.closed) {
        leaked = true;
        record.child.kill("SIGKILL");
        await deadline(record.finished, 4000);
      }
    const relative = path.relative(workbench, path.resolve(directory));
    assert.ok(
      relative && !relative.startsWith("..") && !path.isAbsolute(relative),
    );
    assert.equal(await fs.realpath(directory), path.resolve(directory));
    assert.ok(path.basename(directory).startsWith("trainer-windows-custody-"));
    await fs.rm(directory, { recursive: true, force: false });
    assert.equal(
      leaked,
      false,
      "All owned fixture processes must exit through their tested custody path",
    );
  });
  for (const image of images) {
    const bytes = await fs.readFile(path.join(compiled, image));
    const filename = path.join(directory, image);
    await fs.writeFile(filename, bytes, { flag: "wx", mode: 0o700 });
    const metadata = await fs.lstat(filename, { bigint: true });
    assert.ok(metadata.isFile());
    assert.equal(metadata.nlink, 1n);
  }
  const track = (child) => {
    const record = { child, closed: false };
    record.finished = new Promise((resolve) =>
      child.once("close", (code, signal) => {
        record.closed = true;
        resolve({ code, signal });
      }),
    );
    children.push(record);
    return record;
  };
  return {
    directory,
    track,
    async observation() {
      const file = path.join(directory, "broker-observation.json");
      const metadata = await fs.lstat(file, { bigint: true });
      assert.ok(metadata.isFile());
      assert.equal(metadata.nlink, 1n);
      assert.ok(metadata.size <= 8192n);
      return JSON.parse(await fs.readFile(file, "utf8"));
    },
  };
}

async function coordinator(t) {
  const state = await setup(t);
  const child = childProcess.spawn(process.execPath, [coordinatorScript], {
    cwd: state.directory,
    windowsHide: true,
    shell: false,
    stdio: ["pipe", "pipe", "pipe", "ipc"],
    env: Object.fromEntries(
      ["SystemRoot", "WINDIR", "TEMP", "TMP"]
        .filter((key) => process.env[key])
        .map((key) => [key, process.env[key]]),
    ),
  });
  const record = state.track(child),
    messages = [],
    waiters = [];
  let output = "",
    errors = "";
  child.stdout.on("data", (bytes) => {
    output += bytes;
    assert.ok(output.length <= 1024);
  });
  child.stderr.on("data", (bytes) => {
    errors += bytes;
    assert.ok(errors.length <= 1024);
  });
  child.on("message", (message) => {
    const waiter = waiters.shift();
    if (waiter) waiter(message);
    else messages.push(message);
  });
  const next = () =>
    deadline(
      messages.length
        ? Promise.resolve(messages.shift())
        : new Promise((resolve) => waiters.push(resolve)),
    );
  const send = (command) =>
    new Promise((resolve, reject) =>
      child.send(command, (error) => (error ? reject(error) : resolve())),
    );
  await send({ directory: state.directory });
  const ready = await next();
  assert.equal(ready.status, "ready");
  const observer = observeOwnedProcess(state.directory, ready.guardian_pid, {
    mode: "runtime",
  });
  state.track(observer.child);
  const held = await deadline(observer.ready);
  assert.equal(held.coordinator_pid, child.pid);
  assert.equal(held.broker_pid, ready.broker_pid);
  assert.equal(held.guardian_pid, ready.guardian_pid);
  assert.notEqual(held.worker_pid, held.guardian_pid);
  assert.equal((await state.observation()).values.a, 2);
  return {
    ...state,
    child,
    record,
    observer,
    held,
    next,
    send,
    diagnostics: () => ({ output, errors }),
  };
}

for (const variant of [
  "ordinary EOF",
  "abrupt parent death",
  "external conflict",
  "forced guardian death",
])
  test(
    `Windows custody: ${variant} during a real blocked Lua C call`,
    { skip: !windows, timeout: 22000 },
    async (t) => {
      const state = await coordinator(t);
      if (variant === "external conflict") {
        const temporary = path.join(state.directory, "broker-control.pending");
        await fs.writeFile(
          temporary,
          JSON.stringify({
            sequence: 1,
            op: "external",
            binding: "a",
            value: 7,
          }),
          { flag: "wx" },
        );
        await fs.rename(
          temporary,
          path.join(state.directory, "broker-control.json"),
        );
      }
      await state.send({ op: "block" });
      assert.equal((await state.next()).status, "blocked");
      const started = performance.now();
      if (
        variant === "abrupt parent death" ||
        variant === "external conflict"
      ) {
        assert.equal(state.child.kill("SIGKILL"), true);
      } else {
        await state.send({
          op: variant === "forced guardian death" ? "kill_guardian" : "close",
        });
        const closed = await state.next();
        assert.equal(closed.status, "closed");
        if (variant === "forced guardian death") {
          assert.equal(closed.worker_error, "worker_cleanup_unconfirmed");
          assert.equal(closed.worker_finished.status, "cleanup-unconfirmed");
        } else {
          assert.equal(closed.worker_error, null);
          assert.equal(closed.worker_finished.status, "closed");
        }
        assert.equal(closed.cleanup.remaining, 0);
        assert.equal(closed.cleanup.status, "restored");
        assert.equal(closed.cleanup.restored, 1);
      }
      const held = await deadline(state.observer.finished);
      assert.equal(held.worker_exited, true);
      assert.equal(held.broker_exited, true);
      assert.equal(held.target_exited, true);
      assert.equal(held.target_exit_code, 0);
      const actual = await state.observation();
      assert.equal(actual.closed, true);
      const conflict = variant === "external conflict";
      const parentKilled = conflict || variant === "abrupt parent death";
      // Parent death also closes the reply pipe. A transport fault is separate
      // from the actual journal result captured before fixture target retirement.
      assert.ok(
        (parentKilled ? [2, conflict ? 3 : 0] : [0]).includes(
          held.broker_exit_code,
        ),
      );
      assert.equal(actual.service_exit_code, held.broker_exit_code);
      assert.equal(actual.io_closed, true);
      assert.equal(
        actual.typed_cleanup.status,
        conflict ? "incomplete" : "restored",
      );
      assert.equal(actual.typed_cleanup.remaining, conflict ? 1 : 0);
      // Explicit close already consumed its one restoration above; final EOF
      // correctly reports zero new restorations for the now-empty journal.
      assert.equal(
        actual.typed_cleanup.restored,
        parentKilled && !conflict ? 1 : 0,
      );
      assert.equal(actual.typed_cleanup.conflicts, conflict ? 1 : 0);
      assert.equal(
        actual.cleanup_outcome,
        actual.service_exit_code === 2
          ? "unconfirmed"
          : conflict
            ? "incomplete"
            : "confirmed",
      );
      assert.equal(actual.values.a, conflict ? 7 : 1);
      await deadline(state.record.finished);
      assert.ok(performance.now() - started < 10000);
      assert.deepEqual(state.diagnostics(), { output: "", errors: "" });
    },
  );

test(
  "Windows guardian startup pin failure never spawns Lua or guardian",
  { skip: !windows, timeout: 10000 },
  async (t) => {
    const state = await setup(t),
      spawn = childProcess.spawn;
    let count = 0;
    t.after(() => {
      childProcess.spawn = spawn;
    });
    childProcess.spawn = function (...args) {
      count++;
      return Reflect.apply(spawn, this, args);
    };
    const executable = path.join(state.directory, "tweakloom-trainer-host.exe");
    const worker = createTrainerWorker({
      executable,
      sha256: hash(await fs.readFile(executable)),
      guardian: createLuaGuardian({
        executable: path.join(state.directory, "tweakloom-lua-guardian.exe"),
        sha256: "0".repeat(64),
      }),
    });
    const source = "return {}";
    await assert.rejects(
      worker.initialize({
        abi: "tweakloom-lua54-v1",
        release_id: "1".repeat(32),
        source,
        source_sha256: hash(Buffer.from(source)),
        document: { schema_version: 1, controls: [], bindings: [] },
      }),
      (error) => error.code === "worker_unavailable",
    );
    await worker.close();
    assert.equal(count, 0);
  },
);
