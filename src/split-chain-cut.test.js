'use strict';
require('./test-tmp-cleanup');   // removes the temp folders this file makes (src/test-tmp-cleanup.js)

// A split request leaves no hub: its earlier steps are ordinary tasks and its own record is the last step.

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { execFileSync } = require('child_process');

const { applyAdhocDiff } = require('./apply-adhoc-diff.js');
const { cutsIntoChain } = require('./split-chain.js');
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
    assert.equal(cutsIntoChain(s), true, 'a step that is split again is cut into a chain too');
  }

  assert.equal(task.id, 'adhoc-the-request-1');
  assert.match(task.promptContext.rawText, /Remove it\./);
  assert.match(task.promptContext.rawText, /Step 3 of 3/);
  assert.doesNotMatch(task.promptContext.rawText, /Build the whole thing\./, 'the whole request is not copied into the step');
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

test('a step that is split again leaves no hub and stays under the original request', (t) => {
  const { repoDir, pipelineDir } = dirs(t);
  const task = request({
    id: 'adhoc-step-2', dependsOn: ['adhoc-step-1'], rescopedFromDecompose: true, autoDecomposeCount: 1, priorPartialDiff: 'diff --git a/x b/x',
    promptContext: { rawText: 'A step.', decomposedFrom: 'the-request' },
  });
  const result = applyAdhocDiff({ task, repoRoot: repoDir, pipelineDir });
  assert.equal(result.requeue, true);
  assert.equal(result.coordinating, undefined);
  const steps = queued(pipelineDir).sort((a, b) => a.id.localeCompare(b.id));
  assert.equal(steps.length, 2);
  for (const s of steps) assert.equal(s.promptContext.decomposedFrom, 'the-request');
  assert.deepEqual(steps[0].dependsOn, ['adhoc-step-1']);
  assert.deepEqual(task.dependsOn, [steps[1].id]);
  assert.equal(steps[0].priorPartialDiff, 'diff --git a/x b/x', 'earlier work moves to the new first step');
  assert.equal(task.priorPartialDiff, undefined);
  assert.equal(task.promptContext.decomposedFrom, 'the-request');
  assert.equal(task.autoDecomposeCount, 2, 'one level deeper');
});

test('only a task that already belongs to a hub is split into one', () => {
  for (const t of [{ promptContext: {} }, { rescopedFromDecompose: true }, { promptContext: { decomposedFrom: 'x' } }]) {
    assert.equal(cutsIntoChain(t), true, JSON.stringify(t));
  }
  for (const t of [null, { stacked: {} }, { decomposeHub: true }, { mode: 'stacked' }]) assert.equal(cutsIntoChain(t), false, JSON.stringify(t));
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

test('the last step keeps only its own criteria, the whole-feature criteria move aside, and its text names the siblings out of scope', (t) => {
  const { repoDir, pipelineDir } = dirs(t);
  const task = request({
    acceptanceCriteria: ['whole feature works end to end'],
    promptContext: { rawText: 'Build the whole thing.', raisedFrom: 'feature-forge:x/FF-1' },
    planResponse: 'CRITERIA:\n- whole feature works end to end\n- step one line\n',
    subTaskProposals: [
      { title: 'Add the new thing', rawText: 'Add it.', covers: [] },
      { title: 'Remove the old thing', rawText: 'Remove it.', covers: [2] },
    ],
  });
  applyAdhocDiff({ task, repoRoot: repoDir, pipelineDir });
  const siblings = queued(pipelineDir).map((r) => r.id);
  assert.equal(siblings.length, 1, 'only the first step is still a separate task');
  assert.deepEqual(task.promptContext.acceptanceCriteria, ['step one line']);
  assert.deepEqual(task.acceptanceCriteria, []);
  assert.deepEqual(task.acceptanceCriteriaReplaced, ['whole feature works end to end']);
  const rawText = task.promptContext.rawText;
  for (const id of siblings) assert.ok(rawText.includes(id), `sibling ${id} is named`);
  assert.equal(rawText.includes('Build the whole thing.'), false, 'the whole request is not in the step');
  assert.equal(rawText.includes('whole feature works end to end'), false, 'the whole-feature criteria are not in the step text');
});

test('each step gets the parent acceptance lines its Covers line names as its own stated acceptance, the last step (the request itself) too', (t) => {
  const { repoDir, pipelineDir } = dirs(t);
  const task = request({
    planResponse: 'CRITERIA:\n- chips show on the page\n- rows have names\n- helpers tested\n',
    subTaskProposals: [
      { title: 'Add the new thing', rawText: 'Add it.', covers: [3] },
      { title: 'Move callers', rawText: 'Move them.', covers: [] },
      { title: 'Remove the old thing', rawText: 'Remove it.', covers: [1, 2] },
    ],
  });
  applyAdhocDiff({ task, repoRoot: repoDir, pipelineDir });
  const [first, second] = queued(pipelineDir).sort((a, b) => a.id.localeCompare(b.id));
  assert.deepEqual(first.promptContext.acceptanceCriteria, ['helpers tested']);
  assert.equal(second.promptContext.acceptanceCriteria, undefined, 'a step that covers none gets none');
  assert.deepEqual(task.promptContext.acceptanceCriteria, ['chips show on the page', 'rows have names']);
});

test('a split without Covers lines files its steps with no stated acceptance, as before', (t) => {
  const { repoDir, pipelineDir } = dirs(t);
  const task = request({ planResponse: 'CRITERIA:\n- a line\n' });
  applyAdhocDiff({ task, repoRoot: repoDir, pipelineDir });
  for (const s of queued(pipelineDir)) assert.equal(s.promptContext.acceptanceCriteria, undefined);
  assert.deepEqual(task.promptContext.acceptanceCriteria, [], 'the last step gets an empty list, never the parent list');
});
