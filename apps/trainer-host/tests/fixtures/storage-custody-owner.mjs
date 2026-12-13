// Private owned fixture: no arbitrary PID, reset, game or production authority.
import assert from "node:assert/strict";
import childProcess from "node:child_process";
import fs from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import custodyClient from "../../../launcher/desktop/profile-custody.cjs";
import nativeStore from "../../../launcher/desktop/install-store.cjs";
import nativeTrust from "../../../launcher/desktop/download-trust.cjs";
import bundle from "../../../launcher/desktop/bundle.cjs";

const workbench = fileURLToPath(
  new URL("../../../../.workbench/", import.meta.url),
);
const helpers = [];
let directory, profile, executable, config, store, item, values, lease, work;
let resume,
  paused = false,
  wrote = false,
  finishing = false;
const resumeWrite = new Promise((resolve) => {
  resume = resolve;
});
const send = (message) =>
  new Promise((resolve, reject) =>
    process.send(message, (error) => (error ? reject(error) : resolve())),
  );
const bounded = (promise, ms = 3000) => {
  let timer;
  return Promise.race([
    promise,
    new Promise((_, reject) => {
      timer = setTimeout(() => reject(Error("Owned fixture timeout")), ms);
    }),
  ]).finally(() => clearTimeout(timer));
};
function exact(value, names) {
  assert.ok(value && Object.getPrototypeOf(value) === Object.prototype);
  assert.ok(Buffer.byteLength(JSON.stringify(value)) <= 8192);
  assert.deepEqual(Object.keys(value).sort(), [...names].sort());
}
function code(error) {
  return [
    "profile_busy",
    "profile_unresolved",
    "profile_unavailable",
    "installation_busy",
    "installation_cleanup_required",
  ].includes(error?.code)
    ? error.code
    : "storage_unavailable";
}
async function stopHelper(record) {
  if (record.closed) return;
  for (let attempt = 0; attempt < 3 && !record.closed; attempt++) {
    try {
      record.child.kill("SIGKILL");
    } catch {
      /* Only this held owned Child. */
    }
    await bounded(record.finished, 250).catch(() => {});
  }
  assert.ok(record.closed, "Owned helper cleanup unconfirmed");
}
async function finish(exit = 0) {
  if (finishing) return;
  finishing = true;
  clearTimeout(watchdog);
  resume();
  if (work) await bounded(work).catch(() => {});
  if (lease) await bounded(lease.release()).catch(() => {});
  for (const record of helpers) await stopHelper(record);
  process.stdin.destroy();
  if (process.connected) process.disconnect();
  process.exitCode = exit;
}
const watchdog = setTimeout(() => {
  void finish(2);
}, 15000);
process.on("disconnect", () => {
  void finish(2);
});
process.stdin.resume();

async function bootstrap(message) {
  exact(message, ["directory", "sha256", "mode", "purpose"]);
  assert.equal(process.platform, "win32");
  directory = message.directory;
  const relative = path.relative(workbench, directory);
  assert.ok(
    relative && !relative.startsWith("..") && !path.isAbsolute(relative),
  );
  assert.equal(path.dirname(directory), path.resolve(workbench));
  assert.ok(path.basename(directory).startsWith("storage-custody-process-"));
  assert.equal(await fs.realpath(directory), directory);
  profile = path.join(directory, "profile");
  assert.equal(await fs.realpath(profile), profile);
  executable = path.join(directory, "tweakloom-profile-custodian.exe");
  assert.match(message.sha256, /^[a-f0-9]{64}$/);
  assert.ok(
    [
      "hold",
      "pause-store",
      "install",
      "inspect",
      "clear",
      "hold-store-runtime",
    ].includes(message.mode),
  );
  assert.ok(["read", "mutation", "runtime"].includes(message.purpose));
  config = custodyClient.createProfileCustody({
    executable,
    sha256: message.sha256,
  });
  // Passive observation of only the exact pinned executable, with no spawn substitution.
  const spawn = childProcess.spawn;
  childProcess.spawn = function (image, ...args) {
    const child = Reflect.apply(spawn, this, [image, ...args]);
    if (image === executable) {
      const record = { child, closed: false };
      record.finished = new Promise((resolve) =>
        child.once("close", (exit, signal) => {
          record.closed = true;
          resolve({ exit, signal });
        }),
      );
      helpers.push(record);
    }
    return child;
  };
  if (message.mode === "hold") {
    try {
      lease = await custodyClient.acquireProfileCustody(config, profile, {
        purpose: message.purpose,
      });
      await send({ status: "held" });
    } catch (error) {
      await send({ status: "denied", code: code(error) });
      await finish();
    }
    return;
  }
  const filename = path.join(directory, "package.json");
  const stat = await fs.lstat(filename, { bigint: true });
  assert.ok(
    stat.isFile() &&
      !stat.isSymbolicLink() &&
      stat.nlink === 1n &&
      stat.size < 65536n,
  );
  item = JSON.parse(await fs.readFile(filename, "utf8"));
  const trusted = {
    ...nativeTrust.verifyGrant(
      item.grant,
      item.release,
      new Map([
        [item.grant.signer_sha256, Buffer.from(item.publicKey, "base64")],
      ]),
    ),
    signer_sha256: item.grant.signer_sha256,
  };
  const archive = Buffer.from(item.archive, "base64");
  const inspected = await bundle.verifyBundleArchive(
    archive,
    trusted.document,
    { includeEntries: true },
  );
  values = { archive, trusted, entries: inspected.entries };
  store = nativeStore.createInstallStore(profile, { custody: config });
  if (message.mode === "hold-store-runtime") {
    try {
      lease = await store.acquireRuntime(item.release.release_id);
      assert.ok(lease);
      assert.equal(await lease.verify(item.release, values), true);
      await send({ status: "held" });
    } catch (error) {
      await send({ status: "denied", code: code(error) });
      await finish();
    }
    return;
  }
  if (message.mode === "pause-store") {
    const open = fs.open;
    fs.open = async function (filename, ...args) {
      const handle = await Reflect.apply(open, this, [filename, ...args]);
      if (
        !paused &&
        typeof filename === "string" &&
        path.basename(filename) === "trainer.zip" &&
        path.dirname(path.dirname(filename)) ===
          path.join(profile, "installations")
      ) {
        const write = handle.writeFile;
        handle.writeFile = async function (...values) {
          paused = true;
          await send({ status: "paused" });
          await resumeWrite;
          const result = await Reflect.apply(write, this, values);
          wrote = true;
          return result;
        };
      }
      return handle;
    };
    work = (async () => {
      try {
        await store.prepare(item.release, values);
        await send({ status: "work-finished", result: "prepared", wrote });
      } catch (error) {
        await send({
          status: "work-finished",
          result: "failed",
          code: code(error),
          wrote,
        });
      }
    })();
    return;
  }
  try {
    let removed;
    if (message.mode === "install")
      await (await store.prepare(item.release, values)).commit();
    if (message.mode === "clear") removed = await store.clearIncomplete();
    const read = await store.read(item.release);
    const verified = read ? await store.verify(item.release, values) : false;
    const inventory = await store.list();
    await send({
      status: "checked",
      installed: read !== null,
      verified,
      count: inventory.length,
      ...(removed === undefined ? {} : { removed }),
    });
  } catch (error) {
    await send({ status: "denied", code: code(error) });
  }
  await finish();
}

let started = false;
process.on("message", async (message) => {
  try {
    if (!started) {
      started = true;
      await bootstrap(message);
      return;
    }
    exact(message, ["op"]);
    if (message.op === "kill-helper") {
      assert.ok(helpers.length > 0);
      await stopHelper(helpers.at(-1));
      if (lease?.finished)
        assert.deepEqual(await bounded(lease.finished), {
          status: "cleanup-unconfirmed",
        });
      await send({ status: "helper-closed" });
    } else if (message.op === "resume") {
      assert.ok(paused);
      resume();
    } else if (message.op === "release") {
      assert.ok(lease);
      await lease.release();
      lease = undefined;
      await send({ status: "released" });
      await finish();
    } else if (message.op === "finish") await finish();
    else throw Error("Unknown owned fixture command");
  } catch {
    if (process.connected)
      await send({ status: "fixture-error" }).catch(() => {});
    await finish(2);
  }
});
