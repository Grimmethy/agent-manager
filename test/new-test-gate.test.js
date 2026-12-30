'use strict';
require('../src/test-tmp-cleanup');   // removes the temp folders this file makes

const { test, before, after } = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { checkNewTestGate } = require('../src/new-test-gate.js');

// The gate reads no environment, but keep HOME on a temp dir so the test never touches live state.
let tmpHome;
let savedHome;
before(() => {
  tmpHome = fs.mkdtempSync(path.join(os.tmpdir(), 'ntg-test-'));
  savedHome = process.env.HOME;
  process.env.HOME = tmpHome;
});
after(() => {
  process.env.HOME = savedHome;
  fs.rmSync(tmpHome, { recursive: true, force: true });
});

const testPattern = /\.test\.js$/;

test('a code change with no new test is rejected and the reason names the missing test', () => {
  const result = checkNewTestGate({
    changedFiles: ['src/widget.js'],
    testPattern,
    addedTestNames: [],
    baseTestNames: [],
  });
  assert.strictEqual(result.ok, false);
  assert.match(result.reason, /src\/widget\.js/);
  assert.match(result.reason, /test/);
});

test('a code change with a new test passes', () => {
  const result = checkNewTestGate({
    changedFiles: ['src/widget.js', 'test/widget.test.js'],
    testPattern,
    addedTestNames: ['widget renders'],
    baseTestNames: ['old test'],
  });
  assert.deepStrictEqual(result, { ok: true });
});

test('a docs-only change passes', () => {
  const result = checkNewTestGate({
    changedFiles: ['docs/guide.md', 'README.txt'],
    testPattern,
    addedTestNames: [],
    baseTestNames: [],
  });
  assert.deepStrictEqual(result, { ok: true });
});

test('a test name already in the base does not count as new', () => {
  const result = checkNewTestGate({
    changedFiles: ['src/widget.js'],
    testPattern,
    addedTestNames: ['old test'],
    baseTestNames: ['old test'],
  });
  assert.strictEqual(result.ok, false);
});
