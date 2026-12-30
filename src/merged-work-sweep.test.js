'use strict';
require('./test-tmp-cleanup');   // removes the temp folders this file makes (src/test-tmp-cleanup.js)

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { execFileSync } = require('child_process');

const {
  sweep, isDue, extractMergedSha, isAncestorOfMain, listMergedDoneTasks,
} = require('./merged-work-sweep.js');
const { inboxDir } = require('./side-finding.js');

function git(args, cwd) {
  execFileSync('git', args, { cwd, stdio: 'ignore' });
}

function makeRepo() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'merged-work-sweep-repo-'));
  git(['init', '-q'], root);
  git(['config', 'user.email', 'test@example.com'], root);
  git(['config', 'user.name', 'Test'], root);
  return root;
}

function commitFile(root, relPath, content) {
  const abs = path.join(root, relPath);
  fs.mkdirSync(path.dirname(abs), { recursive: true });
  fs.writeFileSync(abs, content);
  git(['add', relPath], root);
  git(['commit', '-q', '-m', `commit ${relPath}`], root);
  return execFileSync('git', ['rev-parse', 'HEAD'], { cwd: root, encoding: 'utf8' }).trim();
}

function currentBranch(root) {
  return execFileSync('git', ['rev-parse', '--abbrev-ref', 'HEAD'], { cwd: root, encoding: 'utf8' }).trim();
}

function tmpPipeline() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'merged-work-sweep-pipeline-'));
  fs.mkdirSync(path.join(dir, 'queue', 'done'), { recursive: true });
  fs.mkdirSync(path.join(dir, 'instances'), { recursive: true });
  return dir;
}

function doneTask(pipelineDir, id, { sha, historyDetail, rawDiff }) {
  const task = {
    id,
    terminalDisposition: 'merged',
    rawDiff,
    history: [
      { stage: 'applied', at: '2026-09-01T00:00:00Z', detail: 'applied' },
      { stage: 'merged', at: '2026-09-01T01:00:00Z', detail: historyDetail !== undefined ? historyDetail : `on origin/master @ ${sha} (commit-trailer)` },
    ],
  };
  fs.writeFileSync(path.join(pipelineDir, 'queue', 'done', `${id}.json`), JSON.stringify(task, null, 2));
  return task;
}

test('extractMergedSha: pulls the SHA out of the merged history event detail', () => {
  const task = { history: [{ stage: 'merged', at: 'x', detail: 'on origin/master @ 10fb39a8c0f4 (commit-trailer)' }] };
  assert.equal(extractMergedSha(task), '10fb39a8c0f4');
});

test('extractMergedSha: null when no merged event or no parseable SHA', () => {
  assert.equal(extractMergedSha({ history: [{ stage: 'applied', detail: 'x' }] }), null);
  assert.equal(extractMergedSha({ history: [{ stage: 'merged', detail: 'no sha here' }] }), null);
  assert.equal(extractMergedSha({}), null);
});

test('isAncestorOfMain: true for a real ancestor, false for an orphan commit', () => {
  const root = makeRepo();
  const sha1 = commitFile(root, 'a.js', 'const a = 1;\n');
  assert.equal(isAncestorOfMain(root, sha1), true);

  // An orphan branch's commit is never an ancestor of master.
  git(['checkout', '--orphan', 'orphan-branch'], root);
  git(['rm', '-rf', '--cached', '.'], root);
  const orphanSha = commitFile(root, 'b.js', 'const b = 2;\n');
  assert.equal(isAncestorOfMain(root, orphanSha), false);
});

test('sweep: ancestor SHA is skipped with no content check and no finding', () => {
  const root = makeRepo();
  const sha = commitFile(root, 'a.js', 'const a = 1;\n');
  const pipelineDir = tmpPipeline();
  doneTask(pipelineDir, 'task-ancestor', { sha });

  const summary = sweep({ pipelineDir, repoRoot: root });
  assert.equal(summary.ancestorSkipped, 1);
  assert.equal(summary.contentChecked, 0);
  assert.equal(summary.flagged, 0);
});

test('sweep: no parseable SHA is skipped with no content check and no finding', () => {
  const root = makeRepo();
  commitFile(root, 'a.js', 'const a = 1;\n');
  const pipelineDir = tmpPipeline();
  doneTask(pipelineDir, 'task-no-sha', { historyDetail: 'merged, no sha recorded' });

  const summary = sweep({ pipelineDir, repoRoot: root });
  assert.equal(summary.noShaSkipped, 1);
  assert.equal(summary.contentChecked, 0);
  assert.equal(summary.flagged, 0);
});

test('sweep: non-ancestor SHA whose content genuinely is missing files a side-finding inbox entry', () => {
  const root = makeRepo();
  commitFile(root, 'unrelated.js', 'const u = 1;\n'); // master has SOME history but never gets this task's content
  const branchName = currentBranch(root);
  git(['checkout', '--orphan', 'lost-work-branch'], root);
  git(['rm', '-rf', '--cached', '.'], root);
  git(['clean', '-fdx'], root); // drop the now-untracked leftover files so switching back doesn't conflict
  const orphanSha = commitFile(root, 'never-landed.js', 'const neverLanded = "distinctive-content-marker-xyz";\n');
  git(['checkout', branchName], root);

  const pipelineDir = tmpPipeline();
  const rawDiff = [
    'diff --git a/never-landed.js b/never-landed.js',
    'new file mode 100644',
    '--- /dev/null',
    '+++ b/never-landed.js',
    '+const neverLanded = "distinctive-content-marker-xyz";',
  ].join('\n');
  doneTask(pipelineDir, 'task-lost', { sha: orphanSha, rawDiff });

  const summary = sweep({ pipelineDir, repoRoot: root });
  assert.equal(summary.contentChecked, 1);
  assert.equal(summary.flagged, 1);

  const inboxFiles = fs.readdirSync(inboxDir(pipelineDir));
  assert.equal(inboxFiles.length, 1);
  const finding = JSON.parse(fs.readFileSync(path.join(inboxDir(pipelineDir), inboxFiles[0]), 'utf8'));
  assert.match(finding.title, /task-lost/);
  assert.equal(finding.source, 'merged_work_sweep');
  assert.equal(finding.taskId, 'task-lost');
});

test('sweep: non-ancestor SHA whose content IS present elsewhere (refactor-moved) is silently checked, no finding', () => {
  const root = makeRepo();
  commitFile(root, 'moved-elsewhere.js', 'const stillHereAfterRefactor = "distinctive-content-marker-abc";\n');
  const branchName = currentBranch(root);
  git(['checkout', '--orphan', 'orphan-2'], root);
  git(['rm', '-rf', '--cached', '.'], root);
  git(['clean', '-fdx'], root);
  const orphanSha = commitFile(root, 'original-path.js', 'placeholder\n');
  git(['checkout', branchName], root);

  const pipelineDir = tmpPipeline();
  const rawDiff = [
    'diff --git a/original-path.js b/original-path.js',
    'new file mode 100644',
    '--- /dev/null',
    '+++ b/original-path.js',
    '+const stillHereAfterRefactor = "distinctive-content-marker-abc";',
  ].join('\n');
  doneTask(pipelineDir, 'task-moved', { sha: orphanSha, rawDiff });

  const summary = sweep({ pipelineDir, repoRoot: root });
  assert.equal(summary.contentChecked, 1);
  assert.equal(summary.present, 1);
  assert.equal(summary.flagged, 0);
  // No finding filed -- writeSideFindingInbox never creates the inbox dir in that case.
  assert.equal(fs.existsSync(inboxDir(pipelineDir)), false);
});

test('sweep: overflow beyond MAX_FINDINGS_PER_RUN is deferred, not marked checked', () => {
  const root = makeRepo();
  commitFile(root, 'unrelated.js', 'const u = 1;\n');
  const branchName = currentBranch(root);
  const pipelineDir = tmpPipeline();
  const instancesDir = path.join(pipelineDir, 'instances');
  for (let i = 1; i <= 6; i += 1) {
    git(['checkout', '--orphan', `overflow-branch-${i}`], root);
    git(['rm', '-rf', '--cached', '.'], root);
    git(['clean', '-fdx'], root);
    const marker = `distinctive-overflow-marker-${i}`;
    const sha = commitFile(root, `overflow-${i}.js`, `const v${i} = "${marker}";\n`);
    git(['checkout', branchName], root);
    const rawDiff = [
      `diff --git a/overflow-${i}.js b/overflow-${i}.js`,
      'new file mode 100644',
      '--- /dev/null',
      `+++ b/overflow-${i}.js`,
      `+const v${i} = "${marker}";`,
    ].join('\n');
    doneTask(pipelineDir, `task-overflow-${i}`, { sha, rawDiff });
  }
  const allIds = [1, 2, 3, 4, 5, 6].map((i) => `task-overflow-${i}`);

  const first = sweep({ pipelineDir, repoRoot: root });
  assert.equal(first.flagged, 5);
  assert.equal(fs.readdirSync(inboxDir(pipelineDir)).length, 5);
  const state = JSON.parse(fs.readFileSync(path.join(instancesDir, '.merged-work-sweep-state.json'), 'utf8'));
  const deferred = allIds.filter((id) => !state.checkedIds.includes(id));
  assert.equal(deferred.length, 1, 'exactly the overflow task must stay unchecked');

  const second = sweep({ pipelineDir, repoRoot: root });
  assert.equal(second.flagged, 1);
  assert.equal(fs.readdirSync(inboxDir(pipelineDir)).length, 6);
});

test('sweep: a task already in checkedIds state is never re-scanned', () => {
  const root = makeRepo();
  const sha = commitFile(root, 'a.js', 'const a = 1;\n');
  const pipelineDir = tmpPipeline();
  doneTask(pipelineDir, 'task-repeat', { sha });

  const first = sweep({ pipelineDir, repoRoot: root });
  assert.equal(first.scanned, 1);
  const second = sweep({ pipelineDir, repoRoot: root });
  assert.equal(second.scanned, 0);
});

test('listMergedDoneTasks: only tasks with terminalDisposition merged are included', () => {
  const pipelineDir = tmpPipeline();
  fs.writeFileSync(path.join(pipelineDir, 'queue', 'done', 'not-merged.json'), JSON.stringify({ id: 'not-merged', terminalDisposition: 'abandoned' }));
  doneTask(pipelineDir, 'is-merged', { sha: 'deadbeef' });
  const found = listMergedDoneTasks(pipelineDir);
  assert.deepEqual(found.map((t) => t.id), ['is-merged']);
});

test('isDue: true when never run, false right after, true again past the interval', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'merged-work-sweep-sched-'));
  assert.equal(isDue(dir), true);
  const root = makeRepo();
  const pipelineDir = tmpPipeline();
  sweep({ pipelineDir, repoRoot: root, instancesDir: dir, now: new Date() });
  assert.equal(isDue(dir, new Date()), false);
  assert.equal(isDue(dir, new Date(Date.now() + 6 * 60 * 1000)), true);
});

test('indexDir: a second run reads only the record it acts on, matches the run without the index, and finds a record changed to merged', () => {
  const root = makeRepo();
  const sha = commitFile(root, 'a.js', 'const a = 1;\n');
  const pipelineDir = tmpPipeline();
  const doneDir = path.join(pipelineDir, 'queue', 'done');
  const indexDir = fs.mkdtempSync(path.join(os.tmpdir(), 'merged-work-sweep-index-'));
  const instancesA = path.join(pipelineDir, 'instances-a');
  const writeAbandoned = (id) => fs.writeFileSync(path.join(doneDir, `${id}.json`), JSON.stringify({ id, terminalDisposition: 'abandoned', history: [] }));
  for (let i = 0; i < 10; i += 1) writeAbandoned(`abandoned-${i}`);
  sweep({ pipelineDir, repoRoot: root, instancesDir: instancesA, indexDir });   // the first run fills the index
  doneTask(pipelineDir, 'task-acted', { sha });                                  // the one record the next run acts on
  const realRead = fs.readFileSync;
  const reads = [];
  let s2;
  fs.readFileSync = function countingRead(p, ...rest) { reads.push(path.basename(String(p))); return realRead.call(fs, p, ...rest); };
  try {
    s2 = sweep({ pipelineDir, repoRoot: root, instancesDir: instancesA, indexDir });
  } finally { fs.readFileSync = realRead; }
  assert.equal(reads.filter((n) => n.startsWith('abandoned-')).length, 0);
  assert.ok(reads.includes('task-acted.json'));
  const plain = sweep({ pipelineDir, repoRoot: root, instancesDir: path.join(pipelineDir, 'instances-b') });
  const pick = (s) => [s.scanned, s.ancestorSkipped, s.contentChecked, s.flagged, s.errors];
  assert.deepEqual(pick(s2), pick(plain));
  assert.deepEqual(pick(s2), [1, 1, 0, 0, 0]);
  fs.writeFileSync(path.join(doneDir, 'abandoned-4.json'), JSON.stringify({ id: 'abandoned-4', terminalDisposition: 'merged', history: [{ stage: 'merged', at: 'x', detail: `on origin/master @ ${sha} (commit-trailer)` }] }));
  const s3 = sweep({ pipelineDir, repoRoot: root, instancesDir: instancesA, indexDir });
  assert.equal(s3.scanned, 1);
  assert.equal(s3.ancestorSkipped, 1);
});
