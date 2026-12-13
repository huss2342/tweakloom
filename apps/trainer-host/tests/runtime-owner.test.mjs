// Actual Windows unified owner + Lua + cooperative target. No live provider/game.
import assert from "node:assert/strict";
import childProcess from "node:child_process";
import fs from "node:fs/promises";
import path from "node:path";
import { performance } from "node:perf_hooks";
import { fileURLToPath } from "node:url";
import test from "node:test";
import nativeOwner from "../../launcher/desktop/runtime-owner.cjs";
import nativeStore from "../../launcher/desktop/install-store.cjs";
import nativeAdmission from "../../launcher/desktop/trainer-admission.cjs";
import nativeProgram from "../../launcher/desktop/execution-program.cjs";
import nativeTrust from "../../launcher/desktop/download-trust.cjs";
import nativeBundle from "../../launcher/desktop/bundle.cjs";
import profileModule from "../../launcher/desktop/profile-custody.cjs";
import fixtureStore from "../../launcher/tests/fixtures/install-store.cjs";
import { signedFixture } from "./fixtures/admission-fixture.mjs";
import { runtimeAuthorityFixture } from "./fixtures/runtime-authority-fixture.mjs";
import {
  deadline,
  stageRuntimeOwner,
  until,
} from "./fixtures/runtime-owner-fixture.mjs";

const windows = process.platform === "win32";
const numeric = { kind: "number", default: 1, min: -10, max: 10, step: 0.25 };
const controls = {
  schema_version: 1,
  controls: [
    {
      id: "a",
      label: "A",
      description: "Owned number",
      required_benefits: ["premium-tools"],
      bindings: ["a"],
      value: { ...numeric, kind: "slider" },
    },
    {
      id: "slow",
      label: "Slow",
      description: "Owned blocked Lua fixture",
      required_benefits: ["premium-tools"],
      bindings: ["a"],
      value: { kind: "toggle", default: false },
    },
    {
      id: "fail",
      label: "Fail",
      description: "Owned error",
      required_benefits: ["premium-tools"],
      bindings: ["a"],
      value: { kind: "toggle", default: false },
    },
  ],
  bindings: [{ id: "a", value: numeric }],
};
const script = `return {
 on_start=function(snapshot) assert(snapshot.a==1); return {{binding='a',value=2}} end,
 on_set=function(id,value,snapshot)
  if id=='slow' then string.find(string.rep('a',10000),string.rep('a*',32)..'b');return {} end
  if id=='fail' then error('private-owned-runtime-error') end
  assert(id=='a' and snapshot.a~=nil);return {{binding='a',value=value}}
 end
}`;
const context = {
  game_id: "fixture-broker",
  game_build: "fixture-build-42",
  permitted_modes: ["single-player-offline"],
  subject_id: "3".repeat(32),
  deployment_id: "2".repeat(64),
};
const safeFailure = (error) => {
  assert.equal(typeof error.code, "string");
  assert.doesNotMatch(
    error.message,
    /private-owned|\.exe|workbench|fixture-build/,
  );
  assert.equal(Object.hasOwn(error, "cause"), false);
  return true;
};
const busy = (error) => {
  assert.equal(error.code, "installation_busy");
  return true;
};
async function setup(t, options = {}) {
  const stage = await stageRuntimeOwner(t, { normal: options.normal ?? false }),
    profile = path.join(stage.directory, "profile");
  await fs.mkdir(profile);
  const fixture = signedFixture({
    gameId: "fixture-broker",
    script,
    controls: JSON.stringify(controls),
    ...options,
  });
  const trusted = {
    ...nativeTrust.verifyGrant(
      fixture.grant(),
      fixture.release,
      fixture.settings.keys,
    ),
    signer_sha256: fixture.signer,
  };
  const bundle = await nativeBundle.verifyBundleArchive(
    fixture.archive,
    trusted.document,
    { includeEntries: true },
  );
  const store = fixtureStore.createInstallStore(profile);
  await (
    await store.prepare(fixture.release, {
      archive: fixture.archive,
      trusted,
      entries: bundle.entries,
    })
  ).commit();
  const program = nativeProgram.prepareTrainerProgram(
    fixture.entries,
    trusted.document,
  );
  let revision = 0;
  const authority = (ttl = 10000) => ({
    release_id: program.release_id,
    subject_id: context.subject_id,
    deployment_id: context.deployment_id,
    revision: ++revision,
    grants: ["premium-tools"],
    expires_at_mono_ms: performance.now() + ttl,
  });
  return {
    ...stage,
    profile,
    fixture,
    trusted,
    bundle,
    store,
    program,
    authority,
    async acquire() {
      return nativeOwner.acquireRuntimeOwner(
        stage.config,
        profile,
        fixture.release.release_id,
      );
    },
    async free() {
      const reservation = await nativeOwner.acquireRuntimeOwner(
        stage.config,
        profile,
        fixture.release.release_id,
      );
      await reservation.close();
    },
  };
}
async function action(owner, state, value, ttl = 10000) {
  const ticket = await owner.prepare(value, state.authority(ttl));
  assert(Object.isFrozen(ticket));
  assert.deepEqual(Reflect.ownKeys(ticket), []);
  await owner.commit(ticket, state.authority(ttl));
}
async function finish(state, owner) {
  await deadline(owner.close());
  const observation = await until(async () => {
    const value = await state.observation();
    return value?.closed && value;
  });
  assert.equal(observation.values.a, 1);
  assert.equal(observation.lua_exited, true);
  await state.free();
  return observation;
}

test(
  "the exact normal runtime binary rejects activation without a compiled target and leaves clean reserved custody",
  { skip: !windows, timeout: 30000 },
  async (t) => {
    const state = await setup(t, { normal: true }),
      owner = await state.acquire();
    await assert.rejects(
      owner.activate(state.program, context, state.authority()),
      (error) => error.code === "target_unavailable",
    );
    await deadline(owner.close());
    assert.equal((await owner.finished).status, "closed");
    assert.equal(
      await state.observation(),
      null,
      "unsupported production factory cannot spawn the fixture target",
    );
    await assert.rejects(
      fs.stat(path.join(state.profile, "runtime-custody.active")),
      { code: "ENOENT" },
    );
    await state.free();
  },
);
async function coordinator(t, state) {
  const filename = fileURLToPath(
    new URL("./fixtures/runtime-owner-node.mjs", import.meta.url),
  );
  const child = childProcess.fork(filename, [], {
    cwd: state.directory,
    execArgv: [],
    silent: true,
    env: Object.fromEntries(
      ["SystemRoot", "WINDIR", "TEMP", "TMP", "TMPDIR"]
        .filter((k) => typeof process.env[k] === "string")
        .map((k) => [k, process.env[k]]),
    ),
  });
  let closed = false,
    errors = 0,
    waiting;
  const queue = [];
  const completion = new Promise((resolve) =>
    child.once("close", (code, signal) => {
      closed = true;
      resolve({ code, signal });
    }),
  );
  child.stdout.on("data", (bytes) => {
    errors += bytes.length;
  });
  child.stderr.on("data", (bytes) => {
    errors += bytes.length;
  });
  child.on("message", (value) => {
    if (waiting) {
      const yes = waiting;
      waiting = undefined;
      yes(value);
    } else queue.push(value);
  });
  const next = () =>
    deadline(
      queue.length
        ? Promise.resolve(queue.shift())
        : new Promise((resolve) => {
            assert.equal(waiting, undefined);
            waiting = resolve;
          }),
    );
  const cleanup = async () => {
    if (!closed) {
      child.kill("SIGKILL");
      await deadline(completion, 3000);
    }
    assert.equal(errors, 0);
  };
  state.cleanup(cleanup);
  child.send({
    op: "start",
    settings: state.settings,
    profile: state.profile,
    releaseId: state.fixture.release.release_id,
    program: state.program,
    context,
  });
  const ready = await next();
  assert.equal(ready.status, "active");
  return {
    child,
    next,
    ownerPid: ready.owner_pid,
    completion,
    send: (value) => child.send(value),
    async kill(mustBeLive = false) {
      if (closed) {
        assert.equal(
          mustBeLive,
          false,
          "coordinator unexpectedly exited before intentional crash",
        );
        return;
      }
      const signalled = child.kill("SIGKILL");
      if (mustBeLive) assert.equal(signalled, true);
      // Teardown may race an autonomous exit before Node delivers close. A
      // failed kill is never retirement proof: still require this exact child's
      // actual close within the unchanged deadline. Intentional-crash cases
      // above must continue proving the signal reached a live coordinator.
      await deadline(completion, 3000);
    },
  };
}

test(
  "actual unified owner reserves before installed context and activates in place from signed native admission",
  { skip: !windows, timeout: 30000 },
  async (t) => {
    const state = await setup(t),
      http = await runtimeAuthorityFixture(t, state.fixture),
      source = await http.authority();
    const account = http.account,
      catalog = {
        getCatalog: async () => ({
          status: "ready",
          items: [state.fixture.release],
        }),
      };
    const admission = nativeAdmission.createTrainerAdmission({
      settings: state.fixture.settings,
      account,
      catalog,
      directory: state.profile,
      installationStore: state.store,
      runtime: { owner: state.config, authority: source },
    });
    const original = fs.lstat;
    let firstContext = false;
    const custody = await fixtureStore.fixtureCustody();
    fs.lstat = async function (filename, ...args) {
      if (
        filename === path.join(state.profile, "installations") &&
        !firstContext
      ) {
        firstContext = true;
        await assert.rejects(
          profileModule.acquireProfileCustody(custody, state.profile, {
            purpose: "mutation",
          }),
          (error) => error.code === "profile_busy",
        );
      }
      return Reflect.apply(original, this, [filename, ...args]);
    };
    let session;
    try {
      session = await admission.open(
        state.fixture.release.game_id,
        state.fixture.release.release_id,
      );
      assert.equal(firstContext, true);
      assert.equal(state.records.length, 1);
      assert(Object.isFrozen(session.document));
      await session.start();
      await session.set("a", 4.25);
      assert.equal((await state.observation()).values.a, 4.25);
      await assert.rejects(
        state.store.remove(state.fixture.release.release_id),
        busy,
      );
      assert.equal(
        (await state.store.read(state.fixture.release)).archive.equals(
          state.fixture.archive,
        ),
        true,
      );
    } finally {
      fs.lstat = original;
      if (session) await session.close();
    }
    assert.equal((await state.observation()).values.a, 1);
    assert.equal(state.records[0].closed, true);
    await state.free();
  },
);

for (const fault of ["eof", "malformed"])
  test(
    `real unified ${fault} cleanup restores its target while a measured same-output writer remains pending`,
    { skip: !windows, timeout: 30000 },
    async (t) => {
      const state = await setup(t);
      await state.holdRetirement();
      const node = await coordinator(t, state);
      async function nextStatus(status) {
        while (true) {
          const value = await node.next();
          if (value.status === status) return value;
          assert.equal(value.status, "operation-error");
        }
      }
      node.send({ op: "action", action: { kind: "start" } });
      await nextStatus("dispatching");
      await nextStatus("applied");
      const observer = await state.observer(node.ownerPid);
      await fs.writeFile(
        path.join(state.directory, "runtime-owner-pressure-arm"),
        "one owned output filler\n",
        { flag: "wx" },
      );
      node.send({
        op: "pressure-action",
        action: { kind: "set", control_id: "a", value: 3 },
      });
      await nextStatus("dispatching");
      await nextStatus("output-paused");
      const pressure = await until(async () => {
        try {
          return JSON.parse(
            await fs.readFile(
              path.join(state.directory, "runtime-owner-pressure.json"),
              "utf8",
            ),
          );
        } catch (error) {
          if (error.code === "ENOENT") return false;
          throw error;
        }
      });
      assert.deepEqual(pressure, {
        primed_bytes: 4096,
        total_bytes: 266240,
        held_writer_pending: true,
      });
      node.send({ op: "pressure-status" });
      const buffered = await nextStatus("pressure-status");
      assert.equal(buffered.paused, true);
      assert(buffered.buffered > 0 && buffered.buffered < pressure.total_bytes);
      node.send({ op: fault });
      await nextStatus(fault === "eof" ? "eof-sent" : "fault-sent");
      const restored = await until(async () => {
        const value = await state.observation();
        return (
          value?.values.a === 1 &&
          value.lua_exited === true &&
          value.pressure_pending === true &&
          value
        );
      });
      assert.equal(restored.target_alive, true);
      assert.equal(restored.closed, false);
      const held = await observer.command("check");
      assert.equal(held.lua_alive, false);
      assert.equal(held.target_alive, true);
      node.send({ op: "pressure-status" });
      const stillBuffered = await nextStatus("pressure-status");
      assert.equal(stillBuffered.buffered, buffered.buffered);
      assert.equal(stillBuffered.paused, true);
      assert.equal(
        (
          await fs.stat(path.join(state.profile, "runtime-custody.active"))
        ).isFile(),
        true,
        "no I/O uncertainty may clear the sealed runtime fence",
      );
      await fs.writeFile(
        path.join(state.directory, "runtime-owner-pressure-observed"),
        "actual baseline observed before drain\n",
        { flag: "wx" },
      );
      await fs.writeFile(
        path.join(state.directory, "runtime-owner-pressure-release"),
        "cancel only owned fixture filler\n",
        { flag: "wx" },
      );
      node.send({ op: "resume-output" });
      await nextStatus("output-resumed");
      const beforeRetire = await until(async () => {
        const value = await state.observation();
        return value?.event === "before-retire" && value;
      });
      assert.equal(beforeRetire.values.a, 1);
      assert.equal(beforeRetire.lua_exited, true);
      assert.equal(
        await fs.readFile(
          path.join(state.directory, "runtime-owner-pressure-joined"),
          "utf8",
        ),
        "fixture pressure joined\n",
      );
      await state.permitRetirement();
      assert.equal((await observer.command("finish")).all_exited, true);
      await node.kill();
      await state.free();
    },
  );

test(
  "actual retained Rust journal repairs external conflicts only on the same explicit cleanup retry",
  { skip: !windows, timeout: 30000 },
  async (t) => {
    const state = await setup(t),
      owner = await state.acquire();
    await owner.activate(state.program, context, state.authority());
    await action(owner, state, { kind: "start" });
    await action(owner, state, { kind: "set", control_id: "a", value: 3 });
    try {
      await state.control({ op: "external", binding: "a", value: 7 });
      await assert.rejects(
        owner.close(),
        (error) => error.code === "runtime_cleanup_incomplete",
      );
      assert.equal((await state.observation()).values.a, 7);
      assert.equal(state.records[0].closed, false);
      await assert.rejects(state.store.clearIncomplete(), busy);
      await assert.rejects(
        state.acquire(),
        (error) => error.code === "profile_busy",
      );
    } finally {
      await state.control({ op: "external", binding: "a", value: 3 });
      await finish(state, owner);
    }
  },
);

test(
  "unreadable cleanup preserves the sealed fence and actual journal until reads become available",
  { skip: !windows, timeout: 30000 },
  async (t) => {
    const state = await setup(t),
      owner = await state.acquire();
    await owner.activate(state.program, context, state.authority());
    await action(owner, state, { kind: "start" });
    try {
      await state.control({ op: "unreadable", value: true });
      await assert.rejects(
        owner.close(),
        (error) => error.code === "runtime_cleanup_incomplete",
      );
      assert.equal((await state.observation()).values.a, 2);
      assert.equal(
        (
          await fs.stat(path.join(state.profile, "runtime-custody.active"))
        ).isFile(),
        true,
      );
      await assert.rejects(
        state.acquire(),
        (error) => error.code === "profile_busy",
      );
    } finally {
      await state.control({ op: "unreadable", value: false });
      await finish(state, owner);
    }
  },
);

test(
  "authority expiry independently restores with the native input pipe still open",
  { skip: !windows, timeout: 30000 },
  async (t) => {
    const state = await setup(t),
      owner = await state.acquire();
    await owner.activate(state.program, context, state.authority(2500));
    await action(owner, state, { kind: "start" }, 1500);
    assert.equal((await state.observation()).values.a, 2);
    const completed = await deadline(owner.finished, 10000);
    assert.equal(completed.status, "closed");
    assert.equal((await state.observation()).values.a, 1);
    assert.equal(state.records[0].closed, true);
    await state.free();
  },
);

for (const fault of ["eof", "malformed"])
  test(
    `independent ${fault} cleanup restores while the original target is still alive`,
    { skip: !windows, timeout: 30000 },
    async (t) => {
      const state = await setup(t);
      await state.holdRetirement();
      const node = await coordinator(t, state);
      node.send({ op: "action", action: { kind: "start" } });
      assert.equal((await node.next()).status, "dispatching");
      assert.equal((await node.next()).status, "applied");
      const observer = await state.observer(node.ownerPid);
      assert.equal((await state.observation()).values.a, 2);
      node.send({ op: fault });
      assert.equal(
        (await node.next()).status,
        fault === "eof" ? "eof-sent" : "fault-sent",
      );
      const before = await until(async () => {
        const value = await state.observation();
        return value?.event === "before-retire" && value;
      });
      assert.equal(before.values.a, 1);
      assert.equal(before.lua_exited, true);
      assert.equal(before.target_alive, true);
      const held = await observer.command("check");
      assert.equal(held.lua_alive, false);
      assert.equal(held.target_alive, true);
      await state.permitRetirement();
      assert.equal((await observer.command("finish")).all_exited, true);
      await node.kill();
      await state.free();
    },
  );

test(
  "killing Node during a real long Lua C call cannot prevent Lua containment and prior target restoration",
  { skip: !windows, timeout: 30000 },
  async (t) => {
    const state = await setup(t);
    await state.holdRetirement();
    const node = await coordinator(t, state);
    node.send({ op: "action", action: { kind: "start" } });
    assert.equal((await node.next()).status, "dispatching");
    assert.equal((await node.next()).status, "applied");
    const observer = await state.observer(node.ownerPid);
    const before = await observer.command("check");
    node.send({
      op: "action",
      action: { kind: "set", control_id: "slow", value: true },
    });
    assert.equal((await node.next()).status, "dispatching");
    await until(async () => {
      const checked = await observer.command("check");
      return (
        checked.lua_alive &&
        BigInt(checked.lua_cpu_100ns) > BigInt(before.lua_cpu_100ns) + 100000n
      );
    }, 2000);
    assert.equal((await state.observation()).values.a, 2);
    await node.kill(true);
    const ended = await observer.command("wait_lua");
    assert.equal(ended.lua_exited, true);
    assert.equal(ended.target_alive, true);
    const restored = await until(async () => {
      const value = await state.observation();
      return value?.event === "before-retire" && value;
    });
    assert.equal(restored.values.a, 1);
    assert.equal(restored.lua_exited, true);
    assert.equal(restored.target_alive, true);
    await state.permitRetirement();
    assert.equal((await observer.command("finish")).all_exited, true);
    await state.free();
  },
);

test(
  "killing the unified owner after a real effect leaves restart unresolved even after original Node retirement",
  { skip: !windows, timeout: 30000 },
  async (t) => {
    const state = await setup(t),
      node = await coordinator(t, state);
    node.send({ op: "action", action: { kind: "start" } });
    assert.equal((await node.next()).status, "dispatching");
    assert.equal((await node.next()).status, "applied");
    const observer = await state.observer(node.ownerPid);
    const active = await fs.readFile(
      path.join(state.profile, "runtime-custody.active"),
    );
    assert.equal((await state.observation()).values.a, 2);
    // Only the observer's positively held fixed-image fixture process is terminated.
    const killed = await observer.command("terminate_owner");
    assert.equal(killed.owner_exited, true);
    assert.equal(killed.target_alive, true);
    await node.kill();
    await assert.rejects(
      state.acquire(),
      (error) => error.code === "profile_unresolved",
    );
    assert.deepEqual(
      await fs.readFile(path.join(state.profile, "runtime-custody.active")),
      active,
    );
    // Fail-only retirement of the positively held fixture processes is separate
    // from the unresolved runtime record and supplies no restoration proof.
    assert.equal((await observer.command("contain")).all_exited, true);
  },
);
