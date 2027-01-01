'use strict';

// CEO status surface: a single JSON file that shows one column per stuck category
// (plus one for unclassified) with before/after counts and the unclassified id list.
// The dashboard renders one 375 px column per category from this file.
//
// Each sweep run (go-live, rules change, CLI) writes this file. The format is the
// contract between the sweep and the dashboard; the dashboard must not assume a
// category exists just because it appeared in a previous run.
//
// The status file is owned by this module. Callers import `formatStatus` / `writeStatus`
// / `readStatus` and never reach for `ceo-status.json` directly.

const fs = require('fs');
const path = require('path');
const { writeJsonAtomicSync } = require('./atomic-write.js');

// Build the status shape from a sweep result. Categories that appear in `before` but
// not `after` (or vice versa) are still included with the missing side defaulting to 0.
// `unclassified` is always present even when empty.
function formatStatus(sweepResult) {
  if (!sweepResult || typeof sweepResult !== 'object') {
    throw new Error('formatStatus requires a sweep result object');
  }
  const { before = {}, after = {}, unclassified = [] } = sweepResult;

  const categories = {};
  const allKeys = new Set([...Object.keys(before), ...Object.keys(after)]);
  for (const key of allKeys) {
    categories[key] = { before: before[key] || 0, after: after[key] || 0 };
  }

  const ids = Array.isArray(unclassified) ? [...unclassified] : [];

  return {
    timestamp: new Date().toISOString(),
    categories,
    unclassified: {
      count: ids.length,
      ids,
    },
  };
}

// Write the status object to `outputPath` atomically. The parent directory is created
// if missing so callers do not have to pre-make it.
function writeStatus(status, outputPath) {
  if (status === null || status === undefined) {
    throw new Error('writeStatus requires a non-null status object');
  }
  if (typeof outputPath !== 'string' || !outputPath) {
    throw new Error('writeStatus requires a outputPath string');
  }
  fs.mkdirSync(path.dirname(outputPath), { recursive: true });
  writeJsonAtomicSync(outputPath, status);
}

// Read and parse the status file. Returns null if the file does not exist (rather than
// throwing) so callers can distinguish "never written" from "corrupt" and render a
// friendly placeholder in the dashboard.
function readStatus(outputPath) {
  if (typeof outputPath !== 'string' || !outputPath) {
    throw new Error('readStatus requires a outputPath string');
  }
  try {
    const raw = fs.readFileSync(outputPath, 'utf8');
    return JSON.parse(raw);
  } catch (err) {
    if (err && err.code === 'ENOENT') return null;
    throw err;
  }
}

module.exports = { formatStatus, writeStatus, readStatus };
