'use strict';

// Backoff schedule and health gate for review-side outages. Pure and self-contained: it
// opens no sockets and imports no Ollama client. The health probe is injected by the caller,
// so the live /api/tags check stays in one place and tests never reach a real server.
// Triggered by a failure event (ADR-0024): waitForReviewRecovery runs once per failure,
// never on a timer.

const DEFAULT_BACKOFF_BASE_MS = 30000;

function reviewBackoffBaseMs(env = process.env) {
  const raw = Number(env && env.REVIEW_BACKOFF_BASE_MS);
  return Number.isFinite(raw) && raw > 0 ? raw : DEFAULT_BACKOFF_BASE_MS;
}

// round 1 -> baseMs, round 2 -> 2*baseMs, round 3 -> 4*baseMs. With the default base this is
// 30s, 60s, 120s. No cap here: the attempt limit belongs to the runner.
function reviewBackoffDelayMs(round, baseMs) {
  if (!Number.isInteger(round) || round < 1) {
    throw new RangeError(`reviewBackoffDelayMs: round must be an integer >= 1, got ${round}`);
  }
  return baseMs * 2 ** (round - 1);
}

// Waits once, then asks the injected probe whether the endpoint is healthy. The caller
// retries only when healthy is true. A throwing probe is reported as unhealthy, never rethrown.
async function waitForReviewRecovery({ probe, delayMs, sleep }) {
  await sleep(delayMs);
  try {
    const result = await probe();
    return { healthy: result === true };
  } catch (err) {
    return { healthy: false, error: err && err.message ? err.message : String(err) };
  }
}

module.exports = { reviewBackoffBaseMs, reviewBackoffDelayMs, waitForReviewRecovery };
