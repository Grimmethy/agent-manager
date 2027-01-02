'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const {
  writeHolder, readHolder, markStale, claimDecision, moveAfterN, holderPath,
} = require('./endpoint-lock-holder.js');

const laneA = { id: 'worker-a', env: { OLLAMA_URL: 'http://gpu-a.local:11434' } };
const laneB = { id: 'worker-b', env: { OLLAMA_URL: 'http://gpu-b.local:11434' } };
const laneSameEndpoint = { id: 'worker-a2', env: { OLLAMA_URL: 'http://gpu-a.local:11434' } };

test('moveAfterN returns null when AGENT_MANAGER_LOCK_FAIL_MOVE_AFTER is unset', () => {
  assert.equal(moveAfterN(99, [laneA, laneB], laneA, {}), null);
});

test('moveAfterN returns a lane on a different endpoint once failCount reaches N', () => {
  const env = { AGENT_MANAGER_LOCK_FAIL_MOVE_AFTER: '3' };
  assert.equal(moveAfterN(2, [laneA, laneB], laneA, env), null);
  const moved = moveAfterN(3, [laneA, laneSameEndpoint, laneB], laneA, env);
  assert.equal(moved, laneB);
});

test('record round-trip: writeHolder then readHolder returns the same fields', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'holder-rt-'));
  try {
    const lockPath = path.join(dir, 'lock');
    writeHolder(lockPath, { lane: 'worker-a', task: 'T1', since: '2026-12-23T00:00:00.000Z', endpointKey: 'ollama-gpu-a-11434' });
    const rec = readHolder(lockPath);
    assert.equal(rec.lane, 'worker-a');
    assert.equal(rec.task, 'T1');
    assert.equal(rec.since, '2026-12-23T00:00:00.000Z');
    assert.equal(rec.endpointKey, 'ollama-gpu-a-11434');
    assert.equal(rec.stale, false);
    assert.equal(fs.existsSync(holderPath(lockPath)), true);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('markStale sets stale: true and keeps the file', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'holder-stale-'));
  try {
    const lockPath = path.join(dir, 'lock');
    writeHolder(lockPath, { lane: 'worker-a', task: 'T1', since: 'x', endpointKey: 'k' });
    markStale(lockPath);
    assert.equal(readHolder(lockPath).stale, true);
    assert.equal(fs.existsSync(holderPath(lockPath)), true);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('claimDecision skips only a live holder on another lane with the endpoint up', () => {
  const live = { lane: 'worker-a', task: 'T1', stale: false };
  assert.equal(claimDecision(live, 'worker-b', 'T2', true), 'skip');
  assert.equal(claimDecision(live, 'worker-b', 'T2', false), 'claim');
  assert.equal(claimDecision({ ...live, stale: true }, 'worker-b', 'T2', true), 'claim');
  assert.equal(claimDecision(null, 'worker-b', 'T2', true), 'claim');
  assert.equal(claimDecision(live, 'worker-a', 'T2', true), 'claim');
});
