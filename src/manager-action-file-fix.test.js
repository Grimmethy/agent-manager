'use strict';

const { test } = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { actionRoutes } = require('./manager-action-routes.js');

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'ff47-'));
process.on('exit', () => fs.rmSync(tmp, { recursive: true, force: true }));
const domainsPath = path.join(tmp, 'task-domains.json');
fs.writeFileSync(domainsPath, JSON.stringify({ adhoc: {} }));
const queue = { pipelineDir: tmp, domainsPath };

const fix = {
  seen: 'the gate hangs', cost: 'FF-99 stalled', wanted: 'a timeout', check: 'run the gate',
  repo: 'agent-manager', title: 'Fix the gate', where: 'src/gate.js', keys: ['gate', 'hang'],
};
const task = { id: 'FF-99' };

// A fake gate: records every call and returns the given answer (or throws it).
function fakeGate(answer, calls) {
  return (bin, cmd, json) => {
    calls.push({ cmd, payload: JSON.parse(json) });
    if (answer instanceof Error) throw answer;
    return answer;
  };
}

function fakeFileTask(filed) {
  return (input, opts) => {
    filed.push({ input, opts });
    return { record: { id: 'ADHOC-1' }, filePath: '/unused' };
  };
}

function routesWith({ gateAnswer, calls, filed, ownerQueue = queue, draft = fix }) {
  return actionRoutes({
    project: 'agent-manager', pipelineDir: tmp, fix: draft, ownerQueue,
    gate: fakeGate(gateAnswer, calls), fileTask: fakeFileTask(filed),
  });
}

test('a new fault files one premium red task that names the blocked task', async () => {
  const calls = [];
  const filed = [];
  const routes = routesWith({ gateAnswer: { action: 'file', fingerprint: 'fp1', closest: null }, calls, filed });
  const result = await routes['file-fix'](task, { reason: 'stalled', by: 'dev' });
  assert.equal(result.ok, true);
  assert.equal(result.taskId, 'ADHOC-1');
  assert.equal(filed.length, 1);
  const { input } = filed[0];
  assert.deepEqual(input.blocks, ['FF-99']);
  assert.equal(input.severity, 'red');
  assert.equal(input.premiumPriority, true);
  assert.equal(input.kind, 'friction');
  assert.equal(input.domain, 'adhoc');
  assert.match(input.promptContext.rawText, /FF-99/);
  assert.match(input.promptContext.rawText, /SEEN: the gate hangs/);
  assert.deepEqual(calls.map((c) => c.cmd), ['check', 'filed']);
  assert.equal(calls[1].payload.fingerprint, 'fp1');
  assert.equal(calls[1].payload.taskId, 'ADHOC-1');
});

test('a known fault files nothing and returns the sighting', async () => {
  const calls = [];
  const filed = [];
  const routes = routesWith({ gateAnswer: { action: 'sighted', taskId: 'ADHOC-7' }, calls, filed });
  const result = await routes['file-fix'](task, { reason: 'stalled', by: 'dev' });
  assert.deepEqual(result, { ok: true, sighted: 'ADHOC-7' });
  assert.equal(filed.length, 0);
  assert.equal(calls.length, 1);
  assert.deepEqual(calls.map((c) => c.cmd), ['check']);
  const p = calls[0].payload;
  assert.equal(p.by, 'dev');
  assert.equal(p.whatSeen, 'the gate hangs');
  assert.equal(p.where, 'src/gate.js');
  assert.deepEqual(p.keys, ['gate', 'hang']);
  assert.equal(p.blocksWork, true);
  assert.equal('dry' in p, false);
});

test('a search that throws files nothing and returns the draft', async () => {
  const calls = [];
  const filed = [];
  const routes = routesWith({ gateAnswer: new Error('timed out'), calls, filed });
  const result = await routes['file-fix'](task, { reason: 'stalled', by: 'dev' });
  assert.equal(result.ok, false);
  assert.equal(filed.length, 0);
  for (const k of ['title', 'seen', 'cost', 'wanted', 'check', 'repo']) assert.ok(result.draft[k], k);
  assert.match(result.reason, /did not answer/);
});

test('a search that returns an error object files nothing', async () => {
  const calls = [];
  const filed = [];
  const routes = routesWith({ gateAnswer: { error: 'boom' }, calls, filed });
  const result = await routes['file-fix'](task, { reason: 'stalled', by: 'dev' });
  assert.equal(result.ok, false);
  assert.equal(filed.length, 0);
  assert.equal(result.draft.title, 'Fix the gate');
});

test('a draft missing a field is refused before any search', async () => {
  const calls = [];
  const filed = [];
  const routes = routesWith({ gateAnswer: { action: 'file', fingerprint: 'fp' }, calls, filed, draft: { ...fix, cost: '' } });
  const result = await routes['file-fix'](task, { reason: 'stalled', by: 'dev' });
  assert.equal(result.ok, false);
  assert.match(result.reason, /fix\.cost is required/);
  assert.equal(calls.length, 0);
  assert.equal(filed.length, 0);
});

test('a repo with no owning queue files nothing', async () => {
  const calls = [];
  const filed = [];
  const routes = actionRoutes({
    project: '/elsewhere/other-repo', pipelineDir: tmp, fix,
    gate: fakeGate({ action: 'file', fingerprint: 'fp' }, calls), fileTask: fakeFileTask(filed), projects: () => [],
  });
  const result = await routes['file-fix'](task, { reason: 'stalled', by: 'dev' });
  assert.equal(result.ok, false);
  assert.match(result.reason, /no registered queue owns repo/);
  assert.equal(filed.length, 0);
  assert.equal(calls.length, 0);
  assert.equal(result.draft.title, 'Fix the gate');
});

test('a fault in another registered repo is filed with that repo pipelineDir and domainsPath', async () => {
  const opsPipe = path.join(tmp, 'ops-pipeline');
  fs.mkdirSync(opsPipe, { recursive: true });
  const opsDomains = path.join(opsPipe, 'task-domains.json');
  fs.writeFileSync(opsDomains, JSON.stringify({ adhoc: {} }));
  const calls = [];
  const filed = [];
  const projects = () => [{ label: 'ops', repoRoot: path.join(tmp, 'ops-repo'), pipelineDir: opsPipe, domainsPath: opsDomains }];
  const routes = actionRoutes({
    project: 'agent-manager', pipelineDir: tmp, fix: { ...fix, repo: 'ops-repo' }, projects,
    gate: fakeGate({ action: 'file', fingerprint: 'fp2' }, calls), fileTask: fakeFileTask(filed),
  });
  const result = await routes['file-fix'](task, { reason: 'stalled', by: 'dev' });
  assert.equal(result.ok, true);
  assert.equal(filed.length, 1);
  assert.equal(filed[0].opts.pipelineDir, opsPipe);
  assert.equal(filed[0].opts.domainsPath, opsDomains);
  assert.deepEqual(calls.map((c) => c.cmd), ['check', 'filed']);
});
