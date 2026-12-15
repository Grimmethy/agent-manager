'use strict';
require('./test-tmp-cleanup');   // removes the temp folders this file makes (src/test-tmp-cleanup.js)

// Tests for src/dispatch-tick.js (FF-12). Every CLI run points AGENT_MANAGER_DISPATCH_QUEUE and AGENT_MANAGER_PROJECTS_PATH at temp files:
// the live ~/.local/state queue and projects.json are never read or written.
// Run: node --test src/dispatch-tick.test.js

const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawnSync } = require('child_process');
const { pipelineFor, waitingStage, staleLimitMs, stampPathFor, queueFreshness, DEFAULT_STALE_MS } = require('./dispatch-tick.js');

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

// FF-13: a stale dispatch queue (missing, unreadable, or the overseer's last write older than the limit) is skipped by the lane.

const MIN = 60 * 1000;

function queueAt(dir, ageMs, { stampAgeMs } = {}) {
  const q = path.join(dir, 'dispatch-queue.json');
  fs.writeFileSync(q, '[]\n');
  const t = (Date.now() - ageMs) / 1000;
  fs.utimesSync(q, t, t);
  if (stampAgeMs !== undefined) fs.writeFileSync(stampPathFor(q), JSON.stringify({ writtenAt: new Date(Date.now() - stampAgeMs).toISOString() }));
  return q;
}

test('staleLimitMs: DISPATCH_QUEUE_STALE_MS sets the limit; missing, non-numeric, zero or negative means 15 minutes', () => {
  assert.equal(DEFAULT_STALE_MS, 15 * MIN);
  assert.equal(staleLimitMs({}), 15 * MIN);
  assert.equal(staleLimitMs({ DISPATCH_QUEUE_STALE_MS: '60000' }), 60000);
  assert.equal(staleLimitMs({ DISPATCH_QUEUE_STALE_MS: 'soon' }), 15 * MIN);
  assert.equal(staleLimitMs({ DISPATCH_QUEUE_STALE_MS: '0' }), 15 * MIN);
  assert.equal(staleLimitMs({ DISPATCH_QUEUE_STALE_MS: '-5' }), 15 * MIN);
});

test('stampPathFor: the stamp sits next to the queue as dispatch-queue.stamp.json', () => {
  assert.equal(stampPathFor('/s/dispatch-queue.json'), path.join('/s', 'dispatch-queue.stamp.json'));
});

test('queueFreshness: a missing queue file counts as stale', () => {
  const f = queueFreshness(path.join(tmp(), 'dispatch-queue.json'), Date.now(), 15 * MIN);
  assert.deepEqual(f, { stale: true, reason: 'missing', ageMs: null, source: null });
});

test('queueFreshness: an unreadable queue file (not JSON, or not an array) counts as stale', () => {
  const dir = tmp();
  const q = path.join(dir, 'dispatch-queue.json');
  fs.writeFileSync(q, '{not json');
  assert.equal(queueFreshness(q, Date.now(), 15 * MIN).reason, 'unreadable');
  fs.writeFileSync(q, '{"a":1}');
  assert.equal(queueFreshness(q, Date.now(), 15 * MIN).reason, 'unreadable');
  assert.equal(queueFreshness(q, Date.now(), 15 * MIN).stale, true);
});

test('queueFreshness: without a stamp, the queue file\'s write time decides (older than the limit = stale)', () => {
  const dir = tmp();
  const old = queueAt(dir, 20 * MIN);
  const f = queueFreshness(old, Date.now(), 15 * MIN);
  assert.equal(f.stale, true);
  assert.equal(f.reason, 'old');
  assert.equal(f.source, 'mtime');
  assert.ok(f.ageMs >= 19 * MIN && f.ageMs <= 21 * MIN, String(f.ageMs));
  const fresh = queueAt(tmp(), 2 * MIN);
  assert.deepEqual({ ...queueFreshness(fresh, Date.now(), 15 * MIN), ageMs: 0 }, { stale: false, reason: null, ageMs: 0, source: 'mtime' });
});

test('queueFreshness: exactly at the limit is still fresh; one ms past it is stale', () => {
  const q = queueAt(tmp(), 0);
  const mtime = fs.statSync(q).mtimeMs;
  assert.equal(queueFreshness(q, mtime + 15 * MIN, 15 * MIN).stale, false);
  assert.equal(queueFreshness(q, mtime + 15 * MIN + 1, 15 * MIN).stale, true);
});

test('queueFreshness: the overseer stamp wins over a fresh file time (lanes rewrite the file; a stuck overseer is still caught)', () => {
  const q = queueAt(tmp(), 0, { stampAgeMs: 30 * MIN });
  const f = queueFreshness(q, Date.now(), 15 * MIN);
  assert.equal(f.stale, true);
  assert.equal(f.source, 'stamp');
  const q2 = queueAt(tmp(), 40 * MIN, { stampAgeMs: 1 * MIN });
  assert.equal(queueFreshness(q2, Date.now(), 15 * MIN).stale, false, 'a fresh stamp keeps an old-looking file fresh');
});

test('queueFreshness: a stamp without a valid writtenAt falls back to the file time', () => {
  const dir = tmp();
  const q = queueAt(dir, 1 * MIN);
  fs.writeFileSync(stampPathFor(q), JSON.stringify({ writtenAt: 'yesterday-ish' }));
  assert.equal(queueFreshness(q, Date.now(), 15 * MIN).source, 'mtime');
  fs.writeFileSync(stampPathFor(q), 'garbage');
  assert.equal(queueFreshness(q, Date.now(), 15 * MIN).source, 'mtime');
});

test('CLI --freshness prints fresh/stale for the queue named by AGENT_MANAGER_DISPATCH_QUEUE and honours DISPATCH_QUEUE_STALE_MS', () => {
  const dir = tmp();
  const missing = run(['--freshness'], { AGENT_MANAGER_DISPATCH_QUEUE: path.join(dir, 'dispatch-queue.json') });
  assert.equal(missing.status, 0, missing.stderr);
  assert.equal(missing.stdout.trim(), 'stale missing -');
  const q = queueAt(dir, 5 * MIN);
  assert.match(run(['--freshness'], { AGENT_MANAGER_DISPATCH_QUEUE: q, DISPATCH_QUEUE_STALE_MS: '' }).stdout, /^fresh \d+\n$/);
  assert.match(run(['--freshness'], { AGENT_MANAGER_DISPATCH_QUEUE: q, DISPATCH_QUEUE_STALE_MS: String(60 * 1000) }).stdout, /^stale old \d+\n$/);
});
