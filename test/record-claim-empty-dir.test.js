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
