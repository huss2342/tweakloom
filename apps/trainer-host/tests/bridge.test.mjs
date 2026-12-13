// Real signed installed bytes -> one independent runtime owner -> fictional target.
// The direct codec case separately preserves the legacy proposal-only boundary.
// HTTPS authority uses real native account/protocol; its server/account records
// are fictional. A separate backend test proves the real JWT/live DB boundary.
import assert from "node:assert/strict";
import childProcess from "node:child_process";
import fs from "node:fs/promises";
import path from "node:path";
import { performance } from "node:perf_hooks";
import { fileURLToPath } from "node:url";
import test, { after } from "node:test";
import nativeBroker from "../../launcher/desktop/trainer-broker.cjs";
import nativeWorker from "../../launcher/desktop/trainer-worker.cjs";
import nativeProgram from "../../launcher/desktop/execution-program.cjs";
import { runtimeAuthorityFixture } from "./fixtures/runtime-authority-fixture.mjs";
import { stageRuntimeOwner } from "./fixtures/runtime-owner-fixture.mjs";
import {
  createInstallStore,
  hash,
  managedWorkerSettings,
  nextTurn,
  observedChildren,
  removeOwned,
  setup,
  tree,
} from "./fixtures/admission-fixture.mjs";

const workbench = fileURLToPath(
  new URL("../../../.workbench/", import.meta.url),
);
const suffix = process.platform === "win32" ? ".exe" : "";
const compiledBroker =
  process.env.TWEAKLOOM_BROKER_TEST_EXE ??
  path.join(
    workbench,
    "trainer-host-target/release/tweakloom-owned-broker-fixture" + suffix,
  );
const compiledTarget = path.join(
  path.dirname(compiledBroker),
  "tweakloom-owned-target-fixture" + suffix,
);
const executables = new Set();
const brokerChildren = [];
let precedingSpawn;

function observeBrokers() {
  if (precedingSpawn) return;
  precedingSpawn = childProcess.spawn;
  childProcess.spawn = function (executable, ...args) {
    const child = Reflect.apply(precedingSpawn, this, [executable, ...args]);
    if (executables.has(executable)) {
      const record = { child, closed: false };
      record.finished = new Promise((resolve) =>
        child.once("close", () => {
          record.closed = true;
          resolve();
        }),
      );
      brokerChildren.push(record);
    }
    return child;
  };
}

after(async () => {
  if (precedingSpawn) childProcess.spawn = precedingSpawn;
  let leaked = false;
  for (const record of brokerChildren)
    if (!record.closed) {
      leaked = true;
      record.child.kill("SIGKILL");
      await deadline(record.finished, 3000);
    }
  assert.equal(leaked, false, "native cleanup must close every owned broker");
});

function deadline(promise, duration = 6000) {
  let timer;
  return Promise.race([
    promise,
    new Promise((_, reject) => {
      timer = setTimeout(
        () => reject(new Error("Owned bridge operation timed out")),
        duration,
      );
    }),
  ]).finally(() => clearTimeout(timer));
}
async function until(check) {
  const end = performance.now() + 4000;
  do {
    const value = await check();
    if (value) return value;
    await new Promise((resolve) => setTimeout(resolve, 10));
  } while (performance.now() < end);
  assert.fail("Owned target observation did not reach the expected state");
}
const number = { kind: "number", default: 1, min: -10, max: 10, step: 0.25 };
const controls = {
  schema_version: 1,
  controls: [
    {
      id: "a",
      label: "A",
      description: "Owned numeric fixture",
      required_benefits: ["premium-tools"],
      bindings: ["a"],
      value: { ...number, kind: "slider" },
    },
    {
      id: "fail",
      label: "Fail",
      description: "Owned script failure",
      required_benefits: ["premium-tools"],
      bindings: ["a"],
      value: { kind: "toggle", default: false },
    },
    {
      id: "zero",
      label: "Zero",
      description: "Owned signed-zero fixture",
      required_benefits: [],
      bindings: ["zero"],
      value: { kind: "slider", default: 0, min: -1, max: 1, step: 1 },
    },
  ],
  bindings: [
    { id: "a", value: number },
    {
      id: "zero",
      value: { kind: "number", default: 0, min: -1, max: 1, step: 1 },
    },
  ],
};
const script = `return {
 on_start=function(snapshot)
  assert(snapshot.a==1 and snapshot.zero==0 and 1/snapshot.zero==-math.huge)
  return {{binding='a',value=2}}
 end,
 on_set=function(id,value,snapshot)
  if id=='fail' then error('private-owned-script-diagnostic') end
  assert(snapshot[id]~=nil)
  return {{binding=id,value=value}}
 end
}`;
const busy = (error) => {
  assert.equal(error.code, "installation_busy");
  assert.equal(error.message, "Installation storage unavailable");
  return true;
};
const privateFailure = (error) => {
  assert.equal(typeof error.code, "string");
  assert.equal(Object.hasOwn(error, "cause"), false);
  assert.doesNotMatch(
    error.message,
    /private-owned|\.exe|\.workbench|fixture-build|premium-tools/,
  );
  return true;
};

async function bridge(t, options = {}) {
  observeBrokers();
  const configuredWorkerSettings = await managedWorkerSettings();
  const state = await setup(t, {
    gameId: "fixture-broker",
    script,
    controls: JSON.stringify(controls),
    workerSettings: configuredWorkerSettings,
    ...options,
  });
  const ownerStage = options.legacy ? null : await stageRuntimeOwner(t);
  let directory, executable, binary;
  if (!ownerStage) {
    directory = await fs.mkdtemp(
      path.join(workbench, "trainer-admission-bridge-"),
    );
    executable = path.join(directory, path.basename(compiledBroker));
    binary = await fs.readFile(compiledBroker);
    await fs.writeFile(executable, binary, { flag: "wx", mode: 0o700 });
    await fs.writeFile(
      path.join(directory, path.basename(compiledTarget)),
      await fs.readFile(compiledTarget),
      { flag: "wx", mode: 0o700 },
    );
    for (const filename of await fs.readdir(directory))
      assert.equal(
        (await fs.lstat(path.join(directory, filename), { bigint: true }))
          .nlink,
        1n,
      );
    executables.add(executable);
    t.after(async () => {
      executables.delete(executable);
      await removeOwned(directory);
    });
  }
  const http = await runtimeAuthorityFixture(t, state.fixture);
  const authority = await http.authority();
  const runtime = {
    ...(ownerStage
      ? { owner: ownerStage.config }
      : { brokerSettings: { executable, sha256: hash(binary) } }),
    authority,
  };
  const admission = ownerStage
    ? state.createAdmission({ account: http.account, runtime })
    : null;
  let controlSequence = 0,
    heldObserver,
    observerProof;
  return {
    ...state,
    managedSettings: configuredWorkerSettings,
    http,
    runtime,
    ownerStage,
    processRecord: () =>
      ownerStage ? ownerStage.records.at(-1) : brokerChildren.at(-1),
    get observer() {
      return heldObserver;
    },
    finishObserver() {
      if (!heldObserver) return Promise.resolve(null);
      observerProof ??= heldObserver.command("finish");
      return observerProof;
    },
    admission,
    get authorityCalls() {
      return http.runtimeCalls;
    },
    async open() {
      const session = await admission.open(
        state.fixture.release.game_id,
        state.fixture.release.release_id,
      );
      state.returned.push(session);
      // Hold the exact Lua/target handles while both are alive. A later process
      // enumeration may correctly find no Lua after fast cancellation.
      heldObserver = await ownerStage.observer(
        ownerStage.records.at(-1).child.pid,
      );
      return session;
    },
    async observation() {
      if (ownerStage) return ownerStage.observation();
      const filename = path.join(directory, "broker-observation.json");
      const metadata = await fs.lstat(filename, { bigint: true });
      assert.ok(metadata.isFile() && !metadata.isSymbolicLink());
      assert.equal(metadata.nlink, 1n);
      assert.ok(metadata.size <= 8192n);
      return JSON.parse(await fs.readFile(filename, "utf8"));
    },
    async control(command) {
      if (ownerStage) return ownerStage.control(command);
      const bytes = JSON.stringify({ sequence: ++controlSequence, ...command });
      assert.ok(Buffer.byteLength(bytes) <= 4096);
      const temporary = path.join(directory, "broker-control.pending");
      await fs.writeFile(temporary, bytes, { flag: "wx" });
      await fs.rename(temporary, path.join(directory, "broker-control.json"));
    },
  };
}
async function proveFree(state) {
  const lease = await createInstallStore(state.directory).acquireRuntime(
    state.fixture.release.release_id,
  );
  assert.ok(lease);
  await lease.release();
}
async function proveClosed(state) {
  const observation = await state.observation();
  assert.equal(
    observation.closed,
    true,
    "gateway must confirm its actual held target exit before broker exit",
  );
  assert.equal(observation.values.a, 1);
  assert.ok(state.processRecord().closed);
  if (state.ownerStage) {
    const proof = await state.finishObserver();
    assert.equal(proof.all_exited, true);
    assert.ok(
      observation.lua_exited === null || observation.lua_exited === true,
    );
    assert.equal(state.processRecord().code, 0);
    assert.equal(state.processRecord().signal, null);
  } else assert.ok(observedChildren.at(-1).closed);
  await proveFree(state);
}

test("direct real native codecs carry Lua proposals to the separate broker and restore its owned target", async (t) => {
  const state = await bridge(t, { legacy: true });
  const program = nativeProgram.prepareTrainerProgram(
    state.fixture.entries,
    state.values.trusted.document,
  );
  const broker = nativeBroker.createTrainerBroker(state.runtime.brokerSettings);
  const worker = nativeWorker.createTrainerWorker(state.managedSettings);
  try {
    await broker.initialize(program, state.runtime.authority.context);
    await worker.initialize(program);
    for (const action of [
      { kind: "start" },
      { kind: "set", control_id: "a", value: 4.5 },
    ]) {
      const ticket = await broker.prepare(
        action,
        await state.runtime.authority.getAuthority(),
      );
      assert.ok(Object.isFrozen(ticket));
      assert.equal(Object.hasOwn(ticket, "ticket_id"), false);
      const effects = await worker.execute(
        ticket.action,
        ticket.snapshot,
        ticket.grants,
      );
      await broker.commit(
        ticket,
        effects,
        await state.runtime.authority.getAuthority(),
      );
    }
    assert.equal((await state.observation()).values.a, 4.5);
  } finally {
    await worker.close();
    await broker.close();
  }
  await proveClosed(state);
});

test("signed installed session uses one real owner and restores the first baseline", async (t) => {
  const state = await bridge(t);
  const session = await state.open();
  assert.deepEqual(Object.keys(session).sort(), [
    "close",
    "document",
    "finished",
    "release",
    "set",
    "start",
  ]);
  assert.ok(Object.isFrozen(session));
  await session.start();
  assert.equal((await state.observation()).values.a, 2);
  await session.set("a", 4.25);
  assert.equal((await state.observation()).values.a, 4.25);
  assert.equal(state.authorityCalls, 6);
  const observation = await state.observation();
  assert.notEqual(observation.owner_pid, observation.target_pid);
  assert.equal(observation.owner_pid, state.processRecord().child.pid);
  await assert.rejects(
    createInstallStore(state.directory).remove(
      state.fixture.release.release_id,
    ),
    busy,
  );
  await session.close();
  await deadline(session.finished);
  await proveClosed(state);
});

test("Lua callback failure still restores real earlier broker writes and releases custody", async (t) => {
  const state = await bridge(t);
  const session = await state.open();
  await session.start();
  await session.set("a", 3);
  await assert.rejects(session.set("fail", true), privateFailure);
  await deadline(session.finished);
  await session.close();
  await proveClosed(state);
});

test("a real ambiguous post-write domain error preserves the broker journal until independent restoration", async (t) => {
  const state = await bridge(t);
  const session = await state.open();
  await session.start();
  await state.control({ op: "fault", binding: "a", kind: "write_then_error" });
  await assert.rejects(session.set("a", 4), privateFailure);
  await deadline(session.finished);
  await session.close();
  assert.equal(
    (await state.observation()).writes,
    3,
    "start, ambiguous actual write, and independent restoration must all reach the real target",
  );
  await proveClosed(state);
});

test("an idle real Lua kill independently restores the target while native retains historical fault uncertainty", async (t) => {
  const state = await bridge(t);
  const session = await state.open();
  await session.start();
  await session.set("a", 3.5);
  const owner = state.processRecord();
  assert.equal(owner.closed, false);
  const observer = state.observer;
  const killed = await observer.command("terminate_lua");
  assert.equal(killed.lua_exited, true);
  assert.deepEqual(await deadline(session.finished), {
    status: "cleanup-unconfirmed",
  });
  await assert.rejects(session.close(), {
    code: "runtime_cleanup_unconfirmed",
  });
  const retired = await state.finishObserver();
  assert.equal(retired.all_exited, true);
  const observation = await state.observation();
  assert.equal(observation.values.a, 1);
  assert.equal(observation.closed, true);
  assert.equal(observation.lua_exited, true);
  assert.equal(owner.closed, true);
  assert.equal(owner.code, 2);
  await assert.rejects(
    createInstallStore(state.directory).remove(
      state.fixture.release.release_id,
    ),
    busy,
  );
  await assert.rejects(
    state.admission.open(
      state.fixture.release.game_id,
      state.fixture.release.release_id,
    ),
    { code: "worker_cleanup_unconfirmed" },
  );
  await assert.rejects(
    fs.lstat(path.join(state.directory, "runtime-custody.active")),
    { code: "ENOENT" },
  );
  // Test-only namespace retirement is allowed only after exact held process
  // proofs and actual record absence. Native's sticky local owner is preserved;
  // this does not implement a customer reset or claim successful native close.
  state.returned.splice(state.returned.indexOf(session), 1);
});

test("external target conflict retains cross-factory storage custody until an actual cleanup retry succeeds", async (t) => {
  const state = await bridge(t);
  const session = await state.open();
  await session.start();
  await session.set("a", 3);
  try {
    await state.control({ op: "external", binding: "a", value: 7 });
    await assert.rejects(session.close(), (error) => {
      privateFailure(error);
      assert.equal(error.code, "runtime_cleanup_unconfirmed");
      return true;
    });
    assert.equal((await state.observation()).values.a, 7);
    assert.equal(state.processRecord().closed, false);
    await assert.rejects(
      createInstallStore(state.directory).remove(
        state.fixture.release.release_id,
      ),
      busy,
    );
    await assert.rejects(
      state
        .createAdmission()
        .open(state.fixture.release.game_id, state.fixture.release.release_id),
      (error) => error.code === "admission_busy",
    );
  } finally {
    await state.control({ op: "external", binding: "a", value: 3 });
    await session.close();
  }
  await proveClosed(state);
});

test("an actual post-restoration read failure retains custody despite baseline bytes until retry", async (t) => {
  const state = await bridge(t);
  const session = await state.open();
  await session.start();
  await state.control({
    op: "fault",
    binding: "a",
    kind: "write_then_unreadable",
  });
  try {
    await assert.rejects(session.close(), (error) => {
      privateFailure(error);
      assert.equal(error.code, "runtime_cleanup_unconfirmed");
      return true;
    });
    assert.equal((await state.observation()).values.a, 1);
    await assert.rejects(
      createInstallStore(state.directory).clearIncomplete(),
      busy,
    );
    assert.equal(state.processRecord().closed, false);
  } finally {
    await state.control({ op: "unreadable", value: false });
    await session.close();
  }
  await proveClosed(state);
});

for (const phase of ["before-prepare", "before-commit"])
  test(
    `cancelled ${phase} authority cannot dispatch a late write`,
    { timeout: 10000 },
    async (t) => {
      const state = await bridge(t);
      const session = await state.open();
      if (phase === "before-commit") await session.start();
      const paused = state.http.pauseRequest(
        phase === "before-prepare" ? 3 : 6,
      );
      const abort = new AbortController();
      const pending =
        phase === "before-prepare"
          ? session.start({ signal: abort.signal })
          : session.set("a", 4, { signal: abort.signal });
      const denied = assert.rejects(pending, privateFailure);
      await deadline(paused.reached);
      abort.abort();
      await denied;
      await deadline(session.finished);
      const before = await state.observation();
      assert.equal(
        before.writes,
        phase === "before-prepare" ? 0 : 2,
        "only the prior start and independent restoration may write",
      );
      paused.resume();
      await nextTurn();
      await nextTurn();
      assert.deepEqual(await state.observation(), before);
      await session.close();
      await proveClosed(state);
    },
  );

for (const phase of ["prepare", "commit"])
  test(`lost fresh ${phase} grants deny a proposed set while independent cleanup ignores authority`, async (t) => {
    const state = await bridge(t);
    const session = await state.open();
    await session.start();
    state.http.grantsAt(phase === "prepare" ? 5 : 6, []);
    await assert.rejects(session.set("a", 4), privateFailure);
    await deadline(session.finished);
    await session.close();
    assert.equal((await state.observation()).writes, 2);
    await proveClosed(state);
  });

test("negative zero survives both actual broker and Lua native channels", async (t) => {
  const state = await bridge(t);
  const session = await state.open();
  await session.start();
  await session.set("zero", 0);
  assert.equal(Object.is((await state.observation()).values.zero, 0), true);
  await session.set("zero", -0);
  assert.equal(Object.is((await state.observation()).values.zero, -0), true);
  await session.close();
  assert.equal(Object.is((await state.observation()).values.zero, -0), true);
  await proveClosed(state);
});

test("real account sign-out invalidates the branded source and restores an idle broker immediately", async (t) => {
  const state = await bridge(t);
  const session = await state.open();
  await session.start();
  await session.set("a", 3.75);
  assert.equal(state.runtime.authority.signal.aborted, false);
  const signedOut = await state.http.account.signOut();
  assert.equal(signedOut.status, "signed-out");
  assert.equal(state.runtime.authority.signal.aborted, true);
  await deadline(session.finished);
  await session.close();
  await assert.rejects(state.runtime.authority.getAuthority(), privateFailure);
  await proveClosed(state);
});

test(
  "an expired real HTTPS lease restores idle effects while a renewal response remains stalled",
  { timeout: 10000 },
  async (t) => {
    const state = await bridge(t);
    const session = await state.open();
    state.http.validForMs = 2500;
    const renewal = state.http.pauseRequest(5);
    await session.start();
    assert.equal((await state.observation()).values.a, 2);
    await deadline(renewal.reached, 4000);
    await assert.rejects(
      createInstallStore(state.directory).clearIncomplete(),
      busy,
    );
    await deadline(session.finished, 5000);
    const before = await state.observation();
    assert.equal(before.values.a, 1);
    assert.equal(before.writes, 2);
    renewal.resume();
    await nextTurn();
    await nextTurn();
    assert.deepEqual(await state.observation(), before);
    await session.close();
    await proveClosed(state);
  },
);

test("an authority from a different real native account object is rejected before storage or child creation", async (t) => {
  const state = await bridge(t);
  const different = await runtimeAuthorityFixture(t, state.fixture);
  const differentProfile = await different.account.getAccount();
  assert.equal(
    differentProfile.profile.subject.replaceAll("-", ""),
    state.runtime.authority.context.subject_id,
  );
  const before = await tree(state.directory);
  const luaCount = observedChildren.length,
    brokerCount = state.ownerStage.records.length;
  await assert.rejects(
    Promise.resolve().then(() =>
      state
        .createAdmission({ account: different.account, runtime: state.runtime })
        .open(state.fixture.release.game_id, state.fixture.release.release_id),
    ),
    (error) => {
      assert.equal(error.message, "Trainer admission unavailable");
      assert.equal(error.code, "admission_unavailable");
      return true;
    },
  );
  assert.deepEqual(state.calls, []);
  assert.equal(observedChildren.length, luaCount);
  assert.equal(state.ownerStage.records.length, brokerCount);
  assert.deepEqual(await tree(state.directory), before);
  await proveFree(state);
});
