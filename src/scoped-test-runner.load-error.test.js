'use strict';

const test = require('node:test');
const assert = require('node:assert');
const path = require('path');
const { runJsTests } = require('./scoped-test-runner.js');

const repoRoot = path.join(__dirname, '..');

test('a JS test file that throws an Error while loading is one {path, message} failure entry', () => {
  const file = 'test/fixtures/throws-on-import.js';
  const r = runJsTests(repoRoot, [file]);
  assert.equal(r.passed, false);
  assert.equal(r.failures.length, 1);
  const entry = r.failures[0];
  assert.equal(entry.path, file);
  assert.equal(typeof entry.message, 'string');
  assert.ok(entry.message.includes('boom'), entry.message);
  assert.ok(!entry.message.includes('[object Object]'), entry.message);
});

test('a JS test file that throws a plain object while loading gets a readable string message', () => {
  const file = 'test/fixtures/throws-plain-object.js';
  const r = runJsTests(repoRoot, [file]);
  assert.equal(r.passed, false);
  assert.equal(r.failures.length, 1);
  const entry = r.failures[0];
  assert.equal(entry.path, file);
  assert.equal(typeof entry.message, 'string');
  assert.ok(entry.message.length > 0, 'message must be non-empty');
  assert.ok(!entry.message.includes('[object Object]'), entry.message);
});

test('a clean JS test file keeps the success shape (passed true, no failures, ran = input)', () => {
  const file = 'test/fixtures/clean-module.js';
  const r = runJsTests(repoRoot, [file]);
  assert.equal(r.passed, true);
  assert.deepEqual(r.failures, []);
  assert.deepEqual(r.ran, [file]);
  assert.ok(!r.timedOut, 'a completed run is not timed out');
});

test('a load-error entry joins into a readable "path: message" line (change-review joins failures as text)', () => {
  const file = 'test/fixtures/throws-on-import.js';
  const r = runJsTests(repoRoot, [file]);
  const line = String(r.failures[0]);
  assert.ok(line.startsWith(`${file}: `), line);
  assert.ok(!line.includes('[object Object]'), line);
});
