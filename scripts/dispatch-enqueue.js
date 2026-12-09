#!/usr/bin/env node
'use strict';

// FF-11: command-line form of src/dispatch-enqueue.js, for the dashboard (Python) callers.
//   node scripts/dispatch-enqueue.js <taskId> <project> [--premium] [--event <label>]
//   node scripts/dispatch-enqueue.js --dependents-of <mergedTaskId> <project>
// <project> is a registered label, repo root or pipeline dir. Prints one JSON line. Exit 0 also for the no-op cases (already queued,
// unregistered project, lock busy, switched off): those are normal outcomes, not failures.

const { enqueueTask, enqueueReleasedDependents } = require('../src/dispatch-enqueue.js');

function main(argv) {
  if (argv[0] === '--dependents-of') {
    const [, mergedTaskId, project] = argv;
    if (!mergedTaskId || !project) return usage();
    console.log(JSON.stringify({ dependentsOf: mergedTaskId, results: enqueueReleasedDependents(mergedTaskId, project) }));
    return 0;
  }
  const [taskId, project] = argv;
  if (!taskId || !project || taskId.startsWith('--') || project.startsWith('--')) return usage();
  let premium = false;
  let event;
  for (let i = 2; i < argv.length; i++) {
    if (argv[i] === '--premium') premium = true;
    else if (argv[i] === '--event' && argv[i + 1]) event = argv[++i];
  }
  const r = enqueueTask(taskId, project, { premium, event });
  console.log(JSON.stringify({ taskId, added: r.added, reason: r.reason || null }));
  return 0;
}

function usage() {
  console.error('usage: dispatch-enqueue.js <taskId> <project> [--premium] [--event <label>] | --dependents-of <mergedTaskId> <project>');
  return 2;
}

if (require.main === module) {
  try {
    process.exitCode = main(process.argv.slice(2));
  } catch (err) {
    console.error(`dispatch-enqueue: ${err && err.message ? err.message : err}`);
    process.exitCode = 1;
  }
}

module.exports = { main };
