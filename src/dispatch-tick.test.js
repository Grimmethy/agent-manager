'use strict';

// Tests for src/dispatch-tick.js (FF-12). Every CLI run points AGENT_MANAGER_DISPATCH_QUEUE and AGENT_MANAGER_PROJECTS_PATH at temp files:
// the live ~/.local/state queue and projects.json are never read or written.
// Run: node --test src/dispatch-tick.test.js

const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawnSync } = require('child_process');
const { pipelineFor, waitingStage } = require('./dispatch-tick.js');

const CLI = path.join(__dirname, 'dispatch-tick.js');

function tmp() { return fs.mkdtempSync(path.join(os.tmpdir(), 'dispatch-tick-test-')); }

function run(args, env) {
  return spawnSync(process.execPath, [CLI, ...args], { encoding: 'utf8', env: { ...process.env, ...env } });
}

test('pipelineFor: the entry\'s project (a repoRoot) maps to that registered project\'s pipelineDir', () => {
  const projects = [{ repoRoot: '/r/a', pipelineDir: '/p/a' }, { repoRoot: '/r/b', pipelineDir: '/p/b' }];
  assert.equal(pipelineFor({ taskId: 't', project: '/r/b' }, projects), '/p/b');
  assert.equal(pipelineFor({ taskId: 't', project: '/r/a' }, projects), '/p/a');
});

test('pipelineFor: a symlinked repoRoot matches its real path (projects.json lists agent-manager under two paths)', () => {
  const dir = tmp();
  fs.mkdirSync(path.join(dir, 'real'));
  fs.symlinkSync(path.join(dir, 'real'), path.join(dir, 'link'));
  assert.equal(pipelineFor({ project: path.join(dir, 'link') }, [{ repoRoot: path.join(dir, 'real'), pipelineDir: '/p/real' }]), '/p/real');
});

test('pipelineFor: an unregistered project, a missing project, or no project list gives null', () => {
  const projects = [{ repoRoot: '/r/a', pipelineDir: '/p/a' }];
  assert.equal(pipelineFor({ project: '/r/zzz' }, projects), null);
  assert.equal(pipelineFor({ taskId: 't' }, projects), null);
  assert.equal(pipelineFor(null, projects), null);
  assert.equal(pipelineFor({ project: '/r/a' }, null), null);
  assert.equal(pipelineFor({ project: '/r/a' }, [{ repoRoot: '/r/a' }]), null, 'a project with no pipelineDir is not a place to work');
});

test('waitingStage: pending, adhoc, or null once the task left both', () => {
  const p = tmp();
  for (const d of ['pending', 'adhoc', 'drafting']) fs.mkdirSync(path.join(p, 'queue', d), { recursive: true });
  fs.writeFileSync(path.join(p, 'queue', 'pending', 'T1.json'), '{}');
  fs.writeFileSync(path.join(p, 'queue', 'adhoc', 'T2.json'), '{}');
  fs.writeFileSync(path.join(p, 'queue', 'drafting', 'T3.json'), '{}');
  assert.equal(waitingStage(p, 'T1'), 'pending');
  assert.equal(waitingStage(p, 'T2'), 'adhoc');
  assert.equal(waitingStage(p, 'T3'), null, 'drafting means claimed');
  assert.equal(waitingStage(p, 'nope'), null);
  assert.equal(waitingStage('', 'T1'), null);
});

test('CLI --pipeline-for reads the registered projects and prints the pipelineDir, nothing for an unknown project', () => {
  const dir = tmp();
  const projectsPath = path.join(dir, 'projects.json');
  fs.writeFileSync(projectsPath, JSON.stringify([{ repoRoot: path.join(dir, 'repoB'), pipelineDir: path.join(dir, 'B'), label: 'B' }]));
  fs.mkdirSync(path.join(dir, 'repoB'));
  fs.mkdirSync(path.join(dir, 'B', 'queue'), { recursive: true }); // registeredProjects() lists only projects whose repo and queue exist
  const hit = run(['--pipeline-for', JSON.stringify({ taskId: 't', project: path.join(dir, 'repoB') })], { AGENT_MANAGER_PROJECTS_PATH: projectsPath });
  assert.equal(hit.status, 0, hit.stderr);
  assert.equal(hit.stdout.trim(), path.join(dir, 'B'));
  const miss = run(['--pipeline-for', JSON.stringify({ taskId: 't', project: '/nowhere' })], { AGENT_MANAGER_PROJECTS_PATH: projectsPath });
  assert.equal(miss.stdout, '');
  const bad = run(['--pipeline-for', 'not json'], { AGENT_MANAGER_PROJECTS_PATH: projectsPath });
  assert.equal(bad.stdout, '');
});

test('CLI --pipeline-for maps the lane\'s HOME project (left out of registeredProjects as the active one) to its own pipelineDir', () => {
  const dir = tmp();
  const projectsPath = path.join(dir, 'projects.json');
  fs.mkdirSync(path.join(dir, 'repoA'));
  fs.mkdirSync(path.join(dir, 'A', 'queue'), { recursive: true });
  fs.writeFileSync(projectsPath, JSON.stringify([{ repoRoot: path.join(dir, 'repoA'), pipelineDir: path.join(dir, 'A'), label: 'A' }]));
  const env = { AGENT_MANAGER_PROJECTS_PATH: projectsPath, AGENT_MANAGER_REPO_ROOT: path.join(dir, 'repoA'), AGENT_MANAGER_PIPELINE_DIR: path.join(dir, 'A') };
  const r = run(['--pipeline-for', JSON.stringify({ taskId: 't', project: path.join(dir, 'repoA') })], env);
  assert.equal(r.status, 0, r.stderr);
  assert.equal(r.stdout.trim(), path.join(dir, 'A'));
});

test('CLI --waiting exits 0 and names the stage while the task waits, exits 1 once it is gone', () => {
  const p = tmp();
  fs.mkdirSync(path.join(p, 'queue', 'pending'), { recursive: true });
  fs.writeFileSync(path.join(p, 'queue', 'pending', 'T1.json'), '{}');
  const w = run(['--waiting', p, 'T1'], {});
  assert.equal(w.status, 0);
  assert.equal(w.stdout.trim(), 'pending');
  const g = run(['--waiting', p, 'T9'], {});
  assert.equal(g.status, 1);
  assert.equal(g.stdout, '');
});

test('CLI --release frees only that lane\'s claim on that entry', () => {
  const dir = tmp();
  const q = path.join(dir, 'dispatch-queue.json');
  fs.writeFileSync(q, JSON.stringify([
    { id: '11111111-1111-4111-8111-111111111111', size: 'normal', reason: 'r', taskId: 'T1', project: '/r', laneTypes: ['ornith'], claimedBy: 'worker-x', claimedAt: '2026-12-08T00:00:00Z', takenAt: '2026-12-08T00:00:00Z' },
    { id: '22222222-2222-4222-8222-222222222222', size: 'normal', reason: 'r', taskId: 'T2', project: '/r', laneTypes: ['ornith'], claimedBy: 'worker-x', claimedAt: '2026-12-08T00:00:00Z' },
    { id: '33333333-3333-4333-8333-333333333333', size: 'normal', reason: 'r', taskId: 'T1', project: '/r', laneTypes: ['ornith'], claimedBy: 'worker-y', claimedAt: '2026-12-08T00:00:00Z' },
  ]));
  const r = run(['--release', 'T1', 'worker-x'], { AGENT_MANAGER_DISPATCH_QUEUE: q });
  assert.equal(r.status, 0, r.stderr);
  assert.equal(r.stdout.trim(), '1');
  const after = JSON.parse(fs.readFileSync(q, 'utf8'));
  assert.equal(after[0].claimedBy, undefined);
  assert.equal(after[0].claimedAt, undefined);
  assert.equal(after[1].claimedBy, 'worker-x', 'another task of the same lane stays claimed');
  assert.equal(after[2].claimedBy, 'worker-y', 'another lane\'s claim stays');
  assert.match(fs.readFileSync(path.join(dir, 'dispatch-queue-history.log'), 'utf8'), /released by worker-x/);
});

test('CLI with no or unknown flag is a usage error (exit 2)', () => {
  assert.equal(run([], {}).status, 2);
  assert.equal(run(['--release', 'T1'], {}).status, 2);
});
