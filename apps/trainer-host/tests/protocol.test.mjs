// Actual owned Rust worker processes, never a game or launcher profile.
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { readFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import test from "node:test";

const root = fileURLToPath(new URL("../../../", import.meta.url));
const executable =
  process.env.TWEAKLOOM_HOST_TEST_EXE ??
  path.join(
    root,
    ".workbench/trainer-host-target/debug/tweakloom-trainer-host" +
      (process.platform === "win32" ? ".exe" : ""),
  );
const source = `assert(_VERSION == 'Lua 5.4')
return {
 on_start=function(snapshot) return {} end,
 on_set=function(id,value,snapshot) return {{binding='health',value=value}} end,
 on_stop=function(snapshot) return {} end
}`;
function program(script = source) {
  const value = { kind: "number", default: 50, min: 0, max: 100, step: 1 };
  return {
    abi: "tweakloom-lua54-v1",
    release_id: "1".repeat(32),
    source: script,
    source_sha256: createHash("sha256").update(script).digest("hex"),
    document: {
      schema_version: 1,
      controls: [
        {
          id: "health",
          label: "Health",
          description: "",
          required_benefits: [],
          bindings: ["health"],
          value,
        },
      ],
      bindings: [{ id: "health", value }],
    },
  };
}
function init(script) {
  return { op: "init", request_id: 1, program: program(script) };
}
function execute(
  request_id,
  action,
  snapshot = [{ binding: "health", value: 50 }],
  grants = [],
) {
  return { op: "execute", request_id, action, snapshot, grants };
}
function environment() {
  const result = {};
  for (const name of ["SystemRoot", "WINDIR", "TEMP", "TMP", "TMPDIR"])
    if (typeof process.env[name] === "string") result[name] = process.env[name];
  return result;
}
function run(
  input,
  {
    timeout = 3000,
    maximum = 2 * 1024 * 1024,
    readyGate = false,
    terminate = (child) => child.kill("SIGKILL"),
  } = {},
) {
  return new Promise((resolve, reject) => {
    const child = spawn(executable, [], {
      env: environment(),
      windowsHide: true,
      stdio: ["pipe", "pipe", "pipe"],
    });
    let out = "",
      err = "",
      timedOut = false,
      settled = false,
      gated = false;
    let stopping = false,
      cleanupTimer,
      attempts = 0,
      failure;
    const clear = () => {
      clearTimeout(timer);
      clearTimeout(cleanupTimer);
    };
    const attemptStop = () => {
      if (settled) return;
      attempts++;
      try {
        terminate(child);
      } catch {
        /* Exit confirmation, not kill's return value, is authoritative. */
      }
      cleanupTimer = setTimeout(() => {
        if (settled) return;
        if (attempts < 3) return attemptStop();
        settled = true;
        clear();
        // This is an explicit failed cleanup, never a successful watchdog result.
        child.stdin.destroy();
        child.stdout.destroy();
        child.stderr.destroy();
        child.unref();
        reject(
          new Error(
            `Unable to confirm termination of owned worker PID ${child.pid}`,
          ),
        );
      }, 250);
    };
    const stop = () => {
      if (!stopping) {
        stopping = true;
        clearTimeout(timer);
        attemptStop();
      }
    };
    const expire = () => {
      timedOut = true;
      stop();
    };
    let timer = setTimeout(expire, readyGate ? 5000 : timeout);
    const fail = (error) => {
      if (settled) return;
      failure ??= error;
      if (!child.pid) {
        settled = true;
        clear();
        reject(error);
      } else stop();
    };
    child.on("error", fail);
    child.stdin.on("error", (error) => {
      if (!["EPIPE", "EOF", "ECONNRESET"].includes(error.code)) fail(error);
    });
    child.stdout.on("data", (bytes) => {
      if (settled || stopping) return;
      out += bytes.toString("utf8");
      if (Buffer.byteLength(out) > maximum)
        return fail(new Error("Output limit"));
      if (readyGate && !gated && out.includes("\n")) {
        gated = true;
        try {
          assert.deepEqual(JSON.parse(out.split("\n")[0]), {
            request_id: 1,
            status: "ready",
          });
        } catch {
          return fail(new Error("Worker was not ready"));
        }
        clearTimeout(timer);
        timer = setTimeout(expire, timeout);
        child.stdin.end(
          input
            .slice(1)
            .map((value) => JSON.stringify(value) + "\n")
            .join(""),
        );
      }
    });
    child.stderr.on("data", (bytes) => {
      if (settled || stopping) return;
      err += bytes.toString("utf8");
      if (Buffer.byteLength(err) > 65536) fail(new Error("Diagnostic limit"));
    });
    child.on("close", (code, signal) => {
      if (!settled) {
        settled = true;
        clear();
        if (failure) reject(failure);
        else resolve({ code, signal, out, err, timedOut, attempts });
      }
    });
    if (readyGate) child.stdin.write(JSON.stringify(input[0]) + "\n");
    else
      child.stdin.end(
        typeof input === "string" || Buffer.isBuffer(input)
          ? input
          : input.map((value) => JSON.stringify(value) + "\n").join(""),
      );
  });
}
function replies(result) {
  return result.out
    .trim()
    .split("\n")
    .filter(Boolean)
    .map((line) => JSON.parse(line));
}

test("actual Lua proposes typed changes and terminal stop has no mutation authority", async () => {
  const result = await run([
    init(),
    execute(2, { kind: "start" }),
    execute(3, { kind: "set", control_id: "health", value: 99 }),
    execute(4, { kind: "stop" }, []),
    execute(5, { kind: "set", control_id: "health", value: 10 }),
  ]);
  assert.equal(result.code, 0);
  assert.equal(result.err, "");
  assert.equal(result.timedOut, false);
  assert.deepEqual(replies(result), [
    { request_id: 1, status: "ready" },
    { request_id: 2, status: "ok", effects: [] },
    {
      request_id: 3,
      status: "ok",
      effects: [{ binding: "health", value: 99 }],
    },
    { request_id: 4, status: "ok", effects: [] },
    { request_id: 5, status: "error", code: "invalid_state" },
  ]);
});

test("original Rain World candidate emits only its two typed proposals and stays stopped", async () => {
  const folder = path.join(root, "apps/rain-world-adapter/trainer");
  const script = await readFile(path.join(folder, "src/main.lua"), "utf8");
  const document = JSON.parse(
    await readFile(path.join(folder, "controls.json"), "utf8"),
  );
  const candidate = {
    abi: "tweakloom-lua54-v1",
    release_id: "1".repeat(32),
    source: script,
    source_sha256: createHash("sha256").update(script).digest("hex"),
    document,
  };
  const snapshot = document.bindings.map(({ id }) => ({
    binding: id,
    value: false,
  }));
  const requests = [
    { op: "init", request_id: 1, program: candidate },
    execute(2, { kind: "start" }, snapshot),
    // A control receives only its declared capability's snapshot.
    execute(
      3,
      { kind: "set", control_id: "unlimited-lung", value: true },
      snapshot,
    ),
  ];
  const expected = [
    { request_id: 1, status: "ready" },
    { request_id: 2, status: "ok", effects: [] },
    { request_id: 3, status: "error", code: "invalid_state" },
  ];
  for (const control of ["unlimited-lung", "unlimited-jump"]) {
    for (const value of [true, false]) {
      const request_id = requests.length + 1;
      requests.push(
        execute(
          request_id,
          { kind: "set", control_id: control, value },
          snapshot.filter(({ binding }) => binding === control),
        ),
      );
      expected.push({
        request_id,
        status: "ok",
        effects: [{ binding: control, value }],
      });
    }
  }
  requests.push(execute(8, { kind: "stop" }, []));
  expected.push({ request_id: 8, status: "ok", effects: [] });
  requests.push(
    execute(
      9,
      { kind: "set", control_id: "unlimited-lung", value: true },
      snapshot.filter(({ binding }) => binding === "unlimited-lung"),
    ),
  );
  expected.push({ request_id: 9, status: "error", code: "invalid_state" });
  const result = await run(requests);
  assert.equal(result.code, 0);
  assert.equal(result.err, "");
  assert.equal(result.timedOut, false);
  assert.deepEqual(replies(result), expected);
});

test("grant denial emits no effects and does not poison a later authorized action", async () => {
  const first = init();
  first.program.document.controls[0].required_benefits = ["fixture-premium"];
  const result = await run([
    first,
    execute(2, { kind: "start" }, [], []),
    execute(3, { kind: "set", control_id: "health", value: 99 }),
    execute(4, { kind: "set", control_id: "health", value: 99 }, undefined, [
      "fixture-premium",
    ]),
  ]);
  assert.equal(result.code, 0);
  assert.equal(result.err, "");
  assert.deepEqual(replies(result).slice(2), [
    { request_id: 3, status: "error", code: "access_denied" },
    {
      request_id: 4,
      status: "ok",
      effects: [{ binding: "health", value: 99 }],
    },
  ]);
});

test("requirements do not start the VM lifecycle", async () => {
  const result = await run([
    init(),
    {
      op: "requirements",
      request_id: 2,
      action: { kind: "start" },
      grants: [],
    },
    execute(3, { kind: "start" }),
    execute(4, { kind: "stop" }, []),
  ]);
  assert.equal(result.code, 0);
  assert.deepEqual(replies(result)[1], {
    request_id: 2,
    status: "ok",
    bindings: ["health"],
  });
});

for (const [label, tail] of [
  [
    "duplicate top-level key",
    '{"op":"requirements","request_id":2,"request_id":3,"action":{"kind":"start"},"grants":[]}\n',
  ],
  [
    "unknown field",
    '{"op":"requirements","request_id":2,"action":{"kind":"start"},"grants":[],"command":"POISON"}\n',
  ],
  ["unknown operation", '{"op":"shell","request_id":2,"command":"POISON"}\n'],
  [
    "unknown action field",
    '{"op":"requirements","request_id":2,"action":{"kind":"start","command":"POISON"},"grants":[]}\n',
  ],
  [
    "duplicate action kind",
    '{"op":"requirements","request_id":2,"action":{"kind":"start","kind":"stop"},"grants":[]}\n',
  ],
  ["invalid JSON", '{"op":NaN}\n'],
  ["missing newline", '{"op":"requirements"}'],
  ["invalid UTF8", Buffer.from([0xff, 0x0a])],
  ["oversize frame", "x".repeat(262145) + "\n"],
])
  test(`${label} terminates with a private generic error`, async () => {
    const result = await run(
      Buffer.concat([
        Buffer.from(JSON.stringify(init()) + "\n"),
        Buffer.from(tail),
      ]),
    );
    assert.equal(result.code, 2);
    assert.equal(result.err, "");
    assert.equal(result.timedOut, false);
    assert.deepEqual(replies(result).at(-1), {
      request_id: null,
      status: "error",
      code: "invalid_frame",
    });
    assert.ok(!result.out.includes("POISON"));
  });

test("sequence misuse and duplicate initialization terminate without evaluating more code", async () => {
  for (const tail of [
    init(),
    {
      op: "requirements",
      request_id: 1,
      action: { kind: "start" },
      grants: [],
    },
  ]) {
    const result = await run([init(), tail]);
    assert.equal(result.code, 2);
    assert.deepEqual(replies(result).at(-1), {
      request_id: 1,
      status: "error",
      code: "invalid_request",
    });
  }
  const result = await run([execute(1, { kind: "start" })]);
  assert.equal(result.code, 2);
  assert.equal(replies(result)[0].code, "invalid_request");
});

test("safe request IDs and command count are bounded", async () => {
  for (const id of [0, 9007199254740992]) {
    const result = await run([{ ...init(), request_id: id }]);
    assert.equal(result.code, 2);
    assert.deepEqual(replies(result)[0], {
      request_id: null,
      status: "error",
      code: "invalid_request",
    });
  }
  const commands = [init()];
  for (let id = 2; id <= 10001; id++)
    commands.push({
      op: "requirements",
      request_id: id,
      action: { kind: "start" },
      grants: [],
    });
  const result = await run(commands, { timeout: 10000 });
  assert.equal(result.code, 2);
  assert.equal(replies(result).length, 10001);
  assert.deepEqual(replies(result).at(-1), {
    request_id: 10001,
    status: "error",
    code: "invalid_request",
  });
});

test("instruction exhaustion is generic and poisons later use", async () => {
  const result = await run([
    init(`return {on_set=function() while true do end end}`),
    execute(2, { kind: "start" }),
    execute(3, { kind: "set", control_id: "health", value: 99 }),
    execute(4, { kind: "stop" }, []),
  ]);
  assert.equal(result.code, 0);
  assert.equal(result.err, "");
  assert.equal(result.timedOut, false);
  assert.deepEqual(replies(result).slice(2), [
    { request_id: 3, status: "error", code: "budget_exceeded" },
    { request_id: 4, status: "error", code: "invalid_state" },
  ]);
});

test("optimized worker rejects source memory exhaustion without diagnostics", async () => {
  const result = await run([
    init(
      "local huge=string.rep('x',32*1024*1024); return {on_set=function() return {} end}",
    ),
  ]);
  assert.equal(result.code, 2);
  assert.equal(result.err, "");
  assert.equal(result.timedOut, false);
  assert.deepEqual(replies(result), [
    { request_id: 1, status: "error", code: "budget_exceeded" },
  ]);
});

test("optimized worker callback memory exhaustion is fatal without partial effects", async () => {
  const result = await run([
    init(
      "return {on_set=function() local huge=string.rep('x',32*1024*1024); return {} end}",
    ),
    execute(2, { kind: "start" }),
    execute(3, { kind: "set", control_id: "health", value: 99 }),
    execute(4, { kind: "stop" }, []),
  ]);
  assert.equal(result.code, 0);
  assert.equal(result.err, "");
  assert.equal(result.timedOut, false);
  assert.deepEqual(replies(result).slice(2), [
    { request_id: 3, status: "error", code: "budget_exceeded" },
    { request_id: 4, status: "error", code: "invalid_state" },
  ]);
});

test("actual owned-worker watchdog kills a blocking C-library pattern call", async () => {
  const result = await run(
    [
      init(`return {on_set=function() return {} end,
    on_start=function() string.find(string.rep('a',10000), string.rep('a*',32)..'b'); return {} end}`),
      execute(2, { kind: "start" }),
    ],
    { timeout: 500, readyGate: true },
  );
  assert.equal(result.timedOut, true);
  assert.equal(result.err, "");
  assert.deepEqual(replies(result), [{ request_id: 1, status: "ready" }]);
  assert.ok(result.code !== 0 || result.signal !== null);
});

for (const fault of ["false", "throw"])
  test(`watchdog confirms exit after an initial ${fault} kill result`, async () => {
    let attempts = 0;
    const result = await run(
      [
        init(`return {on_set=function() return {} end,
    on_start=function() string.find(string.rep('a',10000), string.rep('a*',32)..'b'); return {} end}`),
        execute(2, { kind: "start" }),
      ],
      {
        timeout: 100,
        readyGate: true,
        terminate(child) {
          attempts++;
          if (attempts === 1) {
            if (fault === "throw") throw new Error("Injected kill failure");
            return false;
          }
          return child.kill("SIGKILL");
        },
      },
    );
    assert.equal(result.timedOut, true);
    assert.equal(result.attempts, 2);
    assert.ok(result.code !== 0 || result.signal !== null);
  });

test("source failure never prints source fragments or library diagnostics", async () => {
  const result = await run([init(`error('POISON_PRIVATE_SOURCE')`)]);
  assert.equal(result.code, 2);
  assert.equal(result.err, "");
  assert.deepEqual(replies(result), [
    { request_id: 1, status: "error", code: "script_failed" },
  ]);
  assert.ok(!result.out.includes("POISON"));
});
