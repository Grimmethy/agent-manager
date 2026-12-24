const { test } = require('node:test');
const assert = require('node:assert/strict');
const { classifyImplementStop } = require('../src/implement-stop-reason.js');

test('early stops with endClass stop return stop, never budget-exhausted', () => {
  assert.equal(classifyImplementStop({ turnsUsed: 13, maxTurns: 35, endClass: 'stop' }), 'stop');
  assert.equal(classifyImplementStop({ turnsUsed: 15, maxTurns: 35, endClass: 'stop' }), 'stop');
  assert.equal(classifyImplementStop({ turnsUsed: 17, maxTurns: 35, endClass: 'stop' }), 'stop');
});

test('full budget returns budget-exhausted', () => {
  assert.equal(classifyImplementStop({ turnsUsed: 35, maxTurns: 35, endClass: 'stop' }), 'budget-exhausted');
});

test('known endClasses under the limit pass through unchanged', () => {
  assert.equal(classifyImplementStop({ turnsUsed: 5, maxTurns: 35, endClass: 'length' }), 'length');
  assert.equal(classifyImplementStop({ turnsUsed: 5, maxTurns: 35, endClass: 'length-tool-call-suspected' }), 'length-tool-call-suspected');
  assert.equal(classifyImplementStop({ turnsUsed: 5, maxTurns: 35, endClass: 'tool-calls' }), 'tool-calls');
  assert.equal(classifyImplementStop({ turnsUsed: 5, maxTurns: 35, endClass: 'other' }), 'other');
});

test('missing endClass returns unknown', () => {
  assert.equal(classifyImplementStop({ turnsUsed: 5, maxTurns: 35 }), 'unknown');
});

test('unrecognised endClass returns unknown, never budget-exhausted', () => {
  assert.equal(classifyImplementStop({ turnsUsed: 35, maxTurns: 35, endClass: 'bogus' }), 'unknown');
  assert.equal(classifyImplementStop({ turnsUsed: 5, maxTurns: 35, endClass: 'bogus' }), 'unknown');
});

test('non-numeric turnsUsed does not return budget-exhausted', () => {
  assert.equal(classifyImplementStop({ turnsUsed: '35', maxTurns: 35, endClass: 'stop' }), 'stop');
});
