'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');
const { createEscalationTrigger, MAX_DELAY_MS } = require('./escalation-trigger.js');

// A fake clock: timers fire only when the test advances time. No real waiting.
function fakeClock(start = 0) {
  let t = start;
  let seq = 0;
  let queue = [];
  const timers = {
    setTimeout(fn, ms) {
      const h = { id: ++seq, at: t + ms, fn, cancelled: false, unref() {} };
      queue.push(h);
      return h;
    },
    clearTimeout(h) {
      if (h) h.cancelled = true;
    },
  };
  function advance(ms) {
    const target = t + ms;
    for (;;) {
      queue = queue.filter((h) => !h.cancelled);
      const due = queue.filter((h) => h.at <= target).sort((a, b) => a.at - b.at || a.id - b.id)[0];
      if (!due) break;
      queue.splice(queue.indexOf(due), 1);
      t = Math.max(t, due.at);
      due.fn();
    }
    t = target;
  }
  return { now: () => t, timers, advance, pending: () => queue.filter((h) => !h.cancelled).length };
}

test('state and file-change notices reach task-state-change listeners synchronously', () => {
  const trigger = createEscalationTrigger({ retryLimit: 1, retryDelayMs: 0 });
  const seen = [];
  trigger.on('task-state-change', (e) => seen.push(e));
  trigger.notifyTaskStateChange('T1', 'pending', 'review');
  assert.equal(seen.length, 1);
  assert.deepEqual(seen[0], { kind: 'state', taskId: 'T1', from: 'pending', to: 'review' });
  trigger.notifyFileChange('src/x.js');
  assert.deepEqual(seen[1], { kind: 'file-change', path: 'src/x.js' });
  trigger.dispose();
});

test('onFailure runs only when requestRetry is asked for a task whose retries are all used, and that call returns false; never before a retry result exists', () => {
  const clock = fakeClock();
  const failures = [];
  const trigger = createEscalationTrigger({
    retryLimit: 2,
    retryDelayMs: 100,
    now: clock.now,
    timers: clock.timers,
    onFailure: (id, n) => failures.push([id, n]),
  });
  const retries = [];
  trigger.on('retry', (e) => retries.push(e));

  assert.equal(trigger.requestRetry('T1'), true);
  assert.equal(trigger.requestRetry('T1'), false, 'one timer pending at a time');
  assert.equal(clock.pending(), 1);
  clock.advance(99);
  assert.deepEqual(retries, []);
  assert.deepEqual(failures, [], 'no onFailure before a retry result exists');
  clock.advance(1);
  assert.deepEqual(retries, [{ taskId: 'T1', attempt: 1 }]);
  assert.deepEqual(failures, [], 'a retry firing does not trigger onFailure');

  assert.equal(trigger.requestRetry('T1'), true);
  clock.advance(100);
  assert.deepEqual(retries.map((r) => r.attempt), [1, 2]);
  assert.deepEqual(failures, [], 'the last retry firing does not trigger onFailure');

  assert.equal(trigger.requestRetry('T1'), false, 'all retries used: the call returns false');
  assert.deepEqual(failures, [['T1', 2]]);
  assert.equal(trigger.requestRetry('T1'), false);
  assert.equal(trigger.requestRetry('T1'), false);
  assert.deepEqual(failures, [['T1', 2]], 'onFailure runs once per task however often it is asked');
  assert.equal(clock.pending(), 0);
  clock.advance(10000);
  assert.equal(retries.length, 2);
  trigger.dispose();
});

test('a deadline emits once at its time, cancel prevents it, a past deadline fires on the next tick', () => {
  const clock = fakeClock(1000);
  const trigger = createEscalationTrigger({ retryLimit: 1, retryDelayMs: 0, now: clock.now, timers: clock.timers });
  const got = [];
  trigger.on('deadline', (e) => got.push(e));
  trigger.scheduleDeadline('A', 1500);
  clock.advance(499);
  assert.deepEqual(got, []);
  clock.advance(1);
  assert.deepEqual(got, [{ taskId: 'A', at: 1500 }]);
  clock.advance(10000);
  assert.equal(got.length, 1);

  trigger.scheduleDeadline('B', clock.now() + 2000);
  assert.equal(trigger.cancelDeadline('B'), true);
  clock.advance(5000);
  assert.equal(got.length, 1);

  trigger.scheduleDeadline('C', clock.now() - 500);
  assert.equal(got.length, 1);
  clock.advance(0);
  assert.equal(got.length, 2);
  assert.deepEqual(got[1].taskId, 'C');
  trigger.dispose();
});

test('bad options throw at call time', () => {
  const base = { retryDelayMs: 10 };
  assert.throws(() => createEscalationTrigger({ ...base, retryLimit: 0 }), RangeError);
  assert.throws(() => createEscalationTrigger({ ...base, retryLimit: 1.5 }), RangeError);
  assert.throws(() => createEscalationTrigger({ ...base, retryLimit: '2' }), RangeError);
  assert.throws(() => createEscalationTrigger({ retryLimit: 1, retryDelayMs: -1 }), RangeError);
  assert.throws(() => createEscalationTrigger({ retryLimit: 1, retryDelayMs: NaN }), RangeError);
  const trigger = createEscalationTrigger({ retryLimit: 1, retryDelayMs: 0, now: () => 0, timers: fakeClock().timers });
  assert.throws(() => trigger.scheduleDeadline('X', NaN), RangeError);
  assert.throws(() => trigger.scheduleDeadline('X', MAX_DELAY_MS + 1), RangeError);
  assert.doesNotThrow(() => trigger.scheduleDeadline('X', MAX_DELAY_MS));
  trigger.dispose();
});

test('dispose clears pending timers and listeners; calling it twice is safe', () => {
  const clock = fakeClock();
  const trigger = createEscalationTrigger({ retryLimit: 2, retryDelayMs: 50, now: clock.now, timers: clock.timers });
  const got = [];
  trigger.on('retry', (e) => got.push(e));
  trigger.on('deadline', (e) => got.push(e));
  trigger.on('task-state-change', (e) => got.push(e));
  trigger.requestRetry('T');
  trigger.scheduleDeadline('T', 30);
  assert.equal(clock.pending(), 2);
  trigger.dispose();
  assert.equal(clock.pending(), 0);
  assert.equal(trigger.listenerCount('retry') + trigger.listenerCount('deadline') + trigger.listenerCount('task-state-change'), 0);
  clock.advance(10000);
  trigger.notifyTaskStateChange('T', 'a', 'b');
  assert.deepEqual(got, []);
  assert.doesNotThrow(() => trigger.dispose());
});

test('escalation-trigger.js contains no setInterval or schedule.every polling', () => {
  const src = fs.readFileSync(path.join(__dirname, 'escalation-trigger.js'), 'utf8');
  assert.doesNotMatch(src, /setInterval|schedule\.every/);
});
