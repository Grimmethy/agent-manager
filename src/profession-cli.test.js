'use strict';

const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { run } = require('./profession-cli.js');
const { readProfessionState } = require('./profession-state.js');

const STATE_KEY = 'AGENT_MANAGER_PROFESSION_STATE_PATH';
const LANES_KEY = 'AGENT_MANAGER_LANES_PATH';
const PROFESSIONS = ['coder', 'reviewer'];

// Temp state file and temp lane registry only: never a live state file or the real lanes.json.
// The registry declares two professions and one lane with no profession. Env vars are restored after each test.
function withTempState(fn) {
  const saved = { [STATE_KEY]: process.env[STATE_KEY], [LANES_KEY]: process.env[LANES_KEY] };
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'profession-cli-'));
  const statePath = path.join(dir, 'state.json');
  const lanesPath = path.join(dir, 'lanes.json');
  const lane = (id, port, extra) => ({ id, gpu: `gpu-${id}`, ollamaUrl: `http://127.0.0.1:${port}`, model: 'test-model', ...extra });
  fs.writeFileSync(lanesPath, JSON.stringify([
    lane('worker-coder', 11001, { profession: 'coder' }),
    lane('worker-reviewer', 11002, { profession: 'reviewer' }),
    lane('worker-plain', 11003),
  ]));
  process.env[STATE_KEY] = statePath;
  process.env[LANES_KEY] = lanesPath;
  try {
    return fn(statePath);
  } finally {
    for (const k of [STATE_KEY, LANES_KEY]) {
      if (saved[k] === undefined) delete process.env[k];
      else process.env[k] = saved[k];
    }
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

function parse(res) {
  return JSON.parse(res.output);
}

test('readProfessionState returns the record map stored at the temp path', () => withTempState((file) => {
  assert.deepStrictEqual(readProfessionState(), {}, 'no file yet means an empty map');
  assert.strictEqual(parse(run(['count', 'coder', '3'])).ok, true);
  assert.ok(fs.existsSync(file));
  const map = readProfessionState();
  assert.strictEqual(map.coder.count, 3);
  assert.strictEqual(map.coder.lastGoodCount, 3);
}));

test('list prints a JSON array with one entry per lane profession and the contract keys', () => withTempState(() => {
  const res = run(['list']);
  assert.strictEqual(res.exitCode, 0);
  const rows = JSON.parse(res.output);
  assert.ok(Array.isArray(rows));
  assert.deepStrictEqual(rows.map((r) => r.profession), PROFESSIONS);
  for (const row of rows) {
    for (const key of ['profession', 'on', 'count', 'lastGoodCount', 'updatedAt', 'laneStillOn']) {
      assert.ok(key in row, `entry ${row.profession} has key ${key}`);
    }
    assert.strictEqual(typeof row.laneStillOn, 'boolean');
  }
}));

test('an accepted switch sets the state and prints ok:true', () => withTempState(() => {
  const r = parse(run(['switch', 'coder', 'off']));
  assert.strictEqual(r.ok, true);
  assert.strictEqual(r.reason, undefined);
  assert.strictEqual(readProfessionState().coder.on, false);
}));

test('a refused switch exits 0 with ok:false, records lastRefusal, and an accepted switch clears it', () => withTempState(() => {
  const refused = run(['switch', 'coder', 'maybe']);
  assert.strictEqual(refused.exitCode, 0);
  const r = JSON.parse(refused.output);
  assert.strictEqual(r.ok, false);
  assert.strictEqual(typeof r.reason, 'string');
  assert.strictEqual(readProfessionState().coder.lastRefusal.reason, r.reason);

  const listed = JSON.parse(run(['list']).output).find((x) => x.profession === 'coder');
  assert.strictEqual(listed.reason, r.reason);

  const accepted = parse(run(['switch', 'coder', 'on']));
  assert.strictEqual(accepted.ok, true);
  assert.strictEqual(readProfessionState().coder.lastRefusal, undefined);
}));

test('an unknown profession returns a non-success result and leaves the state file byte-identical', () => withTempState((file) => {
  const seeded = JSON.stringify({ coder: { on: true, count: 2, lastGoodCount: 2, updatedAt: 1 } });
  fs.writeFileSync(file, seeded);
  const before = fs.readFileSync(file);
  const res = run(['switch', 'no-such-profession-xyz', 'off']);
  assert.notStrictEqual(res.exitCode, 0);
  assert.strictEqual(JSON.parse(res.output).ok, false);
  assert.ok(fs.readFileSync(file).equals(before), 'state file bytes unchanged');
}));
