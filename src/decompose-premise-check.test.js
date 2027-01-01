'use strict';
require('./test-tmp-cleanup');   // removes the temp folders this file makes (src/test-tmp-cleanup.js)

const test = require('node:test');
const assert = require('node:assert/strict');
const { detectStaleDecomposePremise, resolveCitedFile, SUFFIX_MATCH_CAP } = require('./decompose-premise-check.js');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { execFileSync } = require('child_process');

// TODO(HUB0160 2/4): the HUB0135-01 rawText was NOT retrievable (read_task: "not found";
// search_tasks returns only the title). Paste the verbatim rawText here; until then the
// HUB0135-01 test below is skipped rather than run against a fabricated string.
const HUB0135_01_RAW_TEXT = null;

// --- detectStaleDecomposePremise (2026-09-15, brain-dump bd-1789433484305, "pipeline
// hardening 3/5") -- root-caused live against the real sub-task that cited src/local-
// draft.js line 2178 after decompose #226 had already shrunk that file to 1327 lines. ---

test('detects the real incident: cited line well past the file\'s current length', () => {
  const task = {
    promptContext: {
      decomposedFrom: 'parent-1',
      rawText: "In src/local-draft.js, find the two places that set task.blockedStage = 'review': (1) ~line 1651 where runGroundingCheck returns verdict 'ungrounded', and (2) ~line 2178 where postImplementCheck returns verdict 'ungrounded' or 'invalid-premise'.",
    },
  };
  const lineCountFn = () => 1327; // decompose #226's real shrunk line count
  const result = detectStaleDecomposePremise(task, { repoRoot: '/repo', lineCountFn });
  assert.ok(result, 'must detect the stale citation');
  assert.equal(result.stale, true);
  assert.equal(result.findings.length, 1, 'both overshooting line refs against the same file collapse to one finding');
  assert.equal(result.findings[0].kind, 'line-overshoot');
  assert.equal(result.findings[0].relPath, 'src/local-draft.js');
  assert.equal(result.findings[0].realLineCount, 1327);
});

test('does not fire when the task was not filed by an internal decompose (no decomposedFrom)', () => {
  const task = { promptContext: { rawText: 'In src/foo.js line 99999, fix it.' } };
  assert.equal(detectStaleDecomposePremise(task, { repoRoot: '/repo', lineCountFn: () => 10 }), null);
});

test('does not fire on a plausible citation within the overshoot slack', () => {
  const task = { promptContext: { decomposedFrom: 'p', rawText: 'In src/apply-group-a.js near line 128, wire the dedup.' } };
  assert.equal(detectStaleDecomposePremise(task, { repoRoot: '/repo', lineCountFn: () => 397 }), null);
});

test('does not fire on a citation with no line number at all -- only a checkable numeric claim is in scope', () => {
  const task = { promptContext: { decomposedFrom: 'p', rawText: 'In src/apply-group-a.js, wire the dispatch loop in.' } };
  assert.equal(detectStaleDecomposePremise(task, { repoRoot: '/repo', lineCountFn: () => 397 }), null);
});

test('flags a cited file that does not exist at all', () => {
  const task = { promptContext: { decomposedFrom: 'p', rawText: 'In src/gone-in-a-later-decompose.js line 10, fix it.' } };
  const result = detectStaleDecomposePremise(task, { repoRoot: '/repo', lineCountFn: () => null });
  assert.ok(result);
  assert.equal(result.findings[0].kind, 'missing-file');
  assert.equal(result.findings[0].relPath, 'src/gone-in-a-later-decompose.js');
});

test('associates a line reference with the nearest preceding file path, not always the first', () => {
  const task = {
    promptContext: {
      decomposedFrom: 'p',
      rawText: 'First touch src/a.js near line 10. Then touch src/b.js near line 9999.',
    },
  };
  const lineCountFn = (repoRoot, relPath) => (relPath === 'src/a.js' ? 500 : 50);
  const result = detectStaleDecomposePremise(task, { repoRoot: '/repo', lineCountFn });
  assert.ok(result, 'src/b.js:9999 is impossible given its real 50-line length');
  assert.equal(result.findings.length, 1);
  assert.equal(result.findings[0].relPath, 'src/b.js', 'the overshoot must attach to b.js, not a.js, even though a.js is named first');
});

test('two overshooting line refs against the same file collapse into one finding, not two', () => {
  const task = {
    promptContext: {
      decomposedFrom: 'p',
      rawText: 'In src/x.js: (1) line 9000 and (2) line 9500.',
    },
  };
  const result = detectStaleDecomposePremise(task, { repoRoot: '/repo', lineCountFn: () => 100 });
  assert.equal(result.findings.length, 1);
});

test('suppresses when another named file covers the cited line (HUB0181-04 shape)', () => {
  // "In src/short.js line 100, and also update src/long.js around line 50"
  // The "line 100" is nearest to src/short.js, but short.js is only 10 lines.
  // src/long.js has 100 lines and is mentioned in the same text, so the citation
  // should be attributed to it, not flagged as stale.
  const task = {
    promptContext: {
      decomposedFrom: 'p',
      rawText: 'In src/short.js line 100, and also update src/long.js around line 50',
    },
  };
  const lineCountFn = (repoRoot, relPath) => {
    if (relPath === 'src/short.js') return 10;
    if (relPath === 'src/long.js') return 100;
    return null;
  };
  const result = detectStaleDecomposePremise(task, { repoRoot: '/repo', lineCountFn });
  assert.ok(result, 'should return a result object');
  assert.equal(result.stale, false, 'no stale flag when another named file covers the line');
  assert.equal(result.findings.length, 0, 'no findings');
  assert.ok(result.suppressions.length >= 1, 'at least one suppression recorded');
  const otherCoversSupp = result.suppressions.find((s) => s.reason === 'other-named-file-covers');
  assert.ok(otherCoversSupp, 'should have an other-named-file-covers suppression');
  assert.equal(otherCoversSupp.path, 'src/long.js');
  assert.equal(otherCoversSupp.lineRef, 100);
});

test('null on a task with no promptContext/rawText at all', () => {
  assert.equal(detectStaleDecomposePremise({}, { repoRoot: '/repo', lineCountFn: () => 10 }), null);
  assert.equal(detectStaleDecomposePremise(null, { repoRoot: '/repo', lineCountFn: () => 10 }), null);
});

test('null without a repoRoot (nothing to check against)', () => {
  const task = { promptContext: { decomposedFrom: 'p', rawText: 'In src/x.js line 9000, fix it.' } };
  assert.equal(detectStaleDecomposePremise(task, { lineCountFn: () => 100 }), null);
});

// 2026-09-17, root-caused live via a real stuck task (adhoc-create-scripts-check-doc-
// link-sh-drift-guard): a decompose sub-task's promptContext.rawText carries a
// "HUMAN DESIGN DECISION (answered directly from the Needs Clarification picker,
// <ISO timestamp>):" stamp (task.py's api_task_answer_clarification/
// api_task_resolve_clarification), and the bare ISO timestamp's colons
// ("2026-09-16T23:19:11.363748+00:00") matched LINE_REF_RE's ":NN" alternative as if
// they were real line citations -- wrongly flagging a task whose text names NO real
// line reference at all, purely because of its own answer stamp.

test('a task whose ONLY "line-shaped" text is an ISO-timestamp answer stamp is not flagged -- no real line reference exists', () => {
  const task = {
    promptContext: {
      decomposedFrom: 'p',
      rawText: 'Create scripts/check-doc-link.sh (executable) that does X.\n\n'
        + 'HUMAN DESIGN DECISION (answered directly from the Needs Clarification picker, 2026-09-16T23:19:11.363748+00:00):\n'
        + 'Create it fresh exactly as specified.',
    },
  };
  // scripts/check-doc-link.sh genuinely doesn't exist yet (the task's whole point is to
  // create it) -- lineCountFn correctly returns null, but that must never be reached
  // because there is no real line reference to trigger the check at all.
  assert.equal(detectStaleDecomposePremise(task, { repoRoot: '/repo', lineCountFn: () => null }), null);
});

test('a genuine line reference elsewhere in the text still fires normally, even with an ISO-timestamp answer stamp also present', () => {
  const task = {
    promptContext: {
      decomposedFrom: 'p',
      rawText: 'In src/gone-in-a-later-decompose.js line 10, fix it.\n\n'
        + 'HUMAN DESIGN DECISION (answered directly from Chat, 2026-09-15T19:24:34.036Z):\n'
        + 'Confirmed, proceed.',
    },
  };
  const result = detectStaleDecomposePremise(task, { repoRoot: '/repo', lineCountFn: () => null });
  assert.ok(result, 'the real "line 10" citation must still be caught -- the timestamp mask must not suppress genuine line refs');
  assert.equal(result.findings[0].kind, 'missing-file');
  assert.equal(result.findings[0].relPath, 'src/gone-in-a-later-decompose.js');
});

// 2026-09-19, self-referential real incident (adhoc-guard-line-ref-re-against-bare-key-
// digits): a task whose OWN text illustrates the bug it asks to fix by quoting the example
// `num_ctx:49152` got wrongly flagged as a stale premise against src/decompose-premise-
// check.js itself (148 real lines) -- LINE_REF_RE's old bare ":NN" alternative parsed
// ":49152" as a bogus line citation with no path character required before the colon, same
// false-positive family as the ISO-timestamp case above.
test('a bare "key:digits" config-style pair (e.g. num_ctx:49152) is not mistaken for a line citation', () => {
  const task = {
    promptContext: {
      decomposedFrom: 'p',
      rawText: 'In src/decompose-premise-check.js, read the current LINE_REF_RE and, only if it still matches a bare `key:digits` phrase like `num_ctx:49152`, tighten it to require a path character before the colon (e.g. `path.js:22` still matches, `num_ctx:49152` does not).',
    },
  };
  // decompose-premise-check.js is genuinely only 148 real lines -- if ":49152" were still
  // (wrongly) read as a line citation, this would false-positive as a stale premise.
  assert.equal(detectStaleDecomposePremise(task, { repoRoot: '/repo', lineCountFn: () => 148 }), null);
});

test('a genuine bare-colon file:line citation (no "line" keyword) still fires normally', () => {
  const task = {
    promptContext: {
      decomposedFrom: 'p',
      rawText: 'Fix the bug at src/gone-in-a-later-decompose.js:10.',
    },
  };
  const result = detectStaleDecomposePremise(task, { repoRoot: '/repo', lineCountFn: () => null });
  assert.ok(result, 'a real "file.ext:NN" citation must still be caught');
  assert.equal(result.findings[0].kind, 'missing-file');
  assert.equal(result.findings[0].relPath, 'src/gone-in-a-later-decompose.js');
});

test('kill switch: AGENT_MANAGER_DECOMPOSE_PREMISE_CHECK=false disables the check entirely', () => {
  const prev = process.env.AGENT_MANAGER_DECOMPOSE_PREMISE_CHECK;
  process.env.AGENT_MANAGER_DECOMPOSE_PREMISE_CHECK = 'false';
  try {
    const task = { promptContext: { decomposedFrom: 'p', rawText: 'In src/x.js line 9000, fix it.' } };
    assert.equal(detectStaleDecomposePremise(task, { repoRoot: '/repo', lineCountFn: () => 100 }), null);
  } finally {
    if (prev === undefined) delete process.env.AGENT_MANAGER_DECOMPOSE_PREMISE_CHECK;
    else process.env.AGENT_MANAGER_DECOMPOSE_PREMISE_CHECK = prev;
  }
});

// --- HUB0181-04 (2026-12-04): a line ref belongs to its sentence's subject file, not the last file named.
const HUB0181_04_TEXT = 'In src/overseer-fleet.js, replace the body of managedFeatureSet (around lines 87-93) with a call to managedFeatureSetFor from src/managed-tasks.js ... In readFleet (around lines 130-215), set featureRank ... and keep the managedFeatureSet call near line 202.';
const hub0181Sizes = (r, rel) => (rel === 'src/overseer-fleet.js' ? 230 : rel === 'src/managed-tasks.js' ? 117 : null);

test('HUB0181-04 text: line 202 belongs to the subject overseer-fleet.js (230 lines), not managed-tasks.js (117 lines) -- not blocked', () => {
  assert.equal(detectStaleDecomposePremise({ promptContext: { decomposedFrom: 'p', rawText: HUB0181_04_TEXT } }, { repoRoot: '/repo', lineCountFn: hub0181Sizes }), null);
});

test('a line ref whose only named file is shorter than the cited line is still blocked', () => {
  const task = { promptContext: { decomposedFrom: 'p', rawText: 'In src/managed-tasks.js, keep the managedFeatureSet call near line 202.' } };
  const result = detectStaleDecomposePremise(task, { repoRoot: '/repo', lineCountFn: hub0181Sizes });
  assert.ok(result && result.stale, 'line 202 is impossible in a 117-line file');
  assert.equal(result.findings[0].kind, 'line-overshoot');
  assert.equal(result.findings[0].relPath, 'src/managed-tasks.js');
});

test('ambiguous owners (no subject): not blocked when one candidate is long enough', () => {
  const sizes = (r, rel) => (rel === 'src/a.js' ? 50 : rel === 'src/b.js' ? 300 : null);
  const r = detectStaleDecomposePremise({ promptContext: { decomposedFrom: 'p', rawText: 'Touch src/a.js and src/b.js: keep the call near line 120.' } }, { repoRoot: '/repo', lineCountFn: sizes });
  assert.ok(!(r && r.stale), 'ambiguous owners with one long-enough candidate must not block');
});

// --- stacked hub-only cited files (2026-12): the file is committed on a stacked hub branch
// (refs/remotes/origin/<branch>) and absent from the working tree. ---

function hubOnlyFixture(branch, relPath) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'premise-hub-'));
  const git = (...args) => execFileSync('git', args, { cwd: root, stdio: 'pipe' }).toString().trim();
  git('init', '-q');
  git('config', 'user.email', 'test@example.invalid');
  git('config', 'user.name', 'test');
  git('config', 'commit.gpgsign', 'false');
  fs.mkdirSync(path.join(root, path.dirname(relPath)), { recursive: true });
  fs.writeFileSync(path.join(root, relPath), Array.from({ length: 40 }, (_, i) => `// line ${i + 1}`).join('\n'));
  git('add', '-A');
  git('commit', '-q', '-m', 'add hub file');
  git('update-ref', `refs/remotes/origin/${branch}`, git('rev-parse', 'HEAD'));
  git('rm', '-q', relPath);
  git('commit', '-q', '-m', 'remove from working tree');
  return root;
}

test('stacked task citing a hub-only file (on its stacked branch) is not flagged missing', () => {
  const root = hubOnlyFixture('feat/hub', 'src/hub-only.js');
  try {
    const task = { promptContext: { decomposedFrom: 'p', rawText: 'In src/hub-only.js line 20, fix it.' }, stacked: { branch: 'feat/hub' } };
    const result = detectStaleDecomposePremise(task, { repoRoot: root });
    assert.ok(!(result && result.stale), 'a file present on the stacked hub branch must not be reported stale');
    assert.ok(!(result && (result.findings || []).some((f) => f.kind === 'missing-file')));
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('non-stacked task citing the same hub-only file still yields missing-file', () => {
  const root = hubOnlyFixture('feat/hub', 'src/hub-only.js');
  try {
    const task = { promptContext: { decomposedFrom: 'p', rawText: 'In src/hub-only.js line 20, fix it.' } };
    const result = detectStaleDecomposePremise(task, { repoRoot: root });
    assert.ok(result);
    assert.equal(result.findings[0].kind, 'missing-file');
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('stacked task with a bad branch name gives the same result as before the change (missing-file)', () => {
  const root = hubOnlyFixture('feat/hub', 'src/hub-only.js');
  try {
    const task = { promptContext: { decomposedFrom: 'p', rawText: 'In src/hub-only.js line 20, fix it.' }, stacked: { branch: 'no-such-branch' } };
    const result = detectStaleDecomposePremise(task, { repoRoot: root });
    assert.ok(result);
    assert.equal(result.findings[0].kind, 'missing-file');
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('protected case: stacked task citing a file absent from both the working tree and the branch still yields missing-file', () => {
  const root = hubOnlyFixture('feat/hub', 'src/hub-only.js');
  try {
    const task = { promptContext: { decomposedFrom: 'p', rawText: 'In src/never-existed.js line 20, fix it.' }, stacked: { branch: 'feat/hub' } };
    const result = detectStaleDecomposePremise(task, { repoRoot: root });
    assert.ok(result);
    assert.equal(result.findings[0].kind, 'missing-file');
    assert.equal(result.findings[0].relPath, 'src/never-existed.js');
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

// --- monorepo sub-roots (2026-10-07): a sub-task cites `src/routes/x.js` but the file lives at
// `<sub-root>/src/routes/x.js`. The cited path alone is not a real location, so the check used to
// call a real file missing and block HUB0007-02 / HUB0008-01 / HUB0012-02 on the TaxHarvest
// pipeline as a "stale premise". These tests use a REAL temp tree (no lineCountFn injection). ---

function monorepo(files) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'premise-suffix-'));
  for (const [rel, lines] of Object.entries(files)) {
    const abs = path.join(root, rel);
    fs.mkdirSync(path.dirname(abs), { recursive: true });
    fs.writeFileSync(abs, Array.from({ length: lines }, (_, i) => `// line ${i + 1}`).join('\n'));
  }
  return root;
}
const citing = (text) => ({ promptContext: { decomposedFrom: 'parent-1', rawText: text } });

test('a cited file that exists only under a monorepo sub-root is NOT flagged missing', () => {
  const root = monorepo({ 'sub/backend/src/routes/x.js': 400 });
  assert.equal(detectStaleDecomposePremise(citing('In src/routes/x.js near line 120, reduce the handler.'), { repoRoot: root }), null);
});

test('a real overshoot is still reported through the suffix-resolved file, naming where it resolved', () => {
  const root = monorepo({ 'sub/backend/src/routes/x.js': 100 });
  const result = detectStaleDecomposePremise(citing('In src/routes/x.js at line 5000, reduce the handler.'), { repoRoot: root });
  assert.ok(result, 'a line far past the resolved file must still be flagged');
  assert.equal(result.findings[0].kind, 'line-overshoot');
  assert.equal(result.findings[0].relPath, 'src/routes/x.js');
  assert.equal(result.findings[0].resolvedPath, 'sub/backend/src/routes/x.js');
  assert.equal(result.findings[0].realLineCount, 100);
  assert.match(result.findings[0].detail, /resolved to `sub\/backend\/src\/routes\/x\.js`/);
});

test('a cited path that ends two different real files is ambiguous and is NOT flagged', () => {
  const root = monorepo({ 'a/src/routes/x.js': 10, 'b/src/routes/x.js': 10 });
  assert.equal(detectStaleDecomposePremise(citing('In src/routes/x.js at line 900, fix it.'), { repoRoot: root }), null);
});

test('a cited file that exists nowhere is still reported as missing-file', () => {
  const root = monorepo({ 'sub/backend/src/routes/other.js': 10 });
  const result = detectStaleDecomposePremise(citing('In src/routes/gone.js at line 20, fix it.'), { repoRoot: root });
  assert.ok(result);
  assert.equal(result.findings[0].kind, 'missing-file');
});

test('a file that only shares the BASENAME (not the cited path suffix) is not a match', () => {
  const root = monorepo({ 'other/x.js': 400 });
  const result = detectStaleDecomposePremise(citing('In src/routes/x.js at line 20, fix it.'), { repoRoot: root });
  assert.ok(result, 'other/x.js is a different file; the cited src/routes/x.js really is missing');
  assert.equal(result.findings[0].kind, 'missing-file');
});

test('resolveCitedFile: wide cap, normalised input, never throws', () => {
  const calls = [];
  const findFn = (root, base, cap) => { calls.push([base, cap]); return [path.join(root, 'sub', 'src', 'routes', 'x.js')]; };
  assert.deepEqual(resolveCitedFile('/r', './src/routes/x.js', { findFn }), { status: 'unique', relPath: 'sub/src/routes/x.js' });
  assert.deepEqual(calls[0], ['x.js', SUFFIX_MATCH_CAP]);
  assert.ok(SUFFIX_MATCH_CAP > 10, 'must exceed findByBasename\'s default cap of 10');
  assert.deepEqual(resolveCitedFile('/r', 'src/routes/x.js', { findFn: () => { throw new Error('disk gone'); } }), { status: 'none' });
  assert.deepEqual(resolveCitedFile('/nonexistent-root-for-premise-test', 'src/a.js'), { status: 'none' });
});

// --- create-verb guard + bare-filename attribution (HUB0161, 2026-10-08) ---

test('a create-verb-introduced file is suppressed while a genuinely-missing file in the same sentence is still flagged', () => {
  const text = 'Create src/routes/counties.js at ~line 10. Then update src/routes/legacy.js (1) ~line 42.';
  const result = detectStaleDecomposePremise(citing(text), {
    repoRoot: '/r',
    lineCountFn: () => null,
    resolveFn: () => ({ status: 'none' }),
  });
  assert.ok(result, 'the genuinely-missing legacy.js must still block');
  assert.equal(result.stale, true);
  assert.equal(result.findings.length, 1);
  assert.equal(result.findings[0].kind, 'missing-file');
  assert.equal(result.findings[0].relPath, 'src/routes/legacy.js');
  const s = result.suppressions.find((x) => x.path === 'src/routes/counties.js');
  assert.ok(s, 'the create-verb-introduced counties.js must appear in the suppressions audit trail');
  assert.equal(s.reason, 'create-verb-introduced');
  assert.equal(s.lineRef, 10);
  assert.ok(typeof s.sentence === 'string' && s.sentence.length > 0);
});

test('a bare filename that resolves uniquely is judged via the resolved file', () => {
  const result = detectStaleDecomposePremise(
    citing('In counties.js at line 900, fix the handler.'),
    {
      repoRoot: '/r',
      lineCountFn: (root, p) => (p === 'src/routes/counties.js' ? 100 : null),
      resolveFn: () => ({ status: 'unique', relPath: 'src/routes/counties.js' }),
    },
  );
  assert.ok(result);
  assert.equal(result.findings[0].kind, 'line-overshoot');
  assert.equal(result.findings[0].relPath, 'counties.js');
  assert.equal(result.findings[0].resolvedPath, 'src/routes/counties.js');
  assert.equal(result.findings[0].realLineCount, 100);
});

test('a bare filename that resolves to several real files is not flagged and is recorded as ambiguous', () => {
  const result = detectStaleDecomposePremise(
    citing('In counties.js at line 900, fix the handler.'),
    {
      repoRoot: '/r',
      lineCountFn: () => 100,
      resolveFn: () => ({ status: 'ambiguous', matches: ['a/counties.js', 'b/counties.js'] }),
    },
  );
  assert.ok(result, 'dismissals only must still return an audit-only result');
  assert.equal(result.stale, false);
  assert.deepEqual(result.findings, []);
  assert.equal(result.suppressions.length, 1);
  assert.equal(result.suppressions[0].path, 'counties.js');
  assert.equal(result.suppressions[0].reason, 'ambiguous-bare-filename');
});

test('a bare filename that resolves nowhere in a non-create sentence is dropped and recorded, not flagged', () => {
  const result = detectStaleDecomposePremise(
    citing('In counties.js at line 900, fix the handler.'),
    { repoRoot: '/r', lineCountFn: () => null, resolveFn: () => ({ status: 'none' }) },
  );
  assert.ok(result);
  assert.equal(result.stale, false);
  assert.deepEqual(result.findings, []);
  assert.equal(result.suppressions[0].path, 'counties.js');
  assert.equal(result.suppressions[0].reason, 'unresolved-bare-filename');
});

test('a line-overshoot finding on a resolved file still fires even when the same sentence contains a create verb', () => {
  // The create-verb guard must not blanket-mute the sentence: src/real-file.js exists
  // (10 lines) and the citation "line 5000" is impossible regardless of the "Create"
  // verb earlier in the sentence, so the line-overshoot finding must survive.
  const result = detectStaleDecomposePremise(
    citing('Create src/routes/counties.js with a handler, then wire it in src/real-file.js at line 5000.'),
    {
      repoRoot: '/r',
      lineCountFn: (root, p) => (p === 'src/real-file.js' ? 10 : null),
      resolveFn: () => ({ status: 'none' }),
    },
  );
  assert.ok(result, 'the impossible line 5000 citation must still block despite the create verb');
  assert.equal(result.stale, true);
  assert.equal(result.findings.length, 1);
  assert.equal(result.findings[0].kind, 'line-overshoot');
  assert.equal(result.findings[0].relPath, 'src/real-file.js');
  assert.equal(result.findings[0].citedLine, 5000);
  assert.equal(result.findings[0].realLineCount, 10);
});

test('a bare filename introduced by a create verb is suppressed with the create-verb reason', () => {
  const result = detectStaleDecomposePremise(
    citing('Create counties.js with a handler at line 20.'),
    { repoRoot: '/r', lineCountFn: () => null, resolveFn: () => ({ status: 'none' }) },
  );
  assert.ok(result);
  assert.equal(result.stale, false);
  assert.deepEqual(result.findings, []);
  assert.equal(result.suppressions[0].path, 'counties.js');
  assert.equal(result.suppressions[0].reason, 'create-verb-introduced');
});

// --- sibling-piece suppression (HUB0001-01, 2026-10-26): a piece citing a file that a
// later sibling piece creates must NOT be flagged stale-premise. The gate must be aware of
// sibling pieces and their "Files:" scope lines. ---

test('a piece citing a file created by a later sibling is NOT stale (suppressed with sibling-creates)', () => {
  const task = {
    promptContext: {
      decomposedFrom: {
        hubId: 'HUB0001',
        pieces: [
          {
            id: 'HUB0001-03',
            scopeLines: ['Files: src/services/callLog.js', 'Read: src/services/auth.js'],
          },
        ],
      },
      rawText: 'In src/services/callLog.js line 50, add the ClientCall model.',
    },
  };
  const result = detectStaleDecomposePremise(task, {
    repoRoot: '/r',
    lineCountFn: () => null,
    resolveFn: () => ({ status: 'none' }),
  });
  assert.ok(result, 'must return a result (suppressions only)');
  assert.equal(result.stale, false, 'file exists in sibling scope: not stale');
  assert.deepEqual(result.findings, [], 'no findings when sibling creates the file');
  assert.equal(result.suppressions.length, 1);
  assert.equal(result.suppressions[0].path, 'src/services/callLog.js');
  assert.equal(result.suppressions[0].reason, 'sibling-creates');
  assert.equal(result.suppressions[0].pieceId, 'HUB0001-03');
  assert.equal(result.suppressions[0].source, 'sibling-scopeFiles');
});

test('a piece citing a missing file that no sibling creates IS stale', () => {
  const task = {
    promptContext: {
      decomposedFrom: {
        hubId: 'HUB0001',
        pieces: [
          {
            id: 'HUB0001-03',
            scopeLines: ['Files: src/services/auth.js'],
          },
        ],
      },
      rawText: 'In src/services/callLog.js line 50, add the ClientCall model.',
    },
  };
  const result = detectStaleDecomposePremise(task, {
    repoRoot: '/r',
    lineCountFn: () => null,
    resolveFn: () => ({ status: 'none' }),
  });
  assert.ok(result, 'must detect the stale premise');
  assert.equal(result.stale, true);
  assert.equal(result.findings.length, 1);
  assert.equal(result.findings[0].kind, 'missing-file');
  assert.equal(result.findings[0].relPath, 'src/services/callLog.js');
});

test('a sibling listed EARLIER whose file is still missing (no sibling creates it) is still stale', () => {
  const task = {
    promptContext: {
      decomposedFrom: {
        hubId: 'HUB0001',
        pieces: [
          {
            id: 'HUB0001-02',
            // This sibling does NOT list the file -- it was supposed to create it but didn't
            scopeLines: ['Files: src/services/auth.js'],
          },
        ],
      },
      rawText: 'In src/services/callLog.js line 50, add the ClientCall model.',
    },
  };
  const result = detectStaleDecomposePremise(task, {
    repoRoot: '/r',
    lineCountFn: () => null,
    resolveFn: () => ({ status: 'none' }),
  });
  assert.ok(result, 'must detect the stale premise when no sibling creates the file');
  assert.equal(result.stale, true);
  assert.equal(result.findings.length, 1);
  assert.equal(result.findings[0].kind, 'missing-file');
  assert.equal(result.findings[0].relPath, 'src/services/callLog.js');
});

// --- Context-based suppression (2026-11-04, HUB0237 follow-up) -- root-caused live:
// three sub-tasks blocked with "sub-task premise may be stale: cites `<path>`, but that
// file does not exist in the repo" where the cited path was EXPECTED TO BE CREATED by
// the sub-task itself or a sibling. The staleness check treated every missing cited path
// as a stale premise instead of distinguishing files to be created from files that should
// already exist. ---

test('sub-task creating a file it cites is not blocked when the file does not yet exist', () => {
  const task = {
    promptContext: {
      decomposedFrom: {
        pieces: [
          {
            id: 'self',
            scopeLines: ['Files: src/carry-piece.js'],
          },
        ],
      },
      rawText: 'In src/carry-piece.js line 10, implement the core logic.',
    },
  };
  const context = {
    createdFiles: new Set(['src/carry-piece.js']),
    siblingCreatedFiles: new Set(),
  };
  const result = detectStaleDecomposePremise(task, { repoRoot: '/r', lineCountFn: () => null, context });
  assert.ok(result, 'must return a result (with suppressions)');
  assert.equal(result.stale, false, 'must not be stale -- this task creates the file');
  assert.ok(result.suppressions.length > 0, 'must record the suppression');
  assert.equal(result.suppressions[0].reason, 'context-created-self');
  assert.equal(result.suppressions[0].source, 'decompose-context');
});

test('sub-task citing a sibling-created file is not blocked while sibling is pending', () => {
  const task = {
    promptContext: {
      decomposedFrom: {
        pieces: [
          {
            id: 'sibling-1',
            scopeLines: ['Files: lib/gpu-broker-url.js'],
          },
        ],
      },
      rawText: 'In lib/gpu-broker-url.js line 10, refactor the broker URL.',
    },
  };
  const context = {
    createdFiles: new Set(),
    siblingCreatedFiles: new Set(['lib/gpu-broker-url.js']),
  };
  const result = detectStaleDecomposePremise(task, { repoRoot: '/r', lineCountFn: () => null, context });
  assert.ok(result, 'must return a result (with suppressions)');
  assert.equal(result.stale, false, 'must not be stale -- sibling creates the file');
  assert.ok(result.suppressions.length > 0, 'must record the suppression');
  assert.equal(result.suppressions[0].reason, 'context-created-sibling');
  assert.equal(result.suppressions[0].source, 'decompose-context');
});

test('sub-task citing a truly missing pre-existing file is still blocked', () => {
  const task = {
    promptContext: {
      decomposedFrom: {
        pieces: [
          {
            id: 'self',
            scopeLines: ['Files: src/other-thing.js'],
          },
        ],
      },
      rawText: 'In docs/projects.json.md line 10, update the docs.',
    },
  };
  const context = {
    createdFiles: new Set(['src/other-thing.js']), // this task creates a DIFFERENT file
    siblingCreatedFiles: new Set(),
  };
  const result = detectStaleDecomposePremise(task, { repoRoot: '/r', lineCountFn: () => null, context });
  assert.ok(result, 'must detect the stale premise');
  assert.equal(result.stale, true, 'must be stale -- the cited file is truly missing');
  assert.equal(result.findings[0].kind, 'missing-file');
  assert.equal(result.findings[0].relPath, 'docs/projects.json.md');
  assert.ok(result.reason.includes('not recorded as files to be created'), 'error message must distinguish cases');
});

test('error message distinguishes missing to-be-created paths from missing pre-existing paths', () => {
  const task = {
    promptContext: {
      decomposedFrom: {
        pieces: [
          {
            id: 'self',
            scopeLines: ['Files: src/other-thing.js'],
          },
        ],
      },
      rawText: 'In docs/projects.json.md line 10, update the docs.',
    },
  };
  const context = {
    createdFiles: new Set(['src/other-thing.js']),
    siblingCreatedFiles: new Set(),
  };
  const result = detectStaleDecomposePremise(task, { repoRoot: '/r', lineCountFn: () => null, context });
  assert.ok(result);
  assert.equal(result.stale, true);
  // The reason must mention that the file is not recorded as files to be created
  assert.ok(
    result.reason.includes('not recorded as files to be created'),
    `error message must distinguish cases, got: ${result.reason}`,
  );
  // The reason must NOT say "expected to be created" for a truly stale case
  assert.ok(
    !result.reason.includes('expected to be created'),
    `error message must not claim "expected to be created" for a truly stale case, got: ${result.reason}`,
  );
});

// --- HUB0160 2/4: create-verb guard and overshoot/missing-file regression cases ---

test('HUB0135-01 rawText: no stale premise is flagged', { skip: HUB0135_01_RAW_TEXT === null ? 'TODO HUB0160: HUB0135-01 rawText not supplied' : false }, () => {
  const task = { promptContext: { decomposedFrom: 'p', rawText: HUB0135_01_RAW_TEXT } };
  const r = detectStaleDecomposePremise(task, { repoRoot: '/r', lineCountFn: () => null, resolveFn: () => ({ status: 'none' }) });
  assert.ok(!r || r.stale === false, 'HUB0135-01 must not be flagged');
});

test('create-verb variant: a file introduced by Create is not reported as missing-file', () => {
  const task = { promptContext: { decomposedFrom: 'p', rawText: 'Create src/new-thing.js (~line 10), mirroring the pattern in see existing.js:900.' } };
  const r = detectStaleDecomposePremise(task, { repoRoot: '/r', lineCountFn: () => null, resolveFn: () => ({ status: 'none' }) });
  assert.ok(!r || r.findings.every((f) => f.kind !== 'missing-file'), 'new-thing.js is being created, so it must not be missing-file');
});

test('existing file cited past its real length still flags line-overshoot', () => {
  const task = { promptContext: { decomposedFrom: 'p', rawText: 'In src/existing-thing.js at line 5000, fix it.' } };
  const r = detectStaleDecomposePremise(task, { repoRoot: '/r', lineCountFn: () => 100, resolveFn: () => ({ status: 'none' }) });
  assert.ok(r);
  assert.equal(r.findings[0].kind, 'line-overshoot');
});

test('nonexistent file that is NOT being created still flags missing-file', () => {
  const task = { promptContext: { decomposedFrom: 'p', rawText: 'In src/never-created.js line 10, fix it.' } };
  const r = detectStaleDecomposePremise(task, { repoRoot: '/r', lineCountFn: () => null, resolveFn: () => ({ status: 'none' }) });
  assert.ok(r);
  assert.equal(r.findings[0].kind, 'missing-file');
});


// 2026-12-04 (HUB0174-02): a bin/ path is a file citation; its line reference must not be given to the src/ path named earlier.
test('a line reference after a bin/ path belongs to that bin/ file, not to the src/ file named before it', () => {
  const rawText = 'Do NOT use src/overseer-trigger.js. In bin/post-merge-check-drain.js, around line 162, call onFf2Merged right after handlePostMerge.';
  const task = { promptContext: { decomposedFrom: 'p', rawText } };
  const lines = { 'src/overseer-trigger.js': 96, 'bin/post-merge-check-drain.js': 230 };
  const lineCountFn = (_root, rel) => (rel in lines ? lines[rel] : null);
  assert.equal(detectStaleDecomposePremise(task, { repoRoot: '/repo', lineCountFn }), null);
});

test('a bin/ path whose cited line is past its end is flagged against the bin/ file', () => {
  const rawText = 'Do NOT use src/overseer-trigger.js. In bin/post-merge-check-drain.js, around line 162, call onFf2Merged.';
  const task = { promptContext: { decomposedFrom: 'p', rawText } };
  const lines = { 'src/overseer-trigger.js': 96, 'bin/post-merge-check-drain.js': 50 };
  const lineCountFn = (_root, rel) => (rel in lines ? lines[rel] : null);
  const result = detectStaleDecomposePremise(task, { repoRoot: '/repo', lineCountFn });
  assert.ok(result);
  assert.equal(result.findings[0].kind, 'line-overshoot');
  assert.equal(result.findings[0].relPath, 'bin/post-merge-check-drain.js');
});

test('test/ and tools/ paths are file citations too', () => {
  const { PATH_RE } = require('./decompose-premise-check.js');
  const found = [...'see test/a.test.js and tools/grillbot/answer.py'.matchAll(new RegExp(PATH_RE.source, 'g'))].map((m) => m[1]);
  assert.deepEqual(found, ['test/a.test.js', 'tools/grillbot/answer.py']);
});

test('a file the shared contract gives to a later step is not a missing file; a file cited only outside the contract still is', () => {
  const contract = 'SHARED CONTRACT (use exactly these names, do not invent others):\nrows() -> Array. DEFINED BY SUBTASK 2 in src/overseer/later-step.js. rank() -> number. DEFINED BY SUBTASK 0 in src/rank.js.';
  const run = (rawText) => detectStaleDecomposePremise({ title: 'step 1', promptContext: { decomposedFrom: 'hub', rawText } }, {
    repoRoot: '/r', lineCountFn: () => null, textFn: () => null, resolveFn: () => ({ status: 'none' }),
  });
  const inContract = run(`${contract}\n\nIn src/overseer/later-step.js, change the map near line 279.`);
  assert.ok(inContract, 'the contract file must be recorded as suppressed');
  assert.equal(inContract.stale, false, JSON.stringify(inContract.findings));
  assert.ok(inContract.suppressions.some((s) => s.path === 'src/overseer/later-step.js' && s.reason === 'context-created-sibling'));
  const ownFile = run(`${contract}\nFiles: src/gone.js\nIn src/gone.js, change the map near line 279.`);
  assert.equal(ownFile.stale, true);
  assert.match(ownFile.reason, /src\/gone\.js/);
  const outside = run(`${contract}\n\nIn src/gone.js, change the map near line 279.`);
  assert.equal(outside.stale, true);
  assert.match(outside.reason, /src\/gone\.js/);
});
