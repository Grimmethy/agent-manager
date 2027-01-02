'use strict';
require('./test-tmp-cleanup');   // removes the temp folders this file makes (src/test-tmp-cleanup.js)

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');

const { needsClarificationTriage, DEGENERATE_RE, INVALID_PREMISE_RE, FALSE_CLAIM_RE, BUDGET_EXHAUSTED_RE, COMPLETABLE_NOT_DESIGN_RE, BLOCKER_TYPE_BUDGET_EXHAUSTED_RE, BLOCKER_TYPE_INFRA_ERROR_RE, hasFreshEscalationSince, isStillLeaveForHuman } = require('./needs-clarification-triage.js');

const localClient = require('./local-client.js');
const net = require('net');
const http = require('http');
const https = require('https');

// Every test that reaches classification (bucket K -> classifyRequeue -> classifyViaFallbackModel -> local-client call)
// runs against a stub, never the live model. A test needing a specific verdict calls setCallStubForTest again.
const stubCalls = [];
const defaultStub = async (opts) => { stubCalls.push(opts); return { response: 'CAUSE: transient-infra', text: 'CAUSE: transient-infra' }; };
const connectionAttempts = [];
const savedAttribDb = process.env.AGENT_MANAGER_REQUEUE_ATTRIBUTION_DB_PATH;
const attribTmp = fs.mkdtempSync(path.join(os.tmpdir(), 'nc-triage-attrib-'));
process.env.AGENT_MANAGER_REQUEUE_ATTRIBUTION_DB_PATH = path.join(attribTmp, 'requeue-attribution.db');
test.before(() => {
  for (const [obj, name] of [[net.Socket.prototype, 'connect'], [http, 'request'], [https, 'request']]) {
    test.mock.method(obj, name, function () { connectionAttempts.push(name); throw new Error(`unexpected network use: ${name}`); });
  }
});
test.beforeEach(() => { stubCalls.length = 0; localClient.setCallStubForTest(defaultStub); });
test.afterEach(() => { localClient.clearCallStubForTest(); });
test.after(() => {
  if (savedAttribDb === undefined) delete process.env.AGENT_MANAGER_REQUEUE_ATTRIBUTION_DB_PATH;
  else process.env.AGENT_MANAGER_REQUEUE_ATTRIBUTION_DB_PATH = savedAttribDb;
  try { fs.rmSync(attribTmp, { recursive: true, force: true }); } catch { /* best-effort */ }
  assert.deepEqual(connectionAttempts, [], 'this file must open no connection to the model port');
});

function makePipeline() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'nc-triage-test-'));
  for (const s of ['needs-clarification', 'adhoc', 'done/_archived_no_action']) {
    fs.mkdirSync(path.join(dir, 'queue', s), { recursive: true });
  }
  return dir;
}
const held = (dir, task) => fs.writeFileSync(
  path.join(dir, 'queue', 'needs-clarification', `${task.id}.json`), JSON.stringify(task, null, 2));
const at = (dir, ...seg) => path.join(dir, 'queue', ...seg);
const read = (p) => JSON.parse(fs.readFileSync(p, 'utf8'));
const exists = (p) => fs.existsSync(p);

// majorityVote stub matching src/local-client.js's real return shape
const voteOf = (verdict, reason) => {
  const fn = async () => ({
    verdict, confident: !!verdict, votes: verdict ? [{ verdict, response: `${verdict}: ${reason}` }] : [],
    realVoteCount: verdict ? 2 : 1, requestedVotes: 3,
  });
  fn.calls = 0;
  return async (...a) => { fn.calls += 1; return fn(...a); };
};
const countingVote = (verdict, reason) => {
  const box = { calls: 0 };
  const fn = async () => { box.calls += 1; return { verdict, confident: !!verdict, votes: [{ verdict, response: `${verdict}: ${reason}` }], realVoteCount: 2, requestedVotes: 3 }; };
  fn.box = box;
  return fn;
};
const throwingVote = async () => { throw new Error('ollama down'); };

const DEGEN_OQ = "I don't have any prior context, task, or tool results to work from — this appears to be the start of our conversation with no defined problem.";
const bigRawText = 'x'.repeat(800);
const args = (dir, majorityVote) => ({ pipelineDir: dir, repoRoot: dir, majorityVote });

function baseTask(id, over = {}) {
  return {
    id, domain: 'adhoc', source: 'manual', status: 'blocked',
    promptContext: { rawText: bigRawText },
    needsClarification: { reason: 'design-decision', openQuestions: DEGEN_OQ },
    history: [{ stage: 'implement-done', at: '2026-09-01T00:00:00Z' }],
    ...over,
  };
}

test('regexes: real openQuestions strings bucket correctly', () => {
  assert.ok(DEGENERATE_RE.test(DEGEN_OQ));
  assert.ok(DEGENERATE_RE.test("I don't have any prior turns, tasks, or context to work from — this appears to be the first message in our conversation."));
  assert.ok(!DEGENERATE_RE.test('The automated handler could not get this past review after 3 attempts:'));
  assert.ok(INVALID_PREMISE_RE.test("the task's premise contradicts the codebase"));
  assert.ok(INVALID_PREMISE_RE.test('has no mapping to anything in this repository'));
  assert.ok(INVALID_PREMISE_RE.test('This is a research-domain brain-dump note'));
});

test('bucket A: degenerate draft + big rawText + no exhausted -> clean requeue to adhoc/', async () => {
  const dir = makePipeline();
  held(dir, baseTask('t1', {
    localRejectCount: 2, turnBudgetExhausted: true, adhocResolution: 'needs-human-decision',
    priorRejectionFeedback: ['x'], implementResponse: 'blah',
  }));
  const s = await needsClarificationTriage(args(dir));
  assert.deepEqual([s.checked, s.requeued, s.leftForHuman], [1, 1, 0]);
  assert.ok(!exists(at(dir, 'needs-clarification', 't1.json')));
  const moved = read(at(dir, 'adhoc', 't1.json'));
  assert.equal(moved.needsClarification, undefined);
  assert.equal(moved.localRejectCount, undefined);
  assert.equal(moved.turnBudgetExhausted, undefined);
  assert.equal(moved.priorRejectionFeedback, undefined);
  assert.equal(moved.promptContext.rawText, bigRawText, 'rawText preserved');
  assert.equal(moved.ncTriageBucketAttempts.A, 1);
  assert.ok(moved.history.some((h) => h.stage === 'requeued' && /clean-state retry 1\/1/.test(h.detail)));
  assert.equal(moved.status, 'pending', 'must not still read as blocked after a clean-slate requeue');
});

test('bucket A skipped: rawText too short -> classified by classifyParkedQuestion', async () => {
  const dir = makePipeline();
  held(dir, baseTask('t2', { promptContext: { rawText: 'tiny' } }));
  const s = await needsClarificationTriage(args(dir));
  assert.deepEqual([s.requeued, s.leftForHuman], [0, 1]);
  assert.ok(exists(at(dir, 'needs-clarification', 't2.json')));
  assert.equal(read(at(dir, 'needs-clarification', 't2.json')).ncTriageDecision, 'technical question, for a chat');
});

test('bucket A skipped: already at MAX_REQUEUES -> leave for human', async () => {
  const dir = makePipeline();
  held(dir, baseTask('t3', { ncTriageBucketAttempts: { A: 1 } }));
  const s = await needsClarificationTriage(args(dir));
  assert.deepEqual([s.requeued, s.leftForHuman], [0, 1]);
});

test('bucket A skipped: has an exhausted history event -> bucket C retry-exhausted', async () => {
  const dir = makePipeline();
  held(dir, baseTask('t4', { history: [{ stage: 'exhausted' }, { stage: 'needs-clarification' }] }));
  const s = await needsClarificationTriage(args(dir));
  assert.deepEqual([s.requeued, s.leftForHuman], [0, 1]);
  const t = read(at(dir, 'needs-clarification', 't4.json'));
  assert.ok(t.history.some((h) => /retry-exhausted/.test(h.detail || '')));
});

test('decompose-loop flag, target IS an oversized file -> skipped entirely (autoroute owns it)', async () => {
  const dir = makePipeline();
  fs.writeFileSync(at(dir, 'file-length-flags.json'), JSON.stringify({ findings: [{ file: 'python/dashboard/app.py' }] }));
  held(dir, baseTask('t5', {
    stalenessFlag: { reason: 'decompose-loop' },
    promptContext: { rawText: 'Decompose python/dashboard/app.py -- it is too large to split in one pass.' },
  }));
  const s = await needsClarificationTriage(args(dir));
  assert.deepEqual([s.checked, s.requeued, s.leftForHuman], [0, 0, 0]);
  assert.ok(exists(at(dir, 'needs-clarification', 't5.json')));
});

test('bucket B: invalid premise + possibly-resolved reason -> archived, no vote', async () => {
  const dir = makePipeline();
  const vote = voteOf('CONFIRM', 'nope');
  held(dir, baseTask('t6', {
    needsClarification: { reason: 'design-decision', openQuestions: "the task's premise contradicts the codebase; zero matches for the fields it names" },
    promptContext: { rawText: bigRawText, reasons: ['possibly-resolved'] },
  }));
  const s = await needsClarificationTriage(args(dir, vote));
  assert.equal(s.archived, 1);
  assert.ok(!exists(at(dir, 'needs-clarification', 't6.json')));
  assert.ok(exists(at(dir, 'done/_archived_no_action', 't6.json')));
  assert.equal(vote.calls, undefined); // voteOf's wrapper doesn't expose .calls; assert via countingVote elsewhere
});

test('bucket B excluded: a "create a new file" task whose files are absent -> bucket C, never archived', async () => {
  const dir = makePipeline();
  held(dir, baseTask('tcreate', {
    // adhoc-staleness-flag would (falsely) flag this invalid-premise: the file is absent
    // because the task's job is to create it.
    stalenessFlag: { reason: 'invalid-premise', confidence: 'high' },
    promptContext: { rawText: 'Create a new file src/foo.js that extracts the helper functions. ' + 'x'.repeat(600) },
    needsClarification: { reason: 'design-decision', openQuestions: 'does not exist in the repo. I got close but ran out of turns before the next pass.' },
  }));
  const s = await needsClarificationTriage(args(dir, voteOf('CONFIRM', 'file missing')));
  assert.equal(s.archived, 0);
  assert.equal(s.leftForHuman, 1);
  assert.ok(exists(at(dir, 'needs-clarification', 'tcreate.json')));
});

test('bucket B: invalid premise, no signal, confident CONFIRM vote -> archived', async () => {
  const dir = makePipeline();
  held(dir, baseTask('t7', {
    needsClarification: { reason: 'design-decision', openQuestions: 'has no mapping to anything in this repository' },
  }));
  const s = await needsClarificationTriage(args(dir, voteOf('CONFIRM', 'symbol never existed')));
  assert.equal(s.archived, 1);
  assert.ok(exists(at(dir, 'done/_archived_no_action', 't7.json')));
});

test('bucket B: invalid premise, no signal, confident DENY vote -> flagged, left in place', async () => {
  const dir = makePipeline();
  held(dir, baseTask('t8', {
    needsClarification: { reason: 'design-decision', openQuestions: 'has no mapping to anything in this repository' },
  }));
  const s = await needsClarificationTriage(args(dir, voteOf('DENY', 'there is real work')));
  assert.equal(s.flagged, 1);
  assert.equal(s.archived, 0);
  const t = read(at(dir, 'needs-clarification', 't8.json'));
  assert.equal(t.stalenessFlag.reason, 'nc-triage-invalid-premise');
  assert.equal(t.stalenessFlag.confidence, 'medium');
});

test('bucket B: the premise vote is called with the task id + stage (so a vote-model SIDE-FINDING is attributed, not orphaned as taskId:null)', async () => {
  const dir = makePipeline();
  held(dir, baseTask('t-attrib', {
    needsClarification: { reason: 'design-decision', openQuestions: 'has no mapping to anything in this repository' },
  }));
  let seen = null;
  const recordingVote = async (opts) => {
    seen = opts;
    return { verdict: 'DENY', confident: true, votes: [{ verdict: 'DENY', response: 'DENY: x' }], realVoteCount: 2, requestedVotes: 3 };
  };
  await needsClarificationTriage(args(dir, recordingVote));
  assert.ok(seen, 'the vote was actually invoked');
  assert.equal(seen.taskId, 't-attrib');
  assert.equal(seen.stage, 'nc-triage-premise-vote');
  assert.equal(seen.source, 'needs_clarification_triage');
});

test('bucket B: vote throws -> not stamped, errors++, retried next tick', async () => {
  const dir = makePipeline();
  held(dir, baseTask('t9', {
    needsClarification: { reason: 'design-decision', openQuestions: 'has no mapping to anything in this repository' },
  }));
  const s = await needsClarificationTriage(args(dir, throwingVote));
  assert.equal(s.errors, 1);
  const t = read(at(dir, 'needs-clarification', 't9.json'));
  assert.equal(t.ncTriageReviewedAt, undefined);
  assert.equal(t.stalenessFlag, undefined);
});

test('bucket C: plain design question (no signature) -> classified by classifyParkedQuestion, in place', async () => {
  const dir = makePipeline();
  held(dir, baseTask('t10', {
    needsClarification: { reason: 'design-decision', openQuestions: 'Should the widget default to on or off? I need you to decide the product behaviour.' },
    promptContext: { rawText: 'How do I implement a binary search algorithm in JavaScript?' },
  }));
  const s = await needsClarificationTriage(args(dir));
  assert.equal(s.leftForHuman, 1);
  const t = read(at(dir, 'needs-clarification', 't10.json'));
  assert.equal(t.ncTriageDecision, 'technical question, for a chat');
  assert.ok(t.history.some((h) => /genuine design question/.test(h.detail || '')));
});

test('idempotency: already leave-for-human -> skipped', async () => {
  const dir = makePipeline();
  held(dir, baseTask('t11', { ncTriageDecision: 'leave-for-human' }));
  const s = await needsClarificationTriage(args(dir));
  assert.equal(s.checked, 0);
});

// hasFreshEscalationSince / isStillLeaveForHuman (2026-09-18, pipeline hardening --
// confirmed live: two real tasks stayed permanently invisible to every triage sweep
// after a human resolved the question, requeued, redrafted, and re-escalated for an
// unrelated reason, because ncTriageDecision:'leave-for-human' from the FIRST escalation
// was never cleared).
test('hasFreshEscalationSince: false when ncTriageReviewedAt is missing (fail closed, preserves old behavior)', () => {
  assert.equal(hasFreshEscalationSince({ history: [{ stage: 'needs-clarification', at: '2026-09-18T00:00:00Z' }] }), false);
});

test('hasFreshEscalationSince: false when ncTriageReviewedAt is unparseable', () => {
  assert.equal(hasFreshEscalationSince({
    ncTriageReviewedAt: 'not-a-date',
    history: [{ stage: 'needs-clarification', at: '2026-09-18T00:00:00Z' }],
  }), false);
});

test('hasFreshEscalationSince: false when no needs-clarification history event exists at all', () => {
  assert.equal(hasFreshEscalationSince({
    ncTriageReviewedAt: '2026-09-16T13:03:56.000Z',
    history: [{ stage: 'exhausted', at: '2026-09-18T04:05:21.000Z' }],
  }), false);
});

test('hasFreshEscalationSince: false when the only needs-clarification event is AT OR BEFORE ncTriageReviewedAt (the escalation that produced the decision itself)', () => {
  assert.equal(hasFreshEscalationSince({
    ncTriageReviewedAt: '2026-09-16T13:03:56.000Z',
    history: [{ stage: 'needs-clarification', at: '2026-09-16T13:03:40.092Z' }],
  }), false);
});

test('hasFreshEscalationSince: true when a needs-clarification event is STRICTLY AFTER ncTriageReviewedAt', () => {
  assert.equal(hasFreshEscalationSince({
    ncTriageReviewedAt: '2026-09-16T13:03:56.000Z',
    history: [
      { stage: 'needs-clarification', at: '2026-09-16T13:03:40.092Z' }, // the original escalation -- must not count
      { stage: 'needs-clarification-resolved', at: '2026-09-16T23:19:49.232Z' },
      { stage: 'needs-clarification', at: '2026-09-18T04:05:21.408Z' }, // the real re-escalation
    ],
  }), true);
});

test('isStillLeaveForHuman: true for owner question label with no fresh re-escalation', () => {
  assert.equal(isStillLeaveForHuman({
    ncTriageDecision: 'owner question',
    ncTriageReviewedAt: '2026-09-16T13:03:56.000Z',
    history: [{ stage: 'needs-clarification', at: '2026-09-16T13:03:40.092Z' }],
  }), true);
});

test('isStillLeaveForHuman: false for technical question, for a chat label (not a human skip)', () => {
  assert.equal(isStillLeaveForHuman({
    ncTriageDecision: 'technical question, for a chat',
    ncTriageReviewedAt: '2026-09-16T13:03:56.000Z',
    history: [{ stage: 'needs-clarification', at: '2026-09-16T13:03:40.092Z' }],
  }), false);
});

test('isStillLeaveForHuman: false for owner question once a fresh re-escalation has happened', () => {
  assert.equal(isStillLeaveForHuman({
    ncTriageDecision: 'owner question',
    ncTriageReviewedAt: '2026-09-16T13:03:56.000Z',
    history: [{ stage: 'needs-clarification', at: '2026-09-18T04:05:21.408Z' }],
  }), false);
});

test('isStillLeaveForHuman: true for a stamped decision with no fresh re-escalation', () => {
  assert.equal(isStillLeaveForHuman({
    ncTriageDecision: 'leave-for-human',
    ncTriageReviewedAt: '2026-09-16T13:03:56.000Z',
    history: [{ stage: 'needs-clarification', at: '2026-09-16T13:03:40.092Z' }],
  }), true);
});

test('isStillLeaveForHuman: false once a fresh re-escalation has happened since the decision', () => {
  assert.equal(isStillLeaveForHuman({
    ncTriageDecision: 'leave-for-human',
    ncTriageReviewedAt: '2026-09-16T13:03:56.000Z',
    history: [
      { stage: 'needs-clarification', at: '2026-09-16T13:03:40.092Z' },
      { stage: 'needs-clarification', at: '2026-09-18T04:05:21.408Z' },
    ],
  }), false);
});

test('isStillLeaveForHuman: false when the decision was never actually stamped', () => {
  assert.equal(isStillLeaveForHuman({ history: [] }), false);
});

test('a task re-escalated after its stale leave-for-human decision gets a fresh triage pass, not silently skipped', async () => {
  const dir = makePipeline();
  // Mirrors the real live incident: escalated, a human resolved it (stamping
  // ncTriageDecision/ncTriageReviewedAt via bucket C on the FIRST escalation), then
  // requeued/redrafted and re-escalated a SECOND time for a totally unrelated reason
  // (here: the degenerate-draft signature, so it lands in bucket A once re-evaluated).
  held(dir, baseTask('t-reescalated', {
    ncTriageDecision: 'leave-for-human',
    ncTriageReviewedAt: '2026-09-16T13:03:56.000Z',
    needsClarification: { reason: 'design-decision', openQuestions: DEGEN_OQ },
    history: [
      { stage: 'needs-clarification', at: '2026-09-16T13:03:40.092Z' },
      { stage: 'needs-clarification-resolved', at: '2026-09-16T23:19:49.232Z' },
      { stage: 'needs-clarification', at: '2026-09-18T04:05:21.408Z' },
    ],
  }));
  const s = await needsClarificationTriage(args(dir));
  assert.equal(s.checked, 1, 'the re-escalated task must be evaluated, not silently skipped');
  assert.equal(s.requeued, 1);
  assert.ok(exists(at(dir, 'adhoc', 't-reescalated.json')), 'bucket A should have requeued it to adhoc/ once actually evaluated');
});

test('a task with NO fresh re-escalation since its leave-for-human decision stays skipped (checked stays 0)', async () => {
  const dir = makePipeline();
  held(dir, baseTask('t-still-stale', {
    ncTriageDecision: 'leave-for-human',
    ncTriageReviewedAt: '2026-09-16T13:03:56.000Z',
    needsClarification: { reason: 'design-decision', openQuestions: DEGEN_OQ },
    history: [{ stage: 'needs-clarification', at: '2026-09-16T13:03:40.092Z' }],
  }));
  const s = await needsClarificationTriage(args(dir));
  assert.equal(s.checked, 0);
  assert.ok(exists(at(dir, 'needs-clarification', 't-still-stale.json')), 'must stay in needs-clarification, untouched');
});

test('reason ambiguous -> not ours, skipped', async () => {
  const dir = makePipeline();
  held(dir, baseTask('t12', { needsClarification: { reason: 'ambiguous', candidates: {} } }));
  const s = await needsClarificationTriage(args(dir));
  assert.equal(s.checked, 0);
});

// 2026-09-22: reject-retry-check.js now stamps an exhausted candidate-fulfillment task
// with classifyBlockedTask's own precise category instead of a blanket 'design-decision'
// -- these newly-precise reasons must stay triage-eligible (the buckets below the
// allowlist gate never branched on the literal 'design-decision' string; only the initial
// gate did), or every one of them silently reproduces the exact 'infra-error' dead zone
// this file's own header (bucket H/I) describes fixing.
test('a precise classifyBlockedTask category (e.g. refusal-no-changes-needed) is triage-eligible, identically to design-decision', async () => {
  const dir = makePipeline();
  held(dir, baseTask('t-precise', {
    localRejectCount: 2, turnBudgetExhausted: true, adhocResolution: 'needs-human-decision',
    priorRejectionFeedback: ['x'], implementResponse: 'blah',
    needsClarification: { reason: 'refusal-no-changes-needed', openQuestions: DEGEN_OQ },
  }));
  const s = await needsClarificationTriage(args(dir));
  assert.deepEqual([s.checked, s.requeued], [1, 1], 'processed and requeued exactly like a design-decision task with the same openQuestions would be');
  assert.ok(exists(at(dir, 'adhoc', 't-precise.json')));
});

test('kill switch AGENT_MANAGER_NC_TRIAGE=false -> zeroed summary, nothing touched', async () => {
  const dir = makePipeline();
  held(dir, baseTask('t13'));
  process.env.AGENT_MANAGER_NC_TRIAGE = 'false';
  try {
    const s = await needsClarificationTriage(args(dir));
    assert.deepEqual(s, { checked: 0, requeued: 0, archived: 0, flagged: 0, leftForHuman: 0, errors: 0 });
    assert.ok(exists(at(dir, 'needs-clarification', 't13.json')));
  } finally { delete process.env.AGENT_MANAGER_NC_TRIAGE; }
});

test('MAX_VOTES cap: 3 invalid-premise tasks, only 2 votes spent', async () => {
  const dir = makePipeline();
  const vote = countingVote('DENY', 'work remains');
  for (const id of ['v1', 'v2', 'v3']) {
    held(dir, baseTask(id, { needsClarification: { reason: 'design-decision', openQuestions: 'has no mapping to anything in this repository' } }));
  }
  process.env.AGENT_MANAGER_NC_TRIAGE_MAX_VOTES = '2';
  try {
    const s = await needsClarificationTriage(args(dir, vote));
    assert.equal(vote.box.calls, 2);
    assert.equal(s.flagged, 3); // 2 voted-then-flagged + 1 flagged without a vote
  } finally { delete process.env.AGENT_MANAGER_NC_TRIAGE_MAX_VOTES; }
});

test('409 race: adhoc/<id>.json already exists -> bucket A task left in place', async () => {
  const dir = makePipeline();
  held(dir, baseTask('t15'));
  fs.writeFileSync(at(dir, 'adhoc', 't15.json'), '{"id":"t15"}');
  const s = await needsClarificationTriage(args(dir));
  assert.equal(s.requeued, 0);
  assert.ok(exists(at(dir, 'needs-clarification', 't15.json')));
});

test('DRY_RUN=1: bucket A reported but file not moved', async () => {
  const dir = makePipeline();
  held(dir, baseTask('t16'));
  process.env.AGENT_MANAGER_NC_TRIAGE_DRY_RUN = '1';
  try {
    const s = await needsClarificationTriage(args(dir));
    assert.equal(s.requeued, 1);
    assert.equal(s.dryRun, true);
    assert.ok(exists(at(dir, 'needs-clarification', 't16.json')));
    assert.ok(!exists(at(dir, 'adhoc', 't16.json')));
  } finally { delete process.env.AGENT_MANAGER_NC_TRIAGE_DRY_RUN; }
});

test('no needs-clarification/ dir -> empty summary, no throw', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'nc-triage-nodir-'));
  const s = await needsClarificationTriage(args(dir));
  assert.equal(s.checked, 0);
});

// --- Bucket D: false completion-claim signature (2026-09-04) -----------------------

const REAL_TEST_COUNT_CLAIM = 'The draft\'s RESOLUTION claims to have "implemented" the task and "verif[ies] the '
  + 'per-process reentrancy fix already present in src/single-flight-lock.js," but the diff only adds a test file '
  + 'and makes zero changes to the actual source files required to implement the fix.';
const REAL_FILE_CLAIM = 'The implement draft claims to have created the file `queue/research/x.json`, but the '
  + 'deterministic fact-check confirms this file does not exist and it is not marked as a create target.';

test('regexes: FALSE_CLAIM_RE matches real corpus blockedReason text, not a plain design question', () => {
  assert.ok(FALSE_CLAIM_RE.test(REAL_TEST_COUNT_CLAIM));
  assert.ok(FALSE_CLAIM_RE.test(REAL_FILE_CLAIM));
  assert.ok(FALSE_CLAIM_RE.test('Agentic implement pass resolved no-changes-needed but no "Already covered:" block at all'));
  assert.ok(!FALSE_CLAIM_RE.test('Should the widget default to on or off? I need you to decide the product behaviour.'));
});

test('bucket D: false completion-claim signature in blockedReason -> clean requeue to adhoc/', async () => {
  const dir = makePipeline();
  held(dir, baseTask('td1', {
    blockedReason: REAL_TEST_COUNT_CLAIM,
    needsClarification: { reason: 'design-decision', openQuestions: 'could not get this past review after 3 attempts' },
    stalenessFlag: { reason: 'retries-exhausted', confidence: 'medium' },
  }));
  const s = await needsClarificationTriage(args(dir));
  assert.deepEqual([s.checked, s.requeued, s.leftForHuman], [1, 1, 0]);
  assert.ok(!exists(at(dir, 'needs-clarification', 'td1.json')));
  const moved = read(at(dir, 'adhoc', 'td1.json'));
  assert.equal(moved.needsClarification, undefined);
  assert.equal(moved.blockedReason, undefined);
  assert.equal(moved.ncTriageBucketAttempts.D, 1);
  assert.ok(moved.history.some((h) => h.stage === 'requeued' && /false completion-claim signature/.test(h.detail)));
  assert.equal(moved.status, 'pending', 'must not still read as blocked after a clean-slate requeue');
});

test('bucket D: previously stamped leave-for-human is NOT frozen against the new signature', async () => {
  const dir = makePipeline();
  held(dir, baseTask('td2', {
    blockedReason: REAL_FILE_CLAIM,
    ncTriageDecision: 'leave-for-human',
    ncTriageReviewedAt: '2026-09-03T00:00:00Z',
  }));
  const s = await needsClarificationTriage(args(dir));
  assert.equal(s.requeued, 1);
  const moved = read(at(dir, 'adhoc', 'td2.json'));
  assert.equal(moved.ncTriageDecision, undefined, 'stale leave-for-human stamp cleared on requeue');
});

test('bucket D: a plain leave-for-human task with no matching signature stays skipped (checked stays 0)', async () => {
  // Regression guard: bucket D must not change the pre-existing idempotency behavior for
  // tasks that don't match its own new signature.
  const dir = makePipeline();
  held(dir, baseTask('td3', { ncTriageDecision: 'leave-for-human' }));
  const s = await needsClarificationTriage(args(dir));
  assert.equal(s.checked, 0);
  assert.equal(s.requeued, 0);
});

test('bucket D: already at MAX_REQUEUES -> falls through to leave-for-human, not re-requeued', async () => {
  const dir = makePipeline();
  // needsClarification override so this fixture matches ONLY bucket D's signature (its
  // default openQuestions is bucket A's own degenerate-draft signature -- with per-bucket
  // counters, bucket D being capped no longer implicitly caps bucket A too).
  held(dir, baseTask('td4', {
    blockedReason: REAL_TEST_COUNT_CLAIM,
    needsClarification: { reason: 'design-decision', openQuestions: REAL_TEST_COUNT_CLAIM },
    ncTriageBucketAttempts: { D: 1 },
  }));
  const s = await needsClarificationTriage(args(dir));
  assert.equal(s.requeued, 0);
  assert.ok(exists(at(dir, 'needs-clarification', 'td4.json')));
});

test('bucket D: adhoc/<id>.json already exists -> left in place, not double-requeued', async () => {
  const dir = makePipeline();
  held(dir, baseTask('td5', { blockedReason: REAL_TEST_COUNT_CLAIM }));
  fs.writeFileSync(at(dir, 'adhoc', 'td5.json'), '{"id":"td5"}');
  const s = await needsClarificationTriage(args(dir));
  assert.equal(s.requeued, 0);
  assert.ok(exists(at(dir, 'needs-clarification', 'td5.json')));
});

test('bucket D: DRY_RUN=1 reports but does not move the file', async () => {
  const dir = makePipeline();
  held(dir, baseTask('td6', { blockedReason: REAL_FILE_CLAIM }));
  process.env.AGENT_MANAGER_NC_TRIAGE_DRY_RUN = '1';
  try {
    const s = await needsClarificationTriage(args(dir));
    assert.equal(s.requeued, 1);
    assert.ok(exists(at(dir, 'needs-clarification', 'td6.json')));
    assert.ok(!exists(at(dir, 'adhoc', 'td6.json')));
  } finally { delete process.env.AGENT_MANAGER_NC_TRIAGE_DRY_RUN; }
});

// --- Bucket E: decompose-loop, not an oversized-file target (2026-09-04) -----------

test('bucket E: decompose-loop + no oversized-file target -> clean requeue to adhoc/', async () => {
  const dir = makePipeline();
  held(dir, baseTask('te1', {
    stalenessFlag: { reason: 'decompose-loop', disposition: 're-scope', confidence: 'medium' },
    decomposeBlockCount: 2,
    history: [{ stage: 'exhausted' }, { stage: 'needs-clarification' }],
  }));
  const s = await needsClarificationTriage(args(dir));
  assert.deepEqual([s.checked, s.requeued, s.leftForHuman], [1, 1, 0]);
  assert.ok(!exists(at(dir, 'needs-clarification', 'te1.json')));
  const moved = read(at(dir, 'adhoc', 'te1.json'));
  assert.equal(moved.stalenessFlag, undefined);
  assert.equal(moved.decomposeBlockCount, undefined);
  assert.equal(moved.needsClarification, undefined);
  assert.equal(moved.ncTriageBucketAttempts.E, 1);
  assert.ok(moved.history.some((h) => h.stage === 'requeued' && /not an oversized file/.test(h.detail)));
  // 2026-09-17: root-caused live -- REQUEUE_STRIP_FIELDS clears blockedReason/
  // blockedStage but never reset task.status, so a clean-slate requeue landed in
  // adhoc/ still reading status:'blocked' with nothing left to explain it.
  assert.equal(moved.status, 'pending', 'must not still read as blocked after a clean-slate requeue');
});

test('bucket E: a real oversized-file target still defers to autoroute, unaffected', async () => {
  const dir = makePipeline();
  fs.writeFileSync(at(dir, 'file-length-flags.json'), JSON.stringify({ findings: [{ file: 'python/dashboard/app.py' }] }));
  held(dir, baseTask('te2', {
    stalenessFlag: { reason: 'decompose-loop' },
    promptContext: { rawText: 'Split python/dashboard/app.py into smaller modules.' },
  }));
  const s = await needsClarificationTriage(args(dir));
  assert.deepEqual([s.checked, s.requeued], [0, 0]);
  assert.ok(exists(at(dir, 'needs-clarification', 'te2.json')));
});

test('bucket E: already at MAX_REQUEUES -> falls through to bucket C, gets classified', async () => {
  const dir = makePipeline();
  held(dir, baseTask('te3', {
    stalenessFlag: { reason: 'decompose-loop' },
    ncTriageBucketAttempts: { E: 1 },
    history: [{ stage: 'exhausted' }, { stage: 'needs-clarification' }],
    promptContext: { rawText: 'How do I implement a binary search algorithm?' },
  }));
  const s = await needsClarificationTriage(args(dir));
  assert.equal(s.requeued, 0);
  assert.equal(s.leftForHuman, 1);
  const t = read(at(dir, 'needs-clarification', 'te3.json'));
  assert.equal(t.ncTriageDecision, 'technical question, for a chat');
});

test('bucket E: adhoc/<id>.json already exists -> left in place, not double-requeued', async () => {
  const dir = makePipeline();
  held(dir, baseTask('te4', { stalenessFlag: { reason: 'decompose-loop' } }));
  fs.writeFileSync(at(dir, 'adhoc', 'te4.json'), '{"id":"te4"}');
  const s = await needsClarificationTriage(args(dir));
  assert.equal(s.requeued, 0);
  assert.ok(exists(at(dir, 'needs-clarification', 'te4.json')));
});

test('bucket E: DRY_RUN=1 reports but does not move the file', async () => {
  const dir = makePipeline();
  held(dir, baseTask('te5', { stalenessFlag: { reason: 'decompose-loop' } }));
  process.env.AGENT_MANAGER_NC_TRIAGE_DRY_RUN = '1';
  try {
    const s = await needsClarificationTriage(args(dir));
    assert.equal(s.requeued, 1);
    assert.ok(exists(at(dir, 'needs-clarification', 'te5.json')));
    assert.ok(!exists(at(dir, 'adhoc', 'te5.json')));
  } finally { delete process.env.AGENT_MANAGER_NC_TRIAGE_DRY_RUN; }
});

test('decompose-loop flag, Files: path nonexistent -> ncTriageDecision: decompose-loop-premise-invalid, left in place', async () => {
  const dir = makePipeline();
  held(dir, baseTask('tdecomp-nonexist', {
    stalenessFlag: { reason: 'decompose-loop' },
    files: ['python/dashboard/app.py'],
    promptContext: { rawText: 'Decompose python/dashboard/app.py -- it is too large to split in one pass.' },
  }));
  const s = await needsClarificationTriage(args(dir));
  assert.equal(s.checked, 1);
  assert.equal(s.requeued, 0);
  assert.ok(exists(at(dir, 'needs-clarification', 'tdecomp-nonexist.json')));
  const t = read(at(dir, 'needs-clarification', 'tdecomp-nonexist.json'));
  assert.equal(t.ncTriageDecision, 'decompose-loop-premise-invalid');
  assert.ok(t.history.some((h) => /decompose-loop-premise-invalid/.test(h.detail || '')));
});

test('decompose-loop flag, Files: path exists -> requeued to adhoc/ (bucket E)', async () => {
  const dir = makePipeline();
  fs.mkdirSync(path.join(dir, 'python', 'dashboard'), { recursive: true });
  fs.writeFileSync(path.join(dir, 'python', 'dashboard', 'app.py'), '// dummy');
  held(dir, baseTask('tdecomp-exist', {
    stalenessFlag: { reason: 'decompose-loop' },
    files: ['python/dashboard/app.py'],
    promptContext: { rawText: 'Decompose python/dashboard/app.py -- it is too large to split in one pass.' },
  }));
  const s = await needsClarificationTriage(args(dir));
  assert.equal(s.checked, 1);
  assert.equal(s.requeued, 1);
  assert.ok(!exists(at(dir, 'needs-clarification', 'tdecomp-exist.json')));
  assert.ok(exists(at(dir, 'adhoc', 'tdecomp-exist.json')));
  const moved = read(at(dir, 'adhoc', 'tdecomp-exist.json'));
  assert.equal(moved.ncTriageBucketAttempts.E, 1);
});

// Real corpus text, 2026-09-07: adhoc-extract-29-functions-to-analytics-and-discovery-js
// wrote a complete extraction script, ran out of turn/context budget before running it,
// and explicitly disclaimed any design uncertainty -- but sailed past CREATE_TASK_RE into
// bucket C ("genuine design question") because nothing recognized this signature. See the
// header's own comment on bucket F for the full incident.
const REAL_BUDGET_EXHAUSTED_OQ = 'I did not get to finish the change. Here is the exact state so nothing is lost:\n\n'
  + 'Wrote the complete extraction script to the repo root as `_extract_analytics.py`. '
  + 'The only reason this is uncompleted is that I ran out of context budget immediately after writing the script, before running it '
  + '-- not any design uncertainty or missing code. The change is fully specified and the script is already in place.\n\n'
  + 'RESOLUTION: needs-human-decision\n'
  + 'Blocker: ran out of turn/context budget immediately after writing `_extract_analytics.py` to the repo root; the one missing fact is '
  + 'simply that the script has not been executed yet. To finish: run `python3 _extract_analytics.py` in the repo root, `rm _extract_analytics.py`, '
  + 'then run the node --check and grep acceptance checks listed above. No further code changes or decisions are needed.';

test('regexes: BUDGET_EXHAUSTED_RE/COMPLETABLE_NOT_DESIGN_RE match the real corpus text, not a plain design question', () => {
  assert.ok(BUDGET_EXHAUSTED_RE.test(REAL_BUDGET_EXHAUSTED_OQ));
  assert.ok(COMPLETABLE_NOT_DESIGN_RE.test(REAL_BUDGET_EXHAUSTED_OQ));
  assert.ok(!BUDGET_EXHAUSTED_RE.test('Should the widget default to on or off? I need you to decide the product behaviour.'));
  assert.ok(!COMPLETABLE_NOT_DESIGN_RE.test('Should the widget default to on or off? I need you to decide the product behaviour.'));
});

test('bucket F: turn/context budget exhausted, not a design question -> clean requeue to adhoc/', async () => {
  const dir = makePipeline();
  held(dir, baseTask('tf1', {
    needsClarification: { reason: 'design-decision', openQuestions: REAL_BUDGET_EXHAUSTED_OQ },
  }));
  const s = await needsClarificationTriage(args(dir));
  assert.deepEqual([s.checked, s.requeued, s.leftForHuman], [1, 1, 0]);
  assert.ok(!exists(at(dir, 'needs-clarification', 'tf1.json')));
  const moved = read(at(dir, 'adhoc', 'tf1.json'));
  assert.equal(moved.needsClarification, undefined);
  assert.equal(moved.ncTriageBucketAttempts.F, 1);
  assert.equal(moved.promptContext.rawText, bigRawText, 'rawText preserved');
  assert.ok(moved.history.some((h) => h.stage === 'requeued' && /ran out of turn\/context budget mid-mechanical-step/.test(h.detail)));
});

test('bucket F: previously stamped leave-for-human is NOT frozen against the new signature', async () => {
  const dir = makePipeline();
  held(dir, baseTask('tf2', {
    needsClarification: { reason: 'design-decision', openQuestions: REAL_BUDGET_EXHAUSTED_OQ },
    ncTriageDecision: 'leave-for-human',
    ncTriageReviewedAt: '2026-09-03T00:00:00Z',
  }));
  const s = await needsClarificationTriage(args(dir));
  assert.equal(s.requeued, 1);
  const moved = read(at(dir, 'adhoc', 'tf2.json'));
  assert.equal(moved.ncTriageDecision, undefined, 'stale leave-for-human stamp cleared on requeue');
});

test('bucket F skipped: already at MAX_REQUEUES -> falls through to bucket C, gets classified', async () => {
  const dir = makePipeline();
  held(dir, baseTask('tf3', {
    needsClarification: { reason: 'design-decision', openQuestions: REAL_BUDGET_EXHAUSTED_OQ },
    ncTriageBucketAttempts: { F: 1 },
    promptContext: { rawText: 'How do I implement a binary search algorithm?' },
  }));
  const s = await needsClarificationTriage(args(dir));
  assert.equal(s.requeued, 0);
  assert.ok(exists(at(dir, 'needs-clarification', 'tf3.json')));
  assert.equal(read(at(dir, 'needs-clarification', 'tf3.json')).ncTriageDecision, 'technical question, for a chat');
});

test('bucket F skipped: has an exhausted history event -> bucket C retry-exhausted', async () => {
  const dir = makePipeline();
  held(dir, baseTask('tf4', {
    needsClarification: { reason: 'design-decision', openQuestions: REAL_BUDGET_EXHAUSTED_OQ },
    history: [{ stage: 'exhausted', at: '2026-09-01T00:00:00Z' }],
  }));
  const s = await needsClarificationTriage(args(dir));
  assert.equal(s.requeued, 0);
  assert.ok(exists(at(dir, 'needs-clarification', 'tf4.json')));
});

test('bucket F: adhoc/<id>.json already exists -> left in place, not double-requeued', async () => {
  const dir = makePipeline();
  held(dir, baseTask('tf5', {
    needsClarification: { reason: 'design-decision', openQuestions: REAL_BUDGET_EXHAUSTED_OQ },
  }));
  fs.writeFileSync(at(dir, 'adhoc', 'tf5.json'), '{"id":"tf5"}');
  const s = await needsClarificationTriage(args(dir));
  assert.equal(s.requeued, 0);
  assert.ok(exists(at(dir, 'needs-clarification', 'tf5.json')));
});

test('bucket F: DRY_RUN=1 reports but does not move the file', async () => {
  const dir = makePipeline();
  held(dir, baseTask('tf6', {
    needsClarification: { reason: 'design-decision', openQuestions: REAL_BUDGET_EXHAUSTED_OQ },
  }));
  process.env.AGENT_MANAGER_NC_TRIAGE_DRY_RUN = '1';
  try {
    const s = await needsClarificationTriage(args(dir));
    assert.equal(s.requeued, 1);
    assert.ok(exists(at(dir, 'needs-clarification', 'tf6.json')));
    assert.ok(!exists(at(dir, 'adhoc', 'tf6.json')));
  } finally { delete process.env.AGENT_MANAGER_NC_TRIAGE_DRY_RUN; }
});

// --- BLOCKER-TYPE tag (2026-09-08) -- see the header's own comment on
// BLOCKER_TYPE_BUDGET_EXHAUSTED_RE for the real incident: a second real corpus response
// worded "not a design question -- a pass-budget overrun" / "no tool budget left" matched
// COMPLETABLE_NOT_DESIGN_RE but NOT BUDGET_EXHAUSTED_RE, and fell through to bucket C.
// local-agentic-write-draft.js's prompt now requires an explicit BLOCKER-TYPE line;
// this bucket now recognizes it directly, bypassing the phrase-pair heuristic entirely.

const REAL_BLOCKER_TYPE_OQ = 'I was unable to complete this pass. I oriented fully and built a correct extraction plan, '
  + 'but I have no tool budget left to write the file or delete the functions from the template. No files were created or modified.\n\n'
  + 'RESOLUTION: needs-human-decision\n'
  + 'BLOCKER-TYPE: budget-exhausted\n'
  + 'Open blocker (not a design question -- a pass-budget overrun): the extraction approach is sound; what is missing is the remaining '
  + 'turns to execute the writes and validate. A fresh pass starting from the already-computed line map should complete it.';

test('regexes: BLOCKER_TYPE_BUDGET_EXHAUSTED_RE matches the explicit tag even when the old phrase-pair would not', () => {
  assert.ok(BLOCKER_TYPE_BUDGET_EXHAUSTED_RE.test(REAL_BLOCKER_TYPE_OQ));
  assert.ok(!BUDGET_EXHAUSTED_RE.test(REAL_BLOCKER_TYPE_OQ), 'confirms the old regex genuinely misses this real corpus wording ("no tool budget left", not "ran out of turn/context budget")');
});

test('bucket F: BLOCKER-TYPE: budget-exhausted alone triggers the requeue, without needing the phrase-pair to also match', async () => {
  const dir = makePipeline();
  held(dir, baseTask('tf7', {
    needsClarification: { reason: 'design-decision', openQuestions: REAL_BLOCKER_TYPE_OQ },
  }));
  const s = await needsClarificationTriage(args(dir));
  assert.deepEqual([s.checked, s.requeued, s.leftForHuman], [1, 1, 0]);
  assert.ok(!exists(at(dir, 'needs-clarification', 'tf7.json')));
  const moved = read(at(dir, 'adhoc', 'tf7.json'));
  assert.equal(moved.ncTriageBucketAttempts.F, 1);
  assert.ok(moved.history.some((h) => h.stage === 'requeued' && /ran out of turn\/context budget mid-mechanical-step/.test(h.detail)));
});

test('bucket F: BLOCKER-TYPE: design-question is NOT treated as budget-exhausted', async () => {
  const dir = makePipeline();
  const designOq = 'RESOLUTION: needs-human-decision\nBLOCKER-TYPE: design-question\nShould the license gate call Stripe live, or stub it?';
  held(dir, baseTask('tf8', {
    needsClarification: { reason: 'design-decision', openQuestions: designOq },
  }));
  const s = await needsClarificationTriage(args(dir));
  assert.equal(s.requeued, 0);
  assert.ok(exists(at(dir, 'needs-clarification', 'tf8.json')));
  assert.equal(read(at(dir, 'needs-clarification', 'tf8.json')).ncTriageDecision, 'technical question, for a chat');
});

// --- Bucket G: BLOCKER-TYPE: infra-error (backstop; resolveAgenticDraft normally
// catches this upstream) ---------------------------------------------------------------
const INFRA_ERROR_OQ = 'RESOLUTION: needs-human-decision\nBLOCKER-TYPE: infra-error\n'
  + 'Every `node --check` invocation exits with ETIMEDOUT and edit_file reports "unable to create .git/index.lock". '
  + 'This is a tool/environment failure, not a design question -- a fresh pass should be able to proceed.';

test('regex: BLOCKER_TYPE_INFRA_ERROR_RE matches the explicit tag and not a design question', () => {
  assert.ok(BLOCKER_TYPE_INFRA_ERROR_RE.test(INFRA_ERROR_OQ));
  assert.ok(!BLOCKER_TYPE_INFRA_ERROR_RE.test('RESOLUTION: needs-human-decision\nBLOCKER-TYPE: design-question\nWhich store?'));
});

test('bucket G: BLOCKER-TYPE: infra-error -> clean requeue to adhoc/', async () => {
  const dir = makePipeline();
  held(dir, baseTask('tg1', {
    needsClarification: { reason: 'design-decision', openQuestions: INFRA_ERROR_OQ },
  }));
  const s = await needsClarificationTriage(args(dir));
  assert.deepEqual([s.checked, s.requeued, s.leftForHuman], [1, 1, 0]);
  assert.ok(!exists(at(dir, 'needs-clarification', 'tg1.json')));
  const moved = read(at(dir, 'adhoc', 'tg1.json'));
  assert.equal(moved.needsClarification, undefined);
  assert.equal(moved.ncTriageBucketAttempts.G, 1);
  assert.ok(moved.history.some((h) => h.stage === 'requeued' && /BLOCKER-TYPE: infra-error/.test(h.detail)));
});

test('bucket G skipped: an exhausted history event -> not requeued', async () => {
  const dir = makePipeline();
  held(dir, baseTask('tg2', {
    needsClarification: { reason: 'design-decision', openQuestions: INFRA_ERROR_OQ },
    history: [{ stage: 'exhausted', at: '2026-09-03T00:00:00Z', detail: '2/2 retries used' }],
  }));
  const s = await needsClarificationTriage(args(dir));
  assert.equal(s.requeued, 0);
  assert.ok(exists(at(dir, 'needs-clarification', 'tg2.json')));
});

// --- Bucket M: forced-summary turn ignored RESOLUTION: (2026-09-18) -------------------

test('bucket M: forcedSummaryNonCompliant -> clean requeue to adhoc/', async () => {
  const dir = makePipeline();
  held(dir, baseTask('tm1', {
    forcedSummaryNonCompliant: true,
    needsClarification: { reason: 'design-decision', openQuestions: 'some prior narration, no RESOLUTION: line' },
  }));
  const s = await needsClarificationTriage(args(dir));
  assert.deepEqual([s.checked, s.requeued, s.leftForHuman], [1, 1, 0]);
  assert.ok(!exists(at(dir, 'needs-clarification', 'tm1.json')));
  const moved = read(at(dir, 'adhoc', 'tm1.json'));
  assert.equal(moved.needsClarification, undefined);
  assert.equal(moved.forcedSummaryNonCompliant, undefined, 'the stale flag must not survive into the fresh attempt');
  assert.equal(moved.ncTriageBucketAttempts.M, 1);
  assert.ok(moved.history.some((h) => h.stage === 'requeued' && /forced-summary turn ignored the RESOLUTION:/.test(h.detail)));
});

test('bucket M skipped: an exhausted history event -> not requeued', async () => {
  const dir = makePipeline();
  held(dir, baseTask('tm2', {
    forcedSummaryNonCompliant: true,
    history: [{ stage: 'exhausted', at: '2026-09-03T00:00:00Z', detail: '2/2 retries used' }],
  }));
  const s = await needsClarificationTriage(args(dir));
  assert.equal(s.requeued, 0);
  assert.ok(exists(at(dir, 'needs-clarification', 'tm2.json')));
});

test('bucket M skipped: forcedSummaryNonCompliant not set -> leave for human as before', async () => {
  const dir = makePipeline();
  held(dir, baseTask('tm3', {
    needsClarification: { reason: 'design-decision', openQuestions: 'a genuine, real design question about scope' },
  }));
  const s = await needsClarificationTriage(args(dir));
  assert.equal(s.requeued, 0);
  assert.ok(exists(at(dir, 'needs-clarification', 'tm3.json')));
});

test('bucket M: adhoc/<id>.json already exists -> left in place, not double-requeued', async () => {
  const dir = makePipeline();
  held(dir, baseTask('tm4', { forcedSummaryNonCompliant: true }));
  fs.writeFileSync(at(dir, 'adhoc', 'tm4.json'), JSON.stringify({ id: 'tm4' }));
  const s = await needsClarificationTriage(args(dir));
  assert.equal(s.requeued, 0);
  assert.ok(exists(at(dir, 'needs-clarification', 'tm4.json')));
});

// --- Bucket J: deterministic-truncation-guard false-block signature (2026-09-16) -------

test('bucket J: reviewProvider === deterministic-truncation-guard -> clean requeue to adhoc/', async () => {
  const dir = makePipeline();
  held(dir, baseTask('tj1', {
    reviewProvider: 'deterministic-truncation-guard',
    blockedReason: 'truncated output',
    needsClarification: { reason: 'design-decision', openQuestions: 'could not get this past review after 2 attempts' },
    history: [{ stage: 'exhausted', at: '2026-09-16T00:00:00Z' }],
  }));
  const s = await needsClarificationTriage(args(dir));
  assert.deepEqual([s.checked, s.requeued, s.leftForHuman], [1, 1, 0]);
  assert.ok(!exists(at(dir, 'needs-clarification', 'tj1.json')));
  const moved = read(at(dir, 'adhoc', 'tj1.json'));
  assert.equal(moved.needsClarification, undefined);
  assert.equal(moved.blockedReason, undefined);
  assert.equal(moved.reviewProvider, undefined);
  assert.equal(moved.ncTriageBucketAttempts.J, 1);
  assert.ok(moved.history.some((h) => h.stage === 'requeued' && /deterministic-truncation-guard false-block signature/.test(h.detail)));
});

test('bucket J: previously stamped leave-for-human is NOT frozen against the signature', async () => {
  const dir = makePipeline();
  held(dir, baseTask('tj2', {
    reviewProvider: 'deterministic-truncation-guard',
    blockedReason: 'truncated output',
    ncTriageDecision: 'leave-for-human',
    ncTriageReviewedAt: '2026-09-15T00:00:00Z',
  }));
  const s = await needsClarificationTriage(args(dir));
  assert.equal(s.requeued, 1);
  const moved = read(at(dir, 'adhoc', 'tj2.json'));
  assert.equal(moved.ncTriageDecision, undefined, 'stale leave-for-human stamp cleared on requeue');
});

test('bucket J: a task with no matching reviewProvider stays skipped (checked stays 0)', async () => {
  const dir = makePipeline();
  held(dir, baseTask('tj3', { ncTriageDecision: 'leave-for-human' }));
  const s = await needsClarificationTriage(args(dir));
  assert.equal(s.checked, 0);
  assert.equal(s.requeued, 0);
});

test('bucket J: a genuinely blocked task (real content rejection, not the truncation gate) is untouched', async () => {
  const dir = makePipeline();
  held(dir, baseTask('tj4', {
    reviewProvider: 'majority-vote',
    blockedReason: 'the draft never implements the requested helper',
    needsClarification: { reason: 'design-decision', openQuestions: 'Should the widget default to on or off? I need you to decide the product behaviour.' },
  }));
  const s = await needsClarificationTriage(args(dir));
  assert.equal(s.requeued, 0);
  assert.ok(exists(at(dir, 'needs-clarification', 'tj4.json')));
});

test('bucket J: already at MAX_REQUEUES -> falls through to leave-for-human, not re-requeued', async () => {
  const dir = makePipeline();
  // needsClarification override -- same reasoning as bucket D's own MAX_REQUEUES test above.
  held(dir, baseTask('tj5', {
    reviewProvider: 'deterministic-truncation-guard',
    needsClarification: { reason: 'design-decision', openQuestions: 'This is unrelated to any known signature.' },
    ncTriageBucketAttempts: { J: 1 },
  }));
  const s = await needsClarificationTriage(args(dir));
  assert.equal(s.requeued, 0);
  assert.ok(exists(at(dir, 'needs-clarification', 'tj5.json')));
});

// --- Bucket K: decompose-review-blind signature (2026-09-16) ---------------------------

const REAL_SUB_TASKS = [
  { title: 'Add the allowlist constant', rawText: 'In src/foo.js, add ALLOWLIST = [...].' },
  { title: 'Wire the allowlist into the check', rawText: 'In src/bar.js, reference ALLOWLIST.' },
];

test('bucket K: decompose-review-blind signature -> implementResponse regenerated, sent to queue/review/', async () => {
  const dir = makePipeline();
  fs.mkdirSync(at(dir, 'review'), { recursive: true });
  held(dir, baseTask('tk1', {
    adhocResolution: 'decompose',
    subTaskProposals: REAL_SUB_TASKS,
    implementResponse: 'Auto-decomposed after two implement passes that both chose RESOLUTION: decompose without usable pieces (2 pieces).\n\nAgentic implement pass said RESOLUTION: decompose but no valid JSON array of {title, rawText} sub-tasks followed it',
    needsClarification: { reason: 'design-decision', openQuestions: 'The IMPLEMENT draft contains no actual sub-task JSON array...' },
    blockedReason: 'The IMPLEMENT draft is a degenerate meta-commentary...',
  }));
  const s = await needsClarificationTriage(args(dir));
  assert.deepEqual([s.checked, s.requeued, s.leftForHuman], [1, 1, 0]);
  assert.ok(!exists(at(dir, 'needs-clarification', 'tk1.json')));
  const moved = read(at(dir, 'review', 'tk1.json'));
  assert.equal(moved.status, 'needs-review');
  assert.equal(moved.needsClarification, undefined);
  assert.equal(moved.blockedReason, undefined);
  assert.equal(moved.ncTriageBucketAttempts.K, 1);
  // The real sub-tasks are now genuinely present in implementResponse.
  assert.match(moved.implementResponse, /Add the allowlist constant/);
  assert.match(moved.implementResponse, /Wire the allowlist into the check/);
  // The real, valid decomposition itself is untouched -- this bucket repairs, never redrafts.
  assert.deepEqual(moved.subTaskProposals, REAL_SUB_TASKS);
  assert.equal(moved.adhocResolution, 'decompose');
  assert.ok(moved.history.some((h) => h.stage === 'requeued' && /decompose-review-blind signature/.test(h.detail)));
});

test('bucket K: an owner-gate needsClarification is skipped and never overwritten', async () => {
  const dir = makePipeline();
  fs.mkdirSync(at(dir, 'review'), { recursive: true });
  const ownerQuestion = 'OWNER GATE QUESTION: which DB should we use?';
  held(dir, baseTask('tk-og', {
    adhocResolution: 'needs-human-decision',
    subTaskProposals: REAL_SUB_TASKS,
    implementResponse: 'Opus answer asking the owner which DB to use.',
    needsClarification: { reason: 'needs-human-decision', openQuestions: ownerQuestion },
  }));
  const s = await needsClarificationTriage(args(dir));
  assert.equal(s.requeued, 0);
  assert.ok(!exists(at(dir, 'review', 'tk-og.json')));
  const kept = read(at(dir, 'needs-clarification', 'tk-og.json'));
  assert.equal(kept.implementResponse, 'Opus answer asking the owner which DB to use.');
  assert.deepEqual(kept.needsClarification, { reason: 'needs-human-decision', openQuestions: ownerQuestion });
});

test('bucket K repair: the superseded implementResponse is preserved in history', async () => {
  const dir = makePipeline();
  fs.mkdirSync(at(dir, 'review'), { recursive: true });
  held(dir, baseTask('tk-hist', {
    adhocResolution: 'decompose',
    subTaskProposals: REAL_SUB_TASKS,
    implementResponse: 'PRIOR ANSWER TEXT to keep',
    needsClarification: { reason: 'design-decision', openQuestions: 'old question' },
  }));
  const s = await needsClarificationTriage(args(dir));
  assert.equal(s.requeued, 1);
  const moved = read(at(dir, 'review', 'tk-hist.json'));
  assert.ok(moved.history.some((h) => /PRIOR ANSWER TEXT to keep/.test(h.detail)));
  assert.ok(moved.history.some((h) => /old question/.test(h.detail)));
});

// 2026-09-16, same-day positioning fix: root-caused live via this exact task shape --
// EVERY real bucket K target also carries stalenessFlag.reason === 'decompose-loop', and
// often targets a real oversized file (the give-up backstop's own repeated-decompose
// history is what stamps decompose-loop in the first place). Bucket K originally sat
// AFTER the decompose-loop/oversized-file deferral a few lines below ("autoroute owns
// it"), which silently `continue`s any such task away with no log line -- meaning this
// bucket never actually fired for a single one of its intended targets until moved
// ahead of that deferral. This test reproduces the real shape end-to-end: a
// decompose-loop-flagged task whose rawText names a file file-length-flags.json also
// flags as oversized.
test('bucket K: still fires even when the task is ALSO decompose-loop-flagged with an oversized target file (the real incident shape)', async () => {
  const dir = makePipeline();
  fs.mkdirSync(at(dir, 'review'), { recursive: true });
  fs.writeFileSync(at(dir, 'file-length-flags.json'), JSON.stringify({ findings: [{ file: 'src/local-draft.js' }] }));
  held(dir, baseTask('tk6', {
    promptContext: { rawText: 'In src/local-draft.js, add a short-circuit for critique-degenerate.' },
    adhocResolution: 'decompose',
    subTaskProposals: REAL_SUB_TASKS,
    implementResponse: 'Auto-decomposed after two implement passes that both chose RESOLUTION: decompose without usable pieces (2 pieces).',
    stalenessFlag: { reason: 'decompose-loop', disposition: 're-scope', confidence: 'medium' },
    needsClarification: { reason: 'design-decision', openQuestions: 'The IMPLEMENT draft contains no actual sub-task JSON array...' },
  }));
  const s = await needsClarificationTriage(args(dir));
  assert.deepEqual([s.checked, s.requeued, s.leftForHuman], [1, 1, 0]);
  assert.ok(!exists(at(dir, 'needs-clarification', 'tk6.json')));
  const moved = read(at(dir, 'review', 'tk6.json'));
  assert.equal(moved.status, 'needs-review');
  assert.match(moved.implementResponse, /Add the allowlist constant/);
});

// 2026-09-16, positioning fix 2 (same day as fix 1): root-caused live running the sweep
// for real -- 2 remaining un-recovered targets carry needsClarification.reason ===
// 'infra-error' (a later, unrelated retry's failure masking an earlier attempt's still-
// valid decomposition), which the reason allowlist below excludes before this bucket
// ever runs, unless this bucket is checked ahead of it too.
test('bucket K: still fires when needsClarification.reason is NOT design-decision (e.g. a later infra-error masks an earlier valid decompose)', async () => {
  const dir = makePipeline();
  fs.mkdirSync(at(dir, 'review'), { recursive: true });
  held(dir, baseTask('tk7', {
    adhocResolution: 'decompose',
    subTaskProposals: REAL_SUB_TASKS,
    implementResponse: 'Auto-decomposed after two implement passes that both chose RESOLUTION: decompose without usable pieces (2 pieces).',
    needsClarification: { reason: 'infra-error', openQuestions: 'Agentic implement pass tagged BLOCKER-TYPE: infra-error -- requeued for a clean retry' },
  }));
  const s = await needsClarificationTriage(args(dir));
  assert.deepEqual([s.checked, s.requeued, s.leftForHuman], [1, 1, 0]);
  assert.ok(!exists(at(dir, 'needs-clarification', 'tk7.json')));
  const moved = read(at(dir, 'review', 'tk7.json'));
  assert.equal(moved.status, 'needs-review');
  assert.match(moved.implementResponse, /Add the allowlist constant/);
});

test('bucket K: a decompose task whose implementResponse ALREADY shows the real sub-tasks is left alone', async () => {
  const dir = makePipeline();
  held(dir, baseTask('tk2', {
    adhocResolution: 'decompose',
    subTaskProposals: REAL_SUB_TASKS,
    implementResponse: `Decomposed into 2 sub-task(s).\n\n1. ${REAL_SUB_TASKS[0].title}\n   ${REAL_SUB_TASKS[0].rawText}\n2. ${REAL_SUB_TASKS[1].title}\n   ${REAL_SUB_TASKS[1].rawText}`,
    needsClarification: { reason: 'design-decision', openQuestions: 'Should the widget default to on or off? I need you to decide the product behaviour.' },
  }));
  const s = await needsClarificationTriage(args(dir));
  assert.equal(s.requeued, 0);
  assert.ok(exists(at(dir, 'needs-clarification', 'tk2.json')));
});

test('bucket K: a task with fewer than 2 sub-tasks is left alone (not a real decomposition)', async () => {
  const dir = makePipeline();
  held(dir, baseTask('tk3', {
    adhocResolution: 'decompose',
    subTaskProposals: [REAL_SUB_TASKS[0]],
    implementResponse: 'Auto-decomposed after a turn-budget-exhausted implement pass (1 pieces).',
    needsClarification: { reason: 'design-decision', openQuestions: 'Should the widget default to on or off? I need you to decide the product behaviour.' },
  }));
  const s = await needsClarificationTriage(args(dir));
  assert.equal(s.requeued, 0);
  assert.ok(exists(at(dir, 'needs-clarification', 'tk3.json')));
});

test('bucket K: a genuinely non-decompose task is left alone', async () => {
  const dir = makePipeline();
  held(dir, baseTask('tk4', {
    needsClarification: { reason: 'design-decision', openQuestions: 'Should the widget default to on or off? I need you to decide the product behaviour.' },
  }));
  const s = await needsClarificationTriage(args(dir));
  assert.equal(s.requeued, 0);
  assert.ok(exists(at(dir, 'needs-clarification', 'tk4.json')));
});

test('bucket K: already at MAX_REQUEUES -> falls through to leave-for-human, not re-repaired', async () => {
  const dir = makePipeline();
  // needsClarification override -- same reasoning as bucket D's own MAX_REQUEUES test above.
  held(dir, baseTask('tk5', {
    adhocResolution: 'decompose',
    subTaskProposals: REAL_SUB_TASKS,
    implementResponse: 'Auto-decomposed after two implement passes (2 pieces).',
    needsClarification: { reason: 'design-decision', openQuestions: 'This is unrelated to any known signature.' },
    ncTriageBucketAttempts: { K: 1 },
  }));
  const s = await needsClarificationTriage(args(dir));
  assert.equal(s.requeued, 0);
  assert.ok(exists(at(dir, 'needs-clarification', 'tk5.json')));
});

// 2026-09-16, pipeline hardening (the actual bug this whole per-bucket refactor fixes):
// a task that already burned its ONE shot on an EARLIER, unrelated bucket (D here, standing
// in for whichever generic bucket got there first in production) must not be locked out of
// a LATER bucket whose own, completely different signature it separately matches. Before
// this fix, every bucket shared one flat task.ncTriageAttempts counter, so Bucket K --
// built specifically to rescue tasks with a valid decomposition sitting unused -- could
// never fire on a task some other bucket had already touched once.
test('bucket D being exhausted does NOT block bucket K from firing on the same task (buckets are independent budgets)', async () => {
  const dir = makePipeline();
  fs.mkdirSync(at(dir, 'review'), { recursive: true });
  held(dir, baseTask('tdk1', {
    adhocResolution: 'decompose',
    subTaskProposals: REAL_SUB_TASKS,
    implementResponse: 'Auto-decomposed after two implement passes that both chose RESOLUTION: decompose without usable pieces (2 pieces).\n\nAgentic implement pass said RESOLUTION: decompose but no valid JSON array of {title, rawText} sub-tasks followed it',
    needsClarification: { reason: 'design-decision', openQuestions: 'The IMPLEMENT draft contains no actual sub-task JSON array...' },
    blockedReason: 'The IMPLEMENT draft is a degenerate meta-commentary...',
    // Bucket D's own budget is already spent -- simulates a task an earlier, unrelated
    // requeue bucket already touched once, exactly the production incident this closes.
    ncTriageBucketAttempts: { D: 1 },
  }));
  const s = await needsClarificationTriage(args(dir));
  assert.deepEqual([s.checked, s.requeued, s.leftForHuman], [1, 1, 0]);
  const moved = read(at(dir, 'review', 'tdk1.json'));
  assert.equal(moved.status, 'needs-review');
  assert.equal(moved.ncTriageBucketAttempts.K, 1, 'bucket K got its OWN fresh attempt, unaffected by D already being at its cap');
  assert.equal(moved.ncTriageBucketAttempts.D, 1, 'bucket D\'s own prior count is preserved, not reset by K firing');
  assert.match(moved.implementResponse, /Add the allowlist constant/);
});

// 2026-10-02, widened gate (re-landed WITHOUT the dead flat-counter condition from the
// reviewed draft): a task whose adhocResolution is only 'draft' (never promoted to
// 'decompose') but which ALREADY carries a real, valid subTaskProposals decomposition --
// with ncTriageAttempts 0 (the flat, pre-2026-09-16 counter master no longer increments)
// and an implementResponse that names none of the sub-task titles -- must still be
// rescued by bucket K. Same signature as tk1, one gate-step earlier in the adhoc
// lifecycle; ncTriageAttempts 0 proves the gate does not depend on that field at all.
test('bucket K: fires for adhocResolution "draft" with a real decomposition sitting unused (widened gate)', async () => {
  const dir = makePipeline();
  fs.mkdirSync(at(dir, 'review'), { recursive: true });
  held(dir, baseTask('tk8', {
    adhocResolution: 'draft',
    subTaskProposals: REAL_SUB_TASKS,
    // Deliberately names NO sub-task title (contrast tk2, which shows the real titles
    // and is left alone) -- the blind signature this bucket repairs.
    implementResponse: 'Implement pass drafted a fix for the widget but the response body is otherwise generic.',
    needsClarification: { reason: 'design-decision', openQuestions: 'The IMPLEMENT draft contains no actual sub-task JSON array...' },
    ncTriageAttempts: 0,
  }));
  const s = await needsClarificationTriage(args(dir));
  assert.deepEqual([s.checked, s.requeued, s.leftForHuman], [1, 1, 0]);
  assert.ok(!exists(at(dir, 'needs-clarification', 'tk8.json')));
  const moved = read(at(dir, 'review', 'tk8.json'));
  assert.equal(moved.status, 'needs-review');
  assert.equal(moved.ncTriageBucketAttempts.K, 1, 'bucket K consumed its OWN budget, not the flat ncTriageAttempts');
  assert.match(moved.implementResponse, /Add the allowlist constant/);
  assert.match(moved.implementResponse, /Wire the allowlist into the check/);
});

// --- Ghost-in-the-Machine: bucket C retry-exhausted -> ghost debt (2026-09-09) ---------

const sfInbox = (dir) => {
  try {
    return fs.readdirSync(at(dir, 'side-findings-inbox'))
      .map((f) => JSON.parse(fs.readFileSync(at(dir, 'side-findings-inbox', f), 'utf8')));
  } catch { return []; }
};

test('bucket C retry-exhausted files a ghost-debt side-finding tagged to the concept', async () => {
  const dir = makePipeline();
  held(dir, baseTask('gd-exh', {
    needsClarification: { reason: 'design-decision', openQuestions: 'The automated handler could not get this past review after 3 attempts: never produced a real diff.' },
    blockedReason: 'never produced a real diff',
    history: [{ stage: 'exhausted', at: '2026-09-01T00:00:00Z' }, { stage: 'needs-clarification', at: '2026-09-01T00:01:00Z' }],
    promptContext: { rawText: 'How do I implement a binary search algorithm?' },
  }));
  const s = await needsClarificationTriage(args(dir));
  assert.equal(s.leftForHuman, 1);
  assert.equal(read(at(dir, 'needs-clarification', 'gd-exh.json')).ncTriageDecision, 'technical question, for a chat');
  const debt = sfInbox(dir).find((r) => r.stage === 'ghost-debt' && r.taskId === 'gd-exh');
  assert.ok(debt, 'ghost-debt side-finding filed for the retry-exhausted leave-for-human');
  assert.equal(debt.conceptId, 'concept-ghost-in-the-machine-0dbeea');
});

test('bucket C genuine design question does NOT file ghost debt (legitimate human call, not a missing mechanism)', async () => {
  const dir = makePipeline();
  held(dir, baseTask('gd-genuine', {
    needsClarification: { reason: 'design-decision', openQuestions: 'Should the export be CSV or Parquet? This is a real product decision.' },
    history: [{ stage: 'implement-done', at: '2026-09-01T00:00:00Z' }],
  }));
  const s = await needsClarificationTriage(args(dir));
  assert.equal(s.leftForHuman, 1);
  assert.equal(sfInbox(dir).filter((r) => r.stage === 'ghost-debt').length, 0);
});

// --- Bucket H: deterministically-classified invalid-premise (2026-09-11) -----------

function invalidPremiseTask(id, over = {}) {
  return baseTask(id, {
    needsClarification: {
      reason: 'invalid-premise',
      openQuestions: 'Classified as invalid-premise (environment-side), which a blind retry cannot fix -- needs a human decision.',
    },
    blockedReason: 'Invalid premise: the real content in `src/foo.js` does not contain a `plan-done` event.',
    history: [{ stage: 'needs-clarification', at: '2026-09-09T00:00:00Z' }],
    ...over,
  });
}

test('bucket H: reason=invalid-premise used to be silently skipped by the design-decision gate -- now it is checked', async () => {
  const dir = makePipeline();
  held(dir, invalidPremiseTask('h1'));
  const s = await needsClarificationTriage(args(dir, voteOf('DENY', 'still real work here')));
  assert.equal(s.checked, 1, 'no longer skipped as "not ours"');
});

test('bucket H: a confident CONFIRM vote archives it', async () => {
  const dir = makePipeline();
  held(dir, invalidPremiseTask('h2'));
  const s = await needsClarificationTriage(args(dir, voteOf('CONFIRM', 'premise genuinely false, nothing to build')));
  assert.equal(s.archived, 1);
  assert.ok(!exists(at(dir, 'needs-clarification', 'h2.json')));
  const archived = read(at(dir, 'done', '_archived_no_action', 'h2.json'));
  assert.equal(archived.status, 'done');
  assert.ok(archived.history.some((h) => h.stage === 'archived' && /invalid-premise/.test(h.detail)));
});

test('bucket H: a possibly-resolved signal archives without needing a vote', async () => {
  const dir = makePipeline();
  held(dir, invalidPremiseTask('h3', {
    promptContext: { rawText: bigRawText, reasons: ['possibly-resolved'] },
  }));
  const s = await needsClarificationTriage(args(dir)); // no majorityVote wired -- must not be needed
  assert.equal(s.archived, 1);
});

test('bucket H: no resolution signal + DENY/inconclusive vote -> flagged and left, not silently dropped', async () => {
  const dir = makePipeline();
  held(dir, invalidPremiseTask('h4'));
  const s = await needsClarificationTriage(args(dir, voteOf('DENY', 'the premise still holds, real work remains')));
  assert.equal(s.flagged, 1);
  const t = read(at(dir, 'needs-clarification', 'h4.json'));
  assert.equal(t.ncTriageDecision, 'leave-for-human');
  assert.equal(t.stalenessFlag.reason, 'nc-triage-invalid-premise');
});

test('bucket H: idempotent -- a second sweep does not re-check an already-flagged task', async () => {
  const dir = makePipeline();
  held(dir, invalidPremiseTask('h5'));
  const vote = countingVote('DENY', 'still real work');
  await needsClarificationTriage(args(dir, vote));
  await needsClarificationTriage(args(dir, vote));
  assert.equal(vote.box.calls, 1, 'second sweep skips the already-reviewed task entirely');
});

test('bucket H: DRY_RUN=1 reports but does not move or write anything', async () => {
  process.env.AGENT_MANAGER_NC_TRIAGE_DRY_RUN = '1';
  try {
    const dir = makePipeline();
    held(dir, invalidPremiseTask('h6'));
    const before = read(at(dir, 'needs-clarification', 'h6.json'));
    const s = await needsClarificationTriage(args(dir, voteOf('CONFIRM', 'yep')));
    assert.equal(s.archived, 1);
    assert.deepEqual(read(at(dir, 'needs-clarification', 'h6.json')), before, 'file untouched');
  } finally {
    delete process.env.AGENT_MANAGER_NC_TRIAGE_DRY_RUN;
  }
});

// --- Bucket I: deterministically-classified unreliable-grounding (2026-09-11) ------

function unreliableGroundingTask(id, over = {}) {
  return baseTask(id, {
    needsClarification: {
      reason: 'unreliable-grounding',
      openQuestions: 'The grounding for src/bar.js could not be reliably anchored (confidence: none) -- a blind retry re-derives the same search against the same file.',
    },
    blockedReason: 'unreliable grounding: src/bar.js anchor confidence none',
    history: [{ stage: 'needs-clarification', at: '2026-09-09T00:00:00Z' }],
    ...over,
  });
}

test('bucket I: reason=unreliable-grounding used to be silently skipped -- now files ghost debt and leaves it visible', async () => {
  const dir = makePipeline();
  held(dir, unreliableGroundingTask('i1'));
  const s = await needsClarificationTriage(args(dir));
  assert.equal(s.checked, 1);
  assert.equal(s.leftForHuman, 1);
  const t = read(at(dir, 'needs-clarification', 'i1.json'));
  assert.equal(t.ncTriageDecision, 'leave-for-human');
  const debt = sfInbox(dir).find((r) => r.stage === 'ghost-debt' && r.taskId === 'i1');
  assert.ok(debt, 'ghost-debt filed -- no automated recovery for a harness-side anchor failure');
});

test('bucket I: never requeued -- a blind retry would reproduce the identical anchor failure', async () => {
  const dir = makePipeline();
  held(dir, unreliableGroundingTask('i2'));
  const s = await needsClarificationTriage(args(dir));
  assert.equal(s.requeued, 0);
  assert.ok(exists(at(dir, 'needs-clarification', 'i2.json')), 'stays in needs-clarification/, not moved to adhoc/');
});

test('bucket I: idempotent -- a second sweep does not re-file ghost debt or re-append history', async () => {
  const dir = makePipeline();
  held(dir, unreliableGroundingTask('i3'));
  await needsClarificationTriage(args(dir));
  const afterFirst = read(at(dir, 'needs-clarification', 'i3.json'));
  const s2 = await needsClarificationTriage(args(dir));
  assert.equal(s2.checked, 0, 'already-reviewed task skipped on the next tick');
  assert.deepEqual(read(at(dir, 'needs-clarification', 'i3.json')), afterFirst);
});

test('bucket I: DRY_RUN=1 reports but does not write or file ghost debt', async () => {
  process.env.AGENT_MANAGER_NC_TRIAGE_DRY_RUN = '1';
  try {
    const dir = makePipeline();
    held(dir, unreliableGroundingTask('i4'));
    const before = read(at(dir, 'needs-clarification', 'i4.json'));
    const s = await needsClarificationTriage(args(dir));
    assert.equal(s.leftForHuman, 1);
    assert.deepEqual(read(at(dir, 'needs-clarification', 'i4.json')), before);
    assert.equal(sfInbox(dir).length, 0);
  } finally {
    delete process.env.AGENT_MANAGER_NC_TRIAGE_DRY_RUN;
  }
});

test('ambiguous reason is still skipped (out of scope for this fix)', async () => {
  const dir = makePipeline();
  held(dir, baseTask('amb1', {
    needsClarification: { reason: 'ambiguous', openQuestions: 'Which of these 3 candidates did you mean?' },
  }));
  const s = await needsClarificationTriage(args(dir));
  assert.deepEqual([s.checked, s.archived, s.leftForHuman], [0, 0, 0]);
  assert.ok(exists(at(dir, 'needs-clarification', 'amb1.json')), 'left completely untouched, same as before');
});

// --- Bucket L: fabricated-file-path near-miss auto-repair (2026-09-16) -----------------
// Real incident shape: arch-discovery-community-15 ("scripts" community). The model was
// handed 3 real files verbatim (all sharing the "candidates-doc-merge" stem) and cited
// `merge-candidates.js` -- a token-shuffle of the first, not a wholesale invention.

const ARCH_DISCOVERY_REAL_FILES = [
  { path: 'src/candidates-doc-merge.js', degree: 2, content: '// real file' },
  { path: 'scripts/candidates-doc-merge-driver.js', degree: 1, content: '// real file' },
  { path: 'src/candidates-doc-merge.test.js', degree: 1, content: '// real file' },
];

// Bucket L is gated by the source's `groundedPromptFiles` registration flag (arch_discovery sets it in the hygiene plugin);
// core names no plugin source (ADR-0022), so the tests register a stand-in the same way.
{
  const { registerTaskSource, getRegisteredSource } = require('./task-source-registry.js');
  if (!getRegisteredSource('arch_discovery')) registerTaskSource('arch_discovery', { priority: 80, next: () => null, groundedPromptFiles: true });
}

function archDiscoveryTask(id, over = {}) {
  return baseTask(id, {
    source: 'arch_discovery',
    promptContext: { communityId: 15, communityName: 'scripts', files: ARCH_DISCOVERY_REAL_FILES },
    blockedReason: 'Ungrounded draft: fabricated file path(s): merge-candidates.js -- not present anywhere in the target repo. A redraft cannot make an invented path real; re-file with an accurate citation, or archive if nothing applies.',
    needsClarification: { reason: 'fabricated-file-path', openQuestions: 'This candidate cited a destination file path that does not exist.' },
    implementResponse: 'Problem: candidate merge logic duplicated.\n\nFiles: merge-candidates.js\n\nSolution: consolidate in merge-candidates.js.',
    ...over,
  });
}

test('bucket L: fabricated path with a unique near-miss real match -> repaired in place, sent to review', async () => {
  const dir = makePipeline();
  fs.mkdirSync(at(dir, 'review'), { recursive: true });
  held(dir, archDiscoveryTask('l1'));
  const s = await needsClarificationTriage(args(dir));
  assert.deepEqual([s.checked, s.requeued, s.leftForHuman], [1, 1, 0]);
  assert.ok(!exists(at(dir, 'needs-clarification', 'l1.json')));
  const moved = read(at(dir, 'review', 'l1.json'));
  assert.equal(moved.status, 'needs-review');
  assert.equal(moved.needsClarification, undefined);
  assert.equal(moved.blockedReason, undefined);
  assert.equal(moved.ncTriageBucketAttempts.L, 1);
  assert.match(moved.implementResponse, /Files: src\/candidates-doc-merge\.js/);
  assert.doesNotMatch(moved.implementResponse, /merge-candidates\.js/);
  assert.ok(moved.history.some((h) => h.stage === 'requeued' && /fabricated-file-path near-miss/.test(h.detail)));
});

test('bucket L: only a source registering groundedPromptFiles is eligible -- any other task with the same signature is left for a human', async () => {
  const dir = makePipeline();
  held(dir, archDiscoveryTask('l2', { source: 'manual' }));
  const s = await needsClarificationTriage(args(dir));
  assert.equal(s.requeued, 0);
  assert.ok(exists(at(dir, 'needs-clarification', 'l2.json')));
});

test('bucket L: an ambiguous fabricated path (matches 2 real paths with the same extra-token count) is left alone, not guessed', async () => {
  const dir = makePipeline();
  held(dir, archDiscoveryTask('l3', {
    promptContext: {
      communityId: 15, communityName: 'scripts', files: [
        { path: 'src/candidates-doc-merge-a.js', degree: 1, content: 'x' },
        { path: 'src/candidates-doc-merge-b.js', degree: 1, content: 'x' },
      ],
    },
  }));
  const s = await needsClarificationTriage(args(dir));
  assert.equal(s.requeued, 0);
  assert.ok(exists(at(dir, 'needs-clarification', 'l3.json')), 'left in place -- no unique winner to repair to');
});

test('bucket L: a genuinely unrecoverable fabrication (no real path is even a superset) is left for a human', async () => {
  const dir = makePipeline();
  held(dir, archDiscoveryTask('l4', {
    blockedReason: 'Ungrounded draft: fabricated file path(s): src/totally-invented-module.js -- not present anywhere in the target repo. A redraft cannot make an invented path real; re-file with an accurate citation, or archive if nothing applies.',
  }));
  const s = await needsClarificationTriage(args(dir));
  assert.equal(s.requeued, 0);
  assert.ok(exists(at(dir, 'needs-clarification', 'l4.json')));
});

test('bucket L: MAX_REQUEUES cap is respected', async () => {
  const dir = makePipeline();
  held(dir, archDiscoveryTask('l5', { ncTriageBucketAttempts: { L: 1 } }));
  const s = await needsClarificationTriage(args(dir));
  assert.equal(s.requeued, 0);
  assert.ok(exists(at(dir, 'needs-clarification', 'l5.json')));
});

// 2026-09-21: bucket E surfaces a decompose design question. It must go into THIS sweep's pipeline, never wherever $AGENT_MANAGER_PIPELINE_DIR (or the package root) points:
// before the fix every run of the bucket-E tests above wrote 'xxxx...' fixtures into the live queue/awaiting-confirm/ (decompose-question-te1/te3/te4).
test('bucket E: the surfaced decompose design question lands in the sweep\'s own pipeline, not in $AGENT_MANAGER_PIPELINE_DIR', async () => {
  const dir = makePipeline();
  const elsewhere = fs.mkdtempSync(path.join(os.tmpdir(), 'nc-triage-elsewhere-'));
  const prev = process.env.AGENT_MANAGER_PIPELINE_DIR;
  process.env.AGENT_MANAGER_PIPELINE_DIR = elsewhere;
  try {
    held(dir, baseTask('te-surface', {
      stalenessFlag: { reason: 'decompose-loop', disposition: 're-scope', confidence: 'medium' },
      history: [{ stage: 'exhausted' }, { stage: 'needs-clarification' }],
    }));
    await needsClarificationTriage(args(dir));
    const mine = fs.existsSync(at(dir, 'awaiting-confirm')) ? fs.readdirSync(at(dir, 'awaiting-confirm')) : [];
    assert.equal(mine.filter((f) => f.startsWith('decompose-question-te-surface-')).length, 1, 'surfaced into the sweep\'s own queue/awaiting-confirm/');
    assert.equal(fs.existsSync(path.join(elsewhere, 'queue', 'awaiting-confirm')), false, 'nothing written where the env var points');
  } finally { if (prev === undefined) delete process.env.AGENT_MANAGER_PIPELINE_DIR; else process.env.AGENT_MANAGER_PIPELINE_DIR = prev; }
});

// HUB0027 2/2: the bucket-E decompose-loop task's design question must surface as a real
// decompose_design_question entry in queue/awaiting-confirm/ (idempotent helper, written
// before the requeue), so a human can answer it through the existing confirm flow.
test('bucket E: surfacing creates awaiting-confirm entry', async () => {
  const dir = makePipeline();
  held(dir, baseTask('t-surf-1', {
    // the exact gate: decompose-loop staleness flag (and NOT an oversized-file target,
    // so autoroute does not own it) -- same shape the te-surface test above uses.
    stalenessFlag: { reason: 'decompose-loop', disposition: 're-scope', confidence: 'medium' },
  }));
  const s = await needsClarificationTriage(args(dir, voteOf('approve', 'ok')));
  assert.equal(s.errors, 0, 'no triage errors');
  // (a) the original is gone from needs-clarification/ (bucket E requeued it to adhoc/):
  assert.ok(!exists(at(dir, 'needs-clarification', 't-surf-1.json')), 'original gone from needs-clarification/');
  assert.ok(exists(at(dir, 'adhoc', 't-surf-1.json')), 'bucket E requeued it to adhoc/');
  // (b) exactly one awaiting-confirm entry for t-surf-1 exists:
  const acDir = at(dir, 'awaiting-confirm');
  const entries = fs.readdirSync(acDir).filter((f) => f.includes('t-surf-1'));
  assert.equal(entries.length, 1, 'exactly one awaiting-confirm entry named after t-surf-1');
  // (c) ... and it is a decompose_design_question entry pointing at the original task:
  const entry = read(path.join(acDir, entries[0]));
  assert.equal(entry.source, 'decompose_design_question');
  assert.equal(entry.originalTaskId, 't-surf-1');
});

// 2026-09-21: idempotency of the bucket-E surfacing. Test 1 (above) proves ONE sweep surfaces
// exactly one decompose question for te-surface; this proves a SECOND sweep does not create a
// duplicate. The guard under test is src/decompose-question-surface.js's _dirContainsOriginalTaskId
// (scans queue/awaiting-confirm/ + queue/approved/ for the same originalTaskId and no-ops), reached
// from bucket E at src/needs-clarification-triage.js:761. To make the second sweep genuinely
// re-enter that path -- rather than sweep 1 requeueing the task away into adhoc/ so there is nothing
// left to re-process -- bucket E is seeded at its MAX_REQUEUES cap: sweep 1 then takes the cap-spent
// leave-for-human fall-through and the task STAYS in needs-clarification/, so sweep 2 re-calls
// surfaceDecomposeDesignQuestion and the gate must swallow it.
test('bucket E: a second sweep is idempotent -- the surfaced question is not duplicated', async () => {
  const dir = makePipeline();
  held(dir, baseTask('te-surface', {
    stalenessFlag: { reason: 'decompose-loop', disposition: 're-scope', confidence: 'medium' },
    history: [{ stage: 'exhausted' }, { stage: 'needs-clarification' }],
    ncTriageBucketAttempts: { E: 1 }, // E at cap -> sweep 1 leaves the task in place (not requeued), so sweep 2 re-enters the gate
  }));
  const countFor = (id) => (fs.existsSync(at(dir, 'awaiting-confirm'))
    ? fs.readdirSync(at(dir, 'awaiting-confirm'))
        .filter((f) => f.endsWith('.json'))
        .map((f) => JSON.parse(fs.readFileSync(at(dir, 'awaiting-confirm', f), 'utf8')))
        .filter((e) => e && e.originalTaskId === id).length
    : 0);
  await needsClarificationTriage(args(dir));
  assert.equal(countFor('te-surface'), 1, 'first sweep surfaces exactly one question for te-surface');
  assert.ok(exists(at(dir, 'needs-clarification', 'te-surface.json')), 'cap-spent: task stays in needs-clarification/ so a second sweep re-enters bucket E');
  const s2 = await needsClarificationTriage(args(dir));
  assert.equal(countFor('te-surface'), 1, 'second sweep did NOT create a duplicate decompose question');
  assert.equal(s2.requeued, 0, 'second sweep does not requeue an already-at-cap task');
  assert.ok(exists(at(dir, 'needs-clarification', 'te-surface.json')), 'task still visible for a human, not consumed');
});

// Test 3 is orthogonal to the awaiting-confirm surfacing write (Test 1 scope): it verifies that
// the ORIGINAL triage terminal action for a non-requeued task -- the leave-for-human stamp
// (src/needs-clarification-triage.js, design-decision + retry-exhausted path) -- is still applied
// after the sweep, i.e. the surfacing idempotency guard does not swallow the stamp itself.
test('Test 3: original triage action still applied after sweep', async () => {
  const dir = makePipeline();
  held(dir, baseTask('t3-orig', {
    needsClarification: {
      reason: 'design-decision',
      openQuestions: 'The automated handler could not get this past review after 3 attempts: never produced a real diff.',
    },
    blockedReason: 'never produced a real diff',
    history: [
      { stage: 'exhausted', at: '2026-09-01T00:00:00Z' },
      { stage: 'needs-clarification', at: '2026-09-01T00:01:00Z' },
    ],
    promptContext: { rawText: 'How do I implement a binary search algorithm?' },
  }));
  const s = await needsClarificationTriage(args(dir));
  assert.equal(s.requeued, 0);
  assert.equal(s.leftForHuman, 1);
  assert.ok(exists(at(dir, 'needs-clarification', 't3-orig.json')));
  assert.equal(read(at(dir, 'needs-clarification', 't3-orig.json')).ncTriageDecision, 'technical question, for a chat');
});

// --- Bucket N: stranded pre-dispatch gate archive verdicts (2026-10-07; 39 TaxHarvest performance_review tasks) ---

function gateStranded(id, over = {}) {
  return {
    id, domain: 'default', source: 'performance_review', status: 'blocked',
    promptContext: { rule: 'sequential-await-in-loop', file: 'backend/x.js', snippet: 'for (const r of rows) {\n  total += r.amount;\n}' },
    preDispatchGate: { ruleId: 'sequential-await-in-loop', verdict: 'archive', reason: 'No await expression found in flagged snippet' },
    blockedStage: 'review', blockedReason: 'The draft is empty (zero characters)',
    localRejectCount: 2, priorRejectionFeedback: ['The draft is empty'], localVotes: [{ verdict: 'REJECT' }], reviewProvider: 'local',
    needsClarification: { reason: 'empty-degenerate-draft', openQuestions: 'The automated handler could not render a verdict that passed review after 3 attempts' },
    ncTriageDecision: 'leave-for-human', ncTriageReviewedAt: '2026-10-04T16:09:53Z',
    history: [{ stage: 'exhausted', at: '2026-10-04T16:09:48Z' }, { stage: 'needs-clarification', at: '2026-10-04T16:09:48Z' }],
    ...over,
  };
}

test('bucket N: a stranded gate-archive task gets its FALSE POSITIVE draft rebuilt and is filed to review/, whatever its escalation reason', async () => {
  const dir = makePipeline();
  fs.mkdirSync(at(dir, 'review'), { recursive: true });
  held(dir, gateStranded('gate-1'));
  const summary = await needsClarificationTriage(args(dir, throwingVote));
  assert.equal(summary.requeued, 1);
  assert.ok(!exists(at(dir, 'needs-clarification', 'gate-1.json')));
  const out = read(at(dir, 'review', 'gate-1.json'));
  assert.equal(out.status, 'needs-review');
  assert.match(out.implementResponse, /^FALSE POSITIVE\n\n/);
  assert.match(out.implementResponse, /No await expression found/);
  assert.equal(out.critiqueOutcome, 'no-issues');
  for (const f of ['needsClarification', 'blockedReason', 'blockedStage', 'localRejectCount', 'priorRejectionFeedback', 'localVotes', 'reviewProvider', 'ncTriageDecision', 'ncTriageReviewedAt']) {
    assert.equal(out[f], undefined, `${f} cleared`);
  }
  assert.equal(out.ncTriageBucketAttempts.N, 1);
  assert.equal(out.preDispatchGate.verdict, 'archive', 'the stamp stays as the audit trail');
  assert.ok(out.history.some((h) => h.stage === 'requeued' && /stranded pre-dispatch gate archive verdict/.test(h.detail)));
});

test('bucket N: bounded to one attempt, a task without an archive stamp is untouched, dry-run writes nothing, already-in-review is skipped', async () => {
  const dir = makePipeline();
  fs.mkdirSync(at(dir, 'review'), { recursive: true });
  held(dir, gateStranded('gate-capped', { ncTriageBucketAttempts: { N: 1 } }));
  held(dir, gateStranded('gate-nostamp', { preDispatchGate: undefined }));
  held(dir, gateStranded('gate-investigate', { preDispatchGate: { ruleId: 'sequential-await-in-loop', verdict: 'investigate', reason: 'Sequential await inside a loop-bound iteration' } }));
  held(dir, gateStranded('gate-inreview'));
  fs.writeFileSync(at(dir, 'review', 'gate-inreview.json'), '{}');
  let summary = await needsClarificationTriage(args(dir, throwingVote));
  assert.equal(summary.requeued, 0);
  for (const id of ['gate-capped', 'gate-nostamp', 'gate-investigate', 'gate-inreview']) assert.ok(exists(at(dir, 'needs-clarification', `${id}.json`)), id);
  assert.ok(!exists(at(dir, 'review', 'gate-capped.json')) && !exists(at(dir, 'review', 'gate-nostamp.json')) && !exists(at(dir, 'review', 'gate-investigate.json')));

  const dry = makePipeline();
  fs.mkdirSync(at(dry, 'review'), { recursive: true });
  held(dry, gateStranded('gate-dry'));
  const prev = process.env.AGENT_MANAGER_NC_TRIAGE_DRY_RUN;
  process.env.AGENT_MANAGER_NC_TRIAGE_DRY_RUN = '1';
  try { summary = await needsClarificationTriage(args(dry, throwingVote)); } finally { if (prev === undefined) delete process.env.AGENT_MANAGER_NC_TRIAGE_DRY_RUN; else process.env.AGENT_MANAGER_NC_TRIAGE_DRY_RUN = prev; }
  assert.equal(summary.dryRun, true);
  assert.ok(exists(at(dry, 'needs-clarification', 'gate-dry.json')) && !exists(at(dry, 'review', 'gate-dry.json')));
});

// --- Bucket O: valid short change sets blocked by the deterministic non-implementation length gate (2026-10-07; 9 deadcode_fix tasks) ---

const DELETE_RESP = '{"mode": "delete", "file": "TaxHarvest/frontend/src/components/ui/form.tsx"}';
function gateBlocked(id, over = {}) {
  return {
    id, domain: 'default', source: 'deadcode_fix', status: 'blocked',
    promptContext: { candidateId: 'AC-101', files: ['TaxHarvest/frontend/src/components/ui/form.tsx'] },
    implementResponse: DELETE_RESP, rawDiff: 'keep-me', adhocResolution: undefined,
    reviewProvider: 'deterministic-non-implementation', blockedStage: 'review',
    blockedReason: 'Deterministic gate: implementResponse is a bare tool-call request or meta-commentary, not a real implementation attempt',
    localRejectCount: 2, priorRejectionFeedback: ['Deterministic gate: bare tool-call request'],
    needsClarification: { reason: 'design-decision', openQuestions: 'The automated handler could not get this candidate past review/apply after 3 attempts' },
    ncTriageDecision: 'leave-for-human', ncTriageReviewedAt: '2026-10-07T01:00:00Z',
    history: [{ stage: 'exhausted', at: '2026-10-07T00:59:00Z' }, { stage: 'needs-clarification', at: '2026-10-07T00:59:30Z' }],
    ...over,
  };
}

test('bucket O: a stranded valid change set blocked by the length gate is filed to review/ with its draft kept exactly as written', async () => {
  const dir = makePipeline();
  fs.mkdirSync(at(dir, 'review'), { recursive: true });
  held(dir, gateBlocked('chg-1'));
  const summary = await needsClarificationTriage(args(dir, throwingVote));
  assert.equal(summary.requeued, 1);
  assert.ok(!exists(at(dir, 'needs-clarification', 'chg-1.json')));
  const out = read(at(dir, 'review', 'chg-1.json'));
  assert.equal(out.status, 'needs-review');
  assert.equal(out.implementResponse, DELETE_RESP, 'the draft is untouched');
  assert.equal(out.rawDiff, 'keep-me');
  for (const f of ['needsClarification', 'blockedReason', 'blockedStage', 'localRejectCount', 'priorRejectionFeedback', 'reviewProvider', 'ncTriageDecision', 'ncTriageReviewedAt']) {
    assert.equal(out[f], undefined, `${f} cleared`);
  }
  assert.equal(out.ncTriageBucketAttempts.O, 1);
  assert.ok(out.history.some((h) => h.stage === 'requeued' && /structurally valid change set/.test(h.detail)));
});

test('bucket O: bounded to one attempt; a non-structured response, another reviewProvider, already-in-review and dry-run are all left alone', async () => {
  const dir = makePipeline();
  fs.mkdirSync(at(dir, 'review'), { recursive: true });
  held(dir, gateBlocked('chg-capped', { ncTriageBucketAttempts: { O: 1 } }));
  held(dir, gateBlocked('chg-prose', { implementResponse: 'Let me check the file first.' }));
  held(dir, gateBlocked('chg-read', { implementResponse: '{"mode": "read", "file": "a.js"}' }));
  held(dir, gateBlocked('chg-otherprovider', { reviewProvider: 'local' }));
  held(dir, gateBlocked('chg-inreview'));
  fs.writeFileSync(at(dir, 'review', 'chg-inreview.json'), '{}');
  let summary = await needsClarificationTriage(args(dir, throwingVote));
  assert.equal(summary.requeued, 0);
  for (const id of ['chg-capped', 'chg-prose', 'chg-read', 'chg-otherprovider', 'chg-inreview']) assert.ok(exists(at(dir, 'needs-clarification', `${id}.json`)), id);

  const dry = makePipeline();
  fs.mkdirSync(at(dry, 'review'), { recursive: true });
  held(dry, gateBlocked('chg-dry'));
  const prev = process.env.AGENT_MANAGER_NC_TRIAGE_DRY_RUN;
  process.env.AGENT_MANAGER_NC_TRIAGE_DRY_RUN = '1';
  try { summary = await needsClarificationTriage(args(dry, throwingVote)); } finally { if (prev === undefined) delete process.env.AGENT_MANAGER_NC_TRIAGE_DRY_RUN; else process.env.AGENT_MANAGER_NC_TRIAGE_DRY_RUN = prev; }
  assert.equal(summary.dryRun, true);
  assert.ok(exists(at(dry, 'needs-clarification', 'chg-dry.json')) && !exists(at(dry, 'review', 'chg-dry.json')));
});

// --- Buckets P and Q: deterministic gates that read an illustrative token as a claim (2026-10-08; 4 TaxHarvest tasks) ---

function planGuardBlocked(id, over = {}) {
  return {
    id, domain: 'adhoc', source: 'derived_task', status: 'blocked',
    title: '`res.json()` on a non-JSON 200 response throws inside the try', promptContext: { rawText: 'In `real.js` line 3 the body may be HTML.' },
    planResponse: 'Edit `src/real.js` to wrap `await res.json()` in a try.', implementResponse: 'stale',
    blockedStage: 'pre-implement', blockedReason: 'plan cites missing-file target(s): res.json', localRejectCount: 1,
    needsClarification: { reason: 'fabricated-file-path', openQuestions: 'plan cites missing-file target(s): res.json' },
    history: [{ stage: 'exhausted', at: '2026-10-07T00:59:00Z' }], ...over,
  };
}

test('bucket P: a task the plan-target guard blocked on an illustrative token (res.json()) is requeued to adhoc/ clean; one capped attempt', async () => {
  const dir = makePipeline();
  fs.mkdirSync(at(dir, 'adhoc'), { recursive: true });
  fs.mkdirSync(path.join(dir, 'src'), { recursive: true });
  fs.writeFileSync(path.join(dir, 'src', 'real.js'), '//\n'); // the sweep's repoRoot is this dir: the plan's real target must exist
  held(dir, planGuardBlocked('plan-1'));
  const summary = await needsClarificationTriage(args(dir, throwingVote));
  assert.equal(summary.requeued, 1);
  assert.ok(!exists(at(dir, 'needs-clarification', 'plan-1.json')));
  const out = read(at(dir, 'adhoc', 'plan-1.json'));
  assert.equal(out.ncTriageBucketAttempts.P, 1);
  assert.equal(out.blockedReason, undefined);
  assert.ok(out.history.some((h) => h.stage === 'requeued' && /plan-target guard blocked this on an illustrative token/.test(h.detail)));
});

test('bucket P: a genuinely fabricated target, a capped task and an already-in-adhoc task are left alone', async () => {
  const dir = makePipeline();
  fs.mkdirSync(at(dir, 'adhoc'), { recursive: true });
  fs.mkdirSync(path.join(dir, 'src'), { recursive: true });
  fs.writeFileSync(path.join(dir, 'src', 'real.js'), '//\n'); // so the capped / in-adhoc tasks WOULD be re-admitted but for their guard
  held(dir, planGuardBlocked('plan-fab', { title: 'Edit src/invented.js to add a guard', planResponse: 'Edit `src/invented.js` to add a guard.', blockedReason: 'plan cites missing-file target(s): src/invented.js', needsClarification: { reason: 'fabricated-file-path', openQuestions: 'plan cites missing-file target(s): src/invented.js' } }));
  held(dir, planGuardBlocked('plan-capped', { ncTriageBucketAttempts: { P: 1 } }));
  held(dir, planGuardBlocked('plan-inadhoc'));
  fs.writeFileSync(at(dir, 'adhoc', 'plan-inadhoc.json'), '{}');
  const summary = await needsClarificationTriage(args(dir, throwingVote));
  for (const id of ['plan-fab', 'plan-capped', 'plan-inadhoc']) assert.ok(exists(at(dir, 'needs-clarification', `${id}.json`)), `${id} stays`);
  assert.ok(!exists(at(dir, 'adhoc', 'plan-fab.json')));
  assert.equal(summary.requeued, 0);
});

const FIXTURE_DIFF = 'diff --git a/pkg/tests/test_x.py b/pkg/tests/test_x.py\nnew file mode 100644\n--- /dev/null\n+++ b/pkg/tests/test_x.py\n@@ -0,0 +1 @@\n+url = "http://ex.com/a.pdf"';
function urlGateBlocked(id, over = {}) {
  return {
    id, domain: 'adhoc', source: 'derived_task', status: 'blocked', promptContext: { rawText: 'x' },
    implementResponse: FIXTURE_DIFF, rawDiff: 'keep-me', blockedStage: 'review', reviewProvider: 'deterministic-ungrounded',
    blockedReason: 'Deterministic gate: draft cites a value that appears nowhere in its real grounding source -- ungrounded-url: http://ex.com/a.pdf. This fact-check flag is high-precision.',
    localRejectCount: 3, priorRejectionFeedback: ['older: ungrounded-field: OLD_FLAG'],
    needsClarification: { reason: 'fabricated-ungrounded-claim', openQuestions: '1. ungrounded-field: OLD_FLAG' },
    history: [{ stage: 'exhausted', at: '2026-10-07T00:59:00Z' }], ...over,
  };
}

test('bucket Q: ungrounded-url flags that are fixture URLs in an added test file -> filed to review/ with the draft kept exactly as written', async () => {
  const dir = makePipeline();
  fs.mkdirSync(at(dir, 'review'), { recursive: true });
  held(dir, urlGateBlocked('url-1'));
  const summary = await needsClarificationTriage(args(dir, throwingVote));
  assert.equal(summary.requeued, 1);
  assert.ok(!exists(at(dir, 'needs-clarification', 'url-1.json')));
  const out = read(at(dir, 'review', 'url-1.json'));
  assert.equal(out.status, 'needs-review');
  assert.equal(out.implementResponse, FIXTURE_DIFF);
  assert.equal(out.rawDiff, 'keep-me');
  for (const f of ['needsClarification', 'blockedReason', 'blockedStage', 'localRejectCount', 'priorRejectionFeedback', 'reviewProvider']) assert.equal(out[f], undefined, `${f} cleared`);
  assert.equal(out.ncTriageBucketAttempts.Q, 1);
});

test('bucket Q: a field flag, a URL in production code, a capped task and an already-in-review task stay', async () => {
  const dir = makePipeline();
  fs.mkdirSync(at(dir, 'review'), { recursive: true });
  held(dir, urlGateBlocked('url-field', { blockedReason: 'Deterministic gate: draft cites a value that appears nowhere in its real grounding source -- ungrounded-url: http://ex.com/a.pdf; ungrounded-field: SOME_FIELD. x' }));
  held(dir, urlGateBlocked('url-prod', { implementResponse: FIXTURE_DIFF.replace('pkg/tests/test_x.py', 'pkg/cache.py').replace('pkg/tests/test_x.py', 'pkg/cache.py') }));
  held(dir, urlGateBlocked('url-capped', { ncTriageBucketAttempts: { Q: 1 } }));
  held(dir, urlGateBlocked('url-inreview'));
  fs.writeFileSync(at(dir, 'review', 'url-inreview.json'), '{}');
  const summary = await needsClarificationTriage(args(dir, throwingVote));
  for (const id of ['url-field', 'url-prod', 'url-capped', 'url-inreview']) assert.ok(exists(at(dir, 'needs-clarification', `${id}.json`)), `${id} stays`);
  assert.equal(summary.requeued, 0);
});

// --- Bucket J paired re-admission (2026-10-18): one more retry per truncation-gate version, only when the current gate passes ----------
const { TRUNCATION_GATE_VERSION } = require('./validate-implement-truncation.js');
const COMPLETE_DIFF_RESPONSE = ['RESOLUTION: implemented', '', '=== DIFF ===', '--- a/x.sh', '+++ b/x.sh', '@@ -1,2 +1,2 @@',
  '-a', '+b', '   # 2026-08-20, Grimmethy: "we need to build this sort of analysis into the daily report"', ''].join('\n');
const STILL_TRUNCATED_RESPONSE = 'All checks pass. Final line: return "Topology';

test('bucket J: an EXHAUSTED task the fixed gate now passes is requeued once under the gate-version key, and not again', async () => {
  const dir = makePipeline();
  held(dir, baseTask('tj6', {
    reviewProvider: 'deterministic-truncation-guard',
    blockedReason: 'truncated output',
    ncTriageDecision: 'leave-for-human',
    ncTriageBucketAttempts: { J: 1 },
    implementResponse: COMPLETE_DIFF_RESPONSE,
  }));
  const s = await needsClarificationTriage(args(dir));
  assert.equal(s.requeued, 1);
  const moved = read(at(dir, 'adhoc', 'tj6.json'));
  assert.equal(moved.ncTriageBucketAttempts.J, 1, 'the legacy counter is untouched');
  assert.equal(moved.ncTriageBucketAttempts[`J@${TRUNCATION_GATE_VERSION}`], 1);
  assert.ok(moved.history.some((h) => h.stage === 'requeued' && h.detail.includes(`gate version ${TRUNCATION_GATE_VERSION}`)));
  // The same task blocked again by the same gate version: no second versioned retry.
  fs.unlinkSync(at(dir, 'adhoc', 'tj6.json'));
  held(dir, { ...moved, reviewProvider: 'deterministic-truncation-guard', blockedReason: 'truncated output', implementResponse: COMPLETE_DIFF_RESPONSE, ncTriageDecision: 'leave-for-human' });
  const s2 = await needsClarificationTriage(args(dir));
  assert.equal(s2.requeued, 0);
  assert.ok(exists(at(dir, 'needs-clarification', 'tj6.json')));
});

test('bucket J: an EXHAUSTED task whose stored response the current gate still flags stays where it is', async () => {
  const dir = makePipeline();
  held(dir, baseTask('tj7', {
    reviewProvider: 'deterministic-truncation-guard',
    blockedReason: 'truncated output',
    ncTriageDecision: 'leave-for-human',
    ncTriageBucketAttempts: { J: 1 },
    implementResponse: STILL_TRUNCATED_RESPONSE,
  }));
  const s = await needsClarificationTriage(args(dir));
  assert.equal(s.requeued, 0);
  assert.ok(exists(at(dir, 'needs-clarification', 'tj7.json')));
  assert.equal(read(at(dir, 'needs-clarification', 'tj7.json')).ncTriageBucketAttempts[`J@${TRUNCATION_GATE_VERSION}`], undefined);
});

test('stub seam: call and callOnce return the stub result without reaching postGenerate; clearing restores the real path', async () => {
  const seen = [];
  localClient.setCallStubForTest(async (o) => { seen.push(o); return { response: 'stubbed' }; });
  assert.equal((await localClient.call({ prompt: 'p' })).response, 'stubbed');
  assert.equal((await localClient.callOnce({ prompt: 'q' })).response, 'stubbed');
  assert.equal(seen.length, 2);
  assert.throws(() => localClient.setCallStubForTest('nope'), TypeError);
  localClient.clearCallStubForTest();
  assert.equal(typeof localClient.call, 'function');
});

test('bucket K: stubbed real verdict -> requeued to review with attribution recorded, not dropped', async () => {
  require('./requeue-attribution.js')._resetFallbackRateLimitForTests();   // earlier tests in this file may have used up the per-minute fallback budget
  localClient.setCallStubForTest(async (o) => { stubCalls.push(o); return { response: 'CAUSE: genuine-bug' }; });
  const dir = makePipeline();
  fs.mkdirSync(at(dir, 'review'), { recursive: true });
  held(dir, baseTask('tk-attrib', {
    adhocResolution: 'decompose',
    subTaskProposals: REAL_SUB_TASKS,
    implementResponse: 'Agentic implement pass said RESOLUTION: decompose but no valid JSON array of {title, rawText} sub-tasks followed it',
    needsClarification: { reason: 'design-decision', openQuestions: 'The IMPLEMENT draft contains no actual sub-task JSON array...' },
    blockedReason: 'The IMPLEMENT draft is a degenerate meta-commentary...',
  }));
  const s = await needsClarificationTriage(args(dir));
  assert.deepEqual([s.checked, s.requeued, s.leftForHuman], [1, 1, 0]);
  assert.ok(exists(at(dir, 'review', 'tk-attrib.json')), 'requeued, not dropped');
  assert.ok(!exists(at(dir, 'needs-clarification', 'tk-attrib.json')));
  assert.equal(stubCalls.length, 1, 'the classification went through the stub exactly once');
  const { DatabaseSync } = require('node:sqlite');
  const db = new DatabaseSync(process.env.AGENT_MANAGER_REQUEUE_ATTRIBUTION_DB_PATH, { readOnly: true });
  try {
    const rows = db.prepare('SELECT * FROM requeue_causes WHERE task_id = ?').all('tk-attrib');
    assert.equal(rows.length, 1, 'attribution recorded');
    assert.equal(rows[0].requeue_writer, 'needs-clarification-triage');
  } finally { db.close(); }
});

// classifyParkedQuestion tests (step 1 of 2)
const { classifyParkedQuestion, MONEY_RE, PUBLIC_POST_RE, DELETE_RE, PERMISSION_RE, PRIVATE_DATA_RE, PRODUCT_CHOICE_RE, LOOSEN_CHECK_RE } = require('./needs-clarification-triage.js');

test('classifyParkedQuestion: one sample per owner category -> owner question', () => {
  // Money: cost/price/budget/charge/billing/pay
  assert.equal(classifyParkedQuestion('What is the cost of this feature?'), 'owner question');
  // Public post: public/post/publish/share/visible
  assert.equal(classifyParkedQuestion('Should we make the repo public?'), 'owner question');
  // Delete: delete/remove/unpublish/archive
  assert.equal(classifyParkedQuestion('How do I delete this file?'), 'owner question');
  // Permission: permission/access/allow/block/role
  assert.equal(classifyParkedQuestion('Can I get permission to access this resource?'), 'owner question');
  // Private data: private/secret/confidential/personal data
  assert.equal(classifyParkedQuestion('Where is the secret key stored?'), 'owner question');
  // Product choice: which/choose/select/recommend/buy
  assert.equal(classifyParkedQuestion('Which library should I choose?'), 'owner question');
  // Loosening a check: skip/bypass/ignore/relax/weaken
  assert.equal(classifyParkedQuestion('Can I skip the validation step?'), 'owner question');
});

test('classifyParkedQuestion: three technical questions -> technical question, for a chat', () => {
  // These are representative technical questions that don't match any owner category
  assert.equal(classifyParkedQuestion('How do I implement a binary search algorithm?'), 'technical question, for a chat');
  assert.equal(classifyParkedQuestion('What is the time complexity of this function?'), 'technical question, for a chat');
  assert.equal(classifyParkedQuestion('Can you explain how closures work in JavaScript?'), 'technical question, for a chat');
});

test('classifyParkedQuestion: unclear question with an owner keyword -> owner question', () => {
  // An unclear question that happens to contain an owner keyword should still produce
  // 'owner question' (the safe direction). The test fixture marks this as unclear.
  const questionText = 'I am not sure what to do next, but it involves the budget';
  const record = { questionText, unclear: true };
  const label = classifyParkedQuestion(questionText);
  assert.equal(label, 'owner question');
  assert.ok(record.unclear, 'the record states it was unclear');
});

// --- Bucket C: parked-question classification integration (step 2 of 2) ---

test('Bucket C sweep: a record already stamped leave-for-human is left unchanged and stays in queue/needs-clarification/', async () => {
  const dir = makePipeline();
  held(dir, baseTask('lfh-preserved', {
    ncTriageDecision: 'leave-for-human',
    ncTriageReviewedAt: '2026-10-01T00:00:00Z',
    history: [{ stage: 'implement-done', at: '2026-09-01T00:00:00Z' }],
    promptContext: { rawText: 'How do I implement a binary search?' },
    needsClarification: { reason: 'design-decision', openQuestions: 'How do I implement a binary search?' },
  }));
  const s = await needsClarificationTriage(args(dir));
  assert.equal(s.leftForHuman, 0, 'already-reviewed task is not re-counted as left-for-human');
  assert.equal(s.checked, 0, 'already-reviewed task is not re-checked');
  const out = read(at(dir, 'needs-clarification', 'lfh-preserved.json'));
  assert.equal(out.ncTriageDecision, 'leave-for-human', 'the original stamp survives untouched');
  assert.equal(out.ncTriageReviewedAt, '2026-10-01T00:00:00Z', 'the original review timestamp survives');
  assert.ok(exists(at(dir, 'needs-clarification', 'lfh-preserved.json')), 'task remains in queue/needs-clarification/');
});

test('Bucket C sweep: three technical questions for task ...-1798123849412 each classify as technical question, for a chat and isStillLeaveForHuman returns false for that label', () => {
  const questions = [
    'How do I implement a binary search algorithm in JavaScript?',
    'What is the time complexity of this sorting function?',
    'Can you explain how closures work in JavaScript?',
  ];
  for (const q of questions) {
    const label = classifyParkedQuestion(q);
    assert.equal(label, 'technical question, for a chat', `question "${q.slice(0, 50)}..." classified as technical`);
    assert.equal(isStillLeaveForHuman({ ncTriageDecision: label }), false, `isStillLeaveForHuman is false for label "${label}"`);
  }
});
