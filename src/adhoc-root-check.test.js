'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const { assertOwnsPlan } = require('./adhoc-root-check.js');

function makeFixture() {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'adhoc-root-check-'));
}

test('assertOwnsPlan: a missing anchor returns ok:false, nonRetryable:true and lists it in missing', () => {
  const worktreeDir = makeFixture();
  try {
    fs.writeFileSync(path.join(worktreeDir, 'present.txt'), 'x');
    const result = assertOwnsPlan({ worktreeDir, anchorPaths: ['present.txt', 'absent.txt'] });
    assert.deepEqual(result, { ok: false, nonRetryable: true, missing: ['absent.txt'] });
  } finally {
    fs.rmSync(worktreeDir, { recursive: true, force: true });
  }
});

test('assertOwnsPlan: all anchors present returns ok:true', () => {
  const worktreeDir = makeFixture();
  try {
    fs.mkdirSync(path.join(worktreeDir, 'src'));
    fs.writeFileSync(path.join(worktreeDir, 'package.json'), '{}');
    fs.writeFileSync(path.join(worktreeDir, 'src', 'index.js'), '');
    const result = assertOwnsPlan({ worktreeDir, anchorPaths: ['package.json', 'src/index.js'] });
    assert.deepEqual(result, { ok: true });
  } finally {
    fs.rmSync(worktreeDir, { recursive: true, force: true });
  }
});

test('assertOwnsPlan: an empty or absent anchor list returns ok:true', () => {
  const worktreeDir = makeFixture();
  try {
    assert.deepEqual(assertOwnsPlan({ worktreeDir, anchorPaths: [] }), { ok: true });
    assert.deepEqual(assertOwnsPlan({ worktreeDir }), { ok: true });
  } finally {
    fs.rmSync(worktreeDir, { recursive: true, force: true });
  }
});
