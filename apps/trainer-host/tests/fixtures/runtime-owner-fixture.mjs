// Explicit owned Windows fixtures. No live provider, game or publication claim.
import assert from "node:assert/strict";
import childProcess from "node:child_process";
import { createHash } from "node:crypto";
import fs from "node:fs/promises";
import path from "node:path";
import { performance } from "node:perf_hooks";
import { fileURLToPath } from "node:url";
import nativeOwner from "../../../launcher/desktop/runtime-owner.cjs";

export const workbench = fileURLToPath(
  new URL("../../../../.workbench/", import.meta.url),
);
export const hash = (bytes) => createHash("sha256").update(bytes).digest("hex");
const compiled =
  process.env.TWEAKLOOM_RUNTIME_OWNER_TEST_EXE ??
  path.join(
    workbench,
    "trainer-host-target/release/tweakloom-owned-runtime-fixture.exe",
  );
export function deadline(promise, milliseconds = 16000) {
  let timer;
  return Promise.race([
    promise,
    new Promise((_, reject) => {
      timer = setTimeout(
        () => reject(Error("Owned runtime fixture deadline")),
        milliseconds,
      );
    }),
  ]).finally(() => clearTimeout(timer));
}
export async function until(check, milliseconds = 10000) {
  const end = performance.now() + milliseconds;
  do {
    const value = await check();
    if (value) return value;
    await new Promise((resolve) => setTimeout(resolve, 5));
  } while (performance.now() < end);
  assert.fail("Owned runtime observation deadline");
}
const environment = () =>
  Object.fromEntries(
    ["SystemRoot", "WINDIR", "TEMP", "TMP", "TMPDIR"]
      .filter((name) => typeof process.env[name] === "string")
      .map((name) => [name, process.env[name]]),
  );

export async function stageRuntimeOwner(t, { normal = false } = {}) {
  const directory = await fs.mkdtemp(path.join(workbench, "runtime-owner-"));
  const records = [],
    observers = [],
    cleanupCallbacks = [];
  let sequence = 0;
  const previousSpawn = childProcess.spawn;
  const executable = path.join(
    directory,
    "tweakloom-owned-runtime-fixture.exe",
  );
  function observingSpawn(image, ...args) {
    const child = Reflect.apply(previousSpawn, this, [image, ...args]);
    if (image === executable) {
      const record = { child, closed: false };
      record.finished = new Promise((resolve) =>
        child.once("close", (code, signal) => {
          record.closed = true;
          record.code = code;
          record.signal = signal;
          resolve();
        }),
      );
      records.push(record);
    }
    return child;
  }
  childProcess.spawn = observingSpawn;
  t.after(async () => {
    if (childProcess.spawn === observingSpawn)
      childProcess.spawn = previousSpawn;
    await fs
      .writeFile(
        path.join(directory, "runtime-owner-retire"),
        "fixture retirement allowed\n",
      )
      .catch(() => {});
    for (const cleanup of cleanupCallbacks) await deadline(cleanup(), 3000);
    let leaked = false;
    for (const observer of observers)
      if (!observer.closed) {
        leaked = true;
        await observer.command("contain").catch(() => {});
        await deadline(observer.closedPromise, 3000).catch(() => {});
      }
    for (const record of records)
      if (!record.closed) {
        leaked = true;
        record.child.stdin.end();
        try {
          await deadline(record.finished, 15000);
        } catch {
          record.child.kill("SIGKILL");
          await deadline(record.finished, 3000);
        }
      }
    const absolute = path.resolve(directory),
      relative = path.relative(workbench, absolute);
    assert(
      relative &&
        !relative.startsWith("..") &&
        !path.isAbsolute(relative) &&
        path.basename(absolute).startsWith("runtime-owner-"),
    );
    assert.equal(await fs.realpath(absolute), absolute);
    await fs.rm(absolute, { recursive: true, force: false });
    assert.equal(
      leaked,
      false,
      "test must explicitly confirm all runtime/observer cleanup",
    );
  });
  const files = [
    [
      normal
        ? path.join(path.dirname(compiled), "tweakloom-runtime-custodian.exe")
        : compiled,
      "tweakloom-owned-runtime-fixture.exe",
    ],
    [
      process.env.TWEAKLOOM_HOST_TEST_EXE ??
        path.join(path.dirname(compiled), "tweakloom-trainer-host.exe"),
      "tweakloom-trainer-host.exe",
    ],
    [
      path.join(path.dirname(compiled), "tweakloom-owned-target-fixture.exe"),
      "tweakloom-owned-target-fixture.exe",
    ],
    [
      path.join(path.dirname(compiled), "tweakloom-owned-runtime-observer.exe"),
      "tweakloom-owned-runtime-observer.exe",
    ],
  ];
  const digests = {};
  for (const [source, name] of files) {
    const bytes = await fs.readFile(source);
    const dest = path.join(directory, name);
    await fs.writeFile(dest, bytes, { flag: "wx", mode: 0o700 });
    const stat = await fs.lstat(dest, { bigint: true });
    assert(stat.isFile() && !stat.isSymbolicLink());
    assert.equal(stat.nlink, 1n);
    digests[name] = hash(bytes);
  }
  const config = nativeOwner.createRuntimeOwner({
    executable,
    sha256: digests["tweakloom-owned-runtime-fixture.exe"],
    workerSha256: digests["tweakloom-trainer-host.exe"],
  });
  async function observation() {
    try {
      const file = path.join(directory, "runtime-owner-observation.json"),
        stat = await fs.lstat(file, { bigint: true });
      assert(
        stat.isFile() &&
          !stat.isSymbolicLink() &&
          stat.nlink === 1n &&
          stat.size <= 8192n,
      );
      return JSON.parse(await fs.readFile(file, "utf8"));
    } catch (error) {
      if (error.code === "ENOENT") return null;
      throw error;
    }
  }
  async function observer(ownerPid) {
    assert(Number.isInteger(ownerPid) && ownerPid > 0);
    const child = childProcess.spawn(
      path.join(directory, "tweakloom-owned-runtime-observer.exe"),
      [],
      {
        cwd: directory,
        env: environment(),
        shell: false,
        windowsHide: true,
        stdio: ["pipe", "pipe", "pipe"],
      },
    );
    const state = { child, closed: false };
    observers.push(state);
    let buffer = Buffer.alloc(0),
      errors = 0,
      waiter;
    const queue = [];
    state.closedPromise = new Promise((resolve, reject) => {
      child.once("error", reject);
      child.once("close", (code, signal) => {
        state.closed = true;
        try {
          assert.equal(code, 0);
          assert.equal(signal, null);
          assert.equal(errors, 0);
          assert.equal(buffer.length, 0);
          resolve();
        } catch (error) {
          reject(error);
        }
      });
    });
    state.closedPromise.catch(() => {});
    child.stdin.on("error", () => {});
    child.stderr.on("data", (bytes) => {
      errors += bytes.length;
      if (errors > 1024) child.kill("SIGKILL");
    });
    child.stdout.on("data", (bytes) => {
      buffer = Buffer.concat([buffer, bytes]);
      assert(buffer.length <= 4096);
      let end;
      while ((end = buffer.indexOf(10)) >= 0) {
        const value = JSON.parse(buffer.subarray(0, end));
        buffer = buffer.subarray(end + 1);
        if (waiter) {
          const resolve = waiter;
          waiter = undefined;
          resolve(value);
        } else queue.push(value);
      }
    });
    const next = () =>
      deadline(
        Promise.race([
          queue.length
            ? Promise.resolve(queue.shift())
            : new Promise((resolve) => {
                assert.equal(waiter, undefined);
                waiter = resolve;
              }),
          state.closedPromise.then(() => {
            throw Error("Owned observer closed before response");
          }),
        ]),
      );
    state.command = async (op) => {
      child.stdin.write(JSON.stringify({ op }) + "\n");
      const value = await next();
      if (["finish", "contain"].includes(op)) {
        child.stdin.end();
        await deadline(state.closedPromise);
      }
      return value;
    };
    child.stdin.write(JSON.stringify({ owner_pid: ownerPid }) + "\n");
    state.ready = await next();
    assert.equal(state.ready.status, "ready");
    assert.equal(state.ready.owner_pid, ownerPid);
    return state;
  }
  return {
    directory,
    executable,
    config,
    records,
    cleanup(callback) {
      cleanupCallbacks.push(callback);
    },
    observation,
    observer,
    settings: {
      executable,
      sha256: digests["tweakloom-owned-runtime-fixture.exe"],
      workerSha256: digests["tweakloom-trainer-host.exe"],
    },
    async control(command) {
      const bytes = JSON.stringify({ sequence: ++sequence, ...command });
      assert(Buffer.byteLength(bytes) <= 4096);
      const pending = path.join(directory, "runtime-owner-control.pending");
      await fs.writeFile(pending, bytes, { flag: "wx" });
      await fs.rename(
        pending,
        path.join(directory, "runtime-owner-control.json"),
      );
    },
    holdRetirement: () =>
      fs.writeFile(
        path.join(directory, "runtime-owner-hold-retirement"),
        "hold fixture child only\n",
        { flag: "wx" },
      ),
    permitRetirement: () =>
      fs.writeFile(
        path.join(directory, "runtime-owner-retire"),
        "fixture retirement allowed\n",
        { flag: "wx" },
      ),
  };
}
