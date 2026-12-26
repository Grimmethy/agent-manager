'use strict';

const { test } = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { setDisabled } = require('./worker-switch.js');

function withTempDir(fn) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'worker-switch-reason-'));
  try {
    return fn(dir, { ...process.env, AGENT_MANAGER_DISABLED_WORKERS_DIR: dir });
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

test('setDisabled with a reason writes a marker of exactly {disabledAt, reason}', () => {
  withTempDir((dir, env) => {
    assert.strictEqual(setDisabled('worker-a1', true, env, 'gpu-failed'), true);
    const marker = JSON.parse(fs.readFileSync(path.join(dir, 'worker-a1'), 'utf8'));
    assert.deepStrictEqual(Object.keys(marker).sort(), ['disabledAt', 'reason']);
    assert.strictEqual(marker.reason, 'gpu-failed');
    assert.ok(!Number.isNaN(Date.parse(marker.disabledAt)));
  });
});

test('setDisabled without a reason writes a marker of exactly {disabledAt}', () => {
  withTempDir((dir, env) => {
    assert.strictEqual(setDisabled('worker-a1', true, env), true);
    const marker = JSON.parse(fs.readFileSync(path.join(dir, 'worker-a1'), 'utf8'));
    assert.deepStrictEqual(Object.keys(marker), ['disabledAt']);
    assert.ok(!Number.isNaN(Date.parse(marker.disabledAt)));
  });
});
