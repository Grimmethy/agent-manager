'use strict';
require('../src/test-tmp-cleanup');   // removes the temp folders this file makes (src/test-tmp-cleanup.js)

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { execFileSync } = require('child_process');
const { reviewBuiltStatus } = require('../src/review-built-status');

function diffOf(lines) {
  return lines.join('\n');
}

const WIDGET_DIFF = diffOf([
  'diff --git a/src/widget.js b/src/widget.js',
  '--- a/src/widget.js',
  '+++ b/src/widget.js',
  '@@ -1,2 +1,4 @@',
  ' const x = 1;',
  '+function renderWidgetHeader(w) { return w; }',
  '+const widgetCount = 2;',
  ' module.exports = {};'
]);

const EMAIL_DIFF = diffOf([
  'diff --git a/src/register.js b/src/register.js',
  '--- a/src/register.js',
  '+++ b/src/register.js',
  '@@ -1,1 +1,2 @@',
  ' const a = 1;',
  '+  if (form.email) { saveRegistration(form.email); }'
]);

const NEW_MODULE_DIFF = diffOf([
  'diff --git a/src/fresh-widget.js b/src/fresh-widget.js',
  'new file mode 100644',
  '--- /dev/null',
  '+++ b/src/fresh-widget.js',
  '@@ -0,0 +1,2 @@',
  '+function freshWidget() { return 1; }',
  '+module.exports = { freshWidget };'
]);

function makeRepo(files) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'rbs-'));
  for (const [rel, body] of Object.entries(files)) {
    fs.mkdirSync(path.dirname(path.join(dir, rel)), { recursive: true });
    fs.writeFileSync(path.join(dir, rel), body);
  }
  execFileSync('git', ['init', '-q'], { cwd: dir });
  execFileSync('git', ['add', '-A'], { cwd: dir });
  return dir;
}

test('blocks when a WANTED point is not built and names it', () => {
  const task = [
    'Build widget header.',
    'WANTED:',
    '1. Add `renderWidgetHeader` to src/widget.js',
    '2. Add the password reset flow'
  ].join('\n');
  const res = reviewBuiltStatus({ taskText: task, diff: WIDGET_DIFF });
  assert.equal(res.status, 'blocked');
  assert.deepEqual(res.missingPoints.map((p) => p.index), [2]);
  assert.match(res.summary, /password reset/);
});

test('approves when every WANTED point is built', () => {
  const task = [
    'WANTED:',
    '1. Add `renderWidgetHeader`',
    '2. Define `widgetCount` constant'
  ].join('\n');
  const res = reviewBuiltStatus({ taskText: task, diff: WIDGET_DIFF });
  assert.equal(res.status, 'approved');
  assert.equal(res.missingPoints.length, 0);
});

test('generic word email in unrelated registration code does not mark a point built', () => {
  const task = ['WANTED:', '1. Send an email to the new user'].join('\n');
  const res = reviewBuiltStatus({ taskText: task, diff: EMAIL_DIFF });
  assert.equal(res.status, 'blocked');
  assert.deepEqual(res.missingPoints.map((p) => p.index), [1]);
});

test('new src module with no caller blocks, and a defer-wiring task text does not', () => {
  const repo = makeRepo({
    'src/fresh-widget.js': 'function freshWidget() { return 1; }\nmodule.exports = { freshWidget };\n',
    'test/fresh-widget.test.js': "const { freshWidget } = require('../src/fresh-widget');\n"
  });
  try {
    const task = ['WANTED:', '1. Add `freshWidget` function in src/fresh-widget.js'].join('\n');
    const blocked = reviewBuiltStatus({ taskText: task, diff: NEW_MODULE_DIFF, worktree: repo });
    assert.equal(blocked.status, 'blocked');
    assert.ok(blocked.missingPoints.some((p) => p.evidence === 'src/fresh-widget.js'));

    const deferTask = ['Wiring is deferred to a later task.', 'WANTED:', '1. Add `freshWidget` function in src/fresh-widget.js'].join('\n');
    const approved = reviewBuiltStatus({ taskText: deferTask, diff: NEW_MODULE_DIFF, worktree: repo });
    assert.equal(approved.status, 'approved');
  } finally {
    fs.rmSync(repo, { recursive: true, force: true });
  }
});
