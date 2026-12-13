"use strict";
// Owned integration driver: real native owner API, no provider/game/renderer.
const assert = require("node:assert/strict");
const childProcess = require("node:child_process");
const { createHash } = require("node:crypto");
const fs = require("node:fs/promises");
const path = require("node:path");
const { performance } = require("node:perf_hooks");
const readline = require("node:readline");
const runtime = require("../../../launcher/desktop/runtime-owner.cjs");
const custody = require("../../../launcher/desktop/profile-custody.cjs");

const directory = process.argv[2];
const scenario = process.argv[3];
assert.equal(process.argv.length, 4);
assert(
  [
    "lifecycle",
    "incomplete-eof",
    "seal-publication-failure",
    "restart-recovery",
    "installed-recovery",
    "recovery-handoff-loss",
    "recovery-restore-loss",
    "recovery-release-loss",
    "restart-foreign-generation",
    "installed-tampered-archive",
    "installed-missing-archive",
    "restart-target-retired",
    "retired-completion-deletion-interruption",
    "restart-normal-live-target",
    "completion-deletion-interruption",
  ].includes(scenario),
);
assert(path.isAbsolute(directory));
const profile = path.join(directory, "profile");
const release = "11111111-1111-1111-1111-111111111111";
const children = [];
const originalSpawn = childProcess.spawn;
childProcess.spawn = function (...args) {
  const child = Reflect.apply(originalSpawn, this, args);
  const record = { child, closed: false, image: args[0], stderrBytes: 0 };
  child.stderr.on("data", (bytes) => {
    // Count only: no payload is copied, printed or used as cleanup authority.
    record.stderrBytes = Math.min(1025, record.stderrBytes + bytes.length);
  });
  record.finished = new Promise((resolve) =>
    child.once("close", (code, signal) => {
      record.closed = true;
      record.code = code;
      record.signal = signal;
      resolve();
    }),
  );
  children.push(record);
  return child;
};
const lines = readline.createInterface({
  input: process.stdin,
  crlfDelay: Infinity,
});
const input = lines[Symbol.asyncIterator]();
async function deadline(promise, ms = 18000) {
  let timer;
  try {
    return await Promise.race([
      promise,
      new Promise((_, reject) => {
        timer = setTimeout(() => reject(Error("Owned client deadline")), ms);
      }),
    ]);
  } finally {
    clearTimeout(timer);
  }
}
async function advance() {
  const next = await deadline(input.next(), 10000);
  assert.equal(next.done, false);
  assert.equal(next.value, "continue");
}
function emit(event, details = {}) {
  process.stdout.write(JSON.stringify({ event, ...details }) + "\n");
}
const digest = (bytes) => createHash("sha256").update(bytes).digest("hex");
const source = `return {
 on_start=function(snapshot) assert(snapshot.switch==false); return {} end,
 on_set=function(id,value,snapshot) assert(id=='switch'); return {{binding='switch',value=value}} end,
 on_stop=function(snapshot) return {} end
}`;
const spec = { kind: "toggle", default: false };
const program = {
  abi: "tweakloom-lua54-v1",
  release_id: release.replaceAll("-", ""),
  source,
  source_sha256: digest(Buffer.from(source)),
  document: {
    schema_version: 1,
    controls: [
      {
        id: "switch",
        label: "Fixture switch",
        description: "",
        required_benefits: [],
        bindings: ["switch"],
        value: spec,
      },
    ],
    bindings: [{ id: "switch", value: spec }],
  },
};
const context = {
  game_id: "fixture-broker",
  game_build: "fixture-build-42",
  permitted_modes: ["single-player-offline"],
  subject_id: "3".repeat(32),
  deployment_id: "2".repeat(64),
};
let revision = 0;
const authority = () => ({
  release_id: program.release_id,
  subject_id: context.subject_id,
  deployment_id: context.deployment_id,
  revision: ++revision,
  grants: [],
  expires_at_mono_ms: performance.now() + 30000,
});
async function action(owner, value) {
  const ticket = await owner.prepare(value, authority());
  assert(Object.isFrozen(ticket));
  assert.deepEqual(Reflect.ownKeys(ticket), []);
  await owner.commit(ticket, authority());
}
const owners = [];
const expectedRetired = new WeakSet();
const recoveries = [];
let phase = "configuration";
async function restartRecovery(
  config,
  executable,
  installed = false,
  crashRecovery = false,
) {
  const stores = require("../../../launcher/desktop/install-store.cjs");
  const store = installed
    ? await require("./durable-runtime-installation.cjs").stageInstallation(
        directory,
        profile,
        program,
        context,
      )
    : null;
  phase = "restart-acquire";
  const oldLease = store
    ? await deadline(store.acquireRuntime(release, { runtimeOwner: config }))
    : null;
  const owner = oldLease
    ? stores.getRuntimeOwner(oldLease)
    : await deadline(runtime.acquireRuntimeOwner(config, profile, release));
  owners.push(owner);
  await owner.activate(program, context, authority());
  await action(owner, { kind: "start" });
  await action(owner, { kind: "set", control_id: "switch", value: true });
  emit("restart-applied");
  await advance();
  phase = "restart-kill";
  const owned = children.filter((record) => record.image === executable);
  assert.equal(owned.length, 1);
  const original = owned[0];
  assert.equal(original.closed, false);
  assert.equal(runtime.isRuntimeOwnerRetired(owner), false);
  // Deliberate fault injection into this exact owned runtime child only. The
  // independently surviving target belongs to the outer Rust test process.
  assert.equal(original.child.kill("SIGKILL"), true);
  await deadline(original.finished, 10000);
  assert.equal(runtime.isRuntimeOwnerRetired(owner), true);
  const originalResult = await deadline(owner.finished);
  assert.deepEqual(originalResult, { status: "cleanup-unconfirmed" });
  expectedRetired.add(owner);
  emit("restart-owner-retired");
  await advance();
  phase = "recovery-load";
  const recovery = require("../../../launcher/desktop/runtime-recovery.cjs");
  const retiredCompletion =
    scenario === "retired-completion-deletion-interruption";
  const retiredTarget =
    scenario === "restart-target-retired" || retiredCompletion;
  const normalLiveTarget = scenario === "restart-normal-live-target";
  const recoveryExecutable =
    retiredTarget || normalLiveTarget
      ? path.join(directory, "tweakloom-runtime-custodian.exe")
      : executable;
  const recoveryConfig = recovery.createRuntimeRecovery({
    executable: recoveryExecutable,
    sha256: digest(await fs.readFile(recoveryExecutable)),
  });
  if (scenario === "installed-recovery") {
    // Exercise the real customer coordinator on the same genuine store/Gate.
    // Pause only at acquisition so the outer held target can prove no restore
    // or journal mutation occurred before the complete cleanup request proceeds.
    let scans = 0;
    const observedStore = Object.freeze({
      async acquireRecovery(options) {
        const lease = await store.acquireRecovery(options);
        const reservation = stores.getRecoveryOwner(lease);
        recoveries.push(reservation);
        assert(recovery.isRuntimeRecoveryReservation(reservation));
        if (++scans === 1) {
          assert.equal(reservation.kind, "journal");
          emit("recovery-reserved");
          await advance();
        } else assert.equal(reservation.kind, "no-record");
        return lease;
      },
    });
    const noAuthority = new Proxy(
      {},
      {
        get() {
          assert.fail("Offline recovery cannot consult account or catalog");
        },
      },
    );
    const coordinator =
      require("../../../launcher/desktop/downloads.cjs").createDownloads({
        settings: null,
        account: noAuthority,
        catalog: noAuthority,
        directory: profile,
        installationStore: observedStore,
        runtimeRecovery: recoveryConfig,
      });
    const revisionBefore = revision;
    assert.deepEqual(await deadline(coordinator.recoverRuntime()), {
      status: "closed",
      outcome: "released",
    });
    assert.equal(revision, revisionBefore);
    assert.equal(await owner.finished, originalResult);
    assert.deepEqual(originalResult, { status: "cleanup-unconfirmed" });
    emit("recovery-closed");
    await advance();
    assert.deepEqual(await deadline(coordinator.recoverRuntime()), {
      status: "no-record",
    });
    assert.equal(await owner.finished, originalResult);
    assert.equal(scans, 2);
    for (const reservation of recoveries)
      assert.equal(recovery.isRuntimeRecoveryRetired(reservation), true);
    emit("recovery-no-record");
    await advance();
    await ordinaryFree();
    return;
  }
  phase = "recovery-acquire";
  let recoveryLease = store
    ? await deadline(store.acquireRecovery({ runtimeRecovery: recoveryConfig }))
    : null;
  let reservation = recoveryLease
    ? stores.getRecoveryOwner(recoveryLease)
    : await deadline(recovery.acquireRuntimeRecovery(recoveryConfig, profile));
  recoveries.push(reservation);
  assert(recovery.isRuntimeRecoveryReservation(reservation));
  assert.equal(reservation.kind, "journal");
  assert.deepEqual(reservation.selection, {
    release_id: program.release_id,
    source_sha256: program.source_sha256,
    program_sha256: digest(
      Buffer.from(
        JSON.stringify({
          abi: program.abi,
          release_id: program.release_id,
          source_sha256: program.source_sha256,
          source: program.source,
          document: program.document,
        }),
      ),
    ),
    worker_sha256: configWorkerHash,
  });
  reservation.check();
  emit("recovery-reserved");
  await advance();
  let rejectedReservation = null;
  if (retiredTarget || normalLiveTarget) {
    phase = retiredTarget ? "retired-wrong-program" : "normal-live-target";
    const candidate = retiredTarget ? structuredClone(program) : program;
    if (retiredTarget)
      candidate.document.controls[0].label = "Wrong original metadata";
    await assert.rejects(
      deadline(reservation.attach(candidate)),
      (error) =>
        error.code ===
        (retiredTarget ? "invalid_program" : "target_unavailable"),
    );
    assert.deepEqual(await deadline(reservation.abandon()), {
      status: "cleanup-unconfirmed",
    });
    assert.equal(recovery.isRuntimeRecoveryRetired(reservation), true);
    assert.deepEqual(await deadline(reservation.finished), {
      status: "cleanup-unconfirmed",
    });
    assert.equal(await owner.finished, originalResult);
    rejectedReservation = reservation;
    emit(
      retiredTarget
        ? "retired-wrong-program-rejected"
        : "normal-live-target-rejected",
    );
    await advance();
    if (normalLiveTarget) {
      await ordinaryFree(true);
      return;
    }
    // Native consumes one attach attempt. Only a new owner may try the exact
    // Program, after actual retirement of the rejected helper and intact records.
    reservation = await deadline(
      recovery.acquireRuntimeRecovery(recoveryConfig, profile),
    );
    recoveries.push(reservation);
    assert.equal(reservation.kind, "journal");
  }
  if (
    ["installed-tampered-archive", "installed-missing-archive"].includes(
      scenario,
    )
  ) {
    phase =
      scenario === "installed-missing-archive"
        ? "missing-original-rejected"
        : "tampered-original-rejected";
    await assert.rejects(
      deadline(
        require("../../../launcher/desktop/recover-installed-runtime.cjs").recoverInstalledRuntime(
          recoveryLease,
        ),
      ),
      (error) => error.code === "runtime_recovery_unavailable",
    );
    assert.equal(recovery.isRuntimeRecoveryRetired(reservation), true);
    assert.deepEqual(await deadline(reservation.finished), {
      status: "cleanup-unconfirmed",
    });
    rejectedReservation = reservation;
    assert.equal(await owner.finished, originalResult);
    emit(phase);
    // The outer fixture restores its exact archive only after actual helper exit.
    await advance();
    phase = "restored-original-reserved";
    recoveryLease = await deadline(
      store.acquireRecovery({ runtimeRecovery: recoveryConfig }),
    );
    reservation = stores.getRecoveryOwner(recoveryLease);
    recoveries.push(reservation);
    assert.equal(reservation.kind, "journal");
    emit("restored-original-reserved");
    await advance();
  }
  phase = "recovery-attach";
  const revisionBeforeRecovery = revision;
  if (!installed) {
    await deadline(reservation.attach(program));
    assert.equal(revision, revisionBeforeRecovery);
    emit("recovery-attached");
    await advance();
  }
  if (scenario === "restart-foreign-generation") {
    phase = "foreign-generation-close";
    for (const attempt of [
      () => reservation.close(),
      () => reservation.retryCleanup(),
    ]) {
      await assert.rejects(
        deadline(attempt(), 10000),
        (error) => error.code === "runtime_cleanup_incomplete",
      );
    }
    assert.equal(recovery.isRuntimeRecoveryRetired(reservation), false);
    emit("foreign-generation-retained");
    await advance();
    phase = "foreign-generation-abandon";
    assert.deepEqual(await deadline(reservation.abandon()), {
      status: "cleanup-unconfirmed",
    });
    assert.equal(recovery.isRuntimeRecoveryRetired(reservation), true);
    const ownedRecovery = children.filter(
      (record) => record.image === executable,
    );
    assert.equal(ownedRecovery.length, 2);
    assert.equal(ownedRecovery[1].closed, true);
    assert.equal(ownedRecovery[1].code, 2);
    assert.equal(ownedRecovery[1].stderrBytes, 0);
    assert.equal(await owner.finished, originalResult);
    emit("foreign-generation-abandoned");
    await advance();
    await ordinaryFree(true);
    return;
  }
  if (crashRecovery) {
    phase = "recovery-lost-ack-close";
    const closing = reservation.close().then(
      () => ({ success: true }),
      (error) => ({ success: false, code: error.code }),
    );
    emit("recovery-closing");
    // The outer process waits for the target's actual committed pause point,
    // reads its independent state, then authorizes this exact owned-child kill.
    await advance();
    phase = "recovery-kill";
    const recoveryChildren = children.filter(
      (record) => record.image === executable,
    );
    assert.equal(recoveryChildren.length, 2);
    const interrupted = recoveryChildren[1];
    assert.equal(interrupted.closed, false);
    assert.equal(recovery.isRuntimeRecoveryRetired(reservation), false);
    assert.equal(interrupted.child.kill("SIGKILL"), true);
    await deadline(interrupted.finished, 10000);
    assert.equal(recovery.isRuntimeRecoveryRetired(reservation), true);
    assert.deepEqual(await deadline(closing), {
      success: false,
      code: "runtime_cleanup_unconfirmed",
    });
    const interruptedResult = await deadline(reservation.finished);
    assert.deepEqual(interruptedResult, { status: "cleanup-unconfirmed" });
    emit("recovery-owner-retired");
    await advance();
    phase = "recovery-reacquire";
    reservation = await deadline(
      recovery.acquireRuntimeRecovery(recoveryConfig, profile),
    );
    recoveries.push(reservation);
    assert.equal(reservation.kind, "journal");
    assert.equal(reservation.selection.release_id, program.release_id);
    phase = "recovery-reattach";
    await deadline(reservation.attach(program));
    assert.deepEqual(interruptedResult, { status: "cleanup-unconfirmed" });
    emit("recovery-reattached");
    await advance();
  }
  let interruptedReservation = null;
  let interruptedResult = null;
  if (retiredCompletion) {
    phase = "retired-completion-interrupted-close";
    await assert.rejects(
      deadline(reservation.close(), 10000),
      (error) => error.code === "runtime_cleanup_unconfirmed",
    );
    const recoveryChildren = children.filter(
      (record) => record.image === recoveryExecutable,
    );
    // The first normal helper rejected the wrong original Program. The second
    // performed retired-target cleanup but hit the outer read-only mapping.
    assert.equal(recoveryChildren.length, 2);
    const interrupted = recoveryChildren[1];
    await deadline(interrupted.finished, 10000);
    assert.equal(interrupted.code, 2);
    assert.equal(interrupted.signal, null);
    assert.equal(interrupted.stderrBytes, 0);
    assert.equal(recovery.isRuntimeRecoveryRetired(reservation), true);
    interruptedReservation = reservation;
    interruptedResult = await deadline(reservation.finished);
    assert.deepEqual(interruptedResult, { status: "cleanup-unconfirmed" });
    assert.equal(await owner.finished, originalResult);
    emit("retired-completion-deletion-interrupted");
    await ordinaryFree(true);
    // Keep the mapping until actual owner exit and ordinary unresolved proof.
    await advance();
    phase = "retired-completion-normal-reserve";
    reservation = await deadline(
      recovery.acquireRuntimeRecovery(recoveryConfig, profile),
    );
    recoveries.push(reservation);
    assert.equal(reservation.kind, "completion");
    assert.equal(reservation.selection, null);
    reservation.check();
    emit("retired-completion-normal-reserved");
    await advance();
  }
  phase = "recovery-close";
  const result = installed
    ? await deadline(
        require("../../../launcher/desktop/recover-installed-runtime.cjs").recoverInstalledRuntime(
          recoveryLease,
        ),
      )
    : await deadline(reservation.close());
  assert.equal(revision, revisionBeforeRecovery);
  assert.deepEqual(result, {
    status: "closed",
    cleanup_kind: retiredTarget ? "target_retired" : "released",
  });
  assert.deepEqual(await deadline(reservation.finished), result);
  assert.equal(recovery.isRuntimeRecoveryRetired(reservation), true);
  assert.equal(await owner.finished, originalResult);
  assert.deepEqual(originalResult, { status: "cleanup-unconfirmed" });
  if (interruptedReservation) {
    assert.equal(await interruptedReservation.finished, interruptedResult);
    assert.deepEqual(interruptedResult, { status: "cleanup-unconfirmed" });
  }
  if (rejectedReservation) {
    assert.equal(recovery.isRuntimeRecoveryRetired(rejectedReservation), true);
    assert.deepEqual(await rejectedReservation.finished, {
      status: "cleanup-unconfirmed",
    });
  }
  emit("recovery-closed");
  await advance();
  phase = "recovery-no-record";
  const scanLease = store
    ? await deadline(store.acquireRecovery({ runtimeRecovery: recoveryConfig }))
    : null;
  const scan = scanLease
    ? stores.getRecoveryOwner(scanLease)
    : await deadline(recovery.acquireRuntimeRecovery(recoveryConfig, profile));
  recoveries.push(scan);
  assert.equal(scan.kind, "no-record");
  assert.equal(scan.selection, null);
  assert.deepEqual(await deadline(scan.finished), { status: "no-record" });
  assert.equal(recovery.isRuntimeRecoveryRetired(scan), true);
  assert.equal(await owner.finished, originalResult);
  if (interruptedReservation) {
    assert.equal(await interruptedReservation.finished, interruptedResult);
    assert.deepEqual(interruptedResult, { status: "cleanup-unconfirmed" });
  }
  if (scanLease)
    assert.deepEqual(
      await require("../../../launcher/desktop/recover-installed-runtime.cjs").recoverInstalledRuntime(
        scanLease,
      ),
      { status: "no-record" },
    );
  emit("recovery-no-record");
  await advance();
  await ordinaryFree();
}
let configWorkerHash;
async function incompleteAfterControlEof(config, executable) {
  phase = "incomplete-acquire";
  const owner = await deadline(
    runtime.acquireRuntimeOwner(config, profile, release),
  );
  owners.push(owner);
  await owner.activate(program, context, authority());
  await action(owner, { kind: "start" });
  await action(owner, { kind: "set", control_id: "switch", value: true });
  emit("incomplete-applied");
  await advance();
  phase = "reachable-incomplete";
  await assert.rejects(
    deadline(owner.close(), 10000),
    (error) => error.code === "runtime_cleanup_incomplete",
  );
  // A second real protocol round trip proves that the incomplete owner is
  // retained while its control connection remains reachable.
  await assert.rejects(
    deadline(owner.retryCleanup(), 10000),
    (error) => error.code === "runtime_cleanup_incomplete",
  );
  const owned = children.filter((record) => record.image === executable);
  assert.equal(owned.length, 1);
  const record = owned[0];
  assert.equal(record.closed, false);
  assert.equal(record.child.stdin.destroyed, false);
  assert.equal(record.child.stdin.writableEnded, false);
  emit("reachable-incomplete");
  await advance();
  phase = "incomplete-eof";
  record.child.stdin.end();
  // No kill/target retirement contributes to this assertion. The teardown
  // watchdog is separate and cannot turn a timeout into a successful result.
  await deadline(record.finished, 10000);
  assert.equal(record.code, 2);
  assert.equal(record.signal, null);
  assert.equal(record.stderrBytes, 0);
  assert.equal((await deadline(owner.finished)).status, "cleanup-unconfirmed");
  expectedRetired.add(owner);
  emit("incomplete-exited");
  await advance();
}
async function failedSealPublication(config, executable) {
  phase = "seal-acquire";
  const owner = await deadline(
    runtime.acquireRuntimeOwner(config, profile, release),
  );
  owners.push(owner);
  await owner.activate(program, context, authority());
  await action(owner, { kind: "start" });
  await action(owner, { kind: "set", control_id: "switch", value: true });
  emit("seal-applied");
  await advance();
  phase = "seal-close";
  await assert.rejects(
    deadline(owner.close(), 10000),
    (error) => error.code === "runtime_cleanup_unconfirmed",
  );
  const owned = children.filter((record) => record.image === executable);
  assert.equal(owned.length, 1);
  const record = owned[0];
  // The actual owner must retire itself after failed post-I/O publication.
  // Teardown kills are forbidden from contributing to this assertion.
  await deadline(record.finished, 10000);
  assert.equal(record.code, 2);
  assert.equal(record.signal, null);
  assert.equal(record.stderrBytes, 0);
  assert.equal((await deadline(owner.finished)).status, "cleanup-unconfirmed");
  expectedRetired.add(owner);
  emit("seal-failed-exited");
  await advance();
}
async function interruptedCompletionDeletion(config, executable) {
  phase = "completion-acquire";
  const owner = await deadline(
    runtime.acquireRuntimeOwner(config, profile, release),
  );
  owners.push(owner);
  await owner.activate(program, context, authority());
  await action(owner, { kind: "start" });
  await action(owner, { kind: "set", control_id: "switch", value: true });
  emit("completion-applied");
  // The outer process maps the exact durable header read-only. No records are
  // changed and no helper hook manufactures the deletion failure or its proof.
  await advance();
  phase = "completion-interrupted-close";
  await assert.rejects(
    deadline(owner.close(), 10000),
    (error) => error.code === "runtime_cleanup_unconfirmed",
  );
  const originals = children.filter((record) => record.image === executable);
  assert.equal(originals.length, 1);
  await deadline(originals[0].finished, 10000);
  assert.equal(originals[0].code, 2);
  assert.equal(originals[0].signal, null);
  assert.equal(originals[0].stderrBytes, 0);
  assert.equal(runtime.isRuntimeOwnerRetired(owner), true);
  const oldResult = await deadline(owner.finished);
  assert.deepEqual(oldResult, { status: "cleanup-unconfirmed" });
  expectedRetired.add(owner);
  emit("completion-deletion-interrupted");
  // Unmap only after actual failure/exit. The new normal helper has no compiled
  // target adapter, and receives no Program, context, authority or installation.
  await advance();
  phase = "completion-normal-reserve";
  const recovery = require("../../../launcher/desktop/runtime-recovery.cjs");
  const normalImage = path.join(directory, "tweakloom-runtime-custodian.exe");
  const recoveryConfig = recovery.createRuntimeRecovery({
    executable: normalImage,
    sha256: digest(await fs.readFile(normalImage)),
  });
  const reservation = await deadline(
    recovery.acquireRuntimeRecovery(recoveryConfig, profile),
  );
  recoveries.push(reservation);
  assert.equal(reservation.kind, "completion");
  assert.equal(reservation.selection, null);
  reservation.check();
  emit("completion-normal-reserved");
  await advance();
  phase = "completion-normal-close";
  const result = await deadline(reservation.close());
  assert.deepEqual(result, { status: "closed", cleanup_kind: "released" });
  assert.deepEqual(await deadline(reservation.finished), result);
  assert.equal(recovery.isRuntimeRecoveryRetired(reservation), true);
  assert.equal(await owner.finished, oldResult);
  assert.deepEqual(oldResult, { status: "cleanup-unconfirmed" });
  emit("completion-normal-closed");
  await advance();
  phase = "completion-no-record";
  const scan = await deadline(
    recovery.acquireRuntimeRecovery(recoveryConfig, profile),
  );
  recoveries.push(scan);
  assert.equal(scan.kind, "no-record");
  assert.equal(scan.selection, null);
  assert.deepEqual(await deadline(scan.finished), { status: "no-record" });
  assert.equal(recovery.isRuntimeRecoveryRetired(scan), true);
  assert.equal(await owner.finished, oldResult);
  emit("completion-no-record");
  await advance();
  await ordinaryFree();
}
async function run() {
  const executable = path.join(
    directory,
    "tweakloom-durable-runtime-fixture.exe",
  );
  configWorkerHash = digest(
    await fs.readFile(path.join(directory, "tweakloom-trainer-host.exe")),
  );
  const config = runtime.createRuntimeOwner({
    executable,
    sha256: digest(await fs.readFile(executable)),
    workerSha256: configWorkerHash,
  });
  if (
    [
      "restart-recovery",
      "restart-target-retired",
      "retired-completion-deletion-interruption",
      "restart-normal-live-target",
    ].includes(scenario)
  )
    return restartRecovery(config, executable);
  if (
    [
      "recovery-handoff-loss",
      "recovery-restore-loss",
      "recovery-release-loss",
    ].includes(scenario)
  )
    return restartRecovery(config, executable, false, true);
  if (scenario === "installed-recovery")
    return restartRecovery(config, executable, true);
  if (
    ["installed-tampered-archive", "installed-missing-archive"].includes(
      scenario,
    )
  )
    return restartRecovery(config, executable, true);
  if (scenario === "restart-foreign-generation")
    return restartRecovery(config, executable);
  if (scenario === "incomplete-eof")
    return incompleteAfterControlEof(config, executable);
  if (scenario === "seal-publication-failure")
    return failedSealPublication(config, executable);
  if (scenario === "completion-deletion-interruption")
    return interruptedCompletionDeletion(config, executable);
  for (let cycle = 0; cycle < 2; cycle++) {
    phase = "acquire";
    const owner = await deadline(
      runtime.acquireRuntimeOwner(config, profile, release),
    );
    owners.push(owner);
    if (cycle === 0) {
      await assert.rejects(
        runtime.acquireRuntimeOwner(config, profile, release),
        (error) => error.code === "profile_busy",
      );
      emit("busy-confirmed");
      await advance();
    }
    phase = "activate";
    await owner.activate(program, context, authority());
    phase = "start";
    await action(owner, { kind: "start" });
    phase = "set";
    await action(owner, { kind: "set", control_id: "switch", value: true });
    emit(cycle === 0 ? "applied" : "second-applied");
    await advance();
    phase = "close";
    await deadline(owner.close());
    assert.equal((await deadline(owner.finished)).status, "closed");
    emit(cycle === 0 ? "closed" : "second-closed");
    await advance();
  }
  phase = "normal-acquire";
  const normalExecutable = path.join(
    directory,
    "tweakloom-runtime-custodian.exe",
  );
  const normalConfig = runtime.createRuntimeOwner({
    executable: normalExecutable,
    sha256: digest(await fs.readFile(normalExecutable)),
    workerSha256: digest(
      await fs.readFile(path.join(directory, "tweakloom-trainer-host.exe")),
    ),
  });
  const normalOwner = await deadline(
    runtime.acquireRuntimeOwner(normalConfig, profile, release),
  );
  owners.push(normalOwner);
  emit("normal-reserved");
  await advance();
  phase = "normal-activate";
  await assert.rejects(
    normalOwner.activate(program, context, authority()),
    (error) => error.code === "target_unavailable",
  );
  phase = "normal-close";
  await deadline(normalOwner.close());
  assert.equal((await deadline(normalOwner.finished)).status, "closed");
  emit("normal-rejected-closed");
  await advance();
  await ordinaryFree();
}
async function ordinaryFree(unresolved = false) {
  phase = "ordinary-acquire";
  const profileExecutable = path.join(
    directory,
    "tweakloom-profile-custodian.exe",
  );
  const cap = custody.createProfileCustody({
    executable: profileExecutable,
    sha256: digest(await fs.readFile(profileExecutable)),
  });
  const acquisition = custody.acquireProfileCustody(cap, profile, {
    purpose: "mutation",
  });
  if (unresolved) {
    await assert.rejects(
      acquisition,
      (error) => error.code === "profile_unresolved",
    );
    emit("ordinary-unresolved");
    return;
  }
  const lease = await acquisition;
  await lease.release();
  emit("ordinary-free");
}
async function cleanup() {
  let clean = true;
  for (const reservation of recoveries) {
    try {
      await deadline(reservation.abandon(), 10000);
    } catch {
      clean = false;
    }
  }
  for (const owner of owners) {
    if (expectedRetired.has(owner)) continue;
    try {
      await deadline(owner.close());
    } catch {
      clean = false;
    }
  }
  for (const record of children) {
    if (!record.closed) {
      try {
        record.child.stdin.end();
        await deadline(record.finished, 1500);
      } catch {
        clean = false;
        try {
          record.child.kill("SIGKILL");
        } catch {}
        await deadline(record.finished, 3000);
      }
    }
  }
  lines.close();
  childProcess.spawn = originalSpawn;
  return clean;
}
void (async () => {
  let okay = false;
  try {
    await run();
    okay = true;
  } catch (error) {
    const code = [
      "runtime_unavailable",
      "runtime_cleanup_unconfirmed",
      "runtime_cancelled",
      "runtime_busy",
      "profile_busy",
      "profile_unresolved",
      "profile_unavailable",
      "target_unavailable",
      "runtime_owner_unavailable",
      "invalid_authority",
      "invalid_program",
    ].includes(error?.code)
      ? error.code
      : "fixture-failure";
    emit("failed", { phase, code });
  } finally {
    const clean = await cleanup().catch(() => false);
    process.exitCode = okay && clean ? 0 : 1;
  }
})();
