'use strict';

// rate-limit-handler.js: detect HTTP 429 responses and retry with exponential backoff.
//
//   detect429(response) -> boolean
//   retryWithBackoff(options) -> Promise
//
// Purity contract for detect429: no I/O, no environment reads. Pure predicate on the response shape.
// State paths for retryWithBackoff: all persisted state (backoff ledger, last-error log) lives under
// a temp dir resolved from the HOME env var, so nothing leaks into the working tree.

const fs = require('fs');
const path = require('path');

const DEFAULT_BASE_MS = 1000;
const DEFAULT_MAX_ATTEMPTS = 5;
const DEFAULT_CAP_MS = 30000;
const STATE_DIR_BASE = 'rate-limit-state';

// Resolve the temp dir under HOME/<STATE_DIR_BASE>. If HOME is unset, fall back to os.tmpdir().
function resolveStateDir() {
  const home = process.env.HOME;
  if (home) {
    return path.join(home, STATE_DIR_BASE);
  }
  // Fallback: use os.tmpdir() when HOME is not set (e.g. CI without HOME).
  const os = require('os');
  return path.join(os.tmpdir(), STATE_DIR_BASE);
}

// Ensure the state dir exists (idempotent).
function ensureStateDir() {
  const dir = resolveStateDir();
  if (!fs.existsSync(dir)) {
    fs.mkdirSync(dir, { recursive: true });
  }
  return dir;
}

/**
 * Detect whether a response object carries an HTTP 429 status code.
 * Accepts either a full response-like object ({ status: 429 }) or a bare status number.
 * Returns true when the status is exactly 429, false otherwise.
 *
 * @param {object|number} response - A response object with a `status` field, or a numeric status code.
 * @returns {boolean}
 */
function detect429(response) {
  if (typeof response === 'number') {
    return response === 429;
  }
  if (response === null || response === undefined || typeof response !== 'object') {
    return false;
  }
  const status = response.status !== undefined ? response.status : response.statusCode;
  return Number.isInteger(status) && status === 429;
}

/**
 * Compute the delay (in ms) for a given attempt using exponential backoff.
 * Delay = min(capMs, baseMs * 2^(attempt - 1)), clamped to at least baseMs.
 *
 * @param {number} attempt - 1-based attempt number.
 * @param {object} [opts]
 * @param {number} [opts.baseMs=1000]
 * @param {number} [opts.capMs=30000]
 * @returns {number}
 */
function backoffDelayMs(attempt, opts = {}) {
  const baseMs = opts.baseMs !== undefined ? opts.baseMs : DEFAULT_BASE_MS;
  const capMs = opts.capMs !== undefined ? opts.capMs : DEFAULT_CAP_MS;
  const n = Number.isFinite(attempt) && attempt >= 1 ? attempt : 1;
  return Math.min(capMs, baseMs * 2 ** (n - 1));
}

/**
 * Sleep for the given number of milliseconds.
 *
 * @param {number} ms
 * @returns {Promise<void>}
 */
function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/**
 * Persist a backoff state entry to disk under the HOME-resolved temp dir.
 *
 * @param {string} key
 * @param {object} value
 */
function writeState(key, value) {
  const dir = ensureStateDir();
  const file = path.join(dir, `${key}.json`);
  fs.writeFileSync(file, JSON.stringify(value), 'utf8');
}

/**
 * Read a previously persisted backoff state entry, or return null if absent.
 *
 * @param {string} key
 * @returns {object|null}
 */
function readState(key) {
  const dir = ensureStateDir();
  const file = path.join(dir, `${key}.json`);
  if (!fs.existsSync(file)) return null;
  try {
    return JSON.parse(fs.readFileSync(file, 'utf8'));
  } catch (_) {
    return null;
  }
}

/**
 * Retry an async function with exponential backoff when it throws a 429 rate-limit response.
 *
 * Options:
 *   - fn:           Async function to execute. Must be a function returning a Promise.
 *   - maxAttempts:  Maximum total attempts (default 5).
 *   - baseMs:       Base delay in ms for backoff (default 1000).
 *   - capMs:        Maximum delay cap in ms (default 30000).
 *   - stateKey:     Identifier under which per-key state is persisted (default 'default').
 *   - onRetry:      Optional callback(err, attempt, delayMs) invoked before each retry sleep.
 *   - clock:        Optional clock override for testing ({ now: () => epochMs }).
 *
 * @param {object} options
 * @returns {Promise<*>} Resolves with the successful result of `fn`.
 */
async function retryWithBackoff(options) {
  const {
    fn,
    maxAttempts = DEFAULT_MAX_ATTEMPTS,
    baseMs = DEFAULT_BASE_MS,
    capMs = DEFAULT_CAP_MS,
    stateKey = 'default',
    onRetry,
    clock,
  } = options || {};

  if (typeof fn !== 'function') {
    throw new TypeError('retryWithBackoff: options.fn is required and must be a function');
  }

  const nowMs = () => (clock && typeof clock.now === 'function' ? clock.now() : Date.now());
  let attempt = 0;
  let lastError = null;

  // Restore prior state if available (e.g. a previous run left a backoff ledger).
  const persisted = readState(stateKey);
  if (persisted && Number.isInteger(persisted.attempt) && persisted.attempt > 0) {
    attempt = persisted.attempt;
    lastError = persisted.lastError || null;
  }

  while (attempt < maxAttempts) {
    attempt += 1;
    try {
      const result = await fn({ attempt });
      // Success: clear persisted state and return.
      writeState(stateKey, { attempt: 0, lastError: null, clearedAt: new Date(nowMs()).toISOString() });
      return result;
    } catch (err) {
      lastError = err;
      if (!detect429(err) && !detect429(err.response)) {
        // Not a 429 -- do not retry, propagate immediately.
        throw err;
      }
      if (attempt >= maxAttempts) {
        // Exhausted attempts: persist final state and give up.
        writeState(stateKey, { attempt, lastError: err.message || String(err), exhaustedAt: new Date(nowMs()).toISOString() });
        throw err;
      }
      const delayMs = backoffDelayMs(attempt, { baseMs, capMs });
      // Persist state before sleeping so a crash mid-backoff is recoverable.
      writeState(stateKey, { attempt, lastError: err.message || String(err) });
      if (typeof onRetry === 'function') {
        onRetry(err, attempt, delayMs);
      }
      await sleep(delayMs);
    }
  }

  // Should not be reachable (the loop throws on exhaustion), but guard anyway.
  throw new Error('retryWithBackoff: exited loop without result');
}

module.exports = { detect429, retryWithBackoff, backoffDelayMs };
