'use strict';

const test = require('node:test');
const assert = require('node:assert');
const { isPidAlive, checkLaneOwner } = require('./pid-check.js');

// Fake process table only. Nothing here signals or reads a real process.
const BOOT = 1000; // boot time in epoch seconds
const HB_BEFORE_START = 1000000; // heartbeat (ms) older than the process start
const HB_AFTER_START = 2000000; // heartbeat (ms) newer than the process start
// Process start is startTicks 100 at 100 ticks/s = 1 second after boot = 1001000 ms.

function failWith(code) {
  return () => {
    const e = new Error(code);
    e.code = code;
    throw e;
  };
}

test('owner is daemonPid when present, not pid', () => {
  const asked = [];
  const reader = {
    readStat: (pid) => { asked.push(pid); return { startTicks: 100 }; },
    readCmdline: () => '',
    readBootTime: () => BOOT,
  };
  const out = checkLaneOwner({ pid: 111, daemonPid: 555, lastHeartbeat: HB_AFTER_START }, reader);
  assert.deepStrictEqual(asked, [555]);
  assert.strictEqual(out, 'alive');
});

test('owner is pid when daemonPid is absent', () => {
  const asked = [];
  const reader = {
    readStat: (pid) => { asked.push(pid); return { startTicks: 100 }; },
    readCmdline: () => '',
    readBootTime: () => BOOT,
  };
  const out = checkLaneOwner({ pid: 111, lastHeartbeat: HB_AFTER_START }, reader);
  assert.deepStrictEqual(asked, [111]);
  assert.strictEqual(out, 'alive');
});

test('start after lastHeartbeat means pid was reused: gone', () => {
  const reader = {
    readStat: () => ({ startTicks: 100 }),
    readCmdline: () => '/usr/bin/vim notes.txt',
    readBootTime: () => BOOT,
  };
  const out = checkLaneOwner({ pid: 111, lastHeartbeat: HB_BEFORE_START, laneScript: 'lane-runner.js', laneId: 'main' }, reader);
  assert.strictEqual(out, 'gone');
});

test('start before lastHeartbeat means same process: alive', () => {
  const reader = {
    readStat: () => ({ startTicks: 100 }),
    readCmdline: () => '/usr/bin/vim notes.txt',
    readBootTime: () => BOOT,
  };
  const out = checkLaneOwner({ pid: 111, lastHeartbeat: HB_AFTER_START, laneScript: 'lane-runner.js', laneId: 'main' }, reader);
  assert.strictEqual(out, 'alive');
});

test('start unreadable, command line contains laneId: alive', () => {
  const reader = {
    readStat: failWith('EACCES'),
    readCmdline: () => '/usr/bin/node other.js --lane main',
    readBootTime: () => BOOT,
  };
  const out = checkLaneOwner({ pid: 111, lastHeartbeat: HB_AFTER_START, laneScript: 'lane-runner.js', laneId: 'main' }, reader);
  assert.strictEqual(out, 'alive');
});

test('start unreadable, command line contains laneScript: alive', () => {
  const reader = {
    readStat: failWith('EACCES'),
    readCmdline: () => '/usr/bin/node lane-runner.js',
    readBootTime: () => BOOT,
  };
  const out = checkLaneOwner({ pid: 111, lastHeartbeat: HB_AFTER_START, laneScript: 'lane-runner.js', laneId: 'main' }, reader);
  assert.strictEqual(out, 'alive');
});

test('start unreadable, command line matches neither: gone', () => {
  const reader = {
    readStat: failWith('EACCES'),
    readCmdline: () => '/usr/bin/vim notes.txt',
    readBootTime: () => BOOT,
  };
  const out = checkLaneOwner({ pid: 111, lastHeartbeat: HB_AFTER_START, laneScript: 'lane-runner.js', laneId: 'main' }, reader);
  assert.strictEqual(out, 'gone');
});

test('process table unreadable (all readers throw): unknown', () => {
  const reader = {
    readStat: failWith('EACCES'),
    readCmdline: failWith('EACCES'),
    readBootTime: failWith('EACCES'),
  };
  const out = checkLaneOwner({ pid: 111, lastHeartbeat: HB_AFTER_START, laneScript: 'lane-runner.js', laneId: 'main' }, reader);
  assert.strictEqual(out, 'unknown');
});

test('start and command line both unreadable: unknown', () => {
  const reader = {
    readStat: () => ({ startTicks: 100 }),
    readBootTime: failWith('EACCES'),
    readCmdline: failWith('EACCES'),
  };
  const out = checkLaneOwner({ pid: 111, lastHeartbeat: HB_AFTER_START, laneScript: 'lane-runner.js', laneId: 'main' }, reader);
  assert.strictEqual(out, 'unknown');
});

test('no /proc entry for the owner pid (ENOENT): gone', () => {
  const reader = {
    readStat: failWith('ENOENT'),
    readCmdline: failWith('ENOENT'),
    readBootTime: () => BOOT,
  };
  const out = checkLaneOwner({ pid: 111, lastHeartbeat: HB_AFTER_START, laneScript: 'lane-runner.js', laneId: 'main' }, reader);
  assert.strictEqual(out, 'gone');
});

test('no owner pid recorded: unknown', () => {
  const reader = {
    readStat: () => ({ startTicks: 100 }),
    readCmdline: () => '',
    readBootTime: () => BOOT,
  };
  assert.strictEqual(checkLaneOwner({ lastHeartbeat: HB_AFTER_START }, reader), 'unknown');
});

test('module exports isPidAlive and checkLaneOwner as functions', () => {
  assert.strictEqual(typeof isPidAlive, 'function');
  assert.strictEqual(typeof checkLaneOwner, 'function');
});
