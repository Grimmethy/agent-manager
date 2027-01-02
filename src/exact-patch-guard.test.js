'use strict';
require('./test-tmp-cleanup');

// A finished patch names its own files: other file names in the request's text are not judged by the planned-files check.
const { test } = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { execFileSync } = require('child_process');

const repo = fs.mkdtempSync(path.join(os.tmpdir(), 'patch-guard-'));
const git = (...args) => execFileSync('git', ['-C', repo, '-c', 'user.name=t', '-c', 'user.email=t@invalid', ...args], { stdio: 'pipe' });
fs.mkdirSync(path.join(repo, 'src'));
fs.writeFileSync(path.join(repo, 'src', 'foo.js'), 'a\n');
git('init', '-q');
git('add', '-A');
git('commit', '-qm', 'base');
process.env.AGENT_MANAGER_REPO_ROOT = repo;
process.env.AGENT_MANAGER_PIPELINE_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'patch-guard-pipe-'));

const { draftTask } = require('./local-draft.js');
const { planTargetNoLongerBlocks } = require('./lib/gate-readmit.js');

const patch = (before) => ['```diff', 'diff --git a/src/foo.js b/src/foo.js', '--- a/src/foo.js', '+++ b/src/foo.js', '@@ -1 +1 @@', `-${before}`, '+b', '```'].join('\n');
const NAMES = 'Files: src/foo.js, src/invented.js\nThe test writes `src/invented.js`.';
const task = (rawText, extra = {}) => ({ id: 't', source: 'adhoc', domain: 'adhoc', title: 'Fix foo', generatedForRepoRoot: repo, promptContext: { rawText }, history: [], ...extra });
const blocked = { blockedReason: 'plan cites missing-file target(s): src/invented.js', revisionCount: 1 };

test('a request with a finished patch reaches the build although its text names a file that does not exist', async () => {
  let builds = 0;
  const t = task(`${NAMES}\n${patch('a')}`);
  const res = await draftTask(t, {
    localCall: async () => ({ text: 'VERDICT: OK' }),
    withLockFn: (_l, fn) => fn(),
    runOrientPassFn: async () => ({ skipped: true, turnsUsed: 0 }),
    runPlanCritiqueFn: async () => ({ skipped: true }),
    draftAdhocViaLocalAgenticWriteFn: async () => { builds += 1; return { succeeded: true, blocked: true, blockedReason: 'stop here' }; },
  });
  assert.ok(!/missing-file/.test(String(res.blockedReason)), res.blockedReason);
  assert.strictEqual(builds, 1);
});

test('a blocked record with a finished patch no longer blocks; one whose patch does not apply still does', () => {
  const plan = 'Edit `src/invented.js` to add a guard.';
  assert.strictEqual(planTargetNoLongerBlocks(task(`${NAMES}\n${patch('a')}`, { ...blocked, planResponse: plan }), repo), true);
  assert.strictEqual(planTargetNoLongerBlocks(task(`${NAMES}\n${patch('gone')}`, { ...blocked, planResponse: plan }), repo), false);
});
