'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { edit, reorder, remove, STATUSES } = require('./task-chain-edit.js');

const chain = () => [
  { id: 'a', title: 'First', status: 'queued' },
  { id: 'b', title: 'Second', status: 'started' },
  { id: 'c', title: 'Third', status: 'queued' },
];

test('edit: title change on a queued step is applied', () => {
  const input = chain();
  const out = edit(input, 'a', { title: 'Renamed' });
  assert.equal(out.reason, null);
  assert.equal(out.chain[0].title, 'Renamed');
  assert.equal(input[0].title, 'First');
});

test('edit: title change on a started step is refused', () => {
  const input = chain();
  const out = edit(input, 'b', { title: 'Nope' });
  assert.equal(typeof out.reason, 'string');
  assert.ok(out.reason.length > 0);
  assert.deepEqual(out.chain, input);
});

test('reorder: queued step moves to the requested index', () => {
  const out = reorder(chain(), 'c', 0);
  assert.equal(out.reason, null);
  assert.deepEqual(out.chain.map((s) => s.id), ['c', 'a', 'b']);
});

test('remove: keeps the record with status removed and a reason', () => {
  const out = remove(chain(), 'a', 'superseded');
  assert.equal(out.reason, null);
  assert.equal(out.chain.length, 3);
  assert.equal(out.chain[0].id, 'a');
  assert.equal(out.chain[0].status, 'removed');
  assert.equal(out.chain[0].removedReason, 'superseded');
});

test('STATUSES: exports the four allowed statuses', () => {
  assert.deepEqual(STATUSES, ['queued', 'started', 'done', 'removed']);
});
