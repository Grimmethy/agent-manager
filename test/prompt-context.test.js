'use strict';
require('../src/test-tmp-cleanup');   // removes the temp folders this file makes (src/test-tmp-cleanup.js)

const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { isRustRepo } = require('../src/lib/rust-detect.js');

const GUIDE_PATH = path.join(__dirname, '..', 'docs', 'guides', 'rust.md');

function tmpRepo() {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'prompt-context-test-'));
}

test('isRustRepo: true when Cargo.toml sits at the repo root', () => {
  const dir = tmpRepo();
  try {
    fs.writeFileSync(path.join(dir, 'Cargo.toml'), '[package]\nname = "x"\n');
    assert.equal(isRustRepo(dir), true);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('isRustRepo: false for a directory without Cargo.toml', () => {
  const dir = tmpRepo();
  try {
    fs.writeFileSync(path.join(dir, 'package.json'), '{}');
    assert.equal(isRustRepo(dir), false);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('isRustRepo: false for missing or invalid input', () => {
  assert.equal(isRustRepo(null), false);
  assert.equal(isRustRepo(path.join(os.tmpdir(), 'does-not-exist-' + Date.now())), false);
});

test('docs/guides/rust.md exists and opens with its top-level heading', () => {
  const text = fs.readFileSync(GUIDE_PATH, 'utf8');
  assert.ok(text.startsWith('# Rust guide for local models'));
});
