'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

// Keep any incidental state away from the real home directory.
process.env.HOME = fs.mkdtempSync(path.join(os.tmpdir(), 'plan-target-resolve-home-'));

const { resolveMissingTarget } = require('../src/lib/plan-target-resolve.js');

test('explicit create marking resolves to create', () => {
  const result = resolveMissingTarget('src/new-thing.js', {
    repoFiles: ['src/new-thing-old.js'],
    planText: 'Step 1: mark src/new-thing.js as create, then wire it in.',
  });
  assert.deepEqual(result, { action: 'create' });
});

test('backticked create label resolves to create', () => {
  const result = resolveMissingTarget('src/new-thing.js', {
    repoFiles: ['src/new-thing-old.js'],
    planText: 'Files: create `src/new-thing.js`',
  });
  assert.deepEqual(result, { action: 'create' });
});

test('non-existent path with exactly one candidate resolves to correct', () => {
  const result = resolveMissingTarget('src/util/helper.js', {
    repoFiles: ['src/lib/helper.js', 'docs/readme.md'],
    planText: 'Edit src/util/helper.js to add a function.',
  });
  assert.deepEqual(result, { action: 'correct', to: 'src/lib/helper.js' });
});

test('case-insensitive match resolves to correct', () => {
  const result = resolveMissingTarget('src/Foo.js', {
    repoFiles: ['src/foo.js', 'docs/readme.md'],
    planText: 'Edit src/Foo.js.',
  });
  assert.deepEqual(result, { action: 'correct', to: 'src/foo.js' });
});

test('non-existent path with two candidates blocks and names both', () => {
  const result = resolveMissingTarget('src/a/x.js', {
    repoFiles: ['lib/x.js', 'src/b/x.js'],
    planText: 'Edit src/a/x.js.',
  });
  assert.equal(result.action, 'block');
  assert.match(result.reason, /src\/a\/x\.js/);
  assert.match(result.reason, /ambiguous/);
  assert.match(result.reason, /lib\/x\.js/);
  assert.match(result.reason, /src\/b\/x\.js/);
});

test('non-existent path with no candidates and no marking blocks with the path in the reason', () => {
  const result = resolveMissingTarget('src/none/zzz.js', {
    repoFiles: ['other/file.md'],
    planText: 'Edit src/none/zzz.js.',
  });
  assert.equal(result.action, 'block');
  assert.match(result.reason, /src\/none\/zzz\.js/);
  assert.match(result.reason, /no existing file matches/);
});

test('non-array repoFiles throws a TypeError instead of blocking', () => {
  assert.throws(
    () => resolveMissingTarget('src/x.js', { planText: '' }),
    TypeError,
  );
});
