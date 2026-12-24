'use strict';

// The claim-contradicts-output check against the finished diff (agent-manager, 2026-12-22).
// A reviewer can reject a draft because a claim about a test does not match output that was made while the lane was still working. When executed
// verification ran the covering test files on the finished diff and they PASSED, a REJECT in the claim-contradicts-output category that names one of
// those tests does not count. Every other finding of the same vote still counts.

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

// True when the phrase appears in the text as a whole, not inside a longer word.
function wholeIn(text, phrase) {
  if (!phrase) return false;
  let at = text.indexOf(phrase);
  while (at !== -1) {
    const before = text.charAt(at - 1);
    const after = text.charAt(at + phrase.length);
    if (!/\w/.test(before) && !/\w/.test(after)) return true;
    at = text.indexOf(phrase, at + 1);
  }
  return false;
}

// The covering test a reason names: its file path, or one of its test titles. 'test N' names the Nth title when there is one covering file.
function namedTest(reason, covering) {
  for (const c of covering) if (reason.includes(c.file)) return c.file;
  for (const c of covering) for (const t of c.titles) if (wholeIn(reason, t)) return t;
  if (covering.length === 1) {
    for (const m of reason.matchAll(/\btest\s+(\d+)\b/gi)) {
      const n = Number(m[1]);
      if (n >= 1 && n <= covering[0].titles.length) return covering[0].titles[n - 1];
    }
  }
  return null;
}

// The names a reason quotes as failing: each `not ok <N> - <name>` entry, up to the next `not ok` or the end. The reason has its whitespace collapsed, so no line anchor is used.
function quotedFailingNames(reason) {
  const names = [];
  for (const m of String(reason).matchAll(/not ok \d+ - (.+?)(?=\s+not ok \d+ - |$)/g)) {
    const name = m[1].replace(/\s+#.*$/, '').trim();
    if (name) names.push(name);
  }
  return names;
}

// Drops the REJECT votes in the claim-contradicts-output category that name a covering test, when the finished-diff run passed.
// Returns { votes, dropped: [{ by, reason }], needNewVote }. The votes come back unchanged when the run did not pass or names no test.
function applyClaimVerification({ votes, executedVerification, testTexts, draftOutput } = {}) {
  const list = Array.isArray(votes) ? votes : [];
  const ev = executedVerification;
  const passed = !!ev && ev.ran === true && ev.result === 'passed' && !!ev.tests && ev.tests.passed === true;
  if (!passed) return { votes: list, dropped: [], advisories: [], needNewVote: false };
  const texts = testTexts && typeof testTexts === 'object' ? testTexts : {};
  const files = Array.isArray(ev.tests.ran) ? ev.tests.ran : [];
  const covering = files.filter((f) => typeof texts[f] === 'string').map((file) => ({ file, titles: titlesOf(texts[file]) }));
  const kept = [];
  const dropped = [];
  const advisories = [];
  // Where a quoted failing name may be found. The rule runs only when every covering file's text is known; otherwise a missing source could make a real name look absent.
  const allTextsKnown = files.length > 0 && files.every((f) => typeof texts[f] === 'string');
  const sources = [];
  if (typeof ev.output === 'string') sources.push(ev.output);
  if (Array.isArray(ev.failedTests)) for (const f of ev.failedTests) sources.push(String(f));
  if (typeof draftOutput === 'string') sources.push(draftOutput);
  for (const t of Object.values(texts)) if (typeof t === 'string') sources.push(t);
  for (const v of list) {
    const isClaim = !!v && v.verdict === 'REJECT' && categoryOfResponse(v.response).category === CLAIM_CATEGORY;
    const quoted = isClaim && allTextsKnown ? quotedFailingNames(reasonOf(v.response)) : [];
    if (quoted.length && !quoted.some((n) => sources.some((s) => wholeIn(s, n)))) {
      advisories.push('quoted test not found');
      continue;
    }
    const by = isClaim && covering.length ? namedTest(reasonOf(v.response), covering) : null;
    if (by) dropped.push({ by, reason: reasonOf(v.response) });
    else kept.push(v);
  }
  const anyReject = kept.some((v) => !!v && v.verdict === 'REJECT');
  return { votes: kept, dropped, advisories, needNewVote: dropped.length > 0 && !anyReject };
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
function finishedDiffLines(ev) {
  const lines = ['RESULT ON THE FINISHED DIFF'];
  if (!ev || ev.ran !== true) {
    const why = ev && Array.isArray(ev.reasons) && ev.reasons.length ? String(ev.reasons[0]) : 'executed verification did not run';
    lines.push(`not run: ${why.slice(0, 200)}`);
  } else {
    const tests = ev.tests || {};
    const files = Array.isArray(tests.ran) ? tests.ran : [];
    const failed = Array.isArray(tests.failures) ? tests.failures.length : 0;
    const passedFiles = Array.isArray(tests.passedFiles) ? tests.passedFiles.length : 0;
    lines.push(`result: ${ev.result}`);
    lines.push(`files: ${files.length ? files.join(', ') : 'none'}`);
    lines.push(`tests passed: ${tests.passed === true ? 'yes' : 'no'}; passed file(s): ${passedFiles}; failed test(s): ${failed}`);
    const pre = Array.isArray(tests.preexisting) ? tests.preexisting.map(String) : [];
    if (pre.length) lines.push(`${pre.join(', ')} also fail on the base branch, not caused by this diff`);
  }
  lines.push('Test output in the grounding source was made while the lane was working; earlier runs may fail, and only the result above speaks for the finished diff.');
  return lines;
}

module.exports = { reasonOf, titlesOf, applyClaimVerification, testTextsFor, finishedDiffLines };
