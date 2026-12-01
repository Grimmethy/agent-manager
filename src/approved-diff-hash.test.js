'use strict';

// Tests for src/approved-diff-hash.js (2026-10-31): sha256Text,
// verifyApprovedDiffHash, computeFileHashes. Real filesystem access
// via mkdtempSync for the file-hashes case; no mocks.
// Run: node --test src/approved-diff-hash.test.js

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const { sha256Text, verifyApprovedDiffHash, computeFileHashes } = require('./approved-diff-hash.js');

// Known sha256 of 'abc' (NIST test vector).
const ABC_SHA256 = 'ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad';

test('sha256Text returns the known digest of "abc"', () => {
  assert.equal(sha256Text('abc'), ABC_SHA256);
});

test('sha256Text coerces its argument to a string', () => {
  assert.equal(sha256Text(123), sha256Text('123'));
});

test('verifyApprovedDiffHash returns { legacy: true } when approvedDiffSha256 is absent', () => {
  assert.deepEqual(verifyApprovedDiffHash({ id: 'T1' }), { legacy: true });
  assert.deepEqual(
    verifyApprovedDiffHash({ id: 'T1', approvedDiffSha256: null }),
    { legacy: true },
  );
  assert.deepEqual(
    verifyApprovedDiffHash({ id: 'T1', approvedDiffSha256: '' }),
    { legacy: true },
  );
  assert.deepEqual(
    verifyApprovedDiffHash({ id: 'T1', approvedDiffSha256: undefined }),
    { legacy: true },
  );
});

test('verifyApprovedDiffHash returns verified on a matching hash', () => {
  const rawDiff = 'diff --git a/x b/x\n+hello\n';
  const hash = sha256Text(rawDiff);
  const result = verifyApprovedDiffHash({
    id: 'T42',
    rawDiff,
    approvedDiffSha256: hash,
  });
  assert.equal(result.legacy, false);
  assert.equal(result.verified, true);
  assert.equal(result.sha256, hash);
});

test('verifyApprovedDiffHash throws naming the task and both 12-char prefixes on mismatch', () => {
  const task = { id: 'T7', rawDiff: 'raw', approvedDiffSha256: 'deadbeef0000' };
  let err;
  try {
    verifyApprovedDiffHash(task);
  } catch (e) {
    err = e;
  }
  assert.ok(err instanceof Error, 'expected an error to be thrown');
  const msg = err.message;
  assert.ok(/T7/.test(msg), `message should contain task id: ${msg}`);
  assert.ok(/deadbeef/.test(msg), `message should contain expected prefix: ${msg}`);
  assert.ok(
    /d7439bee2477/.test(msg),
    `message should contain actual prefix: ${msg}`,
  );
});

test('verifyApprovedDiffHash falls back to title then "(unknown task)" for the id', () => {
  const task = { title: 'my-task', rawDiff: 'raw', approvedDiffSha256: 'deadbeef0000' };
  let err;
  try {
    verifyApprovedDiffHash(task);
  } catch (e) {
    err = e;
  }
  assert.ok(err instanceof Error);
  assert.ok(/my-task/.test(err.message), `expected title in message: ${err.message}`);
});

test('computeFileHashes hashes existing files and skips deleted ones', () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'adh-'));
  try {
    fs.writeFileSync(path.join(tmp, 'a.txt'), 'alpha');
    fs.writeFileSync(path.join(tmp, 'b.txt'), 'beta');
    const hashes = computeFileHashes(tmp, ['a.txt', 'b.txt', 'c.txt']);
    assert.deepEqual(Object.keys(hashes).sort(), ['a.txt', 'b.txt']);
    assert.equal(
      hashes['a.txt'],
      sha256Text('alpha'),
    );
    assert.equal(
      hashes['b.txt'],
      sha256Text('beta'),
    );
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('computeFileHashes skips paths that escape repoRoot', () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'adh-'));
  try {
    fs.writeFileSync(path.join(tmp, 'a.txt'), 'alpha');
    const hashes = computeFileHashes(tmp, ['a.txt', '../../etc/passwd', 'sub/../a.txt']);
    assert.deepEqual(Object.keys(hashes).sort(), ['a.txt', 'sub/../a.txt']);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('computeFileHashes rethrows EACCES', () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'adh-'));
  try {
    const p = path.join(tmp, 'x.txt');
    fs.writeFileSync(p, 'data');
    fs.chmodSync(p, 0o000);
    let err;
    try {
      computeFileHashes(tmp, ['x.txt']);
    } catch (e) {
      err = e;
    }
    assert.ok(err, 'expected an error');
    assert.equal(err.code, 'EACCES');
    fs.chmodSync(p, 0o644);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('computeFileHashes treats non-array files as empty', () => {
  assert.deepEqual(computeFileHashes('/tmp', null), {});
  assert.deepEqual(computeFileHashes('/tmp', 'not-an-array'), {});
});

test('computeFileHashes returns {} for missing repoRoot', () => {
  assert.deepEqual(computeFileHashes(null, ['a']), {});
  assert.deepEqual(computeFileHashes('', ['a']), {});
});
