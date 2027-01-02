'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { DEVELOPER_CHAIN } = require('./developer-escalation.js');
const { escalateToNextDeveloper } = require('./developer-escalation-logic.js');

test('chain order is sonnet-developer, opus-developer, dev-manager, ceo', () => {
  assert.deepEqual(DEVELOPER_CHAIN, ['sonnet-developer', 'opus-developer', 'dev-manager', 'ceo']);
});

test('with cutSmaller true, each of the first three levels returns the next level', () => {
  const task = { cutSmaller: true };
  const a = escalateToNextDeveloper(task, 'sonnet-developer', []);
  assert.equal(a.state, 'escalate');
  assert.equal(a.next, 'opus-developer');
  const b = escalateToNextDeveloper(task, 'opus-developer', []);
  assert.equal(b.state, 'escalate');
  assert.equal(b.next, 'dev-manager');
  const c = escalateToNextDeveloper(task, 'dev-manager', []);
  assert.equal(c.state, 'escalate');
  assert.equal(c.next, 'ceo');
});

test('ceo returns failed with reason chain-exhausted', () => {
  const r = escalateToNextDeveloper({ cutSmaller: true }, 'ceo', []);
  assert.equal(r.state, 'failed');
  assert.equal(r.reason, 'chain-exhausted');
  assert.equal(r.next, null);
});

test('an unknown level returns failed with reason unknown-level and does not throw', () => {
  assert.doesNotThrow(() => escalateToNextDeveloper({ cutSmaller: true }, 'intern', []));
  const r = escalateToNextDeveloper({ cutSmaller: true }, 'intern', []);
  assert.equal(r.state, 'failed');
  assert.equal(r.reason, 'unknown-level');
  assert.equal(r.next, null);
  assert.doesNotThrow(() => escalateToNextDeveloper(null, undefined, undefined));
});

test('a task without cutSmaller returns cut-smaller with next null', () => {
  for (const task of [{}, { cutSmaller: false }, { cutSmaller: 'true' }, null]) {
    for (const level of ['sonnet-developer', 'opus-developer', 'dev-manager']) {
      const r = escalateToNextDeveloper(task, level, []);
      assert.equal(r.state, 'cut-smaller');
      assert.equal(r.next, null);
    }
  }
});

test('all prior findings are returned in order and the input array is unchanged', () => {
  const prior = [{ n: 1 }, { n: 2 }];
  const snapshot = JSON.stringify(prior);
  const r = escalateToNextDeveloper({ cutSmaller: true }, 'sonnet-developer', prior);
  assert.deepEqual(r.findings, [{ n: 1 }, { n: 2 }]);
  assert.notEqual(r.findings, prior);
  assert.equal(JSON.stringify(prior), snapshot);
});
