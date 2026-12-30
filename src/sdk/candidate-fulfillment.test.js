'use strict';
require('../test-tmp-cleanup');   // removes the temp folders this file makes (src/test-tmp-cleanup.js)

// Unit coverage for the confidence-aware anchoring added 2026-09-05 (context-trim-sweep
// plan): windowFetchedFileContent now returns { text, confidence, anchorCount,
// usedSnippetFuzzyMatch } instead of a bare string, and a too-generic (>MAX_ANCHOR_
// OCCURRENCES) symbol is demoted to a weak rank-3 fallback instead of being dropped
// entirely. See src/task-sources.test.js's much larger pre-existing windowFetchedFileContent
// suite (re-exported via task-sources.js) for the original anchor-selection behavior this
// builds on -- this file covers only the NEW confidence-tier surface.

const assert = require('assert/strict');
const { test } = require('node:test');
const { windowFetchedFileContent } = require('./candidate-fulfillment.js');
const { selectAnchorHits, collectAnchorHits } = require('./lib/file-grounding.js');

// Bare-identifier fallback anchoring (step 1 of 3): a prose-only section that names a rare identifier, with no backticks and no Snippet: block, is still anchored.
test('windowFetchedFileContent: a bare rare identifier named in prose (no backticks) anchors a strong window when it occurs twice in a 20 KB file', () => {
  const padding = 'x'.repeat(10000);
  const content = `${padding}\nsome_rare_function();\n${padding}\nsome_rare_function();\n${padding}`;
  const section = 'Problem:\nThe some_rare_function helper drops errors.\n\nSolution:\nFix it.';
  const result = windowFetchedFileContent(content, section);
  assert.equal(result.confidence, 'strong');
  assert.match(result.text, /some_rare_function/);
});

test('windowFetchedFileContent: a section whose only bare tokens are function, the and value yields none', () => {
  const content = 'y'.repeat(20000);
  const section = 'Problem:\nThe function must return a value of the data type.\n\nSolution:\nFix it.';
  const result = windowFetchedFileContent(content, section);
  assert.equal(result.confidence, 'none');
});

test('windowFetchedFileContent: a real Snippet: block wins at rank 0 over a bare identifier named in the same section', () => {
  const padding = 'x'.repeat(9000);
  const content = `${padding}\nfunction realTarget() { return 1; }\n${padding}\nsome_rare_function();\n${padding}`;
  const section = [
    'Files: foo.js',
    'Snippet:',
    '```',
    'function realTarget() { return 1; }',
    '```',
    '',
    'Problem:\nThe some_rare_function call is wrong.',
  ].join('\n');
  const result = windowFetchedFileContent(content, section, 2000);
  assert.equal(result.usedSnippetFuzzyMatch, true);
  assert.match(result.text, /realTarget/);
});

test('windowFetchedFileContent: content under the cap is returned unchanged with strong confidence', () => {
  const content = 'small content, well under the cap';
  const result = windowFetchedFileContent(content, 'Problem:\n`whatever`', 2000);
  assert.equal(result.text, content);
  assert.equal(result.confidence, 'strong');
});

test('windowFetchedFileContent: a real quoted-symbol anchor yields strong confidence, no low-confidence marker', () => {
  const padding = 'x'.repeat(9000);
  const content = `${padding}\nfunction realTarget() { return 1; }\n${padding}`;
  const section = 'Problem:\nThe `realTarget` function has a bug.\n\nSolution:\nFix it.';

  const result = windowFetchedFileContent(content, section, 2000);

  assert.equal(result.confidence, 'strong');
  assert.equal(result.usedSnippetFuzzyMatch, false);
  assert.match(result.text, /realTarget/);
  assert.doesNotMatch(result.text, /LOW-CONFIDENCE GROUNDING/);
});

test('windowFetchedFileContent: a fuzzy-matched Snippet: field yields strong confidence with usedSnippetFuzzyMatch true', () => {
  const padding = 'x'.repeat(9000);
  const content = `${padding}\nfunction realTarget() { return 1; }\n${padding}`;
  const section = [
    'Files: foo.js',
    'Snippet:',
    '```',
    'function realTarget() { return 1; }',
    '```',
    '',
    'Problem:\nSomething paraphrased and unhelpful.',
  ].join('\n');

  const result = windowFetchedFileContent(content, section, 2000);

  assert.equal(result.confidence, 'strong');
  assert.equal(result.usedSnippetFuzzyMatch, true);
});

test('windowFetchedFileContent: a symbol occurring more than MAX_ANCHOR_OCCURRENCES times falls back to a single weak window instead of being dropped', () => {
  // 30 occurrences of `result` (too generic) plus one real, specific symbol elsewhere in
  // the file that the candidate does NOT quote -- so the only anchor available is the
  // over-common one, and it must still produce a targeted (non-flat-truncated) window.
  const noisyLine = 'const result = compute();\n';
  const content = noisyLine.repeat(400) + 'function neverQuoted() {}\n';
  const section = 'Solution:\nFix how `result` is handled throughout.';

  const result = windowFetchedFileContent(content, section, 2000);

  assert.equal(result.confidence, 'weak');
  assert.equal(result.anchorCount, 1);
  assert.equal(result.usedSnippetFuzzyMatch, false);
  assert.match(result.text, /LOW-CONFIDENCE GROUNDING/);
  assert.match(result.text, /result = compute/, 'the weak fallback must still center on the (over-common) anchor, not byte 0');
});

test('windowFetchedFileContent: zero anchors at all falls back to flat truncation with confidence "none" and the low-confidence marker', () => {
  const content = `start-marker\n${'x'.repeat(9000)}`;
  const section = 'Problem:\nSomething about `aSymbolThatIsNotInTheFile`.\n\nSolution:\nFix it.';

  const result = windowFetchedFileContent(content, section, 2000);

  assert.equal(result.confidence, 'none');
  assert.equal(result.anchorCount, 0);
  assert.match(result.text, /start-marker/);
  assert.match(result.text, /LOW-CONFIDENCE GROUNDING/);
});

// Direct regression test for observability-fix-ac-111 (2026-09-04): the frozen Snippet
// referenced a function that no longer exists, and every other candidate symbol occurred
// more than MAX_ANCHOR_OCCURRENCES times in the real file -- before this fix, ALL of them
// were dropped, leaving only unrelated/false-positive matches spread across the whole
// budget as if confident. After this fix, a too-common symbol still anchors (weakly) and
// is never treated as confident enough to justify the multi-region path.
test('windowFetchedFileContent: AC-111 regression -- stale Snippet + all-too-common symbols never fake confidence (a real bare identifier anchors instead)', () => {
  const commonLine = 'logger.info("noop")\n';
  const content = commonLine.repeat(50)
    + 'def handle_request():\n    pass\n'
    + commonLine.repeat(50);
  const section = [
    'Files: app.py',
    'Snippet:',
    '```',
    'def _reports_root():\n    return ROOT', // no longer exists in `content`
    '```',
    '',
    'Problem:\nThe `logger.info` calls in handle_request swallow real errors.',
    '\nSolution:\nFix it.',
  ].join('\n');

  const result = windowFetchedFileContent(content, section, 1000);

  assert.equal(result.usedSnippetFuzzyMatch, false, 'the stale Snippet must not fuzzy-match the current file');
  // Bare-identifier fallback (step 1 of 3): `handle_request` is named in the prose and occurs once in the file, so it is a real rank-1 anchor and the window is strong.
  // The stale Snippet still contributes nothing (usedSnippetFuzzyMatch is false above), and the too-common `logger.info` never widens the window into a multi-region spread.
  assert.equal(result.confidence, 'strong');
  assert.equal(result.anchorCount, 1, 'one anchor (handle_request), never a multi-region spread across too-common hits');
  assert.match(result.text, /handle_request/);
  assert.doesNotMatch(result.text, /LOW-CONFIDENCE GROUNDING/);
});

test('collectAnchorHits: a too-common symbol is still returned (rank 3), not dropped outright', () => {
  const content = Array.from({ length: 30 }, () => 'const result = get();').join('\n') + '\nfunction theOneThing() {}\n';
  const hits = collectAnchorHits(content, 'Solution:\nfix `result` handling in `theOneThing`.');

  const resultHit = hits.find((h) => content.slice(h.index).startsWith('result'));
  assert.ok(resultHit, '`result` must still appear as SOME hit (rank 3), not be dropped entirely');
  assert.equal(resultHit.rank, 3);

  const theOneThingHit = hits.find((h) => content.slice(h.index).startsWith('theOneThing'));
  assert.ok(theOneThingHit);
  assert.equal(theOneThingHit.rank, 1);
});

// ---- long quoted code + file tail anchors (2026-10-04, arch-review-ac-42) ----------------------------------------------------------------------------------------------
// The drafter was shown 6943 of 15614 chars (confidence 'strong') and never the file's last statement, which the candidate quoted flattened onto one line and which the file
// lays out over several. A backtick span > 80 chars is now an anchor (rank 0.5, whitespace-insensitive), and a tail cue adds an end-of-file anchor that only ever sits NEXT TO a real anchor.
const pad = (n) => 'x'.repeat(n);
const SYMBOLS = ['alphaOne', 'betaTwo', 'gammaThree', 'deltaFour', 'epsilonFive'];
const EARLY = SYMBOLS.map((s) => `${pad(600)}\nfunction ${s}() {}\n`).join('');
const TAIL_STMT = "run()\n  .catch((e) => { console.error('FAILED:', e); process.exitCode = 1; })\n  .finally(async () => { await db.close(); });\n";
const TAIL_QUOTE = "`run().catch((e) => { console.error('FAILED:', e); process.exitCode = 1; }).finally(async () => { await db.close(); })`";
const LONG_FILE = EARLY + pad(9000) + '\n' + TAIL_STMT;

test('windowFetchedFileContent: a long quoted statement near the END of the file is inside the window next to five early symbol anchors (the AC-42 shape)', () => {
  const section = `Problem:\nThe file uses ${SYMBOLS.map((s) => `\`${s}\``).join(', ')} and calls ${TAIL_QUOTE} unconditionally.`;
  const result = windowFetchedFileContent(LONG_FILE, section, 3000);
  assert.equal(result.confidence, 'strong');
  assert.match(result.text, /\.finally\(async \(\) => \{ await db\.close\(\); \}\);/, 'the quoted statement, laid out over several lines in the file, must be in the window');
  assert.match(result.text, /function alphaOne/, 'the earlier regions must still be shown');
  const without = windowFetchedFileContent(LONG_FILE, `Problem:\nThe file uses ${SYMBOLS.map((s) => `\`${s}\``).join(', ')}.`, 3000);
  assert.doesNotMatch(without.text, /await db\.close/, 'sanity: without the quoted statement the window misses the tail (the bug)');
});

test('windowFetchedFileContent: a tail cue with a real anchor also shows the last lines of the file', () => {
  const content = `${pad(600)}\nfunction alphaOne() {}\n${pad(9000)}\nfinalCall();\n`;
  const result = windowFetchedFileContent(content, 'Problem:\nThe file ends with an unconditional call. The `alphaOne` helper is wrong.', 3000);
  assert.equal(result.confidence, 'strong');
  assert.match(result.text, /finalCall\(\);/);
  assert.match(result.text, /function alphaOne/);
  const noCue = windowFetchedFileContent(content, 'Problem:\nThe `alphaOne` helper is wrong.', 3000);
  assert.doesNotMatch(noCue.text, /finalCall/, 'sanity: without the cue the tail is not shown');
});

test('windowFetchedFileContent: a tail cue with NO real anchor creates no confidence -- still the flat truncation, confidence none, with the low-confidence marker', () => {
  const content = `${pad(9000)}\nfinalCall();\n${pad(500)}`;
  const result = windowFetchedFileContent(content, 'Problem:\nThe file ends with an unconditional call.', 2000);
  assert.equal(result.confidence, 'none');
  assert.equal(result.anchorCount, 0);
  assert.match(result.text, /^\[LOW-CONFIDENCE GROUNDING/);
  assert.doesNotMatch(result.text, /finalCall/);
});

test('windowFetchedFileContent: a section with neither a long quoted span nor a tail cue gets exactly the single window it always did', () => {
  const content = `${pad(9000)}\nfunction realTarget() {}\n${pad(9000)}\nfinalCall();\n`;
  const result = windowFetchedFileContent(content, 'Problem:\nThe `realTarget` function has a bug.', 2000);
  const idx = content.indexOf('realTarget');
  const expected = `...[truncated]...\n${content.slice(Math.max(0, idx - 1000), idx + 'realTarget'.length + 1000)}\n...[truncated]`;
  assert.equal(result.text, expected);
  assert.equal(result.confidence, 'strong');
  assert.equal(result.anchorCount, 1);
});

test('windowFetchedFileContent: a long quoted span whose prefix occurs more than MAX_ANCHOR_OCCURRENCES times is ignored, not used as a fallback', () => {
  const content = `${EARLY}${(`${pad(700)}\n${TAIL_STMT}`).repeat(7)}`;
  const base = `Problem:\nThe file uses \`alphaOne\` and \`betaTwo\``;
  const withSpan = windowFetchedFileContent(content, `${base} and calls ${TAIL_QUOTE}.`, 3000);
  const withoutSpan = windowFetchedFileContent(content, `${base}.`, 3000);
  assert.deepEqual(withSpan, withoutSpan);
});

test('windowFetchedFileContent: a long-span anchor is rank 0.5 and never sets usedSnippetFuzzyMatch, while a real Snippet match still does', () => {
  const section = `Problem:\nThe file calls ${TAIL_QUOTE} unconditionally.`;
  const hits = collectAnchorHits(LONG_FILE, section);
  const spanHit = hits.find((h) => LONG_FILE.slice(h.index).replace(/\s+/g, '').startsWith('run().catch('));
  assert.ok(spanHit, 'the quoted statement must produce a hit');
  assert.equal(spanHit.rank, 0.5);
  assert.equal(windowFetchedFileContent(LONG_FILE, section, 3000).usedSnippetFuzzyMatch, false);

  const withSnippet = `Files: x.js\nSnippet:\n\`\`\`\nfunction alphaOne() {}\n\`\`\`\n\n${section}`;
  assert.equal(windowFetchedFileContent(LONG_FILE, withSnippet, 3000).usedSnippetFuzzyMatch, true);
});

test('windowFetchedFileContent: a tail cue next to FIVE symbol anchors still shows the file end (the tail hit is not the one the region cap drops)', () => {
  const content = EARLY + pad(9000) + '\nfinalCall();\n';
  const section = `Problem:\nThe file uses ${SYMBOLS.map((s) => `\`${s}\``).join(', ')} and the file ends with an unconditional call.`;
  const result = windowFetchedFileContent(content, section, 3000);
  assert.equal(result.confidence, 'strong');
  assert.match(result.text, /finalCall\(\);/);
  assert.match(result.text, /function alphaOne/);
});

test('windowFetchedFileContent: ordinary prose ("last line read", "ends with", "trailing") is NOT a tail cue', () => {
  const content = EARLY + pad(9000) + '\nfinalCall();\n';
  const syms = SYMBOLS.map((s) => `\`${s}\``).join(', ');
  const plain = windowFetchedFileContent(content, `Problem:\nThe file uses ${syms}.`, 3000);
  for (const prose of ['bounds the gap between last line read and process reaped', 'a string that ends with a slash', 'remove the trailing quote on line 208']) {
    const result = windowFetchedFileContent(content, `Problem:\nThe file uses ${syms}; it ${prose}.`, 3000);
    assert.deepEqual(result, plain, `"${prose}" must not add an end-of-file region`);
  }
});

// The 'weak partial' branch (a Snippet whose only match is under 30% of it) must ignore a tail hit: a cue next to a guess is still a guess. Pins strongHits -> realStrongHits.
test('windowFetchedFileContent: a weak partial Snippet match plus a tail cue stays weak -- the cue neither upgrades it nor adds a region', () => {
  const head = 'function distinctiveHeadOne(alpha, beta) { const gammaValue = alpha * beta + computeSomethingUnusual(alpha); return gammaValue; }\n'
    + 'function distinctiveHeadTwo(delta) { return delta.map((x) => x * transformFactorOne).filter(Boolean).reduce((a, b) => a + b, 0); }\n';
  const staleTail = Array.from({ length: 24 }, (_, i) => `const staleLine${i} = deprecatedHelper${i}(argumentValue${i}, secondArgument${i});`).join('\n');
  const content = `${pad(9000)}\n${head}${pad(9000)}\nfinalCall();\n`;
  const section = `Files: x.js\nSnippet:\n\`\`\`\n${head}${staleTail}\n\`\`\`\n\nProblem:\nThe file ends with an unconditional call.`;
  const withCue = windowFetchedFileContent(content, section, 3000);
  const withoutCue = windowFetchedFileContent(content, section.replace('The file ends with an unconditional call.', 'Nothing about position.'), 3000);
  assert.equal(withoutCue.confidence, 'weak', 'sanity: this Snippet is only a weak partial match');
  assert.equal(withCue.confidence, 'weak');
  assert.equal(withCue.anchorCount, 1);
  assert.deepEqual(withCue, withoutCue, 'the tail cue must change nothing next to a weak partial guess');
  assert.doesNotMatch(withCue.text, /finalCall/);
});


// ---- the region cap picks the anchors that cover the most others, not the five earliest (2026-10-04, arch-review-ac-52) -----------------------------------------------------
// With more than five anchors the window kept the five EARLIEST ones, so five symbols packed into the top of a 20k-char file used every slot and the real edit sites further down were never
// shown. selectAnchorHits now picks, greedily, the hit whose window (+/- half a region) covers the most remaining anchors, protected ranks first.
const hit = (index, rank = 1) => ({ index, length: 10, rank });
const idx = (hits) => hits.map((h) => h.index);

test('selectAnchorHits: five or fewer hits are returned untouched, in the order they came', () => {
  const hits = [hit(900), hit(0), hit(5000), hit(100), hit(7000)];
  const result = selectAnchorHits(hits, 8000, 40000);
  assert.equal(result, hits);
  assert.deepEqual(idx(result), [900, 0, 5000, 100, 7000]);
});

test('selectAnchorHits: more than five hits that are all farther apart than a window give exactly the first five by (rank, index), as before', () => {
  const hits = [0, 5000, 10000, 15000, 20000, 25000, 30000].map((i) => hit(i));
  assert.deepEqual(idx(selectAnchorHits(hits, 8000, 40000)), [0, 5000, 10000, 15000, 20000]);
});

test('selectAnchorHits: a dense group of anchors gets ONE pick, leaving slots for the others, and the picks come back sorted by (rank, index)', () => {
  const hits = [0, 5000, 12000, 12300, 12600, 12900, 20000, 25000, 30000].map((i) => hit(i));
  const picks = selectAnchorHits(hits, 8000, 40000);
  assert.deepEqual(idx(picks), [0, 5000, 12000, 20000, 25000]);
});

test('selectAnchorHits: a chain of anchors a little under a window apart is covered by a few picks and does not use every slot (the AC-31 shape)', () => {
  const hits = [0, 1500, 3000, 4500, 6000, 7500, 9000, 20000].map((i) => hit(i));
  const picks = selectAnchorHits(hits, 8000, 40000);
  assert.deepEqual(idx(picks), [1500, 6000, 9000, 20000]);
  assert.ok(idx(selectAnchorHits(hits, 8000, 40000)).includes(20000), 'the far anchor is shown');
  assert.ok(!idx(hits.slice().sort((a, b) => a.rank - b.rank || a.index - b.index).slice(0, 5)).includes(20000), 'sanity: the old first-five rule would have dropped it');
});

test('selectAnchorHits: a protected (rank 0.5) lone hit outweighs six pairs of ordinary anchors, because a protected hit must never be the one the cap drops', () => {
  const pairs = [0, 5000, 10000, 15000, 20000, 25000].flatMap((i) => [hit(i), hit(i + 300)]);
  const picks = selectAnchorHits([...pairs, hit(33000, 0.5)], 8000, 60000);
  assert.deepEqual(idx(picks), [33000, 0, 5000, 10000, 15000]);
  assert.equal(picks[0].rank, 0.5);
  // however dense the ordinary groups are: five groups of six anchors each still leave the protected hit a slot
  const groups = [0, 5000, 10000, 15000, 20000].flatMap((i) => [0, 100, 200, 300, 400, 500].map((d) => hit(i + d)));
  assert.ok(idx(selectAnchorHits([...groups, hit(33000, 0.5)], 8000, 60000)).includes(33000));
});

// The AC-52 shape: five symbols packed into the top of the file, two edit sites far below.
const TOP5 = SYMBOLS.map((s) => `${pad(250)}\nfunction ${s}() {}\n`).join('');
const EDIT_FILE = `${TOP5}${pad(7000)}\nfunction editSiteOne() {}\n${pad(1500)}\nfunction editSiteTwo() {}\n${pad(3000)}\nfinalCall();\n`;
const EDIT_SECTION = `Problem:\nThe file uses ${[...SYMBOLS, 'editSiteOne', 'editSiteTwo'].map((s) => `\`${s}\``).join(', ')}.`;

test('windowFetchedFileContent: five anchors packed at the top no longer crowd out the two edit sites further down (the AC-52 shape)', () => {
  const result = windowFetchedFileContent(EDIT_FILE, EDIT_SECTION, 3000);
  assert.equal(result.confidence, 'strong');
  assert.match(result.text, /function editSiteOne/);
  assert.match(result.text, /function editSiteTwo/);
  assert.match(result.text, /function alphaOne/, 'the top region must still be shown');
  const oldPicks = collectAnchorHits(EDIT_FILE, EDIT_SECTION).filter((h) => h.rank < 3).slice(0, 5);
  assert.ok(oldPicks.every((h) => h.index < 3000), 'sanity: the old first-five-by-position rule would have kept only the top group');
});

test('windowFetchedFileContent: a crowded section keeps confidence strong and usedSnippetFuzzyMatch false, anchorCount is the number of real picks, and a tail cue still adds the file end', () => {
  const plain = windowFetchedFileContent(EDIT_FILE, EDIT_SECTION, 3000);
  assert.equal(plain.usedSnippetFuzzyMatch, false);
  assert.equal(plain.anchorCount, 3, 'one pick for the dense top group plus one per edit site');
  const withCue = windowFetchedFileContent(EDIT_FILE, `${EDIT_SECTION}\nThe file ends with an unconditional call.`, 3000);
  assert.equal(withCue.confidence, 'strong');
  assert.equal(withCue.anchorCount, 3, 'the tail hit takes a pick but is not counted as a real anchor');
  assert.match(withCue.text, /finalCall\(\);/);
  assert.match(withCue.text, /function editSiteOne/);
  assert.match(withCue.text, /function editSiteTwo/);
});

// (these two live here, not in sdk/lib/fuzzy-matching.test.js: npm test's globs do not reach src/sdk/lib/*.test.js)
// 2026-10-05 (brain dump bd-1791177888894): a task created before citedContextFiles existed (or requeued from its stored snapshot) keeps a fetchedFiles list without the modules its prose names.
function withRefreshRepo(files, fn) {
  const fs = require('fs'); const os = require('os'); const path = require('path');
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'refresh-ctx-'));
  for (const [rel, body] of Object.entries(files)) { fs.mkdirSync(path.dirname(path.join(root, rel)), { recursive: true }); fs.writeFileSync(path.join(root, rel), body); }
  const prev = process.env.AGENT_MANAGER_REPO_ROOT;
  process.env.AGENT_MANAGER_REPO_ROOT = root;
  delete require.cache[require.resolve('../config.js')];
  try { return fn(root, require('../local-draft.js').refreshCandidateFetchedFiles); } finally {
    if (prev === undefined) delete process.env.AGENT_MANAGER_REPO_ROOT; else process.env.AGENT_MANAGER_REPO_ROOT = prev;
    delete require.cache[require.resolve('../config.js')];
  }
}
const CTX_BODY = "### AC-47 · Replace it\nStrength: Strong\nFiles: app/db-v2.js\n\nProblem:\nBad.\n\nSolution:\nUse `const { STATUS } = require('./statuses');` and the helper in app/util/extra.js.\n";
const ctxTask = () => ({ source: 'arch_review', history: [], promptContext: { body: CTX_BODY, files: ['app/db-v2.js'], fetchedFiles: [{ path: 'app/db-v2.js', content: 'old', anchorConfidence: 'strong' }] } });

test('refreshCandidateFetchedFiles adds the context files the prose names to a task created without them, once (idempotent), and never turns a declared file into context', () => {
  withRefreshRepo({ 'app/db-v2.js': 'const x = 1;\n', 'app/statuses.js': 'module.exports = { STATUS: {} };\n', 'app/util/extra.js': 'exports.a = 1;\n' }, (root, refresh) => {
    const task = ctxTask();
    refresh(task);
    const byPath = Object.fromEntries(task.promptContext.fetchedFiles.map((f) => [f.path, f]));
    assert.deepEqual(Object.keys(byPath).sort(), ['app/db-v2.js', 'app/statuses.js', 'app/util/extra.js']);
    assert.equal(byPath['app/statuses.js'].context, true);
    assert.equal(byPath['app/util/extra.js'].context, true);
    assert.equal(byPath['app/db-v2.js'].context, undefined, 'the declared file stays a normal entry');
    assert.match(byPath['app/statuses.js'].content, /STATUS/);
    assert.equal(task.history.filter((h) => h.stage === 'context-refreshed' && /app\/statuses\.js/.test(h.detail)).length, 1);
    const snapshot = JSON.stringify(task.promptContext.fetchedFiles);
    const histLen = task.history.length;
    refresh(task);
    assert.equal(JSON.stringify(task.promptContext.fetchedFiles), snapshot, 'a second refresh changes nothing');
    assert.equal(task.history.length, histLen, 'and adds no history line');
  });
});

test('refreshCandidateFetchedFiles respects the cap of three context files in total, counting those already on the task', () => {
  const body = "### AC-1 · X\nFiles: app/m.js\n\nSolution:\nrequire('./a') require('./b') require('./c') require('./d')\n";
  withRefreshRepo({ 'app/m.js': 'm', 'app/a.js': 'a', 'app/b.js': 'b', 'app/c.js': 'c', 'app/d.js': 'd' }, (root, refresh) => {
    const task = { source: 'arch_review', history: [], promptContext: { body, files: ['app/m.js'], fetchedFiles: [{ path: 'app/m.js', content: 'm', anchorConfidence: 'strong' }, { path: 'app/a.js', content: 'a', context: true, anchorConfidence: 'strong' }] } };
    refresh(task);
    assert.deepEqual(task.promptContext.fetchedFiles.filter((f) => f.context).map((f) => f.path), ['app/a.js', 'app/b.js', 'app/c.js']);
  });
});

// Boundary tests for the bare-identifier fallback constants (MIN_ANCHOR_SYMBOL_CHARS, MAX_ANCHOR_OCCURRENCES, BARE_IDENTIFIER_STOPWORDS) and LONG_SPAN_MIN_CHARS.
test('windowFetchedFileContent: a 3-character bare identifier is too short to anchor, a 4-character one anchors (MIN_ANCHOR_SYMBOL_CHARS boundary)', () => {
  const pad10 = 'x'.repeat(10000);
  const section3 = 'Problem:\nThe a_b helper drops errors.\n\nSolution:\nFix it.';
  const content3 = `${pad10}\na_b();\n${pad10}\na_b();\n${pad10}`;
  assert.equal(windowFetchedFileContent(content3, section3).confidence, 'none');
  const section4 = 'Problem:\nThe ab_c helper drops errors.\n\nSolution:\nFix it.';
  const content4 = `${pad10}\nab_c();\n${pad10}\nab_c();\n${pad10}`;
  assert.equal(windowFetchedFileContent(content4, section4).confidence, 'strong');
});

test('windowFetchedFileContent: a bare identifier occurring exactly MAX_ANCHOR_OCCURRENCES (5) times anchors strongly, 6 times is demoted to weak (MAX_ANCHOR_OCCURRENCES boundary)', () => {
  const occurrences = (k) => `${Array.from({ length: k }, () => `${'x'.repeat(3000)}\nsome_rare_fn();\n`).join('')}${'x'.repeat(3000)}`;
  const section = 'Problem:\nThe some_rare_fn helper drops errors.\n\nSolution:\nFix it.';
  const five = windowFetchedFileContent(occurrences(5), section, 2000);
  assert.equal(five.confidence, 'strong');
  assert.equal(five.anchorCount, 5);
  const six = windowFetchedFileContent(occurrences(6), section, 2000);
  assert.equal(six.confidence, 'weak');
});

test('windowFetchedFileContent: data() is a stopword, so it is not an anchor even when it occurs twice in a call form (BARE_IDENTIFIER_STOPWORDS)', () => {
  const pad3 = 'x'.repeat(3000);
  const content = `${pad3}\ndata();\n${pad3}\ndata();\n${pad3}`;
  const result = windowFetchedFileContent(content, 'Problem:\nThe data() helper is wrong.\n\nSolution:\nFix it.', 2000);
  assert.equal(result.confidence, 'none');
});

test('windowFetchedFileContent: a backtick span of exactly 81 chars is a long-span anchor, 80 chars is not (LONG_SPAN_MIN_CHARS boundary)', () => {
  const pad9 = 'x'.repeat(9000);
  const longSpan = (n) => `target = ${'z'.repeat(n - 13)}, w;`;
  const flatCall = (n) => `target = ${'z'.repeat(n - 13)},\n    w;\n`;
  const at81 = windowFetchedFileContent(`${pad9}\n${flatCall(81)}${pad9}`, `Problem:\nThe file calls \`${longSpan(81)}\` unconditionally.`, 2000);
  assert.equal(at81.confidence, 'strong');
  assert.match(at81.text, /target = z/);
  const at80 = windowFetchedFileContent(`${pad9}\n${flatCall(80)}${pad9}`, `Problem:\nThe file calls \`${longSpan(80)}\` unconditionally.`, 2000);
  assert.equal(at80.confidence, 'none');
  assert.doesNotMatch(at80.text, /target = z/);
});
