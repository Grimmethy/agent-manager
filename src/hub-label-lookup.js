'use strict';

// Names-only HUB label lookup (HUB1286 1/4). Lists directory entries under the queue
// dirs and matches a HUB#### label in the FILENAME only. It never reads a file body,
// caches nothing, and schedules nothing: it runs only when called.

const fs = require('fs');
const path = require('path');
const { QUEUE_STATES } = require('./task-anywhere');

const LABEL_RE = new RegExp('^HUB[0-9]{4}$');

function isDigit(c) {
  return c >= '0' && c <= '9';
}

// True when `label` appears in `name` with no digit directly before or after it,
// so HUB0484 does not match HUB04840 or HUB048.
function nameHasLabel(name, label) {
  let i = name.indexOf(label);
  while (i !== -1) {
    const before = i > 0 ? name[i - 1] : '';
    const after = name[i + label.length] || '';
    if (!isDigit(before) && !isDigit(after)) return true;
    i = name.indexOf(label, i + 1);
  }
  return false;
}

// Scan order: every QUEUE_STATES dir, then adhoc, de-duplicated.
function scanStates() {
  const seen = new Set();
  const out = [];
  for (const s of [...QUEUE_STATES, 'adhoc']) {
    if (!seen.has(s)) {
      seen.add(s);
      out.push(s);
    }
  }
  return out;
}

// Returns the queue directories (absolute paths under pipelineDir/queue) that hold at
// least one entry whose name carries `label`. Returns [] when none do.
function findHubByLabel(pipelineDir, label) {
  if (typeof label !== 'string' || !LABEL_RE.test(label)) {
    throw new TypeError(`label must match HUB####, got ${JSON.stringify(label)}`);
  }
  const qdir = path.join(pipelineDir, 'queue');
  const matches = [];
  for (const state of scanStates()) {
    const dir = path.join(qdir, state);
    let entries;
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true });
    } catch (err) {
      if (err && err.code === 'ENOENT') continue;
      throw err;
    }
    for (const entry of entries) {
      if (nameHasLabel(entry.name, label)) {
        matches.push(dir);
        break;
      }
    }
  }
  return matches;
}

module.exports = { findHubByLabel };
