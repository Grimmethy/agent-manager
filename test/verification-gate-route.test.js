'use strict';

// Tests for src/lib/verification-gate-route.js: buildGateSummary and classifyExecutedVerificationFailure.

const test = require('node:test');
const assert = require('node:assert/strict');
const { buildGateSummary, classifyExecutedVerificationFailure } = require('../src/lib/verification-gate-route.js');

test('buildGateSummary: returns empty string when no failures', () => {
  const ev = { status: 'passed', tests: { ran: ['a.test.js'], passed: true, failures: [] }, commands: [], reasons: [] };
  const summary = buildGateSummary(ev);
  assert.ok(summary.includes('Deterministic gate'));
  assert.ok(!summary.includes('[object Object]'));
});

test('buildGateSummary: renders test names from object failures', () => {
  const ev = {
    status: 'failed',
    tests: {
      ran: ['a.test.js'],
      passed: false,
      failures: [{ name: 'test-foo', message: 'expected true got false', file: 'src/a.js' }],
    },
    commands: [],
    reasons: [],
  };
  const summary = buildGateSummary(ev);
  assert.ok(summary.includes('test-foo'));
  assert.ok(summary.includes('expected true got false'));
  assert.ok(!summary.includes('[object Object]'));
});

test('buildGateSummary: renders string failures as test names', () => {
  const ev = {
    status: 'failed',
    tests: {
      ran: ['a.test.js'],
      passed: false,
      failures: ['test-bar: assertion failed'],
    },
    commands: [],
    reasons: [],
  };
  const summary = buildGateSummary(ev);
  assert.ok(summary.includes('test-bar'));
  assert.ok(!summary.includes('[object Object]'));
});

test('buildGateSummary: caps failures at 5 entries', () => {
  const failures = [];
  for (let i = 0; i < 10; i++) {
    failures.push({ name: `test-${i}`, message: `failure ${i}` });
  }
  const ev = {
    status: 'failed',
    tests: { ran: ['a.test.js'], passed: false, failures },
    commands: [],
    reasons: [],
  };
  const summary = buildGateSummary(ev);
  // Should contain first 5 test names
  assert.ok(summary.includes('test-0'));
  assert.ok(summary.includes('test-4'));
  // Should NOT contain test-5 through test-9
  assert.ok(!summary.includes('test-5'));
  assert.ok(!summary.includes('test-9'));
});

test('classifyExecutedVerificationFailure: returns correct classification for test failures', () => {
  const ev = {
    status: 'failed',
    tests: {
      ran: ['a.test.js'],
      passed: false,
      failures: [{ name: 'test-foo', message: 'expected true got false' }],
    },
    commands: [],
  };
  assert.equal(classifyExecutedVerificationFailure(ev), 'test-failure');
});

test('classifyExecutedVerificationFailure: returns command-contradiction for contradicted commands', () => {
  const ev = {
    status: 'failed',
    tests: { ran: [], passed: true, failures: [] },
    commands: [{ criterion: 'syntax', command: 'node --check a.js', outcome: 'contradicted', exitCode: 1 }],
  };
  assert.equal(classifyExecutedVerificationFailure(ev), 'command-contradiction');
});

test('classifyExecutedVerificationFailure: returns test-pinning for blocked tests', () => {
  const ev = {
    status: 'failed',
    tests: { ran: [], passed: true, failures: [] },
    commands: [],
    blockedTests: ['test-a', 'test-b'],
  };
  assert.equal(classifyExecutedVerificationFailure(ev), 'test-pinning');
});

test('classifyExecutedVerificationFailure: returns other for unknown failures', () => {
  const ev = { status: 'failed', tests: { ran: [], passed: false, failures: [] }, commands: [], reasons: ['some reason'] };
  assert.equal(classifyExecutedVerificationFailure(ev), 'other');
});
