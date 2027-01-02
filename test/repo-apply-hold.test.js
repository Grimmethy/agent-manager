'use strict';
require('../src/test-tmp-cleanup');   // removes the temp folders this file makes (src/test-tmp-cleanup.js)

const test = require('node:test');
const assert = require('node:assert/strict');

const { classifyStatus, isGeneratedPath } = require('../src/lib/apply-clone-dirt.js');

// src/apply-task.js calls getConfig() at require time, which needs this env var set.
if (!process.env.AGENT_MANAGER_REPO_ROOT) process.env.AGENT_MANAGER_REPO_ROOT = require('path').resolve(__dirname, '..');

// Verify the known-generated classification is preserved: paths that match
// GENERATED_RE must land in `generated`, never in the repo-level hold result.
test('classifyStatus: __pycache__ and .py[co] files are classified as generated, not as repo-level hold', () => {
  const porcelain = [
    ' M __pycache__/a.cpython-312.pyc',
    ' D __pycache__/b.pyc',
    ' M src/lib/x.pyo',
    ' M docs/out.html',
    ' M src/app.js',
  ].join('\n');

  const c = classifyStatus(porcelain);

  // Known-generated paths are recovered/restored, never held at repo level.
  assert.deepEqual(c.generated, ['__pycache__/a.cpython-312.pyc', '__pycache__/b.pyc', 'src/lib/x.pyo']);

  // Non-generated dirt triggers the repo-level result.
  assert.ok(c.repoResult, 'expected repoResult when non-generated dirt is present');
  assert.equal(c.repoResult.reason, 'unattributable-dirt');
  assert.deepEqual(c.repoResult.files, ['docs/out.html', 'src/app.js']);
  assert.ok(/^\d{4}-\d{2}-\d{2}T/.test(c.repoResult.timestamp), `timestamp looks ISO: ${c.repoResult.timestamp}`);

  // Back-compat: `other` still carries raw porcelain lines for callers that
  // predate the repoResult field.
  assert.equal(c.other.length, 2);
});

test('classifyStatus: only generated dirt -> no repoResult (preserves current behaviour)', () => {
  const porcelain = ' M __pycache__/a.pyc\n D __pycache__/b.pyo';
  const c = classifyStatus(porcelain);
  assert.deepEqual(c.generated, ['__pycache__/a.pyc', '__pycache__/b.pyo']);
  assert.equal(c.other.length, 0);
  assert.equal(c.repoResult, undefined, 'no repoResult when all dirt is known-generated');
});

test('classifyStatus: empty input -> no repoResult', () => {
  const c = classifyStatus('');
  assert.deepEqual(c.generated, []);
  assert.deepEqual(c.other, []);
  assert.equal(c.repoResult, undefined);
});

test('isGeneratedPath round-trip: every path in GENERATED_RE is generated, others are not', () => {
  const generatedPaths = [
    '__pycache__/a.pyc',
    'py/__pycache__/b.cpython-312.pyc',
    'a/b.pyc',
    'x.pyo',
    'deep/nested/__pycache__/c.pyc',
  ];
  const nonGeneratedPaths = [
    'README.md',
    'src/app.py',
    'Docs/CHANGE_REVIEW_CANDIDATES.md',
    'a/b.pycx', // not .py[co]
    'x.pyc.bak',                      // ends with .bak, not .py[co]
  ];
  for (const p of generatedPaths) assert.equal(isGeneratedPath(p), true, p);
  for (const p of nonGeneratedPaths) assert.equal(isGeneratedPath(p), false, p);
});

// Shared helper: a throwaway repo root with a .git directory, as the hold module expects.
function tmpRepo() {
  const fs = require('fs');
  const os = require('os');
  const path = require('path');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'repo-apply-hold-'));
  fs.mkdirSync(path.join(dir, '.git'));
  return dir;
}

test('30 approved tasks in a dirty repo -> exactly one hold and zero blocked records', () => {
  const { recordApplyOutcome, holdRepoForDirtyClone } = require('../src/apply-task.js');
  const { getRepoApplyHold } = require('../src/lib/repo-apply-hold.js');
  const repo = tmpRepo();
  const tasks = Array.from({ length: 30 }, (_, i) => ({ id: `t${i}`, status: 'approved', history: [] }));
  for (const t of tasks) {
    const result = { succeeded: false, reason: 'apply clone is dirty', dirtyFiles: ['docs/out.html'], applyRepoRoot: repo };
    holdRepoForDirtyClone(result, repo);
    assert.equal(recordApplyOutcome(t, result), 'apply-held');
  }
  assert.ok(getRepoApplyHold(repo), 'one hold record exists');
  const blocked = tasks.filter((t) => t.status === 'blocked' || t.blockedStage === 'apply');
  assert.equal(blocked.length, 0, 'no per-task blocked records');
  assert.ok(tasks.every((t) => t.status === 'approved'));
});

test('a known-generated dirty file creates no hold', () => {
  const c = classifyStatus(' M __pycache__/a.cpython-312.pyc');
  assert.equal(c.repoResult, undefined, 'generated-only dirt yields no repoResult, so no hold is set');
});

test('repeated hold attempts do not rewrite the existing hold', () => {
  const { holdRepoForDirtyClone } = require('../src/apply-task.js');
  const { getRepoApplyHold } = require('../src/lib/repo-apply-hold.js');
  const repo = tmpRepo();
  holdRepoForDirtyClone({ dirtyFiles: ['a.md'] }, repo);
  const first = getRepoApplyHold(repo);
  for (let i = 0; i < 5; i++) holdRepoForDirtyClone({ dirtyFiles: ['b.md'] }, repo);
  assert.deepEqual(getRepoApplyHold(repo), first, 'hold record unchanged by repeated attempts');
});

test('clearing the hold after the clone is clean removes it', () => {
  const { holdRepoForDirtyClone } = require('../src/apply-task.js');
  const { getRepoApplyHold, clearRepoApplyHold } = require('../src/lib/repo-apply-hold.js');
  const repo = tmpRepo();
  holdRepoForDirtyClone({ dirtyFiles: ['a.md'] }, repo);
  assert.ok(getRepoApplyHold(repo));
  clearRepoApplyHold(repo);
  assert.equal(getRepoApplyHold(repo), null);
});

test('setRepoApplyHold stores the hold text under the hold key', () => {
  const { setRepoApplyHold, getRepoApplyHold } = require('../src/lib/repo-apply-hold.js');
  const repo = tmpRepo();
  setRepoApplyHold(repo, { reason: 'unattributable-dirt', files: ['a.md'], hold: 'Hold: test' });
  const stored = JSON.parse(require('fs').readFileSync(require('path').join(repo, '.git', 'agent-manager-repo-apply-hold.json'), 'utf8'));
  assert.equal(stored.hold, 'Hold: test');
  assert.equal(getRepoApplyHold(repo).hold, 'Hold: test');
});

test('holdRepoForDirtyClone stores an update-index fix line for each dirty file', () => {
  const { holdRepoForDirtyClone } = require('../src/apply-task.js');
  const { getRepoApplyHold } = require('../src/lib/repo-apply-hold.js');
  const repo = tmpRepo();
  holdRepoForDirtyClone({ dirtyFiles: ['docs/one.md', 'docs/two.md'] }, repo);
  const hold = getRepoApplyHold(repo).hold;
  assert.ok(hold.includes('git update-index --assume-unchanged docs/one.md'), hold);
  assert.ok(hold.includes('git update-index --assume-unchanged docs/two.md'), hold);
});

test('setRepoApplyHold without hold writes the other fields and hold: null', () => {
  const { setRepoApplyHold } = require('../src/lib/repo-apply-hold.js');
  const repo = tmpRepo();
  const record = setRepoApplyHold(repo, { reason: 'unattributable-dirt', files: ['a.md'], at: '2026-01-01T00:00:00.000Z' });
  assert.equal(record.hold, null);
  assert.equal(record.reason, 'unattributable-dirt');
  assert.deepEqual(record.files, ['a.md']);
  assert.equal(record.at, '2026-01-01T00:00:00.000Z');
  assert.equal(record.lastWriter, null);
  const stored = JSON.parse(require('fs').readFileSync(require('path').join(repo, '.git', 'agent-manager-repo-apply-hold.json'), 'utf8'));
  assert.deepEqual(Object.keys(stored).sort(), ['at', 'files', 'hold', 'lastWriter', 'reason']);
});

test('setRepoApplyHold on a repo with an existing hold returns the original and does not rewrite it', () => {
  const { setRepoApplyHold, getRepoApplyHold } = require('../src/lib/repo-apply-hold.js');
  const repo = tmpRepo();
  const first = setRepoApplyHold(repo, { reason: 'first-reason', files: ['a.md'], at: '2026-01-01T00:00:00.000Z' });
  const second = setRepoApplyHold(repo, { reason: 'second-reason', files: ['b.md'], at: '2026-02-02T00:00:00.000Z' });
  assert.deepEqual(second, first, 'second call returns the original record');
  assert.equal(second.reason, 'first-reason');
  assert.equal(getRepoApplyHold(repo).reason, 'first-reason', 'stored reason unchanged');
  assert.deepEqual(getRepoApplyHold(repo).files, ['a.md']);
});

test('setRepoApplyHold defaults: at is an ISO timestamp, lastWriter and hold are null, supplied values stored', () => {
  const { setRepoApplyHold } = require('../src/lib/repo-apply-hold.js');
  const repo = tmpRepo();
  const record = setRepoApplyHold(repo, { reason: 'unattributable-dirt', files: ['a.md'] });
  assert.ok(/^\d{4}-\d{2}-\d{2}T/.test(record.at), `at looks ISO: ${record.at}`);
  assert.equal(record.lastWriter, null);
  assert.equal(record.hold, null);
  const other = tmpRepo();
  const withExtras = setRepoApplyHold(other, { reason: 'r', files: [], lastWriter: 'session-42', hold: 'Hold: verbatim text' });
  assert.equal(withExtras.lastWriter, 'session-42');
  assert.equal(withExtras.hold, 'Hold: verbatim text');
  assert.equal(withExtras.at.length > 0, true);
});

test('getRepoApplyHold throws on a non-missing-file read error (hold path is a directory)', () => {
  const { getRepoApplyHold } = require('../src/lib/repo-apply-hold.js');
  const fs = require('fs');
  const path = require('path');
  const repo = tmpRepo();
  fs.mkdirSync(path.join(repo, '.git', 'agent-manager-repo-apply-hold.json'));
  assert.throws(() => getRepoApplyHold(repo), (err) => err.code === 'EISDIR');
});

test('getRepoApplyHold throws on a corrupt record instead of returning null', () => {
  const { getRepoApplyHold } = require('../src/lib/repo-apply-hold.js');
  const fs = require('fs');
  const path = require('path');
  const repo = tmpRepo();
  fs.writeFileSync(path.join(repo, '.git', 'agent-manager-repo-apply-hold.json'), '{not json');
  assert.throws(() => getRepoApplyHold(repo), SyntaxError);
});

test('getRepoApplyHold returns null when no record exists', () => {
  const { getRepoApplyHold } = require('../src/lib/repo-apply-hold.js');
  assert.equal(getRepoApplyHold(tmpRepo()), null);
});

test('clearRepoApplyHold rethrows an unlink error other than a missing file', () => {
  const { clearRepoApplyHold } = require('../src/lib/repo-apply-hold.js');
  const fs = require('fs');
  const path = require('path');
  const repo = tmpRepo();
  fs.mkdirSync(path.join(repo, '.git', 'agent-manager-repo-apply-hold.json'));
  assert.throws(() => clearRepoApplyHold(repo), (err) => err.code === 'EISDIR' || err.code === 'EPERM');
});

test('clearRepoApplyHold on a repo with no hold does not throw', () => {
  const { clearRepoApplyHold, getRepoApplyHold } = require('../src/lib/repo-apply-hold.js');
  const repo = tmpRepo();
  assert.doesNotThrow(() => clearRepoApplyHold(repo));
  assert.equal(getRepoApplyHold(repo), null);
});
