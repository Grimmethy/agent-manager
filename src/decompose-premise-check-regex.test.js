'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { LINE_REF_RE } = require('./decompose-premise-check.js');

const cites = (t) => [...t.matchAll(LINE_REF_RE)].map((m) => m[1]);

test('LINE_REF_RE: an IP address followed by a port is not a line citation', () => {
  assert.deepEqual(cites('http://127.0.0.1:11434'), []);
  assert.deepEqual(cites('http://127.0.0.1:7450'), []);
  assert.deepEqual(cites('192.168.40.11:7473'), []);
});

test('LINE_REF_RE: a file extension followed by a line number is still a citation', () => {
  assert.deepEqual(cites('src/deps.js:11'), ['11']);
  assert.deepEqual(cites('see src/foo.py:120'), ['120']);
});
