'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { decideBranch, historyEvent, recordDismissal } = require('./branch-decide.js');

test('dismissed verdict without reason still dismisses (verdict check first)', () => {
  const task = { id: 't1', verdict: 'dismissed', reasonSnippet: 'valid reason text' };
  const r = decideBranch(task);
  assert.equal(r.shouldDismiss, true);
  assert.equal(r.reason, 'verdict-dismissed');
});

test('missing reasonSnippet dismisses even without verdict (reason check second)', () => {
  const task = { id: 't2', verdict: null, reasonSnippet: null };
  const r = decideBranch(task);
  assert.equal(r.shouldDismiss, true);
  assert.equal(r.reason, 'reason-insufficient');
});

test('valid verdict null with valid reason does NOT dismiss (the bug case)', () => {
  const task = { id: 't3', verdict: null, reasonSnippet: 'this is a valid reason' };
  const r = decideBranch(task);
  assert.equal(r.shouldDismiss, false);
  assert.equal(r.reason, null);
});

test('dismissed verdict with missing reason still dismisses (both conditions)', () => {
  const task = { id: 't4', verdict: 'dismissed', reasonSnippet: null };
  const r = decideBranch(task);
  assert.equal(r.shouldDismiss, true);
  assert.equal(r.reason, 'verdict-dismissed');
});

test('short reasonSnippet (< 10 chars) dismisses', () => {
  const task = { id: 't5', verdict: null, reasonSnippet: 'short' };
  const r = decideBranch(task);
  assert.equal(r.shouldDismiss, true);
  assert.equal(r.reason, 'reason-insufficient');
});

test('historyEvent produces correct shape', () => {
  const task = { id: 't6', verdict: 'dismissed', reasonSnippet: 'test' };
  const ev = historyEvent(task, 'dismissed', 'test', 'dismissal-recorded');
  assert.deepEqual(Object.keys(ev).sort(), ['reasonSnippet', 'taskId', 'timestamp', 'type', 'verdict']);
  assert.equal(ev.taskId, 't6');
  assert.equal(ev.verdict, 'dismissed');
  assert.equal(ev.type, 'dismissal-recorded');
  assert.equal(typeof ev.timestamp, 'string');
});

test('recordDismissal returns event and logged flag', () => {
  const task = { id: 't7', verdict: 'dismissed', reasonSnippet: 'test' };
  const r = recordDismissal(task, 'test-reason');
  assert.equal(r.logged, true);
  assert.equal(r.event.taskId, 't7');
  assert.equal(r.event.type, 'dismissal-recorded');
});

test('no combined verdict&&reasonSnippet or verdict||reasonSnippet clauses', () => {
  // This test verifies the fix: the implementation uses separate if blocks
  const src = require('fs').readFileSync(require('path').join(__dirname, 'branch-decide.js'), 'utf8');
  assert.doesNotMatch(src, /verdict.*&&.*reasonSnippet/);
  assert.doesNotMatch(src, /verdict.*\|\|.*reasonSnippet/);
});
