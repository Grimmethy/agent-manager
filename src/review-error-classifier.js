'use strict';

// Review error classifier: takes a raw review failure description and returns a structured
// classification so the caller can decide how to handle it. Never throws -- always returns a
// result object.
//
// Classifications:
//   'infra-outage'   -- external service unreachable (5xx, ECONNREFUSED, DNS, timeout, empty
//                       response from a process that should have produced output). Retriable
//                       with backoff and health check.
//   'non-transient'  -- the review call itself returned a meaningful error (4xx, auth failure,
//                       oversized input, config problem, empty approval decision). NOT retriable
//                       as an outage; record and move on.
//   'timeout'        -- the call timed out waiting for the model to respond. Retriable as
//                       infra-outage but with explicit timeout classification.
//   'unknown'        -- anything else. Treated as infra-outage by default (fail open: a real
//                       outage is more likely than a silent content error).
//
// Inputs:
//   { statusCode, errorMessage, responseBody, timedOut }
//   -- all optional; any can be undefined. errorMessage is the raw stderr/stdout text from the
//     review call (what currently ends up in the "most recent: )" field).
//
// Outputs:
//   { classification, cause, message, isRetriable }
//   -- classification: one of the four above
//   -- cause: short machine-readable tag (e.g. 'econnrefused', 'auth-failure', 'oversized-input')
//   -- message: human-readable description suitable for task history
//   -- isRetriable: true only for infra-outage and timeout

function classify({ statusCode, errorMessage, responseBody, timedOut }) {
  const result = {
    classification: 'unknown',
    cause: 'unknown',
    message: 'review call failed',
    isRetriable: false,
  };

  // 1. Timeout wins: if we know it timed out, classify explicitly.
  if (timedOut === true) {
    result.classification = 'timeout';
    result.cause = 'timeout';
    result.message = 'review call timed out waiting for response';
    result.isRetriable = true;
    return result;
  }

  // 2. HTTP status code is the strongest signal.
  if (typeof statusCode === 'number') {
    if (statusCode >= 500 && statusCode < 600) {
      result.classification = 'infra-outage';
      result.cause = `http-${statusCode}`;
      result.message = `review service returned HTTP ${statusCode}`;
      result.isRetriable = true;
      return result;
    }
    if (statusCode >= 400 && statusCode < 500) {
      result.classification = 'non-transient';
      if (statusCode === 401 || statusCode === 403) {
        result.cause = 'auth-failure';
        result.message = `review service rejected request (HTTP ${statusCode}): authentication or authorization failure`;
      } else if (statusCode === 413) {
        result.cause = 'oversized-input';
        result.message = `review service rejected request (HTTP 413): input too large`;
      } else if (statusCode === 400) {
        result.cause = 'bad-request';
        result.message = `review service rejected request (HTTP 400): bad request`;
      } else {
        result.cause = `http-${statusCode}`;
        result.message = `review service returned HTTP ${statusCode}: non-transient client error`;
      }
      return result;
    }
  }

  // 3. Network-level errors (no HTTP response).
  const errorText = (errorMessage || '').toLowerCase();
  const responseText = (responseBody || '').toLowerCase();
  const combined = errorText + ' ' + responseText;

  if (combined.includes('econnrefused') || combined.includes('connection refused')) {
    result.classification = 'infra-outage';
    result.cause = 'econnrefused';
    result.message = 'review service connection refused (not running or crashed)';
    result.isRetriable = true;
    return result;
  }

  if (combined.includes('etimedout') || combined.includes('timed out') || combined.includes('deadline exceeded')) {
    result.classification = 'timeout';
    result.cause = 'timeout';
    result.message = 'review call timed out waiting for response';
    result.isRetriable = true;
    return result;
  }

  if (combined.includes('ehostunreach') || combined.includes('enetunreach')) {
    result.classification = 'infra-outage';
    result.cause = 'network-unreachable';
    result.message = 'review service network unreachable';
    result.isRetriable = true;
    return result;
  }

  if (combined.includes('eai_again') || combined.includes('enotfound') || combined.includes('dns') || combined.includes('getaddrinfo')) {
    result.classification = 'infra-outage';
    result.cause = 'dns-failure';
    result.message = 'review service DNS resolution failed';
    result.isRetriable = true;
    return result;
  }

  if (combined.includes('econnreset') || combined.includes('ePIPE') || combined.includes('socket hang up') || combined.includes('fetch failed') || combined.includes('bad gateway') || combined.includes('service unavailable') || combined.includes('model ') || combined.includes('not found')) {
    result.classification = 'infra-outage';
    result.cause = 'service-disruption';
    result.message = 'review service disrupted (connection reset, pipe error, or model not found)';
    result.isRetriable = true;
    return result;
  }

  // 4. Empty response: a review call that produces no output at all. This is strong evidence
  //    of an external kill/crash (the process was killed before writing any output), not a
  //    content failure. Treat as infra-outage.
  if (!errorMessage && !responseBody) {
    result.classification = 'infra-outage';
    result.cause = 'empty-response';
    result.message = 'review call produced no output (process killed or crashed before writing response)';
    result.isRetriable = true;
    return result;
  }

  // 5. Fall through: unknown error. Fail open as infra-outage (a real outage is more likely
  //    than a silent content error that produces no structured signal).
  if (combined.includes('timed out') || combined.includes('timeout')) {
    result.classification = 'timeout';
    result.cause = 'timeout';
    result.message = 'review call timed out (detected in error text)';
    result.isRetriable = true;
    return result;
  }

  // Default: unknown, not retriable. A real operator will need to inspect this.
  result.classification = 'unknown';
  result.cause = 'unclassified';
  result.message = errorMessage || 'review call failed with unclassified error';
  return result;
}

module.exports = { classify };

// CLI interface for use by shell scripts
if (require.main === module) {
  const args = process.argv.slice(2);
  if (args[0] !== 'classify') {
    console.error('Usage: node review-error-classifier.js classify --status-code <N> --error-message <text> --response-body <text> --timed-out <true|false>');
    process.exit(1);
  }
  
  let statusCode = '';
  let errorMessage = '';
  let responseBody = '';
  let timedOut = 'false';
  
  for (let i = 1; i < args.length; i += 2) {
    const key = args[i];
    const value = args[i + 1];
    if (key === '--status-code') statusCode = value;
    else if (key === '--error-message') errorMessage = value;
    else if (key === '--response-body') responseBody = value;
    else if (key === '--timed-out') timedOut = value;
  }
  
  const result = classify({
    statusCode: statusCode ? parseInt(statusCode, 10) : undefined,
    errorMessage,
    responseBody,
    timedOut: timedOut === 'true',
  });
  
  console.log(JSON.stringify(result));
}
