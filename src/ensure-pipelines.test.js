'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { performance } = require('node:perf_hooks');
const { ensureProjectPipelines } = require('./ensure-pipelines.js');

const SCRIPT = path.join(__dirname, '..', 'scripts', 'ensure-task-domains.sh');
const FILE = 'task-domains.json';
const DEFAULT_TEXT = JSON.stringify({ default: { workDirKind: 'repoRoot', successCheck: 'git-branch-diff' } });

function makeRoot() {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'ensure-pipelines-'));
}

function makeProject(root, name, text) {
  const pipelineDir = path.join(root, name);
  fs.mkdirSync(pipelineDir);
  if (text !== undefined) fs.writeFileSync(path.join(pipelineDir, FILE), text);
  return pipelineDir;
}

function stubFriction() {
  const calls = [];
  return { fn: (event) => { calls.push(event); }, calls };
}

function backupsIn(dir) {
  return fs.readdirSync(dir).filter((f) => f.startsWith(`${FILE}.bak-`));
}

function runOnce(projects, friction) {
  return ensureProjectPipelines({ projects, scriptPath: SCRIPT, fileFriction: friction.fn });
}

test('a file lacking adhoc gains the key and exactly one backup is made', () => {
  const root = makeRoot();
  try {
    const pipelineDir = makeProject(root, 'a', DEFAULT_TEXT);
    const friction = stubFriction();
    const { results } = runOnce([{ name: 'a', pipelineDir }], friction);
    assert.equal(results[0].status, 'added');
    assert.ok(results[0].added.includes('adhoc'));
    const after = JSON.parse(fs.readFileSync(path.join(pipelineDir, FILE), 'utf8'));
    assert.ok('adhoc' in after);
    assert.equal(backupsIn(pipelineDir).length, 1);
    assert.equal(friction.calls.length, 0);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('a second run changes nothing and creates no second backup', () => {
  const root = makeRoot();
  try {
    const pipelineDir = makeProject(root, 'b', DEFAULT_TEXT);
    const friction = stubFriction();
    const projects = [{ name: 'b', pipelineDir }];
    runOnce(projects, friction);
    const bytesAfterFirst = fs.readFileSync(path.join(pipelineDir, FILE));
    const { results } = runOnce(projects, friction);
    const bytesAfterSecond = fs.readFileSync(path.join(pipelineDir, FILE));
    assert.ok(bytesAfterSecond.equals(bytesAfterFirst));
    assert.equal(backupsIn(pipelineDir).length, 1);
    assert.equal(results[0].status, 'ok');
    assert.equal(friction.calls.length, 0);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('an invalid JSON file is left byte-identical and fileFriction is called once', () => {
  const root = makeRoot();
  try {
    const pipelineDir = makeProject(root, 'c', '{not json');
    const file = path.join(pipelineDir, FILE);
    const before = fs.readFileSync(file);
    const friction = stubFriction();
    const { results } = runOnce([{ name: 'c', pipelineDir }], friction);
    assert.equal(results[0].status, 'invalid');
    assert.ok(fs.readFileSync(file).equals(before));
    assert.equal(friction.calls.length, 1);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('a missing pipeline folder is not created', () => {
  const root = makeRoot();
  try {
    const pipelineDir = path.join(root, 'does-not-exist');
    const friction = stubFriction();
    const { results } = runOnce([{ name: 'd', pipelineDir }], friction);
    assert.equal(results[0].status, 'no-folder');
    assert.equal(fs.existsSync(pipelineDir), false);
    assert.equal(friction.calls.length, 0);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('one run finishes in under 3 seconds', () => {
  const root = makeRoot();
  try {
    const pipelineDir = makeProject(root, 'e', DEFAULT_TEXT);
    const friction = stubFriction();
    const start = performance.now();
    const { results } = runOnce([{ name: 'e', pipelineDir }], friction);
    const elapsed = performance.now() - start;
    assert.equal(results[0].status, 'added');
    assert.ok(elapsed < 3000, `one run took ${elapsed.toFixed(0)} ms`);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});
