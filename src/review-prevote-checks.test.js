'use strict';
require('./test-tmp-cleanup');   // removes the temp folders this file makes (src/test-tmp-cleanup.js)

// review-prevote-checks.js: the checks that run just before the vote (P6.5a): the edit-set syntax gate, the hit-count gate and the runner that also calls
// the executed-verification stage and the advisory checks. The stages' own argument plumbing is pinned by review-executed-verification.test.js and
// review-advisory-checks.test.js through reviewTask(); here: each gate directly, the runner's order, and end-to-end calls for the two gates.

process.env.AGENT_MANAGER_REPO_ROOT = process.env.AGENT_MANAGER_REPO_ROOT || require('node:os').tmpdir();
process.env.AGENT_MANAGER_PIPELINE_DIR = process.env.AGENT_MANAGER_PIPELINE_DIR || require('node:os').tmpdir();

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const prevote = require('./review-prevote-checks.js');
const reviewTask = require('./review-task.js');
const { clearRegistry, registerTaskSource } = require('./task-source-registry.js');

class Fx {
  static task(over = {}) {
    return { id: 'pv-1', domain: 'default', source: 'trouble_log', title: 't', planResponse: 'p', abCallId: 'call-pv', history: [], promptContext: {},
      implementResponse: '[{"mode":"create","file":"good.js","content":"module.exports = 1;\\n"}]', ...over };
  }

  static ctx(over = {}) {
    const outcomes = [];
    const task = over.task || Fx.task();
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pv-repo-'));
    return { task, repoRoot: dir, repoRootForCheck: dir, pipelineDir: '/p', factCheckVerdict: 'pass', recordModelOutcome: (o) => outcomes.push(o), outcomes,
      trimmedImplResponse: (task.implementResponse || '').trim(), ...over };
  }

  static withEnv(name, value, fn) {
    const saved = process.env[name];
    if (value === undefined) delete process.env[name]; else process.env[name] = value;
    try { return fn(); } finally { if (saved === undefined) delete process.env[name]; else process.env[name] = saved; }
  }

  static fixture() {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'review-prevote-'));
    const repoRoot = path.join(dir, 'repo');
    const secondBrainDir = path.join(dir, 'sb');
    const pipelineDir = path.join(dir, 'pipeline');
    for (const d of [repoRoot, secondBrainDir, pipelineDir]) fs.mkdirSync(d);
    const domainsPath = path.join(dir, 'task-domains.json');
    fs.writeFileSync(domainsPath, JSON.stringify({ default: { workDirKind: 'repoRoot', successCheck: 'git-branch-diff' } }));
    return { dir, repoRoot, secondBrainDir, pipelineDir, domainsPath };
  }
}

const BAD_JS = '[{"mode":"create","file":"bad.js","content":"function ( {{\\n"}]';

test('editSetSyntaxGate blocks an edit set that does not parse, stamps the coverage on the task and records the outcome', () => {
  clearRegistry();
  const ctx = Fx.ctx({ task: Fx.task({ implementResponse: BAD_JS }), factCheckVerdict: 'flagged' });
  const r = prevote.editSetSyntaxGate(ctx);
  assert.equal(r.verdict, 'blocked');
  assert.equal(r.blockedStage, 'review');
  assert.equal(r.factCheckVerdict, 'flagged');
  assert.match(r.blockedReason, /^Deterministic gate: edit-set-syntax -- /);
  assert.equal(ctx.task.reviewProvider, 'deterministic-edit-set-syntax');
  assert.deepEqual(ctx.task.editSetSyntax.failed, ['bad.js']);
  assert.equal(ctx.outcomes.length, 1);
  assert.equal(ctx.outcomes[0].callId, 'call-pv');
  assert.equal(ctx.outcomes[0].outcome, 'rejected');
  assert.equal(ctx.task.history.some((h) => h.stage === 'blocked'), true);
});

test('editSetSyntaxGate passes a parsing edit set (and stamps it), is advisory or off by environment, and ignores prose and tasks with their own apply', () => {
  clearRegistry();
  const good = Fx.ctx();
  assert.equal(prevote.editSetSyntaxGate(good), null);
  assert.deepEqual(good.task.editSetSyntax.checked, ['good.js']);
  Fx.withEnv('AGENT_MANAGER_EDIT_SYNTAX_GATE', 'advisory', () => {
    const adv = Fx.ctx({ task: Fx.task({ implementResponse: BAD_JS }) });
    assert.equal(prevote.editSetSyntaxGate(adv), null);
    assert.equal(adv.task.history.some((h) => h.stage === 'advisory'), true);
    assert.equal(adv.outcomes.length, 0);
  });
  Fx.withEnv('AGENT_MANAGER_EDIT_SYNTAX_GATE', 'off', () => {
    const off = Fx.ctx({ task: Fx.task({ implementResponse: BAD_JS }) });
    assert.equal(prevote.editSetSyntaxGate(off), null);
    assert.equal(off.task.editSetSyntax, undefined);
  });
  assert.equal(prevote.editSetSyntaxGate(Fx.ctx({ task: Fx.task({ implementResponse: 'Just prose, no edit set.' }) })), null);
  registerTaskSource('pv_applies', { priority: 5, next: () => null, apply: () => {} });
  const own = Fx.ctx({ task: Fx.task({ source: 'pv_applies', implementResponse: BAD_JS }) });
  assert.equal(prevote.editSetSyntaxGate(own), null);
  assert.equal(own.task.editSetSyntax, undefined);
  clearRegistry();
});

test('hitCountGate blocks a mismatched asserted grep count using the fact-check root, honours the kill switch, and passes a matching or missing assertion', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'pv-hit-'));
  fs.writeFileSync(path.join(root, 'sample.js'), 'foo\nbar\nfoo\n');
  const mk = (criteria, over = {}) => Fx.ctx({ task: Fx.task({ acceptanceCriteria: criteria, rawDiff: '' }), repoRoot: '/not/the/root', repoRootForCheck: root, ...over });
  const bad = mk(['`grep -n foo sample.js` returns exactly 3 hits']);
  const r = prevote.hitCountGate(bad);
  assert.equal(r.verdict, 'blocked');
  assert.match(r.blockedReason, /actual 2, expected 3/);
  assert.equal(bad.task.reviewProvider, 'deterministic-hit-count');
  assert.equal(bad.outcomes[0].outcome, 'rejected');
  assert.equal(prevote.hitCountGate(mk(['`grep -n foo sample.js` returns exactly 2 hits'])), null);
  assert.equal(prevote.hitCountGate(mk(['just a prose criterion'])), null);
  assert.equal(prevote.hitCountGate(mk([])), null);
  Fx.withEnv('AGENT_MANAGER_HIT_COUNT_GATE', 'false', () => assert.equal(prevote.hitCountGate(mk(['`grep -n foo sample.js` returns exactly 3 hits'])), null));
});

test('runPreVoteChecks runs the edit-set gate first, then the stages, then the hit-count gate, and returns null when nothing fires', () => {
  clearRegistry();
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'pv-run-'));
  fs.writeFileSync(path.join(root, 'sample.js'), 'foo\n');
  const none = () => ({ inert: [], overlaps: [], uses: [], paths: [] });
  const base = (over) => { const c = Fx.ctx({ repoRoot: root, repoRootForCheck: root, verifyDiffFn: none, findInertFn: none, findOverlapFn: none, findUndefinedFn: none, findSkipPathsFn: none, ...over }); return c; };
  assert.equal(prevote.runPreVoteChecks(base({})), null);
  const both = base({ task: Fx.task({ implementResponse: BAD_JS, acceptanceCriteria: ['`grep -n foo sample.js` returns exactly 9 hits'] }) });
  prevote.runPreVoteChecks(both);
  assert.equal(both.task.reviewProvider, 'deterministic-edit-set-syntax', 'the edit-set gate runs before the hit-count gate');
  const hitOnly = base({ task: Fx.task({ acceptanceCriteria: ['`grep -n foo sample.js` returns exactly 9 hits'] }) });
  assert.equal(prevote.runPreVoteChecks(hitOnly).verdict, 'blocked');
  assert.equal(hitOnly.task.reviewProvider, 'deterministic-hit-count');
});

const PRINCIPLES_FILE = (draft) => `---
name: principles
---
# Principles
${draft ? '\nDRAFT: these principles are not yet binding.\n' : ''}
## P-1 Triggers, not polls
Rule: Wake on events, not timers.
Why: Polling wastes cycles.
Plan question: What event wakes this?
Review check: no timers
Source: ADR-0024
`;

function principleCtx(skillText, { cited = true, answer = '', rawDiff = 'diff --git a/src/foo.js b/src/foo.js\n+setInterval(tick);' } = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pv-principles-'));
  const file = path.join(dir, 'SKILL.md');
  if (skillText !== null) fs.writeFileSync(file, skillText);
  const task = Fx.task({ rawDiff, plan: { principles: cited ? [{ id: 'P-1', answer: answer }] : [] } });
  return { file, ctx: Fx.ctx({ task }) };
}

test('principleReviewGate: a broken principle in a live principles file is a needs-work verdict naming its P-number, recorded as a rejected outcome', () => {
  const { file, ctx } = principleCtx(PRINCIPLES_FILE(false));
  const r = Fx.withEnv('AGENT_MANAGER_PRINCIPLES_PATH', file, () => prevote.principleReviewGate(ctx));
  assert.equal(r.verdict, 'needs-work');
  assert.equal(r.blockedStage, 'review');
  assert.match(r.blockedReason, /^Principle review: P-1 no timers/);
  assert.equal(ctx.task.reviewProvider, 'principle-review');
  assert.equal(ctx.outcomes.length, 1);
  assert.equal(ctx.outcomes[0].outcome, 'rejected');
  assert.ok(ctx.task.history.some((h) => h.stage === 'needs-work' && /P-1/.test(h.detail)));
});

test('principleReviewGate: the refusal carries reasons[0] equal to blockedReason, naming the P-number and its words', () => {
  const { file, ctx } = principleCtx(PRINCIPLES_FILE(false));
  const r = Fx.withEnv('AGENT_MANAGER_PRINCIPLES_PATH', file, () => prevote.principleReviewGate(ctx));
  assert.equal(r.verdict, 'needs-work');
  assert.equal(r.reasons[0], r.blockedReason);
  assert.match(r.reasons[0], /P-1/);
  assert.match(r.reasons[0], /no timers/);
});

test('principleReviewGate: a DRAFT principles file only records an advisory note, and a clean diff, an uncited principle or a disabled check pass', () => {
  const draft = principleCtx(PRINCIPLES_FILE(true));
  assert.equal(Fx.withEnv('AGENT_MANAGER_PRINCIPLES_PATH', draft.file, () => prevote.principleReviewGate(draft.ctx)), null);
  assert.ok(draft.ctx.task.history.some((h) => h.stage === 'advisory' && /P-1/.test(h.detail)));
  assert.equal(draft.ctx.outcomes.length, 0);
  const clean = principleCtx(PRINCIPLES_FILE(false), { rawDiff: 'diff --git a/src/foo.js b/src/foo.js\n+console.log(1);' });
  assert.equal(Fx.withEnv('AGENT_MANAGER_PRINCIPLES_PATH', clean.file, () => prevote.principleReviewGate(clean.ctx)), null);
  const uncited = principleCtx(PRINCIPLES_FILE(false), { cited: false, rawDiff: 'diff --git a/src/foo.js b/src/foo.js\n+console.log(1);' });
  assert.equal(Fx.withEnv('AGENT_MANAGER_PRINCIPLES_PATH', uncited.file, () => prevote.principleReviewGate(uncited.ctx)), null);
  const off = principleCtx(PRINCIPLES_FILE(false));
  Fx.withEnv('AGENT_MANAGER_PRINCIPLES', 'false', () => Fx.withEnv('AGENT_MANAGER_PRINCIPLES_PATH', off.file, () => assert.equal(prevote.principleReviewGate(off.ctx), null)));
  assert.equal(off.ctx.task.history.length, 0);
});

test('principleReviewGate: records one line on every review, P-number first (ok, none apply, and a failure)', () => {
  const lines = (c) => c.ctx.task.history.filter((h) => /^principles checked:/.test(h.detail)).map((h) => h.detail);
  const clean = principleCtx(PRINCIPLES_FILE(false), { rawDiff: 'diff --git a/src/foo.js b/src/foo.js\n+console.log(1);' });
  Fx.withEnv('AGENT_MANAGER_PRINCIPLES_PATH', clean.file, () => prevote.principleReviewGate(clean.ctx));
  assert.deepEqual(lines(clean), ['principles checked: P-1 ok']);
  const none = principleCtx(PRINCIPLES_FILE(false), { cited: false, rawDiff: 'diff --git a/src/foo.js b/src/foo.js\n+console.log(1);' });
  Fx.withEnv('AGENT_MANAGER_PRINCIPLES_PATH', none.file, () => prevote.principleReviewGate(none.ctx));
  assert.deepEqual(lines(none), ['principles checked: none apply']);
  const bad = principleCtx(PRINCIPLES_FILE(false), { cited: false });
  const r = Fx.withEnv('AGENT_MANAGER_PRINCIPLES_PATH', bad.file, () => prevote.principleReviewGate(bad.ctx));
  assert.deepEqual(lines(bad), ['principles checked: P-1 FAIL']);
  assert.equal(r.verdict, 'needs-work');
  assert.match(r.blockedReason, /P-1.*plan did not cite P-1/);
});

test('principleReviewGate: an unreadable principles file lets the review go on and records that principles were not checked', () => {
  const gone = principleCtx(null);
  assert.equal(Fx.withEnv('AGENT_MANAGER_PRINCIPLES_PATH', gone.file, () => prevote.principleReviewGate(gone.ctx)), null);
  assert.ok(gone.ctx.task.history.some((h) => h.stage === 'advisory' && /^principles not checked: no principles skill file/.test(h.detail)));
});

test('truncation refusal carries reasons[0] equal to blockedReason', () => {
  clearRegistry();
  // The gate matches a structured hunk line, so the line is assembled at runtime; the source never holds the literal the gate matches.
  const unknownLine = ['hunk', ' 1', ': UNKNOWN'].join('');
  const ctx = Fx.ctx({ task: Fx.task({ implementResponse: `NO CORRECTNESS ISSUES\n- ${unknownLine}` }) });
  const r = prevote.runPreVoteChecks(ctx);
  assert.equal(r.verdict, 'blocked');
  assert.match(r.blockedReason, /^unverified hunk\(s\)/);
  assert.equal(r.reasons[0], r.blockedReason);
});

test('runPreVoteChecks runs the principle gate after the advisory stages and before the hit-count gate', () => {
  clearRegistry();
  const none = () => ({ inert: [], overlaps: [], uses: [], paths: [] });
  const { file, ctx } = principleCtx(PRINCIPLES_FILE(false));
  Object.assign(ctx, { verifyDiffFn: none, findInertFn: none, findOverlapFn: none, findUndefinedFn: none, findSkipPathsFn: none });
  const r = Fx.withEnv('AGENT_MANAGER_PRINCIPLES_PATH', file, () => prevote.runPreVoteChecks(ctx));
  assert.equal(r.verdict, 'needs-work');
  assert.equal(ctx.task.reviewProvider, 'principle-review');
});

test('end to end through reviewTask(): a syntax-broken edit set is blocked with the recorded outcome and the fact-check label', async () => {
  const f = Fx.fixture();
  clearRegistry();
  registerTaskSource('pv_e2e', { priority: 5, next: () => null });
  const outcomes = [];
  const task = Fx.task({ id: 'pv-e2e', source: 'pv_e2e', implementResponse: BAD_JS });
  const result = await reviewTask.reviewTask(task, { repoRoot: f.repoRoot, secondBrainDir: f.secondBrainDir, domainsPath: f.domainsPath, pipelineDir: f.pipelineDir,
    recordModelOutcome: (o) => outcomes.push(o), localMajorityVote: async () => { throw new Error('no vote expected'); } });
  clearRegistry();
  assert.equal(result.verdict, 'blocked');
  assert.match(result.blockedReason, /edit-set-syntax/);
  assert.equal(task.reviewProvider, 'deterministic-edit-set-syntax');
  assert.equal(typeof result.factCheckVerdict, 'string');
  assert.equal(outcomes.length, 1);
});

test('end to end through reviewTask(): the hit-count gate checks the repo the fact-check used, not the caller repoRoot', async () => {
  const f = Fx.fixture();
  fs.writeFileSync(path.join(f.repoRoot, 'sample.js'), 'foo\n');
  clearRegistry();
  registerTaskSource('pv_e2e_hit', { priority: 5, next: () => null });
  const task = Fx.task({ id: 'pv-e2e2', source: 'pv_e2e_hit', implementResponse: '```diff\n--- a/sample.js\n+++ b/sample.js\n@@ -1 +1 @@\n-foo\n+foo\n```',
    acceptanceCriteria: ['`grep -n foo sample.js` returns exactly 4 hits'], rawDiff: '' });
  const result = await reviewTask.reviewTask(task, { repoRoot: f.repoRoot, secondBrainDir: f.secondBrainDir, domainsPath: f.domainsPath, pipelineDir: f.pipelineDir,
    recordModelOutcome: () => {}, localMajorityVote: async () => { throw new Error('no vote expected'); } });
  clearRegistry();
  assert.equal(result.verdict, 'blocked');
  assert.match(result.blockedReason, /actual 1, expected 4/);
});

test('the pre-vote module does not require review-task.js (no import cycle)', () => {
  const { buildGraph } = require('../scripts/import-cycles.js');
  const graph = buildGraph(path.join(__dirname, '..'));
  assert.equal(graph.all['src/review-prevote-checks.js'].includes('src/review-task.js'), false);
});

// Unnamed-deletion gate (2026-12-09, agent-manager task ...1796787293658). The fixture is the real file list of the pipeline-ops hand carry @15e79f1
// (5 new grill-review files, and 4 merged dedupe-gate files deleted that the task never named), trimmed to its headers and first hunk lines.
const DELETION_FIXTURE = fs.readFileSync(path.join(__dirname, 'fixtures', 'unnamed-deletion-15e79f1.diff'), 'utf8');
const GRILL_FF1_TITLE = 'FF-1 Grill checklist reviewer: find the failure classes in a proposal (hand carry)';

test('unnamedDeletionGate blocks the real 15e79f1 patch before the vote and names all four deleted files', () => {
  clearRegistry();
  const ctx = Fx.ctx({ task: Fx.task({ title: GRILL_FF1_TITLE, rawDiff: DELETION_FIXTURE, promptContext: { rawText: 'Build src/overseer-grill-review.js and its test.' } }), factCheckVerdict: 'flagged' });
  const r = prevote.unnamedDeletionGate(ctx);
  assert.equal(r.verdict, 'blocked');
  assert.equal(r.blockedStage, 'review');
  assert.equal(r.factCheckVerdict, 'flagged');
  assert.match(r.blockedReason, /^Deterministic gate: unnamed-deletion -- the diff deletes 4 file\(s\)/);
  assert.deepEqual(r.reasons, [r.blockedReason]);
  for (const f of ['bin/dedupe-gate.js', 'bin/dedupe-gate.test.js', 'src/dedupe-gate.js', 'src/dedupe-gate.test.js']) assert.ok(r.blockedReason.includes(f), f);
  assert.ok(!r.blockedReason.includes('overseer-grill-review'), 'a created file is never listed');
  assert.equal(ctx.task.reviewProvider, 'deterministic-unnamed-deletion');
  assert.equal(ctx.outcomes[0].outcome, 'rejected');
  assert.equal(ctx.task.history.at(-1).stage, 'blocked');
});

test('unnamedDeletionGate allows a deletion the task text names (path or basename), and lets a diff with no deletion through', () => {
  clearRegistry();
  const named = Fx.ctx({ task: Fx.task({ title: GRILL_FF1_TITLE, rawDiff: DELETION_FIXTURE,
    promptContext: { rawText: 'Remove bin/dedupe-gate.js, bin/dedupe-gate.test.js, src/dedupe-gate.js and dedupe-gate.test.js; they move to another repo.' } }) });
  assert.equal(prevote.unnamedDeletionGate(named), null);
  const add = 'diff --git a/src/new.js b/src/new.js\nnew file mode 100644\n--- /dev/null\n+++ b/src/new.js\n@@ -0,0 +1 @@\n+x\n';
  assert.equal(prevote.unnamedDeletionGate(Fx.ctx({ task: Fx.task({ rawDiff: add }) })), null);
  assert.equal(prevote.unnamedDeletionGate(Fx.ctx({ task: Fx.task({}) })), null, 'no diff, nothing to check');
});

test('unnamedDeletionGate: the plan or the draft summary naming a file does not justify deleting it; only the task text does', () => {
  clearRegistry();
  const ctx = Fx.ctx({ task: Fx.task({ title: GRILL_FF1_TITLE, rawDiff: DELETION_FIXTURE, planResponse: 'delete src/dedupe-gate.js bin/dedupe-gate.js dedupe-gate.test.js',
    implementResponse: 'removed src/dedupe-gate.js, src/dedupe-gate.test.js, bin/dedupe-gate.js, bin/dedupe-gate.test.js', promptContext: { rawText: 'Build the reviewer.' } }) });
  assert.equal(prevote.unnamedDeletionGate(ctx).verdict, 'blocked');
});

test('unnamedDeletionGate advisory and off modes, and runPreVoteChecks runs it before the edit-set gate', () => {
  clearRegistry();
  const mk = () => Fx.ctx({ task: Fx.task({ title: GRILL_FF1_TITLE, rawDiff: DELETION_FIXTURE, implementResponse: BAD_JS }) });
  const adv = mk();
  Fx.withEnv('AGENT_MANAGER_UNNAMED_DELETION_GATE', 'advisory', () => assert.equal(prevote.unnamedDeletionGate(adv), null));
  assert.equal(adv.task.history.at(-1).stage, 'advisory');
  assert.match(adv.task.history.at(-1).detail, /unnamed-deletion/);
  const off = mk();
  Fx.withEnv('AGENT_MANAGER_UNNAMED_DELETION_GATE', 'off', () => assert.equal(prevote.unnamedDeletionGate(off), null));
  assert.equal(off.task.history.length, 0);
  const none = () => ({ inert: [], overlaps: [], uses: [], paths: [] });
  const both = mk();
  Object.assign(both, { verifyDiffFn: none, findInertFn: none, findOverlapFn: none, findUndefinedFn: none, findSkipPathsFn: none });
  assert.equal(prevote.runPreVoteChecks(both).verdict, 'blocked');
  assert.equal(both.task.reviewProvider, 'deterministic-unnamed-deletion', 'the deletion gate runs before the edit-set syntax gate');
});

test('unnamedDeletionGate: a diff adding 1 file and deleting 2 unnamed files is refused and the reason lists both', () => {
  clearRegistry();
  const rawDiff = [
    'diff --git a/src/added.js b/src/added.js', 'new file mode 100644', '--- /dev/null', '+++ b/src/added.js', '@@ -0,0 +1 @@', '+module.exports = 1;',
    'diff --git a/src/first-gone.js b/src/first-gone.js', 'deleted file mode 100644', '--- a/src/first-gone.js', '+++ /dev/null', '@@ -1 +0,0 @@', '-a',
    'diff --git a/lib/second-gone.py b/lib/second-gone.py', 'deleted file mode 100644', '--- a/lib/second-gone.py', '+++ /dev/null', '@@ -1 +0,0 @@', '-b',
  ].join('\n');
  const ctx = Fx.ctx({ task: Fx.task({ title: 'add src/added.js', rawDiff, promptContext: { rawText: 'Create src/added.js.' } }) });
  const r = prevote.unnamedDeletionGate(ctx);
  assert.equal(r.verdict, 'blocked');
  assert.match(r.blockedReason, /deletes 2 file\(s\) the task text does not name: src\/first-gone\.js, lib\/second-gone\.py\./);
});

test('principleReviewGate: a failing check on a cited principle with a plan answer passes, and the history line carries the answer as the response (a cited principle with no answer still blocks)', () => {
  const answered = principleCtx(PRINCIPLES_FILE(false), { answer: 'tick is called by the watcher event, no timer of ours' });
  assert.equal(Fx.withEnv('AGENT_MANAGER_PRINCIPLES_PATH', answered.file, () => prevote.principleReviewGate(answered.ctx)), null);
  assert.deepEqual(answered.ctx.task.history.filter((h) => /^principles checked:/.test(h.detail)).map((h) => h.detail),
    ['principles checked: P-1 ok (response: tick is called by the watcher event, no timer of ours)']);
  assert.equal(answered.ctx.outcomes.length, 0);
  const blank = principleCtx(PRINCIPLES_FILE(false), { answer: '  ' });
  assert.equal(Fx.withEnv('AGENT_MANAGER_PRINCIPLES_PATH', blank.file, () => prevote.principleReviewGate(blank.ctx)).verdict, 'needs-work');
});
