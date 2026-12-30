'use strict';
require('../test-tmp-cleanup');   // removes the temp folders this file makes (src/test-tmp-cleanup.js)

// src/lib/failure-reader.js on real record files in a temporary pipeline folder, a temporary projects.json and a temporary friction ledger.

const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { readFailures, classify } = require('./failure-reader.js');

const NOW = Date.parse('2026-12-03T18:00:00Z');
const at = (iso) => new Date(Date.parse(iso)).toISOString();
const write = (f, o) => { fs.mkdirSync(path.dirname(f), { recursive: true }); fs.writeFileSync(f, typeof o === 'string' ? o : JSON.stringify(o)); };

function world() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'failure-reader-'));
  const a = path.join(root, 'a'); const b = path.join(root, 'b');
  write(path.join(root, 'projects.json'), [
    { label: 'a', repoRoot: a, pipelineDir: a },
    { label: 'b', repoRoot: b, pipelineDir: b },
    { label: 'a-again', repoRoot: path.join(root, 'a-alias'), pipelineDir: a },   // the same queue registered twice: read once
  ]);
  const q = (p, ...rest) => path.join(p, 'queue', ...rest);
  // t1: failed (plan-missing-file) on 12-02 then merged 12-02 later -> first failure + passed later
  write(q(a, 'done', 't1.json'), { id: 't1', mergedAt: at('2026-12-02T12:00:00Z'), history: [
    { stage: 'blocked', at: at('2026-12-02T10:00:00Z'), detail: 'plan cites missing-file target(s): src/x.ts -- mark as create' },
    { stage: 'merged', at: at('2026-12-02T12:00:00Z') }] });
  // t2: two ungrounded-field blocks, never merged, carried by hand; also a copy in pending with a shorter history (counted once)
  const t2 = { id: 't2', history: [
    { stage: 'blocked', at: at('2026-12-03T09:00:00Z'), detail: 'Deterministic gate: ungrounded-field: USER_HZ in adhoc' },
    { stage: 'blocked', at: at('2026-12-03T10:00:00Z'), detail: 'Deterministic gate: ungrounded-field: CLK_TCK in adhoc' }] };
  write(q(a, 'blocked', 't2.json'), t2);
  write(q(a, 'pending', 't2.json'), { id: 't2', history: t2.history.slice(0, 1) });
  write(q(a, 'done', 'carry-1.json'), { id: 'carry-1', promptContext: { rawText: 'CARRIED BY HAND (operator). Replaces the lane record t2, which ran out of retries.' }, history: [] });
  // t3: an unclassified needs-clarification in project b, in a drafting lane folder
  write(q(b, 'drafting', 'worker-cloud2', 't3.json'), { id: 't3', history: [{ stage: 'needs-clarification', at: at('2026-12-03T08:00:00Z'), detail: 'something nobody has a rule for' }] });
  // t4: an old failure outside the 7-day window (first failure long ago) and a new one inside -> counted, but not as a first failure
  write(q(b, 'done', '_archived_no_action', 't4.json'), { id: 't4', history: [
    { stage: 'blocked', at: at('2026-11-01T08:00:00Z'), detail: 'plan pass degenerate truncated' },
    { stage: 'apply-failed', at: at('2026-12-01T08:00:00Z'), detail: 'empty diff on a stacked hub piece: nothing landed' }] });
  // t5: in done/_archived/<sub>/, a plan-rejected decomposition
  write(q(b, 'done', '_archived', 'by-owner', 't5.json'), { id: 't5', history: [
    { stage: 'plan-rejected', at: at('2026-12-03T07:00:00Z'), detail: 'The draft is a decomposition into sub-tasks with no actual implementation' }] });
  // a worklog folder is never read
  write(q(b, 'worklogs', 'w.json'), { id: 'w', history: [{ stage: 'blocked', at: at('2026-12-03T07:00:00Z'), detail: 'plan truncated' }] });
  const ledger = path.join(root, 'friction-ledger.jsonl');
  write(ledger, [
    { kind: 'carry', task: 't2', failureClasses: ['ungrounded-field', 'ungrounded-field'], carryModel: 'claude-sonnet-5-5', at: at('2026-12-03T11:00:00Z') },
    { kind: 'carry', task: 't9', cause: 'plan-truncated', carryModel: 'claude-opus-5-5', at: at('2026-12-03T12:00:00Z') },
    { kind: 'carry', task: 'old', cause: 'plan-truncated', carryModel: 'claude-opus-5-5', at: at('2026-11-01T12:00:00Z') },
    { kind: 'stall', task: 'x', cause: 'plan-truncated', at: at('2026-12-03T12:00:00Z') },
  ].map((r) => JSON.stringify(r)).join('\n') + '\nnot json\n');
  return { root, projectsPath: path.join(root, 'projects.json'), ledger };
}

test('classify: the mirrored failure-class rules and the causes seen in real records; anything else is unclassified', () => {
  assert.strictEqual(classify('plan cites missing-file target(s): a.ts'), 'plan-missing-file');
  assert.strictEqual(classify('Deterministic gate: ungrounded-field: X in adhoc'), 'ungrounded-field');
  assert.strictEqual(classify('Plan pass degenerate: truncated'), 'plan-truncated');
  assert.strictEqual(classify('empty diff on a stacked hub piece'), 'empty-diff');
  assert.strictEqual(classify(undefined), 'unclassified');
  assert.strictEqual(classify('weird'), 'unclassified');
  assert.strictEqual(classify('escalated to a human after exhausting redraft retries'), 'retries-exhausted');
  assert.strictEqual(classify('prepareStackedBranch: rebase failed: conflicting paths: src/a.js'), 'stacked-rebase-conflict');
  // an event with no detail takes the record's own reason; with none anywhere it is 'no-reason-given'
  assert.strictEqual(classify(undefined, { needsClarification: { reason: 'design-decision' } }), 'design-question');
  assert.strictEqual(classify(null, { needsClarification: { reason: 'plan-quality', openQuestions: 'x' } }), 'plan-quality');
  assert.strictEqual(classify('', {}), 'no-reason-given');
});

test('readFailures: counts per cause, first failures, passed later, carried by hand, Sonnet and Opus carries, per-day trend', async () => {
  const w = world();
  const rows = await readFailures({ days: 7, projectsPath: w.projectsPath, frictionLedgerPath: w.ledger, now: NOW });
  const by = Object.fromEntries(rows.map((r) => [r.cause, r]));
  assert.deepStrictEqual(by['ungrounded-field'].failureCount, 2);           // t2 counted once although it is in two folders (the longer history)
  assert.deepStrictEqual(by['ungrounded-field'].tasksHit, 1);
  assert.deepStrictEqual(by['ungrounded-field'].carries, { byHand: 1, sonnet: 1, opus: 0 });   // one Sonnet row with the class twice counts once
  assert.deepStrictEqual(by['ungrounded-field'].resolvedCount, 0);
  assert.deepStrictEqual([by['plan-missing-file'].firstFailures, by['plan-missing-file'].resolvedCount], [1, 1]);
  assert.deepStrictEqual(by['plan-truncated'].carries, { byHand: 0, sonnet: 0, opus: 1 });   // the in-window Opus carry; the November one and the stall row are not counted
  assert.deepStrictEqual(by['plan-truncated'].failureCount, 0);
  assert.deepStrictEqual([by['empty-diff'].failureCount, by['empty-diff'].firstFailures], [1, 0]);   // t4's first failure was in November
  assert.deepStrictEqual(by['decomposed-not-implemented'].taskIds, ['t5']);  // read from done/_archived/<sub>/
  assert.deepStrictEqual(by.unclassified.examples, ['t3']);                  // read from a drafting lane folder
  assert.strictEqual(by['ungrounded-field'].firstFailureAt, at('2026-12-03T09:00:00Z'));
  assert.deepStrictEqual(by['ungrounded-field'].perDay['2026-12-03'], { events: 2, carries: 1 });
  assert.ok(!rows.some((r) => r.taskIds.includes('w')), 'worklogs are never read');
  assert.ok(rows[0].failureCount >= rows[rows.length - 1].failureCount, 'most failures first');
});

test('readFailures: the window is rolling from now; a missing ledger gives 0 carries, never an error', async () => {
  const w = world();
  const one = await readFailures({ days: 1, projectsPath: w.projectsPath, frictionLedgerPath: path.join(w.root, 'nope.jsonl'), now: NOW });
  const causes = one.map((r) => r.cause).sort();
  assert.deepStrictEqual(causes, ['decomposed-not-implemented', 'unclassified', 'ungrounded-field']);
  assert.ok(one.every((r) => r.carries.sonnet === 0 && r.carries.opus === 0));
});

test('readFailures: no projects file -> an empty list', async () => {
  assert.deepStrictEqual(await readFailures({ projectsPath: '/nonexistent/projects.json', frictionLedgerPath: '/nonexistent/l', now: NOW }), []);
});

test('the module sets no timer and calls no model', () => {
  const src = fs.readFileSync(path.join(__dirname, 'failure-reader.js'), 'utf8').split('\n').filter((l) => !l.trim().startsWith('//')).join('\n');
  assert.doesNotMatch(src, /setInterval|setTimeout|localhost:11434|fetch\(/);
});


// Failures FF-4 (2026-12-04): the most common texts that were 'unclassified', each with its real text.
test('the common formerly unclassified failure texts get their own causes', () => {
  const cases = [
    ['Deterministic gate: implementResponse is empty AND the harness search that fed this task found zero hits -- nothing to review', 'empty-implement-no-hits'],
    ["Deterministic gate: this draft's own critique pass flagged real issues, and the follow-up revision attempt failed (degenerate)", 'self-critique-flagged'],
    ['Critique call degenerate (truncated) -- the draft never received a real critique pass', 'critique-truncated'],
    ['writeArtifact failed: Command failed: git add /repo/Docs/DEAD_CODE_CANDIDATES.md fatal: ...', 'artifact-write-failed'],
    ['Deterministic gate: executed verification failed -- the diff was applied in a scratch worktree and the tests covering it', 'verification-failed'],
    ['Agentic implement pass resolved no-changes-needed but the request names "x", "y"', 'no-changes-claimed'],
    ["applyDirectToMainBatch crashed before producing a result: Command failed: git fetch origin master fatal: unable to access", 'apply-crashed'],
    ['review call failed 5 times in a row (most recent: {"succeeded":false,"reason":"Ollama HTTP 429: {\\"error\\":\\"plan-limit\\"', 'plan-limit-429'],
    ['review call failed 5 times in a row (most recent: {"succeeded":false,"reason":"timeout"})', 'review-call-failed'],
    ['Implement pass degenerate: truncated', 'implement-truncated'],
    ['decompose parent exhausted retries -- escalated to human', 'decompose-retries-exhausted'],
    ['prepareStackedBranch: origin/agent/decompose-adhoc-x is missing', 'stacked-branch-prep'],
    ['escalated immediately -- fabricated-file-path (model-side), a blind retry cannot differ', 'fabricated-path-escalated'],
    ['escalated immediately -- unreliable-grounding (harness-side), a blind retry cannot differ', 'unreliable-grounding'],
    ['Deterministic gate: missing-code-diff -- candidate drafts from this source must show the concrete change', 'missing-code-diff'],
    ['task requires external-state operation (a git remote operation) that the local sandbox cannot perform', 'external-state-needed'],
  ];
  for (const [text, cause] of cases) assert.strictEqual(classify(text), cause, text);
  assert.strictEqual(classify('zzqx unmatched text'), 'unclassified');
});

test('the six stuck-record categories each match their own text', () => {
  assert.strictEqual(classify('the task is blocked on a human'), 'blocked');
  assert.strictEqual(classify('the owner says needs clarification before work'), 'needs-clarification');
  assert.strictEqual(classify('the task was parked by the owner'), 'parked');
  assert.strictEqual(classify('the run stalled after twenty minutes'), 'stalled');
  assert.strictEqual(classify('ledger row for t7 is done'), 'done-pointing ledger row');
});

test('drain-failing-every-run: only when runs is a non-empty array and every run failed', () => {
  const D = 'drain-failing-every-run';
  assert.strictEqual(classify(undefined, { runs: [{ ok: false }, { ok: false }] }), D);
  assert.strictEqual(classify('', { runs: [{ ok: false }] }), D);
  assert.strictEqual(classify(undefined, { runs: [{ ok: false }, { ok: true }] }), 'no-reason-given');
  assert.strictEqual(classify(undefined, { runs: [] }), 'no-reason-given');
  assert.strictEqual(classify(undefined, { runs: 'x' }), 'no-reason-given');
  assert.strictEqual(classify(undefined, { runs: { ok: false } }), 'no-reason-given');
  assert.strictEqual(classify(undefined, { runs: [null, { ok: false }] }), 'no-reason-given');
  assert.notStrictEqual(classify(undefined, undefined), D);
  assert.notStrictEqual(classify(undefined, null), D);
});

test('an existing category still wins over an appended blocked; empty input gives no-reason-given', () => {
  assert.strictEqual(classify('plan pass degenerate truncated blocked'), classify('plan pass degenerate truncated'));
  assert.strictEqual(classify('plan pass degenerate truncated blocked'), 'plan-truncated');
  assert.strictEqual(classify('', {}), 'no-reason-given');
});
