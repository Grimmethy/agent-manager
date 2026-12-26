'use strict';

// Tests for names declared after a top-level comma on an added const, let or var line (extractLaterListNames).
// Run: node --test src/fact-checker.later-list.test.js

const test = require('node:test');
const assert = require('node:assert/strict');
const { extractNewlyDeclaredIdentifiers } = require('./fact-checker.js');

const diff = (line) => ['diff --git a/src/x.js b/src/x.js', '--- a/src/x.js', '+++ b/src/x.js', '@@ -1,0 +1,1 @@', line].join('\n');

test('a later name on a let line is declared', () => {
  assert.ok(extractNewlyDeclaredIdentifiers(diff('+let openSeq=0,CHECKLIST_SYNC_CUTOFF_MS=10000;')).has('CHECKLIST_SYNC_CUTOFF_MS'));
});

test('a made-up name inside a call, a literal, a string or a comment stays undeclared', () => {
  const lines = [
    '+const a = f(x, MADE_UP=1)',
    '+const a = { b: 1, c: MADE_UP }',
    "+const a = 'x, MADE_UP=1'",
    '+const a = 1 // , MADE_UP=1',
  ];
  for (const line of lines) {
    assert.ok(!extractNewlyDeclaredIdentifiers(diff(line)).has('MADE_UP'), line);
  }
});

test('an unreadable line adds no later name', () => {
  for (const line of ["+const a = 'x, MADE_UP=1;", '+const a = (1, MADE_UP=2']) {
    assert.equal(extractNewlyDeclaredIdentifiers(diff(line)).size, 0, line);
  }
});

test('the five regression lines add no later name', () => {
  const lines = [
    '+const q = `UPDATE t SET ${on ? `a=1, FCV_CUR=2` : ""} WHERE id=1`;',
    '+const r = /^x,MADE_UP=\\d+/.exec(s);',
    '+const r = /"/, s = "a, FCV_CUR=1", t = /"/;',
    '+const a = 1, MADE_UP => 2;',
    '+let a, MADE_UP =~ /x/',
  ];
  for (const line of lines) {
    assert.equal(extractNewlyDeclaredIdentifiers(diff(line)).size, 0, line);
  }
});
