require('../src/test-tmp-cleanup');   // removes the temp folders this file makes (src/test-tmp-cleanup.js)
// The real apply-task.sh on a throwaway repo and queue: a split request goes back to adhoc/ as the last step of its chain.
'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawnSync, execFileSync } = require('child_process');

test('apply-task.sh puts a split request back in adhoc/ behind its earlier step', (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'apply-requeue-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const origin = path.join(root, 'origin.git');
  const repo = path.join(root, 'repo');
  const pipeline = path.join(root, 'pipeline');
  const git = (cwd, ...args) => execFileSync('git', args, { cwd, stdio: 'pipe' });
  git(root, 'init', '-q', '--bare', '-b', 'main', origin);
  git(root, 'clone', '-q', origin, repo);
  git(repo, '-c', 'user.name=t', '-c', 'user.email=t@t', 'commit', '-q', '--allow-empty', '-m', 'init');
  git(repo, 'push', '-q', 'origin', 'HEAD:main');
  fs.mkdirSync(path.join(pipeline, 'queue', 'approved'), { recursive: true });
  const id = 'adhoc-a-big-request-1';
  fs.writeFileSync(path.join(pipeline, 'queue', 'approved', `${id}.json`), JSON.stringify({
    id, domain: 'adhoc', source: 'manual', title: 'A big request', status: 'approved', adhocResolution: 'decompose', rawDiff: '',
    promptContext: { rawText: 'Do it all.' }, history: [],
    subTaskProposals: [{ title: 'First part', rawText: 'First.' }, { title: 'Second part', rawText: 'Second.' }],
  }));

  // Only what the script needs: nothing from the caller's pipeline settings reaches it.
  const env = Object.fromEntries(Object.entries(process.env).filter(([k]) => !k.startsWith('AGENT_MANAGER_')));
  Object.assign(env, { AGENT_MANAGER_REPO_ROOT: repo, AGENT_MANAGER_PIPELINE_DIR: pipeline, HOME: root });
  const run = spawnSync('bash', [path.join(__dirname, 'apply-task.sh')], { env, encoding: 'utf8', timeout: 120_000 });

  const at = (state) => (fs.existsSync(path.join(pipeline, 'queue', state)) ? fs.readdirSync(path.join(pipeline, 'queue', state)).filter((n) => n.endsWith('.json')) : []);
  assert.deepEqual([at('approved'), at('done'), at('coordinating'), at('blocked')], [[], [], [], []], run.stdout + run.stderr);
  assert.equal(at('adhoc').length, 2, run.stdout + run.stderr);
  const last = JSON.parse(fs.readFileSync(path.join(pipeline, 'queue', 'adhoc', `${id}.json`), 'utf8'));
  const first = at('adhoc').find((n) => n !== `${id}.json`).replace(/\.json$/, '');
  assert.deepEqual(last.dependsOn, [first]);
  assert.equal(last.status, undefined);
  assert.equal(last.history.at(-1).stage, 'requeued');
});
