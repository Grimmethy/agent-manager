'use strict';
const { test } = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { run } = require('./reconcile-all.js');

function pipeline() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'reconcile-all-'));
  for (const s of ['pending', 'done', 'stale']) fs.mkdirSync(path.join(dir, 'queue', s), { recursive: true });
  return dir;
}

function capture(fn) {
  const chunks = [];
  const orig = process.stdout.write.bind(process.stdout);
  process.stdout.write = (c) => { chunks.push(String(c)); return true; };
  try { const code = fn(); return { code, out: chunks.join('') }; } finally { process.stdout.write = orig; }
}

test('one id in two state folders is marked and the reason marker is written', () => {
  const dir = pipeline();
  const rec = JSON.stringify({ id: 'HUB0001-12' });
  fs.writeFileSync(path.join(dir, 'queue', 'pending', 'HUB0001-12.json'), rec);
  fs.writeFileSync(path.join(dir, 'queue', 'done', 'HUB0001-12.json'), rec);
  const { code, out } = capture(() => run(['node', 'reconcile-all.js', dir], {}));
  assert.strictEqual(code, 0, out);
  const summary = JSON.parse(out.trim());
  assert.strictEqual(summary.marked, 1);
  assert.ok(fs.existsSync(path.join(dir, 'queue', 'stale', 'HUB0001-12.reason.json')));
  // Nothing is moved or deleted: both copies remain.
  assert.ok(fs.existsSync(path.join(dir, 'queue', 'pending', 'HUB0001-12.json')));
  assert.ok(fs.existsSync(path.join(dir, 'queue', 'done', 'HUB0001-12.json')));
});

test('an existing stale marker with two live copies is reported as already-marked with its copy count, not handled', () => {
  const dir = pipeline();
  const rec = JSON.stringify({ id: 'HUB0001-12' });
  fs.writeFileSync(path.join(dir, 'queue', 'pending', 'HUB0001-12.json'), rec);
  fs.writeFileSync(path.join(dir, 'queue', 'done', 'HUB0001-12.json'), rec);
  fs.writeFileSync(path.join(dir, 'queue', 'stale', 'HUB0001-12.reason.json'), '{}');
  const { code, out } = capture(() => run(['node', 'reconcile-all.js', dir], {}));
  assert.strictEqual(code, 0, out);
  const summary = JSON.parse(out.trim());
  assert.strictEqual(summary.marked, 0);
  assert.deepStrictEqual(summary.alreadyMarked, [{ id: 'HUB0001-12', copies: 2, action: 'already-marked' }]);
});

test('a missing pipeline dir exits 2 before any sweep', () => {
  const { code } = capture(() => run(['node', 'reconcile-all.js'], {}));
  assert.strictEqual(code, 2);
});
