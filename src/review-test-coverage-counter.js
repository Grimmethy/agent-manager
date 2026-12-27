'use strict';

// review-test-coverage-counter.js -- counts the review-test gate outcomes (evaluated,
// wouldReject, rejected) keyed by YYYY-MM-DD, written atomically to a JSON file under
// AGENT_MANAGER_INSTANCES_DIR.  The env var is cited explicitly here so the dependency
// on AGENT_MANAGER_INSTANCES_DIR is visible at the call site rather than hidden behind
// another helper; callers that already resolve the dir themselves (e.g. the review-task
// plumbing) pass it in via the countsPath option.
//
// Atomic write: write to <countsPath>.tmp.<pid>, then fs.renameSync(tmpPath, countsPath).
// The entire write is wrapped in try/catch so a recording failure never breaks the
// review pipeline -- the gate's verdict is the gate's verdict, the count is a side
// observation.

const fs = require('fs');
const path = require('path');

function recordTestGate(
  { mode, wouldReject, rejected, file },
  { countsPath, now }
) {
  try {
    const resolvedPath = countsPath || defaultCountsPath();
    if (!resolvedPath) return;
    const dateKey = formatDateKey(now || new Date());
    const data = readCountsFile(resolvedPath);
    if (!data[dateKey]) {
      data[dateKey] = { evaluated: 0, wouldReject: 0, rejected: 0 };
    }
    data[dateKey].evaluated += 1;
    if (wouldReject) data[dateKey].wouldReject += 1;
    if (rejected) data[dateKey].rejected += 1;
    writeCountsFile(resolvedPath, data);
  } catch (_e) {
    // Swallow -- a recording failure must never break the review pipeline.
  }
}

function formatDateKey(d) {
  const year = d.getFullYear();
  const month = String(d.getMonth() + 1).padStart(2, '0');
  const day = String(d.getDate()).padStart(2, '0');
  return `${year}-${month}-${day}`;
}

function readCountsFile(countsPath) {
  try {
    const raw = fs.readFileSync(countsPath, 'utf8');
    const parsed = JSON.parse(raw);
    return (parsed && typeof parsed === 'object') ? parsed : {};
  } catch (_e) {
    return {};
  }
}

// Default counter path: <AGENT_MANAGER_INSTANCES_DIR>/review-test-gate-counts.json.
// Returns null when the env var is unset, so we never write a relative file into the cwd.
function defaultCountsPath() {
  const dir = String(process.env.AGENT_MANAGER_INSTANCES_DIR || '').trim();
  return dir ? path.join(dir, 'review-test-gate-counts.json') : null;
}

function writeCountsFile(resolvedPath, data) {
  const tmpPath = `${resolvedPath}.tmp.${process.pid}`;
  try {
    fs.writeFileSync(tmpPath, JSON.stringify(data, null, 2));
    fs.renameSync(tmpPath, resolvedPath);
  } catch (_e) {
    // Swallow -- a recording failure must never break the review pipeline.
    try { fs.unlinkSync(tmpPath); } catch (_e2) { /* best-effort */ }
  }
}

module.exports = { recordTestGate };
