'use strict';
require('./test-tmp-cleanup');   // removes the temp folders this file makes (src/test-tmp-cleanup.js)

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
// The verifier and checker run tests with agent-manager.env: the real machine-wide list must never be read or written by a test run.
delete process.env.AGENT_MANAGER_CRITICAL_STATE_DIR;
const { setCritical, readCriticalList } = require('./critical-state.js');

const dir = () => fs.mkdtempSync(path.join(os.tmpdir(), 'critical-spike-'));
const spike = (id, type = 'task') => ({ type, id, setBy: 'load-spike-trigger' });

test('the load-spike trigger may mark a task critical', () => {
  const d = dir();
  assert.equal(setCritical(spike('t1'), d).ok, true);
  assert.deepEqual(readCriticalList(d).map((i) => i.id), ['t1']);
});

test('the load-spike exception is for tasks only: a feature is recorded as a suggestion', () => {
  const d = dir();
  const out = setCritical(spike('some-feature', 'feature'), d);
  assert.equal(out.suggested, true);
  assert.deepEqual(readCriticalList(d), []);
});

test('the five-item limit applies to the load-spike trigger too', () => {
  const d = dir();
  for (const id of ['t1', 't2', 't3', 't4', 't5']) assert.equal(setCritical(spike(id), d).ok, true);
  const out = setCritical(spike('t6'), d);
  assert.equal(out.ok, false);
  assert.equal(readCriticalList(d).length, 5);
});

test('another session still only suggests', () => {
  const d = dir();
  assert.equal(setCritical({ type: 'task', id: 't1', setBy: 'claude-code-session' }, d).suggested, true);
  assert.deepEqual(readCriticalList(d), []);
});
