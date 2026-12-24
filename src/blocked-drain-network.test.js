'use strict';

const { test } = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { requeueNetworkBlockedTasks } = require('./blocked-drain.js');
const { MAX_APPLY_RETRIES } = require('./apply-retry-check.js');

function setup() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'bd-net-'));
  fs.mkdirSync(path.join(root, 'queue', 'blocked'), { recursive: true });
  return root;
}

function writeBlocked(root, name, obj) {
  const body = typeof obj === 'string' ? obj : JSON.stringify(obj);
  fs.writeFileSync(path.join(root, 'queue', 'blocked', name), body);
}

function blockedPath(root, name) {
  return path.join(root, 'queue', 'blocked', name);
}

function pendingPath(root, name) {
  return path.join(root, 'queue', 'pending', name);
}

test('moves a network_unavailable task with no networkAttempts to pending', () => {
  const root = setup();
  try {
    writeBlocked(root, 'a.json', { id: 'A', title: 't', blockedReason: 'network_unavailable' });
    const r = requeueNetworkBlockedTasks(root);
    assert.deepStrictEqual(r.requeuedIds, ['A']);
    assert.strictEqual(r.kept, 0);
    assert.ok(fs.existsSync(pendingPath(root, 'a.json')));
    assert.ok(!fs.existsSync(blockedPath(root, 'a.json')));
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('leaves a network_unavailable task at the attempt limit in blocked and counts it as kept', () => {
  const root = setup();
  try {
    writeBlocked(root, 'b.json', { id: 'B', blockedReason: 'network_unavailable', networkAttempts: MAX_APPLY_RETRIES });
    const r = requeueNetworkBlockedTasks(root);
    assert.deepStrictEqual(r.requeuedIds, []);
    assert.strictEqual(r.kept, 1);
    assert.ok(fs.existsSync(blockedPath(root, 'b.json')));
    assert.ok(!fs.existsSync(pendingPath(root, 'b.json')));
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('leaves a task with any other blockedReason in blocked and does not count it', () => {
  const root = setup();
  try {
    writeBlocked(root, 'c.json', { id: 'C', blockedReason: 'some other reason' });
    const r = requeueNetworkBlockedTasks(root);
    assert.deepStrictEqual(r.requeuedIds, []);
    assert.strictEqual(r.kept, 0);
    assert.ok(fs.existsSync(blockedPath(root, 'c.json')));
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('keeps networkAttempts and networkFailureReason across the move and never writes requeuedForSignatures', () => {
  const root = setup();
  try {
    writeBlocked(root, 'd.json', { id: 'D', blockedReason: 'network_unavailable', networkAttempts: 1, networkFailureReason: 'dns' });
    requeueNetworkBlockedTasks(root);
    const moved = JSON.parse(fs.readFileSync(pendingPath(root, 'd.json'), 'utf8'));
    assert.strictEqual(moved.networkAttempts, 1);
    assert.strictEqual(moved.networkFailureReason, 'dns');
    assert.ok(!Object.prototype.hasOwnProperty.call(moved, 'requeuedForSignatures'));
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('leaves an unparseable state file in blocked and counts it as kept', () => {
  const root = setup();
  const warn = console.warn;
  console.warn = () => {};
  try {
    writeBlocked(root, 'e.json', 'not json');
    const r = requeueNetworkBlockedTasks(root);
    assert.deepStrictEqual(r.requeuedIds, []);
    assert.strictEqual(r.kept, 1);
    assert.ok(fs.existsSync(blockedPath(root, 'e.json')));
  } finally {
    console.warn = warn;
    fs.rmSync(root, { recursive: true, force: true });
  }
});
