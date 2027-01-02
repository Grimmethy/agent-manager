'use strict';

// retry-backoff.js -- shared retry helper with exponential backoff and jitter.
//
// retryWithBackoff(fn, opts) calls fn(). A transient error is retried after a
// randomised delay of random() * initialDelay * 2^attempt, until maxRetries retries
// are used up, then the last error is rethrown. A non-transient error is rethrown at
// once with no sleep. Timers are one-shot sleeps between attempts; nothing is polled.
//
// Options:
//   initialDelay  non-negative finite number (ms), required
//   maxRetries    non-negative integer, required
//   isTransient   (err) => boolean; default matches ECONNREFUSED, status or statusCode
//                 503, and timeouts
//   sleep         (ms) => Promise; default is a one-shot setTimeout promise
//   random        () => number in [0, 1); default Math.random

function defaultIsTransient(err) {
  if (!err) return false;
  if (err.code === 'ECONNREFUSED') return true;
  if (err.status === 503 || err.statusCode === 503) return true;
  if (err.code === 'ETIMEDOUT' || err.code === 'ESOCKETTIMEDOUT') return true;
  if (err.name === 'TimeoutError') return true;
  return false;
}

function defaultSleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function validateOptions(opts) {
  if (opts === null || typeof opts !== 'object') {
    throw new TypeError('retryWithBackoff: opts must be an object');
  }
  const { initialDelay, maxRetries } = opts;
  if (typeof initialDelay !== 'number' || !Number.isFinite(initialDelay) || initialDelay < 0) {
    throw new TypeError('retryWithBackoff: initialDelay must be a non-negative finite number');
  }
  if (!Number.isInteger(maxRetries) || maxRetries < 0) {
    throw new TypeError('retryWithBackoff: maxRetries must be a non-negative integer');
  }
}

/**
 * Run fn() with bounded retry on transient errors.
 *
 * @param {() => Promise<*>} fn - Async callback to run.
 * @param {object} opts - See the module header for the options.
 * @returns {Promise<*>} The value fn resolves to, or throws the error that ended the retries.
 */
async function retryWithBackoff(fn, opts) {
  validateOptions(opts);
  const {
    initialDelay,
    maxRetries,
    isTransient = defaultIsTransient,
    sleep = defaultSleep,
    random = Math.random,
  } = opts;

  for (let attempt = 0; ; attempt++) {
    try {
      return await fn();
    } catch (err) {
      if (!isTransient(err) || attempt >= maxRetries) {
        throw err;
      }
      await sleep(random() * initialDelay * Math.pow(2, attempt));
    }
  }
}

module.exports = { retryWithBackoff };
