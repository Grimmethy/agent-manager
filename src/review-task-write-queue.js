'use strict';

// Per-task serialized write queue. Each task id has a chain tail; a new write
// for that id runs only after the previous one has settled. Promise chaining
// only: no timers, no scheduling.
const queues = new Map();

function writeTaskSerialized(taskId, fn) {
  const prev = queues.get(taskId) || Promise.resolve();
  // .then turns a synchronous throw from fn into a rejection.
  const run = prev.then(() => fn());
  // The tail never rejects, so a failed write does not block later writes.
  const tail = run.catch(() => {});
  queues.set(taskId, tail);
  tail.then(() => {
    if (queues.get(taskId) === tail) queues.delete(taskId);
  });
  return run;
}

module.exports = { writeTaskSerialized };
