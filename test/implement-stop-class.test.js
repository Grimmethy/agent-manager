'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');

// Keep HOME on a temp directory. This module does no model or network work.
process.env.HOME = fs.mkdtempSync(path.join(os.tmpdir(), 'implement-stop-home-'));

const { classifyImplementStop } = require('../src/implement-checkpoint.js');

test('length below maxTurns yields context-exhaustion', () => {
  assert.equal(classifyImplementStop({ endClass: 'length', turnsUsed: 3, maxTurns: 10, designQuestion: null }), 'context-exhaustion');
});

test('length-tool-call-suspected below maxTurns yields context-exhaustion', () => {
  assert.equal(classifyImplementStop({ endClass: 'length-tool-call-suspected', turnsUsed: 3, maxTurns: 10, designQuestion: null }), 'context-exhaustion');
});

test('reaching maxTurns yields turn-budget-exhaustion, distinct from context-exhaustion', () => {
  const budget = classifyImplementStop({ endClass: 'stop', turnsUsed: 10, maxTurns: 10, designQuestion: null });
  assert.equal(budget, 'turn-budget-exhaustion');
  assert.notEqual(budget, classifyImplementStop({ endClass: 'length', turnsUsed: 3, maxTurns: 10, designQuestion: null }));
});

test('designQuestion yields design-question, even at maxTurns', () => {
  assert.equal(classifyImplementStop({ endClass: 'stop', turnsUsed: 2, maxTurns: 10, designQuestion: 'which API?' }), 'design-question');
  assert.equal(classifyImplementStop({ endClass: 'stop', turnsUsed: 10, maxTurns: 10, designQuestion: 'which API?' }), 'design-question');
});

test('stop yields complete', () => {
  assert.equal(classifyImplementStop({ endClass: 'stop', turnsUsed: 2, maxTurns: 10, designQuestion: null }), 'complete');
});
