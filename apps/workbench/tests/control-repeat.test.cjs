'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { createControlRepeat, AUTO_REPEAT_INTERVALS } = require('../desktop/control-repeat.cjs');

const HP = 'ref:82852:add-1k-hp';
const GOD = 'ref:82852:god-mode';
const flush = () => new Promise((resolve) => setImmediate(resolve));

function fakeClock() {
  let time = 1_000_000;
  let sequence = 0;
  const timers = new Map();
  return {
    now: () => time,
    setTimer: (fn, delay) => { const id = ++sequence; timers.set(id, { at: time + delay, fn }); return id; },
    clearTimer: (id) => { timers.delete(id); },
    size: () => timers.size,
    async advance(ms) {
      const end = time + ms;
      for (;;) {
        await flush();
        const due = [...timers].filter(([, timer]) => timer.at <= end)
          .sort((a, b) => a[1].at - b[1].at || a[0] - b[0])[0];
        if (!due) break;
        timers.delete(due[0]);
        time = Math.max(time, due[1].at);
        due[1].fn();
      }
      time = end;
      await flush();
    },
  };
}

function fakeController() {
  const calls = [];
  let mode = 'accept';
  let held = [];
  const snapshot = { schema: 1, revision: 1, generation: 4, phase: 'ready', ready: true,
    titleId: 'fictional-roguelike', variantId: '82852', cleanup: { required: false },
    controls: [
      { id: HP, type: 'button', status: 'unknown', value: null },
      { id: GOD, type: 'toggle', status: 'unknown', value: null },
    ] };
  const controller = {
    state: () => structuredClone(snapshot),
    async setValue(request) {
      calls.push(structuredClone(request));
      const current = mode;
      if (current === 'hold') await new Promise((resolve) => held.push(resolve));
      if (current instanceof Error) throw current;
      const result = structuredClone(snapshot);
      result.controls.find((row) => row.id === request.controlId).status = current === 'reject' ? 'rejected' : 'accepted';
      return result;
    },
  };
  return { controller, calls, snapshot, setMode: (value) => { mode = value; },
    release: () => { const pending = held; held = []; pending.forEach((resolve) => resolve()); } };
}

const coded = (code) => Object.assign(new Error(`[TweakloomNative:${code}]`), { code });
const prefs = (autoRepeat) => ({ schema: 1, revision: 3, autoRepeat });

function setup(options = {}) {
  const clock = fakeClock();
  const native = fakeController();
  const published = [];
  const repeat = createControlRepeat({ controller: native.controller, now: clock.now, setTimer: clock.setTimer,
    clearTimer: clock.clearTimer, onChanged: (status) => published.push(status), ...options });
  return { clock, native, repeat, published };
}

test('ready trainer runs a saved one-shot control at once and then on its interval through setValue', async () => {
  const f = setup();
  assert.deepEqual(AUTO_REPEAT_INTERVALS, [1, 2, 5, 10, 30]);
  const status = f.repeat.sync(f.native.controller.state(), prefs({ [HP]: 2 }));
  assert.deepEqual(status.controls.map(({ id, seconds, state }) => [id, seconds, state]), [[HP, 2, 'running']]);
  await f.clock.advance(0);
  assert.deepEqual(f.native.calls, [{ controlId: HP, value: 1 }]);
  await f.clock.advance(1999);
  assert.equal(f.native.calls.length, 1);
  await f.clock.advance(1);
  assert.equal(f.native.calls.length, 2);
  await f.clock.advance(6000);
  assert.equal(f.native.calls.length, 5);
  const last = f.repeat.status().controls[0];
  assert.equal(last.lastOutcome, 'accepted');
  assert.equal(last.failures, 0);
  assert.equal(last.lastRun, f.clock.now(), 'last run is the start time of the most recent request');
  assert.ok(f.published.length >= 5, 'each run publishes status for the library and overlay');
});

test('only a ready session with a matching button control is repeated', async () => {
  const f = setup();
  const base = f.native.controller.state();
  for (const [snapshot, saved] of [
    [{ ...base, ready: false }, { [HP]: 1 }],
    [{ ...base, phase: 'starting' }, { [HP]: 1 }],
    [{ ...base, cleanup: { required: true } }, { [HP]: 1 }],
    [{ ...base, generation: 0 }, { [HP]: 1 }],
    [base, { [GOD]: 1 }], // toggles keep their own On/Off state
    [base, { 'ref:82852:not-in-session': 1 }],
    [base, { [HP]: 3 }], // not an offered interval
    [base, { [HP]: '1' }],
    [base, { __proto__: null, constructor: 1 }],
    [base, null],
    [null, { [HP]: 1 }],
  ]) {
    assert.deepEqual(f.repeat.sync(snapshot, saved && prefs(saved)).controls, []);
  }
  await f.clock.advance(10_000);
  assert.deepEqual(f.native.calls, []);
  assert.equal(f.clock.size(), 0);
});

test('a slow request is never overlapped and native pending skips a tick', async () => {
  const f = setup();
  f.native.setMode('hold');
  f.repeat.sync(f.native.controller.state(), prefs({ [HP]: 1 }));
  await f.clock.advance(5000);
  assert.equal(f.native.calls.length, 1, 'no new request while one is in flight');
  // Restarting the same control while its request is in flight still waits for it.
  f.repeat.sync(f.native.controller.state(), prefs({ [HP]: 2 }));
  await f.clock.advance(5000);
  assert.equal(f.native.calls.length, 1);
  f.native.setMode('accept');
  f.native.release();
  await f.clock.advance(2000);
  assert.equal(f.native.calls.length, 2);
  f.native.snapshot.controls[0].status = 'pending'; // e.g. a manual Run still waiting for the engine
  await f.clock.advance(6000);
  assert.equal(f.native.calls.length, 2);
  assert.equal(f.repeat.status().controls[0].lastOutcome, 'skipped');
  f.native.snapshot.controls[0].status = 'accepted';
  await f.clock.advance(2000);
  assert.equal(f.native.calls.length, 3);
});

test('stop, failure, cleanup, store change and new sessions retire the schedule', async () => {
  for (const change of [
    (s) => ({ ...s, phase: 'stopping', ready: false }),
    (s) => ({ ...s, phase: 'closed', ready: false, controls: [] }),
    (s) => ({ ...s, phase: 'failed', ready: false }),
    (s) => ({ ...s, phase: 'cleanup-required', ready: false, cleanup: { required: true } }),
    // Control IDs embed the store variant, so another store never offers this ID.
    (s) => ({ ...s, generation: s.generation + 1, variantId: '30946',
      controls: [{ id: 'ref:30946:add-1k-hp', type: 'button', status: 'unknown', value: null }] }),
    (s) => ({ ...s, generation: s.generation + 1, titleId: 'another-fixture', variantId: '1',
      controls: [{ id: 'ref:1:add-1k-hp', type: 'button', status: 'unknown', value: null }] }),
    (s) => ({ ...s, controls: s.controls.map((row) => ({ ...row, type: 'toggle' })) }),
    (s) => ({ ...s, generation: s.generation + 1, controls: [] }),
  ]) {
    const f = setup();
    f.repeat.sync(f.native.controller.state(), prefs({ [HP]: 1 }));
    await f.clock.advance(0);
    assert.equal(f.native.calls.length, 1);
    const next = change(f.native.controller.state());
    Object.assign(f.native.snapshot, next);
    assert.deepEqual(f.repeat.sync(next, prefs({ [HP]: 1 })).controls, []);
    assert.equal(f.clock.size(), 0, 'no timer survives the session it was started for');
    await f.clock.advance(10_000);
    assert.equal(f.native.calls.length, 1);
  }
});

test('a new session with the same saved choice starts fresh and turning it off stops it', async () => {
  const f = setup();
  f.repeat.sync(f.native.controller.state(), prefs({ [HP]: 1 }));
  await f.clock.advance(0);
  f.native.snapshot.generation = 5;
  const status = f.repeat.sync(f.native.controller.state(), prefs({ [HP]: 1 }));
  assert.equal(status.generation, 5);
  await f.clock.advance(0);
  assert.equal(f.native.calls.length, 2);
  f.repeat.sync(f.native.controller.state(), prefs({}));
  assert.equal(f.clock.size(), 0);
  await f.clock.advance(5000);
  assert.equal(f.native.calls.length, 2);
});

test('consecutive rejections pause repeating; busy and session-end results do not count', async () => {
  const f = setup();
  f.repeat.sync(f.native.controller.state(), prefs({ [HP]: 1 }));
  f.native.setMode('reject');
  await f.clock.advance(1000); // runs at 0 and 1000
  assert.equal(f.repeat.status().controls[0].failures, 2);
  f.native.setMode(coded('BUSY'));
  await f.clock.advance(1000);
  f.native.setMode(coded('NOT_READY'));
  await f.clock.advance(1000);
  assert.equal(f.repeat.status().controls[0].failures, 2);
  assert.equal(f.repeat.status().controls[0].lastOutcome, 'ended');
  f.native.setMode('accept');
  await f.clock.advance(1000);
  assert.equal(f.repeat.status().controls[0].failures, 0, 'an accepted run resets the count');
  f.native.setMode(coded('VALUE_REJECTED'));
  await f.clock.advance(1000);
  f.native.setMode(new Error('unexpected'));
  await f.clock.advance(1000);
  f.native.setMode('reject');
  await f.clock.advance(1000);
  const paused = f.repeat.status().controls[0];
  assert.deepEqual([paused.state, paused.failures, paused.lastOutcome], ['paused', 3, 'rejected']);
  const calls = f.native.calls.length;
  assert.equal(f.clock.size(), 0);
  await f.clock.advance(30_000);
  assert.equal(f.native.calls.length, calls, 'paused control is not retried');
  // Unrelated preference saves do not resume it; an explicit choice does.
  f.repeat.sync(f.native.controller.state(), prefs({ [HP]: 1 }));
  assert.equal(f.repeat.status().controls[0].state, 'paused');
  f.native.setMode('accept');
  f.repeat.sync(f.native.controller.state(), prefs({ [HP]: 1 }), { restart: HP });
  assert.equal(f.repeat.status().controls[0].state, 'running');
  await f.clock.advance(0);
  assert.equal(f.native.calls.length, calls + 1);
});

test('dispose stops every timer and observer failures never stop scheduling', async () => {
  const f = setup({ onChanged: () => { throw new Error('observer failure'); } });
  f.repeat.sync(f.native.controller.state(), prefs({ [HP]: 1 }));
  await f.clock.advance(2000);
  assert.equal(f.native.calls.length, 3);
  f.repeat.dispose();
  assert.equal(f.clock.size(), 0);
  assert.deepEqual(f.repeat.sync(f.native.controller.state(), prefs({ [HP]: 1 })).controls, []);
  await f.clock.advance(10_000);
  assert.equal(f.native.calls.length, 3);
  assert.throws(() => createControlRepeat({ controller: {} }), /Invalid auto-repeat configuration/);
});
