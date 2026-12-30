'use strict';

const test = require('node:test');
const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { classifyCitedPaths, buildBlockedMessage } = require('../src/cited-path-verifier.js');

function tempRoot() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'cited-path-verifier-'));
  fs.mkdirSync(path.join(root, 'src'), { recursive: true });
  fs.writeFileSync(path.join(root, 'src', 'real.js'), 'x');
  fs.writeFileSync(path.join(root, 'src', 'unsearched.js'), 'x');
  return root;
}

// Asserts that a path landed in unverified; throws otherwise. Used by the mutation test.
function expectUnverified(result, p) {
  assert.ok(result.unverified.includes(p), `expected ${p} in unverified, got ${JSON.stringify(result)}`);
}

test('each citation lands in its own bucket', () => {
  const root = tempRoot();
  const result = classifyCitedPaths({
    citations: [
      { path: 'src/real.js', line: 'see src/real.js' },
      { path: 'src/new.js', line: 'add src/new.js (create)' },
      { path: 'src/unsearched.js', line: 'see src/unsearched.js' },
      { path: 'src/missing.js', line: 'see src/missing.js' },
    ],
    searchResults: ['src/real.js'],
    repoRoot: root,
  });
  assert.deepStrictEqual(result.found, ['src/real.js']);
  assert.deepStrictEqual(result.create, ['src/new.js']);
  assert.deepStrictEqual(result.onDisk, ['src/unsearched.js']);
  assert.deepStrictEqual(result.unverified, ['src/missing.js']);
});

test('path on disk but absent from search results lands in onDisk, not unverified', () => {
  const root = tempRoot();
  const result = classifyCitedPaths({
    citations: [{ path: 'src/unsearched.js', line: 'see src/unsearched.js' }],
    searchResults: [],
    repoRoot: root,
  });
  assert.deepStrictEqual(result.onDisk, ['src/unsearched.js']);
  assert.deepStrictEqual(result.unverified, []);
});

test('create label exempts a nonexistent path from the disk check', () => {
  const root = tempRoot();
  const result = classifyCitedPaths({
    citations: [{ path: 'src/brand-new.js', line: 'create src/brand-new.js (create)' }],
    searchResults: [],
    repoRoot: root,
  });
  assert.deepStrictEqual(result.create, ['src/brand-new.js']);
  assert.deepStrictEqual(result.unverified, []);
});

test('paths escaping the root are unverified and never reach stat', () => {
  const root = tempRoot();
  const statCalls = [];
  const statFn = (p) => { statCalls.push(p); return {}; };
  const result = classifyCitedPaths({
    citations: [
      { path: '../outside.js', line: 'see ../outside.js' },
      { path: '/etc/passwd', line: 'see /etc/passwd' },
      { path: 'src/../../escape.js', line: 'see it' },
    ],
    searchResults: [],
    repoRoot: root,
    statFn,
  });
  assert.deepStrictEqual(result.unverified, ['../outside.js', '/etc/passwd', 'src/../../escape.js']);
  assert.deepStrictEqual(statCalls, []);
});

test('sibling directory sharing the root prefix is rejected', () => {
  const root = tempRoot();
  const sibling = root + '-evil';
  const result = classifyCitedPaths({
    citations: [{ path: path.relative(root, sibling + '/x.js'), line: 'see it' }],
    searchResults: [],
    repoRoot: root,
    statFn: () => ({}),
  });
  assert.deepStrictEqual(result.onDisk, []);
  assert.strictEqual(result.unverified.length, 1);
});

test('any filesystem error from stat puts the path in unverified', () => {
  const root = tempRoot();
  const errors = ['ENOENT', 'EACCES', 'ENOTDIR'];
  for (const code of errors) {
    const statFn = () => { const e = new Error(code); e.code = code; throw e; };
    const result = classifyCitedPaths({
      citations: [{ path: 'src/real.js', line: 'see it' }],
      searchResults: [],
      repoRoot: root,
      statFn,
    });
    assert.deepStrictEqual(result.unverified, ['src/real.js'], code);
  }
});

test('blocked message lists unverified paths and the attempt count', () => {
  const msg = buildBlockedMessage({ unverified: ['src/a.js', 'src/b.js'], attempts: 2 });
  assert.ok(msg.includes('- src/a.js'));
  assert.ok(msg.includes('- src/b.js'));
  assert.ok(msg.includes('Revision attempts so far: 2'));
  assert.strictEqual(buildBlockedMessage({ unverified: [], attempts: 2 }), null);
});

test('a stat error on a real citation reaches the blocked message with the attempt count', () => {
  const root = tempRoot();
  const result = classifyCitedPaths({
    citations: [{ path: 'src/real.js', line: 'see it' }],
    searchResults: [],
    repoRoot: root,
    statFn: () => { throw Object.assign(new Error('EACCES'), { code: 'EACCES' }); },
  });
  const msg = buildBlockedMessage({ unverified: result.unverified, attempts: 3 });
  assert.ok(msg.includes('- src/real.js'));
  assert.ok(msg.includes('Revision attempts so far: 3'));
});

test('mutated disk check that reports every path present is caught by the nonexistent-path case', () => {
  const root = tempRoot();
  const citations = [{ path: 'src/does-not-exist.js', line: 'see it' }];
  // Real check: the nonexistent path must be unverified.
  const real = classifyCitedPaths({ citations, searchResults: [], repoRoot: root });
  expectUnverified(real, 'src/does-not-exist.js');
  // Mutated check: every path reported present. The same expectation must now fail.
  const mutated = classifyCitedPaths({ citations, searchResults: [], repoRoot: root, statFn: () => ({}) });
  assert.deepStrictEqual(mutated.onDisk, ['src/does-not-exist.js']);
  assert.throws(() => expectUnverified(mutated, 'src/does-not-exist.js'), /expected/);
});
