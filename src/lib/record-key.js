'use strict';

// Resolves the stable key for a record. A non-blank persisted taskId or runId
// wins, and deriveLegacyKey is not called for it. deriveLegacyKey is called only
// for a legacy record with no persisted id. Everything else resolves to null.

function isNonBlankString(value) {
  return typeof value === 'string' && value.trim() !== '';
}

function resolveRecordKey(record, deriveLegacyKey) {
  if (record === null || typeof record !== 'object' || Array.isArray(record)) {
    return null;
  }
  if (isNonBlankString(record.taskId)) return record.taskId;
  if (isNonBlankString(record.runId)) return record.runId;
  if (record.legacy === true) return deriveLegacyKey(record);
  return null;
}

module.exports = { resolveRecordKey };
