'use strict';
require('../src/test-tmp-cleanup');   // removes the temp folders this file makes (src/test-tmp-cleanup.js)
const { test, after } = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const tmpHome = fs.mkdtempSync(path.join(os.tmpdir(), 'dd-cited-home-'));
process.env.HOME = tmpHome;

const repoRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'dd-cited-repo-'));
fs.mkdirSync(path.join(repoRoot, 'src'), { recursive: true });
fs.writeFileSync(path.join(repoRoot, 'src', 'a.js'), 'module.exports = 1;\n');
fs.writeFileSync(path.join(repoRoot, '..notes.md'), 'notes\n');

const { resolveCitedPaths } = require('../src/deep-dive-cited-fetch.js');

// Injected readFile that records every absolute path it is asked to read.
function countingReader() {
  const reader = async (absPath) => {
    reader.calls.push(absPath);
    return fs.promises.readFile(absPath, 'utf8');
  };
  reader.calls = [];
  return reader;
}

after(() => {
  fs.rmSync(repoRoot, { recursive: true, force: true });
  fs.rmSync(tmpHome, { recursive: true, force: true });
});

test('cited path absent from existingFiles is read and returned with its content', async () => {
  const reader = countingReader();
  const out = await resolveCitedPaths({ citedPaths: ['src/a.js'], existingFiles: [], repoRoot, readFile: reader });
  assert.deepStrictEqual(out, { files: [{ path: 'src/a.js', content: 'module.exports = 1;\n' }], missing: [] });
  assert.strictEqual(reader.calls.length, 1);
  assert.strictEqual(reader.calls[0], path.resolve(repoRoot, 'src/a.js'));
});

test('cited path already in existingFiles is not read', async () => {
  const reader = countingReader();
  const out = await resolveCitedPaths({
    citedPaths: ['src/a.js'],
    existingFiles: [{ path: 'src/a.js', content: 'cached' }],
    repoRoot,
    readFile: reader,
  });
  assert.deepStrictEqual(out, { files: [], missing: [] });
  assert.strictEqual(reader.calls.length, 0);
});

test('nonexistent cited path is returned in missing by its exact string', async () => {
  const reader = countingReader();
  const out = await resolveCitedPaths({ citedPaths: ['src/nope.js'], existingFiles: [], repoRoot, readFile: reader });
  assert.deepStrictEqual(out, { files: [], missing: ['src/nope.js'] });
});

test('a cited directory (EISDIR) is recorded as missing, not rethrown', async () => {
  const reader = countingReader();
  const out = await resolveCitedPaths({ citedPaths: ['src'], existingFiles: [], repoRoot, readFile: reader });
  assert.deepStrictEqual(out, { files: [], missing: ['src'] });
});

test('a non-not-found read error is rethrown', async () => {
  const readFile = async () => {
    const err = new Error('permission denied');
    err.code = 'EACCES';
    throw err;
  };
  await assert.rejects(
    resolveCitedPaths({ citedPaths: ['src/a.js'], existingFiles: [], repoRoot, readFile }),
    (err) => err.code === 'EACCES',
  );
});

test('paths escaping repoRoot or absolute are recorded as missing and never read', async () => {
  const reader = countingReader();
  const cited = ['../../etc/passwd', '/etc/passwd', 'a/../../x'];
  const out = await resolveCitedPaths({ citedPaths: cited, existingFiles: [], repoRoot, readFile: reader });
  assert.deepStrictEqual(out.missing, cited);
  assert.deepStrictEqual(out.files, []);
  assert.strictEqual(reader.calls.length, 0);
});

test('a legal name starting with two dots (..notes.md) is read, not rejected', async () => {
  const reader = countingReader();
  const out = await resolveCitedPaths({ citedPaths: ['..notes.md'], existingFiles: [], repoRoot, readFile: reader });
  assert.deepStrictEqual(out, { files: [{ path: '..notes.md', content: 'notes\n' }], missing: [] });
});
