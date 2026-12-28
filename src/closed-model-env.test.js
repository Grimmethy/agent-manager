'use strict';

const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const path = require('path');

// Both builders are private to their files, so the source line is checked.
const has = (f, text) => fs.readFileSync(path.join(__dirname, f), 'utf8').includes(text);

test('closed model: the review sandbox gets a model address where nothing listens', () => {
  assert.ok(has('review-verify.js', "OLLAMA_URL: 'http://127.0.0.1:9',"));
});

test('closed model: a draft test run gets a model address where nothing listens', () => {
  assert.ok(has('scoped-test-runner.js', "env.OLLAMA_URL = 'http://127.0.0.1:9';"));
});
