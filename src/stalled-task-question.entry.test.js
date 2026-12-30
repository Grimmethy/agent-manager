'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const queueEvents = require('./queue-events.js');
const { start } = require('./stalled-task-question.js');

const STATE_ENV = 'AGENT_MANAGER_CRITICAL_STATE_DIR';
const FOLDERS = ['adhoc', 'pending', 'blocked', 'needs-clarification', 'review', 'approved', 'coordinating', 'done', 'questions'];

// A temp pipeline with its own critical-state folder. The env var is restored and the folder removed afterwards.
function sandbox(body) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'stq-entry-'));
  const stateDir = path.join(dir, 'critical');
  fs.mkdirSync(stateDir, { recursive: true });
  fs.mkdirSync(path.join(dir, 'queue-events'), { recursive: true });
  for (const f of FOLDERS) fs.mkdirSync(path.join(dir, 'queue', f), { recursive: true });
  const prior = process.env[STATE_ENV];
  process.env[STATE_ENV] = stateDir;
  try { return body(dir, stateDir); } finally {
    if (prior === undefined) delete process.env[STATE_ENV]; else process.env[STATE_ENV] = prior;
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

function putTask(dir, folder, rec) {
  fs.writeFileSync(path.join(dir, 'queue', folder, `${rec.id}.json`), JSON.stringify(rec));
}

function putCritical(stateDir, ids) {
  const items = ids.map((id) => ({ type: 'task', id, setAt: null, setBy: 'operator-ui', project: null }));
  fs.writeFileSync(path.join(stateDir, 'critical-state.json'), JSON.stringify({ ...items[0], items }));
}

// One pass over the pipeline's events, then stop the watchers. No real watch is set up.
function runOnce(dir) {
  const s = start({
    projects: [{ pipelineDir: dir }],
    homeDir: dir,
    watch: () => ({ close() {}, on() {} }),
    log: () => {},
  });
  s.stop();
}

// The question records filed in this pipeline whose title starts with prefix.
function questionsTitled(dir, prefix) {
  const out = [];
  for (const f of ['pending', 'questions', 'done']) {
    const d = path.join(dir, 'queue', f);
    for (const n of fs.readdirSync(d)) {
      if (!n.startsWith('question-') || !n.endsWith('.json')) continue;
      const rec = JSON.parse(fs.readFileSync(path.join(d, n), 'utf8'));
      if (String(rec.title || '').startsWith(prefix)) out.push(rec);
    }
  }
  return out;
}

test('a stalled critical task with a featureSlug files its question with that entry and the dev manager as holder', () => sandbox((dir, stateDir) => {
  putTask(dir, 'blocked', { id: 'T1', title: 'Build it', featureSlug: 'alpha-feature', promptContext: { rawText: 'work' }, history: [] });
  putCritical(stateDir, ['T1']);
  queueEvents.append(dir, { type: 'task_stalled', taskId: 'T1', project: dir, stage: 'blocked', reason: 'stuck', since: null });
  runOnce(dir);
  const found = questionsTitled(dir, 'Stalled critical task: Build it');
  assert.equal(found.length, 1);
  assert.equal(found[0].question.entry, 'alpha-feature');
  assert.equal(found[0].question.holder, 'dev-manager');
}));

test('a needs-work verdict on a critical task with a featureSlug files its verdict question with that entry and the dev manager as holder', () => sandbox((dir, stateDir) => {
  putTask(dir, 'review', { id: 'T2', title: 'Ship it', featureSlug: 'beta-feature', promptContext: { rawText: 'work' }, history: [] });
  putCritical(stateDir, ['T2']);
  queueEvents.append(dir, { type: 'verdict_recorded', taskId: 'T2', branch: 'agent/T2', sha: 'abc123', verdict: 'needs-work', source: 'reviewer', reason: 'fails tests' });
  runOnce(dir);
  const found = questionsTitled(dir, 'Verdict on critical task: Ship it');
  assert.equal(found.length, 1);
  assert.equal(found[0].question.entry, 'beta-feature');
  assert.equal(found[0].question.holder, 'dev-manager');
}));
