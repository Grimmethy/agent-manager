'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { isAbsoluteOutsideRepo, isPresentOnDisk } = require('./outside-repo-path.js');

const REPO = '/srv/repo';

test('an absolute path outside the repo is outside', () => {
  assert.equal(isAbsoluteOutsideRepo('/home/x/file', REPO), true);
});

test('an absolute path inside the repo is not outside', () => {
  assert.equal(isAbsoluteOutsideRepo('/srv/repo/src/a.js', REPO), false);
});

test('the repo root itself is not outside', () => {
  assert.equal(isAbsoluteOutsideRepo('/srv/repo', REPO), false);
});

test('a relative path is not outside', () => {
  assert.equal(isAbsoluteOutsideRepo('src/a.js', REPO), false);
});

test('a sibling folder sharing the name prefix is outside', () => {
  assert.equal(isAbsoluteOutsideRepo('/srv/repo-old', REPO), true);
});

test('a name inside the repo that starts with two dots is inside', () => {
  assert.equal(isAbsoluteOutsideRepo('/srv/repo/..notes', REPO), false);
});

test('a parent folder of the repo is outside', () => {
  assert.equal(isAbsoluteOutsideRepo('/srv', REPO), true);
});

test('a non-text value is not outside', () => {
  for (const v of [42, null, undefined, {}]) {
    assert.equal(isAbsoluteOutsideRepo(v, REPO), false);
  }
});

test('a relative repo root gives false', () => {
  assert.equal(isAbsoluteOutsideRepo('/home/x/file', 'srv/repo'), false);
});

test('a file that exists on disk is reported present', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'outside-repo-'));
  try {
    const file = path.join(dir, 'present.txt');
    fs.writeFileSync(file, 'x');
    assert.equal(isPresentOnDisk(file), true);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('a missing file is reported not present', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'outside-repo-'));
  try {
    assert.equal(isPresentOnDisk(path.join(dir, 'missing.txt')), false);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('a non-text value is reported not present', () => {
  for (const v of [42, null, undefined, {}]) {
    assert.equal(isPresentOnDisk(v), false);
  }
});
