'use strict';

const { test, after } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { rejectRetryCheck, MAX_LOCAL_REJECT_RETRIES } = require('./reject-retry-check.js');
const { registerTaskSource, getRegisteredSource } = require('./task-source-registry.js');

// A throwaway candidate-fulfillment source, namespaced so it cannot collide with a real one.
const FULFILLMENT_SOURCE = 'candidate_fulfillment_exhaustion_test';
if (!getRegisteredSource(FULFILLMENT_SOURCE)) {
  registerTaskSource(FULFILLMENT_SOURCE, { priority: 80, next: () => null, candidateFulfillment: true });
}

const created = [];
after(() => {
  for (const dir of created) fs.rmSync(dir, { recursive: true, force: true });
});

// One fresh temp queue per case. Nothing here points at the live blocked/ or needs-clarification/.
function makeEnv() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'cf-exhaust-'));
  created.push(root);
  const queue = path.join(root, 'queue');
  const env = {
    blockedDir: path.join(queue, 'blocked'),
    pendingDir: path.join(queue, 'pending'),
    adhocDir: path.join(queue, 'adhoc'),
    derivedDir: path.join(queue, 'derived'),
    needsClarificationDir: path.join(queue, 'needs-clarification'),
    approvedDir: path.join(queue, 'approved'),
    pipelineDir: root,
    repoRoot: root,
    lanes: [],
  };
  for (const dir of [env.blockedDir, env.pendingDir, env.adhocDir, env.derivedDir, env.needsClarificationDir, env.approvedDir, path.join(queue, 'review')]) {
    fs.mkdirSync(dir, { recursive: true });
  }
  return env;
}

function run(env) {
  return rejectRetryCheck({ ...env, recordModelOutcome: () => {}, enqueueTask: () => null });
}

function putBlocked(env, task) {
  fs.writeFileSync(path.join(env.blockedDir, `${task.id}.json`), JSON.stringify(task, null, 2));
}

function readTask(dir, id) {
  return JSON.parse(fs.readFileSync(path.join(dir, `${id}.json`), 'utf8'));
}

function ncFiles(env) {
  return fs.readdirSync(env.needsClarificationDir).filter((f) => f.endsWith('.json'));
}

function fulfillmentTask(id, over = {}) {
  return {
    id,
    title: id,
    source: FULFILLMENT_SOURCE,
    status: 'blocked',
    blockedStage: 'review',
    blockedReason: 'Reviewer rejected: cited line does not support the claim',
    localRejectCount: 0,
    history: [{ stage: 'draft-started', at: '2026-10-01T00:00:00Z', detail: 'first draft' }],
    promptContext: { fetchedFiles: ['src/a.js'] },
    ...over,
  };
}

function historyStages(task) {
  return (task.history || []).map((h) => h.stage);
}

test('a fulfillment task with budget remaining is not escalated', () => {
  const env = makeEnv();
  putBlocked(env, fulfillmentTask('HUB-budget-left', { localRejectCount: 0 }));
  run(env);
  assert.equal(ncFiles(env).length, 0, 'nothing lands in needs-clarification/');
});

test('a legacy exhausted-stamped fulfillment task at the limit is escalated exactly once; a second run is a no-op', () => {
  const env = makeEnv();
  putBlocked(env, fulfillmentTask('HUB-legacy-stamp', {
    localRejectCount: MAX_LOCAL_REJECT_RETRIES,
    history: [
      { stage: 'draft-started', at: '2026-10-01T00:00:00Z', detail: 'first draft' },
      { stage: 'exhausted', at: '2026-10-02T00:00:00Z', detail: `${MAX_LOCAL_REJECT_RETRIES}/${MAX_LOCAL_REJECT_RETRIES} retries used` },
    ],
  }));

  run(env);
  assert.deepEqual(ncFiles(env), ['HUB-legacy-stamp.json'], 'escalated on the first run');
  const escalated = readTask(env.needsClarificationDir, 'HUB-legacy-stamp');
  assert.equal(historyStages(escalated).filter((s) => s === 'needs-clarification').length, 1);

  // Put the escalated task back in blocked/ with no fresh draft since, and run again.
  fs.unlinkSync(path.join(env.needsClarificationDir, 'HUB-legacy-stamp.json'));
  putBlocked(env, escalated);
  run(env);
  // The idempotency guard leaves the task in blocked/ (with a skip entry) rather than escalating it again.
  const afterSecond = readTask(env.blockedDir, 'HUB-legacy-stamp');
  assert.equal(historyStages(afterSecond).filter((s) => s === 'needs-clarification').length, 1, 'second run adds no second escalation entry');
  assert.equal(ncFiles(env).length, 0, 'second run writes no new needs-clarification file');
});

test('a requeued fulfillment task with fresh attempts and an old exhausted stamp is not escalated', () => {
  const env = makeEnv();
  putBlocked(env, fulfillmentTask('HUB-requeued', {
    localRejectCount: 0,
    history: [
      { stage: 'exhausted', at: '2026-10-02T00:00:00Z', detail: `${MAX_LOCAL_REJECT_RETRIES}/${MAX_LOCAL_REJECT_RETRIES} retries used` },
      { stage: 'needs-clarification', at: '2026-10-02T00:00:01Z', detail: 'escalated to a human after exhausting redraft retries' },
      { stage: 'draft-started', at: '2026-10-03T00:00:00Z', detail: 'requeued by a human' },
    ],
  }));
  run(env);
  assert.equal(ncFiles(env).length, 0, 'fresh attempts mean no new needs-clarification file');
});

test('an adhoc task at the limit escalates as it does today', () => {
  const env = makeEnv();
  putBlocked(env, {
    id: 'adhoc-exhaust-case',
    title: 'adhoc exhaust case',
    domain: 'adhoc',
    source: 'adhoc',
    status: 'blocked',
    blockedStage: 'review',
    blockedReason: 'Reviewer rejected: the change is incomplete',
    localRejectCount: MAX_LOCAL_REJECT_RETRIES,
    history: [{ stage: 'draft-started', at: '2026-10-01T00:00:00Z', detail: 'first draft' }],
  });
  run(env);
  assert.deepEqual(ncFiles(env), ['adhoc-exhaust-case.json']);
  const escalated = readTask(env.needsClarificationDir, 'adhoc-exhaust-case');
  assert.ok(escalated.needsClarification, 'needsClarification payload is written');
});

test('a fulfillment task with promptContext.fetchedFiles set to [] still escalates', () => {
  const env = makeEnv();
  putBlocked(env, fulfillmentTask('HUB-empty-fetched', {
    localRejectCount: MAX_LOCAL_REJECT_RETRIES,
    promptContext: { fetchedFiles: [] },
  }));
  run(env);
  assert.deepEqual(ncFiles(env), ['HUB-empty-fetched.json']);
});

test('a skip writes a history entry containing the task id', () => {
  const env = makeEnv();
  // Already escalated (needs-clarification entry, no draft-started since), but still in blocked/.
  putBlocked(env, fulfillmentTask('HUB-skip-history', {
    localRejectCount: MAX_LOCAL_REJECT_RETRIES,
    history: [
      { stage: 'draft-started', at: '2026-10-01T00:00:00Z', detail: 'first draft' },
      { stage: 'needs-clarification', at: '2026-10-02T00:00:00Z', detail: 'escalated to a human after exhausting redraft retries' },
    ],
  }));
  run(env);
  const skipped = readTask(env.blockedDir, 'HUB-skip-history');
  const entry = (skipped.history || []).find((h) => h.stage === 'skipped');
  assert.ok(entry, 'a skipped history entry is written');
  assert.ok(String(entry.detail).includes('HUB-skip-history'), 'the skip entry names the task id');
  assert.equal(ncFiles(env).length, 0, 'a skip escalates nothing');
});
