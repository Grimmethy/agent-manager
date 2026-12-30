'use strict';
require('./test-tmp-cleanup');

// wok-recover (FF-2/2f): packet bytes, the 5-packet stop, the single notify, restart on the same state file, SSH still tried after the stop, and reset.
// Every network effect is injected: no ssh, no sockets, no notify.

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { makeWokRecover, buildMagicPacket, readState, MAX_PACKETS, NOTIFY_TITLE } = require('./wok-recover.js');
const { afterEach } = require('node:test');

// Documentation address, never a real machine. The wake setting is restored after each test.
const TEST_MAC = '00:11:22:33:44:55';
const savedWakeMac = process.env.AGENT_MANAGER_WAKE_MAC;
afterEach(() => {
  if (savedWakeMac === undefined) delete process.env.AGENT_MANAGER_WAKE_MAC;
  else process.env.AGENT_MANAGER_WAKE_MAC = savedWakeMac;
});

function harness({ sshOk = false, portOpen = false, wakeFails = false, mac = TEST_MAC } = {}) {
  if (mac === null) delete process.env.AGENT_MANAGER_WAKE_MAC;
  else process.env.AGENT_MANAGER_WAKE_MAC = mac;
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'wok-recover-'));
  const stateFile = path.join(dir, 'wok-wake.json');
  const calls = { ssh: 0, probe: 0, packets: [], notify: [] };
  const deps = {
    stateFile,
    log: () => {},
    ssh: async () => { calls.ssh += 1; return sshOk; },
    probe: async () => { calls.probe += 1; return portOpen; },
    wake: async (packet) => {
      if (wakeFails) throw new Error('no route');
      calls.packets.push(packet);
    },
    notify: async (message) => { calls.notify.push(message); return { sent: true, reason: 'sent' }; },
  };
  return { calls, deps, stateFile };
}

test('buildMagicPacket is 102 bytes: six 0xFF, then the MAC 16 times', () => {
  const p = buildMagicPacket(TEST_MAC);
  assert.equal(p.length, 102);
  assert.deepEqual([...p.subarray(0, 6)], [255, 255, 255, 255, 255, 255]);
  const mac = Buffer.from('001122334455', 'hex');
  for (let i = 0; i < 16; i += 1) {
    assert.deepEqual(p.subarray(6 + i * 6, 12 + i * 6), mac);
  }
});

test('nine unreachable steps send 5 packets and exactly one notify', async () => {
  const h = harness();
  const recovery = makeWokRecover(h.deps);
  for (let i = 0; i < 9; i += 1) await recovery.recover();
  assert.equal(h.calls.packets.length, MAX_PACKETS);
  assert.equal(h.calls.notify.length, 1);
  assert.equal(h.calls.notify[0].title, NOTIFY_TITLE);
  assert.equal(h.calls.ssh, 9);
  assert.equal(readState(h.stateFile).count, MAX_PACKETS);
});

test('a restart on the same state file keeps the count: no sixth packet, no second notify, SSH still tried', async () => {
  const h = harness();
  const first = makeWokRecover(h.deps);
  for (let i = 0; i < 9; i += 1) await first.recover();
  const second = makeWokRecover(h.deps);
  for (let i = 0; i < 2; i += 1) await second.recover();
  assert.equal(h.calls.packets.length, MAX_PACKETS);
  assert.equal(h.calls.notify.length, 1);
  assert.equal(h.calls.ssh, 11);
});

test('a successful SSH sends no packet and counts none', async () => {
  const h = harness({ sshOk: true });
  const recovery = makeWokRecover(h.deps);
  const r = await recovery.recover();
  assert.equal(r.action, 'ssh-ok');
  assert.equal(h.calls.packets.length, 0);
  assert.equal(h.calls.probe, 0);
});

test('an open port 22 after a failed SSH sends no packet', async () => {
  const h = harness({ portOpen: true });
  const recovery = makeWokRecover(h.deps);
  const r = await recovery.recover();
  assert.equal(r.action, 'port-open');
  assert.equal(h.calls.packets.length, 0);
});

test('a failed wake packet is not counted', async () => {
  const h = harness({ wakeFails: true });
  const recovery = makeWokRecover(h.deps);
  const r = await recovery.recover();
  assert.equal(r.action, 'wake-failed');
  assert.equal(readState(h.stateFile).count, 0);
  assert.equal(h.calls.notify.length, 0);
});

test('reset clears the count, so a new episode starts again from zero', async () => {
  const h = harness();
  const recovery = makeWokRecover(h.deps);
  for (let i = 0; i < 3; i += 1) await recovery.recover();
  assert.equal(h.calls.packets.length, 3);
  recovery.reset();
  assert.equal(readState(h.stateFile).count, 0);
  for (let i = 0; i < 2; i += 1) await recovery.recover();
  assert.equal(h.calls.packets.length, 5);
  assert.equal(h.calls.notify.length, 0);
});

test('the packet sent is built from the AGENT_MANAGER_WAKE_MAC setting', async () => {
  const h = harness({ mac: TEST_MAC });
  const recovery = makeWokRecover(h.deps);
  const r = await recovery.recover();
  assert.equal(r.action, 'woke');
  const mac = Buffer.from('001122334455', 'hex');
  const expected = Buffer.concat([Buffer.alloc(6, 0xff), ...Array.from({ length: 16 }, () => mac)]);
  assert.equal(h.calls.packets.length, 1);
  assert.deepEqual(h.calls.packets[0], expected);
});

test('an unset AGENT_MANAGER_WAKE_MAC sends no packet and raises the not-set message once across two recover() calls', async () => {
  const h = harness({ mac: null });
  const recovery = makeWokRecover(h.deps);
  const first = await recovery.recover();
  const second = await recovery.recover();
  assert.equal(first.action, 'wake-mac-unset');
  assert.equal(second.action, 'wake-mac-unset');
  assert.equal(h.calls.packets.length, 0);
  assert.equal(h.calls.notify.length, 1);
  assert.match(h.calls.notify[0].text, /AGENT_MANAGER_WAKE_MAC is not set/);
  assert.equal(h.calls.ssh, 2);
});

test('a malformed AGENT_MANAGER_WAKE_MAC sends no packet and names the bad value', async () => {
  const h = harness({ mac: 'not-a-mac' });
  const recovery = makeWokRecover(h.deps);
  const r = await recovery.recover();
  assert.equal(r.action, 'wake-mac-malformed');
  assert.equal(h.calls.packets.length, 0);
  assert.equal(h.calls.notify.length, 1);
  assert.match(h.calls.notify[0].text, /not-a-mac/);
});

test('readState drops a negative or fractional stored count to zero', () => {
  const h = harness();
  fs.writeFileSync(h.stateFile, JSON.stringify({ count: -2 }));
  assert.equal(readState(h.stateFile).count, 0);
  fs.writeFileSync(h.stateFile, JSON.stringify({ count: 1.5 }));
  assert.equal(readState(h.stateFile).count, 0);
});

test('unset MAC with a rejecting notify returns notify-failed and logs the exact rejection text', async () => {
  const h = harness({ mac: null });
  const logs = [];
  const deps = { ...h.deps, log: (m) => logs.push(m), notify: async () => { throw null; } };
  const r = await makeWokRecover(deps).recover();
  assert.equal(r.action, 'wake-mac-unset-notify-failed');
  assert.ok(logs.includes('wok-recover: notify failed: null'), JSON.stringify(logs));
});

test('malformed MAC with a rejecting notify returns notify-failed and logs the exact rejection text', async () => {
  const h = harness({ mac: 'zz' });
  const logs = [];
  const deps = { ...h.deps, log: (m) => logs.push(m), notify: async () => { throw null; } };
  const r = await makeWokRecover(deps).recover();
  assert.equal(r.action, 'wake-mac-malformed-notify-failed');
  assert.ok(logs.includes('wok-recover: notify failed: null'), JSON.stringify(logs));
});
