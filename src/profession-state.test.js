'use strict';

const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { setProfessionSwitch, setProfessionCount, laneStillOn } = require('./profession-state.js');

function freshStatePath() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'profession-state-'));
  process.env.AGENT_MANAGER_PROFESSION_STATE_PATH = path.join(dir, 'state.json');
  return process.env.AGENT_MANAGER_PROFESSION_STATE_PATH;
}

function fakeFs(mtimeMs) {
  return {
    statSync() {
      if (mtimeMs === undefined) {
        const e = new Error('ENOENT');
        e.code = 'ENOENT';
        throw e;
      }
      return { mtimeMs };
    },
  };
}

test('count 4 is accepted', () => {
  freshStatePath();
  const r = setProfessionCount('lane-a', 4);
  assert.strictEqual(r.ok, true);
  assert.strictEqual(r.count, 4);
  assert.strictEqual(r.lastGoodCount, 4);
  assert.strictEqual(typeof r.updatedAt, 'number');
});

test('count -1 is refused and lastGoodCount is unchanged', () => {
  freshStatePath();
  assert.strictEqual(setProfessionCount('lane-a', 4).ok, true);
  const r = setProfessionCount('lane-a', -1);
  assert.strictEqual(r.ok, false);
  assert.strictEqual(typeof r.reason, 'string');
  assert.strictEqual(r.lastGoodCount, 4);
});

test('a non-integer count is refused', () => {
  freshStatePath();
  const r = setProfessionCount('lane-a', 2.5);
  assert.strictEqual(r.ok, false);
  assert.strictEqual(typeof r.reason, 'string');
});

test('a switch change is recorded', () => {
  freshStatePath();
  const r = setProfessionSwitch('lane-a', false);
  assert.strictEqual(r.ok, true);
  assert.strictEqual(r.on, false);
});

test('an unusable state path returns a reason', () => {
  const file = freshStatePath();
  fs.mkdirSync(file); // state path is a directory, so the read and rename both fail
  const r = setProfessionCount('lane-a', 2);
  assert.strictEqual(r.ok, false);
  assert.strictEqual(typeof r.reason, 'string');
});

test('laneStillOn is true only when off, heartbeat exists, and heartbeat is newer', () => {
  const state = { on: false, updatedAt: 1000 };
  assert.strictEqual(laneStillOn(state, 'hb', fakeFs(2000)), true);
  assert.strictEqual(laneStillOn({ ...state, on: true }, 'hb', fakeFs(2000)), false);
  assert.strictEqual(laneStillOn(state, 'hb', fakeFs(undefined)), false);
  assert.strictEqual(laneStillOn(state, 'hb', fakeFs(1000)), false);
  assert.strictEqual(laneStillOn(state, 'hb', fakeFs(500)), false);
});
