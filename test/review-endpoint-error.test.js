'use strict';
const { test } = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

// Isolate environment: no real HOME or state, and no network use (classifier is pure).
process.env.HOME = fs.mkdtempSync(path.join(os.tmpdir(), 'review-endpoint-home-'));
process.env.XDG_STATE_HOME = fs.mkdtempSync(path.join(os.tmpdir(), 'review-endpoint-state-'));

const { classifyEndpointResponse, classifyReviewFailure } = require('../src/review-call-failure.js');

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
