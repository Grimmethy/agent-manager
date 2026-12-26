'use strict';

// Tests for source-file-patterns.js (AC-90). Run: node --test src/source-file-patterns.test.js
const test = require('node:test');
const assert = require('node:assert/strict');
const { isSourceFile, SOURCE_RE } = require('./source-file-patterns.js');

test('accepts JavaScript and Python source files', () => {
  for (const f of ['a.js', 'a.cjs', 'a.mjs', 'a.py']) assert.equal(isSourceFile(f), true, f);
});

test('rejects non-source and look-alike names', () => {
  for (const f of ['a.ts', 'a.jsx', 'a.json', 'a.py.bak', 'a.js.map', undefined]) assert.equal(isSourceFile(f), false, String(f));
});

test('SOURCE_RE is the same pattern both review modules used', () => {
  assert.equal(SOURCE_RE.source, '\\.(?:[cm]?js|py)$');
  assert.equal(SOURCE_RE.flags, '');
});
