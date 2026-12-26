'use strict';
require('../src/test-tmp-cleanup');   // removes the temp folders this file makes (src/test-tmp-cleanup.js)

const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs').promises;
const os = require('os');
const path = require('path');
const { execFileSync } = require('child_process');
const { writeCandidateDoc } = require('../src/atomic-apply-commit');

async function makeTempDir(prefix) {
  return fs.mkdtemp(path.join(os.tmpdir(), prefix));
}

// Sets an env var and returns a function that restores its previous value.
function setEnv(name, value) {
  const prev = process.env[name];
  process.env[name] = value;
  return () => {
    if (prev === undefined) delete process.env[name];
    else process.env[name] = prev;
  };
}

function git(cwd, args) {
  execFileSync('git', args, { cwd, stdio: 'ignore' });
}

test('rejects when git is not on PATH and writes no files', async () => {
  const emptyBin = await makeTempDir('preflight-bin-');
  const emptyHome = await makeTempDir('preflight-home-');
  const outputDir = await makeTempDir('preflight-out-');
  const restorePath = setEnv('PATH', emptyBin);
  const restoreHome = setEnv('HOME', emptyHome);
  try {
    await assert.rejects(
      writeCandidateDoc({ id: 'nogit' }, outputDir),
      (err) => err instanceof Error && err.message.includes('git')
    );
    assert.deepEqual(await fs.readdir(outputDir), []);
  } finally {
    restoreHome();
    restorePath();
  }
});

test('rejects when user.email is unset and writes no files', async () => {
  const emptyHome = await makeTempDir('preflight-home-');
  const outputDir = await makeTempDir('preflight-repo-');
  const restoreHome = setEnv('HOME', emptyHome);
  try {
    git(outputDir, ['init', '-q']);
    git(outputDir, ['config', 'user.name', 'Test User']);
    await assert.rejects(
      writeCandidateDoc({ id: 'noemail' }, outputDir),
      (err) => err instanceof Error && err.message.includes('user.email')
    );
    assert.deepEqual(await fs.readdir(outputDir), ['.git']);
  } finally {
    restoreHome();
  }
});

test('writes and commits when the repo is configured', async () => {
  const emptyHome = await makeTempDir('preflight-home-');
  const outputDir = await makeTempDir('preflight-ok-');
  const restoreHome = setEnv('HOME', emptyHome);
  try {
    git(outputDir, ['init', '-q']);
    git(outputDir, ['config', 'user.name', 'Test User']);
    git(outputDir, ['config', 'user.email', 'test@example.invalid']);
    const result = await writeCandidateDoc({ id: 'ok' }, outputDir);
    assert.deepEqual(result, { success: true });
    await fs.access(path.join(outputDir, 'candidate-ok.json'));
  } finally {
    restoreHome();
  }
});
