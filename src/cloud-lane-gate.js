'use strict';

// Cloud-lane drain wait and keep-or-idle policy. Pure logic plus injected I/O: no direct /proc reads, no model calls.

const LANE_KEEP_MIN_AVAIL_MB = 6144;
const LANE_KEEP_MAX_MEM_FULL10 = 10;

// ASSUMPTION: 300 s default, from the task; verify.
function laneDrainWaitS() {
  const raw = process.env.LANE_DRAIN_WAIT_S;
  const n = raw === undefined || raw === '' ? NaN : Number(raw);
  return Number.isFinite(n) && n >= 0 ? n : 300;
}

// Parses MemAvailable (kB, converted to MB) and the PSI memory `full` line's avg10 from text passed in.
// Absent or non-finite values are null. Never throws, never touches the filesystem.
function parseLaneMemReadings(text) {
  const s = typeof text === 'string' ? text : '';
  const m = /^MemAvailable:\s+(\d+)\s+kB/m.exec(s);
  const memAvailableMb = m ? Math.floor(Number(m[1]) / 1024) : null;
  const p = /^full\s+.*?avg10=([\d.]+)/m.exec(s);
  const parsed = p ? Number(p[1]) : NaN;
  const memFullAvg10 = Number.isFinite(parsed) ? parsed : null;
  return { memAvailableMb, memFullAvg10 };
}

// Returns {cloudLanes: 'keep'|'idle', reason}. Missing readings can never produce 'keep'.
function decideCloudLanes(readings) {
  const r = readings || {};
  const avail = r.memAvailableMb;
  const full = r.memFullAvg10;
  if (typeof avail !== 'number' || !Number.isFinite(avail) ||
      typeof full !== 'number' || !Number.isFinite(full)) {
    return { cloudLanes: 'idle', reason: 'unknown readings' };
  }
  if (avail < LANE_KEEP_MIN_AVAIL_MB) {
    return { cloudLanes: 'idle', reason: `MemAvailable ${avail} MB below ${LANE_KEEP_MIN_AVAIL_MB} MB` };
  }
  if (full > LANE_KEEP_MAX_MEM_FULL10) {
    return { cloudLanes: 'idle', reason: `memory full avg10 ${full} above ${LANE_KEEP_MAX_MEM_FULL10}` };
  }
  return { cloudLanes: 'keep', reason: `MemAvailable ${avail} MB and memory full avg10 ${full} within limits` };
}

// Waits until io.laneShellCount() reaches 0. Woken by io.watch(onChange), which must return an unsubscribe function.
// One one-shot timeout caps the wait. Resolves {drained, remaining}.
function waitForLaneDrain({ io, timeoutS } = {}) {
  if (!io || typeof io.watch !== 'function') {
    throw new TypeError('waitForLaneDrain: io.watch is required');
  }
  const seconds = timeoutS === undefined || timeoutS === null ? laneDrainWaitS() : timeoutS;
  const log = typeof io.log === 'function' ? io.log : (msg) => console.log(msg);

  return new Promise((resolve) => {
    let done = false;
    let timer = null;
    let unsubscribe = null;
    let last = null;

    const finish = (reason, remaining) => {
      if (done) return;
      done = true;
      if (timer) clearTimeout(timer);
      if (typeof unsubscribe === 'function') unsubscribe();
      log(`cloud-lane drain end: reason=${reason} remaining=${remaining}`);
      resolve({ drained: reason === 'drained', remaining });
    };

    const onChange = () => {
      if (done) return;
      const n = io.laneShellCount();
      if (last !== null && n < last) {
        for (let i = 0; i < last - n; i++) log('cloud-lane drain: lane finished');
      }
      last = n;
      if (n === 0) finish('drained', 0);
    };

    unsubscribe = io.watch(onChange);
    const initial = io.laneShellCount();
    last = initial;
    log(`cloud-lane drain start: remaining=${initial}`);
    if (initial === 0) {
      finish('drained', 0);
      return;
    }
    timer = setTimeout(() => finish('timeout', io.laneShellCount()), seconds * 1000);
  });
}

module.exports = {
  waitForLaneDrain,
  decideCloudLanes,
  parseLaneMemReadings,
  LANE_KEEP_MIN_AVAIL_MB,
  LANE_KEEP_MAX_MEM_FULL10,
};
