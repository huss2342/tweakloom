// Feature-only observer of one positively held fixture guardian/worker tree.
import assert from "node:assert/strict";
import childProcess from "node:child_process";
import path from "node:path";

export function observeOwnedProcess(directory, guardianPid, options = {}) {
  const child = childProcess.spawn(
    path.join(directory, "tweakloom-owned-process-observer.exe"),
    [],
    {
      cwd: directory,
      windowsHide: true,
      shell: false,
      stdio: ["pipe", "pipe", "pipe"],
    },
  );
  let output = "",
    errors = "",
    resolveReady,
    rejectReady;
  const ready = new Promise((resolve, reject) => {
    resolveReady = resolve;
    rejectReady = reject;
  });
  ready.catch(() => {});
  let timer;
  const finished = new Promise((resolve, reject) => {
    const fail = (error) => {
      clearTimeout(timer);
      rejectReady(error);
      reject(error);
    };
    timer = setTimeout(() => {
      child.kill("SIGKILL");
      fail(new Error("Owned process observation timed out"));
    }, 14000);
    child.on("error", fail);
    child.stdout.on("data", (bytes) => {
      output += bytes.toString("utf8");
      if (Buffer.byteLength(output) > 2048) {
        child.kill("SIGKILL");
        fail(new Error("Oversized owned observation"));
        return;
      }
      const line = output.split("\n")[0];
      if (output.includes("\n")) {
        try {
          const value = JSON.parse(line);
          if (value.status === "ready") resolveReady(value);
        } catch {
          fail(new Error("Malformed owned observation"));
        }
      }
    });
    child.stderr.on("data", (bytes) => {
      errors += bytes.toString("utf8");
      if (errors.length > 1024) child.kill("SIGKILL");
    });
    child.on("close", (code, signal) => {
      clearTimeout(timer);
      try {
        assert.equal(code, 0);
        assert.equal(signal, null);
        assert.equal(errors, "");
        const lines = output
          .trimEnd()
          .split("\n")
          .map((line) => JSON.parse(line));
        assert.equal(lines.length, 2);
        assert.equal(lines[0].status, "ready");
        assert.equal(lines[1].status, "exited");
        assert.equal(lines[0].guardian_pid, guardianPid);
        assert.equal(lines[1].guardian_pid, guardianPid);
        assert.equal(lines[1].worker_pid, lines[0].worker_pid);
        assert.equal(lines[1].worker_created, lines[0].worker_created);
        assert.equal(lines[1].worker_exited, true);
        resolve(lines[1]);
      } catch (error) {
        rejectReady(error);
        reject(error);
      }
    });
  });
  finished.catch(() => {});
  child.stdin.on("error", () => {});
  child.stdin.end(
    JSON.stringify({ guardian_pid: guardianPid, ...options }) + "\n",
  );
  return { child, ready, finished };
}
