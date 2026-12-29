'use strict';

// The claim-contradicts-output check against the finished diff (agent-manager, 2026-12-22).
// A reviewer can reject a draft because a claim about a test does not match output that was made while the lane was still working. When executed
// verification ran the covering test files on the finished diff and they PASSED, a REJECT in the claim-contradicts-output category that names one of
// those tests does not count, but only when the whole reason is that one claim: a covering test named at its start, then a fails-phrase, and nothing else.
// A vote with any other finding, or a reason that cannot be read as that single claim, is kept whole.

const fs = require('node:fs');
const path = require('node:path');
const { categoryOfResponse } = require('./review-reject-category.js');

const CLAIM_CATEGORY = 'claim-contradicts-output';

// The reason one vote gave: the JSON reasoning, or the text after the older 'REJECT: ' form.
function reasonOf(response) {
  const text = typeof response === 'string' ? response : '';
  let reason = '';
  try {
    const parsed = JSON.parse(text);
    if (parsed && typeof parsed.reasoning === 'string') reason = parsed.reasoning;
  } catch (_) {
    const m = text.match(/REJECT:\s*(.+)/);
    if (m) reason = m[1];
  }
  return reason.replace(/\s+/g, ' ').trim();
}

// Test titles of one test file, in file order: the first string of test('...') or it('...'), and the name in `def test_...`.
function titlesOf(testText) {
  const text = typeof testText === 'string' ? testText : '';
  const found = [];
  for (const m of text.matchAll(/\b(?:test|it)\(\s*(['"`])(.*?)\1/g)) found.push({ at: m.index, title: m[2] });
  for (const m of text.matchAll(/^\s*def\s+(test_\w+)/gm)) found.push({ at: m.index, title: m[1] });
  return found.sort((a, b) => a.at - b.at).map((f) => f.title).filter(Boolean);
}

// The rest of the reason after a subject, when the reason starts with that subject as a whole word; null otherwise.
function restAfter(reason, subject) {
  if (!subject || !reason.startsWith(subject)) return null;
  const rest = reason.slice(subject.length);
  return rest === '' || /^\s/.test(rest) ? rest.trim() : null;
}

// The only wording that makes a reason one claim that a test fails. Anything after it is another finding, so the vote is kept.
const FAILS_CLAIM = /^(?:fails?|failed|is failing|does not pass|doesn't pass)$/i;

// The covering test a reason claims fails, or null. The whole reason must be that one claim: it starts with a covering file path, a test title
// (bare, or quoted with or without 'test '), or 'test N' (only with one covering file; 'acceptance test N' and 'criterion N' never match), then a
// fails-phrase, and nothing more. Any other reason returns null, so its vote is kept.
function namedTest(reason, covering) {
  const r = reason.replace(/\.+$/, '').trim();
  const fails = (subject) => {
    const rest = restAfter(r, subject);
    return rest !== null && FAILS_CLAIM.test(rest);
  };
  for (const c of covering) if (fails(c.file)) return c.file;
  const quoted = r.match(/^(?:test\s+)?(['"`])(.+?)\1/);
  if (quoted && fails(quoted[0])) {
    for (const c of covering) for (const t of c.titles) if (t === quoted[2]) return t;
  }
  for (const c of covering) for (const t of c.titles) if (fails(t)) return t;
  if (covering.length === 1) {
    const m = r.match(/^test\s+(\d+)/i);
    if (m && fails(m[0])) {
      const n = Number(m[1]);
      if (n >= 1 && n <= covering[0].titles.length) return covering[0].titles[n - 1];
    }
  }
  return null;
}

// The test names a reason quotes as `not ok <N> - <name>` lines, up to a ';', the next 'not ok', or the end of the reason.
function quotedNames(reason) {
  const names = [];
  for (const m of String(reason).matchAll(/\bnot ok\s+\d+\s+-\s+(.+?)\s*(?:;|\bnot ok\b|$)/g)) {
    const name = m[1].replace(/\.+$/, '').trim();
    if (name) names.push(name);
  }
  return names;
}

// True when name appears in text as a whole word, not inside a longer word.
function wholeIn(name, text) {
  if (!name || typeof text !== 'string') return false;
  const escaped = name.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  return new RegExp(`(^|\\W)${escaped}(?=\\W|$)`).test(text);
}

// The advisory recorded when a REJECT quotes a not-ok test name that no source contains, so its refusal is dropped.
const QUOTED_ADVISORY = 'quoted test not found';

// Drops the REJECT votes in the claim-contradicts-output category that name a covering test, when the finished-diff run passed.
// Returns { votes, dropped: [{ by, reason }], needNewVote }. The votes come back unchanged when the run did not pass or names no test.
function applyClaimVerification({ votes, executedVerification, testTexts, draftOutput } = {}) {
  const list = Array.isArray(votes) ? votes : [];
  const ev = executedVerification;
  const passed = !!ev && ev.ran === true && ev.result === 'passed' && !!ev.tests && ev.tests.passed === true;
  if (!passed) return { votes: list, dropped: [], needNewVote: false, advisories: [] };
  const texts = testTexts && typeof testTexts === 'object' ? testTexts : {};
  const files = Array.isArray(ev.tests.ran) ? ev.tests.ran : [];
  const covering = files.filter((f) => typeof texts[f] === 'string').map((file) => ({ file, titles: titlesOf(texts[file]) }));
  const kept = [];
  const dropped = [];
  const advisories = [];
  const sources = [ev.output, draftOutput, ...Object.values(texts)].filter((s) => typeof s === 'string');
  const unquoted = [];
  for (const v of list) {
    const names = !!v && v.verdict === 'REJECT' ? quotedNames(reasonOf(v.response)) : [];
    if (names.length && !names.some((n) => sources.some((s) => wholeIn(n, s)))) {
      dropped.push({ by: names[0], reason: reasonOf(v.response) });
      advisories.push(QUOTED_ADVISORY);
    } else unquoted.push(v);
  }
  for (const v of unquoted) {
    const isClaim = !!v && v.verdict === 'REJECT' && categoryOfResponse(v.response).category === CLAIM_CATEGORY;
    const by = isClaim && covering.length ? namedTest(reasonOf(v.response), covering) : null;
    if (by) dropped.push({ by, reason: reasonOf(v.response) });
    else kept.push(v);
  }
  const anyReject = kept.some((v) => !!v && v.verdict === 'REJECT');
  return { votes: kept, dropped, needNewVote: dropped.length > 0 && !anyReject, advisories };
}

// The lines a unified diff adds (a leading '+', not '+++'), grouped by the file they belong to.
function addedLinesByFile(diff) {
  const out = {};
  let file = null;
  for (const line of diff.split('\n')) {
    const header = line.match(/^\+\+\+ (?:b\/)?(.+)$/);
    if (header) {
      file = header[1].trim();
      if (file === '/dev/null') file = null;
      continue;
    }
    if (file && line.startsWith('+')) (out[file] = out[file] || []).push(line.slice(1));
  }
  return out;
}

// The text of each covering test file on the finished diff: the file as it is on the base branch, plus the lines the diff adds to it.
// A file that cannot be read is left out, never guessed.
function testTextsFor(ev, repoRoot, rawDiff) {
  const out = {};
  const files = ev && ev.tests && Array.isArray(ev.tests.ran) ? ev.tests.ran : [];
  const added = addedLinesByFile(typeof rawDiff === 'string' ? rawDiff : '');
  for (const f of files) {
    if (typeof f !== 'string' || !f || !repoRoot || path.isAbsolute(f) || f.includes('..')) continue;
    let base;
    try {
      base = fs.readFileSync(path.join(repoRoot, f), 'utf8');
    } catch (_) {
      continue;
    }
    out[f] = `${base}\n${(added[f] || []).join('\n')}`;
  }
  return out;
}

// The block the verdict prompt shows above the grounding source: the result of the run on the finished diff, or why it did not run.
// Why an inconclusive run is inconclusive, in words for the prompt. A file with no runner or that could not start is named.
function inconclusiveReasonText(v) {
  const file = typeof v.file === 'string' && v.file ? v.file : 'the covering file';
  if (v.reason === 'noRunner') return `no test runner for ${file}`;
  if (v.reason === 'couldNotStart') return `${file} could not start`;
  if (v.reason === 'noTestRan') return 'no covering test ran';
  if (v.reason === 'notRun') return 'executed verification did not run';
  return 'the result is unknown';
}

function finishedDiffLines(ev, verdictIn) {
  const lines = ['RESULT ON THE FINISHED DIFF'];
  if (!ev || ev.ran !== true) {
    const why = ev && Array.isArray(ev.reasons) && ev.reasons.length ? String(ev.reasons[0]) : 'executed verification did not run';
    lines.push(`not run: ${why.slice(0, 200)}`);
  } else {
    const tests = ev.tests || {};
    const files = Array.isArray(tests.ran) ? tests.ran : [];
    const failed = Array.isArray(tests.failures) ? tests.failures.length : 0;
    const passedFiles = Array.isArray(tests.passedFiles) ? tests.passedFiles.length : 0;
    const v = verdictIn || verdictOf(ev);
    lines.push(`result: ${ev.result}`);
    lines.push(`files: ${files.length ? files.join(', ') : 'none'}`);
    if (v.verdict === 'inconclusive') lines.push(`tests passed: not known (${inconclusiveReasonText(v)})`);
    else if (v.basis === 'command') lines.push('basis: passed from a confirmed command (exit 0)');
    else lines.push(`tests passed: ${v.verdict === 'passed' ? 'yes' : 'no'}; passed file(s): ${passedFiles}; failed test(s): ${failed}`);
    const pre = Array.isArray(tests.preexisting) ? tests.preexisting.map(String) : [];
    if (pre.length) lines.push(`${pre.join(', ')} also fail on the base branch, not caused by this diff`);
  }
  lines.push('Test output in the grounding source was made while the lane was working; earlier runs may fail, and only the result above speaks for the finished diff.');
  return lines;
}

// The verdict of the finished-diff run and the basis it rests on. 'passed' with basis 'tests' only when at least one covering test file ran, was not skipped, and
// the tests passed; 'passed' with basis 'command' when a run command confirmed with exit 0. An ordinary failure stays 'failed' (basis 'tests'). Anything else is
// 'inconclusive' with a reason; 'noRunner' and 'couldNotStart' are not produced yet because the input that signals them is not in ev.
function verdictOf(ev) {
  if (!ev || ev.ran !== true) return { verdict: 'inconclusive', basis: 'inconclusive', reason: 'notRun' };
  const tests = ev.tests || {};
  const files = Array.isArray(tests.ran) ? tests.ran : [];
  if (ev.result === 'failed') return { verdict: 'failed', basis: 'tests' };
  if (tests.passed === true && files.length > 0 && !tests.skipped) return { verdict: 'passed', basis: 'tests' };
  const commands = Array.isArray(ev.commands) ? ev.commands : [];
  if (commands.some((c) => !!c && c.exitCode === 0)) return { verdict: 'passed', basis: 'command' };
  return { verdict: 'inconclusive', basis: 'inconclusive', reason: 'noTestRan' };
}

module.exports = { reasonOf, titlesOf, applyClaimVerification, testTextsFor, finishedDiffLines, verdictOf };
