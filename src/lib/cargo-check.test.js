'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { checkCargoOnce, MARKER_FILE } = require('./cargo-check.js');

function tempDirs() {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), 'cargo-check-'));
  const repoRoot = path.join(base, 'repo');
  const pipelineDir = path.join(base, 'pipeline');
  fs.mkdirSync(repoRoot, { recursive: true });
  return { base, repoRoot, pipelineDir };
}

test('missing cargo in a Rust repo logs the not-run line naming host and rustup, and writes nothing fatal', () => {
  const { repoRoot, pipelineDir } = tempDirs();
  fs.writeFileSync(path.join(repoRoot, 'Cargo.toml'), '[package]\n');
  const msgs = checkCargoOnce({ repoRoot, pipelineDir, lookup: () => false, hostname: 'worker-test-host' });
  assert.equal(msgs.length, 1);
  assert.match(msgs[0], /^not run: cargo is not installed/);
  assert.match(msgs[0], /worker-test-host/);
  assert.match(msgs[0], /rustup install stable/);
});

test('two claims in the same Rust repo run the cargo lookup only once', () => {
  const { repoRoot, pipelineDir } = tempDirs();
  fs.writeFileSync(path.join(repoRoot, 'Cargo.toml'), '[package]\n');
  let calls = 0;
  const lookup = () => { calls++; return true; };
  checkCargoOnce({ repoRoot, pipelineDir, lookup });
  const second = checkCargoOnce({ repoRoot, pipelineDir, lookup });
  assert.equal(calls, 1);
  assert.deepEqual(second, []);
  const marker = JSON.parse(fs.readFileSync(path.join(pipelineDir, MARKER_FILE), 'utf8'));
  assert.equal(marker[repoRoot].cargoFound, true);
});

test('a repo without Cargo.toml does no lookup and logs nothing', () => {
  const { repoRoot, pipelineDir } = tempDirs();
  let calls = 0;
  const msgs = checkCargoOnce({ repoRoot, pipelineDir, lookup: () => { calls++; return false; } });
  assert.equal(calls, 0);
  assert.deepEqual(msgs, []);
  assert.equal(fs.existsSync(path.join(pipelineDir, MARKER_FILE)), false);
});

test('a throwing lookup counts as cargo missing and does not throw', () => {
  const { repoRoot, pipelineDir } = tempDirs();
  fs.writeFileSync(path.join(repoRoot, 'Cargo.toml'), '[package]\n');
  const msgs = checkCargoOnce({ repoRoot, pipelineDir, lookup: () => { throw new Error('boom'); }, hostname: 'h' });
  assert.equal(msgs.length, 1);
  assert.match(msgs[0], /^not run: cargo is not installed on h/);
});
