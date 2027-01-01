'use strict';

const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const path = require('path');
const { childEnv } = require('./scoped-test-runner.js');
const { sandboxShellEnv } = require('./local-tool-fs-tools.js');

const CLOSED = 'http://127.0.0.1:9';
// These builders are private to their files, so the source line is checked.
const has = (f, text) => fs.readFileSync(path.join(__dirname, f), 'utf8').includes(text);

test('closed model: the review sandbox gets a model address where nothing listens', () => {
  assert.ok(has('review-verify.js', "OLLAMA_URL: 'http://127.0.0.1:9',"));
});

test('closed model: a scoped test run gets the closed address over the caller\'s own', () => {
  const before = process.env.OLLAMA_URL;
  process.env.OLLAMA_URL = 'http://localhost:11434';
  try { assert.equal(childEnv().OLLAMA_URL, CLOSED); } finally { if (before === undefined) delete process.env.OLLAMA_URL; else process.env.OLLAMA_URL = before; }
});

test('closed model: the shell a draft runs its tests in gets the closed address', () => {
  assert.equal(sandboxShellEnv('/no-such-lib-dir').OLLAMA_URL, CLOSED);
});

test('closed model: a branch check and the base run of a failed test get the closed address', () => {
  assert.ok(has('branch-check-runner.js', "HOME: dir, OLLAMA_URL: 'http://127.0.0.1:9' };"));
  assert.ok(has('review-executed-verification.js', 'withTestEnv((env) => execFileSync('));
  assert.equal(require('./lib/test-env.js').testEnv().OLLAMA_URL, CLOSED);
});
