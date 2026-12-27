'use strict';
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawnSync } = require('node:child_process');
const { act } = require('./manager-act.js');
const { actionRoutes } = require('../src/manager-action-routes.js');
const question = require('../src/question.js');

// Real records in a temporary pipeline folder, the real checks, routes and question filing; only the dashboard call is a stand-in.
function world(t, { state = 'blocked', record = {} } = {}) {
  const pipelineDir = fs.mkdtempSync(path.join(os.tmpdir(), 'manager-act-'));
  t.after(() => fs.rmSync(pipelineDir, { recursive: true, force: true }));
  const file = path.join(pipelineDir, 'queue', state, 'T-1.json');
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, JSON.stringify({ id: 'T-1', title: 'T', promptContext: { rawText: 'do it' }, history: [{ stage: 'old' }], ...record }));
  const calls = [];
  const asked = [];
  const deps = {
    projects: [{ repoRoot: '/none', pipelineDir: path.join(pipelineDir, 'other') }, { repoRoot: '/repo', pipelineDir }],
    actionRoutes: (o) => actionRoutes({ ...o, request: async (method, url, body) => { calls.push({ url, body }); return { status: 200, json: { ok: true } }; } }),
    fileQuestion: (q) => { const r = question.fileQuestion(q, { pipelineDir }); asked.push(r); return r; },
  };
  return { deps, calls, asked, go: (over) => act({ taskId: 'T-1', action: 'correction', by: 'dev-manager', reason: 'the path was wrong', text: 'use src/a.js', ...over }, deps), history: () => JSON.parse(fs.readFileSync(file, 'utf8')).history };
}

test('each role can act: the dashboard route is called and the task records who did it and why', async (t) => {
  for (const by of ['developer', 'dev-manager', 'ceo']) {
    const w = world(t);
    const out = await w.go({ by });
    assert.strictEqual(out.code, 0, out.say);
    assert.deepStrictEqual(w.calls, [{ url: '/api/task/blocked/T-1/requeue', body: { project: '/repo', feedback: 'use src/a.js', causeFixed: 'the path was wrong' } }]);
    assert.deepStrictEqual(w.history().map((h) => h.stage), ['old', 'manager-action']);
    assert.strictEqual(w.history()[1].detail, `${by}: correction: the path was wrong`);
    assert.strictEqual(w.asked.length, 0);
  }
});

test('merge, discard, archive and the critical list are refused, stay on the case and go one step up', async (t) => {
  for (const action of ['merge', 'discard', 'archive', 'add-critical', 'clear-critical', 'switch-lane-on', 'made-up']) {
    const w = world(t);
    const out = await w.go({ action });
    assert.strictEqual(out.code, 1);
    assert.match(out.say, /^Refused: .*It went up to ceo\.$/);
    assert.strictEqual(w.calls.length, 0);
    assert.strictEqual(w.history()[1].stage, 'manager-action-refused');
    assert.deepStrictEqual([w.asked[0].question.fromRole, w.asked[0].question.holder, w.asked[0].question.stalledTask.id], ['dev-manager', 'ceo', 'T-1']);
    assert.match(w.asked[0].promptContext.rawText, /the path was wrong/);
  }
  const w = world(t);
  await w.go({ action: 'merge', by: 'ceo' });
  assert.strictEqual(w.asked[0].question.holder, 'owner');
});

test('the task as it is now is what the checks see: premium already set, and an owner-only question', async (t) => {
  const premium = world(t, { record: { premiumPriority: true } });
  assert.match((await premium.go({ action: 'premium' })).say, /premium is already set/);
  const money = world(t, { record: { question: { kind: 'money' } } });
  assert.match((await money.go()).say, /owner-only:money/);
  assert.strictEqual(premium.calls.length + money.calls.length, 0);
});

test('a task that moved on gets nothing sent and no question', async (t) => {
  const w = world(t, { state: 'review' });
  assert.match((await w.go()).say, /Nothing was sent: the task is now in review/);
  assert.strictEqual(w.calls.length + w.asked.length, 0);
});

test('input that cannot be used changes nothing: the owner is not a role, a missing reason, an unknown task', async (t) => {
  const w = world(t);
  for (const over of [{ by: 'owner' }, { by: 'reviewer' }, { reason: ' ' }, { taskId: 'T-2' }]) assert.strictEqual((await w.go(over)).code, 2);
  assert.strictEqual(w.calls.length + w.asked.length, 0);
  assert.strictEqual(w.history().length, 1);
});

test('when the question cannot be filed the refusal is still said', async (t) => {
  const w = world(t);
  w.deps.fileQuestion = () => { throw new Error('disk full'); };
  const out = await w.go({ action: 'merge' });
  assert.strictEqual(out.code, 1);
  assert.match(out.say, /Refused: .*could not be sent up: disk full/);
});

test('the command itself: input that is not JSON ends with code 2 and one JSON line', () => {
  const r = spawnSync(process.execPath, [path.join(__dirname, 'manager-act.js')], { input: 'words', encoding: 'utf8' });
  assert.strictEqual(r.status, 2);
  assert.strictEqual(JSON.parse(r.stdout).say, 'taskId is required.');
});
