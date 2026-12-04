'use strict';

// FF-3/3b: remove every dispatch-queue entry for one task id. local-worker.sh runs this after a task
// leaves the draft lane (moved to review/, done/ or blocked/). Reads and writes go through the store
// (src/dispatch-queue-store.js), so the schema check and the atomic write both apply. A missing queue
// file counts as an empty queue, so there is nothing to remove and no error.
const { readQueue, writeQueue } = require('../src/dispatch-queue-store.js');

// Returns the number of entries removed. Writes only when something was removed.
function removeTaskFromQueue(taskId) {
  const entries = readQueue();
  const kept = entries.filter((entry) => entry.taskId !== taskId);
  const removed = entries.length - kept.length;
  if (removed > 0) writeQueue(kept);
  return removed;
}

module.exports = { removeTaskFromQueue };

if (require.main === module) {
  const taskId = process.argv[2];
  if (!taskId) {
    console.error('usage: dispatch-cleanup.js <taskId>');
    process.exit(2);
  }
  try {
    const removed = removeTaskFromQueue(taskId);
    console.log(JSON.stringify({ taskId, removed }));
  } catch (err) {
    console.error(`dispatch-cleanup: ${err.message}`);
    process.exit(1);
  }
}
