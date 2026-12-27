'use strict';

const { test, before, after } = require('node:test');
const assert = require('node:assert');
const os = require('os');
const path = require('path');
const fs = require('fs');
const { execFileSync } = require('child_process');
const { prepareAdhocWorktree } = require('./agentic-draft-common.js');

// Fixture: a local repo whose origin is itself, so no network is used.
let tmp;
let fixture;

function git(...args) {
  return execFileSync('git', ['-C', fixture, '-c', 'user.name=test', '-c', 'user.email=test@example.invalid', ...args], { encoding: 'utf8' });
}

before(() => {
  tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'anchor-test-'));
  fixture = path.join(tmp, 'fixture');
  fs.mkdirSync(path.join(fixture, 'server', 'core'), { recursive: true });
  fs.writeFileSync(path.join(fixture, 'server', 'core', 'store.py'), 'x = 1\n');
  git('init', '-b', 'main');
  git('add', '.');
  git('commit', '-m', 'init');
  git('remote', 'add', 'origin', fixture);
  git('fetch', 'origin', 'main');
});

after(() => {
  fs.rmSync(tmp, { recursive: true, force: true });
});

test('case A: anchor present -> ok, anchor file exists in worktree', () => {
  const wt = path.join(tmp, 'wt-a');
  const r = prepareAdhocWorktree(fixture, 'main', wt, 'throwaway/anchor-test-a', ['server/core/store.py']);
  assert.strictEqual(r.ok, true);
  assert.ok(fs.existsSync(path.join(wt, 'server', 'core', 'store.py')));
});

test('case B: anchor missing -> ok false, nonRetryable, path in reason, worktree kept', () => {
  const wt = path.join(tmp, 'wt-b');
  const r = prepareAdhocWorktree(fixture, 'main', wt, 'throwaway/anchor-test-b', ['server/core/missing.py']);
  assert.strictEqual(r.ok, false);
  assert.strictEqual(r.nonRetryable, true);
  assert.ok(r.reason.includes('server/core/missing.py'));
  assert.ok(fs.existsSync(wt));
});
