'use strict';
require('./test-tmp-cleanup');   // removes the temp folders this file makes (src/test-tmp-cleanup.js)

// Unit tests for apply-adhoc-diff.js, run against a real throwaway git repo (same fixture
// pattern as git-runner.test.js) -- proves a real unified diff (the exact shape
// adhoc-agentic-draft.js produces via `git diff` in an isolated worktree) actually lands
// via `git apply` against a separate real repo, the way apply-task.js's writeArtifact()
// really calls this.
//
// Run: node --test src/apply-adhoc-diff.test.js  (or `npm test`)

const test = require('node:test');
const assert = require('node:assert/strict');
const os = require('os');
const path = require('path');
const fs = require('fs');
const { execFileSync } = require('child_process');
const { applyAdhocDiff, renameSources, unquoteGitPath, slugify } = require('./apply-adhoc-diff.js');

// Queued hub members lead with `HUB#### · i/n · ` (hub-serial.js); most assertions here care about the piece's own title.
const plain = (s) => String(s).replace(/^HUB\d{4,} · \d+\/\d+ · /, '');

function readQueuedAdhocTasks(pipelineDir) {
  const adhocDir = path.join(pipelineDir, 'queue', 'adhoc');
  return fs.readdirSync(adhocDir)
    .filter((f) => f.endsWith('.json'))
    .map((f) => JSON.parse(fs.readFileSync(path.join(adhocDir, f), 'utf8')));
}

function git(args, cwd) {
  return execFileSync('git', args, { cwd, encoding: 'utf8', stdio: 'pipe' });
}

function makeRepo() {
  const repoDir = fs.mkdtempSync(path.join(os.tmpdir(), 'apply-adhoc-diff-test-'));
  git(['init', '-b', 'main', repoDir]);
  git(['config', 'user.email', 'test@example.com'], repoDir);
  git(['config', 'user.name', 'Test'], repoDir);
  fs.writeFileSync(path.join(repoDir, 'tracked.txt'), 'v1\n');
  git(['add', 'tracked.txt'], repoDir);
  git(['commit', '-m', 'init'], repoDir);
  return repoDir;
}

// A real unified diff, captured the same way adhoc-agentic-draft.js produces one --
// edit a SEPARATE clone, then `git diff` there, so this test never depends on knowing
// the exact byte-for-byte diff format by hand.
function makeRealDiff(baseRepoDir, mutate) {
  const scratchDir = fs.mkdtempSync(path.join(os.tmpdir(), 'apply-adhoc-diff-scratch-'));
  git(['clone', baseRepoDir, scratchDir]);
  git(['config', 'user.email', 'test@example.com'], scratchDir);
  git(['config', 'user.name', 'Test'], scratchDir);
  mutate(scratchDir);
  // add -A first -- plain `git diff` never shows a brand-new untracked file, only
  // already-tracked changes, same reasoning as adhoc-agentic-draft.js's own capture.
  git(['add', '-A'], scratchDir);
  return git(['diff', '--cached'], scratchDir);
}

test('applyAdhocDiff applies a real diff to the target repo and reports the touched file', () => {
  const repoDir = makeRepo();
  const rawDiff = makeRealDiff(repoDir, (dir) => fs.writeFileSync(path.join(dir, 'tracked.txt'), 'v2\n'));
  const task = { id: 'apply-test-1', rawDiff, implementResponse: 'summary', adhocResolution: 'implemented' };

  const result = applyAdhocDiff({ task, repoRoot: repoDir });

  assert.deepEqual(result.files, ['tracked.txt']);
  assert.equal(fs.readFileSync(path.join(repoDir, 'tracked.txt'), 'utf8'), 'v2\n');
});

test('applyAdhocDiff applies a real diff that creates a new file', () => {
  const repoDir = makeRepo();
  const rawDiff = makeRealDiff(repoDir, (dir) => fs.writeFileSync(path.join(dir, 'new-file.txt'), 'hello\n'));
  const task = { id: 'apply-test-2', rawDiff, implementResponse: 'summary', adhocResolution: 'implemented' };

  const result = applyAdhocDiff({ task, repoRoot: repoDir });

  assert.deepEqual(result.files, ['new-file.txt']);
  assert.equal(fs.readFileSync(path.join(repoDir, 'new-file.txt'), 'utf8'), 'hello\n');
});

test('applyAdhocDiff applies a non-empty diff: result is not skipped and the file has the new content', () => {
  const repoDir = makeRepo();
  const rawDiff = makeRealDiff(repoDir, (dir) => fs.writeFileSync(path.join(dir, 'tracked.txt'), 'v3\n'));
  const task = { id: 'apply-test-nonempty', rawDiff, implementResponse: 'summary', adhocResolution: 'implemented' };

  const result = applyAdhocDiff({ task, repoRoot: repoDir });

  assert.notEqual(result.skipped, true);
  assert.equal(result.emptyDiff, undefined);
  assert.deepEqual(result.files, ['tracked.txt']);
  assert.equal(fs.readFileSync(path.join(repoDir, 'tracked.txt'), 'utf8'), 'v3\n');
});

test('applyAdhocDiff skips a whitespace-only rawDiff with a reason, whatever adhocResolution claims', () => {
  const repoDir = makeRepo();
  for (const adhocResolution of ['implemented', 'no-changes-needed']) {
    const task = { id: 'apply-test-ws-' + adhocResolution, rawDiff: '  \n\t\n', implementResponse: 'summary', adhocResolution };
    const result = applyAdhocDiff({ task, repoRoot: repoDir });
    assert.equal(result.skipped, true, adhocResolution);
    assert.ok(typeof result.reason === 'string' && result.reason.length > 0, adhocResolution);
  }
  assert.equal(fs.readFileSync(path.join(repoDir, 'tracked.txt'), 'utf8'), 'v1\n');
});

test('applyAdhocDiff throws naming the file and leaves it untouched when the diff context does not match', () => {
  const repoDir = makeRepo();
  const rawDiff = makeRealDiff(repoDir, (dir) => fs.writeFileSync(path.join(dir, 'tracked.txt'), 'v2\n'));
  // Diverge the real file so the diff's v1 context is gone.
  fs.writeFileSync(path.join(repoDir, 'tracked.txt'), 'other\n');
  git(['add', 'tracked.txt'], repoDir);
  git(['commit', '-m', 'diverge'], repoDir);
  const task = { id: 'apply-test-nonapply', rawDiff, implementResponse: 'summary', adhocResolution: 'implemented' };

  assert.throws(() => applyAdhocDiff({ task, repoRoot: repoDir }), (err) => /git apply failed/.test(err.message) && /tracked\.txt/.test(err.message));
  assert.equal(fs.readFileSync(path.join(repoDir, 'tracked.txt'), 'utf8'), 'other\n');
});

test('applyAdhocDiff returns {skipped} when task.rawDiff is empty, without touching git', () => {
  const repoDir = makeRepo();
  const task = { id: 'apply-test-3', rawDiff: '', implementResponse: 'Already resolved, no change needed.', adhocResolution: 'no-changes-needed' };

  const result = applyAdhocDiff({ task, repoRoot: repoDir });

  assert.equal(result.skipped, true);
  assert.match(result.reason, /no code change needed/);
  assert.equal(fs.readFileSync(path.join(repoDir, 'tracked.txt'), 'utf8'), 'v1\n');
});

test('applyAdhocDiff returns emptyDiff:true for an empty diff that is NOT no-changes-needed', () => {
  const repoDir = makeRepo();
  // rawDiff is empty, but adhocResolution is NOT 'no-changes-needed' -- this is the
  // "agentic draft produced nothing" case HUB0306 targets. Must carry emptyDiff:true
  // so applyTask can block a stacked hub child instead of silently marking it done.
  const task = { id: 'apply-test-empty-diff', rawDiff: '', implementResponse: 'summary', adhocResolution: 'implemented' };

  const result = applyAdhocDiff({ task, repoRoot: repoDir });

  assert.equal(result.skipped, true);
  assert.equal(result.emptyDiff, true, 'empty-diff flag must be present when the model did not claim no-changes-needed');
  assert.match(result.reason, /adhoc agentic draft produced no diff/);
  assert.equal(fs.readFileSync(path.join(repoDir, 'tracked.txt'), 'utf8'), 'v1\n');
});

test('applyAdhocDiff does NOT set emptyDiff for adhocResolution === no-changes-needed', () => {
  const repoDir = makeRepo();
  const task = { id: 'apply-test-3', rawDiff: '', implementResponse: 'Already resolved, no change needed.', adhocResolution: 'no-changes-needed' };

  const result = applyAdhocDiff({ task, repoRoot: repoDir });

  assert.equal(result.skipped, true);
  assert.equal(result.emptyDiff, false, 'no-changes-needed is a legitimate noop, emptyDiff is false');
});

test('applyAdhocDiff applies a non-empty diff even when the model claimed no-changes-needed', () => {
  const repoDir = makeRepo();
  const rawDiff = makeRealDiff(repoDir, (dir) => fs.writeFileSync(path.join(dir, 'tracked.txt'), 'v2\n'));
  const task = { id: 'apply-test-nochange-with-diff', rawDiff, implementResponse: 'Claims nothing to change.', adhocResolution: 'no-changes-needed' };

  const result = applyAdhocDiff({ task, repoRoot: repoDir });

  assert.deepEqual(result.files, ['tracked.txt']);
  assert.equal(fs.readFileSync(path.join(repoDir, 'tracked.txt'), 'utf8'), 'v2\n');
});

test('applyAdhocDiff does NOT set emptyDiff for a decompose parent', () => {
  const repoDir = makeRepo();
  const pipelineDir = fs.mkdtempSync(path.join(os.tmpdir(), 'apply-adhoc-diff-pipeline-'));
  const task = {
    id: 'apply-test-decompose-empty',
    rawDiff: '',
    adhocResolution: 'decompose', decomposeHub: true, promptContext: {},
    subTaskProposals: [
      { title: 'Piece one', rawText: 'First.' },
      { title: 'Piece two', rawText: 'Second.' },
    ],
  };

  const result = applyAdhocDiff({ task, repoRoot: repoDir, pipelineDir });

  assert.equal(result.coordinating, true);
  assert.equal(result.emptyDiff, undefined, 'emptyDiff must be absent for a decompose parent');
});

test('applyAdhocDiff applies a real diff whose hunk header line-count is wrong (regression: 2026-08-18 "corrupt patch" incident)', () => {
  // A plain `git apply` (no --recount) rejects a hunk whose "@@ -a,b +c,d @@" counts
  // don't match the actual hunk body as corrupt, even when the body itself is completely
  // valid -- confirmed live against a real adhoc-agentic-draft.js diff that failed this
  // way in production. Deliberately corrupt the header by hand here (a real diff's
  // header/body already agree, so this can't be reproduced through makeRealDiff() --
  // it has to be forced) to prove applyAdhocDiff's --recount flag tolerates it.
  const repoDir = makeRepo();
  const rawDiff = makeRealDiff(repoDir, (dir) => fs.writeFileSync(path.join(dir, 'tracked.txt'), 'v2\n'));
  const corrupted = rawDiff.replace(/^@@ -1 \+1 @@$/m, '@@ -1 +1,2 @@');
  assert.notEqual(corrupted, rawDiff, 'test setup: expected hunk header pattern not found in real diff -- update the regex to match makeRealDiff()\'s actual output');
  const task = { id: 'apply-test-recount', rawDiff: corrupted, implementResponse: 'summary', adhocResolution: 'implemented' };

  const result = applyAdhocDiff({ task, repoRoot: repoDir });

  assert.deepEqual(result.files, ['tracked.txt']);
  assert.equal(fs.readFileSync(path.join(repoDir, 'tracked.txt'), 'utf8'), 'v2\n');
});

// --- 2026-08-24 (pipeline hardening): --3way fallback ----------------------------------
// Caught live: a real adhoc task's diff conflicted with an unrelated sibling task's own
// change that landed on the same file between this draft's worktree being cut and apply
// actually running. Plain `git apply` only does context-line matching; `git apply --3way`
// does a real content-based three-way merge using the diff's own base blob, which
// resolves this class of conflict (the actual edited lines are untouched, something
// UNRELATED nearby shifted) automatically.
//
// Default 3-line diff context (makeRealDiff, same as production) is used for both tests
// below -- confirmed live while writing these tests that a -U0 (zero-context) diff
// doesn't work with git's own --3way merge fallback at all (it degrades to "Falling
// back to direct application" and fails the same way plain apply does), so the fixture
// has to match what adhoc-agentic-draft.js's real `git diff` capture actually produces,
// not an artificially minimal one. The unrelated insertion below (3 lines) is enough to
// exceed plain `git apply`'s own default fuzzy context-search tolerance -- confirmed by
// this test failing on plain apply before the --3way fallback was added.
function makeMultilineRepo() {
  const repoDir = makeRepo();
  fs.writeFileSync(path.join(repoDir, 'multi.txt'), 'a\nb\nc\nd\ne\nf\ng\nh\n');
  git(['add', 'multi.txt'], repoDir);
  git(['commit', '-m', 'add multi.txt'], repoDir);
  return repoDir;
}

test('applyAdhocDiff falls back to --3way and still succeeds when an unrelated change elsewhere in the file breaks plain context matching', () => {
  const repoDir = makeMultilineRepo();
  const rawDiff = makeRealDiff(repoDir, (dir) => {
    fs.writeFileSync(path.join(dir, 'multi.txt'), 'a\nb\nc-changed\nd\ne\nf\ng\nh\n');
  });

  // Simulates a sibling task's own unrelated change landing on the real repo in between
  // this draft's worktree being cut and apply actually running -- an insertion far from
  // the line actually being edited, but one that shifts every line number below it,
  // exactly the shape of the real incident this fix exists for.
  fs.writeFileSync(path.join(repoDir, 'multi.txt'), 'x\ny\nz\na\nb\nc\nd\ne\nf\ng\nh\n');
  git(['add', 'multi.txt'], repoDir);
  git(['commit', '-m', 'unrelated sibling change'], repoDir);

  const task = { id: 'apply-test-3way-1', rawDiff, implementResponse: 'summary', adhocResolution: 'implemented' };
  const result = applyAdhocDiff({ task, repoRoot: repoDir });

  assert.deepEqual(result.files, ['multi.txt']);
  assert.equal(fs.readFileSync(path.join(repoDir, 'multi.txt'), 'utf8'), 'x\ny\nz\na\nb\nc-changed\nd\ne\nf\ng\nh\n', 'both the sibling\'s unrelated insertion AND this draft\'s real edit should survive');
});

test('applyAdhocDiff still fails (does not silently corrupt the file) when the SAME line was genuinely changed differently -- a real conflict, not just a shift', () => {
  const repoDir = makeMultilineRepo();
  const rawDiff = makeRealDiff(repoDir, (dir) => {
    fs.writeFileSync(path.join(dir, 'multi.txt'), 'a\nb\nc-changed-by-draft\nd\ne\nf\ng\nh\n');
  });

  // A genuine conflict this time: the SAME line the draft wants to change was ALREADY
  // changed to something else entirely -- neither plain apply NOR a real 3-way merge can
  // honestly reconcile two different edits to the same line without a human.
  fs.writeFileSync(path.join(repoDir, 'multi.txt'), 'a\nb\nc-changed-by-someone-else\nd\ne\nf\ng\nh\n');
  git(['add', 'multi.txt'], repoDir);
  git(['commit', '-m', 'conflicting change to the same line'], repoDir);

  const task = { id: 'apply-test-3way-2', rawDiff, implementResponse: 'summary', adhocResolution: 'implemented' };

  assert.throws(() => applyAdhocDiff({ task, repoRoot: repoDir }), /git apply failed/);
  assert.equal(fs.readFileSync(path.join(repoDir, 'multi.txt'), 'utf8'), 'a\nb\nc-changed-by-someone-else\nd\ne\nf\ng\nh\n', 'a genuine conflict must leave the real file untouched, not half-applied');
  // The failed --3way attempt marks the index itself unmerged (stage U) before this
  // cleanup runs -- confirmed live this is a real, separate thing from the working tree
  // content being right; a leftover unmerged index entry would break whatever git
  // command runs next in this worktree even with the FILE content already restored.
  assert.equal(git(['status', '--porcelain'], repoDir).trim(), '', 'the index must be fully clean after a failed apply, not left mid-conflict');
});

// 2026-08-24 / 2026-09-02: applying a RESOLUTION: decompose draft queues each sub-task as a
// fresh adhoc task in queue/adhoc/ (the same location/schema queue-adhoc-task.js already
// uses, so nextAdhocTask() picks them up like any human-queued adhoc task) instead of
// touching git -- and the PARENT becomes a coordinator (result.coordinating) rather than
// completing, carrying the sub-task checklist.
test('applyAdhocDiff queues each sub-task and turns the parent into a coordinator for a RESOLUTION: decompose draft', () => {
  const repoDir = makeRepo();
  const pipelineDir = fs.mkdtempSync(path.join(os.tmpdir(), 'apply-adhoc-diff-pipeline-'));
  const task = {
    id: 'apply-test-decompose-1',
    rawDiff: '',
    implementResponse: 'Too large. Split into three.',
    adhocResolution: 'decompose', decomposeHub: true, promptContext: {},
    subTaskProposals: [
      { title: 'Piece one', rawText: 'Do the first independently-implementable piece.' },
      { title: 'Piece two', rawText: 'Do the second independently-implementable piece.' },
      { title: 'Piece three', rawText: 'Do the third piece, which needs piece one first.', after: 0 },
    ],
  };

  const result = applyAdhocDiff({ task, repoRoot: repoDir, pipelineDir });

  assert.equal(result.coordinating, true);
  assert.equal(result.skipped, undefined);
  assert.match(result.reason, /Decomposed into 3 sub-task/);
  assert.equal(result.subTasks.length, 3);
  assert.deepEqual(result.subTasks.map((s) => s.status), ['pending', 'pending', 'pending']);
  assert.ok(result.subTasks.every((s) => typeof s.id === 'string' && s.title));
  assert.equal(fs.readFileSync(path.join(repoDir, 'tracked.txt'), 'utf8'), 'v1\n', 'must never touch the target repo');

  const queued = readQueuedAdhocTasks(pipelineDir);
  assert.equal(queued.length, 3);
  assert.deepEqual(queued.map((t) => plain(t.title)).sort(), ['Piece one', 'Piece three', 'Piece two']);
  for (const q of queued) {
    assert.equal(q.domain, 'adhoc');
    assert.equal(q.source, 'manual');
    assert.equal(q.promptContext.decomposedFrom, 'apply-test-decompose-1');
    assert.ok(q.promptContext.rawText.length > 0);
  }
  // A proposal that gives dependency information is read as given: only piece three (after piece one) waits; pieces one and two start on their own.
  const first = queued.find((t) => plain(t.title) === 'Piece one');
  const second = queued.find((t) => plain(t.title) === 'Piece two');
  const third = queued.find((t) => plain(t.title) === 'Piece three');
  assert.equal(first.dependsOn, undefined);
  assert.equal(second.dependsOn, undefined);
  assert.deepEqual(third.dependsOn, [first.id]);
});

// 2026-12-24: a tests-only piece folded into its code piece leaves one surviving piece. That is one plain task, not a hub of one.
test('single survivor: [code, tests-only] queues one plain task carrying the tests text, with no hub serial', () => {
  const repoDir = makeRepo();
  const pipelineDir = fs.mkdtempSync(path.join(os.tmpdir(), 'apply-adhoc-diff-pipeline-'));
  const task = {
    id: 'apply-test-solo-1',
    rawDiff: '',
    adhocResolution: 'decompose', decomposeHub: true, promptContext: {},
    subTaskProposals: [
      { title: 'Add the widget parser', rawText: 'Parse widgets from the input.' },
      { title: 'Add tests for the widget parser', rawText: 'Cover the empty input and the malformed widget cases.' },
    ],
  };

  const result = applyAdhocDiff({ task, repoRoot: repoDir, pipelineDir });

  assert.equal(result.hubSerial, null, 'a single surviving piece must take no hub serial');
  assert.equal(result.hubLabel, null);
  const queued = readQueuedAdhocTasks(pipelineDir);
  assert.equal(queued.length, 1);
  assert.equal(queued[0].title, 'Add the widget parser', 'a plain title, no HUB prefix');
  assert.match(queued[0].promptContext.rawText, /Cover the empty input and the malformed widget cases\./);
  assert.match(result.reason, /Folded down to one task/);
  assert.doesNotMatch(result.reason, /Decomposed into 1 sub-task/);
});

test('single survivor: [code, tests, fixtures/] queues one plain task carrying both the tests and the fixture text', () => {
  const repoDir = makeRepo();
  const pipelineDir = fs.mkdtempSync(path.join(os.tmpdir(), 'apply-adhoc-diff-pipeline-'));
  const task = {
    id: 'apply-test-solo-2',
    rawDiff: '',
    adhocResolution: 'decompose', decomposeHub: true, promptContext: {},
    subTaskProposals: [
      { title: 'Add the widget parser', rawText: 'Parse widgets from the input.' },
      { title: 'Add tests for the widget parser', rawText: 'Cover the empty input and the malformed widget cases.' },
      { title: 'Add the widget fixtures', files: ['fixtures/widget.json'], rawText: 'Sample widget input for the parser.' },
    ],
  };

  const result = applyAdhocDiff({ task, repoRoot: repoDir, pipelineDir });

  assert.equal(result.hubSerial, null, 'a single surviving piece must take no hub serial');
  const queued = readQueuedAdhocTasks(pipelineDir);
  assert.equal(queued.length, 1);
  assert.equal(queued[0].title, 'Add the widget parser');
  assert.match(queued[0].promptContext.rawText, /Cover the empty input and the malformed widget cases\./);
  assert.match(queued[0].promptContext.rawText, /Sample widget input for the parser\./);
  assert.match(result.reason, /Folded down to one task/);
  assert.doesNotMatch(result.reason, /Decomposed into 1 sub-task/);
});

test('two surviving code pieces plus one tests piece still make a two-piece hub', () => {
  const repoDir = makeRepo();
  const pipelineDir = fs.mkdtempSync(path.join(os.tmpdir(), 'apply-adhoc-diff-pipeline-'));
  const task = {
    id: 'apply-test-hub-2',
    rawDiff: '',
    adhocResolution: 'decompose', decomposeHub: true, promptContext: {},
    subTaskProposals: [
      { title: 'Add the widget parser', rawText: 'Parse widgets from the input.' },
      { title: 'Add the widget renderer', rawText: 'Render parsed widgets.' },
      { title: 'Add tests for the widget parser', rawText: 'Cover the empty input.' },
    ],
  };

  const result = applyAdhocDiff({ task, repoRoot: repoDir, pipelineDir });

  assert.match(result.hubLabel, /^HUB\d{4}$/, 'two surviving pieces keep the hub serial');
  assert.equal(result.subTasks.length, 2);
  assert.match(result.reason, /Decomposed into 2 sub-task\(s\), now coordinating/);
});

// premiumPriority propagation (2026-09-07, Grimmethy: "This decompose should be the
// absolute highest priority job and we need a way to make sure it stays that way until
// completion" -- confirmed live: the real task this was built for hit exactly this gap,
// its decompose split producing fresh children with no premiumPriority, silently
// dropping back to ordinary priority right when the parent stops being the thing that
// actually gets claimed).
test('applyAdhocDiff propagates a premiumPriority parent onto every sub-task it decomposes into', () => {
  const repoDir = makeRepo();
  const pipelineDir = fs.mkdtempSync(path.join(os.tmpdir(), 'apply-adhoc-diff-pipeline-'));
  const task = {
    id: 'apply-test-decompose-premium',
    rawDiff: '',
    adhocResolution: 'decompose', decomposeHub: true, promptContext: {},
    premiumPriority: true,
    subTaskProposals: [
      { title: 'Piece one', rawText: 'First piece.' },
      { title: 'Piece two', rawText: 'Second piece.' },
    ],
  };

  applyAdhocDiff({ task, repoRoot: repoDir, pipelineDir });

  const queued = readQueuedAdhocTasks(pipelineDir);
  assert.equal(queued.length, 2);
  assert.ok(queued.every((q) => q.premiumPriority === true), 'every child of a premiumPriority parent must itself be premiumPriority');
});

test('applyAdhocDiff does not add premiumPriority to sub-tasks when the parent was not premium', () => {
  const repoDir = makeRepo();
  const pipelineDir = fs.mkdtempSync(path.join(os.tmpdir(), 'apply-adhoc-diff-pipeline-'));
  const task = {
    id: 'apply-test-decompose-not-premium',
    rawDiff: '',
    adhocResolution: 'decompose',
    subTaskProposals: [
      { title: 'Piece one', rawText: 'First piece.' },
      { title: 'Piece two', rawText: 'Second piece.' },
    ],
  };

  applyAdhocDiff({ task, repoRoot: repoDir, pipelineDir });

  const queued = readQueuedAdhocTasks(pipelineDir);
  assert.equal('premiumPriority' in queued[0], false);
});

// --- inferMissingAfterLinks: deterministic backstop for a missed `after` (2026-09-11, brain-dump #886) ---

const { inferMissingAfterLinks } = require('./apply-adhoc-diff.js');

test('inferMissingAfterLinks: reproduces the real draft-file-guard incident -- a later proposal require()ing an earlier one\'s exact created file gets linked', () => {
  const subTasks = [
    { title: 'Create src/draft-file-guard.js', rawText: 'Create a new module src/draft-file-guard.js exporting `missingFileCheck(draftText, repoRoot, extraRoots=[])`.' },
    { title: 'Wire the guard into src/local-draft.js before runCritiqueAndRevision', rawText: "In src/local-draft.js, add `const { missingFileCheck } = require('./draft-file-guard.js');` to the top require block." },
  ];
  const linked = inferMissingAfterLinks(subTasks);
  assert.equal(linked[0].after, undefined);
  assert.equal(linked[1].after, 0);
});

test('inferMissingAfterLinks: reproduces the real apply-outcome-classifiers incident', () => {
  const subTasks = [
    { title: 'Create src/apply-outcome-classifiers.js', rawText: 'Create a new module src/apply-outcome-classifiers.js exporting classifyApplyOutcome.' },
    { title: 'Wire classifier into src/task-disposition.js:279', rawText: "replace the literal 'apply outcome not classifiable' noop return with a call to require('./apply-outcome-classifiers.js')'s classifyApplyOutcome" },
  ];
  const linked = inferMissingAfterLinks(subTasks);
  assert.equal(linked[1].after, 0);
});

test('inferMissingAfterLinks: never overrides an `after` the model already set', () => {
  const subTasks = [
    { title: 'Create src/foo.js', rawText: 'Create src/foo.js.' },
    { title: 'Independent piece', rawText: "Mentions src/foo.js in passing but the model explicitly said after:0 for a different reason.", after: 0 },
  ];
  const linked = inferMissingAfterLinks(subTasks);
  assert.equal(linked[1].after, 0); // unchanged, not re-derived
});

test('inferMissingAfterLinks: no path mention -> no link added (the common, independent case)', () => {
  const subTasks = [
    { title: 'Piece one', rawText: 'Do the first independently-implementable piece.' },
    { title: 'Piece two', rawText: 'Do the second independently-implementable piece.' },
  ];
  const linked = inferMissingAfterLinks(subTasks);
  assert.equal(linked[0].after, undefined);
  assert.equal(linked[1].after, undefined);
});

test('inferMissingAfterLinks: a passing mention of a file NOT claimed as created by anyone does not link', () => {
  const subTasks = [
    { title: 'Investigate src/existing-file.js', rawText: 'Read src/existing-file.js to understand the current behavior.' },
    { title: 'Edit src/existing-file.js', rawText: 'Now edit src/existing-file.js to add the new branch.' },
  ];
  const linked = inferMissingAfterLinks(subTasks);
  assert.equal(linked[1].after, undefined, 'neither proposal CREATES the file, so no created-file signal exists to link on');
});

test('inferMissingAfterLinks: only links to an EARLIER index, never a later one', () => {
  const subTasks = [
    { title: 'Wire it in', rawText: "Uses src/bar.js: require('./bar.js')." },
    { title: 'Create src/bar.js', rawText: 'Create src/bar.js.' },
  ];
  const linked = inferMissingAfterLinks(subTasks);
  assert.equal(linked[0].after, undefined, 'the creator comes AFTER this proposal in the array -- nothing to link to yet');
});

// --- filing links a piece to the sibling that creates a file it names (prose mention counts) ---

test('inferMissingAfterLinks: a piece that names a file a sibling creates (prose, not code) gets that sibling as its dependency', () => {
  const subTasks = [
    { title: 'Create src/dependency-hygiene-review.js', rawText: 'Create src/dependency-hygiene-review.js exporting the review helper.' },
    { title: 'Wire sources into register.js', rawText: 'Requires src/dependency-hygiene-review.js to be present before register.js runs.' },
  ];
  const linked = inferMissingAfterLinks(subTasks);
  assert.equal(linked[1].after, 0);
});

test('inferMissingAfterLinks: a piece naming only files already in the repo gets no added dependency', () => {
  const subTasks = [
    { title: 'Create src/new-thing.js', rawText: 'Create src/new-thing.js.' },
    { title: 'Edit existing module', rawText: 'Edit src/existing.js and read src/other-existing.js only.' },
  ];
  const linked = inferMissingAfterLinks(subTasks);
  assert.equal(linked[1].after, undefined, 'neither named file is created by a sibling');
});

test('inferMissingAfterLinks: two pieces naming each other files create no cycle -- the later-creator edge is skipped', () => {
  const subTasks = [
    { title: 'Create src/alpha.js', rawText: 'Create src/alpha.js and use src/beta.js.' },
    { title: 'Create src/beta.js', rawText: 'Create src/beta.js and use src/alpha.js.' },
  ];
  const linked = inferMissingAfterLinks(subTasks);
  assert.equal(linked[0].after, undefined, 'beta.js is created later, so no edge back from piece 0');
  assert.equal(linked[1].after, 0, 'piece 1 depends on the earlier creator of alpha.js only');
});

test('inferMissingAfterLinks: a piece that already names an earlier sibling still gets the link to the creator of a file it names', () => {
  const subTasks = [
    { title: 'Create src/core-types.js', rawText: 'Create src/core-types.js with the shape.' },
    { title: 'Create src/loader.js', rawText: 'Create src/loader.js.' },
    { title: 'Hook up loader', rawText: 'Requires src/core-types.js and builds on src/loader.js.', after: 1 },
  ];
  const linked = inferMissingAfterLinks(subTasks);
  assert.deepEqual(linked[2].after, [1, 0]);
});

// --- isVerificationOnlyPiece / fold-into-acceptanceCriteria (2026-09-12, real live
// incident: "add a comment" + "run the test suite to confirm it" split into two
// sub-tasks, the second had no diff of its own to offer any implementation tier and got
// deadlocked on a dependency it never actually needed) ---

const { queueSubTasks } = require('./apply-adhoc-diff.js');
const { isVerificationOnlyPiece } = require('./lib/tests-only-fold.js');

test('isVerificationOnlyPiece flags the real incident\'s exact title', () => {
  assert.equal(isVerificationOnlyPiece({ title: 'Run the reconcile test module to confirm' }), true);
});

test('isVerificationOnlyPiece flags other verification-leading titles with no code-change verb', () => {
  assert.equal(isVerificationOnlyPiece({ title: 'Confirm the guard rejects a duplicate event' }), true);
  assert.equal(isVerificationOnlyPiece({ title: 'Verify the migration is idempotent' }), true);
  assert.equal(isVerificationOnlyPiece({ title: 'Check that the new endpoint returns 200' }), true);
});

test('isVerificationOnlyPiece does NOT flag a real code-change title even when it mentions "verification"', () => {
  // The real incident's own sibling task -- must stay a real, independent task.
  assert.equal(isVerificationOnlyPiece({ title: 'Add verification comment to task-log-reconcile test' }), false);
});

test('isVerificationOnlyPiece does NOT flag a title with a code-change verb anywhere, even alongside a verification lead-in', () => {
  assert.equal(isVerificationOnlyPiece({ title: 'Run a check and fix the guard if it fails' }), false);
});

test('isVerificationOnlyPiece does not throw and returns false for a missing/blank title', () => {
  assert.equal(isVerificationOnlyPiece({}), false);
  assert.equal(isVerificationOnlyPiece({ title: '' }), false);
  assert.equal(isVerificationOnlyPiece(null), false);
});

test('queueSubTasks folds a verification-only proposal into its `after` target\'s acceptanceCriteria instead of creating a standalone task', () => {
  const pipelineDir = fs.mkdtempSync(path.join(os.tmpdir(), 'apply-adhoc-diff-pipeline-'));
  const subTasks = [
    { title: 'Add verification comment to task-log-reconcile test', rawText: 'Add a comment documenting the noop-writer relationship.' },
    { title: 'Run the reconcile test module to confirm', rawText: 'Run `node --test src/task-log-reconcile.test.js` and confirm it exits 0.', after: 0 },
  ];

  const queued = queueSubTasks(subTasks, pipelineDir, 'parent-task-1', {});

  assert.equal(queued.length, 1, 'the verification-only piece must not become its own task');
  assert.equal(plain(queued[0].title), 'Add verification comment to task-log-reconcile test');
  const record = readQueuedAdhocTasks(pipelineDir)[0];
  assert.deepEqual(record.acceptanceCriteria, ['Run `node --test src/task-log-reconcile.test.js` and confirm it exits 0.']);
  assert.equal('dependsOn' in record, false, 'nothing left to depend on -- the dependency was folded away, not left dangling');
});

test('queueSubTasks: a piece folded into another hands the parent lines it covers to that piece, each line once', () => {
  const pipelineDir = fs.mkdtempSync(path.join(os.tmpdir(), 'apply-adhoc-diff-pipeline-'));
  const subTasks = [
    { title: 'Add the new gate to src/foo.js', rawText: 'Add a deterministic gate.', covers: [1] },
    { title: 'Verify the gate rejects a bad input', rawText: 'Feed it a known-bad input and confirm it is rejected.', covers: [1, 2] },
  ];
  queueSubTasks(subTasks, pipelineDir, 'parent-covers-1', { planResponse: 'CRITERIA:\n- gate exists\n- bad input rejected\n' });
  const record = readQueuedAdhocTasks(pipelineDir)[0];
  assert.deepEqual(record.promptContext.acceptanceCriteria, ['gate exists', 'bad input rejected']);
});

test('queueSubTasks: a covers number the parent has no line for is ignored, and no parent means no stated acceptance', () => {
  const pipelineDir = fs.mkdtempSync(path.join(os.tmpdir(), 'apply-adhoc-diff-pipeline-'));
  queueSubTasks([{ title: 'Piece one', rawText: 'a', covers: [1, 5] }, { title: 'Piece two', rawText: 'b', covers: [] }], pipelineDir, 'parent-covers-2', { planResponse: 'CRITERIA:\n- only line\n' });
  const one = readQueuedAdhocTasks(pipelineDir).find((t) => plain(t.title) === 'Piece one');
  assert.deepEqual(one.promptContext.acceptanceCriteria, ['only line']);
  const dir2 = fs.mkdtempSync(path.join(os.tmpdir(), 'apply-adhoc-diff-pipeline-'));
  queueSubTasks([{ title: 'Piece one', rawText: 'a', covers: [1] }, { title: 'Piece two', rawText: 'b' }], dir2, 'parent-covers-3', null);
  assert.equal(readQueuedAdhocTasks(dir2).find((t) => plain(t.title) === 'Piece one').promptContext.acceptanceCriteria, undefined);
});

test('queueSubTasks folds onto the immediately PRECEDING proposal when no explicit `after` is given', () => {
  const pipelineDir = fs.mkdtempSync(path.join(os.tmpdir(), 'apply-adhoc-diff-pipeline-'));
  const subTasks = [
    { title: 'Add the new gate to src/foo.js', rawText: 'Add a deterministic gate.' },
    { title: 'Verify the gate rejects a bad input', rawText: 'Feed it a known-bad input and confirm it is rejected.' },
  ];

  const queued = queueSubTasks(subTasks, pipelineDir, 'parent-task-2', {});

  assert.equal(queued.length, 1);
  const record = readQueuedAdhocTasks(pipelineDir)[0];
  assert.deepEqual(record.acceptanceCriteria, ['Feed it a known-bad input and confirm it is rejected.']);
});

test('queueSubTasks leaves a verification-only FIRST proposal (nothing earlier to fold onto) as its own task, unchanged', () => {
  const pipelineDir = fs.mkdtempSync(path.join(os.tmpdir(), 'apply-adhoc-diff-pipeline-'));
  const subTasks = [
    { title: 'Confirm the existing suite passes', rawText: 'Run the suite and report.' },
    { title: 'Add the new feature to src/bar.js', rawText: 'Add the feature.' },
  ];

  const queued = queueSubTasks(subTasks, pipelineDir, 'parent-task-3', {});

  assert.equal(queued.length, 2, 'a verification-only piece with no earlier sibling cannot be folded -- left as-is');
});

test('queueSubTasks never folds a real code-change proposal, even one that happens to depend on an earlier one', () => {
  const pipelineDir = fs.mkdtempSync(path.join(os.tmpdir(), 'apply-adhoc-diff-pipeline-'));
  const subTasks = [
    { title: 'Create src/widget.js', rawText: 'Create a new module.' },
    { title: 'Wire widget into src/app.js', rawText: "Add require('./widget.js') and call it." },
  ];

  const queued = queueSubTasks(subTasks, pipelineDir, 'parent-task-4', {});

  assert.equal(queued.length, 2, 'two real code-change pieces must both survive as independent tasks');
  const wirer = readQueuedAdhocTasks(pipelineDir).find((t) => plain(t.title).startsWith('Wire widget'));
  assert.equal('acceptanceCriteria' in wirer, false);
});

// A split is a chain of separate tasks (owner 2026-12-13): no shared branch, each step depends on the one before and is claimed only after
// that step is merged. The split task is marked so the coordinator counts a step only once it is merged.
test('queueSubTasks: a split files separate tasks chained by dependsOn, with no shared branch', () => {
  const pipelineDir = fs.mkdtempSync(path.join(os.tmpdir(), 'apply-adhoc-diff-pipeline-'));
  const subTasks = [
    { title: 'Add predicate field', rawText: 'add X' },
    { title: 'Insert sweep loop requeue branch', rawText: 'use X', after: 0 },
  ];
  const parent = {};
  const queued = queueSubTasks(subTasks, pipelineDir, 'parent-stack-1', parent);
  const tasks = readQueuedAdhocTasks(pipelineDir);
  const first = tasks.find((t) => plain(t.title) === 'Add predicate field');
  const second = tasks.find((t) => plain(t.title) === 'Insert sweep loop requeue branch');

  assert.equal(first.dependsOn, undefined);
  assert.equal(first.stacked, undefined);
  assert.equal(second.stacked, undefined);
  assert.deepEqual(second.dependsOn, [queued.find((q) => q.title === first.title).id]);
  assert.match(first.promptContext.rawText, /^add X\n\nThis is the first step in a chain of 2\./, 'the first step gets its own note');
  assert.match(second.promptContext.rawText, /Step 2 of 2 of a chain/);
  assert.equal(parent.decomposeHub, true);
});

test('queueSubTasks: a piece with no `after` in a proposal that links others starts on its own; the wiring piece waits only for the piece it names', () => {
  const pipelineDir = fs.mkdtempSync(path.join(os.tmpdir(), 'apply-adhoc-diff-pipeline-'));
  // The real shape: two independent creators and a wiring piece that only names the FIRST ("after piece 0").
  const subTasks = [
    { title: 'Create src/lib/tileGrid.ts', rawText: 'a' },
    { title: 'Create src/hooks/usePropertyLocation.ts', rawText: 'b' },
    { title: 'Wire the extractions into PropertyAerialView.tsx', rawText: 'c', after: 0 },
  ];
  const queued = queueSubTasks(subTasks, pipelineDir, 'parent-chain-all', {});
  const tasks = readQueuedAdhocTasks(pipelineDir);
  const t = (title) => tasks.find((x) => plain(x.title) === plain(title));
  const id = (title) => queued.find((q) => plain(q.title) === plain(title)).id;

  const [a, b, c] = subTasks.map((x) => t(x.title));
  assert.ok([a, b, c].every((x) => x.stacked === undefined), 'no shared branch');
  assert.equal(a.dependsOn, undefined);
  assert.equal(b.dependsOn, undefined, 'the unlinked middle piece does not wait for the first');
  assert.deepEqual(c.dependsOn, [id(a.title)], 'the wiring piece waits for the creator it names');
});

test('queueSubTasks: a split whose tests piece folds into its code piece is ONE task, not a hub, and the tests text joins it', () => {
  const pipelineDir = fs.mkdtempSync(path.join(os.tmpdir(), 'apply-adhoc-diff-pipeline-'));
  const queued = queueSubTasks([
    { title: 'Add pin lane endpoints', rawText: 'Code for the pin endpoints.', files: ['src/pins.js'] },
    { title: 'Add tests for the pin endpoints', rawText: 'Test the pin endpoints.', files: ['src/pins.test.js'] },
  ], pipelineDir, 'parent-solo-tests', {});
  assert.equal(queued.hubLabel, null, 'one surviving piece is not a hub');
  const tasks = readQueuedAdhocTasks(pipelineDir);
  assert.equal(tasks.length, 1);
  assert.equal(tasks[0].title, 'Add pin lane endpoints');
  assert.match(tasks[0].promptContext.rawText, /TESTS FOR THIS PIECE/);
  assert.match(tasks[0].promptContext.rawText, /Test the pin endpoints\./);
  assert.equal(tasks[0].dependsOn, undefined);
});

test('queueSubTasks: a code piece with a tests piece and a fixture piece is still ONE task, not a hub', () => {
  const pipelineDir = fs.mkdtempSync(path.join(os.tmpdir(), 'apply-adhoc-diff-pipeline-'));
  const queued = queueSubTasks([
    { title: 'Add pin lane endpoints', rawText: 'Code for the pin endpoints.', files: ['src/pins.js'] },
    { title: 'Add tests for the pin endpoints', rawText: 'Test the pin endpoints.', files: ['src/pins.test.js'] },
    { title: 'Add the pin fixture', rawText: 'Fixture for the pin endpoints.', files: ['src/fixtures/pins-real-shape.md'] },
  ], pipelineDir, 'parent-solo-fixture', {});
  assert.equal(queued.hubLabel, null, 'one surviving piece is not a hub');
  const tasks = readQueuedAdhocTasks(pipelineDir);
  assert.equal(tasks.length, 1);
  assert.match(tasks[0].promptContext.rawText, /Test the pin endpoints\./);
  assert.match(tasks[0].promptContext.rawText, /Fixture for the pin endpoints\./);
});

test('queueSubTasks: a piece that names a file a sibling creates (prose mention) gets that sibling in dependsOn', () => {
  const pipelineDir = fs.mkdtempSync(path.join(os.tmpdir(), 'apply-adhoc-diff-pipeline-'));
  const subTasks = [
    { title: 'Create src/dependency-hygiene-review.js', rawText: 'Create src/dependency-hygiene-review.js exporting the review helper.' },
    { title: 'Wire sources into register.js', rawText: 'Requires src/dependency-hygiene-review.js to be present before register.js runs.' },
  ];
  const queued = queueSubTasks(subTasks, pipelineDir, 'parent-prose-dep', {});
  const tasks = readQueuedAdhocTasks(pipelineDir);
  const wirer = tasks.find((t) => plain(t.title).startsWith('Wire sources'));
  assert.ok(wirer.dependsOn, 'the wiring piece must have a dependsOn');
  assert.equal(wirer.dependsOn.length, 1);
  const creator = tasks.find((t) => plain(t.title).startsWith('Create src/dependency'));
  assert.deepEqual(wirer.dependsOn, [creator.id], 'the wiring piece depends on the creator of the file it names');
});

test('queueSubTasks: a piece with existing after still gets dependsOn added for a prose-mentioned created file', () => {
  const pipelineDir = fs.mkdtempSync(path.join(os.tmpdir(), 'apply-adhoc-diff-pipeline-'));
  const subTasks = [
    { title: 'Create src/core-types.js', rawText: 'Create src/core-types.js with the shape.' },
    { title: 'Create src/loader.js', rawText: 'Create src/loader.js.' },
    { title: 'Hook up loader', rawText: 'Requires src/core-types.js and builds on src/loader.js.', after: 1 },
  ];
  const queued = queueSubTasks(subTasks, pipelineDir, 'parent-existing-after', {});
  const tasks = readQueuedAdhocTasks(pipelineDir);
  const hooker = tasks.find((t) => plain(t.title) === 'Hook up loader');
  assert.ok(hooker.dependsOn, 'the hooker piece must have a dependsOn');
  assert.equal(hooker.dependsOn.length, 2, 'must include both the explicit after AND the prose-mentioned creator');
  const coreCreator = tasks.find((t) => plain(t.title).startsWith('Create src/core-types'));
  const loaderCreator = tasks.find((t) => plain(t.title).startsWith('Create src/loader'));
  assert.ok(hooker.dependsOn.includes(coreCreator.id), 'must include the core-types creator (prose mention)');
  assert.ok(hooker.dependsOn.includes(loaderCreator.id), 'must include the loader creator (explicit after)');
});

test('queueSubTasks: two real code pieces plus a tests piece still make a two-piece hub', () => {
  const pipelineDir = fs.mkdtempSync(path.join(os.tmpdir(), 'apply-adhoc-diff-pipeline-'));
  const queued = queueSubTasks([
    { title: 'Add pin lane endpoints', rawText: 'Code for the pins.', files: ['src/pins.js'] },
    { title: 'Add lane endpoints', rawText: 'Code for the lanes.', files: ['src/lanes.js'] },
    { title: 'Add tests for the pins', rawText: 'Test the pins.', files: ['src/pins.test.js'] },
  ], pipelineDir, 'parent-two-code', {});
  assert.ok(queued.hubLabel, 'two surviving pieces stay a hub');
  assert.equal(readQueuedAdhocTasks(pipelineDir).length, 2);
});

test('queueSubTasks: two independent `after` chains stay two chains, each step waiting only for its own earlier step', () => {
  const pipelineDir = fs.mkdtempSync(path.join(os.tmpdir(), 'apply-adhoc-diff-pipeline-'));
  const subTasks = [
    { title: 'Chain1 Step A', rawText: 'a1' },
    { title: 'Chain1 Step B', rawText: 'b1', after: 0 },
    { title: 'Chain2 Step A', rawText: 'a2' },
    { title: 'Chain2 Step B', rawText: 'b2', after: 2 },
  ];
  queueSubTasks(subTasks, pipelineDir, 'parent-stack-3', {});
  const tasks = readQueuedAdhocTasks(pipelineDir);
  const order = subTasks.map((s) => tasks.find((x) => plain(x.title) === s.title));
  assert.equal(order[0].dependsOn, undefined);
  assert.deepEqual(order[1].dependsOn, [order[0].id]);
  assert.equal(order[2].dependsOn, undefined, 'the second chain does not wait on the first');
  assert.deepEqual(order[3].dependsOn, [order[2].id]);
});

test('queueSubTasks: a NESTED hub (the parent is itself a stacked piece) continues its parent\'s branch and takes its slot in the sequence', () => {
  const pipelineDir = fs.mkdtempSync(path.join(os.tmpdir(), 'apply-adhoc-diff-pipeline-'));
  const parent = { id: 'piece-two', stacked: { branch: 'agent/decompose-outer-hub', seq: 2, total: 3 } };
  queueSubTasks([{ title: 'N1', rawText: 'n1' }, { title: 'N2', rawText: 'n2' }], pipelineDir, parent.id, parent);
  const tasks = readQueuedAdhocTasks(pipelineDir);
  const n1 = tasks.find((x) => plain(x.title) === 'N1');
  const n2 = tasks.find((x) => plain(x.title) === 'N2');
  assert.equal(parent.decomposeHub, undefined, 'an open hub keeps its shared-branch rules');
  assert.doesNotMatch(n1.promptContext.rawText, /of a chain/);
  assert.equal(n1.stacked.branch, 'agent/decompose-outer-hub', 'no second branch: the ancestor hub still ends as one');
  assert.deepEqual([n1.stacked.seq, n2.stacked.seq], [2, 3], 'the first child takes the parent\'s slot, so seq>1 -> it continues the branch');
  assert.equal(n1.stacked.total, 4, 'the parent\'s one step became two');
  assert.deepEqual(n2.dependsOn, [tasks.find((x) => plain(x.title) === 'N1').id]);
});

test('queueSubTasks: a hub that folds down to ONE surviving piece is not chained; verification-only pieces never join the chain', () => {
  const pipelineDir = fs.mkdtempSync(path.join(os.tmpdir(), 'apply-adhoc-diff-pipeline-'));
  queueSubTasks([{ title: 'Add a comment', rawText: 'x' }, { title: 'Run the tests to confirm', rawText: 'y' }], pipelineDir, 'parent-fold', {});
  const only = readQueuedAdhocTasks(pipelineDir);
  assert.equal(only.length, 1);
  assert.equal(only[0].stacked, undefined, 'a lone piece needs no branch chain');

  const dir2 = fs.mkdtempSync(path.join(os.tmpdir(), 'apply-adhoc-diff-pipeline-'));
  queueSubTasks([{ title: 'Add X', rawText: 'x' }, { title: 'Verify X works', rawText: 'v' }, { title: 'Add Y', rawText: 'y' }], dir2, 'parent-fold-2', {});
  const t2 = readQueuedAdhocTasks(dir2).sort((a, b) => (a.dependsOn ? 1 : 0) - (b.dependsOn ? 1 : 0));
  assert.deepEqual(t2.map((t) => plain(t.title)), ['Add X', 'Add Y']);
  assert.deepEqual(t2[1].dependsOn, [t2[0].id]);
  assert.match(t2[1].promptContext.rawText, /Step 2 of 2 of a chain/, 'the folded piece is not a step');
});

test('applyAdhocDiff end-to-end: the real incident shape (comment + confirm) queues exactly ONE task with the confirmation folded in', () => {
  const repoDir = makeRepo();
  const pipelineDir = fs.mkdtempSync(path.join(os.tmpdir(), 'apply-adhoc-diff-pipeline-'));
  const task = {
    id: 'apply-test-decompose-verification-fold',
    rawDiff: '',
    adhocResolution: 'decompose', decomposeHub: true, promptContext: {},
    subTaskProposals: [
      { title: 'Add verification comment to task-log-reconcile test', rawText: 'Add a comment documenting the noop-writer relationship.' },
      { title: 'Run the reconcile test module to confirm', rawText: 'Run `node --test src/task-log-reconcile.test.js` and confirm it exits 0.' },
    ],
  };

  applyAdhocDiff({ task, repoRoot: repoDir, pipelineDir });

  const queued = readQueuedAdhocTasks(pipelineDir);
  assert.equal(queued.length, 1);
  assert.equal(plain(queued[0].title), 'Add verification comment to task-log-reconcile test');
  assert.ok(Array.isArray(queued[0].acceptanceCriteria) && queued[0].acceptanceCriteria.length === 1);
});

test('applyAdhocDiff end-to-end: the inferred `after` becomes a real dependsOn edge on the queued task', () => {
  const repoDir = makeRepo();
  const pipelineDir = fs.mkdtempSync(path.join(os.tmpdir(), 'apply-adhoc-diff-pipeline-'));
  const task = {
    id: 'apply-test-decompose-inferred-after',
    rawDiff: '',
    adhocResolution: 'decompose', decomposeHub: true, promptContext: {},
    subTaskProposals: [
      { title: 'Create src/widget.js', rawText: 'Create a new module src/widget.js exporting doWidget.' },
      { title: 'Wire widget into src/app.js', rawText: "In src/app.js, add require('./widget.js') and call doWidget()." },
    ],
  };

  applyAdhocDiff({ task, repoRoot: repoDir, pipelineDir });

  const queued = readQueuedAdhocTasks(pipelineDir);
  const creator = queued.find((t) => plain(t.title) === 'Create src/widget.js');
  const wirer = queued.find((t) => plain(t.title).startsWith('Wire widget'));
  assert.deepEqual(wirer.dependsOn, [creator.id]);
});

test('applyAdhocDiff returns {skipped} without queuing anything when a decompose draft has no surviving sub-task proposals', () => {
  const repoDir = makeRepo();
  const pipelineDir = fs.mkdtempSync(path.join(os.tmpdir(), 'apply-adhoc-diff-pipeline-'));
  const task = { id: 'apply-test-decompose-2', rawDiff: '', adhocResolution: 'decompose', subTaskProposals: [] };

  const result = applyAdhocDiff({ task, repoRoot: repoDir, pipelineDir });

  assert.equal(result.skipped, true);
  assert.match(result.reason, /no sub-task proposals survived/);
  assert.equal(fs.existsSync(path.join(pipelineDir, 'queue', 'adhoc')), false);
});

test('applyAdhocDiff throws a clear error on a malformed diff, without leaving a stray patch file', () => {
  const repoDir = makeRepo();
  const task = { id: 'apply-test-4', rawDiff: 'this is not a real diff', implementResponse: 'summary' };

  assert.throws(() => applyAdhocDiff({ task, repoRoot: repoDir }), /git apply failed/);

  const stray = fs.readdirSync(os.tmpdir()).filter((f) => f.includes('apply-test-4'));
  assert.equal(stray.length, 0, 'temp patch file must be cleaned up even on failure');
});

// --- carriedPartialDiff (2026-09-20) -------------------------------------------------------------------------------------------------------
test('queueSubTasks hands a decompose\'s carriedPartialDiff to the FIRST surviving piece only, with a "prior work already applied" header', () => {
  const pipelineDir = fs.mkdtempSync(path.join(os.tmpdir(), 'apply-adhoc-diff-pipeline-'));
  const diff = 'diff --git a/x.tsx b/x.tsx\n--- a/x.tsx\n+++ b/x.tsx\n@@ -1 +1 @@\n-a\n+b\n';
  queueSubTasks(
    [{ title: 'Fix the TDZ', rawText: 'move the hook call up' }, { title: 'Swap call sites', rawText: 'use latLngToPx' }, { title: 'Verify nothing stale remains', rawText: 'Run the tests to confirm' }],
    pipelineDir, 'parent-carry', { carriedPartialDiff: diff },
  );
  const tasks = readQueuedAdhocTasks(pipelineDir).sort((a, b) => (a.dependsOn ? 1 : 0) - (b.dependsOn ? 1 : 0));
  assert.equal(tasks.length, 2, 'the verification-only piece folded away');
  assert.equal(tasks[0].priorPartialDiff, diff);
  assert.match(tasks[0].promptContext.rawText, /^PRIOR WORK ALREADY APPLIED:/);
  assert.match(tasks[0].promptContext.rawText, /move the hook call up/);
  assert.equal(tasks[1].priorPartialDiff, undefined);
  assert.doesNotMatch(tasks[1].promptContext.rawText, /PRIOR WORK ALREADY APPLIED/);
});

test('queueSubTasks with no carriedPartialDiff is unchanged', () => {
  const pipelineDir = fs.mkdtempSync(path.join(os.tmpdir(), 'apply-adhoc-diff-pipeline-'));
  queueSubTasks([{ title: 'One', rawText: 'a' }, { title: 'Two', rawText: 'b' }], pipelineDir, 'parent-nocarry', {});
  for (const t of readQueuedAdhocTasks(pipelineDir)) {
    assert.equal(t.priorPartialDiff, undefined);
    assert.doesNotMatch(t.promptContext.rawText, /PRIOR WORK ALREADY APPLIED/);
  }
});

test('applyAdhocDiff (decompose) moves the carried diff onto the first piece and does not leave a second copy on the hub record', () => {
  const pipelineDir = fs.mkdtempSync(path.join(os.tmpdir(), 'apply-adhoc-diff-pipeline-'));
  const diff = 'diff --git a/x.tsx b/x.tsx\n--- a/x.tsx\n+++ b/x.tsx\n@@ -1 +1 @@\n-a\n+b\n';
  const task = { id: 'parent-carry-2', adhocResolution: 'decompose', decomposeHub: true, promptContext: {}, carriedPartialDiff: diff, subTaskProposals: [{ title: 'A', rawText: 'a' }, { title: 'B', rawText: 'b' }] };
  const res = applyAdhocDiff({ task, repoRoot: os.tmpdir(), pipelineDir });
  assert.equal(res.coordinating, true);
  assert.equal(task.carriedPartialDiff, undefined);
  assert.equal(task.carriedPartialDiffChars, diff.length);
  assert.equal(readQueuedAdhocTasks(pipelineDir).filter((t) => t.priorPartialDiff === diff).length, 1);
});

test('applyAdhocDiff copies a valid prerequisiteHubs from a proposal onto that piece only, and drops an invalid value', () => {
  const repoDir = makeRepo();
  const pipelineDir = fs.mkdtempSync(path.join(os.tmpdir(), 'apply-adhoc-diff-pipeline-'));
  const task = {
    id: 'apply-test-prereq-1', rawDiff: '', implementResponse: 'Split.', adhocResolution: 'decompose', decomposeHub: true, promptContext: {},
    subTaskProposals: [
      { title: 'Piece one', rawText: 'Do the first piece.' },
      { title: 'Piece two', rawText: 'Do the second piece.', prerequisiteHubs: ['HUB0006', 'not-a-hub'] },
      { title: 'Piece three', rawText: 'Do the third piece.', prerequisiteHubs: ['bogus'] },
    ],
  };
  applyAdhocDiff({ task, repoRoot: repoDir, pipelineDir });
  const queued = readQueuedAdhocTasks(pipelineDir);
  const by = (t) => queued.find((q) => plain(q.title) === t);
  assert.equal(by('Piece one').prerequisiteHubs, undefined);
  assert.deepEqual(by('Piece two').prerequisiteHubs, ['HUB0006']);
  assert.equal(by('Piece three').prerequisiteHubs, undefined);
});

test('applyAdhocDiff writes a proposal\'s files as a Files: line exactly once, never over an existing one, and a docs-only piece then passes the substance gate', () => {
  const { adhocDiffSubstanceProblem } = require('./adhoc-diff-sanity.js');
  const repoDir = makeRepo();
  const pipelineDir = fs.mkdtempSync(path.join(os.tmpdir(), 'apply-adhoc-diff-pipeline-'));
  const codeish = 'Combine job types into expandable rows in python/dashboard/templates/index.html -- renderJobListTab(). Document the change.';
  const task = {
    id: 'apply-test-files-1', rawDiff: '', implementResponse: 'Split.', adhocResolution: 'decompose', decomposeHub: true, promptContext: {},
    subTaskProposals: [
      { title: 'Docs piece', rawText: codeish, files: ['README.md', 'VERIFY.md'] },
      { title: 'Has own line', rawText: `${codeish}\nFiles: docs/x.md`, files: ['README.md'] },
      { title: 'No files', rawText: codeish },
    ],
  };
  applyAdhocDiff({ task, repoRoot: repoDir, pipelineDir });
  const queued = readQueuedAdhocTasks(pipelineDir);
  const by = (t) => queued.find((q) => plain(q.title) === t);
  const docsDiff = 'diff --git a/README.md b/README.md\nnew file mode 100644\nindex 0000000..abc1234\n--- /dev/null\n+++ b/README.md\n@@ -0,0 +1 @@\n+content\n';
  assert.equal((by('Docs piece').promptContext.rawText.match(/^Files:/gim) || []).length, 1);
  assert.match(by('Docs piece').promptContext.rawText, /\nFiles: README\.md, VERIFY\.md$/);
  assert.equal((by('Has own line').promptContext.rawText.match(/^Files:/gim) || []).length, 1);
  assert.match(by('Has own line').promptContext.rawText, /Files: docs\/x\.md$/);
  assert.ok(by('No files').promptContext.rawText.startsWith(codeish));
  assert.doesNotMatch(by('No files').promptContext.rawText, /^Files:/im);
  assert.equal(adhocDiffSubstanceProblem(by('Docs piece'), docsDiff), null, 'declared docs files: not docs-only');
  assert.equal(adhocDiffSubstanceProblem(by('No files'), docsDiff).code, 'docs-only', 'without the line the keyword scan still flags it');
});

test('applyAdhocDiff lists owner-gated pieces in the result, and none when no piece is gated', () => {
  const repoDir = makeRepo();
  const mk = (id, proposals) => ({ id, rawDiff: '', implementResponse: 'Split.', adhocResolution: 'decompose', decomposeHub: true, promptContext: {}, subTaskProposals: proposals });
  const gated = applyAdhocDiff({
    task: mk('apply-test-gates-1', [
      { title: 'Plain piece', rawText: 'Do the plain thing.' },
      { title: 'Vendor the library', rawText: 'Download it. This step needs owner approval before any download.' },
    ]),
    repoRoot: repoDir, pipelineDir: fs.mkdtempSync(path.join(os.tmpdir(), 'apply-adhoc-diff-pipeline-')),
  });
  assert.equal(gated.ownerGates.length, 1);
  assert.equal(gated.ownerGates[0].why, 'owner approval');
  assert.match(gated.ownerGates[0].id, /vendor-the-library/);
  assert.match(gated.ownerGates[0].title, /Vendor the library/);
  const none = applyAdhocDiff({
    task: mk('apply-test-gates-2', [{ title: 'One', rawText: 'Do one.' }, { title: 'Two', rawText: 'Do two.' }]),
    repoRoot: repoDir, pipelineDir: fs.mkdtempSync(path.join(os.tmpdir(), 'apply-adhoc-diff-pipeline-')),
  });
  assert.deepEqual(none.ownerGates, []);
});


// ---- a rename in a task diff must delete the old path too (2026-11-04, HUB0321: apply staged only the new name `git apply --numstat` lists, so the moved file stayed behind) ----

const renameHeader = (from, to) => `diff --git a/${from} b/${to}\nsimilarity index 98%\nrename from ${from}\nrename to ${to}\nindex 1111111..2222222 100644\n--- a/${from}\n+++ b/${to}\n@@ -1 +1 @@\n-a\n+b\n`;

test('slugify: lowercases and joins words with single hyphens', () => {
  assert.equal(slugify('Hello, World!'), 'hello-world');
  assert.equal(slugify('a/b.c'), 'a-b-c');
});

test('slugify: strips leading and trailing non-alphanumerics', () => {
  assert.equal(slugify('  --Foo__Bar--  '), 'foo-bar');
});

test('slugify: collapses a run of separators into one hyphen', () => {
  assert.equal(slugify('x  --  y'), 'x-y');
});

test('renameSources: the old path of each rename, in patch order, each once', () => {
  const diff = renameHeader('tests/a.test.js', 'src/a.test.js') + renameHeader('docs/x.md', 'docs/y.md') + renameHeader('tests/a.test.js', 'src/a2.test.js');
  assert.deepEqual(renameSources(diff), ['tests/a.test.js', 'docs/x.md']);
});

test('renameSources: nothing for a diff without a rename, a copy, a created or deleted file, content that merely looks like a header, or no input', () => {
  const plainChange = 'diff --git a/f.js b/f.js\n--- a/f.js\n+++ b/f.js\n@@ -1 +1 @@\n-a\n+b\n';
  const copy = 'diff --git a/a.js b/b.js\nsimilarity index 100%\ncopy from a.js\ncopy to b.js\n';
  const created = 'diff --git a/n.js b/n.js\nnew file mode 100644\n--- /dev/null\n+++ b/n.js\n@@ -0,0 +1 @@\n+rename from nowhere\n';
  const deleted = 'diff --git a/d.js b/d.js\ndeleted file mode 100644\n--- a/d.js\n+++ /dev/null\n@@ -1 +0,0 @@\n-rename from nowhere\n';
  for (const d of [plainChange, copy, created, deleted, '', null, undefined, 42]) assert.deepEqual(renameSources(d), [], String(d).slice(0, 30));
});

test('renameSources: a path with spaces is kept whole, and a quoted path (non-ASCII, quote, backslash, tab) is unquoted', () => {
  assert.deepEqual(renameSources('rename from my dir/a b.txt\nrename to x\n'), ['my dir/a b.txt']);
  assert.deepEqual(renameSources('rename from "w\\303\\251ird.txt"\nrename to "w\\303\\251ird2.txt"\n'), ['wéird.txt']);
  assert.deepEqual(renameSources('rename from "a\\"b\\\\c\\td.txt"\nrename to z\n'), ['a"b\\c\td.txt']);
});

test('renameSources: a header with no path adds nothing', () => {
  assert.deepEqual(renameSources('rename from \nrename to x\n'), []);
  assert.deepEqual(renameSources('rename from \r\nrename to x\n'), []);
});

test('renameSources: a Windows line ending after the path is not part of the path', () => {
  assert.deepEqual(renameSources('rename from tests/a.test.js\r\nrename to src/a.test.js\r\n'), ['tests/a.test.js']);
});

test('unquoteGitPath: plain paths pass through; quoted paths decode C escapes and octal UTF-8 bytes', () => {
  assert.equal(unquoteGitPath('src/a.js'), 'src/a.js');
  assert.equal(unquoteGitPath(''), '');
  assert.equal(unquoteGitPath(undefined), '');
  assert.equal(unquoteGitPath('"w\\303\\251.txt"'), 'wé.txt');
  assert.equal(unquoteGitPath('"a\\nb"'), 'a\nb');
  assert.equal(unquoteGitPath('"q\\"x"'), 'q"x');
  assert.equal(unquoteGitPath('"bs\\\\x"'), 'bs\\x');
  assert.equal(unquoteGitPath('"unknown\\qescape"'), 'unknown\\qescape');
  assert.equal(unquoteGitPath('"just-a-quote'), '"just-a-quote');
  assert.equal(unquoteGitPath('"'), '"', 'a lone quote is not an empty quoted path');
});

function repoWithMovableFile() {
  const repoDir = makeRepo();
  fs.mkdirSync(path.join(repoDir, 'tests'));
  fs.writeFileSync(path.join(repoDir, 'tests', 'moved.test.js'), Array.from({ length: 12 }, (_, i) => `line ${i}`).join('\n') + '\n');
  git(['add', '-A'], repoDir);
  git(['commit', '-m', 'add a test'], repoDir);
  return repoDir;
}
const move = (change) => (dir) => {
  fs.mkdirSync(path.join(dir, 'src'), { recursive: true });
  git(['mv', 'tests/moved.test.js', 'src/moved.test.js'], dir);
  if (change) fs.writeFileSync(path.join(dir, 'src', 'moved.test.js'), fs.readFileSync(path.join(dir, 'src', 'moved.test.js'), 'utf8').replace('line 3', 'line three'));
};
const commitFiles = (repoDir, files) => { git(['add', ...files], repoDir); git(['commit', '-m', 'apply'], repoDir); return git(['ls-tree', '-r', '--name-only', 'HEAD'], repoDir).split('\n').filter(Boolean); };

test('applyAdhocDiff: a rename with a content change lists BOTH paths, and staging them and committing removes the old file from the tree', () => {
  const repoDir = repoWithMovableFile();
  const rawDiff = makeRealDiff(repoDir, move(true));
  assert.match(rawDiff, /^rename from tests\/moved\.test\.js$/m, 'the fixture diff really is a rename');
  const result = applyAdhocDiff({ task: { id: 'rename-1', rawDiff, adhocResolution: 'implemented' }, repoRoot: repoDir });
  assert.deepEqual([...result.files].sort(), ['src/moved.test.js', 'tests/moved.test.js']);
  assert.equal(fs.existsSync(path.join(repoDir, 'tests', 'moved.test.js')), false);
  assert.match(fs.readFileSync(path.join(repoDir, 'src', 'moved.test.js'), 'utf8'), /line three/);
  const tree = commitFiles(repoDir, result.files);
  assert.ok(tree.includes('src/moved.test.js'));
  assert.ok(!tree.includes('tests/moved.test.js'), 'the old path is gone from the commit, not left behind');
});

test('applyAdhocDiff: a pure rename (no content change, no hunks) lists both paths too', () => {
  const repoDir = repoWithMovableFile();
  const rawDiff = makeRealDiff(repoDir, move(false));
  assert.match(rawDiff, /^rename from tests\/moved\.test\.js$/m);
  const result = applyAdhocDiff({ task: { id: 'rename-2', rawDiff, adhocResolution: 'implemented' }, repoRoot: repoDir });
  assert.deepEqual([...result.files].sort(), ['src/moved.test.js', 'tests/moved.test.js']);
  assert.ok(!commitFiles(repoDir, result.files).includes('tests/moved.test.js'));
});

test('applyAdhocDiff: the same move written as a delete plus a create (no rename detection) works and lists both paths once', () => {
  const repoDir = repoWithMovableFile();
  const scratch = fs.mkdtempSync(path.join(os.tmpdir(), 'apply-adhoc-diff-scratch-'));
  git(['clone', repoDir, scratch]);
  git(['config', 'user.email', 'test@example.com'], scratch);
  git(['config', 'user.name', 'Test'], scratch);
  move(false)(scratch);
  git(['add', '-A'], scratch);
  const rawDiff = git(['diff', '--cached', '--no-renames'], scratch);
  assert.doesNotMatch(rawDiff, /rename from/);
  const result = applyAdhocDiff({ task: { id: 'rename-3', rawDiff, adhocResolution: 'implemented' }, repoRoot: repoDir });
  assert.deepEqual([...result.files].sort(), ['src/moved.test.js', 'tests/moved.test.js']);
  assert.ok(!commitFiles(repoDir, result.files).includes('tests/moved.test.js'));
});

test('applyAdhocDiff: a plain change and a plain delete are unchanged (one path each, nothing added)', () => {
  const repoDir = repoWithMovableFile();
  const del = applyAdhocDiff({ task: { id: 'plain-del', rawDiff: makeRealDiff(repoDir, (dir) => fs.rmSync(path.join(dir, 'tests', 'moved.test.js'))), adhocResolution: 'implemented' }, repoRoot: repoDir });
  assert.deepEqual(del.files, ['tests/moved.test.js']);
  const repo2 = makeRepo();
  const change = applyAdhocDiff({ task: { id: 'plain-change', rawDiff: makeRealDiff(repo2, (dir) => fs.writeFileSync(path.join(dir, 'tracked.txt'), 'v9\n')), adhocResolution: 'implemented' }, repoRoot: repo2 });
  assert.deepEqual(change.files, ['tracked.txt']);
});

test('applyAdhocDiff: a rename whose apply FAILS leaves the old file in place (the failure cleanup also covers the old path)', () => {
  const repoDir = repoWithMovableFile();
  const rawDiff = makeRealDiff(repoDir, move(true));
  fs.writeFileSync(path.join(repoDir, 'tests', 'moved.test.js'), 'something else entirely\nthat shares no context\n');   // the target no longer matches the diff
  git(['add', '-A'], repoDir);
  git(['commit', '-m', 'diverge'], repoDir);
  assert.throws(() => applyAdhocDiff({ task: { id: 'rename-4', rawDiff, adhocResolution: 'implemented' }, repoRoot: repoDir }), /git apply failed/);
  assert.equal(fs.readFileSync(path.join(repoDir, 'tests', 'moved.test.js'), 'utf8'), 'something else entirely\nthat shares no context\n', 'the old file is still there, unchanged');
  assert.equal(fs.existsSync(path.join(repoDir, 'src', 'moved.test.js')), false, 'no stray new file is left');
});

// ---- a tests-only piece is folded into the code piece it tests (src/lib/tests-only-fold.js) ----
test('queueSubTasks: a tests piece planned FIRST is folded into the code piece after it: one task, no chain, the tests text and files in it (HUB0981, 2026-11-29)', () => {
  const pipelineDir = fs.mkdtempSync(path.join(os.tmpdir(), 'apply-adhoc-diff-pipeline-'));
  const queued = queueSubTasks([
    { title: 'Add launch plugin trigger pass test', rawText: 'Write scripts/launch-plugin-trigger-pass.test.js: it runs the marked block of launch.sh.', files: ['scripts/launch-plugin-trigger-pass.test.js'] },
    { title: 'Start plugin trigger pass from launch.sh', rawText: 'Add the marked block to scripts/launch.sh.', files: ['scripts/launch.sh'] },
  ], pipelineDir, 'parent-fold-1', { premiumPriority: true });
  assert.equal(queued.length, 1);
  const [record] = readQueuedAdhocTasks(pipelineDir);
  assert.equal(plain(record.title), 'Start plugin trigger pass from launch.sh');
  assert.match(record.promptContext.rawText, /^Add the marked block to scripts\/launch\.sh\.\n\nTESTS FOR THIS PIECE \(planned as a separate tests-only piece, "Add launch plugin trigger pass test", and folded in here: write these tests in THIS piece, with the code they test\):\nWrite scripts\/launch-plugin-trigger-pass\.test\.js/);
  assert.match(record.promptContext.rawText, /\nFiles: scripts\/launch\.sh, scripts\/launch-plugin-trigger-pass\.test\.js$/);
  assert.deepEqual(record.foldedTestsPieces, ['Add launch plugin trigger pass test']);
  assert.equal('stacked' in record, false, 'one surviving piece is not a chain');
  assert.equal('dependsOn' in record, false);
  assert.equal(record.premiumPriority, true);
  assert.equal('acceptanceCriteria' in record, false, 'the tests text is task text, not a folded criterion');
});

test('queueSubTasks: a tests piece after two code pieces folds into the nearest one; the chain is the code pieces only and nothing depends on the folded piece', () => {
  const pipelineDir = fs.mkdtempSync(path.join(os.tmpdir(), 'apply-adhoc-diff-pipeline-'));
  const queued = queueSubTasks([
    { title: 'Create the predicates module', rawText: 'Create src/pred.js.' },
    { title: 'Wire the predicates into the emitter', rawText: 'Edit src/emit.js to call src/pred.js.' },
    { title: 'Add tests for the wired emitter', rawText: 'Tests in src/emit.test.js.' },
    { title: 'Run the emitter tests to confirm', rawText: 'Run node --test src/emit.test.js.', after: 2 },
  ], pipelineDir, 'parent-fold-2', {});
  assert.equal(queued.length, 2);
  const records = readQueuedAdhocTasks(pipelineDir).sort((a, b) => (a.dependsOn ? 1 : 0) - (b.dependsOn ? 1 : 0));
  assert.deepEqual(records.map((r) => plain(r.title)), ['Create the predicates module', 'Wire the predicates into the emitter']);
  assert.deepEqual(records[1].dependsOn, [records[0].id]);
  assert.deepEqual(records[1].dependsOn, [records[0].id]);
  assert.match(records[1].promptContext.rawText, /TESTS FOR THIS PIECE .*"Add tests for the wired emitter".*\nTests in src\/emit\.test\.js\./);
  assert.doesNotMatch(records[0].promptContext.rawText, /TESTS FOR THIS PIECE/);
  assert.deepEqual(records[1].acceptanceCriteria, ['Run node --test src/emit.test.js.'], 'the verification-only piece that pointed at the tests piece follows it to the code piece');
  assert.equal('foldedTestsPieces' in records[0], false);
});

test('queueSubTasks: code pieces that carry their own tests, and a hub of tests pieces only, are left exactly as planned', () => {
  const a = fs.mkdtempSync(path.join(os.tmpdir(), 'apply-adhoc-diff-pipeline-'));
  const own = queueSubTasks([
    { title: 'Add the lease command with its tests', rawText: 'Code and tests.', files: ['scripts/cli.js', 'scripts/cli.test.js'] },
    { title: 'Add validation and tests for the plan', rawText: 'Code and tests.' },
  ], a, 'parent-fold-3', {});
  assert.equal(own.length, 2);
  for (const r of readQueuedAdhocTasks(a)) { assert.doesNotMatch(r.promptContext.rawText, /TESTS FOR THIS PIECE/); assert.equal('foldedTestsPieces' in r, false); }
  const b = fs.mkdtempSync(path.join(os.tmpdir(), 'apply-adhoc-diff-pipeline-'));
  const onlyTests = queueSubTasks([{ title: 'Add tests for A', rawText: 'a' }, { title: 'Add tests for B', rawText: 'b' }], b, 'parent-fold-4', {});
  assert.equal(onlyTests.length, 2, 'with no code piece there is nothing to fold into');
  const noFiles = readQueuedAdhocTasks(b);
  for (const r of noFiles) assert.doesNotMatch(r.promptContext.rawText, /\nFiles:/);
});

// FF-1/1e part B: a decomposed task's pieces carry its Feature Forge feature from creation.
test('applyAdhocDiff copies the parent\'s featureSlug onto every sub-task, trimmed, and adds none when the parent has none or an empty one', () => {
  const run = (over) => {
    const repoDir = makeRepo();
    const pipelineDir = fs.mkdtempSync(path.join(os.tmpdir(), 'apply-adhoc-diff-pipeline-'));
    applyAdhocDiff({ task: { id: 'apply-test-decompose-slug', rawDiff: '', adhocResolution: 'decompose', decomposeHub: true, promptContext: {},
      subTaskProposals: [{ title: 'Piece one', rawText: 'First piece.' }, { title: 'Piece two', rawText: 'Second piece.' }], ...over }, repoRoot: repoDir, pipelineDir });
    return readQueuedAdhocTasks(pipelineDir);
  };
  const withSlug = run({ featureSlug: ' sortable-feature-list ' });
  assert.equal(withSlug.length, 2);
  assert.ok(withSlug.every((q) => q.featureSlug === 'sortable-feature-list'));
  assert.ok(run({}).every((q) => !('featureSlug' in q)));
  assert.ok(run({ featureSlug: '   ' }).every((q) => !('featureSlug' in q)));
  assert.ok(run({ featureSlug: 7 }).every((q) => !('featureSlug' in q)));
});

// Chain split (cutRequestIntoChain, request-path-check.js): paths the request names are carried into the step text, and the history says so.
const chainRequest = 'Write the ledger reader.\nRead ~/.local/state/pipeline-ops/merge-batch-ledger.jsonl {date, batch, merged} rows on one line.\n';
test('a chain split carries a request path and its brace row format into the step text, with a history line', () => {
  const repoDir = makeRepo();
  const pipelineDir = fs.mkdtempSync(path.join(os.tmpdir(), 'apply-adhoc-diff-pipeline-'));
  const task = { id: 'apply-test-chain-paths', rawDiff: '', adhocResolution: 'decompose', promptContext: { rawText: chainRequest },
    subTaskProposals: [{ title: 'Step one', rawText: 'Add the reader.' }, { title: 'Step two', rawText: 'Wire the reader.' }] };
  const result = applyAdhocDiff({ task, repoRoot: repoDir, pipelineDir });
  assert.equal(result.requeue, true);
  const steps = readQueuedAdhocTasks(pipelineDir);
  assert.equal(steps.length, 1);
  const line = steps[0].promptContext.rawText.split('\n').find((l) => l.includes('merge-batch-ledger.jsonl'));
  assert.ok(line, 'step text names the path');
  assert.match(line, /\{date, batch, merged\}/);
  assert.ok(task.history.some((h) => h.includes('added ~/.local/state/pipeline-ops/merge-batch-ledger.jsonl')));
});

test('a chain split with unreadable request text keeps its pieces and says the comparison did not run', () => {
  const repoDir = makeRepo();
  const pipelineDir = fs.mkdtempSync(path.join(os.tmpdir(), 'apply-adhoc-diff-pipeline-'));
  const task = { id: 'apply-test-chain-unreadable', rawDiff: '', adhocResolution: 'decompose', promptContext: {},
    subTaskProposals: [{ title: 'Step one', rawText: 'Add the reader.' }, { title: 'Step two', rawText: 'Wire the reader.' }] };
  const result = applyAdhocDiff({ task, repoRoot: repoDir, pipelineDir });
  assert.equal(result.requeue, true);
  assert.equal(readQueuedAdhocTasks(pipelineDir).length, 1);
  assert.ok(task.history.some((h) => /did not run/.test(h)));
});

// 2026-12-03 (this task): empty-diff classification -- a draft that produced no diff
// must be blocked when the task itself names files to change, but kept as noop when the
// task text signals no code is expected.
test('applyAdhocDiff: empty diff + task names files to change → skipped with classified reason', () => {
  const repoDir = makeRepo();
  const task = {
    id: 'apply-test-empty-code-expect',
    rawDiff: '',
    rawText: 'Add a health-check endpoint to python/dashboard/app.py',
    implementResponse: '',
    adhocResolution: 'implemented',
  };
  const result = applyAdhocDiff({ task, repoRoot: repoDir });
  assert.equal(result.skipped, true);
  assert.match(result.reason, /empty draft: no diff for a task that names files to change/);
  assert.equal(result.emptyDiff, true);
});

test('applyAdhocDiff: empty diff + task says no code expected → skipped as noop (legacy path)', () => {
  const repoDir = makeRepo();
  const task = {
    id: 'apply-test-empty-no-code',
    rawDiff: '',
    rawText: 'Summarize the changes in the last commit',
    implementResponse: 'The last commit added X.',
    adhocResolution: 'no-changes-needed',
  };
  const result = applyAdhocDiff({ task, repoRoot: repoDir });
  assert.equal(result.skipped, true);
  assert.match(result.reason, /no code change needed/);
  assert.equal(result.emptyDiff, false, 'no-changes-needed is a legitimate noop, not an empty-diff flag');
});

test('applyAdhocDiff: empty diff + task mentions file in Files: line → classified as expects code', () => {
  const repoDir = makeRepo();
  const task = {
    id: 'apply-test-empty-files-line',
    rawDiff: '',
    rawText: 'Fix the bug\nFiles: src/apply-task.js',
    implementResponse: '',
    adhocResolution: 'implemented',
  };
  const result = applyAdhocDiff({ task, repoRoot: repoDir });
  assert.equal(result.skipped, true);
  assert.match(result.reason, /empty draft: no diff for a task that names files to change/);
  assert.equal(result.emptyDiff, true);
});

test('applyAdhocDiff: empty diff + task names a code file but claims no-changes-needed → still flagged as an empty draft', () => {
  const repoDir = makeRepo();
  const task = {
    id: 'apply-test-empty-files-line-noop-claim',
    rawDiff: '',
    rawText: 'Fix the bug\nFiles: src/apply-task.js',
    implementResponse: 'Already fixed, nothing to do.',
    adhocResolution: 'no-changes-needed',
  };
  const result = applyAdhocDiff({ task, repoRoot: repoDir });
  assert.equal(result.skipped, true);
  assert.match(result.reason, /empty draft: no diff for a task that names files to change/);
  assert.equal(result.emptyDiff, true, 'a code-naming task with an empty diff is a failed draft even if the model claimed no-changes-needed');
});

test('applyAdhocDiff: empty diff + task says "write a doc" without naming files → legacy emptyDiff path (ambiguous intent)', () => {
  const repoDir = makeRepo();
  const task = {
    id: 'apply-test-empty-write-doc',
    rawDiff: '',
    rawText: 'Write a doc explaining the new feature',
    implementResponse: '',
    adhocResolution: 'implemented',
  };
  const result = applyAdhocDiff({ task, repoRoot: repoDir });
  assert.equal(result.skipped, true);
  // Ambiguous intent (no files named, no explicit no-changes-needed claim)
  // falls through to the legacy empty-diff path for human review.
  assert.match(result.reason, /adhoc agentic draft produced no diff/);
  assert.equal(result.emptyDiff, true);
});


// HUB1138-02: split depth is inherited, so a chain of splits is bounded by MAX_AUTO_DECOMPOSE.
test('queueSubTasks gives every piece its parent\'s autoDecomposeCount plus one (0 when the parent has none)', () => {
  const pipelineDir = fs.mkdtempSync(path.join(os.tmpdir(), 'apply-adhoc-diff-depth-'));
  const subTasks = [
    { title: 'Edit the first module', rawText: 'Change src/a.js.' },
    { title: 'Edit the second module', rawText: 'Change src/b.js.' },
  ];
  queueSubTasks(subTasks, pipelineDir, 'parent-depth-0', {});
  assert.deepEqual(readQueuedAdhocTasks(pipelineDir).map((r) => r.autoDecomposeCount), [1, 1]);
  const deeper = fs.mkdtempSync(path.join(os.tmpdir(), 'apply-adhoc-diff-depth-'));
  queueSubTasks(subTasks, deeper, 'parent-depth-1', { autoDecomposeCount: 1 });
  assert.deepEqual(readQueuedAdhocTasks(deeper).map((r) => r.autoDecomposeCount), [2, 2]);
});

test('queueSubTasks does not copy the parent\'s decomposeBlockCount onto its pieces', () => {
  const pipelineDir = fs.mkdtempSync(path.join(os.tmpdir(), 'apply-adhoc-diff-depth-'));
  queueSubTasks([{ title: 'Edit a', rawText: 'Change src/a.js.' }, { title: 'Edit b', rawText: 'Change src/b.js.' }], pipelineDir, 'parent-blocks', { autoDecomposeCount: 1, decomposeBlockCount: 2 });
  assert.ok(readQueuedAdhocTasks(pipelineDir).every((r) => !('decomposeBlockCount' in r)));
});

test('a chain of splits stops: a piece two levels deep is refused a give-up split when MAX_AUTO_DECOMPOSE is 2', async () => {
  const { runGiveUpSplit, MAX_AUTO_DECOMPOSE } = require('./local-agentic-write-draft.js');
  assert.equal(MAX_AUTO_DECOMPOSE, 2);
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'apply-adhoc-diff-chain-'));
  const proposals = [{ title: 'Edit a', rawText: 'Change src/a.js.' }, { title: 'Edit b', rawText: 'Change src/b.js.' }];
  // first split of a task with no depth -> pieces at 1; second split of such a piece -> pieces at 2
  queueSubTasks(proposals, root, 'chain-root', {});
  const level1 = readQueuedAdhocTasks(root)[0];
  const lvl2Dir = fs.mkdtempSync(path.join(os.tmpdir(), 'apply-adhoc-diff-chain-'));
  queueSubTasks(proposals, lvl2Dir, level1.id, level1);
  const level2 = readQueuedAdhocTasks(lvl2Dir)[0];
  assert.equal(level2.autoDecomposeCount, 2);
  // the third split: a level-2 piece that ran out of turns is refused before any decompose pass runs
  const refused = await runGiveUpSplit({ ...level2, turnBudgetExhausted: true }, { blocked: true, blockedReason: 'ran out of turns' });
  assert.equal(refused, null);
});

// --- 2026-12-03 (HUB1176 2/3): rebase logic for stale diffs ------------------------------
// These tests verify that the rebase logic in apply-adhoc-diff.js correctly handles
// stale diffs where the target repo has changed since the diff was generated.

test('applyAdhocDiff applies a diff against a test file cleanly to a fresh scratch worktree at the same base revision', () => {
  // Reproduces the HUB0122-02 scenario: a diff generated against a test file applies
  // cleanly when the target repo is at the same base revision (no stale context).
  const repoDir = makeRepo();
  // Create the tests directory
  fs.mkdirSync(path.join(repoDir, 'tests'), { recursive: true });
  // Add a Python test file to the repo
  fs.writeFileSync(path.join(repoDir, 'tests', 'test_grill_model.py'), 
    '# Test grill model\nimport unittest\n\nclass TestGrillModel(unittest.TestCase):\n    def test_grill(self):\n        self.assertEqual(1, 1)\n');
  git(['add', 'tests/test_grill_model.py'], repoDir);
  git(['commit', '-m', 'add test_grill_model.py'], repoDir);
  
  // Generate a diff against this test file
  const rawDiff = makeRealDiff(repoDir, (dir) => {
    fs.writeFileSync(path.join(dir, 'tests', 'test_grill_model.py'),
      '# Test grill model\nimport unittest\n\nclass TestGrillModel(unittest.TestCase):\n    def test_grill(self):\n        self.assertEqual(1, 1)\n    \n    def test_grill_heater(self):\n        self.assertTrue(True)\n');
  });
  
  const task = { id: 'apply-test-stale-1', rawDiff, implementResponse: 'summary', adhocResolution: 'implemented' };
  const result = applyAdhocDiff({ task, repoRoot: repoDir });
  
  assert.deepEqual(result.files, ['tests/test_grill_model.py']);
  assert.equal(fs.readFileSync(path.join(repoDir, 'tests', 'test_grill_model.py'), 'utf8'),
    '# Test grill model\nimport unittest\n\nclass TestGrillModel(unittest.TestCase):\n    def test_grill(self):\n        self.assertEqual(1, 1)\n    \n    def test_grill_heater(self):\n        self.assertTrue(True)\n');
});

test('applyAdhocDiff rebases successfully when the target has since changed (stale diff)', () => {
  // Reproduces the HUB0122-02 scenario: a diff generated against a test file is applied
  // to a target repo that has changed since the diff was generated. The --3way fallback
  // should handle this successfully.
  const repoDir = makeRepo();
  // Create the tests directory
  fs.mkdirSync(path.join(repoDir, 'tests'), { recursive: true });
  // Add a Python test file to the repo
  fs.writeFileSync(path.join(repoDir, 'tests', 'test_grill_model.py'), 
    '# Test grill model\nimport unittest\n\nclass TestGrillModel(unittest.TestCase):\n    def test_grill(self):\n        self.assertEqual(1, 1)\n');
  git(['add', 'tests/test_grill_model.py'], repoDir);
  git(['commit', '-m', 'add test_grill_model.py'], repoDir);
  
  // Generate a diff against this test file
  const rawDiff = makeRealDiff(repoDir, (dir) => {
    fs.writeFileSync(path.join(dir, 'tests', 'test_grill_model.py'),
      '# Test grill model\nimport unittest\n\nclass TestGrillModel(unittest.TestCase):\n    def test_grill(self):\n        self.assertEqual(1, 1)\n    \n    def test_grill_heater(self):\n        self.assertTrue(True)\n');
  });
  
  // Simulate a sibling task changing the test file (adding unrelated content)
  fs.writeFileSync(path.join(repoDir, 'tests', 'test_grill_model.py'),
    '# Test grill model - updated\nimport unittest\n\nclass TestGrillModel(unittest.TestCase):\n    def test_grill(self):\n        self.assertEqual(1, 1)\n    \n    def test_grill_heater(self):\n        self.assertTrue(True)\n');
  git(['add', 'tests/test_grill_model.py'], repoDir);
  git(['commit', '-m', 'sibling change to test_grill_model.py'], repoDir);
  
  const task = { id: 'apply-test-stale-2', rawDiff, implementResponse: 'summary', adhocResolution: 'implemented' };
  const result = applyAdhocDiff({ task, repoRoot: repoDir });
  
  assert.deepEqual(result.files, ['tests/test_grill_model.py']);
  // The diff should have been rebased and applied successfully
  assert.ok(fs.readFileSync(path.join(repoDir, 'tests', 'test_grill_model.py'), 'utf8').includes('test_grill_heater'));
});

test('applyAdhocDiff reports file path, base revision, and failed hunk when a patch fails', () => {
  // Verifies that when a patch fails to apply, the error message includes the file path,
  // base revision, and (when available) failed hunk number (from parseGitApplyError).
  const repoDir = makeRepo();
  fs.writeFileSync(path.join(repoDir, 'multi.txt'), 'a\nb\nc\nd\ne\nf\ng\nh\n');
  git(['add', 'multi.txt'], repoDir);
  git(['commit', '-m', 'add multi.txt'], repoDir);
  
  // Generate a diff that changes line 3
  const rawDiff = makeRealDiff(repoDir, (dir) => {
    fs.writeFileSync(path.join(dir, 'multi.txt'), 'a\nb\nCHANGED\nd\ne\nf\ng\nh\n');
  });
  
  // Make the target repo have a CONFLICTING change to the same line
  fs.writeFileSync(path.join(repoDir, 'multi.txt'), 'a\nb\nOTHER_CHANGE\nd\ne\nf\ng\nh\n');
  git(['add', 'multi.txt'], repoDir);
  git(['commit', '-m', 'conflicting change'], repoDir);
  
  const task = { id: 'apply-test-fail-1', rawDiff, implementResponse: 'summary', adhocResolution: 'implemented' };
  
  assert.throws(() => applyAdhocDiff({ task, repoRoot: repoDir }), /git apply failed/);
  
  // The error should mention the file and base revision (always), and hunk when available
  try {
    applyAdhocDiff({ task, repoRoot: repoDir });
    assert.fail('Expected applyAdhocDiff to throw');
  } catch (e) {
    const errMsg = e.message;
    assert.ok(errMsg.includes('file:'), `Error should include file path: ${errMsg}`);
    assert.ok(errMsg.includes('base:'), `Error should include base revision: ${errMsg}`);
    // Hunk number is included when git reports it explicitly (e.g., "Hunk #N FAILED");
    // otherwise it may be absent, which is acceptable.
    if (errMsg.includes('hunk:')) {
      assert.match(errMsg, /hunk: #\d+/);
    }
  }
});

test('applyAdhocDiff reproduces HUB0122-02 scenario with test file', () => {
  // This test reproduces the exact scenario from HUB0122-02: a diff against a test file
  // (tests/test_grill_model.py) that fails to apply cleanly due to stale context, then
  // succeeds via the --3way fallback.
  const repoDir = makeRepo();
  
  // Create the tests directory
  fs.mkdirSync(path.join(repoDir, 'tests'), { recursive: true });
  
  // Initial state: a test file with a grill model
  fs.writeFileSync(path.join(repoDir, 'tests', 'test_grill_model.py'), 
    '# Test grill model\nimport unittest\n\nclass TestGrillModel:\n    def grill(self):\n        return "grilled"\n');
  git(['add', 'tests/test_grill_model.py'], repoDir);
  git(['commit', '-m', 'add test_grill_model.py'], repoDir);
  
  // Generate a diff that adds a test method
  const rawDiff = makeRealDiff(repoDir, (dir) => {
    fs.writeFileSync(path.join(dir, 'tests', 'test_grill_model.py'),
      '# Test grill model\nimport unittest\n\nclass TestGrillModel:\n    def grill(self):\n        return "grilled"\n    \n    def test_grill(self):\n        self.assertEqual(TestGrillModel().grill(), "grilled")\n');
  });
  
  // Simulate a sibling task adding a comment to the file (stale context)
  fs.writeFileSync(path.join(repoDir, 'tests', 'test_grill_model.py'),
    '# Test grill model - by grill master\nimport unittest\n\nclass TestGrillModel:\n    def grill(self):\n        return "grilled"\n');
  git(['add', 'tests/test_grill_model.py'], repoDir);
  git(['commit', '-m', 'sibling: add comment'], repoDir);
  
  // Apply the diff -- should succeed via --3way fallback
  const task = { id: 'apply-test-hub0122-02', rawDiff, implementResponse: 'summary', adhocResolution: 'implemented' };
  const result = applyAdhocDiff({ task, repoRoot: repoDir });
  
  assert.deepEqual(result.files, ['tests/test_grill_model.py']);
  const finalContent = fs.readFileSync(path.join(repoDir, 'tests', 'test_grill_model.py'), 'utf8');
  // Should have both the sibling's comment AND the new test method
  assert.ok(finalContent.includes('by grill master'), 'sibling comment should survive');
  assert.ok(finalContent.includes('test_grill'), 'new test method should be applied');
});

// Parallel pieces: independent pieces get their own branch (no wait), `after` is read as given, a proposal with no dependency information still chains.
function queueAndRead(subTasks, parentId) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'apply-adhoc-diff-pipeline-'));
  const queued = queueSubTasks(subTasks, dir, parentId, {});
  const byTitle = (title) => readQueuedAdhocTasks(dir).find((t) => plain(t.title) === title);
  const idOf = (title) => queued.find((q) => plain(q.title) === title).id;
  return { byTitle, idOf };
}
const sixPieces = () => [
  { title: 'Foundation one', rawText: 'a' },
  { title: 'Foundation two', rawText: 'b' },
  { title: 'Use three', rawText: 'c', after: [0, 1] },
  { title: 'Use four', rawText: 'd', after: [0, 1] },
  { title: 'Use five', rawText: 'e', after: 1 },
  { title: 'Use six', rawText: 'f', after: [0] },
];

test('queueSubTasks: pieces with no `after` start on their own, and a piece waits only for the pieces it names', () => {
  const { byTitle, idOf } = queueAndRead(sixPieces(), 'parent-par-1');
  assert.equal(byTitle('Foundation one').dependsOn, undefined);
  assert.equal(byTitle('Foundation two').dependsOn, undefined, 'a foundation does not wait on the piece before it');
  assert.deepEqual(byTitle('Use three').dependsOn, [idOf('Foundation one'), idOf('Foundation two')]);
  assert.deepEqual(byTitle('Use four').dependsOn, [idOf('Foundation one'), idOf('Foundation two')]);
  assert.deepEqual(byTitle('Use five').dependsOn, [idOf('Foundation two')]);
  assert.deepEqual(byTitle('Use six').dependsOn, [idOf('Foundation one')]);
  for (const t of ['Foundation one', 'Use three', 'Use six']) assert.equal(byTitle(t).stacked, undefined, 'every piece has its own branch');
});

test('queueSubTasks: a proposal that gives no dependency information at all still chains as before', () => {
  const { byTitle, idOf } = queueAndRead([{ title: 'One', rawText: 'a' }, { title: 'Two', rawText: 'b' }, { title: 'Three', rawText: 'c' }], 'parent-par-2');
  assert.equal(byTitle('One').dependsOn, undefined);
  assert.deepEqual(byTitle('Two').dependsOn, [idOf('One')]);
  assert.deepEqual(byTitle('Three').dependsOn, [idOf('Two')]);
});

test('queueSubTasks: two pieces naming the same file are linked, never parallel', () => {
  const { byTitle, idOf } = queueAndRead([
    { title: 'Base', rawText: 'a\nFiles: src/shared.js', files: ['src/shared.js'] },
    { title: 'Side', rawText: 'b', after: 0, files: ['src/other.js'] },
    { title: 'Same file', rawText: 'c', files: ['src/shared.js'] },
  ], 'parent-par-3');
  assert.equal(byTitle('Base').dependsOn, undefined, 'only the later piece waits, never the earlier one');
  assert.equal(byTitle('Side').dependsOn.length, 1);
  assert.deepEqual(byTitle('Same file').dependsOn, [idOf('Base')]);
});

test('queueSubTasks: a link to a piece that was refused or folded away is dropped, not left dangling', () => {
  const { byTitle } = queueAndRead([
    { title: 'Add the thing', rawText: 'a' },
    { title: 'Add another thing', rawText: 'b', after: 5 },
    { title: 'Add third thing', rawText: 'c', after: 0 },
  ], 'parent-par-4');
  assert.equal(byTitle('Add another thing').dependsOn, undefined);
});

test('queueSubTasks: an `after` that points at itself or a later piece is ignored, so a link can never make a cycle', () => {
  const { byTitle, idOf } = queueAndRead([
    { title: 'Add first', rawText: 'a', after: 1 },
    { title: 'Add second', rawText: 'b', after: 1 },
    { title: 'Add third', rawText: 'c', after: 0 },
  ], 'parent-par-5');
  assert.equal(byTitle('Add first').dependsOn, undefined);
  assert.equal(byTitle('Add second').dependsOn, undefined);
  assert.deepEqual(byTitle('Add third').dependsOn, [idOf('Add first')]);
});

// 2026-12-19 (adhoc-split-prerequisite-name): tests for the prerequisite line feature.
// The dependent piece's text should name the prerequisite's file and export, so the lane
// can locate the merged code without guessing from a description.
test('discoverExportName finds the first named export in source', () => {
  const { discoverExportName } = require('./apply-adhoc-diff.js');
  assert.equal(discoverExportName('export function foo() {}'), 'foo');
  assert.equal(discoverExportName('export const bar = 1;'), 'bar');
  assert.equal(discoverExportName('export class Baz {}'), 'Baz');
  assert.equal(discoverExportName('export async function qux() {}'), 'qux');
  assert.equal(discoverExportName('module.exports = { quux, corge }'), 'quux');
  assert.equal(discoverExportName('no exports here'), null);
  assert.equal(discoverExportName(''), null);
  assert.equal(discoverExportName(null), null);
});

test('prerequisiteLine builds the correct line for each case', () => {
  const { prerequisiteLine } = require('./apply-adhoc-diff.js');
  assert.equal(
    prerequisiteLine({ file: 'src/foo.js', exportName: 'foo' }),
    'Prerequisite: src/foo.js exports foo'
  );
  assert.equal(
    prerequisiteLine({ file: 'src/bar.js', exportName: null }),
    'Prerequisite: src/bar.js; export not found in the file, read it to find the function'
  );
  assert.equal(
    prerequisiteLine({ file: null }),
    'Prerequisite: no declared file on the earlier piece; find it from the task text'
  );
});

test('queueSubTasks: a dependent piece with a declared file that exports gets the prerequisite line with file and export', () => {
  const pipelineDir = fs.mkdtempSync(path.join(os.tmpdir(), 'apply-adhoc-diff-pipeline-'));
  const adhocDir = path.join(pipelineDir, 'queue', 'adhoc');
  fs.mkdirSync(adhocDir, { recursive: true });
  
  // Create a fixture file that exports a function
  const fixtureFile = path.join(adhocDir, '..', 'src', 'writerStage.js');
  fs.mkdirSync(path.dirname(fixtureFile), { recursive: true });
  fs.writeFileSync(fixtureFile, 'export function writerStage() { return "stage"; }\n');
  
  const subTasks = [
    { title: 'Define the stage mapper', rawText: 'Create src/writerStage.js with writerStage export.', files: ['src/writerStage.js'] },
    { title: 'Use the stage mapper', rawText: 'Import and use writerStage.', after: 0, files: ['src/other.js'] },
  ];
  
  queueSubTasks(subTasks, pipelineDir, 'parent-prereq-1', {});
  
  const tasks = readQueuedAdhocTasks(pipelineDir);
  const user = tasks.find((t) => plain(t.title) === 'Use the stage mapper');
  
  assert.ok(user, 'the dependent piece should be queued');
  assert.match(
    user.promptContext.rawText,
    /Prerequisite: src\/writerStage\.js exports writerStage/,
    'the dependent piece text should contain the prerequisite line with file and export'
  );
  
  // Clean up
  fs.unlinkSync(fixtureFile);
  fs.rmdirSync(path.dirname(fixtureFile));
});

test('queueSubTasks: a dependent piece with a declared file that has no export gets the not-found line', () => {
  const pipelineDir = fs.mkdtempSync(path.join(os.tmpdir(), 'apply-adhoc-diff-pipeline-'));
  const adhocDir = path.join(pipelineDir, 'queue', 'adhoc');
  fs.mkdirSync(adhocDir, { recursive: true });
  
  // Create a fixture file with NO exports at all
  const fixtureFile = path.join(adhocDir, '..', 'src', 'noExport.js');
  fs.mkdirSync(path.dirname(fixtureFile), { recursive: true });
  fs.writeFileSync(fixtureFile, 'function helper() { return "helper"; }\nvar x = 1;\n');
  
  const subTasks = [
    { title: 'Define a helper', rawText: 'Create src/noExport.js.', files: ['src/noExport.js'] },
    { title: 'Use the helper', rawText: 'Import and use the helper.', after: 0, files: ['src/other.js'] },
  ];
  
  queueSubTasks(subTasks, pipelineDir, 'parent-prereq-2', {});
  
  const tasks = readQueuedAdhocTasks(pipelineDir);
  const user = tasks.find((t) => plain(t.title) === 'Use the helper');
  
  assert.ok(user, 'the dependent piece should be queued');
  assert.match(
    user.promptContext.rawText,
    /Prerequisite: src\/noExport\.js; export not found in the file, read it to find the function/,
    'the dependent piece text should contain the not-found line'
  );
  
  // Clean up
  fs.unlinkSync(fixtureFile);
  fs.rmdirSync(path.dirname(fixtureFile));
});

test('queueSubTasks: a dependent piece with no declared file gets the no-file line', () => {
  const pipelineDir = fs.mkdtempSync(path.join(os.tmpdir(), 'apply-adhoc-diff-pipeline-'));
  
  const subTasks = [
    { title: 'Define something', rawText: 'Define it.', files: [] },
    { title: 'Use it', rawText: 'Use it.', after: 0, files: ['src/other.js'] },
  ];
  
  queueSubTasks(subTasks, pipelineDir, 'parent-prereq-3', {});
  
  const tasks = readQueuedAdhocTasks(pipelineDir);
  const user = tasks.find((t) => plain(t.title) === 'Use it');
  
  assert.ok(user, 'the dependent piece should be queued');
  assert.match(
    user.promptContext.rawText,
    /Prerequisite: no declared file on the earlier piece; find it from the task text/,
    'the dependent piece text should contain the no-file line'
  );
});

// --- a piece that says it requires a file an earlier sibling creates waits for that sibling ---
// Each case gives some other `after`, so the link under test is not one the chain or `after` already gives.

// title -> the titles it waits for. Every id waited on must be a piece that was filed.
function filedWaits(subTasks) {
  const pipelineDir = fs.mkdtempSync(path.join(os.tmpdir(), 'apply-adhoc-diff-pipeline-'));
  queueSubTasks(subTasks, pipelineDir, 'parent-dep-wording', {});
  const tasks = readQueuedAdhocTasks(pipelineDir);
  const titleOf = new Map(tasks.map((t) => [t.id, plain(t.title)]));
  return Object.fromEntries(tasks.map((t) => [plain(t.title), (t.dependsOn || []).map((id) => titleOf.get(id) || `NEVER FILED ${id}`).sort()]));
}
const piece = (title, rawText, extra = {}) => ({ title, rawText, ...extra });

test('queueSubTasks: "requires <file>" adds the earlier sibling that creates it', () => {
  const waits = filedWaits([
    piece('Reviewer', 'Create src/thing-review.js.'),
    piece('Helper', 'Create src/helper.js.'),
    piece('Wire', 'Edit register.js. Requires src/thing-review.js.', { after: 1 }),
  ]);
  assert.deepEqual(waits.Wire, ['Helper', 'Reviewer']);
});

test('queueSubTasks: a period inside a file name does not end the sentence', () => {
  const waits = filedWaits([
    piece('Scanner', 'Create src/scan.js.'),
    piece('Reviewer', 'Create src/review.js.'),
    piece('Wire', 'Edit register.js. Requires src/scan.js and src/review.js.', { after: 0 }),
  ]);
  assert.deepEqual(waits.Wire, ['Reviewer', 'Scanner']);
});

test('queueSubTasks: every file listed after one creating verb is a file that piece creates', () => {
  const waits = filedWaits([
    piece('Both', 'Create src/a.js, src/b.js, and `src/c.js`.'),
    piece('Other', 'Edit src/other.js.'),
    piece('Wire', 'Edit register.js. Needs src/c.js.', { after: 1 }),
  ]);
  assert.deepEqual(waits.Wire, ['Both', 'Other']);
});

test('queueSubTasks: a link to a piece that is folded away goes to the piece it was folded into', () => {
  const waits = filedWaits([
    piece('Build the scanner', 'Create src/scan.js with the scanner.'),
    piece('Add scanner unit tests', 'Add src/scan.test.js with unit tests for the scanner.'),
    piece('Other', 'Edit src/other.js.'),
    piece('Wire', 'Edit register.js. Requires src/scan.test.js to pass first.', { after: 2 }),
  ]);
  assert.deepEqual(waits.Wire, ['Build the scanner', 'Other']);
});

test('queueSubTasks: a tests piece that says it imports a sibling file is filed, and the split with it', () => {
  const waits = filedWaits([
    piece('Create src/scan.js', 'Create src/scan.js exporting scan().'),
    piece('Add tests for the scanner', 'Create src/scan.test.js. It imports src/scan.js and asserts scan() returns findings.'),
    piece('Create src/review.js', 'Create src/review.js.'),
    piece('Wire', 'Edit register.js. Requires src/review.js.', { after: 0 }),
  ]);
  assert.deepEqual(waits.Wire, ['Create src/review.js', 'Create src/scan.js']);
});

test('queueSubTasks: no link from another sentence, from a file only mirrored, from a longer file name or from a later creator', () => {
  const waits = filedWaits([
    piece('Early', 'Edit register.js. Requires src/late.js.'),
    piece('Scanner', 'Create src/scan.js mirroring src/old.js.'),
    piece('Wire', 'Requires nothing new. See src/scan.js for the pattern. It needs src/dependency-scan.js and src/old.js.', { after: 0 }),
    piece('Late', 'Create src/late.js.'),
  ]);
  assert.deepEqual(waits.Early, []);
  assert.deepEqual(waits.Wire, ['Early']);
});
