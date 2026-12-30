'use strict';

const { test } = require('node:test');
const assert = require('node:assert');
const { execFileSync } = require('node:child_process');
const { runCmd } = require('../src/run-cmd.js');

test('echo hi resolves exitCode 0 with output containing hi', async () => {
  const r = await runCmd('echo hi');
  assert.strictEqual(r.exitCode, 0);
  assert.ok(r.output.includes('hi'), `output was: ${JSON.stringify(r.output)}`);
});

test('stderr is merged into output and exit code is propagated', async () => {
  const r = await runCmd('sh -c "echo err 1>&2; exit 3"');
  assert.strictEqual(r.exitCode, 3);
  assert.ok(r.output.includes('err'), `output was: ${JSON.stringify(r.output)}`);
});

test('exit 3 resolves (does not reject) with exitCode 3', async () => {
  const r = await runCmd('exit 3');
  assert.strictEqual(r.exitCode, 3);
});

test('nonexistent cwd resolves exitCode 1 with a non-empty output and does not throw', async () => {
  const r = await runCmd('echo x', { cwd: '/nonexistent-dir-for-run-cmd-test' });
  assert.strictEqual(r.exitCode, 1);
  assert.ok(r.output.length > 0);
});

test('timeout resolves quickly with exitCode 124 and kills the sleep', async () => {
  const started = Date.now();
  const r = await runCmd('sleep 37.5', { timeoutMs: 200 });
  const elapsed = Date.now() - started;
  assert.strictEqual(r.exitCode, 124);
  assert.ok(elapsed < 2000, `took ${elapsed}ms`);
  assert.ok(r.output.includes('timed out'));
  let leftover = '';
  try {
    leftover = execFileSync('pgrep', ['-f', 'sleep 37.5'], { encoding: 'utf8' }).trim();
  } catch (_) {
    leftover = '';
  }
  assert.strictEqual(leftover, '', `leftover sleep pids: ${leftover}`);
});
