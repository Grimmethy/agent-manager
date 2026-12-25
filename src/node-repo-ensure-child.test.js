'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { runEnsureRepoChild } = require('./node-repo-ensure-child.js');

const SPEC = { name: 'demo', remoteUrl: 'https://github.com/owner/demo' };

test('an ok child result resolves to the parsed value', async () => {
  const okResult = { ok: true, path: '/repos/demo', head: 'abc123', updated: false, reason: 'already up to date' };
  const execFile = async (file, args) => {
    assert.equal(file, process.execPath);
    assert.deepStrictEqual(JSON.parse(args[1]), { spec: SPEC });
    return { stdout: JSON.stringify(okResult) + '\n', stderr: '' };
  };
  assert.deepStrictEqual(await runEnsureRepoChild(SPEC, { execFile, env: {} }), okResult);
});

test('a child failure line resolves to its { ok: false, reason }', async () => {
  const failure = { ok: false, reason: 'invalid repo name' };
  const execFile = async () => ({ stdout: JSON.stringify(failure) + '\n', stderr: '' });
  assert.deepStrictEqual(await runEnsureRepoChild(SPEC, { execFile, env: {} }), failure);
});

test('a child that exits without JSON resolves to { ok: false, reason }', async () => {
  const execFile = async () => ({ stdout: 'garbage\n', stderr: 'boom' });
  const r = await runEnsureRepoChild(SPEC, { execFile, env: {} });
  assert.equal(r.ok, false);
  assert.equal(typeof r.reason, 'string');
});

test('a non-zero child exit resolves to { ok: false, reason }', async () => {
  const execFile = async () => { throw Object.assign(new Error('Command failed'), { code: 2 }); };
  const r = await runEnsureRepoChild(SPEC, { execFile, env: {} });
  assert.equal(r.ok, false);
  assert.match(r.reason, /2/);
});

test('the parent timer fires while the child is still running', async () => {
  let fired = false;
  const execFile = () => new Promise((resolve) => setTimeout(() => resolve({ stdout: JSON.stringify({ ok: true }) + '\n', stderr: '' }), 1000));
  const timer = setTimeout(() => { fired = true; }, 100);
  const started = Date.now();
  const r = await runEnsureRepoChild(SPEC, { execFile, env: {} });
  clearTimeout(timer);
  assert.equal(fired, true);
  assert.ok(Date.now() - started >= 900);
  assert.deepStrictEqual(r, { ok: true });
});
