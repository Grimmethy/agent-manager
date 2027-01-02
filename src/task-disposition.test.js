'use strict';
require('./test-tmp-cleanup');   // removes the temp folders this file makes (src/test-tmp-cleanup.js)

const test = require('node:test');
const assert = require('node:assert/strict');
const { resolveDisposition, remoteHasBranch, TERMINAL_STAGES, lastAppliedEvent, isNoopApplyDetail } = require('./task-disposition.js');

// A fake buildShipContext() result.
function ctx({ onMain = {}, branches = {} } = {}) {
  return {
    mainBranch: 'master',
    onMainIds: new Map(Object.entries(onMain)),
    branchAhead: new Map(Object.entries(branches)),
  };
}
const applied = (detail) => ({ history: [{ stage: 'created' }, { stage: 'applied', detail }] });

test('resolveDisposition returns null for a record that was never applied', () => {
  assert.equal(resolveDisposition({ id: 't', history: [{ stage: 'created' }, { stage: 'blocked' }] }, { ctx: ctx() }), null);
});

test('resolveDisposition returns null when a stable terminal event is already the tail', () => {
  for (const stage of ['merged', 'filed', 'dismissed', 'noop', 'abandoned', 'applied-direct', 'superseded', 'aged-out', 'recorded']) {
    const r = { id: 't', history: [{ stage: 'applied', detail: 'agent/t' }, { stage, detail: 'x' }] };
    assert.equal(resolveDisposition(r, { ctx: ctx() }), null, `${stage} tail must be left alone`);
  }
});

test('resolveDisposition RE-resolves a pending-merge tail (the branch may have merged since)', () => {
  const r = { id: 't', ...applied('agent/t'), };
  r.history.push({ stage: 'pending-merge', detail: 'old' });
  const out = resolveDisposition(r, { ctx: ctx({ onMain: { t: 'abc123def456' } }) });
  assert.equal(out.stage, 'merged');
});

test('resolveDisposition: on origin/main by commit trailer -> merged with the sha', () => {
  const out = resolveDisposition({ id: 'observability-fix-ac-9', ...applied('agent/observability-fix-ac-9') },
    { ctx: ctx({ onMain: { 'observability-fix-ac-9': '0123456789abcdef' } }) });
  assert.equal(out.stage, 'merged');
  assert.match(out.detail, /0123456789ab/);
  assert.match(out.detail, /commit-trailer/);
});

test('resolveDisposition: agent branch ahead of main -> pending-merge', () => {
  const out = resolveDisposition({ id: 'ac-50', ...applied('agent/ac-50') }, { ctx: ctx({ branches: { 'ac-50': 1 } }) });
  assert.equal(out.stage, 'pending-merge');
  assert.match(out.detail, /1 commit\(s\) ahead/);
});

test('resolveDisposition: agent branch exists but not ahead -> merged', () => {
  const out = resolveDisposition({ id: 'ac-51', ...applied('agent/ac-51') }, { ctx: ctx({ branches: { 'ac-51': 0 } }) });
  assert.equal(out.stage, 'merged');
  assert.match(out.detail, /not ahead/);
});

test('resolveDisposition: applied to a now-gone branch, not on main -> abandoned (the loud one)', () => {
  const out = resolveDisposition({ id: 'ac-36', ...applied('agent/observability-fix-ac-36') }, { ctx: ctx() });
  assert.equal(out.stage, 'abandoned');
  assert.match(out.detail, /work lost/);
});

// 2026-09-08, Grimmethy: "[a stacked sub-task] says it's abandoned, no hub found... I do
// see a hub task in unmerged branches" -- root-caused live: a stacked file-decompose
// sub-task shares ONE real branch (record.stacked.branch, e.g.
// "agent/decompose-<plan-slug>") across its WHOLE move sequence, never agent/<own id>.
// Before this fix, step 3's lookup used the sub-task's own id as the branchAhead key
// unconditionally, which could never match the real (differently-named) branch, so
// EVERY stacked sub-task fell straight through to the abandoned verdict regardless of
// whether the branch was actually still open.
test('resolveDisposition: a stacked sub-task whose real branch is still open -> pending-merge, NOT abandoned', () => {
  const r = {
    id: 'adhoc-decompose-plan-01-review-utils-js',
    stacked: { branch: 'agent/decompose-plan', seq: 1, total: 5 },
    ...applied('agent/decompose-plan'),
  };
  // branchAhead is keyed by the REAL branch name (minus agent/), same as buildShipContext
  // actually populates it -- NOT by the sub-task's own id.
  const out = resolveDisposition(r, { ctx: ctx({ branches: { 'decompose-plan': 3 } }) });
  assert.equal(out.stage, 'pending-merge');
  assert.match(out.detail, /agent\/decompose-plan/);
  assert.match(out.detail, /3 commit\(s\) ahead/);
});

test('resolveDisposition: a stacked sub-task whose real branch is fully merged (not ahead) -> merged', () => {
  const r = {
    id: 'adhoc-decompose-plan-02-tasks-js',
    stacked: { branch: 'agent/decompose-plan', seq: 2, total: 5 },
    ...applied('agent/decompose-plan'),
  };
  const out = resolveDisposition(r, { ctx: ctx({ branches: { 'decompose-plan': 0 } }) });
  assert.equal(out.stage, 'merged');
  assert.match(out.detail, /agent\/decompose-plan/);
});

test('resolveDisposition: a stacked sub-task whose real branch is genuinely gone -> still correctly abandoned', () => {
  const r = {
    id: 'adhoc-decompose-plan-03-gone-js',
    stacked: { branch: 'agent/decompose-plan-gone', seq: 3, total: 5 },
    ...applied('agent/decompose-plan-gone'),
  };
  const out = resolveDisposition(r, { ctx: ctx() }); // no branches in ctx at all -- genuinely gone
  assert.equal(out.stage, 'abandoned');
});

test('resolveDisposition: directToMain triage-batch apply detail -> applied-direct', () => {
  const out = resolveDisposition({ id: 'obs-review-1', ...applied('committed to master in a 21-task triage batch') }, { ctx: ctx() });
  assert.equal(out.stage, 'applied-direct');
});

test('resolveDisposition: a doc/note apply -> filed', () => {
  const out = resolveDisposition({ id: 'bd-1', ...applied('filed under "task" -> /media/wok/SecondBrain/x.md') }, { ctx: ctx() });
  assert.equal(out.stage, 'filed');
});

// 2026-09-06: pipeline_debrief's apply never touches git (it only archives done/ task JSON
// files and files brain-dump Now-What findings), so it can never hit the git-commit checks
// above, and its detail string doesn't match FILED_RE's own patterns ("finding(s)", not
// "candidate(s)"). Root-caused live: this fell through to the bottom catch-all and got
// stamped 'noop', reading exactly like an inconclusive verdict that produced nothing.
test('resolveDisposition: a pipeline_debrief apply (archived its window + filed findings) -> filed, not noop', () => {
  const out = resolveDisposition(
    { id: 'pipeline-debrief-1', ...applied('debriefed 25 task(s); archived 25, already-moved 0; filed 2 Now-What finding(s) to the brain-dump inbox') },
    { ctx: ctx() },
  );
  assert.equal(out.stage, 'filed');
  assert.match(out.detail, /debrief archived its window/);
});

test('resolveDisposition: a no-op verdict apply -> noop', () => {
  for (const d of ['no candidates in implement response -- nothing to apply', 'False positive. The catch block is not silent.', 'no code change needed (empty implement response)']) {
    assert.equal(resolveDisposition({ id: 'x', ...applied(d) }, { ctx: ctx() }).stage, 'noop', d);
  }
});

test('resolveDisposition: the noop detail it writes says "no-op verdict", never "no-op apply"', () => {
  const out = resolveDisposition({ id: 'x', ...applied('no candidates in implement response -- nothing to apply') }, { ctx: ctx() });
  assert.equal(out.stage, 'noop');
  assert.match(out.detail, /^no-op verdict: no candidates in implement response/);
  assert.doesNotMatch(out.detail, /no-op apply/);
  const long = resolveDisposition({ id: 'x', ...applied(`no candidates in implement response -- nothing to apply ${'x'.repeat(400)}`) }, { ctx: ctx() });
  assert.equal(long.stage, 'noop');
  assert.equal(long.detail.length, 200, 'a long applied detail is cut to 200 characters');
  assert.match(long.detail, /^no-op verdict: /);
});

test('resolveDisposition: an unclassifiable non-branch apply detail -> noop, never abandoned', () => {
  const out = resolveDisposition({ id: 'weird', ...applied('suggested 0 path(s) for adhoc-brain-dump-x') }, { ctx: ctx() });
  assert.equal(out.stage, 'noop');
});

// --- structured review disposition + the `dismissed` stage ---------------------------

test('resolveDisposition: reviewDisposition "dismissed" -> dismissed, wins over every git check', () => {
  const r = { id: 'obs-r-1', reviewDisposition: 'dismissed', ...applied('no candidates in implement response -- nothing to apply') };
  const out = resolveDisposition(r, { ctx: ctx({ onMain: { 'obs-r-1': 'aaaa1111bbbb' } }) });
  assert.equal(out.stage, 'dismissed');
  assert.match(out.detail, /false positive/i);
});

test('resolveDisposition: reviewDisposition "inconclusive" -> noop with an honest detail', () => {
  const out = resolveDisposition({ id: 'x', reviewDisposition: 'inconclusive', ...applied('no candidates in implement response -- nothing to apply') }, { ctx: ctx() });
  assert.equal(out.stage, 'noop');
  assert.match(out.detail, /produced nothing/);
});

test('resolveDisposition: reviewDisposition "genuine" falls through to the normal path', () => {
  // genuine + candidate committed in a triage batch -> merged by the (task <id>) trailer
  const out = resolveDisposition({ id: 'obs-r-2', reviewDisposition: 'genuine', ...applied('committed to master in a 12-task triage batch') },
    { ctx: ctx({ onMain: { 'obs-r-2': 'cccc2222dddd' } }) });
  assert.equal(out.stage, 'merged');
});

test('resolveDisposition: no structured field, review source + FALSE POSITIVE verdict text -> dismissed', () => {
  const r = {
    id: 'observability-am-silent-catch-block-src-x-js-40',
    source: 'observability_review',
    history: [{ stage: 'created' }, { stage: 'applied', detail: 'no candidates in implement response -- nothing to apply' }],
    implementResponse: 'FALSE POSITIVE. The catch block returns a documented fallback value; the function contract is best-effort.',
  };
  assert.equal(resolveDisposition(r, { ctx: ctx() }).stage, 'dismissed');
});

test('resolveDisposition: the FALSE POSITIVE fallback is gated to *_review sources', () => {
  // same verdict text on a non-review source must NOT be read as a dismissal
  const r = {
    id: 'adhoc-x', source: 'adhoc',
    history: [{ stage: 'created' }, { stage: 'applied', detail: 'nothing to do' }],
    implementResponse: 'This is not a false positive, it is a real bug, but I could not fix it.',
  };
  assert.equal(resolveDisposition(r, { ctx: ctx() }).stage, 'noop');
});

// Records written before 2026-10-01 say 'no-op apply'; new ones say 'no-op verdict'. Nothing may depend on which.
for (const wording of ['no-op apply', 'no-op verdict']) {
  test(`resolveDisposition: allowReopenFrom re-resolves a noop tail to dismissed, only when passed (persisted wording "${wording}")`, () => {
    const r = {
      id: 'obs-r-3', source: 'observability_review',
      history: [
        { stage: 'created' },
        { stage: 'applied', detail: 'no candidates in implement response -- nothing to apply' },
        { stage: 'noop', detail: wording },
      ],
      implementResponse: 'FALSE POSITIVE — the except binds e and the documented contract returns None.',
    };
    assert.equal(resolveDisposition(r, { ctx: ctx() }), null, 'noop tail is stable without the opt-in');
    const out = resolveDisposition(r, { ctx: ctx(), allowReopenFrom: new Set(['noop']) });
    assert.equal(out.stage, 'dismissed');
  });
}

test('resolveDisposition: allowReopenFrom does not re-open merged/filed/etc', () => {
  const r = { id: 't', source: 'observability_review', history: [{ stage: 'applied', detail: 'x' }, { stage: 'merged', detail: 'y' }] };
  assert.equal(resolveDisposition(r, { ctx: ctx(), allowReopenFrom: new Set(['noop']) }), null);
});

// 2026-09-08: root-caused live a false "abandoned -- branch gone, work lost" verdict on
// two genuinely still-open branches, caused by a stale local ref cache (the routine
// reconcile tick never fetched). `abandoned` tail is stable by default (same as before --
// the fix is NOT auto-reopening it every tick), but --reclassify's allowReopenFrom now
// includes it so a fresh, correctly-fetched ctx can un-stick a wrong verdict, the same
// audit-triggered correction path `noop` already had.
test('resolveDisposition: an abandoned tail is stable by default, but allowReopenFrom(\'abandoned\') re-resolves it correctly once ctx shows the branch is real', () => {
  const r = { id: 'real-branch-1', history: [{ stage: 'created' }, { stage: 'applied', detail: 'agent/real-branch-1' }, { stage: 'abandoned', detail: 'applied to agent/real-branch-1 -- branch gone, not on master: work lost' }] };
  // Without the opt-in, the wrong verdict stays frozen forever (this IS the bug's shape).
  assert.equal(resolveDisposition(r, { ctx: ctx({ branches: { 'real-branch-1': 2 } }) }), null, 'abandoned tail is stable without the opt-in, even though ctx now shows it');
  // With --reclassify's opt-in and a ctx that reflects the branch's real state (as a fresh
  // fetch would produce), it corrects to pending-merge instead of re-confirming abandoned.
  const out = resolveDisposition(r, { ctx: ctx({ branches: { 'real-branch-1': 2 } }), allowReopenFrom: new Set(['noop', 'abandoned']) });
  assert.equal(out.stage, 'pending-merge');
});

test('resolveDisposition: allowReopenFrom(\'abandoned\') re-confirms abandoned (idempotent) when the branch genuinely is gone', () => {
  const r = { id: 'truly-gone-1', history: [{ stage: 'created' }, { stage: 'applied', detail: 'agent/truly-gone-1' }, { stage: 'abandoned', detail: 'x' }] };
  const out = resolveDisposition(r, { ctx: ctx(), allowReopenFrom: new Set(['noop', 'abandoned']) });
  assert.equal(out.stage, 'abandoned', 're-resolving a genuinely gone branch must still land on abandoned, not flip incorrectly');
});

test('trailer detection wins over a still-present ahead branch (hand-applied, branch left behind)', () => {
  const out = resolveDisposition({ id: 'ac-110', ...applied('agent/ac-110') },
    { ctx: ctx({ onMain: { 'ac-110': 'deadbeefcafe' }, branches: { 'ac-110': 1 } }) });
  assert.equal(out.stage, 'merged');
});

test('lastAppliedEvent picks the LAST applied event when a task was applied twice (requeue-after-apply-fail)', () => {
  const h = [{ stage: 'applied', detail: 'first' }, { stage: 'apply-failed' }, { stage: 'applied', detail: 'second' }];
  assert.equal(lastAppliedEvent(h).detail, 'second');
});

test('a superseded tail is respected as terminal -- the sweep never re-opens it', () => {
  const r = { id: 't', history: [{ stage: 'applied', detail: 'agent/t' }, { stage: 'superseded', detail: 'fix landed via ac-121' }] };
  assert.equal(resolveDisposition(r, { ctx: ctx() }), null, 'superseded must not be re-resolved back to abandoned');
});

// --- ls-remote check before 'abandoned' (2026-12-24) ---------------------------------
// A fake injected git: answers ls-remote from a canned string (or throws), records every call,
// and never touches a real remote.
function fakeOrigin({ lines = '', throws = false } = {}) {
  const calls = [];
  const git = (repoRoot, args) => {
    calls.push(args);
    if (args[0] === 'ls-remote') {
      if (throws) throw new Error('network down');
      return lines;
    }
    return '';
  };
  return { git, calls };
}
const GONE = 'agent/observability-fix-ac-36';

// remoteHasBranch tri-state: a throwing runner is 'unknown', a listed branch is 'present', a missing one is 'absent'.
test('remoteHasBranch returns unknown when the injected git runner throws', () => {
  const runner = () => { throw new Error('network down'); };
  assert.equal(remoteHasBranch('observability-fix-ac-36', runner), 'unknown');
});

test('remoteHasBranch returns absent when the branch is missing from the runner output', () => {
  const runner = () => 'abc123\trefs/heads/some-other-branch\n';
  assert.equal(remoteHasBranch('observability-fix-ac-36', runner), 'absent');
});

test('remoteHasBranch returns present when the branch is listed in the runner output', () => {
  const runner = () => `abc123\trefs/heads/observability-fix-ac-36\n`;
  assert.equal(remoteHasBranch(GONE.replace(/^agent\//, ''), runner), 'present');
});

// Step 6b on 'unknown': a defer verdict with no stage key, never abandoned.
test('resolveDisposition: step 6b on unknown defers (verdict defer, no stage key), never abandoned', () => {
  const git = (repoRoot, args) => {
    if (args[0] === 'ls-remote') throw new Error('network down');
    return '';
  };
  const out = resolveDisposition({ id: 'ac-36', ...applied(GONE) }, { ctx: ctx(), repoRoot: '/fake/repo', git });
  assert.equal(out.verdict, 'defer');
  assert.equal('stage' in out, false);
});
const goneRecord = () => ({ id: 'ac-36', ...applied(GONE) });

test('ls-remote: branch missing locally but listed on origin -> pending-merge, not abandoned', () => {
  const { git, calls } = fakeOrigin({ lines: `abc123\trefs/heads/agent/observability-fix-ac-36\n` });
  const out = resolveDisposition(goneRecord(), { ctx: ctx(), repoRoot: '/fake/repo', git });
  assert.equal(out.stage, 'pending-merge');
  assert.deepEqual(calls.find((a) => a[0] === 'ls-remote'), ['ls-remote', '--heads', 'origin', GONE]);
});

test('ls-remote: branch missing locally AND missing on origin -> still abandoned', () => {
  const { git, calls } = fakeOrigin({ lines: '' });
  const out = resolveDisposition(goneRecord(), { ctx: ctx(), repoRoot: '/fake/repo', git });
  assert.equal(out.stage, 'abandoned');
  assert.match(out.detail, /work lost/);
  assert.ok(calls.some((a) => a[0] === 'ls-remote'), 'the remote was asked before the verdict');
});

test('ls-remote: a failing call gives no terminal stage this pass, with one log line', () => {
  const { git } = fakeOrigin({ throws: true });
  const logs = [];
  const orig = console.error;
  console.error = (m) => logs.push(String(m));
  let out;
  try {
    out = resolveDisposition(goneRecord(), { ctx: ctx(), repoRoot: '/fake/repo', git });
  } finally {
    console.error = orig;
  }
  assert.equal(out.verdict, 'defer', 'a failed remote check defers the record');
  assert.equal('stage' in out, false, 'no stage is written for a defer');
  assert.equal(logs.length, 1);
  assert.match(logs[0], /ls-remote origin agent\/observability-fix-ac-36 failed/);
});

test('TERMINAL_STAGES is the closed vocabulary', () => {
  // 'aged-out' (2026-09-24): a QUEUED task retired unworked by expiry-sweep.js -- deliberately not 'abandoned' ("work lost").
  assert.deepEqual([...TERMINAL_STAGES].sort(), ['abandoned', 'aged-out', 'applied-direct', 'dismissed', 'filed', 'merged', 'noop', 'pending-merge', 'recorded', 'superseded']);
});

// --- realGit / buildShipContext against REAL git (2026-09-14 root-cause) --------------
// Every test above uses a fake `ctx()` and never exercises realGit or buildShipContext
// against actual git -- which is exactly how this bug went uncaught: execFileSync's
// stock 1MB stdout cap silently truncated (as ENOBUFS, swallowed by the bare catch)
// buildShipContext's own unbounded `git log origin/<main> --format=%H%x00%B%x00%x00`
// once this real repo's full commit-body history grew past 1MB, leaving onMainIds
// permanently empty -- every task on the reconcile sweep fell through to a false
// `abandoned: branch gone, work lost` verdict once its throwaway branch was cleaned up
// post-merge, as normal. Confirmed live: a real commit on origin/master with a correct
// `Task: <id> (` trailer was invisible to onMainIds.has() purely from this.
{
  const { execFileSync: realExecFileSync } = require('child_process');
  const fs = require('fs');
  const os = require('os');
  const path = require('path');
  const { realGit, buildShipContext } = require('./task-disposition.js');

  function makeRepoWithBigHistory() {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'task-disposition-realgit-test-'));
    const git = (args) => realExecFileSync('git', args, { cwd: dir, encoding: 'utf8', stdio: 'pipe' });
    git(['init', '-q', '-b', 'main']);
    git(['config', 'user.email', 'test@example.com']);
    git(['config', 'user.name', 'Test']);
    // A single ~2MB commit body reproduces the real failure shape at a fraction of the
    // real 1.5MB+ history that first exposed it -- comfortably over the 1MB default cap
    // this fix removes, comfortably under the 64MB ceiling it replaces it with. Written
    // to a file and passed via -F rather than -m: a 2MB argv string blows the OS's own
    // ARG_MAX (E2BIG), a real but unrelated limit to the one under test here.
    const bigBody = 'x'.repeat(2 * 1024 * 1024);
    const msgPath = path.join(dir, '..', `commit-msg-${path.basename(dir)}.txt`);
    fs.writeFileSync(msgPath, `Real commit\n\n${bigBody}\n\nTask: realgit-big-commit-0 (adhoc/manual)`);
    fs.writeFileSync(path.join(dir, 'f.txt'), 'x');
    git(['add', 'f.txt']);
    git(['commit', '-q', '-F', msgPath]);
    fs.rmSync(msgPath, { force: true });
    // No real "origin" remote for this throwaway repo -- alias origin/main to main so
    // buildShipContext's `origin/<mainBranch>` queries resolve against this same history.
    git(['update-ref', 'refs/remotes/origin/main', 'refs/heads/main']);
    return dir;
  }

  test('realGit returns full output for a ~2MB git log body (would ENOBUFS under the old 1MB default)', () => {
    const dir = makeRepoWithBigHistory();
    try {
      const out = realGit(dir, ['log', '-1', '--format=%B']);
      assert.ok(out.length > 2 * 1024 * 1024, `expected >2MB of output, got ${out.length} bytes`);
      assert.match(out, /Task: realgit-big-commit-0/);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  test('buildShipContext finds a real commit trailer past the old 1MB default cap', () => {
    const dir = makeRepoWithBigHistory();
    try {
      const ctxReal = buildShipContext(dir, { mainBranch: 'main' });
      assert.ok(ctxReal.onMainIds.has('realgit-big-commit-0'), 'onMainIds must not be silently empty');
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  test('realGit logs a distinct warning (not silent) when a real ENOBUFS is hit, and still returns \'\' rather than throwing', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'task-disposition-realgit-enobufs-'));
    const prevError = console.error;
    const logged = [];
    console.error = (...args) => logged.push(args.join(' '));
    // task-disposition.js's `const { execFileSync } = require('child_process')` captures
    // its own reference at require time -- mutating child_process.execFileSync only takes
    // effect on a FRESH require done after the mutation (same pitfall/fix as claude-
    // client.test.js's requireFreshClaudeClient), not on the module this file already
    // required at the top for the tests above.
    const child_process = require('child_process');
    const real = child_process.execFileSync;
    child_process.execFileSync = () => {
      const err = new Error('spawnSync git ENOBUFS');
      err.code = 'ENOBUFS';
      throw err;
    };
    try {
      delete require.cache[require.resolve('./task-disposition.js')];
      const { realGit: freshRealGit } = require('./task-disposition.js');
      const out = freshRealGit(dir, ['log', 'origin/main', '--format=%H%x00%B%x00%x00']);
      assert.equal(out, '', 'still returns empty string, same contract as any other failure');
      assert.ok(logged.some((l) => l.includes('maxBuffer')), 'an ENOBUFS must be logged distinctly, not silently swallowed');
    } finally {
      child_process.execFileSync = real;
      delete require.cache[require.resolve('./task-disposition.js')];
      console.error = prevError;
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
}

// Gated triage batch (2026-09-19): every task in the batch shares ONE rolling branch,
// agent/triage-queue, named in its apply note -- not agent/<own id>.
const TRIAGE_NOTE = 'queued on agent/triage-queue (2 update(s)) -- awaiting a human merge; nothing pushed to main';

test('resolveDisposition: a gated triage-batch task with its branch still open -> pending-merge, NOT abandoned and NOT applied-direct', () => {
  const r = { id: 'arch-discovery-community-3', ...applied(TRIAGE_NOTE) };
  const out = resolveDisposition(r, { ctx: ctx({ branches: { 'triage-queue': 2 } }) });
  assert.equal(out.stage, 'pending-merge');
  assert.match(out.detail, /agent\/triage-queue/);
});

test('resolveDisposition: a gated triage-batch task whose commit later reached main by a human merge -> merged (trailer wins)', () => {
  const r = { id: 'arch-discovery-community-3', ...applied(TRIAGE_NOTE) };
  const out = resolveDisposition(r, { ctx: ctx({ onMain: { 'arch-discovery-community-3': 'abc123def456' } }) });
  assert.equal(out.stage, 'merged');
});

// --- 2026-09-21: a gone branch is no longer a bare "work lost" (throughput analysis of denied branches) ---
const { diffAlreadyOnMain } = require('./task-disposition.js');
const { recordBranchRemoval } = require('./branch-removal-ledger.js');
const fsx = require('fs');
const osx = require('os');
const pathx = require('path');

const ADDED = [
  '  const alpha = computeTheFirstDistinctiveValue(input);',
  '  const beta = computeTheSecondDistinctiveValue(input);',
  '  const gamma = computeTheThirdDistinctiveValue(input);',
  '  const delta = computeTheFourthDistinctiveValue(input);',
  '  const epsilon = computeTheFifthDistinctiveValue(input);',
];
const diffOf = (file, lines) => `diff --git a/${file} b/${file}\n--- a/${file}\n+++ b/${file}\n@@ -1,1 +1,${lines.length} @@\n${lines.map((l) => `+${l}`).join('\n')}\n`;
// A fake git: `show origin/master:<file>` returns files[file], everything else ''.
const gitWith = (files) => (root, args) => (args[0] === 'show' ? (files[args[1].replace(/^origin\/master:/, '')] || '') : '');

test('diffAlreadyOnMain: every distinctive added line is on main -> a verdict', () => {
  const r = diffAlreadyOnMain(gitWith({ 'src/a.js': `${ADDED.join('\n')}\nother` }), '/r', 'master', diffOf('src/a.js', ADDED));
  assert.deepEqual(r, { present: 5, checked: 5, files: 1 });
});

test('diffAlreadyOnMain: half of the lines present is NOT enough', () => {
  assert.equal(diffAlreadyOnMain(gitWith({ 'src/a.js': ADDED.slice(0, 2).join('\n') }), '/r', 'master', diffOf('src/a.js', ADDED)), null);
});

test('diffAlreadyOnMain: fewer than 5 distinctive lines gives no verdict (too little evidence), and short/boilerplate lines are ignored', () => {
  const few = ADDED.slice(0, 4);
  assert.equal(diffAlreadyOnMain(gitWith({ 'src/a.js': few.join('\n') }), '/r', 'master', diffOf('src/a.js', few)), null);
  const padded = [...few, '}', '});', '  return x;'];
  assert.equal(diffAlreadyOnMain(gitWith({ 'src/a.js': padded.join('\n') }), '/r', 'master', diffOf('src/a.js', padded)), null);
});

test('diffAlreadyOnMain: a file main no longer has, a non-diff body, or no repo gives no verdict', () => {
  assert.equal(diffAlreadyOnMain(gitWith({}), '/r', 'master', diffOf('src/gone.js', ADDED)), null);
  assert.equal(diffAlreadyOnMain(gitWith({ 'src/a.js': ADDED.join('\n') }), '/r', 'master', 'just some prose about a change'), null);
  assert.equal(diffAlreadyOnMain(gitWith({ 'src/a.js': ADDED.join('\n') }), null, 'master', diffOf('src/a.js', ADDED)), null);
  assert.equal(diffAlreadyOnMain(gitWith({ 'src/a.js': ADDED.join('\n') }), '/r', 'master', undefined), null);
});

test('resolveDisposition: branch gone but its diff is already on main -> superseded, not "work lost"', () => {
  const r = { id: 'gone-1', rawDiff: diffOf('src/a.js', ADDED), ...applied('agent/gone-1') };
  const out = resolveDisposition(r, { ctx: ctx(), repoRoot: '/r', git: gitWith({ 'src/a.js': ADDED.join('\n') }) });
  assert.equal(out.stage, 'superseded');
  assert.match(out.detail, /5 of 5 distinctive added lines/);
  assert.doesNotMatch(out.detail, /work lost/);
});

test('resolveDisposition: branch gone, diff NOT on main, no ledger entry -> abandoned and says nothing recorded a removal', () => {
  const d = fsx.mkdtempSync(pathx.join(osx.tmpdir(), 'disp-'));
  const r = { id: 'gone-2', rawDiff: diffOf('src/a.js', ADDED), ...applied('agent/gone-2') };
  const out = resolveDisposition(r, { ctx: ctx(), repoRoot: '/r', git: gitWith({ 'src/a.js': 'unrelated' }), pipelineDir: d });
  assert.equal(out.stage, 'abandoned');
  assert.match(out.detail, /branch gone, not on master: work lost; no removal recorded -- deleted outside the pipeline/);
});

test('resolveDisposition: branch gone, diff NOT on main, ledger knows why -> abandoned carrying the recorded cause', () => {
  const d = fsx.mkdtempSync(pathx.join(osx.tmpdir(), 'disp-'));
  recordBranchRemoval(d, { branch: 'agent/gone-3', taskId: 'gone-3', cause: 'superseded-by-requeue', detail: 'requeued from blocked/', actor: 'dashboard-requeue', now: new Date('2026-09-21T10:00:00Z') });
  const r = { id: 'gone-3', ...applied('agent/gone-3') };
  const out = resolveDisposition(r, { ctx: ctx(), pipelineDir: d });
  assert.equal(out.stage, 'abandoned');
  assert.match(out.detail, /removed 2026-09-21 by dashboard-requeue \(superseded-by-requeue: requeued from blocked\/\)/);
});

test('resolveDisposition: a still-present branch or a trailer on main is decided BEFORE the content check (no git call is made)', () => {
  const boom = () => { throw new Error('git must not be consulted'); };
  const r = { id: 'live-1', rawDiff: diffOf('src/a.js', ADDED), ...applied('agent/live-1') };
  assert.equal(resolveDisposition(r, { ctx: ctx({ branches: { 'live-1': 2 } }), repoRoot: '/r', git: boom }).stage, 'pending-merge');
  assert.equal(resolveDisposition(r, { ctx: ctx({ onMain: { 'live-1': 'abc' } }), repoRoot: '/r', git: boom }).stage, 'merged');
});

test('resolveDisposition: a stacked sub-task looks the removal up under record.stacked.branch (the shared branch), not only the branch its apply detail names', () => {
  const d = fsx.mkdtempSync(pathx.join(osx.tmpdir(), 'disp-'));
  recordBranchRemoval(d, { branch: 'agent/decompose-shared-plan', cause: 'hub-retired', detail: 'hub retired', actor: 'hub-retire' });
  const r = { id: 'child-1', stacked: { branch: 'agent/decompose-shared-plan' }, ...applied('agent/child-1') };
  const out = resolveDisposition(r, { ctx: ctx(), pipelineDir: d });
  assert.equal(out.stage, 'abandoned');
  assert.match(out.detail, /by hub-retire \(hub-retired: hub retired\)/);
});

// 2026-10-08: a stacked sibling's shared branch exists and is ahead, but is THIS task's change still on it? (HUB0018-01 was destroyed by another hub child's
// requeue and kept reading pending-merge once the branch name was recreated.)
const { diffPresence, stackedSiblingLost } = require('./task-disposition.js');
const SIB_LINES = [
  'export function StartPage({ onLogin }: { onLogin?: (token: string) => void }) {',
  'const data = await r2.json(); if (data?.token && mounted) { onLogin?.(data.token); }',
  'const handleRegisterSuccess = (token: string) => { onLogin?.(token); toast({ title: "ok" }); };',
  'const handleGoogleSuccess = async (cred: string) => { const r = await googleLogin(cred); onLogin?.(r.token); };',
  'const handleLoginSubmit = async () => { const res = await login(email, pass); onLogin?.(res.token); };',
  'const handleDemo = () => { onLogin?.(localStorage.getItem("token") || ""); };',
];
const sibDiff = (lines = SIB_LINES) => `diff --git a/src/StartPage.tsx b/src/StartPage.tsx\n--- a/src/StartPage.tsx\n+++ b/src/StartPage.tsx\n@@ -1,1 +1,${lines.length} @@\n${lines.map((l) => `+${l}`).join('\n')}\n`;
// A fake git: `log origin/master..origin/<b>` returns `branchBodies`; `show origin/<ref>:<file>` returns that ref's file text.
function fakeGit({ branchBodies = 'HUB0022-01 body\n\nTask: HUB0022-01 (adhoc/manual)\n', files = {} } = {}) {
  return (_repo, args) => {
    if (args[0] === 'log') return branchBodies;
    if (args[0] === 'show') return files[args[1]] || '';
    return '';
  };
}
const stackedRec = (over = {}) => ({
  id: 'HUB0018-01', stacked: { branch: 'agent/decompose-hub', seq: 1, total: 2 }, rawDiff: sibDiff(),
  history: [{ stage: 'created' }, { stage: 'applied', detail: 'agent/decompose-hub' }], ...over,
});
const stackedCtx = () => ctx({ branches: { 'decompose-hub': 1 } });
const resolveStacked = (rec, git) => resolveDisposition(rec, { ctx: stackedCtx(), repoRoot: '/r', git });

test('stacked sibling: its Task trailer on the branch -> still pending-merge', () => {
  const git = fakeGit({ branchBodies: 'x\n\nTask: HUB0018-01 (adhoc/manual)\n\ny\n\nTask: HUB0022-01 (adhoc/manual)\n' });
  assert.equal(resolveStacked(stackedRec(), git).stage, 'pending-merge');
});

test('stacked sibling: no trailer and none of its lines on the branch or main -> abandoned, naming the lost commit', () => {
  const out = resolveStacked(stackedRec(), fakeGit({ files: { 'origin/agent/decompose-hub:src/StartPage.tsx': 'export function StartPage({ onLogin }: { onLogin?: () => void }) {\n  onLogin?.();\n}\n' } }));
  assert.equal(out.stage, 'abandoned');
  assert.match(out.detail, /exists but carries none of this task's change \(0 of 6/);
});

test('stacked sibling: absent from the branch but already on main -> superseded, not lost', () => {
  const onMain = SIB_LINES.join('\n');
  const out = resolveStacked(stackedRec(), fakeGit({ files: { 'origin/master:src/StartPage.tsx': onMain, 'origin/agent/decompose-hub:src/StartPage.tsx': 'unrelated\n' } }));
  assert.equal(out.stage, 'superseded');
  assert.match(out.detail, /already on master/);
});

test('stacked sibling: a later sibling rewrote SOME lines (>= half still present), too small a diff, an unreadable branch log and a non-stacked record all stay pending-merge', () => {
  const half = SIB_LINES.slice(0, 4).join('\n');
  assert.equal(resolveStacked(stackedRec(), fakeGit({ branchBodies: 'no trailer here\n', files: { 'origin/agent/decompose-hub:src/StartPage.tsx': half } })).stage, 'pending-merge', '4 of 6 present');
  assert.equal(resolveStacked(stackedRec({ rawDiff: sibDiff(SIB_LINES.slice(0, 3)) }), fakeGit({ branchBodies: 'no trailer\n' })).stage, 'pending-merge', 'only 3 distinctive lines: no verdict');
  assert.equal(resolveStacked(stackedRec(), fakeGit({ branchBodies: '' })).stage, 'pending-merge', 'could not read the branch log');
  const plain = { id: 'plain', rawDiff: sibDiff(), history: [{ stage: 'applied', detail: 'agent/plain' }] };
  assert.equal(resolveDisposition(plain, { ctx: ctx({ branches: { plain: 1 } }), repoRoot: '/r', git: fakeGit({ branchBodies: 'no trailer\n' }) }).stage, 'pending-merge', 'no stacked branch: unchanged behaviour');
});

test('diffPresence counts distinctive added lines at a ref and returns null without evidence; stackedSiblingLost needs a repo, a diff and a stacked branch', () => {
  const git = fakeGit({ files: { 'origin/x:src/StartPage.tsx': SIB_LINES.slice(0, 2).join('\n') } });
  assert.deepEqual(diffPresence(git, '/r', 'x', sibDiff()), { present: 2, checked: 6, files: 1 });
  assert.equal(diffPresence(git, '/r', 'x', 'not a diff'), null);
  assert.equal(diffPresence(git, '', 'x', sibDiff()), null);
  assert.equal(stackedSiblingLost(git, '', 'master', 'x', stackedRec()), null);
  assert.equal(stackedSiblingLost(git, '/r', 'master', 'x', { id: 'a', rawDiff: sibDiff() }), null);
  assert.equal(stackedSiblingLost(git, '/r', 'master', 'x', stackedRec({ rawDiff: '' })), null);
});

// A real apply's detail is the branch name, built from the task title -- a title word that NOOP_RE knows must not turn shipped work into a noop (2026-10-15).
const NOOP_WORD_BRANCH = 'agent/adhoc-premium-head-of-line-starvation-rotate-repeatedly-blocked-premium-tasks-behind-fresh-ones-and-avoid-lanes-a-task-degenerated-on-1792061032268';
test('isNoopApplyDetail: an agent/ branch name is never a no-op, whatever words the title put in it', () => {
  assert.equal(isNoopApplyDetail(NOOP_WORD_BRANCH), false);
  for (const word of ['skipped', 'no-op', 'false positive', 'nothing to do', 'no candidates', 'empty implement']) {
    assert.equal(isNoopApplyDetail(`agent/adhoc-handle-${word}-1792061032268`), false, word);
  }
  assert.equal(isNoopApplyDetail('no candidates in implement response -- nothing to apply'), true);
  assert.equal(isNoopApplyDetail('False positive. The catch block is not silent.'), true);
});

test('resolveDisposition: a no-op title with a pushed branch 1 commit ahead ends pending-merge, not noop', () => {
  const branch = 'agent/adhoc-candidate-dedupe-is-a-no-op-unless-x-1792334530880';
  const rec = { id: 'adhoc-candidate-dedupe-is-a-no-op-unless-x-1792334530880', ...applied(branch) };
  const out = resolveDisposition(rec, { ctx: ctx({ branches: { 'adhoc-candidate-dedupe-is-a-no-op-unless-x-1792334530880': 1 } }) });
  assert.equal(out.stage, 'pending-merge');
});

test('isNoopApplyDetail: a branch token not at the start of the detail does not make a no-op word count', () => {
  assert.equal(isNoopApplyDetail('pushed agent/adhoc-x-no-op-y-1792334530880'), false);
  assert.equal(isNoopApplyDetail('pushed agent/adhoc-x-skipped-y-1792334530880 and nothing to do'), true);
});

test('resolveDisposition: a genuine no-op (no branch token, nothing ahead) is noop with a no-op verdict history line', () => {
  const out = resolveDisposition({ id: 'adhoc-genuine-x', ...applied('nothing to do') }, { ctx: ctx() });
  assert.equal(out.stage, 'noop');
  assert.match(out.detail, /^no-op verdict: nothing to do/);
});

test('resolveDisposition: a bare agent/ detail with no local ref is not noop', () => {
  const out = resolveDisposition({ id: 'adhoc-bare-x', ...applied('agent/adhoc-bare-no-op-x-1792334530880') }, { ctx: ctx() });
  assert.notEqual(out && out.stage, 'noop');
});

test('resolveDisposition: a branch apply whose name contains a no-op word is classified by its branch, never noop', () => {
  const id = 'adhoc-premium-head-of-line-starvation-a-task-degenerated-on-1792061032268';
  const rec = { id, ...applied(NOOP_WORD_BRANCH) };
  assert.equal(resolveDisposition(rec, { ctx: ctx({ onMain: { [id]: 'abc123def456' } }) }).stage, 'merged');
  assert.equal(resolveDisposition(rec, { ctx: ctx({ branches: { [NOOP_WORD_BRANCH.replace(/^agent\//, '')]: 2 } }) }).stage, 'pending-merge');
  const gone = resolveDisposition(rec, { ctx: ctx() });
  assert.notEqual(gone.stage, 'noop');
  assert.equal(gone.stage, 'abandoned');
});

test("'recorded' (a script-handled task) is terminal and stable, so the reconcile sweep never re-opens it", () => {
  const { STABLE_TERMINAL_STAGES } = require('./task-disposition.js');
  assert.ok(TERMINAL_STAGES.has('recorded'));
  if (STABLE_TERMINAL_STAGES) assert.ok(STABLE_TERMINAL_STAGES.has('recorded'));
});

// --- terminal-stage vocabulary and the never-reopen guard (strengthened coverage) ---
test('TERMINAL_STAGES recognises all ten terminal stages', () => {
  for (const s of ['merged', 'applied-direct', 'filed', 'dismissed', 'noop', 'pending-merge', 'abandoned', 'superseded', 'aged-out', 'recorded']) {
    assert.ok(TERMINAL_STAGES.has(s), `${s} must be a terminal stage`);
  }
});

test('TERMINAL_STAGES does not recognise an unknown stage', () => {
  assert.equal(TERMINAL_STAGES.has('bogus-stage'), false);
});

test('aged-out and recorded tails are stable: resolveDisposition leaves them alone', () => {
  for (const stage of ['aged-out', 'recorded']) {
    const r = { id: 't', history: [{ stage: 'applied', detail: 'agent/t' }, { stage }] };
    assert.equal(resolveDisposition(r, { ctx: ctx() }), null, `${stage} tail must be left alone`);
  }
});

test('never-reopen guard refuses a closed tail, but allowReopenFrom lets that stage re-resolve', () => {
  const r = { id: 'x1', history: [{ stage: 'applied', detail: 'agent/x1' }, { stage: 'filed', detail: 'old' }] };
  const c = ctx({ onMain: { x1: 'abcdef012345' } });
  assert.equal(resolveDisposition(r, { ctx: c }), null);
  const out = resolveDisposition(r, { ctx: c, allowReopenFrom: new Set(['filed']) });
  assert.equal(out.stage, 'merged');
});

// Pins the branch-token strip in isNoopApplyDetail: the word boundary, the global flag over every token, and the token character class.
test('isNoopApplyDetail: a branch token needs a word boundary before agent/ (myagent/ is not stripped)', () => {
  assert.equal(isNoopApplyDetail('pushed myagent/fix-no-op-x-1792334530880'), true);
});

test('isNoopApplyDetail: every branch token in a detail is stripped, not only the first', () => {
  assert.equal(isNoopApplyDetail('pushed agent/a-no-op-x then agent/b-no-op-y'), false);
});

test('isNoopApplyDetail: a branch token stops at whitespace, so a no-op word after it still counts', () => {
  assert.equal(isNoopApplyDetail('pushed agent/adhoc-x no-op'), true);
});
