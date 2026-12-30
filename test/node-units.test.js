'use strict';

// Renderer and differ tests. Every fixture lives in a fresh fs.mkdtemp directory; nothing touches HOME, ssh or systemctl.

const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { renderUnits, diffUnits } = require('../src/node-units.js');

function withTmp(fn) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'node-units-'));
  try {
    return fn(dir);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

const TEMPLATE = [
  '[Service]',
  'Environment=NODE_NAME={{NODE_NAME}}',
  'Environment=AGENT_MANAGER_CODE_URL={{CODE_URL}}',
  'WorkingDirectory={{REPO_DIR}}',
  'EnvironmentFile={{ENV_FILE}}',
  'Environment=AGENT_MANAGER_CODE_PULL=on',
  '',
].join('\n');

const VALUES = {
  NODE_NAME: 'grimm',
  CODE_URL: 'https://code.example',
  REPO_DIR: '/srv/agent-manager',
  ENV_FILE: '/home/op/.config/am/node.env',
};

// Writes one template under <dir>/systemd/user and a manifest line mapping it to its destination name.
function setup(dir) {
  const templateDir = path.join(dir, 'systemd', 'user');
  fs.mkdirSync(templateDir, { recursive: true });
  fs.writeFileSync(path.join(templateDir, 'am-node-heartbeat.service'), TEMPLATE);
  const manifestPath = path.join(dir, 'manifest.txt');
  fs.writeFileSync(manifestPath, 'systemd/user/am-node-heartbeat.service am-node-heartbeat.service\n');
  return { templateDir: dir, manifestPath };
}

test('renderUnits fills every placeholder of a sample node', () => withTmp((dir) => {
  const { templateDir, manifestPath } = setup(dir);
  const rendered = renderUnits(templateDir, manifestPath, VALUES);
  assert.ok(rendered instanceof Map);
  assert.deepEqual([...rendered.keys()], ['am-node-heartbeat.service']);
  assert.equal(
    rendered.get('am-node-heartbeat.service'),
    [
      '[Service]',
      'Environment=NODE_NAME=grimm',
      'Environment=AGENT_MANAGER_CODE_URL=https://code.example',
      'WorkingDirectory=/srv/agent-manager',
      'EnvironmentFile=/home/op/.config/am/node.env',
      'Environment=AGENT_MANAGER_CODE_PULL=on',
      '',
    ].join('\n'),
  );
}));

test('renderUnits throws naming the placeholder that has no value', () => withTmp((dir) => {
  const { templateDir, manifestPath } = setup(dir);
  const values = { ...VALUES };
  delete values.CODE_URL;
  assert.throws(() => renderUnits(templateDir, manifestPath, values), /CODE_URL/);
}));

test('diffUnits reports a changed AGENT_MANAGER_CODE_PULL with key, installed and rendered values', () => withTmp((dir) => {
  const { templateDir, manifestPath } = setup(dir);
  const rendered = renderUnits(templateDir, manifestPath, VALUES);
  const installedDir = path.join(dir, 'installed');
  fs.mkdirSync(installedDir);
  fs.writeFileSync(
    path.join(installedDir, 'am-node-heartbeat.service'),
    rendered.get('am-node-heartbeat.service').replace('AGENT_MANAGER_CODE_PULL=on', 'AGENT_MANAGER_CODE_PULL=off'),
  );
  const report = diffUnits(installedDir, rendered);
  assert.deepEqual(report.missing, []);
  assert.deepEqual(report.extra, []);
  const entry = report.entries.find((e) => e.key === 'AGENT_MANAGER_CODE_PULL');
  assert.ok(entry, 'report has an entry for AGENT_MANAGER_CODE_PULL');
  assert.equal(entry.file, 'am-node-heartbeat.service');
  assert.equal(entry.installed, 'off');
  assert.equal(entry.rendered, 'on');
  assert.equal(report.entries.length, 1);
}));

test('diffUnits reports no entries for an identical copy', () => withTmp((dir) => {
  const { templateDir, manifestPath } = setup(dir);
  const rendered = renderUnits(templateDir, manifestPath, VALUES);
  const installedDir = path.join(dir, 'installed');
  fs.mkdirSync(installedDir);
  fs.writeFileSync(path.join(installedDir, 'am-node-heartbeat.service'), rendered.get('am-node-heartbeat.service'));
  assert.deepEqual(diffUnits(installedDir, rendered), { entries: [], missing: [], extra: [] });
}));

test('diffUnits lists a rendered file that is not installed as missing', () => withTmp((dir) => {
  const { templateDir, manifestPath } = setup(dir);
  const rendered = renderUnits(templateDir, manifestPath, VALUES);
  const installedDir = path.join(dir, 'installed');
  fs.mkdirSync(installedDir);
  const report = diffUnits(installedDir, rendered);
  assert.deepEqual(report.missing, ['am-node-heartbeat.service']);
  assert.deepEqual(report.entries, []);
}));

test('diffUnits lists an installed file that is not rendered as extra', () => withTmp((dir) => {
  const { templateDir, manifestPath } = setup(dir);
  const rendered = renderUnits(templateDir, manifestPath, VALUES);
  const installedDir = path.join(dir, 'installed');
  fs.mkdirSync(installedDir);
  fs.writeFileSync(path.join(installedDir, 'am-node-heartbeat.service'), rendered.get('am-node-heartbeat.service'));
  fs.writeFileSync(path.join(installedDir, 'old-worker.service'), '[Service]\n');
  const report = diffUnits(installedDir, rendered);
  assert.deepEqual(report.extra, ['old-worker.service']);
  assert.deepEqual(report.missing, []);
}));
