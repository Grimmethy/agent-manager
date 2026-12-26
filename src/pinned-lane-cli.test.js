'use strict';
require('./test-tmp-cleanup');   // removes the temp folders this file makes (src/test-tmp-cleanup.js)

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');

const CLI = path.join(__dirname, 'pinned-lane-cli.js');

// Runs the CLI as a real process (the exit code is only set by its require.main block). No pipeline dir is inherited from the caller's environment.
function run(args, extraEnv = {}) {
  const env = { ...process.env, AGENT_MANAGER_PIPELINE_DIR: '', ...extraEnv };
  const r = spawnSync(process.execPath, [CLI, ...args], { env, encoding: 'utf8' });
  return { status: r.status, body: JSON.parse(String(r.stdout).trim()) };
}

test('refusal exits 1 and the JSON body has refusal true', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'pinned-lane-cli-'));
  const repo = path.join(root, 'repo');
  fs.mkdirSync(repo);
  // The projects file does not exist, so the project is not registered and the pin is refused (a refusal, not a usage error).
  const r = run(['pin', 't-1', 'worker-pintest', '--project', repo], { AGENT_MANAGER_PROJECTS_PATH: path.join(root, 'missing-projects.json') });
  assert.equal(r.status, 1);
  assert.equal(r.body.refusal, true);
  assert.equal(typeof r.body.error, 'string');
  assert.ok(r.body.error.length > 0);
});

test('usage error exits 2 and the JSON body has refusal false', () => {
  // pin with no args: no pipeline dir, so main() throws a plain usage error.
  const r = run(['pin']);
  assert.equal(r.status, 2);
  assert.equal(r.body.refusal, false);
  assert.equal(typeof r.body.error, 'string');
  assert.ok(r.body.error.length > 0);
});
