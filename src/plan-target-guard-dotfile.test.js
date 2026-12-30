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
