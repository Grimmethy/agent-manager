'use strict';

const { test, afterEach } = require('node:test');
const assert = require('node:assert/strict');
const { dispatchPostOp } = require('../dispatch.js');
const { setEscalationSink } = require('../escalation.js');
const { ROLES } = require('../roles.js');

afterEach(() => setEscalationSink(null));

function fakeClient(failingRoles = []) {
  const calls = [];
  return {
    calls,
    async callOnce(opts) {
      calls.push(opts);
      if (failingRoles.includes(opts.source)) throw new Error(`${opts.source} unavailable`);
      return { text: 'ok' };
    },
  };
}

test('calls callOnce once per role in the roles argument', async () => {
  const client = fakeClient();
  const statuses = await dispatchPostOp('f1', { featureId: 'f1' }, ['a', 'b', 'c'], client);
  assert.equal(client.calls.length, 3);
  assert.deepEqual(client.calls.map((c) => c.source), ['a', 'b', 'c']);
  assert.deepEqual(statuses, { a: { status: 'sent' }, b: { status: 'sent' }, c: { status: 'sent' } });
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
