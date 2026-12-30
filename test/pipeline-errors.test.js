'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const e = require('../src/pipeline-errors.js');

test('KINDS is the closed set of four kinds', () => {
  assert.deepEqual([...e.KINDS], ['not-found', 'conflict', 'invalid-request', 'service-unavailable']);
  assert.ok(Object.isFrozen(e.KINDS));
});

test('each class has a fixed kind and typed context', () => {
  assert.equal(new e.NotFoundError({ resource: 'task-1' }).context.resource, 'task-1');
  assert.equal(new e.ConflictError({ resource: 'b' }).kind, 'conflict');
  assert.equal(new e.InvalidRequestError({ requestID: 'x' }).context.requestID, 'x');
  const su = new e.ServiceUnavailableError({ service: 'ollama', sessionID: 's1' });
  assert.equal(su.kind, 'service-unavailable');
  assert.equal(su.context.sessionID, 's1');
  assert.ok(su instanceof Error);
});

test('only service-unavailable requeues', () => {
  assert.equal(e.retryDecision(new e.ServiceUnavailableError()), 'requeue');
  assert.equal(e.retryDecision(new e.InvalidRequestError({ requestID: 'x' })), 'fail');
  assert.equal(e.retryDecision(new e.ConflictError()), 'fail');
  assert.equal(e.retryDecision(new e.NotFoundError()), 'fail');
});

test('decision is fixed by kind; a forged retryable flag is ignored', () => {
  assert.equal(e.retryDecision({ kind: 'service-unavailable', retryable: false }), 'requeue');
  assert.equal(e.retryDecision({ kind: 'invalid-request', retryable: true }), 'fail');
  assert.equal(e.retryDecision({ kind: 'bogus' }), 'fail');
  assert.equal(e.retryDecision(null), 'fail');
});

test('fromLocalModelFailure: outages and rate limits are transient', () => {
  for (const msg of ['down', 'Ollama HTTP 503: busy', 'HTTP 429 rate limited', 'OLLAMA_TIMEOUT', 'ECONNREFUSED']) {
    assert.equal(e.retryDecision(e.fromLocalModelFailure(new Error(msg))), 'requeue', msg);
  }
});

test('fromLocalModelFailure: explicit 4xx client errors are permanent', () => {
  assert.equal(e.fromLocalModelFailure(new Error('Ollama HTTP 400: bad')).kind, 'invalid-request');
  assert.equal(e.fromLocalModelFailure(new Error('HTTP 404 model')).kind, 'not-found');
  assert.equal(e.fromLocalModelFailure(new Error('HTTP 409')).kind, 'conflict');
});

test('fromLocalModelFailure passes an already-classified error through', () => {
  const c = new e.ConflictError({ resource: 'r' });
  assert.equal(e.fromLocalModelFailure(c), c);
});
