'use strict';
require('./test-tmp-cleanup');   // removes the temp folders this file makes (src/test-tmp-cleanup.js)

// Tests for src/node-loaded-sha.js
//
// Coverage mirrors the acceptance criteria:
//   - write then read returns the sha
//   - two files with the same sha return it
//   - two files with different shas return null
//   - no files returns null
//   - a corrupt file returns null
//   - uppercase sha returns null
//   - 39-character sha returns null
//   - a failing git runner does not throw

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');
const os = require('os');
const { writeLoadedSha, readLoadedSha } = require('./node-loaded-sha.js');

function mktmp() {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'loaded-sha-test-'));
}

function makeDeps(opts = {}) {
  const instancesDir = opts.instancesDir || path.join(opts.tmpDir, 'instances');
  fs.mkdirSync(instancesDir, { recursive: true });
  const deps = {
    instancesDir,
    codeDir: opts.codeDir || process.cwd(),
    execGit: opts.execGit || null,
  };
  return deps;
}

test('writeLoadedSha writes a file with the correct sha and timestamp', () => {
  const tmpDir = mktmp();
  const instancesDir = path.join(tmpDir, 'instances');
  fs.mkdirSync(instancesDir, { recursive: true });
  const fakeSha = 'a'.repeat(40);
  const deps = {
    instancesDir,
    codeDir: tmpDir,
    execGit: () => fakeSha + '\n',
  };
  const result = writeLoadedSha('unit-a', deps);
  assert.equal(result, fakeSha);
  const file = path.join(instancesDir, 'loaded-sha-unit-a.json');
  assert.ok(fs.existsSync(file), 'file should exist');
  const parsed = JSON.parse(fs.readFileSync(file, 'utf8'));
  assert.equal(parsed.sha, fakeSha);
  assert.ok(typeof parsed.timestamp === 'string' && parsed.timestamp.endsWith('Z'));
});

test('writeLoadedSha returns null on git failure (does not throw)', () => {
  const tmpDir = mktmp();
  const instancesDir = path.join(tmpDir, 'instances');
  fs.mkdirSync(instancesDir, { recursive: true });
  const deps = {
    instancesDir,
    codeDir: tmpDir,
    execGit: () => { throw new Error('git not found'); },
  };
  const result = writeLoadedSha('unit-a', deps);
  assert.equal(result, null);
});

test('writeLoadedSha returns null when git returns non-40-hex output', () => {
  const tmpDir = mktmp();
  const instancesDir = path.join(tmpDir, 'instances');
  fs.mkdirSync(instancesDir, { recursive: true });
  const deps = {
    instancesDir,
    codeDir: tmpDir,
    execGit: () => 'not-a-sha\n',
  };
  const result = writeLoadedSha('unit-a', deps);
  assert.equal(result, null);
});

test('writeLoadedSha returns null when fs write fails', () => {
  const tmpDir = mktmp();
  const instancesDir = path.join(tmpDir, 'instances');
  // Point at a read-only directory
  const readOnlyDir = '/proc/self/fd';
  const deps = {
    instancesDir: readOnlyDir,
    codeDir: tmpDir,
    execGit: () => 'b'.repeat(40) + '\n',
  };
  const result = writeLoadedSha('unit-a', deps);
  assert.equal(result, null);
});

test('readLoadedSha returns the sha when one file exists', () => {
  const tmpDir = mktmp();
  const instancesDir = path.join(tmpDir, 'instances');
  fs.mkdirSync(instancesDir, { recursive: true });
  const fakeSha = 'c'.repeat(40);
  fs.writeFileSync(
    path.join(instancesDir, 'loaded-sha-unit-a.json'),
    JSON.stringify({ sha: fakeSha, timestamp: '2026-01-01T00:00:00.000Z' })
  );
  const deps = { instancesDir };
  const result = readLoadedSha(deps);
  assert.equal(result, fakeSha);
});

test('readLoadedSha returns the sha when two files have the same sha', () => {
  const tmpDir = mktmp();
  const instancesDir = path.join(tmpDir, 'instances');
  fs.mkdirSync(instancesDir, { recursive: true });
  const fakeSha = 'd'.repeat(40);
  fs.writeFileSync(
    path.join(instancesDir, 'loaded-sha-unit-a.json'),
    JSON.stringify({ sha: fakeSha, timestamp: '2026-01-01T00:00:00.000Z' })
  );
  fs.writeFileSync(
    path.join(instancesDir, 'loaded-sha-unit-b.json'),
    JSON.stringify({ sha: fakeSha, timestamp: '2026-01-01T00:00:01.000Z' })
  );
  const deps = { instancesDir };
  const result = readLoadedSha(deps);
  assert.equal(result, fakeSha);
});

test('readLoadedSha returns null when no files exist', () => {
  const tmpDir = mktmp();
  const instancesDir = path.join(tmpDir, 'instances');
  fs.mkdirSync(instancesDir, { recursive: true });
  const deps = { instancesDir };
  const result = readLoadedSha(deps);
  assert.equal(result, null);
});

test('readLoadedSha returns null when two files have different shas', () => {
  const tmpDir = mktmp();
  const instancesDir = path.join(tmpDir, 'instances');
  fs.mkdirSync(instancesDir, { recursive: true });
  fs.writeFileSync(
    path.join(instancesDir, 'loaded-sha-unit-a.json'),
    JSON.stringify({ sha: 'a'.repeat(40), timestamp: '2026-01-01T00:00:00.000Z' })
  );
  fs.writeFileSync(
    path.join(instancesDir, 'loaded-sha-unit-b.json'),
    JSON.stringify({ sha: 'b'.repeat(40), timestamp: '2026-01-01T00:00:01.000Z' })
  );
  const deps = { instancesDir };
  const result = readLoadedSha(deps);
  assert.equal(result, null);
});

test('readLoadedSha returns null when a file is corrupt (bad JSON)', () => {
  const tmpDir = mktmp();
  const instancesDir = path.join(tmpDir, 'instances');
  fs.mkdirSync(instancesDir, { recursive: true });
  fs.writeFileSync(
    path.join(instancesDir, 'loaded-sha-unit-a.json'),
    '{not valid json'
  );
  const deps = { instancesDir };
  const result = readLoadedSha(deps);
  assert.equal(result, null);
});

test('readLoadedSha returns null when a sha is uppercase', () => {
  const tmpDir = mktmp();
  const instancesDir = path.join(tmpDir, 'instances');
  fs.mkdirSync(instancesDir, { recursive: true });
  fs.writeFileSync(
    path.join(instancesDir, 'loaded-sha-unit-a.json'),
    JSON.stringify({ sha: 'A'.repeat(40), timestamp: '2026-01-01T00:00:00.000Z' })
  );
  const deps = { instancesDir };
  const result = readLoadedSha(deps);
  assert.equal(result, null);
});

test('readLoadedSha returns null when a sha is 39 characters', () => {
  const tmpDir = mktmp();
  const instancesDir = path.join(tmpDir, 'instances');
  fs.mkdirSync(instancesDir, { recursive: true });
  fs.writeFileSync(
    path.join(instancesDir, 'loaded-sha-unit-a.json'),
    JSON.stringify({ sha: 'a'.repeat(39), timestamp: '2026-01-01T00:00:00.000Z' })
  );
  const deps = { instancesDir };
  const result = readLoadedSha(deps);
  assert.equal(result, null);
});

test('a failing git runner does not throw', () => {
  const tmpDir = mktmp();
  const instancesDir = path.join(tmpDir, 'instances');
  fs.mkdirSync(instancesDir, { recursive: true });
  const deps = {
    instancesDir,
    codeDir: tmpDir,
    execGit: () => { throw new Error('simulated git failure'); },
  };
  const result = writeLoadedSha('unit-a', deps);
  assert.equal(result, null);
});

test('readLoadedSha returns null when the instances dir does not exist', () => {
  const deps = { instancesDir: '/nonexistent/path/that/cannot/exist' };
  const result = readLoadedSha(deps);
  assert.equal(result, null);
});

test('readLoadedSha returns null when a file is missing the sha field', () => {
  const tmpDir = mktmp();
  const instancesDir = path.join(tmpDir, 'instances');
  fs.mkdirSync(instancesDir, { recursive: true });
  fs.writeFileSync(
    path.join(instancesDir, 'loaded-sha-unit-a.json'),
    JSON.stringify({ timestamp: '2026-01-01T00:00:00.000Z' })
  );
  const deps = { instancesDir };
  const result = readLoadedSha(deps);
  assert.equal(result, null);
});

// --- command line: node src/node-loaded-sha.js write <unit>, run at every unit start (FF-11 / 11b, carried) ---
const { execFileSync, spawnSync } = require('child_process');
const { runCli } = require('./node-loaded-sha.js');

const CLI = path.join(__dirname, 'node-loaded-sha.js');
const REPO_HEAD = () => String(execFileSync('git', ['-C', path.join(__dirname, '..'), 'rev-parse', 'HEAD'], { encoding: 'utf8' })).trim();

// Runs the real CLI in a child process from a working directory that is NOT the repository, with only the given environment.
function runChild(args, env, cwd) {
  return spawnSync(process.execPath, [CLI, ...args], { cwd, env: { PATH: process.env.PATH, ...env }, encoding: 'utf8', timeout: 20000 });
}

test('the CLI records the HEAD of its own checkout in <pipeline dir>/instances, whatever the working directory', () => {
  const tmp = mktmp();
  const pipe = path.join(tmp, 'pipe');
  fs.mkdirSync(pipe);
  const cwd = path.join(tmp, 'elsewhere');
  fs.mkdirSync(cwd);
  const r = runChild(['write', 'am-node-pull'], { AGENT_MANAGER_PIPELINE_DIR: pipe }, cwd);
  assert.equal(r.status, 0, r.stderr);
  const file = path.join(pipe, 'instances', 'loaded-sha-am-node-pull.json');
  assert.ok(fs.existsSync(file), 'the file must be in the pipeline instances dir');
  assert.equal(JSON.parse(fs.readFileSync(file, 'utf8')).sha, REPO_HEAD());
  assert.equal(fs.existsSync(path.join(cwd, 'instances')), false, 'nothing may land in the working directory');
});

test('what the CLI writes is what readLoadedSha reads for the same pipeline dir', () => {
  const tmp = mktmp();
  const pipe = path.join(tmp, 'pipe');
  fs.mkdirSync(pipe);
  assert.equal(runChild(['write', 'worker-cloud'], { AGENT_MANAGER_PIPELINE_DIR: pipe }, tmp).status, 0);
  assert.equal(readLoadedSha({ pipelineDir: pipe }), REPO_HEAD());
});

test('AGENT_MANAGER_INSTANCES_DIR wins over the pipeline dir', () => {
  const tmp = mktmp();
  const pipe = path.join(tmp, 'pipe');
  const shared = path.join(tmp, 'shared');
  fs.mkdirSync(pipe);
  fs.mkdirSync(shared);
  assert.equal(runChild(['write', 'u1'], { AGENT_MANAGER_PIPELINE_DIR: pipe, AGENT_MANAGER_INSTANCES_DIR: shared }, tmp).status, 0);
  assert.ok(fs.existsSync(path.join(shared, 'loaded-sha-u1.json')));
  assert.equal(fs.existsSync(path.join(pipe, 'instances')), false);
});

test('with neither AGENT_MANAGER_PIPELINE_DIR nor AGENT_MANAGER_INSTANCES_DIR the CLI writes nothing and exits 0', () => {
  const tmp = mktmp();
  const r = runChild(['write', 'u1'], {}, tmp);
  assert.equal(r.status, 0, r.stderr);
  assert.equal(fs.existsSync(path.join(tmp, 'instances')), false);
  assert.deepEqual(fs.readdirSync(tmp), []);
});

test('the CLI refuses a missing, odd or path-like unit name and still exits 0', () => {
  const tmp = mktmp();
  const pipe = path.join(tmp, 'pipe');
  fs.mkdirSync(pipe);
  for (const args of [['write'], ['write', ''], ['write', '../escape'], ['write', 'a/b'], ['write', 'has space'], ['read', 'u1'], []]) {
    const r = runChild(args, { AGENT_MANAGER_PIPELINE_DIR: pipe }, tmp);
    assert.equal(r.status, 0, `${args.join(' ')}: ${r.stderr}`);
  }
  assert.equal(fs.existsSync(path.join(pipe, 'instances')), false);
  assert.equal(fs.existsSync(path.join(tmp, 'escape.json')), false);
  assert.equal(fs.existsSync(path.join(pipe, 'escape.json')), false);
});

test('the CLI exits 0 even when the instances dir cannot be written', () => {
  const tmp = mktmp();
  const notADir = path.join(tmp, 'file');
  fs.writeFileSync(notADir, 'x');
  const r = runChild(['write', 'u1'], { AGENT_MANAGER_PIPELINE_DIR: notADir }, tmp);
  assert.equal(r.status, 0, r.stderr);
});

test('runCli returns null and does not throw when git fails', () => {
  const tmp = mktmp();
  const out = runCli(['write', 'u1'], { AGENT_MANAGER_PIPELINE_DIR: tmp }, { execGit: () => { throw new Error('no git'); } });
  assert.equal(out, null);
  assert.equal(fs.existsSync(path.join(tmp, 'instances', 'loaded-sha-u1.json')), false);
});

test('runCli writes the sha the git runner reports under the given unit name', () => {
  const tmp = mktmp();
  const sha = 'c'.repeat(40);
  assert.equal(runCli(['write', 'worker-3090'], { AGENT_MANAGER_PIPELINE_DIR: tmp }, { execGit: () => `${sha}\n` }), sha);
  assert.equal(JSON.parse(fs.readFileSync(path.join(tmp, 'instances', 'loaded-sha-worker-3090.json'), 'utf8')).sha, sha);
});

test('writeLoadedSha creates the instances dir when it does not exist yet (a fresh node)', () => {
  const tmp = mktmp();
  const instancesDir = path.join(tmp, 'not', 'yet', 'instances');
  const sha = 'd'.repeat(40);
  assert.equal(writeLoadedSha('am-node-pull', { instancesDir, codeDir: tmp, execGit: () => `${sha}\n` }), sha);
  assert.equal(JSON.parse(fs.readFileSync(path.join(instancesDir, 'loaded-sha-am-node-pull.json'), 'utf8')).sha, sha);
});

test('AGENT_MANAGER_INSTANCES_DIR alone is enough: the CLI writes there', () => {
  const tmp = mktmp();
  const shared = path.join(tmp, 'shared');
  const r = runChild(['write', 'u2'], { AGENT_MANAGER_INSTANCES_DIR: shared }, tmp);
  assert.equal(r.status, 0, r.stderr);
  assert.equal(JSON.parse(fs.readFileSync(path.join(shared, 'loaded-sha-u2.json'), 'utf8')).sha, REPO_HEAD());
});
