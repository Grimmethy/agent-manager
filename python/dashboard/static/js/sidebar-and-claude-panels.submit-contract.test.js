'use strict';
// Contract test for the new-task submit in sidebar-and-claude-panels.js (HUB0950 2/2).
// The panel is a browser script that needs a DOM, so this test reads the source of
// openNewTaskModal() and asserts on the submit path: the body field names match the
// /api/new-task contract (title, description, raisedFrom, repo, premium; never raised_from)
// and no native alert() is used. A mutant re-inserts alert() in memory and must fail.
//
// Run: node --test python/dashboard/static/js/sidebar-and-claude-panels.submit-contract.test.js

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');

const SRC = path.join(__dirname, 'sidebar-and-claude-panels.js');

function newTaskSlice(src) {
  const start = src.indexOf('async function openNewTaskModal()');
  assert.notEqual(start, -1, 'openNewTaskModal is present');
  const end = src.indexOf('\n}\n', start);
  assert.notEqual(end, -1, 'openNewTaskModal has a closing brace');
  return src.slice(start, end);
}

function bodyLiteral(slice) {
  const m = /const body = \{([^}]*)\}/.exec(slice);
  assert.ok(m, 'submit builds a body object literal');
  return m[1];
}

function assertContract(slice) {
  const literal = bodyLiteral(slice);
  for (const key of ['title', 'repo', 'description', 'premium']) {
    assert.match(literal, new RegExp('\\b' + key + '\\b'), 'body includes ' + key);
  }
  assert.match(slice, /body\.raisedFrom = raisedFrom/, 'raisedFrom is set on the body');
  assert.doesNotMatch(slice, /raised_from/, 'no raised_from key on the submit path');
}

function assertNoAlert(slice) {
  assert.doesNotMatch(slice, /\balert\(/, 'no native alert() on the new-task submit path');
}

test('new-task submit body uses the /api/new-task contract field names', () => {
  const slice = newTaskSlice(fs.readFileSync(SRC, 'utf8'));
  assertContract(slice);
});

test('new-task submit path never calls alert() and shows errors inside the dialog', () => {
  const slice = newTaskSlice(fs.readFileSync(SRC, 'utf8'));
  assertNoAlert(slice);
  assert.match(slice, /showNewTaskError\('Title and repo are required\.'\)/);
  assert.match(slice, /showNewTaskError\('Could not file task: '/);
});

test('mutant: re-inserting alert() into the new-task submit path makes the check fail', () => {
  const slice = newTaskSlice(fs.readFileSync(SRC, 'utf8'));
  const mutated = slice.replace("showNewTaskError('Title and repo are required.');", "alert('Title and repo are required.');");
  assert.notEqual(mutated, slice, 'the mutation applied');
  assert.throws(() => assertNoAlert(mutated), /alert\(/);
});

test('mutant: reverting the body to raised_from makes the contract check fail', () => {
  const slice = newTaskSlice(fs.readFileSync(SRC, 'utf8'));
  const mutated = slice.replace('body.raisedFrom = raisedFrom', 'body.raised_from = raisedFrom');
  assert.notEqual(mutated, slice, 'the mutation applied');
  assert.throws(() => assertContract(mutated));
});
