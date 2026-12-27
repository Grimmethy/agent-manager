#!/usr/bin/env node
'use strict';

// FF-11: command-line form of src/dispatch-enqueue.js, for the dashboard (Python) callers.
//   node scripts/dispatch-enqueue.js <taskId> <project> [--premium] [--event <label>]
//   node scripts/dispatch-enqueue.js --dependents-of <mergedTaskId> <project>
// <project> is a registered label, repo root or pipeline dir. Prints one JSON line. Exit 0 also for the no-op cases (already queued,
// unregistered project, lock busy, switched off): those are normal outcomes, not failures.
// --dependents-of also syncs the merged task's Feature Forge step (src/feature-step-on-merge.js syncMergedStep), after the released
// dependents are queued and printed. A sync that throws is written to on-merge.log and printed as a second JSON line; if the log cannot be
// written, the reason goes to stderr. Neither changes the exit code.

const fs = require('fs');
const path = require('path');
const { enqueueTask, enqueueReleasedDependents } = require('../src/dispatch-enqueue.js');
const { syncMergedStep } = require('../src/feature-step-on-merge.js');
const state = require('../src/wiki-index/state.js');

function writeOnMergeLog(logFile, row) {
  try {
    fs.mkdirSync(path.dirname(logFile), { recursive: true });
    fs.appendFileSync(logFile, `${JSON.stringify({ at: new Date().toISOString(), syncMergedStep: row })}\n`);
  } catch (e) {
    console.error(`dispatch-enqueue: the on-merge log was not written: ${e.message}`);
  }
}

// Awaits the sync for a merged task. Never throws: a thrown sync is logged and returned as { synced: false, reason }.
async function syncAfterMerge(mergedTaskId, deps = {}) {
  const sync = deps.syncMergedStep || syncMergedStep;
  const logFile = deps.logFile || path.join(state.stateDir(process.env), 'on-merge.log');
  try {
    return await sync(mergedTaskId);
  } catch (err) {
    const reason = `sync threw: ${err && err.message ? err.message : err}`;
    writeOnMergeLog(logFile, { taskId: mergedTaskId, reason });
    return { synced: false, reason };
  }
}

async function main(argv, deps = {}) {
  if (argv[0] === '--dependents-of') {
    const [, mergedTaskId, project] = argv;
    if (!mergedTaskId || !project) return usage();
    const enqueue = deps.enqueueReleasedDependents || enqueueReleasedDependents;
    const results = enqueue(mergedTaskId, project);
    console.log(JSON.stringify({ dependentsOf: mergedTaskId, results }));
    const synced = await syncAfterMerge(mergedTaskId, deps);
    console.log(JSON.stringify({ syncMergedStep: mergedTaskId, ...synced }));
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
  main(process.argv.slice(2)).then(
    (code) => { process.exitCode = code; },
    (err) => {
      console.error(`dispatch-enqueue: ${err && err.message ? err.message : err}`);
      process.exitCode = 1;
    },
  );
}

module.exports = { main, syncAfterMerge };
