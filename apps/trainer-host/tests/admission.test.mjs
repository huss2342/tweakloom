// Actual signed admission regressions; shared helpers register only owned fixture hooks.
import assert from "node:assert/strict";
import fs from "node:fs/promises";
import path from "node:path";
import test from "node:test";
import nativeTrust from "../../launcher/desktop/download-trust.cjs";
import {
  document,
  grants,
  hash,
  nextTurn,
  observedChildren,
  rejected,
  setup,
  source,
  tree,
} from "./fixtures/admission-fixture.mjs";
const { verifyGrant } = nativeTrust;

test("actual signed installed archive admits fractional controls into an optimized Rust callback", async (t) => {
  const state = await setup(t);
  const before = await tree(state.directory);
  const opened = await state.open();
  assert.deepEqual(state.calls, ["catalog", "grant", "grant"]);
  assert.deepEqual(Object.keys(opened).sort(), [
    "close",
    "document",
    "release",
    "worker",
  ]);
  assert.ok(
    Object.isFrozen(opened) &&
      Object.isFrozen(opened.document) &&
      Object.isFrozen(opened.document.controls) &&
      Object.isFrozen(opened.document.controls[0].value),
  );
  assert.equal(opened.document.controls[0].value.step, 0.25);
  assert.deepEqual(opened.release, {
    releaseId: state.fixture.release.release_id,
    gameId: state.fixture.release.game_id,
    trainerId: "fixture-main",
    trainerVersion: "1.2.3",
    gameBuild: "fixture-build-42",
    permittedModes: ["single-player-offline"],
    sourceSha256: hash(Buffer.from(source)),
  });
  assert.ok(
    Object.isFrozen(opened.release) &&
      Object.isFrozen(opened.release.permittedModes),
  );
  assert.equal(Object.hasOwn(opened, "source"), false);
  assert.equal(Object.hasOwn(opened.document, "source"), false);
  assert.deepEqual(
    await opened.worker.requirements({ kind: "start" }, grants),
    ["speed"],
  );
  assert.deepEqual(
    await opened.worker.execute(
      { kind: "start" },
      [{ binding: "speed", value: 0.5 }],
      grants,
    ),
    [],
  );
  assert.deepEqual(
    await opened.worker.execute(
      { kind: "set", control_id: "speed", value: 1.25 },
      [{ binding: "speed", value: 0.5 }],
      grants,
    ),
    [{ binding: "speed", value: 1.25 }],
  );
  assert.deepEqual(await opened.worker.execute({ kind: "stop" }, [], []), []);
  assert.deepEqual(await tree(state.directory), before);
  await opened.close();
  assert.ok(observedChildren.at(-1).closed);
});

test("signed installed numeric controls preserve the exact f64 value through Rust and Lua echo", async (t) => {
  // Upstream serde_json regression vector: default parsing can round this to
  // 51.24817837550541 without its float_roundtrip feature. Initialization alone
  // cannot catch it when min/default/max and the incoming value all drift together.
  const vector = 51.248178375505404;
  const value = {
    kind: "number",
    default: vector,
    min: vector,
    max: vector,
    step: 1,
  };
  const controls = JSON.stringify({
    ...document,
    controls: [{ ...document.controls[0], value }],
    bindings: [{ ...document.bindings[0], value }],
  });
  const state = await setup(t, { controls });
  const opened = await state.open();
  assert.equal(opened.document.controls[0].value.default, vector);
  assert.equal(opened.document.bindings[0].value.default, vector);
  assert.deepEqual(
    await opened.worker.execute(
      { kind: "start" },
      [{ binding: "speed", value: vector }],
      grants,
    ),
    [],
  );
  const effects = await opened.worker.execute(
    { kind: "set", control_id: "speed", value: vector },
    [{ binding: "speed", value: vector }],
    grants,
  );
  assert.deepEqual(effects, [{ binding: "speed", value: vector }]);
  assert.equal(effects[0].value, vector);
  await opened.close();
  assert.ok(observedChildren.at(-1).closed);
});

for (const execution of ["legacy", "no-abi"])
  test(`signed ${execution} installation stays intact but execution is denied`, async (t) => {
    const state = await setup(t, { execution });
    const before = await tree(state.directory);
    const count = observedChildren.length;
    await assert.rejects(state.open(), rejected());
    assert.equal(observedChildren.length, count);
    assert.deepEqual(await tree(state.directory), before);
    assert.ok(await state.store.read(state.fixture.release));
  });

for (const [label, controls] of [
  [
    "duplicate top-level fields",
    '{"schema_version":1,"schema_version":1,"controls":[],"bindings":[]}',
  ],
  [
    "escaped duplicate nested field",
    JSON.stringify(document).replace(
      '"step":0.25',
      '"step":0.25,"\\u0073tep":0.25',
    ),
  ],
  [
    "nested Rust schema invalid",
    JSON.stringify({
      ...document,
      controls: [
        {
          ...document.controls[0],
          value: {
            kind: "slider",
            default: 0.5,
            min: 0.25,
            max: 3.75,
            step: 0,
          },
        },
      ],
    }),
  ],
])
  test(`signed controls denied without changing installed bytes: ${label}`, async (t) => {
    const state = await setup(t, { controls });
    const before = await tree(state.directory);
    const count = observedChildren.length;
    await assert.rejects(state.open(), rejected());
    assert.deepEqual(await tree(state.directory), before);
    for (const record of observedChildren.slice(count))
      assert.ok(record.closed);
    assert.equal(
      observedChildren.length - count,
      label === "nested Rust schema invalid" ? 1 : 0,
    );
  });

for (const phase of [1, 2])
  for (const kind of [
    "revoked",
    "changed-revision",
    "signature-tamper",
    "trusted-signer-change",
  ])
    test(`${phase === 1 ? "first" : "final"} grant ${kind} prevents admission`, async (t) => {
      const state = await setup(t);
      const before = await tree(state.directory);
      const count = observedChildren.length;
      let calls = 0;
      state.account.authorizeDownload = async () => {
        const grant = state.fixture.grant();
        if (++calls !== phase) return grant;
        if (kind === "revoked")
          throw Object.assign(new Error("private fake-provider payload"), {
            code: "access_denied",
          });
        if (kind === "changed-revision") return { ...grant, revision: 8 };
        if (kind === "trusted-signer-change") {
          const alternate = state.fixture.alternateGrant();
          assert.doesNotThrow(() =>
            verifyGrant(
              alternate,
              state.fixture.release,
              state.fixture.settings.keys,
            ),
          );
          return alternate;
        }
        return {
          ...grant,
          signature_base64: Buffer.alloc(64, 1).toString("base64"),
        };
      };
      await assert.rejects(state.open(), rejected());
      assert.equal(calls, phase);
      assert.deepEqual(await tree(state.directory), before);
      for (const record of observedChildren.slice(count))
        assert.ok(record.closed);
      assert.equal(observedChildren.length - count, phase === 1 ? 0 : 1);
    });

test("missing installation denies without downloading or creating an installation", async (t) => {
  const state = await setup(t, { install: false });
  const count = observedChildren.length;
  await assert.rejects(state.open(), rejected());
  assert.equal(observedChildren.length, count);
  assert.equal(await state.store.read(state.fixture.release), null);
  assert.deepEqual(await tree(state.directory), {});
});

test("current release UUID must match explicit installed selection rather than switch to the new catalog head", async (t) => {
  const state = await setup(t);
  const before = await tree(state.directory);
  const count = observedChildren.length;
  state.catalog.getCatalog = async () => ({
    status: "ready",
    items: [
      {
        ...state.fixture.release,
        release_id: "22222222-2222-4222-8222-222222222222",
      },
    ],
  });
  await assert.rejects(state.open(), rejected());
  assert.equal(observedChildren.length, count);
  assert.deepEqual(await tree(state.directory), before);
  assert.deepEqual(state.calls, []);
});

test("changed installed payload cannot be admitted despite an intact signed archive", async (t) => {
  const state = await setup(t);
  const filename = path.join(await state.payload(), "src/main.lua");
  await fs.writeFile(filename, "-- owned tamper; never evaluated");
  const before = await tree(state.directory);
  const count = observedChildren.length;
  await assert.rejects(state.open(), rejected());
  assert.equal(observedChildren.length, count);
  assert.deepEqual(await tree(state.directory), before);
});

test("real Lua source budget failure closes the optimized worker and preserves installation", async (t) => {
  const state = await setup(t, { script: "while true do end" });
  const before = await tree(state.directory);
  const count = observedChildren.length;
  await assert.rejects(state.open(), rejected());
  assert.equal(observedChildren.length, count + 1);
  assert.ok(observedChildren.at(-1).closed);
  assert.deepEqual(await tree(state.directory), before);
});

for (const phase of [1, 2])
  test(
    `abort while ${phase === 1 ? "first" : "final"} grant is stalled forbids late spawn or returned session`,
    { timeout: 6000 },
    async (t) => {
      const state = await setup(t);
      const count = observedChildren.length;
      let calls = 0;
      let resume;
      let reached;
      const atGrant = new Promise((resolve) => {
        reached = resolve;
      });
      state.account.authorizeDownload = async () => {
        if (++calls !== phase) return state.fixture.grant();
        reached();
        return new Promise((resolve) => {
          resume = resolve;
        });
      };
      const abort = new AbortController();
      const pending = state.open({ signal: abort.signal });
      const denied = assert.rejects(pending, rejected("admission_cancelled"));
      await atGrant;
      abort.abort();
      await denied;
      assert.equal(observedChildren.length - count, phase === 1 ? 0 : 1);
      for (const record of observedChildren.slice(count))
        assert.ok(record.closed);
      resume(state.fixture.grant());
      await nextTurn();
      await nextTurn();
      assert.equal(state.returned.length, 0);
      assert.equal(observedChildren.length - count, phase === 1 ? 0 : 1);
      assert.ok(await state.store.read(state.fixture.release));
    },
  );

test("one admission is busy while pending and cancellation leaves it reusable only as a new admission", async (t) => {
  const state = await setup(t);
  let resume;
  let reached;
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
  await assert.rejects(state.open(), rejected("admission_busy"));
  state.admission.cancel();
  await denied;
  resume(state.fixture.grant());
  await nextTurn();
  state.account.authorizeDownload = async () => state.fixture.grant();
  const opened = await state.open();
  await opened.close();
});

test("returned worker ownership survives later admission cancellation or caller abort", async (t) => {
  const state = await setup(t);
  const abort = new AbortController();
  const opened = await state.open({ signal: abort.signal });
  abort.abort();
  state.admission.cancel();
  await nextTurn();
  assert.deepEqual(
    await opened.worker.requirements({ kind: "start" }, grants),
    ["speed"],
  );
  assert.deepEqual(
    await opened.worker.execute(
      { kind: "start" },
      [{ binding: "speed", value: 0.5 }],
      grants,
    ),
    [],
  );
  await opened.close();
  await opened.worker.finished;
  assert.ok(observedChildren.at(-1).closed);
});
