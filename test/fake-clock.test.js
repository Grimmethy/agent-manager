'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const { createClock } = require('./helpers/fake-clock.js');

test('now() starts at 0 and advance() accumulates', () => {
  const clock = createClock();
  assert.equal(clock.now(), 0);
  clock.advance(5);
  clock.advance(7);
  assert.equal(clock.now(), 12);
});

test('a callback does not fire before the clock reaches its time', () => {
  const clock = createClock();
  let calls = 0;
  clock.scheduler.scheduleOnce(50, () => { calls++; });
  clock.advance(10);
  assert.equal(calls, 0);
  clock.advance(40);
  assert.equal(calls, 1);
});

test('a callback fires when the clock reaches exactly its scheduled time', () => {
  const clock = createClock();
  let calls = 0;
  clock.scheduler.scheduleOnce(10, () => { calls++; });
  clock.advance(10);
  assert.equal(calls, 1);
});

test('advance(0) fires callbacks scheduled at time 0', () => {
  const clock = createClock();
  let calls = 0;
  clock.scheduler.scheduleOnce(0, () => { calls++; });
  clock.advance(0);
  assert.equal(calls, 1);
});

test('callbacks scheduled out of order fire in scheduled-time order', () => {
  const clock = createClock();
  const order = [];
  clock.scheduler.scheduleOnce(30, () => order.push(30));
  clock.scheduler.scheduleOnce(10, () => order.push(10));
  clock.scheduler.scheduleOnce(20, () => order.push(20));
  clock.advance(30);
  assert.deepEqual(order, [10, 20, 30]);
});

test('callbacks with equal times fire in insertion order', () => {
  const clock = createClock();
  const order = [];
  clock.scheduler.scheduleOnce(10, () => order.push('A'));
  clock.scheduler.scheduleOnce(10, () => order.push('B'));
  clock.advance(10);
  assert.deepEqual(order, ['A', 'B']);
});

test('each callback fires once and is not re-fired by later advances', () => {
  const clock = createClock();
  let calls = 0;
  clock.scheduler.scheduleOnce(5, () => { calls++; });
  clock.advance(5);
  clock.advance(100);
  assert.equal(calls, 1);
});

test('advance rejects a negative, string, or missing ms', () => {
  const clock = createClock();
  const msg = /advance\(ms\): ms must be a non-negative number/;
  assert.throws(() => clock.advance(-1), msg);
  assert.throws(() => clock.advance('5'), msg);
  assert.throws(() => clock.advance(), msg);
});

test('scheduleOnce rejects a non-number time and a non-function callback', () => {
  const clock = createClock();
  assert.throws(
    () => clock.scheduler.scheduleOnce('10', () => {}),
    /scheduleOnce\(time, cb\): time must be a number/,
  );
  assert.throws(
    () => clock.scheduler.scheduleOnce(10, 'not a function'),
    /scheduleOnce\(time, cb\): callback must be a function/,
  );
});
