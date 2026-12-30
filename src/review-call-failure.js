'use strict';

// review-call-failure.js -- decides whether a FAILED review call counts against the task (reviewFailureCount -> blocked after 5) or is held.
//
// Why (2026-12-19): the script lanes worker-tuner / worker-uiconf ran reviews with an OLLAMA_URL that is not a model server (GPU broker :7449 answers an
// HTML 404, the dashboard :7420 a JSON 404). Every vote failed 'Ollama HTTP 404', and after 5 the task was blocked ('review call failed 5 times in a row')
// although nothing was wrong with the work. A 404 from the model URL that is NOT Ollama's own "model ... not found" says the URL is wrong, not the task:
// the runner (scripts/review-runner.sh) then leaves the item in queue/review/, does not count it, and logs the URL so the misconfiguration is visible.
// A real missing model (404 "model 'x' not found") and every other failure (500, timeouts, ...) keep counting exactly as before.
//
// CLI (used by scripts/review-runner.sh once per failed review call, no poll):
//   printf '%s' "$review_result" | node src/review-call-failure.js classify --url "$OLLAMA_URL"
// prints ONE log note and exits 0 when the failure is held; prints nothing (exit 0) when it counts. Any crash prints nothing, so the runner counts: today's behaviour.

const HTTP_404_RE = /Ollama HTTP 404\b/i;
const MODEL_NOT_FOUND_RE = /\bmodel\b[^\n]{0,160}\bnot found\b|\btry pulling\b/i;

// { counts: false, kind: 'url-not-model-server', url } for a 404 that is not a missing model; { counts: true, kind: 'other' } for anything else. Pure.
function classifyReviewFailure(reasonText, url) {
  const t = typeof reasonText === 'string' ? reasonText : '';
  if (HTTP_404_RE.test(t) && !MODEL_NOT_FOUND_RE.test(t)) return { counts: false, kind: 'url-not-model-server', url: url || '' };
  return { counts: true, kind: 'other' };
}

// The log note for a held failure (names the URL), or '' when the failure counts.
function holdNote(reasonText, url) {
  const c = classifyReviewFailure(reasonText, url);
  if (c.counts) return '';
  return `review call to ${c.url || '(OLLAMA_URL unset)'} answered HTTP 404 (not a model server) -- task left in review, failure not counted`;
}

// true when the text parses as JSON (used for the 2xx check). Never throws.
function isJsonText(body) {
  if (typeof body !== 'string') return false;
  try { JSON.parse(body); return true; } catch (_) { return false; }
}

// { kind: 'verdict' } for a 2xx JSON body; otherwise { kind: 'endpoint-error', status, endpoint, reason }.
// Pure. The body text is never copied into the result; only its byte length appears in reason.
function classifyEndpointResponse({ status, endpoint, contentType, body } = {}) {
  const code = Number(status);
  const is2xx = Number.isInteger(code) && code >= 200 && code <= 299;
  if (is2xx && isJsonText(body)) return { kind: 'verdict' };
  const ep = endpoint == null ? '' : String(endpoint);
  const ct = contentType == null ? '' : String(contentType);
  const bodyLength = typeof body === 'string' ? Buffer.byteLength(body, 'utf8') : 0;
  return { kind: 'endpoint-error', status, endpoint: ep, reason: `review endpoint ${ep} returned HTTP ${status} (${ct}, ${bodyLength} bytes)` };
}

module.exports = { classifyReviewFailure, holdNote, HTTP_404_RE, MODEL_NOT_FOUND_RE, classifyEndpointResponse };

if (require.main === module) {
  try {
    const args = process.argv.slice(2);
    if (args[0] === 'classify-endpoint') {
      // prints the classification as JSON; never prints the body
      process.stdout.write(`${JSON.stringify(classifyEndpointResponse(JSON.parse(require('fs').readFileSync(0, 'utf8'))))}\n`);
      return;
    }
    if (args[0] !== 'classify') process.exit(0);
    const i = args.indexOf('--url');
    const url = i >= 0 ? (args[i + 1] || '') : '';
    const reason = require('fs').readFileSync(0, 'utf8');
    const note = holdNote(reason, url);
    if (note) process.stdout.write(`${note}\n`);
  } catch (_) { /* print nothing: the runner counts the failure as it always did */ }
}
