'use strict';

const DEFAULT_MAX_RETRIES = 5;
const DEFAULT_BASE_DELAY_MS = 1000;
const DEFAULT_MAX_DELAY_MS = 30000;

function detect429(response) {
  if (!response || typeof response !== 'object') {
    return false;
  }
  const status = response.status;
  if (status === undefined || status === null) {
    return false;
  }
  return status === 429 || status === '429';
}

async function retryWithBackoff(options) {
  if (!options || typeof options.callFn !== 'function') {
    throw new Error('retryWithBackoff requires options.callFn');
  }
  const maxRetries = options.maxRetries != null ? options.maxRetries : DEFAULT_MAX_RETRIES;
  const baseDelayMs = options.baseDelayMs != null ? options.baseDelayMs : DEFAULT_BASE_DELAY_MS;
  const maxDelayMs = options.maxDelayMs != null ? options.maxDelayMs : DEFAULT_MAX_DELAY_MS;
  const sleepFn = options.sleepFn || sleep;
  const onRetry = options.onRetry || null;
  const callFn = options.callFn;

  if (!Number.isInteger(maxRetries) || maxRetries < 0) {
    throw new Error('maxRetries must be a non-negative integer');
  }
  if (!Number.isInteger(baseDelayMs) || baseDelayMs < 0) {
    throw new Error('baseDelayMs must be a non-negative integer');
  }
  if (!Number.isInteger(maxDelayMs) || maxDelayMs < 0) {
    throw new Error('maxDelayMs must be a non-negative integer');
  }

  let lastResponse = null;
  for (let attempt = 0; attempt <= maxRetries; attempt++) {
    const response = await callFn();
    lastResponse = response;
    if (!detect429(response)) {
      return { succeeded: true, response };
    }
    if (attempt < maxRetries) {
      const delay = Math.min(baseDelayMs * Math.pow(2, attempt), maxDelayMs);
      if (onRetry) {
        onRetry({ attempt, delay, maxRetries });
      }
      await sleepFn(delay);
    }
  }
  return { succeeded: false, response: lastResponse };
}

function sleep(ms) {
  return new Promise((resolve) => {
    setTimeout(resolve, ms);
  });
}

module.exports = {
  detect429,
  retryWithBackoff,
  sleep,
  DEFAULT_MAX_RETRIES,
  DEFAULT_BASE_DELAY_MS,
  DEFAULT_MAX_DELAY_MS,
};
