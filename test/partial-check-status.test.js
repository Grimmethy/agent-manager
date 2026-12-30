'use strict';
require('../src/test-tmp-cleanup');   // removes the temp folders this file makes

const { test, before, after } = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { partialCheckStatus } = require('../src/partial-check-status.js');

// This module reads no environment, but keep HOME on a temp dir so the test never touches live state.
let tmpHome;
let savedHome;
before(() => {
  tmpHome = fs.mkdtempSync(path.join(os.tmpdir(), 'pcs-test-'));
  savedHome = process.env.HOME;
  process.env.HOME = tmpHome;
});
after(() => {
  process.env.HOME = savedHome;
  fs.rmSync(tmpHome, { recursive: true, force: true });
});

test('all required steps ran and passed gives pass', () => {
  assert.strictEqual(
    partialCheckStatus({ ranSteps: ['lint', 'unit'], requiredSteps: ['lint', 'unit'], failures: [] }),
    'pass'
  );
});

test('a required step that did not run gives not-checked', () => {
  assert.strictEqual(
    partialCheckStatus({ ranSteps: ['lint'], requiredSteps: ['lint', 'unit'], failures: [] }),
    'not-checked'
  );
});

test('a failure in a ran step gives fail', () => {
  assert.strictEqual(
    partialCheckStatus({ ranSteps: ['lint', 'unit'], requiredSteps: ['lint', 'unit'], failures: ['unit'] }),
    'fail'
  );
});

test('the verdict is never needs-work', () => {
  const cases = [
    { ranSteps: [], requiredSteps: ['unit'], failures: [] },
    { ranSteps: ['unit'], requiredSteps: ['unit'], failures: ['unit'] },
    { ranSteps: ['unit'], requiredSteps: ['unit'], failures: [] },
  ];
  for (const c of cases) {
    assert.notStrictEqual(partialCheckStatus(c), 'needs-work');
  }
});

test('an omitted failures field is treated as an empty list', () => {
  assert.strictEqual(
    partialCheckStatus({ ranSteps: [], requiredSteps: [] }),
    'pass'
  );
  assert.strictEqual(
    partialCheckStatus({ ranSteps: ['unit'], requiredSteps: ['unit'] }),
    partialCheckStatus({ ranSteps: ['unit'], requiredSteps: ['unit'], failures: [] })
  );
});

test('a non-array failures value still throws a TypeError', () => {
  assert.throws(
    () => partialCheckStatus({ ranSteps: [], requiredSteps: [], failures: 'x' }),
    (err) => err instanceof TypeError && /failures must be an array/.test(err.message)
  );
});

test('an omitted ranSteps still throws a TypeError', () => {
  assert.throws(
    () => partialCheckStatus({ requiredSteps: [], failures: [] }),
    TypeError
  );
});

test('a non-array requiredSteps throws a TypeError naming requiredSteps', () => {
  assert.throws(
    () => partialCheckStatus({ ranSteps: [], requiredSteps: 'unit', failures: [] }),
    (err) => err instanceof TypeError && /requiredSteps must be an array/.test(err.message)
  );
});

test('a non-array ranSteps throws a TypeError naming ranSteps', () => {
  assert.throws(
    () => partialCheckStatus({ ranSteps: 'lint', requiredSteps: [], failures: [] }),
    (err) => err instanceof TypeError && /ranSteps must be an array/.test(err.message)
  );
});

test('a failure on an optional ran step gives fail', () => {
  assert.strictEqual(
    partialCheckStatus({ ranSteps: ['lint', 'unit', 'docs'], requiredSteps: ['lint', 'unit'], failures: ['docs'] }),
    'fail'
  );
});

test('a failure on a required step that never ran gives not-checked', () => {
  assert.strictEqual(
    partialCheckStatus({ ranSteps: ['lint'], requiredSteps: ['lint', 'unit'], failures: ['unit'] }),
    'not-checked'
  );
});

test('a failure plus a missing required step gives fail', () => {
  assert.strictEqual(
    partialCheckStatus({ ranSteps: ['lint'], requiredSteps: ['lint', 'unit'], failures: ['lint'] }),
    'fail'
  );
});
