'use strict';
require('../src/test-tmp-cleanup');

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');
const StalledTaskWorker = require('../src/lib/stalled-task-worker.js');
const DismissalHistory = require('../src/lib/dismissal-history.ts');

function makeRepo(files) {
  const dir = fs.mkdtempSync('/tmp/stalled-worker-retry-test-');
  for (const rel of files) {
    const full = path.join(dir, rel);
    fs.mkdirSync(path.dirname(full), { recursive: true });
    fs.writeFileSync(full, '// fixture');
  }
  return dir;
}

test('complete plan with an exact ref passes processPlan with no dismissal and no retry', () => {
  const repo = makeRepo(['src/config.ts']);
  try {
    const dismissalHistory = new DismissalHistory();
    const worker = new StalledTaskWorker({ repoRoot: repo, dismissalHistory });
    const plan = 'Update the file config.ts to add logging.\nEND OF PLAN';

    const resolved = worker.processPlan(plan);
    assert.ok(resolved.includes(path.join(repo, 'src', 'config.ts')));
    assert.equal(dismissalHistory.events.length, 0);

    // A complete plan is not truncated: retryPlan returns null and records nothing.
    assert.equal(worker.retryPlan(resolved, { taskId: 'task-ok' }), null);
    assert.equal(dismissalHistory.events.length, 0);
  } finally {
    fs.rmSync(repo, { recursive: true, force: true });
  }
});

test('truncated plan with no closing marker retries with changed conditions and records one attempt', () => {
  const repo = makeRepo(['src/config.ts']);
  try {
    const dismissalHistory = new DismissalHistory();
    const worker = new StalledTaskWorker({ repoRoot: repo, dismissalHistory });
    const plan = 'Update the file config.ts\nUpdate the file utils.ts and then fix the lo';

    const first = worker.retryPlan(plan, { taskId: 'task-trunc' });
    assert.ok(first && first.prompt, 'expected a retry result');
    assert.ok(first.prompt.includes('utils.ts'));
    assert.equal(dismissalHistory.events.length, 1);
    assert.equal(dismissalHistory.events[0].resolution.retryCount, 1);

    const second = worker.retryPlan(plan, { taskId: 'task-trunc' });
    assert.equal(second.modifiedConditions.contextTrimming, 'trim-older-messages');
    assert.ok(second.modifiedConditions.outputBudgetMultiplier > first.modifiedConditions.outputBudgetMultiplier);
    assert.equal(dismissalHistory.events.length, 2);
  } finally {
    fs.rmSync(repo, { recursive: true, force: true });
  }
});

test('two tasks in the same bucket keep independent retry counts', () => {
  const repo = makeRepo([]);
  try {
    const dismissalHistory = new DismissalHistory();
    const worker = new StalledTaskWorker({ repoRoot: repo, dismissalHistory });
    const plan = 'Update the file utils.ts and then fix the lo';

    worker.retryPlan(plan, { taskId: 'task-A' });
    const a2 = worker.retryPlan(plan, { taskId: 'task-A' });
    const b1 = worker.retryPlan(plan, { taskId: 'task-B' });

    assert.equal(a2.dismissal.resolution.retryCount, 2);
    assert.equal(b1.dismissal.resolution.retryCount, 1);
    assert.equal(dismissalHistory.getRecent('retry', 10).length, 3);
  } finally {
    fs.rmSync(repo, { recursive: true, force: true });
  }
});

test('candidate-only ref is not recorded as a dismissal', () => {
  const repo = makeRepo(['src/utils.ts', 'lib/utils.ts']);
  try {
    const dismissalHistory = new DismissalHistory();
    const worker = new StalledTaskWorker({ repoRoot: repo, dismissalHistory });
    const plan = 'Update the file utils.ts';

    assert.equal(worker.processPlan(plan), plan);
    assert.equal(dismissalHistory.events.length, 0);
  } finally {
    fs.rmSync(repo, { recursive: true, force: true });
  }
});

test('every stuck result produces exactly one history event', () => {
  const repo = makeRepo([]);
  try {
    const dismissalHistory = new DismissalHistory();
    const worker = new StalledTaskWorker({ repoRoot: repo, dismissalHistory });
    const plan = 'Update the file utils.ts and then fix the lo';
    const history = { taskId: 'task-stuck', maxRetries: 1 };

    assert.ok(worker.retryPlan(plan, history).prompt);
    for (let i = 0; i < 2; i++) {
      const before = dismissalHistory.events.length;
      const result = worker.retryPlan(plan, history);
      assert.equal(result.stuck, true);
      assert.equal(dismissalHistory.events.length - before, 1);
    }
    assert.equal(worker.retryState.get('task-stuck').finalState, 'stuck');
  } finally {
    fs.rmSync(repo, { recursive: true, force: true });
  }
});
