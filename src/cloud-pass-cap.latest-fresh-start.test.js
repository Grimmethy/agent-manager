'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { latestFreshStart, overCap, countImplementPasses, parseCap, ENV_VAR, DEFAULT_CAP } = require('./cloud-pass-cap.js');

const BULK = 'Task re-grounded by the overseer after the 2026-12 sweep.';

test('latestFreshStart is exported and the other exports are unchanged', () => {
  assert.equal(typeof latestFreshStart, 'function');
  assert.equal(typeof overCap, 'function');
  assert.equal(typeof countImplementPasses, 'function');
  assert.equal(typeof parseCap, 'function');
  assert.equal(ENV_VAR, 'AGENT_MANAGER_CLOUD_MAX_IMPLEMENT_PASSES');
  assert.equal(DEFAULT_CAP, 3);
});

test('latestFreshStart returns null with no history', () => {
  assert.equal(latestFreshStart({ id: 't' }), null);
  assert.equal(latestFreshStart({ id: 't', history: [] }), null);
  assert.equal(latestFreshStart(null), null);
});

test('latestFreshStart ignores a bulk cause-fixed note', () => {
  const task = { id: 't', history: [{ stage: 'needs-clarification-cause-fixed', at: '2026-12-10T00:00:00.000Z', detail: BULK }] };
  assert.equal(latestFreshStart(task), null);
});

test('latestFreshStart returns the newer of two real fresh-stage times', () => {
  const older = '2026-12-10T12:00:00.000Z';
  const newer = '2026-12-15T09:30:00.000Z';
  const task = {
    id: 't',
    history: [
      { stage: 'needs-clarification-resolved', at: older, detail: 'Answered.' },
      { stage: 'needs-clarification-cause-fixed', at: newer, detail: 'Cause fixed.' },
    ],
  };
  assert.equal(latestFreshStart(task), Date.parse(newer));
});
