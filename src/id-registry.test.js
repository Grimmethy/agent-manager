'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { createIdRegistry } = require('./id-registry.js');

test('an invalid id throws at define, and the message names the registry and the id', () => {
  const reg = createIdRegistry({ name: 'widgets' });
  for (const bad of ['BAD!', '', '-x', 42, undefined]) {
    assert.throws(
      () => reg.define({ id: bad }),
      (err) => err instanceof Error && err.message.includes('widgets') && err.message.includes(String(bad)),
    );
  }
});

test('defined objects are frozen, including nested values', () => {
  const reg = createIdRegistry({ name: 'widgets' });
  const def = reg.define({ id: 'a', tags: ['x'], meta: { n: 1 } });
  assert.equal(Object.isFrozen(def), true);
  assert.equal(Object.isFrozen(def.tags), true);
  assert.equal(Object.isFrozen(def.meta), true);
});

test('re-registering the same id replaces the entry and leaves snapshot length unchanged', () => {
  const reg = createIdRegistry({ name: 'widgets' });
  reg.register({ id: 'a', v: 1 });
  reg.register({ id: 'b', v: 1 });
  assert.equal(reg.snapshot().length, 2);
  reg.register({ id: 'a', v: 2 });
  assert.equal(reg.snapshot().length, 2);
  assert.equal(reg.get('a').v, 2);
});

test('a snapshot taken before a change is unchanged afterwards and is itself frozen', () => {
  const reg = createIdRegistry({ name: 'widgets' });
  reg.register({ id: 'a' });
  const before = reg.snapshot();
  reg.register({ id: 'b' });
  assert.equal(before.length, 1);
  assert.equal(before[0].id, 'a');
  assert.equal(Object.isFrozen(before), true);
  assert.equal(reg.snapshot().length, 2);
});

test('snapshot returns the same instance until the next change', () => {
  const reg = createIdRegistry({ name: 'widgets' });
  const a = reg.snapshot();
  assert.equal(reg.snapshot(), a);
  reg.register({ id: 'x' });
  assert.notEqual(reg.snapshot(), a);
});

test('subscribe fires once per change and stops after unsubscribe', () => {
  const reg = createIdRegistry({ name: 'widgets' });
  let calls = 0;
  const unsub = reg.subscribe(() => { calls += 1; });
  reg.register({ id: 'a' });
  assert.equal(calls, 1);
  unsub();
  reg.register({ id: 'b' });
  assert.equal(calls, 1);
});

test('a throwing listener does not block later listeners', (t) => {
  const errors = t.mock.method(console, 'error', () => {});
  const reg = createIdRegistry({ name: 'widgets' });
  let later = 0;
  reg.subscribe(() => { throw new Error('boom'); });
  reg.subscribe(() => { later += 1; });
  reg.register({ id: 'a' });
  assert.equal(later, 1);
  assert.equal(errors.mock.callCount(), 1);
});

test('the validate hook runs in define and its throw leaves the registry unchanged', () => {
  const reg = createIdRegistry({
    name: 'widgets',
    validate: (def) => { if (def.v === undefined) throw new Error('v required'); },
  });
  assert.throws(() => reg.register({ id: 'a' }), /v required/);
  assert.equal(reg.snapshot().length, 0);
});

test('unregister of an unknown id returns false and notifies nobody; a known id is removed and notifies', (t) => {
  const reg = createIdRegistry({ name: 'widgets' });
  reg.register({ id: 'a' });
  let calls = 0;
  reg.subscribe(() => { calls += 1; });
  assert.equal(reg.unregister('nope'), false);
  assert.equal(calls, 0);
  assert.equal(reg.unregister('a'), true);
  assert.equal(calls, 1);
  assert.equal(reg.get('a'), undefined);
});
