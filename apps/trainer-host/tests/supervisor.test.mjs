// Real optimized owned workers only. No game discovery, process attachment or target I/O.
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import {
  lstat,
  mkdtemp,
  readFile,
  rmdir,
  unlink,
  writeFile,
} from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import test, { after, before } from "node:test";

import nativeSupervisor from "../../launcher/desktop/trainer-worker.cjs";
const { createTrainerWorker } = nativeSupervisor;

const root = fileURLToPath(new URL("../../../", import.meta.url));
const compiledExecutable =
  process.env.TWEAKLOOM_HOST_TEST_EXE ??
  path.join(
    root,
    ".workbench/trainer-host-target/release/tweakloom-trainer-host" +
      (process.platform === "win32" ? ".exe" : ""),
  );
const binary = await readFile(compiledExecutable);
const sha256 = createHash("sha256").update(binary).digest("hex");
let fixture;
let executable;
before(async () => {
  // Cargo deliberately hardlinks its public output to deps. Test the unchanged
  // optimized bytes as an independent candidate matching the production nlink1 gate.
  fixture = await mkdtemp(path.join(root, ".workbench/trainer-supervisor-"));
  executable = path.join(fixture, path.basename(compiledExecutable));
  await writeFile(executable, binary, { flag: "wx", mode: 0o700 });
  assert.equal((await lstat(executable, { bigint: true })).nlink, 1n);
  assert.equal(
    createHash("sha256")
      .update(await readFile(executable))
      .digest("hex"),
    sha256,
  );
});
after(async () => {
  // Fixed owned file and an empty owned directory only; no recursive cleanup.
  if (executable) await unlink(executable);
  if (fixture) await rmdir(fixture);
});
const grants = ["premium-tools", "advanced-tools"];
const values = {
  health: { kind: "number", default: 50, min: 0, max: 100, step: 1 },
  enabled: { kind: "toggle", default: false },
  greeting: { kind: "text", default: "", max_length: 256 },
  mode: {
    kind: "select",
    default: "walk",
    options: [
      { value: "walk", label: "Walk" },
      { value: "fly", label: "Fly" },
    ],
  },
  speed: { kind: "slider", default: 1, min: 0, max: 10, step: 0.5 },
};
const defaultValues = {
  health: 50,
  enabled: false,
  greeting: "",
  mode: "walk",
  speed: 1,
};
const source = `assert(_VERSION == 'Lua 5.4')
assert(io==nil and os==nil and package==nil and debug==nil and require==nil)
return {
 on_start=function(snapshot) return {} end,
 on_set=function(id,value,snapshot)
   assert(snapshot[id] ~= nil)
   return {{binding=id,value=value}}
 end,
 on_stop=function(snapshot) assert(next(snapshot)==nil); return {} end
}`;

function program(script = source) {
  return {
    abi: "tweakloom-lua54-v1",
    release_id: "1".repeat(32),
    source: script,
    source_sha256: createHash("sha256").update(script).digest("hex"),
    document: {
      schema_version: 1,
      controls: Object.entries(values).map(([id, value]) => ({
        id,
        label: id,
        description: "",
        required_benefits: id === "speed" ? [...grants] : [],
        bindings: [id],
        value: structuredClone(value),
      })),
      bindings: Object.entries(values).map(([id, value]) => ({
        id,
        value: structuredClone(value),
      })),
    },
  };
}
function snapshot(ids = ["enabled", "greeting", "health", "mode"]) {
  return ids.map((binding) => ({ binding, value: defaultValues[binding] }));
}
function worker() {
  return createTrainerWorker({ executable, sha256 });
}
function errorCode(code) {
  return (error) => {
    assert.equal(error.message, "Trainer runtime unavailable");
    assert.equal(error.code, code);
    assert.equal(Object.hasOwn(error, "cause"), false);
    return true;
  };
}
async function started(controller, script = source) {
  assert.equal(await controller.initialize(program(script)), undefined);
  assert.deepEqual(
    await controller.execute({ kind: "start" }, snapshot(), []),
    [],
  );
}

test("optimized worker supports actual typed Lua proposals, benefit grants and terminal empty stop", async () => {
  const controller = worker();
  try {
    assert.ok(Object.isFrozen(controller));
    assert.equal(await controller.initialize(program()), undefined);
    assert.deepEqual(await controller.requirements({ kind: "start" }, []), [
      "enabled",
      "greeting",
      "health",
      "mode",
    ]);
    assert.deepEqual(await controller.requirements({ kind: "start" }, grants), [
      "enabled",
      "greeting",
      "health",
      "mode",
      "speed",
    ]);
    assert.deepEqual(
      await controller.execute({ kind: "start" }, snapshot(), []),
      [],
    );
    for (const [control_id, value] of [
      ["health", 99],
      ["enabled", true],
      ["greeting", "Owned 🧪 fixture"],
      ["mode", "fly"],
      ["speed", 2.5],
    ]) {
      const action = { kind: "set", control_id, value };
      const currentGrants = control_id === "speed" ? grants : [];
      assert.deepEqual(await controller.requirements(action, currentGrants), [
        control_id,
      ]);
      assert.deepEqual(
        await controller.execute(action, snapshot([control_id]), currentGrants),
        [{ binding: control_id, value }],
      );
    }
    assert.deepEqual(await controller.requirements({ kind: "stop" }, []), []);
    assert.deepEqual(await controller.execute({ kind: "stop" }, [], []), []);
    await assert.rejects(
      controller.execute({ kind: "stop" }, [], []),
      errorCode("invalid_state"),
    );
    await assert.rejects(
      controller.requirements({ kind: "start" }, []),
      errorCode("worker_closed"),
    );
  } finally {
    assert.equal(await controller.close(), undefined);
  }
});

test("live benefit denial is generic and closes the conservative supervisor", async () => {
  const controller = worker();
  try {
    await started(controller);
    await assert.rejects(
      controller.execute(
        { kind: "set", control_id: "speed", value: 2 },
        snapshot(["speed"]),
        ["premium-tools"],
      ),
      errorCode("access_denied"),
    );
    await assert.rejects(
      controller.execute({ kind: "stop" }, [], []),
      errorCode("worker_closed"),
    );
  } finally {
    await controller.close();
  }
});

for (const [label, input, expected] of [
  [
    "mismatched source integrity",
    () => ({ ...program(), source_sha256: "0".repeat(64) }),
    "invalid_program",
  ],
  [
    "private source diagnostic",
    () => program("error('private-owned-fixture-source')"),
    "script_failed",
  ],
  [
    "source instruction budget",
    () => program("while true do end"),
    "budget_exceeded",
  ],
  [
    "source Lua allocation budget",
    () =>
      program(
        "local x=string.rep('x',32*1024*1024); return {on_set=function()return{}end}",
      ),
    "budget_exceeded",
  ],
])
  test(`optimized rejected init terminates: ${label}`, async () => {
    const controller = worker();
    try {
      await assert.rejects(controller.initialize(input()), errorCode(expected));
      await assert.rejects(
        controller.initialize(program()),
        errorCode("worker_closed"),
      );
      await assert.rejects(
        controller.requirements({ kind: "start" }, []),
        errorCode("worker_closed"),
      );
    } finally {
      await controller.close();
    }
  });

for (const [label, body, expected] of [
  ["instruction budget", "while true do end", "budget_exceeded"],
  [
    "Lua allocation budget",
    "local x=string.rep('x',32*1024*1024); return {}",
    "budget_exceeded",
  ],
  [
    "invalid effect type",
    "return {{binding='enabled',value=1}}",
    "script_failed",
  ],
  ["control type coercion", "return {}", "invalid_control"],
])
  test(`optimized callback failure terminates: ${label}`, async () => {
    const controller = worker();
    try {
      await started(controller, `return {on_set=function() ${body} end}`);
      const value = label === "control type coercion" ? "true" : true;
      await assert.rejects(
        controller.execute(
          { kind: "set", control_id: "enabled", value },
          snapshot(["enabled"]),
          [],
        ),
        errorCode(expected),
      );
      await assert.rejects(
        controller.execute({ kind: "stop" }, [], []),
        errorCode("worker_closed"),
      );
    } finally {
      await controller.close();
    }
  });

const blocking = `return {on_set=function()
 string.find(string.rep('a',10000),string.rep('a*',32)..'b'); return {}
end}`;

test(
  "native three-second outer deadline terminates an actual long C-library call and confirms close",
  { timeout: 10_000 },
  async () => {
    const controller = worker();
    try {
      await started(controller, blocking);
      const before = performance.now();
      await assert.rejects(
        controller.execute(
          { kind: "set", control_id: "enabled", value: true },
          snapshot(["enabled"]),
          [],
        ),
        errorCode("worker_timeout"),
      );
      const elapsed = performance.now() - before;
      assert.ok(elapsed >= 2_800, `deadline returned too early: ${elapsed}`);
      assert.ok(elapsed < 6_000, `cleanup was not bounded: ${elapsed}`);
      const terminal = await controller.finished;
      assert.deepEqual(terminal, { status: "closed" });
      assert.ok(Object.isFrozen(terminal));
      await assert.rejects(
        controller.requirements({ kind: "stop" }, []),
        errorCode("worker_closed"),
      );
      assert.equal(await controller.close(), undefined);
    } finally {
      await controller.close();
    }
  },
);

test(
  "abort of an actual pending C call rejects after owned worker exit and makes later commands closed",
  { timeout: 8_000 },
  async () => {
    const controller = worker();
    const abort = new AbortController();
    let timer;
    try {
      await started(controller, blocking);
      const pending = controller.execute(
        { kind: "set", control_id: "enabled", value: true },
        snapshot(["enabled"]),
        [],
        { signal: abort.signal },
      );
      timer = setTimeout(() => abort.abort(), 75);
      await assert.rejects(pending, errorCode("worker_cancelled"));
      await assert.rejects(
        controller.requirements({ kind: "stop" }, []),
        errorCode("worker_closed"),
      );
    } finally {
      clearTimeout(timer);
      await controller.close();
    }
  },
);

test("concurrent calls are busy without replacing or killing the actual pending worker", async () => {
  const controller = worker();
  try {
    const initializing = controller.initialize(program());
    await assert.rejects(
      controller.initialize(program()),
      errorCode("worker_busy"),
    );
    await assert.rejects(
      controller.requirements({ kind: "start" }, []),
      errorCode("worker_busy"),
    );
    await initializing;
    assert.deepEqual(await controller.requirements({ kind: "start" }, []), [
      "enabled",
      "greeting",
      "health",
      "mode",
    ]);
    await controller.execute({ kind: "start" }, snapshot(), []);
    const pending = controller.execute(
      { kind: "set", control_id: "health", value: 77 },
      snapshot(["health"]),
      [],
    );
    await assert.rejects(
      controller.execute({ kind: "stop" }, [], []),
      errorCode("worker_busy"),
    );
    assert.deepEqual(await pending, [{ binding: "health", value: 77 }]);
  } finally {
    await controller.close();
  }
});

test("caller mutations cannot change program, action, snapshot or grants after request admission", async () => {
  const controller = worker();
  try {
    const input = program();
    const initializing = controller.initialize(input);
    input.source = "error('mutated-after-admission')";
    input.document.controls.length = 0;
    await initializing;
    const action = { kind: "start" };
    const state = snapshot(["enabled", "greeting", "health", "mode", "speed"]);
    const authority = [...grants];
    const pending = controller.execute(action, state, authority);
    action.kind = "stop";
    state[0].binding = "unknown";
    state[0].value = "mutated";
    state.length = 0;
    authority.length = 0;
    assert.deepEqual(await pending, []);
    const setting = { kind: "set", control_id: "speed", value: 2.5 };
    const settingState = snapshot(["speed"]);
    const settingGrants = [...grants];
    const result = controller.execute(setting, settingState, settingGrants);
    setting.value = 999;
    settingState[0].value = "coercion";
    settingGrants.length = 0;
    assert.deepEqual(await result, [{ binding: "speed", value: 2.5 }]);
  } finally {
    await controller.close();
  }
});

test("pre-aborted admission and repeated close never leave a reusable or unowned process", async () => {
  const controller = worker();
  const abort = new AbortController();
  abort.abort();
  try {
    await assert.rejects(
      controller.initialize(program(), { signal: abort.signal }),
      errorCode("worker_cancelled"),
    );
    assert.equal(await controller.close(), undefined);
    assert.equal(await controller.close(), undefined);
    await assert.rejects(
      controller.initialize(program()),
      errorCode("worker_closed"),
    );
  } finally {
    await controller.close();
  }
});

test(
  "close during an actual C call resolves only with exit and rejects the pending command",
  { timeout: 8_000 },
  async () => {
    const controller = worker();
    let timer;
    try {
      await started(controller, blocking);
      const pending = controller.execute(
        { kind: "set", control_id: "enabled", value: true },
        snapshot(["enabled"]),
        [],
      );
      const rejected = assert.rejects(pending, errorCode("worker_closed"));
      let closing;
      timer = setTimeout(() => {
        closing = controller.close();
      }, 75);
      await rejected;
      assert.equal(await closing, undefined);
      assert.equal(await controller.close(), undefined);
    } finally {
      clearTimeout(timer);
      await controller.close();
    }
  },
);
