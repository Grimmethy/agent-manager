'use strict';

const { test, after } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { escalateUnresolvedTask } = require('./capability-routing.js');
const { escalationAuditPath } = require('./developer-case-log.js');
const { DEVELOPER_CHAIN } = require('./developer-escalation.js');

const ENV = 'AGENT_MANAGER_DEVELOPER_CASES';
const dirs = [];

after(() => {
  for (const d of dirs) fs.rmSync(d, { recursive: true, force: true });
});

function tmpDir() {
  const d = fs.mkdtempSync(path.join(os.tmpdir(), 'dev-esc-'));
  dirs.push(d);
  return d;
}

// The case-log switch is on by default; run with it unset.
function withSwitchOn(fn) {
  const prev = process.env[ENV];
  delete process.env[ENV];
  try { return fn(); } finally {
    if (prev !== undefined) process.env[ENV] = prev;
  }
}

function readAudit(dir) {
  const file = escalationAuditPath(dir);
  if (!fs.existsSync(file)) return [];
  return fs.readFileSync(file, 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l));
}

test('the chain is sonnet-developer, opus-developer, dev-manager, ceo', () => {
  assert.deepEqual(DEVELOPER_CHAIN, ['sonnet-developer', 'opus-developer', 'dev-manager', 'ceo']);
});

test('full chain: each level receives every earlier finding; when no level resolves, ceo ends failed with chain-exhausted', () => {
  const dir = tmpDir();
  const task = { id: 'HUB9001', cutSmaller: true };
  const findings = [];
  const steps = [
    ['sonnet-developer', 'opus-developer', [], 'f-sonnet'],
    ['opus-developer', 'dev-manager', ['f-sonnet'], 'f-opus'],
    ['dev-manager', 'ceo', ['f-sonnet', 'f-opus'], 'f-dev-manager'],
  ];
  withSwitchOn(() => {
    for (const [level, next, seen, finding] of steps) {
      const r = escalateUnresolvedTask(task, level, findings, { pipelineDir: dir });
      assert.equal(r.state, 'escalate', level);
      assert.equal(r.next, next);
      assert.deepEqual(r.findings, seen, `${level} receives all earlier findings`);
      findings.push(finding);
    }
    const last = escalateUnresolvedTask(task, 'ceo', findings, { pipelineDir: dir });
    assert.equal(last.state, 'failed');
    assert.equal(last.reason, 'chain-exhausted');
    assert.deepEqual(last.findings, ['f-sonnet', 'f-opus', 'f-dev-manager']);
  });
  assert.equal(task.escalated, true, 'the unresolved task is marked escalated');
  assert.deepEqual(
    readAudit(dir).map((r) => [r.level, r.outcome]),
    [['sonnet-developer', 'escalate'], ['opus-developer', 'escalate'], ['dev-manager', 'escalate'], ['ceo', 'failed']],
  );
});

test('a task without cutSmaller gets cut-smaller, is not marked escalated, and its record has caseToShrink true', () => {
  const dir = tmpDir();
  const task = { id: 'HUB9002' };
  const r = withSwitchOn(() => escalateUnresolvedTask(task, 'sonnet-developer', ['f1'], { pipelineDir: dir }));
  assert.equal(r.state, 'cut-smaller');
  assert.equal(task.escalated, undefined);
  const records = readAudit(dir);
  assert.equal(records.length, 1);
  assert.equal(records[0].outcome, 'cut-smaller');
  assert.equal(records[0].caseToShrink, true);
  assert.deepEqual(records[0].findings, ['f1']);
});

test('each step record holds taskId, level, findings, outcome and caseToShrink (false for escalate)', () => {
  const dir = tmpDir();
  const task = { id: 'HUB9003', cutSmaller: true };
  withSwitchOn(() => escalateUnresolvedTask(task, 'opus-developer', ['a'], { pipelineDir: dir }));
  const [rec] = readAudit(dir);
  assert.deepEqual(Object.keys(rec).sort(), ['at', 'caseToShrink', 'findings', 'level', 'outcome', 'taskId']);
  assert.equal(rec.taskId, 'HUB9003');
  assert.equal(rec.level, 'opus-developer');
  assert.deepEqual(rec.findings, ['a']);
  assert.equal(rec.outcome, 'escalate');
  assert.equal(rec.caseToShrink, false);
});

test('the hook returns at once, sets no timer and changes no task field except escalated', () => {
  const dir = tmpDir();
  const task = { id: 'HUB9004', cutSmaller: true, notes: ['kept'] };
  const before = JSON.parse(JSON.stringify(task));
  const calls = { setTimeout: 0, setInterval: 0 };
  const origTimeout = global.setTimeout;
  const origInterval = global.setInterval;
  let r;
  global.setTimeout = (...args) => { calls.setTimeout += 1; return origTimeout(...args); };
  global.setInterval = (...args) => { calls.setInterval += 1; return origInterval(...args); };
  try {
    r = withSwitchOn(() => escalateUnresolvedTask(task, 'sonnet-developer', [], { pipelineDir: dir }));
  } finally {
    global.setTimeout = origTimeout;
    global.setInterval = origInterval;
  }
  assert.equal(typeof r.then, 'undefined', 'returns a plain result, not a promise');
  assert.equal(r.state, 'escalate');
  assert.equal(calls.setTimeout, 0);
  assert.equal(calls.setInterval, 0);
  const changed = Object.keys({ ...before, ...task }).filter((k) => JSON.stringify(before[k]) !== JSON.stringify(task[k]));
  assert.deepEqual(changed, ['escalated']);
  assert.equal(task.escalated, true);
});
