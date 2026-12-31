'use strict';
require('./test-tmp-cleanup');   // removes the temp folders this file makes (src/test-tmp-cleanup.js)

// A finished patch is applied without a model (applyExactPatch, runAgenticDraftInWorktree). Scratch repos only.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { execFileSync } = require('child_process');
const { applyExactPatch } = require('./lib/exact-patch.js');
const { runAgenticDraftInWorktree } = require('./agentic-draft-common.js');

const g = (cwd, ...args) => execFileSync('git', args, { cwd, encoding: 'utf8', stdio: 'pipe' });

function clone() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'exact-apply-'));
  g(dir, 'init', '-q', '--bare', '-b', 'main', 'origin.git');
  g(dir, 'clone', '-q', 'origin.git', 'repo');
  const repo = path.join(dir, 'repo');
  g(repo, 'config', 'user.email', 't@t');
  g(repo, 'config', 'user.name', 't');
  fs.writeFileSync(path.join(repo, 'a.txt'), 'old\n');
  g(repo, 'add', '-A');
  g(repo, 'commit', '-qm', 'init');
  g(repo, 'push', '-q', 'origin', 'HEAD:main');
  return repo;
}

const EDIT = 'diff --git a/a.txt b/a.txt\n--- a/a.txt\n+++ b/a.txt\n@@ -1 +1 @@\n-old\n+new\n';
const added = (file, mode, line) => `diff --git a/${file} b/${file}\nnew file mode ${mode}\n--- /dev/null\n+++ b/${file}\n@@ -0,0 +1 @@\n+${line}\n`;
const task = (patch, history = []) => ({ id: 'exact-apply', source: 'manual', history, promptContext: { rawText: 'Do it.\n\n```diff\n' + patch + '```\n' } });
const noModel = () => { throw new Error('a model was called'); };

test('the draft applies the patch and calls no model', async () => {
  const t = task(EDIT);
  const out = await runAgenticDraftInWorktree(t, { repoRoot: clone(), runInWorktree: noModel });
  assert.equal(out.blocked, false, out.blockedReason);
  assert.match(t.rawDiff, /^\+new$/m);
  assert.ok(t.history.some((e) => e.detail.startsWith('applied the exact patch ')));
  assert.equal(out.toolSessionTelemetry.toolsEnabled, false);
});

test('a patch that does not apply leaves the build to the model', async () => {
  let called = 0;
  await runAgenticDraftInWorktree(task(EDIT.replace('-old', '-other')), {
    repoRoot: clone(), runInWorktree: async () => { called += 1; return { response: 'RESOLUTION: no-changes-needed' }; },
  });
  assert.equal(called, 1);
});

test('a patch cannot write outside the tree, into .git, or make a link or a submodule', () => {
  const bad = [
    added('../escaped', '100644', 'x'), added('.git/hooks/pre-commit', '100755', 'x'),
    added('out', '120000', '/tmp'), added('sub', '160000', 'Subproject commit ' + '1'.repeat(40)),
  ];
  for (const patch of bad) {
    const repo = clone();
    assert.equal(applyExactPatch(task(EDIT + patch), repo), null, patch);
    assert.equal(fs.readFileSync(path.join(repo, 'a.txt'), 'utf8'), 'old\n');
    assert.ok(!fs.existsSync(path.join(repo, '..', 'escaped')) && !fs.existsSync(path.join(repo, '.git', 'hooks', 'pre-commit')));
  }
});

test('a patch refused after it was applied is not applied again, a changed one is', () => {
  const first = applyExactPatch(task(EDIT), clone());
  const history = [{ stage: 'implement-started', detail: `applied the exact patch ${first.sha} (no model call)` }];
  assert.deepEqual(applyExactPatch(task(EDIT, history), clone()), first);
  const refused = [...history, { stage: 'blocked', detail: 'REJECT' }];
  assert.equal(applyExactPatch(task(EDIT, refused), clone()), null);
  assert.ok(applyExactPatch(task(EDIT.replace('+new', '+newer'), refused), clone()));
});
