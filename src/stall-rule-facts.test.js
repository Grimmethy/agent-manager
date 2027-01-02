'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { ruleFacts } = require('./stall-rule-facts');
const { decideByRule } = require('./stall-rules');

// Fixtures only: no disk, network or process spawn.
const ASKED = '2026-01-01T00:00:00.000Z';
const BEFORE = '2025-12-31T00:00:00.000Z';
const AFTER = '2026-01-02T00:00:00.000Z';
const ALL_MERGED = () => true;

// A plain unclaimed record: created before the question, nothing blocked or moved since.
const plain = (extra = {}) => ({
  id: 'fixture-task',
  premiumPriority: false,
  history: [{ stage: 'created', at: BEFORE }],
  ...extra,
});

const facts = (record, extra = {}) => ruleFacts({
  record,
  folder: 'pending',
  stalled: { id: 'fixture-task', stage: 'unclaimed' },
  askedAt: ASKED,
  dependencyMerged: ALL_MERGED,
  ...extra,
});

test('stage: a task in pending has the stall\'s own stage (true case)', () => {
  assert.equal(facts(plain()).stage, 'unclaimed');
});

test('stage: another folder gives that stage, not unclaimed (false case)', () => {
  assert.equal(facts(plain(), { folder: 'blocked' }).stage, 'blocked');
});

test('stage: no folder is unknown (unknown case)', () => {
  assert.equal(facts(plain(), { folder: undefined }).stage, undefined);
});

test('claimed: a claimedBy record is claimed (true case)', () => {
  assert.equal(facts(plain({ claimedBy: 'lane-1' })).claimed, true);
});

test('claimed: a record with no hold is not claimed (false case)', () => {
  assert.equal(facts(plain()).claimed, false);
});

test('claimed: no record is unknown (unknown case)', () => {
  assert.equal(facts(undefined).claimed, undefined);
});

test('movedSinceStall: a requeue after the question is moved (true case)', () => {
  const r = plain({ history: [{ stage: 'created', at: BEFORE }, { stage: 'requeued', at: AFTER }] });
  assert.equal(facts(r).movedSinceStall, true);
});

test('movedSinceStall: only earlier history is not moved (false case)', () => {
  assert.equal(facts(plain()).movedSinceStall, false);
});

test('movedSinceStall: no askedAt is unknown (unknown case)', () => {
  assert.equal(facts(plain(), { askedAt: undefined }).movedSinceStall, undefined);
});

test('waitsOnUnmerged: an unmerged dependency waits (true case)', () => {
  const r = facts(plain({ dependsOn: ['t0'] }), { dependencyMerged: () => false });
  assert.equal(r.waitsOnUnmerged, true);
});

test('waitsOnUnmerged: all dependencies merged do not wait (false case)', () => {
  assert.equal(facts(plain({ dependsOn: ['t0'] })).waitsOnUnmerged, false);
});

test('waitsOnUnmerged: a throwing dependencyMerged is unknown (unknown case)', () => {
  const throwing = () => { throw new Error('fixture failure'); };
  assert.equal(facts(plain({ dependsOn: ['t0'] }), { dependencyMerged: throwing }).waitsOnUnmerged, undefined);
});

test('premiumPriority: a premium record is premium (true case)', () => {
  assert.equal(facts(plain({ premiumPriority: true })).premiumPriority, true);
});

test('premiumPriority: a non-premium record is not premium (false case)', () => {
  assert.equal(facts(plain()).premiumPriority, false);
});

test('premiumPriority: a record without the field is not premium', () => {
  const { premiumPriority, ...noPremium } = plain();
  assert.equal(facts(noPremium).premiumPriority, false);
});

test('premiumPriority: no record is unknown (unknown case)', () => {
  assert.equal(facts(undefined).premiumPriority, undefined);
});

test('claimed: a task lent to another node is claimed', () => {
  assert.equal(facts(plain({ leasedTo: 'node-a' })).claimed, true);
});

test('stage: a stall with no stage is unknown', () => {
  assert.equal(facts(plain(), { stalled: { id: 'fixture-task' } }).stage, undefined);
});

test('blockedSinceAnswer: a block after the question (true case)', () => {
  const r = plain({ history: [{ stage: 'created', at: BEFORE }, { stage: 'blocked', at: AFTER }] });
  assert.equal(facts(r).blockedSinceAnswer, true);
});

test('blockedSinceAnswer: a block by a lane on another node counts', () => {
  const r = plain({ history: [{ stage: 'created', at: BEFORE }, { stage: 'node-blocked node-a', at: AFTER }] });
  assert.equal(facts(r).blockedSinceAnswer, true);
});

test('blockedSinceAnswer: no block after the question (false case)', () => {
  assert.equal(facts(plain()).blockedSinceAnswer, false);
});

test('blockedSinceAnswer: no askedAt is unknown (unknown case)', () => {
  assert.equal(facts(plain(), { askedAt: undefined }).blockedSinceAnswer, undefined);
});

test('moved-or-claimed: a claimed task decides leave through decideByRule', () => {
  const r = decideByRule(facts(plain({ claimedBy: 'lane-1' })));
  assert.equal(r.action, 'leave');
  assert.equal(r.rule, 'moved-or-claimed');
});

test('waits-on-unmerged: an unmerged dependency decides leave through decideByRule', () => {
  const r = decideByRule(facts(plain({ dependsOn: ['t0'] }), { dependencyMerged: () => false }));
  assert.equal(r.action, 'leave');
  assert.equal(r.rule, 'waits-on-unmerged');
});

test('pin-held-premium: a premium task blocked since the answer decides pin through decideByRule', () => {
  const r = decideByRule(facts(plain({
    premiumPriority: true,
    history: [{ stage: 'created', at: BEFORE }, { stage: 'blocked', at: AFTER }],
  })));
  assert.equal(r.action, 'pin');
  assert.equal(r.rule, 'pin-held-premium');
});

test('premium-unclaimed: an unclaimed non-premium task decides premium through decideByRule', () => {
  const r = decideByRule(facts(plain()));
  assert.equal(r.action, 'premium');
  assert.equal(r.rule, 'premium-unclaimed');
});

test('an unknown fact makes decideByRule return null', () => {
  assert.equal(decideByRule(facts(plain(), { askedAt: undefined })), null);
});

test('the skip-list facts come from the reason the dispatcher really gives and from the history line the rule leaves', () => {
  const source = require('node:fs').readFileSync(require('node:path').join(__dirname, 'dispatch-claim.js'), 'utf8');
  const reason = source.match(/const REASON_SKIP_LIST = "([^"]+)"/)[1];
  const read = (detail, why = reason) => ruleFacts({
    record: { premiumPriority: true, history: detail ? [{ stage: 'manager-action-left-alone', at: '2026-12-27T00:00:00.000Z', detail }] : [] },
    folder: 'pending', stalled: { stage: 'unclaimed', reason: why }, askedAt: '2026-12-27T01:00:00.000Z',
  });
  assert.equal(read().onSkipList, true);
  assert.equal(read().skipListLeftBefore, false);
  assert.equal(read('dev-manager (rule: lane-skip-list): leave: on one lane\'s skip list').skipListLeftBefore, true);
  assert.equal(read('dev-manager (sonnet): leave: fine').skipListLeftBefore, false);
  assert.equal(read(null, 'passed over: below a task that is not critical or pinned').onSkipList, false);
});
