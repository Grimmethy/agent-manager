'use strict';

// Pure validator for brain-dump queue items. No timers, no I/O, no logging.
// Fields match what python/dashboard/routes/brain_dump.py writes on capture:
// id, capturedAt, rawText, status (strings) and serial (number, backfilled on older entries).

class BrainDumpQueueCorruptError extends Error {
  constructor(message) {
    super(message);
    this.name = 'BrainDumpQueueCorruptError';
  }
}

const REQUIRED_STRING_FIELDS = ['id', 'capturedAt', 'rawText', 'status'];

function validateBrainDumpItem(item) {
  if (item === null || typeof item !== 'object' || Array.isArray(item)) return false;
  for (const field of REQUIRED_STRING_FIELDS) {
    if (typeof item[field] !== 'string') return false;
  }
  if (item.serial !== undefined && typeof item.serial !== 'number') return false;
  return true;
}

module.exports = { BrainDumpQueueCorruptError, validateBrainDumpItem };
