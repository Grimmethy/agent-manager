'use strict';
require('./test-tmp-cleanup');   // removes the temp folders this file makes (src/test-tmp-cleanup.js)

// REJECT votes that must not count (src/review-vote-discount.js) and classifyVote's use of it (src/review-task.js).
// The vote texts are the real ones from the 2026-12-09 review rounds of the pipeline-ops sweep FF-1 hand carry.
// Run: node --test src/review-vote-discount.test.js

process.env.AGENT_MANAGER_REPO_ROOT = process.env.AGENT_MANAGER_REPO_ROOT || require('node:os').tmpdir();
process.env.AGENT_MANAGER_PIPELINE_DIR = process.env.AGENT_MANAGER_PIPELINE_DIR || require('node:os').tmpdir();

const test = require('node:test');
const assert = require('node:assert/strict');
const { discountReason, withdrawn, claimedNames, declaredBeforeUse } = require('./review-vote-discount.js');
const { classifyVote } = require('./review-task.js');

// The test the reviewers misread: the name is declared on the line before its use.
const DIFF_DECLARED = [
  '+++ b/src/dedupe-gate.test.js',
  "+  g.recordFiled({ ...finding(), fingerprint: first.fingerprint, taskId: 'adhoc-fix-1' }, env);",
  "+  const secondSighting = finding({ by: 'session-abc', where: 'src/overseer-grill.js:240' });",
  '+  const again = g.gate(secondSighting, env);',
  "+  assert.equal(again.action, 'sighted');",
].join('\n');
// A real bug: used above its declaration (temporal dead zone).
const DIFF_TDZ = ['+  const again = g.gate(secondSighting, env);', '+  const secondSighting = finding({});'].join('\n');
// A real bug: never declared.
const DIFF_MISSING = ['+  const again = g.gate(secondSighting, env);'].join('\n');

const VOTE_UNDECLARED = '{"verdict":"REJECT","reasoning":"src/dedupe-gate.test.js line 53 contains an undefined variable reference (`secondSighting`) in the test -- the variable is never declared before it is used, which would cause a ReferenceError"}';
const VOTE_BEFORE = '{"verdict":"REJECT","reasoning":"src/dedupe-gate.test.js line 63 uses `secondSighting` (declared on line 64) before it is defined, so the test would throw a ReferenceError at runtime"}';
const VOTE_AGAIN = '{"verdict":"REJECT","reasoning":"The test file contains a reference to an undefined variable \'again\' on line 57, which would cause a runtime ReferenceError"}';
const VOTE_WITHDRAWN = '{"verdict":"REJECT","reasoning":"line 49 declares `const secondSighting = ...` and line 50 uses g.gate(secondSighting, env) -- wait, let me re-read. Actually looking more carefully: line 49 declares it and line 50 uses it. That\'s fine. But wait -- the test description says ..."}';
const VOTE_OTHER = '{"verdict":"REJECT","reasoning":"The diff changes the ledger file format without a migration, so existing rows would no longer parse."}';

test('a vote that retracts its own objection is withdrawn, whatever the diff says', () => {
  assert.equal(withdrawn(VOTE_WITHDRAWN), true);
  assert.match(discountReason(VOTE_WITHDRAWN, ''), /^withdrawn/);
  assert.equal(withdrawn(VOTE_OTHER), false);
});

test('the names a vote calls undefined are read from the usual phrasings', () => {
  assert.deepEqual(claimedNames(VOTE_UNDECLARED), ['secondSighting']);
  assert.deepEqual(claimedNames(VOTE_BEFORE), ['secondSighting']);
  assert.deepEqual(claimedNames(VOTE_AGAIN), ['again']);
  assert.deepEqual(claimedNames(VOTE_OTHER), []);
});

test('a false undeclared-name claim is discounted when the diff declares the name before its first use', () => {
  assert.equal(declaredBeforeUse('secondSighting', DIFF_DECLARED), true);
  assert.equal(declaredBeforeUse('again', DIFF_DECLARED), true);
  assert.match(discountReason(VOTE_UNDECLARED, DIFF_DECLARED), /^undeclared-claim: secondSighting/);
  assert.match(discountReason(VOTE_BEFORE, DIFF_DECLARED), /^undeclared-claim/);
  assert.match(discountReason(VOTE_AGAIN, DIFF_DECLARED), /^undeclared-claim: again/);
});

test('a real undefined name or a use above the declaration keeps the REJECT', () => {
  assert.equal(declaredBeforeUse('secondSighting', DIFF_TDZ), false);
  assert.equal(discountReason(VOTE_BEFORE, DIFF_TDZ), null);
  assert.equal(declaredBeforeUse('secondSighting', DIFF_MISSING), false);
  assert.equal(discountReason(VOTE_UNDECLARED, DIFF_MISSING), null);
  assert.equal(discountReason(VOTE_UNDECLARED, ''), null, 'no diff to check against: the vote counts');
  assert.equal(discountReason(VOTE_OTHER, DIFF_DECLARED), null, 'a reason that is not a name claim is never discounted');
});

test('a function parameter or an arrow parameter counts as a declaration; a removed line does not', () => {
  assert.equal(declaredBeforeUse('taskId', '+function gateTwice(env, taskId) {\n+  return taskId;'), true);
  assert.equal(declaredBeforeUse('row', '+const f = (row) => row.key;'), true);
  assert.equal(declaredBeforeUse('x', '-const x = 1;\n+use(x);'), false);
});

test('classifyVote does not count a discounted REJECT and records why; APPROVE and other REJECTs are unchanged', () => {
  const discounted = [];
  const c = classifyVote(['APPROVE', 'REJECT'], 20, { diffText: DIFF_DECLARED, discounted });
  assert.equal(c(VOTE_UNDECLARED), null);
  assert.equal(c(VOTE_WITHDRAWN), null);
  assert.equal(c(VOTE_OTHER), 'REJECT');
  assert.equal(c('{"verdict":"APPROVE","reasoning":"the change does what the task asks and its tests pass"}'), 'APPROVE');
  assert.equal(discounted.length, 2);
  assert.match(discounted[0], /undeclared-claim/);
  assert.match(discounted[1], /withdrawn/);
  assert.equal(classifyVote(['APPROVE', 'REJECT'], 20)(VOTE_UNDECLARED), 'REJECT', 'without a diff the old behaviour holds');
});

test('runVoteAndDecide hands the diff to the classifier and names the votes it did not count in the vote summary', async () => {
  const { runVoteAndDecide } = require('./review-vote-decision.js');
  const task = { id: 'vd-2', domain: 'default', source: 'trouble_log', title: 't', planResponse: 'p', rawDiff: DIFF_DECLARED, history: [], promptContext: {} };
  const responses = [VOTE_UNDECLARED, VOTE_WITHDRAWN, '{"verdict":"APPROVE","reasoning":"the change does what the task asks and its tests pass"}'];
  const res = await runVoteAndDecide({
    task, factCheck: {}, groundingText: '', factCheckVerdict: 'clean', instancesDir: '/i',
    recordModelOutcome: () => {}, waitForLocalAvailability: async () => {}, buildVerdictPrompt: () => 'P', classifyVote,
    decideInconclusiveOutcome: () => ({ passThrough: false }),
    // the fake majority vote classifies every response with the classifier it was handed, as the real one does
    resolvedMajorityVote: async (opts) => {
      const votes = responses.map((r) => ({ verdict: opts.classify(r), response: r }));
      const real = votes.filter((v) => v.verdict);
      return { votes, realVoteCount: real.length, requestedVotes: 3, confident: false, verdict: null, voteErrors: [] };
    },
  });
  assert.equal(res.verdict, 'blocked');
  assert.match(res.blockedReason, /votes: 1\/3 real, 2 REJECT vote\(s\) not counted \(undeclared-claim: secondSighting declared in the diff before use; withdrawn/);
});

// 2026-12-09, review rounds 5 and 6 of the same carry: the votes call a file the diff creates "does not exist ... fabricated".
const { claimedMissingFiles, createdFiles } = require('./review-vote-discount.js');
const VOTE_R5_FILES = "{\"verdict\":\"REJECT\",\"reasoning\":\"The draft's acceptance block claims to have run `node --test src/dedupe-gate.test.js` and `node --test src/friction-ledger.test.js`, but the fact-check confirms `src/dedupe-gate.test.js` does not exist on disk (isCreateTarget:true, so the draft itself is supposed to create it) and `src/friction-ledger.test.js` exists at a different path (`/media/model-cache/github/agent-manager-pipeline-ops/src/friction-ledger.test.js`), meaning the draft's claimed test runs are unverifiable and likely fabricated.\"}";
const VOTE_R6_BOTH = "{\"verdict\":\"REJECT\",\"reasoning\":\"The draft's acceptance block claims to have run `node --test src/dedupe-gate.test.js` and `node --test src/friction-ledger.test.js`, but the fact-check confirms neither file exists on disk (both listed with `exists: false` and `isCreateTarget: true`), meaning the draft fabricated its own test results.\"}";
const VOTE_R6_ONE = "{\"verdict\":\"REJECT\",\"reasoning\":\"The draft's acceptance block claims `node --test src/dedupe-gate.test.js` was run and passed, but the fact-check confirms `src/dedupe-gate.test.js` does not exist on disk (isCreateTarget: true), meaning the drafter fabricated the test run output.\"}";
const DIFF_CREATES = [
  'diff --git a/src/dedupe-gate.test.js b/src/dedupe-gate.test.js',
  'new file mode 100644',
  '--- /dev/null',
  '+++ b/src/dedupe-gate.test.js',
  "+'use strict';",
  'diff --git a/src/friction-ledger.js b/src/friction-ledger.js',
  '--- a/src/friction-ledger.js',
  '+++ b/src/friction-ledger.js',
  '+// a changed line',
].join('\n');
const inRepo = (files) => (p) => files.includes(p);

test('the files a vote calls missing or fabricated are read from its reasoning; a vote with no such claim names none', () => {
  assert.deepEqual(claimedMissingFiles(VOTE_R6_ONE), ['src/dedupe-gate.test.js']);
  assert.deepEqual(claimedMissingFiles(VOTE_R6_BOTH), ['src/dedupe-gate.test.js', 'src/friction-ledger.test.js']);
  assert.ok(claimedMissingFiles(VOTE_R5_FILES).includes('src/dedupe-gate.test.js'));
  assert.deepEqual(claimedMissingFiles(VOTE_OTHER), []);
});

test('only files the diff creates count as created; a modified file does not', () => {
  assert.deepEqual([...createdFiles(DIFF_CREATES)], ['src/dedupe-gate.test.js']);
});

test('a missing-file claim is discounted when every named file is created by the diff or present in the repo', () => {
  assert.match(discountReason(VOTE_R6_ONE, DIFF_CREATES), /^missing-file-claim: src\/dedupe-gate\.test\.js/);
  assert.match(discountReason(VOTE_R6_BOTH, DIFF_CREATES, { fileExists: inRepo(['src/friction-ledger.test.js']) }), /^missing-file-claim/);
  const r5Exists = inRepo(['src/friction-ledger.test.js', '/media/model-cache/github/agent-manager-pipeline-ops/src/friction-ledger.test.js']);
  assert.match(discountReason(VOTE_R5_FILES, DIFF_CREATES, { fileExists: r5Exists }), /^missing-file-claim/);
});

const VOTE_MISSING_THE_FILE = '{"verdict":"REJECT","reasoning":"The draft is missing the browser-check/list-375.js file and the corresponding npm script (test:browser)."}';
const DIFF_ADDS_CHECK = ['diff --git a/browser-check/list-375.js b/browser-check/list-375.js', 'new file mode 100644', '--- /dev/null', '+++ b/browser-check/list-375.js', "+'use strict';"].join('\n');

test('"is missing the <path> file" is a missing-file claim: discounted when the diff adds the file, counted when it does not', () => {
  assert.deepEqual(claimedMissingFiles(VOTE_MISSING_THE_FILE), ['browser-check/list-375.js']);
  assert.match(discountReason(VOTE_MISSING_THE_FILE, DIFF_ADDS_CHECK), /^missing-file-claim: browser-check\/list-375\.js/);
  const other = DIFF_ADDS_CHECK.split('browser-check/list-375.js').join('browser-check/other.js');
  assert.equal(discountReason(VOTE_MISSING_THE_FILE, other), null, 'the diff lacks the file: the vote counts');
});

test('"missing" before something that is not a path is not a file claim', () => {
  assert.deepEqual(claimedMissingFiles('{"reasoning":"The draft is missing the validation for empty input in src/a.js"}'), []);
  assert.deepEqual(claimedMissingFiles('{"reasoning":"missing tests for the parser"}'), []);
  assert.deepEqual(claimedMissingFiles('{"reasoning":"The draft is missing the extra src/a.js"}'), [], 'a word between missing and a path is not a file claim');
});

test('a missing-file claim about a file neither created nor present keeps the REJECT', () => {
  assert.equal(discountReason(VOTE_R6_BOTH, DIFF_CREATES), null, 'friction-ledger.test.js is not created and no repo check says it exists');
  assert.equal(discountReason(VOTE_R6_ONE, DIFF_CREATES.replace('--- /dev/null', '--- a/src/dedupe-gate.test.js').replace('new file mode 100644', 'index 1..2')), null, 'a modified file that is missing is a real problem');
  assert.equal(discountReason(VOTE_R6_ONE, ''), null, 'no diff to check against: the vote counts');
});

test('runVoteAndDecide checks missing-file claims against the repo under review', async () => {
  const fs = require('node:fs');
  const os = require('node:os');
  const path = require('node:path');
  const { runVoteAndDecide } = require('./review-vote-decision.js');
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'vote-files-'));
  fs.mkdirSync(path.join(root, 'src'));
  fs.writeFileSync(path.join(root, 'src', 'friction-ledger.test.js'), '');
  const run = (repoRootForCheck) => runVoteAndDecide({
    task: { id: 'vd-3', domain: 'default', source: 'trouble_log', title: 't', planResponse: 'p', rawDiff: DIFF_CREATES, history: [], promptContext: {} },
    repoRootForCheck, factCheck: {}, groundingText: '', factCheckVerdict: 'clean', instancesDir: '/i',
    recordModelOutcome: () => {}, waitForLocalAvailability: async () => {}, buildVerdictPrompt: () => 'P', classifyVote,
    decideInconclusiveOutcome: () => ({ passThrough: false }),
    resolvedMajorityVote: async (opts) => {
      const votes = [VOTE_R6_BOTH, VOTE_R6_ONE].map((r) => ({ verdict: opts.classify(r), response: r }));
      const real = votes.filter((v) => v.verdict);
      return { votes, realVoteCount: real.length, requestedVotes: 3, confident: real.length >= 2, verdict: real.length >= 2 ? 'REJECT' : null, voteErrors: [] };
    },
  });
  // both votes discounted -> no vote counted -> the review is a reviewer fault, never a block
  await assert.rejects(run(root), /review-inconclusive: no vote was counted \(votes: 0\/3 real, 2 REJECT vote\(s\) not counted \(missing-file-claim/);
  const withoutRepo = await run(path.join(root, 'nowhere'));
  assert.equal(withoutRepo.verdict, 'blocked');
  assert.match(withoutRepo.blockedReason, /votes: 1\/3 real, 1 REJECT vote\(s\) not counted \(missing-file-claim: src\/dedupe-gate\.test\.js/);
});

test('a REJECT that names a created file for another reason (a real bug in it) is never discounted', () => {
  const vote = '{"verdict":"REJECT","reasoning":"src/dedupe-gate.test.js asserts the wrong sighting count: the gate returns 1 there, so the test cannot pass."}';
  assert.deepEqual(claimedMissingFiles(vote), []);
  assert.equal(discountReason(vote, DIFF_CREATES, { fileExists: () => true }), null);
});
