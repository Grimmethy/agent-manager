'use strict';
require('./test-tmp-cleanup');   // removes the temp folders this file makes (src/test-tmp-cleanup.js)

// Tests for the provider-agnostic agentic-draft helpers extracted from the (deleted)
// adhoc-agentic-draft.js -- the parse helpers and resolveAgenticDraft's verdict mapping.
// Worktree git operations are exercised via a real throwaway repo, same fixture shape
// group-b-worktree-diff.test.js uses.

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { execFileSync } = require('child_process');

const {
  parseSubTaskProposals, formatSubTaskProposalsForReview, parseClarificationOptions, priorRejectionBlock, groundedOnlyBlock,
  RESOLUTION_RE, readResolution, resolveAgenticDraft, prepareAdhocWorktree, agenticWorktreePaths,
  runAgenticDraftInWorktree, SELF_DECLARED_PARTIAL_SCOPE_RE,
  askBackAllowed, buildChoiceNote, BUILD_CHOICE_RE, detectMissingTargetReport,
} = require('./agentic-draft-common.js');

test('groundedOnlyBlock returns empty string for an empty list', () => {
  assert.equal(groundedOnlyBlock([]), '');
});

test('groundedOnlyBlock drops absolute paths and returns empty when only absolute paths remain', () => {
  assert.equal(groundedOnlyBlock(['/etc/x']), '');
});

test('askBackAllowed: a build choice with a non-design blocker type is not allowed', () => {
  assert.equal(askBackAllowed('Use `redis` or in-memory?', 'infra-error'), false);
  assert.equal(askBackAllowed('Use `redis` or in-memory?', 'missing-prerequisite'), false);
  assert.equal(askBackAllowed('Use `redis` or in-memory?', 'budget-exhausted'), false);
});

test('askBackAllowed: a design-question or absent blocker type with a build choice is allowed', () => {
  assert.equal(askBackAllowed('Use `redis` or in-memory?', 'design-question'), true);
  assert.equal(askBackAllowed('Use `redis` or in-memory?'), true);
  assert.equal(askBackAllowed('Use `redis` or in-memory?', undefined), true);
});

test('askBackAllowed: a question with no build-choice match is not allowed', () => {
  assert.equal(BUILD_CHOICE_RE.test('Should we proceed at all?'), false);
  assert.equal(askBackAllowed('Should we proceed at all?'), false);
});

test('askBackAllowed: a design-question blocker still refuses a stop-pattern question', () => {
  assert.equal(askBackAllowed('Does this cost more in `a.js`?', 'design-question'), false);
  assert.equal(askBackAllowed('Does this cost more in `a.js`?'), false);
});

test('askBackAllowed: a build choice matched only by the option or file-extension alternative is allowed', () => {
  assert.equal(BUILD_CHOICE_RE.test('Pick option A or B?'), true);
  assert.equal(askBackAllowed('Pick option A or B?'), true);
  assert.equal(BUILD_CHOICE_RE.test('Use the helper in utils.py or inline?'), true);
  assert.equal(askBackAllowed('Use the helper in utils.py or inline?'), true);
});

test('askBackAllowed: each stop pattern blocks an otherwise-allowed build choice', () => {
  const stops = [
    'does this cost more in `a.js`?',
    'delete data referenced by `a.js`?',
    'remove data referenced by `a.js`?',
    'call an outside system from `a.js`?',
    'call an external service from `a.js`?',
    'change product behaviour in `a.js`?',
    'weaken check in `a.js`?',
    'change existing test in `a.js`?',
    'missing prerequisite in `a.js`?',
  ];
  for (const q of stops) {
    assert.equal(BUILD_CHOICE_RE.test(q), true, q);
    assert.equal(askBackAllowed(q), false, q);
  }
});

test('buildChoiceNote: quotes the question, gives the choose instruction and lists all seven stop lines', () => {
  assert.equal(
    buildChoiceNote('Use `redis`?'),
    '"Use `redis`?"\n\nYou are building this task. Choose one option and proceed. Do not ask a human for a design decision.\n\nStop patterns:\n'
    + 'Do not ask about: money or cost\nDo not ask about: deleting or removing data\n'
    + 'Do not ask about: outside system or external service\nDo not ask about: product behaviour\n'
    + 'Do not ask about: weakening a check\nDo not ask about: changing an existing test\n'
    + 'Do not ask about: missing prerequisite',
  );
});

test('detectMissingTargetReport flags a path not inside any accessible repo (existing behaviour kept)', () => {
  assert.ok(detectMissingTargetReport('the path is not inside any accessible repo') !== null);
});

test('detectMissingTargetReport flags a repo that was refused', () => {
  assert.ok(detectMissingTargetReport('repo "books" was refused by the tool') !== null);
});

test('detectMissingTargetReport flags a repository root that is not accessible', () => {
  assert.ok(detectMissingTargetReport('the repository root is not accessible here') !== null);
});

test('detectMissingTargetReport flags a tool that is not installed', () => {
  assert.ok(detectMissingTargetReport('the ffmpeg tool is not installed') !== null);
});

test('detectMissingTargetReport flags input files that are not reachable', () => {
  assert.ok(detectMissingTargetReport('input files are not reachable') !== null);
});

test('detectMissingTargetReport returns null for ordinary text with none of the new phrasings', () => {
  assert.equal(detectMissingTargetReport('the test passed and the diff is clean'), null);
  assert.equal(detectMissingTargetReport('network timeout reading the remote'), null);
});

// Each signal pattern in MISSING_TARGET_SIGNALS gets a sample that matches it. Short samples
// make the excerpt window cover the whole text, so the return value is the trimmed sample.
const MISSING_TARGET_SAMPLES = [
  ['does not exist in any repo I can access', 'the file does not exist in any repo I can access'],
  ['is misdirected to the wrong repository', 'the task is misdirected to the wrong repository'],
  ['requested branch does not exist in this repository', 'the requested branch does not exist in this repository'],
  ['target code not found', 'the target code was not found'],
  ['file absent from checkout', 'the file is absent from checkout'],
  ['branch does not exist ... repository', 'branch foo does not exist in the repository'],
  ['code not present in repo', 'the code is not present in this repo'],
  ['repository does not contain', 'the repository does not contain it'],
  ['no matching file in this repo', 'no matching file found in this repo'],
  ['requested path not found in', 'the requested path was not found in the tree'],
  ['target X does not exist', 'target widget does not exist'],
  ['the X branch does not exist', 'the foo branch does not exist'],
  ['not registered as an accessible root', 'books is not registered as an accessible root'],
  ['is not accessible from this session', 'the repo is not accessible from this session'],
  ['list_roots returned only the primary root', 'list_roots returned only the primary root'],
  ['is not an accessible repo', 'books is not an accessible repo'],
  ['refusing to read:', 'refusing to read: secrets.txt'],
  ['call list_roots', 'call list_roots to find the repo'],
];

for (const [label, sample] of MISSING_TARGET_SAMPLES) {
  test(`detectMissingTargetReport flags a signal phrase (${label})`, () => {
    assert.equal(detectMissingTargetReport(sample), sample);
  });
}

test('detectMissingTargetReport returns a ~50-char lead-in and ~150-char tail around the match', () => {
  const summary = 'x'.repeat(60) + 'call list_roots' + ' ' + 'y'.repeat(200);
  const start = 60 - 50;
  const end = 60 + 'call list_roots'.length + 150;
  assert.equal(detectMissingTargetReport(summary), summary.slice(start, end).trim());
  assert.equal(detectMissingTargetReport(summary).length, 50 + 'call list_roots'.length + 150);
});

test('detectMissingTargetReport returns null for non-string and empty input', () => {
  assert.equal(detectMissingTargetReport(''), null);
  assert.equal(detectMissingTargetReport(undefined), null);
  assert.equal(detectMissingTargetReport(42), null);
});

test('groundedOnlyBlock renders a GROUNDED-ONLY block for a relative path', () => {
  const out = groundedOnlyBlock(['src/a.js']);
  assert.ok(out.includes('GROUNDED-ONLY'));
  assert.ok(out.includes('  - src/a.js'));
});

test('parseSubTaskProposals pulls a 2+ {title,rawText} array out of surrounding prose', () => {
  const text = 'here is the split:\n[{"title":"a","rawText":"do a"},{"title":"b","rawText":"do b"}]\nthat is why';
  assert.deepEqual(parseSubTaskProposals(text), [
    { title: 'a', rawText: 'do a' }, { title: 'b', rawText: 'do b' },
  ]);
});

test('parseSubTaskProposals preserves an optional integer `after`, drops a bad one', () => {
  assert.deepEqual(
    parseSubTaskProposals('[{"title":"a","rawText":"x"},{"title":"b","rawText":"y","after":0}]'),
    [{ title: 'a', rawText: 'x' }, { title: 'b', rawText: 'y', after: 0 }],
  );
  // non-integer / negative `after` is dropped, the entry still survives
  assert.deepEqual(
    parseSubTaskProposals('[{"title":"a","rawText":"x"},{"title":"b","rawText":"y","after":"nope"},{"title":"c","rawText":"z","after":-1}]'),
    [{ title: 'a', rawText: 'x' }, { title: 'b', rawText: 'y' }, { title: 'c', rawText: 'z' }],
  );
});

test('parseSubTaskProposals drops malformed entries but keeps the batch, returns null below 1', () => {
  assert.deepEqual(parseSubTaskProposals('[{"title":"a","rawText":"x"},{"title":"","rawText":"y"}]'), [{ title: 'a', rawText: 'x' }]);
  assert.equal(parseSubTaskProposals('[{"title":"","rawText":""}]'), null);
  assert.equal(parseSubTaskProposals('no array here'), null);
  assert.equal(parseSubTaskProposals('[not json]'), null);
});

// 2026-09-07, Grimmethy (live-caught investigating a real stuck decompose move task,
// blockedReason "RESOLUTION: decompose but no valid JSON array of {title, rawText}
// sub-tasks followed it"): a multi-turn agentic implement pass routinely appends
// conversational commentary AFTER the JSON array -- the old `/\[[\s\S]*\]/` greedy
// regex extended its match all the way to a LATER, unrelated `]` in that trailing
// prose, corrupting an otherwise perfectly well-formed array into invalid JSON.
test('parseSubTaskProposals is not fooled by a bracket character appearing in prose AFTER the real JSON array', () => {
  const text = 'here is the split:\n[{"title":"a","rawText":"do a"},{"title":"b","rawText":"do b"}]\n\n'
    + 'Let me know if this breakdown looks right, or if you would prefer a different grouping [e.g. merging steps 2 and 3].';
  assert.deepEqual(parseSubTaskProposals(text), [
    { title: 'a', rawText: 'do a' }, { title: 'b', rawText: 'do b' },
  ]);
});

test('parseSubTaskProposals is not fooled by a bracket character appearing in prose BEFORE the real JSON array', () => {
  const text = 'Splitting this into pieces [roughly 2, maybe 3] based on the natural boundaries:\n'
    + '[{"title":"a","rawText":"do a"},{"title":"b","rawText":"do b"}]';
  assert.deepEqual(parseSubTaskProposals(text), [
    { title: 'a', rawText: 'do a' }, { title: 'b', rawText: 'do b' },
  ]);
});

test('parseSubTaskProposals correctly handles a literal bracket character INSIDE a sub-task\'s own rawText string', () => {
  const text = '[{"title":"a","rawText":"update the config[env] block"},{"title":"b","rawText":"do b"}]';
  assert.deepEqual(parseSubTaskProposals(text), [
    { title: 'a', rawText: 'update the config[env] block' }, { title: 'b', rawText: 'do b' },
  ]);
});

// Malformed-input regression tests (HUB0835). A malformed candidate must never yield an entry
// and must never throw. parseSubTaskProposals returns null when no valid entry survives.
test('parseSubTaskProposals builds no entry from an unescaped inner double quote, and does not throw', () => {
  let result;
  assert.doesNotThrow(() => { result = parseSubTaskProposals('[{"title":"say "hi""}]'); });
  assert.equal(result, null);
});

test('parseSubTaskProposals builds no entry from an invalid JSON escape, and does not throw', () => {
  let result;
  assert.doesNotThrow(() => { result = parseSubTaskProposals('[{"title":"C:\\x"}]'); });
  assert.equal(result, null);
});

test('parseSubTaskProposals keeps a ] inside a string value intact instead of truncating the array', () => {
  assert.deepEqual(
    parseSubTaskProposals('[{"title":"a]b","rawText":"x"}]'),
    [{ title: 'a]b', rawText: 'x' }],
  );
});

test('parseSubTaskProposals ignores a stray ] in prose around the array', () => {
  assert.deepEqual(
    parseSubTaskProposals('note] here [{"title":"t","rawText":"r"}] tail ]'),
    [{ title: 't', rawText: 'r' }],
  );
});

test('parseSubTaskProposals keeps only the valid entry when a sibling entry is missing required fields', () => {
  assert.deepEqual(
    parseSubTaskProposals('[{"title":"ok","rawText":"r"},{"title":""}]'),
    [{ title: 'ok', rawText: 'r' }],
  );
});

test("parseSubTaskProposals parses an apostrophe inside a double-quoted string", () => {
  assert.deepEqual(
    parseSubTaskProposals('[{"title":"don\'t stop","rawText":"r"}]'),
    [{ title: "don't stop", rawText: 'r' }],
  );
});

// Root-caused live 2026-09-14: every decompose call site used to stamp
// task.implementResponse to a content-free templated sentence with no trace of the actual
// proposals, so review-task.js's buildVerdictPrompt (which never reads subTaskProposals
// directly) showed the reviewer nothing to check coverage against -- even though
// ADHOC_DECOMPOSE_GUIDANCE has always told it to judge "the actual DECOMPOSITION in the
// IMPLEMENT draft below." This is the shared formatter all three call sites now use to
// actually put that content there.
test('formatSubTaskProposalsForReview renders a numbered title+rawText listing, with an after-dependency note', () => {
  const out = formatSubTaskProposalsForReview([
    { title: 'Add schema module', rawText: 'Create a new self-contained schema module.' },
    { title: 'Add endpoint', rawText: 'Add a GET endpoint reading the schema.', after: 0 },
  ]);
  assert.equal(
    out,
    '1. Add schema module\n   Create a new self-contained schema module.\n'
    + '2. Add endpoint (after piece 1)\n   Add a GET endpoint reading the schema.',
  );
});

test('formatSubTaskProposalsForReview shows which parent acceptance lines a piece covers, only when the piece says', () => {
  const out = formatSubTaskProposalsForReview([
    { title: 'A', rawText: 'Do a.', covers: [1, 3] },
    { title: 'B', rawText: 'Do b.', covers: [] },
    { title: 'C', rawText: 'Do c.' },
  ]);
  assert.equal(out, '1. A\n   Do a.\n   Covers parent acceptance lines: 1, 3\n2. B\n   Do b.\n   Covers parent acceptance lines: none\n3. C\n   Do c.');
});

test('formatSubTaskProposalsForReview returns an empty string for null/empty input, never throws', () => {
  assert.equal(formatSubTaskProposalsForReview(null), '');
  assert.equal(formatSubTaskProposalsForReview([]), '');
  assert.equal(formatSubTaskProposalsForReview(undefined), '');
});

test('parseClarificationOptions needs an OPTIONS: header + 2 well-formed lines', () => {
  const text = 'the question is X\nOPTIONS:\n1. Redis :: use a redis instance\n2. In-memory :: keep it in the process\n';
  assert.deepEqual(parseClarificationOptions(text), [
    { label: 'Redis', description: 'use a redis instance' },
    { label: 'In-memory', description: 'keep it in the process' },
  ]);
  assert.equal(parseClarificationOptions('OPTIONS:\n1. only one :: not enough'), null);
  assert.equal(parseClarificationOptions('no header'), null);
});

test('priorRejectionBlock renders feedback, empty string for none', () => {
  assert.equal(priorRejectionBlock({}), '');
  const block = priorRejectionBlock({ priorRejectionFeedback: ['too vague', 'wrong file'] });
  assert.match(block, /HARD CONSTRAINT/);
  assert.match(block, /MUST NOT repeat/);
  assert.match(block, /attempted 2 time\(s\)/);
  assert.match(block, /1\. too vague[\s\S]*2\. wrong file/);
});

test('RESOLUTION_RE recognises all four verbs, case-insensitively', () => {
  for (const v of ['implemented', 'no-changes-needed', 'decompose', 'needs-human-decision']) {
    assert.equal(('RESOLUTION: ' + v).match(RESOLUTION_RE)[1].toLowerCase(), v);
  }
  assert.equal('RESOLUTION: something-else'.match(RESOLUTION_RE), null);
});

test('readResolution: a mid-sentence quote does not beat a final anchored verdict', () => {
  const r = readResolution('I will avoid writing If RESOLUTION: decompose here.\nRESOLUTION: implemented');
  assert.equal(r.verdict, 'implemented');
  assert.equal(r.index, 1);
});

test('readResolution: anchored decompose keeps the JSON array in tail', () => {
  const r = readResolution('RESOLUTION: decompose\n[{"title":"p1","rawText":"a"}]\nsplit');
  assert.equal(r.verdict, 'decompose');
  assert.equal(r.tail, '[{"title":"p1","rawText":"a"}]\nsplit');
});

test('readResolution: a markdown-bolded verdict line is anchored', () => {
  assert.equal(readResolution('done\n**RESOLUTION: implemented**').verdict, 'implemented');
});

test('readResolution: an unanchored mid-sentence verdict falls back to RESOLUTION_RE', () => {
  const answer = 'all done, RESOLUTION: no-changes-needed inline';
  const r = readResolution(answer);
  assert.equal(r.verdict, answer.match(RESOLUTION_RE)[1].toLowerCase());
  assert.equal(r.verdictLines, 0);
  assert.equal(r.index, 0);
});

test('readResolution: two different verdict lines make the last one win and set note', () => {
  const r = readResolution('RESOLUTION: decompose\nchanged my mind\nRESOLUTION: implemented');
  assert.equal(r.verdict, 'implemented');
  assert.equal(r.verdictLines, 2);
  assert.equal(r.index, 2);
  assert.equal(r.note, 'RESOLUTION: decompose');
});

test('readResolution: an unknown verb on an anchored line falls back', () => {
  const r = readResolution('RESOLUTION: bogus-verb\nI think RESOLUTION: implemented');
  assert.equal(r.verdict, 'implemented');
  assert.equal(r.verdictLines, 0);
  assert.equal(r.index, 1);
});

test('readResolution: no verdict returns null', () => {
  assert.equal(readResolution('no verdict in this text'), null);
});

// --- resolveAgenticDraft against a real worktree -----------------------------------

function withRealRepo(fn) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'agentic-common-test-'));
  const wt = path.join(dir, 'wt');
  const g = (args, cwd) => execFileSync('git', args, { cwd, encoding: 'utf8' });
  fs.mkdirSync(wt);
  g(['init', '-q'], wt);
  g(['config', 'user.email', 't@t'], wt); g(['config', 'user.name', 't'], wt);
  fs.writeFileSync(path.join(wt, 'a.txt'), 'original\n');
  g(['add', '-A'], wt); g(['commit', '-qm', 'init'], wt);
  try { return fn(wt); } finally { fs.rmSync(dir, { recursive: true, force: true }); }
}

// 2026-12-23: a build whose change is captured but whose closing text says no-changes-needed
// is judged by its change (reclassified to implemented), not thrown away.
test('resolveAgenticDraft(no-changes-needed + non-empty change): reclassified to implemented, change kept, history recorded', () => {
  withRealRepo((wt) => {
    const g = (args) => execFileSync('git', args, { cwd: wt, encoding: 'utf8' });
    fs.mkdirSync(path.join(wt, 'src'));
    fs.writeFileSync(path.join(wt, 'src', 'app.js'), 'let a = 1;\n');
    g(['add', '-A']); g(['commit', '-qm', 'files']);
    fs.writeFileSync(path.join(wt, 'src', 'app.js'), 'let a = 2;\n');
    const task = { id: 'tnochg', source: 'manual', domain: 'adhoc', promptContext: { rawText: 'Change a to 2 in src/app.js.' } };
    const out = resolveAgenticDraft(task, {
      result: { response: 'Changed a from 1 to 2 in src/app.js.\n\nRESOLUTION: no-changes-needed\n\ndone' }, worktreeDir: wt,
    });
    assert.notEqual(out.blocked, true, JSON.stringify(out).slice(0, 300));
    assert.equal(task.adhocResolution, 'implemented');
    assert.match(task.rawDiff, /diff --git a\/src\/app\.js/);
    assert.ok(task.history.some((e) => e.stage === 'advisory' && /treated as implemented/.test(e.detail || '')), 'reclassification recorded in history');
  });
});

// A stale task.needsClarification from an earlier pass must be cleared by a later clean pass.
test('resolveAgenticDraft(implemented): clears a stale task.needsClarification left by an earlier pass', () => {
  withRealRepo((wt) => {
    fs.writeFileSync(path.join(wt, 'a.txt'), 'changed\n');
    const task = { id: 'tstalenc', source: 'manual', domain: 'adhoc',
      needsClarification: { reason: 'design-question', openQuestions: 'which one?' },
      promptContext: { rawText: 'Change a.txt to changed.' } };
    const out = resolveAgenticDraft(task, {
      result: { response: 'Changed a.txt.\n\nRESOLUTION: implemented\n\ndone' }, worktreeDir: wt,
    });
    assert.equal(out.blocked, false, JSON.stringify(out).slice(0, 300));
    assert.ok(!task.needsClarification, 'stale needsClarification must be cleared');
  });
});

test('resolveAgenticDraft(no-changes-needed + non-empty change failing substance): blocked for that substance reason', () => {
  withRealRepo((wt) => {
    fs.mkdirSync(path.join(wt, 'docs', 'adr'), { recursive: true });
    fs.writeFileSync(path.join(wt, 'docs', 'adr', '0022-thing.md'), '# ADR\n\nsome design prose\n');
    const task = { id: 'tnochgdoc', source: 'manual', domain: 'adhoc',
      promptContext: { rawText: 'Combine job types into expandable rows in python/dashboard/templates/index.html -- renderJobListTab().' } };
    const out = resolveAgenticDraft(task, {
      result: { response: 'wrote an ADR\n\nRESOLUTION: no-changes-needed\n\ndone' }, worktreeDir: wt,
    });
    assert.equal(out.blocked, true);
    assert.match(out.blockedReason, /not a real implementation -- diff only touches documentation/);
    assert.equal(task.retryableDraftBlock, true);
  });
});

test('resolveAgenticDraft(no-changes-needed + empty change + no Already covered block): blocked as today', () => {
  withRealRepo((wt) => {
    const task = { id: 'tnochgempty', source: 'manual', domain: 'adhoc', promptContext: { rawText: 'Change a to 2 in src/app.js.' } };
    const out = resolveAgenticDraft(task, {
      result: { response: "I'm not making code changes here.\n\nRESOLUTION: no-changes-needed\n\ndone" }, worktreeDir: wt,
    });
    assert.equal(out.blocked, true);
    assert.match(out.blockedReason, /^Agentic implement pass resolved no-changes-needed but /);
    assert.ok(task.adhocNoChangesClaimFeedback);
    assert.notEqual(task.adhocResolution, 'implemented');
  });
});

// Branch-level check for hasDecomposeContext in the no-changes-needed refusal: a confirmed-atomic leaf
// (decomposed from a parent, or rescoped from a decompose) must not get decomposeDirective re-issued.
function noChangesDecomposeCase(id, promptContext, extra) {
  let task;
  withRealRepo((wt) => {
    task = { id, source: 'manual', domain: 'adhoc', promptContext: { rawText: 'Change a to 2 in src/app.js.', ...promptContext }, ...extra };
    const out = resolveAgenticDraft(task, {
      result: { response: "I'm not making code changes here.\n\nRESOLUTION: no-changes-needed\n\ndone" }, worktreeDir: wt,
    });
    assert.equal(out.blocked, true);
    assert.match(out.blockedReason, /^Agentic implement pass resolved no-changes-needed but /);
  });
  return task;
}

test('resolveAgenticDraft(no-changes-needed + promptContext.decomposedFrom): refused, but decomposeDirective is NOT set', () => {
  const task = noChangesDecomposeCase('tdecomposed', { decomposedFrom: { pieces: [{ scopeLines: ['Files: src/app.js'] }] } });
  assert.ok(task.retryableDraftBlock);
  assert.equal(task.decomposeDirective, undefined);
});

test('resolveAgenticDraft(no-changes-needed + rescopedFromDecompose): refused, but decomposeDirective is NOT set', () => {
  const task = noChangesDecomposeCase('trescoped', {}, { rescopedFromDecompose: true });
  assert.ok(task.retryableDraftBlock);
  assert.equal(task.decomposeDirective, undefined);
});

test('resolveAgenticDraft(no-changes-needed + no decompose marker): refused and decomposeDirective IS set', () => {
  const task = noChangesDecomposeCase('tplain', {});
  assert.ok(task.retryableDraftBlock);
  assert.equal(task.decomposeDirective, true);
});

test('resolveAgenticDraft(implemented + empty change): sent back at once with the reason, never on to review', () => {
  withRealRepo((wt) => {
    const task = { id: 'timplempty', source: 'manual', domain: 'adhoc', promptContext: { rawText: 'Change a to 2 in src/app.js.' } };
    const out = resolveAgenticDraft(task, { result: { response: 'RESOLUTION: implemented\n\nI changed src/app.js.' }, worktreeDir: wt });
    assert.equal(out.blocked, true);
    assert.match(out.blockedReason, /produced no diff/);
    assert.equal(task.retryableDraftBlock, true, 'the task gets another pass by itself');
    assert.match(task.adhocDiffSubstanceFeedback, /no file in the worktree differed/);
    assert.notEqual(task.adhocResolution, 'implemented');
  });
});

test('resolveAgenticDraft(implemented): a docs-only diff for a code task -> retryable block with pointed feedback', () => {
  withRealRepo((wt) => {
    fs.mkdirSync(path.join(wt, 'docs', 'adr'), { recursive: true });
    fs.writeFileSync(path.join(wt, 'docs', 'adr', '0021-thing.md'), '# ADR\n\nsome design prose\n');
    const task = { id: 'tsub', source: 'manual', domain: 'adhoc',
      promptContext: { rawText: 'Combine job types into expandable rows in python/dashboard/templates/index.html -- renderJobListTab().' } };
    const out = resolveAgenticDraft(task, {
      result: { response: 'wrote an ADR\n\nRESOLUTION: implemented\n\ndone' }, worktreeDir: wt,
    });
    assert.equal(out.blocked, true);
    assert.match(out.blockedReason, /not a real implementation -- diff only touches documentation/);
    assert.equal(task.retryableDraftBlock, true);
    assert.match(task.adhocDiffSubstanceFeedback, /only created\/edited documentation/);
    assert.ok(!task.adhocResolution, 'not stamped as implemented');
  });
});

// 2026-09-19 (PF-Client-Portal): a sandbox `npm install` rewrote package-lock.json and the harness committed it
// to the agent/ branch. The captured diff must contain only what the draft was meant to change.
test('resolveAgenticDraft(implemented): a lockfile rewritten by a sandbox npm install is excluded from the captured diff', () => {
  withRealRepo((wt) => {
    const g = (args) => execFileSync('git', args, { cwd: wt, encoding: 'utf8' });
    fs.mkdirSync(path.join(wt, 'src'));
    fs.writeFileSync(path.join(wt, 'src', 'app.js'), 'let a = 1;\n');
    fs.writeFileSync(path.join(wt, 'package-lock.json'), '{"lockfileVersion":3,"libc":"glibc"}\n');
    g(['add', '-A']); g(['commit', '-qm', 'files']);
    fs.writeFileSync(path.join(wt, 'src', 'app.js'), 'let a = 2;\n');
    fs.writeFileSync(path.join(wt, 'package-lock.json'), '{"lockfileVersion":3}\n'); // what npm install did
    const task = { id: 'tlock', source: 'manual', domain: 'adhoc', promptContext: { rawText: 'Change a to 2 in src/app.js.' } };
    const out = resolveAgenticDraft(task, {
      result: { response: 'Changed the value of a from 1 to 2 in src/app.js.\n\nRESOLUTION: implemented\n\ndone' }, worktreeDir: wt,
    });
    assert.notEqual(out.blocked, true, JSON.stringify(out).slice(0, 300));
    assert.match(task.rawDiff, /diff --git a\/src\/app\.js/);
    assert.doesNotMatch(task.rawDiff, /package-lock\.json/, 'the side-effect lockfile change must not be in the diff');
    assert.ok(task.history.some((e) => e.stage === 'advisory' && /excluded side-effect file\(s\).*package-lock\.json/.test(e.detail || '')), 'recorded in history');
  });
});

test('resolveAgenticDraft(implemented): a saved TAP run beside a real change is left out of the diff and named in history', () => {
  withRealRepo((wt) => {
    const g = (args) => execFileSync('git', args, { cwd: wt, encoding: 'utf8' });
    fs.mkdirSync(path.join(wt, 'src'));
    fs.writeFileSync(path.join(wt, 'src', 'app.js'), 'let a = 1;\n');
    g(['add', '-A']); g(['commit', '-qm', 'files']);
    fs.writeFileSync(path.join(wt, 'src', 'app.js'), 'let a = 2;\n');
    fs.writeFileSync(path.join(wt, 'qh-test.out'), 'TAP version 13\n# tests 1\n# pass 1\n# fail 0\n');
    const task = { id: 'ttapout', source: 'manual', domain: 'adhoc', promptContext: { rawText: 'Change a to 2 in src/app.js.' } };
    resolveAgenticDraft(task, {
      result: { response: 'Changed a from 1 to 2 in src/app.js.\n\nRESOLUTION: implemented\n\ndone' }, worktreeDir: wt,
    });
    assert.match(task.rawDiff, /diff --git a\/src\/app\.js/);
    assert.doesNotMatch(task.rawDiff, /qh-test\.out/, 'the saved test run must not be in the diff');
    assert.ok(task.history.some((e) => e.stage === 'advisory' && /^left out of the diff: qh-test\.out \(saved test run\)$/.test(e.detail || '')), 'named in history');
    assert.ok(!task.history.some((e) => /excluded side-effect file\(s\).*qh-test\.out/.test(e.detail || '')), 'not recorded as a side-effect exclusion');
    assert.ok(fs.existsSync(path.join(wt, 'qh-test.out')), 'the file is left on disk, not deleted');
  });
});

// 2026-10-07 (leftover-references.js): a draft that removes a name but leaves a use behind is blocked at draft time with the file
// and line named; the SAME names blocked twice in a row downgrade to an advisory so a false positive can never strand the task.
function leftoverDraft(wt) {
  const g = (args) => execFileSync('git', args, { cwd: wt, encoding: 'utf8' });
  fs.mkdirSync(path.join(wt, 'src'), { recursive: true });
  fs.writeFileSync(path.join(wt, 'src', 'db.js'), 'const [STATUS_PENDING] = LIST;\nfunction claim(p) { return p !== STATUS_PENDING; }\n');
  g(['add', '-A']); g(['commit', '-qm', 'files']);
  fs.writeFileSync(path.join(wt, 'src', 'db.js'), 'const [STATUS] = LIST;\nfunction claim(p) { return p !== STATUS_PENDING; }\n');
  return { id: 'tleft', source: 'manual', domain: 'adhoc', promptContext: { rawText: 'Rename the STATUS constants in src/db.js.' } };
}
const leftoverResult = { response: 'Renamed the constants in src/db.js.\n\nRESOLUTION: implemented\n\ndone' };

test('resolveAgenticDraft(implemented): a removed name still referenced -> retryable block naming the file and line', () => {
  withRealRepo((wt) => {
    const task = leftoverDraft(wt);
    const out = resolveAgenticDraft(task, { result: leftoverResult, worktreeDir: wt });
    assert.equal(out.blocked, true);
    assert.match(out.blockedReason, /still referenced.*STATUS_PENDING/);
    assert.equal(task.retryableDraftBlock, true);
    assert.deepEqual(task.leftoverRefBlocked, ['STATUS_PENDING']);
    assert.match(task.adhocDiffSubstanceFeedback, /src\/db\.js:2/);
    assert.ok(!task.adhocResolution, 'not stamped as implemented');
  });
});

test('resolveAgenticDraft(implemented): the same leftover names blocked twice -> advisory, the draft goes through', () => {
  withRealRepo((wt) => {
    const task = leftoverDraft(wt);
    task.leftoverRefBlocked = ['STATUS_PENDING'];
    const out = resolveAgenticDraft(task, { result: leftoverResult, worktreeDir: wt });
    assert.notEqual(out.blocked, true, JSON.stringify(out).slice(0, 300));
    assert.equal(task.adhocResolution, 'implemented');
    assert.equal(task.leftoverRefBlocked, undefined, 'the marker is cleared once it has been waved through');
    assert.ok(task.history.some((e) => e.stage === 'advisory' && /leftover-reference gate.*not blocking again/.test(e.detail || '')));
  });
});

test('resolveAgenticDraft(implemented): AGENT_MANAGER_LEFTOVER_REF_MODE=off disables the gate', () => {
  const prev = process.env.AGENT_MANAGER_LEFTOVER_REF_MODE;
  process.env.AGENT_MANAGER_LEFTOVER_REF_MODE = 'off';
  try {
    withRealRepo((wt) => {
      const task = leftoverDraft(wt);
      const out = resolveAgenticDraft(task, { result: leftoverResult, worktreeDir: wt });
      assert.notEqual(out.blocked, true);
    });
  } finally { if (prev === undefined) delete process.env.AGENT_MANAGER_LEFTOVER_REF_MODE; else process.env.AGENT_MANAGER_LEFTOVER_REF_MODE = prev; }
});

// 2026-10-08 (lib/test-framework.js): a diff that adds a test file for a framework its package cannot run is a retryable block with the fix in the feedback;
// the same files blocked twice are waved through as an advisory.
function tfAgenticSeed(wt) {
  const g = (args) => execFileSync('git', args, { cwd: wt, encoding: 'utf8' });
  fs.mkdirSync(path.join(wt, 'src'), { recursive: true });
  fs.writeFileSync(path.join(wt, 'package.json'), JSON.stringify({ name: 'pkg' }));
  fs.writeFileSync(path.join(wt, 'src', 'sibling.test.js'), "const test = require('node:test');\ntest('s', () => {});\n");
  fs.writeFileSync(path.join(wt, 'src', 'x.js'), 'let a = 1;\n');
  g(['add', '-A']); g(['commit', '-qm', 'seed']);
}
const tfResult = { response: 'Added a test.\n\nRESOLUTION: implemented\n\ndone' };
const tfTaskFor = (id, over = {}) => ({ id, source: 'manual', domain: 'adhoc', promptContext: { rawText: 'Add a test for src/x.js.' }, ...over });

test('resolveAgenticDraft(implemented): a NEW jest test in a node:test package -> retryable block naming the sibling test; the same files twice -> advisory', () => {
  withRealRepo((wt) => {
    tfAgenticSeed(wt);
    fs.writeFileSync(path.join(wt, 'src', 'new.test.js'), "describe('x', () => { it('y', () => { const f = jest.fn(); expect(f).toBeDefined(); }); });\n");
    const task = tfTaskFor('tf-agentic-1');
    const out = resolveAgenticDraft(task, { result: tfResult, worktreeDir: wt });
    assert.equal(out.blocked, true);
    assert.match(out.blockedReason, /test framework not usable/);
    assert.equal(task.retryableDraftBlock, true);
    assert.deepEqual(task.testFrameworkBlocked, ['src/new.test.js']);
    assert.match(task.adhocDiffSubstanceFeedback, /sibling\.test\.js/);
    assert.ok(!task.adhocResolution);
    // the retry produces the same files: not blocked again
    const again = tfTaskFor('tf-agentic-2', { testFrameworkBlocked: ['src/new.test.js'] });
    const out2 = resolveAgenticDraft(again, { result: tfResult, worktreeDir: wt });
    assert.notEqual(out2.blocked, true, JSON.stringify(out2).slice(0, 200));
    assert.equal(again.adhocResolution, 'implemented');
    assert.ok(again.history.some((h) => h.stage === 'advisory' && /not blocking again/.test(h.detail || '')));
  });
});

test('resolveAgenticDraft(implemented): a node:test file passes; a modified (not new) test file and a change that adds the dependency are not checked', () => {
  withRealRepo((wt) => {
    tfAgenticSeed(wt);
    fs.writeFileSync(path.join(wt, 'src', 'new.test.js'), "const test = require('node:test');\ntest('n', () => {});\n");
    const ok = tfTaskFor('tf-agentic-ok');
    assert.notEqual(resolveAgenticDraft(ok, { result: tfResult, worktreeDir: wt }).blocked, true);
  });
  withRealRepo((wt) => {
    tfAgenticSeed(wt);
    fs.appendFileSync(path.join(wt, 'src', 'sibling.test.js'), "describe('x', () => { jest.fn(); });\n"); // an EDIT to an existing test: not a new file
    assert.notEqual(resolveAgenticDraft(tfTaskFor('tf-agentic-edit'), { result: tfResult, worktreeDir: wt }).blocked, true);
  });
  withRealRepo((wt) => {
    tfAgenticSeed(wt);
    fs.writeFileSync(path.join(wt, 'package.json'), JSON.stringify({ name: 'pkg', devDependencies: { jest: '^29' } }));
    fs.writeFileSync(path.join(wt, 'src', 'new.test.js'), "describe('x', () => { jest.fn(); });\n");
    assert.notEqual(resolveAgenticDraft(tfTaskFor('tf-agentic-dep'), { result: tfResult, worktreeDir: wt }).blocked, true, 'jest arrives with the same change');
  });
});

test('resolveAgenticDraft(implemented): AGENT_MANAGER_TEST_FRAMEWORK_GATE=off disables the gate', () => {
  const prev = process.env.AGENT_MANAGER_TEST_FRAMEWORK_GATE;
  process.env.AGENT_MANAGER_TEST_FRAMEWORK_GATE = 'off';
  try {
    withRealRepo((wt) => {
      tfAgenticSeed(wt);
      fs.writeFileSync(path.join(wt, 'src', 'new.test.js'), "describe('x', () => { jest.fn(); });\n");
      assert.notEqual(resolveAgenticDraft(tfTaskFor('tf-agentic-off'), { result: tfResult, worktreeDir: wt }).blocked, true);
    });
  } finally { if (prev === undefined) delete process.env.AGENT_MANAGER_TEST_FRAMEWORK_GATE; else process.env.AGENT_MANAGER_TEST_FRAMEWORK_GATE = prev; }
});

test('resolveAgenticDraft(implemented): AGENT_MANAGER_TEST_FRAMEWORK_GATE=advisory records the finding but does not block', () => {
  const prev = process.env.AGENT_MANAGER_TEST_FRAMEWORK_GATE;
  process.env.AGENT_MANAGER_TEST_FRAMEWORK_GATE = 'advisory';
  try {
    withRealRepo((wt) => {
      tfAgenticSeed(wt);
      fs.writeFileSync(path.join(wt, 'src', 'new.test.js'), "describe('x', () => { jest.fn(); });\n");
      const task = tfTaskFor('tf-agentic-adv');
      assert.notEqual(resolveAgenticDraft(task, { result: tfResult, worktreeDir: wt }).blocked, true);
      assert.ok(task.history.some((h) => h.stage === 'advisory' && /advisory mode/.test(h.detail || '')));
    });
  } finally { if (prev === undefined) delete process.env.AGENT_MANAGER_TEST_FRAMEWORK_GATE; else process.env.AGENT_MANAGER_TEST_FRAMEWORK_GATE = prev; }
});

// --- resolveAgenticDraft(no-changes-needed) -- adhocNoChangesClaimProblem (2026-09-04) ---

test('resolveAgenticDraft(no-changes-needed): no "Already covered:" block -> retryable block with pointed feedback', () => {
  withRealRepo((wt) => {
    const task = { id: 'tnc1', source: 'manual', domain: 'adhoc',
      promptContext: { rawText: 'Add a lightweight checker script that validates the second-brain vault.' } };
    const out = resolveAgenticDraft(task, {
      result: { response: "I'm not making code changes here.\n\nRESOLUTION: no-changes-needed" }, worktreeDir: wt,
    });
    assert.equal(out.blocked, true);
    assert.match(out.blockedReason, /no "Already covered:" block/);
    assert.equal(task.retryableDraftBlock, true);
    assert.match(task.adhocNoChangesClaimFeedback, /Already covered/);
    assert.ok(!task.adhocResolution, 'not stamped as no-changes-needed');
  });
});

test('resolveAgenticDraft(no-changes-needed): a full, real citation block is accepted', () => {
  withRealRepo((wt) => {
    const task = { id: 'tnc2', source: 'manual', domain: 'adhoc',
      promptContext: { rawText: 'Add a lightweight checker script that validates the second-brain vault.' } };
    const out = resolveAgenticDraft(task, {
      result: {
        response: 'Already exists.\n\nAlready covered:\n- checker script -- src/second-brain-checker.js:validateVault\n'
          + '- second-brain vault -- src/second-brain-checker.js:VAULT_DIR\n\nRESOLUTION: no-changes-needed',
      },
      worktreeDir: wt,
    });
    assert.equal(out.blocked, false);
    assert.equal(task.adhocResolution, 'no-changes-needed');
    assert.equal(task.rawDiff, '');
  });
});

test('resolveAgenticDraft(implemented): a real code diff for an adhoc task is unaffected', () => {
  withRealRepo((wt) => {
    fs.writeFileSync(path.join(wt, 'a.txt'), 'real change\n');
    const task = { id: 'treal', source: 'manual', domain: 'adhoc', promptContext: { rawText: 'change a.txt' } };
    const out = resolveAgenticDraft(task, {
      result: { response: 'did it\n\nRESOLUTION: implemented\n\ndone' }, worktreeDir: wt,
    });
    assert.equal(out.blocked, false);
    assert.equal(task.adhocResolution, 'implemented');
    assert.match(task.rawDiff, /a\.txt/);
  });
});

// --- self-declared-partial-scope gate (2026-09-09) ---------------------------------
// Root-caused live: adhoc-brain-dump-bd-1788769575997-orphaned-claim-recovery-cost-...
// closed RESOLUTION: implemented while its own plan text admitted the real fix was out
// of scope and promised (but never filed) a follow-up task.

function withPipelineEnv(fn) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'agentic-common-partial-scope-'));
  process.env.AGENT_MANAGER_REPO_ROOT = dir;
  process.env.AGENT_MANAGER_PIPELINE_DIR = dir;
  try { return fn(dir); } finally { fs.rmSync(dir, { recursive: true, force: true }); }
}

function readInboxFindings(pipelineDir) {
  const inboxDir = path.join(pipelineDir, 'queue', 'side-findings-inbox');
  let names;
  try { names = fs.readdirSync(inboxDir).filter((f) => f.endsWith('.json')); } catch { return []; }
  return names.map((n) => JSON.parse(fs.readFileSync(path.join(inboxDir, n), 'utf8')));
}

test('resolveAgenticDraft(implemented): a self-declared-partial-scope admission auto-files a follow-up, task outcome unchanged', () => {
  withPipelineEnv((pipelineDir) => {
    withRealRepo((wt) => {
      fs.writeFileSync(path.join(wt, 'a.txt'), 'real change\n');
      const task = { id: 'partial-scope-test-1', title: 'Orphaned-claim recovery cost', source: 'manual', domain: 'adhoc' };
      const response = 'Stamped the flag.\n\n'
        + 'The pipeline-side check is a follow-up that requires the pipeline source '
        + '(not in the files provided here); this plan scopes only the flag + test. '
        + 'Do not attempt it here. File it as a follow-up task referencing this one.\n\n'
        + 'RESOLUTION: implemented';
      const out = resolveAgenticDraft(task, { result: { response }, worktreeDir: wt });

      assert.equal(out.blocked, false, 'the gate must not change the task\'s own outcome');
      assert.equal(task.adhocResolution, 'implemented');

      const findings = readInboxFindings(pipelineDir);
      assert.equal(findings.length, 1);
      assert.match(findings[0].title, /Follow-up: Orphaned-claim recovery cost/);
      assert.equal(findings[0].taskId, 'partial-scope-test-1');
      assert.equal(findings[0].source, 'self-declared-partial-scope');
      assert.match(findings[0].body, /follow-up that requires the pipeline source/);
    });
  });
});

test('resolveAgenticDraft(implemented): an ordinary response with no admission never files a follow-up', () => {
  withPipelineEnv((pipelineDir) => {
    withRealRepo((wt) => {
      fs.writeFileSync(path.join(wt, 'a.txt'), 'real change\n');
      const task = { id: 'partial-scope-test-2', title: 'test', source: 'manual', domain: 'adhoc' };
      const out = resolveAgenticDraft(task, {
        result: { response: 'Implemented the whole thing cleanly.\n\nRESOLUTION: implemented' }, worktreeDir: wt,
      });
      assert.equal(out.blocked, false);
      assert.equal(readInboxFindings(pipelineDir).length, 0);
    });
  });
});

test('resolveAgenticDraft(implemented): a harmless, non-admission use of "follow-up" does not false-positive', () => {
  withPipelineEnv((pipelineDir) => {
    withRealRepo((wt) => {
      fs.writeFileSync(path.join(wt, 'a.txt'), 'real change\n');
      const task = { id: 'partial-scope-test-3', title: 'test', source: 'manual', domain: 'adhoc' };
      const out = resolveAgenticDraft(task, {
        result: { response: 'As a follow-up step, I also verified the existing tests still pass.\n\nRESOLUTION: implemented' },
        worktreeDir: wt,
      });
      assert.equal(out.blocked, false);
      assert.equal(readInboxFindings(pipelineDir).length, 0);
    });
  });
});

test('resolveAgenticDraft(no-changes-needed): a self-declared-partial-scope phrase does NOT auto-file (scoped to implemented only)', () => {
  withPipelineEnv((pipelineDir) => {
    withRealRepo((wt) => {
      const task = { id: 'partial-scope-test-4', title: 'test', source: 'manual', domain: 'adhoc' };
      resolveAgenticDraft(task, {
        result: {
          response: 'Already covered:\n- x -- src/y.js:1\n\n'
            + 'A deeper refactor is out of scope for this plan.\n\nRESOLUTION: no-changes-needed',
        },
        worktreeDir: wt,
      });
      assert.equal(readInboxFindings(pipelineDir).length, 0);
    });
  });
});

test('SELF_DECLARED_PARTIAL_SCOPE_RE matches every real phrase from the incident that motivated this gate', () => {
  assert.match('not in the files provided', SELF_DECLARED_PARTIAL_SCOPE_RE);
  assert.match('Do not attempt it here.', SELF_DECLARED_PARTIAL_SCOPE_RE);
  assert.match('File it as a follow-up task referencing this one.', SELF_DECLARED_PARTIAL_SCOPE_RE);
  assert.match('is a follow-up that requires the pipeline source', SELF_DECLARED_PARTIAL_SCOPE_RE);
  assert.match('out of scope for this plan', SELF_DECLARED_PARTIAL_SCOPE_RE);
  assert.doesNotMatch('as a follow-up step, I also verified the tests pass', SELF_DECLARED_PARTIAL_SCOPE_RE);
});

// Root-caused live: on the ACTUAL orphaned-claim-recovery-cost incident, the admission
// language was in task.planResponse (the plan pass's own output), not the implement
// summary -- a first version of this gate only ever checked the implement summary and
// silently missed the real case it was built for.
test('resolveAgenticDraft(implemented): an admission in task.planResponse (the real incident\'s own shape) is detected even when the implement summary is clean', () => {
  withPipelineEnv((pipelineDir) => {
    withRealRepo((wt) => {
      fs.writeFileSync(path.join(wt, 'a.txt'), 'real change\n');
      const task = {
        id: 'partial-scope-test-6', title: 'test', source: 'manual', domain: 'adhoc',
        planResponse: 'The pipeline-side check is a follow-up that requires the pipeline source '
          + '(not in the files provided here); this plan scopes only the flag + test.',
      };
      const out = resolveAgenticDraft(task, {
        result: { response: 'All changes are implemented and verified.\n\nRESOLUTION: implemented' }, worktreeDir: wt,
      });
      assert.equal(out.blocked, false);
      const findings = readInboxFindings(pipelineDir);
      assert.equal(findings.length, 1);
      assert.match(findings[0].body, /follow-up that requires the pipeline source/);
    });
  });
});

test('resolveAgenticDraft(implemented): auto-file failure (e.g. no pipelineDir resolvable) never breaks the real draft outcome', () => {
  const prevRoot = process.env.AGENT_MANAGER_REPO_ROOT;
  const prevPipeline = process.env.AGENT_MANAGER_PIPELINE_DIR;
  delete process.env.AGENT_MANAGER_REPO_ROOT;
  delete process.env.AGENT_MANAGER_PIPELINE_DIR;
  try {
    withRealRepo((wt) => {
      fs.writeFileSync(path.join(wt, 'a.txt'), 'real change\n');
      const task = { id: 'partial-scope-test-5', title: 'test', source: 'manual', domain: 'adhoc' };
      const out = resolveAgenticDraft(task, {
        result: { response: 'Do not attempt it here.\n\nRESOLUTION: implemented' }, worktreeDir: wt,
      });
      assert.equal(out.blocked, false);
      assert.equal(task.adhocResolution, 'implemented');
    });
  } finally {
    if (prevRoot !== undefined) process.env.AGENT_MANAGER_REPO_ROOT = prevRoot;
    if (prevPipeline !== undefined) process.env.AGENT_MANAGER_PIPELINE_DIR = prevPipeline;
  }
});

test('resolveAgenticDraft(implemented): stages + captures the worktree diff into task.rawDiff', () => {
  withRealRepo((wt) => {
    fs.writeFileSync(path.join(wt, 'a.txt'), 'changed\n');
    fs.writeFileSync(path.join(wt, 'new.txt'), 'brand new\n');
    const task = { id: 't1' };
    const out = resolveAgenticDraft(task, {
      result: { response: 'did stuff\n\nRESOLUTION: implemented\n\nsummary here' },
      worktreeDir: wt, modelLabel: 'qwen-test',
    });
    assert.equal(out.succeeded, true);
    assert.equal(out.blocked, false);
    assert.equal(out.resolution, 'implemented'); // now surfaced for draft-attempt-record.js
    assert.equal(task.adhocResolution, 'implemented');
    assert.equal(task.draftModel, 'qwen-test');
    assert.match(task.rawDiff, /a\.txt/);
    assert.match(task.rawDiff, /new\.txt/);
    assert.match(task.implementResponse, /=== DIFF ===/);
  });
});

test('resolveAgenticDraft(decompose): sets subTaskProposals, no diff', () => {
  withRealRepo((wt) => {
    const task = { id: 't2' };
    const out = resolveAgenticDraft(task, {
      result: { response: 'RESOLUTION: decompose\n[{"title":"p1","rawText":"first"},{"title":"p2","rawText":"second"}]\nsplit because big' },
      worktreeDir: wt,
    });
    assert.equal(out.succeeded, true);
    assert.equal(out.blocked, false);
    assert.equal(task.subTaskProposals.length, 2);
    assert.equal(task.rawDiff, '');
    assert.equal(task.retryableDraftBlock, false, 'a valid decompose is not a retryable block');
  });
});

test('resolveAgenticDraft(decompose) WITH partial worktree edits -> continuation, not a split', () => {
  withRealRepo((wt) => {
    fs.writeFileSync(path.join(wt, 'a.txt'), 'I already did half of this\n');
    fs.writeFileSync(path.join(wt, 'new.txt'), 'a function I wrote before bailing\n');
    const task = { id: 't2cont' };
    const out = resolveAgenticDraft(task, {
      result: { response: 'I wrote the validators.\n\nRESOLUTION: decompose\n[{"title":"p1","rawText":"a"},{"title":"p2","rawText":"b"}]\nrest is big' },
      worktreeDir: wt,
    });
    assert.equal(out.blocked, true);
    assert.match(out.blockedReason, /made partial edits then chose RESOLUTION: decompose -- requeued as continuation 1\/2/);
    assert.equal(task.isAgenticContinuation, true);
    assert.equal(task.agenticContinuationCount, 1);
    assert.match(task.priorPartialDiff, /new\.txt/);
    assert.equal(task.retryableDraftBlock, true);
    assert.ok(!task.subTaskProposals, 'the split is NOT accepted while there is unfinished partial work');
    assert.ok(!task.adhocResolution);
  });
});

test('resolveAgenticDraft(decompose) with partial edits AT the continuation cap -> accepts the split, notes discarded work', () => {
  withRealRepo((wt) => {
    fs.writeFileSync(path.join(wt, 'a.txt'), 'partial again\n');
    const task = { id: 't2capd', agenticContinuationCount: 2 }; // MAX_AGENTIC_CONTINUATIONS
    const out = resolveAgenticDraft(task, {
      result: { response: 'RESOLUTION: decompose\n[{"title":"p1","rawText":"a"},{"title":"p2","rawText":"b"}]\nstill multi-part' },
      worktreeDir: wt,
    });
    assert.equal(out.blocked, false);
    assert.equal(task.adhocResolution, 'decompose');
    assert.equal(task.subTaskProposals.length, 2);
    assert.equal(task.rawDiff, '');
    // 2026-09-20: the landed edits ride on the task (queueSubTasks gives them to the first piece) instead of being discarded.
    assert.match(task.carriedPartialDiff, /a\.txt/);
    assert.match(task.implementResponse, /CARRIED into the first sub-task's worktree/);
    assert.doesNotMatch(task.implementResponse, /not carried forward/);
  });
});

test('resolveAgenticDraft(decompose) with NO partial edits carries nothing', () => {
  withRealRepo((wt) => {
    const task = { id: 't2none', agenticContinuationCount: 2 };
    resolveAgenticDraft(task, {
      result: { response: 'RESOLUTION: decompose\n[{"title":"p1","rawText":"a"},{"title":"p2","rawText":"b"}]\nbig' },
      worktreeDir: wt,
    });
    assert.equal(task.carriedPartialDiff, undefined);
  });
});

test('resolveAgenticDraft(implemented) clears priorPartialDiff / carriedPartialDiff: the captured diff is cumulative, so it already carries that work', () => {
  withRealRepo((wt) => {
    fs.writeFileSync(path.join(wt, 'a.txt'), 'changed\n');
    const task = { id: 't-clear', priorPartialDiff: 'old diff', carriedPartialDiff: 'older diff' };
    resolveAgenticDraft(task, { result: { response: 'RESOLUTION: implemented\nok' }, worktreeDir: wt });
    assert.equal(task.priorPartialDiff, undefined);
    assert.equal(task.carriedPartialDiff, undefined);
    assert.match(task.rawDiff, /a\.txt/);
  });
});

// --- applyPartialDiff / runAgenticDraftInWorktree (2026-09-20) --------------------------------------------------------------------------

const { applyPartialDiff } = require('./agentic-draft-common.js');

test('applyPartialDiff puts a captured partial diff on disk in a fresh worktree, and the next capture is cumulative', () => {
  withRealRepo((wt) => {
    // an earlier pass's landed work, captured exactly the way bestEffortDiff does
    fs.writeFileSync(path.join(wt, 'a.txt'), 'edited by the earlier pass\n');
    fs.writeFileSync(path.join(wt, 'new.txt'), 'created by the earlier pass\n');
    execFileSync('git', ['add', '-A'], { cwd: wt });
    const diff = execFileSync('git', ['diff', '--cached', '--full-index', '--binary'], { cwd: wt, encoding: 'utf8' });
    execFileSync('git', ['reset', '-q', '--hard'], { cwd: wt });
    execFileSync('git', ['clean', '-fdq'], { cwd: wt });
    assert.equal(fs.readFileSync(path.join(wt, 'a.txt'), 'utf8'), 'original\n');

    const res = applyPartialDiff(wt, diff);

    assert.equal(res.applied, true);
    assert.equal(fs.readFileSync(path.join(wt, 'a.txt'), 'utf8'), 'edited by the earlier pass\n');
    assert.equal(fs.readFileSync(path.join(wt, 'new.txt'), 'utf8'), 'created by the earlier pass\n');
    // the pass then makes ONE more edit; what it finally captures contains both the old and the new work
    fs.writeFileSync(path.join(wt, 'b.txt'), 'this pass\n');
    const task = { id: 't-cumulative' };
    resolveAgenticDraft(task, { result: { response: 'RESOLUTION: implemented\nok' }, worktreeDir: wt });
    assert.match(task.rawDiff, /a\.txt/);
    assert.match(task.rawDiff, /new\.txt/);
    assert.match(task.rawDiff, /b\.txt/);
  });
});

test('applyPartialDiff: a diff that does not apply (base moved) reports applied:false and leaves the worktree untouched; empty input is a no-op', () => {
  withRealRepo((wt) => {
    const bad = 'diff --git a/a.txt b/a.txt\n--- a/a.txt\n+++ b/a.txt\n@@ -1 +1 @@\n-something else entirely\n+x\n';
    const res = applyPartialDiff(wt, bad);
    assert.equal(res.applied, false);
    assert.ok(res.reason);
    assert.equal(fs.readFileSync(path.join(wt, 'a.txt'), 'utf8'), 'original\n');
    assert.equal(applyPartialDiff(wt, '').applied, false);
    assert.equal(applyPartialDiff(wt, undefined).applied, false);
  });
});

test('resolveAgenticDraft(decompose) n===0 WITH partial worktree edits -> continuation (not a block that discards the work)', () => {
  withRealRepo((wt) => {
    fs.writeFileSync(path.join(wt, 'new.txt'), 'a helper I wrote before the malformed split\n');
    const task = { id: 't2n0cont' };
    const out = resolveAgenticDraft(task, {
      // decompose, but the JSON is malformed -> parseSubTaskProposals returns 0
      result: { response: 'I added the cache helper.\n\nRESOLUTION: decompose\n{not: valid json array}' },
      worktreeDir: wt,
    });
    assert.equal(out.blocked, true);
    assert.match(out.blockedReason, /made partial edits then chose RESOLUTION: decompose with no usable pieces -- requeued as continuation 1\/2/);
    assert.equal(task.isAgenticContinuation, true);
    assert.equal(task.agenticContinuationCount, 1);
    assert.match(task.priorPartialDiff, /new\.txt/);
    assert.equal(task.decomposeBlockCount, undefined, 'partial work continues -- not counted as a failed decompose');
  });
});

test('resolveAgenticDraft(decompose) n===0 with NO edits -> the usual malformed-JSON block, decomposeBlockCount incremented', () => {
  withRealRepo((wt) => {
    const task = { id: 't2n0none' };
    const out = resolveAgenticDraft(task, {
      result: { response: 'RESOLUTION: decompose\nnope not json' },
      worktreeDir: wt,
    });
    assert.equal(out.blocked, true);
    assert.match(out.blockedReason, /no valid JSON array of \{title, rawText\}/);
    assert.equal(task.decomposeBlockCount, 1);
    assert.equal(task.retryableDraftBlock, true);
  });
});

test('resolveAgenticDraft(needs-human-decision): needsClarification, no diff', () => {
  withRealRepo((wt) => {
    const task = { id: 't3' };
    const out = resolveAgenticDraft(task, {
      result: { response: 'RESOLUTION: needs-human-decision\nWhich DB?' },
      worktreeDir: wt,
    });
    assert.equal(out.succeeded, true);
    assert.equal(out.blocked, false);
    assert.equal(out.needsClarification, true);
    assert.equal(task.adhocResolution, 'needs-human-decision');
  });
});

test('resolveAgenticDraft(needs-human-decision) + partial diff + "ran out of turns" -> continuation block, not a human hold', () => {
  withRealRepo((wt) => {
    fs.writeFileSync(path.join(wt, 'a.txt'), 'partial work landed\n');
    const task = { id: 'cont-1' };
    const out = resolveAgenticDraft(task, {
      result: { response: 'RESOLUTION: needs-human-decision\n\nThere is no open design question -- I ran out of turns mid-implementation. A fresh pass can finish from here: still need the /api/plugins/marketplace route and the test file.' },
      worktreeDir: wt,
    });
    assert.equal(out.blocked, true);
    assert.equal(out.needsClarification, undefined);
    assert.match(out.blockedReason, /continuation 1\/2/);
    assert.equal(task.retryableDraftBlock, true);
    assert.equal(task.isAgenticContinuation, true);
    assert.equal(task.agenticContinuationCount, 1);
    assert.match(task.priorPartialDiff, /a\.txt/);
    assert.notEqual(task.adhocResolution, 'needs-human-decision');
  });
});

test('resolveAgenticDraft(needs-human-decision): a GENUINE question still goes to a human even with partial work', () => {
  withRealRepo((wt) => {
    fs.writeFileSync(path.join(wt, 'a.txt'), 'partial\n');
    const task = { id: 'cont-2' };
    const out = resolveAgenticDraft(task, {
      result: { response: 'RESOLUTION: needs-human-decision\n\nShould the license gate call Stripe live, or stub it? I need you to decide the payment provider.' },
      worktreeDir: wt,
    });
    assert.equal(out.needsClarification, true);
    assert.equal(task.adhocResolution, 'needs-human-decision');
    assert.notEqual(task.isAgenticContinuation, true);
  });
});

test('resolveAgenticDraft(needs-human-decision): once the continuation cap is hit it escalates to a human', () => {
  withRealRepo((wt) => {
    fs.writeFileSync(path.join(wt, 'a.txt'), 'partial\n');
    const task = { id: 'cont-3', agenticContinuationCount: 2 };
    const out = resolveAgenticDraft(task, {
      result: { response: 'RESOLUTION: needs-human-decision\n\nNo design question, just ran out of turns again.' },
      worktreeDir: wt,
    });
    assert.equal(out.needsClarification, true);
    assert.equal(task.adhocResolution, 'needs-human-decision');
  });
});

test('resolveAgenticDraft(needs-human-decision): forcedSummary + zero edits + empty worktree + "ran out of turns" -> retryable turn-budget BLOCK, not a human hold', () => {
  withRealRepo((wt) => {
    const task = { id: 'tbx-1' };
    const out = resolveAgenticDraft(task, {
      result: {
        response: 'I completed full orientation but exhausted my turn budget before writing any edits. No design decisions remain -- please re-run the implementation pass.\n\nRESOLUTION: needs-human-decision\nThe pass ran out of its turn budget; re-run it.',
        forcedSummary: true,
        turnsUsed: 35,
        toolCallLog: [{ tool: 'grep_codebase' }, { tool: 'read_file' }, { tool: 'read_file' }, { tool: 'list_directory' }],
      },
      worktreeDir: wt,
    });
    assert.equal(out.blocked, true);
    assert.equal(out.needsClarification, undefined);
    assert.equal(task.turnBudgetExhausted, true);
    assert.equal(task.retryableDraftBlock, true);
    assert.equal(task.turnBudgetExhaustedBefore, true);
    assert.equal(task.adhocResolution, undefined, 'no fake needs-human-decision');
    assert.match(out.blockedReason, /exhausted its turn budget on orientation/);
  });
});

test('resolveAgenticDraft(needs-human-decision): forcedSummary + zero edits but a GENUINE question still goes to a human', () => {
  withRealRepo((wt) => {
    const task = { id: 'tbx-2' };
    const out = resolveAgenticDraft(task, {
      result: {
        response: 'RESOLUTION: needs-human-decision\nShould the install endpoint 402 or 403 for paid plugins? I could not determine the convention.',
        forcedSummary: true,
        turnsUsed: 35,
        toolCallLog: [{ tool: 'grep_codebase' }, { tool: 'read_file' }],
      },
      worktreeDir: wt,
    });
    assert.equal(out.needsClarification, true);
    assert.equal(task.adhocResolution, 'needs-human-decision');
    assert.notEqual(task.turnBudgetExhausted, true);
  });
});

// --- BLOCKER-TYPE tag (2026-09-08) -- see agentic-draft-common.js's own header comment
// on BLOCKER_TYPE_RE for the real incident: neither RERUN_NOT_A_QUESTION_RE's wording nor
// the forcedSummary/capturedDiff structural gates fired for a response worded "not a
// design question -- a pass-budget overrun" with zero edits and no forced cutoff. The
// explicit tag is authoritative and bypasses both heuristics entirely.

test('resolveAgenticDraft(needs-human-decision): BLOCKER-TYPE: budget-exhausted, no forcedSummary, zero edits, wording that would NOT match the old regex -> still a retryable block', () => {
  withRealRepo((wt) => {
    const task = { id: 'blocker-type-1' };
    const out = resolveAgenticDraft(task, {
      result: {
        // Deliberately worded so RERUN_NOT_A_QUESTION_RE would NOT match ("not a design
        // question" not "no design question"; "should complete" not "can/could/will
        // complete") -- the tag alone must be enough.
        response: 'RESOLUTION: needs-human-decision\nBLOCKER-TYPE: budget-exhausted\nOpen blocker (not a design question -- a pass-budget overrun): I oriented fully but have no tool budget left to write the file. A fresh pass starting from the computed line map should complete it.',
        forcedSummary: false,
        turnsUsed: 35,
        toolCallLog: [{ tool: 'grep_codebase' }, { tool: 'read_file' }],
      },
      worktreeDir: wt,
    });
    assert.equal(out.blocked, true);
    assert.equal(out.needsClarification, undefined);
    assert.equal(task.turnBudgetExhausted, true);
    assert.equal(task.retryableDraftBlock, true);
    assert.equal(task.turnBudgetExhaustedBefore, true);
    assert.match(out.blockedReason, /BLOCKER-TYPE: budget-exhausted/);
  });
});

test('resolveAgenticDraft(needs-human-decision): BLOCKER-TYPE: budget-exhausted WITH partial work landed -> continuation, not a human hold', () => {
  withRealRepo((wt) => {
    fs.writeFileSync(path.join(wt, 'a.txt'), 'partial work landed\n');
    const task = { id: 'blocker-type-2' };
    const out = resolveAgenticDraft(task, {
      result: { turnsUsed: 35, response: 'RESOLUTION: needs-human-decision\nBLOCKER-TYPE: budget-exhausted\nGot partway through; ran low on tool calls before finishing the remaining edits.' },
      worktreeDir: wt,
    });
    assert.equal(out.blocked, true);
    assert.equal(out.needsClarification, undefined);
    assert.match(out.blockedReason, /BLOCKER-TYPE: budget-exhausted with partial work landed/);
    assert.equal(task.isAgenticContinuation, true);
    assert.equal(task.agenticContinuationCount, 1);
    assert.match(task.priorPartialDiff, /a\.txt/);
  });
});

test('resolveAgenticDraft(needs-human-decision): BLOCKER-TYPE: design-question still routes to a human -- the tag does not force everything into a retry', () => {
  withRealRepo((wt) => {
    const task = { id: 'blocker-type-3' };
    const out = resolveAgenticDraft(task, {
      result: { response: 'RESOLUTION: needs-human-decision\nBLOCKER-TYPE: design-question\nShould the license gate call Stripe live, or stub it?' },
      worktreeDir: wt,
    });
    assert.equal(out.needsClarification, true);
    assert.equal(task.adhocResolution, 'needs-human-decision');
    assert.notEqual(task.turnBudgetExhausted, true);
  });
});

test('resolveAgenticDraft(needs-human-decision): no BLOCKER-TYPE tag at all falls back to the existing phrase/structure heuristics unchanged', () => {
  withRealRepo((wt) => {
    const task = { id: 'blocker-type-4' };
    const out = resolveAgenticDraft(task, {
      result: {
        response: 'RESOLUTION: needs-human-decision\nThere is no open design question -- I ran out of turns mid-implementation.',
        forcedSummary: true,
        toolCallLog: [],
      },
      worktreeDir: wt,
    });
    assert.equal(out.blocked, true);
    assert.equal(task.turnBudgetExhausted, true);
    assert.doesNotMatch(out.blockedReason, /BLOCKER-TYPE/);
  });
});

test('resolveAgenticDraft(needs-human-decision): BLOCKER-TYPE: infra-error, zero edits -> retryable block, NOT a human hold', () => {
  withRealRepo((wt) => {
    const task = { id: 'blocker-type-infra-1' };
    const out = resolveAgenticDraft(task, {
      result: {
        response: 'RESOLUTION: needs-human-decision\nBLOCKER-TYPE: infra-error\nThe worktree git index is locked -- every edit_file call fails with "unable to create .git/index.lock". Not a design question.',
        forcedSummary: false,
        toolCallLog: [{ tool: 'read_file' }, { tool: 'edit_file', args: {}, result: { error: 'unable to create .git/index.lock' } }],
      },
      worktreeDir: wt,
    });
    assert.equal(out.blocked, true);
    assert.equal(out.needsClarification, undefined);
    assert.equal(task.retryableDraftBlock, true);
    assert.equal(task.infraErrorBefore, true);
    assert.equal(task.infraErrorRetry, true);
    assert.notEqual(task.turnBudgetExhausted, true, 'infra-error must not borrow turn-budget semantics');
    assert.match(task.infraErrorNote, /index\.lock/);
    assert.match(out.blockedReason, /BLOCKER-TYPE: infra-error/);
  });
});

test('resolveAgenticDraft(needs-human-decision): BLOCKER-TYPE: missing-prerequisite -> the prerequisite route (needs-clarification, the stated blocker, no retries, no infra flags)', () => {
  withRealRepo((wt) => {
    const task = { id: 'blocker-type-prereq-1' };
    const out = resolveAgenticDraft(task, {
      result: {
        response: 'RESOLUTION: needs-human-decision\nBLOCKER-TYPE: missing-prerequisite\nRow names and tap-to-expand are not on this branch yet; pieces 7 to 10 must merge first.',
        forcedSummary: false,
        toolCallLog: [{ tool: 'read_file' }],
      },
      worktreeDir: wt,
    });
    assert.equal(out.blocked, true);
    assert.equal(out.needsClarification, true);
    assert.equal(out.blockedStage, 'needs-clarification');
    assert.equal(out.blockedReason, 'Row names and tap-to-expand are not on this branch yet; pieces 7 to 10 must merge first.');
    assert.equal(task.blockedReason, out.blockedReason);
    assert.ok((task.history || []).some((h) => h.stage === 'prerequisite-stop' || /prerequisite-stop/.test(JSON.stringify(h))));
    assert.equal(task.infraErrorBefore, undefined);
    assert.equal(task.infraErrorRetry, undefined);
    assert.equal(task.infraErrorDetail, undefined);
    assert.notEqual(task.retryableDraftBlock, true);
  });
});

test('resolveAgenticDraft(needs-human-decision): a second early budget stop escalates to a human instead of requeueing', () => {
  withRealRepo((wt) => {
    const task = { id: 'premature-limit-1', prematureStopCount: 1 };
    const out = resolveAgenticDraft(task, {
      result: {
        response: 'RESOLUTION: needs-human-decision\nBLOCKER-TYPE: budget-exhausted\nI ran out of turns on this pass.',
        forcedSummary: false,
        turnsUsed: 9,
        toolCallLog: [{ tool: 'read_file' }],
      },
      worktreeDir: wt,
    });
    assert.equal(out.blocked, true);
    assert.equal(out.needsClarification, true);
    assert.equal(out.blockedStage, 'needs-clarification');
    assert.match(out.blockedReason, /stopped early a second time \(premature-budget-stop: 9 of \d+ turns\)/);
    assert.equal(task.prematureStopCount, 2);
    assert.equal(task.blockedReason, out.blockedReason);
    assert.ok((task.history || []).some((h) => /premature-budget-stop/.test(JSON.stringify(h))));
  });
});

test('buildInfraErrorDetail: a successful last call is a result with a note, never an error', () => {
  const { buildInfraErrorDetail } = require('./agentic-draft-common.js');
  const ok = buildInfraErrorDetail({ toolCallLog: [{ tool: 'list_directory', args: { path: 'x' }, result: ['README.md'] }], finalText: 'listing', lane: null, sandbox: null });
  assert.equal(ok.toolFailed, false);
  assert.equal(ok.error, '');
  assert.match(ok.result, /README\.md/);
  assert.equal(ok.note, 'the last tool call succeeded');
  const bad = buildInfraErrorDetail({ toolCallLog: [{ tool: 'read_file', args: { path: 'x' }, result: { error: 'path is not inside any accessible repo' } }], finalText: '', lane: null, sandbox: null });
  assert.equal(bad.toolFailed, true);
  assert.match(bad.error, /not inside any accessible repo/);
  assert.equal(bad.result, undefined);
});

for (const [label, message] of [
  ['not inside any accessible repo', 'path is not inside any accessible repo, refusing to read: example-repo/src/x.js'],
  ['is not an accessible repo', 'root is not an accessible repo: /example/root (call list_roots)'],
  ['refusing to read', 'refusing to read: example-repo/src/x.js'],
  ['call list_roots', 'unknown path; call list_roots to see the accessible roots'],
]) {
  test(`infra-error tag with a refusal (${label}) reaches the missing-target route, not the retry`, () => {
    withRealRepo((wt) => {
      const task = { id: 'refusal-' + label.replace(/\W+/g, '-') };
      const out = resolveAgenticDraft(task, {
        result: { response: 'RESOLUTION: needs-human-decision\nBLOCKER-TYPE: infra-error\nThe read failed.', toolCallLog: [{ tool: 'read_file', args: { path: 'example-repo/src/x.js' }, result: { error: message } }] },
        worktreeDir: wt,
      });
      assert.equal(out.needsClarification, true);
      assert.equal(out.blockedStage, 'needs-clarification');
      assert.match(out.blockedReason, /misdirected/);
      assert.match(task.blockedReason, /accessible|refusing|list_roots/);
      assert.equal(task.infraErrorRetry, undefined);
      assert.notEqual(task.retryableDraftBlock, true);
      assert.ok((task.history || []).some((h) => /misdirected-target-detected/.test(JSON.stringify(h))));
    });
  });
}

test('a genuine thrown tool error still takes the infra retry path, unchanged', () => {
  withRealRepo((wt) => {
    const task = { id: 'infra-thrown-1' };
    const out = resolveAgenticDraft(task, {
      result: { response: 'RESOLUTION: needs-human-decision\nBLOCKER-TYPE: infra-error\nThe build tool crashed.', toolCallLog: [{ tool: 'run_bash', args: { command: 'npm run build' }, error: 'spawn ETIMEDOUT' }] },
      worktreeDir: wt,
    });
    assert.equal(out.blocked, true);
    assert.equal(out.needsClarification, undefined);
    assert.equal(task.infraErrorRetry, true);
    assert.equal(task.infraErrorBefore, true);
    assert.equal(task.retryableDraftBlock, true);
  });
});

test('infra-error tag with a successful README-only listing and no missing-target signal -> needs-clarification with the final text, not requeued', () => {
  withRealRepo((wt) => {
    const task = { id: 'infra-readme-1' };
    const out = resolveAgenticDraft(task, {
      result: { response: 'RESOLUTION: needs-human-decision\nBLOCKER-TYPE: infra-error\nThe checkout holds only README.md, so the module cannot be built here.', toolCallLog: [{ tool: 'list_directory', args: { path: 'example-repo' }, result: ['README.md'] }] },
      worktreeDir: wt,
    });
    assert.equal(out.needsClarification, true);
    assert.equal(out.blockedStage, 'needs-clarification');
    assert.match(task.blockedReason, /holds only README\.md/);
    assert.equal(task.infraErrorRetry, undefined);
    assert.notEqual(task.retryableDraftBlock, true);
    assert.ok((task.history || []).some((h) => /tagged infra-error but no tool call failed/.test(JSON.stringify(h))));
  });
});

test('BLOCKER_TYPE_RE knows missing-prerequisite, and infra-attribution does not read it as infra-error', () => {
  const { BLOCKER_TYPE_RE } = require('./agentic-draft-common.js');
  assert.equal(BLOCKER_TYPE_RE.exec('BLOCKER-TYPE: missing-prerequisite\nx')[1], 'missing-prerequisite');
  assert.equal(BLOCKER_TYPE_RE.exec('BLOCKER-TYPE: infra-error\nx')[1], 'infra-error');
});

test('resolveAgenticDraft(needs-human-decision): BLOCKER-TYPE: infra-error but report shows missing target -> reclassified to needs-clarification, NOT requeued', () => {
  withRealRepo((wt) => {
    const task = { id: 'misdirected-target-1' };
    const out = resolveAgenticDraft(task, {
      result: {
        response: 'RESOLUTION: needs-human-decision\nBLOCKER-TYPE: infra-error\nThe requested branch "feature-x" does not exist in this repository. The task appears to be misdirected to the wrong repository -- the target code is absent from this checkout.',
        forcedSummary: false,
        toolCallLog: [{ tool: 'read_file' }, { tool: 'grep_codebase' }],
      },
      worktreeDir: wt,
    });
    assert.equal(out.blocked, true);
    assert.equal(out.needsClarification, true);
    assert.equal(task.retryableDraftBlock, false, 'must NOT be requeued as infra retry');
    assert.equal(task.infraErrorRetry, undefined, 'must NOT set infraErrorRetry');
    assert.match(out.blockedReason, /target is missing or misdirected/);
    assert.match(out.blockedReason, /feature-x/);
  });
});

test('resolveAgenticDraft(needs-human-decision): BLOCKER-TYPE: infra-error with missing target signal "does not exist in any repo" -> reclassified', () => {
  withRealRepo((wt) => {
    const task = { id: 'misdirected-target-2' };
    const out = resolveAgenticDraft(task, {
      result: {
        response: 'RESOLUTION: needs-human-decision\nBLOCKER-TYPE: infra-error\nI searched every repo I can access and the target code does not exist in any repo I can access. This task is misdirected to the wrong repository.',
        forcedSummary: false,
        toolCallLog: [{ tool: 'read_file' }],
      },
      worktreeDir: wt,
    });
    assert.equal(out.blocked, true);
    assert.equal(out.needsClarification, true);
    assert.match(out.blockedReason, /target is missing or misdirected/);
    assert.match(out.blockedReason, /does not exist/);
  });
});

test('resolveAgenticDraft(needs-human-decision): BLOCKER-TYPE: infra-error with genuine tool failure -> still requeued (existing behavior preserved)', () => {
  withRealRepo((wt) => {
    const task = { id: 'infra-real-failure-1' };
    const out = resolveAgenticDraft(task, {
      result: {
        response: 'RESOLUTION: needs-human-decision\nBLOCKER-TYPE: infra-error\nThe worktree git index is locked -- every edit_file call fails with "unable to create .git/index.lock". Not a design question.',
        forcedSummary: false,
        toolCallLog: [{ tool: 'read_file' }, { tool: 'edit_file', args: {}, result: { error: 'unable to create .git/index.lock' } }],
      },
      worktreeDir: wt,
    });
    assert.equal(out.blocked, true);
    assert.equal(out.needsClarification, undefined, 'must NOT be routed to needs-clarification');
    assert.equal(task.retryableDraftBlock, true);
    assert.equal(task.infraErrorBefore, true);
    assert.equal(task.infraErrorRetry, true);
    assert.match(out.blockedReason, /BLOCKER-TYPE: infra-error/);
  });
});

test('resolveAgenticDraft(needs-human-decision): BLOCKER-TYPE: infra-error with missing target AND partial work -> still reclassified (missing target takes priority)', () => {
  withRealRepo((wt) => {
    fs.writeFileSync(path.join(wt, 'a.txt'), 'partial work landed\n');
    const task = { id: 'misdirected-target-3' };
    const out = resolveAgenticDraft(task, {
      result: {
        response: 'RESOLUTION: needs-human-decision\nBLOCKER-TYPE: infra-error\nGot the first file done, then realized the requested branch does not exist in this repository. The task is misdirected to the wrong repository.',
        forcedSummary: false,
        toolCallLog: [{ tool: 'read_file' }, { tool: 'edit_file' }],
      },
      worktreeDir: wt,
    });
    assert.equal(out.blocked, true);
    assert.equal(out.needsClarification, true);
    assert.equal(task.isAgenticContinuation, undefined, 'must NOT be treated as continuation');
    assert.match(out.blockedReason, /target is missing or misdirected/);
  });
});

test('resolveAgenticDraft(needs-human-decision): BLOCKER-TYPE: infra-error, every logged call succeeded, last run_bash printed "not ok 3" -> needs-clarification with the final text, not requeued', () => {
  withRealRepo((wt) => {
    const task = { id: 'nofail-1' };
    const out = resolveAgenticDraft(task, {
      result: {
        response: 'RESOLUTION: needs-human-decision\nBLOCKER-TYPE: infra-error\nThe test suite fails in this environment.',
        forcedSummary: false,
        toolCallLog: [
          { tool: 'read_file', args: { path: 'a.js' }, result: 'const a = 1;' },
          { tool: 'run_bash', args: { command: 'node --test a.test.js' }, result: { stdout: 'ok 1\nnot ok 3 - parses\n' } },
        ],
      },
      worktreeDir: wt,
    });
    assert.equal(out.blocked, true);
    assert.equal(out.needsClarification, true);
    assert.equal(out.blockedStage, 'needs-clarification');
    assert.match(task.blockedReason, /no tool call failed/);
    assert.equal(task.infraErrorRetry, undefined);
    assert.equal(task.infraErrorBefore, undefined);
    assert.notEqual(task.retryableDraftBlock, true);
    assert.match(JSON.stringify(task.infraErrorDetail), /not ok 3/);
  });
});

test('resolveAgenticDraft(needs-human-decision): BLOCKER-TYPE: infra-error with one failed call -> still sets infraErrorRetry and infraErrorBefore', () => {
  withRealRepo((wt) => {
    const task = { id: 'nofail-2' };
    const out = resolveAgenticDraft(task, {
      result: {
        response: 'RESOLUTION: needs-human-decision\nBLOCKER-TYPE: infra-error\nThe edit tool is failing in this environment.',
        forcedSummary: false,
        toolCallLog: [
          { tool: 'read_file', args: {}, result: 'x' },
          { tool: 'edit_file', args: {}, result: { error: 'unable to create .git/index.lock' } },
        ],
      },
      worktreeDir: wt,
    });
    assert.equal(out.blocked, true);
    assert.equal(task.infraErrorRetry, true);
    assert.equal(task.infraErrorBefore, true);
    assert.notEqual(out.blockedReason, 'the build stopped and named the environment, but no tool failed');
  });
});

test('resolveAgenticDraft(needs-human-decision): BLOCKER-TYPE: infra-error with an empty tool call log -> still sets infraErrorRetry', () => {
  withRealRepo((wt) => {
    const task = { id: 'nofail-3' };
    const out = resolveAgenticDraft(task, {
      result: {
        response: 'RESOLUTION: needs-human-decision\nBLOCKER-TYPE: infra-error\nThe environment failed before any tool call.',
        forcedSummary: false,
        toolCallLog: [],
      },
      worktreeDir: wt,
    });
    assert.equal(out.blocked, true);
    assert.equal(task.infraErrorRetry, true);
    assert.equal(task.infraErrorBefore, true);
  });
});

// 2026-12-17 (yield loop, cause 'tagged infra-error'): a failed tool call is { error }, anything else is a result; the three refusal wordings seen live are a missing target.
test('buildInfraErrorDetail: a last tool call that succeeded is stored as a result, not as an error', () => {
  const { buildInfraErrorDetail } = require('./agentic-draft-common.js');
  const ok = buildInfraErrorDetail({ toolCallLog: [{ tool: 'grep_codebase', args: { query: 'x' }, result: [{ file: 'src/a.js', line: 3, text: 'x' }] }], finalText: 'done', lane: null, sandbox: null });
  assert.equal(ok.toolFailed, false);
  assert.equal(ok.error, '');
  assert.equal(ok.note, 'the last tool call succeeded');
  assert.match(ok.result, /src\/a\.js/);
  const listing = buildInfraErrorDetail({ toolCallLog: [{ tool: 'list_directory', args: {}, result: { path: '.', entries: [{ name: 'README.md' }] } }], finalText: '', lane: null, sandbox: null });
  assert.equal(listing.toolFailed, false);
  assert.equal(listing.error, '');
});

test('buildInfraErrorDetail: a refused or thrown tool call is stored as an error; no tool call keeps its note', () => {
  const { buildInfraErrorDetail } = require('./agentic-draft-common.js');
  const refused = buildInfraErrorDetail({ toolCallLog: [{ tool: 'read_file', args: {}, result: { error: 'path is not inside any accessible repo, refusing to read: src/x.js' } }], finalText: '', lane: null, sandbox: null });
  assert.equal(refused.toolFailed, true);
  assert.match(refused.error, /not inside any accessible repo/);
  assert.equal(refused.result, undefined);
  const thrown = buildInfraErrorDetail({ toolCallLog: [{ tool: 'edit_file', args: {}, result: { error: 'tool edit_file failed: boom' } }], finalText: '', lane: null, sandbox: null });
  assert.equal(thrown.toolFailed, true);
  assert.deepEqual(buildInfraErrorDetail({ toolCallLog: [], finalText: '', lane: null, sandbox: null }), { tool: null, note: 'no tool call in transcript' });
});

test('buildInfraErrorDetail: an entry carrying error itself is a failure; an empty error text is not', () => {
  const { buildInfraErrorDetail, lastToolFailureText } = require('./agentic-draft-common.js');
  const direct = buildInfraErrorDetail({ toolCallLog: [{ tool: 'run_bash', args: {}, error: 'spawn failed' }], finalText: '', lane: null, sandbox: null });
  assert.equal(direct.toolFailed, true);
  assert.equal(direct.error, 'spawn failed');
  const empty = buildInfraErrorDetail({ toolCallLog: [{ tool: 'run_bash', args: {}, result: { error: '', stdout: 'ok' } }], finalText: '', lane: null, sandbox: null });
  assert.equal(empty.toolFailed, false);
  assert.equal(lastToolFailureText([{ tool: 'read_file', result: { error: 'root is not an accessible repo: x' } }]), 'root is not an accessible repo: x');
  assert.equal(lastToolFailureText([{ tool: 'read_file', result: { error: 'x' } }, { tool: 'grep_codebase', result: [] }]), '');
  assert.equal(lastToolFailureText(undefined), '');
});

test('toolCallFailed via buildInfraErrorDetail: a bash result with exitCode null (sandbox spawn failure, bwrap ETIMEDOUT) is failed, and its stderr is the failure text', () => {
  const { buildInfraErrorDetail, lastToolFailureText, toolCallFailed } = require('./agentic-draft-common.js');
  const bwrap = [{ tool: 'run_bash', args: { command: 'node -v' }, result: { exitCode: null, error: '', stderr: 'spawnSync /usr/bin/bwrap ETIMEDOUT', stdout: '' } }];
  assert.equal(buildInfraErrorDetail({ toolCallLog: bwrap, finalText: '', lane: null, sandbox: null }).toolFailed, true);
  assert.equal(lastToolFailureText(bwrap), 'spawnSync /usr/bin/bwrap ETIMEDOUT');
  assert.equal(toolCallFailed(bwrap[0]), true);
});

test('toolCallFailed via buildInfraErrorDetail: a bash result with exitCode 0 is not failed, even with empty stderr', () => {
  const { buildInfraErrorDetail, lastToolFailureText, toolCallFailed } = require('./agentic-draft-common.js');
  const ok = [{ tool: 'run_bash', args: { command: 'node -v' }, result: { exitCode: 0, stderr: '', stdout: 'v20' } }];
  assert.equal(buildInfraErrorDetail({ toolCallLog: ok, finalText: '', lane: null, sandbox: null }).toolFailed, false);
  assert.equal(lastToolFailureText(ok), '');
  assert.equal(toolCallFailed(ok[0]), false);
});

test('detectMissingTargetReport: knows the accessible-root refusals the tools give, and not a credential refusal', () => {
  const { detectMissingTargetReport } = require('./agentic-draft-common.js');
  assert.ok(detectMissingTargetReport('root is not an accessible repo: /media/model-cache/github/claude-skills (call list_roots)'));
  assert.ok(detectMissingTargetReport('path is not inside any accessible repo, refusing to read: src/dependency-release.js'));
  assert.ok(detectMissingTargetReport('/media/model-cache/github/worldforge-client is not inside any accessible root'));
  assert.equal(detectMissingTargetReport('refusing to read a credential-looking file in a read-only sibling repo: .env'), null);
});

test('resolveAgenticDraft: infra-error after a refused tool call (not in the report) is reclassified to needs-clarification, NOT requeued', () => {
  withRealRepo((wt) => {
    const task = { id: 'infra-refused-tool-1' };
    const out = resolveAgenticDraft(task, {
      result: {
        response: 'RESOLUTION: needs-human-decision\nBLOCKER-TYPE: infra-error\nI could not read the file.',
        forcedSummary: false,
        toolCallLog: [{ tool: 'read_file', args: { path: 'src/x.js' }, result: { error: 'path is not inside any accessible repo, refusing to read: src/x.js' } }],
      },
      worktreeDir: wt,
    });
    assert.equal(out.blocked, true);
    assert.equal(out.needsClarification, true);
    assert.equal(task.infraErrorRetry, undefined);
    assert.match(out.blockedReason, /target is missing or misdirected/);
  });
});

test('resolveAgenticDraft: infra-error with a successful last tool call -> needs-clarification with the final text, not requeued', () => {
  withRealRepo((wt) => {
    const task = { id: 'infra-no-failure-1' };
    const out = resolveAgenticDraft(task, {
      result: {
        response: 'RESOLUTION: needs-human-decision\nBLOCKER-TYPE: infra-error\nThe search found nothing that matches the task, so I stopped.',
        forcedSummary: false,
        toolCallLog: [{ tool: 'grep_codebase', args: { query: 'x' }, result: [{ file: 'src/a.js', line: 1, text: 'x' }] }],
      },
      worktreeDir: wt,
    });
    assert.equal(out.blocked, true);
    assert.equal(out.needsClarification, true);
    assert.equal(out.blockedStage, 'needs-clarification');
    assert.notEqual(task.retryableDraftBlock, true);
    assert.equal(task.infraErrorRetry, undefined);
    assert.equal(task.infraErrorBefore, undefined);
    assert.match(task.blockedReason, /The search found nothing/);
    assert.ok((task.history || []).some((h) => /tagged infra-error but no tool call failed/.test(JSON.stringify(h))));
  });
});

test('resolveAgenticDraft: infra-error with a thrown tool error keeps the tool/environment wording and the retry', () => {
  withRealRepo((wt) => {
    const task = { id: 'infra-thrown-1' };
    const out = resolveAgenticDraft(task, {
      result: {
        response: 'RESOLUTION: needs-human-decision\nBLOCKER-TYPE: infra-error\nEvery edit fails.',
        forcedSummary: false,
        toolCallLog: [{ tool: 'edit_file', args: {}, result: { error: 'tool edit_file failed: unable to create .git/index.lock' } }],
      },
      worktreeDir: wt,
    });
    assert.equal(out.needsClarification, undefined);
    assert.equal(task.infraErrorRetry, true);
    assert.match(out.blockedReason, /a tool\/environment failure/);
  });
});

test('detectMissingTargetReport: detects missing target signals', () => {
  const { detectMissingTargetReport } = require('./agentic-draft-common.js');
  assert.ok(detectMissingTargetReport('The requested branch "feature-x" does not exist in this repository'));
  assert.ok(detectMissingTargetReport('The target code does not exist in any repo I can access'));
  assert.ok(detectMissingTargetReport('This task is misdirected to the wrong repository'));
  assert.ok(detectMissingTargetReport('The file absent from checkout was not found'));
  assert.ok(detectMissingTargetReport('The repository does not contain the requested path'));
  assert.ok(detectMissingTargetReport('No matching file in this repo for the target'));
  assert.equal(detectMissingTargetReport('The worktree git index is locked'), null);
  assert.equal(detectMissingTargetReport('Got ETIMEDOUT on every call'), null);
  assert.equal(detectMissingTargetReport(''), null);
  assert.equal(detectMissingTargetReport(null), null);
});

test('detectMissingTargetReport: detects the accessible-root misdirection phrases from real reports, but not genuine infra failures', () => {
  const { detectMissingTargetReport } = require('./agentic-draft-common.js');
  assert.ok(detectMissingTargetReport('the feature-forge repo is not registered as an accessible root in this session'));
  assert.ok(detectMissingTargetReport('the feature-forge repo is not accessible from this session'));
  assert.ok(detectMissingTargetReport('list_roots returned only the primary root'));
  assert.equal(detectMissingTargetReport('npm install failed with ECONNRESET'), null);
  assert.equal(detectMissingTargetReport('edit_file failed: ETIMEDOUT while writing the file'), null);
});

test('resolveAgenticDraft(needs-human-decision): BLOCKER-TYPE: infra-error WITH partial work landed -> continuation', () => {
  withRealRepo((wt) => {
    fs.writeFileSync(path.join(wt, 'a.txt'), 'partial work landed\n');
    const task = { id: 'blocker-type-infra-2' };
    const out = resolveAgenticDraft(task, {
      result: { response: 'RESOLUTION: needs-human-decision\nBLOCKER-TYPE: infra-error\nGot the first two files done, then run_bash started returning ETIMEDOUT on every call.' },
      worktreeDir: wt,
    });
    assert.equal(out.blocked, true);
    assert.equal(out.needsClarification, undefined);
    assert.match(out.blockedReason, /BLOCKER-TYPE: infra-error with partial work landed/);
    assert.equal(task.isAgenticContinuation, true);
    assert.equal(task.agenticContinuationCount, 1);
    assert.match(task.priorPartialDiff, /a\.txt/);
  });
});

test('resolveAgenticDraft(needs-human-decision): "re-run me" text but an edit_file call landed -> stays the human/continuation path, not a turn-budget block', () => {
  withRealRepo((wt) => {
    fs.writeFileSync(path.join(wt, 'a.txt'), 'partial\n');
    const task = { id: 'tbx-3' };
    const out = resolveAgenticDraft(task, {
      result: {
        response: 'RESOLUTION: needs-human-decision\nNo open design question, just ran out of turns -- re-run me.',
        forcedSummary: true,
        toolCallLog: [{ tool: 'read_file' }, { tool: 'edit_file' }],
      },
      worktreeDir: wt,
    });
    assert.notEqual(task.turnBudgetExhausted, true);
    assert.equal(task.isAgenticContinuation, true);
  });
});

test('resolveAgenticDraft: no RESOLUTION line -> blocked (terminal, not an infra failure)', () => {
  withRealRepo((wt) => {
    const out = resolveAgenticDraft({ id: 't4' }, { result: { response: 'I looked around but never concluded' }, worktreeDir: wt });
    assert.equal(out.succeeded, true);
    assert.equal(out.blocked, true);
    assert.match(out.blockedReason, /did not end with a RESOLUTION/);
  });
});

test('resolveAgenticDraft: no RESOLUTION line but result.forcedSummary -> needsClarification with the transcript + partial diff, not a block', () => {
  withRealRepo((wt) => {
    fs.writeFileSync(path.join(wt, 'a.txt'), 'half a change\n');
    const task = { id: 't4b' };
    const out = resolveAgenticDraft(task, {
      result: { response: 'I ran out of turns while still reading files', forcedSummary: true, turnsUsed: 35 },
      worktreeDir: wt,
    });
    assert.equal(out.succeeded, true);
    assert.equal(out.blocked, false);
    assert.equal(out.needsClarification, true);
    assert.equal(task.adhocResolution, 'needs-human-decision');
    assert.match(task.implementResponse, /ran out of turns/);
    assert.match(out.capturedDiff, /a\.txt/); // whatever partial work landed is preserved
  });
});

test('resolveAgenticDraft: forcedSummary + zero edits + empty worktree -> clean retryable BLOCK with turnBudgetExhausted, not a fake needs-human-decision', () => {
  withRealRepo((wt) => {
    const task = { id: 't4d' };
    const out = resolveAgenticDraft(task, {
      result: {
        response: '', forcedSummary: true, turnsUsed: 35,
        toolCallLog: [{ tool: 'grep_codebase' }, { tool: 'read_file' }, { tool: 'run_bash' }],
      },
      worktreeDir: wt,
    });
    assert.equal(out.succeeded, true);
    assert.equal(out.blocked, true);
    assert.match(out.blockedReason, /without making any edits/);
    assert.ok(!out.needsClarification);
    assert.equal(task.turnBudgetExhausted, true);
    assert.equal(task.turnBudgetExhaustedBefore, true, 'sticky flag survives reject-retry-check so a leaf may decompose on the next pass');
    assert.equal(task.retryableDraftBlock, true, 'reject-retry-check requeues this');
    assert.equal(task.adhocResolution, undefined, 'no fake needs-human-decision');
    assert.equal(task.implementResponse, undefined, 'no placeholder string written');
  });
});

test('resolveAgenticDraft: RESOLUTION: decompose with no sub-task JSON -> retryable BLOCK', () => {
  withRealRepo((wt) => {
    const task = { id: 't2b' };
    const out = resolveAgenticDraft(task, {
      result: { response: 'RESOLUTION: decompose\nsplit it into a few pieces (no JSON here)' },
      worktreeDir: wt,
    });
    assert.equal(out.blocked, true);
    assert.match(out.blockedReason, /no valid JSON array of \{title, rawText\}/);
    assert.equal(task.retryableDraftBlock, true);
    assert.equal(task.turnBudgetExhausted, false, 'not a turn-budget case');
    assert.equal(task.decomposeBlockCount, 1, 'counts toward the repeated-decompose backstop');
    assert.ok(!task.subTaskProposals);
    assert.ok(!task.rescopedFromDecompose);
  });
});

test('resolveAgenticDraft: decomposeBlockCount accumulates across passes (malformed then re-scope) -> reaches the backstop threshold', () => {
  withRealRepo((wt) => {
    const task = { id: 't2b2' };
    resolveAgenticDraft(task, {
      result: { response: 'RESOLUTION: decompose\nno json here' }, worktreeDir: wt,
    });
    assert.equal(task.decomposeBlockCount, 1);
    // reject-retry-check would requeue here (it does NOT reset decomposeBlockCount); next pass:
    delete task.retryableDraftBlock;
    resolveAgenticDraft(task, {
      result: { response: 'RESOLUTION: decompose\n[{"title":"one","rawText":"just one piece"}]\natomic' }, worktreeDir: wt,
    });
    assert.equal(task.decomposeBlockCount, 2, 'the local-agentic-write repeated-decompose backstop fires at 2');
    assert.equal(task.rescopedFromDecompose, true);
  });
});

test('resolveAgenticDraft: RESOLUTION: decompose into exactly ONE sub-task -> re-scope + retryable block (once)', () => {
  withRealRepo((wt) => {
    const task = { id: 't2c' };
    const out = resolveAgenticDraft(task, {
      result: { response: 'RESOLUTION: decompose\n[{"title":"add the route","rawText":"add POST /api/chat/inject to app.py"}]\nit is really one atomic change' },
      worktreeDir: wt,
    });
    assert.equal(out.blocked, true);
    assert.match(out.blockedReason, /re-scoped this to a single sharper sub-task/);
    assert.equal(task.retryableDraftBlock, true);
    assert.equal(task.rescopedFromDecompose, true);
    assert.equal(task.rescopedRawText, 'add POST /api/chat/inject to app.py');
    assert.equal(task.decomposeBlockCount, 1, 'a decompose-to-one also counts toward the backstop');
    assert.ok(!task.subTaskProposals);
  });
});

test('resolveAgenticDraft: decompose-into-ONE again after already being re-scoped -> needs-human-decision', () => {
  withRealRepo((wt) => {
    const task = { id: 't2d', rescopedFromDecompose: true };
    const out = resolveAgenticDraft(task, {
      result: { response: 'RESOLUTION: decompose\n[{"title":"still one","rawText":"the same one thing"}]\nstill atomic' },
      worktreeDir: wt,
    });
    assert.equal(out.blocked, false);
    assert.equal(out.needsClarification, true);
    assert.equal(task.adhocResolution, 'needs-human-decision');
    assert.match(task.implementResponse, /twice without implementing/);
  });
});

test('a pass the context stopped says so, is not continued at the same size, and is flagged for a split; one stopped by turns is still continued', () => {
  const run = (reason) => withRealRepo((wt) => {
    fs.writeFileSync(path.join(wt, 'a.txt'), 'half done\n');
    const task = { id: `ctx-${reason}` };
    const out = resolveAgenticDraft(task, {
      result: { response: '', forcedSummary: true, forcedSummaryReason: reason, turnsUsed: 13, toolCallLog: [{ tool: 'edit_file' }] },
      worktreeDir: wt,
    });
    return { out, task };
  });
  const ctx = run('context');
  assert.equal(ctx.out.blocked, true);
  assert.match(ctx.out.blockedReason, /context filled up \(not because it ran out of turns\)/);
  assert.doesNotMatch(ctx.out.blockedReason, /continuation/);
  assert.equal(ctx.task.isAgenticContinuation, undefined);
  assert.equal(ctx.task.agenticContinuationCount, undefined);
  assert.equal(ctx.task.turnBudgetExhaustedBefore, true, 'sticky: a leaf that blew its budget may choose to decompose');
  assert.equal(ctx.task.retryableDraftBlock, true);
  const turns = run('turns');
  assert.match(turns.out.blockedReason, /ran out of turns with partial work .* continuation 1\/2/);
  assert.equal(turns.task.isAgenticContinuation, true);
});

test('resolveAgenticDraft: forcedSummary + an edit_file call keeps the needs-human-decision path even with an empty worktree', () => {
  withRealRepo((wt) => {
    const task = { id: 't4e' };
    const out = resolveAgenticDraft(task, {
      result: {
        response: 'I edited but then ran out of budget', forcedSummary: true, turnsUsed: 35,
        toolCallLog: [{ tool: 'read_file' }, { tool: 'edit_file' }],
      },
      worktreeDir: wt,
    });
    assert.equal(out.blocked, false);
    assert.equal(out.needsClarification, true);
    assert.equal(task.adhocResolution, 'needs-human-decision');
    assert.equal(task.turnBudgetExhausted, false);
  });
});

// 2026-09-16, pipeline hardening: runPlanWithTools' forcedSummaryNonCompliant means the
// model ignored the forced-summary turn's own explicit, twice-repeated RESOLUTION:
// demand -- a mechanical gate/model-compliance failure, not the same thing as a genuine
// RESOLUTION: needs-human-decision the model actually chose. Must be threaded onto the
// task so a future triage pass (or a human) can tell the two apart.
test('resolveAgenticDraft: forcedSummaryNonCompliant on the result is stamped onto the task', () => {
  withRealRepo((wt) => {
    const task = { id: 't4g' };
    const out = resolveAgenticDraft(task, {
      result: {
        response: 'Let me verify the edited code in the file:', forcedSummary: true, forcedSummaryNonCompliant: true, turnsUsed: 14,
        toolCallLog: [{ tool: 'read_file' }, { tool: 'edit_file' }],
      },
      worktreeDir: wt,
    });
    assert.equal(out.needsClarification, true);
    assert.equal(task.adhocResolution, 'needs-human-decision');
    assert.equal(task.forcedSummaryNonCompliant, true);
  });
});

test('resolveAgenticDraft: forcedSummaryNonCompliant is NOT stamped when the forced-summary turn eventually complied', () => {
  withRealRepo((wt) => {
    const task = { id: 't4h' };
    resolveAgenticDraft(task, {
      result: {
        response: 'I edited but then ran out of budget', forcedSummary: true, turnsUsed: 35,
        toolCallLog: [{ tool: 'read_file' }, { tool: 'edit_file' }],
      },
      worktreeDir: wt,
    });
    assert.equal(task.forcedSummaryNonCompliant, undefined);
  });
});

test('resolveAgenticDraft: turnBudgetExhausted is cleared on a normal implemented outcome', () => {
  withRealRepo((wt) => {
    fs.writeFileSync(path.join(wt, 'a.txt'), 'changed\n');
    const task = { id: 't4f', turnBudgetExhausted: true };
    resolveAgenticDraft(task, { result: { response: 'RESOLUTION: implemented\ndone' }, worktreeDir: wt });
    assert.equal(task.turnBudgetExhausted, false);
    assert.equal(task.adhocResolution, 'implemented');
  });
});

test('resolveAgenticDraft: forcedSummary that DID reach a RESOLUTION is parsed normally', () => {
  withRealRepo((wt) => {
    const task = { id: 't4c' };
    const out = resolveAgenticDraft(task, {
      result: { response: 'out of turns, best guess:\n\nRESOLUTION: decompose\n[{"title":"p1","rawText":"a"},{"title":"p2","rawText":"b"}]\ntoo big', forcedSummary: true },
      worktreeDir: wt,
    });
    assert.equal(out.blocked, false);
    assert.equal(task.subTaskProposals.length, 2);
  });
});

test('resolveAgenticDraft: degenerate result -> blocked', () => {
  withRealRepo((wt) => {
    const out = resolveAgenticDraft({ id: 't5' }, { result: { degenerate: 'repetition-loop' }, worktreeDir: wt });
    assert.equal(out.blocked, true);
    assert.match(out.blockedReason, /degenerate: repetition-loop/);
  });
});

// 2026-12-04, feature-forge fix: worktreeDir must carry the project label so the model
// can tell which repo it is working in. Without this, a feature-forge task gets an
// `agent-manager-adhoc-worktree-*` path and misreads it as the wrong repo.
test('agenticWorktreePaths uses projectLabel when provided, falls back to agent-manager', () => {
  const ff = agenticWorktreePaths('ff-123', 'feature-forge');
  assert.ok(ff.worktreeDir.includes('feature-forge-adhoc-worktree-ff-123'), `expected feature-forge in path, got: ${ff.worktreeDir}`);
  
  const am = agenticWorktreePaths('am-456');
  assert.ok(am.worktreeDir.includes('agent-manager-adhoc-worktree-am-456'), `expected agent-manager fallback, got: ${am.worktreeDir}`);
  
  const am2 = agenticWorktreePaths('am-789', null);
  assert.ok(am2.worktreeDir.includes('agent-manager-adhoc-worktree-am-789'), `expected agent-manager fallback for null, got: ${am2.worktreeDir}`);
});

// --- prepareAdhocWorktree: recovering from a corrupted worktree administrative entry ---

function makeRepoWithOrigin() {
  const bareDir = fs.mkdtempSync(path.join(os.tmpdir(), 'agentic-common-worktree-origin-'));
  const repoDir = fs.mkdtempSync(path.join(os.tmpdir(), 'agentic-common-worktree-repo-'));
  const g = (args, cwd) => execFileSync('git', args, { cwd, encoding: 'utf8' });
  g(['init', '--bare', '-b', 'main'], bareDir);
  g(['clone', bareDir, repoDir]);
  g(['config', 'user.email', 't@t'], repoDir);
  g(['config', 'user.name', 't'], repoDir);
  fs.writeFileSync(path.join(repoDir, 'a.txt'), 'v1\n');
  g(['add', '-A'], repoDir);
  g(['commit', '-qm', 'init'], repoDir);
  g(['push', 'origin', 'main'], repoDir);
  return { repoDir };
}

// 2026-09-07, Grimmethy (live-caught: "selecting it cleared the queued task but the
// decompose task itself didn't get queued"): the real per-instance log showed this
// task's own worktree preparation actually fail with "fatal: not a git repository:
// .../.git/worktrees/<name>" on a retry, right after a series of interrupted attempts
// (this task had been killed and reclaimed several times over this session's testing).
// `git worktree prune` -- added to prepareAdhocWorktree's pre-cleanup alongside this --
// is git's own documented remedy for a stale/corrupted administrative entry under
// .git/worktrees/<name>/ that `git worktree remove` (which operates on the WORKING
// directory, not the administrative entry) can't clean up on its own.
//
// Honesty check on this test: I could not reliably reproduce the exact "not a git
// repository" failure in a sandboxed repo by just deleting the working directory (this
// git version's `worktree remove --force` + `worktree add` already tolerate that
// specific case, with or without the `prune` addition) or by deleting the admin entry's
// own gitdir/HEAD files. So this test does NOT prove it reproduces the exact production
// corruption -- it verifies the real, valuable invariant the fix is meant to preserve
// (prepareAdhocWorktree must succeed again for the SAME task id after its working
// directory is removed out from under it, matching a real requeue-and-retry cycle) and
// documents `git worktree prune`'s inclusion as a standard, low-risk defensive addition
// for the corruption class git's own docs describe -- not as a proven fix for this one
// specific incident, which is why the incident is described in prose here rather than
// asserted as a reproduced failure.
test('prepareAdhocWorktree succeeds again for the same task id after its working directory is removed out from under it', () => {
  const { repoDir } = makeRepoWithOrigin();
  try {
    const { worktreeDir, branchName } = agenticWorktreePaths('sync-check-corrupt-test');

    const first = prepareAdhocWorktree(repoDir, 'main', worktreeDir, branchName);
    assert.equal(first.ok, true);

    // Matches what a killed process's own OS-level state, or a normal next attempt's own
    // pre-cleanup fs.rmSync, leaves behind: the working directory is gone, whatever git
    // may or may not still believe about it.
    fs.rmSync(worktreeDir, { recursive: true, force: true });

    const second = prepareAdhocWorktree(repoDir, 'main', worktreeDir, branchName);
    assert.equal(second.ok, true, `expected recovery, got: ${second.reason}`);
    assert.ok(fs.existsSync(worktreeDir), 'the recovered worktree directory should actually exist');
  } finally {
    fs.rmSync(repoDir, { recursive: true, force: true });
  }
});

test('prepareAdhocWorktree recovers from a leftover directory and branch at its deterministic paths, leaving exactly one worktree there', () => {
  const { repoDir } = makeRepoWithOrigin();
  try {
    const { worktreeDir, branchName } = agenticWorktreePaths('sync-check-leftover-dir-test');
    fs.mkdirSync(worktreeDir, { recursive: true });
    fs.writeFileSync(path.join(worktreeDir, 'stale.txt'), 'leftover\n');
    execFileSync('git', ['branch', branchName, 'main'], { cwd: repoDir, encoding: 'utf8' });

    const prep = prepareAdhocWorktree(repoDir, 'main', worktreeDir, branchName);
    assert.equal(prep.ok, true, `expected ok, got: ${prep.reason}`);
    assert.equal(fs.existsSync(path.join(worktreeDir, 'stale.txt')), false, 'the stale leftover file should be gone');

    const list = execFileSync('git', ['worktree', 'list', '--porcelain'], { cwd: repoDir, encoding: 'utf8' });
    const entries = list.split('\n').filter(l => l.startsWith('worktree ') && l.includes(path.basename(worktreeDir)));
    assert.equal(entries.length, 1, `expected exactly one worktree at ${worktreeDir}, got: ${entries.join(', ')}`);
  } finally {
    fs.rmSync(repoDir, { recursive: true, force: true });
  }
});

test('prepareAdhocWorktree returns ok:false with a reason naming the fetch when origin cannot be fetched', () => {
  const { repoDir } = makeRepoWithOrigin();
  try {
    execFileSync('git', ['remote', 'remove', 'origin'], { cwd: repoDir, encoding: 'utf8' });
    const { worktreeDir, branchName } = agenticWorktreePaths('sync-check-fetch-fail-test');
    const prep = prepareAdhocWorktree(repoDir, 'main', worktreeDir, branchName);
    assert.equal(prep.ok, false);
    assert.match(prep.reason, /fetch/);
  } finally {
    fs.rmSync(repoDir, { recursive: true, force: true });
  }
});

// --- runAgenticDraftInWorktree: stacked-branch worktree base (2026-09-08 incident) ---

// A sibling task's commit lives ONLY on the shared stacked branch, never merged to main --
// the exact shape of the live incident (a wiring task's worktree used to be built from
// origin/<mainBranch>, so it could never see it).
function makeStackedRepoWithSiblingCommit() {
  const bareDir = fs.mkdtempSync(path.join(os.tmpdir(), 'agentic-common-stacked-origin-'));
  const repoDir = fs.mkdtempSync(path.join(os.tmpdir(), 'agentic-common-stacked-repo-'));
  const g = (args, cwd) => execFileSync('git', args, { cwd, encoding: 'utf8' });
  g(['init', '--bare', '-b', 'main'], bareDir);
  g(['clone', bareDir, repoDir]);
  g(['config', 'user.email', 't@t'], repoDir);
  g(['config', 'user.name', 't'], repoDir);
  fs.writeFileSync(path.join(repoDir, 'a.txt'), 'v1\n');
  g(['add', '-A'], repoDir);
  g(['commit', '-qm', 'init'], repoDir);
  g(['push', 'origin', 'main'], repoDir);

  g(['checkout', '-b', 'agent/stacked-family'], repoDir);
  fs.writeFileSync(path.join(repoDir, 'sibling-new-file.js'), 'module.exports = {};\n');
  g(['add', '-A'], repoDir);
  g(['commit', '-qm', 'sibling commit'], repoDir);
  g(['push', 'origin', 'agent/stacked-family'], repoDir);
  g(['checkout', 'main'], repoDir);

  return { repoDir };
}

test('runAgenticDraftInWorktree bases a stacked task\'s worktree on task.stacked.branch, not main -- can see a sibling\'s already-committed file', async () => {
  const { repoDir } = makeStackedRepoWithSiblingCommit();
  try {
    const task = { id: 'wiring-stacked-test', stacked: { branch: 'agent/stacked-family', seq: 2, total: 2 } };
    let sawSiblingFile = null;
    const out = await runAgenticDraftInWorktree(task, {
      repoRoot: repoDir,
      modelLabel: 'test-model',
      runInWorktree: async (worktreeDir) => {
        sawSiblingFile = fs.existsSync(path.join(worktreeDir, 'sibling-new-file.js'));
        return { response: 'RESOLUTION: implemented\nnothing to do', degenerate: false };
      },
    });
    assert.equal(sawSiblingFile, true, 'the worktree should be based on the stacked branch and see the sibling file');
    assert.equal(out.succeeded !== false, true, `unexpected worktree-setup failure: ${out.reason}`);
  } finally {
    fs.rmSync(repoDir, { recursive: true, force: true });
  }
});

test('runAgenticDraftInWorktree still bases a NON-stacked task\'s worktree on main (unchanged behavior)', async () => {
  const { repoDir } = makeStackedRepoWithSiblingCommit();
  try {
    const task = { id: 'plain-task-test' };
    let sawSiblingFile = null;
    await runAgenticDraftInWorktree(task, {
      repoRoot: repoDir,
      modelLabel: 'test-model',
      runInWorktree: async (worktreeDir) => {
        sawSiblingFile = fs.existsSync(path.join(worktreeDir, 'sibling-new-file.js'));
        return { response: 'RESOLUTION: implemented\nnothing to do', degenerate: false };
      },
    });
    assert.equal(sawSiblingFile, false, 'a non-stacked task must not see a file that only exists on some other branch');
  } finally {
    fs.rmSync(repoDir, { recursive: true, force: true });
  }
});

// A real origin + clone, so prepareAdhocWorktree (fetch origin, `worktree add ... origin/main`) runs for real.
async function withOriginAndClone(fn) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'agentic-common-origin-'));
  const g = (args, cwd) => execFileSync('git', args, { cwd, encoding: 'utf8' });
  const origin = path.join(dir, 'origin.git');
  const clone = path.join(dir, 'clone');
  g(['init', '-q', '--bare', '-b', 'main', origin], dir);
  g(['clone', '-q', origin, clone], dir);
  g(['config', 'user.email', 't@t'], clone); g(['config', 'user.name', 't'], clone);
  g(['checkout', '-q', '-b', 'main'], clone);
  fs.writeFileSync(path.join(clone, 'a.txt'), 'original\n');
  g(['add', '-A'], clone); g(['commit', '-qm', 'init'], clone); g(['push', '-q', 'origin', 'main'], clone);
  try { return await fn(clone); } finally { fs.rmSync(dir, { recursive: true, force: true }); }
}

test('runAgenticDraftInWorktree: an unregistered repo root is labelled by its folder name, not agent-manager', async () => {
  const { runAgenticDraftInWorktree } = require('./agentic-draft-common.js');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'unregistered-label-'));
  const g = (args, cwd) => execFileSync('git', args, { cwd, stdio: 'ignore' });
  try {
    const origin = path.join(dir, 'origin.git');
    const clone = path.join(dir, 'unregistered-repo-fixture');
    g(['init', '-q', '--bare', '-b', 'main', origin], dir);
    g(['clone', '-q', origin, clone], dir);
    g(['config', 'user.email', 't@t'], clone); g(['config', 'user.name', 't'], clone);
    g(['checkout', '-q', '-b', 'main'], clone);
    fs.writeFileSync(path.join(clone, 'a.txt'), 'original\n');
    g(['add', '-A'], clone); g(['commit', '-qm', 'init'], clone); g(['push', '-q', 'origin', 'main'], clone);
    let wtName = null;
    await runAgenticDraftInWorktree({ id: 'unregistered-label-1', history: [] }, {
      repoRoot: clone, modelLabel: 'm',
      runInWorktree: async (wtDir) => { wtName = path.basename(wtDir); return { response: 'RESOLUTION: no-changes-needed\nAlready covered: none' }; },
    });
    assert.ok(wtName, 'runInWorktree was called');
    assert.ok(wtName.startsWith('unregistered-repo-fixture'), wtName);
    assert.ok(!wtName.startsWith('agent-manager-adhoc-worktree'), wtName);
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

test('runAgenticDraftInWorktree applies task.priorPartialDiff before the model runs and hands the outcome to runInWorktree; the result is cumulative', async () => {
  const { runAgenticDraftInWorktree } = require('./agentic-draft-common.js');
  await withOriginAndClone(async (clone) => {
    const diff = 'diff --git a/a.txt b/a.txt\n--- a/a.txt\n+++ b/a.txt\n@@ -1 +1 @@\n-original\n+edited by the earlier pass\n';
    const task = { id: 'cont-apply-1', priorPartialDiff: diff, history: [] };
    let seen = null;
    const out = await runAgenticDraftInWorktree(task, {
      repoRoot: clone,
      modelLabel: 'test-model',
      runInWorktree: async (wtDir, info) => {
        seen = { onDisk: fs.readFileSync(path.join(wtDir, 'a.txt'), 'utf8'), info };
        fs.writeFileSync(path.join(wtDir, 'b.txt'), 'this pass\n');
        return { response: 'RESOLUTION: implemented\nok' };
      },
    });
    assert.equal(seen.onDisk, 'edited by the earlier pass\n', 'the prior edit is on disk BEFORE the model starts');
    assert.equal(seen.info.partialDiff.applied, true);
    assert.equal(out.blocked, false);
    assert.match(task.rawDiff, /edited by the earlier pass/);
    assert.match(task.rawDiff, /b\.txt/);
    assert.equal(task.priorPartialDiff, undefined, 'cleared once the cumulative diff is captured');
    assert.equal(require('./first-build.js').diffBaseOf(task), execFileSync('git', ['rev-parse', 'origin/main'], { cwd: clone, encoding: 'utf8' }).trim(), 'the diff is on the record with the commit it was made on');
    assert.ok(task.history.some((h) => /prior partial diff .* applied to the worktree/.test(h.detail || '')));
  });
});

test('runAgenticDraftInWorktree: a prior diff that cannot be applied and cannot be reconciled blocks the task with the file and hunk named (the pass does not run)', async () => {
  const { runAgenticDraftInWorktree } = require('./agentic-draft-common.js');
  const lc = require('./local-client.js');
  let modelCalls = 0;
  lc.setCallStubForTest(async () => { modelCalls++; return 'nothing useful'; });
  await withOriginAndClone(async (clone) => {
    const task = { id: 'cont-apply-2', priorPartialDiff: 'diff --git a/a.txt b/a.txt\n--- a/a.txt\n+++ b/a.txt\n@@ -1 +1 @@\n-not what is there\n+x\n', history: [] };
    let info = null;
    const result = await runAgenticDraftInWorktree(task, {
      repoRoot: clone,
      modelLabel: 'test-model',
      runInWorktree: async (wtDir, i) => { info = i; return { response: 'RESOLUTION: needs-human-decision\nBLOCKER-TYPE: design-question\nwhat now?' }; },
    });
    lc.clearCallStubForTest();
    assert.equal(info, null, 'the pass must not run when the prior diff cannot be reconciled');
    assert.equal(result.succeeded, false);
    assert.match(result.reason, /a\.txt/);
    assert.match(result.reason, /@@ -/);
    assert.equal(modelCalls, 1, 'reconcile asks the model exactly once');
  });
});

test('runAgenticDraftInWorktree with no prior diff behaves as before (partialDiff null)', async () => {
  const { runAgenticDraftInWorktree } = require('./agentic-draft-common.js');
  await withOriginAndClone(async (clone) => {
    let info = 'unset';
    await runAgenticDraftInWorktree({ id: 'cont-apply-3', history: [] }, {
      repoRoot: clone, modelLabel: 'm',
      runInWorktree: async (wtDir, i) => { info = i; return { response: 'RESOLUTION: no-changes-needed\nAlready covered: none' }; },
    });
    assert.equal(info.partialDiff, null);
  });
});

test('runAgenticDraftInWorktree records a venv-copy history event and passes venv to runInWorktree (AGENT_MANAGER_DRAFT_VENV=false)', async () => {
  const { runAgenticDraftInWorktree } = require('./agentic-draft-common.js');
  const prev = process.env.AGENT_MANAGER_DRAFT_VENV;
  process.env.AGENT_MANAGER_DRAFT_VENV = 'false';
  try {
    await withOriginAndClone(async (clone) => {
      const task = { id: 'venv-hist-1', history: [] };
      let info = null;
      await runAgenticDraftInWorktree(task, {
        repoRoot: clone, modelLabel: 'm',
        runInWorktree: async (wtDir, i) => { info = i; return { response: 'RESOLUTION: no-changes-needed\nAlready covered: none' }; },
      });
      assert.ok(info && info.venv, 'info.venv is passed to runInWorktree');
      assert.equal(info.venv.copied, false);
      assert.ok(info.venv.reason, 'a reason is carried');
      const ev = task.history.find((h) => h.stage === 'venv-copy');
      assert.ok(ev, 'a venv-copy history event is written');
      assert.match(ev.detail, /copied=false/);
      assert.ok(ev.detail.includes(`reason=${info.venv.reason}`), ev.detail);
    });
  } finally {
    if (prev === undefined) delete process.env.AGENT_MANAGER_DRAFT_VENV; else process.env.AGENT_MANAGER_DRAFT_VENV = prev;
  }
});

test('runAgenticDraftInWorktree: a venv-copy history write that throws does not fail the draft', async () => {
  const { runAgenticDraftInWorktree } = require('./agentic-draft-common.js');
  await withOriginAndClone(async (clone) => {
    let reads = 0;
    let history = [];
    const task = { id: 'venv-hist-2' };
    Object.defineProperty(task, 'history', {
      get() { reads++; if (reads === 1) throw new Error('boom'); return history; },
      set(v) { history = v; },
      enumerable: true, configurable: true,
    });
    let ran = false;
    const out = await runAgenticDraftInWorktree(task, {
      repoRoot: clone, modelLabel: 'm',
      runInWorktree: async () => { ran = true; return { response: 'RESOLUTION: no-changes-needed\nAlready covered: none' }; },
    });
    assert.equal(ran, true, 'the run callback still runs');
    assert.notEqual(out.succeeded, false, `draft failed: ${out.reason}`);
  });
});

// --- venv-copy history outcomes: copied, skipped (no .venv) and copy-failed, each run through runAgenticDraftInWorktree against a throwaway clone ---
function excludeVenvInRepo(clone) {
  // .git/info/exclude is shared by every worktree of the repo, so .venv is gitignored in the draft worktree too.
  fs.mkdirSync(path.join(clone, '.git', 'info'), { recursive: true });
  fs.appendFileSync(path.join(clone, '.git', 'info', 'exclude'), '.venv/\n');
}

async function venvCopyEvents(clone, taskId) {
  const { runAgenticDraftInWorktree } = require('./agentic-draft-common.js');
  const task = { id: taskId, history: [] };
  await runAgenticDraftInWorktree(task, {
    repoRoot: clone, modelLabel: 'm',
    runInWorktree: async () => ({ response: 'RESOLUTION: no-changes-needed\nAlready covered: none' }),
  });
  return task.history.filter((h) => h.stage === 'venv-copy');
}

async function withVenvEnvCleared(fn) {
  const prev = process.env.AGENT_MANAGER_DRAFT_VENV;
  delete process.env.AGENT_MANAGER_DRAFT_VENV;
  try { return await fn(); } finally {
    if (prev === undefined) delete process.env.AGENT_MANAGER_DRAFT_VENV; else process.env.AGENT_MANAGER_DRAFT_VENV = prev;
  }
}

test('venv-copy history: a gitignored .venv is copied and records exactly one copied=true event', async () => {
  await withVenvEnvCleared(() => withOriginAndClone(async (clone) => {
    excludeVenvInRepo(clone);
    fs.mkdirSync(path.join(clone, '.venv', 'bin'), { recursive: true });
    fs.writeFileSync(path.join(clone, '.venv', 'bin', 'python'), '#!/bin/sh\n');
    const events = await venvCopyEvents(clone, 'venv-outcome-copied');
    assert.equal(events.length, 1, JSON.stringify(events));
    assert.match(events[0].detail, /^copied=true already=false ms=\d+ sizeMb=(\d+|\?) reason=none$/);
  }));
});

test('venv-copy history: a repo with no .venv records the skipped outcome with its exact reason', async () => {
  await withVenvEnvCleared(() => withOriginAndClone(async (clone) => {
    const events = await venvCopyEvents(clone, 'venv-outcome-skipped');
    assert.equal(events.length, 1, JSON.stringify(events));
    assert.equal(events[0].detail, 'copied=false already=false ms=? sizeMb=? reason=the repo has no .venv with a python');
  }));
});

const runningAsRoot = typeof process.getuid === 'function' && process.getuid() === 0;
test('venv-copy history: a .venv the copy cannot read records a copy-failed outcome with the error', { skip: runningAsRoot && 'running as root: root reads a chmod 000 file, so cp cannot be made to fail' }, async () => {
  await withVenvEnvCleared(() => withOriginAndClone(async (clone) => {
    excludeVenvInRepo(clone);
    fs.mkdirSync(path.join(clone, '.venv', 'bin'), { recursive: true });
    fs.writeFileSync(path.join(clone, '.venv', 'bin', 'python'), '#!/bin/sh\n');
    const locked = path.join(clone, '.venv', 'locked');
    fs.writeFileSync(locked, 'x');
    fs.chmodSync(locked, 0o000);
    try {
      const events = await venvCopyEvents(clone, 'venv-outcome-failed');
      assert.equal(events.length, 1, JSON.stringify(events));
      assert.match(events[0].detail, /^copied=false already=false ms=\? sizeMb=\? reason=copy failed: .+/);
    } finally { fs.chmodSync(locked, 0o600); }
  }));
});

test('parseSubTaskProposals keeps a valid prerequisiteHubs array and drops an invalid one', () => {
  const out = parseSubTaskProposals('[{"title":"a","rawText":"x","prerequisiteHubs":["HUB0006","oops"]},{"title":"b","rawText":"y","prerequisiteHubs":"HUB0006"}]');
  assert.deepEqual(out[0].prerequisiteHubs, ['HUB0006']);
  assert.equal(out[1].prerequisiteHubs, undefined);
});

test('parseSubTaskProposals keeps a valid files array and drops an unusable one; the review rendering shows it', () => {
  const out = parseSubTaskProposals('[{"title":"a","rawText":"x","files":["README.md"," src/a.js "]},{"title":"b","rawText":"y","files":["two words"]}]');
  assert.deepEqual(out[0].files, ['README.md', 'src/a.js']);
  assert.equal(out[1].files, undefined);
  assert.match(formatSubTaskProposalsForReview(out), /1\. a\n   x\n   Files: README\.md, src\/a\.js\n2\. b\n   y$/);
});

// 2026-11-02 stalled-task loop: the forced final turn produced NO text after edits landed (40 parked 'design-decision' tasks whose only question was the placeholder) ------
test('resolveAgenticDraft: forcedSummary with EMPTY text + edits but no captured diff -> budget exhaustion block (decompose-eligible), not a human hold', () => {
  withRealRepo((wt) => {
    const task = { id: 'oot-1' };
    const out = resolveAgenticDraft(task, {
      result: { response: '', forcedSummary: true, turnsUsed: 35, toolCallLog: [{ tool: 'read_file' }, { tool: 'edit_file' }, { tool: 'edit_file' }] },
      worktreeDir: wt,
    });
    assert.equal(out.blocked, true);
    assert.equal(out.needsClarification, undefined);
    assert.equal(task.turnBudgetExhausted, true);
    assert.equal(task.turnBudgetExhaustedBefore, true);
    assert.equal(task.retryableDraftBlock, true);
    assert.notEqual(task.adhocResolution, 'needs-human-decision');
    assert.match(out.blockedReason, /ran out of turns/);
  });
});

test('resolveAgenticDraft: forcedSummary with EMPTY text + a partial diff -> continuation, then exhaustion once the cap is hit', () => {
  withRealRepo((wt) => {
    fs.writeFileSync(path.join(wt, 'a.txt'), 'partial work landed\n');
    const res = { response: '', forcedSummary: true, turnsUsed: 35, toolCallLog: [{ tool: 'edit_file' }] };
    const first = { id: 'oot-2' };
    const out = resolveAgenticDraft(first, { result: res, worktreeDir: wt });
    assert.match(out.blockedReason, /continuation 1\/2/);
    assert.equal(first.isAgenticContinuation, true);
    assert.match(first.priorPartialDiff, /a\.txt/);
    const capped = { id: 'oot-3', agenticContinuationCount: 2 };
    const out2 = resolveAgenticDraft(capped, { result: res, worktreeDir: wt });
    assert.equal(out2.blocked, true);
    assert.equal(capped.turnBudgetExhaustedBefore, true);
    assert.equal(out2.needsClarification, undefined);
  });
});

test('resolveAgenticDraft: forcedSummary with REAL text but no RESOLUTION line still goes to a human (only the empty-text case changed)', () => {
  withRealRepo((wt) => {
    const task = { id: 'oot-4' };
    const out = resolveAgenticDraft(task, {
      result: { response: 'I found two incompatible readings of the spec and cannot pick one.', forcedSummary: true, turnsUsed: 35, toolCallLog: [{ tool: 'edit_file' }] },
      worktreeDir: wt,
    });
    assert.equal(out.needsClarification, true);
    assert.equal(task.adhocResolution, 'needs-human-decision');
    assert.ok(!task.turnBudgetExhausted);
  });
});

test('resolveAgenticDraft: premature budget-exhausted tag (9 of 35) with partial diff still requeues, but does not spend a continuation', () => {
  withRealRepo((wt) => {
    fs.writeFileSync(path.join(wt, 'a.txt'), 'partial work landed\n');
    const task = { id: 'prem-1', agenticContinuationCount: 0 };
    const out = resolveAgenticDraft(task, {
      result: { response: 'RESOLUTION: needs-human-decision\nBLOCKER-TYPE: budget-exhausted\nout of budget', forcedSummary: false, turnsUsed: 9, toolCallLog: [{ tool: 'edit_file' }] },
      worktreeDir: wt,
      maxTurns: 35,
    });
    assert.equal(out.blocked, true);
    assert.equal(task.agenticContinuationCount, 1);
    assert.match(task.priorPartialDiff, /a\.txt/);
    assert.deepEqual(task.earlyStop, { turnsUsed: 9, maxTurns: 35, reason: 'stop' });
    assert.match(out.blockedReason, /stopped early: stop, 9 of 35 turns/);
    assert.doesNotMatch(out.blockedReason, /budget-exhausted/);
  });
});

test('resolveAgenticDraft: budget-exhausted tag at 30 of 35 turns is NOT premature and still spends a continuation', () => {
  withRealRepo((wt) => {
    fs.writeFileSync(path.join(wt, 'a.txt'), 'partial work landed\n');
    const task = { id: 'prem-2', agenticContinuationCount: 0 };
    const out = resolveAgenticDraft(task, {
      result: { response: 'RESOLUTION: needs-human-decision\nBLOCKER-TYPE: budget-exhausted\nout of budget', forcedSummary: false, turnsUsed: 30, toolCallLog: [{ tool: 'edit_file' }] },
      worktreeDir: wt,
      maxTurns: 35,
    });
    assert.equal(out.blocked, true);
    assert.equal(task.agenticContinuationCount, 1);
    assert.equal(task.prematureBudgetTag, undefined);
    assert.doesNotMatch(out.blockedReason, /premature budget tag/);
  });
});

test('resolveAgenticDraft: premature budget-exhausted tag with unset agenticContinuationCount renders 0/2, not undefined/2', () => {
  withRealRepo((wt) => {
    fs.writeFileSync(path.join(wt, 'a.txt'), 'partial work landed\n');
    // NOTE: agenticContinuationCount is intentionally OMITTED -- the bug only surfaces when
    // the field is absent from the input task, so setting it to 0 above (in other tests)
    // would mask the defect.
    const task = { id: 'prem-undef' };
    const out = resolveAgenticDraft(task, {
      result: { response: 'RESOLUTION: needs-human-decision\nBLOCKER-TYPE: budget-exhausted\nout of budget', forcedSummary: false, turnsUsed: 9, toolCallLog: [{ tool: 'edit_file' }] },
      worktreeDir: wt,
      maxTurns: 35,
    });
    assert.equal(out.blocked, true);
    assert.equal(task.agenticContinuationCount, 1, 'an early stop advances the counter');
    assert.doesNotMatch(out.blockedReason, /undefined/);
    assert.match(out.blockedReason, /continuation 1\/2/);
    assert.match(out.blockedReason, /stopped early: stop, 9 of 35 turns/);
  });
});

// --- premature-stop (2026-12-07 carry) ---------------------------------------------------
// Replay of the 2026-12-03 worklog of adhoc-ff-1-1b-1b-worker-core-1796309242683 (worker-cloud2, claude-haiku-5-5): three working tool calls,
// a voluntary stop, then the forced no-tools summary turn (turn 5) claimed the pass had no tools and tagged BLOCKER-TYPE: infra-error.
const PREMATURE_REPLAY_RESPONSE = 'I could not make the edits in this session. I have no file read, edit, or shell tools here, so nothing in the working tree has changed.\n\n'
  + 'The prior pass\'s claim that the worker core is done does not match what is on disk.\n\n'
  + 'RESOLUTION: needs-human-decision\nBLOCKER-TYPE: infra-error\nNo edit or shell tool was available in this session, so the change could not be written or tested.';
const prematureReplayResult = (over = {}) => ({
  response: PREMATURE_REPLAY_RESPONSE, forcedSummary: true, forcedSummaryReason: 'voluntary-stop', turnsUsed: 5,
  toolCallLog: [{ tool: 'run_bash' }, { tool: 'read_file' }, { tool: 'run_bash' }], ...over,
});

test('premature-stop: replayed worklog (5 of 35 turns, no edits, forced summary says no tools, infra-error tag) -> premature-stop block with the note, not infra-error', () => {
  withRealRepo((wt) => {
    const task = { id: 'premature-stop-replay-1' };
    const out = resolveAgenticDraft(task, { result: prematureReplayResult(), worktreeDir: wt, maxTurns: 35 });
    assert.equal(out.blocked, true);
    assert.equal(out.needsClarification, undefined);
    assert.match(out.blockedReason, /premature-stop/);
    assert.doesNotMatch(out.blockedReason, /infra-error --/);
    assert.equal(task.retryableDraftBlock, true);
    assert.deepEqual(task.prematureStop, { turnsUsed: 5, maxTurns: 35 });
    assert.match(task.prematureStopNote, /stopped after 5 of 35 turns without editing/);
    assert.match(task.prematureStopNote, /you have file tools \(read_file, run_bash, edit_file, write_file\) for the whole pass/);
    assert.match(task.prematureStopNote, /before summarising/);
    assert.equal(task.infraErrorNote, undefined, 'not routed through the infra-error path');
    assert.equal(task.infraErrorRetry, undefined);
    assert.notEqual(task.turnBudgetExhausted, true, 'it did not exhaust its budget');
    assert.ok(task.history.some((h) => h.stage === 'premature-stop'));
  });
});

test('premature-stop: the same claim with no RESOLUTION line at all -> premature-stop block', () => {
  withRealRepo((wt) => {
    const task = { id: 'premature-stop-nores-1' };
    const out = resolveAgenticDraft(task, {
      result: prematureReplayResult({ response: 'I did not make the edit. This environment has no edit or shell tools, and the call site is not yet determined.' }),
      worktreeDir: wt, maxTurns: 35,
    });
    assert.equal(out.blocked, true);
    assert.match(out.blockedReason, /premature-stop/);
    assert.equal(task.retryableDraftBlock, true);
    assert.notEqual(task.turnBudgetExhausted, true);
  });
});

test('premature-stop: a real infra-error tag (forced summary, early, no edits, no no-tools claim) is unchanged', () => {
  withRealRepo((wt) => {
    const task = { id: 'premature-stop-real-infra-1' };
    const out = resolveAgenticDraft(task, {
      result: prematureReplayResult({ response: 'RESOLUTION: needs-human-decision\nBLOCKER-TYPE: infra-error\nThe worktree git index is locked -- every edit_file call fails with "unable to create .git/index.lock". Not a design question.', toolCallLog: [{ tool: 'run_bash', args: { command: 'git status' }, result: { error: 'unable to create .git/index.lock' } }] }),
      worktreeDir: wt, maxTurns: 35,
    });
    assert.match(out.blockedReason, /BLOCKER-TYPE: infra-error -- a tool\/environment failure/);
    assert.equal(task.infraErrorRetry, true);
    assert.equal(task.prematureStop, undefined);
    assert.equal(task.prematureStopNote, undefined);
  });
});

test('premature-stop: not applied when the pass used most of its turns, made an edit, or had no forced summary', () => {
  withRealRepo((wt) => {
    const late = { id: 'premature-stop-late-1' };
    const outLate = resolveAgenticDraft(late, { result: prematureReplayResult({ turnsUsed: 30 }), worktreeDir: wt, maxTurns: 35 });
    assert.doesNotMatch(outLate.blockedReason, /premature-stop/);
    assert.equal(late.prematureStopNote, undefined);
    const edited = { id: 'premature-stop-edited-1' };
    const outEdited = resolveAgenticDraft(edited, { result: prematureReplayResult({ toolCallLog: [{ tool: 'read_file' }, { tool: 'edit_file' }] }), worktreeDir: wt, maxTurns: 35 });
    // 2026-12-24: an edit that landed alongside the no-tools claim is a premature stop too (no diff captured here, so it retries with the note).
    assert.match(String(outEdited.blockedReason || ''), /premature-stop/);
    assert.match(edited.prematureStopNote, /Already written by that pass: an unnamed file/);
    const unforced = { id: 'premature-stop-unforced-1' };
    const outUnforced = resolveAgenticDraft(unforced, { result: prematureReplayResult({ forcedSummary: false }), worktreeDir: wt, maxTurns: 35 });
    assert.doesNotMatch(String(outUnforced.blockedReason || ''), /premature-stop/);
    assert.equal(unforced.prematureStopNote, undefined);
  });
});

test('premature-stop: a stale note from an earlier attempt is cleared when the next draft resolves', () => {
  withRealRepo((wt) => {
    const task = { id: 'premature-stop-stale-1', prematureStopNote: 'old note' };
    resolveAgenticDraft(task, { result: prematureReplayResult({ turnsUsed: 30 }), worktreeDir: wt, maxTurns: 35 });
    assert.equal(task.prematureStopNote, undefined);
  });
});

test('premature-stop: a no-tools claim after two successful write_file calls keeps the diff, continues, and names both files (no infraErrorDetail)', () => {
  withRealRepo((wt) => {
    fs.writeFileSync(path.join(wt, 'a.txt'), 'first file\n');
    fs.writeFileSync(path.join(wt, 'b.txt'), 'second file\n');
    const task = { id: 'edit-claim-cont-1', agenticContinuationCount: 0 };
    const out = resolveAgenticDraft(task, {
      result: prematureReplayResult({ toolCallLog: [
        { tool: 'write_file', args: { path: 'a.txt', content: 'x' }, result: 'ok' },
        { tool: 'write_file', args: { path: 'b.txt', content: 'y' }, result: 'ok' },
      ] }),
      worktreeDir: wt, maxTurns: 35,
    });
    assert.equal(out.blocked, true);
    assert.equal(out.needsClarification, undefined);
    assert.match(out.blockedReason, /continuation 1\/2/);
    assert.match(out.blockedReason, /a\.txt, b\.txt/);
    assert.doesNotMatch(out.blockedReason, /infra-error --/);
    assert.equal(task.infraErrorDetail, undefined);
    assert.equal(task.infraErrorNote, undefined);
    assert.equal(task.isAgenticContinuation, true);
    assert.equal(task.agenticContinuationCount, 1);
    assert.match(task.priorPartialDiff, /a\.txt/);
    assert.match(task.priorPartialDiff, /b\.txt/);
    assert.match(task.agenticContinuationNote, /a\.txt, b\.txt/);
    assert.match(task.agenticContinuationNote, /It was wrong: you have file tools/);
  });
});

test('premature-stop: a no-tools claim whose last tool call really failed is still infra-error with infraErrorDetail', () => {
  withRealRepo((wt) => {
    fs.writeFileSync(path.join(wt, 'a.txt'), 'first file\n');
    const task = { id: 'edit-claim-failed-1' };
    const out = resolveAgenticDraft(task, {
      result: prematureReplayResult({ toolCallLog: [
        { tool: 'write_file', args: { path: 'a.txt', content: 'x' }, result: 'ok' },
        { tool: 'edit_file', args: { path: 'b.txt' }, result: { error: 'unable to create .git/index.lock' } },
      ] }),
      worktreeDir: wt, maxTurns: 35,
    });
    assert.equal(out.blocked, true);
    assert.ok(task.infraErrorDetail, 'infraErrorDetail must be set');
    assert.equal(task.infraErrorDetail.tool, 'edit_file');
    assert.doesNotMatch(String(out.blockedReason || ''), /premature-stop/);
  });
});

test('premature-stop: edits with a no-tools claim and no captured diff retry with the premature-stop note naming the files', () => {
  withRealRepo((wt) => {
    const task = { id: 'edit-claim-nodiff-1' };
    const out = resolveAgenticDraft(task, {
      result: prematureReplayResult({ toolCallLog: [
        { tool: 'write_file', args: { path: 'a.txt' }, result: 'ok' },
        { tool: 'write_file', args: { path: 'b.txt' }, result: 'ok' },
      ] }),
      worktreeDir: wt, maxTurns: 35,
    });
    assert.equal(out.blocked, true);
    assert.match(out.blockedReason, /premature-stop/);
    assert.equal(task.retryableDraftBlock, true);
    assert.match(task.prematureStopNote, /a\.txt, b\.txt/);
    assert.equal(task.infraErrorDetail, undefined);
  });
});

test('NO_TOOLS_CLAIM_RE matches the three phrasings seen live on 2026-12-03 and not ordinary summaries', () => {
  const { NO_TOOLS_CLAIM_RE } = require('./agentic-draft-common.js');
  for (const s of ['I have no file read, edit, or shell tools here', 'This environment has no edit or shell tools', 'This session gives me no edit or write tool']) {
    assert.match(s, NO_TOOLS_CLAIM_RE, s);
  }
  for (const s of ['I read the file and found the bug in src/x.js.', 'The tools module has no tests yet; I need a decision on the API shape.']) {
    assert.doesNotMatch(s, NO_TOOLS_CLAIM_RE, s);
  }
});

test('infra-error with tool call: captures infraErrorDetail with trimmed fields and appends to blocked history', () => {
  withRealRepo((wt) => {
    const task = { id: 'infra-capture-1' };
    const longArgs = 'x'.repeat(500);
    const longError = 'y'.repeat(800);
    const longFinalText = 'z'.repeat(800);
    const out = resolveAgenticDraft(task, {
      result: {
        response: 'RESOLUTION: needs-human-decision\nBLOCKER-TYPE: infra-error\nTool failed: ' + longError,
        toolCallLog: [
          { tool: 'read_file', args: { path: 'small.js' }, result: 'ok' },
          { tool: 'edit_file', args: longArgs, result: { error: longError } },
        ],
      },
      worktreeDir: wt,
    });
    assert.equal(out.blocked, true);
    assert.equal(task.retryableDraftBlock, true);
    assert.ok(task.infraErrorDetail, 'infraErrorDetail must be set');
    const detail = task.infraErrorDetail;
    assert.equal(detail.tool, 'edit_file', 'must take the LAST tool call');
    assert.equal(detail.args.length, 300, 'args must be trimmed to 300 chars');
    assert.equal(detail.error.length, 600, 'error must be trimmed to 600 chars');
    assert.equal(detail.finalText.length, 600, 'finalText must be trimmed to 600 chars');
    // Check that the history event contains the detail
    const blockedEvents = (task.history || []).filter(e => e.stage === 'blocked');
    assert.ok(blockedEvents.length > 0, 'must have a blocked history event');
    const lastBlocked = blockedEvents[blockedEvents.length - 1];
    assert.ok(lastBlocked.detail.includes('infraErrorDetail:'), 'blocked detail must include infraErrorDetail');
    assert.ok(lastBlocked.detail.length <= 2000, 'blocked detail must be trimmed to 2000 chars');
  });
});

test('infra-error with no tool call: records null tool and note', () => {
  withRealRepo((wt) => {
    const task = { id: 'infra-capture-no-tool-1' };
    const out = resolveAgenticDraft(task, {
      result: {
        response: 'RESOLUTION: needs-human-decision\nBLOCKER-TYPE: infra-error\nNo tools available',
        toolCallLog: [],
      },
      worktreeDir: wt,
    });
    assert.equal(out.blocked, true);
    assert.ok(task.infraErrorDetail, 'infraErrorDetail must be set');
    assert.equal(task.infraErrorDetail.tool, null);
    assert.equal(task.infraErrorDetail.note, 'no tool call in transcript');
  });
});

test('design-question pass does NOT get infraErrorDetail', () => {
  withRealRepo((wt) => {
    const task = { id: 'design-no-capture-1' };
    const out = resolveAgenticDraft(task, {
      result: {
        response: 'RESOLUTION: needs-human-decision\nBLOCKER-TYPE: design-question\nNeed clarification on the API shape',
        toolCallLog: [{ tool: 'read_file', args: {}, result: '' }],
      },
      worktreeDir: wt,
    });
    // design-question goes to needs-clarification, not blocked
    assert.equal(task.infraErrorDetail, undefined, 'design-question must NOT set infraErrorDetail');
  });
});

test('budget-exhausted pass does NOT get infraErrorDetail', () => {
  withRealRepo((wt) => {
    const task = { id: 'budget-no-capture-1' };
    const out = resolveAgenticDraft(task, {
      result: {
        response: 'RESOLUTION: needs-human-decision\nBLOCKER-TYPE: budget-exhausted\nRan out of turns',
        toolCallLog: [{ tool: 'read_file', args: {}, result: '' }],
      },
      worktreeDir: wt,
    });
    assert.equal(out.blocked, true);
    assert.equal(task.infraErrorDetail, undefined, 'budget-exhausted must NOT set infraErrorDetail');
  });
});

test('infra-error missing target does NOT get infraErrorDetail (reclassified)', () => {
  withRealRepo((wt) => {
    const task = { id: 'infra-misdirected-no-capture-1' };
    const out = resolveAgenticDraft(task, {
      result: {
        response: 'RESOLUTION: needs-human-decision\nBLOCKER-TYPE: infra-error\nThe requested branch "feature-x" does not exist in this repository',
        toolCallLog: [{ tool: 'read_file', args: {}, result: '' }],
      },
      worktreeDir: wt,
    });
    assert.equal(out.blocked, true);
    assert.equal(out.needsClarification, true, 'must be reclassified to needs-clarification');
    assert.equal(task.infraErrorDetail, undefined, 'misdirected must NOT set infraErrorDetail');
  });
});

test('infraErrorDetail trimming boundaries: exact 300/600 chars not trimmed, over-limit trimmed', () => {
  withRealRepo((wt) => {
    const exact300 = 'a'.repeat(300);
    const exact600 = 'b'.repeat(600);
    const over300 = 'c'.repeat(301);
    const over600 = 'd'.repeat(601);
    const task = { id: 'infra-trim-boundary-1' };
    const out = resolveAgenticDraft(task, {
      result: {
        response: 'RESOLUTION: needs-human-decision\nBLOCKER-TYPE: infra-error\n' + over600,
        toolCallLog: [
          { tool: 'test_tool', args: over300, result: { error: over600 } },
        ],
      },
      worktreeDir: wt,
    });
    const detail = task.infraErrorDetail;
    // over300 (301 chars) gets trimmed to 300
    assert.equal(detail.args.length, 300, 'over 300 must be trimmed to 300');
    assert.equal(detail.args, 'c'.repeat(300), 'trimmed args must be 300 c\'s');
    // over600 (601 chars) gets trimmed to 600 (error comes from result.error)
    assert.equal(detail.error.length, 600, 'over 600 must be trimmed to 600');
    assert.equal(detail.error, 'd'.repeat(600), 'trimmed error must be 600 d\'s');
    // finalText (over 600) gets trimmed to 600
    assert.equal(detail.finalText.length, 600, 'over 600 must be trimmed to 600');
  });
});

test('infra-error continuation (partial work) also captures infraErrorDetail', () => {
  withRealRepo((wt) => {
    // Create a file to generate a diff
    fs.writeFileSync(path.join(wt, 'existing.js'), 'const x = 1;\n');
    const task = { id: 'infra-continuation-capture-1' };
    const out = resolveAgenticDraft(task, {
      result: {
        response: 'RESOLUTION: needs-human-decision\nBLOCKER-TYPE: infra-error\nGot partial work done then failed',
        toolCallLog: [
          { tool: 'write_file', args: { path: 'existing.js' }, result: 'ok' },
          { tool: 'run_bash', args: { cmd: 'ls' }, result: { error: 'command not found' } },
        ],
      },
      worktreeDir: wt,
    });
    assert.equal(out.blocked, true);
    assert.ok(task.infraErrorDetail, 'continuation must also capture infraErrorDetail');
    assert.equal(task.infraErrorDetail.tool, 'run_bash', 'must take the LAST tool call');
    assert.equal(task.isAgenticContinuation, true, 'must be treated as continuation');
    assert.ok(task.priorPartialDiff, 'must have priorPartialDiff');
  });
});


test('resolveAgenticDraft: a non-compliant final turn with text and a partial diff continues; without a diff it still goes to a human', () => {
  withRealRepo((wt) => {
    const res = { response: 'Let me check one more file', forcedSummary: true, forcedSummaryNonCompliant: true, turnsUsed: 35, toolCallLog: [{ tool: 'edit_file' }] };
    const none = { id: 'oot-5' };
    assert.equal(resolveAgenticDraft(none, { result: res, worktreeDir: wt }).needsClarification, true);
    fs.writeFileSync(path.join(wt, 'a.txt'), 'partial work landed\n');
    const task = { id: 'oot-6' };
    const out = resolveAgenticDraft(task, { result: res, worktreeDir: wt });
    assert.equal(out.needsClarification, undefined);
    assert.match(out.blockedReason, /continuation 1\/2/);
    assert.match(task.priorPartialDiff, /a\.txt/);
    const capped = { id: 'oot-7', agenticContinuationCount: 2 };
    assert.equal(resolveAgenticDraft(capped, { result: res, worktreeDir: wt }).needsClarification, undefined);
    assert.equal(capped.turnBudgetExhaustedBefore, true);
  });
});

test('resolveDraftBase: a task on its own branch starts from that branch although local master is ahead of it; a master task still uses the synced local master', () => {
  const { resolveDraftBase } = require('./agentic-draft-common.js');
  const { execFileSync } = require('node:child_process');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'draft-base-'));
  const git = (...a) => execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@example.invalid', ...a], { cwd: dir, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }).trim();
  try {
    git('init', '-q', '-b', 'master');
    git('commit', '-q', '--allow-empty', '-m', 'one');
    git('update-ref', 'refs/remotes/origin/master', 'HEAD');
    git('update-ref', 'refs/remotes/origin/agent/x', 'HEAD');
    assert.strictEqual(resolveDraftBase('master', dir), 'origin/master');
    git('commit', '-q', '--allow-empty', '-m', 'two');
    assert.strictEqual(resolveDraftBase('master', dir), 'master');
    assert.strictEqual(resolveDraftBase('agent/x', dir), 'origin/agent/x');
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

// Negative case: a refusal with no repo-access wording must not reach the missing-target route; it keeps the infra retry path.
test('infra-error tag with an ordinary refusal (no repo-access wording) keeps the infra retry path', () => {
  withRealRepo((wt) => {
    const task = { id: 'refusal-ordinary-1' };
    const out = resolveAgenticDraft(task, {
      result: { response: 'RESOLUTION: needs-human-decision\nBLOCKER-TYPE: infra-error\nThe write failed.', toolCallLog: [{ tool: 'edit_file', args: { path: 'src/a.js' }, result: { error: 'permission denied' } }] },
      worktreeDir: wt,
    });
    assert.notEqual(out.needsClarification, true);
    assert.equal(task.infraErrorRetry, true);
    assert.ok(!(task.history || []).some((h) => /misdirected-target-detected/.test(JSON.stringify(h))));
  });
});

// A failed call that also carries output: the error text is stored, and the output is not read as the error.
test('buildInfraErrorDetail: a failed call carrying output keeps the error text and drops the output', () => {
  const { buildInfraErrorDetail } = require('./agentic-draft-common.js');
  const d = buildInfraErrorDetail({ toolCallLog: [{ tool: 'run_bash', args: { command: 'x' }, result: { error: 'boom', stdout: 'partial output' } }], finalText: '', lane: null, sandbox: null });
  assert.equal(d.toolFailed, true);
  assert.equal(d.error, 'boom');
  assert.equal(d.result, undefined);
  assert.ok(!String(d.error).includes('partial output'));
});

test('resolveAgenticDraft(implemented): a diff over 1 MB is captured whole', () => {
  withRealRepo((wt) => {
    const big = `${'x'.repeat(99)}\n`.repeat(30000);
    fs.writeFileSync(path.join(wt, 'a.txt'), big);
    const task = { id: 'tbig', source: 'manual', domain: 'adhoc', promptContext: { rawText: 'Fill a.txt.' } };
    const out = resolveAgenticDraft(task, { result: { response: 'Filled a.txt.\n\nRESOLUTION: implemented\n\ndone' }, worktreeDir: wt });
    assert.equal(out.blocked, false, JSON.stringify(out).slice(0, 300));
    assert.ok(task.rawDiff.length > 3000000);
  });
});

// --- diff capture past runGit's 1 MB stdout cap (ENOBUFS regression) ------------------
// The captured diff is written to a file by git (--output=), not read from stdout, so a
// diff over 1 MB (1048576 bytes, the stock execFileSync maxBuffer) must still come back
// whole and byte-identical to git's own output.
const { normalizeDiffOutput } = require('./group-b-worktree-diff.js');
const ONE_MB = 1024 * 1024;

function bigFileContent(lineCount, multiByte) {
  const lines = [];
  for (let i = 0; i < lineCount; i++) {
    lines.push(multiByte ? `row ${i} caf\u00e9 \u20ac ${'y'.repeat(90)}` : `row ${i} ${'x'.repeat(100)}`);
  }
  lines.push('END-MARKER');
  return lines.join('\n') + (multiByte ? '' : '\n');
}

function captureImplementedFile(wt, file, content) {
  fs.mkdirSync(path.join(wt, 'src'), { recursive: true });
  fs.writeFileSync(path.join(wt, 'src', file), content);
  const task = { id: 'tcap-' + file, source: 'manual', domain: 'adhoc', promptContext: { rawText: 'Add src/' + file + '.' } };
  const out = resolveAgenticDraft(task, {
    result: { response: 'Added src/' + file + '.\n\nRESOLUTION: implemented' }, worktreeDir: wt,
  });
  const expected = normalizeDiffOutput(execFileSync('git', ['diff', '--cached', '--full-index', '--binary'], {
    cwd: wt, encoding: 'utf8', maxBuffer: 64 * ONE_MB,
  }));
  return { task, out, expected };
}

test('diff capture: a diff under 1 MB comes back whole and equal to git diff output', () => {
  withRealRepo((wt) => {
    const { task, expected } = captureImplementedFile(wt, 'under.js', bigFileContent(8000, false));
    const bytes = Buffer.byteLength(task.rawDiff, 'utf8');
    assert.ok(bytes < ONE_MB, `expected a diff under 1 MB, got ${bytes} bytes`);
    assert.equal(task.rawDiff, expected);
    assert.ok(task.rawDiff.includes('END-MARKER'));
  });
});

test('diff capture: a diff over 1 MB is captured whole and equal to git diff output', () => {
  withRealRepo((wt) => {
    const { task, expected } = captureImplementedFile(wt, 'over.js', bigFileContent(12000, false));
    const bytes = Buffer.byteLength(task.rawDiff, 'utf8');
    assert.ok(bytes > ONE_MB, `expected a diff over 1 MB, got ${bytes} bytes`);
    assert.equal(task.rawDiff, expected);
    assert.ok(task.rawDiff.includes('END-MARKER'));
  });
});

test('diff capture: a diff over 1 MB does not fail as a could-not-capture ENOBUFS error', () => {
  withRealRepo((wt) => {
    const { out } = captureImplementedFile(wt, 'over2.js', bigFileContent(12000, false));
    assert.ok(!(out.reason && /could not capture git diff/.test(out.reason)), String(out.reason));
    assert.ok(!/ENOBUFS|maxBuffer/.test(String(out.reason || '')));
  });
});

test('diff capture: an over-1 MB diff with multi-byte text and no trailing newline stays byte-identical', () => {
  withRealRepo((wt) => {
    const { task, expected } = captureImplementedFile(wt, 'mb.js', bigFileContent(12000, true));
    const bytes = Buffer.byteLength(task.rawDiff, 'utf8');
    assert.ok(bytes > ONE_MB, `expected a diff over 1 MB, got ${bytes} bytes`);
    assert.equal(task.rawDiff, expected);
    assert.ok(task.rawDiff.includes('caf\u00e9 \u20ac'));
    assert.ok(task.rawDiff.includes('\\ No newline at end of file'));
  });
});

// infra-error sandbox spawn failure: requeue below the continuation limit, hand-off to a person at it (fixtures only).
{
  const { resolveNeedsHuman } = require('./agentic-draft-common.js');
  const sandboxResult = { toolCallLog: [{ tool: 'run_bash', args: { command: 'node --test x.js' }, result: { exitCode: null, stderr: 'spawnSync /bin/bash ETIMEDOUT' } }], forcedSummary: false, turnsUsed: 3 };
  const summary = 'BLOCKER-TYPE: infra-error\nthe sandbox could not start the shell';
  const ctxFor = (count, result = sandboxResult) => ({
    task: { id: 'fixture-sandbox', title: 'fixture', history: [], agenticContinuationCount: count },
    result,
    summary,
    meta: {},
    bestEffortDiff: () => '',
  });

  test('infra-error sandbox spawn failure with no partial work is requeued below the limit', () => {
    const ctx = ctxFor(0);
    const out = resolveNeedsHuman(ctx);
    assert.equal(out.blocked, true);
    assert.match(out.blockedReason, /sandbox spawn failure/);
    assert.doesNotMatch(out.blockedReason, /no tool call failed/);
    assert.equal(out.needsClarification, undefined);
    assert.equal(ctx.task.agenticContinuationCount, 1);
    assert.equal(ctx.task.retryableDraftBlock, true);
  });

  test('infra-error sandbox spawn failure at the continuation limit hands off to a person with stderr attached', () => {
    const out = resolveNeedsHuman(ctxFor(2));
    assert.equal(out.needsClarification, true);
    assert.equal(out.blockedStage, 'needs-clarification');
    assert.match(out.blockedReason, /spawnSync \/bin\/bash ETIMEDOUT/);
  });

  test('infra-error whose last logged call succeeded keeps the no-tool-call-failed hand-off', () => {
    const okResult = { toolCallLog: [{ tool: 'read_file', args: { path: 'a.js' }, result: { content: 'x' } }], forcedSummary: false, turnsUsed: 2 };
    const out = resolveNeedsHuman(ctxFor(0, okResult));
    assert.equal(out.needsClarification, true);
    assert.match(out.blockedReason, /no tool call failed/);
  });
}
