'use strict';
require('../src/test-tmp-cleanup');   // removes the temp folders this file makes (src/test-tmp-cleanup.js)
// Unit-file and installer checks for the crash-recovery units. The installer runs only into a temp directory.
// scripts/crash-recover.js is never required or executed here.
const { test } = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawnSync } = require('child_process');

const SYSTEMD = path.join(__dirname, 'systemd');
const INSTALLER = path.join(__dirname, 'install-crash-recovery.sh');
const CRASH = 'agent-manager-crash-recover.service';
const DASH = 'agent-manager-dashboard.service';

function unit(name) {
  return fs.readFileSync(path.join(SYSTEMD, name), 'utf8');
}

function keys(text) {
  return text.split('\n').map((l) => l.trim()).filter((l) => l && !l.startsWith('#') && !l.startsWith('['));
}

function runInstaller(dest) {
  return spawnSync('bash', [INSTALLER, dest], { encoding: 'utf8' });
}

function tempDir() {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'crash-units-'));
}

const REPO = path.join(__dirname, '..');

// Environment for the installer with the grimm/WOK variables cleared and a private HOME.
function installerEnv(extra) {
  const env = { ...process.env, HOME: tempDir() };
  delete env.GRIMM_PUBKEY;
  delete env.GRIMM_PUBKEY_FILE;
  delete env.WOK_LAN_ADDR;
  return Object.assign(env, extra);
}

function runInstallerWith(dest, env) {
  return spawnSync('bash', [INSTALLER, dest], { encoding: 'utf8', env });
}

function trimmedLines(text) {
  return text.split('\n').map((l) => l.trim());
}

test('crash-recover unit is a oneshot ordered after network-online with no Restart=', () => {
  const k = keys(unit(CRASH));
  assert.ok(k.includes('Type=oneshot'));
  assert.ok(k.includes('After=network-online.target'));
  assert.ok(k.includes('Wants=network-online.target'));
  assert.ok(k.includes('ExecStart=/usr/bin/env node scripts/crash-recover.js'));
  assert.ok(!k.some((l) => l.startsWith('Restart=')));
});

test('crash-recover unit stays active after boot and announces a clean shutdown on stop', () => {
  const k = keys(unit(CRASH));
  assert.ok(k.includes('RemainAfterExit=yes'));
  assert.ok(k.some((l) => l.startsWith('ExecStop=') && l.includes('announce-shutdown.js')));
});

test('dashboard user unit restarts always, orders after network-online, no tailscaled dependency', () => {
  const text = unit(DASH);
  const k = keys(text);
  assert.ok(k.includes('Restart=always'));
  assert.ok(k.includes('After=network-online.target'));
  assert.ok(k.includes('Wants=network-online.target'));
  assert.ok(k.some((l) => l.startsWith('ExecStart=') && l.includes('python/dashboard/app.py')));
  assert.ok(!text.includes('tailscaled.service'));
});

test('no am-node-registry drop-in is created (no base unit in repo)', () => {
  assert.ok(!fs.existsSync(path.join(SYSTEMD, 'am-node-registry.service.d')));
});

test('installer copies both units with @REPO@ rendered, prints commands, enables nothing', () => {
  const dest = tempDir();
  const r = runInstaller(dest);
  assert.strictEqual(r.status, 0, r.stderr);
  assert.ok(fs.existsSync(path.join(dest, CRASH)));
  assert.ok(fs.existsSync(path.join(dest, DASH)));
  assert.ok(!fs.readFileSync(path.join(dest, CRASH), 'utf8').includes('@REPO@'));
  assert.doesNotMatch(r.stdout, /am-node-registry/);
  const last = r.stdout.trimEnd().split('\n').pop();
  assert.strictEqual(last, 'Nothing was enabled or started');
});

test('a differing dashboard copy does not stop the crash-recover copy', () => {
  const dest = tempDir();
  fs.writeFileSync(path.join(dest, DASH), 'old owner copy\n');
  const r = runInstaller(dest);
  assert.strictEqual(r.status, 3);
  assert.ok(fs.existsSync(path.join(dest, CRASH)));
  assert.match(r.stdout, /differs \(not overwritten\) .*agent-manager-dashboard/);
  assert.strictEqual(fs.readFileSync(path.join(dest, DASH), 'utf8'), 'old owner copy\n');
});

test('installer prints the forced-command authorized_keys line for the grimm key and writes no ~/.ssh', () => {
  const env = installerEnv({ GRIMM_PUBKEY: 'ssh-ed25519 AAAAC3NzaTEST grimm' });
  const r = runInstallerWith(tempDir(), env);
  assert.strictEqual(r.status, 0, r.stderr);
  const wrapper = path.join(REPO, 'scripts', 'ssh', 'crash-recover-wrapper.sh');
  const expected = `command="${wrapper}",from="192.168.40.0/24",no-pty,no-port-forwarding,no-agent-forwarding,no-X11-forwarding ssh-ed25519 AAAAC3NzaTEST grimm`;
  assert.ok(trimmedLines(r.stdout).includes(expected), r.stdout);
  assert.ok(!fs.existsSync(path.join(env.HOME, '.ssh')));
  assert.strictEqual(r.stdout.trimEnd().split('\n').pop(), 'Nothing was enabled or started');
});

test('a grimm key containing a double quote prints the placeholder, not the key', () => {
  const env = installerEnv({ GRIMM_PUBKEY: 'ssh-ed25519 AAAAC3NzaTEST "bad"' });
  const r = runInstallerWith(tempDir(), env);
  assert.strictEqual(r.status, 0, r.stderr);
  assert.ok(trimmedLines(r.stdout).some((l) => l.startsWith('command=') && l.endsWith(' ssh-ed25519 <grimm-public-key>')), r.stdout);
  assert.ok(!r.stdout.includes('AAAAC3NzaTEST'));
});

test('a missing grimm key prints the placeholder and an ssh-keygen hint', () => {
  const r = runInstallerWith(tempDir(), installerEnv({}));
  assert.strictEqual(r.status, 0, r.stderr);
  assert.ok(r.stdout.includes(' ssh-ed25519 <grimm-public-key>'));
  assert.match(r.stdout, /ssh-keygen -t ed25519/);
});

test('GRIMM_PUBKEY_FILE supplies only the first line of the grimm public key', () => {
  const keyFile = path.join(tempDir(), 'grimm.pub');
  fs.writeFileSync(keyFile, 'ssh-ed25519 AAAAC3NzaTEST grimm\nssh-ed25519 AAAAC3NzaOTHER extra\n');
  const r = runInstallerWith(tempDir(), installerEnv({ GRIMM_PUBKEY_FILE: keyFile }));
  assert.strictEqual(r.status, 0, r.stderr);
  assert.ok(trimmedLines(r.stdout).some((l) => l.endsWith(' ssh-ed25519 AAAAC3NzaTEST grimm')), r.stdout);
  assert.ok(!r.stdout.includes('AAAAC3NzaOTHER'));
});

test('installer prints the node-ensure forced-command line for the wok key on grimm', () => {
  const env = installerEnv({ WOK_PUBKEY: 'ssh-ed25519 AAAAC3NzaWOK wok' });
  const r = runInstallerWith(tempDir(), env);
  assert.strictEqual(r.status, 0, r.stderr);
  const wrapper = path.join(REPO, 'scripts', 'ssh', 'node-ensure-wrapper.sh');
  const expected = `command="${wrapper}",from="192.168.40.0/24",no-pty,no-port-forwarding,no-agent-forwarding,no-X11-forwarding ssh-ed25519 AAAAC3NzaWOK wok`;
  assert.ok(trimmedLines(r.stdout).includes(expected), r.stdout);
  assert.strictEqual(r.stdout.trimEnd().split('\n').pop(), 'Nothing was enabled or started');
});

test('sshd-lan-only drop-in listens on the LAN address only and denies non-LAN logins', () => {
  const text = fs.readFileSync(path.join(SYSTEMD, 'sshd-lan-only.conf'), 'utf8');
  assert.ok(keys(text).some((l) => /^ListenAddress\s+(192\.168\.40\.|@WOK_LAN_ADDR@)/.test(l)));
  assert.ok(text.includes('!192.168.40.0/24'));
  for (const bad of ['0.0.0.0', 'ListenAddress ::', '100.', 'tailscale']) {
    assert.ok(!text.includes(bad), `drop-in must not contain ${bad}`);
  }
});
