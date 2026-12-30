'use strict';
// Fixture: a loadable node:test file with one passing case. Used by src/scoped-test-runner.load-error.test.js.
const test = require('node:test');
const assert = require('node:assert');

test('clean fixture passes', () => {
  assert.equal(1 + 1, 2);
});
