'use strict';

// One live record per task id. liveRecordFor() reports where a task currently has its
// live queue record, so callers (heal, requeue, apply-refusal) can skip a task that is
// already being drafted, is in review, or is approved, instead of starting a second draft.
//
// Layout (verified against src/task-anywhere.js):
//   <queueRoot>/approved/<id>.json
//   <queueRoot>/review/<id>.json
//   <queueRoot>/drafting/<lane>/<id>.json   (one directory per worker lane)
//   <queueRoot>/pending/<id>.json
//   <queueRoot>/adhoc/<id>.json
//
// Only directory entry names are read, never file contents. Nothing is written, no network
// call is made and no timer is created.

const fs = require('fs');
const path = require('path');

// Higher means more advanced. liveRecordFor returns the highest-ranked hit.
const RANK = Object.freeze({ approved: 5, review: 4, drafting: 3, pending: 2, adhoc: 1 });

// Status folders in rank order, most advanced first.
const STATUS_ORDER = Object.freeze(['approved', 'review', 'drafting', 'pending', 'adhoc']);

// List a directory's entries. A missing directory means no hit. Any other read error
// (EACCES, EIO, ...) is rethrown so a caller never mistakes an unreadable folder for
// "no live record".
function listEntries(dir) {
  try {
    return fs.readdirSync(dir, { withFileTypes: true });
  } catch (err) {
    if (err && err.code === 'ENOENT') return [];
    throw err;
  }
}

// Find <taskId>.json directly inside dir. Compares entry names only, so the task id is
// never joined into a path and cannot escape the queue root.
function findInFolder(dir, fileName) {
  for (const entry of listEntries(dir)) {
    if (entry.name === fileName && !entry.isDirectory()) {
      return path.join(dir, fileName);
    }
  }
  return null;
}

function liveRecordFor(taskId, { queueRoot } = {}) {
  if (typeof queueRoot !== 'string' || queueRoot === '') {
    throw new TypeError('liveRecordFor: queueRoot must be a non-empty string');
  }
  if (typeof taskId !== 'string' || taskId === '') return null;

  const fileName = `${taskId}.json`;

  for (const status of STATUS_ORDER) {
    if (status === 'drafting') {
      const draftingRoot = path.join(queueRoot, 'drafting');
      const lanes = listEntries(draftingRoot)
        .filter((e) => e.isDirectory())
        .map((e) => e.name)
        .sort();
      for (const lane of lanes) {
        const folder = path.join(draftingRoot, lane);
        const found = findInFolder(folder, fileName);
        if (found) return { folder, path: found, status };
      }
      continue;
    }

    const folder = path.join(queueRoot, status);
    const found = findInFolder(folder, fileName);
    if (found) return { folder, path: found, status };
  }

  return null;
}

module.exports = { liveRecordFor, RANK };
