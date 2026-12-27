'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { isTrusted, recordCheck } = require('./question-trust.js');

// Every test points QUESTION_TRUST_FILE at its own temp directory, never at real $HOME.
function inTempTrustFile(fn) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'question-trust-test-'));
  const saved = { file: process.env.QUESTION_TRUST_FILE, threshold: process.env.QUESTION_TRUST_THRESHOLD };
  process.env.QUESTION_TRUST_FILE = path.join(dir, 'question-trust.json');
  delete process.env.QUESTION_TRUST_THRESHOLD;
  try {
    return fn(process.env.QUESTION_TRUST_FILE);
  } finally {
    if (saved.file === undefined) delete process.env.QUESTION_TRUST_FILE; else process.env.QUESTION_TRUST_FILE = saved.file;
    if (saved.threshold === undefined) delete process.env.QUESTION_TRUST_THRESHOLD; else process.env.QUESTION_TRUST_THRESHOLD = saved.threshold;
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

test('default threshold is 3: a kind is trusted only after 3 clean checks in a row', () => inTempTrustFile(() => {
  assert.equal(isTrusted('scope'), false);
  recordCheck('scope', true);
  recordCheck('scope', true);
  assert.equal(isTrusted('scope'), false);
  recordCheck('scope', true);
  assert.equal(isTrusted('scope'), true);
}));

test('QUESTION_TRUST_THRESHOLD is read per call', () => inTempTrustFile(() => {
  process.env.QUESTION_TRUST_THRESHOLD = '2';
  recordCheck('scope', true);
  assert.equal(isTrusted('scope'), false);
  recordCheck('scope', true);
  assert.equal(isTrusted('scope'), true);
}));

test('a false check resets only that kind', () => inTempTrustFile(() => {
  for (let i = 0; i < 3; i++) { recordCheck('scope', true); recordCheck('other', true); }
  assert.equal(isTrusted('scope'), true);
  assert.equal(isTrusted('other'), true);
  recordCheck('scope', false);
  assert.equal(isTrusted('scope'), false);
  assert.equal(isTrusted('other'), true);
  recordCheck('scope', true);
  assert.equal(isTrusted('scope'), false);
}));

test('an unreadable trust file makes every kind untrusted and is not overwritten', () => inTempTrustFile((file) => {
  fs.writeFileSync(file, '{not json');
  assert.equal(isTrusted('scope'), false);
  assert.equal(isTrusted('other'), false);
  assert.throws(() => recordCheck('scope', true));
  assert.equal(fs.readFileSync(file, 'utf8'), '{not json');
}));
