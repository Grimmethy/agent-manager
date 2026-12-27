require('../src/test-tmp-cleanup');   // removes the temp folders this file makes (src/test-tmp-cleanup.js)
// The real apply-task.sh on a throwaway repo whose origin first refuses pushes of agent/* branches: the record stays in approved/ as
// 'applied locally, push pending', and the next pass pushes the kept branch (it is not sent to blocked/ for a redraft).
'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawnSync, execFileSync } = require('child_process');

test('apply-task.sh keeps a record whose push failed in approved/ and pushes the kept branch on the next pass', (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'apply-pushpending-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const origin = path.join(root, 'origin.git');
  const repo = path.join(root, 'repo');
  const pipeline = path.join(root, 'pipeline');
  const git = (cwd, ...args) => execFileSync('git', args, { cwd, stdio: 'pipe' }).toString();
  git(root, 'init', '-q', '--bare', '-b', 'main', origin);
  git(root, 'clone', '-q', origin, repo);
  git(repo, '-c', 'user.name=t', '-c', 'user.email=t@t', 'commit', '-q', '--allow-empty', '-m', 'init');
  git(repo, 'push', '-q', 'origin', 'HEAD:main');
  // The origin refuses agent/* pushes while the flag file exists.
  const flag = path.join(root, 'refuse');
  fs.writeFileSync(flag, '');
  const hook = path.join(origin, 'hooks', 'pre-receive');
  fs.writeFileSync(hook, `#!/bin/sh\nwhile read old new ref; do case "$ref" in refs/heads/agent/*) [ -e "${flag}" ] && { echo "remote: fatal error in commit_refs_rules" >&2; exit 1; };; esac; done\nexit 0\n`, { mode: 0o755 });
  fs.mkdirSync(path.join(pipeline, 'queue', 'approved'), { recursive: true });
  const id = 'adhoc-add-a-note-1';
  const diff = 'diff --git a/note.txt b/note.txt\nnew file mode 100644\nindex 0000000..e69de29\n--- /dev/null\n+++ b/note.txt\n@@ -0,0 +1 @@\n+hello\n';
  const recordPath = path.join(pipeline, 'queue', 'approved', `${id}.json`);
  fs.writeFileSync(recordPath, JSON.stringify({
    id, domain: 'adhoc', source: 'manual', title: 'Add a note', status: 'approved', adhocResolution: 'implemented', rawDiff: diff,
    promptContext: { rawText: 'Add note.txt.' }, history: [],
  }));

  const env = Object.fromEntries(Object.entries(process.env).filter(([k]) => !k.startsWith('AGENT_MANAGER_')));
  Object.assign(env, { AGENT_MANAGER_REPO_ROOT: repo, AGENT_MANAGER_PIPELINE_DIR: pipeline, HOME: root, GIT_AUTHOR_NAME: 't', GIT_AUTHOR_EMAIL: 't@t', GIT_COMMITTER_NAME: 't', GIT_COMMITTER_EMAIL: 't@t' });
  const pass = () => spawnSync('bash', [path.join(__dirname, 'apply-task.sh')], { env, encoding: 'utf8', timeout: 120_000 });
  const at = (state) => (fs.existsSync(path.join(pipeline, 'queue', state)) ? fs.readdirSync(path.join(pipeline, 'queue', state)).filter((n) => n.endsWith('.json')) : []);

  const first = pass();
  assert.deepEqual([at('approved'), at('blocked'), at('done')], [[`${id}.json`], [], []], first.stdout + first.stderr);
  const kept = JSON.parse(fs.readFileSync(recordPath, 'utf8'));
  assert.equal(kept.status, 'retryable');
  assert.equal(kept.pushPending.branch, `agent/${id}`);
  assert.equal(kept.history.filter((h) => h.stage === 'apply.push-pending').length, 1);
  assert.match(git(repo, 'branch', '--list', `agent/${id}`), /agent\//, 'the committed branch is kept locally');
  assert.equal(git(origin, 'branch', '--list', 'agent/*').trim(), '', 'nothing reached the origin');

  fs.rmSync(flag);
  const second = pass();
  assert.deepEqual([at('approved'), at('blocked'), at('done')], [[], [], [`${id}.json`]], second.stdout + second.stderr);
  assert.match(git(origin, 'branch', '--list', 'agent/*'), new RegExp(`agent/${id}`), 'the kept branch was pushed');
  const done = JSON.parse(fs.readFileSync(path.join(pipeline, 'queue', 'done', `${id}.json`), 'utf8'));
  assert.equal(done.pushPending, undefined);
});
