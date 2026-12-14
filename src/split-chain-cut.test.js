'use strict';

// A split request leaves no hub: its earlier steps are ordinary tasks and its own record is the last step.

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { execFileSync } = require('child_process');

const { applyAdhocDiff } = require('./apply-adhoc-diff.js');
const { isRequest } = require('./split-chain.js');
const { recordApplyOutcome } = require('./apply-task.js');
const { isLeafTask } = require('./lib/task-leaf.js');

function dirs(t) {
  const repoDir = fs.mkdtempSync(path.join(os.tmpdir(), 'cut-repo-'));
  execFileSync('git', ['init', '-q'], { cwd: repoDir });
  const pipelineDir = fs.mkdtempSync(path.join(os.tmpdir(), 'cut-pipeline-'));
  t.after(() => { fs.rmSync(repoDir, { recursive: true, force: true }); fs.rmSync(pipelineDir, { recursive: true, force: true }); });
  return { repoDir, pipelineDir };
}

const request = (extra = {}) => ({
  id: 'adhoc-the-request-1',
  domain: 'adhoc',
  source: 'manual',
  title: 'The request',
  status: 'approved',
  featureSlug: 'some-feature',
  premiumPriority: true,
  dependsOn: ['adhoc-something-earlier'],
  promptContext: { rawText: 'Build the whole thing.', raisedFrom: 'feature-forge:x/FF-1' },
  planResponse: 'a long plan',
  implementResponse: 'split',
  localVotes: [{ verdict: 'APPROVE' }],
  localRejectCount: 1,
  adhocResolution: 'decompose',
  history: [{ stage: 'approved', at: '2026-12-14T00:00:00.000Z' }],
  subTaskProposals: [
    { title: 'Add the new thing', rawText: 'Add it.' },
    { title: 'Move callers', rawText: 'Move them.' },
    { title: 'Remove the old thing', rawText: 'Remove it.' },
  ],
  ...extra,
});

const queued = (pipelineDir) => fs.readdirSync(path.join(pipelineDir, 'queue', 'adhoc'))
  .map((n) => JSON.parse(fs.readFileSync(path.join(pipelineDir, 'queue', 'adhoc', n), 'utf8')));

test('a split request is filed as ordinary tasks in order with its own record as the last step', (t) => {
  const { repoDir, pipelineDir } = dirs(t);
  const task = request();
  const result = applyAdhocDiff({ task, repoRoot: repoDir, pipelineDir });

  assert.equal(result.requeue, true);
  assert.equal(result.coordinating, undefined);
  const steps = queued(pipelineDir).sort((a, b) => a.id.localeCompare(b.id));
  assert.equal(steps.length, 2, 'the third step is the request itself');
  const [first, second] = steps;
  assert.deepEqual(first.dependsOn, ['adhoc-something-earlier'], 'the first step waits for what the request waited for');
  assert.deepEqual(second.dependsOn, [first.id]);
  assert.deepEqual(task.dependsOn, [second.id]);
  for (const s of steps) {
    assert.doesNotMatch(`${s.id} ${s.title}`, /HUB\d/, 'no hub labels');
    assert.equal(s.stacked, undefined);
    assert.equal(s.featureSlug, 'some-feature');
    assert.equal(s.premiumPriority, true);
    assert.equal(isRequest(s), false, 'a step is never cut into a hubless chain again');
  }

  assert.equal(task.id, 'adhoc-the-request-1');
  assert.match(task.promptContext.rawText, /Remove it\./);
  assert.match(task.promptContext.rawText, /Step 3 of 3/);
  assert.match(task.promptContext.rawText, /Build the whole thing\./);
  assert.equal(task.promptContext.raisedFrom, 'feature-forge:x/FF-1');
  for (const gone of ['planResponse', 'implementResponse', 'localVotes', 'localRejectCount', 'adhocResolution', 'subTaskProposals', 'status']) {
    assert.equal(task[gone], undefined, gone);
  }
  assert.equal(task.history.length, 1, 'history is kept');
  assert.equal(isLeafTask(task), true, 'the last step is not split again');
});

test('a requeued request is recorded as requeued, with no done or failed state', (t) => {
  const { repoDir, pipelineDir } = dirs(t);
  const task = request();
  const result = applyAdhocDiff({ task, repoRoot: repoDir, pipelineDir });
  assert.equal(recordApplyOutcome(task, result), 'requeue');
  assert.equal(task.status, undefined);
  assert.equal(task.history.at(-1).stage, 'requeued');
  assert.match(task.history.at(-1).detail, /chain of 3 steps/);
});

test('splitting a piece of something else still makes a hub', (t) => {
  const { repoDir, pipelineDir } = dirs(t);
  const task = request({ promptContext: { rawText: 'A piece.', decomposedFrom: 'hub-parent' }, dependsOn: undefined });
  const result = applyAdhocDiff({ task, repoRoot: repoDir, pipelineDir });
  assert.equal(result.coordinating, true);
  assert.equal(queued(pipelineDir).length, 3);
});

test('isRequest is false for anything cut out of something else', () => {
  assert.equal(isRequest({ promptContext: {} }), true);
  for (const t of [{ stacked: {} }, { decomposeHub: true }, { mode: 'stacked' }, { rescopedFromDecompose: true }, { promptContext: { decomposedFrom: 'x' } }]) {
    assert.equal(isRequest(t), false, JSON.stringify(t));
  }
});

test('a step that waits on the owner is listed on the last step, under ids that exist', (t) => {
  const { repoDir, pipelineDir } = dirs(t);
  const task = request({ subTaskProposals: [
    { title: 'Write the change', rawText: 'Write it.' },
    { title: 'Switch it on', rawText: 'Needs owner approval before it is switched on.' },
  ] });
  applyAdhocDiff({ task, repoRoot: repoDir, pipelineDir });
  assert.deepEqual(task.ownerGates.map((g) => g.id), [task.id]);
});

test('a brain-dump disposition step is left as filed and the step before it is the request', (t) => {
  const { repoDir, pipelineDir } = dirs(t);
  const task = request({ subTaskProposals: [
    { title: 'Write the change', rawText: 'Write it.' },
    { title: 'Add the test', rawText: 'Test the second code path.' },
    { title: 'Close brain-dump entry bd-1234567890123-x', rawText: 'Close brain-dump entry bd-1234567890123-x with this evidence.' },
  ] });
  applyAdhocDiff({ task, repoRoot: repoDir, pipelineDir });
  const filed = queued(pipelineDir);
  assert.equal(filed.filter((r) => r.domain === 'brain_dump_disposition').length, 1);
  assert.doesNotMatch(task.promptContext.rawText.split('The whole request')[0], /brain-dump entry/);
});
