'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { execFileSync } = require('node:child_process');
const { checkCreatePremise, baseHasFile } = require('../src/create-premise-check.js');

const REPO = path.join(__dirname, '..');

test('non-create piece is ok and never calls baseHasFile', () => {
  let calls = 0;
  const r = checkCreatePremise({ mode: 'edit', file: 'src/x.js' }, {
    baseHasFile: () => { calls++; return true; },
  });
  assert.deepEqual(r, { ok: true });
  assert.equal(calls, 0);
});

test('create of a path the base has returns ok false with a reason', () => {
  const r = checkCreatePremise({ mode: 'create', file: 'src/review-inert.js' }, {
    baseHasFile: () => true,
  });
  assert.equal(r.ok, false);
  assert.equal(typeof r.reason, 'string');
  assert.ok(r.reason.length > 0);
});

test('create of a path the base lacks is ok', () => {
  const r = checkCreatePremise({ mode: 'create', file: 'src/new-file.js' }, {
    baseHasFile: () => false,
  });
  assert.deepEqual(r, { ok: true });
});

test('items array: only create items are checked', () => {
  const seen = [];
  const r = checkCreatePremise({ items: [
    { mode: 'edit', file: 'src/a.js' },
    { mode: 'create', file: 'src/b.js' },
  ] }, { baseHasFile: (base, p) => { seen.push(p); return true; } });
  assert.deepEqual(seen, ['src/b.js']);
  assert.equal(r.ok, false);
});

test('baseHasFile is true for a tracked path', () => {
  const tracked = execFileSync('git', ['ls-files'], { cwd: REPO, encoding: 'utf8' })
    .split('\n').find(Boolean);
  assert.ok(tracked);
  assert.equal(baseHasFile('HEAD', tracked), true);
});

test('baseHasFile is false for a path not on the base', () => {
  assert.equal(baseHasFile('HEAD', 'no/such/file-xyz.js'), false);
});

test('baseHasFile throws for an unresolvable base', () => {
  assert.throws(() => baseHasFile('no-such-ref-xyz', 'package.json'));
});

test('shell metacharacters in path are not executed', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cpc-'));
  const marker = path.join(dir, 'marker');
  try {
    assert.equal(baseHasFile('HEAD', `x; touch ${marker}`), false);
    assert.equal(fs.existsSync(marker), false);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
