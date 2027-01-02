'use strict';
// Lists files in a pending/ directory that have no leasedTo and are older than the threshold, and logs them.
// Read-only: it never moves, relocates, or deletes anything.

const fs = require('fs');
const path = require('path');

// 24 hours: this task's own number ("older than 24 hours"). Named here so it is changed in one place.
const OLD_AFTER_MS = 24 * 60 * 60 * 1000;

const LOG_PREFIX = '[unleased-pending-report]';

// Returns the full paths of files in pendingDir that have no top-level leasedTo and an mtime older than OLD_AFTER_MS.
// A file that cannot be read or parsed as JSON is not listed, because its lease state cannot be confirmed.
function listUnleasedOld(pendingDir, nowMs = Date.now()) {
  const found = [];
  for (const name of fs.readdirSync(pendingDir)) {
    const full = path.join(pendingDir, name);
    let stat;
    let record;
    try {
      stat = fs.statSync(full);
      if (!stat.isFile()) continue;
      if (nowMs - stat.mtimeMs < OLD_AFTER_MS) continue;
      record = JSON.parse(fs.readFileSync(full, 'utf8'));
    } catch {
      continue;
    }
    if (record && typeof record === 'object' && !record.leasedTo) {
      const hours = ((nowMs - stat.mtimeMs) / 3600000).toFixed(1);
      console.log(`${LOG_PREFIX} unleased and older than 24h: ${full} (${hours}h old)`);
      found.push(full);
    }
  }
  return found;
}

module.exports = { listUnleasedOld, OLD_AFTER_MS };
