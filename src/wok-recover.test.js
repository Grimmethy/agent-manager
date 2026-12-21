'use strict';
require('./test-tmp-cleanup');

// wok-recover (FF-2/2f): packet bytes, the 5-packet stop, the single notify, restart on the same state file, SSH still tried after the stop, and reset.
// Every network effect is injected: no ssh, no sockets, no notify.

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { makeWokRecover, buildMagicPacket, readState, WOK_MAC, MAX_PACKETS, NOTIFY_TITLE } = require('./wok-recover.js');

function harness({ sshOk = false, portOpen = false, wakeFails = false } = {}) {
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
  const p = buildMagicPacket(WOK_MAC);
  assert.equal(p.length, 102);
  assert.deepEqual([...p.subarray(0, 6)], [255, 255, 255, 255, 255, 255]);
  const mac = Buffer.from('a8a159913efa', 'hex');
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
