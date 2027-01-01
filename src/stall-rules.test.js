'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { decideByRule, RULES } = require('./stall-rules');
const { ACTIONS } = require('./manager-action');

// Fixtures use placeholder ids only: no task text, paths or email.

// Real record: question-stalled-critical-task-ff-53-after-a-merge-the-next-step-of-t-1798160978945-483801
// Recorded answer: leave (claimed or moved since). Requeued and abandoned history entries -> movedSinceStall.
const MOVED = {
  stage: 'unclaimed',
  claimed: false,
  movedSinceStall: true,
  waitsOnUnmerged: false,
  premiumPriority: false,
  blockedSinceAnswer: false,
};

// NO REAL RECORD for this rule. Built from the ff-53 record 483801 with movedSinceStall and waitsOnUnmerged changed.
const WAITS = {
  stage: 'unclaimed',
  claimed: false,
  movedSinceStall: false,
  waitsOnUnmerged: true,
  premiumPriority: false,
  blockedSinceAnswer: false,
};

// Real record: question-stalled-critical-task-ff-20-show-the-toggle-in-the-chat-page-1798115477425-98767f
// Recorded answer: pin. Record says "premium already"; grimm blocked the task once since the answer.
// premiumPriority and blockedSinceAnswer are read from that text.
const PIN = {
  stage: 'unclaimed',
  claimed: false,
  movedSinceStall: false,
  waitsOnUnmerged: false,
  premiumPriority: true,
  blockedSinceAnswer: true,
};

// Real record: question-stalled-critical-task-ff-46-the-questions-page-shows-each-st-1798114585662-7ce03f
// Recorded answer: premium. OPERATOR-PERMITTED CHANGE: the record has premiumPriority true, which does not
// lead to this rule; premiumPriority is set to false here. This fixture does NOT match the record as-is.
const PREMIUM = {
  stage: 'unclaimed',
  claimed: false,
  movedSinceStall: false,
  waitsOnUnmerged: false,
  premiumPriority: false,
  blockedSinceAnswer: false,
};

// Real record ff-46 7ce03f as-is (premiumPriority true, nothing blocked since): no rule fits -> null.
const FF46_AS_IS = { ...PREMIUM, premiumPriority: true };

// Real record: question-stalled-critical-task-ff-53-after-a-merge-the-next-step-of-t-1798160814695-1e4bf2
// Stage blocked. The recorded answer is leave, but the acceptance criteria require null for blocked stalls.
const BLOCKED = { ...MOVED, stage: 'blocked', movedSinceStall: false };

const NEEDS_CLARIFICATION = { ...MOVED, stage: 'needs-clarification', movedSinceStall: false };

test('moved-or-claimed rule: real ff-53 record 483801 -> leave', () => {
  const r = decideByRule(MOVED);
  assert.equal(r.action, 'leave');
  assert.equal(r.rule, 'moved-or-claimed');
});

test('waits-on-unmerged rule: built from ff-53 483801 with waitsOnUnmerged changed -> leave', () => {
  const r = decideByRule(WAITS);
  assert.equal(r.action, 'leave');
  assert.equal(r.rule, 'waits-on-unmerged');
});

test('pin-held-premium rule: real ff-20 record 98767f -> pin', () => {
  const r = decideByRule(PIN);
  assert.equal(r.action, 'pin');
  assert.equal(r.rule, 'pin-held-premium');
});

test('premium-unclaimed rule: ff-46 record 7ce03f with premiumPriority CHANGED to false -> premium', () => {
  const r = decideByRule(PREMIUM);
  assert.equal(r.action, 'premium');
  assert.equal(r.rule, 'premium-unclaimed');
});

test('ff-46 record as-is matches no rule -> null', () => {
  assert.equal(decideByRule(FF46_AS_IS), null);
});

test('blocked stall returns null (ff-53 record 1e4bf2)', () => {
  assert.equal(decideByRule(BLOCKED), null);
});

test('blocked stall returns null even when movedSinceStall and claimed are true', () => {
  assert.equal(decideByRule({ ...BLOCKED, movedSinceStall: true, claimed: true }), null);
});

test('needs-clarification stall returns null even when movedSinceStall and claimed are true', () => {
  assert.equal(decideByRule({ ...NEEDS_CLARIFICATION, movedSinceStall: true, claimed: true }), null);
});

test('ordinary non-model stage keeps the moved-or-claimed rule', () => {
  const r = decideByRule({ ...MOVED, stage: 'unclaimed' });
  assert.ok(r);
  assert.equal(r.rule, 'moved-or-claimed');
});

test('needs-clarification stall returns null', () => {
  assert.equal(decideByRule(NEEDS_CLARIFICATION), null);
});

test('a missing required fact returns null', () => {
  const { claimed, ...missing } = MOVED;
  assert.equal(decideByRule(missing), null);
});

test('a rule whose action is outside ACTIONS is never returned', () => {
  const rogue = [{ id: 'rogue', action: 'approve-everything', match: () => true, reason: () => 'x' }];
  assert.equal(decideByRule(MOVED, rogue), null);
});

test('every non-null action from the real fixtures is in ACTIONS', () => {
  for (const f of [MOVED, WAITS, PIN, PREMIUM]) {
    const r = decideByRule(f);
    assert.ok(r, 'expected a decision');
    assert.ok(ACTIONS.includes(r.action), `${r.action} not in ACTIONS`);
  }
  for (const rule of RULES) assert.ok(ACTIONS.includes(rule.action));
});

test('a premium task on one lane\'s skip list is left alone once; the second time the model steps take it', () => {
  const facts = { ...MOVED, movedSinceStall: false, premiumPriority: true, onSkipList: true, skipListLeftBefore: false };
  const got = decideByRule(facts);
  assert.equal(got.rule, 'lane-skip-list');
  assert.equal(got.action, 'leave');
  assert.equal(decideByRule({ ...facts, skipListLeftBefore: true }), null);
  assert.equal(decideByRule({ ...facts, skipListLeftBefore: undefined }), null);
  assert.equal(decideByRule({ ...facts, onSkipList: false }), null);
  assert.equal(decideByRule({ ...facts, stage: 'blocked' }), null);
  assert.equal(decideByRule({ ...facts, waitsOnUnmerged: true }).rule, 'waits-on-unmerged');
});
