'use strict';

const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { planTargetGuard } = require('./plan-target-guard.js');

function tmpRepo() {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'ptg-dotfile-'));
}

const task = (revisionCount) => ({
  title: 'Update config',
  promptContext: { rawText: 'Update the config file.' },
  revisionCount,
});

test('a missing dotfile target is reported and blocks on the second attempt', () => {
  const repo = tmpRepo();
  try {
    const plan = 'Plan: edit_file `src/.no-such-rc.yml` to add a key.';
    const result = planTargetGuard(task(1), plan, repo);
    assert.strictEqual(result.blocked, true);
    assert.match(result.reason, /src\/\.no-such-rc\.yml/);
    assert.ok(result.targetSummary.modify.includes('src/.no-such-rc.yml'));
  } finally {
    fs.rmSync(repo, { recursive: true, force: true });
  }
});

test('a declared target with a non-whitelisted extension that exists on disk is checked once and not blocked', () => {
  const repo = tmpRepo();
  try {
    fs.mkdirSync(path.join(repo, 'src'));
    fs.writeFileSync(path.join(repo, 'src', 'config.yml'), 'key: 1\n');
    const plan = 'Plan: edit_file `src/config.yml` to change the key.';
    const result = planTargetGuard(task(1), plan, repo);
    assert.strictEqual(result.blocked, false);
    assert.strictEqual(result.revise, undefined);
    const hits = result.targetSummary.modify.filter((p) => p === 'src/config.yml');
    assert.strictEqual(hits.length, 1);
  } finally {
    fs.rmSync(repo, { recursive: true, force: true });
  }
});

test('a missing dotfile target on the first attempt is handed back for revision, not blocked', () => {
  const repo = tmpRepo();
  try {
    const plan = 'Plan: edit_file `src/.first-try-rc.yml` to add a key.';
    const result = planTargetGuard(task(0), plan, repo);
    assert.strictEqual(result.blocked, false);
    assert.ok(result.revise, 'first attempt should return a revise outcome');
    assert.match(result.revise.feedback, /src\/\.first-try-rc\.yml/);
  } finally {
    fs.rmSync(repo, { recursive: true, force: true });
  }
});

// The path is named with edit_file (the verb extractDeclaredTargets reads) and the only create signal is the verb
// "create" directly before it, so the exemption comes from the creation-verb heuristic alone. Verified: this phrasing is
// not reported as missing on the real guard and is reported as missing when isCreateVerbBefore is forced to false.
test('a dotfile declared with a create verb is not reported as a missing target', () => {
  const repo = tmpRepo();
  try {
    const plan = 'Plan: create it with edit_file `src/.new-rc.yml` to add a key.';
    const result = planTargetGuard(task(1), plan, repo);
    assert.strictEqual(result.blocked, false);
    assert.strictEqual(result.reason, undefined);
  } finally {
    fs.rmSync(repo, { recursive: true, force: true });
  }
});

test('an existing dotfile is listed as a modify target and its path is not in any block reason', () => {
  const repo = tmpRepo();
  try {
    fs.mkdirSync(path.join(repo, 'src'));
    fs.writeFileSync(path.join(repo, 'src', '.rc.yml'), 'key: 1\n');
    const plan = 'Plan: edit_file `src/.rc.yml` to change the key.';
    const result = planTargetGuard(task(1), plan, repo);
    assert.strictEqual(result.blocked, false);
    assert.strictEqual(result.revise, undefined);
    assert.ok(!(result.reason || '').includes('src/.rc.yml'));
    assert.ok(result.targetSummary.modify.includes('src/.rc.yml'));
  } finally {
    fs.rmSync(repo, { recursive: true, force: true });
  }
});
