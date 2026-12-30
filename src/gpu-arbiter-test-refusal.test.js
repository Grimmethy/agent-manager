'use strict';

const { test, afterEach } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const arbiter = require('./gpu-arbiter.js');
const { postJson } = require('./ollama-http.js');

// Probe folders live outside every temp root (os.tmpdir(), /tmp, /dev/shm) on purpose, so the
// refusal is what is being tested. Not under __dirname: a checkout can itself sit under /tmp.
const NON_TEMP_BASE = '/var/agent-manager-refusal-probe';

const SAVED_CONTEXT = process.env.NODE_TEST_CONTEXT;
const tempFolders = [];

afterEach(() => {
  if (SAVED_CONTEXT === undefined) delete process.env.NODE_TEST_CONTEXT;
  else process.env.NODE_TEST_CONTEXT = SAVED_CONTEXT;
  for (const d of tempFolders.splice(0)) fs.rmSync(d, { recursive: true, force: true });
});

test('acquire refuses a real folder under the test runner and creates no folder', () => {
  process.env.NODE_TEST_CONTEXT = 'child-v8';
  const dir = path.join(NON_TEMP_BASE, `refuse-${process.pid}`);
  assert.throws(() => arbiter.acquire(dir, { model: 'm' }), /refused inside a test run/);
  assert.equal(fs.existsSync(dir), false);
});

test('inTempDir is true for os.tmpdir(), /tmp and /dev/shm', () => {
  assert.equal(arbiter.inTempDir(path.join(os.tmpdir(), 'x')), true);
  assert.equal(arbiter.inTempDir('/tmp/x'), true);
  assert.equal(arbiter.inTempDir('/dev/shm/x'), true);
});

test('inTempDir is false for a non-temp path and for the sibling /tmpfoo', () => {
  assert.equal(arbiter.inTempDir(NON_TEMP_BASE), false);
  assert.equal(arbiter.inTempDir('/var/agent-manager/src'), false);
  assert.equal(arbiter.inTempDir('/tmpfoo/x'), false);
});

test('acquire on a temp folder succeeds when NODE_TEST_CONTEXT is unset', () => {
  delete process.env.NODE_TEST_CONTEXT;
  const dir = path.join(os.tmpdir(), `gpu-arbiter-refusal-ok-${process.pid}`);
  tempFolders.push(dir);
  const handle = arbiter.acquire(dir, { model: 'm' });
  handle.release();
  assert.equal(fs.existsSync(dir), true);
});

test('postJson to the local Ollama port is refused under the test runner before any request is sent', async () => {
  process.env.NODE_TEST_CONTEXT = 'child-v8';
  await assert.rejects(
    postJson('http://127.0.0.1:11434/api/generate', { model: 'm', prompt: 'x' }, 1000),
    /refused inside a test run/,
  );
});
