#!/usr/bin/env node
'use strict';

// Start-time backfill for duplicated queue records (HUB0001-12 class). Runs once per call: sweeps every state folder for ids
// that exist in two or more copies, then calls reconcileDuplicates for each one. It only writes stale reason markers (through
// reconcileDuplicates' placeNoClobber); it never moves or deletes a record.
//
// Usage: node scripts/reconcile-all.js [pipelineDir]
// pipelineDir: the argument, else AGENT_MANAGER_PIPELINE_DIR, else AGENT_MANAGER_REPO_ROOT. Missing -> exit 2 before any sweep.
// Prints one JSON summary line on stdout. Exit 0 when every id was handled or reported; 1 when an id or the sweep errored.

const { sweepDuplicates, reconcileDuplicates } = require('../src/queue-reconcile.js');

function run(argv, env) {
  const pipelineDir = argv[2] || env.AGENT_MANAGER_PIPELINE_DIR || env.AGENT_MANAGER_REPO_ROOT || '';
  if (!pipelineDir) {
    process.stderr.write('reconcile-all: no pipeline dir (argument, AGENT_MANAGER_PIPELINE_DIR or AGENT_MANAGER_REPO_ROOT)\n');
    return 2;
  }
  const summary = { marked: 0, none: 0, alreadyMarked: [], errors: [], scanned: 0 };
  let swept;
  try {
    swept = sweepDuplicates(pipelineDir);
  } catch (e) {
    summary.errors.push({ id: '*sweep*', error: e && e.message ? e.message : String(e) });
    process.stdout.write(JSON.stringify(summary) + '\n');
    return 1;
  }
  summary.scanned = swept.scanned;
  for (const rec of swept.records) {
    // Only readable copies count: an unreadable copy is not evidence of a duplicate.
    const live = rec.copies.filter((c) => !('error' in c)).length;
    if (live < 2) {
      summary.none += 1;
      continue;
    }
    try {
      const result = reconcileDuplicates(rec.id, { pipelineDir });
      if (result.action === 'marked') {
        summary.marked += 1;
      } else if (result.action === 'already-marked' || result.action === 'skipped') {
        // A stale marker from before, with copies still live: NOT handled, reported with its copy count.
        summary.alreadyMarked.push({ id: rec.id, copies: live, action: result.action });
      } else {
        summary.none += 1;
      }
    } catch (e) {
      summary.errors.push({ id: rec.id, error: e && e.message ? e.message : String(e) });
    }
  }
  process.stdout.write(JSON.stringify(summary) + '\n');
  return summary.errors.length > 0 ? 1 : 0;
}

if (require.main === module) {
  process.exitCode = run(process.argv, process.env);
}

module.exports = { run };
