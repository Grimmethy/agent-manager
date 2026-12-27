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
  '{"answer":"Restart the lane.","evidence":"log line 4 shows the lane idle"}',
];

test('three good replies give one reply the handler parser accepts', async () => {
  const { call, calls } = spy(GOOD);
  const reply = await runSteps({ task: 'HUB0001', history: 'x\nLog line 4 shows  the lane "idle"' }, 'function x() {}', call);
  assert.strictEqual(calls.length, 3);
  assert.strictEqual(reply.escalate, undefined);
  assert.strictEqual(reply.kind, 'other');
  assert.strictEqual(reply.action, 'answer');
  assert.strictEqual(reply.answer, 'Restart the lane.');
  assert.strictEqual(reply.basis, 'the lane sat idle with no owner');
  assert.strictEqual(reply.evidence, 'log line 4 shows the lane idle');
  assert.deepStrictEqual(reply.do, { action: 'answer', text: 'Restart the lane.', reason: 'the owner settles it here' });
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

test('each prompt shows the closed list the reply must choose from', async () => {
  const { replyKinds } = require('./question-handler.js');
  const { call, calls } = spy(GOOD);
  await runSteps({ history: 'log line 4 shows the lane idle' }, '', call, { stage: 'unclaimed' });
  const kinds = replyKinds();
  for (const k of [...kinds.ownerOnly, ...kinds.settled, kinds.other]) assert.ok(calls[0].includes(k), `the cause prompt lists ${k}`);
  for (const a of ['answer', 'correction', 'leave', 'up', 'bigger']) assert.ok(calls[1].includes(`- ${a}: `), `the action prompt lists ${a}`);
  assert.match(calls[2], /The chosen action is "answer"/);
});

test('a kind off the list stops at the cause step, which names it', async () => {
  const { call, calls } = spy(['{"kind":"design-decision","basis":"b"}']);
  const r = await runSteps({}, '', call);
  assert.strictEqual(calls.length, 1);
  assert.strictEqual(r.step, 'cause');
  assert.strictEqual(r.reason, 'unknown kind "design-decision"');
});

test('a stopped task is never left alone, a tried action is not offered again, and an action off the list escalates', async () => {
  const at = async (action, about) => (await runSteps({}, '', spy([GOOD[0], JSON.stringify({ action, reason: 'r' })]).call, about));
  for (const stage of ['blocked', 'needs-clarification']) assert.match((await at('leave', { stage })).reason, /unknown action "leave"/);
  assert.match((await at('correction', { stage: 'blocked', earlier: [{ action: 'correction', text: 't' }] })).reason, /unknown action "correction"/);
  assert.match((await at('correction', { stage: 'blocked', stop: 'Deterministic gate: executed verification failed -- tests FAIL: one' })).reason, /unknown action "correction"/);
  assert.match((await at('rewrite', { stage: 'blocked' })).reason, /unknown action "rewrite"/);
  assert.match((await at('bigger', { stage: 'blocked' })).reason, /asked for the bigger read: r/);
});

test('a text with invented evidence, an unknown file or a dropped test escalates', async () => {
  const facts = { stopText: 'src/a.js: load() is missing' };
  const say = async (answer, evidence) => (await runSteps(facts, '', spy([GOOD[0], '{"action":"correction","reason":"r"}', JSON.stringify({ answer, evidence })]).call, { stage: 'blocked' }));
  assert.match((await say('Add load() to src/a.js.', 'src/b.js:9 throws')).reason, /evidence is not in the text/);
  assert.match((await say('Add load() to src/zzz.js.', 'load() is missing')).reason, /unknown name: src\/zzz.js/);
  assert.match((await say('Skip the test in src/a.js.', 'load() is missing')).reason, /forbidden phrase/);
  assert.strictEqual((await say('Add load() to src/a.js.', 'load() is missing')).do.action, 'correction');
});
