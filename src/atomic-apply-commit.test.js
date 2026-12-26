'use strict';
require('./test-tmp-cleanup');   // removes the temp folders this file makes (src/test-tmp-cleanup.js)

// Verifies writeCandidateDoc (src/atomic-apply-commit.js) leaves no candidate or temp file behind
// when the git add or git commit step fails. Each test builds a fresh throwaway git repo under
// os.tmpdir() with its own identity, so the real repo and git config are never touched.
// Run: node --test src/atomic-apply-commit.test.js

const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { execFileSync } = require('child_process');
const { writeCandidateDoc } = require('./atomic-apply-commit.js');

function makeRepo() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'atomic-apply-commit-'));
  execFileSync('git', ['init', '-q'], { cwd: dir });
  execFileSync('git', ['config', 'user.name', 'Test User'], { cwd: dir });
  execFileSync('git', ['config', 'user.email', 'test@example.invalid'], { cwd: dir });
  execFileSync('git', ['config', 'commit.gpgsign', 'false'], { cwd: dir });
  return dir;
}

function writeHook(dir, body) {
  const hook = path.join(dir, '.git', 'hooks', 'pre-commit');
  fs.writeFileSync(hook, `#!/bin/sh\n${body}\n`);
  fs.chmodSync(hook, 0o755);
}

function assertNoLeftovers(dir, id) {
  assert.strictEqual(fs.existsSync(path.join(dir, `candidate-${id}.json`)), false, 'final candidate file should be removed');
  assert.strictEqual(fs.existsSync(path.join(dir, `.candidate-${id}-temp`)), false, 'temp file should be removed');
  const status = execFileSync('git', ['status', '--porcelain'], { cwd: dir }).toString();
  assert.strictEqual(status.trim(), '', 'git status should be clean for the candidate');
}

function latestSubject(dir) {
  return execFileSync('git', ['log', '-1', '--format=%s'], { cwd: dir }).toString().trim();
}

test('pre-commit hook rejection removes the candidate and temp files', async () => {
  const dir = makeRepo();
  try {
    writeHook(dir, 'exit 1');
    const candidate = { id: 'hook-reject-1' };
    await assert.rejects(writeCandidateDoc(candidate, dir));
    assertNoLeftovers(dir, candidate.id);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('git add failure (index.lock present) removes the candidate and temp files', async () => {
  const dir = makeRepo();
  try {
    fs.writeFileSync(path.join(dir, '.git', 'index.lock'), '');
    const candidate = { id: 'add-fail-1' };
    await assert.rejects(writeCandidateDoc(candidate, dir));
    assertNoLeftovers(dir, candidate.id);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('failed unstage after a staged commit failure keeps the file and names its path in the error', async () => {
  const dir = makeRepo();
  try {
    // The hook takes the index lock and then fails, so the commit fails and the
    // `git rm --cached` unstage step cannot take the lock either.
    writeHook(dir, 'touch .git/index.lock\nexit 1');
    const candidate = { id: 'unstage-fail-1' };
    const finalPath = path.join(dir, `candidate-${candidate.id}.json`);
    await assert.rejects(writeCandidateDoc(candidate, dir), (err) => {
      assert.ok(err.message.includes(finalPath), `error should name ${finalPath}, got: ${err.message}`);
      return true;
    });
    assert.strictEqual(fs.existsSync(finalPath), true, 'final file should be kept when unstage fails');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('successful write resolves to { success: true }, keeps the JSON file, leaves no temp file, and commits', async () => {
  const dir = makeRepo();
  try {
    const candidate = { id: 'ok-1', title: 'Ok candidate' };
    const result = await writeCandidateDoc(candidate, dir);
    assert.deepStrictEqual(result, { success: true });
    const finalPath = path.join(dir, 'candidate-ok-1.json');
    assert.strictEqual(fs.existsSync(finalPath), true, 'final candidate file should exist');
    assert.deepStrictEqual(JSON.parse(fs.readFileSync(finalPath, 'utf8')), candidate);
    assert.strictEqual(fs.existsSync(path.join(dir, '.candidate-ok-1-temp')), false, 'temp file should be gone');
    assert.strictEqual(latestSubject(dir), 'apply: candidate ok-1');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('commit message interpolates the candidate id', async () => {
  const dir = makeRepo();
  try {
    await writeCandidateDoc({ id: 'msg-2' }, dir);
    assert.strictEqual(latestSubject(dir), 'apply: candidate msg-2');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('missing user.name rejects naming the key and leaves no candidate file', async () => {
  const dir = makeRepo();
  try {
    // An empty value makes git config --get print nothing, so the check fails even when a global identity exists.
    execFileSync('git', ['config', 'user.name', ''], { cwd: dir });
    const candidate = { id: 'no-name-1' };
    await assert.rejects(writeCandidateDoc(candidate, dir), (err) => {
      assert.ok(err.message.includes('git config user.name is not set'), `got: ${err.message}`);
      return true;
    });
    assert.strictEqual(fs.existsSync(path.join(dir, 'candidate-no-name-1.json')), false, 'no candidate file should be written');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('missing user.email rejects naming the key and leaves no candidate file', async () => {
  const dir = makeRepo();
  try {
    execFileSync('git', ['config', 'user.email', ''], { cwd: dir });
    const candidate = { id: 'no-email-1' };
    await assert.rejects(writeCandidateDoc(candidate, dir), (err) => {
      assert.ok(err.message.includes('git config user.email is not set'), `got: ${err.message}`);
      return true;
    });
    assert.strictEqual(fs.existsSync(path.join(dir, 'candidate-no-email-1.json')), false, 'no candidate file should be written');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
