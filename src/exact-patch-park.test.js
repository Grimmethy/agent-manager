'use strict';
require('./test-tmp-cleanup');   // removes the temp folders this file makes (src/test-tmp-cleanup.js)

// An exact patch whose own tests fail goes back to its writer: parked, one news note, no model. Scratch folders only.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { execFileSync } = require('child_process');

const scratch = () => fs.mkdtempSync(path.join(os.tmpdir(), 'exact-park-'));
process.env.HOME = scratch();
process.env.AGENT_MANAGER_REPO_ROOT = scratch();
process.env.AGENT_MANAGER_PIPELINE_DIR = scratch();
const handoff = path.join(process.env.HOME, '.local/state/agent-manager/chat-handoff');
const news = path.join(handoff, 'news');

const { applyExactPatch, heldExactPatch, parkExactPatchFailed, recordExactPatchFailure } = require('./lib/exact-patch.js');
const { runExecutedVerificationStage } = require('./review-executed-verification.js');
const { rejectRetryCheck } = require('./reject-retry-check.js');
const { draftTask } = require('./local-draft.js');

const EDIT = 'diff --git a/a.txt b/a.txt\n--- a/a.txt\n+++ b/a.txt\n@@ -1 +1 @@\n-old\n+new\n';
const request = (patch) => 'Do it.\n\n```diff\n' + patch + '```\n';
const FAILED = {
  status: 'failed', reasons: ['covering js tests failed'], commands: [],
  tests: {
    ran: ['a.test.js'], passed: false, failures: [{ name: 'adds the line' }, { name: 'keeps the other line' }],
    raw: "# Subtest: adds the line\nnot ok 1 - adds the line\n  ---\n  error: |-\n    the line is missing\n    \n  code: 'ERR_ASSERTION'\n",
  },
};

const notes = () => (fs.existsSync(news) ? fs.readdirSync(news).sort() : []);
function freshNews() {
  fs.rmSync(handoff, { recursive: true, force: true });
  fs.mkdirSync(handoff, { recursive: true });
}

function record(id, built = 'applied the exact patch') {
  const task = { id, source: 'manual', domain: 'adhoc', adhocResolution: 'implemented', rawDiff: EDIT, implementResponse: 'RESOLUTION: implemented', promptContext: { rawText: request(EDIT) }, history: [] };
  const sha = require('crypto').createHash('sha1').update(EDIT).digest('hex').slice(0, 12);
  task.history.push({ stage: 'implement-started', detail: 'adhoc: local-agentic-write' });
  if (built) task.history.push({ stage: 'implement-started', detail: `${built} ${sha} (no model call)` });
  return task;
}

// The real review stage with its test run replaced; the record is left the way the review worker leaves it in queue/blocked/.
function review(task, verdict = FAILED) {
  const out = runExecutedVerificationStage({ task, repoRoot: process.env.AGENT_MANAGER_REPO_ROOT, pipelineDir: process.env.AGENT_MANAGER_PIPELINE_DIR, verifyDiffFn: () => verdict, recordModelOutcome: () => {}, factCheckVerdict: null });
  if (out) Object.assign(task, { status: 'blocked', blockedStage: 'review', blockedReason: out.blockedReason });
  return out;
}

function sweep(task) {
  const root = scratch();
  const dirs = Object.fromEntries(['blocked', 'pending', 'needs-clarification'].map((n) => [n, path.join(root, 'queue', n)]));
  fs.mkdirSync(dirs.blocked, { recursive: true });
  fs.mkdirSync(dirs.pending, { recursive: true });
  fs.writeFileSync(path.join(dirs.blocked, `${task.id}.json`), JSON.stringify(task));
  rejectRetryCheck({ blockedDir: dirs.blocked, pendingDir: dirs.pending, needsClarificationDir: dirs['needs-clarification'], pipelineDir: root, recordModelOutcome: () => {}, enqueueTask: () => {} });
  const where = Object.keys(dirs).filter((n) => fs.existsSync(path.join(dirs[n], `${task.id}.json`)));
  return { where, task: JSON.parse(fs.readFileSync(path.join(dirs[where[0]], `${task.id}.json`), 'utf8')) };
}

const noModel = () => { throw new Error('a model was called'); };

test('a failed exact patch is parked with the test names and one note, and no pass asks a model', async () => {
  freshNews();
  const task = record('adhoc-x-1111111111111');
  assert.ok(review(task), 'the review blocks it');

  const parked = sweep(task);
  assert.deepEqual(parked.where, ['needs-clarification']);
  const why = parked.task.needsClarification.openQuestions;
  assert.match(why, /adds the line; keep/);
  assert.match(why, /First error: the line is missing\./);
  assert.equal(notes().length, 1);
  assert.match(notes()[0], /^exact-patch-failed-1111111111111-[0-9a-f]{12}-[0-9a-f]{6}\.md$/);
  assert.match(fs.readFileSync(path.join(news, notes()[0]), 'utf8'), /adhoc-x-1111111111111/);

  // The same record again, as an answer that leaves the patch alone brings it back, and with its note already read and removed.
  fs.unlinkSync(path.join(news, notes()[0]));
  const again = parked.task;
  again.promptContext.rawText += '\nANSWER FROM A CHAT: apply the patch as-is.';
  delete again.needsClarification;
  const out = await draftTask(again, { localCall: noModel, draftAdhocViaLocalAgenticWriteFn: noModel, runOrientPassFn: noModel });
  assert.deepEqual(out, { succeeded: true, blocked: false, needsClarification: true });
  assert.equal(again.needsClarification.reason, 'exact-patch-failed', 'parked again, for the caller to move');
  assert.deepEqual(notes(), []);
});

test('a changed patch is not held, and is applied again without a model', () => {
  freshNews();
  const task = record('adhoc-x-2222222222222');
  review(task);
  parkExactPatchFailed(task);
  assert.equal(heldExactPatch(task), true);

  task.promptContext.rawText = request(EDIT.replace('+new', '+newer'));
  assert.equal(heldExactPatch(task), false);
  const repo = scratch();
  execFileSync('git', ['init', '-q', '-b', 'main'], { cwd: repo });
  fs.writeFileSync(path.join(repo, 'a.txt'), 'old\n');
  execFileSync('git', ['add', '-A'], { cwd: repo });
  execFileSync('git', ['-c', 'user.email=t@t', '-c', 'user.name=t', 'commit', '-qm', 'init'], { cwd: repo });
  task.history.push({ stage: 'blocked', detail: 'the tests fail' });
  assert.ok(applyExactPatch(task, repo));
  assert.equal(fs.readFileSync(path.join(repo, 'a.txt'), 'utf8'), 'newer\n');
});

test('a build that was not the exact patch is requeued as before', () => {
  freshNews();
  const task = record('adhoc-x-3333333333333', null);
  review(task);
  const after = sweep(task);
  assert.deepEqual(after.where, ['pending']);
  assert.equal(after.task.localRejectCount, 1);
  assert.deepEqual(notes(), []);
});

test('a test run that passes forgets the failure', () => {
  const task = record('adhoc-x-4444444444444');
  recordExactPatchFailure(task, FAILED);
  assert.equal(heldExactPatch(task), true);
  recordExactPatchFailure(task, { status: 'inconclusive' });
  assert.equal(heldExactPatch(task), true);
  recordExactPatchFailure(task, { status: 'passed' });
  assert.equal(heldExactPatch(task), false);
});

test('a review that names no test says so in the reason', () => {
  freshNews();
  const task = record('adhoc-x-5555555555555');
  recordExactPatchFailure(task, { status: 'failed', reasons: ['the claimed check exits 1'] });
  parkExactPatchFailed(task);
  assert.match(task.needsClarification.openQuestions, /Failing tests: the review named no test\. First error: the claimed check exits 1\./);
});

test('a news note that cannot be written is said in the parked reason, and is tried again', () => {
  freshNews();
  fs.writeFileSync(news, 'a file where the folder belongs');
  const task = record('adhoc-x-6666666666666');
  recordExactPatchFailure(task, FAILED);
  parkExactPatchFailed(task);
  assert.match(task.needsClarification.openQuestions, /The news note could not be written: /);

  fs.unlinkSync(news);
  parkExactPatchFailed(task);
  assert.equal(notes().length, 1);
  assert.doesNotMatch(task.needsClarification.openQuestions, /could not be written/);
});
