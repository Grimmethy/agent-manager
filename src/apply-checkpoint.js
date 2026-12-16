'use strict';

// Checkpoint helpers for the dirty-apply flow. A "pending write" record is persisted
// BEFORE the target file is touched so a crash between begin and complete leaves a
// recoverable trace (the record itself) describing what was in flight; the target file
// is either its old contents or fully new -- never partial -- because the actual write
// to the target goes through the same atomic-write path (src/atomic-write.js).
//
// The contract: every write to a checkpoint file goes through writeJsonAtomicSync from
// src/atomic-write.js -- no new write path. completeWrite replaces the record with an
// empty/done state ({target: null, tmpPath: null}) because writeJsonAtomicSync has no
// delete; readPendingWrite returns null when the checkpoint file is absent or its
// contents are not a valid in-progress record.

const fs = require('fs');
const { writeJsonAtomicSync } = require('./atomic-write.js');

function beginWrite(checkpointFile, { target, tmpPath }) {
  writeJsonAtomicSync(checkpointFile, { target, tmpPath });
}

function completeWrite(checkpointFile) {
  writeJsonAtomicSync(checkpointFile, { target: null, tmpPath: null });
}

function readPendingWrite(checkpointFile) {
  let raw;
  try {
    raw = fs.readFileSync(checkpointFile, 'utf8');
  } catch (err) {
    if (err.code === 'ENOENT') return null;
    throw err;
  }
  let parsed;
  try {
    parsed = JSON.parse(raw);
  } catch (err) {
    return null;
  }
  if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) return null;
  if (typeof parsed.target !== 'string' || typeof parsed.tmpPath !== 'string') return null;
  return { target: parsed.target, tmpPath: parsed.tmpPath };
}

module.exports = { beginWrite, completeWrite, readPendingWrite };
