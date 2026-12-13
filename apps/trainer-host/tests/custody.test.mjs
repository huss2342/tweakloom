// Actual owned Rust sessions and signed fictional installations; no target/game I/O.
import assert from "node:assert/strict";
import fs from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import test from "node:test";
import nativeStore from "../../launcher/tests/fixtures/install-store.cjs";
import nativeTrust from "../../launcher/desktop/download-trust.cjs";
import {
  nextTurn,
  observedChildren,
  rejected,
  setup,
  signedFixture,
  tree,
} from "./fixtures/admission-fixture.mjs";

const { createInstallStore } = nativeStore;
const { verifyGrant } = nativeTrust;
const workbench = fileURLToPath(
  new URL("../../../.workbench/", import.meta.url),
);

test("runtime acquisition on an absent installation namespace returns null without creating files", async () => {
  const directory = await fs.mkdtemp(
    path.join(workbench, "trainer-custody-empty-"),
  );
  try {
    const store = createInstallStore(directory);
    assert.equal(
      await store.acquireRuntime("11111111-1111-4111-8111-111111111111"),
      null,
    );
    assert.deepEqual(await fs.readdir(directory), process.platform === "win32" ? ["runtime-custody.lock"] : []);
  } finally {
    if (process.platform === "win32") await fs.unlink(path.join(directory, "runtime-custody.lock"));
    await fs.rmdir(directory);
  }
});

const busy = (error) => {
  assert.equal(error.message, "Installation storage unavailable");
  assert.equal(error.code, "installation_busy");
  assert.equal(Object.hasOwn(error, "cause"), false);
  return true;
};
function preparedValues(fixture) {
  return {
    archive: fixture.archive,
    entries: fixture.entries,
    trusted: {
      ...verifyGrant(fixture.grant(), fixture.release, fixture.settings.keys),
      signer_sha256: fixture.signer,
    },
  };
}
async function openOther(state, admission) {
  const opened = await admission.open(
    state.fixture.release.game_id,
    state.fixture.release.release_id,
  );
  state.returned.push(opened);
  return opened;
}
async function proveFree(state) {
  const lease = await createInstallStore(state.directory).acquireRuntime(
    state.fixture.release.release_id,
  );
  assert.ok(lease && Object.isFrozen(lease));
  try {
    assert.equal(await lease.verify(state.fixture.release, state.values), true);
  } finally {
    await lease.release();
  }
}

test("one real admitted Rust session excludes another factory while read-only installation APIs remain available", async (t) => {
  const state = await setup(t);
  const otherStore = createInstallStore(state.directory);
  const otherAdmission = state.createAdmission();
  const before = await tree(state.directory);
  const opened = await state.open();
  assert.equal(typeof opened.close, "function");
  assert.ok(Object.isFrozen(opened));
  await assert.rejects(
    otherStore.acquireRuntime(state.fixture.release.release_id),
    busy,
  );
  await assert.rejects(
    openOther(state, otherAdmission),
    rejected("admission_busy"),
  );
  assert.equal(
    (await otherStore.list())[0].releaseId,
    state.fixture.release.release_id,
  );
  const read = await otherStore.read(state.fixture.release);
  assert.deepEqual(read.archive, state.fixture.archive);
  assert.equal(
    await otherStore.verify(state.fixture.release, state.values),
    true,
  );
  assert.deepEqual(await tree(state.directory), before);
  await opened.close();
  assert.ok(observedChildren.at(-1).closed);
  const restarted = await openOther(state, otherAdmission);
  await restarted.close();
  await proveFree(state);
});

test("custody blocks all installed mutation paths and old prepared commits with byte-identical storage", async (t) => {
  const state = await setup(t);
  const other = createInstallStore(state.directory);
  const extra = signedFixture({
    releaseId: "22222222-2222-4222-8222-222222222222",
  });
  const extraValues = preparedValues(extra);
  const pending = await other.prepare(extra.release, extraValues);
  const repairing = await other.prepareRepair(
    state.fixture.release,
    state.values,
  );
  assert.ok(repairing);
  const before = await tree(state.directory);
  const opened = await state.open();
  for (const mutation of [
    () => other.prepare(extra.release, extraValues),
    () => pending.commit(),
    () => other.prepareRepair(state.fixture.release, state.values),
    () => repairing.commit(),
    () => other.remove(state.fixture.release.release_id),
    () => other.clearIncomplete(),
  ]) {
    await assert.rejects(mutation(), busy);
    assert.deepEqual(await tree(state.directory), before);
  }
  assert.equal(await other.verify(state.fixture.release, state.values), true);
  const closing = opened.close();
  await assert.rejects(other.remove(state.fixture.release.release_id), busy);
  await closing;
  assert.ok(observedChildren.at(-1).closed);
  await pending.commit();
  assert.ok(await other.read(extra.release));
  assert.equal(await other.clearIncomplete(), 1);
  assert.equal(await other.remove(state.fixture.release.release_id), "removed");
});

test("a prepared repair survives busy rejection and commits only after session close", async (t) => {
  const state = await setup(t);
  const repair = await state.store.prepareRepair(
    state.fixture.release,
    state.values,
  );
  const before = await tree(state.directory);
  const opened = await state.open();
  await assert.rejects(repair.commit(), busy);
  assert.deepEqual(await tree(state.directory), before);
  await opened.close();
  assert.equal(await repair.commit(), "repaired");
  assert.equal(
    await state.store.verify(state.fixture.release, state.values),
    true,
  );
});

test("worker close and finished do not release storage before explicit session close", async (t) => {
  const state = await setup(t);
  const other = createInstallStore(state.directory);
  const opened = await state.open();
  await opened.worker.close();
  await opened.worker.finished;
  assert.ok(observedChildren.at(-1).closed);
  await assert.rejects(other.remove(state.fixture.release.release_id), busy);
  await assert.rejects(
    openOther(state, state.createAdmission()),
    rejected("admission_busy"),
  );
  assert.deepEqual(await Promise.all([opened.close(), opened.close()]), [
    undefined,
    undefined,
  ]);
  assert.equal(await other.remove(state.fixture.release.release_id), "removed");
});

test("caller abort after handoff cannot release runtime storage custody", async (t) => {
  const state = await setup(t);
  const abort = new AbortController();
  const opened = await state.open({ signal: abort.signal });
  abort.abort();
  state.admission.cancel();
  await nextTurn();
  await assert.rejects(
    createInstallStore(state.directory).clearIncomplete(),
    busy,
  );
  await assert.rejects(
    openOther(state, state.createAdmission()),
    rejected("admission_busy"),
  );
  assert.deepEqual(
    await opened.worker.requirements({ kind: "start" }, ["premium-tools"]),
    ["speed"],
  );
  await opened.close();
  await proveFree(state);
});

for (const failure of ["bad-source", "first-grant", "final-grant"])
  test(`failed admission releases custody only after any actual worker closes: ${failure}`, async (t) => {
    const state = await setup(
      t,
      failure === "bad-source" ? { script: "while true do end" } : {},
    );
    const before = await tree(state.directory);
    const count = observedChildren.length;
    if (failure !== "bad-source") {
      let calls = 0;
      const phase = failure === "first-grant" ? 1 : 2;
      state.account.authorizeDownload = async () => {
        if (++calls === phase)
          throw Object.assign(new Error("Owned fake provider denial"), {
            code: "access_denied",
          });
        return state.fixture.grant();
      };
    }
    await assert.rejects(state.open(), rejected());
    assert.equal(
      observedChildren.length - count,
      failure === "first-grant" ? 0 : 1,
    );
    for (const record of observedChildren.slice(count))
      assert.ok(record.closed);
    assert.deepEqual(await tree(state.directory), before);
    await proveFree(state);
    assert.equal(
      await state.store.remove(state.fixture.release.release_id),
      "removed",
    );
  });

test("a missing installed release cannot retain custody or prevent a later legitimate installation", async (t) => {
  const state = await setup(t, { install: false });
  await assert.rejects(state.open(), rejected());
  assert.equal(
    await state.store.acquireRuntime(state.fixture.release.release_id),
    null,
  );
  await (
    await state.store.prepare(state.fixture.release, state.values)
  ).commit();
  await proveFree(state);
  const opened = await state.open();
  await opened.close();
});

test("racing admissions in separate factories admit exactly one actual worker for a profile", async (t) => {
  const state = await setup(t);
  const other = state.createAdmission();
  const count = observedChildren.length;
  const outcomes = await Promise.allSettled([
    state.open(),
    openOther(state, other),
  ]);
  assert.equal(
    outcomes.filter((item) => item.status === "fulfilled").length,
    1,
  );
  const denial = outcomes.find((item) => item.status === "rejected");
  assert.ok(denial);
  rejected("admission_busy")(denial.reason);
  assert.equal(observedChildren.length - count, 1);
  for (const outcome of outcomes)
    if (outcome.status === "fulfilled") await outcome.value.close();
  await proveFree(state);
});

test(
  "cancellation during a stalled grant releases only the failed admission lease and late work cannot acquire custody",
  { timeout: 6000 },
  async (t) => {
    const state = await setup(t);
    let reached, resume;
    const atGrant = new Promise((resolve) => {
      reached = resolve;
    });
    state.account.authorizeDownload = async () => {
      reached();
      return new Promise((resolve) => {
        resume = resolve;
      });
    };
    const pending = state.open();
    const denied = assert.rejects(pending, rejected("admission_cancelled"));
    await atGrant;
    await assert.rejects(
      openOther(state, state.createAdmission()),
      rejected("admission_busy"),
    );
    state.admission.cancel();
    await denied;
    const owner = await state.store.acquireRuntime(
      state.fixture.release.release_id,
    );
    assert.ok(owner);
    try {
      resume(state.fixture.grant());
      await nextTurn();
      await nextTurn();
      assert.equal(state.returned.length, 0);
      await assert.rejects(
        createInstallStore(state.directory).remove(
          state.fixture.release.release_id,
        ),
        busy,
      );
    } finally {
      await owner.release();
    }
    await proveFree(state);
  },
);
