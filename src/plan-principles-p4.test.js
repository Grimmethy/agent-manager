'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { checkP4, P4_REASON, readPrinciples, enforcePrinciples } = require('./plan-principles.js');
// review-task.js reads AGENT_MANAGER_REPO_ROOT when it loads; point it at a throwaway folder for this fixture-only test.
const { planP4Gate } = (() => {
  if (!process.env.AGENT_MANAGER_REPO_ROOT) process.env.AGENT_MANAGER_REPO_ROOT = fs.mkdtempSync(path.join(os.tmpdir(), 'p4-review-root-'));
  return require('./review-task.js');
})();

const FIXTURE = '## P-4 Failure states\nPlan question: list the failure states this change adds and the response to each.\n';
const PLAN_OK = '## Principles\nP-4: disk full -> caught by writeQueue error event, goes to the task owner; bad hub label -> caught by read_task lookup, goes to the planner\n\nCRITERIA:\n- x\n';
const PLAN_NO_EVENT = '## Principles\nP-4: disk full -> goes to the task owner\n\nCRITERIA:\n- x\n';
const PLAN_NO_ROLE = '## Principles\nP-4: disk full -> caught by writeQueue error event\n\nCRITERIA:\n- x\n';
const PLAN_NONE = '## Principles\nP-4: no new failure state: only a comment changes\n\nCRITERIA:\n- x\n';

async function withDir(fn) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'p4-check-'));
  try {
    return await fn(dir);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

function sink() {
  const events = [];
  return { events, appendHistoryEvent: (task, kind, detail) => events.push([kind, detail]) };
}

test('checkP4 passes a failure line that names an event and a role', () => {
  assert.deepEqual(checkP4(PLAN_OK), { ok: true, reason: null });
});

test('checkP4 fails a failure line with no catching event', () => {
  assert.deepEqual(checkP4(PLAN_NO_EVENT), { ok: false, reason: P4_REASON });
});

test('checkP4 fails a failure line with no responding role', () => {
  assert.deepEqual(checkP4(PLAN_NO_ROLE), { ok: false, reason: P4_REASON });
});

test('checkP4 passes a plan that adds no failure state', () => {
  assert.deepEqual(checkP4(PLAN_NONE), { ok: true, reason: null });
});

test('checkP4 passes a plan with no P-4 line', () => {
  assert.deepEqual(checkP4('## Principles\nP-5: shows in task card\n\nCRITERIA:\n- x\n'), { ok: true, reason: null });
});

test('a plan line missing its catching event is sent back, then held', async () => {
  await withDir(async (dir) => {
    const file = path.join(dir, 'SKILL.md');
    fs.writeFileSync(file, FIXTURE);
    const loaded = readPrinciples({ repoRoot: dir, env: { AGENT_MANAGER_PRINCIPLES_PATH: file }, homeDir: dir });
    assert.equal(loaded.problem, undefined);
    const task = {};
    const { events, appendHistoryEvent } = sink();
    const asked = [];
    const out = await enforcePrinciples(task, {
      loaded,
      planText: PLAN_NO_EVENT,
      replan: async (problem) => { asked.push(problem.reason); return { response: PLAN_NO_ROLE }; },
      appendHistoryEvent,
      repoRoot: dir,
    });
    assert.deepEqual(out, { needsClarification: true });
    assert.deepEqual(asked, [P4_REASON]);
    assert.equal(task.needsClarification.reason, P4_REASON);
    assert.equal(events.at(-1)[0], 'needs-clarification');
  });
});

test('a plan giving event and role for each failure passes the check', async () => {
  await withDir(async (dir) => {
    const file = path.join(dir, 'SKILL.md');
    fs.writeFileSync(file, FIXTURE);
    const loaded = readPrinciples({ repoRoot: dir, env: { AGENT_MANAGER_PRINCIPLES_PATH: file }, homeDir: dir });
    const task = {};
    const { appendHistoryEvent } = sink();
    let replans = 0;
    const out = await enforcePrinciples(task, {
      loaded,
      planText: PLAN_OK,
      replan: async () => { replans += 1; return { response: PLAN_OK }; },
      appendHistoryEvent,
      repoRoot: dir,
    });
    assert.equal(out.needsClarification, false);
    assert.equal(replans, 0);
  });
});

test('an unreadable principles page holds the plan without a replan', async () => {
  await withDir(async (dir) => {
    const loaded = readPrinciples({ repoRoot: dir, env: { AGENT_MANAGER_PRINCIPLES_PATH: path.join(dir, 'absent', 'SKILL.md') }, homeDir: dir });
    assert.ok(loaded.problem);
    const task = {};
    const { events, appendHistoryEvent } = sink();
    let replans = 0;
    const out = await enforcePrinciples(task, {
      loaded,
      planText: PLAN_OK,
      replan: async () => { replans += 1; return { response: PLAN_OK }; },
      appendHistoryEvent,
      repoRoot: dir,
    });
    assert.deepEqual(out, { needsClarification: true });
    assert.equal(replans, 0);
    assert.equal(task.needsClarification.reason, 'principles page unreadable');
    assert.equal(task.needsClarification.openQuestions, loaded.problem);
    assert.deepEqual(events, [['needs-clarification', 'principles page unreadable']]);
  });
});

test('the review gate rejects the same plans the plan check sends back', async () => {
  await withDir(async (dir) => {
    const file = path.join(dir, 'SKILL.md');
    fs.writeFileSync(file, FIXTURE);
    const env = { AGENT_MANAGER_PRINCIPLES_PATH: file };
    assert.deepEqual(planP4Gate({ planResponse: PLAN_NO_EVENT }, { repoRoot: dir, env }), { ok: false, reason: P4_REASON });
    assert.deepEqual(planP4Gate({ planResponse: PLAN_NO_ROLE }, { repoRoot: dir, env }), { ok: false, reason: P4_REASON });
    assert.equal(planP4Gate({ planResponse: PLAN_OK }, { repoRoot: dir, env }), null);
  });
});

test('planP4Gate does not gate a task with no plan text', async () => {
  await withDir(async (dir) => {
    const file = path.join(dir, 'SKILL.md');
    fs.writeFileSync(file, FIXTURE);
    const env = { AGENT_MANAGER_PRINCIPLES_PATH: file };
    assert.equal(planP4Gate({}, { repoRoot: dir, env }), null);
  });
});

test('planP4Gate does not gate when the principles page has no P-4 entry', async () => {
  await withDir(async (dir) => {
    const file = path.join(dir, 'SKILL.md');
    fs.writeFileSync(file, '## P-5 Task card\nPlan question: shows in task card.\n');
    const env = { AGENT_MANAGER_PRINCIPLES_PATH: file };
    assert.equal(planP4Gate({ planResponse: PLAN_NO_EVENT }, { repoRoot: dir, env }), null);
  });
});

test('planP4Gate refuses a plan line with no catching event when the draft is newer than the rule', async () => {
  await withDir(async (dir) => {
    const file = path.join(dir, 'SKILL.md');
    fs.writeFileSync(file, FIXTURE);
    const env = { AGENT_MANAGER_PRINCIPLES_PATH: file };
    const task = { planResponse: PLAN_NO_EVENT, history: [{ stage: 'plan-done', at: '2026-12-29T00:00:00Z' }] };
    assert.deepEqual(planP4Gate(task, { repoRoot: dir, env }), { ok: false, reason: P4_REASON });
  });
});

test('planP4Gate does not refuse a plan line with no catching event when the draft predates the rule', async () => {
  await withDir(async (dir) => {
    const file = path.join(dir, 'SKILL.md');
    fs.writeFileSync(file, FIXTURE);
    const env = { AGENT_MANAGER_PRINCIPLES_PATH: file };
    const task = { planResponse: PLAN_NO_EVENT, history: [{ stage: 'plan-done', at: '2026-12-01T00:00:00Z' }] };
    assert.equal(planP4Gate(task, { repoRoot: dir, env }), null);
  });
});
