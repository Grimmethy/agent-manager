'use strict';
require('../src/test-tmp-cleanup');

// Correction and create-intent behaviour of planTargetGuard, plus the `attempted` record on a block.
// No model is called: no local model client is loaded and no local Ollama port is contacted.

const { test, beforeEach, afterEach } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const { planTargetGuard } = require('./plan-target-guard.js');

const ENV_KEYS = ['HOME', 'XDG_CONFIG_HOME', 'AGENT_MANAGER_BUDGET_STATE_DIR'];
let saved = {};
let tempDirs = [];

beforeEach(() => {
  saved = {};
  tempDirs = [];
  for (const key of ENV_KEYS) {
    saved[key] = process.env[key];
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), `ptg-corr-${key.toLowerCase()}-`));
    tempDirs.push(dir);
    process.env[key] = dir;
  }
});

afterEach(() => {
  for (const key of ENV_KEYS) {
    if (saved[key] === undefined) delete process.env[key];
    else process.env[key] = saved[key];
  }
  for (const dir of tempDirs) fs.rmSync(dir, { recursive: true, force: true });
});

function makeRepo(files) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'ptg-corr-repo-'));
  tempDirs.push(root);
  for (const [rel, body] of Object.entries(files)) {
    const full = path.join(root, rel);
    fs.mkdirSync(path.dirname(full), { recursive: true });
    fs.writeFileSync(full, body);
  }
  return root;
}

// Case A: the plan adds a nonexistent file the task calls for -> create intent, no block.
test('case A: nonexistent file the task creates is not blocked (create intent)', () => {
  const repo = makeRepo({ 'src/existing.js': 'module.exports = {};\n' });
  const task = { title: 'Create a new metrics module', revisionCount: 1 };
  const plan = 'Create `src/metrics.js` to hold the metrics helpers.';
  const r = planTargetGuard(task, plan, repo, ['src']);
  assert.equal(r.blocked, false, JSON.stringify(r));
  assert.equal(r.revise, undefined);
});

// Case B: nonexistent path with one unique basename match -> corrected to the real file, no block.
test('case B: nonexistent path with a unique match is corrected to resolvedPath, not blocked', () => {
  const repo = makeRepo({ 'src/new/metrics.js': 'module.exports = 1;\n' });
  const task = { title: 'Edit metrics helpers', revisionCount: 0 };
  const plan = 'Edit `src/old/metrics.js` to add the helper.';
  const r = planTargetGuard(task, plan, repo, ['src']);
  assert.equal(r.blocked, false, JSON.stringify(r));
  const corrected = r.targetSummary ? [...r.targetSummary.modify, ...r.targetSummary.create] : [];
  assert.ok(corrected.includes('src/new/metrics.js') || (r.revise && r.revise.feedback.includes('src/new/metrics.js')), JSON.stringify(r));
  assert.ok(!corrected.includes('src/old/metrics.js'), 'the nonexistent path must not stay in the corrected target list');
});

// Case C: no create intent and no match -> blocked, attempted names the path with correction 'none'.
test('case C: no create intent and no match blocks with attempted record (create-intent=no, correction=none)', () => {
  const repo = makeRepo({ 'src/existing.js': 'module.exports = {};\n' });
  const task = { title: 'Edit ghost guard', revisionCount: 1 };
  const plan = 'Edit `src/lib/ghost.js` to add the guard.';
  const r = planTargetGuard(task, plan, repo, ['src']);
  assert.equal(r.blocked, true, JSON.stringify(r));
  assert.ok(r.reason.includes('src/lib/ghost.js'), r.reason);
  assert.ok(Array.isArray(r.attempted), 'a block must carry an attempted record');
  const entry = r.attempted.find((a) => a.path === 'src/lib/ghost.js');
  assert.ok(entry, JSON.stringify(r.attempted));
  // create-intent=no, correction=none
  assert.deepEqual({ createIntent: entry.createIntent, correction: entry.correction }, { createIntent: false, correction: 'none' });
});

// Case D: ambiguous bare name (two real matches) -> candidates named, attempted records ambiguous.
test('case D: ambiguous match lists candidates and records ambiguous correction', () => {
  const repo = makeRepo({
    'src/lib/dup-name.js': 'module.exports = 1;\n',
    'src/other/dup-name.js': 'module.exports = 2;\n',
  });
  const task = { title: 'Edit dup-name.js', revisionCount: 1 };
  const plan = 'Edit `dup-name.js` to add the guard.';
  const r = planTargetGuard(task, plan, repo, ['src']);
  assert.equal(r.blocked, true, JSON.stringify(r));
  assert.ok(r.reason.includes('src/lib/dup-name.js'), r.reason);
  assert.ok(r.reason.includes('src/other/dup-name.js'), r.reason);
  const entry = r.attempted.find((a) => a.path === 'dup-name.js' || a.path.endsWith('dup-name.js'));
  assert.ok(entry, JSON.stringify(r.attempted));
  assert.match(entry.correction, /^ambiguous:/);
});
