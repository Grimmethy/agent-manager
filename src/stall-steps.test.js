'use strict';

const { test } = require('node:test');
const assert = require('node:assert');
const { runSteps } = require('./stall-steps.js');
const { PINNED_NUM_CTX } = require('./gpu-capacity.js');

// An injected call spy: returns the next scripted reply, or throws it when it is an Error.
function spy(replies) {
  const calls = [];
  const call = async (prompt) => {
    calls.push(prompt);
    const next = replies[calls.length - 1];
    if (next instanceof Error) throw next;
    return next;
  };
  return { call, calls };
}

const GOOD = [
  '{"kind":"other","basis":"the lane sat idle with no owner"}',
  '{"action":"answer","reason":"the owner settles it here"}',
  '{"answer":"Restart the lane.","evidence":"log line 4 shows the stall"}',
];

test('three good replies give one reply the handler parser accepts', async () => {
  const { call, calls } = spy(GOOD);
  const reply = await runSteps({ task: 'HUB0001' }, 'function x() {}', call);
  assert.strictEqual(calls.length, 3);
  assert.strictEqual(reply.escalate, undefined);
  assert.strictEqual(reply.kind, 'other');
  assert.strictEqual(reply.action, 'answer');
  assert.strictEqual(reply.answer, 'Restart the lane.');
  assert.strictEqual(reply.basis, 'the lane sat idle with no owner');
  assert.strictEqual(reply.evidence, 'log line 4 shows the stall');
});

test('a failed cause step makes no further call', async () => {
  const { call, calls } = spy(['no json here', GOOD[1], GOOD[2]]);
  const r = await runSteps({}, '', call);
  assert.strictEqual(calls.length, 1);
  assert.strictEqual(r.escalate, true);
  assert.strictEqual(r.step, 'cause');
  assert.match(r.reason, /no JSON object/);
  assert.deepStrictEqual(r.found, {});
});

test('a prompt over the limit is not sent', async () => {
  const { call, calls } = spy(GOOD);
  const r = await runSteps('x'.repeat(4 * PINNED_NUM_CTX), '', call);
  assert.strictEqual(calls.length, 0);
  assert.strictEqual(r.escalate, true);
  assert.strictEqual(r.step, 'cause');
  assert.match(r.reason, /over limit/);
});

test('a thrown call returns escalate with the step and reason and no further call', async () => {
  const { call, calls } = spy([GOOD[0], new Error('socket hang up')]);
  const r = await runSteps({}, '', call);
  assert.strictEqual(calls.length, 2);
  assert.strictEqual(r.escalate, true);
  assert.strictEqual(r.step, 'action');
  assert.match(r.reason, /socket hang up/);
  assert.deepStrictEqual(Object.keys(r.found), ['cause']);
});

test('FF-11: the escalate answer has the raw reply of the failed step, and none when no reply came', async () => {
  const { runSteps: go, PROMPT_LIMIT_TOKENS: limit } = require('./stall-steps.js');
  assert.strictEqual((await go({}, {}, async () => ({ response: 'words only' }))).reply, 'words only');
  assert.ok(!('reply' in await go({}, {}, async () => { throw new Error('down'); })));
  assert.ok(!('reply' in await go('x'.repeat(limit * 5), {}, async () => 'never asked')));
});
