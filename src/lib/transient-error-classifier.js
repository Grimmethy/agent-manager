'use strict';

// transient-error-classifier.js
// Pure utility: tells whether an error object represents a transient network
// condition that git would retry against (host resolution failure, connection
// refused, or timeout). Used by the adhoc worktree retry path to decide
// park-vs-retry and by stalled-task-worker to spot infra failure patterns.
//
// Contract: receives any value, returns boolean, has no side effects, no
// imports beyond 'use strict', no module-level state mutation, no I/O.

const RESOLUTION_CODES = new Set(['ENOTFOUND', 'EAI_AGAIN']);
const REFUSED_CODE = 'ECONNREFUSED';
const TIMEOUT_CODE = 'ETIMEDOUT';

const RESOLUTION_MESSAGE = /getaddrinfo ENOTFOUND|EAI_AGAIN/i;
const REFUSED_MESSAGE = /connect ECONNREFUSED/i;
const TIMEOUT_MESSAGE = /timed out|ETIMEDOUT/i;

function isTransientNetworkError(error) {
  if (error === null || error === undefined) return false;
  if (typeof error !== 'object') return false;

  const code = typeof error.code === 'string' ? error.code : '';
  const message = typeof error.message === 'string' ? error.message : '';

  // Priority 1: errno code match (the reliable path for Node.js net/dns errors).
  if (RESOLUTION_CODES.has(code)) return true;
  if (code === REFUSED_CODE) return true;
  if (code === TIMEOUT_CODE) return true;

  // Priority 2: message-based fallback for wrapped/CLI errors that lost the
  // original errno code (e.g. git CLI stderr, axios wrappers).
  if (RESOLUTION_MESSAGE.test(message)) return true;
  if (REFUSED_MESSAGE.test(message)) return true;
  if (TIMEOUT_MESSAGE.test(message)) return true;

  return false;
}

module.exports = { isTransientNetworkError };
