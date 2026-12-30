'use strict';
const { test } = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

// Isolate environment: no real HOME or state, and no network use (classifier is pure).
process.env.HOME = fs.mkdtempSync(path.join(os.tmpdir(), 'review-endpoint-home-'));
process.env.XDG_STATE_HOME = fs.mkdtempSync(path.join(os.tmpdir(), 'review-endpoint-state-'));

const { classifyEndpointResponse, classifyReviewFailure, holdNote } = require('../src/review-call-failure.js');

const HTML_MARKER = 'ZQ-HTML-MARKER-7731';
const htmlBody = `<!DOCTYPE html><html><body><h1>Not Found</h1><p>${HTML_MARKER}</p></body></html>`;

test('404 with HTML body is endpoint-error; reason names status and endpoint; HTML absent from output', () => {
  const r = classifyEndpointResponse({ status: 404, endpoint: '/api/generate', contentType: 'text/html', body: htmlBody });
  assert.equal(r.kind, 'endpoint-error');
  assert.equal(r.status, 404);
  assert.ok(r.reason.includes('404'));
  assert.ok(r.reason.includes('/api/generate'));
  const serialised = JSON.stringify(r);
  assert.ok(!serialised.includes(HTML_MARKER));
  assert.ok(!serialised.includes('Not Found'));
});

test('lowercase "ollama http 404" message is classified as a 404 URL failure', () => {
  const c = classifyReviewFailure('review failed: ollama http 404', 'http://127.0.0.1:7449');
  assert.equal(c.counts, false);
  assert.equal(c.kind, 'url-not-model-server');
});

test('2xx HTML body never returns verdict', () => {
  const r = classifyEndpointResponse({ status: 200, endpoint: '/api/generate', contentType: 'text/html', body: htmlBody });
  assert.notEqual(r.kind, 'verdict');
  assert.equal(r.kind, 'endpoint-error');
  assert.ok(!JSON.stringify(r).includes(HTML_MARKER));
});

test('2xx JSON body returns verdict', () => {
  const r = classifyEndpointResponse({ status: 200, endpoint: '/api/generate', contentType: 'application/json', body: '{"response":"ok"}' });
  assert.deepEqual(r, { kind: 'verdict' });
});

test('non-404 HTTP error carrying model-not-found-like text still counts', () => {
  const c = classifyReviewFailure("review failed: Ollama HTTP 500: model 'qwen' not found", 'http://127.0.0.1:11434');
  assert.equal(c.counts, true);
  assert.equal(c.kind, 'other');
});

test('HTTP 404 that is not model-not-found is held, and the note names the URL', () => {
  const c = classifyReviewFailure('Ollama HTTP 404 Not Found', 'http://127.0.0.1:7449');
  assert.equal(c.counts, false);
  assert.equal(c.url, 'http://127.0.0.1:7449');
  const note = holdNote('Ollama HTTP 404 Not Found', 'http://127.0.0.1:7449');
  assert.ok(note.includes('http://127.0.0.1:7449'));
});

test('HTTP 404 that IS model-not-found counts', () => {
  const c = classifyReviewFailure("Ollama HTTP 404: model 'x' not found", 'http://127.0.0.1:11434');
  assert.equal(c.counts, true);
  assert.equal(holdNote("Ollama HTTP 404: model 'x' not found", 'http://127.0.0.1:11434'), '');
});

test('non-string reasonText never throws and counts', () => {
  for (const v of [undefined, null, 404, {}]) {
    assert.equal(classifyReviewFailure(v, 'http://u').counts, true);
    assert.equal(holdNote(v, 'http://u'), '');
  }
});

test('non-integer status that looks 2xx with a JSON body is not a verdict', () => {
  const r = classifyEndpointResponse({ status: 200.5, endpoint: '/api/generate', contentType: 'application/json', body: '{"response":"ok"}' });
  assert.equal(r.kind, 'endpoint-error');
});

test('404 and 500 with a JSON body are endpoint errors, not verdicts', () => {
  for (const status of [404, 500]) {
    const r = classifyEndpointResponse({ status, endpoint: '/api/generate', contentType: 'application/json', body: '{"error":"x"}' });
    assert.equal(r.kind, 'endpoint-error');
  }
});

test('reason states the byte length of a string body (UTF-8 bytes, not characters)', () => {
  const ascii = classifyEndpointResponse({ status: 404, endpoint: '/x', contentType: 'text/plain', body: 'abc' });
  assert.ok(ascii.reason.includes('3 bytes'), ascii.reason);
  const multi = classifyEndpointResponse({ status: 404, endpoint: '/x', contentType: 'text/plain', body: '\u00e9' });
  assert.ok(multi.reason.includes('2 bytes'), multi.reason);
});

test('reason reports 0 bytes when the body is not a string', () => {
  const r = classifyEndpointResponse({ status: 404, endpoint: '/x', contentType: 'text/plain' });
  assert.ok(r.reason.includes('0 bytes'), r.reason);
});
