'use strict';
require('./test-tmp-cleanup');   // removes the temp folders this file makes (src/test-tmp-cleanup.js)

// Unit tests for fact-checker.js's file-existence resolution -- added alongside a real
// bug fix (found live 2026-07-21): resolveAgainstRepo() only tried repoRoot,
// repoRoot/backend, and repoRoot/backend/python_services as candidate roots -- a
// DIFFERENT consumer project's directory layout hardcoded into this package's own code.
// This repo's real files live under src/, which was never tried, so a draft claiming a
// bare filename (e.g. "Files: local-client.js" instead of "src/local-client.js") always
// false-negatived as "missing" and got misreported to review as fabrication -- even
// though the file is real and the draft's specific technical claims about its content
// were independently verified accurate.
//
// Run: node --test src/fact-checker.test.js  (or `npm test`)

const test = require('node:test');
const assert = require('node:assert/strict');
const os = require('os');
const path = require('path');
const fs = require('fs');
const { execFileSync } = require('child_process');
// Matching assertions compare only the matching key (type, detail); record-shape fields are checked separately.
const brief = (list) => list.map(({ type, detail }) => ({ type, detail }));

// --- groundingFailed option on checkGroundedValues (step 1 of 2): with no grounding text, a
// not-requested check returns [], and a failed grounding build reports one unverified finding.
test('checkGroundedValues returns [] when grounding was not requested (no sourceText, no options)', () => {
  const draft = 'The endpoint is https://made-up-host.example.com/v1/items and the field is widgetCount.';
  assert.deepEqual(checkGroundedValues(draft, undefined, null, undefined, new Set()), []);
  assert.deepEqual(checkGroundedValues(draft, '', null, undefined, new Set(), undefined, undefined, {}), []);
});

test('checkGroundedValues with groundingFailed and no sourceText reports one unverified ungrounded-field finding', () => {
  const draft = 'The endpoint is https://made-up-host.example.com/v1/items.';
  const flags = checkGroundedValues(draft, undefined, null, undefined, new Set(), undefined, undefined, { groundingFailed: true });
  assert.equal(flags.length, 1);
  assert.equal(flags[0].type, 'ungrounded-field');
  assert.deepEqual(Object.keys(flags[0]).sort(), ['citedValue', 'detail', 'groundingExcerpt', 'groundingSource', 'type']);
  assert.equal(flags[0].citedValue, null);
  assert.equal(flags[0].groundingSource, null);
});

// --- printed-and-read marker exemption (2026-12-22): a capital-letter marker that the draft's
// own added lines print (echo/printf) AND read back (a regex literal, or a line calling
// grep/match/matchAll) is a script artifact, not a claimed value. Print and read must sit on
// different added lines; a name only read, or only printed, stays flagged.
const MARKER_DIFF_HEADER = [
  'diff --git a/src/sweep-tool.js b/src/sweep-tool.js',
  '--- a/src/sweep-tool.js',
  '+++ b/src/sweep-tool.js',
  '@@ -1,1 +1,4 @@',
];
const MARKER_GROUNDING = 'unrelated grounding text about widgets';
function markerFieldFlags(draftText) {
  return checkGroundedValues(draftText, MARKER_GROUNDING, null, null, new Set())
    .filter((f) => f.type === 'ungrounded-field')
    .map((f) => f.detail);
}

test('printed-and-read marker: SWEEP_END printed with printf and read back by a regex literal is not flagged', () => {
  const draft = [...MARKER_DIFF_HEADER,
    `+const script = 'printf "SWEEP_END %s\n" 3';`,
    '+const m = /SWEEP_END (\\d+)/.exec(out);',
  ].join('\n');
  assert.deepEqual(markerFieldFlags(draft), []);
});

test('printed-and-read marker: a name printed with printf but never read back stays flagged', () => {
  const draft = [...MARKER_DIFF_HEADER, '+printf "FAKE_X %s\\n" 3 > out.txt'].join('\n');
  assert.ok(markerFieldFlags(draft).includes('FAKE_X'));
});

test('printed-and-read marker: a made-up field that appears only in prose stays flagged', () => {
  assert.ok(markerFieldFlags('The config key FAKE_PROSE_KEY sets the retry limit.').includes('FAKE_PROSE_KEY'));
});

test('printed-and-read marker: a name read back but never printed stays flagged', () => {
  const draft = [...MARKER_DIFF_HEADER, '+const m = /FAKE_READ_KEY (\\d+)/.exec(text);'].join('\n');
  const flags = checkGroundedValues(draft, MARKER_GROUNDING, null, null, new Set());
  const hit = flags.find((f) => f.detail === 'FAKE_READ_KEY');
  assert.ok(hit);
  assert.equal(hit.type, 'ungrounded-field');
});
test('printed-and-read marker: a print and its read on the SAME added line is still flagged', () => {
  const draft = [...MARKER_DIFF_HEADER, '+printf "SAME_LINE_KEY %s" 3 | grep SAME_LINE_KEY'].join('\n');
  assert.ok(markerFieldFlags(draft).includes('SAME_LINE_KEY'));
});

test('printed-and-read marker: a read on an earlier added line than the print is not flagged', () => {
  const draft = [...MARKER_DIFF_HEADER, '+const m = /REVERSED_KEY/.exec(out);', '+printf "REVERSED_KEY %s" 3'].join('\n');
  assert.ok(!markerFieldFlags(draft).includes('REVERSED_KEY'));
});

test('printed-and-read marker: an exemption for one name does not cover another name in the same draft', () => {
  const draft = [...MARKER_DIFF_HEADER, '+printf "PRINTED_ONLY_KEY %s" 3', '+const m = /OTHER_READ_KEY/.exec(out);'].join('\n');
  const flags = markerFieldFlags(draft);
  assert.ok(flags.includes('PRINTED_ONLY_KEY'));
  assert.ok(flags.includes('OTHER_READ_KEY'));
});

// --- printed-marker reader: newline splits shell parts, cut previews, last-attempt gate reader ---
const { extractRecordedPrintMarkers, recordedPrintMarkersForGate } = require('./fact-checker.js');

test('extractRecordedPrintMarkers: a newline splits parts, so a $( on a later line does not erase an earlier line marker', () => {
  const cmd = 'echo "ALPHA_ONE"\necho "BETA_TWO" $(date)';
  assert.deepEqual([...extractRecordedPrintMarkers(cmd)].sort(), ['ALPHA_ONE', 'BETA_TWO']);
});

test('extractRecordedPrintMarkers: echo and printf markers on two newline-joined lines are both read', () => {
  const cmd = 'echo "ALPHA_ONE"\nprintf "BETA_TWO %s\\n" 3';
  assert.deepEqual([...extractRecordedPrintMarkers(cmd)].sort(), ['ALPHA_ONE', 'BETA_TWO']);
});

test('extractRecordedPrintMarkers: a cut preview ignores its unfinished last part', () => {
  const cmd = 'echo "ALPHA_ONE"\necho "BETA_TW';
  assert.deepEqual([...extractRecordedPrintMarkers(cmd, { cut: true })], ['ALPHA_ONE']);
});

test('recordedPrintMarkersForGate: reads only the last attempt run_bash calls, the prints list first, and never read_file calls', () => {
  const task = { draftAttempts: [
    { tiers: [{ toolCalls: { calls: [{ tool: 'run_bash', prints: ['OLD_ONE'] }] } }] },
    { tiers: [{ toolCalls: { calls: [
      { tool: 'run_bash', prints: ['NEW_ONE', 'NEW_ONE'] },
      { tool: 'run_bash', preview: 'echo "NEW_TWO"\necho "NEW_ONE"' },
      { tool: 'read_file', preview: 'echo "READ_ONLY_X"' },
    ] } }] },
  ] };
  assert.deepEqual([...recordedPrintMarkersForGate(task)].sort(), ['NEW_ONE', 'NEW_TWO']);
});

// --- product-name gate in preValidateCitedPaths (Next.js / Node.js prose false positives) ---
const pnPre = require('./fact-checker.js');
function pnRepo(files) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'fact-checker-pn-'));
  for (const [rel, body] of Object.entries(files)) {
    fs.mkdirSync(path.dirname(path.join(dir, rel)), { recursive: true });
    fs.writeFileSync(path.join(dir, rel), body);
  }
  return dir;
}
const PN_REAL = { 'src/real-file.js': '// real' };
const fabricatedFlags = (r) => r.failures.filter((f) => f.startsWith('fabricated path:'));

test('T-protect: a bare Rough.js with a real vendor/rough/Rough.js is not skipped and gets the real-path check', () => {
  const repo = pnRepo({ 'vendor/rough/Rough.js': '// x', 'src/real-file.js': '// y' });
  const r = pnPre.preValidateCitedPaths('Draws shapes with Rough.js. The entry point is src/real-file.js.', repo, ['src']);
  assert.equal(r.productNameSkips.some((s) => s.token === 'Rough.js'), false);
  const real = pnPre.resolveAgainstRepoDetailed(repo, 'Rough.js', ['src']).resolvedPath;
  assert.equal(r.failures.includes('fabricated path: Rough.js'), !real);
});

test('T-prose: prose Next.js and Node.js with real cited files pass pre-validation and are recorded as skips', () => {
  const repo = pnRepo(PN_REAL);
  const r = pnPre.preValidateCitedPaths('The page uses Next.js and Node.js. The logic lives in src/real-file.js.', repo, ['src']);
  assert.equal(r.valid, true);
  assert.deepEqual(r.productNameSkips.map((s) => s.token).sort(), ['Next.js', 'Node.js']);
});

test('T-dir: src/Next.js with no such file is still flagged with fabricated path:', () => {
  const repo = pnRepo(PN_REAL);
  const r = pnPre.preValidateCitedPaths('Edit src/Next.js to add the route.', repo, ['src']);
  assert.equal(r.valid, false);
  assert.ok(fabricatedFlags(r).length > 0);
  assert.equal(r.productNameSkips.length, 0);
});

test('T-line: Next.js:42 is never skipped by the product-name gate', () => {
  const repo = pnRepo(PN_REAL);
  const r = pnPre.preValidateCitedPaths('The cited line is Next.js:42 in src/real-file.js.', repo, ['src']);
  assert.ok(r.failures.includes('fabricated path: Next.js:42'));
  assert.equal(r.productNameSkips.length, 0);
});

test('T-unlisted: a fabricated FooBar.js that is not in the list is still flagged', () => {
  const repo = pnRepo(PN_REAL);
  const r = pnPre.preValidateCitedPaths('Hooks into FooBar.js for the setup.', repo, ['src']);
  assert.ok(r.failures.includes('fabricated path: FooBar.js'));
  assert.equal(r.productNameSkips.length, 0);
});

test('T-case: lowercase next.js with no file is skipped as a product name', () => {
  const repo = pnRepo(PN_REAL);
  const r = pnPre.preValidateCitedPaths('Built on next.js. The logic lives in src/real-file.js.', repo, ['src']);
  assert.equal(r.valid, true);
  assert.deepEqual(r.productNameSkips.map((s) => s.token), ['next.js']);
});

test('T-walkfail: a walk error is not skipped and the name is flagged', () => {
  const missing = path.join(os.tmpdir(), 'fact-checker-pn-missing-' + process.pid + '-' + Date.now());
  const r = pnPre.preValidateCitedPaths('Uses Next.js for rendering.', missing, []);
  assert.ok(r.failures.includes('fabricated path: Next.js'));
  assert.equal(r.productNameSkips.length, 0);
});

test('T-export: every KNOWN_PRODUCT_NAMES entry is lowercase and ends in .js', () => {
  assert.ok(pnPre.KNOWN_PRODUCT_NAMES.size > 0);
  for (const name of pnPre.KNOWN_PRODUCT_NAMES) {
    assert.equal(name, name.toLowerCase());
    assert.ok(name.endsWith('.js'), name);
  }
});

test('T-classifier: a draft whose only .js tokens are product names produces no fabricated path: failure', () => {
  const repo = pnRepo(PN_REAL);
  const r = pnPre.preValidateCitedPaths('Built with Next.js, Node.js and Vue.js. The code is in src/real-file.js.', repo, ['src']);
  assert.equal(fabricatedFlags(r).length, 0);
});

const { extractDiffCreateTargets, checkFilePaths, extractFilePaths, checkDraft, resolveAgainstRepo, findByBasename, extractCreateModeTargets, checkCommitClaims, extractClaimedCommits, checkGroundedValues, checkFileLineCitations, checkRevertsAPriorFix, checkCompletionClaimsInNote, getCompletionClaimDismissals, stripVendoredDiffSections } = require('./fact-checker.js');

// Real git repo fixture with exactly one real commit -- needed to test checkCommitClaims
// against a hash that genuinely exists, not just one that doesn't.
function makeGitRepo() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'fact-checker-git-test-'));
  execFileSync('git', ['init', '-q'], { cwd: dir });
  execFileSync('git', ['config', 'user.email', 'test@example.com'], { cwd: dir });
  execFileSync('git', ['config', 'user.name', 'Test'], { cwd: dir });
  fs.writeFileSync(path.join(dir, 'README.md'), 'test');
  execFileSync('git', ['add', 'README.md'], { cwd: dir });
  execFileSync('git', ['commit', '-q', '-m', 'initial'], { cwd: dir });
  const realHash = execFileSync('git', ['rev-parse', 'HEAD'], { cwd: dir, encoding: 'utf8' }).trim();
  return { dir, realHash };
}

function makeRepo() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'fact-checker-test-'));
  fs.mkdirSync(path.join(dir, 'src'), { recursive: true });
  fs.writeFileSync(path.join(dir, 'src', 'real-file.js'), '// real');
  return dir;
}

test('resolveAgainstRepo resolves a path that already includes the real directory', () => {
  const repoRoot = makeRepo();
  const resolved = resolveAgainstRepo(repoRoot, 'src/real-file.js');
  assert.equal(resolved, path.join(repoRoot, 'src', 'real-file.js'));
});

test('resolveAgainstRepo returns null for a genuinely fabricated path, even with extraRoots given', () => {
  const repoRoot = makeRepo();
  const resolved = resolveAgainstRepo(repoRoot, 'src/does-not-exist.js', ['src']);
  assert.equal(resolved, null);
});

test('resolveAgainstRepo finds a bare filename even with no extraRoots, via the basename-search fallback', () => {
  // Superseded by the findByBasename fallback added alongside the deep_dive incident
  // below -- extraRoots is now a fast/known-location tier, not the only path to a match.
  const repoRoot = makeRepo();
  const resolved = resolveAgainstRepo(repoRoot, 'real-file.js');
  assert.equal(resolved, path.join(repoRoot, 'src', 'real-file.js'));
});

test('resolveAgainstRepo finds a bare filename when its real directory is passed as an extraRoot (the fix)', () => {
  const repoRoot = makeRepo();
  const resolved = resolveAgainstRepo(repoRoot, 'real-file.js', ['src']);
  assert.equal(resolved, path.join(repoRoot, 'src', 'real-file.js'));
});

test('checkFilePaths marks a real file (via extraRoots) as existing, not fabricated', () => {
  const repoRoot = makeRepo();
  const text = 'See `real-file.js` for details.';
  const [check] = checkFilePaths(text, repoRoot, ['src']);
  assert.equal(check.claimedPath, 'real-file.js');
  assert.equal(check.exists, true);
});

test('checkFilePaths still correctly flags a genuinely fabricated file as missing', () => {
  const repoRoot = makeRepo();
  const text = 'See `totally-made-up.js` for details.';
  const [check] = checkFilePaths(text, repoRoot, ['src']);
  assert.equal(check.exists, false);
});

test('checkFilePaths tries multiple extraRoots in order, not just the first', () => {
  const repoRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'fact-checker-test-'));
  fs.mkdirSync(path.join(repoRoot, 'frontend', 'src'), { recursive: true });
  fs.mkdirSync(path.join(repoRoot, 'backend', 'src'), { recursive: true });
  fs.writeFileSync(path.join(repoRoot, 'backend', 'src', 'only-in-backend.js'), '// x');

  const [check] = checkFilePaths('`only-in-backend.js`', repoRoot, ['frontend/src', 'backend/src']);
  assert.equal(check.exists, true);
});

// --- Regression: a file:line token (e.g. "src/foo.js:310") must not be silently truncated
// to its bare path by PATH_EXT_RE -- that would leak a false exists:true (or exists:false)
// signal downstream. PATH_EXT_RE's (?!\s*:\s*\d) lookahead rejects the :NNN suffix at
// extraction time (commit #239); these tests pin that behaviour so a future regex edit
// cannot reintroduce the truncation. ---

test('extractFilePaths does not truncate a file:line token to its bare path', () => {
  assert.deepEqual(extractFilePaths('see src/agentic-draft-common.js:310 for detail'), []);
});

test('extractFilePaths drops the a/ and b/ prefixes from a created file\'s diff header, leaving one path', () => {
  const diff = ['diff --git a/src/new.test.js b/src/new.test.js', 'new file mode 100644', '--- /dev/null', '+++ b/src/new.test.js'].join('\n');
  assert.deepEqual(extractFilePaths(diff), ['src/new.test.js']);
  assert.deepEqual(checkFilePaths(diff, makeRepo(), ['src']).map((c) => c.claimedPath), ['src/new.test.js']);
});

test('a diff that modifies a missing file gives one missing path, with no a/ or b/ prefix', () => {
  const repoRoot = makeRepo();
  const diff = ['diff --git a/src/missing.js b/src/missing.js', '--- a/src/missing.js', '+++ b/src/missing.js', '@@ -1 +1 @@', '-x', '+y'].join('\n');
  const checks = checkFilePaths(diff, repoRoot, ['src']);
  assert.deepEqual(checks.filter((c) => !c.exists).map((c) => c.claimedPath), ['src/missing.js']);
});

test('ordinary prose naming a/real.js still resolves an existing a/real.js', () => {
  const repoRoot = makeRepo();
  fs.mkdirSync(path.join(repoRoot, 'a'), { recursive: true });
  fs.writeFileSync(path.join(repoRoot, 'a', 'real.js'), '// x');
  const [check] = checkFilePaths('See a/real.js for details.', repoRoot, ['src']);
  assert.equal(check.claimedPath, 'a/real.js');
  assert.equal(check.exists, true);
});

test('extractFilePaths still extracts a bare path with no line suffix', () => {
  assert.deepEqual(extractFilePaths('see src/real-file.js for detail'), ['src/real-file.js']);
});

// A method call that happens to end in a file extension (res.json(...), r.json(), resp.json()) is code, not a cited file.
test('extractFilePaths does not read a method call like res.json({...}), r.json() or resp.json() as a file path', () => {
  assert.deepEqual(extractFilePaths('await res.json({ ok: 1 }) then r.json() and resp.json()'), []);
});

test('extractFilePaths still extracts real, backticked and quoted paths and a path followed by prose in parentheses', () => {
  assert.deepEqual(
    extractFilePaths("see foo.js (the helper) and src/data.json and `config.json` and require('./lib/x.js')"),
    ['foo.js', 'src/data.json', 'config.json', './lib/x.js'],
  );
});

test('extractFilePaths returns only the real path when a call and a path share one text', () => {
  assert.deepEqual(extractFilePaths('const d = await r.json(); // reads src/real-file.js'), ['src/real-file.js']);
});

test('checkFilePaths does not leak a :NNN-suffixed token as an existing file', () => {
  const repoRoot = makeRepo();
  assert.deepEqual(checkFilePaths('see src/real-file.js:310 for detail', repoRoot, ['src']), []);
});

test('checkFilePaths still resolves a bare path to an existing file', () => {
  const repoRoot = makeRepo();
  const [check] = checkFilePaths('see src/real-file.js for detail', repoRoot, ['src']);
  assert.equal(check.claimedPath, 'src/real-file.js');
  assert.equal(check.exists, true);
});

// --- Replay of the real incident, verbatim ---

test('replaying the real community-0 draft: a claim about local-client.js/local-tool-client.js is no longer misreported as fabricated', () => {
  // This repo's own real src/ files -- the actual fix target, not a synthetic fixture.
  // Renamed 2026-08-22 from ornith-client.js/ornith-tool-client.js -- same real files,
  // this replay just needs to name whatever they're actually called today.
  const repoRoot = path.join(__dirname, '..');
  const draftExcerpt = [
    'Files: local-client.js, local-tool-client.js',
    '',
    'Problem: Both `local-client.js` and `local-tool-client.js` define their own local',
    'constant instead of reading it from a shared config or module.',
  ].join('\n');

  // Production config: extraRoots=['src'] via AGENT_MANAGER_GREP_DIRS, the fast/
  // unambiguous tier -- the basename-search fallback alone would also resolve this now
  // that .claude/ is excluded from the walk, but extraRoots is what actually runs in
  // production (review-runner.ps1's child fact-checker.js call inherits it from env).
  const checksWithFix = checkFilePaths(draftExcerpt, repoRoot, ['src']);
  for (const c of checksWithFix) {
    assert.equal(c.exists, true, `${c.claimedPath} should now resolve under src/`);
  }
});

// --- findByBasename fallback: for deep_dive's cloned external repos, whose layout can't
// be known in advance the way this package's own 'src/' can (no fixed extraRoots list
// generalizes to an arbitrary external project) ---

test('findByBasename finds a file nested several directories deep', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'fact-checker-test-'));
  const nested = path.join(dir, 'a', 'b', 'c');
  fs.mkdirSync(nested, { recursive: true });
  fs.writeFileSync(path.join(nested, 'Deep.tsx'), '// x');

  const matches = findByBasename(dir, 'Deep.tsx');
  assert.deepEqual(matches, [path.join(nested, 'Deep.tsx')]);
});

test('findByBasename does not walk into node_modules/.git/etc', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'fact-checker-test-'));
  fs.mkdirSync(path.join(dir, 'node_modules', 'pkg'), { recursive: true });
  fs.writeFileSync(path.join(dir, 'node_modules', 'pkg', 'Hidden.tsx'), '// x');

  const matches = findByBasename(dir, 'Hidden.tsx');
  assert.deepEqual(matches, []);
});

test('resolveAgainstRepo trusts a SINGLE basename match found via the fallback search', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'fact-checker-test-'));
  const nested = path.join(dir, 'desktop', 'src', 'components', 'ExecutionReport');
  fs.mkdirSync(nested, { recursive: true });
  fs.writeFileSync(path.join(nested, 'SummaryCard.tsx'), '// x');

  // Bare filename, no directory -- exactly the real shape a deep_dive draft wrote.
  const resolved = resolveAgainstRepo(dir, 'SummaryCard.tsx');
  assert.equal(resolved, path.join(nested, 'SummaryCard.tsx'));
});

test('resolveAgainstRepo refuses to guess when a basename matches more than once', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'fact-checker-test-'));
  fs.mkdirSync(path.join(dir, 'a'), { recursive: true });
  fs.mkdirSync(path.join(dir, 'b'), { recursive: true });
  fs.writeFileSync(path.join(dir, 'a', 'index.ts'), '// x');
  fs.writeFileSync(path.join(dir, 'b', 'index.ts'), '// x');

  const resolved = resolveAgainstRepo(dir, 'index.ts');
  assert.equal(resolved, null, 'ambiguous match should not be silently trusted');
});

// --- Replay of the SECOND real incident, same session, different flavor: deep_dive
// reviewing a cloned external repo (UsefulProjectIndex/clones/plan-cascade) wrote a bare
// filename for a file nested three directories deep. Skipped automatically if the clone
// isn't present on this machine (this is a real external clone, not a repo fixture). ---

test('replaying the real deep-dive-plan-cascade-18 draft against the actual clone', { skip: !fs.existsSync('F:\\GitHub\\UsefulProjectIndex\\clones\\plan-cascade') }, () => {
  const cloneRoot = 'F:\\GitHub\\UsefulProjectIndex\\clones\\plan-cascade';
  const draftExcerpt = 'Files: SummaryCard.tsx, TimelineWaterfall.tsx, QualityRadarChart.tsx';

  const checks = checkFilePaths(draftExcerpt, cloneRoot, []);
  for (const c of checks) {
    assert.equal(c.exists, true, `${c.claimedPath} should resolve via the basename-search fallback`);
  }
});

// --- Replay of the THIRD real incident: product_spec's first-ever live run (2026-08-20,
// against a brand-new crm-plugin repo) auto-rejected in review because a Group B
// `mode:"create"` draft's OWN target got flagged as a "missing file" -- exactly correct
// and expected for a create (the file isn't supposed to exist yet), not fabrication. ---

test('extractCreateModeTargets finds a single create-mode object\'s own target', () => {
  const draft = JSON.stringify({ mode: 'create', file: 'Docs/PRODUCT_SPEC.md', content: '# Spec' });
  const targets = extractCreateModeTargets(draft);
  assert.ok(targets.has('Docs/PRODUCT_SPEC.md'));
});

test('extractCreateModeTargets finds create-mode targets inside a multi-file array, ignoring edit/delete entries', () => {
  const draft = JSON.stringify([
    { mode: 'create', file: 'src/new-thing.js', content: '...' },
    { mode: 'edit', file: 'src/existing.js', find: 'a', replace: 'b' },
    { mode: 'delete', file: 'src/old.js' },
  ]);
  const targets = extractCreateModeTargets(draft);
  assert.deepEqual([...targets], ['src/new-thing.js']);
});

test('extractCreateModeTargets returns an empty set for non-Group-B prose (e.g. a brain_dump_sort/research draft), not a throw', () => {
  assert.deepEqual([...extractCreateModeTargets('This is plain prose, not JSON.')], []);
});

test('checkDraft does not flag a create-mode draft\'s own target as a missing-file fabrication signal (the live 2026-08-20 product_spec incident)', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'fact-checker-test-'));
  const draft = JSON.stringify({ mode: 'create', file: 'Docs/PRODUCT_SPEC.md', content: '# Product Spec\n\n## Entities\n' });

  const result = checkDraft(draft, dir);
  assert.deepEqual(result.flags.filter((f) => f.type === 'missing-file'), []);
  // Still recorded in fileChecks for transparency -- only the derived flag is suppressed.
  const check = result.fileChecks.find((c) => c.claimedPath === 'Docs/PRODUCT_SPEC.md');
  assert.equal(check.exists, false);
  // isCreateTarget stamped onto the raw fileChecks entry too, not just used to filter
  // `flags` -- the reviewer MODEL reads this raw JSON directly (see review-task.js's
  // buildVerdictPrompt), so the explanation has to travel with the data itself, not just
  // live in the derived flags list the model never sees on its own.
  assert.equal(check.isCreateTarget, true);
});

test('checkCompletionClaimsInNote: a negation in an earlier sentence does not dismiss a genuine claim -> verdict true', () => {
  const repoRoot = makeRepo();
  fs.writeFileSync(path.join(repoRoot, 'src', 'real-file.js'), 'let retryCount = 0;');
  const results = checkCompletionClaimsInNote('Nothing is yet to do here. Already added `retryCount` in src/real-file.js.', repoRoot);
  assert.equal(results.length, 1);
  assert.equal(results[0].verdict, 'true');
  assert.equal(results[0].found, true);
  assert.equal(results[0].symbol, 'retryCount');
  assert.equal(results[0].line, 1);
});

test('checkCompletionClaimsInNote dismisses a same-clause negated claim and counts the dismissal', () => {
  const repoRoot = makeRepo();
  const before = getCompletionClaimDismissals().negated;
  const results = checkCompletionClaimsInNote('This is not already added `x` in src/real-file.js', repoRoot);
  assert.equal(results.length, 0);
  assert.equal(getCompletionClaimDismissals().negated, before + 1);
});

test('checkCompletionClaimsInNote: a named file that does not exist -> verdict false', () => {
  const repoRoot = makeRepo();
  const [r] = checkCompletionClaimsInNote('Already fixed in src/missing.js', repoRoot);
  assert.equal(r.verdict, 'false');
  assert.equal(r.found, false);
});

test('checkCompletionClaimsInNote: already implemented with a real token -> verdict true', () => {
  const repoRoot = makeRepo();
  fs.writeFileSync(path.join(repoRoot, 'src', 'real-file.js'), 'let retryCount = 0;');
  const [r] = checkCompletionClaimsInNote('Already implemented `retryCount` in src/real-file.js', repoRoot);
  assert.equal(r.verdict, 'true');
});

test('checkCompletionClaimsInNote: already fixed with a real token -> verdict true', () => {
  const repoRoot = makeRepo();
  fs.writeFileSync(path.join(repoRoot, 'src', 'real-file.js'), 'let retryCount = 0;');
  const [r] = checkCompletionClaimsInNote('Already fixed `retryCount` in src/real-file.js', repoRoot);
  assert.equal(r.verdict, 'true');
});

test('checkCompletionClaimsInNote: already added with a real token -> verdict true', () => {
  const repoRoot = makeRepo();
  fs.writeFileSync(path.join(repoRoot, 'src', 'real-file.js'), 'let retryCount = 0;');
  const [r] = checkCompletionClaimsInNote('Already added `retryCount` in src/real-file.js', repoRoot);
  assert.equal(r.verdict, 'true');
});

test('checkCompletionClaimsInNote: already exists with a real token -> verdict true', () => {
  const repoRoot = makeRepo();
  fs.writeFileSync(path.join(repoRoot, 'src', 'real-file.js'), 'let retryCount = 0;');
  const [r] = checkCompletionClaimsInNote('Already exists `retryCount` in src/real-file.js', repoRoot);
  assert.equal(r.verdict, 'true');
});

test('checkCompletionClaimsInNote: already landed with a real token -> verdict true', () => {
  const repoRoot = makeRepo();
  fs.writeFileSync(path.join(repoRoot, 'src', 'real-file.js'), 'let retryCount = 0;');
  const [r] = checkCompletionClaimsInNote('Already landed `retryCount` in src/real-file.js', repoRoot);
  assert.equal(r.verdict, 'true');
});

test('checkCompletionClaimsInNote: already present with a real token -> verdict true', () => {
  const repoRoot = makeRepo();
  fs.writeFileSync(path.join(repoRoot, 'src', 'real-file.js'), 'let retryCount = 0;');
  const [r] = checkCompletionClaimsInNote('Already present `retryCount` in src/real-file.js', repoRoot);
  assert.equal(r.verdict, 'true');
});

test('checkCompletionClaimsInNote: negated and non-matching phrases yield zero results', () => {
  const repoRoot = makeRepo();
  fs.writeFileSync(path.join(repoRoot, 'src', 'real-file.js'), 'let retryCount = 0;');
  const notes = [
    'This is not already implemented `retryCount` in src/real-file.js',
    "isn't already fixed `retryCount` in src/real-file.js",
    'already implementing `retryCount` in src/real-file.js',
    'already presented `retryCount` in src/real-file.js',
    'already existing `retryCount` in src/real-file.js',
  ];
  for (const note of notes) {
    assert.equal(checkCompletionClaimsInNote(note, repoRoot).length, 0, note);
  }
});

test('checkCompletionClaimsInNote: exists phrase naming an absent file -> verdict false', () => {
  const repoRoot = makeRepo();
  const [r] = checkCompletionClaimsInNote('Already exists `retryCount` in src/missing.js', repoRoot);
  assert.equal(r.verdict, 'false');
});

test('checkCompletionClaimsInNote: file-only exists claim with no symbol -> verdict unchecked', () => {
  const repoRoot = makeRepo();
  const [r] = checkCompletionClaimsInNote('src/real-file.js already exists', repoRoot);
  assert.equal(r.verdict, 'unchecked');
});

test('checkCompletionClaimsInNote: no path and no symbol -> verdict unchecked', () => {
  const repoRoot = makeRepo();
  const [r] = checkCompletionClaimsInNote('Already added somewhere in the module.', repoRoot);
  assert.equal(r.verdict, 'unchecked');
});

test('checkCompletionClaimsInNote: a file-only claim with no symbol -> verdict unchecked', () => {
  const repoRoot = makeRepo();
  const [r] = checkCompletionClaimsInNote('Already added in src/real-file.js', repoRoot);
  assert.equal(r.verdict, 'unchecked');
  assert.equal(r.found, false);
});

test('checkDraft does NOT stamp isCreateTarget on a path that merely happens to share a name with an unrelated create target', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'fact-checker-test-'));
  const draft = JSON.stringify([
    { mode: 'create', file: 'Docs/PRODUCT_SPEC.md', content: '# Spec' },
    { mode: 'edit', file: 'Docs/OTHER_MISSING.md', find: 'a', replace: 'b' },
  ]);

  const result = checkDraft(draft, dir);
  const other = result.fileChecks.find((c) => c.claimedPath === 'Docs/OTHER_MISSING.md');
  assert.equal(other.isCreateTarget, undefined);
});

test('checkDraft still flags a genuinely fabricated path referenced by an edit/delete (not the create target) as missing', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'fact-checker-test-'));
  const draft = JSON.stringify([
    { mode: 'create', file: 'Docs/PRODUCT_SPEC.md', content: '# Spec' },
    { mode: 'edit', file: 'src/does-not-exist.js', find: 'a', replace: 'b' },
  ]);

  const result = checkDraft(draft, dir);
  const missing = result.flags.filter((f) => f.type === 'missing-file').map((f) => f.detail);
  assert.deepEqual(missing, ['src/does-not-exist.js']);
});

// --- 2026-08-31: brain_dump_sort / secondbrain drafts name a `secondBrainPath` note
// destination. Filing a brand-new note (the path doesn't exist yet) is the normal case,
// not fabrication -- but the deterministic missing-file flag was still generated and fed
// to the reviewer as evidence. Done-task backlog: 7/8 brain_dump_sort tasks bounced at
// review on exactly this. Treat secondBrainPath the same as a Group B create target. ---

test('extractCreateModeTargets picks up a brain_dump_sort draft\'s secondBrainPath', () => {
  const draft = JSON.stringify({
    category: 'task',
    secondBrainPath: 'projects/screaming_goat_advertisement_concept.md',
    tags: ['advertising'],
    actionable: true,
  });
  assert.deepEqual([...extractCreateModeTargets(draft)], ['projects/screaming_goat_advertisement_concept.md']);
});

test('checkDraft does not flag a not-yet-existing secondBrainPath as missing-file, and stamps isCreateTarget on it', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'fact-checker-test-'));
  const draft = JSON.stringify({
    category: 'idea',
    secondBrainPath: 'agent_manager/ideas/send_to_chat.md',
    tags: ['agent-manager'],
    rationale: 'Feature idea for the chat panel.',
  });

  const result = checkDraft(draft, dir);
  assert.deepEqual(result.flags.filter((f) => f.type === 'missing-file'), [], 'no missing-file flag for the note destination');
  const check = result.fileChecks.find((c) => c.claimedPath === 'agent_manager/ideas/send_to_chat.md');
  assert.equal(check.exists, false);
  assert.equal(check.isCreateTarget, true, 'the explanation travels with the raw fileChecks entry the reviewer model reads');
});

test('checkDraft still flags a genuinely fabricated repo path in a brain_dump_sort draft that also carries a secondBrainPath', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'fact-checker-test-'));
  const draft = JSON.stringify({
    category: 'task',
    secondBrainPath: 'projects/new_note.md',
    rationale: 'This relates to code in src/totally-made-up-module.js which handles it.',
  });

  const result = checkDraft(draft, dir);
  const missing = result.flags.filter((f) => f.type === 'missing-file').map((f) => f.detail);
  assert.deepEqual(missing, ['src/totally-made-up-module.js'], 'the note destination is exempt; a fabricated code path is still caught');
});

// Regression, 2026-08-23: caught live -- a draft was rejected TWICE by a human reviewer
// for claiming "already resolved (commit 7261944)" with no diff or evidence, and that
// hash does not exist anywhere in the repo. checkFilePaths already catches a fabricated
// FILE reference deterministically before a review pass spends a token on it; this closes
// the same gap for a fabricated COMMIT reference.

test('extractClaimedCommits finds a commit hash following the word "commit"', () => {
  assert.deepEqual(extractClaimedCommits('already resolved (commit 7261944), nothing to do'), ['7261944']);
});

test('extractClaimedCommits finds a backtick-wrapped hash and lowercases it', () => {
  assert.deepEqual(extractClaimedCommits('see commit `ABC1234`'), ['abc1234']);
});

test('extractClaimedCommits dedupes repeated mentions of the same hash', () => {
  assert.deepEqual(extractClaimedCommits('fixed in commit abc1234. See also commit abc1234 for details.'), ['abc1234']);
});

test('extractClaimedCommits ignores a bare hex-looking string with no "commit" nearby', () => {
  assert.deepEqual(extractClaimedCommits('the value 7261944 appears in the config'), []);
});

test('checkCommitClaims flags a hash that does not exist in the repo as exists:false', () => {
  const { dir } = makeGitRepo();
  const result = checkCommitClaims('already resolved in commit 7261944', dir);
  assert.equal(result.length, 1);
  assert.equal(result[0].claimedHash, '7261944');
  assert.equal(result[0].exists, false);
});

test('checkCommitClaims confirms a hash that genuinely exists in the repo as exists:true', () => {
  const { dir, realHash } = makeGitRepo();
  const result = checkCommitClaims(`already resolved in commit ${realHash}`, dir);
  assert.equal(result.length, 1);
  assert.equal(result[0].exists, true);
});

test('checkCommitClaims reports exists:null (not false) when the repo/git itself is unavailable', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'fact-checker-nogit-test-')); // not a git repo
  const result = checkCommitClaims('already resolved in commit 7261944', dir);
  assert.equal(result.length, 1);
  assert.equal(result[0].exists, null);
});

test('checkDraft flags a fabricated commit reference and includes commitChecks in its return value', () => {
  const { dir } = makeGitRepo();
  const result = checkDraft('This was already resolved in commit 7261944, no changes needed.', dir);
  const fabricated = result.flags.filter((f) => f.type === 'fabricated-commit-reference');
  assert.deepEqual(fabricated, [{ type: 'fabricated-commit-reference', detail: '7261944' }]);
  assert.equal(result.commitChecks.length, 1);
});

test('checkDraft does NOT flag a real, existing commit hash', () => {
  const { dir, realHash } = makeGitRepo();
  const result = checkDraft(`This was already resolved in commit ${realHash}, no changes needed.`, dir);
  const fabricated = result.flags.filter((f) => f.type === 'fabricated-commit-reference');
  assert.deepEqual(fabricated, []);
});

// checkGroundedValues: newly-declared identifier exemption ------------------------------
// 2026-08-25, root-caused live via a real blocked task: a pure UI change legitimately
// introduced two brand-new JS constants (JOB_TYPE_FAMILIES, JOB_TYPE_FAMILY_BY_SOURCE) as
// part of a real `+const NAME = ...` line in its own diff, and both got flagged
// ungrounded-field -- a category error, not a false positive of the check's ORIGINAL
// purpose (a fabricated EXTERNAL data field, e.g. a GIS column name that's supposed to
// already exist upstream). A value the draft's own diff is DEFINING right now can never
// appear in grounding material that, by construction, predates the definition.

test('checkGroundedValues does not flag a newly-declared constant from a real +const line in the draft\'s own diff', () => {
  const draftText = [
    'Added grouping support.',
    '',
    '=== DIFF ===',
    'diff --git a/index.html b/index.html',
    '@@ -10,0 +11,3 @@',
    '+const JOB_TYPE_FAMILIES = [',
    '+  { key: "arch", members: ["arch_discovery"] },',
    '+];',
  ].join('\n');
  const sourceText = 'unrelated grounding material that never mentions that constant at all';

  const flags = checkGroundedValues(draftText, sourceText);
  assert.deepEqual(brief(flags), []);
});

test('checkGroundedValues still flags a genuinely fabricated field that is NOT declared anywhere in the diff', () => {
  const draftText = 'The response includes the FCV_CUR field for current value.';
  const sourceText = 'grounding material that never mentions that field at all';

  const flags = checkGroundedValues(draftText, sourceText);
  assert.deepEqual(brief(flags), [{ type: 'ungrounded-field', detail: 'FCV_CUR' }]);
});

test('checkGroundedValues does not exempt a field that merely APPEARS on a diff line without being declared', () => {
  // A reference to an ungrounded field inside a comment or a call, not a real declaration
  // of it, must still be flagged -- only an actual `const/let/var NAME =` counts.
  const draftText = [
    '=== DIFF ===',
    'diff --git a/index.html b/index.html',
    '@@ -10,0 +11,1 @@',
    '+  console.log(FCV_CUR);',
  ].join('\n');
  const sourceText = 'grounding material that never mentions that field at all';

  const flags = checkGroundedValues(draftText, sourceText);
  assert.deepEqual(brief(flags), [{ type: 'ungrounded-field', detail: 'FCV_CUR' }]);
});

// Regression, 2026-08-25, same day: the const/let/var-only version above was itself a
// real, live false-positive gap -- confirmed on two real blocked adhoc tasks (WIKILINK_RE
// = re.compile(...), PANEL_TOGGLES_HTML = _read_asset(...)), both legitimate new Python
// module-level constants that no JS keyword could ever match.
test('checkGroundedValues does not flag a newly-declared Python constant with no const/let/var keyword', () => {
  const draftText = [
    '=== DIFF ===',
    'diff --git a/build_notes.py b/build_notes.py',
    '@@ -5,0 +6,1 @@',
    '+WIKILINK_RE = re.compile(r"\\[\\[([^\\]\\|#]+)")',
  ].join('\n');
  const sourceText = 'unrelated grounding material that never mentions that pattern at all';

  const flags = checkGroundedValues(draftText, sourceText);
  assert.deepEqual(brief(flags), []);
});

test('checkGroundedValues still flags a real comparison (NAME == value) rather than treating it as a declaration', () => {
  const draftText = [
    '=== DIFF ===',
    'diff --git a/check.py b/check.py',
    '@@ -5,0 +6,1 @@',
    '+if FCV_CUR == expected:',
  ].join('\n');
  const sourceText = 'grounding material that never mentions that field at all';

  const flags = checkGroundedValues(draftText, sourceText);
  assert.deepEqual(brief(flags), [{ type: 'ungrounded-field', detail: 'FCV_CUR' }]);
});

// checkGroundedValues: destructuring and import alias exemption ------------------------
// 2026-12-23, root-caused live (SAW: `+const { MARKER: GOAL_TAG_MARKER } = require('./goal-tag-backfill.js')`
// was hard-blocked 'ungrounded-field' even though the diff declares the name on that very line).
// A name bound under a NEW identifier in a destructuring pattern or import alias is being
// DEFINED by the diff, so no pre-change grounding can contain it -- same category as the
// const/let/var exemption above. But a name taken over UNCHANGED (`const { A_B } = x`,
// `import { A_B } from`) is a claim the source module has it, so a made-up one must still
// be flagged. The property name (left of `:` or `as`) is never returned either.

const flagsFor = (line) => checkGroundedValues(['=== DIFF ===', 'diff --git a/index.js b/index.js', '@@ -10,0 +11,1 @@', line].join('\n'), 'grounding material that never mentions it').map((f) => f.detail);

test('a made-up name USED on a declaration line stays flagged: only the binding pattern declares names', () => {
  for (const line of [
    '+const x = { a: MADE_UP };',
    '+export const x = { a: 1, b: MADE_UP };',
    '+const r = run({ mode: MADE_UP });',
    '+let y = cond ? { k: MADE_UP } : z;',
    '+const f = () => ({ a: MADE_UP });',
    '+const list = [{ k: MADE_UP }];',
    '+const { a } = { a: MADE_UP };',
    '+const { K: GOOD_NAME } = f({ m: MADE_UP });',
    '+const x: { a: MADE_UP } = y;',
    '+const { MADE_UP: MADE_UP } = x;',
    '+foo({ a: MADE_UP });',
  ]) assert.deepEqual(flagsFor(line), ['MADE_UP'], line);
});

test('a name in a trailing comment, a string or a line that is not added declares nothing', () => {
  const { extractNewlyDeclaredIdentifiers } = require('./fact-checker.js');
  for (const line of [
    '+const x = 1; // { a: MADE_UP }',
    "+const s = '{ a: MADE_UP }';",
    "+import x from 'y'; // import * as MADE_UP from 'z'",
    ' const { K: MADE_UP } = x;',
    '-const { K: MADE_UP } = x;',
  ]) assert.deepEqual([...extractNewlyDeclaredIdentifiers(line)], [], line);
});

test('the renamed forms are declarations', () => {
  for (const line of ['+const { KEY: NEW_NAME } = x;', '+  let { a, KEY: NEW_NAME, b } = x;', "+import { x as NEW_NAME } from './m.js';", "+import * as NEW_NAME from './m.js';"]) assert.deepEqual(flagsFor(line), [], line);
});

test('a name bound under a new name on an indented line is a declaration too', () => {
  const draftText = ['=== DIFF ===', 'diff --git a/index.js b/index.js', '@@ -10,0 +11,1 @@', '+    const { KEY: NEW_NAME } = require("./m.js");'].join('\n');
  assert.deepEqual(checkGroundedValues(draftText, 'grounding material that never mentions it'), []);
});

test('checkGroundedValues still flags a name taken over UNCHANGED in destructuring (const { A_B } = x)', () => {
  const draftText = [
    '=== DIFF ===',
    'diff --git a/index.js b/index.js',
    '@@ -10,0 +11,1 @@',
    '+const { A_B } = require("./m.js");',
  ].join('\n');
  const sourceText = 'grounding material that never mentions that name at all';

  const flags = checkGroundedValues(draftText, sourceText);
  assert.deepEqual(brief(flags), [{ type: 'ungrounded-field', detail: 'A_B' }]);
});

test('checkGroundedValues still flags a name taken over UNCHANGED in import (import { A_B } from)', () => {
  const draftText = [
    '=== DIFF ===',
    'diff --git a/index.js b/index.js',
    '@@ -10,0 +11,1 @@',
    "+import { A_B } from './m.js';",
  ].join('\n');
  const sourceText = 'grounding material that never mentions that name at all';

  const flags = checkGroundedValues(draftText, sourceText);
  assert.deepEqual(brief(flags), [{ type: 'ungrounded-field', detail: 'A_B' }]);
});

test('checkGroundedValues does not flag a name bound under a new name in destructuring (const { KEY: A_B } = x)', () => {
  const draftText = [
    '=== DIFF ===',
    'diff --git a/index.js b/index.js',
    '@@ -10,0 +11,1 @@',
    "+const { MARKER: GOAL_TAG_MARKER } = require('./goal-tag-backfill.js');",
  ].join('\n');
  const sourceText = 'grounding material that never mentions that marker at all';

  const flags = checkGroundedValues(draftText, sourceText);
  assert.deepEqual(brief(flags), []);
});

test('checkGroundedValues does not flag several names bound under new names in one pattern', () => {
  const draftText = [
    '=== DIFF ===',
    'diff --git a/index.js b/index.js',
    '@@ -10,0 +11,1 @@',
    "+const { A: X_A, B: Y_B } = require('./m.js');",
  ].join('\n');
  const sourceText = 'grounding material that never mentions those names at all';

  const flags = checkGroundedValues(draftText, sourceText);
  assert.deepEqual(brief(flags), []);
});

test('checkGroundedValues does not flag a name imported under a new name (import { x as A_B })', () => {
  const draftText = [
    '=== DIFF ===',
    'diff --git a/index.js b/index.js',
    '@@ -10,0 +11,1 @@',
    "+import { UTIL as UTIL_HELPER } from './util.js';",
  ].join('\n');
  const sourceText = 'grounding material that never mentions that name at all';

  const flags = checkGroundedValues(draftText, sourceText);
  assert.deepEqual(brief(flags), []);
});

test('checkGroundedValues does not flag a namespace import bound under a new name (import * as A_B)', () => {
  const draftText = [
    '=== DIFF ===',
    'diff --git a/index.js b/index.js',
    '@@ -10,0 +11,1 @@',
    "+import * as GOAL_UTILS from './goal.js';",
  ].join('\n');
  const sourceText = 'grounding material that never mentions that name at all';

  const flags = checkGroundedValues(draftText, sourceText);
  assert.deepEqual(brief(flags), []);
});

// Mutant-kill tests (SAW 2026-12-23): each pins one branch of the rename rule so a weakened regex fails here.

test('a rename pattern with no = after the braces declares nothing (const { KEY: A_B } with no =)', () => {
  assert.deepEqual(flagsFor('+const { KEY: A_B };'), ['A_B']);
});

test('a rename pattern followed by == is a comparison, not a declaration (const { KEY: A_B } == x)', () => {
  assert.deepEqual(flagsFor('+const { KEY: A_B } == x;'), ['A_B']);
});

test('an import rename with no from clause declares nothing (import { x as A_B } without from)', () => {
  assert.deepEqual(flagsFor("+import { x as A_B } 'mod';"), ['A_B']);
});

test('a renamed part must match to its end: trailing junk or a default value does not declare the name', () => {
  assert.ok(flagsFor('+const { KEY: A_B junk } = x;').includes('A_B'));
  assert.ok(flagsFor('+const { K: A_B = 1 } = x;').includes('A_B'));
});

test('extractNewlyDeclaredIdentifiers does not return a property name (PROP_NAME in const { PROP_NAME: local } = x)', () => {
  const { extractNewlyDeclaredIdentifiers } = require('./fact-checker.js');
  const text = '+const { PROP_NAME: local } = require("./m.js");';
  const result = extractNewlyDeclaredIdentifiers(text);
  assert.equal(result.has('PROP_NAME'), false);
});

test('extractNewlyDeclaredIdentifiers does not return a name that appears only in a comment', () => {
  const { extractNewlyDeclaredIdentifiers } = require('./fact-checker.js');
  const text = '+// A_B is defined elsewhere';
  const result = extractNewlyDeclaredIdentifiers(text);
  assert.equal(result.has('A_B'), false);
});

test('extractNewlyDeclaredIdentifiers does not return a name that appears only in a string', () => {
  const { extractNewlyDeclaredIdentifiers } = require('./fact-checker.js');
  const text = "+console.log('A_B');";
  const result = extractNewlyDeclaredIdentifiers(text);
  assert.equal(result.has('A_B'), false);
});

test('extractNewlyDeclaredIdentifiers does not return a plain use (not a declaration)', () => {
  const { extractNewlyDeclaredIdentifiers } = require('./fact-checker.js');
  const text = '+const x = A_B;';
  const result = extractNewlyDeclaredIdentifiers(text);
  assert.equal(result.has('A_B'), false);
});

// checkGroundedValues: self-invented shell echo-marker exemption ------------------------
// 2026-09-08, root-caused live via a real blocked adhoc task (analytics-and-discovery.js
// file-decompose child): the draft's own agentic run really executed `node --check
// newfile.js && echo "NEWFILE_SYNTAX_OK"` in a sandboxed run_bash call, got real, live
// stdout back confirming the check passed, and cited that real result in its own report --
// flagged ungrounded-field anyway, because the marker is GIS_FIELD_RE-shaped and, being a
// private verification convention the model invented for itself, can never appear in any
// real repo source file. The 4th documented instance of this false-positive shape.

test('checkGroundedValues does not flag a self-invented echo success-marker the draft cites as real verification output', () => {
  const draftText = [
    'Ran the extraction script, then verified both files parse:',
    '`python3 extract.py && node --check newfile.js && echo "NEWFILE_SYNTAX_OK"`',
    'Real output: OK: 29 ranges removed; template 4921 -> 4076 lines; new file 873 lines',
    'NEWFILE_SYNTAX_OK',
  ].join('\n');
  const sourceText = 'unrelated grounding material that never mentions that marker at all';

  const flags = checkGroundedValues(draftText, sourceText);
  assert.deepEqual(brief(flags), []);
});

test('checkGroundedValues still flags a field that merely LOOKS like an echo marker but was never actually echoed', () => {
  // Same ALL_CAPS-with-underscores shape, but never appears as the argument of an echo
  // command anywhere in the draft -- must still be flagged as a real fabrication risk.
  const draftText = 'The upstream dataset exposes a NEWFILE_SYNTAX_OK status column.';
  const sourceText = 'grounding material that never mentions that field at all';

  const flags = checkGroundedValues(draftText, sourceText);
  assert.deepEqual(brief(flags), [{ type: 'ungrounded-field', detail: 'NEWFILE_SYNTAX_OK' }]);
});

test('checkGroundedValues exempts an echo marker whether or not it is quoted', () => {
  const draftText = 'Verified with: some_check.sh && echo INLINE_SYNTAX_OK';
  const sourceText = 'grounding material that never mentions that marker at all';

  const flags = checkGroundedValues(draftText, sourceText);
  assert.deepEqual(brief(flags), []);
});

// checkGroundedValues: named-external-service URL exemption -----------------------------
// 2026-08-25, root-caused live via a real blocked adhoc task: a human design-decision note
// in the task's own promptContext.rawText named a real third-party webhook service by name
// ("Default to ntfy") without ever spelling out its literal URL. The draft correctly cited
// https://ntfy.sh and https://ntfy.sh/docs/publish/ as documentation for that choice, and
// both got flagged ungrounded-url -- a literal URL for a service that lives entirely
// outside this repo can never appear in local grounding material, no matter how legitimate
// the citation is.

test('checkGroundedValues does not flag a URL whose domain was named by the human in the source material', () => {
  const draftText = 'POST the alert payload to https://ntfy.sh/docs/publish/ as documented.';
  const sourceText = 'HUMAN DESIGN DECISION: Default to ntfy (self-hostable, no account/API-key required).';

  const flags = checkGroundedValues(draftText, sourceText);
  assert.deepEqual(brief(flags), []);
});

test('checkGroundedValues still flags a fabricated URL whose domain was never named anywhere in the source material', () => {
  const draftText = 'POST the alert payload to https://totally-invented-service.example-real-tld.com/api.';
  const sourceText = 'HUMAN DESIGN DECISION: Default to ntfy (self-hostable, no account/API-key required).';

  const flags = checkGroundedValues(draftText, sourceText);
  assert.deepEqual(brief(flags), [{ type: 'ungrounded-url', detail: 'https://totally-invented-service.example-real-tld.com/api' }]);
});

// checkGroundedValues: dotted letter-octet placeholder host ------------------------------
// 2026-10-22, live: a README example {"url": "http://100.x.y.z:7450"} beside a real grounded URL hard-blocked a
// whole multi-chat draft as ungrounded-url.

test('checkGroundedValues does not flag a dotted x.y.z placeholder host', () => {
  const sourceText = 'AGENT_URL=http://100.96.112.78:7450';
  const draftText = 'e.g. http://100.96.112.78:7450 and http://100.x.y.z:7450 or http://x.x.x.x:7450';
  assert.deepEqual(brief(checkGroundedValues(draftText, sourceText)), []);
});

test('checkGroundedValues still flags an invented numeric address next to a placeholder one', () => {
  const sourceText = 'AGENT_URL=http://100.96.112.78:7450';
  const draftText = 'use http://100.x.y.z:7450 or http://10.231.4.9:7450';
  assert.deepEqual(brief(checkGroundedValues(draftText, sourceText)), [{ type: 'ungrounded-url', detail: 'http://10.231.4.9:7450' }]);
});

// checkGroundedValues: real-but-elsewhere-in-the-repo exemption --------------------------
// 2026-08-25, root-caused live via a real blocked adhoc task (a Hardware tab UI diff): the
// draft's own comment correctly cited AGENT_MANAGER_MIN_FREE_VRAM_MB -- a real, pre-
// existing env var defined in gpu-guard.js -- as justification for a design choice, and
// got flagged ungrounded-field anyway, because sourceText only ever covers files the DIFF
// itself touches/cites; a frontend-only diff never touches gpu-guard.js. More general than
// the newly-declared-field and named-service-URL exemptions above: this covers ANY real
// identifier that exists literally ANYWHERE in the actual tracked repo, via a real
// `git grep`, not just ones the task's own rawText happened to name.

test('checkGroundedValues does not flag a field that exists literally elsewhere in the real repo, even though the diff never touches that file', () => {
  const { dir } = makeGitRepo();
  fs.mkdirSync(path.join(dir, 'src'), { recursive: true });
  fs.writeFileSync(path.join(dir, 'src', 'gpu-guard.js'), "const MIN_FREE_VRAM_MB = Number(process.env.AGENT_MANAGER_MIN_FREE_VRAM_MB) || 4096;\n");
  execFileSync('git', ['add', 'src/gpu-guard.js'], { cwd: dir });
  execFileSync('git', ['commit', '-q', '-m', 'add gpu-guard'], { cwd: dir });

  const draftText = '// GPU VRAM headroom: gpu-guard.js already stops idle apps below its AGENT_MANAGER_MIN_FREE_VRAM_MB threshold.';
  const sourceText = 'unrelated frontend grounding material that never mentions VRAM at all';

  const flags = checkGroundedValues(draftText, sourceText, dir);
  assert.deepEqual(brief(flags), []);
});

// checkGroundedValues: unchanged diff context/removed lines are not new claims -----------
// 2026-08-26, root-caused live via a real blocked adhoc task (the Job List family-grouping
// change): PERFORMANCE_FIX_CANDIDATES -- a field that had existed in the target file for
// six days before this draft touched it -- got flagged ungrounded-field anyway, because it
// happened to sit in an UNCHANGED context line of the draft's own embedded diff (the git-
// grep repo fallback above is a real safety net, but depends on a live repoRoot at review
// time and isn't a substitute for not flagging a context line in the first place). A field
// that only ever appears on an unchanged (' ') or removed ('-') diff line -- never on a
// real '+' addition -- is never a new claim the draft is making, regardless of whether
// sourceText or the repo happen to confirm it too.
test('checkGroundedValues does not flag a field that only appears in an unchanged diff context line', () => {
  const draftText = [
    'RESOLUTION: implemented',
    '',
    '=== DIFF ===',
    'diff --git a/index.html b/index.html',
    'index 1111111..2222222 100644',
    '--- a/index.html',
    '+++ b/index.html',
    '@@ -10,3 +10,5 @@ const JOB_TYPES = [',
    "   { source: 'performance_fix', description: 'against PERFORMANCE_FIX_CANDIDATES.md.' },",
    ' ];',
    '+const JOB_TYPE_FAMILIES = [];',
  ].join('\n');
  const sourceText = 'unrelated grounding material that never mentions that field at all';

  const flags = checkGroundedValues(draftText, sourceText);
  assert.deepEqual(brief(flags), []);
});

test('checkGroundedValues still flags a field that does not exist anywhere in the real repo', () => {
  const { dir } = makeGitRepo();

  const draftText = 'The response includes the TOTALLY_FABRICATED_FIELD_XYZ for support.';
  const sourceText = 'grounding material that never mentions that field at all';

  const flags = checkGroundedValues(draftText, sourceText, dir);
  assert.deepEqual(brief(flags), [{ type: 'ungrounded-field', detail: 'TOTALLY_FABRICATED_FIELD_XYZ' }]);
});

test('checkGroundedValues does not flag a URL that exists literally elsewhere in the real repo', () => {
  const { dir } = makeGitRepo();
  fs.writeFileSync(path.join(dir, 'config.js'), "const DOCS_URL = 'https://real-internal-docs.example.test/page';\n");
  execFileSync('git', ['add', 'config.js'], { cwd: dir });
  execFileSync('git', ['commit', '-q', '-m', 'add config'], { cwd: dir });

  const draftText = 'See https://real-internal-docs.example.test/page for details.';
  const sourceText = 'unrelated grounding material';

  const flags = checkGroundedValues(draftText, sourceText, dir);
  assert.deepEqual(brief(flags), []);
});

// checkGroundedValues: a code assigned by the draft's own diff (SAW 2026-12-26, FF-6) --------
// e.code = 'LEDGER_MISSING' defines the code; reading it (e.code === ...) does not.

test('a code the draft assigns with e.code = NAME in an added line is not flagged (FF-6)', () => {
  const draftText = [
    '=== DIFF ===',
    'diff --git a/src/merge-batch-replay.js b/src/merge-batch-replay.js',
    '--- a/src/merge-batch-replay.js',
    '+++ b/src/merge-batch-replay.js',
    '@@ -1,0 +1,4 @@',
    "+  e.code = 'LEDGER_MISSING';",
    "+  if (e.code === 'LEDGER_MISSING') return null;",
  ].join('\n');
  assert.deepEqual(brief(checkGroundedValues(draftText, 'unrelated grounding material')), []);
});

test('a name only compared with e.code === NAME stays flagged', () => {
  const draftText = [
    '=== DIFF ===',
    'diff --git a/src/merge-batch-replay.js b/src/merge-batch-replay.js',
    '@@ -1,0 +1,1 @@',
    "+if (e.code === 'NEVER_DEFINED') return null;",
  ].join('\n');
  assert.deepEqual(brief(checkGroundedValues(draftText, 'unrelated grounding material')), [{ type: 'ungrounded-field', detail: 'NEVER_DEFINED' }]);
});

test('a name in a comment or in prose stays flagged', () => {
  const draftText = [
    '=== DIFF ===',
    'diff --git a/src/merge-batch-replay.js b/src/merge-batch-replay.js',
    '@@ -1,0 +1,2 @@',
    "+// e.code = 'COMMENT_ONLY_CODE'",
    "+const msg = \"set e.code = 'PROSE_ONLY_CODE' here\";",
  ].join('\n');
  const flags = brief(checkGroundedValues(draftText, 'unrelated grounding material'));
  assert.ok(flags.some((f) => f.detail === 'COMMENT_ONLY_CODE'));
  assert.ok(flags.some((f) => f.detail === 'PROSE_ONLY_CODE'));
});

test('a removed or unchanged line that assigns e.code = NAME does not define the code', () => {
  const draftText = [
    '=== DIFF ===',
    'diff --git a/src/merge-batch-replay.js b/src/merge-batch-replay.js',
    '--- a/src/merge-batch-replay.js',
    '+++ b/src/merge-batch-replay.js',
    '@@ -1,2 +1,2 @@',
    "-  e.code = 'REMOVED_CODE';",
    "   e.code = 'CONTEXT_CODE';",
    "+if (x === 'REMOVED_CODE' || x === 'CONTEXT_CODE') return null;",
  ].join('\n');
  const details = brief(checkGroundedValues(draftText, 'unrelated grounding material')).map((f) => f.detail);
  assert.ok(details.includes('REMOVED_CODE'));
  assert.ok(details.includes('CONTEXT_CODE'));
});

// checkGroundedValues: IP literal URLs are never exempt as "named service" -----------
// 2026-10-22: extractDomainRoot on an IPv4 host returns the third octet (e.g. '112'
// from 100.96.112.78), which appears incidentally in any other IP, version string,
// port, etc. in source text -- so an invented IP sharing that octet would previously
// slip through the high-precision named-service gate. Fix: extractDomainRoot returns
// null for any IP literal hostname, so isNamedServiceUrl never exempts it.

test('checkGroundedValues flags an invented IP that shares an octet with a grounded IP', () => {
  const sourceText = 'AGENT_URL=http://100.96.112.78:7450';
  const draftText = 'use http://100.96.112.99:7450 (invented, same third-octet)';
  const flags = checkGroundedValues(draftText, sourceText);
  assert.deepEqual(brief(flags), [{ type: 'ungrounded-url', detail: 'http://100.96.112.99:7450' }]);
});

test('checkGroundedValues does not flag an exact-grounded IP literal (substring match confirms it)', () => {
  const sourceText = 'AGENT_URL=http://100.96.112.78:7450';
  const draftText = 'use http://100.96.112.78:7450 (exact match)';
  const flags = checkGroundedValues(draftText, sourceText);
  assert.deepEqual(brief(flags), []);
});

test('checkGroundedValues flags an invented IPv6 literal', () => {
  const sourceText = 'See https://real-internal-docs.example.test/page';
  const draftText = 'also http://[2001:db8::1]:8080 (made up)';
  const flags = checkGroundedValues(draftText, sourceText);
  assert.deepEqual(brief(flags), [{ type: 'ungrounded-url', detail: 'http://[2001:db8::1' }]);
});

test('checkGroundedValues still exempts a named domain (ntfy.sh) grounded by name in source', () => {
  const sourceText = 'Default to ntfy for notifications: https://ntfy.sh/docs/publish/';
  const draftText = 'Use https://ntfy.sh/abc123 for the webhook endpoint.';
  const flags = checkGroundedValues(draftText, sourceText);
  assert.deepEqual(brief(flags), []);
});

// --- resolvedVia / imprecise-file-path (2026-08-30): a real file cited with a missing or
// wrong directory prefix is a citation nit, not fabrication. -----------------------------
const { resolveAgainstRepoDetailed } = require('./fact-checker.js');

test('resolveAgainstRepoDetailed reports how a path resolved (exact / prefix / basename)', () => {
  const repoRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'fact-checker-via-'));
  fs.mkdirSync(path.join(repoRoot, 'server'), { recursive: true });
  fs.writeFileSync(path.join(repoRoot, 'server', 'app.py'), '# app');
  fs.writeFileSync(path.join(repoRoot, 'top.js'), '// top');

  assert.equal(resolveAgainstRepoDetailed(repoRoot, 'top.js').resolvedVia, 'exact');
  assert.equal(resolveAgainstRepoDetailed(repoRoot, 'server/app.py').resolvedVia, 'exact');
  assert.equal(resolveAgainstRepoDetailed(repoRoot, 'app.py', ['server']).resolvedVia, 'prefix');
  assert.equal(resolveAgainstRepoDetailed(repoRoot, 'app.py', []).resolvedVia, 'basename'); // single basename match
  assert.equal(resolveAgainstRepoDetailed(repoRoot, 'nope.py', ['server']).resolvedPath, null);
});

test('resolveAgainstRepoDetailed disambiguates >1 basename match by preferring one under an extraRoot', () => {
  const repoRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'fact-checker-ambig-'));
  fs.mkdirSync(path.join(repoRoot, 'server', 'core'), { recursive: true });
  fs.mkdirSync(path.join(repoRoot, 'thirdparty'), { recursive: true });
  fs.writeFileSync(path.join(repoRoot, 'server', 'core', 'app.py'), '# real');
  fs.writeFileSync(path.join(repoRoot, 'thirdparty', 'app.py'), '# stray copy');

  // Neither tier-1 nor tier-2 (<root>/server/app.py, <root>/web/app.py) hits; the bare
  // basename walk finds 2 -> was null before; now prefers the one under an extraRoot.
  const r = resolveAgainstRepoDetailed(repoRoot, 'app.py', ['server', 'web']);
  assert.equal(r.resolvedPath, path.join(repoRoot, 'server', 'core', 'app.py'));
  assert.equal(r.resolvedVia, 'basename');
});

test('checkDraft: a real file cited with a wrong prefix -> imprecise-file-path flag, NOT missing-file', () => {
  const repoRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'fact-checker-imprecise-'));
  fs.mkdirSync(path.join(repoRoot, 'server'), { recursive: true });
  fs.writeFileSync(path.join(repoRoot, 'server', 'app.py'), '# app');

  const draft = "The NSFW gating is already wired through app.py's /api/nsfw endpoint.";
  const fc = checkDraft(draft, repoRoot, undefined, ['server']);
  assert.equal(fc.flags.some((f) => f.type === 'missing-file'), false, 'no fabrication flag for a real file');
  const imp = fc.flags.find((f) => f.type === 'imprecise-file-path');
  assert.ok(imp, 'an informational imprecise-file-path flag is emitted');
  assert.match(imp.detail, /app\.py -> server\/app\.py/);
  assert.equal(fc.fileChecks.find((f) => f.claimedPath === 'app.py').resolvedVia, 'prefix');
});

test('checkDraft: a genuinely absent file is still flagged missing-file', () => {
  const repoRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'fact-checker-absent-'));
  const fc = checkDraft('See totally-made-up.py for the implementation.', repoRoot, undefined, ['server']);
  assert.ok(fc.flags.some((f) => f.type === 'missing-file' && f.detail === 'totally-made-up.py'));
});

// existsLiterallyInRepo / checkGroundedValues: stacked-branch ref (2026-09-08 incident) ---
// A stacked task correctly citing a sibling's real, committed-but-unmerged value used to be
// hard-blocked ("cites a value that appears nowhere in its real grounding source") because
// existsLiterallyInRepo's git grep ran against the plain WORKING TREE (main), never the
// shared stacked branch the value actually lives on. `ref` (new optional arg, threaded from
// review-task.js's resolveGroundingRef) reads via the stacked ref's own tree instead.

function makeGitRepoWithOrigin() {
  const bareDir = fs.mkdtempSync(path.join(os.tmpdir(), 'fact-checker-stacked-origin-'));
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'fact-checker-stacked-repo-'));
  execFileSync('git', ['init', '--bare', '-b', 'main', bareDir]);
  execFileSync('git', ['clone', bareDir, dir]);
  execFileSync('git', ['config', 'user.email', 'test@example.com'], { cwd: dir });
  execFileSync('git', ['config', 'user.name', 'Test'], { cwd: dir });
  fs.writeFileSync(path.join(dir, 'README.md'), 'test');
  execFileSync('git', ['add', 'README.md'], { cwd: dir });
  execFileSync('git', ['commit', '-q', '-m', 'initial'], { cwd: dir });
  execFileSync('git', ['push', 'origin', 'main'], { cwd: dir });

  execFileSync('git', ['checkout', '-b', 'agent/stacked-family'], { cwd: dir });
  fs.mkdirSync(path.join(dir, 'src'), { recursive: true });
  fs.writeFileSync(path.join(dir, 'src', 'sibling.js'), 'const SIBLING_ONLY_FIELD = 1;\n');
  execFileSync('git', ['add', 'src/sibling.js'], { cwd: dir });
  execFileSync('git', ['commit', '-q', '-m', 'sibling commit'], { cwd: dir });
  execFileSync('git', ['push', 'origin', 'agent/stacked-family'], { cwd: dir });
  execFileSync('git', ['checkout', 'main'], { cwd: dir });

  return { dir };
}

test('checkGroundedValues does NOT flag a field that exists only on the given stacked ref', () => {
  const { dir } = makeGitRepoWithOrigin();
  const draftText = 'Wire this through SIBLING_ONLY_FIELD, already added by the sibling move task.';
  const sourceText = 'unrelated grounding material that never mentions this field';

  const flagsWithRef = checkGroundedValues(draftText, sourceText, dir, 'agent/stacked-family');
  assert.deepEqual(flagsWithRef, [], 'a value real on the stacked branch must not be flagged ungrounded');

  const flagsWithoutRef = checkGroundedValues(draftText, sourceText, dir);
  assert.deepEqual(brief(flagsWithoutRef), [{ type: 'ungrounded-field', detail: 'SIBLING_ONLY_FIELD' }],
    'without a ref (a non-stacked task), the same value is still correctly flagged -- proves this is not a blanket loosening of the gate');
});

test('checkDraft threads a ref through to still flag a genuinely fabricated field even when a ref is given', () => {
  const { dir } = makeGitRepoWithOrigin();
  const draftText = 'This relies on TOTALLY_MADE_UP_FIELD being set.';
  const sourceText = 'grounding material with no mention of this field';

  const fc = checkDraft(draftText, dir, sourceText, [], 'agent/stacked-family');
  assert.ok(fc.flags.some((f) => f.type === 'ungrounded-field' && f.detail === 'TOTALLY_MADE_UP_FIELD'),
    'a value that is fabricated everywhere, including on the stacked branch, must still be flagged');
});

// --- hub-branch resolution via gitRef: a file only on a stacked branch resolves --------------
test('resolveAgainstRepoDetailed resolves a file that exists only on a hub branch via gitRef', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'fact-checker-hub-'));
  try {
    const git = (...a) => execFileSync('git', a, { cwd: dir, stdio: 'pipe' });
    git('init', '-q');
    git('config', 'user.email', 'test@example.com');
    git('config', 'user.name', 'Test');
    fs.writeFileSync(path.join(dir, 'a.txt'), 'a');
    git('add', 'a.txt');
    git('commit', '-q', '-m', 'a');
    git('checkout', '-q', '-b', 'hub');
    fs.writeFileSync(path.join(dir, 'only-on-hub.js'), '// hub');
    git('add', 'only-on-hub.js');
    git('commit', '-q', '-m', 'hub');
    git('checkout', '-q', '-');
    assert.equal(resolveAgainstRepoDetailed(dir, 'only-on-hub.js', [], 'hub').resolvedVia, 'hub-branch');
    assert.equal(resolveAgainstRepoDetailed(dir, 'only-on-hub.js', []).resolvedPath, null);
    assert.equal(resolveAgainstRepoDetailed(dir, 'only-on-hub.js', [], 'no-such-ref').resolvedPath, null);
    assert.equal(resolveAgainstRepoDetailed(dir, 'a.txt', [], 'hub').resolvedVia, 'exact');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

// --- checkRevertsAPriorFix (2026-09-08) -------------------------------------------------
// Root-caused live: change-review-fix-ac-1 auto-drafted (and got approved) a revert of a
// `throw err` back to `continue`, unaware that `throw` was the deliberate resolution of an
// earlier, different, already-confirmed finding (AC-164). This is the deterministic,
// git-grounded gate that catches that class of edit before it ever reaches a review vote.

function makeRevertFixture() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'fact-checker-revert-test-'));
  execFileSync('git', ['init', '-q'], { cwd: dir });
  execFileSync('git', ['config', 'user.email', 'test@example.com'], { cwd: dir });
  execFileSync('git', ['config', 'user.name', 'Test'], { cwd: dir });

  const filePath = path.join(dir, 'sweep.js');
  fs.writeFileSync(filePath, "  for (const dir of DIRS) {\n    try { names = fs.readdirSync(dir); } catch { continue; }\n  }\n");
  execFileSync('git', ['add', 'sweep.js'], { cwd: dir });
  execFileSync('git', ['commit', '-q', '-m', 'initial sweep loop'], { cwd: dir });

  // The "prior confirmed fix" -- carries this pipeline's own AC-\d+ marker.
  fs.writeFileSync(filePath, "  for (const dir of DIRS) {\n    try { names = fs.readdirSync(dir); } catch (err) { if (err.code === 'ENOENT') continue; console.error(err); throw err; }\n  }\n");
  execFileSync('git', ['add', 'sweep.js'], { cwd: dir });
  execFileSync('git', ['commit', '-q', '-m', 'AC-164 · Bare catch swallows non-ENOENT filesystem errors'], { cwd: dir });

  return { dir, filePath };
}

test('checkRevertsAPriorFix flags an edit that reverts toward code removed by a prior AC-marked commit', () => {
  const { dir } = makeRevertFixture();
  const implementResponse = JSON.stringify([{
    file: 'sweep.js',
    mode: 'edit',
    find: "console.error(err); throw err; }",
    replace: "console.error(err); continue; }",
  }]);
  const flags = checkRevertsAPriorFix(implementResponse, dir);
  assert.equal(flags.length, 1);
  assert.equal(flags[0].type, 'reverts-a-prior-fix');
  assert.match(flags[0].subject, /AC-164/);
  assert.match(flags[0].detail, /sweep\.js/);
});

test('checkRevertsAPriorFix does not flag an edit to the same line that is NOT a revert (different transformation)', () => {
  const { dir } = makeRevertFixture();
  const implementResponse = JSON.stringify([{
    file: 'sweep.js',
    mode: 'edit',
    find: "console.error(err); throw err; }",
    replace: "logHardFailureAudit({ code: err.code }); throw err; }",
  }]);
  const flags = checkRevertsAPriorFix(implementResponse, dir);
  assert.deepEqual(brief(flags), []);
});

test('checkRevertsAPriorFix does not flag a revert of a commit with no AC-\\d+ marker (ordinary iteration, not undoing a confirmed fix)', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'fact-checker-revert-noac-'));
  execFileSync('git', ['init', '-q'], { cwd: dir });
  execFileSync('git', ['config', 'user.email', 'test@example.com'], { cwd: dir });
  execFileSync('git', ['config', 'user.name', 'Test'], { cwd: dir });
  const filePath = path.join(dir, 'sweep.js');
  fs.writeFileSync(filePath, "const x = 1;\n");
  execFileSync('git', ['add', 'sweep.js'], { cwd: dir });
  execFileSync('git', ['commit', '-q', '-m', 'initial'], { cwd: dir });
  fs.writeFileSync(filePath, "const x = 2;\n");
  execFileSync('git', ['add', 'sweep.js'], { cwd: dir });
  execFileSync('git', ['commit', '-q', '-m', 'just bump the constant, no AC marker here'], { cwd: dir });

  const implementResponse = JSON.stringify([{ file: 'sweep.js', mode: 'edit', find: 'const x = 2;', replace: 'const x = 1;' }]);
  const flags = checkRevertsAPriorFix(implementResponse, dir);
  assert.deepEqual(brief(flags), []);
});

test('checkRevertsAPriorFix is a no-op (never throws) with no git repo at all', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'fact-checker-revert-nogit-'));
  fs.writeFileSync(path.join(dir, 'sweep.js'), 'const x = 1;\n');
  const implementResponse = JSON.stringify([{ file: 'sweep.js', mode: 'edit', find: 'const x = 1;', replace: 'const x = 2;' }]);
  assert.doesNotThrow(() => checkRevertsAPriorFix(implementResponse, dir));
  assert.deepEqual(checkRevertsAPriorFix(implementResponse, dir), []);
});

test('checkRevertsAPriorFix returns [] for non-Group-B implementResponse (Group A markdown, not JSON)', () => {
  const { dir } = makeRevertFixture();
  assert.deepEqual(checkRevertsAPriorFix('Just a markdown writeup, not JSON.', dir), []);
});

test('checkDraft wires revertChecks into its own flags/return shape', () => {
  const { dir } = makeRevertFixture();
  const implementResponse = JSON.stringify([{
    file: 'sweep.js', mode: 'edit',
    find: "console.error(err); throw err; }", replace: "console.error(err); continue; }",
  }]);
  const fc = checkDraft(implementResponse, dir);
  assert.ok(fc.flags.some((f) => f.type === 'reverts-a-prior-fix'));
  assert.equal(fc.revertChecks.length, 1);
});

// --- Symbol-presence warning (HUB0136 1/3): a backtick-quoted identifier cited on the
// same line as a file:line citation should actually appear in the cited file's content.
// WARNING-ONLY by design -- the gate still passes and nothing is stripped; the miss just
// surfaces as a severity:'warning' entry in the result. ---

test('checkFileLineCitations passes the gate AND emits a symbol-not-found-in-cited-file warning when the backtick-quoted symbol is absent from the cited real file', () => {
  const repoRoot = makeRepo(); // src/real-file.js containing only `// real` -- no symbol in it
  const draftText = 'The `ghostSymbol` helper lives at src/real-file.js:1';
  const sourceText = 'grounding: src/real-file.js:1';

  const { unconfirmedCitations, warnings } = checkFileLineCitations(draftText, sourceText, repoRoot, ['src']);
  assert.deepEqual(unconfirmedCitations, [], 'the citation is grounded in sourceText, so the gate passes and nothing is stripped');
  assert.equal(warnings.length, 1);
  assert.equal(warnings[0].type, 'symbol-not-found-in-cited-file');
  assert.equal(warnings[0].identifier, 'ghostSymbol');
  assert.equal(warnings[0].citedFile, 'src/real-file.js');
  assert.equal(warnings[0].severity, 'warning');
});

test('checkFileLineCitations does NOT emit a symbol-not-found-in-cited-file warning when the backtick-quoted symbol is actually present in the cited real file', () => {
  const repoRoot = path.join(__dirname, '..'); // this repo: src/fact-checker.js really defines checkFileLineCitations
  const draftText = 'The `checkFileLineCitations` gate sits at src/fact-checker.js:645';
  const sourceText = 'grounding: src/fact-checker.js:645';

  const { unconfirmedCitations, warnings } = checkFileLineCitations(draftText, sourceText, repoRoot, ['src']);
  assert.deepEqual(unconfirmedCitations, []);
  assert.deepEqual(warnings.filter((w) => w.type === 'symbol-not-found-in-cited-file'), [], 'symbol exists in the file, so no warning');
});

test('checkFileLineCitations strips a line citing scripts/local-worker.sh:414 when sourceText lacks it', () => {
  const draftText = 'The INFRA_FAILURE_PATTERN regex lives at scripts/local-worker.sh:414.';
  const sourceText = 'unrelated grounding material';
  assert.deepEqual(
    checkFileLineCitations(draftText, sourceText).unconfirmedCitations,
    [draftText],
  );
});

test('checkFileLineCitations leaves a line citing src/agentic-draft-common.js:310 intact when sourceText contains it', () => {
  const draftText = 'The worktree helper is at src/agentic-draft-common.js:310.';
  const sourceText = 'See src/agentic-draft-common.js:310 for the helper.';
  assert.deepEqual(
    checkFileLineCitations(draftText, sourceText).unconfirmedCitations,
    [],
  );
});

test('checkFileLineCitations is a no-op for a bare path with no :NNN suffix', () => {
  const draftText = 'The worker script lives in scripts/local-worker.sh.';
  const sourceText = 'whatever';
  assert.deepEqual(
    checkFileLineCitations(draftText, sourceText).unconfirmedCitations,
    [],
  );
});

// --- checkCompletionClaimsInNote: "already in place / already inserted" claims in a
// note are verified against the LIVE repo (file exists, named function exists in it),
// fail-open on read errors, and return one candidate object per claim ---

test('checkCompletionClaimsInNote marks a real file path + real function as found:true', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'fact-checker-test-'));
  fs.mkdirSync(path.join(dir, 'src'), { recursive: true });
  fs.writeFileSync(
    path.join(dir, 'src', 'real-file.js'),
    'function realHelper(x) {\n  return x + 1;\n}\n',
  );

  const noteText = 'The retry loop and function realHelper in src/real-file.js are already in place, so this is done.';
  const results = checkCompletionClaimsInNote(noteText, dir);
  assert.equal(results.length, 1);
  assert.equal(results[0].found, true);
  assert.match(results[0].evidence, /realHelper.*confirmed/s);
});

test('checkCompletionClaimsInNote resolves a nonexistent path to found:false with an evidence note, without throwing (fail-open)', () => {
  const repoRoot = makeRepo();
  const noteText = 'The helper function ghostFn is already inserted in src/does-not-exist.js, so nothing more is needed.';

  let results;
  assert.doesNotThrow(() => {
    results = checkCompletionClaimsInNote(noteText, repoRoot);
  });
  assert.equal(results.length, 1);
  assert.equal(results[0].found, false);
  assert.equal(typeof results[0].evidence, 'string');
  assert.ok(results[0].evidence.length > 0, 'evidence note should be a non-empty string');
  assert.match(results[0].evidence, /file not found: src\/does-not-exist\.js/);
});

test('checkCompletionClaimsInNote returns [] for empty or undefined noteText', () => {
  const repoRoot = makeRepo();
  assert.deepEqual(checkCompletionClaimsInNote('', repoRoot), []);
  assert.deepEqual(checkCompletionClaimsInNote(undefined, repoRoot), []);
});


// --- create targets read from a unified diff (adhoc implement drafts are a summary + a plain diff, never JSON) -- brain dump #1647 --------
const NEW_FILE_DIFF = [
  'diff --git a/python/dashboard/test_thing.py b/python/dashboard/test_thing.py',
  'new file mode 100644', 'index 0000000..abc1234',
  '--- /dev/null', '+++ b/python/dashboard/test_thing.py', '@@ -0,0 +1,3 @@', '+import unittest', '+class T(unittest.TestCase): pass', '+',
  'diff --git a/src/existing.js b/src/existing.js', 'index 111..222 100644', '--- a/src/existing.js', '+++ b/src/existing.js', '@@ -1 +1 @@', '-a', '+b',
].join('\n');

test('extractDiffCreateTargets reads only the files a diff CREATES: new file mode / --- /dev/null, not modified, deleted or merely mentioned ones', () => {
  assert.deepEqual([...extractDiffCreateTargets(NEW_FILE_DIFF)], ['python/dashboard/test_thing.py']);
  assert.deepEqual([...extractDiffCreateTargets('--- /dev/null\n+++ b/docs/plain.md\n@@ -0,0 +1 @@\n+hi')], ['docs/plain.md'], 'a bare /dev/null pair without a diff --git header');
  const deleted = 'diff --git a/src/old.js b/src/old.js\ndeleted file mode 100644\nindex 1..0\n--- a/src/old.js\n+++ /dev/null\n@@ -1 +0,0 @@\n-x';
  assert.deepEqual([...extractDiffCreateTargets(deleted)], []);
  assert.deepEqual([...extractDiffCreateTargets('the draft adds a new file mode for src/ghost.js and --- /dev/null style thinking')], [], 'prose is not a diff');
  assert.deepEqual([...extractDiffCreateTargets('')], []);
  const two = NEW_FILE_DIFF + '\ndiff --git a/src/b.js b/src/b.js\nnew file mode 100644\n--- /dev/null\n+++ b/src/b.js\n@@ -0,0 +1 @@\n+x';
  assert.deepEqual([...extractDiffCreateTargets(two)].sort(), ['python/dashboard/test_thing.py', 'src/b.js']);
});

test('extractCreateModeTargets falls back to the diff headers for non-JSON text, and no longer prints a parse warning for it', () => {
  const warned = [];
  const orig = console.warn; console.warn = (...a) => warned.push(a);
  try {
    assert.deepEqual([...extractCreateModeTargets('Summary of the change.\n\n=== DIFF ===\n' + NEW_FILE_DIFF)], ['python/dashboard/test_thing.py']);
    assert.deepEqual([...extractCreateModeTargets('plain prose, no diff')], []);
  } finally { console.warn = orig; }
  assert.deepEqual(warned, []);
  // the JSON Group B path is unchanged
  assert.deepEqual([...extractCreateModeTargets(JSON.stringify([{ mode: 'create', file: 'src/n.js', content: 'x' }]))], ['src/n.js']);
});

test('checkDraft treats a file the diff creates as a create target (no missing-file flag), but still flags a path the draft invents and never creates', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'fact-checker-test-'));
  fs.mkdirSync(path.join(dir, 'src'), { recursive: true });
  fs.writeFileSync(path.join(dir, 'src', 'existing.js'), 'a\n');
  const draft = 'Added python/dashboard/test_thing.py (3 tests) and updated src/existing.js; also see src/invented-module.js.\n\nRESOLUTION: implemented\n\n=== DIFF ===\n' + NEW_FILE_DIFF;
  const result = checkDraft(draft, dir);
  const created = result.fileChecks.find((c) => c.claimedPath === 'python/dashboard/test_thing.py');
  assert.equal(created.exists, false, 'the file really is absent from the repo before the diff is applied');
  assert.equal(created.isCreateTarget, true, 'the explanation travels with the raw fileChecks entry the reviewer model reads');
  const missing = result.flags.filter((f) => f.type === 'missing-file').map((f) => f.detail);
  assert.ok(!missing.includes('python/dashboard/test_thing.py'));
  assert.ok(missing.includes('src/invented-module.js'), 'a path the draft invents and the diff never creates is still evidence of fabrication');
  const existing = result.fileChecks.find((c) => c.claimedPath === 'src/existing.js');
  assert.equal(existing.exists, true);
  assert.equal(existing.isCreateTarget, undefined, 'a file the diff only MODIFIES is not a create target');
});

test('checkDraft does not treat a path as created just because the prose says so: no diff header, no create target', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'fact-checker-test-'));
  const result = checkDraft('I created python/dashboard/test_thing.py which contains three tests.', dir);
  assert.deepEqual(result.flags.filter((f) => f.type === 'missing-file').map((f) => f.detail), ['python/dashboard/test_thing.py']);
});

test('extractDiffCreateTargets attributes a /dev/null marker to its OWN file header, never to a modified file listed just before it', () => {
  const modifiedFirst = [
    'diff --git a/src/modified.js b/src/modified.js', 'index 1..2 100644', '--- a/src/modified.js', '+++ b/src/modified.js',
    'diff --git a/src/created.js b/src/created.js', 'new file mode 100644', '--- /dev/null', '+++ b/src/created.js', '@@ -0,0 +1 @@', '+x',
  ].join('\n');
  assert.deepEqual([...extractDiffCreateTargets(modifiedFirst)], ['src/created.js']);
});

test('extractDiffCreateTargets finds a newly created BINARY file, which has a new file mode header but no ---/+++ lines', () => {
  const binary = ['diff --git a/assets/logo.png b/assets/logo.png', 'new file mode 100644', 'index 0000000..abc1234', 'GIT binary patch', 'literal 12', 'zcmZ?wbhEHb'].join('\n');
  assert.deepEqual([...extractDiffCreateTargets(binary)], ['assets/logo.png']);
});

// 2026-10-08: fixture URLs the draft itself adds in a TEST file are its own test data, not claims about the repo (TaxHarvest http_get_bytes cache task).
const { urlsOnlyInAddedTestFiles } = require('./fact-checker.js');
const diffOf = (...files) => files.map(([f, lines]) => `diff --git a/${f} b/${f}\nnew file mode 100644\n--- /dev/null\n+++ b/${f}\n@@ -0,0 +1,${lines.length} @@\n${lines.map((l) => `+${l}`).join('\n')}`).join('\n');
const SRC = 'unrelated grounding text with nothing in it';

test('checkGroundedValues: a URL that exists only in added TEST files is exempt; the same URL in a production file, in both, or only in prose is still flagged', () => {
  const testOnly = diffOf(['pkg/tests/test_cache.py', ['url = "http://ex.com/report/a.pdf"']]);
  assert.deepEqual(brief(checkGroundedValues(testOnly, SRC, null, null)), []);
  assert.deepEqual([...urlsOnlyInAddedTestFiles(testOnly)], ['http://ex.com/report/a.pdf']);

  const prod = diffOf(['pkg/cache.py', ['URL = "http://ex.com/report/a.pdf"']]);
  assert.deepEqual(checkGroundedValues(prod, SRC, null, null).map((f) => f.detail), ['http://ex.com/report/a.pdf']);

  const both = diffOf(['pkg/cache.py', ['URL = "http://ex.com/report/a.pdf"']], ['pkg/tests/test_cache.py', ['url = "http://ex.com/report/a.pdf"']]);
  assert.deepEqual(checkGroundedValues(both, SRC, null, null).map((f) => f.detail), ['http://ex.com/report/a.pdf'], 'a production file relies on it too');

  assert.deepEqual(checkGroundedValues('The fix fetches http://ex.com/report/a.pdf from the portal.', SRC, null, null).map((f) => f.detail), ['http://ex.com/report/a.pdf'], 'prose only');

  const proseAndTest = `Tests use http://ex.com/page.html.\n${diffOf(['src/foo.test.js', ['const u = "http://ex.com/page.html";']])}`;
  assert.deepEqual(brief(checkGroundedValues(proseAndTest, SRC, null, null)), [], 'prose describing the fixture does not veto it');
});

// 2026-12-24: one positive test per name the gate flagged before this change; each is flagged on the old src/fact-checker.js.
function diffFixture2026(lines, file = 'src/a.js', prose = 'Adds a change.') {
  return [prose, '', '=== DIFF ===', `diff --git a/${file} b/${file}`, `+++ b/${file}`, '@@ -1,2 +1,3 @@', ...lines].join('\n');
}
function flagsForDraft2026(draft) {
  const { checkGroundedValues } = require('./fact-checker.js');
  return checkGroundedValues(draft, 'unrelated grounding').map((f) => f.detail);
}

test('PROFESSION_KEYS named on an unchanged diff line is not flagged', () => {
  assert.deepEqual(flagsForDraft2026(diffFixture2026([' const PROFESSION_KEYS = ["a"];', '+const x = 1;'], 'src/a.js', 'Uses PROFESSION_KEYS.')), []);
});

test('INTAKE_BAD_TARGET_ID thrown as an error code by the draft is not flagged', () => {
  assert.deepEqual(flagsForDraft2026(diffFixture2026(['+throw fail("INTAKE_BAD_TARGET_ID", "bad");'])), []);
});

test('fsConstants.R_OK read through an fs.constants alias is not flagged', () => {
  assert.deepEqual(flagsForDraft2026(diffFixture2026(['+const fsConstants = require("fs").constants;', '+ok = fsConstants.R_OK;'])), []);
});

test('EXIT_OK declared by a Python tuple assignment in the draft is not flagged', () => {
  assert.deepEqual(flagsForDraft2026(diffFixture2026(['+EXIT_OK, EXIT_FINDING, EXIT_ERROR = 0, 1, 2;'], 'security/x.py')), []);
});

test('MODULE_NOT_FOUND in a Node error-code comparison is not flagged', () => {
  assert.deepEqual(flagsForDraft2026(diffFixture2026(['+if (err.code === "MODULE_NOT_FOUND") return null;'])), []);
});

test('a summary-only name, an invented json field, a bare identifier and an ERR_ name off the list stay flagged', () => {
  assert.deepEqual(flagsForDraft2026(diffFixture2026(['+const x = 1;'], 'src/a.js', 'The fix adds INVENTED_SETTING_NAME.')), ['INVENTED_SETTING_NAME']);
  assert.deepEqual(flagsForDraft2026(diffFixture2026(['+  "INVENTED_JSON_FIELD": 1'], 'data/x.json')), ['INVENTED_JSON_FIELD']);
  assert.deepEqual(flagsForDraft2026(diffFixture2026(['+x = INVENTED_BARE_NAME;'])), ['INVENTED_BARE_NAME']);
  assert.deepEqual(flagsForDraft2026(diffFixture2026(['+if (err.code === "ERR_SOCKET_TIMEOUT") return null;'])), ['ERR_SOCKET_TIMEOUT']);
});

test('an imported name absent from the repo stays flagged', () => {
  assert.deepEqual(flagsForDraft2026(diffFixture2026(['+const { NOT_IN_REPO_NAME } = require("./nowhere");'])), ['NOT_IN_REPO_NAME']);
});

test('LOAD_EXIT=0 and ISLENDABLE_CALLS=3 after PASS lines are not flagged', () => {
  assert.deepEqual(flagsForDraft2026('Checks:\nPASS LOAD_EXIT=0\nPASS ISLENDABLE_CALLS=3\n' + diffFixture2026(['+const x = 1;'], 'src/a.js', '')), []);
});

test('an invented setting name claimed to exist in code stays flagged, even on a PASS line', () => {
  assert.deepEqual(flagsForDraft2026(diffFixture2026(['+const x = 1;'], 'src/a.js', 'PASS the setting INVENTED_SETTING_NAME=on exists in the code.')), ['INVENTED_SETTING_NAME']);
});

test('an object-destructured key read is still flagged, while array and renamed-key declarations are not', () => {
  assert.deepEqual(flagsForDraft2026(diffFixture2026(['+const { INVENTED_THING_X } = process.env;'], 'src/a.js', 'Reads INVENTED_THING_X.')), ['INVENTED_THING_X']);
  assert.deepEqual(flagsForDraft2026(diffFixture2026(['+const { INVENTED_THING_X, id } = row;'], 'src/a.js', 'Reads INVENTED_THING_X.')), ['INVENTED_THING_X']);
  assert.deepEqual(flagsForDraft2026(diffFixture2026(['+const [NEW_ARRAY_NAME] = pair;'], 'src/a.js', 'Adds NEW_ARRAY_NAME.')), []);
  assert.deepEqual(flagsForDraft2026(diffFixture2026(['+const { key: NEW_RENAMED_NAME } = obj;'], 'src/a.js', 'Adds NEW_RENAMED_NAME.')), []);
});

test('an fs.constants member that Node does not define is still flagged; a real key is not', () => {
  assert.deepEqual(flagsForDraft2026(diffFixture2026(['+const c = fs.constants;', '+ok = c.INVENTED_THING_X;'], 'src/a.js', 'Reads INVENTED_THING_X.')), ['INVENTED_THING_X']);
  assert.deepEqual(flagsForDraft2026(diffFixture2026(['+const c = fs.constants;', '+ok = c.R_OK;'], 'src/a.js', 'Reads R_OK.')), []);
});

test('a name that is not the first argument of a thrown call, or sits in a comment, is still flagged', () => {
  assert.deepEqual(flagsForDraft2026(diffFixture2026([`+throw new Error(cfg.get('INVENTED_THING_X'));`], 'src/a.js', 'Adds a check.')), ['INVENTED_THING_X']);
  assert.deepEqual(flagsForDraft2026(diffFixture2026([`+// never throw here, see lookup('INVENTED_THING_X')`, '+const x = 1;'], 'src/a.js', 'Adds a check.')), ['INVENTED_THING_X']);
});

test('a name on an unchanged line stays exempt only while no added line names it: an added row.NAME is still flagged', () => {
  assert.deepEqual(flagsForDraft2026(diffFixture2026([' const c = INVENTED_THING_X;', '+const v = row.INVENTED_THING_X;'], 'src/a.js', 'Uses INVENTED_THING_X.')), ['INVENTED_THING_X']);
});

test('a DIFF marker quoted in the summary does not open the diff: a bullet naming a name is still flagged', () => {
  const draft = ['Summary:', '=== DIFF ===', '- The table has a INVENTED_THING_X column.', '', '=== DIFF ===', 'diff --git a/src/a.js b/src/a.js', '+++ b/src/a.js', '@@ -1,2 +1,3 @@', ' const x = 1;', '+const y = 2;'].join('\n');
  assert.deepEqual(flagsForDraft2026(draft), ['INVENTED_THING_X']);
});

test('a DIFF marker quoted inside an added line does not move the diff start: a name after it is still flagged', () => {
  const draft = ['Adds INVENTED_AFTER_QUOTE.', '', '=== DIFF ===', 'diff --git a/src/a.js b/src/a.js', '+++ b/src/a.js', '@@ -1,2 +1,4 @@', ' const c = 1;', '+const m = "=== DIFF ===";', '+const v = INVENTED_AFTER_QUOTE;'].join('\n');
  assert.deepEqual(flagsForDraft2026(draft), ['INVENTED_AFTER_QUOTE']);
});

test('a Python call argument on its own line is not a tuple assignment: NAME=30 inside an open call still flags', () => {
  assert.deepEqual(flagsForDraft2026(diffFixture2026(['+result = client.fetch(', '+  conn, INVENTED_KW_NAME=30)'], 'lib/x.py', 'Uses INVENTED_KW_NAME.')), ['INVENTED_KW_NAME']);
});

test('an error-code property outside a throw, or a code in a comment, is still flagged; err.code = NAME is accepted', () => {
  assert.deepEqual(flagsForDraft2026(diffFixture2026(["+db.find({ code: 'INVENTED_CODE_NAME' });"], 'src/a.js', 'Uses INVENTED_CODE_NAME.')), ['INVENTED_CODE_NAME']);
  assert.deepEqual(flagsForDraft2026(diffFixture2026(["+// err.code = 'INVENTED_CODE_NAME'", '+const x = 1;'], 'src/a.js', 'Adds a check.')), ['INVENTED_CODE_NAME']);
  assert.deepEqual(flagsForDraft2026(diffFixture2026(["+err.code = 'NEW_ERR_CODE_NAME';"], 'src/a.js', 'Sets NEW_ERR_CODE_NAME.')), []);
});

test('a name declared on one added line is not freed by row.NAME or arr[NAME] on another', () => {
  assert.deepEqual(flagsForDraft2026(diffFixture2026(['+const [ARR_CLASH_NAME] = pair;', '+const v = row.ARR_CLASH_NAME;'], 'src/a.js', 'Adds ARR_CLASH_NAME.')), ['ARR_CLASH_NAME']);
  assert.deepEqual(flagsForDraft2026(diffFixture2026(['+const [IDX_CLASH_NAME] = pair;', '+const v = arr[IDX_CLASH_NAME];'], 'src/a.js', 'Adds IDX_CLASH_NAME.')), ['IDX_CLASH_NAME']);
});

test('an fs.constants member that is not a real key stays flagged when read through an alias', () => {
  assert.deepEqual(flagsForDraft2026(diffFixture2026(['+const fsConstants = require("fs").constants;', '+ok = fsConstants.INVENTED_THING_X;'], 'src/a.js', 'Reads INVENTED_THING_X.')), ['INVENTED_THING_X']);
});

test('test-file recognition covers tests/ dirs, *.test.js/ts, *.spec.*, test_*.py and *_test.py, and nothing else', () => {
  const urlIn = (f) => [...urlsOnlyInAddedTestFiles(diffOf([f, ['x = "http://t.example.org/a"']]))].length;
  for (const f of ['a/tests/x.py', 'a/test/x.js', 'a/__tests__/x.ts', 'a/x.test.js', 'a/x.spec.tsx', 'a/test_x.py', 'a/x_test.py']) assert.equal(urlIn(f), 1, f);
  for (const f of ['a/contest.py', 'a/latest/x.py', 'a/attest.js', 'a/x.js', 'a/testing_notes.md']) assert.equal(urlIn(f), 0, f);
});

test('an ungrounded ALLCAPS field in a test file is still flagged (only URLs are exempt)', () => {
  const d = diffOf(['pkg/tests/test_cache.py', ['x = INVENTED_FIELD_NAME']]);
  assert.deepEqual(checkGroundedValues(d, SRC, null, null).map((f) => f.type), ['ungrounded-field']);
});

// checkGroundedValues: env var the draft's own diff reads -------------------------------------
// 2026-10-18, root-caused live: brain-dump 1890's review was hard-blocked on AGENT_MANAGER_EDIT_FILE_TIERS, an env switch
// the draft itself introduced by READING it (process.env.X) on an added line of an existing file -- the newly-declared
// exemption only knows `NAME =` lines. See extractEnvReadIdentifiers in fact-checker.js.

function envDraft(addedLines, { prose = 'Added a switch.', context = [] } = {}) {
  return [prose, '', '=== DIFF ===', 'diff --git a/src/a.js b/src/a.js', '@@ -1,2 +1,3 @@', ...context, ...addedLines].join('\n');
}

test('checkGroundedValues does not flag an env var read on an added line (JS, Python, shell forms)', () => {
  const { checkGroundedValues, extractEnvReadIdentifiers } = require('./fact-checker.js');
  const cases = [
    "+const on = process.env.AGENT_MANAGER_EDIT_FILE_TIERS === 'on';",
    "+const v = process.env['AGENT_MANAGER_EDIT_FILE_TIERS'];",
    "+v = os.environ['AGENT_MANAGER_EDIT_FILE_TIERS']",
    "+v = os.environ.get('AGENT_MANAGER_EDIT_FILE_TIERS', '')",
    "+v = os.getenv(\"AGENT_MANAGER_EDIT_FILE_TIERS\")",
    '+tiers="${AGENT_MANAGER_EDIT_FILE_TIERS:-off}"',
  ];
  for (const line of cases) {
    const draft = envDraft([line], { prose: 'Set AGENT_MANAGER_EDIT_FILE_TIERS=on to enable it.' });
    assert.deepEqual(brief(checkGroundedValues(draft, 'grounding that predates the switch')), [], line);
    assert.ok(extractEnvReadIdentifiers(draft).has('AGENT_MANAGER_EDIT_FILE_TIERS'), line);
  }
});

test('checkGroundedValues still flags a name only in prose, only on a context or removed line, or as a JS template constant', () => {
  const { checkGroundedValues } = require('./fact-checker.js');
  const flagged = (draft) => checkGroundedValues(draft, 'unrelated grounding').map((f) => f.detail);
  assert.deepEqual(flagged(envDraft(['+const x = 1;'], { prose: 'Set INVENTED_SWITCH_NAME=on.' })), ['INVENTED_SWITCH_NAME']);
  assert.deepEqual(flagged(envDraft(['+const x = 1;'], { prose: 'Uses CONTEXT_SWITCH.', context: [' const c = process.env.CONTEXT_SWITCH;'] })), []);
  assert.deepEqual(flagged(envDraft(['+const x = 1;'], { prose: 'Drops REMOVED_SWITCH.', context: ['-const c = process.env.REMOVED_SWITCH;'] })), []);
  assert.deepEqual(flagged(envDraft(['+const t = `${TEMPLATE_CONST_NAME}`;'])), ['TEMPLATE_CONST_NAME']);
});

// checkGroundedValues: env var read through an injected `env` parameter -----------------------------------------
// 2026-10-19, root-caused live: brain-dump 1896's review was blocked on env.AGENT_MANAGER_TRANSIENT_RETRY, read inside
// `function retryEnabled(env = process.env)` -- the codebase's own idiom. See ENV_READ_RE in fact-checker.js.

test('checkGroundedValues does not flag an env var read through an injected env parameter (JS dot, JS bracket, Python get), prose also naming it', () => {
  const { checkGroundedValues, extractEnvReadIdentifiers } = require('./fact-checker.js');
  for (const line of [
    "+function retryEnabled(env = process.env) { return String(env.AGENT_MANAGER_NEW_SWITCH || '') !== 'off'; }",
    "+  const on = env['AGENT_MANAGER_NEW_SWITCH'] === 'on';",
    '+  const on = env["AGENT_MANAGER_NEW_SWITCH"];',
    "+    v = env.get('AGENT_MANAGER_NEW_SWITCH', '')",
  ]) {
    const draft = envDraft([line], { prose: 'Set AGENT_MANAGER_NEW_SWITCH=off to disable it.' });
    assert.deepEqual(brief(checkGroundedValues(draft, 'grounding that predates the switch')), [], line);
    assert.ok(extractEnvReadIdentifiers(draft).has('AGENT_MANAGER_NEW_SWITCH'), line);
  }
});

test('checkGroundedValues still flags a name that only looks env-like: myenv.NAME, prose, context or removed lines, a JS template constant', () => {
  const { checkGroundedValues } = require('./fact-checker.js');
  const flagged = (draft) => checkGroundedValues(draft, 'unrelated grounding').map((f) => f.detail);
  assert.deepEqual(flagged(envDraft(['+const v = myenv.NOT_AN_ENV_READ;'])), ['NOT_AN_ENV_READ']);
  assert.deepEqual(flagged(envDraft(['+const x = 1;'], { prose: 'Uses PROSE_ONLY_SWITCH.' })), ['PROSE_ONLY_SWITCH']);
  assert.deepEqual(flagged(envDraft(['+const x = 1;'], { prose: 'Uses CONTEXT_ENV_NAME.', context: [' const c = env.CONTEXT_ENV_NAME;'] })), []);
  assert.deepEqual(flagged(envDraft(['+const x = 1;'], { prose: 'Drops REMOVED_ENV_NAME.', context: ['-const c = env.REMOVED_ENV_NAME;'] })), []);
  assert.deepEqual(flagged(envDraft(['+const t = `${TEMPLATE_CONSTANT_NAME}`;'])), ['TEMPLATE_CONSTANT_NAME']);
});

test('checkGroundedValues does not flag a setting name a helper is handed with env, or an _ENV constant holds; other string arguments stay checked', () => {
  const { checkGroundedValues } = require('./fact-checker.js');
  const flagged = (draft) => checkGroundedValues(draft, 'unrelated grounding').map((f) => f.detail);
  for (const line of [
    "+    escalation: { model: setting(env, 'YIELD_ESCALATION_MODEL') },",
    '+  const m = setting( process.env , "YIELD_ESCALATION_MODEL");',
    "+const LEDGER_ENV = 'YIELD_ESCALATION_MODEL';",
  ]) {
    assert.deepEqual(flagged(envDraft([line], { prose: 'Set YIELD_ESCALATION_MODEL to pick the model.' })), [], line);
  }
  assert.deepEqual(flagged(envDraft(["+const v = row('INVENTED_COLUMN_NAME');"])), ['INVENTED_COLUMN_NAME']);
  assert.deepEqual(flagged(envDraft(["+const v = setting(record, 'INVENTED_COLUMN_NAME');"])), ['INVENTED_COLUMN_NAME']);
});

// checkGroundedValues: fixture token only in an added test file ---------------------------------------
// 2026-10-19, root-caused live: brain-dump 1891's review was blocked on SENTINEL_THOUGHT, a dummy string in its new unit test. The
// gate already exempts a URL that lives only in the draft's own added test files (urlsOnlyInAddedTestFiles); fields had no such rule.

function twoFileDraft({ testPath, testLine, prodLine = null, prose = 'Added a test.' }) {
  const out = [prose, '', '=== DIFF ===', `diff --git a/${testPath} b/${testPath}`, '@@ -1,1 +1,2 @@', ' const a = 1;', testLine];
  if (prodLine) out.push('diff --git a/src/thing.js b/src/thing.js', '@@ -1,1 +1,2 @@', ' const b = 2;', prodLine);
  return out.join('\n');
}

test('checkGroundedValues does not flag an ALL_CAPS token inside a string literal on an added test-file line, even if prose mentions it (js, py, ts paths)', () => {
  const { checkGroundedValues, fieldsOnlyInAddedTestFiles } = require('./fact-checker.js');
  for (const [testPath, name, testLine] of [
    ['src/audit.test.js', 'SENTINEL_THOUGHT', "+  const text = 'SENTINEL_THOUGHT '.repeat(500);"],
    ['python/dashboard/test_viewer.py', 'FIXTURE_ROW_KEY', '+    row = {"FIXTURE_ROW_KEY": 1}'],
    ['tests/unit/thing.spec.ts', 'TS_FIXTURE_NAME', '+  expect(f(`TS_FIXTURE_NAME`)).toBe(1);'],
  ]) {
    const draft = twoFileDraft({ testPath, testLine, prose: `The test uses ${name} as a stand-in.` });
    assert.deepEqual(brief(checkGroundedValues(draft, 'grounding that predates the test')), [], testPath);
    assert.ok(fieldsOnlyInAddedTestFiles(draft).has(name), testPath);
  }
});

test('checkGroundedValues keeps flagging a bare identifier in test code, a token also used bare next to its string, and a comment-only mention', () => {
  const { checkGroundedValues } = require('./fact-checker.js');
  const flagged = (draft) => checkGroundedValues(draft, 'unrelated grounding').map((f) => f.detail);
  assert.deepEqual(flagged(twoFileDraft({ testPath: 'pkg/tests/test_cache.py', testLine: '+x = INVENTED_FIELD_NAME' })), ['INVENTED_FIELD_NAME'], 'bare reference: a symbol that should exist');
  assert.deepEqual(flagged(twoFileDraft({ testPath: 'src/a.test.js', testLine: "+  use(BARE_AND_STRING, 'BARE_AND_STRING');" })), ['BARE_AND_STRING'], 'also used bare on the same line');
  assert.deepEqual(flagged(twoFileDraft({ testPath: 'src/a.test.js', testLine: '+  // checks COMMENT_ONLY_NAME' })), ['COMMENT_ONLY_NAME'], 'a comment is not test data');
});

test('checkGroundedValues still flags the token when it is also on an added production line, only in prose, or only on a context or removed test line', () => {
  const { checkGroundedValues } = require('./fact-checker.js');
  const flagged = (draft) => checkGroundedValues(draft, 'unrelated grounding').map((f) => f.detail);
  assert.deepEqual(flagged(twoFileDraft({ testPath: 'src/a.test.js', testLine: "+  const x = 'FIXTURE_TOKEN';", prodLine: "+const y = 'FIXTURE_TOKEN';" })), ['FIXTURE_TOKEN'], 'a production line uses it too');
  assert.deepEqual(flagged(twoFileDraft({ testPath: 'src/a.test.js', testLine: '+  const x = 1;', prose: 'Mentions ONLY_IN_PROSE here.' })), ['ONLY_IN_PROSE']);
  assert.deepEqual(flagged(twoFileDraft({ testPath: 'src/a.test.js', testLine: ' const CONTEXT_FIXTURE = 1;', prose: 'Uses CONTEXT_FIXTURE.' })), []);
  assert.deepEqual(flagged(twoFileDraft({ testPath: 'src/a.test.js', testLine: '-const REMOVED_FIXTURE = 1;', prose: 'Drops REMOVED_FIXTURE.' })), []);
});

// checkGroundedValues: vendored third-party files ----------------------------------------------------
// 2026-10-24: vendoring dockview-core (a 540 KB minified library) was hard-blocked on hundreds of constants and URLs that belong to the library, not to
// the draft. The vendored file's own section is not scanned; everything else in the same diff still is.

const LIB_LINES = ['init(ENABLE_TRACKING, MEMORY_LEAK_WATCHER, "http://www.w3.org/2000/svg");'];

test('a vendored library file\'s own constants and URLs are not flagged', () => {
  for (const f of ['static/vendor/dockview.js', 'third_party/lib/x.js', 'node_modules/pkg/index.js', 'static/app.min.js', 'static/app.min.css', 'vendored/a.js']) {
    assert.deepEqual(checkGroundedValues(diffOf([f, LIB_LINES]), SRC, null, null), [], f);
  }
});

test('the same constants and URLs in a non-vendored file are still flagged', () => {
  const flags = checkGroundedValues(diffOf(['static/app.js', LIB_LINES]), SRC, null, null).map((f) => f.detail).sort();
  assert.deepEqual(flags, ['ENABLE_TRACKING', 'MEMORY_LEAK_WATCHER', 'http://www.w3.org/2000/svg']);
  // a name that merely contains the word is not a vendor directory
  assert.equal(checkGroundedValues(diffOf(['src/vendorize.js', LIB_LINES]), SRC, null, null).length, 3);
  assert.equal(checkGroundedValues(diffOf(['src/vendor.js', LIB_LINES]), SRC, null, null).length, 3);
  assert.equal(checkGroundedValues(diffOf(['src/myvendor/a.js', LIB_LINES]), SRC, null, null).length, 3, 'the directory name must be exactly vendor');
  assert.equal(checkGroundedValues(diffOf(['src/app.min.json', LIB_LINES]), SRC, null, null).length, 3);
});

test('a vendored file does not hide a fabricated value in another file of the same diff, or in prose', () => {
  const both = diffOf(['static/vendor/lib.js', LIB_LINES], ['README.md', ['Fetched from http://invented-host.test/x and uses FABRICATED_FIELD_X.']]);
  assert.deepEqual(checkGroundedValues(both, SRC, null, null).map((f) => f.detail).sort(), ['FABRICATED_FIELD_X', 'http://invented-host.test/x']);
  const prose = 'Cites http://made-up.test/a and MADE_UP_FIELD.\n\n=== DIFF ===\n' + diffOf(['static/vendor/lib.js', LIB_LINES]);
  assert.deepEqual(checkGroundedValues(prose, SRC, null, null).map((f) => f.detail).sort(), ['MADE_UP_FIELD', 'http://made-up.test/a']);
});

test('stripVendoredDiffSections blanks only the vendored sections and keeps line positions', () => {
  const d = diffOf(['a.js', ['one']], ['static/vendor/b.js', ['two', 'three']], ['c.js', ['four']]);
  const out = stripVendoredDiffSections(d).split('\n');
  assert.equal(out.length, d.split('\n').length);
  assert.ok(out.join('\n').includes('+one') && out.join('\n').includes('+four'));
  assert.ok(!out.join('\n').includes('+two') && !out.join('\n').includes('+three'));
  assert.equal(stripVendoredDiffSections(undefined), '');
});

// stripUnchangedDiffLines: the diff block ends at the first line that cannot belong to a hunk (CHANGE_REVIEW AC-83) -----------------
// A fabricated URL in prose AFTER the diff used to ride along as "still inside the diff" and was never scanned. A blank line INSIDE a hunk is a
// context line whose trailing space was stripped (common in model-written diffs) and must not end the block, or the unchanged context URLs after it
// are flagged (the false positive 69f0a4b fixed).

const FABRICATED_URL = 'https://totally-invented-service.example-real-tld.com/api';
const SOURCE_WITHOUT_URLS = 'Plain grounding text with no URLs in it.';

test('a fabricated URL in prose AFTER a diff block is flagged', () => {
  const draft = ['Summary.', '', 'diff --git a/src/a.js b/src/a.js', '@@ -1,2 +1,3 @@', ' const a = 1;', '+const b = 2;', '', `Afterwards call ${FABRICATED_URL} to confirm.`].join('\n');
  assert.deepEqual(brief(checkGroundedValues(draft, SOURCE_WITHOUT_URLS)), [{ type: 'ungrounded-url', detail: FABRICATED_URL }]);
});

test('a bullet, a tab-indented line or plain prose after the diff also ends the block, so a URL in it is flagged', () => {
  for (const after of [`* see ${FABRICATED_URL}`, `\tsee ${FABRICATED_URL}`, `Note: ${FABRICATED_URL}`]) {
    const draft = ['diff --git a/src/a.js b/src/a.js', '@@ -1 +1,2 @@', ' const a = 1;', '+const b = 2;', after].join('\n');
    const flags = checkGroundedValues(draft, SOURCE_WITHOUT_URLS);
    assert.deepEqual(flags.map((f) => f.detail), [FABRICATED_URL], after);
  }
});

test('a stripped-space blank context line inside a hunk does not end the block: later unchanged context URLs are not flagged', () => {
  const draft = ['diff --git a/src/a.js b/src/a.js', '@@ -1,4 +1,5 @@', ' const first = "https://old.zzctx1.io/a";', '', ' const second = "https://old.zzctx2.io/b";', '+const added = 1;'].join('\n');
  assert.deepEqual(brief(checkGroundedValues(draft, SOURCE_WITHOUT_URLS)), []);
});

test('removed and context URLs inside the diff are still never flagged, and an added URL still is', () => {
  const draft = ['diff --git a/src/a.js b/src/a.js', '@@ -1,3 +1,3 @@', ' const keep = "https://ctx.zzctx3.io/c";', '-const gone = "https://removed.zzrem.io/d";', `+const fresh = "${FABRICATED_URL}";`].join('\n');
  assert.deepEqual(checkGroundedValues(draft, SOURCE_WITHOUT_URLS).map((f) => f.detail), [FABRICATED_URL]);
});

test('once prose ends the diff block, later lines are prose too: an indented URL line after a prose line is flagged', () => {
  const draft = ['diff --git a/src/a.js b/src/a.js', '@@ -1 +1,2 @@', ' const a = 1;', '+const b = 2;', 'That is the change.', `  details at ${FABRICATED_URL}`].join('\n');
  assert.deepEqual(checkGroundedValues(draft, SOURCE_WITHOUT_URLS).map((f) => f.detail), [FABRICATED_URL]);
});

// 2026-11-02 stalled-task loop: ungrounded-field false positives on names the draft defines itself or the platform defines ---------------
const ufgDiff = (...added) => ['Summary.', '', '=== DIFF ===', 'diff --git a/deploy/x.sh b/deploy/x.sh', '@@ -0,0 +1,3 @@', ...added.map((l) => '+' + l)].join('\n');
const UFG_UNRELATED = 'grounding that mentions none of these names';

test('ungrounded-field: a Python annotated module constant the draft declares is not flagged', () => {
  const flags = checkGroundedValues(ufgDiff('RULE_TABLE: dict[str, bool] = {', 'NAME_LIST: Tuple[str, ...] = ("a", "b")'), UFG_UNRELATED);
  assert.deepEqual(brief(flags), []);
});

test('ungrounded-field: shell export/readonly/local declarations the draft adds are not flagged', () => {
  const flags = checkGroundedValues(ufgDiff('export BACKUP_TARGET=/srv/b', 'readonly RETRY_LIMIT=3', 'local WORK_DIR_NAME=x'), UFG_UNRELATED);
  assert.deepEqual(brief(flags), []);
});

test('ungrounded-field: an annotated-looking dict entry, a kwarg and a comparison are still not declarations', () => {
  assert.deepEqual(checkGroundedValues(ufgDiff('  "MADE_UP_KEY": value,'), UFG_UNRELATED).map((f) => f.detail), ['MADE_UP_KEY']);
  assert.deepEqual(checkGroundedValues(ufgDiff('call(MADE_UP_ARG=3)'), UFG_UNRELATED).map((f) => f.detail), ['MADE_UP_ARG']);
  assert.deepEqual(checkGroundedValues(ufgDiff('MADE_UP_CMP: x == y'), UFG_UNRELATED).map((f) => f.detail), ['MADE_UP_CMP']);
});

test('ungrounded-field: @NAME@ template placeholders on added lines are exempt, the same token in prose is not', () => {
  assert.deepEqual(checkGroundedValues(ufgDiff('ExecStart=@APP_DIR@/backup.sh --to=@BACKUP_TO@'), UFG_UNRELATED), []);
  const prose = ['The unit reads BACKUP_TO from the environment.', '', '=== DIFF ===', 'diff --git a/a b/a', '@@ -1 +1 @@', '+x'].join('\n');
  assert.deepEqual(checkGroundedValues(prose, UFG_UNRELATED).map((f) => f.detail), ['BACKUP_TO']);
});

test('ungrounded-field: language and OS constants are exempt, a made-up config key is still flagged', () => {
  const flags = checkGroundedValues(ufgDiff('DIR="$(dirname "${BASH_SOURCE[0]}")"', 'RestrictAddressFamilies=AF_INET AF_INET6 AF_UNIX', 'Environment=NODE_ENV=production', 'if (MADE_UP_LIMIT) {}'), UFG_UNRELATED);
  assert.deepEqual(flags.map((f) => f.detail), ['MADE_UP_LIMIT']);
});

// checkGroundedValues: ungrounded-field flags carry the cited value and the grounding source ---
test('checkGroundedValues attaches citedValue and grounding source to an ungrounded-field flag', () => {
  const draftText = 'The response includes the FABRICATED_CITED_FIELD_QQ for support.';
  const sourceText = 'grounding material that never mentions that field at all';

  const flags = checkGroundedValues(draftText, sourceText);
  assert.equal(flags.length, 1);
  assert.equal(flags[0].type, 'ungrounded-field');
  assert.equal(flags[0].detail, 'FABRICATED_CITED_FIELD_QQ');
  assert.equal(flags[0].citedValue, 'FABRICATED_CITED_FIELD_QQ');
  assert.equal(flags[0].groundingSource, sourceText);
  assert.equal(flags[0].groundingExcerpt, sourceText.slice(0, 200));
});

// 2026-11-04: acceptance criteria -- ungrounded-field failure message must include field name,
// context, and grounding source identifier for diagnosis without rerunning the pipeline.
test('ungrounded-field flag includes diagnostic information for all acceptance criteria', () => {
  const draftText = 'The response includes the TEST_EXIT field for exit handling.';
  const sourceText = 'grounding material that never mentions that field at all';

  const flags = checkGroundedValues(draftText, sourceText);
  assert.equal(flags.length, 1);
  const flag = flags[0];
  // Field name is included
  assert.equal(flag.type, 'ungrounded-field');
  assert.equal(flag.detail, 'TEST_EXIT');
  assert.equal(flag.citedValue, 'TEST_EXIT');
  // Grounding source is included (the actual text that was searched)
  assert.ok(flag.groundingSource, 'groundingSource must be present');
  assert.equal(flag.groundingSource, sourceText);
  // Grounding excerpt is included for quick diagnosis
  assert.ok(flag.groundingExcerpt, 'groundingExcerpt must be present');
  assert.ok(flag.groundingExcerpt.length <= 200, 'groundingExcerpt is at most 200 chars');
  assert.ok(flag.groundingExcerpt.length > 0, 'groundingExcerpt is not empty');
});

// 2026-11-04: regression for HUB0733/HUB0840/arch-import-anomalyco-opencode-168 -- a value
// the human named in the adhoc request must NOT be flagged as ungrounded when it appears in
// the draft's claims. This is the core bug being fixed.
test('adhoc draft citing a value present in rawText passes the deterministic gate', () => {
  // Simulate what get-grounding-source.js now produces for an adhoc task with rawText
  const rawText = 'Fix the TEST_EXIT handling in the adhoc pipeline.';
  const sourceText = `=== ADHOC REQUEST ===\n${rawText}\n\n=== DRAFT ===\nThe TEST_EXIT field is now handled correctly in the adhoc pipeline.`;
  const draftText = 'The TEST_EXIT field is now handled correctly in the adhoc pipeline.';

  const flags = checkGroundedValues(draftText, sourceText);
  // TEST_EXIT appears in sourceText, so it should NOT be flagged
  assert.equal(flags.length, 0);
});

test('adhoc draft citing a value ABSENT from rawText still fails the gate', () => {
  // Simulate what get-grounding-source.js produces for an adhoc task
  // The rawText does NOT contain XYZZY, and neither does any other part of sourceText
  const rawText = 'Fix the bug in the adhoc pipeline.';
  const sourceText = `=== ADHOC REQUEST ===\n${rawText}\n\nSome other grounding text that does not mention the field.`;
  const draftText = 'The XYZZY_NONSENSE_FIELD_999 is now handled correctly.';

  const flags = checkGroundedValues(draftText, sourceText);
  // XYZZY_NONSENSE_FIELD_999 does NOT appear in sourceText, so it SHOULD be flagged
  assert.equal(flags.length, 1);
  assert.equal(flags[0].type, 'ungrounded-field');
  assert.equal(flags[0].detail, 'XYZZY_NONSENSE_FIELD_999');
});

// 2026-12-04 (friction 2240): a shell assignment after if / if ! / elif / while / until / ! is a declaration by the draft; a name that is only read still flags.
function shellDiff(...added) {
  return ['=== DIFF ===', 'diff --git a/scripts/provision-node.sh b/scripts/provision-node.sh', '@@ -1,0 +2,' + added.length + ' @@', ...added.map((l) => '+' + l)].join('\n');
}
const NO_GROUNDING = 'grounding material that mentions none of these names';
test('checkGroundedValues exempts a shell variable assigned after `if !`', () => {
  assert.deepEqual(brief(checkGroundedValues(shellDiff('if ! NAME_X="$(cmd)"; then', '  exit 1', 'fi'), NO_GROUNDING)), []);
});
test('checkGroundedValues exempts a shell variable assigned after while, until, elif, if and a bare !', () => {
  for (const line of ['while NAME_Y=$(read); do', 'until NAME_Y=$(read); do', 'elif NAME_Y=$(read); then', 'if NAME_Y=$(read); then', '! NAME_Y=$(read) || exit 1']) {
    assert.deepEqual(brief(checkGroundedValues(shellDiff(line), NO_GROUNDING)), [], line);
  }
});
test('checkGroundedValues still flags a shell variable that is only read, never assigned, in the diff', () => {
  assert.deepEqual(brief(checkGroundedValues(shellDiff('echo "$NAME_Z"'), NO_GROUNDING)), [{ type: 'ungrounded-field', detail: 'NAME_Z' }]);
  assert.deepEqual(brief(checkGroundedValues(shellDiff('if [ -n "$NAME_Z" ]; then'), NO_GROUNDING)), [{ type: 'ungrounded-field', detail: 'NAME_Z' }]);
});
test('checkGroundedValues does not read a comparison after if as a declaration', () => {
  assert.deepEqual(brief(checkGroundedValues(shellDiff('if NAME_Q == "a"; then'), NO_GROUNDING)), [{ type: 'ungrounded-field', detail: 'NAME_Q' }]);
});

// --- a split's sub-tasks CREATE files: take create targets from the structured pieces ---

const { extractSplitCreateTargets } = require('./fact-checker.js');

test('split: a piece that says Create src/new-thing.js makes it an isCreateTarget with no missing-file flag', () => {
  const dir = makeRepo();
  const task = { adhocResolution: 'decompose', subTaskProposals: [
    { title: 'Add helper', rawText: 'Create src/new-thing.js exporting the helper.' },
    { title: 'Wire', rawText: 'Call the helper from the caller.' },
  ] };
  const draft = '1. Add helper: Create src/new-thing.js exporting the helper.\n2. Wire: Call the helper.';
  const result = checkDraft(draft, dir, undefined, ['src'], undefined, task);
  const check = result.fileChecks.find((c) => c.claimedPath === 'src/new-thing.js');
  assert.equal(check.exists, false);
  assert.equal(check.isCreateTarget, true);
  assert.deepEqual(result.flags.filter((f) => f.type === 'missing-file'), []);
});

test('split: a piece that edits a missing file keeps the missing-file flag', () => {
  const dir = makeRepo();
  const task = { adhocResolution: 'decompose', subTaskProposals: [
    { title: 'Fix loop', rawText: 'In src/not-there.js change the loop.' },
    { title: 'Other', rawText: 'Do something else.' },
  ] };
  const draft = '1. Fix loop: In src/not-there.js change the loop.';
  const result = checkDraft(draft, dir, undefined, ['src'], undefined, task);
  const check = result.fileChecks.find((c) => c.claimedPath === 'src/not-there.js');
  assert.equal(check.exists, false);
  assert.ok(!check.isCreateTarget);
  assert.deepEqual(result.flags.filter((f) => f.type === 'missing-file').map((f) => f.detail), ['src/not-there.js']);
});

test('split: text with no verb keeps the flag; files-list path is a create target only when the text calls it new', () => {
  const t = (pieces) => [...extractSplitCreateTargets({ adhocResolution: 'decompose', subTaskProposals: pieces })];
  assert.deepEqual(t([{ title: 'a', rawText: 'Something about src/x.js.' }, { title: 'b', rawText: 'y' }]), []);
  assert.deepEqual(t([{ title: 'a', rawText: 'Make the new src/x.js handler.', files: ['src/x.js'] }, { title: 'b', rawText: 'y' }]), []);
  assert.deepEqual(t([{ title: 'a', rawText: 'Create src/x.js and then edit src/x.js.' }, { title: 'b', rawText: 'y' }]), []);
});

// --- a create verb binds only to the path it governs (direct object, or called new) ---

function splitPieceCheck(rawText, claimed) {
  const dir = makeRepo();
  const task = { adhocResolution: 'decompose', subTaskProposals: [
    { title: 'Piece', rawText },
    { title: 'Other', rawText: 'Do something else.' },
  ] };
  const result = checkDraft(`1. Piece: ${rawText}`, dir, undefined, ['src'], undefined, task);
  const check = result.fileChecks.find((c) => c.claimedPath === claimed);
  return {
    isCreateTarget: Boolean(check && check.isCreateTarget),
    missing: result.flags.some((f) => f.type === 'missing-file' && f.detail === claimed),
  };
}

test('split: a create verb does not make an import, model, neighbour, guard or test subject a create target', () => {
  const cases = [
    'Add a guard so src/not-made.js handles null.',
    'Add tests for src/not-made.js.',
    'Create a helper that imports src/not-made.js.',
    'Create a wrapper around src/not-made.js.',
    'Create src/new-thing.js, which requires src/not-made.js.',
    'Create src/new-thing.js using src/not-made.js as the model.',
    'Do not create src/not-made.js.',
    'create a test beside src/not-made.js that calls atomizerAsk',
  ];
  for (const rawText of cases) {
    const r = splitPieceCheck(rawText, 'src/not-made.js');
    assert.equal(r.isCreateTarget, false, rawText);
    assert.equal(r.missing, true, rawText);
  }
});

test('split: Create X, Create the file X, Create a new file X and X (new) still make X a create target', () => {
  const cases = [
    'Create src/made-now.js for the helper.',
    'Create the file src/made-now.js for the helper.',
    'Create a new file src/made-now.js for the helper.',
    'src/made-now.js (new).',
  ];
  for (const rawText of cases) {
    const r = splitPieceCheck(rawText, 'src/made-now.js');
    assert.equal(r.isCreateTarget, true, rawText);
    assert.equal(r.missing, false, rawText);
  }
});

test('split: candidateSplitProposals is the fallback source', () => {
  const targets = extractSplitCreateTargets({ candidateSplitProposals: [{ title: 'a', problem: 'Add a new file src/cand-new.js for it.', files: 'src/cand-new.js' }] });
  assert.deepEqual([...targets], ['src/cand-new.js']);
});

test('non-split task carrying subTaskProposals is ignored; a diff draft is unchanged by the task argument', () => {
  const dir = makeRepo();
  const proposals = [{ title: 'a', rawText: 'Create src/new-thing.js.' }, { title: 'b', rawText: 'y' }];
  assert.equal(extractSplitCreateTargets({ subTaskProposals: proposals }).size, 0);
  const diff = 'diff --git a/src/made.js b/src/made.js\nnew file mode 100644\n--- /dev/null\n+++ b/src/made.js\n@@ -0,0 +1 @@\n+x\n';
  const before = checkDraft(diff, dir, undefined, ['src']);
  const after = checkDraft(diff, dir, undefined, ['src'], undefined, { subTaskProposals: proposals });
  assert.deepEqual(after, before);
});

// --- accepted wordings only (owner decision 2026-12-23): a flag wording keeps the missing-file flag; a create wording makes X a create target ---

const FLAG_WORDINGS = {
  'Do not create a new file X': 'Do not create a new file src/ghost.js.',
  'Avoid creating X': 'Avoid creating src/ghost.js.',
  'Instead of creating X, reuse Y': 'Instead of creating src/ghost.js, reuse src/reuse.js.',
  'We cannot create X': 'We cannot create src/ghost.js.',
  'There is no new file X': 'There is no new file src/ghost.js.',
  'Add X to the import list': 'Add src/ghost.js to the import list.',
  'Add X as an import in Y': 'Add src/ghost.js as an import in src/reuse.js.',
  'Add X, exporting f': 'Add src/ghost.js, exporting f.',
  'Add X tests': 'Add src/ghost.js tests.',
  "Add X's missing guard": "Add src/ghost.js's missing guard.",
  'Import the new X': 'Import the new src/ghost.js.',
  'Edit the new X handler': 'Edit the new src/ghost.js handler.',
  'Create a test for the new X': 'Create a test for the new src/ghost.js.',
  'Imports X (new)': 'Imports src/ghost.js (new).',
  'Once piece 1 has created X, call it': 'Once piece 1 has created src/ghost.js, call it.',
  'The code that creates X is broken': 'The code that creates src/ghost.js is broken.',
  'add X only if Y reads it': 'add src/ghost.js only if src/reuse.js reads it.',
  'Create src/ghost.jsx beside src/ghost.js (X is src/ghost.js)': 'Create src/ghost.jsx beside src/ghost.js.',
};

const CREATE_WORDINGS = {
  'Create X': 'Create src/ghost.js.',
  'Create the file X': 'Create the file src/ghost.js.',
  'Create a new test file X': 'Create a new test file src/ghost.js.',
  'Create the helper module X with tests': 'Create the helper module src/ghost.js with tests.',
  'Add a new file X, exporting f': 'Add a new file src/ghost.js, exporting f.',
  'X (new)': 'src/ghost.js (new).',
};

for (const [name, rawText] of Object.entries(FLAG_WORDINGS)) {
  test(`split flag wording "${name}" keeps the missing-file flag`, () => {
    const r = splitPieceCheck(rawText, 'src/ghost.js');
    assert.equal(r.isCreateTarget, false, rawText);
    assert.equal(r.missing, true, rawText);
  });
}

for (const [name, rawText] of Object.entries(CREATE_WORDINGS)) {
  test(`split create wording "${name}" makes X a create target`, () => {
    const r = splitPieceCheck(rawText, 'src/ghost.js');
    assert.equal(r.isCreateTarget, true, rawText);
    assert.equal(r.missing, false, rawText);
  });
}

test('split: an implemented record with candidateSplitProposals gives no create targets', () => {
  const task = { adhocResolution: 'implemented', candidateSplitProposals: [
    { title: 'a', rawText: 'Create src/ghost.js for it.', files: ['src/ghost.js'] },
    { title: 'b', rawText: 'y' },
  ] };
  assert.equal(extractSplitCreateTargets(task).size, 0);
  const dir = makeRepo();
  const result = checkDraft('1. a: Create src/ghost.js for it.', dir, undefined, ['src'], undefined, task);
  assert.ok(result.flags.some((f) => f.type === 'missing-file' && f.detail === 'src/ghost.js'));
});

// --- correction items 1-6 (owner correction 2026-12-23): one test per quoted sentence ---
const splitTargets = (pieces) => extractSplitCreateTargets({ adhocResolution: 'decompose', subTaskProposals: pieces });

test('split correction 1: an earlier piece that reads X keeps X flagged for the whole split', () => {
  assert.equal(splitTargets(['Read src/ghost.js to verify whether it is needed.', 'Create src/ghost.js with test cases.']).has('src/ghost.js'), false);
});

test('split correction 1: a later piece that mentions X does not block an earlier create', () => {
  assert.equal(splitTargets(['Create src/ghost.js with test cases.', 'Read src/ghost.js to verify.']).has('src/ghost.js'), true);
});

test('split correction 2: an absolute path (/tmp/x.js) is never a create target', () => {
  assert.equal(splitTargets(['Create /tmp/x.js with a guard.']).has('/tmp/x.js'), false);
});

test('split correction 2: a windows absolute path (C:\\x.js) is never a create target', () => {
  assert.equal(splitTargets(['Create C:\\x.js with a guard.']).has('/x.js'), false);
});

test('split correction 2: a path with a .. part is never a create target', () => {
  assert.equal(splitTargets(['Create ../x.js with a guard.']).has('../x.js'), false);
});

for (const s of ['Add src/ghost.js with a null guard.', 'Add src/ghost.js, which already exists, to the list.', 'Add src/ghost.js: fix.']) {
  test(`split correction 3: "${s}" stays flagged`, () => {
    assert.equal(splitTargets([s]).has('src/ghost.js'), false);
  });
}

test('split correction 4: "Create src/ghost.js?" stays flagged', () => {
  assert.equal(splitTargets(['Create src/ghost.js?']).has('src/ghost.js'), false);
});

test('split correction 4: after "Create X" the clause must not hold already, exists or done', () => {
  assert.equal(splitTargets(['Create src/ghost.js, already done.']).has('src/ghost.js'), false);
});

for (const w of ['out of scope', 'not', 'never', "don't"]) {
  test(`split correction 4: a bullet under a heading holding "${w}" stays flagged`, () => {
    assert.equal(splitTargets([`Scope (${w}):\n- Create src/ghost.js with tests.`]).has('src/ghost.js'), false);
  });
}

test('split correction 5: a files list alone never lifts a path to a create target', () => {
  assert.equal(splitTargets([{ title: 'a', rawText: 'Refactor src/ghost.js.', files: ['src/ghost.js'] }]).has('src/ghost.js'), false);
});

test('split correction 6: a create wording plus another mention of X in the same piece keeps X flagged (the v.other === 0 rule)', () => {
  assert.equal(splitTargets(['Create src/ghost.js with tests. Then read src/ghost.js.']).has('src/ghost.js'), false);
});

// --- 2026-12-24: the gate excuses a marker only when the draft's OWN last attempt's run_bash printed it ---
function gateTask(calls) {
  return { draftAttempts: [{ tiers: [{ toolCalls: { calls } }] }] };
}
function gateFlagged(draft, task) {
  return checkDraft(draft, makeRepo(), 'unrelated grounding', [], undefined, task).flags.map((f) => String(f.detail || ''));
}
const GATE_DRAFT = 'The check printed COMPILE_OK, so the file compiles.';

test('gate: a marker the last attempt run_bash printed via echo is excused; without that call it is flagged', () => {
  const call = { n: 1, tool: 'run_bash', argKeys: ['command'], bytes: 10, preview: 'python3 -m py_compile x.py && echo COMPILE_OK; grep' };
  assert.ok(!gateFlagged(GATE_DRAFT, gateTask([call])).some((d) => d.includes('COMPILE_OK')));
  assert.ok(gateFlagged(GATE_DRAFT, gateTask([])).some((d) => d.includes('COMPILE_OK')));
});

test('gate: a marker printed only in an EARLIER attempt is still flagged', () => {
  const task = { draftAttempts: [
    { tiers: [{ toolCalls: { calls: [{ tool: 'run_bash', preview: 'echo COMPILE_OK' }] } }] },
    { tiers: [{ toolCalls: { calls: [{ tool: 'run_bash', preview: 'ls' }] } }] },
  ] };
  assert.ok(gateFlagged(GATE_DRAFT, task).some((d) => d.includes('COMPILE_OK')));
});

test('gate: a marker found only in a grep or read_file call is still flagged', () => {
  const task = gateTask([
    { tool: 'grep_codebase', preview: 'echo COMPILE_OK' },
    { tool: 'read_file', preview: 'echo COMPILE_OK' },
  ]);
  assert.ok(gateFlagged(GATE_DRAFT, task).some((d) => d.includes('COMPILE_OK')));
});

test('gate: the unfinished last part of a cut preview is ignored; the finished part still counts', () => {
  const task = gateTask([{ tool: 'run_bash', preview: 'echo GREP_EXIT=$?; python3 check.py && echo FULL_OK\u2026' }]);
  const draft = 'Checks: GREP_EXIT=0 and FULL_OK both pass.';
  const flags = gateFlagged(draft, task);
  assert.ok(!flags.some((d) => d.includes('GREP_EXIT')), 'finished part excuses GREP_EXIT');
  assert.ok(flags.some((d) => d.includes('FULL_OK')), 'unfinished cut part excuses nothing');
});

test('gate: a label before $( is read, a name inside the substitution is not', () => {
  const task = gateTask([{ tool: 'run_bash', preview: 'echo GOOD_OK $(echo INNER_NAME) && echo LAST_OK' }]);
  const draft = 'Checks: GOOD_OK, LAST_OK and INNER_NAME pass.';
  const flags = gateFlagged(draft, task);
  assert.ok(flags.some((d) => d.includes('INNER_NAME')));
  assert.ok(!flags.some((d) => d.includes('GOOD_OK')));
  assert.ok(!flags.some((d) => d.includes('LAST_OK')));
});

test('gate: a saved prints list is used in place of the preview', () => {
  const task = gateTask([{ tool: 'run_bash', prints: ['GREP_EXIT'], preview: 'echo OTHER…' }]);
  const flags = gateFlagged('Checks: GREP_EXIT=0 pass.', task);
  assert.ok(!flags.some((d) => d.includes('GREP_EXIT')));
});

test('gate: a record without commands is still refused; a missing task is still refused', () => {
  assert.ok(gateFlagged(GATE_DRAFT, { draftAttempts: [{ tiers: [{}] }] }).some((d) => d.includes('COMPILE_OK')));
  assert.ok(gateFlagged(GATE_DRAFT, undefined).some((d) => d.includes('COMPILE_OK')));
});

test('gate: a two-line command that echoes one word and greps MADE_UP leaves MADE_UP refused (newline is not read as an echo argument)', () => {
  const { summariseToolCalls } = require('./draft-attempt-record.js');
  const log = [{ tool: 'run_bash', args: { command: 'echo start\ngrep -rn MADE_UP src' }, result: {} }];
  const task = gateTask(summariseToolCalls(log).calls);
  const draft = 'The grep shows MADE_UP is present in src.';
  assert.ok(gateFlagged(draft, task).some((d) => d.includes('MADE_UP')));
});

test('gate: a two-line command that echoes COMPILE_OK excuses COMPILE_OK', () => {
  const { summariseToolCalls } = require('./draft-attempt-record.js');
  const log = [{ tool: 'run_bash', args: { command: 'echo start\necho COMPILE_OK' }, result: {} }];
  const task = gateTask(summariseToolCalls(log).calls);
  assert.ok(!gateFlagged(GATE_DRAFT, task).some((d) => d.includes('COMPILE_OK')));
});

// --- diff header prefix handling (a/ and b/) and create targets for new files ---
const NEW_CREATE_DIFF = [
  'diff --git a/src/new-module.js b/src/new-module.js',
  'new file mode 100644',
  '--- /dev/null',
  '+++ b/src/new-module.js',
  '@@ -0,0 +1 @@',
  '+module.exports = 1;',
].join('\n');

test('extractFilePaths on a diff creating a new file returns the bare path once, with no a/ or b/ forms', () => {
  assert.deepEqual(extractFilePaths(NEW_CREATE_DIFF), ['src/new-module.js']);
});

test('extractFilePaths leaves ordinary prose a/real.js unchanged', () => {
  assert.deepEqual(extractFilePaths('See a/real.js for details.'), ['a/real.js']);
});

test('extractFilePaths lists a modified file once, with no a/ or b/ prefix', () => {
  const diff = ['diff --git a/src/mod.js b/src/mod.js', '--- a/src/mod.js', '+++ b/src/mod.js', '@@ -1 +1 @@', '-x', '+y'].join('\n');
  assert.deepEqual(extractFilePaths(diff), ['src/mod.js']);
});

test('extractDiffCreateTargets finds a path created by a diff --git header with new file mode', () => {
  assert.ok(extractDiffCreateTargets(NEW_CREATE_DIFF).has('src/new-module.js'));
});

test('extractDiffCreateTargets finds a path created by a --- /dev/null and +++ b/ pair with no diff --git header', () => {
  const diff = ['--- /dev/null', '+++ b/src/bare-new.js', '@@ -0,0 +1 @@', '+x'].join('\n');
  assert.deepEqual([...extractDiffCreateTargets(diff)], ['src/bare-new.js']);
});

test('extractDiffCreateTargets ignores modified and deleted files', () => {
  const diff = [
    'diff --git a/src/mod.js b/src/mod.js', '--- a/src/mod.js', '+++ b/src/mod.js', '@@ -1 +1 @@', '-x', '+y',
    'diff --git a/src/gone.js b/src/gone.js', 'deleted file mode 100644', '--- a/src/gone.js', '+++ /dev/null', '@@ -1 +0,0 @@', '-z',
  ].join('\n');
  assert.equal(extractDiffCreateTargets(diff).size, 0);
});

test('checkFilePaths on a diff that creates a file reports the bare path once, with no a/ or b/ form', () => {
  const checks = checkFilePaths(NEW_CREATE_DIFF, makeRepo(), ['src']);
  assert.deepEqual(checks.map((c) => c.claimedPath), ['src/new-module.js']);
});
