'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { spawnSync } = require('node:child_process');
const path = require('node:path');
const { deterministicId } = require('../src/deterministic-id.js');

test('same inputs produce the same output', () => {
  const a = deterministicId({ relPath: 'a/b.md', ordinal: 3, prefix: 'rv' });
  const b = deterministicId({ relPath: 'a/b.md', ordinal: 3, prefix: 'rv' });
  assert.equal(a, b);
  assert.match(a, /^rv-[0-9a-f]{16}$/);
});

test('same output across separate processes', () => {
  const modPath = path.join(__dirname, '..', 'src', 'deterministic-id.js');
  const script = `process.stdout.write(require(${JSON.stringify(modPath)}).deterministicId({ relPath: 'a/b.md', ordinal: 3, prefix: 'rv' }))`;
  const r1 = spawnSync(process.execPath, ['-e', script], { encoding: 'utf8' });
  const r2 = spawnSync(process.execPath, ['-e', script], { encoding: 'utf8' });
  assert.equal(r1.status, 0);
  assert.equal(r1.stdout, r2.stdout);
  assert.equal(r1.stdout, deterministicId({ relPath: 'a/b.md', ordinal: 3, prefix: 'rv' }));
});

test('different ordinals or paths produce different outputs', () => {
  const base = deterministicId({ relPath: 'a/b.md', ordinal: 3, prefix: 'rv' });
  assert.notEqual(base, deterministicId({ relPath: 'a/b.md', ordinal: 4, prefix: 'rv' }));
  assert.notEqual(base, deterministicId({ relPath: 'a/c.md', ordinal: 3, prefix: 'rv' }));
});

test('backslash and forward slash separators produce the same output', () => {
  assert.equal(
    deterministicId({ relPath: 'a\\b\\c.md', ordinal: 0, prefix: 'rv' }),
    deterministicId({ relPath: 'a/b/c.md', ordinal: 0, prefix: 'rv' }),
  );
});

test('absolute paths, .. segments, negative and non-integer ordinals throw', () => {
  assert.throws(() => deterministicId({ relPath: '/abs/x', ordinal: 0, prefix: 'rv' }), TypeError);
  assert.throws(() => deterministicId({ relPath: '../x', ordinal: 0, prefix: 'rv' }), TypeError);
  assert.throws(() => deterministicId({ relPath: 'a/../x', ordinal: 0, prefix: 'rv' }), TypeError);
  assert.throws(() => deterministicId({ relPath: 'a/b.md', ordinal: -1, prefix: 'rv' }), TypeError);
  assert.throws(() => deterministicId({ relPath: 'a/b.md', ordinal: 1.5, prefix: 'rv' }), TypeError);
});
