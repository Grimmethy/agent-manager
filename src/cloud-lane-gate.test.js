'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const {
  waitForLaneDrain,
  decideCloudLanes,
  parseLaneMemReadings,
} = require('./cloud-lane-gate.js');

const MEMINFO_PSI = [
  'MemTotal:       16000000 kB',
  'MemAvailable:    6291456 kB',
  'full avg10=0.50 avg60=0.10 avg300=0.00 total=12345',
].join('\n');

test('parseLaneMemReadings converts kB to MB and reads full avg10', () => {
  const r = parseLaneMemReadings(MEMINFO_PSI);
  assert.equal(r.memAvailableMb, 6144);
  assert.equal(r.memFullAvg10, 0.5);
});

test('parseLaneMemReadings returns null for absent values', () => {
  assert.deepEqual(parseLaneMemReadings(''), { memAvailableMb: null, memFullAvg10: null });
});

test('decideCloudLanes keep/idle matrix', () => {
  assert.equal(decideCloudLanes({ memAvailableMb: 6144, memFullAvg10: 10 }).cloudLanes, 'keep');
  assert.equal(decideCloudLanes({ memAvailableMb: 6143, memFullAvg10: 10 }).cloudLanes, 'idle');
  assert.equal(decideCloudLanes({ memAvailableMb: 6144, memFullAvg10: 10.1 }).cloudLanes, 'idle');
  const unknown = decideCloudLanes({ memAvailableMb: 6144, memFullAvg10: null });
  assert.equal(unknown.cloudLanes, 'idle');
  assert.ok(unknown.reason.length > 0);
});

function fakeIo(counts) {
  const queue = [...counts];
  const logs = [];
  const state = { cb: null, unsubscribed: 0 };
  const io = {
    watch(cb) {
      state.cb = cb;
      return () => { state.unsubscribed++; };
    },
    laneShellCount() {
      return queue.length > 1 ? queue.shift() : queue[0];
    },
    log(msg) { logs.push(msg); },
  };
  return { io, logs, state };
}

test('waitForLaneDrain resolves drained when no lanes are live', async () => {
  const { io, logs, state } = fakeIo([0]);
  const r = await waitForLaneDrain({ io, timeoutS: 0.01 });
  assert.deepEqual(r, { drained: true, remaining: 0 });
  assert.equal(state.unsubscribed, 1);
  assert.ok(logs.some((l) => l.includes('reason=drained')));
});

test('waitForLaneDrain times out and logs reason=timeout', async () => {
  const { io, logs, state } = fakeIo([1]);
  const r = await waitForLaneDrain({ io, timeoutS: 0.01 });
  assert.equal(r.drained, false);
  assert.equal(r.remaining, 1);
  assert.equal(state.unsubscribed, 1);
  assert.ok(logs.some((l) => l.includes('reason=timeout')));
});

test('waitForLaneDrain logs one line per finished lane and unsubscribes', async () => {
  const { io, logs, state } = fakeIo([2, 1, 0]);
  const pending = waitForLaneDrain({ io, timeoutS: 5 });
  state.cb(); // 2 -> 1
  state.cb(); // 1 -> 0
  const r = await pending;
  assert.deepEqual(r, { drained: true, remaining: 0 });
  assert.equal(logs.filter((l) => l.includes('lane finished')).length, 2);
  assert.equal(state.unsubscribed, 1);
});

test('waitForLaneDrain throws TypeError without io.watch', () => {
  assert.throws(() => waitForLaneDrain({ io: {}, timeoutS: 1 }), TypeError);
});
