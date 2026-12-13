'use strict';

// Trusted main process only. Repeats a one-shot (button) control through the
// same controller.setValue path a manual Run uses, but only for the trainer
// session that is ready for the control's title and store. Preferences choose
// the interval; this module owns timing, pause-on-failure and runtime status.
const INTERVALS = Object.freeze([1, 2, 5, 10, 30]);
const MAX_FAILURES = 3;
const MAX_JOBS = 1000;
// Transient: the controller is serving another request; try again next tick.
const SKIPPED = new Set(['BUSY']);
// Session ended or is ending; the next trainer snapshot clears the schedule.
const ENDED = new Set(['NOT_READY', 'STOPPED', 'CLEANUP_REQUIRED', 'CLOSED']);
const ID = /^ref:[1-9][0-9]{0,19}:[A-Za-z0-9:_-]+$/;

function plain(value) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
  const prototype = Object.getPrototypeOf(value);
  return prototype === Object.prototype || prototype === null;
}

function ready(snapshot) {
  return plain(snapshot) && snapshot.ready === true && snapshot.phase === 'ready'
    && snapshot.cleanup?.required !== true && Number.isSafeInteger(snapshot.generation) && snapshot.generation > 0
    && typeof snapshot.titleId === 'string' && typeof snapshot.variantId === 'string'
    && Array.isArray(snapshot.controls);
}

function button(snapshot, id) {
  return snapshot.controls.find((control) => control?.id === id && control.type === 'button') ?? null;
}

function createControlRepeat({ controller, onChanged = () => {}, now = Date.now,
  setTimer = setTimeout, clearTimer = clearTimeout, maxFailures = MAX_FAILURES } = {}) {
  if (!controller || typeof controller.state !== 'function' || typeof controller.setValue !== 'function'
      || typeof onChanged !== 'function' || typeof now !== 'function' || typeof setTimer !== 'function'
      || typeof clearTimer !== 'function' || !Number.isSafeInteger(maxFailures) || maxFailures < 1)
    throw new TypeError('Invalid auto-repeat configuration');
  let session = null;
  let revision = 0;
  let disposed = false;
  const jobs = new Map();
  const inFlight = new Set(); // Survives a restarted job so requests never overlap.

  const same = (snapshot) => Boolean(session) && snapshot.generation === session.generation
    && snapshot.titleId === session.titleId && snapshot.variantId === session.variantId;

  function status() {
    return {
      schema: 1, revision, generation: session?.generation ?? 0,
      titleId: session?.titleId ?? null, variantId: session?.variantId ?? null,
      controls: [...jobs].map(([id, job]) => ({ id, seconds: job.seconds,
        state: job.paused ? 'paused' : 'running', failures: job.failures,
        lastRun: job.lastRun, lastOutcome: job.lastOutcome })),
    };
  }

  function emit() {
    revision++;
    try { Promise.resolve(onChanged(status())).catch(() => {}); } catch { /* Observer only. */ }
  }

  function schedule(id, job, delay) {
    if (disposed || jobs.get(id) !== job || job.paused) return;
    job.timer = setTimer(() => { job.timer = null; void tick(id, job); }, Math.max(0, delay));
  }

  function stopJob(id) {
    const job = jobs.get(id);
    if (!job) return;
    if (job.timer !== null) clearTimer(job.timer);
    job.timer = null;
    jobs.delete(id);
  }

  function clear() {
    for (const id of [...jobs.keys()]) stopJob(id);
  }

  async function tick(id, job) {
    if (disposed || jobs.get(id) !== job || job.paused) return;
    const started = now();
    let snapshot;
    try { snapshot = controller.state(); } catch { snapshot = null; }
    const control = ready(snapshot) && same(snapshot) ? button(snapshot, id) : null;
    if (!control) return schedule(id, job, job.seconds * 1000); // Wait for sync to retire it.
    // Never stack on a request already in flight, including a manual Run.
    if (inFlight.has(id) || control.status === 'pending') {
      job.lastOutcome = 'skipped';
      return schedule(id, job, job.seconds * 1000);
    }
    inFlight.add(id);
    let outcome;
    try {
      const result = await controller.setValue({ controlId: id, value: 1 });
      const after = Array.isArray(result?.controls) ? result.controls.find((row) => row?.id === id) : null;
      outcome = after?.status === 'rejected' ? 'rejected' : 'accepted';
    } catch (error) {
      const code = typeof error?.code === 'string' ? error.code : '';
      outcome = SKIPPED.has(code) ? 'skipped' : ENDED.has(code) ? 'ended' : 'rejected';
    } finally {
      inFlight.delete(id);
    }
    if (disposed || jobs.get(id) !== job) return;
    job.lastRun = started;
    job.lastOutcome = outcome;
    if (outcome === 'accepted') job.failures = 0;
    if (outcome === 'rejected' && ++job.failures >= maxFailures) job.paused = true;
    emit();
    schedule(id, job, job.seconds * 1000 - Math.max(0, now() - started));
  }

  // Reconcile with the latest trainer snapshot and saved preferences. A
  // restart request (an explicit auto-repeat choice) resumes a paused control.
  function sync(snapshot, preferences, { restart = null } = {}) {
    if (disposed) return status();
    const wanted = new Map();
    let changed = false;
    if (ready(snapshot)) {
      if (!same(snapshot)) {
        changed = jobs.size > 0 || session !== null;
        clear();
        session = { generation: snapshot.generation, titleId: snapshot.titleId, variantId: snapshot.variantId };
      }
      const table = plain(preferences?.autoRepeat) ? preferences.autoRepeat : {};
      for (const id of Object.keys(table).slice(0, MAX_JOBS)) {
        const seconds = table[id];
        if (ID.test(id) && INTERVALS.includes(seconds) && button(snapshot, id)) wanted.set(id, seconds);
      }
    } else if (session !== null || jobs.size) {
      changed = true;
      clear();
      session = null;
    }
    for (const [id, job] of [...jobs]) {
      if (wanted.get(id) !== job.seconds || (restart === id && job.paused)) { stopJob(id); changed = true; }
    }
    for (const [id, seconds] of wanted) {
      if (jobs.has(id)) continue;
      const job = { seconds, timer: null, paused: false, failures: 0, lastRun: null, lastOutcome: null };
      jobs.set(id, job);
      schedule(id, job, 0); // Apply immediately, then every interval.
      changed = true;
    }
    if (changed) emit();
    return status();
  }

  function dispose() {
    if (disposed) return;
    disposed = true;
    clear();
    session = null;
  }

  return Object.freeze({ sync, status, dispose });
}

module.exports = Object.freeze({ createControlRepeat, AUTO_REPEAT_INTERVALS: INTERVALS, AUTO_REPEAT_MAX_FAILURES: MAX_FAILURES });
