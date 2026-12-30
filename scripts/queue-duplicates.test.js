'use strict';
// Tests for src/queue-reconcile.js. Temp dirs only; never touches the real queue.
const { test } = require('node:test');
const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { reconcileDuplicates } = require('../src/queue-reconcile');

function mkPipeline() {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'queue-dup-'));
}

function put(dir, state, id, body, mtimeSec) {
  const d = path.join(dir, 'queue', state);
  fs.mkdirSync(d, { recursive: true });
  const p = path.join(d, `${id}.json`);
  fs.writeFileSync(p, JSON.stringify(body));
  if (mtimeSec !== undefined) fs.utimesSync(p, mtimeSec, mtimeSec);
  return p;
}

function snapshot(dir) {
  const out = {};
  const walk = (d) => {
    for (const e of fs.readdirSync(d, { withFileTypes: true })) {
      const p = path.join(d, e.name);
      if (e.isDirectory()) walk(p);
      else out[path.relative(dir, p)] = { bytes: fs.readFileSync(p, 'utf8'), mtimeMs: fs.statSync(p).mtimeMs };
    }
  };
  walk(dir);
  return out;
}

function recorder() {
  const calls = [];
  const fn = (task, stage, detail) => {
    calls.push({ task, stage, detail });
    return { stage };
  };
  return { calls, fn };
}

test('keeps newer copy, marks older stale, leaves both records in place', () => {
  const dir = mkPipeline();
  try {
    const id = 'task-abc';
    const oldP = put(dir, 'done', id, { id, status: 'done' }, 1000);
    const newP = put(dir, 'blocked', id, { id, status: 'blocked' }, 2000);
    const before = snapshot(dir);
    const rec = recorder();
    const r = reconcileDuplicates(id, { pipelineDir: dir, appendHistoryEvent: rec.fn });
    assert.strictEqual(r.action, 'marked');

    const reason = JSON.parse(fs.readFileSync(path.join(dir, 'queue', 'stale', `${id}.reason.json`), 'utf8'));
    assert.deepStrictEqual(reason.folders.slice().sort(), ['blocked', 'done']);
    assert.strictEqual(reason.kept.state, 'blocked');
    assert.deepStrictEqual(reason.stale.map((s) => s.state), ['done']);
    assert.ok(!Number.isNaN(Date.parse(reason.at)), 'reason.at must be an ISO time');

    const after = snapshot(dir);
    for (const p of [oldP, newP]) {
      const rel = path.relative(dir, p);
      assert.deepStrictEqual(after[rel], before[rel], `${rel} must be unchanged`);
    }
    assert.deepStrictEqual(fs.readdirSync(path.join(dir, 'queue', 'stale')), [`${id}.reason.json`]);
    assert.strictEqual(rec.calls.length, 1);
    assert.strictEqual(rec.calls[0].stage, 'stale-marked');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('second run is already-marked, changes nothing, records no new history', () => {
  const dir = mkPipeline();
  try {
    const id = 'task-abc';
    put(dir, 'done', id, { id }, 1000);
    put(dir, 'blocked', id, { id }, 2000);
    const rec = recorder();
    const opts = { pipelineDir: dir, appendHistoryEvent: rec.fn };
    assert.strictEqual(reconcileDuplicates(id, opts).action, 'marked');
    const snap1 = snapshot(dir);
    const r2 = reconcileDuplicates(id, opts);
    assert.strictEqual(r2.action, 'already-marked');
    assert.deepStrictEqual(snapshot(dir), snap1);
    assert.strictEqual(rec.calls.length, 1);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('pre-existing reason file is never overwritten', () => {
  const dir = mkPipeline();
  try {
    const id = 'task-abc';
    put(dir, 'done', id, { id }, 1000);
    put(dir, 'blocked', id, { id }, 2000);
    const staleDir = path.join(dir, 'queue', 'stale');
    fs.mkdirSync(staleDir, { recursive: true });
    const reasonPath = path.join(staleDir, `${id}.reason.json`);
    const sentinel = 'SENTINEL-DO-NOT-OVERWRITE';
    fs.writeFileSync(reasonPath, sentinel);
    const r = reconcileDuplicates(id, { pipelineDir: dir, appendHistoryEvent: recorder().fn });
    assert.strictEqual(r.action, 'already-marked');
    assert.strictEqual(fs.readFileSync(reasonPath, 'utf8'), sentinel);
    assert.deepStrictEqual(fs.readdirSync(staleDir), [`${id}.reason.json`]);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('a single copy is a no-op', () => {
  const dir = mkPipeline();
  try {
    put(dir, 'done', 'task-solo', { id: 'task-solo' }, 1000);
    const before = snapshot(dir);
    assert.strictEqual(reconcileDuplicates('task-solo', { pipelineDir: dir, appendHistoryEvent: recorder().fn }).action, 'none');
    assert.deepStrictEqual(snapshot(dir), before);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('an id containing a path separator throws', () => {
  const dir = mkPipeline();
  try {
    assert.throws(() => reconcileDuplicates('a/b', { pipelineDir: dir }), /invalid id/);
    assert.throws(() => reconcileDuplicates('..', { pipelineDir: dir }), /invalid id/);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('newer copy is kept even when it sits in a later QUEUE_STATES folder', () => {
  const dir = mkPipeline();
  try {
    const id = 'task-order';
    put(dir, 'pending', id, { id }, 1000);
    put(dir, 'done', id, { id }, 2000);
    const r = reconcileDuplicates(id, { pipelineDir: dir, appendHistoryEvent: recorder().fn });
    assert.strictEqual(r.action, 'marked');
    assert.strictEqual(r.kept.state, 'done');
    assert.deepStrictEqual(r.stale.map((s) => s.state), ['pending']);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('equal mtimes keep the copy from the earlier QUEUE_STATES folder', () => {
  const dir = mkPipeline();
  try {
    const id = 'task-tie';
    put(dir, 'done', id, { id }, 5000);
    put(dir, 'pending', id, { id }, 5000);
    const r = reconcileDuplicates(id, { pipelineDir: dir, appendHistoryEvent: recorder().fn });
    assert.strictEqual(r.action, 'marked');
    assert.strictEqual(r.kept.state, 'pending');
    assert.deepStrictEqual(r.stale.map((s) => s.state), ['done']);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('missing pipelineDir throws', () => {
  assert.throws(() => reconcileDuplicates('task-abc', {}), /pipelineDir is required/);
  assert.throws(() => reconcileDuplicates('task-abc'), /pipelineDir is required/);
});
