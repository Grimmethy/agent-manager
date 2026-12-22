'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');

const { should_skip_plan, log_skip_event, maybeRunPlanStage } = require('./adhoc-repoint-gate.js');
const { readCounters } = require('./job-type-counters.js');

function repointTask() {
  return {
    id: 'T-repoint',
    source: 'adhoc',
    promptContext: {
      rawText: 'In config.yaml, replace from "3" to "5".',
      acceptanceCriteria: ['config.yaml contains "5"'],
      file: 'config.yaml',
    },
    history: [],
  };
}

function behavioralTask() {
  return {
    id: 'T-behavioral',
    source: 'adhoc',
    promptContext: {
      rawText: 'Add a retry loop to the fetch helper so it handles timeouts.',
      acceptanceCriteria: ['fetch helper retries on timeout'],
      file: 'src/fetch.js',
    },
    history: [],
  };
}

function tempCountersPath() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'repoint-gate-'));
  return path.join(dir, 'counters.json');
}

test('behavioral task: planFn runs, nothing is skipped, no plan_skipped history entry', () => {
  const task = behavioralTask();
  let calls = 0;
  const planFn = () => { calls += 1; return { blocked: false, stub: true }; };
  const result = maybeRunPlanStage(task, { planFn, countersPath: tempCountersPath() });
  assert.equal(calls, 1);
  assert.notEqual(result, null, 'planFn result returned, so the plan stage was not skipped');
  assert.deepEqual(result, { blocked: false, stub: true });
  assert.equal(task.history.filter((e) => e.stage === 'plan_skipped').length, 0);
});

test('pure string swap: planFn not called, plan skipped, plan_skipped detail recorded', () => {
  const task = repointTask();
  let calls = 0;
  const planFn = () => { calls += 1; return { blocked: false }; };
  const result = maybeRunPlanStage(task, { planFn, countersPath: tempCountersPath() });
  assert.equal(calls, 0);
  assert.equal(result, null, 'null means the plan stage was skipped');
  const entries = task.history.filter((e) => e.stage === 'plan_skipped');
  assert.equal(entries.length, 1);
  const detail = JSON.parse(entries[0].detail);
  assert.equal(detail.reason, 'adhoc_repoint_gate');
  assert.equal(detail.matchedFrom, '3');
  assert.equal(detail.matchedTo, '5');
  assert.equal(detail.targetFile, 'config.yaml');
});

test('counter: plan_skips_adhoc_repoint increases by 1 after log_skip_event', () => {
  const countersPath = tempCountersPath();
  const task = repointTask();
  const decision = should_skip_plan(task);
  assert.equal(decision.skip, true);
  assert.equal(readCounters(countersPath).plan_skips_adhoc_repoint || 0, 0);
  log_skip_event(task, decision, { countersPath });
  assert.equal(readCounters(countersPath).plan_skips_adhoc_repoint, 1);
});
