'use strict';

// Reads and writes the previous feature statuses as one JSON file in a caller-given state folder, and plans the transitions.
// No timer, no watcher: nothing is read or written unless a caller invokes these functions.
//
// The stored shape is a plain object mapping feature slug -> 'open' | 'complete', the same values feature-status.js derives.

const fs = require('fs');
const path = require('path');
const { writeJsonAtomicSync } = require('../atomic-write.js');
const { isCompletionTransition } = require('../post-op/completion-events.js');

const STATE_FILE = 'feature-status-previous.json';

const isPlainObject = (v) => v !== null && typeof v === 'object' && !Array.isArray(v);

// -> { noPreviousStatus: false, statuses } on success.
// -> { noPreviousStatus: true, statuses: {} } when the file is missing, unreadable, or not a JSON object.
function readPreviousStatus(stateFolder) {
  let parsed;
  try {
    parsed = JSON.parse(fs.readFileSync(path.join(stateFolder, STATE_FILE), 'utf8'));
  } catch {
    return { noPreviousStatus: true, statuses: {} };
  }
  if (!isPlainObject(parsed)) return { noPreviousStatus: true, statuses: {} };
  return { noPreviousStatus: false, statuses: parsed };
}

// Writes via a temp file in the same folder, then renames it over the target. Write errors propagate to the caller.
function writePreviousStatus(stateFolder, statuses) {
  writeJsonAtomicSync(path.join(stateFolder, STATE_FILE), statuses);
}

// Pure: no I/O.
// previous: { slug: status } from the last run (may be {} on a first run).
// current:  { slug: status } derived now.
// hasListener: whether a completion listener is subscribed.
// -> { stored, announce }
//   stored:   { slug: status } to write back to the state file.
//   announce: slugs whose completion should be announced.
function planTransitions(previous, current, hasListener) {
  const prev = isPlainObject(previous) ? previous : {};
  const stored = {};
  const announce = [];
  for (const [slug, next] of Object.entries(current || {})) {
    if (next === null) { // unknown: no status could be read, so keep what was stored and never store 'open' for it
      if (Object.prototype.hasOwnProperty.call(prev, slug)) stored[slug] = prev[slug];
      continue;
    }
    if (!Object.prototype.hasOwnProperty.call(prev, slug)) {
      stored[slug] = next; // a new slug is stored and not announced
      continue;
    }
    if (isCompletionTransition(prev[slug], next)) {
      if (hasListener) {
        announce.push(slug);
        stored[slug] = 'complete';
      } else {
        stored[slug] = 'open'; // stays open until a listener is present
      }
      continue;
    }
    stored[slug] = next;
  }
  return { stored, announce };
}

module.exports = { readPreviousStatus, writePreviousStatus, planTransitions, STATE_FILE };
