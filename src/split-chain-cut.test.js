'use strict';
require('./test-tmp-cleanup');   // removes the temp folders this file makes (src/test-tmp-cleanup.js)
process.env.AGENT_MANAGER_REPO_ROOT ||= require('os').tmpdir();   // config.js needs it at load; the merge check strips AGENT_MANAGER_* settings

// A split request leaves no hub: its earlier steps are ordinary tasks and its own record is the last step.

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { execFileSync } = require('child_process');

const { applyAdhocDiff } = require('./apply-adhoc-diff.js');
const { becomeLastStep, cutsIntoChain, linkPiece } = require('./split-chain.js');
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
  assert.deepEqual(task.dependsOn, [first.id, second.id]);
  for (const s of steps) {
    assert.doesNotMatch(`${s.id} ${s.title}`, /HUB\d/, 'no hub labels');
    assert.equal(s.stacked, undefined);
    assert.equal(s.featureSlug, 'some-feature');
    assert.equal(s.premiumPriority, true);
    assert.equal(cutsIntoChain(s), true, 'a step that is split again is cut into a chain too');
  }

  assert.equal(task.id, 'adhoc-the-request-1');
  assert.equal(task.featureSlug, 'some-feature', 'the request keeps its feature');
  assert.equal(task.premiumPriority, true, 'the request keeps its priority');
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
  assert.deepEqual(task.dependsOn, steps.map((s) => s.id));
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
  const note = filed.find((r) => r.domain === 'brain_dump_disposition');
  assert.ok(!task.dependsOn.includes(note.id), 'only code work ends in a merge, so only that is waited for');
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

test('becomeLastStep moves the prompt-level criteria aside when the request has no top-level criteria', () => {
  const task = { id: 'r', status: 'approved', promptContext: { rawText: 'Whole.', acceptanceCriteria: ['whole line'] } };
  const piece = { promptContext: { rawText: 'Step text.\nFiles: src/a.js', acceptanceCriteria: ['own line'] }, acceptanceCriteria: ['own line'] };
  becomeLastStep(task, piece, ['adhoc-s1']);
  assert.deepEqual(task.acceptanceCriteriaReplaced, ['whole line']);
  assert.deepEqual(task.promptContext.acceptanceCriteria, ['own line']);
  assert.equal(task.status, undefined);
});

test('becomeLastStep flags a step with no acceptance lines as a plan gap, and names no siblings as none named', () => {
  const task = { id: 'r', promptContext: { rawText: 'Whole.' } };
  becomeLastStep(task, { promptContext: { rawText: 'Step.' } });
  assert.match(task.promptContext.rawText, /Plan gap:/);
  assert.match(task.promptContext.rawText, /: none named\./);
  assert.deepEqual(task.promptContext.acceptanceCriteria, []);

  const task2 = { id: 'r2', promptContext: { rawText: 'Whole.' } };
  becomeLastStep(task2, { promptContext: { rawText: 'Step.', acceptanceCriteria: ['own'] } }, ['adhoc-a', 'adhoc-b']);
  assert.doesNotMatch(task2.promptContext.rawText, /Plan gap:/);
  assert.match(task2.promptContext.rawText, /adhoc-a, adhoc-b\./);
});

test('a closing Files line stays last in a step, and linkPiece sets the dependency and the step note', () => {
  const task = { id: 'r', promptContext: { rawText: 'Whole.' } };
  becomeLastStep(task, { promptContext: { rawText: 'Do it.\nFiles: src/a.js', acceptanceCriteria: ['own'] } }, ['adhoc-a']);
  assert.equal(task.promptContext.rawText.trimEnd().split('\n').at(-1), 'Files: src/a.js');

  const rec = { promptContext: { rawText: 'Do it.\nFiles: src/a.js' } };
  assert.equal(linkPiece(rec, { nested: false, step: 2, steps: 3, prevId: 'adhoc-prev' }), true);
  assert.deepEqual(rec.dependsOn, ['adhoc-prev']);
  assert.match(rec.promptContext.rawText, /Step 2 of 3 of a chain/);
  assert.equal(rec.promptContext.rawText.trimEnd().split('\n').at(-1), 'Files: src/a.js');
});

test('linkPiece in nested mode stacks the record on the shared branch and leaves its text alone', () => {
  const rec = { promptContext: { rawText: 'Do it.' } };
  assert.equal(linkPiece(rec, { nested: true, branch: 'b', seq: 1, total: 2, step: 1, steps: 2, prevId: null }), false);
  assert.deepEqual(rec.stacked, { branch: 'b', seq: 1, total: 2 });
  assert.equal(rec.promptContext.rawText, 'Do it.');
  assert.equal(rec.dependsOn, undefined);
});

test('a split without Covers lines files its steps with no stated acceptance, as before', (t) => {
  const { repoDir, pipelineDir } = dirs(t);
  const task = request({ planResponse: 'CRITERIA:\n- a line\n' });
  applyAdhocDiff({ task, repoRoot: repoDir, pipelineDir });
  for (const s of queued(pipelineDir)) assert.equal(s.promptContext.acceptanceCriteria, undefined);
  assert.deepEqual(task.promptContext.acceptanceCriteria, [], 'the last step gets an empty list, never the parent list');
});

const CONTRACT = 'SHARED CONTRACT\nrun(task, opts)\n\n';
const lossy = (t, extra) => {
  const { repoDir, pipelineDir } = dirs(t);
  const task = request(extra);
  const result = applyAdhocDiff({ task, repoRoot: repoDir, pipelineDir });
  return { task, result, left: queued(pipelineDir) };
};

test('a cut whose main step was refused is withdrawn: the request is built whole and no step stays filed', (t) => {
  const { task, result, left } = lossy(t, {
    promptContext: { rawText: 'Repeat the files.\nFiles: src/main.js, src/forward.js, src/main.test.js' },
    acceptanceCriteria: ['only the failed files run'],
    subTaskProposals: [
      { title: 'The main change', rawText: `${CONTRACT}Use the onlyFiles option in src/main.js.` },
      { title: 'Forward the list', rawText: 'Forward it in src/forward.js, src/main.js reads it.' },
    ],
  });
  assert.equal(result.requeue, true);
  assert.match(result.reason, /^Cut refused, the task is built whole: 1 step\(s\) could not be filed/);
  assert.deepEqual(left, []);
  assert.match(task.promptContext.rawText, /^Repeat the files\.\nFiles: src\/main\.js/);
  assert.deepEqual(task.acceptanceCriteria, ['only the failed files run']);
  assert.deepEqual(task.dependsOn, ['adhoc-something-earlier']);
  assert.equal(task.planResponse, undefined);
  assert.equal(task.subTaskProposals, undefined);
  assert.equal(isLeafTask(task), true, 'not cut again');
});

test('a chain of one step is never made', (t) => {
  const { result, left } = lossy(t, {
    subTaskProposals: [
      { title: 'Add the new thing', rawText: 'Add it in src/a.js.\nFiles: src/a.js' },
      { title: 'Verify the new thing works', rawText: 'Check it by hand.' },
    ],
  });
  assert.match(result.reason, /built whole: only one step is left$/);
  assert.deepEqual(left, []);
});

test('cutLoses names each file no step carries; tests and prose do not count', () => {
  const { cutLoses } = require('./split-chain.js');
  const text = 'See src/other.js.\nFiles: src/a.js, src/b.py, src/a.test.js, tests/test_b.py';
  assert.equal(cutLoses(text, ['change src/a.js', 'change src/b.py']), null);
  assert.equal(cutLoses(text, ['change src/a.js', 'x']), 'no step names src/b.py');
  assert.equal(cutLoses('no list here', ['x', 'y']), null);
  assert.equal(cutLoses(undefined, ['x', 'y'], undefined), null);
});

// The already-on-main gate: the base reader is a fixture, so no git runs here.
const BASE_WORK_LOG = { 'src/work-log.js': 'module.exports = { appendTierWorkLog, mergeNodeWorkLog, readWorkLog };' };
const ADD_MERGE = 'Add mergeNodeWorkLog(taskId, workLog, nodeId, receivedAt) to src/work-log.js.';

test('a piece that only builds a function already exported on main is dropped: one ALREADY ON MAIN line, no wait on it', (t) => {
  const { repoDir, pipelineDir } = dirs(t);
  const task = request({ subTaskProposals: [
    { title: 'Add mergeNodeWorkLog', rawText: ADD_MERGE },
    { title: 'Wire the caller', rawText: 'Wire the caller in src/main.js.' },
  ] });
  const result = applyAdhocDiff({ task, repoRoot: repoDir, pipelineDir, readBaseFile: (f) => BASE_WORK_LOG[f] });
  assert.equal(result.onePiece, true);
  assert.match(task.implementResponse, /ALREADY ON MAIN, do not build again: mergeNodeWorkLog in src\/work-log\.js/);
  assert.equal(task.implementResponse.includes('mergeNodeWorkLog(taskId'), false);
  assert.equal(fs.existsSync(path.join(pipelineDir, 'queue', 'adhoc')) ? queued(pipelineDir).length : 0, 0, 'no step is filed');
  assert.ok(task.history.some((h) => /dropped mergeNodeWorkLog in src\/work-log\.js/.test(h.detail)), 'the drop is in task history');
});

test('three pieces with one already on main make a chain of two, step 1 and step 2 both named', (t) => {
  const { repoDir, pipelineDir } = dirs(t);
  const task = request({ subTaskProposals: [
    { title: 'Add mergeNodeWorkLog', rawText: ADD_MERGE },
    { title: 'Move callers', rawText: 'Move them in src/main.js.' },
    { title: 'Remove the old thing', rawText: 'Remove it in src/old.js.' },
  ] });
  const result = applyAdhocDiff({ task, repoRoot: repoDir, pipelineDir, readBaseFile: (f) => BASE_WORK_LOG[f] });
  assert.equal(result.requeue, true);
  const filed = queued(pipelineDir);
  assert.equal(filed.length, 1, 'only step 1 is a separate task');
  assert.match(filed[0].promptContext.rawText, /Step 1 of 2/);
  assert.match(task.promptContext.rawText, /Step 2 of 2 of a chain/);
  assert.deepEqual(task.dependsOn, [filed[0].id]);
});

test('a Change piece for a function on main is kept', (t) => {
  const { repoDir, pipelineDir } = dirs(t);
  const task = request({ subTaskProposals: [
    { title: 'Change mergeNodeWorkLog', rawText: 'Change mergeNodeWorkLog(taskId, workLog, nodeId, receivedAt) so that it merges, in src/work-log.js.' },
    { title: 'Wire the caller', rawText: 'Wire the caller in src/main.js.' },
  ] });
  applyAdhocDiff({ task, repoRoot: repoDir, pipelineDir, readBaseFile: (f) => BASE_WORK_LOG[f] });
  assert.equal(queued(pipelineDir).length, 1, 'both pieces are kept: one step is filed, the request is the last');
  assert.equal(task.history.length, 1, 'nothing was dropped');
  assert.doesNotMatch(task.promptContext.rawText, /ALREADY ON MAIN/);
});

test('a name in the base file that is not exported is kept', (t) => {
  const { repoDir, pipelineDir } = dirs(t);
  const task = request({ subTaskProposals: [
    { title: 'Add mergeNodeWorkLog', rawText: ADD_MERGE },
    { title: 'Wire the caller', rawText: 'Wire the caller in src/main.js.' },
  ] });
  applyAdhocDiff({ task, repoRoot: repoDir, pipelineDir, readBaseFile: () => 'function mergeNodeWorkLog() {} // mergeNodeWorkLog is not exported yet' });
  assert.equal(queued(pipelineDir).length, 1, 'both pieces are kept');
  assert.equal(task.history.length, 1, 'nothing was dropped');
});

test('an unreadable base file keeps the piece, the split goes on, and a history note is written', (t) => {
  const { repoDir, pipelineDir } = dirs(t);
  const task = request({ subTaskProposals: [
    { title: 'Add mergeNodeWorkLog', rawText: ADD_MERGE },
    { title: 'Wire the caller', rawText: 'Wire the caller in src/main.js.' },
  ] });
  const result = applyAdhocDiff({ task, repoRoot: repoDir, pipelineDir, readBaseFile: () => { throw new Error('no such file'); } });
  assert.equal(result.requeue, true, 'the split goes on');
  assert.equal(queued(pipelineDir).length, 1);
  assert.ok(task.history.some((h) => /could not read src\/work-log\.js/.test(h.detail)), 'the read failure is in task history');
});
