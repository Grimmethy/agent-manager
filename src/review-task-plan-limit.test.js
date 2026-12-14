'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
// review-task.js calls getConfig() at load, which needs the consumer repo root; point it at this checkout.
if (!process.env.AGENT_MANAGER_REPO_ROOT) process.env.AGENT_MANAGER_REPO_ROOT = require('node:path').resolve(__dirname, '..');
const { detectPlanLimit } = require('./review-task.js');

const FUTURE = '2099-01-01T00:00:00Z';

test('(a) 429 plan-limit with a future ISO resetsAt returns the plan-limit shape', () => {
  const err = new Error(`Ollama HTTP 429: {"error":"plan-limit","message":"limit","resetsAt":"${FUTURE}","window":"five-hour"}`);
  assert.deepEqual(detectPlanLimit(err), { limited: true, resetsAt: new Date(FUTURE).toISOString() });
});

test('(b) 429 plan-limit with a non-ISO or missing resetsAt returns resetsAt: null', () => {
  const verbatim = new Error('Ollama HTTP 429: {"error":"plan-limit","resetsAt":"next tuesday"}');
  assert.deepEqual(detectPlanLimit(verbatim), { limited: true, resetsAt: null });
  const missing = new Error('Ollama HTTP 429: {"error":"plan-limit"}');
  assert.deepEqual(detectPlanLimit(missing), { limited: true, resetsAt: null });
});

test('(c) a non-429 error is not a plan-limit', () => {
  const err = new Error('Ollama HTTP 500: {"error":"plan-limit","resetsAt":"' + FUTURE + '"}');
  assert.deepEqual(detectPlanLimit(err), { limited: false });
  assert.deepEqual(detectPlanLimit(new Error('socket hang up')), { limited: false });
});

test('(d) a 429 with a non-plan-limit body is not a plan-limit', () => {
  const err = new Error('Ollama HTTP 429: {"error":"hourly token budget reached","resetsInSec":166}');
  assert.deepEqual(detectPlanLimit(err), { limited: false });
  assert.deepEqual(detectPlanLimit(new Error('Ollama HTTP 429: too many requests')), { limited: false });
});
