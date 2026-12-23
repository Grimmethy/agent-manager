'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');

// config.js (loaded by local-draft.js) refuses to load without a repo root.
if (!process.env.AGENT_MANAGER_REPO_ROOT) {
  process.env.AGENT_MANAGER_REPO_ROOT = fs.mkdtempSync(path.join(os.tmpdir(), 'p2-readmit-'));
}
const { readmitP2ParkedTask } = require('./local-draft.js');

const P2_TEXT = 'P-2 No new non-Rust modules: diff introduces new non-Rust module';

function parkedTask(extra = {}) {
  return {
    id: 't1',
    status: 'needs-clarification',
    localRejectCount: 2,
    blockedReason: P2_TEXT,
    needsClarification: { reason: 'review-exhausted', openQuestions: `Could not pass review: ${P2_TEXT}` },
    history: [{ stage: 'needs-clarification', at: '2026-12-20T00:00:00Z', detail: 'escalated' }],
    ...extra,
  };
}

const events = (t) => t.history.filter((h) => h.stage === 'p2-readmitted');

test('a task parked by the P-2 rejection is re-queued once and gets one p2-readmitted event', () => {
  const t = parkedTask();
  assert.equal(readmitP2ParkedTask(t), true);
  assert.equal(t.status, 'pending');
  assert.equal(t.needsClarification, undefined);
  assert.equal(t.localRejectCount, undefined);
  assert.equal(events(t).length, 1);
});

test('a second pick-up adds no event and changes nothing', () => {
  const t = parkedTask();
  readmitP2ParkedTask(t);
  t.status = 'needs-clarification';
  t.needsClarification = { reason: 'review-exhausted', openQuestions: P2_TEXT };
  const before = JSON.stringify(t);
  assert.equal(readmitP2ParkedTask(t), false);
  assert.equal(JSON.stringify(t), before);
  assert.equal(events(t).length, 1);
});

test('a parked task without a P-2 rejection is untouched', () => {
  const t = parkedTask({
    blockedReason: 'P-1 poll loop',
    needsClarification: { reason: 'design-decision', openQuestions: 'which approach?' },
  });
  const before = JSON.stringify(t);
  assert.equal(readmitP2ParkedTask(t), false);
  assert.equal(JSON.stringify(t), before);
});

test('a task that was never parked is untouched even if it names P-2', () => {
  const t = { id: 't2', status: 'pending', blockedReason: P2_TEXT, history: [] };
  const before = JSON.stringify(t);
  assert.equal(readmitP2ParkedTask(t), false);
  assert.equal(JSON.stringify(t), before);
});

test('re-admission reads only the task, never the queue directory', () => {
  const orig = fs.readdirSync;
  fs.readdirSync = () => { throw new Error('queue listing is not allowed'); };
  try {
    assert.equal(readmitP2ParkedTask(parkedTask()), true);
  } finally {
    fs.readdirSync = orig;
  }
});
