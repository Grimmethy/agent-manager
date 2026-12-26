'use strict';

// Tests for src/contract-defined-names.js -- the contract-defined names extractor.
// Each recognised shape is tested, plus a negative (name with no declaration stays
// checked) and an empty-text case.

const test = require('node:test');
const assert = require('node:assert/strict');
const { definedLaterNames } = require('./contract-defined-names.js');

test('shape 1: "NAME ... DEFINED BY SUBTASK <n>"', () => {
  const text = 'Use isHubBlocked ... DEFINED BY SUBTASK 2 in src/hub-stickiness.js';
  const names = definedLaterNames(text);
  assert.ok(names.has('isHubBlocked'), `expected isHubBlocked in ${[...names]}`);
});

test('shape 2: "DEFINED BY SUBTASK <n> ... NAME"', () => {
  const text = 'DEFINED BY SUBTASK 1 the helper readRemoteUrl lives in src/hub-stickiness.js';
  const names = definedLaterNames(text);
  assert.ok(names.has('readRemoteUrl'), `expected readRemoteUrl in ${[...names]}`);
});

test('shape 3: "created by subtask <n>"', () => {
  const text = 'The isHubBlocked function is created by subtask 2';
  const names = definedLaterNames(text);
  assert.ok(names.has('isHubBlocked'), `expected isHubBlocked in ${[...names]}`);
});

test('shape 3b: "created by piece <n>"', () => {
  const text = 'The helper readRemoteUrl was created by piece 1';
  const names = definedLaterNames(text);
  assert.ok(names.has('readRemoteUrl'), `expected readRemoteUrl in ${[...names]}`);
});

test('shape 4: "new module NAME"', () => {
  const text = 'Add a new module HubSticky in src/hub-stickiness.js';
  const names = definedLaterNames(text);
  assert.ok(names.has('HubSticky'), `expected HubSticky in ${[...names]}`);
});

test('shape 5: "subtask <n> defines NAME"', () => {
  const text = 'subtask 3 defines isHubBlocked in src/hub-stickiness.js';
  const names = definedLaterNames(text);
  assert.ok(names.has('isHubBlocked'), `expected isHubBlocked in ${[...names]}`);
});

test('a name with no declaration stays checked (not in the set)', () => {
  const text = 'Use the existing isHubBlocked function in src/hub-stickiness.js';
  const names = definedLaterNames(text);
  assert.ok(!names.has('isHubBlocked'), `isHubBlocked should NOT be in ${[...names]}`);
});

test('empty text returns an empty set', () => {
  const names = definedLaterNames('');
  assert.deepEqual([...names], []);
});

test('null text returns an empty set', () => {
  const names = definedLaterNames(null);
  assert.deepEqual([...names], []);
});

test('case-insensitive matching', () => {
  const text = 'isHubBlocked ... defined by Subtask 2';
  const names = definedLaterNames(text);
  assert.ok(names.has('isHubBlocked'), `expected isHubBlocked in ${[...names]}`);
});

test('underscore identifiers are accepted', () => {
  const text = 'new module _HubHelper in src/hub-stickiness.js';
  const names = definedLaterNames(text);
  assert.ok(names.has('_HubHelper'), `expected _HubHelper in ${[...names]}`);
});
