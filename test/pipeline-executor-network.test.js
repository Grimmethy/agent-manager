'use strict';
require('../src/test-tmp-cleanup');   // removes the temp folders this file makes (src/test-tmp-cleanup.js)

const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');

// Isolate all state: HOME and the pipeline state dir point at a fresh temp dir.
const tmpHome = fs.mkdtempSync(path.join(os.tmpdir(), 'exec-net-'));
process.env.HOME = tmpHome;
process.env.AGENT_MANAGER_PIPELINE_DIR = path.join(tmpHome, 'pipeline');

const { runGitStep, reevaluateNetworkFailed, backoffDelayMs, MAX_RETRIES } = require('../src/pipeline-executor');

function scripted(results) {
  let i = 0;
  const gitRun = async () => {
    const r = results[Math.min(i, results.length - 1)];
    i += 1;
    gitRun.calls += 1;
    return r;
  };
  gitRun.calls = 0;
  return gitRun;
}

function recordingDelay() {
  const waits = [];
  const delay = async (ms) => { waits.push(ms); };
  delay.waits = waits;
  return delay;
}

const NET = { exitCode: 128, stderr: 'fatal: unable to access: Could not resolve host: github.com' };
const OK = { exitCode: 0, stderr: '' };

test('network failure retries with bounded backoff then ends network-failed, not blocked', async () => {
  const task = { id: 't1', state: 'pending' };
  const gitRun = scripted([NET]);
  const delay = recordingDelay();
  const out = await runGitStep({ task, args: ['clone', 'x'], gitRun, delay });
  assert.equal(out.attempts, 4);
  assert.equal(gitRun.calls, 4);
  assert.equal(out.state, 'network-failed');
  assert.equal(task.state, 'network-failed');
  assert.notEqual(task.state, 'blocked');
  assert.equal(task.networkReason.kind, 'network-dns');
  assert.match(task.networkReason.message, /could not resolve host/);
  assert.deepEqual(delay.waits, [5000, 10000, 20000]);
  assert.equal(MAX_RETRIES, 3);
  assert.equal(backoffDelayMs(0), 5000);
});

test('auth failure fails immediately with one attempt and no network-failed state', async () => {
  const task = { id: 't2', state: 'pending' };
  const gitRun = scripted([{ exitCode: 128, stderr: 'Authentication failed for repo' }]);
  const delay = recordingDelay();
  const out = await runGitStep({ task, args: ['fetch'], gitRun, delay });
  assert.equal(out.attempts, 1);
  assert.equal(gitRun.calls, 1);
  assert.equal(task.state, 'blocked');
  assert.equal(out.kind, 'auth');
  assert.deepEqual(delay.waits, []);
});

test('not-found failure fails immediately with one attempt', async () => {
  const task = { id: 't3', state: 'pending' };
  const gitRun = scripted([{ exitCode: 128, stderr: 'ERROR: Repository not found.' }]);
  const delay = recordingDelay();
  const out = await runGitStep({ task, args: ['clone'], gitRun, delay });
  assert.equal(out.attempts, 1);
  assert.equal(gitRun.calls, 1);
  assert.equal(task.state, 'blocked');
  assert.equal(out.kind, 'not-found');
  assert.deepEqual(delay.waits, []);
});

test('transient network failure that clears succeeds on a retry', async () => {
  const task = { id: 't4', state: 'pending' };
  const gitRun = scripted([NET, NET, OK]);
  const delay = recordingDelay();
  const out = await runGitStep({ task, args: ['fetch'], gitRun, delay });
  assert.equal(out.ok, true);
  assert.equal(out.attempts, 3);
  assert.notEqual(task.state, 'network-failed');
});

test('stalled-task worker resumes network-failed task once host resolves', async () => {
  const task = { id: 't5', state: 'pending' };
  await runGitStep({ task, args: ['clone'], gitRun: scripted([NET]), delay: recordingDelay() });
  assert.equal(task.state, 'network-failed');

  const tasks = [task, { id: 'other', state: 'pending' }];
  assert.equal(reevaluateNetworkFailed(tasks, false), 0);
  assert.equal(task.state, 'network-failed');
  assert.equal(reevaluateNetworkFailed(tasks, true), 1);
  assert.equal(task.state, 'pending');
  assert.equal(task.networkReason, null);

  const out = await runGitStep({ task, args: ['clone'], gitRun: scripted([OK]), delay: recordingDelay() });
  assert.equal(out.ok, true);
});
