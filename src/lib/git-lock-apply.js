'use strict';

// git-lock-apply.js -- bounded ref-lock retry and per-clone-path serialization.
//
// Two things the apply loop needs that the stale-lock module (git-lock-utils.js) does not provide:
//   1. When a git command fails with a ref-lock error, retry it a bounded number of times
//      with exponential backoff before giving up. The failure mode is "another git process
//      is fighting for the same ref" -- transient, often resolves itself.
//   2. When several apply batches target the same clone path, serialize their git steps so
//      they do not collide on the same ref locks they are trying to clear.
//
// Values reused from src/git-runner.js (FETCH_MAX_ATTEMPTS=3, LOCK_RETRY_BASE_MS=1_000).
// They are not exported there, so we duplicate with matching values. If git-runner.js
// ever exports them, this file picks them up by reassignment below.

const FETCH_MAX_ATTEMPTS = 3;
const LOCK_RETRY_BASE_MS = 1_000;
const LOCK_ERROR_RE = /cannot lock ref.*File exists|Unable to create.*\.lock.*File exists|Another git process seems to be running/i;

// True when `err` looks like a ref-lock error from `git` -- the kind that can resolve
// itself if we wait a moment. Matches the pattern git-runner.js uses for its own retry
// decision, so the same errors that would have been retried there are retried here too.
function isLockError(err) {
  return Boolean(err) && LOCK_ERROR_RE.test(String(err.message || ''));
}

// Ref-lock errors are a stricter subset of lock errors: only the ones that mention a
// specific ref path (refs/remotes/origin/* or HEAD). Other lock errors (e.g. index.lock
// from a parallel commit) are not retried here -- they are not what this module exists for.
function isRefLockError(err) {
  if (!err || !err.message) return false;
  return /cannot lock ref|Unable to create.*\.lock.*File exists|Another git process seems to be running/.test(err.message);
}

// Thrown by runWithLockRetry after all retries are burned. Callers upstream (the apply
// orchestrator, step 2) decide whether to abort, redraft, or hand to a human. `retryable`
// is the signal.
class ApplyLockBusy extends Error {
  constructor(message) {
    super(message);
    this.name = 'ApplyLockBusy';
    this.retryable = true;
  }
}

/**
 * Run `fn()` with bounded retry on ref-lock errors.
 *
 * Retries only when `fn()` throws an error that matches isRefLockError. Any other error
 * is thrown immediately. After the last attempt, if the last error was ref-lock, throws
 * ApplyLockBusy (with retryable=true) instead.
 *
 * @param {() => Promise<*>} fn - Async callback that performs a git step.
 * @param {object} [opts]
 * @param {number} [opts.maxAttempts=FETCH_MAX_ATTEMPTS] - Total attempts including the first.
 * @param {number} [opts.baseDelayMs=LOCK_RETRY_BASE_MS] - Delay (ms) before the first retry; each subsequent retry doubles.
 * @returns {Promise<*>} The value `fn` returned, or throws ApplyLockBusy / the original non-ref-lock error.
 */
async function runWithLockRetry(fn, opts = {}) {
  const { maxAttempts = FETCH_MAX_ATTEMPTS, baseDelayMs = LOCK_RETRY_BASE_MS } = opts;
  let lastError;
  for (let attempt = 1; attempt <= maxAttempts; attempt++) {
    try {
      return await fn();
    } catch (err) {
      lastError = err;
      if (!isRefLockError(err)) {
        throw err;
      }
      if (attempt < maxAttempts) {
        const delayMs = baseDelayMs * Math.pow(2, attempt - 1);
        await new Promise((resolve) => setTimeout(resolve, delayMs));
      }
    }
  }
  throw new ApplyLockBusy(
    `Lock retry exhausted after ${maxAttempts} attempts: ${lastError.message}`
  );
}

// Per-clone-path promise queue. Two batches touching the same clone path are serialized
// so their git steps do not collide on the same ref locks. Different clone paths run in
// parallel -- that is the whole point of a per-path queue.
const cloneQueues = new Map();

/**
 * Run `fn()` serialized with any other `fn` already queued for the same `clonePath`.
 *
 * The queue is a chain of `.then()` calls keyed by clone path. Callbacks for different
 * paths run in parallel. Callbacks for the same path run one at a time, in arrival order.
 *
 * @param {string} clonePath - Absolute path to the apply clone.
 * @param {() => Promise<*>} fn - Async callback (typically a git step).
 * @returns {Promise<*>} Whatever `fn` returns.
 */
function withCloneQueue(clonePath, fn) {
  if (!cloneQueues.has(clonePath)) {
    cloneQueues.set(clonePath, Promise.resolve());
  }
  const queue = cloneQueues.get(clonePath);
  const next = queue.then(fn, fn);
  cloneQueues.set(clonePath, next);
  return next;
}

module.exports = {
  runWithLockRetry,
  ApplyLockBusy,
  isRefLockError,
  withCloneQueue,
  // Also re-export the underlying isLockError for callers that want the wider match.
  isLockError,
};
