'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { order } = require('./response-queue.js');

test('order keeps an existing reason on an unstamped item (unreadable question)', () => {
  const items = [{ id: 'q1', where: 'x.json', unreadable: true, reason: 'bad json' }];
  const out = order(items);
  assert.equal(out.length, 1);
  assert.equal(out[0].reason, 'bad json');
  assert.equal(out[0].waitingSince, null);
  assert.equal(out[0].position, 1);
});

test('order gives an unstamped item with no reason the no-waiting-since reason', () => {
  const out = order([{ kind: 'question', id: 'q2' }]);
  assert.equal(out.length, 1);
  assert.equal(out[0].reason, 'no-waiting-since');
  assert.equal(out[0].waitingSince, null);
});

const T1 = '2026-01-01T00:00:00Z';
const T2 = '2026-02-01T00:00:00Z';
const T3 = '2026-03-01T00:00:00Z';
const RULES = { kinds: { a: 0, b: 1 } };

test('order handles a lower-priority-number kind first even when its waitingSince is later', () => {
  const items = [
    { kind: 'b', id: 'b-early', waitingSince: T1 },
    { kind: 'a', id: 'a-late', waitingSince: T3 },
  ];
  const out = order(items, RULES);
  assert.deepEqual(out.map((x) => x.id), ['a-late', 'b-early']);
  assert.equal(out[0].reason, undefined);
});

test('order within one priority puts the oldest waitingSince first', () => {
  const items = [
    { kind: 'a', id: 'late', waitingSince: T2 },
    { kind: 'a', id: 'early', waitingSince: T1 },
  ];
  const out = order(items, RULES);
  assert.deepEqual(out.map((x) => x.id), ['early', 'late']);
});

test('order keeps input order for items with equal priority and equal waitingSince', () => {
  const items = [
    { kind: 'a', id: 'first', waitingSince: T1 },
    { kind: 'a', id: 'second', waitingSince: T1 },
    { kind: 'a', id: 'third', waitingSince: T1 },
  ];
  const out = order(items, RULES);
  assert.deepEqual(out.map((x) => x.id), ['first', 'second', 'third']);
});

test('order treats NaN, Infinity, unparseable and blank waitingSince as unstamped', () => {
  const out = order([
    { kind: 'a', id: 'nan', waitingSince: NaN },
    { kind: 'a', id: 'inf', waitingSince: Infinity },
    { kind: 'a', id: 'text', waitingSince: 'not a date' },
    { kind: 'a', id: 'blank', waitingSince: '   ' },
    { kind: 'a', id: 'ok', waitingSince: T1 },
  ], RULES);
  assert.deepEqual(out.map((x) => x.id), ['ok', 'nan', 'inf', 'text', 'blank']);
  for (const x of out.slice(1)) {
    assert.equal(x.waitingSince, null, x.id);
    assert.equal(x.reason, 'no-waiting-since', x.id);
  }
});

test('order places unknown kinds after all known kinds with reason unknown-kind', () => {
  const items = [
    { kind: 'zzz', id: 'unknown', waitingSince: T1 },
    { kind: 'b', id: 'b-late', waitingSince: T3 },
    { kind: 'a', id: 'a-early', waitingSince: T2 },
  ];
  const out = order(items, RULES);
  assert.deepEqual(out.map((x) => x.id), ['a-early', 'b-late', 'unknown']);
  assert.ok(!('reason' in out[0]));
  assert.ok(!('reason' in out[1]));
  assert.equal(out[2].reason, 'unknown-kind');
});

test('order does not treat inherited object keys as known kinds', () => {
  const out = order([{ kind: 'constructor', id: 'c', waitingSince: T1 }], RULES);
  assert.equal(out[0].reason, 'unknown-kind');
});

test('order numbers positions 1..n with ranked items before unstamped items', () => {
  const out = order([
    { kind: 'a', id: 'u1' },
    { kind: 'a', id: 'r2', waitingSince: T2 },
    { kind: 'a', id: 'r1', waitingSince: T1 },
    { kind: 'a', id: 'u2', waitingSince: '  ' },
  ], RULES);
  assert.deepEqual(out.map((x) => x.id), ['r1', 'r2', 'u1', 'u2']);
  assert.deepEqual(out.map((x) => x.position), [1, 2, 3, 4]);
});

test('order throws a TypeError when items is not an array', () => {
  assert.throws(() => order('not an array'), TypeError);
  assert.throws(() => order(null), TypeError);
});

test('order tolerates rules without kinds and marks every ranked item unknown-kind', () => {
  const out = order([{ kind: 'a', id: 'x', waitingSince: T1 }], {});
  assert.equal(out.length, 1);
  assert.equal(out[0].reason, 'unknown-kind');
  assert.equal(out[0].position, 1);
});

test('order keeps the original waitingSince value on ranked items', () => {
  const out = order([{ kind: 'a', id: 'x', waitingSince: T1 }], RULES);
  assert.equal(out[0].waitingSince, T1);
});
