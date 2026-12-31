'use strict';

const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { isRentedModel } = require('./rented-model-name.js');

function tmpDir() {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'rented-model-name-'));
}

function writeTier(dir, obj) {
  const file = path.join(dir, 'rented-tier.json');
  fs.writeFileSync(file, typeof obj === 'string' ? obj : JSON.stringify(obj));
  return file;
}

test('matching name with enabled true gives true', () => {
  const file = writeTier(tmpDir(), { enabled: true, model: 'big-model', url: 'http://x', until: '2030-01-01' });
  assert.strictEqual(isRentedModel('big-model', { file }), true);
});

test('enabled false gives false', () => {
  const file = writeTier(tmpDir(), { enabled: false, model: 'big-model' });
  assert.strictEqual(isRentedModel('big-model', { file }), false);
});

test('another name gives false', () => {
  const file = writeTier(tmpDir(), { enabled: true, model: 'big-model' });
  assert.strictEqual(isRentedModel('small-model', { file }), false);
});

test('missing file gives false', () => {
  const file = path.join(tmpDir(), 'nope.json');
  assert.strictEqual(isRentedModel('big-model', { file }), false);
});

test('broken JSON gives false without throwing', () => {
  const file = writeTier(tmpDir(), '{not json');
  assert.doesNotThrow(() => isRentedModel('big-model', { file }));
  assert.strictEqual(isRentedModel('big-model', { file }), false);
});

test('JSON null gives false without throwing', () => {
  const file = writeTier(tmpDir(), 'null');
  assert.doesNotThrow(() => isRentedModel('big-model', { file }));
  assert.strictEqual(isRentedModel('big-model', { file }), false);
});

test('with no file option, reads <env.HOME>/.config/agent-manager/rented-tier.json', () => {
  const home = tmpDir();
  const dir = path.join(home, '.config', 'agent-manager');
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, 'rented-tier.json'), JSON.stringify({ enabled: true, model: 'big-model' }));
  assert.strictEqual(isRentedModel('big-model', { env: { HOME: home } }), true);
  assert.strictEqual(isRentedModel('other', { env: { HOME: home } }), false);
});
