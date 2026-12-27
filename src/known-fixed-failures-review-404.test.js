'use strict';

// known-fixed-failures.js entry 'review-404-from-non-model-url': re-admits tasks blocked because their reviewer (started from a script lane) called a URL that
// is not a model server and every vote answered 'Ollama HTTP 404'. A 500 or Ollama's own model-not-found 404 is a real failure and is NOT re-admitted.
// Run: node --test src/known-fixed-failures-review-404.test.js

const test = require('node:test');
const assert = require('node:assert/strict');
const { KNOWN_FIXED, entryAppliesToScope } = require('./known-fixed-failures.js');

const entry = KNOWN_FIXED.find((e) => e.id === 'review-404-from-non-model-url');
const blocked = (most) => ({ blockedStage: 'review', blockedReason: `review call failed 5 times in a row (most recent: ${most}) -- giving up rather than retrying every tick forever` });

test('the entry is registered for parked tasks', () => {
  assert.ok(entry, 'entry registered');
  assert.deepEqual(entry.dirs, ['blocked', 'needs-clarification']);
  assert.equal(entryAppliesToScope(entry, 'parked'), true);
});

test('matches the recorded 404 block (JSON body from the dashboard, HTML body from the broker)', () => {
  assert.equal(entry.applies(blocked('{"succeeded":false,"reason":"Ollama HTTP 404: {\\"description\\":\\"The requested URL was not found on the server. If you entered the URL manually please check your spelling and try again.\\"}\\n"}')), true);
  assert.equal(entry.applies(blocked('{"succeeded":false,"reason":"Ollama HTTP 404: <!doctype html><title>404 Not Found</title>"}')), true);
});

test('does not match a 500, a model-not-found 404, or a 404 outside a review-failure block', () => {
  assert.equal(entry.applies(blocked('{"succeeded":false,"reason":"Ollama HTTP 500: internal"}')), false);
  assert.equal(entry.applies(blocked('{"succeeded":false,"reason":"Ollama HTTP 404: {\\"error\\":\\"model \'qwen3:32b\' not found, try pulling it first\\"}"}')), false);
  assert.equal(entry.applies({ blockedReason: 'draft call failed: Ollama HTTP 404: page not found' }), false);
  assert.equal(entry.applies({}), false);
});
