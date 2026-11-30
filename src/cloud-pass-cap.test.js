'use strict';

// src/cloud-pass-cap.js: pure probe of whether a cloud lane has exhausted its
// implementation passes. No network, no process.env, no timers.
// Run: node --test src/cloud-pass-cap.test.js

const test = require('node:test');
const assert = require('node:assert/strict');
const { overCap } = require('./cloud-pass-cap.js');

test('under cap returns over: false', () => {
  const result = overCap({
    task: { draftAttempts: [{ implement: {} }, { implement: {} }] },
    lane: { cloud: true },
    env: {},
  });
  assert.equal(result.over, false);
  assert.equal(result.passes, 2);
  assert.equal(result.cap, 3);
});

test('at cap on cloud lane returns over: true', () => {
  const result = overCap({
    task: { draftAttempts: [{ implement: {} }, { implement: {} }, { implement: {} }] },
    lane: { cloud: true },
    env: {},
  });
  assert.equal(result.over, true);
  assert.equal(result.passes, 3);
  assert.equal(result.cap, 3);
});

test('local lane returns over: false even at cap', () => {
  const result = overCap({
    task: { draftAttempts: [{ implement: {} }, { implement: {} }, { implement: {} }] },
    lane: { cloud: false },
    env: {},
  });
  assert.equal(result.over, false);
  assert.equal(result.passes, 3);
  assert.equal(result.cap, 3);
});

test('setting 0 disables cap', () => {
  const result = overCap({
    task: { draftAttempts: [{ implement: {} }, { implement: {} }, { implement: {} }] },
    lane: { cloud: true },
    env: { AGENT_MANAGER_CLOUD_MAX_IMPLEMENT_PASSES: '0' },
  });
  assert.equal(result.over, false);
  assert.equal(result.passes, 3);
  assert.equal(result.cap, 0);
});

test('setting off disables cap (case-insensitive)', () => {
  const result = overCap({
    task: { draftAttempts: [{ implement: {} }, { implement: {} }, { implement: {} }] },
    lane: { cloud: true },
    env: { AGENT_MANAGER_CLOUD_MAX_IMPLEMENT_PASSES: 'OFF' },
  });
  assert.equal(result.over, false);
  assert.equal(result.passes, 3);
  assert.equal(result.cap, 0);
});

test('unset env var defaults to 3', () => {
  const result = overCap({
    task: { draftAttempts: [{ implement: {} }, { implement: {} }, { implement: {} }] },
    lane: { cloud: true },
    env: {},
  });
  assert.equal(result.over, true);
  assert.equal(result.passes, 3);
  assert.equal(result.cap, 3);
});

test('no draftAttempts gives passes: 0', () => {
  const result = overCap({
    task: {},
    lane: { cloud: true },
    env: {},
  });
  assert.equal(result.over, false);
  assert.equal(result.passes, 0);
  assert.equal(result.cap, 3);
});

test('empty draftAttempts gives passes: 0', () => {
  const result = overCap({
    task: { draftAttempts: [] },
    lane: { cloud: true },
    env: {},
  });
  assert.equal(result.over, false);
  assert.equal(result.passes, 0);
  assert.equal(result.cap, 3);
});
