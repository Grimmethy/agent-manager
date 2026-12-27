'use strict';

const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { main } = require('./dispatch-enqueue.js');

async function capture(fn) {
  const out = [];
  const err = [];
  const log = console.log;
  const error = console.error;
  console.log = (s) => out.push(String(s));
  console.error = (s) => err.push(String(s));
  try {
    const code = await fn();
    return { code, out, err };
  } finally {
    console.log = log;
    console.error = error;
  }
}

const RESULTS = [{ taskId: 'HUB-DEP', added: true, reason: null }];

test('a thrown sync is logged, prints the reason, exits 0, and dependents are queued before the sync', async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'dispatch-enqueue-test-'));
  try {
    const logFile = path.join(tmp, 'on-merge.log');
    const calls = [];
    const deps = {
      enqueueReleasedDependents: () => { calls.push('enqueue'); return RESULTS; },
      syncMergedStep: async () => { calls.push('sync'); throw new Error('boom'); },
      logFile,
    };
    const r = await capture(() => main(['--dependents-of', 'HUB-MERGED', 'proj'], deps));
    assert.strictEqual(r.code, 0);
    assert.deepStrictEqual(calls, ['enqueue', 'sync']);
    assert.deepStrictEqual(JSON.parse(r.out[0]), { dependentsOf: 'HUB-MERGED', results: RESULTS });
    const second = JSON.parse(r.out[1]);
    assert.strictEqual(second.syncMergedStep, 'HUB-MERGED');
    assert.strictEqual(second.synced, false);
    assert.strictEqual(second.reason, 'sync threw: boom');
    const logged = JSON.parse(fs.readFileSync(logFile, 'utf8').trim().split('\n').pop());
    assert.strictEqual(logged.syncMergedStep.taskId, 'HUB-MERGED');
    assert.strictEqual(logged.syncMergedStep.reason, 'sync threw: boom');
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('a sync that reports synced:false keeps exit 0 and prints the result', async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'dispatch-enqueue-test-'));
  try {
    const deps = {
      enqueueReleasedDependents: () => RESULTS,
      syncMergedStep: async () => ({ synced: false, reason: 'no open step names this task' }),
      logFile: path.join(tmp, 'on-merge.log'),
    };
    const r = await capture(() => main(['--dependents-of', 'HUB-MERGED', 'proj'], deps));
    assert.strictEqual(r.code, 0);
    assert.deepStrictEqual(JSON.parse(r.out[1]), {
      syncMergedStep: 'HUB-MERGED',
      synced: false,
      reason: 'no open step names this task',
    });
    assert.strictEqual(fs.existsSync(path.join(tmp, 'on-merge.log')), false);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('an unwritable on-merge log goes to stderr and still exits 0', async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'dispatch-enqueue-test-'));
  try {
    const blocker = path.join(tmp, 'blocker');
    fs.writeFileSync(blocker, 'x');
    const deps = {
      enqueueReleasedDependents: () => RESULTS,
      syncMergedStep: async () => { throw new Error('boom'); },
      logFile: path.join(blocker, 'on-merge.log'),
    };
    const r = await capture(() => main(['--dependents-of', 'HUB-MERGED', 'proj'], deps));
    assert.strictEqual(r.code, 0);
    assert.strictEqual(JSON.parse(r.out[1]).reason, 'sync threw: boom');
    assert.ok(r.err.some((line) => line.includes('the on-merge log was not written')));
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});
