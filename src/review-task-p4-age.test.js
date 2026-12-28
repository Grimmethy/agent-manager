'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { P4_REASON } = require('./plan-principles.js');
// review-task.js reads AGENT_MANAGER_REPO_ROOT when it loads; point it at a throwaway folder for this fixture-only test.
const { planP4Gate } = (() => {
  if (!process.env.AGENT_MANAGER_REPO_ROOT) process.env.AGENT_MANAGER_REPO_ROOT = fs.mkdtempSync(path.join(os.tmpdir(), 'p4-age-root-'));
  return require('./review-task.js');
})();

const FIXTURE = '## P-4 Failure states\nPlan question: list the failure states this change adds and the response to each.\n';
const PLAN_NO_EVENT = '## Principles\nP-4: disk full -> goes to the task owner\n\nCRITERIA:\n- x\n';

function withPrinciples(fn) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'p4-age-'));
  try {
    const file = path.join(dir, 'SKILL.md');
    fs.writeFileSync(file, FIXTURE);
    return fn({ repoRoot: dir, env: { AGENT_MANAGER_PRINCIPLES_PATH: file } });
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

function advisoryRows(task) {
  return task.history.filter((h) => h.stage === 'advisory');
}

test('an older draft failing P-4 is not refused and gets one advisory row', () => withPrinciples((ctx) => {
  const task = { planResponse: PLAN_NO_EVENT, history: [{ stage: 'draft-done', at: '2026-12-26T12:00:00.000Z' }] };
  assert.equal(planP4Gate(task, ctx), null);
  assert.equal(advisoryRows(task).length, 1);
}));

test('a draft made exactly at the cutover moment is still refused', () => withPrinciples((ctx) => {
  const task = { planResponse: PLAN_NO_EVENT, history: [{ stage: 'plan-done', at: '2026-12-27T01:50:19.000Z' }] };
  assert.deepEqual(planP4Gate(task, ctx), { ok: false, reason: P4_REASON });
  assert.equal(advisoryRows(task).length, 0);
}));

test('a draft made after the cutover moment is still refused', () => withPrinciples((ctx) => {
  const task = { planResponse: PLAN_NO_EVENT, history: [{ stage: 'node-draft-received', at: '2026-12-27T01:50:20Z' }] };
  assert.deepEqual(planP4Gate(task, ctx), { ok: false, reason: P4_REASON });
  assert.equal(advisoryRows(task).length, 0);
}));

test('a task with no draft-made history entry is still refused', () => withPrinciples((ctx) => {
  const task = { planResponse: PLAN_NO_EVENT, history: [{ stage: 'review-started', at: '2026-12-20T00:00:00Z' }] };
  assert.deepEqual(planP4Gate(task, ctx), { ok: false, reason: P4_REASON });
  assert.equal(advisoryRows(task).length, 0);
}));

test('a newest draft-made entry with an unparseable time is still refused', () => withPrinciples((ctx) => {
  const task = {
    planResponse: PLAN_NO_EVENT,
    history: [{ stage: 'plan-done', at: '2026-12-01T00:00:00Z' }, { stage: 'draft-done', at: 'not-a-time' }],
  };
  assert.deepEqual(planP4Gate(task, ctx), { ok: false, reason: P4_REASON });
  assert.equal(advisoryRows(task).length, 0);
}));
