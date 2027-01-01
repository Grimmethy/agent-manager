'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');

const { resolveAcceptanceCriteria, parseAcceptanceBlock, parseCriteriaBlock, detectContradictoryLiteralAcceptance, declaredEditFiles, dropSingleFileScopeContradictions, applyWholeSuiteFilter } = require('./acceptance-criteria.js');
const { COVERING_TESTS_CRITERION } = require('./lib/whole-suite-criteria.js');
const { runAcceptanceCommand } = require('./acceptance-command-gate.js');

test('applyWholeSuiteFilter: a whole-suite criterion in a task that does not ask for the whole suite is replaced', () => {
  const r = applyWholeSuiteFilter(['The full existing test suite passes after the change.'], { rawText: 'Edit src/x.js.' });
  assert.deepEqual(r.criteria, [COVERING_TESTS_CRITERION]);
  assert.equal(r.replaced.length, 1);
});

test('applyWholeSuiteFilter: the same criterion is kept when the task asks for the whole suite', () => {
  const c = ['The full existing test suite passes after the change.'];
  const r = applyWholeSuiteFilter(c, { rawText: 'Edit src/x.js, then run the whole suite before merging.' });
  assert.deepEqual(r.criteria, c);
  assert.deepEqual(r.replaced, []);
});

test('applyWholeSuiteFilter: a criterion naming a test file is kept in both cases', () => {
  const c = ['`node --test src/x.test.js` passes'];
  assert.deepEqual(applyWholeSuiteFilter(c, { rawText: 'Edit src/x.js.' }).criteria, c);
  assert.deepEqual(applyWholeSuiteFilter(c, { rawText: 'Run the whole suite.' }).criteria, c);
});

test('resolveAcceptanceCriteria: a whole-suite plan criterion is kept when the task text itself asks for the whole suite (the task promptContext is what gets read)', () => {
  const task = {
    promptContext: { rawText: 'Edit src/x.js, then run the whole suite before merging.' },
    planResponse: '1. edit\n\nCRITERIA:\n- The full existing test suite passes after the change.',
  };
  const r = resolveAcceptanceCriteria(task);
  assert.deepEqual(r.criteria, ['The full existing test suite passes after the change.']);
  assert.equal(r.scopeDropped, undefined);
});

test('resolveAcceptanceCriteria: the same whole-suite plan criterion is swapped for the covering-tests criterion when the task text does not ask for the whole suite', () => {
  const task = {
    promptContext: { rawText: 'Edit src/x.js.' },
    planResponse: '1. edit\n\nCRITERIA:\n- The full existing test suite passes after the change.',
  };
  const r = resolveAcceptanceCriteria(task);
  assert.deepEqual(r.criteria, [COVERING_TESTS_CRITERION]);
});

test('resolveAcceptanceCriteria: a plan criterion naming a file outside a "Change nothing else" closed list is dropped and recorded', () => {
  const task = {
    promptContext: { rawText: 'Change nothing else. Edit src/x.js and run `node --test src/x.test.js`.' },
    planResponse: '1. edit\n\nCRITERIA:\n- `src/x.js` contains foo\n- `src/other.js` has bar',
  };
  const r = resolveAcceptanceCriteria(task);
  assert.deepEqual(r.criteria, ['`src/x.js` contains foo']);
  assert.deepEqual(r.scopeDropped, [{ criterion: '`src/other.js` has bar', rule: 'closed file list (task text)' }]);
});

test('resolveAcceptanceCriteria: git show | git apply -- a plan criterion naming a file absent from the ref diff is dropped, one in the diff is kept', () => {
  const task = {
    promptContext: { rawText: 'Apply the change with `git show abc123 | git apply`. Also src/y.js gets a note.' },
    planResponse: '1. apply\n\nCRITERIA:\n- `src/y.js` has foo\n- `src/z.js` has bar\n- no file named here',
  };
  const r = resolveAcceptanceCriteria(task, { refFiles: () => ['src/y.js'] });
  assert.deepEqual(r.criteria, ['`src/y.js` has foo', 'no file named here']);
  assert.deepEqual(r.scopeDropped, [{ criterion: '`src/z.js` has bar', rule: 'diff of abc123' }]);
});

test('resolveAcceptanceCriteria: git show | git apply -- a file named in the task text but not in the ref is kept (2026-12-26, task 1798244486930)', () => {
  const task = {
    promptContext: { rawText: 'Apply the change with `git show abc123 | git apply`. Also run `node --test src/branch-defect-readmit-sweep.test.js` to verify.' },
    planResponse: '1. apply\n\nCRITERIA:\n- `src/branch-defect-readmit-sweep.test.js` passes\n- `src/phantom.js` has bar',
  };
  const r = resolveAcceptanceCriteria(task, { refFiles: () => ['src/real.js'] });
  assert.deepEqual(r.criteria, ['`src/branch-defect-readmit-sweep.test.js` passes']);
  assert.deepEqual(r.scopeDropped, [{ criterion: '`src/phantom.js` has bar', rule: 'diff of abc123' }]);
});

test('resolveAcceptanceCriteria: git show | git apply -- a file named in neither the task text nor the ref is dropped', () => {
  const task = {
    promptContext: { rawText: 'Apply the change with `git show abc123 | git apply`.' },
    planResponse: '1. apply\n\nCRITERIA:\n- `src/phantom.js` has foo\n- `src/also-phantom.js` has bar',
  };
  const r = resolveAcceptanceCriteria(task, { refFiles: () => ['src/real.js'] });
  assert.deepEqual(r.criteria, []);
  assert.equal(r.scopeDropped.length, 2);
  assert.deepEqual(r.scopeDropped.map((d) => d.rule), ['diff of abc123', 'diff of abc123']);
});

test('resolveAcceptanceCriteria: a list written on the task is never scope-dropped', () => {
  const task = {
    promptContext: { rawText: 'Change nothing else. Edit src/x.js.', acceptanceCriteria: ['`src/other.js` has foo'] },
  };
  assert.deepEqual(resolveAcceptanceCriteria(task), { criteria: ['`src/other.js` has foo'], source: 'promptContext', afterMergeChecks: [] });
});

test('resolveAcceptanceCriteria: when every plan criterion is dropped, the task test command is the acceptance line', () => {
  const task = {
    promptContext: { rawText: 'Change nothing else. Edit src/x.js. Run `node --test src/x.test.js`.' },
    planResponse: '1. edit\n\nCRITERIA:\n- `src/other.js` has foo',
  };
  const r = resolveAcceptanceCriteria(task);
  assert.deepEqual(r.criteria, ['`node --test src/x.test.js` passes']);
  assert.equal(r.source, 'plan-derived');
});

test('resolveAcceptanceCriteria: a promptContext list is no longer capped at 8 criteria, and a long line with no break point is kept whole', () => {
  const many = Array.from({ length: 11 }, (_, i) => 'c' + i + ' passes');
  const r = resolveAcceptanceCriteria({ promptContext: { acceptanceCriteria: many } });
  assert.deepEqual(r.criteria, many);
  const r2 = resolveAcceptanceCriteria({ promptContext: { acceptanceCriteria: ['x'.repeat(300), 'y'.repeat(240)] } });
  assert.equal(r2.criteria[0], 'x'.repeat(300));
  assert.equal(r2.criteria[1], 'y'.repeat(240));
});

test('resolveAcceptanceCriteria: promptContext array', () => {
  const r = resolveAcceptanceCriteria({ promptContext: { acceptanceCriteria: ['x passes', 'y is 200'] } });
  assert.deepEqual(r, { criteria: ['x passes', 'y is 200'], source: 'promptContext', afterMergeChecks: [] });
});

test('resolveAcceptanceCriteria: promptContext newline string, bullet-stripped', () => {
  const r = resolveAcceptanceCriteria({ promptContext: { acceptanceCriteria: '- a\n- b\n1. c' } });
  assert.deepEqual(r.criteria, ['a', 'b', 'c']);
  assert.equal(r.source, 'promptContext');
});

test('resolveAcceptanceCriteria: falls back to a trailing CRITERIA: block in the plan', () => {
  const plan = '1. do a thing\n2. do another\n\nCRITERIA:\n- pytest test_x passes\n- GET /api/y returns 200';
  const r = resolveAcceptanceCriteria({ planResponse: plan });
  assert.deepEqual(r.criteria, ['pytest test_x passes', 'GET /api/y returns 200']);
  assert.equal(r.source, 'plan-derived');
});

test('resolveAcceptanceCriteria: none -> empty + null source', () => {
  assert.deepEqual(resolveAcceptanceCriteria({ planResponse: '1. just a plan' }), { criteria: [], source: null, afterMergeChecks: [] });
});

test('resolveAcceptanceCriteria: AFTER MERGE line is returned as afterMergeChecks, not as a criterion', () => {
  const plan = '1. edit\n\nCRITERIA:\n- first criterion\n- second criterion\n- AFTER MERGE: open the page in a browser';
  const r = resolveAcceptanceCriteria({ promptContext: {}, planResponse: plan });
  assert.equal(r.criteria.length, 2);
  assert.deepEqual(r.afterMergeChecks, ['open the page in a browser']);
});

test('parseCriteriaBlock: stops at a blank line after the bullets', () => {
  const r = parseCriteriaBlock('CRITERIA:\n- one\n- two\n\nunrelated trailing prose');
  assert.deepEqual(r, ['one', 'two']);
});

// AFTER MERGE lines (2026-12-22, SAW): the plan prompt tells the model to put checks
// that need a browser / live service / network on a separate line starting with the
// literal "AFTER MERGE:"; the parser must not treat those as criteria.
test('parseCriteriaBlock: AFTER MERGE lines are not read as criteria', () => {
  const plan = '1. do a thing\n2. do another\n\nCRITERIA:\n- first criterion\n- second criterion\n- third criterion\n- AFTER MERGE: open in browser to verify layout';
  const r = parseCriteriaBlock(plan);
  assert.deepEqual(r, ['first criterion', 'second criterion', 'third criterion']);
  for (const c of r) {
    assert.doesNotMatch(c, /AFTER MERGE/);
  }
});

test('parseAcceptanceBlock: three-part lines, PASS/FAIL detection', () => {
  const s = 'summary\n\nAcceptance:\n1. x passes -- ran pytest -- PASS (3 passed)\n2. y is 200 -- curl localhost -- FAIL got 500\n- z exists -- ls -- could not check -- no shell';
  const r = parseAcceptanceBlock(s);
  assert.equal(r.length, 3);
  assert.equal(r[0].pass, true);
  assert.equal(r[1].pass, false);
  assert.equal(r[2].pass, false);
  assert.equal(r[0].check, 'ran pytest');
});

test('parseAcceptanceBlock: absent block -> []', () => {
  assert.deepEqual(parseAcceptanceBlock('RESOLUTION: implemented\ndid the thing'), []);
});

// Zero-failure phrasing (2026-09-27, brain-dump bd-1790466365857): the plain \bFAIL\b
// search used to read the literal word "fail" inside an otherwise-passing "0 fail" or
// "# fail 0" as a real failure signal.
test('parseAcceptanceBlock: "0 fail" phrasing (the originally reported incident) still registers PASS', () => {
  const s = 'summary\n\nAcceptance:\n1. tests pass -- ran suite -- PASSED (179 pass, 1 skip, 0 fail, identical to baseline)';
  const r = parseAcceptanceBlock(s);
  assert.equal(r[0].pass, true);
});

test('parseAcceptanceBlock: "# fail 0" phrasing (the dominant real-world shape, Node\'s own TAP summary line) still registers PASS', () => {
  const s = 'summary\n\nAcceptance:\n1. tests pass -- ran node --test -- PASS: `# pass 24 / # fail 0`, exitCode 0';
  const r = parseAcceptanceBlock(s);
  assert.equal(r[0].pass, true);
});

test('parseAcceptanceBlock: a genuine NON-ZERO failure count is not masked -- proves this is not a blanket "ignore fail near a digit" fix', () => {
  const withPrefix = 'summary\n\nAcceptance:\n1. tests pass -- ran node --test -- PASS: `# pass 22 / # fail 3`, exitCode 1';
  assert.equal(parseAcceptanceBlock(withPrefix)[0].pass, false);
  const proseCount = 'summary\n\nAcceptance:\n1. tests pass -- ran suite -- 5 tests, 2 fail, needs fixing';
  assert.equal(parseAcceptanceBlock(proseCount)[0].pass, false);
});

test('parseAcceptanceBlock: real production counter-example, PASS not at the start of the result -- proves a start-anchored fix would have been wrong', () => {
  const s = 'summary\n\nAcceptance:\n1. code compiles -- py_compile -- COMPILE-OK -- PASS';
  const r = parseAcceptanceBlock(s);
  assert.equal(r[0].pass, true);
});

test('runAcceptanceCommand: empty command -> ok, no checks', () => {
  assert.deepEqual(runAcceptanceCommand({ repoRoot: '/x', command: '  ' }), { ok: true, checks: [] });
});

test('runAcceptanceCommand: success via injected exec', () => {
  const exec = () => 'all good\n';
  const r = runAcceptanceCommand({ repoRoot: '/x', command: 'true', exec });
  assert.equal(r.ok, true);
  assert.equal(r.checks[0].status, 'pass');
});

test('runAcceptanceCommand: failure via injected exec that throws', () => {
  const exec = () => { const e = new Error('exit 1'); e.stderr = 'AssertionError: 500 != 200'; throw e; };
  const r = runAcceptanceCommand({ repoRoot: '/x', command: 'pytest', exec });
  assert.equal(r.ok, false);
  assert.equal(r.checks[0].status, 'fail');
  assert.match(r.checks[0].detail, /AssertionError/);
});

// --- detectContradictoryLiteralAcceptance (2026-09-15, brain-dump bd-1789433484492,
// "pipeline hardening 5/5") -- root-caused live against system-report.js's
// LESSONS-LEARNED comment task, which burned 3 real automated attempts before a human
// caught that its own acceptance check was unsatisfiable by construction. -------------

test('detectContradictoryLiteralAcceptance: the real incident text (required phrase spans a line boundary in the mandated literal)', () => {
  const rawText = "Insert exactly this text (as // comments): '// LESSONS-LEARNED CONSTRAINT:' '//   All findings file into the SAME' '//   vault, under Lessons/. Do NOT create a' '//   parallel store, sidecar DB, or separate index.' Verify the string 'Do NOT create a parallel store' appears in the header block.";
  const result = detectContradictoryLiteralAcceptance({ promptContext: { rawText } });
  assert.ok(result, 'must detect the contradiction');
  assert.equal(result.contradictory, true);
  assert.equal(result.requiredPhrase, 'Do NOT create a parallel store');
  assert.match(result.reason, /line boundary/);
});

test('detectContradictoryLiteralAcceptance: null when the required phrase fits on one line of the mandated literal', () => {
  const rawText = "Insert exactly this text: '// LESSONS-LEARNED CONSTRAINT:' '// All findings go to the SAME vault.' '// Do NOT create a parallel store.' '// See the concept note.' Verify the string 'Do NOT create a parallel store' appears in the header.";
  assert.equal(detectContradictoryLiteralAcceptance({ promptContext: { rawText } }), null);
});

test('detectContradictoryLiteralAcceptance: null when there is no literal-line cluster at all (an ordinary task)', () => {
  const rawText = "In src/foo.js, add a guard that returns early when 'input' is empty. Verify with node --test src/foo.test.js.";
  assert.equal(detectContradictoryLiteralAcceptance({ promptContext: { rawText } }), null);
});

test('detectContradictoryLiteralAcceptance: null when there is a literal-line cluster but no verify/grep clause', () => {
  const rawText = "Insert exactly this text: '// line one' '// line two' '// line three' at the top of the file.";
  assert.equal(detectContradictoryLiteralAcceptance({ promptContext: { rawText } }), null);
});

test('detectContradictoryLiteralAcceptance: null on a task with no promptContext/rawText at all', () => {
  assert.equal(detectContradictoryLiteralAcceptance({}), null);
  assert.equal(detectContradictoryLiteralAcceptance(null), null);
});

test('detectContradictoryLiteralAcceptance: only 2 quoted segments (below the cluster minimum) is not flagged even if it would otherwise match', () => {
  const rawText = "Insert: '// Do NOT create a' '// parallel store here.' Verify the string 'Do NOT create a parallel store' appears.";
  assert.equal(detectContradictoryLiteralAcceptance({ promptContext: { rawText } }), null);
});

// --- dropSingleFileScopeContradictions (2026-09-15) -- root-caused live on
// adhoc-add-getsecondbraindir-and-requiresecondbraindir-helpers-to-config-js-with-tests:
// the task's own rawText names two edit-target files (src/config.js and
// src/config.test.js), but the plan pass's own CRITERIA: block asserted a single-file-
// only scope, contradicting the very same task -- burned 6 draft attempts before a
// human caught it. -----------------------------------------------------------------

test('declaredEditFiles: picks up files named anywhere in the prose, not just the title', () => {
  const rawText = 'In src/config.js, add a helper. Also, in src/config.test.js, add tests for it.';
  assert.deepEqual(declaredEditFiles(rawText), ['src/config.js', 'src/config.test.js']);
});

test('declaredEditFiles: a file named only inside a "do not touch" clause is excluded', () => {
  const rawText = 'Edit src/foo.js to add the helper. Do not touch src/bar.js.';
  assert.deepEqual(declaredEditFiles(rawText), ['src/foo.js']);
});

test('dropSingleFileScopeContradictions: drops a single-file-scope criterion when the task itself declares 2+ edit targets', () => {
  const task = { promptContext: { rawText: 'In src/config.js, add a helper. Also, in src/config.test.js, add tests for it.' } };
  const criteria = ['requireSecondBrainDir throws when unset', 'Only src/config.js is modified -- src/config.test.js must not appear'];
  assert.deepEqual(dropSingleFileScopeContradictions(task, criteria), ['requireSecondBrainDir throws when unset']);
});

test('dropSingleFileScopeContradictions: the real incident phrasing ("no other paths" / "does not appear", not "only"/"must not")', () => {
  const task = { promptContext: { rawText: 'In src/config.js, add getSecondBrainDir. Also, in src/config.test.js, add tests for it.' } };
  const criteria = [
    '`git diff --name-only` outputs exactly `src/config.js` (one line, no other paths). `src/config.test.js` does not appear.',
    '`src/config.js` contains top-level `function getSecondBrainDir()`.',
  ];
  assert.deepEqual(dropSingleFileScopeContradictions(task, criteria), ['`src/config.js` contains top-level `function getSecondBrainDir()`.']);
});

test('dropSingleFileScopeContradictions: keeps the criterion when the task only names one file', () => {
  const task = { promptContext: { rawText: 'In src/config.js, add a helper function.' } };
  const criteria = ['Only src/config.js is modified'];
  assert.deepEqual(dropSingleFileScopeContradictions(task, criteria), criteria);
});

test('resolveAcceptanceCriteria: strips a plan-derived criterion that contradicts the task\'s own multi-file scope', () => {
  const task = {
    promptContext: { rawText: 'In src/config.js, add getSecondBrainDir. Also, in src/config.test.js, add tests for it.' },
    planResponse: 'plan text\n\nCRITERIA:\n- getSecondBrainDir returns null when unset\n- Only src/config.js is modified, src/config.test.js must not appear',
  };
  const r = resolveAcceptanceCriteria(task);
  assert.deepEqual(r.criteria, ['getSecondBrainDir returns null when unset']);
  assert.equal(r.source, 'plan-derived');
});

// 2026-09-19 (PF-Client-Portal): a plan-derived CRITERIA block asked for "git log --oneline master contains
// a commit whose subject ...", "merged to master" and "the throwaway branch is deleted" -- history outcomes a
// drafting sandbox (shared git dir mounted read-only) can never produce, so a correct draft failed acceptance.
test('resolveAcceptanceCriteria drops criteria that depend on git history written by a commit/merge/branch', () => {
  const { resolveAcceptanceCriteria } = require('./acceptance-criteria.js');
  const plan = [
    '## PLAN', '1. Edit the file.', '',
    'CRITERIA:',
    '- `.env.tower.example` contains a comment stating six Prices',
    '- `git log --oneline master` contains a commit whose subject is exactly `fix(env.example): x`',
    '- The change is merged to master',
    '- `grep -c STRIPE_PRICE_ .env.tower.example` returns 6',
  ].join('\n');
  const { criteria, source } = resolveAcceptanceCriteria({ promptContext: {}, planResponse: plan });
  assert.equal(source, 'plan-derived');
  assert.deepEqual(criteria, ['`.env.tower.example` contains a comment stating six Prices', '`grep -c STRIPE_PRICE_ .env.tower.example` returns 6']);
  const fromCtx = resolveAcceptanceCriteria({ promptContext: { acceptanceCriteria: ['File X updated', 'Merged into main'] } });
  assert.deepEqual(fromCtx.criteria, ['File X updated']);
});

// Python test commands follow what the repo really has (pytest by habit -> unittest when pytest is not declared or used).
function withTempRepo(setup, fn) {
  const fs = require('fs');
  const os = require('os');
  const path = require('path');
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'ac-py-'));
  try {
    fs.mkdirSync(path.join(root, 'tests'), { recursive: true });
    setup({ fs, path, root });
    fn(root);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
}
const withVenv = ({ fs, path, root }) => {
  fs.mkdirSync(path.join(root, '.venv', 'bin'), { recursive: true });
  fs.writeFileSync(path.join(root, '.venv', 'bin', 'python'), '');
};
const taskWith = (...criteria) => ({ promptContext: { acceptanceCriteria: criteria } });

test('resolveAcceptanceCriteria: pytest criterion becomes unittest via .venv/bin/python when pytest is not declared', () => {
  withTempRepo(withVenv, (root) => {
    const r = resolveAcceptanceCriteria(taskWith('`python -m pytest tests/test_a.py` passes', '`pytest tests/test_a.py` passes'), { repoRoot: root });
    assert.deepEqual(r.criteria, ['`.venv/bin/python -m unittest tests/test_a.py` passes', '`.venv/bin/python -m unittest tests/test_a.py` passes']);
  });
});

test('resolveAcceptanceCriteria: no .venv -> python3 -m unittest', () => {
  withTempRepo(() => {}, (root) => {
    const r = resolveAcceptanceCriteria(taskWith('`python3 -m pytest tests/test_a.py` passes'), { repoRoot: root });
    assert.deepEqual(r.criteria, ['`python3 -m unittest tests/test_a.py` passes']);
  });
});

test('resolveAcceptanceCriteria: plain python3 -m unittest uses the .venv when the repo has one', () => {
  withTempRepo(withVenv, (root) => {
    const r = resolveAcceptanceCriteria(taskWith('`python3 -m unittest tests/test_a.py` passes'), { repoRoot: root });
    assert.deepEqual(r.criteria, ['`.venv/bin/python -m unittest tests/test_a.py` passes']);
  });
  withTempRepo(() => {}, (root) => {
    const r = resolveAcceptanceCriteria(taskWith('`python3 -m unittest tests/test_a.py` passes'), { repoRoot: root });
    assert.deepEqual(r.criteria, ['`python3 -m unittest tests/test_a.py` passes']);
  });
});

test('resolveAcceptanceCriteria: a repo that declares pytest keeps its pytest criterion', () => {
  withTempRepo((ctx) => { withVenv(ctx); ctx.fs.writeFileSync(ctx.path.join(ctx.root, 'requirements.txt'), 'flask\npytest\n'); }, (root) => {
    const r = resolveAcceptanceCriteria(taskWith('`python -m pytest tests/test_a.py` passes'), { repoRoot: root });
    assert.deepEqual(r.criteria, ['`python -m pytest tests/test_a.py` passes']);
  });
});

test('resolveAcceptanceCriteria: a sentence that only mentions pytest, or a flagged pytest command, is unchanged', () => {
  withTempRepo(withVenv, (root) => {
    const input = ['pytest is not available here, so use the unittest style', '`pytest -k foo tests/test_a.py` passes', '`pytest` passes'];
    const r = resolveAcceptanceCriteria(taskWith(...input), { repoRoot: root });
    assert.deepEqual(r.criteria, input);
  });
});

test('resolveAcceptanceCriteria: unknown or unreadable repo root leaves the criterion as it was', () => {
  const c = '`python -m pytest tests/test_a.py` passes';
  assert.deepEqual(resolveAcceptanceCriteria(taskWith(c)).criteria, [c]);
  assert.deepEqual(resolveAcceptanceCriteria(taskWith(c), { repoRoot: 'no-such-dir-ac-py-xyz' }).criteria, [c]);
});
