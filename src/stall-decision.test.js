'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { ACTIONS, narrow, buildPrompt, parse, check, decide, OWNER_ONLY } = require('./stall-decision.js');

const FACTS_CLARIFY = {
  cause: 'needs-clarification',
  quote: 'stopText: the request contradicts itself on the file path',
  stage: 'stalled',
  history: [],
};

const FACTS_BLOCKED = {
  cause: 'blocked',
  quote: 'stopText: waiting on external review',
  stage: 'stalled',
  history: [],
};

const FACTS_DRAFT = {
  cause: 'draft wrong',
  quote: 'stopText: the draft at src/widget.js:12 returned the wrong value',
  stage: 'stalled',
  history: [{ action: 'correction', by: 'dev-manager' }],
};

const FACTS_ALL_TRIED = {
  cause: 'draft wrong',
  quote: 'stopText: the draft is wrong',
  stage: 'stalled',
  history: [
    { action: 'answer', by: 'dev-manager' },
    { action: 'correction', by: 'dev-manager' },
    { action: 'pin', by: 'dev-manager' },
    { action: 'give-to-idle-lane', by: 'dev-manager' },
    { action: 'premium', by: 'dev-manager' },
    { action: 'file-fix', by: 'dev-manager' },
    { action: 'leave', by: 'dev-manager' },
    { action: 'rewrite', by: 'dev-manager' },
  ],
};

test('ACTIONS matches manager-action.js', () => {
  assert.deepEqual(ACTIONS, ['answer', 'correction', 'pin', 'give-to-idle-lane', 'premium', 'file-fix', 'leave', 'rewrite']);
});

test('narrow: needs-clarification excludes correction', () => {
  const result = narrow(ACTIONS, FACTS_CLARIFY);
  assert.ok(!result.includes('correction'), `correction should be excluded but result was: ${result}`);
  assert.ok(result.includes('answer'), 'answer should remain');
});

test('narrow: blocked excludes answer', () => {
  const result = narrow(ACTIONS, FACTS_BLOCKED);
  assert.ok(!result.includes('answer'), `answer should be excluded but result was: ${result}`);
  assert.ok(result.includes('correction'), 'correction should remain');
});

test('narrow: removes actions already tried on this stall', () => {
  const result = narrow(ACTIONS, FACTS_DRAFT);
  assert.ok(!result.includes('correction'), `correction should be excluded (already tried), result was: ${result}`);
  assert.ok(result.includes('answer'), 'answer should remain');
});

test('narrow: returns empty array when all actions are exhausted', () => {
  const result = narrow(ACTIONS, FACTS_ALL_TRIED);
  assert.deepEqual(result, [], `expected empty but got: ${result}`);
});

test('narrow: OWNER_ONLY reads chain.json ownerOnlyKinds at call time', () => {
  // OWNER_ONLY is a function, not a value: it reads chain.json on every call.
  // Verify it returns the list from the actual chain.json (which has no owner-only actions by default).
  const list = OWNER_ONLY();
  assert.ok(Array.isArray(list), 'OWNER_ONLY returns an array');
});

test('parse accepts a listed action with a reason', () => {
  const r = parse('{"action": "pin", "reason": "it needs attention now"}');
  assert.equal(r.ok, true);
  assert.equal(r.action, 'pin');
  assert.equal(r.reason, 'it needs attention now');
});

test('parse fails on empty action', () => {
  const r = parse('{"action": "", "reason": "x"}');
  assert.equal(r.ok, false);
  assert.match(r.reason, /no action/);
});

test('parse fails on non-JSON', () => {
  const r = parse('just text');
  assert.equal(r.ok, false);
  assert.match(r.reason, /no JSON/);
});

test('check passes when action is in the allowed list', () => {
  const allowed = ['answer', 'correction', 'pin'];
  const c = check({ ok: true, action: 'pin', reason: 'x' }, allowed);
  assert.equal(c.ok, true);
});

test('check fails when action is not in the allowed list', () => {
  const allowed = ['answer', 'correction'];
  const c = check({ ok: true, action: 'pin', reason: 'x' }, allowed);
  assert.equal(c.ok, false);
  assert.match(c.reason, /not in the allowed list/);
});

test('check fails on a bad parse result', () => {
  const c = check({ ok: false, reason: 'bad' }, ['a']);
  assert.equal(c.ok, false);
  assert.match(c.reason, /bad/);
});

test('buildPrompt includes the narrowed allowed list in the prompt', () => {
  const { prompt, allowed } = buildPrompt(FACTS_CLARIFY, 'some code', []);
  assert.ok(!allowed.includes('correction'), 'correction should be narrowed out');
  assert.ok(prompt.includes('pin'));
  assert.ok(prompt.includes('answer'));
});

test('decide: blocked stall never offers answer', async () => {
  let callOnceCalled = false;
  const d = await decide(FACTS_BLOCKED, 'code', [], {
    callOnce: async () => {
      callOnceCalled = true;
      return { response: '{"action": "answer", "reason": "x"}' };
    },
  });
  // The narrowed list excludes 'answer', so even if the model says it, check fails.
  assert.equal(d.status, 'failed');
  assert.match(d.reason, /not in the allowed list/);
});

test('decide: an action already tried is not offered', async () => {
  let callOnceCalled = false;
  const d = await decide(FACTS_DRAFT, 'code', [], {
    callOnce: async () => {
      callOnceCalled = true;
      return { response: '{"action": "correction", "reason": "x"}' };
    },
  });
  assert.equal(d.status, 'failed');
  assert.match(d.reason, /not in the allowed list/);
});

test('decide: single remaining action is returned with no model call', async () => {
  // facts where only one action ('answer') survives narrowing:
  // cause 'draft wrong' excludes nothing; history has all 7 others.
  const singleFacts = {
    cause: 'draft wrong',
    quote: 'the draft is wrong',
    stage: 'stalled',
    history: [
      { action: 'correction', by: 'dm' },
      { action: 'pin', by: 'dm' },
      { action: 'give-to-idle-lane', by: 'dm' },
      { action: 'premium', by: 'dm' },
      { action: 'file-fix', by: 'dm' },
      { action: 'leave', by: 'dm' },
      { action: 'rewrite', by: 'dm' },
    ],
  };
  let callOnceCalled = false;
  const d = await decide(singleFacts, 'code', [], {
    callOnce: async () => {
      callOnceCalled = true;
      return { response: '{"action": "bogus", "reason": "x"}' };
    },
  });
  assert.equal(d.status, 'ok');
  assert.equal(d.action, 'answer');
  assert.equal(callOnceCalled, false, 'callOnce should NOT have been called');
});

test('decide: no action fits returns status failed', async () => {
  let callOnceCalled = false;
  const d = await decide(FACTS_ALL_TRIED, 'code', [], {
    callOnce: async () => {
      callOnceCalled = true;
      return { response: '{"action": "answer", "reason": "x"}' };
    },
  });
  assert.equal(d.status, 'failed');
  assert.match(d.reason, /no action fits/);
  assert.equal(callOnceCalled, false, 'callOnce should NOT have been called');
});

test('decide: reply not on list returns status failed', async () => {
  // Force a multi-candidate scenario with a bad reply
  const multiFacts = {
    cause: 'draft wrong',
    quote: 'x',
    stage: 'stalled',
    history: [],
  };
  const d = await decide(multiFacts, 'code', [], {
    callOnce: async () => {
      return { response: '{"action": "bogus", "reason": "x"}' };
    },
  });
  assert.equal(d.status, 'failed');
  assert.match(d.reason, /not in the allowed list/);
});

test('decide: model throw reports failed', async () => {
  const d = await decide(FACTS_DRAFT, 'code', [], {
    callOnce: async () => { throw new Error('connection refused'); },
  });
  assert.equal(d.status, 'failed');
  assert.match(d.reason, /connection refused/);
});
