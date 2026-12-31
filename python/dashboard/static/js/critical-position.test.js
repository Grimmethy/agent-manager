'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { criticalSetMessage } = require('./critical-control.js');

test('the Set Critical message names the number the item got', () => {
  const items = [
    { type: 'task', id: 'T-1', position: 1 },
    { type: 'task', id: 'T-2', position: 2 },
    { type: 'task', id: 'T-3', position: 3 },
    { type: 'task', id: 'T-4', position: 4 },
  ];
  assert.equal(criticalSetMessage(items, 'T-4'), 'Critical, number 4 of 5');
});

test('an item not in the list gets the plain message, not a made-up number', () => {
  assert.equal(criticalSetMessage([], 'T-9'), 'Critical set: every lane that is on takes this task first');
  assert.equal(criticalSetMessage(undefined, 'T-9'), 'Critical set: every lane that is on takes this task first');
});
