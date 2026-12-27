'use strict';

// Staleness flag action: apply a close to a record when evidence shows it's
// already implemented. Validates the 'already-implemented: ' prefix, optionally
// calls closeRecord from already-exists-check.js, and supports dryRun mode.
// Also provides a trigger hook for registering callbacks when evidence is written.

const { closeRecord } = require('./already-exists-check.js');

const PREFIX = 'already-implemented: ';
const callbacks = [];

const trigger = {
  onEvidenceWrite(callback) {
    if (typeof callback !== 'function') {
      throw new TypeError('callback must be a function');
    }
    callbacks.push(callback);
  }
};

function applyAlreadyImplementedClose(evidence, mode = 'apply', _closeRecord = closeRecord) {
  if (typeof evidence !== 'string' || !evidence.startsWith(PREFIX)) {
    return { status: 'rejected', reason: 'invalid premise', evidence };
  }

  if (mode === 'dryRun') {
    return { status: 'closed', evidence };
  }

  // mode is 'apply'
  try {
    const recordId = evidence.slice(PREFIX.length);
    _closeRecord(recordId);
    // Invoke callbacks
    for (const cb of callbacks) {
      cb(evidence);
    }
    return { status: 'closed', evidence };
  } catch (err) {
    return { status: 'rejected', reason: err.message, evidence };
  }
}

module.exports = { applyAlreadyImplementedClose, trigger };
