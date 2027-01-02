'use strict';

const { test, before, after } = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { readLogTail, DEFAULT_MAX_BYTES } = require('../src/audit/log-tail-reader.js');

// Every fixture lives in a temp directory created at test time and removed afterwards.
// No test reads any real log file.
let tmpDir;

before(() => {
  tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'log-tail-reader-'));
});

after(() => {
  fs.rmSync(tmpDir, { recursive: true, force: true });
});

function fixture(name, content) {
  const p = path.join(tmpDir, name);
  fs.writeFileSync(p, content);
  return p;
}

test('file larger than the cap returns only the trailing bytes', () => {
  const lines = [];
  for (let i = 0; i < 50; i++) lines.push(`line-${String(i).padStart(3, '0')} some log text`);
  const content = lines.join('\n') + '\n';
  const p = fixture('large.log', content);
  const cap = 100;

  const result = readLogTail(p, cap);

  assert.strictEqual(result.truncated, true);
  assert.strictEqual(result.totalSize, Buffer.byteLength(content));
  assert.ok(result.text.length > 0, 'tail should not be empty');
  assert.ok(Buffer.byteLength(result.text) <= cap, 'text must fit within the cap');
  assert.ok(content.endsWith(result.text), 'text must be the end of the file');
  assert.strictEqual(content[content.length - result.text.length - 1], '\n', 'text must start after a line break');
});

test('cut landing exactly on a line start keeps every whole line in the tail', () => {
  // 20 lines of exactly 10 bytes each: 200 bytes total. A cap of 100 cuts at byte 100,
  // which is a line start, so nothing should be dropped.
  const lines = [];
  for (let i = 0; i < 20; i++) lines.push(`abcdefghi${i === 19 ? 'Z' : 'x'}`.slice(0, 9));
  const content = lines.map((l) => l + '\n').join('');
  assert.strictEqual(Buffer.byteLength(content), 200);
  const p = fixture('aligned.log', content);

  const result = readLogTail(p, 100);

  assert.strictEqual(result.truncated, true);
  assert.strictEqual(result.totalSize, 200);
  assert.strictEqual(result.text, content.slice(100));
});

test('file exactly at the cap returns the full contents with truncated false', () => {
  const content = 'x'.repeat(49) + '\n';
  assert.strictEqual(Buffer.byteLength(content), 50);
  const p = fixture('at-cap.log', content);

  const result = readLogTail(p, 50);

  assert.deepStrictEqual(result, { text: content, truncated: false, totalSize: 50 });
});

test('file under the cap returns the full contents with truncated false', () => {
  const content = 'first line\nsecond line\nthird line\n';
  const p = fixture('small.log', content);

  const result = readLogTail(p, 1024);

  assert.deepStrictEqual(result, { text: content, truncated: false, totalSize: Buffer.byteLength(content) });
});

test('missing file throws an error with code ENOENT', () => {
  const missing = path.join(tmpDir, 'does-not-exist.log');
  assert.throws(() => readLogTail(missing, 100), (err) => err.code === 'ENOENT');
});

test('oversized file with no line break in the tail returns empty text and truncated true', () => {
  const content = 'y'.repeat(500);
  const p = fixture('no-newline.log', content);

  const result = readLogTail(p, 100);

  assert.strictEqual(result.text, '');
  assert.strictEqual(result.truncated, true);
  assert.strictEqual(result.totalSize, 500);
});

test('call without a cap uses DEFAULT_MAX_BYTES and returns a small file whole', () => {
  assert.strictEqual(DEFAULT_MAX_BYTES, 1024 * 1024);
  const content = 'alpha\nbeta\n';
  const p = fixture('default-cap.log', content);

  const result = readLogTail(p);

  assert.deepStrictEqual(result, { text: content, truncated: false, totalSize: Buffer.byteLength(content) });
});
