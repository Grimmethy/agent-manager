'use strict';
// Regression test: a stale AGENT_MANAGER_APPLY_REPO_ROOT (naming a missing directory) must fail fast with exit 64,
// name the key and the env file on stderr, and leave queue/approved/ untouched. An existing directory must not trigger
// that message. Runs a COPY of apply-task.sh inside a fresh temp dir; it never reads the live env file or live queues.
//
// Also covers the APPLY_REPO selection (APPLY_REPO="${AGENT_MANAGER_APPLY_REPO_ROOT:-$AGENT_MANAGER_REPO_ROOT}") and the
// borrowed-pass save/restore of the project-scoped keys around the agent-manager.env source. The observable for APPLY_REPO is
// the dirty-clone quarantine notice, which names the path it checks: "skip dirty-clone quarantine: <path> is not a git repo".
// Set APPLY_TASK_SCRIPT to test a mutant copy of apply-task.sh instead of the real one.
const { test } = require('node:test');
const assert = require('node:assert');
const { spawnSync } = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const SCRIPT = process.env.APPLY_TASK_SCRIPT || path.join(__dirname, 'apply-task.sh');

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

// Runs the copied script with the given env-file body and caller (process) environment.
function runWithEnvFile(tmp, envFileBody, procEnv = {}) {
  fs.writeFileSync(path.join(tmp, 'agent-manager.env'), envFileBody);
  const env = { PATH: process.env.PATH, HOME: path.join(tmp, 'home'), ...procEnv };
  const res = spawnSync('bash', [path.join(tmp, 'scripts', 'apply-task.sh')], {
    env, encoding: 'utf8', timeout: 30000,
  });
  return res;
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

test('AGENT_MANAGER_APPLY_REPO_ROOT set to a different existing dir is the apply clone (not the main repo)', () => {
  const tmp = makeTree();
  try {
    const applyDir = path.join(tmp, 'apply-clone');
    fs.mkdirSync(applyDir);
    const repo = path.join(tmp, 'repo');
    const res = runWithEnvFile(tmp,
      `AGENT_MANAGER_REPO_ROOT=${repo}\nAGENT_MANAGER_APPLY_REPO_ROOT=${applyDir}\n`);
    assert.ok(res.stderr.includes(`skip dirty-clone quarantine: ${applyDir} is not a git repo`),
      `apply step did not use the override: ${res.stderr}`);
    assert.ok(!res.stderr.includes(`skip dirty-clone quarantine: ${repo} `),
      `apply step used the main repo instead: ${res.stderr}`);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('AGENT_MANAGER_APPLY_REPO_ROOT unset falls back to AGENT_MANAGER_REPO_ROOT as the apply clone', () => {
  const tmp = makeTree();
  try {
    const repo = path.join(tmp, 'repo');
    const res = runWithEnvFile(tmp, `AGENT_MANAGER_REPO_ROOT=${repo}\n`);
    assert.ok(res.stderr.includes(`skip dirty-clone quarantine: ${repo} is not a git repo`),
      `apply step did not fall back to the main repo: ${res.stderr}`);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('AGENT_MANAGER_APPLY_REPO_ROOT empty falls back to AGENT_MANAGER_REPO_ROOT as the apply clone', () => {
  const tmp = makeTree();
  try {
    const repo = path.join(tmp, 'repo');
    const res = runWithEnvFile(tmp, `AGENT_MANAGER_REPO_ROOT=${repo}\nAGENT_MANAGER_APPLY_REPO_ROOT=\n`);
    assert.ok(res.stderr.includes(`skip dirty-clone quarantine: ${repo} is not a git repo`),
      `empty apply root did not fall back: ${res.stderr}`);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('borrowed pass keeps the caller AGENT_MANAGER_APPLY_REPO_ROOT across the agent-manager.env source', () => {
  const tmp = makeTree();
  try {
    const activeApply = path.join(tmp, 'active-apply');
    const borrowedApply = path.join(tmp, 'borrowed-apply');
    const borrowedMain = path.join(tmp, 'borrowed-main');
    fs.mkdirSync(activeApply);
    fs.mkdirSync(borrowedApply);
    fs.mkdirSync(borrowedMain);
    const res = runWithEnvFile(tmp,
      `AGENT_MANAGER_REPO_ROOT=${path.join(tmp, 'repo')}\nAGENT_MANAGER_APPLY_REPO_ROOT=${activeApply}\n`,
      {
        AGENT_MANAGER_BORROWING_FROM: 'other-project',
        AGENT_MANAGER_REPO_ROOT: borrowedMain,
        AGENT_MANAGER_APPLY_REPO_ROOT: borrowedApply,
      });
    assert.ok(res.stderr.includes(`skip dirty-clone quarantine: ${borrowedApply} is not a git repo`),
      `borrowed apply root was lost after the source: ${res.stderr}`);
    assert.ok(!res.stderr.includes(activeApply),
      `active project apply root leaked into the borrowed pass: ${res.stderr}`);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('borrowed pass with no borrowed apply root does not inherit the active project apply root', () => {
  const tmp = makeTree();
  try {
    const activeApply = path.join(tmp, 'active-apply');
    const borrowedMain = path.join(tmp, 'borrowed-main');
    fs.mkdirSync(activeApply);
    fs.mkdirSync(borrowedMain);
    const res = runWithEnvFile(tmp,
      `AGENT_MANAGER_REPO_ROOT=${path.join(tmp, 'repo')}\nAGENT_MANAGER_APPLY_REPO_ROOT=${activeApply}\n`,
      {
        AGENT_MANAGER_BORROWING_FROM: 'other-project',
        AGENT_MANAGER_REPO_ROOT: borrowedMain,
      });
    assert.ok(res.stderr.includes(`skip dirty-clone quarantine: ${borrowedMain} is not a git repo`),
      `borrowed pass did not use its own main repo: ${res.stderr}`);
    assert.ok(!res.stderr.includes(activeApply),
      `active project apply root inherited: ${res.stderr}`);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});
