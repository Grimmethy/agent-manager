'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { withUnittestRunner } = require('./split-runner-rewrite.js');

function fixtureRepo(files) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'split-runner-rewrite-'));
  for (const [rel, body] of Object.entries(files)) {
    fs.mkdirSync(path.dirname(path.join(dir, rel)), { recursive: true });
    fs.writeFileSync(path.join(dir, rel), body);
  }
  return dir;
}

const PIECE = 'Add tests/test_scratch_manager.py with monkeypatch-based tests.\n' +
  'Acceptance: `python -m pytest tests/test_scratch_manager.py -q`';

test('repo without pytest: piece names unittest and drops pytest flags', () => {
  const repo = fixtureRepo({ 'src/app.py': 'x = 1\n' });
  const out = withUnittestRunner(PIECE, repo);
  assert.ok(!/\bpytest\b/.test(out), out);
  assert.ok(!/-q/.test(out), out);
  assert.ok(/unittest/.test(out), out);
  assert.ok(out.includes('`python3 -m unittest tests.test_scratch_manager`'), out);
});

test('repo that declares pytest: piece is returned unchanged', () => {
  const repo = fixtureRepo({
    'requirements.txt': 'pytest==8.0.0\n',
    'tests/test_a.py': 'import pytest\n',
  });
  assert.equal(withUnittestRunner(PIECE, repo), PIECE);
});

test('no repo root: piece is returned unchanged', () => {
  assert.equal(withUnittestRunner(PIECE, null), PIECE);
  assert.equal(withUnittestRunner(PIECE, ''), PIECE);
});

test('text without pytest is returned unchanged', () => {
  const repo = fixtureRepo({ 'src/app.py': 'x = 1\n' });
  const plain = 'Run `python3 -m unittest tests.test_a` to check it.';
  assert.equal(withUnittestRunner(plain, repo), plain);
});
