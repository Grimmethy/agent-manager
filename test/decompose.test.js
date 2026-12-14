'use strict';

// Covers sibling 1/4 behavior: extractFilesToCreate (src/decompose/decompose.js) pulls
// planned file paths out of sub-task descriptions into the decomposition record's
// filesToCreate list. Temp dirs come from os.tmpdir() so the test is isolated.

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { extractFilesToCreate } = require('../src/decompose/decompose.js');

test('extractFilesToCreate records planned file paths from sub-task descriptions', () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'decompose-test-'));

  const subTasks = [
    { rawText: 'Files: src/alpha.js, lib/gamma.py' },
    { rawText: 'We will create `src/beta.py` to hold the new helper' },
    { rawText: 'then add src/beta.py and fix docs' }, // duplicate, must be de-duplicated
    { rawText: 'then create /etc/passwd.conf for a bad absolute path' }, // rejected
  ];

  const filesToCreate = extractFilesToCreate(subTasks);

  assert.ok(filesToCreate.includes('src/alpha.js'), `Expected src/alpha.js, got ${filesToCreate}`);
  assert.ok(filesToCreate.includes('lib/gamma.py'), `Expected lib/gamma.py, got ${filesToCreate}`);
  assert.ok(filesToCreate.includes('src/beta.py'), `Expected src/beta.py, got ${filesToCreate}`);
  assert.equal(filesToCreate.filter(p => p === 'src/beta.py').length, 1, 'Duplicates must be removed');
  assert.ok(!filesToCreate.some(p => p.startsWith('/')), 'Absolute paths must be rejected');

  // Round-trip the record through a temp file to confirm the list is serializable as stored.
  const recordPath = path.join(tmpDir, 'record.json');
  fs.writeFileSync(recordPath, JSON.stringify({ filesToCreate }));
  const stored = JSON.parse(fs.readFileSync(recordPath, 'utf8'));
  assert.deepEqual(stored.filesToCreate, filesToCreate);

  fs.rmSync(tmpDir, { recursive: true, force: true });
});

test('extractFilesToCreate returns an empty list for non-array input', () => {
  assert.deepEqual(extractFilesToCreate(undefined), []);
  assert.deepEqual(extractFilesToCreate([{ rawText: 'No file mentioned here.' }]), []);
});
