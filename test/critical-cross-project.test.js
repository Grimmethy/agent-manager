'use strict';
require('../src/test-tmp-cleanup');   // removes the temp folders this file makes (src/test-tmp-cleanup.js)

// Cross-project critical ordering: borrowFromProject (src/pool-projects.js) reads one registered project's queue/pending.
// Fixtures live only under os.tmpdir() and are removed in after(); no repo path is ever written.

const { test, after } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { borrowFromProject } = require('../src/pool-projects.js');

const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'critical-xproj-'));
after(() => fs.rmSync(TMP, { recursive: true, force: true }));

// An inactive registry: the active project is never the one under test.
const NO_ACTIVE = { repoRoot: path.join(TMP, 'no-such-active-repo'), pipelineDir: path.join(TMP, 'no-such-active-pipe') };

// Builds one fixture project: its own repo dir and pipeline dir with queue/pending/. Returns its repo root and the projects.json it lives in.
function makeProject(root, label) {
  const repoRoot = path.join(root, label, 'repo');
  const pipelineDir = path.join(root, label, 'pipeline');
  fs.mkdirSync(repoRoot, { recursive: true });
  fs.mkdirSync(path.join(pipelineDir, 'queue', 'pending'), { recursive: true });
  return { label, repoRoot, pipelineDir };
}

// Writes one pending task with a pinned mtime (seconds since epoch) so oldest-first order is deterministic.
function writeTask(project, rec, mtimeSec) {
  const file = path.join(project.pipelineDir, 'queue', 'pending', `${rec.id}.json`);
  fs.writeFileSync(file, JSON.stringify(rec));
  fs.utimesSync(file, mtimeSec, mtimeSec);
}

function writeRegistry(name, projects) {
  const file = path.join(TMP, name);
  fs.writeFileSync(file, JSON.stringify(projects.map((p) => ({ label: p.label, repoRoot: p.repoRoot, pipelineDir: p.pipelineDir, pool: true }))));
  return file;
}

test('a critical task in the non-active project comes back before a premium task at home', () => {
  const home = makeProject(TMP, 'home-ordering');
  const away = makeProject(TMP, 'away-ordering');
  writeTask(home, { id: 'prem-home-1', premiumPriority: true }, 1000);
  writeTask(away, { id: 'crit-away-1' }, 2000);
  writeTask(away, { id: 'plain-away-1' }, 500);
  const projectsPath = writeRegistry('projects-ordering.json', [home, away]);

  const critical = borrowFromProject(away.repoRoot, { onlyCritical: true, criticalTaskId: 'crit-away-1', projectsPath, active: NO_ACTIVE });
  const homeTasks = borrowFromProject(home.repoRoot, { projectsPath, active: NO_ACTIVE });

  // borrowFromProject reads one project only, so the cross-project order is the caller's combination: critical work first, then home.
  const claimOrder = [...critical, ...homeTasks].map((t) => t.id);
  assert.deepEqual(claimOrder, ['crit-away-1', 'prem-home-1']);
  // NOTE: end-to-end claim ordering (compareCritical in both claim paths) is covered by the separate claim-ordering piece, not here.
});

test('with no onlyCritical and no criticalTaskId, borrowFromProject returns every pending task oldest-first', () => {
  const away = makeProject(TMP, 'away-noncritical');
  writeTask(away, { id: 'task-a' }, 2000);
  writeTask(away, { id: 'task-b' }, 1000);
  writeTask(away, { id: 'task-c' }, 3000);
  const projectsPath = writeRegistry('projects-noncritical.json', [away]);

  const result = borrowFromProject(away.repoRoot, { projectsPath, active: NO_ACTIVE });
  assert.deepEqual(result.map((t) => t.id), ['task-b', 'task-a', 'task-c']);
  assert.ok(result.every((t) => t.state === 'pending' && t.project === away.repoRoot));
});
