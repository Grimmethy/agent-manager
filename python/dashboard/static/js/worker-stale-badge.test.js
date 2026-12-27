'use strict';

// worker-stale-badge.js: the badge of a stale worker card (owner 2026-12-15, row 1243): live process -> "idle, waiting", gone -> "dead".
// Run: node --test python/dashboard/static/js/worker-stale-badge.test.js

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');
const vm = require('vm');

// worker-stale-badge.js uses workerStaleLabel from worker-status-helpers.js, loaded before it as a global script: load both into one context.
const ctx = vm.createContext({});
for (const f of ['worker-status-helpers.js', 'worker-stale-badge.js']) vm.runInContext(fs.readFileSync(path.join(__dirname, f), 'utf8'), ctx, { filename: f });
const badge = (inst, gpu) => { ctx.__i = inst; ctx.__g = gpu; return JSON.parse(vm.runInContext('JSON.stringify(workerStaleBadge(__i, __g))', ctx)); };

test('stale with a live process says "idle, waiting" in the grey class', () => {
  assert.deepEqual(badge({ stale: true, processAlive: true }), { label: 'idle, waiting', cls: 'idle' });
});

test('stale with a live process and a task says it is working, with the heartbeat age, not idle', () => {
  const b = badge({ stale: true, processAlive: true, currentTaskId: 'T1', heartbeatAgeSeconds: 1740 });
  assert.equal(b.label, 'working · heartbeat 29m ago');
  assert.match(b.label, /working/);
  assert.doesNotMatch(b.label, /idle/);
  assert.equal(badge({ stale: true, processAlive: true, currentTaskId: 'T1' }).label, 'working');
});

test('stale with the process gone says "dead" in the red class', () => {
  assert.deepEqual(badge({ stale: true, processAlive: false }), { label: 'dead', cls: 'bad' });
});

test('stale with no liveness answer keeps STALE; a GPU session still says yielding whatever the pid says', () => {
  assert.deepEqual(badge({ stale: true }), { label: 'STALE', cls: 'bad' });
  assert.deepEqual(badge({ stale: true, processAlive: null }), { label: 'STALE', cls: 'bad' });
  assert.equal(badge({ stale: true, processAlive: false }, true).label, 'yielding: GPU session');
  assert.equal(badge({ stale: true, processAlive: true }, true).label, 'yielding: GPU session');
});

test('the labels are plain text: no hover title is needed to read them (375 px)', () => {
  const src = fs.readFileSync(path.join(__dirname, 'worker-stale-badge.js'), 'utf8');
  assert.doesNotMatch(src.replace(/\/\/.*$/gm, ''), /title=/);
});
