'use strict';
require('../src/test-tmp-cleanup');   // removes the temp folders this file makes (src/test-tmp-cleanup.js)

const { test } = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { writeJsonAtomicSync } = require('../src/atomic-write.js');

test('writeJsonAtomicSync creates missing parent directories', () => {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), 'aw-test-'));
  const target = path.join(base, 'a', 'b', 'c.json');
  try {
    writeJsonAtomicSync(target, { a: 1 });
    assert.strictEqual(fs.readFileSync(target, 'utf8'), JSON.stringify({ a: 1 }, null, 2));
  } finally {
    fs.rmSync(base, { recursive: true, force: true });
  }
});

test('writeJsonAtomicSync throws when a parent path is a regular file', () => {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), 'aw-test-'));
  const blocker = path.join(base, 'file');
  fs.writeFileSync(blocker, 'x');
  try {
    assert.throws(() => writeJsonAtomicSync(path.join(blocker, 'c.json'), { a: 1 }));
  } finally {
    fs.rmSync(base, { recursive: true, force: true });
  }
});
