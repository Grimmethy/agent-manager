'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { scopeSkipReason } = require('../src/lane-scope-filter.js');

test('scopeSkipReason: returns scope-match when scopeLane is null', () => {
  assert.equal(scopeSkipReason({ scopeLane: null, task: { raisedFrom: 'a/x' }, raisedFromPrefix: [], project: 'x' }), 'scope-match');
});

test('scopeSkipReason: returns scope-match when task is null or not an object', () => {
  const lane = { projects: ['x'], raisedFromPrefix: [] };
  assert.equal(scopeSkipReason({ scopeLane: lane, task: null, raisedFromPrefix: [], project: 'x' }), 'scope-match');
  assert.equal(scopeSkipReason({ scopeLane: lane, task: 'nope', raisedFromPrefix: [], project: 'x' }), 'scope-match');
});

test('scopeSkipReason: returns scope-raisedfrom-missing when task has no raisedFrom', () => {
  const lane = { projects: ['x'], raisedFromPrefix: [] };
  assert.equal(scopeSkipReason({ scopeLane: lane, task: {}, raisedFromPrefix: [], project: 'x' }), 'scope-raisedfrom-missing');
});

test('scopeSkipReason: returns scope-raisedfrom-missing when project is missing', () => {
  const lane = { projects: ['x'], raisedFromPrefix: [] };
  assert.equal(scopeSkipReason({ scopeLane: lane, task: { raisedFrom: 'a/x' }, raisedFromPrefix: [], project: null }), 'scope-raisedfrom-missing');
});

test('scopeSkipReason: returns scope-project-mismatch when project is outside lane projects', () => {
  const lane = { projects: ['x'], raisedFromPrefix: [] };
  assert.equal(scopeSkipReason({ scopeLane: lane, task: { raisedFrom: 'a/x' }, raisedFromPrefix: [], project: 'b' }), 'scope-project-mismatch');
});

test('scopeSkipReason: returns scope-raisedfrom-mismatch when raisedFrom misses every prefix', () => {
  const lane = { projects: ['x'], raisedFromPrefix: ['a/'] };
  assert.equal(scopeSkipReason({ scopeLane: lane, task: { raisedFrom: 'b/y' }, raisedFromPrefix: [], project: 'x' }), 'scope-raisedfrom-mismatch');
});

test('scopeSkipReason: returns scope-match when constraints are satisfied', () => {
  const lane = { projects: ['x'], raisedFromPrefix: ['a/'] };
  assert.equal(scopeSkipReason({ scopeLane: lane, task: { raisedFrom: 'a/y' }, raisedFromPrefix: [], project: 'x' }), 'scope-match');
});
