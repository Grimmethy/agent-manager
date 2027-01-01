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

function readMarkerFile(pipelineDir) {
  return JSON.parse(fs.readFileSync(path.join(pipelineDir, MARKER_FILE), 'utf8'));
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

test('cargo found in a Rust repo returns no messages and records cargoFound true with a string checkedAt', () => {
  const { repoRoot, pipelineDir } = tempDirs();
  fs.writeFileSync(path.join(repoRoot, 'Cargo.toml'), '[package]\n');
  const msgs = checkCargoOnce({ repoRoot, pipelineDir, lookup: () => true, hostname: 'h' });
  assert.deepEqual(msgs, []);
  const marker = readMarkerFile(pipelineDir);
  assert.equal(marker[repoRoot].cargoFound, true);
  assert.equal(typeof marker[repoRoot].checkedAt, 'string');
});

test('cargo missing in a Rust repo records cargoFound false in the marker', () => {
  const { repoRoot, pipelineDir } = tempDirs();
  fs.writeFileSync(path.join(repoRoot, 'Cargo.toml'), '[package]\n');
  checkCargoOnce({ repoRoot, pipelineDir, lookup: () => false, hostname: 'h' });
  const marker = readMarkerFile(pipelineDir);
  assert.equal(marker[repoRoot].cargoFound, false);
});

test('a truthy non-boolean lookup result is treated as cargo missing', () => {
  for (const value of ['yes', 1]) {
    const { repoRoot, pipelineDir } = tempDirs();
    fs.writeFileSync(path.join(repoRoot, 'Cargo.toml'), '[package]\n');
    const msgs = checkCargoOnce({ repoRoot, pipelineDir, lookup: () => value, hostname: 'h' });
    assert.equal(msgs.length, 1, `value ${String(value)}`);
    assert.match(msgs[0], /^not run: cargo is not installed on h/);
    assert.equal(readMarkerFile(pipelineDir)[repoRoot].cargoFound, false);
  }
});

test('two Rust repos sharing one pipelineDir each keep their own entry and each runs the lookup once', () => {
  const { base, repoRoot, pipelineDir } = tempDirs();
  const otherRoot = path.join(base, 'other-repo');
  fs.mkdirSync(otherRoot, { recursive: true });
  fs.writeFileSync(path.join(repoRoot, 'Cargo.toml'), '[package]\n');
  fs.writeFileSync(path.join(otherRoot, 'Cargo.toml'), '[package]\n');
  let calls = 0;
  const lookup = () => { calls++; return false; };
  const a = checkCargoOnce({ repoRoot, pipelineDir, lookup, hostname: 'h' });
  const b = checkCargoOnce({ repoRoot: otherRoot, pipelineDir, lookup, hostname: 'h' });
  const aAgain = checkCargoOnce({ repoRoot, pipelineDir, lookup, hostname: 'h' });
  const bAgain = checkCargoOnce({ repoRoot: otherRoot, pipelineDir, lookup, hostname: 'h' });
  assert.equal(calls, 2);
  assert.equal(a.length, 1);
  assert.equal(b.length, 1);
  assert.deepEqual(aAgain, []);
  assert.deepEqual(bAgain, []);
  const marker = readMarkerFile(pipelineDir);
  assert.equal(marker[repoRoot].cargoFound, false);
  assert.equal(marker[otherRoot].cargoFound, false);
});

test('a corrupt or non-object toolchain-check.json is treated as empty, does not throw, and a fresh record is written', () => {
  for (const content of ['{not json', '[]', '"x"']) {
    const { repoRoot, pipelineDir } = tempDirs();
    fs.writeFileSync(path.join(repoRoot, 'Cargo.toml'), '[package]\n');
    fs.mkdirSync(pipelineDir, { recursive: true });
    fs.writeFileSync(path.join(pipelineDir, MARKER_FILE), content);
    let calls = 0;
    const lookup = () => { calls++; return true; };
    let msgs;
    assert.doesNotThrow(() => { msgs = checkCargoOnce({ repoRoot, pipelineDir, lookup, hostname: 'h' }); }, content);
    assert.equal(calls, 1, `lookup ran for marker ${content}`);
    assert.deepEqual(msgs, []);
    const marker = readMarkerFile(pipelineDir);
    assert.equal(marker[repoRoot].cargoFound, true, `record kept for marker ${content}`);
  }
});

test('a pipelineDir that is a regular file yields one message naming the marker path and does not throw', () => {
  const { base, repoRoot } = tempDirs();
  fs.writeFileSync(path.join(repoRoot, 'Cargo.toml'), '[package]\n');
  const pipelineFile = path.join(base, 'not-a-dir');
  fs.writeFileSync(pipelineFile, 'x');
  let msgs;
  assert.doesNotThrow(() => { msgs = checkCargoOnce({ repoRoot, pipelineDir: pipelineFile, lookup: () => true, hostname: 'h' }); });
  assert.equal(msgs.length, 1);
  assert.match(msgs[0], /^toolchain check could not record its result in /);
  assert.ok(msgs[0].includes(path.join(pipelineFile, MARKER_FILE)));
});
