// Actual normal Rust helper + separate owned Node clients. No trainer execution,
// broker cleanup, real entitlement, ReFS execution or power-loss claim.
import assert from "node:assert/strict";
import childProcess from "node:child_process";
import { createHash } from "node:crypto";
import fs from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import test from "node:test";
import { storagePackage } from "./fixtures/storage-custody-package.mjs";

const windows = process.platform === "win32";
const workbench = fileURLToPath(
  new URL("../../../.workbench/", import.meta.url),
);
const script = fileURLToPath(
  new URL("./fixtures/storage-custody-owner.mjs", import.meta.url),
);
const built =
  process.env.TWEAKLOOM_STORAGE_CUSTODIAN_TEST_EXE ??
  path.join(
    workbench,
    "trainer-host-target/debug/tweakloom-profile-custodian.exe",
  );
const hash = (bytes) => createHash("sha256").update(bytes).digest("hex");
function deadline(promise, ms = 6000) {
  let timer;
  return Promise.race([
    promise,
    new Promise((_, reject) => {
      timer = setTimeout(
        () => reject(Error("Owned storage custody deadline")),
        ms,
      );
    }),
  ]).finally(() => clearTimeout(timer));
}
async function setup(t) {
  await fs.mkdir(workbench, { recursive: true });
  const directory = await fs.realpath(
    await fs.mkdtemp(path.join(workbench, "storage-custody-process-")),
  );
  const records = [];
  t.after(async () => {
    let unclosed = false;
    for (const record of records) {
      if (!record.closed) {
        unclosed = true;
        for (let attempt = 0; attempt < 3 && !record.closed; attempt++) {
          try {
            record.child.kill("SIGKILL");
          } catch {
            /* Only held owned children. */
          }
          await deadline(record.finished, 500).catch(() => {});
        }
      }
      assert.equal(
        record.closed,
        true,
        "Owned Node cleanup must be confirmed before fixture deletion",
      );
    }
    assert.equal(await fs.realpath(directory), directory);
    assert.equal(path.dirname(directory), path.resolve(workbench));
    assert.ok(path.basename(directory).startsWith("storage-custody-process-"));
    await fs.rm(directory, { recursive: true, force: false });
    assert.equal(
      unclosed,
      false,
      "Tested custody paths must close every owned Node client",
    );
  });
  await fs.mkdir(path.join(directory, "profile"));
  assert.equal(path.resolve(built), built);
  const source = await fs.lstat(built, { bigint: true });
  assert.ok(
    source.isFile() &&
      !source.isSymbolicLink() &&
      source.size > 0n &&
      source.size <= 32n * 1024n * 1024n,
  );
  const bytes = await fs.readFile(built);
  const executable = path.join(directory, "tweakloom-profile-custodian.exe");
  await fs.writeFile(executable, bytes, { flag: "wx", mode: 0o700 });
  const image = await fs.lstat(executable, { bigint: true });
  assert.equal(image.nlink, 1n);
  assert.deepEqual(await fs.readFile(executable), bytes);
  const item = storagePackage();
  await fs.writeFile(
    path.join(directory, "package.json"),
    JSON.stringify(item),
    { flag: "wx", mode: 0o600 },
  );
  return {
    directory,
    profile: path.join(directory, "profile"),
    item,
    records,
    sha256: hash(bytes),
    active: () =>
      fs.readFile(path.join(directory, "profile/runtime-custody.active")),
    async start(mode, purpose = "mutation") {
      const bootstrap = { directory, sha256: hash(bytes), mode, purpose };
      assert.ok(Buffer.byteLength(JSON.stringify(bootstrap)) <= 8192);
      const child = childProcess.spawn(process.execPath, [script], {
        cwd: directory,
        windowsHide: true,
        shell: false,
        detached: false,
        env: Object.fromEntries(
          ["SystemRoot", "WINDIR", "TEMP", "TMP"]
            .filter((name) => typeof process.env[name] === "string")
            .map((name) => [name, process.env[name]]),
        ),
        stdio: ["pipe", "pipe", "pipe", "ipc"],
      });
      // Install ownership immediately after spawn, before any fallible setup.
      const record = {
        child,
        closed: false,
        messages: [],
        waiters: [],
        failure: null,
      };
      record.finished = new Promise((resolve) =>
        child.once("close", (code, signal) => {
          record.closed = true;
          resolve({ code, signal });
          for (const waiter of record.waiters.splice(0))
            waiter.reject(Error("Owned fixture closed before response"));
        }),
      );
      records.push(record);
      const fail = (reason) => {
        record.failure = reason;
        for (const waiter of record.waiters.splice(0)) waiter.reject(reason);
      };
      child.on("error", () =>
        fail(Error("Owned Node fixture startup failure")),
      );
      for (const pipe of [child.stdout, child.stderr])
        pipe.on("data", () =>
          fail(Error("Owned fixture emitted unexpected diagnostics")),
        );
      child.on("message", (message) => {
        if (
          !message ||
          typeof message !== "object" ||
          Buffer.byteLength(JSON.stringify(message)) > 8192 ||
          record.messages.length >= 16
        ) {
          fail(Error("Malformed owned fixture response"));
          return;
        }
        const waiter = record.waiters.shift();
        if (waiter) waiter.resolve(message);
        else record.messages.push(message);
      });
      child.stdin.on("error", () => {});
      const send = (message) =>
        deadline(
          new Promise((resolve, reject) =>
            child.send(message, (error) => (error ? reject(error) : resolve())),
          ),
        );
      const next = () =>
        deadline(
          record.failure
            ? Promise.reject(record.failure)
            : record.messages.length
              ? Promise.resolve(record.messages.shift())
              : record.closed
                ? Promise.reject(Error("Owned fixture already closed"))
                : new Promise((resolve, reject) =>
                    record.waiters.push({ resolve, reject }),
                  ),
        );
      await send(bootstrap);
      return {
        record,
        send,
        next,
        async wait() {
          const terminal = await deadline(record.finished);
          assert.equal(record.failure, null);
          assert.equal(terminal.code, 0);
          assert.equal(terminal.signal, null);
          return terminal;
        },
        async kill() {
          assert.equal(record.closed, false);
          assert.equal(child.kill("SIGKILL"), true);
          await deadline(record.finished);
          assert.equal(record.closed, true);
        },
      };
    },
  };
}
async function run(state, mode, purpose) {
  const process = await state.start(mode, purpose);
  const response = await process.next();
  await process.wait();
  return response;
}
async function afterRetirement(state, mode, purpose) {
  const until = Date.now() + 5000;
  while (true) {
    const response = await run(state, mode, purpose);
    if (
      response.status !== "denied" ||
      !["profile_busy", "installation_busy"].includes(response.code)
    )
      return response;
    assert.ok(Date.now() < until, "Owned retired helper retained its OS gate");
    await new Promise((resolve) => setTimeout(resolve, 15));
  }
}

test(
  "actual independent Node owners contend and confirmed release permits a new owner",
  { skip: !windows },
  async (t) => {
    const state = await setup(t);
    const first = await state.start("hold", "mutation");
    assert.deepEqual(await first.next(), { status: "held" });
    const original = await state.active();
    assert.ok(original.length > 0 && original.length <= 8192);
    assert.deepEqual(await run(state, "hold", "read"), {
      status: "denied",
      code: "profile_busy",
    });
    assert.deepEqual(await state.active(), original);
    await first.send({ op: "release" });
    assert.deepEqual(await first.next(), { status: "released" });
    await first.wait();
    await assert.rejects(state.active(), { code: "ENOENT" });
    const second = await state.start("hold", "read");
    assert.deepEqual(await second.next(), { status: "held" });
    await second.send({ op: "release" });
    assert.deepEqual(await second.next(), { status: "released" });
    await second.wait();
  },
);

test(
  "helper death cannot authorize a fresh owner while an awaited Node mutation can still write",
  { skip: !windows },
  async (t) => {
    const state = await setup(t);
    const owner = await state.start("pause-store");
    assert.deepEqual(await owner.next(), { status: "paused" });
    const original = await state.active();
    const installation = path.join(state.profile, "installations");
    const stage = (await fs.readdir(installation)).find((name) =>
      /^stage-[A-Za-z0-9]{6}$/.test(name),
    );
    assert.ok(stage);
    const archive = path.join(installation, stage, "trainer.zip");
    assert.equal((await fs.stat(archive)).size, 0);
    await owner.send({ op: "kill-helper" });
    assert.deepEqual(await owner.next(), { status: "helper-closed" });
    assert.deepEqual(await run(state, "hold", "mutation"), {
      status: "denied",
      code: "profile_unresolved",
    });
    assert.deepEqual(await state.active(), original);
    await owner.send({ op: "resume" });
    assert.deepEqual(await owner.next(), {
      status: "work-finished",
      result: "failed",
      code: "storage_unavailable",
      wrote: true,
    });
    assert.deepEqual(
      await fs.readFile(archive),
      Buffer.from(state.item.archive, "base64"),
    );
    assert.deepEqual(await run(state, "inspect"), {
      status: "denied",
      code: "installation_cleanup_required",
    });
    assert.deepEqual(await state.active(), original);
    await owner.kill();
    assert.deepEqual(await afterRetirement(state, "inspect"), {
      status: "checked",
      installed: false,
      verified: false,
      count: 0,
    });
    await assert.rejects(state.active(), { code: "ENOENT" });
    // Recovery clears exclusion, not installation proof: the orphan stage remains
    // unregistered until explicit ordinary cleanup and a fresh verified install.
    assert.equal(
      (await fs.readdir(installation)).some((name) => name.endsWith(".json")),
      false,
    );
    assert.deepEqual(await run(state, "clear"), {
      status: "checked",
      installed: false,
      verified: false,
      count: 0,
      removed: 1,
    });
    assert.deepEqual(await run(state, "install"), {
      status: "checked",
      installed: true,
      verified: true,
      count: 1,
    });
  },
);

test(
  "runtime-purpose store owner death stays unresolved after the actual Node instance retires",
  { skip: !windows },
  async (t) => {
    const state = await setup(t);
    assert.deepEqual(await run(state, "install"), {
      status: "checked",
      installed: true,
      verified: true,
      count: 1,
    });
    const owner = await state.start("hold-store-runtime", "runtime");
    assert.deepEqual(await owner.next(), { status: "held" });
    const original = await state.active();
    await owner.kill();
    assert.deepEqual(await afterRetirement(state, "hold", "read"), {
      status: "denied",
      code: "profile_unresolved",
    });
    assert.deepEqual(await run(state, "clear"), {
      status: "denied",
      code: "installation_cleanup_required",
    });
    assert.deepEqual(await state.active(), original);
  },
);

test(
  "fresh strict storage checks reject corrupted installed bytes after normal owner retirement",
  { skip: !windows },
  async (t) => {
    const state = await setup(t);
    assert.deepEqual(await run(state, "install"), {
      status: "checked",
      installed: true,
      verified: true,
      count: 1,
    });
    const owner = await state.start("hold", "mutation");
    assert.deepEqual(await owner.next(), { status: "held" });
    await owner.kill();
    // Only an owned fixture changes these bytes; the production recovery path has
    // no repair/reset command and must independently reject the altered payload.
    const installation = path.join(state.profile, "installations");
    const stage = (await fs.readdir(installation)).find((name) =>
      /^stage-[A-Za-z0-9]{6}$/.test(name),
    );
    await fs.writeFile(
      path.join(installation, stage, "payload/src/main.lua"),
      "-- corrupt fictional payload\n",
    );
    assert.deepEqual(await afterRetirement(state, "inspect"), {
      status: "denied",
      code: "storage_unavailable",
    });
    await assert.rejects(state.active(), { code: "ENOENT" });
  },
);
