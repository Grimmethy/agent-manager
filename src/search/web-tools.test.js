const test = require('node:test');
const assert = require('node:assert');
const { defaultWebSearch, defaultWebFetch } = require('./web-tools.js');

test('defaultWebSearch is a function that refuses until installed', () => {
  assert.strictEqual(typeof defaultWebSearch, 'function');
  assert.throws(() => defaultWebSearch(), /web tools not installed/);
});

test('defaultWebFetch is a function that refuses until installed', () => {
  assert.strictEqual(typeof defaultWebFetch, 'function');
  assert.throws(() => defaultWebFetch(), /web tools not installed/);
});
