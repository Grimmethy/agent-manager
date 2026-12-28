'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const { stallFacts, FIELD_CHARS, HISTORY_LINES } = require('./stall-facts.js');

// In-memory fixtures only: no filesystem, no timers, no model.
const stalled = { taskId: 'T-BLK', project: '/proj', stage: 'blocked', reason: 'verifier failed twice' };
const deps = {
  taskState: (id) => ({ 'T-DEP-A': 'done', 'T-DEP-B': 'blocked' })[id],
  managerActions: () => ['answered question 3'],
};

function blockedRecord(over = {}) {
  return {
    id: 'T-BLK',
    title: 'Fix the parser in src/parse.js',
    blockedReason: 'verifier failed twice on src/parse.test.js',
    dependsOn: ['T-DEP-A', 'T-DEP-B'],
    promptContext: {
      rawText: 'Change src/parse.js so empty input returns []',
      acceptanceCriteria: ['empty input returns []', 'node --test src/parse.test.js passes'],
    },
    history: [{ stage: 'drafted', at: 't1', detail: 'draft made' }],
    rawDiff: 'diff --git a/src/parse.js b/src/parse.js\n+x\n',
    ...over,
  };
}

test('a blocked record gives its stop text, its criteria and the state of each dependency', () => {
  const sheet = stallFacts(blockedRecord(), stalled, deps);
  assert.equal(sheet.stage, 'blocked');
  assert.ok(sheet.stopText.includes('verifier failed twice on src/parse.test.js'), sheet.stopText);
  assert.ok(sheet.acceptance.includes('empty input returns []'), sheet.acceptance);
  assert.ok(sheet.acceptance.includes('node --test src/parse.test.js passes'), sheet.acceptance);
  assert.deepEqual(sheet.dependencies, [
    { id: 'T-DEP-A', state: 'done' },
    { id: 'T-DEP-B', state: 'blocked' },
  ]);
  assert.deepEqual(sheet.namedFiles, ['src/parse.js']);
  assert.deepEqual(sheet.keptDiffFiles, ['src/parse.js']);
  assert.deepEqual(sheet.managerActions, ['answered question 3']);
  assert.deepEqual(sheet.cut, []);
  assert.deepEqual(sheet.missing, []);
});

test('a field longer than the fixed length is cut to FIELD_CHARS and its name is listed in cut', () => {
  const long = 'x'.repeat(FIELD_CHARS + 50);
  const sheet = stallFacts(blockedRecord({ blockedReason: long }), stalled, deps);
  assert.deepEqual(sheet.cut, ['stopText']);
  assert.equal(sheet.stopText.length, FIELD_CHARS);
  assert.equal(sheet.stopText, long.slice(0, FIELD_CHARS));
});

test('the same record and deps give a deep-equal sheet on two calls', () => {
  const rec = blockedRecord();
  const first = stallFacts(rec, stalled, deps);
  const second = stallFacts(rec, stalled, deps);
  assert.deepEqual(second, first);
});

test('a record missing an expected field lists it under missing and does not throw', () => {
  const rec = blockedRecord();
  delete rec.rawDiff;
  delete rec.promptContext.acceptanceCriteria;
  let sheet;
  assert.doesNotThrow(() => { sheet = stallFacts(rec, stalled, deps); });
  assert.ok(sheet.missing.includes('rawDiff'), JSON.stringify(sheet.missing));
  assert.ok(sheet.missing.includes('acceptance'), JSON.stringify(sheet.missing));
  assert.equal(sheet.acceptance, null);
});

test('a dependency whose lookup fails is state unknown and listed under missing', () => {
  const failing = {
    taskState: () => { throw new Error('queue unreadable'); },
    managerActions: () => [],
  };
  const sheet = stallFacts(blockedRecord(), stalled, failing);
  assert.deepEqual(sheet.dependencies, [
    { id: 'T-DEP-A', state: 'unknown' },
    { id: 'T-DEP-B', state: 'unknown' },
  ]);
  assert.ok(sheet.missing.includes('dependency T-DEP-A'), JSON.stringify(sheet.missing));
});

test('the history shows only the last HISTORY_LINES lines', () => {
  const history = Array.from({ length: HISTORY_LINES + 2 }, (_, i) => ({ stage: 's' + i, at: 't', detail: 'd' + i }));
  const sheet = stallFacts(blockedRecord({ history }), stalled, deps);
  const lines = sheet.history.split('\n');
  assert.equal(lines.length, HISTORY_LINES);
  assert.ok(lines[0].startsWith('s2 '), lines[0]);
});
