'use strict';
// Regression test: a stale AGENT_MANAGER_APPLY_REPO_ROOT (naming a missing directory) must fail fast with exit 64,
// name the key and the env file on stderr, and leave queue/approved/ untouched. An existing directory must not trigger
// that message. Runs a COPY of apply-task.sh inside a fresh temp dir; it never reads the live env file or live queues.
const { test } = require('node:test');
const assert = require('node:assert');
const { spawnSync } = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const SCRIPT = path.join(__dirname, 'apply-task.sh');

function makeTree() {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'apply-stale-root-'));
  fs.mkdirSync(path.join(tmp, 'scripts'));
  fs.mkdirSync(path.join(tmp, 'repo', 'queue', 'approved'), { recursive: true });
  fs.mkdirSync(path.join(tmp, 'home'));
  fs.copyFileSync(SCRIPT, path.join(tmp, 'scripts', 'apply-task.sh'));
  fs.writeFileSync(path.join(tmp, 'repo', 'queue', 'approved', 'sample.json'), '{"id":"sample"}\n');
  return tmp;
}

function runWithApplyRoot(tmp, applyRoot) {
  const envFile = path.join(tmp, 'agent-manager.env');
  fs.writeFileSync(envFile,
    `AGENT_MANAGER_REPO_ROOT=${path.join(tmp, 'repo')}\nAGENT_MANAGER_APPLY_REPO_ROOT=${applyRoot}\n`);
  const env = { PATH: process.env.PATH, HOME: path.join(tmp, 'home') };
  const res = spawnSync('bash', [path.join(tmp, 'scripts', 'apply-task.sh')], {
    env, encoding: 'utf8', timeout: 30000,
  });
  return { res, envFile };
}

test('stale AGENT_MANAGER_APPLY_REPO_ROOT exits 64, names key and env file, leaves queue untouched', () => {
  const tmp = makeTree();
  try {
    const { res, envFile } = runWithApplyRoot(tmp, path.join(tmp, 'gone'));
    assert.strictEqual(res.status, 64, `exit status was ${res.status}; stderr: ${res.stderr}`);
    assert.ok(res.stderr.includes('AGENT_MANAGER_APPLY_REPO_ROOT'), `stderr: ${res.stderr}`);
    assert.ok(res.stderr.includes('is not a directory'), `stderr: ${res.stderr}`);
    assert.ok(res.stderr.includes(envFile), `stderr missing env file path: ${res.stderr}`);
    assert.ok(fs.existsSync(path.join(tmp, 'repo', 'queue', 'approved', 'sample.json')),
      'approved task was moved');
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('existing AGENT_MANAGER_APPLY_REPO_ROOT is not flagged as stale', () => {
  const tmp = makeTree();
  try {
    const { res } = runWithApplyRoot(tmp, path.join(tmp, 'repo'));
    assert.ok(!res.stderr.includes('is not a directory'),
      `existing dir wrongly flagged: ${res.stderr}`);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});
