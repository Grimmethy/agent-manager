'use strict';

// Per-job JSONL command log for the browser service (HUB1272 3/5).
// One JSON line per event (command, refusal, screenshot) is appended to
// <logDir>/<jobId>/commands.jsonl. logDir is required and must come from the
// caller's config; nothing here hardcodes a path.
//
// Errors are NOT swallowed: a missing command record would be a silent gap for
// whoever later reads the job. The caller decides how to respond.
//
// No background work: the write happens only when a caller emits an event.

const fs = require('fs');
const path = require('path');

const LOG_FILENAME = 'commands.jsonl';

function validateJobId(jobId) {
  if (typeof jobId !== 'string' || jobId.length === 0) {
    throw new TypeError('jobId must be a non-empty string');
  }
  if (jobId === '.' || jobId === '..' || /[\/\\]/.test(jobId) || jobId.includes('..')) {
    throw new TypeError(`jobId must be a single path segment: ${JSON.stringify(jobId)}`);
  }
}

function appendJobEvent(logDir, jobId, entry) {
  if (typeof logDir !== 'string' || logDir.length === 0) {
    throw new TypeError('logDir must be a non-empty string supplied by the caller config');
  }
  validateJobId(jobId);
  if (entry === null || typeof entry !== 'object' || Array.isArray(entry)) {
    throw new TypeError('entry must be a plain object');
  }
  const dir = path.join(logDir, jobId);
  fs.mkdirSync(dir, { recursive: true });
  const line = `${JSON.stringify({ at: new Date().toISOString(), ...entry })}\n`;
  fs.appendFileSync(path.join(dir, LOG_FILENAME), line);
}

module.exports = { appendJobEvent };
