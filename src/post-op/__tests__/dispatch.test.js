'use strict';

const { test, afterEach } = require('node:test');
const assert = require('node:assert/strict');
const { dispatchPostOp } = require('../dispatch.js');
const { setEscalationSink } = require('../escalation.js');
const { ROLES } = require('../roles.js');

afterEach(() => setEscalationSink(null));

// Fake client: answers with text, or with an empty response for roles in emptyRoles.
function fakeClient(failingRoles = [], emptyRoles = []) {
  const calls = [];
  return {
    calls,
    async callOnce(opts) {
      calls.push(opts);
      if (failingRoles.includes(opts.source)) throw new Error(`${opts.source} unavailable`);
      if (emptyRoles.includes(opts.source)) return { response: '   ' };
      return { response: `answer from ${opts.source}` };
    },
  };
}

test('calls callOnce once per role and keeps each answer text in its sent status', async () => {
  const client = fakeClient();
  const statuses = await dispatchPostOp('f1', { featureId: 'f1' }, ['a', 'b', 'c'], client);
  assert.equal(client.calls.length, 3);
  assert.deepEqual(client.calls.map((c) => c.source), ['a', 'b', 'c']);
  assert.deepEqual(statuses, {
    a: { status: 'sent', answer: 'answer from a' },
    b: { status: 'sent', answer: 'answer from b' },
    c: { status: 'sent', answer: 'answer from c' },
  });
});

test('an empty answer is reported as failed with the error no answer, and escalated once', async () => {
  const cases = [];
  setEscalationSink((record) => cases.push(record));
  const client = fakeClient([], ['ceo']);
  const statuses = await dispatchPostOp('f1', { featureId: 'f1' }, ROLES, client);
  assert.equal(statuses.ceo.status, 'failed');
  assert.equal(statuses.ceo.error, 'no answer');
  assert.equal(statuses['dev-manager'].status, 'sent');
  assert.equal(statuses['dev-manager'].answer, 'answer from dev-manager');
  assert.equal(cases.length, 1);
  assert.equal(cases[0].role, 'ceo');
  assert.equal(cases[0].error, 'no answer');
});

test('an empty-string answer is failed with error no answer, for both return shapes', async () => {
  const cases = [];
  setEscalationSink((record) => cases.push(record));
  const client = {
    async callOnce(opts) {
      if (opts.source === 'a') return '';
      return { response: '' };
    },
  };
  const statuses = await dispatchPostOp('f1', { featureId: 'f1' }, ['a', 'b'], client);
  assert.deepEqual(statuses, {
    a: { status: 'failed', error: 'no answer' },
    b: { status: 'failed', error: 'no answer' },
  });
  assert.equal(cases.length, 2);
});

test('a whitespace-only answer is failed with error no answer, for both return shapes', async () => {
  const cases = [];
  setEscalationSink((record) => cases.push(record));
  const client = {
    async callOnce(opts) {
      if (opts.source === 'a') return '  \n\t ';
      return { response: '  \n\t ' };
    },
  };
  const statuses = await dispatchPostOp('f1', { featureId: 'f1' }, ['a', 'b'], client);
  assert.deepEqual(statuses, {
    a: { status: 'failed', error: 'no answer' },
    b: { status: 'failed', error: 'no answer' },
  });
  assert.equal(cases.length, 2);
});

test('each failed role is escalated once with stage dispatch, its role and the no answer error', async () => {
  const cases = [];
  setEscalationSink((record) => cases.push(record));
  const client = fakeClient([], ['ceo', 'dev-manager']);
  await dispatchPostOp('f1', { featureId: 'f1' }, ROLES, client);
  const byRole = Object.fromEntries(cases.map((c) => [c.role, c]));
  assert.equal(cases.length, 2);
  assert.equal(byRole.ceo.stage, 'dispatch');
  assert.equal(byRole.ceo.featureId, 'f1');
  assert.equal(byRole.ceo.error, 'no answer');
  assert.equal(byRole['dev-manager'].stage, 'dispatch');
  assert.equal(byRole['dev-manager'].error, 'no answer');
});

test('one role erroring does not stop the other; only the failed role is escalated', async () => {
  const cases = [];
  setEscalationSink((record) => cases.push(record));
  const client = fakeClient(['dev-manager']);
  const statuses = await dispatchPostOp('f1', { featureId: 'f1' }, ROLES, client);

  assert.equal(client.calls.length, 2);
  assert.equal(statuses.ceo.status, 'sent');
  assert.equal(statuses['dev-manager'].status, 'failed');
  assert.match(statuses['dev-manager'].error.message, /dev-manager unavailable/);

  assert.equal(cases.length, 1);
  assert.equal(cases[0].role, 'dev-manager');
  assert.equal(cases[0].stage, 'dispatch');
  assert.strictEqual(cases[0].error, statuses['dev-manager'].error);
});

test('an escalation sink failure re-throws after every role has been processed', async () => {
  setEscalationSink(() => { throw new Error('sink down'); });
  const client = fakeClient(['dev-manager']);
  await assert.rejects(
    dispatchPostOp('f1', { featureId: 'f1' }, ROLES, client),
    (err) => {
      assert.match(err.message, /sink down/);
      assert.equal(err.dispatchStatus.ceo.status, 'sent');
      assert.equal(err.dispatchStatus['dev-manager'].status, 'failed');
      return true;
    },
  );
  assert.equal(client.calls.length, 2);
});

test('when escalate throws for every failed role, all roles are processed and dispatchStatus covers all of them', async () => {
  setEscalationSink(() => { throw new Error('sink down'); });
  const client = fakeClient(['dev-manager'], ['ceo']);
  await assert.rejects(
    dispatchPostOp('f1', { featureId: 'f1' }, ROLES, client),
    (err) => {
      assert.match(err.message, /sink down/);
      assert.deepEqual(Object.keys(err.dispatchStatus).sort(), [...ROLES].sort());
      assert.equal(err.dispatchStatus.ceo.status, 'failed');
      assert.equal(err.dispatchStatus.ceo.error, 'no answer');
      assert.equal(err.dispatchStatus['dev-manager'].status, 'failed');
      return true;
    },
  );
  assert.equal(client.calls.length, ROLES.length);
});

test('a review cut off at the output limit is failed with output limit reached, keeps no partial text, and is escalated once', async () => {
  const cases = [];
  setEscalationSink((record) => cases.push(record));
  const client = {
    async callOnce(opts) {
      if (opts.source === 'ceo') return { response: 'half a tabl', done_reason: 'length' };
      return { response: `answer from ${opts.source}`, done_reason: 'stop' };
    },
  };
  const statuses = await dispatchPostOp('f1', { featureId: 'f1' }, ROLES, client);
  assert.equal(statuses.ceo.status, 'failed');
  assert.equal(statuses.ceo.error, 'output limit reached');
  assert.equal('answer' in statuses.ceo, false);
  assert.equal(statuses['dev-manager'].status, 'sent');
  assert.equal(cases.length, 1);
  assert.equal(cases[0].role, 'ceo');
  assert.equal(cases[0].error, 'output limit reached');
});

test('the prompt states the piece, first-try and share counts computed from the record', async () => {
  const triesPerPiece = {};
  for (let i = 0; i < 45; i++) triesPerPiece[`p${i}`] = i < 33 ? 1 : 2;
  const client = fakeClient();
  await dispatchPostOp('f1', { featureId: 'f1', triesPerPiece, firstTryPasses: 33, stalls: [] }, ['a'], client);
  const prompt = client.calls[0].prompt;
  assert.match(prompt, /45 pieces/);
  assert.match(prompt, /33 first-try passes/);
  assert.match(prompt, /73% first-try/);
});
