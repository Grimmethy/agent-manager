'use strict';

require('./test-tmp-cleanup');

const test = require('node:test');
const assert = require('node:assert/strict');
const { reconcileLanes } = require('./lane-reconcile.js');

// Helper to create a liveSet with specific lanes
function makeLiveSet(lanes) {
  return { liveLanes: new Set(lanes || []) };
}

// Helper to create desired lanes
function makeDesiredLanes(lanes) {
  return lanes || [];
}

test('new lane gives start action', () => {
  const desired = makeDesiredLanes([
    { id: 'worker-3090', gpu: '3090', local: true, reviewer: true, enabled: true },
    { id: 'worker-rx580', gpu: 'rx580', local: false, reviewer: false, enabled: true }
  ]);
  const live = makeLiveSet(['worker-3090']); // only host is live

  const result = reconcileLanes({ desiredLanes: desired, liveSet: live, env: {} });

  assert.equal(result.actions.length, 1);
  assert.equal(result.actions[0].type, 'start');
  assert.equal(result.actions[0].lane, 'worker-rx580');
  assert.equal(result.audit.length, 2);
  assert.match(result.audit[0], /worker-3090: host lane/);
  assert.match(result.audit[1], /worker-rx580: start/);
});

test('reviewer:true gives start of reviewer-<gpu>', () => {
  const desired = makeDesiredLanes([
    { id: 'worker-3090', gpu: '3090', local: true, reviewer: true, enabled: true },
    { id: 'worker-rx580', gpu: 'rx580', local: false, reviewer: true, enabled: true }
  ]);
  const live = makeLiveSet(['worker-3090']);

  const result = reconcileLanes({ desiredLanes: desired, liveSet: live, env: {} });

  assert.equal(result.actions.length, 2);
  const reviewerAction = result.actions.find(a => a.lane === 'reviewer-rx580');
  assert.ok(reviewerAction, 'should have reviewer action');
  assert.equal(reviewerAction.type, 'start');
  assert.equal(reviewerAction.reason, 'reviewer daemon');
  // Audit should have lane start first, then reviewer start
  assert.ok(result.audit.some(a => a.includes('reviewer-rx580: start')), 'should have reviewer start audit');
});

test('removed lane gives stop action', () => {
  const desired = makeDesiredLanes([]); // no desired lanes
  const live = makeLiveSet(['worker-rx580', 'worker-3090']);

  const result = reconcileLanes({ desiredLanes: desired, liveSet: live, env: {} });

  const stopAction = result.actions.find(a => a.lane === 'worker-rx580');
  assert.ok(stopAction, 'should have stop action for rx580');
  assert.equal(stopAction.type, 'stop');
  assert.match(result.audit.find(a => a.includes('worker-rx580')), /worker-rx580: stop/);
});

test('enabled:false gives stop', () => {
  const desired = makeDesiredLanes([
    { id: 'worker-rx580', gpu: 'rx580', local: false, reviewer: false, enabled: false }
  ]);
  const live = makeLiveSet(['worker-rx580', 'worker-3090']);

  const result = reconcileLanes({ desiredLanes: desired, liveSet: live, env: {} });

  const stopAction = result.actions.find(a => a.lane === 'worker-rx580');
  assert.ok(stopAction, 'should have stop action for disabled lane');
  assert.equal(stopAction.type, 'stop');
});

test('host lane never stopped', () => {
  const desired = makeDesiredLanes([
    { id: 'worker-3090', gpu: '3090', local: true, reviewer: true, enabled: true }
  ]);
  const live = makeLiveSet(['worker-3090']); // host is live

  const result = reconcileLanes({ desiredLanes: desired, liveSet: live, env: {} });

  const stopAction = result.actions.find(a => a.lane === 'worker-3090');
  assert.equal(stopAction, undefined, 'host lane should never be stopped');
  assert.ok(result.audit.some(a => a.includes('worker-3090')), 'should have audit for host lane');
});

test('malformed desiredLanes gives no actions', () => {
  const live = makeLiveSet(['worker-3090']);

  const result = reconcileLanes({ desiredLanes: 'not an array', liveSet: live, env: {} });

  assert.equal(result.actions.length, 0);
  assert.ok(result.audit.some(a => a.includes('failed closed')), 'should have audit line');
});

test('kill switch gives no actions with audit line', () => {
  const desired = makeDesiredLanes([
    { id: 'worker-rx580', gpu: 'rx580', local: false, reviewer: false, enabled: true }
  ]);
  const live = makeLiveSet(['worker-3090']);
  const env = { AGENT_MANAGER_LANE_HOTPLUG: 'off' };

  const result = reconcileLanes({ desiredLanes: desired, liveSet: live, env });

  assert.equal(result.actions.length, 0);
  assert.ok(result.audit.some(a => a === 'reconcile killed by hotplug switch'),
    'should have kill switch audit line');
});

test('lane with live heartbeat gives no action', () => {
  const desired = makeDesiredLanes([
    { id: 'worker-3090', gpu: '3090', local: true, reviewer: true, enabled: true },
    { id: 'worker-rx580', gpu: 'rx580', local: false, reviewer: false, enabled: true }
  ]);
  const live = makeLiveSet(['worker-3090', 'worker-rx580']); // rx580 is already live

  const result = reconcileLanes({ desiredLanes: desired, liveSet: live, env: {} });

  assert.equal(result.actions.length, 0);
  assert.match(result.audit[0], /worker-3090: host lane/);
  assert.match(result.audit[1], /worker-rx580: already live/);
});

test('multiple new lanes all get start actions (no cap on starts)', () => {
  const desired = makeDesiredLanes([
    { id: 'worker-3090', gpu: '3090', local: true, reviewer: true, enabled: true },
    { id: 'worker-rx580', gpu: 'rx580', local: false, reviewer: false, enabled: true },
    { id: 'worker-a770', gpu: 'a770', local: false, reviewer: false, enabled: true },
    { id: 'worker-p40', gpu: 'p40', local: false, reviewer: false, enabled: true }
  ]);
  const live = makeLiveSet(['worker-3090']);

  const result = reconcileLanes({ desiredLanes: desired, liveSet: live, env: {} });

  assert.equal(result.actions.length, 3);
  assert.ok(result.actions.every(a => a.type === 'start'));
  assert.ok(result.actions.map(a => a.lane).includes('worker-rx580'));
  assert.ok(result.actions.map(a => a.lane).includes('worker-a770'));
  assert.ok(result.actions.map(a => a.lane).includes('worker-p40'));
});

test('reviewer already live when lane starts gives no duplicate action', () => {
  const desired = makeDesiredLanes([
    { id: 'worker-3090', gpu: '3090', local: true, reviewer: true, enabled: true },
    { id: 'worker-rx580', gpu: 'rx580', local: false, reviewer: true, enabled: true }
  ]);
  const live = makeLiveSet(['worker-3090', 'reviewer-rx580']);

  const result = reconcileLanes({ desiredLanes: desired, liveSet: live, env: {} });

  assert.equal(result.actions.length, 1);
  assert.equal(result.actions[0].lane, 'worker-rx580');
  // Reviewer is already live, so no action for it, but audit should mention it
  assert.ok(result.audit.some(a => a.includes('reviewer-rx580: already live')),
    'should have audit line for live reviewer');
});

test('liveSet without liveLanes gives no actions', () => {
  const desired = makeDesiredLanes([
    { id: 'worker-rx580', gpu: 'rx580', local: false, reviewer: false, enabled: true }
  ]);

  const result = reconcileLanes({ desiredLanes: desired, liveSet: {}, env: {} });

  assert.equal(result.actions.length, 0);
  assert.ok(result.audit.some(a => a.includes('failed closed')));
});

test('env parameter is required, no default to process.env', () => {
  const desired = makeDesiredLanes([
    { id: 'worker-3090', gpu: '3090', local: true, reviewer: true, enabled: true },
    { id: 'worker-rx580', gpu: 'rx580', local: false, reviewer: false, enabled: true }
  ]);
  const live = makeLiveSet(['worker-3090']);

  // Pass undefined env explicitly
  const result = reconcileLanes({ desiredLanes: desired, liveSet: live, env: undefined });

  assert.equal(result.actions.length, 1);
  assert.equal(result.actions[0].type, 'start');
  assert.equal(result.actions[0].lane, 'worker-rx580');
});
