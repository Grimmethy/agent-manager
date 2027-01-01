'use strict';

// Decision module for auto-resume after a review-side outage. Pure: it makes no model call,
// opens no socket and starts no timer. It is meant to be evaluated on the runner's existing
// tick. The health probe is injected by the caller, so the live /api/tags check stays in one place.

const { reviewBackoffBaseMs, reviewBackoffDelayMs } = require('./review-outage-backoff.js');

const AWAITING_RECOVERY = 'awaiting-service-recovery';

// Moves an exhausted review record into awaiting-service-recovery. The real error text is kept
// in reviewErrorMessage. reviewInfraRequeueCount and reviewFailureCount are left untouched,
// because the runner still reads them. Returns a new object and does not mutate the input.
function markExhaustedForRecovery(record, error, now) {
  let errorMessage = '';
  if (error && typeof error === 'object') {
    errorMessage = String(error.errorMessage || error.message || '');
  } else if (error !== undefined && error !== null) {
    errorMessage = String(error);
  }
  return { ...record, reviewState: AWAITING_RECOVERY, reviewExhaustedAt: now, reviewErrorMessage: errorMessage };
}

// If the record is awaiting recovery and its backoff window has elapsed, calls the injected probe
// once. When the probe passes, returns the record moved back to review with the requeue counters
// reset. In every other case (not awaiting, window not elapsed, probe failed or threw) it returns
// the record unchanged and never throws.
async function resumeIfHealthy(record, probe) {
  if (!record || record.reviewState !== AWAITING_RECOVERY) return record;
  const round = (record.reviewInfraRequeueCount || 0) + 1;
  const delayMs = reviewBackoffDelayMs(round, reviewBackoffBaseMs());
  if (Date.now() - Number(record.reviewExhaustedAt) < delayMs) return record;
  let healthy = false;
  try {
    healthy = (await probe()) === true;
  } catch (_) {
    healthy = false;
  }
  if (!healthy) return record;
  return { ...record, reviewState: 'review', reviewInfraRequeueCount: 0, reviewFailureCount: 0, reviewExhaustedAt: null };
}

module.exports = { markExhaustedForRecovery, resumeIfHealthy, AWAITING_RECOVERY };
