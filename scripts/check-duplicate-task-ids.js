#!/usr/bin/env node
'use strict';

// check-duplicate-task-ids.js -- one-shot script that scans every directory under
// <queue-root>/queue/ and reports any task id (.json filename minus extension) that
// appears in more than one state.
//
// Usage:
//   node scripts/check-duplicate-task-ids.js <queue-root>
//
// Exit codes:
//   0  no duplicates found
//   1  one or more duplicates reported (printed to stdout)
//   2  invalid usage / queue root unreadable
//
// This is a manual inspection tool only: it does NOT watch directories, schedule
// itself, or mutate anything on disk.

const fs = require('fs');
const path = require('path');

const QUEUE_STATE_DIRS = [
  'pending',
  'blocked',
  'drafting',
  'review',
  'approved',
  'adhoc',
  'needs-clarification',
  'awaiting-confirm',
  'coordinating',
  'done',
  'merged',
  'applied-direct',
  'archived',
  'filed',
];

function parseArgs(argv) {
  const positional = argv.filter((a) => !a.startsWith('-'));
  if (positional.length === 0) return null;
  return positional[0];
}

function scanQueue(queueRoot) {
  const queueDir = path.join(queueRoot, 'queue');
  const idToStates = new Map(); // taskId -> Set<state>

  for (const state of QUEUE_STATE_DIRS) {
    const stateDir = path.join(queueDir, state);
    let files;
    try {
      files = fs.readdirSync(stateDir);
    } catch {
      continue; // missing / unreadable state dir -> skip silently
    }
    for (const file of files) {
      if (!file.endsWith('.json')) continue;
      const taskId = file.slice(0, -5); // strip ".json"
      let states = idToStates.get(taskId);
      if (!states) {
        states = new Set();
        idToStates.set(taskId, states);
      }
      states.add(state);
    }
  }

  return idToStates;
}

function main(argv = process.argv.slice(2)) {
  const queueRoot = parseArgs(argv);
  if (!queueRoot) {
    console.error('usage: check-duplicate-task-ids.js <queue-root>');
    return 2;
  }

  let stat;
  try {
    stat = fs.statSync(queueRoot);
  } catch {
    console.error(`error: ${queueRoot} is not accessible`);
    return 2;
  }
  if (!stat.isDirectory()) {
    console.error(`error: ${queueRoot} is not a directory`);
    return 2;
  }

  const idToStates = scanQueue(queueRoot);

  const duplicates = [];
  for (const [taskId, states] of idToStates) {
    if (states.size > 1) {
      duplicates.push({ taskId, states: [...states].sort() });
    }
  }

  if (duplicates.length === 0) {
    console.log('No duplicate task ids across queue states.');
    return 0;
  }

  console.log(`Found ${duplicates.length} duplicate task id${duplicates.length === 1 ? '' : 's'}:`);
  for (const { taskId, states } of duplicates) {
    console.log(`  ${taskId}  ->  ${states.join(', ')}`);
  }
  return 1;
}

if (require.main === module) {
  const code = main();
  process.exit(code);
}

module.exports = { scanQueue, parseArgs, QUEUE_STATE_DIRS };
