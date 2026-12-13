// Feature-only Node owner. No game discovery, network or unowned process selector.
import assert from "node:assert/strict";
import childProcess from "node:child_process";
import fs from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";

const root = fileURLToPath(new URL("../../../../.workbench/", import.meta.url));
let child,
  completion,
  closed = false,
  started = false,
  output = Buffer.alloc(0),
  errors = 0,
  phase = "initial";
const send = (value) =>
  new Promise((resolve, reject) => {
    if (!process.connected) return reject(Error("Owned test channel closed"));
    process.send(value, (error) => (error ? reject(error) : resolve()));
  });
const deadline = (promise, ms) => {
  let timer;
  return Promise.race([
    promise,
    new Promise((_, reject) => {
      timer = setTimeout(
        () => reject(Error("Owned fixture close deadline")),
        ms,
      );
    }),
  ]).finally(() => clearTimeout(timer));
};
async function stop() {
  if (!child || closed) return;
  child.stdout.resume();
  child.stdin.end();
  await deadline(completion, 9000);
}
async function handle(message) {
  assert(message && typeof message === "object");
  if (message.op === "start") {
    assert.equal(started, false);
    started = true;
    phase = "profile-validation";
    const directory = path.resolve(message.directory),
      relative = path.relative(root, directory);
    assert(
      relative && !relative.startsWith("..") && !path.isAbsolute(relative),
    );
    assert(path.basename(directory).startsWith("broker-disconnect-"));
    assert.equal(await fs.realpath(directory), directory);
    const executable = path.join(
      directory,
      "tweakloom-owned-broker-fixture.exe",
    );
    for (const name of [
      "tweakloom-owned-broker-fixture.exe",
      "tweakloom-owned-target-fixture.exe",
    ]) {
      const metadata = await fs.lstat(path.join(directory, name), {
        bigint: true,
      });
      assert(metadata.isFile() && !metadata.isSymbolicLink());
      assert.equal(metadata.nlink, 1n);
    }
    phase = "spawn";
    child = childProcess.spawn(executable, [], {
      cwd: directory,
      shell: false,
      windowsHide: true,
      detached: false,
      stdio: ["pipe", "pipe", "pipe"],
      env: Object.fromEntries(
        ["SystemRoot", "WINDIR", "TEMP", "TMP", "TMPDIR"]
          .filter((key) => typeof process.env[key] === "string")
          .map((key) => [key, process.env[key]]),
      ),
    });
    // Install the exact Child owner and completion proof before any pipe work.
    completion = new Promise((resolve) =>
      child.once("close", (code, signal) => {
        closed = true;
        void send({
          status: "closed",
          code,
          signal,
          errors,
          trailing: output.length,
        })
          .catch(() => {})
          .finally(() => {
            resolve();
            if (process.connected) process.disconnect();
          });
      }),
    );
    child.on("error", () => {
      void send({ status: "spawn-error" }).catch(() => {});
    });
    child.stdin.on("error", () => {});
    child.stdout.on("data", (bytes) => {
      output = Buffer.concat([output, bytes]);
      assert(output.length <= 192 * 1024);
      let newline;
      while ((newline = output.indexOf(10)) >= 0) {
        const frame = JSON.parse(output.subarray(0, newline).toString("utf8"));
        output = output.subarray(newline + 1);
        void send({ status: "reply", frame }).catch(() => {});
      }
    });
    child.stderr.on("data", (bytes) => {
      errors += bytes.length;
      assert(errors <= 1024);
    });
    await send({ status: "ready", broker_pid: child.pid });
  } else if (message.op === "frame") {
    assert(child && !closed);
    const bytes = Buffer.from(JSON.stringify(message.frame) + "\n");
    assert(bytes.length <= 256 * 1024);
    child.stdin.write(bytes);
  } else if (message.op === "eof") {
    assert(child && !closed);
    child.stdin.end();
    await send({ status: "input-ended" });
  } else if (message.op === "malformed") {
    assert(child && !closed);
    child.stdin.write("{invalid-private-fixture}\n");
    await send({ status: "malformed-sent" });
  } else if (message.op === "stop") await stop();
  else throw Error("Invalid owned fixture request");
}
process.on("message", (message) => {
  void handle(message).catch(async () => {
    process.exitCode = 2;
    try {
      await send({ status: "owner-failed", phase });
    } catch {
      /* No public diagnostics. */
    }
    try {
      await stop();
    } catch {
      /* Parent's exact owned Node cleanup is containment only. */
    }
    if (process.connected) process.disconnect();
  });
});
process.on("disconnect", () => {
  void stop().catch(() => {
    process.exitCode = 2;
  });
});
