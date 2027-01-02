'use strict';

const { test } = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { claimRecord } = require('../src/record-claim.js');

test('an existing empty claim directory is treated as taken and left untouched', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'record-claim-empty-'));
  try {
    const claimsDir = path.join(root, 'review-claims');
    const final = path.join(claimsDir, 'rec1.d');
    fs.mkdirSync(final, { recursive: true });
    const r = claimRecord('rec1', { claimsDir, pid: process.pid, instanceId: 'me' });
    assert.strictEqual(r.status, 'already-claimed');
    assert.ok(fs.statSync(final).isDirectory(), 'claim directory still present');
    assert.deepStrictEqual(fs.readdirSync(final), [], 'claim directory still empty');
    assert.strictEqual(fs.existsSync(path.join(final, 'owner')), false, 'no owner written into it');
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('a regular file at the claim path is not taken over and is left untouched', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'record-claim-file-'));
  try {
    const claimsDir = path.join(root, 'review-claims');
    const final = path.join(claimsDir, 'rec2.d');
    fs.mkdirSync(claimsDir, { recursive: true });
    fs.writeFileSync(final, 'original contents\n');
    assert.throws(
      () => claimRecord('rec2', { claimsDir, pid: process.pid, instanceId: 'me' }),
      (e) => e && e.code === 'ENOTDIR'
    );
    assert.ok(fs.statSync(final).isFile(), 'path still a regular file');
    assert.strictEqual(fs.readFileSync(final, 'utf8'), 'original contents\n', 'file contents unchanged');
    const leftovers = fs.readdirSync(claimsDir).filter((n) => n.startsWith('.rec2.d.'));
    assert.deepStrictEqual(leftovers, [], 'no stage directory left behind');
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});
