'use strict';
require('../src/test-tmp-cleanup');   // removes the temp folders this file makes (src/test-tmp-cleanup.js)

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');

const { run } = require('../src/queue-owner-cli.js');
const { QUEUE_STATES } = require('../src/task-anywhere.js');

function makePipeline() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'qo-cli-'));
  const pipeline = path.join(dir, 'pipeline');
  fs.mkdirSync(path.join(pipeline, 'queue', 'drafting', 'default'), { recursive: true });
  fs.mkdirSync(path.join(pipeline, 'queue', 'review'), { recursive: true });
  return { dir, pipeline };
}

function makeRecord(pipeline, taskId, state, extra = {}) {
  const dir = path.join(pipeline, 'queue', state);
  fs.mkdirSync(dir, { recursive: true });
  const rec = { taskId, title: 'x', history: [], ...extra };
  fs.writeFileSync(path.join(dir, `${taskId}.json`), JSON.stringify(rec));
  return rec;
}

function harness() {
  const t = { out: [] };
  t.deps = { out: (s) => t.out.push(JSON.parse(s)) };
  return t;
}

test('normal move: prints {moved:true, reason} and exits 0', () => {
  const { pipeline } = makePipeline();
  makeRecord(pipeline, 't1', 'drafting/default');
  const t = harness();
  const status = run(['move', 't1', 'review'], { AGENT_MANAGER_PIPELINE_DIR: pipeline }, t.deps);
  assert.equal(status, 0);
  assert.equal(t.out.length, 1);
  assert.equal(t.out[0].moved, true);
  assert.equal(typeof t.out[0].reason, 'string');
});

test('a gone task prints {moved:false, reason:"gone"} and exits 0', () => {
  const { pipeline } = makePipeline();
  const t = harness();
  const status = run(['move', 'nope', 'review'], { AGENT_MANAGER_PIPELINE_DIR: pipeline }, t.deps);
  assert.equal(status, 0);
  assert.deepEqual(t.out, [{ moved: false, reason: 'gone' }]);
});

test('a clash is quarantined: move returns {moved:false, reason:"clash"} and exits 0', () => {
  const { pipeline } = makePipeline();
  // Place a record at the destination filename but with a DIFFERENT taskId field.
  // move() will find 't1' in drafting/default, try to place it at queue/review/t1.json,
  // see the existing record has taskId 't2' (not 't1'), and return 'clash'.
  fs.mkdirSync(path.join(pipeline, 'queue', 'review'), { recursive: true });
  fs.writeFileSync(path.join(pipeline, 'queue', 'review', 't1.json'), JSON.stringify({ taskId: 't2', title: 'other' }));
  makeRecord(pipeline, 't1', 'drafting/default');
  const t = harness();
  const status = run(['move', 't1', 'review'], { AGENT_MANAGER_PIPELINE_DIR: pipeline }, t.deps);
  assert.equal(status, 0);
  assert.equal(t.out.length, 1);
  assert.equal(t.out[0].moved, false);
  assert.equal(t.out[0].reason, 'clash');
  // Quarantine file should exist.
  assert.ok(fs.existsSync(path.join(pipeline, 'queue', 'clash', 't1.clash')));
});

test('missing argument exits 2 with no stdout output', () => {
  const { pipeline } = makePipeline();
  const t = harness();
  const status = run([], { AGENT_MANAGER_PIPELINE_DIR: pipeline }, t.deps);
  assert.equal(status, 2);
  assert.deepEqual(t.out, []);
});

test('missing pipeline dir exits 2', () => {
  const t = harness();
  const status = run(['move', 't1', 'review'], {}, t.deps);
  assert.equal(status, 2);
  assert.deepEqual(t.out, []);
});

test('JSON output shape is always {moved: boolean, reason: string}', () => {
  const { pipeline } = makePipeline();
  // Test every state as destination to cover already-there and moved-elsewhere paths too.
  for (const state of QUEUE_STATES) {
    const t = harness();
    const sub = fs.mkdtempSync(path.join(os.tmpdir(), 'qo-shape-'));
    const p = path.join(sub, 'pipeline');
    fs.mkdirSync(path.join(p, 'queue', 'drafting', 'default'), { recursive: true });
    fs.mkdirSync(path.join(p, 'queue', state), { recursive: true });
    fs.writeFileSync(path.join(p, 'queue', 'drafting', 'default', 'shape-t.json'), JSON.stringify({ taskId: 'shape-t', title: 'x' }));
    const status = run(['move', 'shape-t', state], { AGENT_MANAGER_PIPELINE_DIR: p }, t.deps);
    assert.equal(status, 0, `state=${state}`);
    assert.equal(t.out.length, 1, `state=${state}`);
    assert.equal(typeof t.out[0].moved, 'boolean', `state=${state}`);
    assert.equal(typeof t.out[0].reason, 'string', `state=${state}`);
    fs.rmSync(sub, { recursive: true, force: true });
  }
});

test('the real CLI as a child process: normal move, missing arg, and thrown exception', () => {
  const { pipeline } = makePipeline();
  makeRecord(pipeline, 't1', 'drafting/default');

  const ok = spawnSync(process.execPath, ['src/queue-owner-cli.js', 'move', 't1', 'review'], {
    env: { ...process.env, AGENT_MANAGER_PIPELINE_DIR: pipeline },
    encoding: 'utf8',
  });
  assert.equal(ok.status, 0, ok.stderr);
  const parsed = JSON.parse(ok.stdout.trim());
  assert.equal(parsed.moved, true);
  assert.equal(typeof parsed.reason, 'string');

  const missing = spawnSync(process.execPath, ['src/queue-owner-cli.js'], {
    env: { ...process.env, AGENT_MANAGER_PIPELINE_DIR: pipeline },
    encoding: 'utf8',
  });
  assert.equal(missing.status, 2);

  const bad = spawnSync(process.execPath, ['src/queue-owner-cli.js', 'move', 't1', 'review'], {
    env: { ...process.env, AGENT_MANAGER_PIPELINE_DIR: pipeline, AGENT_MANAGER_PIPELINE_DIR: '' },
    encoding: 'utf8',
  });
  assert.equal(bad.status, 2);
});
