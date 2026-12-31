'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');

// Temp HOME and state paths, set before any module reads them.
const home = fs.mkdtempSync(path.join(os.tmpdir(), 'diff-reconcile-home-'));
process.env.HOME = home;
process.env.XDG_STATE_HOME = path.join(home, 'state');
process.env.AGENT_MANAGER_STATE_DIR = path.join(home, 'agent-manager-state');

const localClient = require('../src/local-client.js');
const { parseApplyFailure, hunkOf, reconcileDiff } = require('../src/diff-reconcile.js');
const { applyPartialDiffWithReconcile } = require('../src/agentic-draft-common.js');

const V1 = '{\n  "name": "x",\n  "version": "1.0.0",\n  "main": "a.js"\n}\n';
const V2 = '{\n  "name": "y",\n  "version": "1.0.0",\n  "main": "a.js"\n}\n';
const DIFF = [
  'diff --git a/package.json b/package.json',
  '--- a/package.json',
  '+++ b/package.json',
  '@@ -1,5 +1,5 @@',
  ' {',
  '   "name": "x",',
  '-  "version": "1.0.0",',
  '+  "version": "1.0.1",',
  '   "main": "a.js"',
  ' }',
  '',
].join('\n');
const RECONCILED = DIFF.replace('"name": "x"', '"name": "y"');

function scratch(content) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'diff-reconcile-wt-'));
  fs.writeFileSync(path.join(dir, 'package.json'), content);
  return dir;
}

function stubModel(answer) {
  const calls = [];
  localClient.setCallStubForTest(async (args) => {
    calls.push(args);
    return typeof answer === 'function' ? answer(args) : answer;
  });
  return calls;
}

function cleanup(dir) {
  localClient.clearCallStubForTest();
  fs.rmSync(dir, { recursive: true, force: true });
}

test('parseApplyFailure reads the file, the line and the does-not-apply flag', () => {
  assert.deepEqual(
    parseApplyFailure('error: patch failed: package.json:10\nerror: package.json: patch does not apply\n'),
    { file: 'package.json', line: 10, doesNotApply: true },
  );
  assert.deepEqual(
    parseApplyFailure('error: patch failed: package.json:10\n'),
    { file: 'package.json', line: 10, doesNotApply: false },
  );
});

test('hunkOf returns the first hunk header for the named file', () => {
  assert.equal(hunkOf(DIFF, 'package.json'), '@@ -1,5 +1,5 @@');
  assert.equal(hunkOf(DIFF, 'other.js'), null);
});

test('reconcileDiff reason names the file and the hunk header when the model answer does not apply', async () => {
  const wt = scratch(V2);
  stubModel('not a diff at all');
  try {
    const r = await reconcileDiff({ diffText: DIFF, worktree: wt, file: 'package.json' });
    assert.equal(r.ok, false);
    assert.match(r.reason, /package\.json/);
    assert.match(r.reason, /@@ -/);
  } finally {
    cleanup(wt);
  }
});

test('a target changed after diff generation ends applied, not blocked', async () => {
  const wt = scratch(V2);
  const calls = stubModel(RECONCILED);
  try {
    const res = await applyPartialDiffWithReconcile(wt, DIFF);
    assert.equal(res.applied, true);
    assert.equal(res.reconcileReason, undefined);
    assert.match(fs.readFileSync(path.join(wt, 'package.json'), 'utf8'), /"version": "1\.0\.1"/);
    assert.equal(calls.length, 1);
  } finally {
    cleanup(wt);
  }
});

test('a diff that applies cleanly does not call the model', async () => {
  const wt = scratch(V1);
  const calls = stubModel(RECONCILED);
  try {
    const res = await applyPartialDiffWithReconcile(wt, DIFF);
    assert.equal(res.applied, true);
    assert.equal(calls.length, 0);
  } finally {
    cleanup(wt);
  }
});

test('reconcileDiff is called exactly once with the current file contents on patch does not apply', async () => {
  const wt = scratch(V2);
  const calls = stubModel(RECONCILED);
  try {
    await applyPartialDiffWithReconcile(wt, DIFF);
    assert.equal(calls.length, 1);
    assert.ok(calls[0].prompt.includes(V2), 'prompt must carry the current file contents');
  } finally {
    cleanup(wt);
  }
});

test('a model answer that does not pass git apply --check is rejected with the file and hunk named', async () => {
  const wt = scratch(V2);
  stubModel('@@ -1 +1 @@\n-nope\n+x\n');
  try {
    const r = await reconcileDiff({ diffText: DIFF, worktree: wt, file: 'package.json' });
    assert.equal(r.ok, false);
    assert.match(r.reason, /git apply --check/);
    assert.match(r.reason, /package\.json/);
    assert.match(r.reason, /@@ -1,5 \+1,5 @@/);
  } finally {
    cleanup(wt);
  }
});

test('when reconciliation is impossible the blocked reason names the conflicting file and hunk', async () => {
  const wt = scratch(V2);
  stubModel('nothing useful');
  try {
    const res = await applyPartialDiffWithReconcile(wt, DIFF);
    assert.equal(res.applied, false);
    assert.match(res.reconcileReason, /package\.json/);
    assert.match(res.reconcileReason, /@@ -1,5 \+1,5 @@/);
  } finally {
    cleanup(wt);
  }
});
