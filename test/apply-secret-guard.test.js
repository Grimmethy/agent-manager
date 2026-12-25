'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawnSync } = require('child_process');
const { findLiteralSecrets } = require('../src/apply-secret-guard.js');

const SCRIPT = path.join(__dirname, '..', 'src', 'apply-secret-guard.js');
// Fake fixtures only. The AWS documentation example key is used for the AWS case.
const FAKE_AWS_KEY = 'AKIAIOSFODNN7EXAMPLE';
const FAKE_BEARER = 'Bearer abcdefghijklmnopqrstuvwxyz012345';
const FAKE_PASSWORD = 'password=hunter2';

test('AWS-style access key literal is blocked', () => {
  const hits = findLiteralSecrets({ notes: `key is ${FAKE_AWS_KEY} here` });
  assert.deepEqual(hits, [{ pattern: 'aws-access-key', path: 'notes' }]);
});

test('Bearer token literal is blocked', () => {
  const hits = findLiteralSecrets({ headers: { auth: FAKE_BEARER } });
  assert.deepEqual(hits, [{ pattern: 'bearer-token', path: 'headers.auth' }]);
});

test('password= literal is blocked', () => {
  const hits = findLiteralSecrets({ env: [`DB_${FAKE_PASSWORD}`] });
  assert.deepEqual(hits, [{ pattern: 'password-assignment', path: 'env[0]' }]);
});

test('clean payload passes', () => {
  const hits = findLiteralSecrets({ title: 'Fix the parser', count: 3, ok: true, none: null, tags: ['a', 'b'] });
  assert.deepEqual(hits, []);
});

test('redaction placeholder passes', () => {
  const hits = findLiteralSecrets({ note: 'password=[REDACTED]', auth: 'Bearer [REDACTED]' });
  assert.deepEqual(hits, []);
});

test('CLI exits 0 on a clean payload', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'apply-secret-guard-'));
  try {
    const file = path.join(dir, 'clean.json');
    fs.writeFileSync(file, JSON.stringify({ title: 'ok' }));
    const r = spawnSync(process.execPath, [SCRIPT, file], { encoding: 'utf8' });
    assert.equal(r.status, 0);
    assert.equal(r.stderr, '');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('CLI exits 1 on a hit, printing pattern and path but not the value', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'apply-secret-guard-'));
  try {
    const file = path.join(dir, 'hit.json');
    fs.writeFileSync(file, JSON.stringify({ notes: FAKE_AWS_KEY }));
    const r = spawnSync(process.execPath, [SCRIPT, file], { encoding: 'utf8' });
    assert.equal(r.status, 1);
    assert.equal(r.stderr.trim(), 'pattern=aws-access-key path=notes');
    assert.ok(!r.stderr.includes(FAKE_AWS_KEY));
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('CLI exits 2 when the payload file is missing', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'apply-secret-guard-'));
  try {
    const r = spawnSync(process.execPath, [SCRIPT, path.join(dir, 'missing.json')], { encoding: 'utf8' });
    assert.equal(r.status, 2);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('CLI exits 2 on invalid JSON and does not echo file content', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'apply-secret-guard-'));
  try {
    const file = path.join(dir, 'bad.json');
    fs.writeFileSync(file, `{ notes: ${FAKE_PASSWORD}`);
    const r = spawnSync(process.execPath, [SCRIPT, file], { encoding: 'utf8' });
    assert.equal(r.status, 2);
    assert.ok(!r.stderr.includes('hunter2'));
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
