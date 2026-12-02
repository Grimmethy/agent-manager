'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { precheckPatch } = require('./verification-patch-precheck.js');

test('empty diff returns patch-empty and never calls the check', () => {
  let calls = 0;
  const r = precheckPatch({ diff: '   \n', worktree: '/tmp/wt', deps: { check: () => { calls += 1; return { ok: true }; } } });
  assert.equal(r.kind, 'patch-empty');
  assert.equal(calls, 0);
});

test('a diff that fails the apply check returns patch-apply-failed', () => {
  const r = precheckPatch({ diff: 'diff --git a/x b/x', worktree: '/tmp/wt', deps: { check: () => ({ ok: false, reason: 'patch does not apply' }) } });
  assert.equal(r.kind, 'patch-apply-failed');
  assert.match(r.detail, /patch does not apply/);
});

test('a valid diff returns ok', () => {
  const r = precheckPatch({ diff: 'diff --git a/x b/x', worktree: '/tmp/wt', deps: { check: () => ({ ok: true }) } });
  assert.equal(r.kind, 'ok');
});
