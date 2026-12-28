'use strict';

// Tests for fetch-marks.js: temp state folders, a fake clock (epoch ms passed as `now`), and fake pids. No git origin is contacted.
//
// Run: node --test src/wiki-index/fetch-marks.test.js

const test = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('crypto');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawnSync } = require('child_process');
const { readMark, claimFetch, finishFetch } = require('./fetch-marks.js');
const { realOf } = require('./state.js');

const T0 = Date.parse('2026-01-01T00:00:00.000Z');
const iso = (ms) => new Date(ms).toISOString();

// A pid that is certainly not running: a child that has already exited.
function deadPid() {
  return spawnSync(process.execPath, ['-e', '']).pid;
}

// Runs fn with WIKI_INDEX_STATE_DIR pointing at a fresh temp folder and a fresh temp repo; restores the env afterwards.
function withState(fn) {
  const stateDir = fs.mkdtempSync(path.join(os.tmpdir(), 'fetch-marks-state-'));
  const repo = fs.mkdtempSync(path.join(os.tmpdir(), 'fetch-marks-repo-'));
  const prev = process.env.WIKI_INDEX_STATE_DIR;
  process.env.WIKI_INDEX_STATE_DIR = stateDir;
  try {
    return fn({ stateDir, repo });
  } finally {
    if (prev === undefined) delete process.env.WIKI_INDEX_STATE_DIR;
    else process.env.WIKI_INDEX_STATE_DIR = prev;
    fs.rmSync(stateDir, { recursive: true, force: true });
    fs.rmSync(repo, { recursive: true, force: true });
  }
}

// The mark file the module uses for this repo (same derivation as fetch-marks.js).
function markFile(stateDir, repo) {
  const name = `${crypto.createHash('sha256').update(realOf(repo)).digest('hex')}.json`;
  return path.join(stateDir, 'fetch-marks', name);
}

function writeMark(stateDir, repo, mark) {
  fs.mkdirSync(path.dirname(markFile(stateDir, repo)), { recursive: true });
  fs.writeFileSync(markFile(stateDir, repo), `${JSON.stringify(mark)}\n`);
}

test('a valid completed ok mark finished after runStartedAt is shared', () => withState(({ stateDir, repo }) => {
  writeMark(stateDir, repo, {
    realpath: realOf(repo), pid: process.pid, startedAt: iso(T0), deadline: iso(T0 + 120000),
    completedAt: iso(T0 + 2000), ok: true,
  });
  const result = claimFetch(repo, { runStartedAt: T0 + 1000, pid: 4242, now: T0 + 3000 });
  assert.ok(result.shared, 'expected a shared result');
  assert.equal(result.shared.completedAt, iso(T0 + 2000));
  assert.equal(result.shared.ok, true);
}));

test('a completed mark finished before runStartedAt triggers a fetch', () => withState(({ stateDir, repo }) => {
  writeMark(stateDir, repo, {
    realpath: realOf(repo), pid: process.pid, startedAt: iso(T0), deadline: iso(T0 + 120000),
    completedAt: iso(T0 + 500), ok: true,
  });
  assert.deepEqual(claimFetch(repo, { runStartedAt: T0 + 1000, pid: 4242, now: T0 + 3000 }), { fetch: true });
}));

test('a failed completed mark triggers a fetch', () => withState(({ stateDir, repo }) => {
  writeMark(stateDir, repo, {
    realpath: realOf(repo), pid: process.pid, startedAt: iso(T0), deadline: iso(T0 + 120000),
    completedAt: iso(T0 + 2000), ok: false, error: 'network down',
  });
  assert.deepEqual(claimFetch(repo, { runStartedAt: T0 + 1000, pid: 4242, now: T0 + 3000 }), { fetch: true });
}));

test('a failed finishFetch is recorded and the next claim fetches', () => withState(({ repo }) => {
  assert.deepEqual(claimFetch(repo, { runStartedAt: T0, pid: process.pid, now: T0 }), { fetch: true });
  finishFetch(repo, { ok: false, error: 'timeout', now: T0 + 1000 });
  assert.deepEqual(claimFetch(repo, { runStartedAt: T0, pid: 4242, now: T0 + 2000 }), { fetch: true });
}));

test('an in-progress mark with a dead holder does not block the next claim, which fetches', () => withState(({ repo }) => {
  assert.deepEqual(claimFetch(repo, { runStartedAt: T0, pid: deadPid(), now: T0 }), { fetch: true });
  const next = claimFetch(repo, { runStartedAt: T0, pid: process.pid, now: T0 + 1000 });
  assert.deepEqual(next, { fetch: true });
  assert.equal(readMark(repo).pid, process.pid);
}));

test('an in-progress mark with a live holder before its deadline makes the next claim wait', () => withState(({ repo }) => {
  assert.deepEqual(claimFetch(repo, { runStartedAt: T0, pid: process.pid, now: T0 }), { fetch: true });
  const waiting = claimFetch(repo, { runStartedAt: T0, pid: 4242, now: T0 + 1000 });
  assert.ok(waiting.waitFor, 'expected a waitFor result');
  assert.equal(waiting.waitFor.pid, process.pid);
}));

test('an in-progress mark whose deadline has passed is taken over and fetches, even with a live holder', () => withState(({ repo }) => {
  assert.deepEqual(claimFetch(repo, { runStartedAt: T0, pid: process.pid, now: T0 }), { fetch: true });
  assert.deepEqual(claimFetch(repo, { runStartedAt: T0, pid: 4242, now: T0 + 120001 }), { fetch: true });
}));

test('a waiter whose holder dies fetches itself on re-claim', () => withState(({ stateDir, repo }) => {
  assert.deepEqual(claimFetch(repo, { runStartedAt: T0, pid: process.pid, now: T0 }), { fetch: true });
  const waiting = claimFetch(repo, { runStartedAt: T0, pid: 4242, now: T0 + 1000 });
  assert.ok(waiting.waitFor, 'expected the waiter to wait while the holder lives');
  // The holder dies: its mark is still in progress but its pid no longer exists.
  writeMark(stateDir, repo, { ...readMark(repo), pid: deadPid() });
  assert.deepEqual(claimFetch(repo, { runStartedAt: T0, pid: 4242, now: T0 + 2000 }), { fetch: true });
}));

test('a corrupt mark file is treated as absent: readMark returns null and claimFetch fetches', () => withState(({ stateDir, repo }) => {
  fs.mkdirSync(path.dirname(markFile(stateDir, repo)), { recursive: true });
  fs.writeFileSync(markFile(stateDir, repo), '{not valid json');
  assert.equal(readMark(repo), null);
  assert.deepEqual(claimFetch(repo, { runStartedAt: T0, pid: 4242, now: T0 }), { fetch: true });
}));

test('an unwritable marks directory makes claimFetch throw', () => withState(({ stateDir, repo }) => {
  // A plain file where the marks folder should be: nothing can be written under it.
  fs.writeFileSync(path.join(stateDir, 'fetch-marks'), 'blocker');
  assert.throws(() => claimFetch(repo, { runStartedAt: T0, pid: 4242, now: T0 }));
}));
