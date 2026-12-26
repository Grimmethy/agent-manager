'use strict';

// Minimal fake-clock helper for tests that need deterministic time without touching
// real timers. Mirrors the four-primitive shape described in ADR-0024 (the "single
// clock" authority): one clock, registered intervals, advance-by-hand.
//
// Contract:
//   - `now()` returns the current fake time, starting at 0.
//   - `advance(ms)` advances the clock by `ms` milliseconds and fires every one-shot
//     callback whose scheduled time is <= the new current time, in scheduled-time order.
//   - `scheduler.scheduleOnce(time, callback)` registers a one-shot callback to fire
//     when the clock reaches `time`.
//
// Constraints (per ADR-0024, primitive 5 "one clock"):
//   - No `setInterval`, no `setTimeout` that re-arms itself, no `while(true)` loops,
//     no systemd timers, no cron schedules.
//   - Callbacks are pure functions of the test's own `advance()` call; the clock
//     never ticks on its own.

function createClock() {
  let currentTime = 0;
  const pending = []; // [{ time, callback }]

  function now() {
    return currentTime;
  }

  function advance(ms) {
    if (typeof ms !== 'number' || ms < 0) {
      throw new Error('advance(ms): ms must be a non-negative number');
    }
    currentTime += ms;

    // Sort by scheduled time (defensive; scheduleOnce should keep this sorted,
    // but callers can schedule out of order and we still want deterministic order).
    pending.sort((a, b) => a.time - b.time);

    const toFire = [];
    const remaining = [];

    for (const item of pending) {
      if (item.time <= currentTime) {
        toFire.push(item);
      } else {
        remaining.push(item);
      }
    }

    pending.length = 0;
    pending.push(...remaining);

    for (const item of toFire) {
      item.callback();
    }
  }

  const scheduler = {
    scheduleOnce(time, callback) {
      if (typeof time !== 'number') {
        throw new Error('scheduleOnce(time, cb): time must be a number');
      }
      if (typeof callback !== 'function') {
        throw new Error('scheduleOnce(time, cb): callback must be a function');
      }
      // Insert in sorted order so advance() can iterate without another sort.
      let inserted = false;
      for (let i = 0; i < pending.length; i++) {
        if (time < pending[i].time) {
          pending.splice(i, 0, { time, callback });
          inserted = true;
          break;
        }
      }
      if (!inserted) {
        pending.push({ time, callback });
      }
    },
  };

  return { now, advance, scheduler };
}

module.exports = { createClock };
