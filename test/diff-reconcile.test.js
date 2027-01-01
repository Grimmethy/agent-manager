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

test('parseApplyFailure returns no file, no line and no flag for empty or missing stderr', () => {
  assert.deepEqual(parseApplyFailure(''), { file: null, line: null, doesNotApply: false });
  assert.deepEqual(parseApplyFailure(undefined), { file: null, line: null, doesNotApply: false });
});

test('parseApplyFailure flags does-not-apply without a patch failed line', () => {
  assert.deepEqual(
    parseApplyFailure('error: package.json: patch does not apply\n'),
    { file: null, line: null, doesNotApply: true },
  );
});

test('hunkOf does not match a file whose name is a suffix of another path', () => {
  const d = [
    'diff --git a/lib/x.js b/lib/x.js',
    '--- a/lib/x.js',
    '+++ b/lib/x.js',
    '@@ -5,2 +5,2 @@',
    ' a',
    '-b',
    '+c',
  ].join('\n');
  assert.equal(hunkOf(d, 'x.js'), null);
  assert.equal(hunkOf(d, 'lib/x.js'), '@@ -5,2 +5,2 @@');
});

test('hunkOf returns the hunk of the named file when the diff holds two files', () => {
  const d = [
    'diff --git a/a.js b/a.js',
    '--- a/a.js',
    '+++ b/a.js',
    '@@ -1 +1 @@',
    '-a',
    '+b',
    'diff --git a/package.json b/package.json',
    '--- a/package.json',
    '+++ b/package.json',
    '@@ -7,2 +7,2 @@',
    '-c',
    '+d',
    '',
  ].join('\n');
  assert.equal(hunkOf(d, 'package.json'), '@@ -7,2 +7,2 @@');
  assert.equal(hunkOf(d, 'a.js'), '@@ -1 +1 @@');
});

test('hunkOf finds a renamed file by its old a/ path on the diff --git line', () => {
  const d = [
    'diff --git a/old.js b/new.js',
    '--- a/old.js',
    '+++ b/new.js',
    '@@ -1 +1 @@',
    '-a',
    '+b',
    '',
  ].join('\n');
  assert.equal(hunkOf(d, 'old.js'), '@@ -1 +1 @@');
});

test('hunkOf does not match a file whose name is a prefix of the diff path', () => {
  const d = [
    'diff --git a/x.js.bak b/x.js.bak',
    '--- a/x.js.bak',
    '+++ b/x.js.bak',
    '@@ -1 +1 @@',
    '-a',
    '+b',
    '',
  ].join('\n');
  assert.equal(hunkOf(d, 'x.js'), null);
  assert.equal(hunkOf(d, 'x.js.bak'), '@@ -1 +1 @@');
});

test('hunkOf returns the first hunk header of a multi-hunk file, not a later one', () => {
  const d = [
    'diff --git a/package.json b/package.json',
    '--- a/package.json',
    '+++ b/package.json',
    '@@ -1,2 +1,2 @@',
    '-a',
    '+b',
    '@@ -20,2 +20,2 @@',
    '-c',
    '+d',
    '',
  ].join('\n');
  assert.equal(hunkOf(d, 'package.json'), '@@ -1,2 +1,2 @@');
});

test('hunkOf finds the hunk through the +++ b/ line when no diff --git line names the file', () => {
  const d = ['--- a/a.js', '+++ b/a.js', '@@ -3 +3 @@', '-x', '+y'].join('\n');
  assert.equal(hunkOf(d, 'a.js'), '@@ -3 +3 @@');
});

test('reconcileDiff strips a diff code fence from the model answer and returns the inner diff', async () => {
  const wt = scratch(V2);
  stubModel('Here you go:\n```diff\n' + RECONCILED + '```\n');
  try {
    const r = await reconcileDiff({ diffText: DIFF, worktree: wt, file: 'package.json' });
    assert.equal(r.ok, true);
    assert.equal(r.diff, RECONCILED);
  } finally {
    cleanup(wt);
  }
});

test('reconcileDiff rejects a model answer with no @@ hunk header', async () => {
  const wt = scratch(V2);
  stubModel('diff --git a/package.json b/package.json\nno hunks here');
  try {
    const r = await reconcileDiff({ diffText: DIFF, worktree: wt, file: 'package.json' });
    assert.equal(r.ok, false);
    assert.match(r.reason, /model returned no diff/);
  } finally {
    cleanup(wt);
  }
});

test('reconcileDiff rejects a blank file name before any model call, even when a file with that name exists', async () => {
  const wt = scratch(V2);
  fs.writeFileSync(path.join(wt, '  '), 'x\n');
  const calls = stubModel(RECONCILED);
  try {
    const r = await reconcileDiff({ diffText: DIFF, worktree: wt, file: '  ' });
    assert.equal(r.ok, false);
    assert.match(r.reason, /no file named/);
    assert.equal(calls.length, 0);
  } finally {
    cleanup(wt);
  }
});

test('reconcileDiff rejects a path outside the worktree before any model call, even when that file exists', async () => {
  const wt = scratch(V2);
  const outside = path.join(path.dirname(wt), path.basename(wt) + '-escape.json');
  fs.writeFileSync(outside, V2);
  const calls = stubModel(RECONCILED);
  try {
    const r = await reconcileDiff({ diffText: DIFF, worktree: wt, file: '../' + path.basename(outside) });
    assert.equal(r.ok, false);
    assert.match(r.reason, /outside the worktree/);
    assert.equal(calls.length, 0);
  } finally {
    cleanup(wt);
    fs.rmSync(outside, { force: true });
  }
});

test('reconcileDiff reads the model answer from a .response or .text object, not only a string', async () => {
  const wt = scratch(V2);
  try {
    stubModel({ response: RECONCILED });
    const a = await reconcileDiff({ diffText: DIFF, worktree: wt, file: 'package.json' });
    assert.equal(a.ok, true);
    assert.equal(a.diff, RECONCILED);
    stubModel({ text: RECONCILED });
    const b = await reconcileDiff({ diffText: DIFF, worktree: wt, file: 'package.json' });
    assert.equal(b.ok, true);
    assert.equal(b.diff, RECONCILED);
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
