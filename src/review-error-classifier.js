'use strict';

// Review error classifier: takes a raw review failure description and returns a structured
// classification so the caller can decide how to handle it. Never throws -- always returns a
// result object.
//
// Classifications:
//   'transient-infra-outage'  -- external service unreachable (5xx, ECONNREFUSED, DNS, timeout).
//                                Retriable with backoff and health check.
//   'non-transient-error'     -- the review call itself returned a meaningful error (4xx, auth
//                                failure, oversized input, config problem, empty response). NOT
//                                retriable as an outage; record and move on.
//   'unknown'                 -- anything else. Treated as non-transient (fail closed: a real
//                                outage is less likely than a silent content error that produces
//                                no structured signal).
//
// Inputs:
//   { error, status, body, timedOut }
//   -- all optional; any can be undefined.
//   -- error: an Error object, a string, or null/undefined. If an Error, its .message is used.
//   -- status: HTTP status code (number) or undefined.
//   -- body: response body text or undefined.
//   -- timedOut: boolean flag indicating the call timed out.
//
// Outputs:
//   { classification, cause, detail }
//   -- classification: one of 'transient-infra-outage', 'non-transient-error', 'unknown'
//   -- cause: short machine-readable tag (e.g. 'econnrefused', 'auth-or-config', 'oversized-input')
//   -- detail: human-readable description suitable for task history; never empty

function classifyReviewError({ error, status, body, timedOut } = {}) {
  const result = {
    classification: 'unknown',
    cause: 'unknown',
    detail: 'no error detail returned by review call',
  };

  // 1. Timeout wins: if we know it timed out, classify explicitly.
  if (timedOut === true) {
    result.classification = 'transient-infra-outage';
    result.cause = 'timeout';
    result.detail = 'review call timed out waiting for response';
    return result;
  }

  // 2. HTTP status code is the strongest signal.
  if (typeof status === 'number') {
    if (status >= 500 && status < 600) {
      result.classification = 'transient-infra-outage';
      result.cause = `http-${status}`;
      result.detail = `HTTP ${status}`;
      return result;
    }
    if (status >= 400 && status < 500) {
      result.classification = 'non-transient-error';
      if (status === 401 || status === 403 || status === 404) {
        result.cause = 'auth-or-config';
        result.detail = `HTTP ${status}: authentication or authorization failure`;
      } else if (status === 413) {
        result.cause = 'oversized-input';
        result.detail = `HTTP ${status}: input too large`;
      } else if (status === 400 || status === 422 || status === 429 || status === 499) {
        result.cause = 'bad-request';
        result.detail = `HTTP ${status}: bad request`;
      } else {
        result.cause = `http-${status}`;
        result.detail = `HTTP ${status}: non-transient client error`;
      }
      return result;
    }
    // 2xx or 3xx or other: fall through to other checks
  }

  // 3. Empty/whitespace body on a 2xx response is non-transient.
  if (typeof status === 'number' && status >= 200 && status < 300) {
    const bodyStr = body == null ? '' : String(body);
    if (bodyStr.trim() === '') {
      result.classification = 'non-transient-error';
      result.cause = 'empty-response';
      result.detail = 'review service returned empty response body';
      return result;
    }
  }

  // 4. Network-level errors (no HTTP response or error text).
  const errorText = extractErrorText(error);
  const bodyText = body == null ? '' : String(body);
  const combined = (errorText + ' ' + bodyText).toLowerCase();

  if (combined.includes('econnrefused') || combined.includes('connection refused')) {
    result.classification = 'transient-infra-outage';
    result.cause = 'econnrefused';
    result.detail = errorText ? `review service connection refused: ${errorText}` : 'review service connection refused';
    return result;
  }

  if (combined.includes('etimedout') || combined.includes('timed out') || combined.includes('deadline exceeded')) {
    result.classification = 'transient-infra-outage';
    result.cause = 'timeout';
    result.detail = errorText || 'review call timed out waiting for response';
    return result;
  }

  if (combined.includes('ehostunreach') || combined.includes('enetunreach')) {
    result.classification = 'transient-infra-outage';
    result.cause = 'network-unreachable';
    result.detail = errorText || 'review service network unreachable';
    return result;
  }

  if (combined.includes('eai_again') || combined.includes('enotfound') || combined.includes('dns') || combined.includes('getaddrinfo')) {
    result.classification = 'transient-infra-outage';
    result.cause = 'dns-failure';
    result.detail = errorText || 'review service DNS resolution failed';
    return result;
  }

  if (combined.includes('econnreset') || combined.includes('ePIPE') || combined.includes('socket hang up') || combined.includes('fetch failed') || combined.includes('bad gateway') || combined.includes('service unavailable') || combined.includes('model ') || combined.includes('not found')) {
    result.classification = 'transient-infra-outage';
    result.cause = 'service-disruption';
    result.detail = errorText || 'review service disrupted (connection reset, pipe error, or model not found)';
    return result;
  }

  // 5. Fall through: use error text as detail if available, otherwise default.
  if (errorText) {
    result.detail = errorText;
    // If the error text contains 5xx-like patterns, treat as transient infra outage
    if (/\b5[0-9]{2}\b/.test(errorText)) {
      result.classification = 'transient-infra-outage';
      result.cause = 'http-status-in-error';
    } else {
      result.classification = 'unknown';
      result.cause = 'unclassified';
    }
    return result;
  }

  return result;
}

// Helper: extract text from various error input types.
function extractErrorText(error) {
  if (!error) return '';
  if (typeof error === 'string') return error;
  if (typeof error === 'object' && error.message) return error.message;
  return String(error);
}

module.exports = { classifyReviewError };

// CLI interface for use by shell scripts
if (require.main === module) {
  const args = process.argv.slice(2);
  if (args[0] !== 'classify') {
    console.error('Usage: node review-error-classifier.js classify --status <N> --error <text> --body <text> --timed-out <true|false>');
    process.exit(1);
  }
  
  let status = '';
  let error = '';
  let body = '';
  let timedOut = 'false';
  
  for (let i = 1; i < args.length; i += 2) {
    const key = args[i];
    const value = args[i + 1];
    if (key === '--status') status = value;
    else if (key === '--error') error = value;
    else if (key === '--body') body = value;
    else if (key === '--timed-out') timedOut = value;
  }
  
  const result = classifyReviewError({
    status: status ? parseInt(status, 10) : undefined,
    error,
    body,
    timedOut: timedOut === 'true',
  });
  
  console.log(JSON.stringify(result));
}
