'use strict';

// Unit tests for src/review-claim-verdict.js: the drop of a claim-contradicts-output REJECT that names a test passing on the finished diff.

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
process.env.AGENT_MANAGER_REPO_ROOT = process.env.AGENT_MANAGER_REPO_ROOT || require('node:os').tmpdir();
process.env.AGENT_MANAGER_PIPELINE_DIR = process.env.AGENT_MANAGER_PIPELINE_DIR || require('node:os').tmpdir();

const c = require('./review-claim-verdict.js');

const CLAIM = (reasoning) => JSON.stringify({ verdict: 'REJECT', reasoning, category: 'claim-contradicts-output' });
const PASS = (files) => ({ ran: true, result: 'passed', tests: { ran: files, passed: true } });
const votes = (list) => list.map(([verdict, response]) => ({ verdict, response }));

test('titlesOf reads test(), it() and def test_ titles in file order', () => {
  const text = "test('alpha', () => {});\nit(\"beta\", () => {});\ndef test_gamma():\n  pass\n";
  assert.deepEqual(c.titlesOf(text), ['alpha', 'beta', 'test_gamma']);
});

test('replay of record 1: test 8 failed on a passing 13-of-13 run is dropped, and one new vote is needed', () => {
  const file = 'src/claim-gate.test.js';
  const text = Array.from({ length: 13 }, (_, i) => `test('case ${i + 1}', () => {});`).join('\n');
  const r = c.applyClaimVerification({ votes: votes([['REJECT', CLAIM('test 8 failed')], ['APPROVE', 'ok']]), executedVerification: PASS([file]), testTexts: { [file]: text } });
  assert.equal(r.dropped.length, 1);
  assert.equal(r.dropped[0].by, 'case 8');
  assert.deepEqual(r.votes.map((v) => v.verdict), ['APPROVE']);
  assert.equal(r.needNewVote, true);
});

test('replay of record 2: a claim naming a blocked piece is not dispatched on a passing run is dropped', () => {
  const file = 'src/entry-parser.test.js';
  const text = "test('a blocked piece is not dispatched', () => {});\ntest('a ready piece is dispatched', () => {});\n";
  const claim = CLAIM('a blocked piece is not dispatched fails');
  const r = c.applyClaimVerification({ votes: votes([['REJECT', claim], ['REJECT', claim], ['APPROVE', 'ok']]), executedVerification: PASS([file]), testTexts: { [file]: text } });
  assert.equal(r.dropped.length, 2);
  assert.equal(r.votes.length, 1);
  assert.equal(r.needNewVote, true);
});

test('a claim-contradicts-output REJECT about something else stays a reject', () => {
  const file = 'a.test.js';
  const r = c.applyClaimVerification({ votes: votes([['REJECT', CLAIM('the draft also edits docs/readme.md, which the task did not name')]]), executedVerification: PASS([file]), testTexts: { [file]: "test('parses input', () => {});" } });
  assert.equal(r.dropped.length, 0);
  assert.equal(r.votes.length, 1);
  assert.equal(r.needNewVote, false);
});

test('two findings, one a claim about a passing test and one a real defect: the claim is dropped and the reject stands', () => {
  const file = 'a.test.js';
  const real = JSON.stringify({ verdict: 'REJECT', reasoning: 'the queue is never null-checked', category: 'code-defect' });
  const r = c.applyClaimVerification({ votes: votes([['REJECT', CLAIM("test 'parses input' fails")], ['REJECT', real]]), executedVerification: PASS([file]), testTexts: { [file]: "test('parses input', () => {});" } });
  assert.equal(r.dropped.length, 1);
  assert.equal(r.votes.length, 1);
  assert.equal(r.votes[0].response, real);
  assert.equal(r.needNewVote, false);
});

test('a failed, inconclusive, not-run or absent finished-diff check changes no vote', () => {
  const file = 'a.test.js';
  const testTexts = { [file]: "test('parses input', () => {});" };
  const list = votes([['REJECT', CLAIM('parses input fails')]]);
  const runs = [
    { ran: true, result: 'failed', tests: { ran: [file], passed: false } },
    { ran: true, result: 'inconclusive', tests: { ran: [file], passed: true } },
    { ran: false, tests: { ran: [file], passed: true } },
    undefined,
  ];
  for (const ev of runs) {
    const r = c.applyClaimVerification({ votes: list, executedVerification: ev, testTexts });
    assert.equal(r.votes, list);
    assert.deepEqual(r.dropped, []);
    assert.equal(r.needNewVote, false);
  }
});

test('a covering file that cannot be read is left out, so a claim about it is kept', () => {
  const r = c.applyClaimVerification({ votes: votes([['REJECT', CLAIM('parses input fails')]]), executedVerification: PASS(['gone.test.js']), testTexts: {} });
  assert.equal(r.dropped.length, 0);
  assert.equal(r.votes.length, 1);
});

test('a reason that names no covering file and no title is kept', () => {
  const r = c.applyClaimVerification({ votes: votes([['REJECT', CLAIM('the output does not match what the draft says')]]), executedVerification: PASS(['a.test.js']), testTexts: { 'a.test.js': "test('parses input', () => {});" } });
  assert.equal(r.dropped.length, 0);
  assert.equal(r.votes.length, 1);
});

test('testTextsFor reads the base file and adds the diff lines; a missing file is left out', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'claim-verdict-'));
  try {
    fs.mkdirSync(path.join(dir, 'src'));
    fs.writeFileSync(path.join(dir, 'src', 'a.test.js'), "test('base', () => {});\n");
    const diff = ['diff --git a/src/a.test.js b/src/a.test.js', '--- a/src/a.test.js', '+++ b/src/a.test.js', '@@ -1 +1,2 @@', " test('base', () => {});", "+test('added', () => {});"].join('\n');
    const texts = c.testTextsFor({ tests: { ran: ['src/a.test.js', 'src/missing.test.js'] } }, dir, diff);
    assert.deepEqual(Object.keys(texts), ['src/a.test.js']);
    assert.deepEqual(c.titlesOf(texts['src/a.test.js']), ['base', 'added']);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('a test file the diff creates gives its added titles; a claim naming test 2 of it is dropped when the run passed and kept when it failed', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'claim-verdict-created-'));
  try {
    const diff = ['diff --git a/src/new.test.js b/src/new.test.js', 'new file mode 100644', '--- /dev/null', '+++ b/src/new.test.js', '@@ -0,0 +1,2 @@', "+test('first', () => {});", "+test('second', () => {});"].join('\n');
    const texts = c.testTextsFor({ tests: { ran: ['src/new.test.js'] } }, dir, diff);
    assert.deepEqual(c.titlesOf(texts['src/new.test.js']), ['first', 'second']);
    const list = votes([['REJECT', CLAIM('test 2 fails')], ['APPROVE', 'ok']]);
    const passedRun = { ran: true, result: 'passed', tests: { ran: ['src/new.test.js'], passed: true } };
    const dropped = c.applyClaimVerification({ votes: list, executedVerification: passedRun, testTexts: texts });
    assert.equal(dropped.dropped.length, 1);
    assert.equal(dropped.dropped[0].by, 'second');
    assert.deepEqual(dropped.votes.map((v) => v.verdict), ['APPROVE']);
    const failedRun = { ran: true, result: 'failed', tests: { ran: ['src/new.test.js'], passed: false } };
    const kept = c.applyClaimVerification({ votes: list, executedVerification: failedRun, testTexts: texts });
    assert.equal(kept.dropped.length, 0);
    assert.equal(kept.votes.length, 2);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('testTextsFor gives a test file the diff creates its added lines when it is not on the base branch', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'claim-verdict-new-'));
  try {
    const diff = ['diff --git a/src/new.test.js b/src/new.test.js', 'new file mode 100644', '--- /dev/null', '+++ b/src/new.test.js', '@@ -0,0 +1,2 @@', "+test('first', () => {});", "+test('second', () => {});"].join('\n');
    const texts = c.testTextsFor({ tests: { ran: ['src/new.test.js'] } }, dir, diff);
    assert.deepEqual(Object.keys(texts), ['src/new.test.js']);
    assert.deepEqual(c.titlesOf(texts['src/new.test.js']), ['first', 'second']);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('a claim naming test 2 of a created test file is dropped when the run passed and kept when it failed', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'claim-verdict-new-'));
  try {
    const diff = ['diff --git a/src/new.test.js b/src/new.test.js', 'new file mode 100644', '--- /dev/null', '+++ b/src/new.test.js', '@@ -0,0 +1,2 @@', "+test('first', () => {});", "+test('second', () => {});"].join('\n');
    const texts = c.testTextsFor({ tests: { ran: ['src/new.test.js'] } }, dir, diff);
    const claim = CLAIM('test 2 fails');
    const passed = c.applyClaimVerification({ votes: votes([['REJECT', claim], ['APPROVE', 'ok']]), executedVerification: PASS(['src/new.test.js']), testTexts: texts });
    assert.equal(passed.dropped.length, 1);
    assert.equal(passed.dropped[0].by, 'second');
    assert.equal(passed.needNewVote, true);
    const failedEv = { ran: true, result: 'failed', tests: { ran: ['src/new.test.js'], passed: false } };
    const failed = c.applyClaimVerification({ votes: votes([['REJECT', claim]]), executedVerification: failedEv, testTexts: texts });
    assert.equal(failed.dropped.length, 0);
    assert.equal(failed.votes.length, 1);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('finishedDiffLines gives the passed, failed and not-run forms, and the base-branch note', () => {
  const passed = c.finishedDiffLines({ ran: true, result: 'passed', tests: { ran: ['a.test.js'], passed: true, passedFiles: ['a.test.js'], failures: [], preexisting: ['old one'] } });
  assert.equal(passed[0], 'RESULT ON THE FINISHED DIFF');
  assert.ok(passed.includes('result: passed'));
  assert.ok(passed.includes('old one also fail on the base branch, not caused by this diff'));
  assert.ok(passed.includes('Test output in the grounding source was made while the lane was working; earlier runs may fail, and only the result above speaks for the finished diff.'));
  const failed = c.finishedDiffLines({ ran: true, result: 'failed', tests: { ran: ['a.test.js'], passed: false, failures: [{}] } });
  assert.ok(failed.includes('result: failed'));
  assert.ok(failed.some((l) => /failed test\(s\): 1$/.test(l)));
  const notRun = c.finishedDiffLines(undefined);
  assert.ok(notRun.some((l) => /^not run: /.test(l)));
});

test('buildVerdictPrompt puts the finished-diff block above the grounding source for passed, failed and not-run', () => {
  const { buildVerdictPrompt } = require('./review-task.js');
  const base = { title: 't', domain: 'default', source: 'adhoc', adhocResolution: 'implemented', planResponse: 'p', implementResponse: 'i' };
  const runs = [
    { ran: true, result: 'passed', tests: { ran: ['a.test.js'], passed: true } },
    { ran: true, result: 'failed', tests: { ran: ['a.test.js'], passed: false } },
    undefined,
  ];
  for (const ev of runs) {
    const prompt = buildVerdictPrompt({ ...base, executedVerification: ev }, { flags: [] }, 'GROUNDING');
    const at = prompt.indexOf('RESULT ON THE FINISHED DIFF');
    assert.ok(at > 0);
    assert.ok(at < prompt.indexOf('--- Real grounding source'));
    assert.ok(prompt.includes('only the result above speaks for the finished diff'));
  }
  const notRun = buildVerdictPrompt({ ...base }, { flags: [] }, 'GROUNDING');
  assert.ok(notRun.includes('not run: '));
});
