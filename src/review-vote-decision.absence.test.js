'use strict';

// Tests for the absence-claim wiring in the vote decision (src/review-vote-decision.js). The model is a stub that replays scripted votes and throws
// when a call is not scripted, so no test reaches a live model.

const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
// review-task.js reads the repo root at load time; the checkout itself is enough for this test (no model or repo writes happen here).
process.env.AGENT_MANAGER_REPO_ROOT = process.env.AGENT_MANAGER_REPO_ROOT || path.resolve(__dirname, '..');
const { runVoteAndDecide } = require('./review-vote-decision.js');
const { classifyVote } = require('./review-task.js');

const FOUND = 'REJECT: src/thing.js has no such function `realThing`, so the call fails.';
const STANDS = 'REJECT: src/thing.js has no such function `missingThing`, so the call fails.';
const UNREADABLE = 'REJECT: src/absent.js has no such function `gone`, so the call fails.';
const OTHER = 'REJECT: the change leaves the parser without any error handling at all.';
const APPROVE = 'APPROVE: the change is correct and matches the task.';

function repoWithThing() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'absence-wiring-'));
  fs.mkdirSync(path.join(root, 'src'));
  fs.writeFileSync(path.join(root, 'src', 'thing.js'), 'function realThing() {\n  return 1;\n}\n');
  return root;
}

// Replays one scripted list of vote texts per call; a call past the script throws (the client stub).
function scripted(script, calls) {
  let next = 0;
  return async (opts) => {
    calls.push(opts);
    const texts = script[next++];
    if (!texts) throw new Error('client stub: no model call expected here');
    const votes = texts.map((response) => ({ response, verdict: opts.classify(response) }));
    const counted = votes.filter((v) => v.verdict);
    const approve = counted.filter((v) => v.verdict === 'APPROVE').length;
    const reject = counted.length - approve;
    const verdict = approve > reject ? 'APPROVE' : reject > approve ? 'REJECT' : null;
    return {
      votes, realVoteCount: counted.length, requestedVotes: texts.length, voteErrors: [], excludedVotes: [],
      verdict, confident: verdict !== null && Math.max(approve, reject) >= opts.minAgreeing,
    };
  };
}

function runWith(script, calls, root) {
  const task = { id: 'T-1', source: 'test', implementResponse: '' };
  const ctx = {
    task, repoRootForCheck: root, factCheck: {}, groundingText: '', factCheckVerdict: null, instancesDir: root,
    resolvedMajorityVote: scripted(script, calls), recordModelOutcome: () => {}, waitForLocalAvailability: async () => {},
    buildVerdictPrompt: () => 'VERDICT PROMPT', classifyVote, decideInconclusiveOutcome: () => ({ passThrough: false }),
  };
  return { ctx, run: () => runVoteAndDecide(ctx) };
}

// The lookup history lines written to the task (each one begins with the lookup prefix).
function lookupLines(task) {
  return JSON.stringify(task).match(/review-claim-lookup name=[^"]*/g) || [];
}

test('a declaration found takes exactly one new vote whose prompt names the file and line before the question', async () => {
  const root = repoWithThing();
  const calls = [];
  const { run } = runWith([[FOUND, APPROVE, APPROVE], [APPROVE]], calls, root);
  const result = await run();
  assert.equal(calls.length, 2);
  const prompt = calls[1].prompt;
  assert.ok(prompt.indexOf('src/thing.js line 1') >= 0);
  assert.ok(prompt.indexOf('src/thing.js line 1') < prompt.indexOf('VERDICT PROMPT'));
  assert.equal(result.verdict, 'approved');
});

test('a declaration found writes exactly one lookup history line naming file, name and result', async () => {
  const root = repoWithThing();
  const calls = [];
  const { ctx, run } = runWith([[FOUND, APPROVE, APPROVE], [APPROVE]], calls, root);
  await run();
  assert.deepEqual(lookupLines(ctx.task), ['review-claim-lookup name=realThing file=src/thing.js status=found line=1 kind=function']);
});

test('a claim that stands keeps the single vote and counts the REJECT', async () => {
  const root = repoWithThing();
  const calls = [];
  const { ctx, run } = runWith([[STANDS, OTHER, APPROVE]], calls, root);
  const result = await run();
  assert.equal(calls.length, 1);
  assert.equal(result.verdict, 'blocked');
  assert.deepEqual(lookupLines(ctx.task), ['review-claim-lookup name=missingThing file=src/thing.js status=not-found']);
});

test('a repeat of a found claim ends the review as review-inconclusive', async () => {
  const root = repoWithThing();
  const calls = [];
  const { run } = runWith([[FOUND, APPROVE, APPROVE], [FOUND]], calls, root);
  await assert.rejects(run(), /review-inconclusive/);
  assert.equal(calls.length, 2);
});

test('a lookup that cannot read its file makes no client call and does not throw', async () => {
  const root = repoWithThing();
  const calls = [];
  const { ctx, run } = runWith([[UNREADABLE, APPROVE, APPROVE]], calls, root);
  const result = await run();
  assert.equal(calls.length, 1);
  assert.equal(result.verdict, 'approved');
  assert.deepEqual(lookupLines(ctx.task), ['review-claim-lookup name=gone file=src/absent.js status=unreadable']);
});

test('a second absence claim after a declaration is found ends the review as review-inconclusive without a third call', async () => {
  const root = repoWithThing();
  const calls = [];
  const { run } = runWith([[FOUND, APPROVE, APPROVE], [FOUND]], calls, root);
  await assert.rejects(run(), /review-inconclusive: the new vote after an absence claim again named an absence claim/);
  assert.equal(calls.length, 2);
});

test('a claim in the post-declaration vote that stands writes its own lookup line and is counted', async () => {
  const root = repoWithThing();
  const calls = [];
  const { ctx, run } = runWith([[FOUND, APPROVE, APPROVE], [STANDS]], calls, root);
  const result = await run();
  assert.equal(calls.length, 2);
  assert.equal(result.verdict, 'approved');
  assert.deepEqual(lookupLines(ctx.task), [
    'review-claim-lookup name=realThing file=src/thing.js status=found line=1 kind=function',
    'review-claim-lookup name=missingThing file=src/thing.js status=not-found',
  ]);
});
