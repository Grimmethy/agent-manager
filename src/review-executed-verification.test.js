'use strict';
require('./test-tmp-cleanup');   // removes the temp folders this file makes (src/test-tmp-cleanup.js)

// The executed-verification stage moved out of runReview (roadmap P6.1): its gates, the pinning escape and the helpers, tested directly with a fake verifier.

const test = require('node:test');
const assert = require('node:assert/strict');
process.env.AGENT_MANAGER_REPO_ROOT = process.env.AGENT_MANAGER_REPO_ROOT || require('node:os').tmpdir();
process.env.AGENT_MANAGER_PIPELINE_DIR = process.env.AGENT_MANAGER_PIPELINE_DIR || require('node:os').tmpdir();
const stage = require('./review-executed-verification.js');
const reviewTask = require('./review-task.js');
const { reviewTask: runReviewTask } = reviewTask;
const fs = require('node:fs');
const path = require('node:path');

// Load a fresh copy of the stage with precheckPatch replaced by a stub (the stage destructures it at load time).
function loadStageWithPrecheck(fakePrecheck) {
  const preFile = require.resolve('./lib/verification-patch-precheck.js');
  const stageFile = require.resolve('./review-executed-verification.js');
  const savedPre = require.cache[preFile];
  const savedStage = require.cache[stageFile];
  require.cache[preFile] = { id: preFile, filename: preFile, loaded: true, exports: { precheckPatch: fakePrecheck } };
  delete require.cache[stageFile];
  try {
    return require('./review-executed-verification.js');
  } finally {
    delete require.cache[stageFile];
    if (savedPre) require.cache[preFile] = savedPre; else delete require.cache[preFile];
    if (savedStage) require.cache[stageFile] = savedStage;
  }
}

// A directory that passes the stage's "is a git worktree" check (has a .git entry); precheck itself is stubbed.
function fakeWorktree() {
  const dir = fs.mkdtempSync(path.join(require('node:os').tmpdir(), 'exec-verify-'));
  fs.mkdirSync(path.join(dir, '.git'));
  return dir;
}

test('patch-apply-failed: the reason names the affected file and the first stderr line, and the verifier never runs', () => {
  const stage2 = loadStageWithPrecheck(() => ({ kind: 'patch-apply-failed',
    detail: 'the diff does not apply to the scratch worktree: error: patch failed: src/example.js:3\nerror: src/example.js: patch does not apply',
    conflictDetail: [{ filePath: 'src/example.js' }] }));
  const task = Fx.task();
  let verifyCalls = 0;
  const result = stage2.runExecutedVerificationStage({ task, repoRoot: fakeWorktree(), pipelineDir: '/p',
    verifyDiffFn: () => { verifyCalls += 1; return { status: 'passed', reasons: [], tests: { ran: [], passed: true, failures: [] }, commands: [] }; },
    recordModelOutcome: () => {}, factCheckVerdict: 'pass' });
  assert.equal(task.status, 'needs-clarification');
  assert.equal(task.verdictCause, 'diff-not-applied');
  assert.equal(result.verdict, 'blocked');
  assert.equal(task.blockedReason, 'the diff does not apply to the scratch worktree (file: src/example.js): error: patch failed: src/example.js:3');
  assert.ok(!task.blockedReason.includes('[object Object]'));
  assert.equal(verifyCalls, 0);
});

test('patch-apply-failed with no conflict entry and no stderr falls back to fixed text', () => {
  const stage2 = loadStageWithPrecheck(() => ({ kind: 'patch-apply-failed',
    detail: 'the diff does not apply to the scratch worktree: ', conflictDetail: [] }));
  const task = Fx.task();
  const result = stage2.runExecutedVerificationStage({ task, repoRoot: fakeWorktree(), pipelineDir: '/p',
    verifyDiffFn: () => { throw new Error('verifier must not run'); },
    recordModelOutcome: () => {}, factCheckVerdict: 'pass' });
  assert.equal(task.status, 'needs-clarification');
  assert.equal(result.verdict, 'blocked');
  assert.equal(task.blockedReason, 'the diff does not apply to the scratch worktree (file: unknown file): no stderr captured');
});

class Fx {
  static task(over = {}) {
    return { id: 't1', source: 'adhoc', domain: 'adhoc', adhocResolution: 'implemented', history: [],
      rawDiff: 'diff --git a/src/a.js b/src/a.js\n--- a/src/a.js\n+++ b/src/a.js\n@@ -1 +1 @@\n-x\n+y\n', acceptanceResults: [], ...over };
  }

  static run(task, verdictOrFn, extra = {}) {
    const calls = { outcomes: [], verify: [] };
    const verifyDiffFn = typeof verdictOrFn === 'function' ? verdictOrFn : (a) => { calls.verify.push(a); return verdictOrFn; };
    const result = stage.runExecutedVerificationStage({ task, repoRoot: '/nonexistent-repo', pipelineDir: '/p', verifyDiffFn,
      recordModelOutcome: (o) => calls.outcomes.push(o), factCheckVerdict: 'pass', ...extra });
    return { result, calls };
  }
}

test('a failed verification blocks before any vote and records why', () => {
  const task = Fx.task();
  const { result, calls } = Fx.run(task, { status: 'failed', reasons: ['covering tests failed'], tests: { ran: ['a.test.js'], passed: false, failures: ['x'] }, commands: [] });
  assert.equal(result.verdict, 'blocked');
  assert.equal(result.blockedStage, 'review');
  assert.equal(result.factCheckVerdict, 'pass');
  assert.equal(task.reviewProvider, 'deterministic-executed-verification');
  assert.equal(calls.outcomes[0].outcome, 'rejected');
  assert.equal(task.executedVerification.result, 'failed');
});

test('the verifier is handed the task id, the diff, the repo root and the pipeline dir', () => {
  const task = Fx.task();
  const { calls } = Fx.run(task, { status: 'passed', reasons: [], tests: { ran: [], passed: true, failures: [] }, commands: [] });
  assert.equal(calls.verify.length, 1);
  assert.equal(calls.verify[0].taskId, 't1');
  assert.equal(calls.verify[0].rawDiff, task.rawDiff);
  assert.equal(calls.verify[0].repoRoot, '/nonexistent-repo');
  assert.equal(calls.verify[0].pipelineDir, '/p');
});

test('passed and inconclusive let the review carry on (null) and are recorded', () => {
  for (const status of ['passed', 'inconclusive']) {
    const task = Fx.task();
    const { result } = Fx.run(task, { status, reasons: [], tests: { ran: [], passed: true, failures: [] }, commands: [] });
    assert.equal(result, null, status);
    assert.equal(task.executedVerification.result, status);
  }
});

test('no diff, or the kill switch, skips the stage without calling the verifier', () => {
  const noDiff = Fx.task({ rawDiff: '' });
  let calls = 0;
  const counting = () => { calls += 1; return { status: 'passed', reasons: [], tests: { ran: [], passed: true, failures: [] }, commands: [] }; };
  assert.equal(Fx.run(noDiff, counting).result, null);
  assert.equal(calls, 0, 'no diff: the verifier is not called');
  const saved = process.env.AGENT_MANAGER_REVIEW_EXECUTED_VERIFY;
  process.env.AGENT_MANAGER_REVIEW_EXECUTED_VERIFY = 'false';
  try {
    assert.equal(Fx.run(Fx.task(), counting).result, null);
    assert.equal(calls, 0, 'kill switch: the verifier is not called');
  } finally {
    if (saved === undefined) delete process.env.AGENT_MANAGER_REVIEW_EXECUTED_VERIFY;
    else process.env.AGENT_MANAGER_REVIEW_EXECUTED_VERIFY = saved;
  }
});

test('a verifier that throws is non-fatal: the stage returns null', () => {
  const task = Fx.task();
  const { result } = Fx.run(task, () => { throw new Error('sandbox missing'); });
  assert.equal(result, null);
  assert.equal(task.executedVerification, undefined);
});

test('diffTouchesOnlyTestFiles: test-only, mixed, empty and header-less diffs', () => {
  const d = (...files) => files.map((f) => `diff --git a/${f} b/${f}\n--- a/${f}\n+++ b/${f}\n`).join('');
  assert.equal(stage.diffTouchesOnlyTestFiles(d('src/a.test.js', 'tests/b.js')), true);
  assert.equal(stage.diffTouchesOnlyTestFiles(d('src/a.test.js', 'src/a.js')), false);
  assert.equal(stage.diffTouchesOnlyTestFiles(''), false);
  assert.equal(stage.diffTouchesOnlyTestFiles(null), false);
  assert.equal(stage.diffTouchesOnlyTestFiles('some text with no diff headers'), false);
  assert.equal(stage.diffTouchesOnlyTestFiles('--- a/x.spec.js\n+++ b/x.spec.js\n'), true);
});

function gitIn(cwd, args) {
  return require('node:child_process').execFileSync('git', args, { cwd, stdio: 'pipe', encoding: 'utf8', env: { ...process.env, GIT_AUTHOR_NAME: 't', GIT_AUTHOR_EMAIL: 't@t', GIT_COMMITTER_NAME: 't', GIT_COMMITTER_EMAIL: 't@t' } });
}

// A real repo with an origin: main has src/a.js; with withHubBranch, a 'hub' branch on origin also adds src/hub-only.js (main lacks it).
function stackedFixture({ withHubBranch }) {
  const fs = require('node:fs');
  const os = require('node:os');
  const path = require('node:path');
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'precheck-stacked-'));
  const bare = path.join(root, 'origin.git');
  const repo = path.join(root, 'repo');
  fs.mkdirSync(repo);
  gitIn(root, ['init', '-q', '--bare', '-b', 'main', bare]);
  gitIn(repo, ['init', '-q', '-b', 'main']);
  fs.mkdirSync(path.join(repo, 'src'));
  fs.writeFileSync(path.join(repo, 'src', 'a.js'), 'a\n');
  gitIn(repo, ['add', '.']);
  gitIn(repo, ['commit', '-q', '-m', 'main']);
  gitIn(repo, ['remote', 'add', 'origin', bare]);
  gitIn(repo, ['push', '-q', 'origin', 'main']);
  if (withHubBranch) {
    gitIn(repo, ['checkout', '-q', '-b', 'hub']);
    fs.writeFileSync(path.join(repo, 'src', 'hub-only.js'), 'x\n');
    gitIn(repo, ['add', '.']);
    gitIn(repo, ['commit', '-q', '-m', 'hub piece']);
    gitIn(repo, ['push', '-q', 'origin', 'hub']);
    gitIn(repo, ['checkout', '-q', 'main']);
  }
  return { repo, cleanup: () => fs.rmSync(root, { recursive: true, force: true }) };
}

test('a failed status blocks on a real small repo with an origin and leaves no base-scratch folder', () => {
  const fs = require('node:fs');
  const path = require('node:path');
  const os = require('node:os');
  const fx = stackedFixture({ withHubBranch: false });
  const pdir = fs.mkdtempSync(path.join(os.tmpdir(), 'ev-pipe-'));
  try {
    const task = Fx.task({ rawDiff: 'diff --git a/src/a.js b/src/a.js\n--- a/src/a.js\n+++ b/src/a.js\n@@ -1 +1 @@\n-a\n+b\n' });
    const result = stage.runExecutedVerificationStage({ task, repoRoot: fx.repo, pipelineDir: pdir,
      verifyDiffFn: () => ({ status: 'failed', reasons: ['covering tests failed'], tests: { ran: ['src/a.test.js'], passed: false, failures: ['boom'], raw: 'not ok 1 - boom' }, commands: [] }),
      recordModelOutcome: () => {}, factCheckVerdict: 'pass' });
    assert.equal(result.verdict, 'blocked');
    assert.deepEqual(fs.readdirSync(pdir).filter((n) => n.startsWith('base-scratch-')), []);
  } finally {
    fx.cleanup();
    fs.rmSync(pdir, { recursive: true, force: true });
  }
});

test('a not ok line in the raw output stays in the block reason, which stays under 1600 characters', () => {
  const raw = 'not ok 3 - the thing\n' + 'x'.repeat(5000);
  const { result } = Fx.run(Fx.task(), { status: 'failed', reasons: ['tests failed'], tests: { ran: ['a.test.js'], passed: false, failures: [], raw }, commands: [] });
  assert.equal(result.verdict, 'blocked');
  assert.ok(result.blockedReason.includes('not ok 3 - the thing'), 'the failure line is kept');
  assert.ok(result.blockedReason.length < 1600, `reason is ${result.blockedReason.length} chars`);
});

test('raw output with no failure line keeps its last 1200 characters in the block reason', () => {
  const raw = 'x'.repeat(3000) + 'END';
  const { result } = Fx.run(Fx.task(), { status: 'failed', reasons: ['tests failed'], tests: { ran: ['a.test.js'], passed: false, failures: [], raw }, commands: [] });
  assert.equal(result.verdict, 'blocked');
  assert.ok(result.blockedReason.includes(raw.slice(-1200)), 'the last 1200 characters are kept');
});

test('a failed status with no parsed failure names still blocks', () => {
  const task = Fx.task();
  const { result } = Fx.run(task, { status: 'failed', reasons: ['tests failed'], tests: { ran: ['a.test.js'], passed: false, failures: [], raw: '' }, commands: [] });
  assert.equal(result.verdict, 'blocked');
});

test('a 3 MB test output gives a block reason under 1600 characters', () => {
  const task = Fx.task();
  const { result } = Fx.run(task, { status: 'failed', reasons: ['tests failed'], tests: { ran: ['a.test.js'], passed: false, failures: [], raw: 'x'.repeat(3 * 1024 * 1024) }, commands: [] });
  assert.equal(result.verdict, 'blocked');
  assert.ok(result.blockedReason.length < 1600, `reason is ${result.blockedReason.length} chars`);
});

const HUB_ONLY_DIFF = 'diff --git a/src/hub-only.js b/src/hub-only.js\n--- a/src/hub-only.js\n+++ b/src/hub-only.js\n@@ -1 +1 @@\n-x\n+y\n';

function runStageOn(repo, task) {
  return stage.runExecutedVerificationStage({ task, repoRoot: repo, pipelineDir: repo,
    verifyDiffFn: () => ({ status: 'passed', reasons: [], tests: { ran: [], passed: true, failures: [] }, commands: [] }),
    recordModelOutcome: () => {}, factCheckVerdict: 'pass' });
}

test('a stacked piece editing a file only its hub branch has is not blocked diff-not-applied', () => {
  const fx = stackedFixture({ withHubBranch: true });
  try {
    const task = Fx.task({ rawDiff: HUB_ONLY_DIFF, stacked: { branch: 'hub' } });
    runStageOn(fx.repo, task);
    assert.notEqual(task.verdictCause, 'diff-not-applied');
  } finally { fx.cleanup(); }
});

test('a non-stacked piece editing a file missing from the checkout is blocked diff-not-applied', () => {
  const fx = stackedFixture({ withHubBranch: true });
  try {
    const task = Fx.task({ rawDiff: HUB_ONLY_DIFF });
    const result = runStageOn(fx.repo, task);
    assert.equal(result.verdict, 'blocked');
    assert.equal(task.verdictCause, 'diff-not-applied');
    assert.equal(task.status, 'needs-clarification');
  } finally { fx.cleanup(); }
});

test('review-task.js still exports the helpers that moved', () => {
  for (const name of ['extractTaskDiff', 'summariseExecutedVerification', 'executedVerificationBlockReason', 'isHubChildTask', 'summariseGateReplay', 'EXECUTED_VERIFY_BUDGET_MS']) {
    assert.strictEqual(reviewTask[name], stage[name], name);
  }
});

test('review-task.js and the stage module do not require each other', () => {
  const path = require('node:path');
  const { buildGraph } = require('../scripts/import-cycles.js');
  const graph = buildGraph(path.join(__dirname, '..'));
  assert.equal(graph.all['src/review-executed-verification.js'].includes('src/review-task.js'), false);
});

test('end to end through reviewTask: the verifier is handed the pipeline dir runReview was given', async () => {
  const fs = require('node:fs');
  const os = require('node:os');
  const path = require('node:path');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'review-ev-e2e-'));
  const repoRoot = path.join(dir, 'repo');
  fs.mkdirSync(repoRoot);
  const domainsPath = path.join(dir, 'task-domains.json');
  fs.writeFileSync(domainsPath, JSON.stringify({ default: { workDirKind: 'repoRoot', successCheck: 'git-branch-diff' } }));
  const task = { id: 'e2e-1', domain: 'default', source: 'manual', title: 'Fix the thing', adhocResolution: 'implemented', planResponse: '1. Change a.js.',
    implementResponse: '{"mode":"edit","file":"src/a.js","find":"a","replace":"b"}', acceptanceCriteria: ['the helper works'],
    acceptanceResults: [{ criterion: 'the helper works', check: '`node --test src/a.test.js`', result: 'PASS', pass: true }],
    rawDiff: 'diff --git a/src/a.js b/src/a.js\n--- a/src/a.js\n+++ b/src/a.js\n@@ -1 +1 @@\n-a\n+b\n', history: [] };
  let seen = null;
  const saved = process.env.AGENT_MANAGER_REVIEW_EXECUTED_VERIFY;
  process.env.AGENT_MANAGER_REVIEW_EXECUTED_VERIFY = 'true';
  try {
    await runReviewTask(task, { repoRoot, domainsPath, pipelineDir: '/the/pipeline/dir', recordModelOutcome: () => {},
      localMajorityVote: async () => ({ confident: true, verdict: 'APPROVE', votes: [{ verdict: 'APPROVE', reasoning: 'ok' }], realVoteCount: 3, requestedVotes: 3 }),
      verifyDiffFn: (a) => { seen = a; return { status: 'passed', reasons: [], tests: { ran: [], passed: true, failures: [] }, commands: [] }; } });
  } finally {
    if (saved === undefined) delete process.env.AGENT_MANAGER_REVIEW_EXECUTED_VERIFY;
    else process.env.AGENT_MANAGER_REVIEW_EXECUTED_VERIFY = saved;
  }
  assert.ok(seen, 'the verifier was called through runReview');
  assert.equal(seen.pipelineDir, '/the/pipeline/dir');
  assert.equal(seen.repoRoot, repoRoot);
});

test('a diff that does not apply is blocked with the deterministic-patch-apply provider', () => {
  const fx = stackedFixture({ withHubBranch: true });
  try {
    const task = Fx.task({ rawDiff: HUB_ONLY_DIFF });
    const result = runStageOn(fx.repo, task);
    assert.equal(result.verdict, 'blocked');
    assert.equal(task.verdictCause, 'diff-not-applied');
    assert.equal(task.reviewProvider, 'deterministic-patch-apply');
    assert.match(task.blockedReason, /does not exist in index/);
  } finally { fx.cleanup(); }
});

test('a deterministic patch-apply block stays blocked through checkBlockSymbols with its reason', () => {
  const fx = stackedFixture({ withHubBranch: true });
  try {
    const task = Fx.task({ rawDiff: HUB_ONLY_DIFF });
    runStageOn(fx.repo, task);
    const reason = task.blockedReason;
    const result = { succeeded: true, verdict: 'blocked', blockedReason: reason, blockedStage: 'review' };
    // Stand-in for the symbol verifier: it reads 'in' from the reason and finds it on master.
    let verifierCalls = 0;
    const verifyFindsIn = () => { verifierCalls += 1; return { droppedClaims: [{ symbol: 'in' }], verifiedReasons: [] }; };
    reviewTask.checkBlockSymbols(task, result, fx.repo, verifyFindsIn);
    assert.equal(verifierCalls, 0, 'the symbol verifier is not consulted for a deterministic block');
    assert.equal(result.verdict, 'blocked');
    assert.equal(task.blockedReason, reason);
  } finally { fx.cleanup(); }
});

test('an inconclusive result renders tests passed: not known with its reason, never tests passed: no', () => {
  const { finishedDiffLines } = require('./review-claim-verdict.js');
  const ev = { ran: true, result: 'inconclusive', tests: { ran: ['a.test.js'], passed: null, failures: [] } };
  const lines = finishedDiffLines(ev);
  assert.ok(lines.some((l) => l === 'tests passed: not known (no covering test ran)'));
  assert.ok(!lines.some((l) => /tests passed: no\b/.test(l)));
});

test('a file with no runner or that could not start is named on the inconclusive line', () => {
  const { finishedDiffLines } = require('./review-claim-verdict.js');
  const ev = { ran: true, result: 'inconclusive', tests: { ran: [], passed: null, failures: [] } };
  const noRunner = finishedDiffLines(ev, { verdict: 'inconclusive', basis: 'inconclusive', reason: 'noRunner', file: 'src/view.tsx' });
  assert.ok(noRunner.includes('tests passed: not known (no test runner for src/view.tsx)'));
  const couldNot = finishedDiffLines(ev, { verdict: 'inconclusive', basis: 'inconclusive', reason: 'couldNotStart', file: 'src/tool.js' });
  assert.ok(couldNot.includes('tests passed: not known (src/tool.js could not start)'));
});

test('a pass from a confirmed command says so, and a test-backed pass keeps its exact line', () => {
  const { finishedDiffLines } = require('./review-claim-verdict.js');
  const cmd = finishedDiffLines({ ran: true, result: 'passed', tests: { ran: [], passed: false, failures: [] }, commands: [{ exitCode: 0 }] });
  assert.ok(cmd.includes('basis: passed from a confirmed command (exit 0)'));
  assert.ok(!cmd.some((l) => /tests passed: yes/.test(l)));
  const tests = finishedDiffLines({ ran: true, result: 'passed', tests: { ran: ['a.test.js'], passed: true, passedFiles: ['a.test.js'], failures: [] } });
  assert.ok(tests.includes('tests passed: yes; passed file(s): 1; failed test(s): 0'));
});

test('a whitespace-only diff never reaches the verify or provider path', () => {
  const fx = stackedFixture({ withHubBranch: false });
  try {
    const task = Fx.task({ rawDiff: '   \n' });
    const result = runStageOn(fx.repo, task);
    // extractTaskDiff already drops a whitespace-only diff, so the stage never reaches precheckPatch's patch-empty branch.
    assert.equal(result, null, 'a whitespace-only diff is not a diff: the stage does not run');
    assert.equal(task.reviewProvider, undefined);
  } finally { fx.cleanup(); }
});
