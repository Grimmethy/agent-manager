'use strict';

// Node-side recovery step for wok (FF-2/2f). node-pull.js calls recover() on each thrown claim fetch failure from the third one on, while no
// clean shutdown is announced. recover() tries one SSH crash-recover (the forced-command key lives in the ssh config, so no key path is set here).
// If port 22 on wok is still unreachable it sends one Wake-on-LAN magic packet and counts it in wok-wake.json. After 5 packets it stops sending
// packets (SSH is still tried) and sends ONE urgent message through src/notify.js. reset() runs on the next successful fetch and clears the count.
// Every network effect is injected, so tests run without ssh, sockets or notify.

const fs = require('fs');
const os = require('os');
const path = require('path');
const dgram = require('dgram');
const { execFile } = require('child_process');

const WOK_MAC = 'a8:a1:59:91:3e:fa';
const WOK_HOST = 'wok';
const SSH_PORT = 22;
const WAKE_PORT = 9;
const WAKE_BROADCAST = '255.255.255.255';
const MAX_PACKETS = 5;
const PROBE_TIMEOUT_MS = 3000;
const SSH_TIMEOUT_MS = 120000;
const NOTIFY_TITLE = 'wok unreachable, wake sent 5 times';

function defaultStateFile() {
  return path.join(os.homedir(), '.local', 'state', 'agent-manager', 'wok-wake.json');
}

// Wake MAC from the AGENT_MANAGER_WAKE_MAC setting, read at call time. Trimmed; undefined when unset, empty, or whitespace-only.
function readWakeMac() {
  const raw = process.env.AGENT_MANAGER_WAKE_MAC;
  const trimmed = typeof raw === 'string' ? raw.trim() : '';
  return trimmed === '' ? undefined : trimmed;
}

// Six bytes of 0xFF, then the 6-byte MAC repeated 16 times: 102 bytes in all.
function buildMagicPacket(mac) {
  const hex = String(mac || '').replace(/[^0-9a-fA-F]/g, '');
  if (hex.length !== 12) throw new Error('MAC must hold 12 hex digits');
  const macBytes = Buffer.from(hex, 'hex');
  const packet = Buffer.alloc(6 + 16 * 6, 0xff);
  for (let i = 0; i < 16; i += 1) macBytes.copy(packet, 6 + i * 6);
  return packet;
}

function readState(file) {
  try {
    const parsed = JSON.parse(fs.readFileSync(file, 'utf8'));
    const count = Number(parsed && parsed.count);
    return { count: Number.isInteger(count) && count > 0 ? count : 0, notified: Boolean(parsed && parsed.notified) };
  } catch (e) {
    return { count: 0, notified: false };
  }
}

function writeState(file, state) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const tmp = `${file}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(state) + '\n');
  fs.renameSync(tmp, file);
}

// One SSH crash-recover run. True only when the command exits 0.
function defaultSsh() {
  return new Promise((resolve) => {
    execFile('ssh', ['-o', 'BatchMode=yes', '-o', 'ConnectTimeout=10', WOK_HOST, 'crash-recover'], { timeout: SSH_TIMEOUT_MS }, (err) => resolve(!err));
  });
}

// Port 22 probe: a bash /dev/tcp connect with a timeout. True when the TCP connect succeeds.
function defaultProbe() {
  return new Promise((resolve) => {
    execFile('bash', ['-c', `exec 3<>/dev/tcp/${WOK_HOST}/${SSH_PORT}`], { timeout: PROBE_TIMEOUT_MS }, (err) => resolve(!err));
  });
}

// Sends one magic packet as a UDP broadcast on the wake port.
function defaultWake(packet) {
  return new Promise((resolve, reject) => {
    const sock = dgram.createSocket('udp4');
    sock.once('error', (e) => {
      sock.close();
      reject(e);
    });
    sock.bind(() => {
      sock.setBroadcast(true);
      sock.send(packet, WAKE_PORT, WAKE_BROADCAST, (err) => {
        sock.close();
        if (err) reject(err);
        else resolve();
      });
    });
  });
}

function defaultNotify(message) {
  return require('./notify.js').notify(message);
}

function makeWokRecover(deps = {}) {
  const ssh = deps.ssh || defaultSsh;
  const probe = deps.probe || defaultProbe;
  const wake = deps.wake || defaultWake;
  const notify = deps.notify || defaultNotify;
  const stateFile = deps.stateFile || defaultStateFile();
  const log = deps.log || (() => {});

  return {
    // One recovery step. Never throws.
    async recover() {
      try {
        let sshOk = false;
        try {
          const r = await ssh();
          sshOk = r === true || Boolean(r && r.ok === true);
        } catch (e) {
          sshOk = false;
        }
        if (sshOk) return { action: 'ssh-ok' };

        let open = false;
        try {
          open = (await probe()) === true;
        } catch (e) {
          open = false;
        }
        if (open) {
          log('wok-recover: ssh failed but port 22 answers; no wake packet');
          return { action: 'port-open' };
        }

        const state = readState(stateFile);
        if (state.count >= MAX_PACKETS) return { action: 'stopped', count: state.count };

        try {
          await wake(buildMagicPacket(WOK_MAC));
        } catch (e) {
          log(`wok-recover: wake packet failed: ${e && e.message ? e.message : e}`);
          return { action: 'wake-failed', count: state.count };
        }

        state.count += 1;
        const reached = state.count >= MAX_PACKETS && !state.notified;
        if (reached) state.notified = true;
        writeState(stateFile, state);
        log(`wok-recover: wake packet ${state.count} of ${MAX_PACKETS} sent`);

        if (reached) {
          try {
            await notify({
              level: 'urgent',
              key: 'wok-unreachable',
              title: NOTIFY_TITLE,
              text: `wok did not answer SSH or port 22; ${MAX_PACKETS} wake packets were sent. Check wok.`,
            });
          } catch (e) {
            log(`wok-recover: notify failed: ${e && e.message ? e.message : e}`);
          }
        }
        return { action: 'woke', count: state.count };
      } catch (e) {
        log(`wok-recover: ${e && e.message ? e.message : e}`);
        return { action: 'error' };
      }
    },
    // Clears the packet count after a successful fetch. Best effort; never throws.
    reset() {
      try {
        if (fs.existsSync(stateFile)) writeState(stateFile, { count: 0, notified: false });
      } catch (e) {
        /* best effort */
      }
    },
  };
}

module.exports = { makeWokRecover, buildMagicPacket, readState, defaultStateFile, readWakeMac, WOK_MAC, MAX_PACKETS, NOTIFY_TITLE };
