'use strict';
require('./test-tmp-cleanup');   // removes the temp folders this file makes (src/test-tmp-cleanup.js)

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { idleMeter } = require('./lane-idle-meter.js');

const NOW = Date.UTC(2026, 11, 4, 12, 0, 0);
const HOUR = 3600000;
const DAY = '2026-12-04';
const at = (h) => new Date(Date.UTC(2026, 11, 4, h, 0, 0)).toISOString();

// Writes a fixture instances dir, pipeline history, heartbeats and nodes.json into a temp dir.
function fixture({ ledger = {}, attempts = [], heartbeats = {}, nodes = {} }) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'idle-meter-'));
  const instancesDir = path.join(dir, 'instances');
  fs.mkdirSync(instancesDir, { recursive: true });
  const ledgerRows = [];
  for (const lane of Object.keys(ledger)) {
    for (const pair of ledger[lane]) {
      ledgerRows.push({ at: pair[0], lane: lane, status: pair[1], taskId: null, pass: null });
    }
  }
  fs.writeFileSync(path.join(instancesDir, 'lane-state.jsonl'), ledgerRows.map((r) => JSON.stringify(r) + '\n').join(''));
  const historyPath = path.join(instancesDir, 'pipeline-history.log');
  fs.writeFileSync(historyPath, attempts.map((a) => JSON.stringify(Object.assign({ type: 'attempt' }, a)) + '\n').join(''));
  for (const lane of Object.keys(heartbeats)) {
    fs.writeFileSync(path.join(instancesDir, lane + '.json'), JSON.stringify(Object.assign({ instanceId: lane }, heartbeats[lane])));
  }
  const nodesPath = path.join(dir, 'nodes.json');
  fs.writeFileSync(nodesPath, JSON.stringify(nodes));
  return { instancesDir: instancesDir, historyPath: historyPath, nodesPath: nodesPath };
}

function mainFixture(extra) {
  return fixture(Object.assign({
    ledger: {
      w1: [[at(0), 'idle'], [at(2), 'working'], [at(4), 'paused'], [at(6), 'offline']],
      w2: [[at(3), 'idle']],
      w3: [[at(0), 'weird-state'], [at(2), 'offline']],
    },
    attempts: [
      { lane: 'w1', at: at(3), wallMs: HOUR },
      { lane: 'w2', at: at(1), wallMs: HOUR },
    ],
    heartbeats: {
      w1: { status: 'offline', lastHeartbeat: at(6) },
      w2: { status: 'idle', lastHeartbeat: at(3) },
      w3: { status: 'offline', lastHeartbeat: at(2) },
    },
  }, extra || {}));
}

function find(rows, lane, day) {
  return rows.find((r) => r.lane === lane && r.day === (day || DAY));
}

test('busy plus idle hours equal on hours for each lane', () => {
  const rows = idleMeter(Object.assign({ days: 1, now: NOW }, mainFixture()));
  for (const lane of ['w1', 'w3']) {
    const r = find(rows, lane);
    const idleSum = Object.values(r.idle).reduce((a, b) => a + b, 0);
    assert.ok(Math.abs(r.busyHours + idleSum - r.onHours) < 1e-9, 'busy + idle = on for ' + lane);
  }
});

test('each idle reason is attributed from its own status signal', () => {
  const rows = idleMeter(Object.assign({ days: 1, now: NOW }, mainFixture()));
  const w1 = find(rows, 'w1');
  assert.equal(w1.onHours, 6);
  assert.equal(w1.busyHours, 1);
  assert.deepEqual(w1.idle, { noWork: 2, budgetHold: 2, gpuWait: 0, unknown: 1 });
});

test('an unrecognised status is unknown, never guessed', () => {
  const rows = idleMeter(Object.assign({ days: 1, now: NOW }, mainFixture()));
  const w3 = find(rows, 'w3');
  assert.equal(w3.onHours, 2);
  assert.deepEqual(w3.idle, { noWork: 0, budgetHold: 0, gpuWait: 0, unknown: 2 });
});

test('time before the first ledger row is unknown on-time', () => {
  const rows = idleMeter(Object.assign({ days: 1, now: NOW }, mainFixture()));
  const w2 = find(rows, 'w2');
  assert.equal(w2.onHours, null);
  assert.equal(w2.busyHours, 1);
  assert.equal(w2.idle.noWork, null);
});

test('costPerBusyHour is present only when hourlyPrice is a number', () => {
  const rows = idleMeter(Object.assign({ days: 1, now: NOW }, mainFixture({ nodes: { w1: { hourlyPrice: 0.5 }, w2: { hourlyPrice: '0.5' } } })));
  assert.equal(find(rows, 'w1').costPerBusyHour, 3);
  assert.equal(find(rows, 'w1', 'total').costPerBusyHour, 3);
  assert.equal('costPerBusyHour' in find(rows, 'w2'), false);
  assert.equal('costPerBusyHour' in find(rows, 'w3'), false);
});

test('one total row per lane after the daily rows', () => {
  const rows = idleMeter(Object.assign({ days: 3, now: NOW }, mainFixture()));
  const w1 = rows.filter((r) => r.lane === 'w1');
  assert.equal(w1.length, 4);
  assert.equal(w1[3].day, 'total');
});
