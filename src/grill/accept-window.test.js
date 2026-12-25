'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const { decideKind, windowFor } = require('./accept-window');
const { KINDS, NEVER_AUTO, classifyQuestion } = require('./question-kinds');

function cases(kind, accepted, total) {
  const out = [];
  for (let i = 0; i < total; i++) out.push({ qkind: kind, accepted: i < accepted });
  return out;
}

test('96 of the last 100 accepted auto-decides the kind and files nothing', () => {
  const filed = [];
  const r = decideKind({ kind: 'naming', records: cases('naming', 96, 100), previous: 'owner', fileTask: (t) => filed.push(t) });
  assert.equal(r.status, 'auto');
  assert.equal(r.percent, 96);
  assert.equal(filed.length, 0);
});

test('a kind that drops from auto to 94 of 100 goes back to the owner and files exactly one task', () => {
  const filed = [];
  const r = decideKind({ kind: 'naming', records: cases('naming', 94, 100), previous: 'auto', fileTask: (t) => filed.push(t) });
  assert.equal(r.status, 'owner');
  assert.equal(r.filed, true);
  assert.equal(filed.length, 1);
  assert.equal(filed[0].title, 'Grill kind naming fell to 94%: why and how to repair');
});

test('a kind already with the owner at 94 of 100 files nothing new', () => {
  const filed = [];
  const r = decideKind({ kind: 'naming', records: cases('naming', 94, 100), previous: 'owner', fileTask: (t) => filed.push(t) });
  assert.equal(r.status, 'owner');
  assert.equal(filed.length, 0);
});

test('design stays with the owner even at 100 of 100 accepted', () => {
  const r = decideKind({ kind: 'design', records: cases('design', 100, 100), previous: 'owner', fileTask: () => assert.fail('no task') });
  assert.equal(r.status, 'owner');
  assert.ok(NEVER_AUTO.has('design'));
});

test('fewer than 100 answers stays with the owner', () => {
  const r = decideKind({ kind: 'scope', records: cases('scope', 99, 99), previous: 'owner', fileTask: () => {} });
  assert.equal(r.status, 'owner');
});

test('only the last 100 answers of a kind count, in file order', () => {
  const records = cases('scope', 0, 50).concat(cases('scope', 100, 100));
  assert.deepEqual(windowFor('scope', records), { accepted: 100, total: 100 });
  assert.equal(decideKind({ kind: 'scope', records, previous: 'owner', fileTask: () => {} }).status, 'auto');
});

test('answers of other kinds in the same file are ignored', () => {
  const records = cases('naming', 100, 100).concat(cases('scope', 0, 100));
  assert.equal(decideKind({ kind: 'scope', records, previous: 'owner', fileTask: () => {} }).status, 'owner');
});

test('NEVER_AUTO holds the four owner-only kinds and classifyQuestion tags sample questions', () => {
  for (const k of ['design', 'money', 'deletion', 'outward-facing']) assert.ok(NEVER_AUTO.has(k), k);
  assert.equal(KINDS.length, 8);
  assert.equal(classifyQuestion('Should we delete the old cache?'), 'deletion');
  assert.equal(classifyQuestion('What is the test command?'), 'test-command');
  assert.equal(classifyQuestion('Where should the file live?'), 'facts-placement');
  assert.equal(classifyQuestion('What does it cost per month?'), 'money');
});
