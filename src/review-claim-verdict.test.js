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

test('a second finding in the same reason keeps the vote, even when it names the test', () => {
  const file = 'a.test.js';
  const claim = CLAIM(`test 'parses input' fails; the draft also edits docs/readme.md`);
  const r = c.applyClaimVerification({ votes: votes([['REJECT', claim]]), executedVerification: PASS([file]), testTexts: { [file]: `test('parses input', () => {});` } });
  assert.equal(r.dropped.length, 0);
  assert.equal(r.votes.length, 1);
});

test('prose that holds a short test title is kept', () => {
  const file = 'a.test.js';
  const claim = CLAIM('the reader parses the file, so the empty input case is never reached');
  const r = c.applyClaimVerification({ votes: votes([['REJECT', claim]]), executedVerification: PASS([file]), testTexts: { [file]: `test('parses', () => {});` } });
  assert.equal(r.dropped.length, 0);
  assert.equal(r.votes.length, 1);
});

test('Acceptance test 2 is not read as test number 2', () => {
  const file = 'a.test.js';
  const text = `test('first', () => {});\ntest('second', () => {});`;
  const r = c.applyClaimVerification({ votes: votes([['REJECT', CLAIM('Acceptance test 2 fails')]]), executedVerification: PASS([file]), testTexts: { [file]: text } });
  assert.equal(r.dropped.length, 0);
  assert.equal(r.votes.length, 1);
});

test('test 2 fails on a passed run is dropped and names the second title', () => {
  const file = 'a.test.js';
  const text = `test('first', () => {});\ntest('second', () => {});`;
  const r = c.applyClaimVerification({ votes: votes([['REJECT', CLAIM('test 2 fails')]]), executedVerification: PASS([file]), testTexts: { [file]: text } });
  assert.equal(r.dropped.length, 1);
  assert.equal(r.dropped[0].by, 'second');
  assert.equal(r.votes.length, 0);
});

test('an unreadable base file (not ENOENT) is left out, so a claim about it is kept', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'claim-verdict-'));
  try {
    fs.mkdirSync(path.join(dir, 'a.test.js')); // a directory: reading it fails with EISDIR, not ENOENT
    const texts = c.testTextsFor({ tests: { ran: ['a.test.js'] } }, dir, '');
    assert.deepEqual(texts, {});
    const r = c.applyClaimVerification({ votes: votes([['REJECT', CLAIM('parses input fails')]]), executedVerification: PASS(['a.test.js']), testTexts: texts });
    assert.equal(r.dropped.length, 0);
    assert.equal(r.votes.length, 1);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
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

test('verdictOf: a covering test pass is basis tests, a confirmed command is basis command, otherwise inconclusive with a reason', () => {
  assert.deepEqual(c.verdictOf(PASS(['a.test.js'])), { verdict: 'passed', basis: 'tests' });
  assert.deepEqual(c.verdictOf({ ran: true, result: 'inconclusive', tests: { ran: [], passed: false }, commands: [{ exitCode: 0 }] }), { verdict: 'passed', basis: 'command' });
  assert.deepEqual(c.verdictOf({ ran: true, result: 'inconclusive', tests: { ran: [], passed: null }, commands: [] }), { verdict: 'inconclusive', basis: 'inconclusive', reason: 'noTestRan' });
  assert.deepEqual(c.verdictOf(undefined), { verdict: 'inconclusive', basis: 'inconclusive', reason: 'notRun' });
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

test('a reason that runs a test title into a fails-word with no space is kept whole', () => {
  const file = 'a.test.js';
  const testTexts = { [file]: "test('parses', () => {});" };
  const r = c.applyClaimVerification({ votes: votes([['REJECT', CLAIM('parsesfails')]]), executedVerification: PASS([file]), testTexts });
  assert.equal(r.dropped.length, 0);
  assert.equal(r.votes.length, 1);
  assert.equal(r.needNewVote, false);
});

test('the same title followed by a space and a fails-word is dropped', () => {
  const file = 'a.test.js';
  const testTexts = { [file]: "test('parses', () => {});" };
  const r = c.applyClaimVerification({ votes: votes([['REJECT', CLAIM('parses fails')]]), executedVerification: PASS([file]), testTexts });
  assert.equal(r.dropped.length, 1);
  assert.equal(r.dropped[0].by, 'parses');
  assert.equal(r.votes.length, 0);
  assert.equal(r.needNewVote, true);
});

test('a REJECT quoting a not ok name that no source contains is dropped with the quoted test not found advisory', () => {
  const file = 'a.test.js';
  const testTexts = { [file]: `test('parses', () => {});` };
  const claim = CLAIM('not ok 52 - checks the empty queue');
  const r = c.applyClaimVerification({ votes: votes([['REJECT', claim], ['APPROVE', 'ok']]), executedVerification: PASS([file]), testTexts });
  assert.equal(r.dropped.length, 1);
  assert.equal(r.dropped[0].by, 'checks the empty queue');
  assert.deepEqual(r.advisories, ['quoted test not found']);
  assert.deepEqual(r.votes.map((v) => v.verdict), ['APPROVE']);
  assert.equal(r.needNewVote, true);
});

test('the same not ok quote stays a refusal when the name is in the executed output', () => {
  const file = 'a.test.js';
  const testTexts = { [file]: `test('parses', () => {});` };
  const ev = { ...PASS([file]), output: 'not ok 52 - checks the empty queue' };
  const r = c.applyClaimVerification({ votes: votes([['REJECT', CLAIM('not ok 52 - checks the empty queue')]]), executedVerification: ev, testTexts });
  assert.equal(r.dropped.length, 0);
  assert.equal(r.votes.length, 1);
  assert.deepEqual(r.advisories, []);
});

test('a REJECT that quotes no test name is handled as before, with no advisory', () => {
  const file = 'a.test.js';
  const testTexts = { [file]: `test('parses', () => {});` };
  const r = c.applyClaimVerification({ votes: votes([['REJECT', CLAIM('the draft also edits docs/readme.md')]]), executedVerification: PASS([file]), testTexts });
  assert.equal(r.dropped.length, 0);
  assert.equal(r.votes.length, 1);
  assert.equal(r.needNewVote, false);
  assert.deepEqual(r.advisories, []);
});

test('a bare title followed by a fails-word and extra text keeps the vote', () => {
  const file = 'a.test.js';
  const testTexts = { [file]: "test('parses', () => {});" };
  const r = c.applyClaimVerification({ votes: votes([['REJECT', CLAIM('parses fails; the draft also edits docs/readme.md')]]), executedVerification: PASS([file]), testTexts });
  assert.equal(r.dropped.length, 0);
  assert.equal(r.votes.length, 1);
  assert.equal(r.needNewVote, false);
});

test('test 2 fails with two covering files keeps the vote because test N needs exactly one covering file', () => {
  const file1 = 'a.test.js';
  const file2 = 'b.test.js';
  const testTexts = { [file1]: "test('first', () => {});", [file2]: "test('second', () => {});" };
  const r = c.applyClaimVerification({ votes: votes([['REJECT', CLAIM('test 2 fails')]]), executedVerification: PASS([file1, file2]), testTexts });
  assert.equal(r.dropped.length, 0);
  assert.equal(r.votes.length, 1);
  assert.equal(r.needNewVote, false);
});

test('a reason naming src/review-claim-verdict.jsx does not match covering src/review-claim-verdict.js', () => {
  const file = 'src/review-claim-verdict.js';
  const testTexts = { [file]: "test('parses', () => {});" };
  const r = c.applyClaimVerification({ votes: votes([['REJECT', CLAIM('"src/review-claim-verdict.jsx" fails')]]), executedVerification: PASS([file]), testTexts });
  assert.equal(r.dropped.length, 0);
  assert.equal(r.votes.length, 1);
  assert.equal(r.needNewVote, false);
});

test('quotedNames extracts both names from two not ok segments, so a source containing the second name keeps the vote', () => {
  const file = 'a.test.js';
  const testTexts = { [file]: "test('first case', () => {});" };
  const ev = { ...PASS([file]), output: 'not ok 52 - second case.' };
  const r = c.applyClaimVerification({ votes: votes([['REJECT', CLAIM('not ok 1 - first case.; not ok 2 - second case.')]]), executedVerification: ev, testTexts });
  assert.equal(r.dropped.length, 0);
  assert.equal(r.votes.length, 1);
  assert.deepEqual(r.advisories, []);
});
