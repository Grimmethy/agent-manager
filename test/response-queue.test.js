'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const { order } = require('../src/response-queue.js');
const rules = require('../src/response-queue.rules.json');

const personNew = { id: 'person-new', kind: 'person-message', waitingSince: '2026-01-01T12:00:00Z' };
const personOld = { id: 'person-old', kind: 'person-message', waitingSince: '2026-01-01T09:00:00Z' };
const qOld = { id: 'q-old', kind: 'role-question', waitingSince: '2026-01-01T08:00:00Z' };
const qNew = { id: 'q-new', kind: 'role-question', waitingSince: '2026-01-01T11:00:00Z' };
const ansMid = { id: 'ans-mid', kind: 'answer-awaiting-reply', waitingSince: '2026-01-01T10:00:00Z' };
const noStamp = { id: 'no-stamp', kind: 'person-message' };

const ids = (list) => list.map((x) => x.id);
const EXPECTED = ['person-old', 'person-new', 'q-old', 'ans-mid', 'q-new', 'no-stamp'];
const ALL = () => [qNew, noStamp, ansMid, qOld, personNew, personOld];

test('a person message ranks ahead of an older bot-to-bot item', () => {
  assert.deepEqual(ids(order([qOld, personNew], rules)), ['person-new', 'q-old']);
});

test('full order: person first, then bot work oldest first, unstamped last, with positions', () => {
  const out = order(ALL(), rules);
  assert.deepEqual(ids(out), EXPECTED);
  assert.deepEqual(out.map((x) => x.position), [1, 2, 3, 4, 5, 6]);
});

test('within a priority tier the oldest waitingSince is first', () => {
  assert.deepEqual(ids(order([qNew, ansMid, qOld], rules)), ['q-old', 'ans-mid', 'q-new']);
});

test('an item without waitingSince is last with reason no-waiting-since', () => {
  const out = order([noStamp, personNew], rules);
  const last = out[out.length - 1];
  assert.equal(last.id, 'no-stamp');
  assert.equal(last.reason, 'no-waiting-since');
  assert.equal(last.waitingSince, null);
  assert.equal(out[0].reason, undefined);
});

test('an empty list returns an empty list', () => {
  assert.deepEqual(order([], rules), []);
});

test('changing the rule kinds changes the order without a code change', () => {
  const changed = { ...rules, kinds: { ...rules.kinds, 'role-question': 0 } };
  assert.deepEqual(ids(order([personNew, qOld], changed)), ['q-old', 'person-new']);
});

test('mutant: reversed age sort is caught by the expected-order assertion', () => {
  assert.deepEqual(ids(order(ALL(), rules)), EXPECTED);
  const flipped = ALL().map((x) => (x.waitingSince ? { ...x, waitingSince: -Date.parse(x.waitingSince) } : x));
  assert.notDeepEqual(ids(order(flipped, rules)), EXPECTED);
});

test('mutant: dropping the person-first tier is caught by the expected-order assertion', () => {
  assert.deepEqual(ids(order(ALL(), rules)), EXPECTED);
  const flat = { ...rules, kinds: { 'person-message': 1, 'role-question': 1, 'answer-awaiting-reply': 1 } };
  assert.notDeepEqual(ids(order(ALL(), flat)), EXPECTED);
});
