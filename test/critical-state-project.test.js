'use strict';
require('../src/test-tmp-cleanup');   // removes the temp folders this file makes (src/test-tmp-cleanup.js)

// FF-6: the critical slot records the registered project that holds the critical task, once, at set time (or once at read for an old slot).

const { test } = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
// The verifier, checker and merger run tests with agent-manager.env: the real machine-wide critical list must never be read, written or cleared here.
delete process.env.AGENT_MANAGER_CRITICAL_STATE_DIR;

const root = fs.mkdtempSync(path.join(os.tmpdir(), 'critical-project-'));
const homePipe = path.join(root, 'home', 'pipeline');
const otherRepo = path.join(root, 'other');
const otherPipe = path.join(otherRepo, 'pipeline');
const instances = path.join(root, 'instances');

for (const d of [path.join(homePipe, 'queue', 'pending'), path.join(otherPipe, 'queue', 'pending'), instances]) fs.mkdirSync(d, { recursive: true });
fs.writeFileSync(path.join(otherPipe, 'queue', 'pending', 'T-CRIT.json'), JSON.stringify({ id: 'T-CRIT' }));
const projectsFile = path.join(root, 'projects.json');
fs.writeFileSync(projectsFile, JSON.stringify([
  { label: 'home', repoRoot: path.join(root, 'home'), pipelineDir: homePipe },
  { label: 'other', repoRoot: otherRepo, pipelineDir: otherPipe },
]));
process.env.AGENT_MANAGER_PROJECTS_PATH = projectsFile;
process.env.AGENT_MANAGER_INSTANCES_DIR = instances;

const cs = require('../src/critical-state.js');
const slotFile = cs._statePath(homePipe);

function reset() { try { fs.unlinkSync(slotFile); } catch { /* none */ } }

test('setCritical stores the project that holds the task', () => {
  reset();
  const r = cs.setCritical({ type: 'task', id: 'T-CRIT', setBy: 'operator-ui' }, homePipe);
  assert.strictEqual(r.ok, true);
  assert.strictEqual(JSON.parse(fs.readFileSync(slotFile, 'utf8')).project, otherRepo);
  assert.strictEqual(cs.readCritical(homePipe).project, otherRepo);
});

test('an old slot with no project key is looked up once and written back', () => {
  reset();
  fs.writeFileSync(slotFile, JSON.stringify({ type: 'task', id: 'T-CRIT', setAt: null, setBy: null }));
  assert.strictEqual(cs.readCritical(homePipe).project, otherRepo);
  assert.strictEqual(JSON.parse(fs.readFileSync(slotFile, 'utf8')).project, otherRepo);
});

test('a null project is a resolved answer and is not rescanned', () => {
  reset();
  fs.writeFileSync(slotFile, JSON.stringify({ type: 'task', id: 'T-CRIT', setAt: null, setBy: null, project: null }));
  // the task now exists in the other project, but the null answer must stand
  fs.writeFileSync(path.join(otherPipe, 'queue', 'pending', 'T-CRIT.json'), '{}');
  assert.strictEqual(cs.readCritical(homePipe).project, null);
});

test('an empty slot reads as nothing critical', () => {
  reset();
  assert.strictEqual(cs.readCritical(homePipe), null);
});

process.on('exit', () => { try { fs.rmSync(root, { recursive: true, force: true }); } catch { /* best-effort */ } });
