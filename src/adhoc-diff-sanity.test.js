'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const {
  adhocDiffSubstanceProblem, adhocNoChangesClaimProblem, parseChangedFiles, extractForbiddenPaths,
  extractDeclaredTargets, planImportBindingProblem,
} = require('./adhoc-diff-sanity.js');

// Stubs arch-import-fetch.js's fetchForQueries for the duration of fn(), via require-cache
// substitution (adhocNoChangesClaimProblem requires it lazily, inside the function, so this
// is the only way to control its grep result without a real repo/grep call).
function withStubbedFetchForQueries(hits, fn) {
  const key = require.resolve('./arch-import-fetch.js');
  const real = require.cache[key];
  require.cache[key] = { id: key, filename: key, loaded: true, exports: { fetchForQueries: () => ({ hits }) } };
  try {
    return fn();
  } finally {
    if (real) require.cache[key] = real; else delete require.cache[key];
  }
}

const editDiff = (p) => `diff --git a/${p} b/${p}\nindex 1a2b3c..4d5e6f 100644\n--- a/${p}\n+++ b/${p}\n@@ -1 +1,2 @@\n x\n+y\n`;
const createDiff = (p) => `diff --git a/${p} b/${p}\nnew file mode 100644\nindex 0000000..abc1234\n--- /dev/null\n+++ b/${p}\n@@ -0,0 +1 @@\n+content\n`;
const deleteDiff = (p) => `diff --git a/${p} b/${p}\ndeleted file mode 100644\nindex abc1234..0000000\n--- a/${p}\n+++ /dev/null\n@@ -1 +0,0 @@\n-gone\n`;
const adhoc = (rawText, planResponse) => ({ source: 'manual', promptContext: { rawText }, planResponse });

// 2026-12-24: a research task with no Files: line whose acceptance criteria name one document. The criteria declare that document as its target, so a diff that creates
// exactly it is the deliverable; a criterion naming a code file as changed keeps the task refused with a docs-only diff.
test('criteria-declared doc: a docs-only diff creating the document named in the criteria (no Files: line) PASSES', () => {
  const t = adhoc(
    'Write the research note comparing mixture-of-experts benchmarking approaches.',
    '# PLAN\nWrite the note.\n## CRITERIA:\n'
      + '- docs/research/mixture-of-experts-benchmarking.md exists and compares the routing strategies.\n'
      + '- The note cites its sources.',
  );
  assert.equal(adhocDiffSubstanceProblem(t, createDiff('docs/research/mixture-of-experts-benchmarking.md')), null);
});

test('criteria-declared doc: the same docs-only diff is REFUSED when a criterion names src/x.js as changed', () => {
  const t = adhoc(
    'Write the research note comparing mixture-of-experts benchmarking approaches.',
    '# PLAN\nWrite the note and change the code.\n## CRITERIA:\n'
      + '- docs/research/mixture-of-experts-benchmarking.md exists and compares the routing strategies.\n'
      + '- src/x.js is changed to record the routing counter.',
  );
  const p = adhocDiffSubstanceProblem(t, createDiff('docs/research/mixture-of-experts-benchmarking.md'));
  assert.equal(p.code, 'docs-only');
});

test('stray-root-patch: a root .patch file the task never named is refused with its path in the feedback', () => {
  const t = adhoc('Add a retry counter to src/reject-retry-check.js.', '# PLAN\nEdit `src/reject-retry-check.js` only.');
  const p = adhocDiffSubstanceProblem(t, editDiff('src/reject-retry-check.js') + createDiff('stray-example.patch'));
  assert.equal(p.code, 'stray-root-patch');
  assert.match(p.retryFeedback, /stray-example\.patch/);
});

test('stray-root-patch: a root .diff file the task never named is refused', () => {
  const t = adhoc('Add a retry counter to src/reject-retry-check.js.', '# PLAN\nEdit `src/reject-retry-check.js` only.');
  const p = adhocDiffSubstanceProblem(t, editDiff('src/reject-retry-check.js') + createDiff('stray-example.diff'));
  assert.equal(p.code, 'stray-root-patch');
});

test('stray-root-patch: a root patch file the task names as a target is accepted', () => {
  const t = adhoc('Save the change as stray-example.patch at the repo root.', '# PLAN\nCreate `stray-example.patch`.');
  assert.equal(adhocDiffSubstanceProblem(t, createDiff('stray-example.patch')), null);
});

test('stray-root-patch: a .patch file in a subdirectory is not refused by this check', () => {
  const t = adhoc('Add a retry counter to src/reject-retry-check.js.', '# PLAN\nEdit `src/reject-retry-check.js` only.');
  assert.equal(adhocDiffSubstanceProblem(t, editDiff('src/reject-retry-check.js') + createDiff('fixtures/stray-example.patch')), null);
});

test('parseChangedFiles classifies create / edit / delete', () => {
  const d = createDiff('a.js') + editDiff('b/c.py') + deleteDiff('d.txt');
  assert.deepEqual(parseChangedFiles(d), [
    { path: 'a.js', kind: 'create' },
    { path: 'b/c.py', kind: 'edit' },
    { path: 'd.txt', kind: 'delete' },
  ]);
});

test('docs-only: an ADR for a task that clearly wants code is not an implementation', () => {
  const t = adhoc('Combine job types into expandable rows in python/dashboard/templates/index.html -- renderJobListTab().');
  const p = adhocDiffSubstanceProblem(t, createDiff('docs/adr/0021-job-list.md'));
  assert.equal(p.code, 'docs-only');
  assert.match(p.retryFeedback, /only created\/edited documentation/);
});

test('docs-only: a pure "write an ADR" task with a docs-only diff PASSES', () => {
  const t = adhoc('Decide and document the mobile access architecture. Write a short ADR in docs/adr/ recording the decision.');
  assert.equal(adhocDiffSubstanceProblem(t, createDiff('docs/adr/0022-mobile.md')), null);
});

test('docs-only: a diff that also touches real code is fine (ADR alongside implementation)', () => {
  const t = adhoc('Add a new task source in src/task-sources.js. Write an ADR in docs/adr/ alongside the implementation.');
  assert.equal(adhocDiffSubstanceProblem(t, editDiff('src/task-sources.js') + createDiff('docs/adr/0019-x.md')), null);
});

// 2026-09-08, Grimmethy: "fix the gate" -- real incident: a docs-only checklist-tick task
// (adhoc-brain-dump-bd-...-close-the-open-verification-item-in-the-) was wrongly blocked
// because its own PLAN cited src/auto-confirm-review.js as EVIDENCE justifying the tick,
// not as an edit target -- CODE_SIGNAL_RE's blind scan couldn't tell the difference. The
// task's own "Files:" line named only doc paths the whole time.
test('docs-only: a Files: line naming only doc paths is NOT blocked even when the plan cites a real src/ file as evidence', () => {
  const t = adhoc(
    'Close the open verification item in the pipeline doc: tick `docs/arch-import-pipeline.md:197`.\n'
    + 'Files: docs/arch-import-pipeline.md, docs/adr/0020-arch-import-pipeline.md.\n'
    + 'Why: the doc already flags this as an unverified assumption.',
    'The evidence in the repo already supports the check: src/auto-confirm-review.js '
    + 'defaults AGENT_MANAGER_GREP_DIRS to \'src,python,scripts,docs\', which covers this.',
  );
  const p = adhocDiffSubstanceProblem(t, editDiff('docs/arch-import-pipeline.md'));
  assert.equal(p, null, 'the Files: line, which names only doc paths, must override the free-text CODE_SIGNAL_RE hit from the cited evidence file');
});

test('docs-only: a Files: line naming a real code path DOES block a docs-only diff', () => {
  const t = adhoc(
    'Add a health check. Files: python/dashboard/app.py, docs/adr/0030-health-check.md.',
  );
  const p = adhocDiffSubstanceProblem(t, createDiff('docs/adr/0030-health-check.md'));
  assert.equal(p.code, 'docs-only', 'the Files: line names a real code path the diff never touched -- this must still block');
});

test('docs-only: with no Files: line at all, the old CODE_SIGNAL_RE fallback still applies unchanged', () => {
  const t = adhoc('Combine job types into expandable rows in python/dashboard/templates/index.html -- renderJobListTab().');
  const p = adhocDiffSubstanceProblem(t, createDiff('docs/adr/0021-job-list.md'));
  assert.equal(p.code, 'docs-only');
});

// 2026-09-16, pipeline hardening: the CODE_SIGNAL_RE.test(combined) fallback (no Files:
// line present) can't distinguish a code file mentioned as an EDIT TARGET from one merely
// cited as context/reference -- confirmed live, a genuinely doc-only task got hard-blocked
// 3/3 attempts insisting it "asks for a real code change" because its own citation
// sentence ("doc accuracy is enforced by scripts/check-doc-link.sh and
// src/doc-accuracy-check.js") contains code-shaped tokens.
test('docs-only: a code file cited as "enforced by" context (no Files: line) does NOT trip the fallback', () => {
  const t = adhoc(
    "Append CLAUDE.md's unique Agent skills section to AGENTS.md, and prepend an "
    + 'HTML-comment block stating this file is the primary grounding doc, that CLAUDE.md '
    + 'is a symlink to it and must not be edited directly, and that doc accuracy is '
    + 'enforced by scripts/check-doc-link.sh and src/doc-accuracy-check.js.',
  );
  const p = adhocDiffSubstanceProblem(t, editDiff('AGENTS.md'));
  assert.equal(p, null, 'scripts/check-doc-link.sh and src/doc-accuracy-check.js are cited as enforcement context, not edit targets');
});

test('docs-only: a code file cited as "the code anchor is real" grounding evidence (no Files: line) does NOT trip the fallback', () => {
  const t = adhoc(
    'Write the research note mapping Sidekiq super_fetch onto agent-manager with the '
    + 'poison-pill guard clause. The code anchor is real: src/reclaim-orphaned-drafts.js '
    + 'defines reclaimOrphanedDrafts, which reclaims unconditionally.',
  );
  const p = adhocDiffSubstanceProblem(t, createDiff('docs/research/super-fetch-poison-pill-precedent.md'));
  assert.equal(p, null, 'src/reclaim-orphaned-drafts.js is cited as grounding evidence for the research note, not an edit target');
});

test('docs-only: with no citation phrasing, a bare code-file mention (no Files: line) still trips the fallback as before', () => {
  const t = adhoc('Write a note about scripts/check-doc-link.sh and src/doc-accuracy-check.js.');
  const p = adhocDiffSubstanceProblem(t, createDiff('docs/note.md'));
  assert.equal(p.code, 'docs-only', 'no citation-context phrase present -- the old blind-scan behavior still applies');
});

test('docs-only: a "Files: none" declaration is treated as no code paths declared -- not blocked', () => {
  const t = adhoc('Write a short design note.\nFiles: none.', 'Considered src/foo.js but decided against touching it.');
  const p = adhocDiffSubstanceProblem(t, createDiff('docs/adr/0031-note.md'));
  assert.equal(p, null);
});

test('extractDeclaredFiles: strips a "(lines ~N-N)" annotation and trailing punctuation, keeps commas working', () => {
  const t = adhoc('Fix it. Files: src/review-task.js (lines ~464-467), src/blocked-drain.js.');
  // Confirmed indirectly: a Files: line naming real src/ paths still blocks a docs-only diff.
  const p = adhocDiffSubstanceProblem(t, createDiff('docs/note.md'));
  assert.equal(p.code, 'docs-only');
});

test('unrequested-delete: deleting a file the task never mentioned removing is flagged', () => {
  const t = adhoc('Add a health-check endpoint to python/dashboard/app.py.');
  const p = adhocDiffSubstanceProblem(t, deleteDiff('src/apply-adhoc-diff.js'));
  assert.equal(p.code, 'unrequested-delete');
  assert.match(p.reason, /deletes src\/apply-adhoc-diff\.js/);
});

test('unrequested-delete: a task that DOES ask to remove something is not flagged', () => {
  const t = adhoc('Remove the deprecated legacy shim src/old-thing.js and update its importers.');
  assert.equal(adhocDiffSubstanceProblem(t, deleteDiff('src/old-thing.js')), null);
});

test('forbidden-path: extractForbiddenPaths pulls src/ and a named file from real restriction phrasing', () => {
  const txt = 'this is a PRESENTATION-ONLY reorganization in python/dashboard/templates/index.html. '
    + 'Do NOT modify anything under src/, do NOT touch src/apply-adhoc-diff.js or any pipeline logic. '
    + 'This task never touches src/.';
  const f = extractForbiddenPaths(txt);
  assert.ok(f.includes('src/'));
  assert.ok(f.some((x) => x.startsWith('src/apply-adhoc-diff')));
});

test('forbidden-path: a "do NOT touch X" clause naming a specific src/ file does not forbid all of src/ (live regression)', () => {
  // Root-caused live 2026-09-15: adhoc-add-missing-code-diff-deterministic-gate-to-src-
  // review-task-js-1788851012066-0's own task text -- "Do NOT touch the two existing
  // 'skipped-advisory-prose' occurrences in src/local-draft.js:1292 and
  // src/local-draft.test.js:2143" -- was misread as forbidding the ENTIRE src/ directory
  // (the sentence's own "in src/local-draft.js" matched the same regex meant for "anything
  // under the src directory"), rejecting the task's own primary edit target
  // (src/review-task.js) 3 times running.
  const txt = 'In src/review-task.js, add a gate. Do NOT touch the two existing occurrences in '
    + 'src/local-draft.js:1292 and src/local-draft.test.js:2143.';
  const f = extractForbiddenPaths(txt);
  assert.ok(!f.includes('src/'), `expected src/ NOT to be forbidden, got ${JSON.stringify(f)}`);
  assert.ok(f.some((x) => x.startsWith('src/local-draft.js')));
  assert.ok(f.some((x) => x.startsWith('src/local-draft.test.js')));
});

test('forbidden-path: a diff touching an explicitly off-limits dir is flagged', () => {
  const t = adhoc('Reorganize the Job List tab in python/dashboard/templates/index.html. Do NOT modify anything under src/.');
  const p = adhocDiffSubstanceProblem(t, editDiff('src/adhoc-harness-draft.js'));
  assert.equal(p.code, 'forbidden-path');
  assert.match(p.retryFeedback, /EXPLICITLY forbids/);
});

test('forbidden-path: no false positive when the "do not" clause names no path', () => {
  const t = adhoc('Add a retry counter to src/reject-retry-check.js. Do not change the public API of rejectRetryCheck.');
  assert.equal(adhocDiffSubstanceProblem(t, editDiff('src/reject-retry-check.js')), null);
});

test('forbidden-path: a decompose/wire-up task is NOT locked out of the file named in its own title', () => {
  // The live regression: the plan's own acceptance criterion "No other lines in
  // `index.html` were modified" was scanned as a "do not modify index.html" restriction,
  // blocking the wiring task whose entire job is editing that file.
  const t = {
    source: 'manual',
    title: 'Decompose python/dashboard/templates/index.html — wire up the 4 new file(s)',
    lastGoodPlan: [
      '# PLAN: Wire up 4 new JS files into `python/dashboard/templates/index.html`',
      '2. EDIT — insert the four `<script>` tags using `edit_file` on `python/dashboard/templates/index.html`.',
      '## CRITERIA:',
      '- No other lines in `index.html` were modified (diff shows only the 4 added `<script>` lines).',
      '- Do not touch CSS, HTML structure, or any inline JS that is still in use.',
    ].join('\n'),
  };
  assert.equal(adhocDiffSubstanceProblem(t, editDiff('python/dashboard/templates/index.html')), null);
});

test('forbidden-path: a directory-wide restriction ("under src/") does not lock out the declared target file inside that directory', () => {
  // Live regression 2026-09-13 (adhoc-add-spec-comment-at-call-site-in-src-local-draft-js
  // -1789232601161-1): a retry plan's generic scope-discipline line ("do not touch other
  // files under src/") got extracted as a bare directory-wide forbidden path "src/" (see
  // extractForbiddenPaths' bare-"src" normalization). pathsRefEqual only reconciled an
  // extensionless FILE-shaped forbidden entry ("src/foo") against a target, never a
  // directory-shaped one ("src/"), so the gate blocked the task from editing
  // src/local-draft.js -- the exact file its own title named as the edit target -- and a
  // retry landed a redundant, off-target comment in a different file instead.
  const t = adhoc(
    'Add spec comment at call site in src/local-draft.js.\n'
      + 'Files: src/local-draft.js\n'
      + 'Do not touch other files under src/.',
    '# PLAN\nEdit `src/local-draft.js` only.',
  );
  assert.equal(adhocDiffSubstanceProblem(t, editDiff('src/local-draft.js')), null);
});

test('forbidden-path: a genuine "do not touch X" for a NON-target file is still enforced', () => {
  const t = adhoc(
    'Implement the guard in src/a.js.\nFiles: src/a.js\nDo NOT touch src/b.js — it is out of scope.',
    '# PLAN\nEdit `src/a.js` only.',
  );
  const p = adhocDiffSubstanceProblem(t, editDiff('src/b.js'));
  assert.equal(p.code, 'forbidden-path');
  assert.match(p.retryFeedback, /EXPLICITLY forbids/);
});

test('forbidden-path: a restriction clause in the TITLE is not mistaken for a target', () => {
  const t = { source: 'manual', title: 'Refactor src/a.js. Do not touch src/b.js.' };
  const p = adhocDiffSubstanceProblem(t, editDiff('src/b.js'));
  assert.equal(p.code, 'forbidden-path');
});

test('extractDeclaredTargets: pulls the title path, the Files: line, and edit_file plan mentions; skips restriction fragments', () => {
  const t = {
    title: 'Decompose python/dashboard/templates/index.html — wire it up',
    promptContext: { rawText: 'Do the thing.\nFiles: src/wiring.js' },
  };
  const targets = extractDeclaredTargets(t, 'use `edit_file` on `src/other.js` to register it');
  assert.ok(targets.includes('python/dashboard/templates/index.html'));
  assert.ok(targets.includes('src/wiring.js'));
  assert.ok(targets.includes('src/other.js'));

  const t2 = { title: 'Refactor src/a.js without regressing; do not touch src/b.js' };
  assert.ok(extractDeclaredTargets(t2).includes('src/a.js'));
  assert.ok(!extractDeclaredTargets(t2).includes('src/b.js'));
});

// 2026-09-16, pipeline hardening: a decompose child's TITLE sometimes names a different
// file than the one its own rawText body actually instructs editing -- concrete incident:
// a docstring re-point sub-task titled "Re-point module docstring to graph_build.py" whose
// rawText actually said "In python/test_build_graph.py, change the module docstring...".
// extractDeclaredTargets only ever scanned the Files: line, the title, and the plan body --
// never the rawText body prose -- so the real, explicitly-named edit target was invisible,
// and a forbidden-path restriction inherited from the parent decompose (meant for sibling
// sub-tasks) wrongly caught the one child whose entire job was to edit that exact file.
test('extractDeclaredTargets: an imperative "In `<path>`, <verb> ..." sentence in the rawText BODY is recognized even when the title names a different file', () => {
  const t = {
    title: 'Re-point module docstring to graph_build.py',
    promptContext: {
      rawText: "In python/test_build_graph.py, change the module docstring on line 2 from "
        + "'Regression tests for build_graph.py's symlink-resolution fix' to 'Regression "
        + "tests for graph_build.py's symlink-resolution fix'. This is a single-token "
        + "substitution on one line; leave the 'Run:' instruction on line 7 (which "
        + "references the test module's own name) and all other lines untouched.",
    },
  };
  const targets = extractDeclaredTargets(t);
  assert.ok(targets.includes('python/test_build_graph.py'),
    'the real edit target named only in rawText prose must be recognized');
});

test('extractDeclaredTargets: a path merely cited for context in the rawText body (no adjacent edit verb) is NOT treated as a target', () => {
  const t = {
    title: 'Add an invariant note',
    promptContext: {
      rawText: 'Prepend an HTML-comment block stating that doc accuracy is enforced by '
        + 'scripts/check-doc-link.sh and src/doc-accuracy-check.js.',
    },
  };
  const targets = extractDeclaredTargets(t);
  assert.ok(!targets.includes('scripts/check-doc-link.sh'), 'cited as an enforcement mechanism, not an edit target');
  assert.ok(!targets.includes('src/doc-accuracy-check.js'), 'cited as an enforcement mechanism, not an edit target');
});

test('extractDeclaredTargets: a leading "In `<path>`," clause inside a restriction sentence is NOT added as a target', () => {
  const t = {
    title: 'Fix the guard',
    promptContext: {
      rawText: 'In src/reject-retry-check.js, fix the retry guard. In src/review-task.js, do not change anything.',
    },
  };
  const targets = extractDeclaredTargets(t);
  assert.ok(targets.includes('src/reject-retry-check.js'), 'a genuine leading-clause edit target is recognized');
  assert.ok(!targets.includes('src/review-task.js'), 'the SAME leading-clause shape inside a restriction sentence is excluded, not a declared target');
});

// 2026-09-19, ghost-in-the-machine retroactive audit: a real 9-attempt stuck task
// (adhoc-brain-dump-bd-1788913849112-git-status-fails-in-the-worktree) whose rawText opens
// with "In src/group-b-worktree-diff.test.js (append at end, after the stacked-branch
// tests), add two tests:" -- the leading-clause regex demanded the comma immediately after
// the path, so a totally ordinary parenthetical aside broke the match, the real declared
// target went unrecognized, and a SEPARATE extraction ("no other changes to `<file>`" read
// as forbidding that exact file) never got reconciled against it.
test('extractDeclaredTargets: tolerates a parenthetical aside between the leading path and the comma', () => {
  const t = {
    title: 'git status fails in the worktree',
    promptContext: {
      rawText: 'In src/group-b-worktree-diff.test.js (append at end, after the stacked-branch '
        + 'tests), add two tests: (1) a linkage test, (2) a cleanup test.',
    },
  };
  const targets = extractDeclaredTargets(t);
  assert.ok(targets.includes('src/group-b-worktree-diff.test.js'),
    'the leading target must be recognized even with a parenthetical aside before the comma');
});

// Second half of the same incident class: the human task text never names a file at all
// (it describes a symptom -- "task.localRejectCount read inside the try without null-
// guard" -- and leaves the model's own grep-grounded plan to pin the real site), so the
// declared target only ever appears in the PLAN body's own "In `<path>`, <verb> ..."
// sentence. rule 4 (rawText-only) never saw it, and the SAME plan's self-scoping "No other
// file in `src/` is modified" sentence broadly forbade all of src/ -- including the file
// the plan had just named as its edit target two paragraphs earlier.
test('extractDeclaredTargets: the SAME leading "In `<path>`," clause is also recognized in the PLAN body, not just rawText', () => {
  const t = {
    title: '`task.localRejectCount` read inside the `try` without null-guard',
    promptContext: {
      rawText: 'The snippet shows a null-guard gap before an appendHistoryEvent call. A one-line guard would prevent a misleading error.',
    },
  };
  const planText = 'The grep evidence pins the exact site: `src/local-draft.js:1177`.\n\n'
    + 'In `src/local-draft.js`, immediately before the `try {` that wraps line 1177, add exactly:\n'
    + '```js\nif (!task) { return; }\n```\n\n'
    + '- No other file in `src/` is modified.';
  const targets = extractDeclaredTargets(t, planText);
  assert.ok(targets.includes('src/local-draft.js'),
    'a leading "In <path>," clause in the PLAN body must be recognized as a declared target, the same as one in rawText');
});

test('non-adhoc tasks and empty diffs are never gated', () => {
  assert.equal(adhocDiffSubstanceProblem({ source: 'observability_fix', promptContext: { rawText: 'x' } }, createDiff('docs/x.md')), null);
  assert.equal(adhocDiffSubstanceProblem(adhoc('implement the thing in src/x.js'), ''), null);
  assert.equal(adhocDiffSubstanceProblem(adhoc('implement the thing in src/x.js'), '   '), null);
});

// --- checks 4-5: false completion claims (2026-09-04) ----------------------

const editWithTestDefs = (p, n) => {
  const defs = Array.from({ length: n }, (_, i) => `+def test_case_${i}():\n+    assert True\n`).join('');
  return `diff --git a/${p} b/${p}\nindex 1a2b3c..4d5e6f 100644\n--- a/${p}\n+++ b/${p}\n@@ -1 +1,${n + 1} @@\n x\n${defs}`;
};

const createTestFileDiff = (p, n) => {
  const defs = Array.from({ length: n }, (_, i) => `+def test_case_${i}():\n+    assert True\n`).join('');
  return `diff --git a/${p} b/${p}\nnew file mode 100644\nindex 0000000..abc1234\n--- /dev/null\n+++ b/${p}\n@@ -0,0 +1,${n * 2} @@\n${defs}`;
};

test('false-test-count-claim: an "N tests added" claim above what the diff adds is flagged', () => {
  const t = adhoc('Add tests for the history collector in python/dashboard/test_hardware_stats.py.');
  const p = adhocDiffSubstanceProblem(t, editWithTestDefs('python/dashboard/test_hardware_stats.py', 1), 'Implemented. 3 tests added.');
  assert.equal(p.code, 'false-test-count-claim');
  assert.match(p.reason, /claims 3 tests but the diff only adds 1/);
});

test('false-test-count-claim: "All N tests pass" over a brand-new test file with fewer defs is flagged', () => {
  const t = adhoc('Add tests for the history collector in python/dashboard/test_hardware_stats.py.');
  const p = adhocDiffSubstanceProblem(t, createTestFileDiff('python/dashboard/test_hardware_stats.py', 1), 'Implemented. All 3 tests pass.');
  assert.equal(p.code, 'false-test-count-claim');
});

test('false-test-count-claim: a truthful "All N tests pass" after adding fewer than N tests to an EXISTING file is not flagged (AC-72)', () => {
  const t = adhoc('Add an edge-case test to python/dashboard/test_hardware_stats.py');
  assert.equal(adhocDiffSubstanceProblem(t, editWithTestDefs('python/dashboard/test_hardware_stats.py', 1), 'Added the test. All 5 tests pass.'), null);
  assert.equal(adhocDiffSubstanceProblem(t, editWithTestDefs('python/dashboard/test_hardware_stats.py', 1), 'Added the test. 5 tests pass.'), null);
});

test('false-test-count-claim: a matching count is not flagged', () => {
  const t = adhoc('Add tests for the history collector in python/dashboard/test_hardware_stats.py.');
  assert.equal(adhocDiffSubstanceProblem(t, editWithTestDefs('python/dashboard/test_hardware_stats.py', 3), 'Implemented. 3 tests added.'), null);
  assert.equal(adhocDiffSubstanceProblem(t, createTestFileDiff('python/dashboard/test_hardware_stats.py', 3), 'Implemented. All 3 tests pass.'), null);
});

test('false-test-count-claim: no test-count claim in the summary is never checked', () => {
  const t = adhoc('Add a health-check endpoint to python/dashboard/app.py.');
  assert.equal(adhocDiffSubstanceProblem(t, editDiff('python/dashboard/app.py'), 'Implemented the endpoint.'), null);
});

// --- HUB0270 4/4: status-claim whole-suite phrase guard + 'added' strictness tests ----

test('false-test-count-claim: status claim with a whole-suite phrase is NOT blocked (covers all 8 defined phrases)', () => {
  // The 8 whole-suite run phrases defined by Subtask 2. Each must suppress the block
  // when present in either the summary or the task rawText.
  const WHOLE_SUITE_PHRASES = ['test/*.test.js', 'npm test', 'full suite', 'whole suite', 'all tests', 'node --test', 'unittest discover', 'pytest'];

  // For phrases that work in a Python test-file context, use editWithTestDefs (edit);
  // for phrases that work in a JS test-file context, use createDiff (create).
  const cases = [
    // phrase in summary, edit diff (status claim on existing file)
    { phrase: 'npm test', summary: 'Added the test. All 42 tests pass (ran via npm test).', useEdit: true },
    { phrase: 'full suite', summary: 'Added the test. All 42 tests pass in the full suite.', useEdit: true },
    // phrase in rawText, edit diff
    { phrase: 'all tests', summary: 'Added the test. All 42 tests pass.', rawTextExtra: ' Run all tests after the edit to confirm.', useEdit: true },
    // phrase in summary, create diff (status claim on new file)
    { phrase: 'node --test', summary: 'Added the test. All 15 tests pass (node --test).', useEdit: false },
    { phrase: 'pytest', summary: 'Added the test. All 15 tests pass (pytest).', useEdit: false },
    { phrase: 'test/*.test.js', summary: 'Added the test. All 15 tests pass (ran test/*.test.js).', useEdit: false },
    { phrase: 'whole suite', summary: 'Added the test. All 15 tests pass across the whole suite.', useEdit: false },
    { phrase: 'unittest discover', summary: 'Added the test. All 15 tests pass (unittest discover).', useEdit: false },
  ];

  for (const c of cases) {
    const rawText = 'Add an edge-case test to python/dashboard/test_hardware_stats.py' + (c.rawTextExtra || '');
    const t = adhoc(rawText);
    const diff = c.useEdit
      ? editWithTestDefs('python/dashboard/test_hardware_stats.py', 1)
      : createDiff('src/foo.test.js');
    const p = adhocDiffSubstanceProblem(t, diff, c.summary);
    assert.equal(p, null, `phrase "${c.phrase}" should suppress the block`);
  }
});

test('false-test-count-claim: status claim WITHOUT a whole-suite phrase IS blocked when N > M', () => {
  // No whole-suite phrase present, so the status claim is treated as a diff-local count.
  // "All 42 tests pass" when only 1 test is added -> must block.
  // Note: status claims are only comparable against all-create diffs (the gate's rule),
  // so we use createTestFileDiff here.
  const t = adhoc('Add tests for the history collector in python/dashboard/test_hardware_stats.py.');
  const p = adhocDiffSubstanceProblem(
    t,
    createTestFileDiff('python/dashboard/test_hardware_stats.py', 1),
    'Implemented. All 42 tests pass.',
  );
  assert.equal(p.code, 'false-test-count-claim');
  assert.match(p.reason, /claims 42 tests but the diff only adds 1/);
});

test('false-test-count-claim: "N tests added" claim ALWAYS blocks when N > M, even with a whole-suite phrase present', () => {
  // The 'added' branch is unconditional on the whole-suite phrase list.
  const t = adhoc('Add tests for the history collector in python/dashboard/test_hardware_stats.py.');
  const p = adhocDiffSubstanceProblem(
    t,
    editWithTestDefs('python/dashboard/test_hardware_stats.py', 1),
    'Implemented. 5 tests added (ran via npm test).',
  );
  assert.equal(p.code, 'false-test-count-claim');
  assert.match(p.reason, /claims 5 tests but the diff only adds 1/);
});

test('false-test-count-claim: status claim with N <= M is NOT blocked', () => {
  // Claim says 1 test passes, diff actually adds 3 test defs -> truthful, no block.
  const t = adhoc('Add an edge-case test to python/dashboard/test_hardware_stats.py');
  assert.equal(
    adhocDiffSubstanceProblem(t, editWithTestDefs('python/dashboard/test_hardware_stats.py', 3), 'Added the test. All 1 tests pass.'),
    null,
  );
});

test('false-test-count-claim: applies() on the known-fixed-failures entry returns true for a matching questforge-style task', () => {
  // The known-fixed-failures entry `false-test-count-claim-whole-suite` has an applies()
  // function. We replicate the check-4 logic inline (as the entry does) to verify the
  // entry's guard works correctly for a task that should be unblocked by the fix.
  const WHOLE_SUITE_RUN_RE = /\b(?:test\/\*\.test\.js|npm test|full suite|whole suite|all tests|node --test|unittest discover|pytest)\b/i;
  const ALL_N_TESTS_RE = /\ball\s+(\d+)\s+tests?\b/i;
  const N_TESTS_CLAIM_RE = /\b(\d+)\s+tests?\s+(?:pass(?:es|ed|ing)?|added)\b/i;

  const applies = (task) => {
    const failureText = task.blockedReason || '';
    if (!/summary claims \d+ tests but the diff only adds \d+ test definition/.test(failureText)) return false;
    const summary = (task && task.promptContext && task.promptContext.body) || '';
    const rawText = (task && task.promptContext && task.promptContext.rawText) || '';
    const combined = `${summary}\n${rawText}`;
    const all = ALL_N_TESTS_RE.exec(summary);
    if (all) return !!WHOLE_SUITE_RUN_RE.test(combined);
    const m = N_TESTS_CLAIM_RE.exec(summary);
    if (!m) return false;
    const kind = /added/i.test(m[0]) ? 'added' : 'status';
    if (kind !== 'status') return false;
    return !!WHOLE_SUITE_RUN_RE.test(combined);
  };

  // Case 1: A questforge-style task that was falsely blocked -- the fix should unblock it.
  const matchingTask = {
    blockedReason: 'summary claims 42 tests but the diff only adds 3 test definitions',
    promptContext: {
      body: 'Added the test. All 42 tests pass (ran via npm test).',
      rawText: 'Add an edge-case test to python/dashboard/test_hardware_stats.py.',
    },
  };
  assert.equal(applies(matchingTask), true, 'the entry should match a questforge-style task with a whole-suite phrase');

  // Case 2: A normal status claim without a whole-suite phrase -- the fix does NOT apply.
  const nonMatchingTask = {
    blockedReason: 'summary claims 42 tests but the diff only adds 3 test definitions',
    promptContext: {
      body: 'Added the test. All 42 tests pass.',
      rawText: 'Add an edge-case test to python/dashboard/test_hardware_stats.py.',
    },
  };
  assert.equal(applies(nonMatchingTask), false, 'the entry should NOT match a task without a whole-suite phrase');

  // Case 3: A non-matching failure class -- the entry should not apply.
  const wrongClassTask = {
    blockedReason: 'some other block reason',
    promptContext: { body: '', rawText: '' },
  };
  assert.equal(applies(wrongClassTask), false, 'the entry should not match a different failure class');
});

test('mutation: removing "npm test" from the whole-suite phrase list causes the questforge case to block', () => {
  // Replicate check-4 logic with a stripped WHOLE_SUITE_RUN_RE that lacks "npm test".
  const STRIPPED_RE = /\b(?:test\/\*\.test\.js|full suite|whole suite|all tests|node --test|unittest discover|pytest)\b/i;
  const ALL_N_TESTS_RE = /\ball\s+(\d+)\s+tests?\b/i;
  const N_TESTS_CLAIM_RE = /\b(\d+)\s+tests?\s+(?:pass(?:es|ed|ing)?|added)\b/i;
  // countAddedTestDefs is not exported; replicate it inline.
  const countAddedTestDefs = (diff) => {
    let n = 0;
    for (const line of String(diff || '').split('\n')) {
      if (!line.startsWith('+') || line.startsWith('+++')) continue;
      if (/\bdef\s+test_\w+\s*\(/.test(line) || /\b(?:it|test)\(\s*['"`]/.test(line)) n++;
    }
    return n;
  };

  const replicateCheck4 = (rawText, summary, rawDiff) => {
    const claimed = (() => {
      const all = ALL_N_TESTS_RE.exec(summary);
      if (all) return { count: Number(all[1]), kind: 'status' };
      const m = N_TESTS_CLAIM_RE.exec(summary);
      if (!m) return null;
      return { count: Number(m[1]), kind: /added/i.test(m[0]) ? 'added' : 'status' };
    })();
    if (!claimed) return null;
    const statusIsWholeSuite = claimed.kind === 'status' && (
      STRIPPED_RE.test(summary) || STRIPPED_RE.test(rawText)
    );
    const files = parseChangedFiles(rawDiff);
    const comparable = !statusIsWholeSuite && (
      claimed.kind === 'added' || files.every((f) => f.kind === 'create')
    );
    if (!comparable) return null;
    const actualTests = countAddedTestDefs(rawDiff);
    if (actualTests < claimed.count) {
      return { code: 'false-test-count-claim', reason: `summary claims ${claimed.count} tests but the diff only adds ${actualTests} test definitions` };
    }
    return null;
  };

  // The questforge case: status claim with "npm test" phrase on an ALL-CREATE diff,
  // 1 test actually added. With the FULL regex this passes; with "npm test" removed it
  // should now block.
  const rawText = 'Add an edge-case test to python/dashboard/test_hardware_stats.py';
  const summary = 'Added the test. All 42 tests pass (ran via npm test).';
  const rawDiff = createTestFileDiff('python/dashboard/test_hardware_stats.py', 1);

  const result = replicateCheck4(rawText, summary, rawDiff);
  assert.ok(result !== null, 'with "npm test" removed from the phrase list, the questforge case must now block');
  assert.equal(result.code, 'false-test-count-claim');
});

test('mutation: disabling the "added" branch causes the strict "N tests added" case to slip through', () => {
  // Replicate check-4 logic WITHOUT the `kind === 'added'` branch -- only all-create diffs
  // would be comparable. A status-claim-shaped "N tests added" on an edited file should no
  // longer be caught.
  const WHOLE_SUITE_RUN_RE = /\b(?:test\/\*\.test\.js|npm test|full suite|whole suite|all tests|node --test|unittest discover|pytest)\b/i;
  const ALL_N_TESTS_RE = /\ball\s+(\d+)\s+tests?\b/i;
  const N_TESTS_CLAIM_RE = /\b(\d+)\s+tests?\s+(?:pass(?:es|ed|ing)?|added)\b/i;

  const replicateCheck4NoAdded = (rawText, summary, rawDiff) => {
    const claimed = (() => {
      const all = ALL_N_TESTS_RE.exec(summary);
      if (all) return { count: Number(all[1]), kind: 'status' };
      const m = N_TESTS_CLAIM_RE.exec(summary);
      if (!m) return null;
      return { count: Number(m[1]), kind: /added/i.test(m[0]) ? 'added' : 'status' };
    })();
    if (!claimed) return null;
    const statusIsWholeSuite = claimed.kind === 'status' && (
      WHOLE_SUITE_RUN_RE.test(summary) || WHOLE_SUITE_RUN_RE.test(rawText)
    );
    const files = parseChangedFiles(rawDiff);
    // The "added" branch is REMOVED: only all-create diffs are comparable.
    const comparable = !statusIsWholeSuite && files.every((f) => f.kind === 'create');
    if (!comparable) return null;
    const actualTests = countAddedTestDefs(rawDiff);
    if (actualTests < claimed.count) {
      return { code: 'false-test-count-claim', reason: `summary claims ${claimed.count} tests but the diff only adds ${actualTests} test definitions` };
    }
    return null;
  };

  // The strict case: "5 tests added" on an EDITED file (not all creates).
  // With the real code this blocks; without the "added" branch it should slip through.
  const rawText = 'Add tests for the history collector in python/dashboard/test_hardware_stats.py.';
  const summary = 'Implemented. 5 tests added.';
  const rawDiff = editWithTestDefs('python/dashboard/test_hardware_stats.py', 1);

  const result = replicateCheck4NoAdded(rawText, summary, rawDiff);
  assert.equal(result, null, 'without the "added" branch, the strict "N tests added" claim on an edited file must slip through');
});

test('false-file-creation-claim: summary claims a file the diff never creates', () => {
  const t = adhoc('Add a new task source in src/task-sources.js.');
  const p = adhocDiffSubstanceProblem(t, editDiff('src/task-sources.js'), 'Implemented. This creates the file `src/new-source.js` with the handler.');
  assert.equal(p.code, 'false-file-creation-claim');
  assert.match(p.reason, /claims it creates `src\/new-source\.js`/);
});

test('false-file-creation-claim: a matching creation is not flagged', () => {
  const t = adhoc('Add a new task source in src/task-sources.js.');
  const diff = editDiff('src/task-sources.js') + createDiff('src/new-source.js');
  assert.equal(adhocDiffSubstanceProblem(t, diff, 'Implemented. This creates the file `src/new-source.js`.'), null);
});

// --- adhocNoChangesClaimProblem (2026-09-04) --------------------------------

test('adhocNoChangesClaimProblem: no "Already covered:" block at all is flagged', () => {
  const t = adhoc('Add a lightweight checker script that validates the second-brain vault.');
  const p = adhocNoChangesClaimProblem(t, "I'm not making code changes here.");
  assert.equal(p.code, 'missing-citation-block');
  assert.match(p.retryFeedback, /Already covered/);
});

test('adhocNoChangesClaimProblem: a full, real citation block passes', () => {
  const t = adhoc('Add a lightweight checker script that validates the second-brain vault.');
  const summary = 'Already covered:\n- checker script -- src/second-brain-checker.js:validateVault\n- second-brain vault -- src/second-brain-checker.js:VAULT_DIR';
  assert.equal(adhocNoChangesClaimProblem(t, summary), null);
});

test('adhocNoChangesClaimProblem: a named object absent from citations AND ungrounded in the repo is flagged', () => {
  const t = adhoc('Render a sparkline for CPU history in the Hardware tab.');
  const summary = 'Already covered:\n- CPU history -- python/dashboard/hardware_stats.py:get_history';
  const p = withStubbedFetchForQueries([], () => adhocNoChangesClaimProblem(t, summary));
  assert.equal(p.code, 'ungrounded-named-object');
  assert.match(p.reason, /sparkline/i);
});

test('adhocNoChangesClaimProblem: a named object absent from citations but grep-findable is NOT flagged', () => {
  const t = adhoc('Render a sparkline for CPU history in the Hardware tab.');
  const summary = 'Already covered:\n- CPU history -- python/dashboard/hardware_stats.py:get_history';
  const p = withStubbedFetchForQueries(
    [{ file: 'templates/index.html', line: 42, query: 'sparkline' }, { file: 'src/x.js', line: 1, query: 'Render' }],
    () => adhocNoChangesClaimProblem(t, summary),
  );
  assert.equal(p, null);
});

test('adhocNoChangesClaimProblem: non-adhoc tasks and empty summaries are never gated', () => {
  assert.equal(adhocNoChangesClaimProblem({ source: 'observability_fix', promptContext: { rawText: 'x' } }, 'no citations here'), null);
  assert.equal(adhocNoChangesClaimProblem(adhoc('do the thing'), ''), null);
});

// --- a plan's own VERIFICATION REPORT is not a prohibition (2026-09-18) -------------------
// Real incident: adhoc-brain-dump-bd-1788906657760 (task.localRejectCount null-guard) was
// blocked twice with `matches forbidden "src/" -- the task explicitly says not to`. The task
// never said that. The gate scans the request PLUS the plan text, and the model's own
// verification line -- "No other `src/` file modified -- `git status --porcelain src/` -- PASS"
// -- matched the "no other ... modified" restriction pattern, forbidding all of src/ and so
// the task's own two edits. The exemption for declared edit targets only helps when the plan
// names the target with an edit verb, which this one did not.

const VERIFICATION_LINES = [
  'No other `src/` file modified -- `git status --porcelain src/` -- PASS (exactly ` M src/local-draft.js` and ` M src/local-draft.test.js`, nothing else).',
  'No other file in `src/` modified -- `git status --porcelain src/` → ` M src/local-draft.js` and ` M src/local-draft.test.js` only -- PASS',
  'No other `src/` file modified -- `git status --porcelain src/` shows only those two files.',
  '- [x] No other files under src/ were changed (verified with git diff --stat).',
];

test('forbidden-path: a verification report is never read as a restriction (the real worklog sentences)', () => {
  for (const line of VERIFICATION_LINES) {
    assert.deepEqual(extractForbiddenPaths(line), [], `wrongly forbade from: ${line}`);
  }
});

test('forbidden-path: end to end -- a plan whose verification line says "no other src/ file modified" does not block its own diff', () => {
  const task = {
    source: 'manual', domain: 'adhoc',
    promptContext: { rawText: '`task.localRejectCount` read inside the `try` without null-guard. A one-line guard before the `try` would prevent confusion.' },
    // No edit verb naming the target, so extractDeclaredTargets returns [] and cannot rescue it.
    planResponse: `## PLAN\nAdd a null guard before the try block in the draft entry point.\n\n## Verify\n${VERIFICATION_LINES[2]}`,
  };
  const diff = [
    'diff --git a/src/local-draft.js b/src/local-draft.js', '--- a/src/local-draft.js', '+++ b/src/local-draft.js', '@@ -1,1 +1,2 @@', ' x', '+if (!task) { return; }',
    'diff --git a/src/local-draft.test.js b/src/local-draft.test.js', '--- a/src/local-draft.test.js', '+++ b/src/local-draft.test.js', '@@ -1,1 +1,2 @@', ' y', '+test(1);',
  ].join('\n');
  const problem = adhocDiffSubstanceProblem(task, diff, '');
  assert.equal(problem && problem.code, null, `unexpected block: ${problem && problem.reason}`);
});

test('forbidden-path: a real prohibition that happens to mention a check command is still a restriction', () => {
  const f = extractForbiddenPaths('Do NOT touch src/apply-adhoc-diff.js -- confirm with git status when done.');
  assert.ok(f.some((x) => x.startsWith('src/apply-adhoc-diff')), JSON.stringify(f));
  const g = extractForbiddenPaths('Never modify anything under src/; verified by git diff at the end.');
  assert.ok(g.includes('src/'), JSON.stringify(g));
});

test('forbidden-path: a terse restriction with no verification markers still forbids (unchanged behaviour)', () => {
  assert.ok(extractForbiddenPaths('Fix the tab. No other files under src/ may be modified.').includes('src/'));
});

// --- 2026-09-21: a documentation task must not be blocked because it MENTIONS code paths (needs-clarification clearing) ------------------------------------------------
// Two real tasks were blocked 3/3 with "the task asks for a code change" although the human had answered that they were documentation tasks: the blind scan counted sentences
// that name a code path only to say it is NOT to be edited, that a document must quote, or the pipeline's own "implement against it directly" boilerplate.
const DOC_TASK_PREFIX = 'Append a new section to AGENTS.md. ';
const docOnlyBlocks = (rawText, plan) => {
  const p = adhocDiffSubstanceProblem(adhoc(rawText, plan), editDiff('AGENTS.md'));
  return !!(p && p.code === 'docs-only');
};

test('doc task: negated, cited and boilerplate mentions of code paths do not make a documentation task want code', () => {
  for (const sen of [
    'Do NOT modify any file under src/.',
    'scripts/check-doc-link.sh and src/doc-accuracy-check.js are named only as existing enforcement mechanisms to MENTION in the note, not files to edit.',
    'src/reclaim-orphaned-drafts.js is cited only as a grounding anchor for the note, not an edit target.',
    'This piece is research/documentation only and does not implement the cap.',
    'The note must end with a single actionable recommendation (the guard clause in src/reclaim-orphaned-drafts.js), not a menu of options.',
    'This answer resolves the open question(s) above -- implement against it directly rather than re-asking for clarification.',
  ]) assert.equal(docOnlyBlocks(DOC_TASK_PREFIX + sen), false, sen);
});

test('doc task: REAL code requests still want code even in a task that also has a doc deliverable, incl. sentences that also contain a negation', () => {
  for (const sen of [
    'Change the timeout in src/foo.js but do not touch the tests.',
    'add a function to src/x.js, documentation only in the comment',
    'Update the retry cap in src/a.js; this is not a documentation task.',
    'In src/local-draft.js, immediately before the try block, add exactly:',
    'Refactor src/a.js, do not touch src/b.js',
    'Implement retry logic in the worker.',
  ]) assert.equal(docOnlyBlocks(DOC_TASK_PREFIX + sen), true, sen);
});

test('doc task: with NO stated documentation deliverable the legacy scan is unchanged (a path-only sentence still wants code)', () => {
  assert.equal(docOnlyBlocks('Combine job types into expandable rows in python/dashboard/templates/index.html.'), true);
  assert.equal(docOnlyBlocks('Tidy the startup path in src/boot.js.'), true);
});

test('doc task: when the RAW text states a documentation deliverable it governs; the model plan describing what the note will cite does not flip it', () => {
  const raw = 'Create a single NEW Markdown file at docs/research/precedent.md. Do NOT modify any file under src/. The note must end with one recommendation (the guard clause in src/reclaim.js), not a menu.';
  const plan = [
    '- `drift-scan` in `src/` (20 hits; cite `src/drift-scan.js` and its `scan`/runner function by name).',
    '**Closing line**: "Add the poison-pill guard clause to the top of `reclaimOrphanedDrafts` in `src/reclaim.js:41`."',
    'Show the exact check to insert at the top of `reclaimOrphanedDrafts` in `src/reclaim.js:41`.',
  ].join('\n');
  const p = adhocDiffSubstanceProblem(adhoc(raw, plan), createDiff('docs/research/precedent.md'));
  assert.equal(p, null, 'a docs-only diff is the deliverable');
  // ...but a plan that asks for code does NOT rescue a raw text with no doc deliverable
  const p2 = adhocDiffSubstanceProblem(adhoc('Make the reclaimer cap retries.', 'Edit src/reclaim.js to add the cap.'), createDiff('docs/research/precedent.md'));
  assert.equal(p2 && p2.code, 'docs-only');
});

// Review finding (in-app chat, PR #434): with a stated doc deliverable, a code request using a verb outside the list was waved through as documentation-only.
test('doc task: a sentence that OPENS WITH AN IMPERATIVE on a code path wants code, whatever the verb', () => {
  for (const sen of [
    'Lazy-load the job rows in python/dashboard/templates/index.html.',
    'Combine job types into expandable rows in index.html.',
    'Debounce the search box in src/ui.js.',
  ]) assert.equal(docOnlyBlocks(DOC_TASK_PREFIX + sen), true, sen);
});

test('doc task: sentences that merely DESCRIBE or cite a code path (determiner / pronoun / citation-verb / label / path lead) still do not want code', () => {
  for (const sen of [
    'The guard clause in src/foo.js is the anchor.',
    'It lives in src/foo.js.',
    'Cite src/foo.js and its runner function.',
    'Mention src/foo.js as the enforcement point.',
    'src/foo.js is cited only as an anchor.',
    'Files: src/foo.js',
  ]) assert.equal(docOnlyBlocks(DOC_TASK_PREFIX + sen), false, sen);
});

// The first version of the imperative rule, dry-run over the real queue, flipped two documentation tasks to "wants code": a sentence opening "Populate it with at least three
// rows: routes/chat.py:140-148 (...)" and one opening "Decision 1: ... touching scripts/local-worker.sh". The verb must be aimed at a code file (in/into/to <path>).
test('doc task: an imperative that only has a path somewhere in the sentence is not a code request; a labelled imperative aimed at a file is', () => {
  for (const sen of [
    'Populate it with at least three rows: routes/chat.py:140-148 (preempt invoked synchronously) and src/x.js (caller-dependent).',
    'Decision 1: Timeout ceiling -- note that src/local-client.js already raised the ceiling, and ask whether to close it.',
    'Decision 2: Retry policy -- ask whether the operator wants backoff touching scripts/local-worker.sh.',
  ]) assert.equal(docOnlyBlocks(DOC_TASK_PREFIX + sen), false, sen);
  assert.equal(docOnlyBlocks(DOC_TASK_PREFIX + 'Locate the handling of premiumPriority in python/dashboard/routes/chat.py.'), true);
  assert.equal(docOnlyBlocks(DOC_TASK_PREFIX + 'Step 1: Lazy-load the job rows in index.html.'), true);
});

// --- docs-only gate: a deliverable sentence that also cites code paths as evidence (HUB0033 1/4) ---

const docDiff = (p) => `diff --git a/${p} b/${p}\nnew file mode 100644\nindex 0000000..abc1234\n--- /dev/null\n+++ b/${p}\n@@ -0,0 +1 @@\n+# audit\n`;

test('docs-only: "Create docs/x.md containing ... (routes/chat.py = ...)" is a documentation task, not a code request', () => {
  const t = adhoc('Create docs/audit/local-provider-dispatch-paths.md containing the 8-row audit table already established in the answer (routes/chat.py and routes/internal_chat.py = known preempt sites; discuss_sessions.py and grill_sessions.py = third paths; app.py _run_build / build_graph.py = background third path).');
  assert.equal(adhocDiffSubstanceProblem(t, docDiff('docs/audit/local-provider-dispatch-paths.md'), 'created the audit doc'), null);
});

test('docs-only: a code request in a SEPARATE sentence of the same task still blocks a docs-only diff', () => {
  const t = adhoc('Create docs/audit/paths.md listing the routes. Then update the timeout handling in src/local-tool-client.js.');
  assert.equal(adhocDiffSubstanceProblem(t, docDiff('docs/audit/paths.md'), 'wrote the doc').code, 'docs-only');
});

test('docs-only: a code deliverable is not hidden by a doc deliverable in the same sentence', () => {
  const t = adhoc('Add a retry loop to src/apply-task.js and document it in docs/apply.md.');
  assert.equal(adhocDiffSubstanceProblem(t, docDiff('docs/apply.md'), 'documented').code, 'docs-only');
});

// 2026-10-08: a CALL in a title is code, not a path (`res.json()` was read as the missing file "res.json" and blocked two TaxHarvest tasks at pre-implement).
test('extractDeclaredTargets: a call expression in the title is not a declared target, a real path still is', () => {
  const t = { title: '`res.json()` on a non-JSON 200 response throws inside the try\n\nIn `useSellerListActions.ts` line 53, the body may be HTML. Fix src/hooks/useSellerListActions.ts' };
  const targets = extractDeclaredTargets(t, '');
  assert.ok(!targets.includes('res.json'), 'res.json() is a call');
  assert.ok(targets.includes('src/hooks/useSellerListActions.ts'));
  assert.ok(!extractDeclaredTargets({ title: 'Fix fs.readFile() misuse and JSON.parse(x) usage' }, '').some((x) => /readFile|parse/.test(x)));
  assert.ok(extractDeclaredTargets({ title: 'Edit config.json (the root one)' }, '').includes('config.json'), 'a path followed by a space and a parenthetical is still a path');
  assert.ok(!extractDeclaredTargets({ title: 'x', promptContext: { rawText: 'In res.json(), fix every error path that assumes JSON.' } }, '').includes('res.json'), 'the leading In-clause form too (it has an edit verb, so only the call guard stops it)');
  assert.ok(extractDeclaredTargets({ title: 'x', promptContext: { rawText: 'In src/api/admin.ts, fix every error path that assumes JSON.' } }, '').includes('src/api/admin.ts'), 'a real leading In-clause path is still a target');
});

// --- 2026-10-15: a documentation task that says its code is read-only must not be read as a code request (GPU broker verification tasks) -----------------------------------------------
// The two task texts below are copied verbatim from the stuck queue records (queue/blocked/adhoc-gpu-broker-verify-promptforge-... and queue/needs-clarification/adhoc-gpu-broker-verify-core-...).
const { taskWantsCodeChange } = require('./adhoc-diff-sanity.js');
const REAL_PROMPTFORGE_VERIFY_TEXT = "Context: Docs/gpu-broker-extraction-map.md (merged, PR #561) maps pulling the Forge/pipeline GPU lease out of PromptForge into a standalone gpu-broker plugin (docs/agents/repo-extraction-playbook.md). Owner rule 2026-10-13: the pipeline's Ollama model and the Forge family never hold the GPU together. Premium, owner request 2026-10-15; this is one of three small read-only verification tasks replacing a single task that was too big. PromptForge: verify the map against /media/model-cache/github/promptforge-manual (server/core/gpu_session.py, comfy.py, comfy_proc.py, server/app.py routes /api/gpu/*, Docs/GPU_FAMILY_PROTOCOL.md, tests/test_gpu_session.py). Questions: where is the 120 s ComfyUI wait and how does an automatic job session call begin; which functions in gpu_session.py are broker logic vs PromptForge-specific; which tests would move with G1; per-device awareness (is anything GPU-index specific). RULES: read-only on the code; write ONLY the one findings file named below (a NEW file, nothing else changed). For every row/claim of the map that touches your area, state CONFIRMED / WRONG / UNCONFIRMED with path:line evidence, quote the corrected text for anything WRONG, and answer the section-5 open questions that fall in your area. Keep it under 120 lines. FILE TO WRITE: Docs/gpu-broker-verification-promptforge.md (in the agent-manager repo).";
const REAL_CORE_VERIFY_TEXT = "Create the NEW file Docs/gpu-broker-verification-core.md (\u2264120 lines, nothing else touched) verifying Docs/gpu-broker-extraction-map.md section 1/5 against core code. Use this evidence: launch.sh:31-42 lease-delete+yield CONFIRMED; comfyui_lease_held agent-manager-common.sh:98, local-worker.sh:525, review-runner.sh:91 CONFIRMED; gpu-guard.js 54/77/101 CONFIRMED; local-client.js:266 (map says 264 \u2014 quote corrected); stop route pipeline_1_more.py:68 \u2192 app.py _stop_pipeline \u2192 stop.sh --keep-dashboard --keep-plugins, stop.sh:125 skips plugin-*.pid, so G5's 'stop kills plugins today' is WRONG/stale (fixed 2026-10-14, see test_stop_pipeline_keeps_plugins.py); /free reclaim gpu-guard.js:214-217 self-contained, no broker needed; .model-locks writer model-inflight-lock.js:37 + reader chat_preempt.py:164-168,265,394; /api/gpu callers only launch.sh:42, gpu-guard.js:105; pause/resume needs drain status endpoint (.model-locks/gpu-arbiter) + Ollama eviction (KEEP_ALIVE 30m) + resume via app.py:2760. Re-verify each line number with grep before writing, tag every row CONFIRMED/WRONG/UNCONFIRMED with path:line, answer the four section-5 questions, then run `wc -l` (\u2264120) and `git status` (only this new file).";
const adhocTask = (rawText, extra = {}) => ({ domain: 'adhoc', source: 'manual', id: 't', title: 'Doc task', promptContext: { rawText }, planResponse: '', ...extra });

test('read-only doc tasks: the real PromptForge and core verification task texts do not want code, and their docs-only diff passes', () => {
  for (const [text, file] of [[REAL_PROMPTFORGE_VERIFY_TEXT, 'Docs/gpu-broker-verification-promptforge.md'], [REAL_CORE_VERIFY_TEXT, 'Docs/gpu-broker-verification-core.md']]) {
    assert.equal(taskWantsCodeChange(adhocTask(text)), false, file);
    assert.equal(adhocDiffSubstanceProblem(adhocTask(text), createDiff(file)), null, file);
  }
});

test('identifier verbs: "lease-delete+yield" in a code-citing sentence is a name, but a free-standing "delete the lease in src/a.js" is a request', () => {
  const doc = 'Create docs/notes.md listing the evidence. Evidence: launch.sh:31 lease-delete+yield is confirmed.';
  assert.equal(taskWantsCodeChange(adhocTask(doc)), false);
  assert.equal(taskWantsCodeChange(adhocTask('Create docs/notes.md listing the evidence. Also delete the lease in src/a.js.')), true);
});

test('prohibition: a code path negated by "Do **not**" in the same sentence is not a request; a following imperative sentence still is', () => {
  assert.equal(taskWantsCodeChange(adhocTask('Do **not** open or modify src/gpu-vram.js')), false);
  assert.equal(taskWantsCodeChange(adhocTask('Do not open src/gpu-vram.js. Also delete the lease in src/a.js.')), true);
});

test('read-only doc tasks: tasks that name a doc deliverable WITHOUT a read-only statement, or that give a real imperative at a code path, still want code', () => {
  assert.equal(taskWantsCodeChange(adhocTask('Create docs/x.md and change the timeout in src/a.js.')), true);
  assert.equal(taskWantsCodeChange(adhocTask('Add a retry to fetchThing in src/a.js and create docs/x.md describing it.')), true);
  assert.equal(taskWantsCodeChange(adhocTask('Create docs/x.md describing the helper. Rename the helper in src/a.js. Nothing else is changed in docs.')), true);
});

test('read-only doc tasks: descriptive and question sentences about code do not count once the task states a doc deliverable and read-only code', () => {
  const text = 'Create docs/x.md. Questions: which functions in a.py would move with the extraction; where is the new route registered in server/app.py. RULES: read-only on the code; nothing else touched.';
  assert.equal(taskWantsCodeChange(adhocTask(text)), false);
  assert.equal(taskWantsCodeChange(adhocTask(text.replace('read-only on the code; nothing else touched', 'be thorough'))), true, 'the same text without the read-only statement is unchanged');
});

// --- 2026-10-16: read-only design / findings docs whose "Ground it in the code ..." / "Read the real history ..." sentences read as imperatives (initiative record, tuning-loops catalogue) ---
// The text, title and failure text below are copied verbatim from the stuck queue/needs-clarification/ records.
const REAL_INITIATIVE_RECORD_TEXT = "WHY (owner 2026-10-15: \"the system is our greatest asset and needs to be capable of swiftly, easily and gracefully handling these kinds of tasks\"). Evidence from 2026-10-15, live: (a) a read-only 'verify the map against three repos' task finished orient (2.5 min) and plan (2.2 min), spent ~5 min in the agentic implement pass, answered RESOLUTION: decompose with NO valid JSON array, was blocked (src/agentic-draft-common.js:494), sat 17 min, was requeued to repeat the same stages -- a retry loop that cannot succeed. (b) A one-line bug (brain-dump capture: max() over string serials, python/dashboard/routes/brain_dump.py:132) was approved and decomposed into SEVEN sub-tasks (HUB0148). (c) Owner builds goals made of pieces across several repos by hand, and the pipeline serves one project at a time. This task is one of three from the 'systematic fix' (shape-aware intake, decompose repair, an Initiative record). SCOPE RULE: this is ONE task, do not decompose it; do the smallest first PR described. TASK: write ONE file, Docs/initiative-record-design.md, and change nothing else. Design an 'Initiative' record: a goal made of pieces, each piece a task, with the dependencies between them, the repo each piece belongs to, a status derived from the pieces, and a hook that files the NEXT piece automatically when its dependency merges, so follow-through is a property of the system and not of a person. Ground it in the current code with path:line (confirmed vs unconfirmed): the five existing cross-reference mechanisms (see the Task Linking concept: hub parent/child, dependsOn, brainDumpEntryId, raisedFrom, derived-task links), nextAdhocTask()/isDependencySatisfied() in src/task-sources.js (dependsOn is satisfied only once the dependency is MERGED), hubs and coordinating/ (queue/coordinating), the hub-priority and premiumPriority ordering in src/next-claimable-task.js, and queue-adhoc-task.js. The doc must contain: the record shape (JSON example); how it differs from a hub (hubs are decompositions of ONE task; an initiative spans tasks, projects and time); which existing mechanism it should reuse so it does not become a sixth; how a piece names its target repo (the pipeline works one active project at a time today -- say what this requires of the scheduler, referencing the project-rotation findings if Docs/project-rotation-and-expiry-aging-findings.md exists); the dashboard view (one row per initiative: pieces done/in-flight/blocked, next piece, age by attention); how premium priority is inherited by pieces; failure modes and the smallest first PR (an initiative file plus a read-only dashboard list, no auto-filing yet); and an open-decisions list with a recommended default for each. Worked example: the GPU broker extraction (Docs/gpu-broker-extraction-map.md pieces G0-G7) expressed as an initiative.";
const REAL_INITIATIVE_RECORD_TITLE = "Initiative record: design doc (read-only, one file)";
const REAL_TUNING_LOOPS_TEXT = "WHY (owner 2026-10-15): the owner has had Claude do system management and streamlining of Agent Manager by hand across many sessions and wants that fine-tuning broken into a set of repeatable tasks that run passively through the pipeline. A first, memory-and-skim pass (NOT evidence-backed) found nine recurring loops: (1) stalled-bucket drain (blocked / needs-clarification: find the one shared cause, fix it, release the bucket), (2) incident -> root cause -> sweep siblings (the Incident Amplification concept, never built), (3) unmerged-branch review (read the whole hub, verdict merge / needs-work / discard; docs/agents/unmerged-branch-review.md), (4) scanner precision tuning (measure false positives, cut them, confidence tiers, 'dismissed'), (5) policy-change follow-up (after a change, read a week of data, tighten, flip env switches; nothing currently remembers to do it), (6) triage candidate sifts (100-200 candidates into keep / drop / hold), (7) code-health and history analysis (a daily health ledger was proposed, not built), (8) brain-dump / memory / docs hygiene, (9) environment drift (env switches, lanes, P40, plugin env vs the intended state). The first pass saw 2,799 commits on origin/master since 2026-08-01, ~220 of them 'Triage batch' commits and several hundred fixes. SCOPE RULE: this is ONE task, write the single file named below, change nothing else, do not decompose. TASK: write ONE file, Docs/tuning-loops-catalogue.md. Read the real history, not the nine-item guess: git log of origin/master since 2026-08-01 (group commits and PR titles by theme; count them), queue/done and queue/done/_archived* task records and their history stages (which sources and job types recur, which tasks were retried, blocked or requeued and why), brain-dump.json entries (group by theme; note which were machine-raised vs session-raised), the memory notes under /home/wok/.claude/projects/-home-wok/memory/ whose name starts project-agent-manager-* (they record what each hand-run session found; read the index file MEMORY.md first), and docs/agents/, Docs/ and the existing task sources in src/task-sources.js and /media/model-cache/github/agent-manager-hygiene/src. Produce: (a) a table of the recurring loops actually found (correct, merge, split or drop the nine above with evidence), each with: how many times it ran (count and dates), what triggered it, the evidence a human or Claude looked at, the decision made, the artefact produced (PR, task, doc, env change), and whether any of it is ALREADY automated (name the source/sweep and path:line, or say none); (b) for each loop, a verdict: automate fully / automate evidence-gathering and keep a human gate / keep manual, with the reason; (c) the five most valuable gaps ranked by (frequency x cost of forgetting), with the evidence; (d) every claim marked confirmed (with path or commit) or unconfirmed. Do not run any live pipeline command, sweep, or task-sources.js. If a data source cannot be read, say so and continue with the rest. Keep under 300 lines.\n\nADDITIONAL EVIDENCE FROM A HAND-RUN SESSION (2026-10-14/15, Claude session 015TvzBxsPvNeXXdPbh273DP; session-raised, not yet checked against the repo history -- verify or correct each in the catalogue, and include them as loops or as members of the nine above): (A) LAND-AND-DEPLOY after every merge: fast-forward the live checkout, restart the plugin via kill pid + remove ~/.local/state/agent-manager/pids/plugin-<name>.pid + POST /api/plugins/<name>/ensure-started, confirm the running process serves the merged commit (done ~10 times that day for promptforge, storyforge, sceneforge, the dashboard); candidate loop: deploy-drift sweep. (B) PRE-FLIGHT before a pipeline start or project switch: an uncommitted edit in the target repo's checkout (e.g. storyforge stories/enough.json) is at risk because apply self-heal rescues/resets dirt (see the rescue branch agent/rescued-master-20261014193855 and PR #467 / #474); candidate: a start guard. (C) STATE CHECKS done by hand: P40 VM up (virsh), workers per lane, plugin pids and zombie pidfiles, host RAM vs the mem-guard 2048 MB threshold, whether the live PromptForge has CHARACTERFORGE_ROOT, which commit is live; candidate: the environment-drift loop. (D) STATUS DIGESTS: 'what is the queue doing' answered by reading queue/ directories, task histories and worker logs; candidate: a generated, phone-readable digest. (E) CONTACT SHEETS: building a labelled image sheet after a render job so a human can review it; candidate: automatic sheet per render job. (F) FILING FINDINGS: turning an incident into a well-formed brain dump or premium task with evidence and a 'do not decompose' scope rule; candidate: a file-this-finding helper. (G) MEMORY UPKEEP: writing/updating memory notes and the index after each stretch of work; candidate: a debrief task that proposes the changes for approval. (H) SECRET HYGIENE: a grep of agent-manager.env printed the dashboard token into a session transcript; candidate: a redacting read wrapper. (I) PRIOR-ART SCOUTING: gh/web search, vet by stars/recency/size (<150 MB), add a row + notes subsection to UsefulProjectIndex/INDEX.md; candidate: a scout step attached to every design task. Count these in the catalogue's table with the evidence you can find (git, task records, memory notes) and mark each confirmed or unconfirmed.";
const REAL_TUNING_LOOPS_TITLE = "Catalogue of recurring tuning loops from the history of Agent Manager development (read-only findings doc)";

test('read-only doc tasks: the real initiative-record and tuning-loops texts do not want code, and their docs-only diff passes', () => {
  for (const [text, title, file] of [[REAL_INITIATIVE_RECORD_TEXT, REAL_INITIATIVE_RECORD_TITLE, 'Docs/initiative-record-design.md'], [REAL_TUNING_LOOPS_TEXT, REAL_TUNING_LOOPS_TITLE, 'Docs/tuning-loops-catalogue.md']]) {
    assert.equal(taskWantsCodeChange(adhocTask(text, { title })), false, file);
    assert.equal(adhocDiffSubstanceProblem(adhocTask(text, { title }), createDiff(file)), null, file);
  }
});

test('reading verbs: a sentence that opens with Read / Ground / Check and names a file to read is not a request, but an edit verb in the same sentence or a plain imperative still is', () => {
  const head = 'Create docs/x.md with the findings. RULES: read-only on the code; nothing else touched. ';
  for (const s of ['Read the real history of the task sources in src/task-sources.js.', 'Ground it in the current code: the five mechanisms in src/task-sources.js.', 'Check the retry handling in src/a.js and report what you find.']) {
    assert.equal(taskWantsCodeChange(adhocTask(head + s)), false, s);
  }
  for (const s of ['Read the helper and rename it in src/a.js.', 'Check the timeout and change it in src/a.js.', 'Rename the helper in src/a.js.']) {
    assert.equal(taskWantsCodeChange(adhocTask(head + s)), true, s);
  }
});

test('reading verbs: without a read-only statement a doc task\'s reading sentence is not an imperative either, but a phrase signal or an edit verb still counts', () => {
  const head = 'Create docs/x.md with the findings. ';
  assert.equal(taskWantsCodeChange(adhocTask(head + 'Read the retry handling in src/a.js.')), false);
  assert.equal(taskWantsCodeChange(adhocTask(head + 'Read the retry handling in src/a.js and add an endpoint in src/a.js.')), true);
  assert.equal(taskWantsCodeChange(adhocTask(head + 'Read the retry handling in src/a.js. Also delete the lease in src/a.js.')), true);
});

// --- planImportBindingProblem (HUB0159 · 1/3) ---------------------------------
// A binding token only counts INSIDE a fenced code block; a verbatim anchor is the
// complete require('...') / import ... from '...' statement the implementer can find.

test('planImportBindingProblem: no import-binding step at all passes', () => {
  const t = adhoc(
    'Wire the new helper into the plan pass.',
    '1. Edit src/local-draft.js to call the new helper. No new bindings needed.',
  );
  assert.equal(planImportBindingProblem(t, 'Done.'), null);
});

test('planImportBindingProblem: one import step WITH a verbatim fenced anchor passes', () => {
  const t = adhoc(
    'Wire planImportBindingProblem into runPlanPass.',
    [
      '# PLAN',
      '1. Add the import binding, verbatim, after the existing bindings:',
      '```js',
      "const { planImportBindingProblem } = require('./adhoc-diff-sanity.js');",
      '```',
    ].join('\n'),
  );
  assert.equal(planImportBindingProblem(t, 'Done.'), null);
});

test('planImportBindingProblem: one import step with NO verbatim anchor is flagged (the protected case)', () => {
  // Exactly one fenced import step, but the binding is only shown in shorthand --
  // no quoted module specifier, so the implementer has nothing verbatim to find. This
  // genuine finding must NOT be swallowed by the no-import-step or prose-only branches.
  const t = adhoc(
    'Wire the new binding into the plan pass.',
    [
      '# PLAN',
      '1. Add a require for the new module near the other bindings:',
      '```js',
      'require(planImportBindingProblem) // wire it in',
      '```',
    ].join('\n'),
  );
  const p = planImportBindingProblem(t, '');
  assert.equal(p.code, 'missing-verbatim-find-anchor');
  assert.ok(typeof p.reason === 'string' && p.reason.length > 0, 'reason must be a non-empty string');
  assert.match(p.retryFeedback, /verbatim/i);
});

test('planImportBindingProblem: two import steps are flagged too-many', () => {
  const t = adhoc(
    'Wire both bindings into the plan pass.',
    [
      '# PLAN',
      '1.',
      '```js',
      "const a = require('./a.js');",
      '```',
      '2.',
      '```js',
      "const b = require('./b.js');",
      '```',
    ].join('\n'),
  );
  const p = planImportBindingProblem(t, '');
  assert.equal(p.code, 'too-many-import-binding-steps');
  assert.ok(typeof p.reason === 'string' && p.reason.length > 0);
});

test('planImportBindingProblem: a prose-only mention of require( is NOT an import step (false-positive guard)', () => {
  // The binding is talked about in plain prose -- even quoted -- but never shown inside a
  // fenced code block, so per the tightened heuristic it is not an import-binding step.
  const t = adhoc(
    'Wire it in.',
    'Step 1: the plan should mention adding "a require(\'./adhoc-diff-sanity.js\')" line -- in prose only, no snippet.',
  );
  assert.equal(planImportBindingProblem(t, "the summary also only says the plan will add a require('./x.js') line"), null);
});

// 2026-10-25 (adhoc-clear-pidfile-...-1792936771585, blocked on `diff touches server/core/comfy_proc.py (matches forbidden "comfy_proc.py")`):
// "In the <repo> repo, modify `<path>`'s `fn()`" names the target but is not the "In `<path>`," shape, so the task's own "Do not change anything else in
// <file>" sentence forbade the file it had just been told to edit. extractDeclaredTargets rule 6: a verb whose direct object is a backticked file path.
const CLEAR_PIDFILE_TEXT = [
  'In the gpu-broker repo, modify `server/core/comfy_proc.py`\'s `_clear_pidfile()` (defined at line ~318): catch FileNotFoundError separately and silently.',
  'Do not change anything else in comfy_proc.py, gpu_session.py, or any other production code.',
].join('\n');

test('extractDeclaredTargets: "modify `<path>`" names the target even when the sentence starts with "In the <repo> repo,"', () => {
  const t = adhoc(CLEAR_PIDFILE_TEXT);
  assert.ok(extractDeclaredTargets(t).includes('server/core/comfy_proc.py'));
  assert.deepEqual(extractForbiddenPaths(CLEAR_PIDFILE_TEXT), ['comfy_proc.py', 'gpu_session.py']);
});

test('forbidden-path: the file a task says to modify is not forbidden by its own "do not change anything else in <file>" sentence; the sibling still is', () => {
  const t = adhoc(CLEAR_PIDFILE_TEXT);
  assert.equal(adhocDiffSubstanceProblem(t, editDiff('server/core/comfy_proc.py')), null);
  const p = adhocDiffSubstanceProblem(t, editDiff('server/core/comfy_proc.py') + editDiff('server/core/gpu_session.py'));
  assert.equal(p && p.code, 'forbidden-path');
  assert.match(p.detail || p.message || JSON.stringify(p), /gpu_session\.py/);
});

test('extractDeclaredTargets: rule 6 stays narrow -- a restricted file, a merely cited path and a call are not targets', () => {
  const targets = extractDeclaredTargets(adhoc([
    'Do not modify `src/b.js`.',
    'Never edit `src/c.js` or `src/d.js`.',
    'Prepend a note stating the rule is enforced by `scripts/check-doc-link.sh`.',
    'Then fix res.json() handling, and update the docs if needed.',
    'Mention the stale text in `Docs/cited.md` carefully.',
    'Replace `Docs/a.md` with the new wording.',
  ].join('\n')));
  for (const bad of ['src/b.js', 'src/c.js', 'src/d.js', 'scripts/check-doc-link.sh']) assert.ok(!targets.includes(bad), bad);
  assert.ok(!targets.includes('Docs/cited.md'));
  assert.ok(targets.includes('Docs/a.md'));
});

// --- three false blocks found on stalled hub pieces (2026-10-26) ---------------------------------------------------------------------------------
// HUB0040 2/3: "Does not touch any file other than `x`" names the file that MAY change; it was extracted as forbidden.
test('forbidden-path: "does not touch any file other than <x>" exempts x instead of forbidding it', () => {
  const raw = 'In src/decompose-premise-check.js, locate the PATH_RE capture loop. Replace the raw captured path value with resolveExistingPath(raw, repoRoot, lineCountFn).';
  const plan = 'Target file: `src/decompose-premise-check.js`.\n- Does not touch any file other than `src/decompose-premise-check.js`.';
  const t = adhoc(raw, plan);
  assert.deepEqual(extractForbiddenPaths(`${raw}\n${plan}`), []);
  assert.equal(adhocDiffSubstanceProblem(t, editDiff('src/decompose-premise-check.js'), 'wired it'), null);
  // a real restriction in the same text is still forbidden, and an "except" exemption only covers what follows it
  assert.deepEqual(extractForbiddenPaths('Do not touch src/a.js. Do not modify anything except src/b.js.'), ['src/a.js']);
  assert.equal(adhocDiffSubstanceProblem(adhoc('Edit src/b.js. Do not touch src/a.js.'), editDiff('src/a.js'), '').code, 'forbidden-path');
});

// HUB0125 1/2: the task creates one doc; its own scope sentences name that file and the neighbouring docs/audit/ directory.
test('forbidden-path: a file the task says to create is not forbidden by its own "exactly one new file" scope sentences', () => {
  const raw = 'Create docs/audit-batch-write-bypass-2026-10-02.md. It must contain a markdown table with the exact columns file, function, write target.';
  const plan = 'The deliverable is exactly one file, `docs/audit-batch-write-bypass-2026-10-02.md`, created in the working tree.\n'
    + 'No other file is created, edited, moved, or deleted. Do not touch `docs/audit/` and do not also modify `docs/audit-batch-write-bypass-2026-10-02.md` as a side effect.';
  const t = adhoc(raw, plan);
  assert.ok(extractDeclaredTargets(t, plan).includes('docs/audit-batch-write-bypass-2026-10-02.md'));
  assert.equal(adhocDiffSubstanceProblem(t, createDiff('docs/audit-batch-write-bypass-2026-10-02.md'), 'created the audit doc'), null);
  // the neighbouring directory the task forbids is still forbidden
  assert.equal(adhocDiffSubstanceProblem(t, createDiff('docs/audit-batch-write-bypass-2026-10-02.md') + editDiff('docs/audit/local-provider-dispatch-paths.md'), '').code, 'forbidden-path');
});

// HUB0117 3/4: a documentation task that cites code paths as evidence.
test('docs-only: every declared edit target is documentation -> a docs diff is the deliverable, however many code paths the text cites', () => {
  const raw = 'Edit `docs/local-delegation.md` to add a subsection explaining `OLLAMA_KV_CACHE_TYPE`. State that it is not yet enabled, and point to `agent-manager.env.example` for the configuration knob. Add a note about src/gpu-vram.js.';
  const t = adhoc(raw, 'Edit `docs/local-delegation.md`.');
  assert.ok(extractDeclaredTargets(t, 'Edit `docs/local-delegation.md`.').includes('docs/local-delegation.md'));
  assert.equal(adhocDiffSubstanceProblem(t, editDiff('docs/local-delegation.md'), 'documented it'), null);
  // a created doc alone does not exempt a task that also asks for a code edit in another sentence (the existing rule)
  assert.equal(adhocDiffSubstanceProblem(adhoc('Create docs/audit/paths.md listing the routes. Then update the timeout handling in src/local-tool-client.js.'), createDiff('docs/audit/paths.md'), '').code, 'docs-only');
});

test('extractDeclaredTargets: a file named as the deliverable or created in the PLAN is a declared target; a merely cited or restricted file is not', () => {
  const t = adhoc('Write the research note (the deliverable).');
  const plan = 'The deliverable is the note file `notes/hub0002-bits-ai-research-note.txt`.\n3. Create the deliverable as a single plain-text file at `notes/hub0002-bits-ai-research-note.txt`.\n4. Create `scratch/extra.txt` first.';
  assert.ok(extractDeclaredTargets(t, 'The deliverable is the note file `notes/a.txt`.').includes('notes/a.txt'), 'deliverable-is sentence');
  assert.ok(extractDeclaredTargets(t, '3. Create the deliverable as a single plain-text file at `notes/b.txt` (create the directory if needed).').includes('notes/b.txt'), 'plan "create ... file at" sentence');
  assert.ok(extractDeclaredTargets(t, plan).includes('scratch/extra.txt'));
  assert.ok(!extractDeclaredTargets(adhoc('Read src/a.js for context. Do not create src/b.js.'), '').some((p) => /src\/[ab]\.js/.test(p)), 'cited or prohibited files are not targets');
});

// 2026-11-02 stalled-task loop: a document-writing task whose descriptive sentences cite code (HUB0125 1/2, HUB0002 2/2) --------------------------------------
const AUDIT_TASK = 'Create docs/audit-batch-write-bypass-2026-10-02.md. It must contain a markdown table with the exact columns file, function, write target, verdict, with a row for src/product-spec-to-hub.js / fileHub() (verdict CONFIRMED bypass). Include an explicit sentence stating the single-task throttle in task-sources.js does not cover batch fan-out.';

test('docs-only: a task that creates one document and only CITES code in descriptive sentences is not blocked for a docs-only diff', () => {
  const t = adhoc(AUDIT_TASK);
  assert.equal(adhocDiffSubstanceProblem(t, createDiff('docs/audit-batch-write-bypass-2026-10-02.md')), null);
});

test('docs-only: the same task still blocks when the diff creates a different document than the one declared', () => {
  const t = adhoc(AUDIT_TASK);
  assert.equal(adhocDiffSubstanceProblem(t, createDiff('docs/something-else.md')).code, 'docs-only');
});

test('docs-only: a created-document task that also asks, in an imperative sentence, to change code in src/a.js still blocks a docs-only diff', () => {
  const t = adhoc(`${AUDIT_TASK} Rename the helper in src/a.js.`);
  assert.equal(adhocDiffSubstanceProblem(t, createDiff('docs/audit-batch-write-bypass-2026-10-02.md')).code, 'docs-only');
});

test('docs-only: a created-document task whose declared targets include a code file is not exempted', () => {
  const t = adhoc(`${AUDIT_TASK}\nFiles: docs/audit-batch-write-bypass-2026-10-02.md, src/product-spec-to-hub.js`);
  assert.equal(adhocDiffSubstanceProblem(t, createDiff('docs/audit-batch-write-bypass-2026-10-02.md')).code, 'docs-only');
});

// HUB0340 4/4: comprehensive test coverage for docs-only gate acceptance criteria
test('docs-only gate AC1: README-only task with README-only diff passes', () => {
  const t = adhoc('Update the README to clarify the installation prerequisites for the Python runtime.');
  const p = adhocDiffSubstanceProblem(t, editDiff('README.md'));
  assert.equal(p, null, 'a task asking only to update README with a README-only diff must pass');
});

test('docs-only gate AC2: runbook-only task with runbook-only diff passes', () => {
  const t = adhoc('Update the runbook under docs/runbook.md to document the new retry policy.');
  const p = adhocDiffSubstanceProblem(t, editDiff('docs/runbook.md'));
  assert.equal(p, null, 'a task asking only to update a runbook with a runbook-only diff must pass');
});

test('docs-only gate AC3: code-change task with docs-only diff is rejected', () => {
  const t = adhoc('Implement the new task source in src/task-sources.js to support the GitHub integration.');
  const p = adhocDiffSubstanceProblem(t, createDiff('docs/adr/0042-task-source.md'));
  assert.equal(p.code, 'docs-only', 'a code task with only a docs diff must be rejected with docs-only');
  assert.match(p.retryFeedback, /only created\/edited documentation/);
});

test('docs-only gate AC4: mixed code+docs task with docs-only diff is rejected', () => {
  const t = adhoc('Implement the new endpoint in src/api/routes.js and write an ADR in docs/adr/ explaining the design.');
  const p = adhocDiffSubstanceProblem(t, createDiff('docs/adr/0043-endpoint-design.md'));
  assert.equal(p.code, 'docs-only', 'a mixed task with only a docs diff must be rejected with docs-only');
  assert.match(p.retryFeedback, /only created\/edited documentation/);
});

test('docs-only gate AC5: code+docs in same sentence with docs-only diff is rejected', () => {
  const t = adhoc('Implement the new helper in src/utils.js and document it in the API reference.');
  const p = adhocDiffSubstanceProblem(t, createDiff('docs/api-reference.md'));
  assert.equal(p.code, 'docs-only', 'a task mentioning both code and docs in the same sentence with only a docs diff must be rejected');
  assert.match(p.retryFeedback, /only created\/edited documentation/);
});

// --- gate-override wiring (HUB0453 1/2) ---
const overrideEntry = (gate) => ({ gate, reason: 'owner approved', by: 'owner', at: '2026-11-15T00:00:00.000Z' });
const overrideEvents = (t) => (t.history || []).filter((h) => h.stage === 'gate-override').map((h) => JSON.parse(h.detail));
const FORBIDDEN_TEXT = 'Do not touch src/protected.js. Update the handler in src/other.js.';
const forbiddenAndDeleteDiff = () => editDiff('src/protected.js') + deleteDiff('src/core.js');

test('gate-override: forbidden-path override does not suppress a substance finding', () => {
  const t = { ...adhoc(FORBIDDEN_TEXT), gateOverrides: [overrideEntry('forbidden-path')] };
  const p = adhocDiffSubstanceProblem(t, forbiddenAndDeleteDiff());
  assert.ok(p, 'substance problem must still be reported');
  assert.equal(p.code, 'unrequested-delete');
});

test('gate-override: control -- no override keeps the forbidden-path result', () => {
  const t = adhoc(FORBIDDEN_TEXT);
  const p = adhocDiffSubstanceProblem(t, forbiddenAndDeleteDiff());
  assert.equal(p.code, 'forbidden-path');
  assert.equal(overrideEvents(t).length, 0);
});

test('gate-override: audit event carries entry fields and suppressed paths', () => {
  const t = { ...adhoc(FORBIDDEN_TEXT), gateOverrides: [overrideEntry('forbidden-path')] };
  adhocDiffSubstanceProblem(t, forbiddenAndDeleteDiff());
  const ev = overrideEvents(t);
  assert.equal(ev.length, 1);
  assert.equal(ev[0].gate, 'forbidden-path');
  assert.equal(ev[0].reason, 'owner approved');
  assert.equal(ev[0].by, 'owner');
  assert.equal(ev[0].at, '2026-11-15T00:00:00.000Z');
  assert.deepEqual(ev[0].suppressed, ['src/protected.js']);
});

test('gate-override: a matching override that suppresses nothing is still audited', () => {
  const t = { ...adhoc(FORBIDDEN_TEXT), gateOverrides: [overrideEntry('docs-only')] };
  assert.equal(adhocDiffSubstanceProblem(t, editDiff('src/other.js')), null);
  const ev = overrideEvents(t);
  assert.equal(ev.length, 1);
  assert.equal(ev[0].gate, 'docs-only');
  assert.deepEqual(ev[0].suppressed, []);
});

test('gate-override: forbidden-path override with a substance failure suppresses the path and still reports substance', () => {
  const t = { ...adhoc(FORBIDDEN_TEXT), gateOverrides: [overrideEntry('forbidden-path')] };
  const p = adhocDiffSubstanceProblem(t, forbiddenAndDeleteDiff());
  assert.ok(p, 'substance problem must still be reported');
  assert.notEqual(p.code, 'forbidden-path');
  const ev = overrideEvents(t);
  assert.equal(ev.length, 1);
  assert.deepEqual(ev[0].suppressed, ['src/protected.js']);
});

test('gate-override: docs-only override on a real-code diff does not hide the real substance failure', () => {
  const t = { ...adhoc(FORBIDDEN_TEXT), gateOverrides: [overrideEntry('docs-only')] };
  const p = adhocDiffSubstanceProblem(t, editDiff('src/other.js') + deleteDiff('src/core.js'));
  assert.ok(p, 'real substance failure must still block');
  assert.equal(p.code, 'unrequested-delete');
  assert.equal(overrideEvents(t).filter((e) => e.gate === 'docs-only').length, 0);
});

test('gate-override: docs-only override suppresses the docs-only finding and records the doc path', () => {
  const raw = 'Implement the new task source in src/task-sources.js to support the GitHub integration.';
  const t = { ...adhoc(raw), gateOverrides: [overrideEntry('docs-only')] };
  const p = adhocDiffSubstanceProblem(t, createDiff('docs/adr/0042-task-source.md'));
  assert.equal(p, null);
  const ev = overrideEvents(t);
  assert.equal(ev.length, 1);
  assert.equal(ev[0].gate, 'docs-only');
  assert.deepEqual(ev[0].suppressed, ['docs/adr/0042-task-source.md']);
});

test('gate-override: with no gateOverrides the docs-only result matches the pre-change result', () => {
  const raw = 'Implement the new task source in src/task-sources.js to support the GitHub integration.';
  const diff = createDiff('docs/adr/0042-task-source.md');
  const plain = adhoc(raw);
  const empty = { ...adhoc(raw), gateOverrides: [] };
  const p1 = adhocDiffSubstanceProblem(plain, diff);
  const p2 = adhocDiffSubstanceProblem(empty, diff);
  assert.equal(p1.code, 'docs-only');
  assert.deepEqual(p2, p1);
  assert.equal(overrideEvents(empty).length, 0);
});

test('gate-override: a docs-only override does not suppress a forbidden-path finding', () => {
  const t = { ...adhoc(FORBIDDEN_TEXT), gateOverrides: [overrideEntry('docs-only')] };
  const p = adhocDiffSubstanceProblem(t, editDiff('src/protected.js'));
  assert.equal(p.code, 'forbidden-path');
});

// 2026-12-04 (adhoc-ff-3-3b-3b-cleanup-entry-on-task-state-change-1796383549307, blocked on `diff touches scripts/local-worker.sh (matches forbidden
// "scripts/local-worker.sh") -- the task explicitly says not to`): the task body opens "In scripts/local-worker.sh, when task moves ...:" and puts its edit
// verb in the list after the colon; the lane's own plan caution about ONE block of that file ("Do not touch the 3a claim block at scripts/local-worker.sh:1104")
// then banned the whole file.
const COLON_LIST_TEXT = [
  'Repo: agent-manager.',
  '',
  'In scripts/local-worker.sh, when task moves to review/done/blocked:',
  '- Remove its entry from dispatch queue (if present) using writeQueue with filtered entries',
  '- Trigger: Task state change event (when task moves stage)',
].join('\n');
const COLON_LIST_PLAN = '1. Add the cleanup after the stage move.\nDo not touch the 3a claim block at `scripts/local-worker.sh:1104`.';

test('extractDeclaredTargets: a leading "In <path>, ...:" clause whose edit verb is in the list after the colon names the target', () => {
  const t = { ...adhoc(COLON_LIST_TEXT, COLON_LIST_PLAN), title: 'FF-3/3b 3b: Cleanup entry on task state change' };
  assert.ok(extractDeclaredTargets(t, COLON_LIST_PLAN).includes('scripts/local-worker.sh'));
});

test('forbidden-path: a plan caution about one block of the task body\'s own "In <path>, ...:" target does not ban the file', () => {
  const t = { ...adhoc(COLON_LIST_TEXT, COLON_LIST_PLAN), title: 'FF-3/3b 3b: Cleanup entry on task state change' };
  assert.equal(adhocDiffSubstanceProblem(t, editDiff('scripts/local-worker.sh')), null);
});

test('forbidden-path: "Edit src/a.js. Do not touch src/b.js" still blocks a diff on src/b.js', () => {
  const t = adhoc('Edit src/a.js. Do not touch src/b.js.');
  const p = adhocDiffSubstanceProblem(t, editDiff('src/b.js'));
  assert.equal(p && p.code, 'forbidden-path');
  assert.match(p.reason, /src\/b\.js/);
});

test('extractDeclaredTargets: the colon-list rule stays narrow -- no list, a restriction-only list, or a verb outside the list adds nothing', () => {
  const isTarget = (raw) => extractDeclaredTargets(adhoc(raw), '').includes('scripts/x.sh');
  assert.ok(!isTarget('In scripts/x.sh, when task moves:\n- Do not remove the claim block'), 'a list item that is a restriction never supplies the verb');
  assert.ok(!isTarget('In scripts/x.sh, when task moves:\nThe queue is described in the docs. Remove nothing.'), 'only list items directly after the colon count');
  assert.ok(!isTarget('In scripts/x.sh, when task moves:\n- Trigger: a task stage event'), 'a list with no edit verb adds nothing');
  assert.ok(isTarget('In scripts/x.sh, when task moves:\n- Trigger: on change\n- Remove its entry'), 'a later item in the same list supplies the verb');
  assert.ok(!isTarget('In scripts/x.sh, when task moves:\nA note about the queue.\n- Remove its entry'), 'a list that starts after a plain line is not the colon clause\'s list');
  assert.ok(!isTarget('In scripts/x.sh, when task moves.\n- Remove its entry'), 'without the colon the next list is not read');
});

// 2026-12-24, chat plugin task ...-1798068430022: a python task whose run names two test modules, one created by the diff and one already on master.
// The status count (40) covers both modules, so it is not comparable to the diff's 22 added defs.
const defsDiff = (p, n) => createDiff(p) + Array.from({ length: n }, (_, i) => `+def test_case_${i}(self):\n`).join('');
const grillRawText = 'Add the grill round tests in python/test_cletus_grill_round.py. Run python3 -m unittest test_cletus_grill_round test_cletus_grill_store to confirm.';

test('false-test-count: a unittest run naming a module already on master does not refuse a status claim', () => {
  const t = adhoc(grillRawText);
  assert.equal(adhocDiffSubstanceProblem(t, defsDiff('python/test_cletus_grill_round.py', 22), 'All 40 tests pass OK.'), null);
});

test('false-test-count: a status claim whose command names only the created test file is still refused', () => {
  const t = adhoc('Add the grill round tests in python/test_cletus_grill_round.py. Run python3 -m unittest test_cletus_grill_round to confirm.');
  const p = adhocDiffSubstanceProblem(t, defsDiff('python/test_cletus_grill_round.py', 22), 'All 40 tests pass OK.');
  assert.equal(p.code, 'false-test-count-claim');
  assert.match(p.reason, /40 tests/);
});

test('false-test-count: an N tests added claim above the diff count is still refused', () => {
  const t = adhoc(grillRawText);
  const p = adhocDiffSubstanceProblem(t, defsDiff('python/test_cletus_grill_round.py', 22), '30 tests added.');
  assert.equal(p.code, 'false-test-count-claim');
  assert.match(p.reason, /claims 30 tests/);
});
