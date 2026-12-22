'use strict';

// prior-art-core.js: shared pacing and retry core for prior-art source adapters.
//
//   runSource(adapter, query, { minGapMs, maxAttempts, backoffMs, sleep })
//     -> Promise<{ status: 'done', rows } | { status: 'failed', rows: [] }>
//
// The adapter contract assumed here: adapter.search(query) resolves to an array of rows,
// or throws an Error whose `status`/`statusCode` is 429 or whose `code` is 'RATE_LIMIT'
// (rate limit), or whose `code` is a transport code (network). Anything else is non-retryable.
//
// Waiting happens only through the injected `sleep` (one-shot waits, no timers loops).

const { backoffDelayMs, TRANSPORT_CODES } = require('../lib/infra-outage');

const DEFAULT_MAX_ATTEMPTS = 3;

function defaultSleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function isRetryable(err) {
  if (err === null || typeof err !== 'object') return false;
  const status = err.status !== undefined ? err.status : err.statusCode;
  if (status === 429) return true;
  if (err.code === 'RATE_LIMIT') return true;
  if (TRANSPORT_CODES.has(err.code)) return true;
  return false;
}

async function pause(sleep, ms) {
  if (ms > 0) await sleep(ms);
}

async function runSource(adapter, query, opts = {}) {
  const minGapMs = opts.minGapMs !== undefined ? opts.minGapMs : 0;
  const maxAttempts = opts.maxAttempts !== undefined ? opts.maxAttempts : DEFAULT_MAX_ATTEMPTS;
  const backoffMs = opts.backoffMs;
  const sleep = opts.sleep || defaultSleep;

  for (let attempt = 1; attempt <= maxAttempts; attempt++) {
    if (attempt > 1) await pause(sleep, minGapMs);
    try {
      const rows = await adapter.search(query);
      return { status: 'done', rows };
    } catch (err) {
      if (!isRetryable(err)) return { status: 'failed', rows: [] };
      if (attempt >= maxAttempts) break;
      await pause(sleep, backoffDelayMs(attempt, { baseMs: backoffMs }));
    }
  }
  return { status: 'failed', rows: [] };
}

module.exports = { runSource };
