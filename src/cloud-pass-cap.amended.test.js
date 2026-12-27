'use strict';

// An 'amended' history entry (written by python/dashboard/routes/task_amend.py _apply_amendment) is a fresh start when it has a readable time;
// an amend with no time is ignored. overCap shares latestFreshStart, so an amend also resets the cloud pass count.
// node:test and node:assert, fixed timestamps, no I/O.

const { test } = require('node:test');
const assert = require('node:assert/strict');
const { latestFreshStart, overCap } = require('./cloud-pass-cap.js');

const T1 = '2026-12-25T06:00:00Z';
const T2 = '2026-12-25T06:10:00Z';
const T3 = '2026-12-25T06:20:00Z';

test('an amended entry with a readable time is a fresh start', () => {
  const task = { history: [{ stage: 'amended', at: T2, reason: 'fix facts', files: null, from: 'blocked' }] };
  assert.equal(latestFreshStart(task), Date.parse(T2));
});

test('an amended entry with no readable time is ignored', () => {
  const task = { history: [{ stage: 'amended', reason: 'fix facts', files: null }] };
  assert.equal(latestFreshStart(task), null);
});

test('overCap counts only implement passes after an amend', () => {
  const task = {
    history: [{ stage: 'amended', at: T2, reason: 'fix facts' }],
    draftAttempts: [{ implement: true, at: T1 }, { implement: true, at: T3 }],
  };
  const r = overCap({ task, lane: { cloud: true }, env: { AGENT_MANAGER_CLOUD_MAX_IMPLEMENT_PASSES: '2' } });
  assert.equal(r.passes, 1);
  assert.equal(r.over, false);
});
