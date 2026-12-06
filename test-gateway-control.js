'use strict';

// Run from the repo root: node test-gateway-control.js
// Unit tests for src/gateway-control.js: gatewayUnitFor (by port), isGatewayActive, startGateway, stopGateway.
// The systemctl call is injected (run), so no real unit is started.

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const gw = require('./src/gateway-control.js');

function unitDirWith(files) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'gw-unit-'));
  for (const [name, text] of Object.entries(files)) fs.writeFileSync(path.join(dir, name), text);
  return dir;
}
const envFor = (dir) => ({ ...process.env, AGENT_MANAGER_SYSTEMD_USER_DIR: dir });

test('gatewayUnitFor finds the unit whose CLOUD_PROVIDERS_PORT equals the lane port', () => {
  const dir = unitDirWith({
    'cloud-providers-gw1.service': '[Service]\nEnvironment=CLOUD_PROVIDERS_PORT=7001\n',
    'cloud-providers-gw2.service': '[Service]\nEnvironment=CLOUD_PROVIDERS_PORT=7002\n',
  });
  try {
    assert.equal(gw.gatewayUnitFor({ ollamaUrl: 'http://127.0.0.1:7002' }, envFor(dir)), 'cloud-providers-gw2.service');
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

test('gatewayUnitFor returns null when no gateway unit has the lane port', () => {
  const dir = unitDirWith({ 'cloud-providers-gw1.service': '[Service]\nEnvironment=CLOUD_PROVIDERS_PORT=7001\n' });
  try {
    assert.equal(gw.gatewayUnitFor({ ollamaUrl: 'http://127.0.0.1:7999' }, envFor(dir)), null);
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

test('gatewayUnitFor ignores files that are not gateway unit names', () => {
  const dir = unitDirWith({ 'other.service': '[Service]\nEnvironment=CLOUD_PROVIDERS_PORT=7003\n' });
  try {
    assert.equal(gw.gatewayUnitFor({ ollamaUrl: 'http://127.0.0.1:7003' }, envFor(dir)), null);
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

test('gatewayUnitFor returns null for a lane with no URL, or a missing unit dir', () => {
  const dir = unitDirWith({});
  try {
    assert.equal(gw.gatewayUnitFor({}, envFor(dir)), null);
    assert.equal(gw.gatewayUnitFor(null, envFor(dir)), null);
    assert.equal(gw.gatewayUnitFor({ ollamaUrl: 'http://127.0.0.1:7001' }, envFor('/nonexistent-gw-dir')), null);
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

test('isGatewayActive is true only when systemctl says active', () => {
  assert.equal(gw.isGatewayActive('u.service', { run: () => 'active\n' }), true);
  assert.equal(gw.isGatewayActive('u.service', { run: () => 'inactive\n' }), false);
  assert.equal(gw.isGatewayActive('u.service', { run: () => { throw new Error('exit 3'); } }), false);
});

test('startGateway runs systemctl start and is ok when the unit is active afterwards', () => {
  const calls = [];
  const run = (args) => { calls.push(args); return args[0] === 'is-active' ? 'active\n' : ''; };
  const r = gw.startGateway('u.service', { run });
  assert.deepEqual(calls[0], ['start', 'u.service']);
  assert.equal(r.ok, true);
});

test('startGateway reports the stderr when start fails', () => {
  const run = (args) => {
    if (args[0] === 'start') { const e = new Error('failed'); e.stderr = 'unit broken\n'; throw e; }
    return 'inactive\n';
  };
  const r = gw.startGateway('u.service', { run });
  assert.equal(r.ok, false);
  assert.equal(r.error, 'unit broken');
});

test('startGateway is not ok when the unit is not active after start', () => {
  const run = (args) => (args[0] === 'is-active' ? 'inactive\n' : '');
  const r = gw.startGateway('u.service', { run });
  assert.equal(r.ok, false);
  assert.equal(r.error, 'u.service did not become active');
});

test('stopGateway is ok when the unit is no longer active', () => {
  const calls = [];
  const run = (args) => { calls.push(args); return args[0] === 'is-active' ? 'inactive\n' : ''; };
  const r = gw.stopGateway('u.service', { run });
  assert.deepEqual(calls[0], ['stop', 'u.service']);
  assert.equal(r.ok, true);
});

test('stopGateway is not ok while the unit is still active', () => {
  const run = (args) => (args[0] === 'is-active' ? 'active\n' : '');
  const r = gw.stopGateway('u.service', { run });
  assert.equal(r.ok, false);
  assert.match(r.error, /still active/);
});
