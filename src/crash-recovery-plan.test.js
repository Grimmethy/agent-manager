'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { planRecovery } = require('./crash-recovery-plan.js');

const RUNNING = { state: 'running', path: 'pipeline-intent.json', includeApply: false, skipPush: false };

function intentIn(state) {
  return { ...RUNNING, state };
}

// A healthy observed state: nothing to do.
function obs(over = {}) {
  return {
    lanAddressUp: true,
    dashboardActive: true,
    dashboardAnswers: true,
    intent: RUNNING,
    pipelineRunning: true,
    forgeModeMarker: false,
    pipelinePausedMarker: false,
    registryListening: true,
    tailscaleHas100Address: true,
    gpuBrokerMarkerPresent: false,
    gpuBrokerRunning: false,
    drainTriggers: [],
    ...over,
  };
}

function names(plan) {
  return plan.actions.map((a) => a.action);
}

function skippedFor(plan, what) {
  return plan.skipped.filter((s) => s.what === what);
}

// Pretend the actions in a plan were carried out, so the next pass sees the new state.
function applyPlan(o, plan) {
  const ran = new Set(plan.actions.map((a) => a.action));
  const next = { ...o, drainTriggers: o.drainTriggers.filter((n) => !ran.has(`run trigger ${n} once`)) };
  for (const { action } of plan.actions) {
    if (action === 'start dashboard' || action === 'restart dashboard') {
      next.dashboardActive = true;
      next.dashboardAnswers = true;
    } else if (action === 'resume pipeline') next.pipelineRunning = true;
    else if (action === 'start registry') next.registryListening = true;
    else if (action === 'ensure tailscaled up') next.tailscaleHas100Address = true;
    else if (action === 'ensure gpu-broker started') next.gpuBrokerRunning = true;
  }
  return next;
}

test('a healthy system plans nothing', () => {
  const plan = planRecovery(obs());
  assert.deepEqual(plan.actions, []);
});

test('a dashboard that is not active is started', () => {
  const plan = planRecovery(obs({ dashboardActive: false, dashboardAnswers: false, pipelineRunning: false }));
  assert.deepEqual(names(plan), ['start dashboard']);
});

test('a dashboard that is active but not answering is restarted', () => {
  const plan = planRecovery(obs({ dashboardAnswers: false }));
  assert.deepEqual(names(plan), ['restart dashboard']);
});

test('the dashboard gate: nothing after the dashboard is planned until it answers', () => {
  const plan = planRecovery(obs({
    dashboardActive: false,
    dashboardAnswers: false,
    pipelineRunning: false,
    registryListening: false,
    tailscaleHas100Address: false,
    gpuBrokerMarkerPresent: true,
    drainTriggers: ['checker'],
  }));
  assert.deepEqual(names(plan), ['start dashboard']);
  for (const what of ['pipeline', 'registry', 'tailscaled', 'gpu-broker', 'drain triggers']) {
    const s = skippedFor(plan, what);
    assert.equal(s.length, 1, what);
    assert.match(s[0].reason, /waiting for dashboard to answer/);
  }
});

test('the pipeline resumes when it was running and is now down', () => {
  const plan = planRecovery(obs({ pipelineRunning: false }));
  assert.deepEqual(names(plan), ['resume pipeline']);
});

test('no intent recorded means the pipeline is not resumed', () => {
  const plan = planRecovery(obs({ intent: null, pipelineRunning: false }));
  assert.equal(names(plan).includes('resume pipeline'), false);
  const s = skippedFor(plan, 'pipeline');
  assert.equal(s.length, 1);
  assert.match(s[0].reason, /no intent recorded/);
});

test('a pipeline stopped on purpose is not started', () => {
  const plan = planRecovery(obs({ intent: intentIn('stopped'), pipelineRunning: false }));
  assert.deepEqual(plan.actions, []);
  const s = skippedFor(plan, 'pipeline');
  assert.equal(s.length, 1);
  assert.match(s[0].reason, /stopped on purpose/);
});

test('a paused pipeline is not started', () => {
  const plan = planRecovery(obs({ intent: intentIn('paused'), pipelineRunning: false }));
  assert.deepEqual(plan.actions, []);
  const s = skippedFor(plan, 'pipeline');
  assert.equal(s.length, 1);
  assert.match(s[0].reason, /paused/);
});

test('a forge-mode marker blocks the resume', () => {
  const plan = planRecovery(obs({ pipelineRunning: false, forgeModeMarker: true }));
  assert.equal(names(plan).includes('resume pipeline'), false);
  const s = skippedFor(plan, 'pipeline');
  assert.equal(s.length, 1);
  assert.match(s[0].reason, /forge-mode/);
});

test('a pipeline-paused marker blocks the resume', () => {
  const plan = planRecovery(obs({ pipelineRunning: false, pipelinePausedMarker: true }));
  assert.equal(names(plan).includes('resume pipeline'), false);
  const s = skippedFor(plan, 'pipeline');
  assert.equal(s.length, 1);
  assert.match(s[0].reason, /pipeline-paused/);
});

test('a running pipeline that is already up is left alone', () => {
  const plan = planRecovery(obs({ pipelineRunning: true }));
  assert.deepEqual(plan.actions, []);
  assert.equal(skippedFor(plan, 'pipeline').length, 0);
});

test('the registry is started when it is not listening and the LAN is up', () => {
  const plan = planRecovery(obs({ registryListening: false }));
  assert.deepEqual(names(plan), ['start registry']);
});

test('the LAN-down case: the registry is deferred with a reason, not started', () => {
  const down = planRecovery(obs({ lanAddressUp: false, registryListening: false }));
  assert.equal(names(down).includes('start registry'), false);
  const s = skippedFor(down, 'registry');
  assert.equal(s.length, 1);
  assert.match(s[0].reason, /LAN address down/);
});

test('the LAN-down case: a LAN address that appears late starts the registry', () => {
  const up = planRecovery(obs({ lanAddressUp: true, registryListening: false }));
  assert.deepEqual(names(up), ['start registry']);
});

test('tailscaled is brought up when there is no 100.x address', () => {
  const plan = planRecovery(obs({ tailscaleHas100Address: false }));
  assert.deepEqual(names(plan), ['ensure tailscaled up']);
});

test('the gpu-broker is started when its marker is present and it is down', () => {
  const plan = planRecovery(obs({ gpuBrokerMarkerPresent: true, gpuBrokerRunning: false }));
  assert.deepEqual(names(plan), ['ensure gpu-broker started']);
});

test('the gpu-broker is skipped when its marker is absent', () => {
  const plan = planRecovery(obs({ gpuBrokerMarkerPresent: false, gpuBrokerRunning: false }));
  assert.deepEqual(plan.actions, []);
  const s = skippedFor(plan, 'gpu-broker');
  assert.equal(s.length, 1);
  assert.match(s[0].reason, /no marker/);
});

test('the gpu-broker is left alone when its marker is present and it is running', () => {
  const plan = planRecovery(obs({ gpuBrokerMarkerPresent: true, gpuBrokerRunning: true }));
  assert.deepEqual(plan.actions, []);
  assert.equal(skippedFor(plan, 'gpu-broker').length, 0);
});

test('drain triggers run once each after the pipeline is resumed', () => {
  const plan = planRecovery(obs({ pipelineRunning: false, drainTriggers: ['checker', 'merger'] }));
  assert.deepEqual(names(plan), ['resume pipeline', 'run trigger checker once', 'run trigger merger once']);
});

test('drain triggers run when the pipeline is already running', () => {
  const plan = planRecovery(obs({ pipelineRunning: true, drainTriggers: ['checker'] }));
  assert.deepEqual(names(plan), ['run trigger checker once']);
});

test('drain triggers wait when the pipeline is stopped', () => {
  const plan = planRecovery(obs({ intent: intentIn('stopped'), pipelineRunning: false, drainTriggers: ['checker'] }));
  assert.deepEqual(plan.actions, []);
  const s = skippedFor(plan, 'drain triggers');
  assert.equal(s.length, 1);
});

test('after the dashboard, actions run in order: pipeline, registry, tailscaled, gpu-broker, drains', () => {
  const plan = planRecovery(obs({
    dashboardActive: true,
    dashboardAnswers: true,
    pipelineRunning: false,
    registryListening: false,
    tailscaleHas100Address: false,
    gpuBrokerMarkerPresent: true,
    gpuBrokerRunning: false,
    drainTriggers: ['checker', 'merger'],
  }));
  assert.deepEqual(names(plan), [
    'resume pipeline',
    'start registry',
    'ensure tailscaled up',
    'ensure gpu-broker started',
    'run trigger checker once',
    'run trigger merger once',
  ]);
});

test('idempotence: a second call on the state the first plan produces is empty', () => {
  const o = obs({
    pipelineRunning: false,
    registryListening: false,
    tailscaleHas100Address: false,
    gpuBrokerMarkerPresent: true,
    gpuBrokerRunning: false,
    drainTriggers: ['checker'],
  });
  const first = planRecovery(o);
  assert.notDeepEqual(first.actions, []);
  const second = planRecovery(applyPlan(o, first));
  assert.deepEqual(second.actions, []);
});

test('convergence: repeated passes from a dead dashboard reach an empty plan', () => {
  let s = obs({
    dashboardActive: false,
    dashboardAnswers: false,
    pipelineRunning: false,
    registryListening: false,
    tailscaleHas100Address: false,
    gpuBrokerMarkerPresent: true,
    drainTriggers: ['checker'],
  });
  const seen = [];
  for (let i = 0; i < 5; i += 1) {
    const p = planRecovery(s);
    seen.push(names(p));
    if (p.actions.length === 0) break;
    s = applyPlan(s, p);
  }
  assert.deepEqual(seen, [
    ['start dashboard'],
    ['resume pipeline', 'start registry', 'ensure tailscaled up', 'ensure gpu-broker started', 'run trigger checker once'],
    [],
  ]);
});

test('purity: the same input gives the same output and the input is not mutated', () => {
  const input = obs({ pipelineRunning: false, drainTriggers: ['checker'] });
  const snapshot = JSON.stringify(input);
  const a = planRecovery(input);
  const b = planRecovery(input);
  assert.deepEqual(a, b);
  assert.equal(JSON.stringify(input), snapshot);
});

test('missing fields fail safe: nothing is resumed when observed is empty or undefined', () => {
  for (const input of [{}, undefined]) {
    const plan = planRecovery(input);
    assert.equal(names(plan).includes('resume pipeline'), false);
    assert.deepEqual(names(plan), ['start dashboard']);
  }
});
